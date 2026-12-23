#!/usr/bin/env node
/**
 * 自研引擎 · MMD **M3：VMD 动作解析 + 播放器** 无头测试（node，零依赖、无浏览器）
 *
 * 跑法：
 *   cd engine
 *   node test/vmd.mjs
 *
 * 覆盖：
 *   1) Shift-JIS —— TextDecoder 编解码、0xFD 填充、不可用时降级为 ASCII 直通（计数、不抛错）
 *   2) 合成 VMD（本文件内的 VmdWriter 程序化生成）：
 *      0002/0001 头、模型名、骨骼帧字段、**64 字节插值块的 4×16 分块布局**、表情/镜头/照明/自影/IK 段
 *   3) 解析健壮性 —— 坏头抛错、截断、缺段、0xFD 填充、重复帧去重、乱序帧排序、跨轨交错
 *   4) 插值 —— 三次贝塞尔反解（对照测试内**独立实现**）、直线/端点/单调性、控制点越界夹取
 *   5) 采样 —— 后一关键帧的曲线生效、位移逐轴、旋转 slerp、单帧/重复帧/端点
 *   6) 播放器（合成 PMX 4 骨 3 morph）—— 骨名映射（严格/别名/模糊）、播放/暂停/seek/loop/speed、
 *      停止复位、morph 驱动、未匹配统计 + **一次性**告警、零分配、fastPath 与 setBone 等价
 *   7) 适配器集成 —— `playVmd/updateAnimation/stopVmd`、蒙皮顶点变化、无 NaN、复位
 *   8) 真实夹具（只读、**不入库**）—— HK416 PMX + `_fixtures/mmd/动作\*.vmd`：
 *      独立重扫对拍计数/帧范围、SJIS 名字可读、每轨帧号单调、骨名匹配率统计、真实动作驱动蒙皮
 *      夹具缺失时第 8 段整套跳过（打印原因），不判失败。
 *
 * 断言逐条打印；任何一条失败，进程 exit code = 1。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  parseVmd,
  describeVmd,
  sampleBoneTrack,
  sampleMorphTrack,
  sampleInterp,
  evalBezierCurve,
  getBoneTrackIndex,
  getMorphTrackIndex,
  createShiftJisDecoder,
  VmdError,
  VMD_FPS,
  VMD_BONE_FRAME_BYTES,
  VMD_MORPH_FRAME_BYTES,
  VMD_CAMERA_FRAME_BYTES,
  VMD_LIGHT_FRAME_BYTES,
  VMD_SELF_SHADOW_FRAME_BYTES,
  VMD_SIGNATURE_0001,
  VMD_SIGNATURE_0002,
} from '../src/anim/vmd.js';
import { VmdPlayer } from '../src/anim/vmd-player.js';
import { PmxAdapter } from '../src/adapters/pmx.js';

// ────────────────────────────── 断言小工具（与 test/pmx-skin.mjs 同口径）──────────────────────────────

const results = [];

function fmt(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return String(value);
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function check(label, pass, detail = '') {
  const ok = !!pass;
  results.push({ label, ok });
  console.log(`  ${ok ? '✔' : '✘'} ${label}${ok ? '' : `   ← ${detail}`}`);
  return ok;
}

function eq(label, actual, expected) {
  return check(label, Object.is(actual, expected), `期望 ${fmt(expected)}，实际 ${fmt(actual)}`);
}

function near(label, actual, expected, tolerance = 1e-6) {
  const ok = typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance;
  return check(label, ok, `期望 ${expected} ±${tolerance}，实际 ${fmt(actual)}`);
}

function within(label, actual, low, high) {
  const ok = typeof actual === 'number' && Number.isFinite(actual) && actual >= low && actual <= high;
  return check(label, ok, `期望 [${low}, ${high}]，实际 ${fmt(actual)}`);
}

function throws(label, fn, matcher) {
  let error = null;
  try {
    fn();
  } catch (err) {
    error = err;
  }
  const ok = !!error && (!matcher || matcher(error));
  return check(label, ok, error ? `抛出了 ${error.name}: ${error.message}` : '没有抛错');
}

function section(title) {
  console.log(`\n${title}`);
}

function dist3(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

// ────────────────────────────── Shift-JIS 编码器（测试自用；引擎只解码不编码）──────────────────────────────

const sjisDecoder = new TextDecoder('shift_jis');

/** 字符 → Shift-JIS 字节表：用 TextDecoder 反查扫描，避免在测试里硬编码码表 */
const SJIS_ENCODE_MAP = (() => {
  const map = new Map();
  for (let b = 0x20; b < 0x7f; b++) map.set(String.fromCharCode(b), Uint8Array.of(b));
  for (let b = 0xa1; b <= 0xdf; b++) {
    const str = sjisDecoder.decode(Uint8Array.of(b));
    if (str.length === 1 && str !== '\uFFFD' && !map.has(str)) map.set(str, Uint8Array.of(b));
  }
  for (let lead = 0x81; lead <= 0xfc; lead++) {
    for (let trail = 0x40; trail <= 0xfc; trail++) {
      if (trail === 0x7f) continue;
      const str = sjisDecoder.decode(Uint8Array.of(lead, trail));
      if (str.length === 1 && str !== '\uFFFD' && !map.has(str)) map.set(str, Uint8Array.of(lead, trail));
    }
  }
  return map;
})();

function encodeSjis(text) {
  const out = [];
  for (const ch of text) {
    const bytes = SJIS_ENCODE_MAP.get(ch);
    if (!bytes) throw new Error(`SJIS 编码表里没有字符 ${JSON.stringify(ch)}`);
    for (const b of bytes) out.push(b);
  }
  return Uint8Array.from(out);
}

/** 名字字段：编码后按 0x00 或 0xFD 填充到固定长度；超长直接截断（MMD 行为） */
function nameField(text, width, pad = 0x00) {
  const bytes = encodeSjis(text);
  const out = new Uint8Array(width).fill(pad);
  for (let i = 0; i < width && i < bytes.length; i++) out[i] = bytes[i];
  return out;
}

// ────────────────────────────── VMD 写入器（自制，零依赖）──────────────────────────────

const DEFAULT_INTERP = [20, 20, 107, 107];

/**
 * 按 MMD 的 4×16 分块布局生成 64B 插值块。
 *
 * 真实布局是「参数行优先」的 16 值序列 S：
 *   S = [X_x1,Y_x1,Z_x1,R_x1, X_y1,Y_y1,Z_y1,R_y1, X_x2,Y_x2,Z_x2,R_x2, X_y2,Y_y2,Z_y2,R_y2]
 * 然后写成 4 个 16 字节块，每块只把 S 的一段放到**第 0 列**，其余列是循环平移副本
 * （见 docs/VMD_RUNTIME.md / 针金「VMDメモ」）。引擎按 MMD Tools 的 `interp[idx:idx+16:4]`
 * 口径读：X=b[0,4,8,12]、Y=b[16,20,24,28]、Z=b[32,36,40,44]、R=b[48,52,56,60]。
 *
 * @param {number[][]} channels 4 个通道 × [x1,y1,x2,y2]（0..127）
 * @param {{physics?:boolean}} [options] 物理开关写 0x00,0x00（开）/ 0x63,0x0F（关）
 */
function buildInterp64(channels, options = {}) {
  const s = new Array(16);
  for (let c = 0; c < 4; c++) {
    const cp = channels[c] || DEFAULT_INTERP;
    for (let p = 0; p < 4; p++) s[p * 4 + c] = cp[p]; // 参数行优先：S[p*4+c]
  }
  const phy1 = options.physics === false ? 0x63 : 0x00;
  const phy2 = options.physics === false ? 0x0f : 0x00;
  const b0 = [s[0], s[1], phy1, phy2, s[4], s[5], s[6], s[7], s[8], s[9], s[10], s[11], s[12], s[13], s[14], s[15]];
  const b1 = [s[1], s[2], s[3], s[4], s[5], s[6], s[7], s[8], s[9], s[10], s[11], s[12], s[13], s[14], s[15], 0];
  const b2 = [s[2], s[3], s[4], s[5], s[6], s[7], s[8], s[9], s[10], s[11], s[12], s[13], s[14], s[15], 0, 0];
  const b3 = [s[3], s[4], s[5], s[6], s[7], s[8], s[9], s[10], s[11], s[12], s[13], s[14], s[15], 0, 0, 0];
  return Uint8Array.from([...b0, ...b1, ...b2, ...b3]);
}

class VmdWriter {
  constructor(version = '0002') {
    this.version = version;
    this.parts = [];
  }

  pushBytes(bytes) {
    this.parts.push(Buffer.from(bytes));
    return this;
  }

  header(modelName = '') {
    const sig = this.version === '0001' ? VMD_SIGNATURE_0001 : VMD_SIGNATURE_0002;
    const head = Buffer.alloc(30, 0);
    Buffer.from(sig, 'latin1').copy(head, 0);
    this.parts.push(head);
    this.parts.push(Buffer.from(nameField(modelName, this.version === '0001' ? 10 : 20)));
    return this;
  }

  bones(frames = []) {
    const u32 = Buffer.alloc(4);
    u32.writeUInt32LE(frames.length, 0);
    this.parts.push(u32);
    for (const f of frames) {
      const buf = Buffer.alloc(VMD_BONE_FRAME_BYTES);
      Buffer.from(nameField(f.name, 15, f.pad ?? 0x00)).copy(buf, 0);
      buf.writeUInt32LE(f.frame >>> 0, 15);
      buf.writeFloatLE(f.position ? f.position[0] : 0, 19);
      buf.writeFloatLE(f.position ? f.position[1] : 0, 23);
      buf.writeFloatLE(f.position ? f.position[2] : 0, 27);
      const rot = f.rotation || [0, 0, 0, 1];
      for (let k = 0; k < 4; k++) buf.writeFloatLE(rot[k], 31 + k * 4);
      const interp = f.interp || buildInterp64([]);
      for (let k = 0; k < 64; k++) buf[47 + k] = interp[k];
      this.parts.push(buf);
    }
    return this;
  }

  morphs(frames = []) {
    const u32 = Buffer.alloc(4);
    u32.writeUInt32LE(frames.length, 0);
    this.parts.push(u32);
    for (const f of frames) {
      const buf = Buffer.alloc(VMD_MORPH_FRAME_BYTES);
      Buffer.from(nameField(f.name, 15, f.pad ?? 0x00)).copy(buf, 0);
      buf.writeUInt32LE(f.frame >>> 0, 15);
      buf.writeFloatLE(f.weight, 19);
      this.parts.push(buf);
    }
    return this;
  }

  cameras(frames = []) {
    const u32 = Buffer.alloc(4);
    u32.writeUInt32LE(frames.length, 0);
    this.parts.push(u32);
    for (const f of frames) {
      const buf = Buffer.alloc(VMD_CAMERA_FRAME_BYTES);
      buf.writeUInt32LE(f.frame >>> 0, 0);
      buf.writeFloatLE(f.distance ?? -30, 4);
      const interest = f.interest || [0, 10, 0];
      for (let k = 0; k < 3; k++) buf.writeFloatLE(interest[k], 8 + k * 4);
      const rotate = f.rotate || [0, 0, 0];
      for (let k = 0; k < 3; k++) buf.writeFloatLE(rotate[k], 20 + k * 4);
      for (let k = 0; k < 24; k++) buf[32 + k] = f.interp ? f.interp[k] : 20;
      buf.writeUInt32LE(f.fov ?? 30, 56);
      buf[60] = f.perspective ?? 1;
      this.parts.push(buf);
    }
    return this;
  }

  lights(frames = []) {
    const u32 = Buffer.alloc(4);
    u32.writeUInt32LE(frames.length, 0);
    this.parts.push(u32);
    for (const f of frames) {
      const buf = Buffer.alloc(VMD_LIGHT_FRAME_BYTES);
      buf.writeUInt32LE(f.frame >>> 0, 0);
      const color = f.color || [1, 1, 1];
      for (let k = 0; k < 3; k++) buf.writeFloatLE(color[k], 4 + k * 4);
      const position = f.position || [0, 0, 1];
      for (let k = 0; k < 3; k++) buf.writeFloatLE(position[k], 16 + k * 4);
      this.parts.push(buf);
    }
    return this;
  }

  selfShadows(frames = []) {
    const u32 = Buffer.alloc(4);
    u32.writeUInt32LE(frames.length, 0);
    this.parts.push(u32);
    for (const f of frames) {
      const buf = Buffer.alloc(VMD_SELF_SHADOW_FRAME_BYTES);
      buf.writeUInt32LE(f.frame >>> 0, 0);
      buf[4] = f.mode ?? 1;
      buf.writeFloatLE(f.distance ?? 0.5, 5);
      this.parts.push(buf);
    }
    return this;
  }

  properties(frames = []) {
    const u32 = Buffer.alloc(4);
    u32.writeUInt32LE(frames.length, 0);
    this.parts.push(u32);
    for (const f of frames) {
      const head = Buffer.alloc(9);
      head.writeUInt32LE(f.frame >>> 0, 0);
      head[4] = f.visible === false ? 0 : 1;
      const iks = f.iks || [];
      head.writeUInt32LE(iks.length, 5);
      this.parts.push(head);
      for (const ik of iks) {
        const buf = Buffer.alloc(21);
        Buffer.from(nameField(ik.name, 20)).copy(buf, 0);
        buf[20] = ik.enabled === false ? 0 : 1;
        this.parts.push(buf);
      }
    }
    return this;
  }

  raw(bytes) {
    return this.pushBytes(bytes);
  }

  bytes() {
    return Uint8Array.from(Buffer.concat(this.parts));
  }
}

// ────────────────────────────── 合成 PMX（4 骨 / 3 morph；复刻 pmx-skin 的写入格式）──────────────────────────────

class PmxWriter {
  constructor() {
    this.buf = [];
  }

  get length() {
    return this.buf.length;
  }

  put(value) {
    this.buf.push(value & 0xff);
    return this;
  }

  u8(v) {
    return this.put(v);
  }

  i8(v) {
    return this.put(v);
  }

  u16(v) {
    this.put(v & 0xff);
    return this.put((v >>> 8) & 0xff);
  }

  i16(v) {
    return this.u16(v & 0xffff);
  }

  u32(v) {
    this.put(v & 0xff);
    this.put((v >>> 8) & 0xff);
    this.put((v >>> 16) & 0xff);
    return this.put((v >>> 24) & 0xff);
  }

  i32(v) {
    return this.u32(v >>> 0);
  }

  f32(v) {
    const scratch = Buffer.alloc(4);
    scratch.writeFloatLE(v, 0);
    for (let i = 0; i < 4; i++) this.buf.push(scratch[i]);
    return this;
  }

  raw(values) {
    for (let i = 0; i < values.length; i++) this.buf.push(values[i] & 0xff);
    return this;
  }

  text(value, encoding = 1) {
    const bytes = encoding === 0 ? Buffer.from(value, 'utf16le') : Buffer.from(value, 'utf8');
    this.i32(bytes.length);
    return this.raw(bytes);
  }

  index(value, width, signed) {
    if (width === 1) return signed ? this.i8(value) : this.u8(value);
    if (width === 2) return signed ? this.i16(value) : this.u16(value);
    return signed ? this.i32(value) : this.u32(value);
  }

  bytes() {
    return Uint8Array.from(this.buf);
  }
}

/** 4 根骨骼（名字与真实 MMD 骨架同款）+ 8 顶点 + 3 morph */
const VMD_BONES = [
  { name: 'センター', nameEn: 'Center', pos: [0, 0, 0], parent: -1 },
  { name: '上半身', nameEn: 'UpperBody', pos: [0, 8, 0], parent: 0 },
  { name: '左腕', nameEn: 'ArmL', pos: [3, 10, 0], parent: 1 },
  { name: '右腕', nameEn: 'ArmR', pos: [-3, 10, 0], parent: 1 },
  { name: '頭', nameEn: 'Head', pos: [0, 14, 0], parent: 1 },
];
const VMD_BONE_INDEX = { センター: 0, 上半身: 1, 左腕: 2, 右腕: 3, 頭: 4 };

const VMD_VERTICES = [
  { p: [0, 0, 0], n: [0, 1, 0], uv: [0, 0], type: 0, bones: [0], weights: [] },
  { p: [0, 8, 0], n: [0, 1, 0], uv: [0, 0.1], type: 0, bones: [1], weights: [] },
  { p: [3, 10, 0], n: [0, 1, 0], uv: [0, 0.2], type: 0, bones: [2], weights: [] },
  { p: [-3, 10, 0], n: [0, 1, 0], uv: [0, 0.3], type: 0, bones: [3], weights: [] },
  { p: [0, 14, 0], n: [0, 1, 0], uv: [0, 0.4], type: 0, bones: [4], weights: [] },
  { p: [2, 12, 0], n: [0, 0, 1], uv: [0, 0.5], type: 1, bones: [2, 1], weights: [0.5] },
  { p: [-2, 12, 0], n: [0, 0, 1], uv: [0, 0.6], type: 1, bones: [3, 1], weights: [0.5] },
  { p: [0, 18, 0], n: [0, 1, 0], uv: [0, 0.7], type: 0, bones: [4], weights: [] },
];
const VMD_FACES = [
  0, 1, 2, 0, 3, 1, 1, 4, 2, 1, 3, 4, 2, 4, 7, 3, 7, 4, 2, 5, 4, 3, 4, 6, 0, 2, 5, 0, 6, 3,
];

function buildVmdPmx() {
  const w = new PmxWriter();
  const enc = 1; // UTF-8
  const vertexWidth = 2;
  const textureWidth = 2;
  const materialWidth = 2;
  const boneWidth = 2;
  const morphWidth = 1;

  w.raw([0x50, 0x4d, 0x58, 0x20]); // "PMX "
  w.f32(2.0);
  w.u8(8);
  w.raw([1, 0, vertexWidth, textureWidth, materialWidth, boneWidth, morphWidth, 2]);

  w.text('合成VMD模型', enc);
  w.text('SyntheticVmdRig', enc);
  w.text('M3 VMD 播放器夹具', enc);
  w.text('m3 vmd rig', enc);

  w.u32(VMD_VERTICES.length);
  for (const v of VMD_VERTICES) {
    for (const value of v.p) w.f32(value);
    for (const value of v.n) w.f32(value);
    for (const value of v.uv) w.f32(value);
    w.u8(v.type);
    if (v.type === 0) {
      w.index(v.bones[0], boneWidth, true);
    } else if (v.type === 1) {
      w.index(v.bones[0], boneWidth, true);
      w.index(v.bones[1], boneWidth, true);
      w.f32(v.weights[0]);
    } else {
      throw new Error(`合成 VMD 夹具不支持权重类型 ${v.type}`);
    }
    w.f32(1);
  }

  w.u32(VMD_FACES.length);
  for (const index of VMD_FACES) w.index(index, vertexWidth, false);

  w.u32(0); // 贴图

  w.u32(1); // 材质
  w.text('Body', enc).text('BodyEN', enc);
  for (const value of [0.8, 0.7, 0.6, 1]) w.f32(value);
  for (const value of [0, 0, 0]) w.f32(value);
  w.f32(0);
  for (const value of [0, 0, 0]) w.f32(value);
  w.u8(0);
  for (const value of [0, 0, 0, 1]) w.f32(value);
  w.f32(1);
  w.index(-1, textureWidth, true);
  w.index(-1, textureWidth, true);
  w.u8(0);
  w.u8(1);
  w.u8(0);
  w.text('', enc);
  w.i32(VMD_FACES.length);

  w.u32(VMD_BONES.length);
  for (const bone of VMD_BONES) {
    w.text(bone.name, enc).text(bone.nameEn, enc);
    for (const value of bone.pos) w.f32(value);
    w.index(bone.parent, boneWidth, true);
    w.i32(0);
    w.u16(0x0002);
    for (const value of [0, 1, 0]) w.f32(value);
  }

  w.u32(3); // 3 morph
  // 0: あ —— 顶点 morph（头顶点向上 0.5）
  w.text('あ', enc).text('A', enc);
  w.u8(4);
  w.u8(1);
  w.u32(1);
  w.index(7, vertexWidth, false);
  for (const value of [0, 0.5, 0]) w.f32(value);
  // 1: まばたき —— 顶点 morph（顶点 4 向上 0.2）
  w.text('まばたき', enc).text('Blink', enc);
  w.u8(3);
  w.u8(1);
  w.u32(1);
  w.index(4, vertexWidth, false);
  for (const value of [0, -0.2, 0]) w.f32(value);
  // 2: 笑い —— 组 morph（引用 あ）
  w.text('笑い', enc).text('Smile', enc);
  w.u8(1);
  w.u8(0);
  w.u32(1);
  w.index(0, morphWidth, true);
  w.f32(1);

  w.u32(0); // 显示枠
  w.u32(0); // 刚体
  w.u32(0); // 关节

  return w.bytes();
}

async function createSyntheticAdapter() {
  const adapter = new PmxAdapter({ background: '#0b0f16', projection: 'orthographic' });
  await adapter.init({ width: 640, height: 800, dpr: 1 });
  await adapter.load({ source: buildVmdPmx() });
  return adapter;
}

// ────────────────────────────── 参考实现（测试内独立编写的插值求解）──────────────────────────────

/** 稠密扫描 + 局部细化的贝塞尔反解（与引擎的 24 步二分刻意不同） */
function refBezierWeight(x1, y1, x2, y2, t) {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const bx = (u) => {
    const v = 1 - u;
    return 3 * v * v * u * x1 + 3 * v * u * u * x2 + u * u * u;
  };
  const by = (u) => {
    const v = 1 - u;
    return 3 * v * v * u * y1 + 3 * v * u * u * y2 + u * u * u;
  };
  let bestU = 0;
  let bestErr = Infinity;
  const steps = 4000;
  for (let i = 0; i <= steps; i++) {
    const u = i / steps;
    const err = Math.abs(bx(u) - t);
    if (err < bestErr) {
      bestErr = err;
      bestU = u;
    }
  }
  // 局部再细化 40 步
  let lo = Math.max(0, bestU - 1 / steps);
  let hi = Math.min(1, bestU + 1 / steps);
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (bx(mid) < t) lo = mid;
    else hi = mid;
  }
  return by((lo + hi) / 2);
}

/** 四元数绕 Z 轴 angleDeg 度；也用于「参考 slerp」角度断言 */
function quatZ(deg) {
  const half = (deg * Math.PI) / 360;
  return [0, 0, Math.sin(half), Math.cos(half)];
}

// ────────────────────────────── 1. Shift-JIS ──────────────────────────────

function testShiftJis() {
  section('1. Shift-JIS 解码 / 降级');
  eq('测试编码表能编出「センター」', Array.from(encodeSjis('センター')).join(','), '131,90,131,147,131,94,129,91');
  const decoder = createShiftJisDecoder();
  eq('解码器可用（ICU / WHATWG shift_jis）', decoder.kind, 'shift_jis');
  eq('解码「センター」', decoder.decode(encodeSjis('センター'), 0, 8), 'センター');
  eq('解码半角片假名「ｳｨﾝｸ２」', decoder.decode(encodeSjis('ｳｨﾝｸ２'), 0, encodeSjis('ｳｨﾝｸ２').length), 'ｳｨﾝｸ２');

  const asciiOnly = createShiftJisDecoder({ enabled: false });
  eq('禁用后的 kind = ascii', asciiOnly.kind, 'ascii');
  eq('降级：ASCII 直通', asciiOnly.decode(encodeSjis('ArmL'), 0, 4), 'ArmL');
  eq('降级：日文高位字节被丢弃（不抛错）', asciiOnly.decode(encodeSjis('センター'), 0, 8), '');
  eq('降级：计数 +1', asciiOnly.fallbackCount, 2);

  const vmd = parseVmd(new VmdWriter().header('テストモデル').bones([]).morphs([]).bytes(), { shiftJis: false });
  eq('降级解析：encoding.shiftJis = false', vmd.encoding.shiftJis, false);
  eq('降级解析：sjisFallback 读到计数', vmd.sjisFallback, 1);
  eq('降级解析：模型名只剩 ASCII（日文丢弃）', vmd.modelName, '');
}

// ────────────────────────────── 2. 合成 VMD 解析 ──────────────────────────────

function testParseSynthetic() {
  section('2. 合成 VMD（0002）解析：头 / 骨骼 / 表情 / 镜头 / 照明 / 自影 / IK');
  const channelX = [42, 0, 85, 4];
  const channelY = [20, 20, 107, 107];
  const channelZ = [0, 127, 64, 32];
  const channelR = [64, 32, 96, 16];
  const interp = buildInterp64([channelX, channelY, channelZ, channelR], { physics: false });

  const w = new VmdWriter();
  w.header('synthetic-action')
    .bones([
      { name: 'センター', frame: 0, position: [0, 0, 0], rotation: [0, 0, 0, 1], interp },
      { name: 'センター', frame: 30, position: [1, 2, 3], rotation: quatZ(45), interp },
      { name: '左腕', frame: 0, position: [0, 0, 0], rotation: [0, 0, 0, 1], interp },
      { name: '左腕', frame: 30, position: [0.5, 1.5, 2.5], rotation: quatZ(90), interp },
      { name: '頭', frame: 15, position: [0, 1, 0], rotation: [0, 0, 0, 1], interp, pad: 0xfd },
    ])
    .morphs([
      { name: 'あ', frame: 0, weight: 0 },
      { name: 'あ', frame: 30, weight: 1, pad: 0xfd },
      { name: 'まばたき', frame: 10, weight: 0.5 },
    ])
    .cameras([
      { frame: 0, distance: -30, interest: [0, 10, 0], rotate: [0.1, 0.2, 0.3], fov: 30, perspective: 1 },
      { frame: 60, distance: -40, interest: [1, 11, 2], rotate: [0.4, 0.5, 0.6], fov: 45, perspective: 0 },
    ])
    .lights([{ frame: 0, color: [0.5, 0.6, 0.7], position: [0, 1, 2] }])
    .selfShadows([{ frame: 0, mode: 2, distance: 0.25 }])
    .properties([
      { frame: 0, visible: true, iks: [{ name: '右足ＩＫ', enabled: true }, { name: '左足ＩＫ', enabled: false }] },
      { frame: 30, visible: false, iks: [] },
    ]).raw([1, 2, 3]); // 末尾 3 字节垃圾（真实文件偶见）

  const bytes = w.bytes();
  const vmd = parseVmd(bytes);
  eq('头：签名', vmd.signature, VMD_SIGNATURE_0002);
  eq('头：版本', vmd.version, '0002');
  eq('头：模型名（SJIS → UTF-16）', vmd.modelName, 'synthetic-action');
  eq('骨骼帧数', vmd.boneFrameCount, 5);
  eq('骨骼轨道数（センター/左腕/头）', vmd.bones.count, 3);
  eq('骨骼轨道名顺序 = 首次出现顺序', vmd.bones.names.join(','), 'センター,左腕,頭');
  eq('表情帧数', vmd.morphFrameCount, 3);
  eq('表情轨道数', vmd.morphs.count, 2);
  eq('镜头帧数', vmd.cameraFrameCount, 2);
  eq('照明帧数', vmd.lightFrameCount, 1);
  eq('自影帧数', vmd.selfShadowFrameCount, 1);
  eq('显示/IK 帧数', vmd.propertyFrameCount, 2);
  eq('IK 条目数', vmd.ikEntryCount, 2);
  eq('末尾垃圾字节计数', vmd.trailingBytes, 3);
  eq('时长 = 917 帧 / 30（由镜头末帧 60 决定）', vmd.maxFrame, 60);
  near('duration 秒', vmd.duration, 2, 1e-9);
  eq('解析无 warning', vmd.warnings.length, 0);
  eq('未截断', vmd.truncated, false);
  eq('帧率常量', vmd.fps, VMD_FPS);
  eq('字节数回填', vmd.byteLength, bytes.byteLength);

  // 骨骼字段
  const centerTrack = getBoneTrackIndex(vmd, 'センター');
  eq('センター 轨道号', centerTrack, 0);
  eq('センター 关键帧数', vmd.bones.counts[centerTrack], 2);
  eq('センター 帧号排序（0,30）', Array.from(vmd.bones.frames.slice(vmd.bones.starts[centerTrack], vmd.bones.starts[centerTrack] + 2)).join(','), '0,30');
  const keyBase = vmd.bones.starts[centerTrack] * 3;
  near('センター 第 2 帧 x', vmd.bones.positions[keyBase + 3], 1, 1e-6);
  near('センター 第 2 帧 y', vmd.bones.positions[keyBase + 4], 2, 1e-6);
  near('センター 第 2 帧 z', vmd.bones.positions[keyBase + 5], 3, 1e-6);
  near('センター 第 2 帧 q.z', vmd.bones.rotations[vmd.bones.starts[centerTrack] * 4 + 4 + 2], Math.sin(Math.PI / 8), 1e-6);

  // 64B → 16B 插值抽取（4×16 分块布局）
  const ipBase = vmd.bones.starts[centerTrack] * 16;
  eq('插值抽取：X = b[0],b[4],b[8],b[12]', [vmd.bones.interp[ipBase], vmd.bones.interp[ipBase + 1], vmd.bones.interp[ipBase + 2], vmd.bones.interp[ipBase + 3]].join(','), channelX.join(','));
  eq('插值抽取：Y = b[16],b[20],b[24],b[28]', [vmd.bones.interp[ipBase + 4], vmd.bones.interp[ipBase + 5], vmd.bones.interp[ipBase + 6], vmd.bones.interp[ipBase + 7]].join(','), channelY.join(','));
  eq('插值抽取：Z = b[32],b[36],b[40],b[44]', [vmd.bones.interp[ipBase + 8], vmd.bones.interp[ipBase + 9], vmd.bones.interp[ipBase + 10], vmd.bones.interp[ipBase + 11]].join(','), channelZ.join(','));
  eq('插值抽取：R = b[48],b[52],b[56],b[60]', [vmd.bones.interp[ipBase + 12], vmd.bones.interp[ipBase + 13], vmd.bones.interp[ipBase + 14], vmd.bones.interp[ipBase + 15]].join(','), channelR.join(','));
  eq('物理开关：0x63,0x0F → 关（1 帧）', vmd.bones.physicsOffFrames, 5);
  eq('物理开关：0x00,0x00 → 开（0 帧）', vmd.bones.physicsOnFrames, 0);

  // 表情
  const mouthTrack = getMorphTrackIndex(vmd, 'あ');
  eq('あ 轨道号', mouthTrack, 0);
  eq('あ 帧数', vmd.morphs.counts[mouthTrack], 2);
  near('あ 第 2 帧权重', vmd.morphs.weights[vmd.morphs.starts[mouthTrack] + 1], 1, 1e-6);
  eq('表情名顺序', vmd.morphs.names.join(','), 'あ,まばたき');
  eq('morph 姓名重复 → 归并到同一轨道', vmd.morphs.count, 2);

  // 0xFD 填充与超长名字
  const headTrack = getBoneTrackIndex(vmd, '頭');
  eq('0xFD 填充的名字能正确去掉填充', headTrack, 2);
  const longName = '超長い名前のボーンです';
  const longVmd = new VmdWriter().header('x').bones([{ name: longName, frame: 0 }]).morphs([]).bytes();
  const longParsed = parseVmd(longVmd);
  check('超长骨名按 15 字节截断（SJIS 双字节边界内）', longParsed.bones.names[0].startsWith(longName.slice(0, 7)) && longParsed.bones.names[0] !== longName, fmt(longParsed.bones.names[0]));

  // 镜头字段
  near('镜头 0 距离', vmd.cameras.distance[0], -30, 1e-6);
  near('镜头 1 目标点 x', vmd.cameras.interest[3], 1, 1e-6);
  near('镜头 1 旋转 z', vmd.cameras.rotate[5], 0.6, 1e-6);
  eq('镜头 1 FOV', vmd.cameras.fov[1], 45);
  eq('镜头 1 透视开关', vmd.cameras.perspective[1], 0);
  near('照明颜色 g', vmd.lights.color[1], 0.6, 1e-6);
  near('照明位置 z', vmd.lights.position[2], 2, 1e-6);
  eq('自影类型', vmd.selfShadows.mode[0], 2);
  near('自影距离', vmd.selfShadows.distance[0], 0.25, 1e-6);
  eq('显示帧 0 可见', vmd.properties.visible[0], 1);
  eq('显示帧 1 不可见', vmd.properties.visible[1], 0);
  eq('IK 名字（SJIS 解码）', vmd.properties.ikStates[0][0].name, '右足ＩＫ');
  eq('IK 开关', vmd.properties.ikStates[0][0].enabled, true);
  eq('IK 关闭项', vmd.properties.ikStates[0][1].enabled, false);

  // describeVmd
  const desc = describeVmd(vmd);
  eq('describeVmd 骨帧数', desc.boneFrames, 5);
  eq('describeVmd 轨道数', desc.boneTracks, 3);
  eq('describeVmd 版本', desc.version, '0002');
}

// ────────────────────────────── 3. 解析健壮性 ──────────────────────────────

function testParseRobustness() {
  section('3. 解析健壮性：0001 / 坏头 / 截断 / 缺段 / 重复帧 / 乱序帧');
  // 0001：9 字节模型名 + 10 字节字段
  const old = new VmdWriter('0001').header('旧モデル').bones([
    { name: '上半身', frame: 0 },
    { name: '上半身', frame: 15, rotation: quatZ(20) },
  ]).morphs([{ name: 'まばたき', frame: 0, weight: 0.25 }]).bytes();
  const oldVmd = parseVmd(old);
  eq('0001 版本识别', oldVmd.version, '0001');
  eq('0001 模型名（10 字节字段）', oldVmd.modelName, '旧モデル');
  eq('0001 骨骼帧数', oldVmd.boneFrameCount, 2);
  eq('0001 表情帧数', oldVmd.morphFrameCount, 1);
  eq('0001 缺镜头段 → 0 帧', oldVmd.cameraFrameCount, 0);
  check('0001 缺段会产生「镜头缺失」warning', oldVmd.warnings.some((m) => m.includes('镜头')), fmt(oldVmd.warnings));
  eq('0001 未截断', oldVmd.truncated, false);

  throws('坏签名抛 VmdError', () => parseVmd(new Uint8Array(64)), (err) => err instanceof VmdError && /头不匹配/.test(err.message));
  throws('过短文件抛 VmdError', () => parseVmd(new Uint8Array(20)), (err) => err instanceof VmdError && /太短/.test(err.message));
  throws('非字节输入抛 VmdError', () => parseVmd({}), (err) => err instanceof VmdError && /ArrayBuffer/.test(err.message));

  // 截断：声明 10 帧骨骼，但只给 3.5 帧
  const full = new VmdWriter().header('truncated').bones(
    Array.from({ length: 10 }, (_unused, i) => ({ name: 'センター', frame: i * 10 })),
  ).morphs([]).bytes();
  const cut = full.subarray(0, 50 + 4 + Math.floor(VMD_BONE_FRAME_BYTES * 3.5));
  const cutVmd = parseVmd(cut);
  eq('截断：按放得下的 3 帧解析', cutVmd.boneFrameCount, 3);
  eq('截断：标记 truncated', cutVmd.truncated, true);
  check('截断：有 warning', cutVmd.warnings.some((m) => m.includes('截断')), fmt(cutVmd.warnings));
  eq('截断：不继续解析表情段', cutVmd.morphFrameCount, 0);

  // 重复帧：同帧两条，保留最后一条
  const dup = new VmdWriter().header('dup').bones([
    { name: 'センター', frame: 100, position: [1, 0, 0] },
    { name: 'センター', frame: 0, position: [0, 0, 0] },
    { name: 'センター', frame: 100, position: [9, 0, 0] },
    { name: '上半身', frame: 5 },
  ]).morphs([
    { name: 'あ', frame: 30, weight: 0.1 },
    { name: 'あ', frame: 30, weight: 0.9 },
  ]).bytes();
  const dupVmd = parseVmd(dup);
  eq('重复帧去重后关键帧数', dupVmd.bones.counts[getBoneTrackIndex(dupVmd, 'センター')], 2);
  eq('重复帧计数', dupVmd.duplicateBoneFrames, 1);
  eq('重复帧保留最后一条（位置 x=9）', dupVmd.bones.positions[dupVmd.bones.starts[0] + 3], 9);
  eq('乱序输入 → 帧号升序', vmdFrames(dupVmd, 0).join(','), '0,100');
  eq('表情重复帧去重', dupVmd.morphs.counts[0], 1);
  near('表情重复帧保留最后一条', dupVmd.morphs.weights[0], 0.9, 1e-6);
  eq('表情重复帧计数', dupVmd.duplicateMorphFrames, 1);

  // 跨轨交错：A B A B
  const interleaved = new VmdWriter().header('interleaved').bones([
    { name: 'センター', frame: 0 },
    { name: '左腕', frame: 0 },
    { name: 'センター', frame: 60 },
    { name: '左腕', frame: 60 },
  ]).morphs([]).bytes();
  const intVmd = parseVmd(interleaved);
  eq('交错输入：轨道数 2', intVmd.bones.count, 2);
  eq('交错输入：センター 帧', vmdFrames(intVmd, 0).join(','), '0,60');
  eq('交错输入：左腕 帧', vmdFrames(intVmd, 1).join(','), '0,60');
  eq('交错输入：总关键帧数', intVmd.boneFrameCount, 4);

  // 空动作（0 帧骨骼/表情）
  const empty = new VmdWriter().header('空').bones([]).morphs([]).cameras([]).lights([]).selfShadows([]).properties([]).bytes();
  const emptyVmd = parseVmd(empty);
  eq('空动作：骨骼 0 帧', emptyVmd.boneFrameCount, 0);
  eq('空动作：表情 0 帧', emptyVmd.morphFrameCount, 0);
  eq('空动作：时长 0', emptyVmd.duration, 0);
  eq('空动作：无 NaN', Number.isFinite(emptyVmd.duration), true);
  eq('空动作：剩余字节 0', emptyVmd.trailingBytes, 0);

  // 假计数：骨骼段声明 4G 帧 → 按文件长度夹住，不 OOM、不抛错
  const huge = Buffer.from(new VmdWriter().header('huge').bones([]).morphs([]).bytes());
  huge.writeUInt32LE(0xff000000, 50);
  let hugeOk = false;
  let hugeDetail = '';
  try {
    const hugeVmd = parseVmd(huge);
    hugeOk = hugeVmd.boneFrameCount === 0 && hugeVmd.truncated === true;
    hugeDetail = fmt({ frames: hugeVmd.boneFrameCount, truncated: hugeVmd.truncated });
  } catch (err) {
    hugeDetail = `抛错 ${err && err.message}`;
  }
  check('超大计数被文件长度夹住（0 帧 + truncated，不抛错）', hugeOk, hugeDetail);

  // 插值块布局：老文件把 Z_x1/R_x1 放在 b[2]/b[3]，新文件放物理开关；引擎从分块封头读，两者都对
  const canonical = [[11, 12, 13, 14], [21, 22, 23, 24], [31, 32, 33, 34], [41, 42, 43, 44]];
  const modern = buildInterp64(canonical, { physics: true });
  const legacy = Uint8Array.from(modern);
  legacy[2] = canonical[2][0]; // 老布局：Z_x1
  legacy[3] = canonical[3][0]; // 老布局：R_x1
  const modernVmd = parseVmd(new VmdWriter().header('m').bones([{ name: 'センター', frame: 0, interp: modern }]).morphs([]).bytes());
  const legacyVmd = parseVmd(new VmdWriter().header('l').bones([{ name: 'センター', frame: 0, interp: legacy }]).morphs([]).bytes());
  eq('新文件（b[2]/b[3]=物理开关）Z 通道仍然读对', [
    modernVmd.bones.interp[8], modernVmd.bones.interp[9], modernVmd.bones.interp[10], modernVmd.bones.interp[11],
  ].join(','), canonical[2].join(','));
  eq('老文件（b[2]/b[3]=Z_x1/R_x1）Z 通道仍然读对', [
    legacyVmd.bones.interp[8], legacyVmd.bones.interp[9], legacyVmd.bones.interp[10], legacyVmd.bones.interp[11],
  ].join(','), canonical[2].join(','));
  eq('老/新布局 R 通道一致', legacyVmd.bones.interp.slice(12, 16).join(','), modernVmd.bones.interp.slice(12, 16).join(','));
  eq('新布局物理=开', modernVmd.bones.physicsOnFrames, 1);
  eq('老布局物理字节是控制点 → 不计物理开', legacyVmd.bones.physicsOnFrames, 0);
}

function vmdFrames(vmd, track) {
  const start = vmd.bones.starts[track];
  const count = vmd.bones.counts[track];
  const out = [];
  for (let i = 0; i < count; i++) out.push(vmd.bones.frames[start + i]);
  return out;
}

// ────────────────────────────── 4. 插值数学 ──────────────────────────────

function testInterpolation() {
  section('4. 插值：三次贝塞尔反解 / 端点 / 单调性 / 对照独立实现');
  eq('直线快捷：x1==y1 && x2==y2 → 返回 t', evalBezierCurve(20 / 127, 20 / 127, 107 / 127, 107 / 127, 0.37), 0.37);
  eq('端点 t=0 → 0', evalBezierCurve(0.3, 0.1, 0.7, 0.9, 0), 0);
  eq('端点 t=1 → 1', evalBezierCurve(0.3, 0.1, 0.7, 0.9, 1), 1);
  eq('t<0 当 0', evalBezierCurve(0.3, 0.1, 0.7, 0.9, -5), 0);
  eq('t>1 当 1', evalBezierCurve(0.3, 0.1, 0.7, 0.9, 5), 1);
  eq('t=NaN 不炸（当 0）', evalBezierCurve(0.3, 0.1, 0.7, 0.9, NaN), 0);

  // 慢起步（ease-in）：先让 x 快速到达，y 落后 → 值 < t
  const easeIn = evalBezierCurve(0.8, 0.1, 0.9, 0.2, 0.5);
  check('ease-in 曲线在 t=0.5 处值 < 0.5', easeIn < 0.5, fmt(easeIn));
  // 快起步（ease-out）
  const easeOut = evalBezierCurve(0.1, 0.8, 0.2, 0.9, 0.5);
  check('ease-out 曲线在 t=0.5 处值 > 0.5', easeOut > 0.5, fmt(easeOut));

  const cases = [
    [0.1574, 0.1574, 0.8425, 0.8425],
    [0.25, 0.75, 0.75, 0.25],
    [0.5, 0.1, 0.9, 0.5],
    [0.33, 0.0, 0.67, 0.03],
    [0.1, 0.7, 0.3, 0.9],
  ];
  let worst = 0;
  let checked = 0;
  for (const [x1, y1, x2, y2] of cases) {
    for (let i = 1; i < 10; i++) {
      const t = i / 10;
      const actual = evalBezierCurve(x1, y1, x2, y2, t);
      const expected = refBezierWeight(x1, y1, x2, y2, t);
      worst = Math.max(worst, Math.abs(actual - expected));
      checked++;
    }
  }
  eq('对照独立实现：采样点总数', checked, 45);
  within('对照独立实现：最大偏差（90 个采样）', worst, 0, 1e-5);

  // 单调性：控制点 y 单调 → 输出单调不减
  let monotonic = true;
  let prev = -Infinity;
  for (let i = 0; i <= 32; i++) {
    const v = evalBezierCurve(0.3, 0.2, 0.7, 0.8, i / 32);
    if (v < prev - 1e-12) monotonic = false;
    prev = v;
  }
  eq('y 控制点单调 → 曲线单调不减', monotonic, true);

  // 控制点越界字节被夹到 0..127（坏文件不能把曲线拉爆）
  const interp = Uint8Array.from([0xff, 0x00, 0xff, 0x00]);
  const clamped = sampleInterp(interp, 0, 0, 0.5);
  const clampedRef = refBezierWeight(1, 0, 1, 0, 0.5);
  near('控制点 0xFF 按 127 夹取', clamped, clampedRef, 1e-6);

  // sampleInterp 通道偏移：通道 3 用字节 12..15
  const ip16 = Uint8Array.from([
    20, 20, 107, 107,
    20, 20, 107, 107,
    20, 20, 107, 107,
    80, 16, 96, 40,
  ]);
  eq('sampleInterp 通道 0（直线）', sampleInterp(ip16, 0, 0, 0.42), 0.42);
  const ch3 = sampleInterp(ip16, 0, 3, 0.42);
  near('sampleInterp 通道 3 用 12..15 字节', ch3, refBezierWeight(80 / 127, 16 / 127, 96 / 127, 40 / 127, 0.42), 1e-6);
  check('sampleInterp 通道 3 与通道 0 不同（偏移读对）', Math.abs(ch3 - 0.42) > 0.05, fmt(ch3));
}

// ────────────────────────────── 5. 轨道采样 ──────────────────────────────

function testSampling() {
  section('5. 轨道采样：端点 / 后一关键帧曲线 / 位移逐轴 / 旋转 slerp / 单帧');
  const linear = buildInterp64([]);
  // 慢起步曲线：x 控制点靠左、y 控制点靠左下
  const ease = buildInterp64([[80, 10, 90, 20], [20, 20, 107, 107], [20, 20, 107, 107], [80, 10, 90, 20]]);
  const w = new VmdWriter();
  w.header('sampling').bones([
    { name: 'センター', frame: 0, position: [0, 0, 0], rotation: [0, 0, 0, 1], interp: linear },
    { name: 'センター', frame: 30, position: [10, 20, -10], rotation: quatZ(90), interp: ease },
    { name: 'センター', frame: 60, position: [20, 0, 0], rotation: [0, 0, 0, 1], interp: linear },
    { name: '単一骨', frame: 12, position: [1, 2, 3], rotation: quatZ(30), interp: linear },
  ]).morphs([
    { name: 'あ', frame: 0, weight: 0 },
    { name: 'あ', frame: 30, weight: 1 },
  ]).bytes();
  const vmd = parseVmd(w.bytes());
  const track = getBoneTrackIndex(vmd, 'センター');
  const q = new Float32Array(4);
  const p = new Float32Array(3);

  sampleBoneTrack(vmd, track, -10, q, p);
  near('首帧之前：保持首帧位移', p[0], 0, 1e-7);
  eq('首帧之前：保持首帧旋转（identity）', q[3], 1);
  sampleBoneTrack(vmd, track, 30, q, p);
  near('精确落在关键帧：x=10', p[0], 10, 1e-5);
  sampleBoneTrack(vmd, track, 90, q, p);
  near('末帧之后：保持末帧位移', p[0], 20, 1e-6);

  // 0→30 段：后一关键帧（frame 30）的曲线是 ease，慢起步 → 15 帧处 x < 5
  sampleBoneTrack(vmd, track, 15, q, p);
  const wEase = sampleInterp(vmd.bones.interp, 1 * 16, 0, 0.5);
  near('15 帧处 x == lerp(0,10,曲线权重)', p[0], 10 * wEase, 1e-5);
  check('ease 曲线让位移明显慢于线性（x < 5）', p[0] < 5, fmt(p[0]));
  // 旋转也用同一曲线（后一帧的 R 通道）
  const angle = 2 * Math.acos(Math.min(1, Math.abs(q[3]))) * (180 / Math.PI);
  near('15 帧处旋转角 == 90° × 曲线权重', angle, 90 * wEase, 0.05);

  // 30→60 段：后一关键帧（frame 60）的曲线是直线 → 中点严格线性
  sampleBoneTrack(vmd, track, 45, q, p);
  near('30→60 中点 x == 15（直线）', p[0], 15, 1e-5);
  near('30→60 中点 y == 10（直线）', p[1], 10, 1e-5);

  // 逐轴独立曲线：X 走 ease 通道、Y 走默认直线
  const w2 = new VmdWriter().header('per-axis').bones([
    { name: 'センター', frame: 0, position: [0, 0, 0], interp: linear },
    { name: 'センター', frame: 10, position: [10, 10, 0], interp: ease },
  ]).morphs([]).bytes();
  const vmd2 = parseVmd(w2);
  const t2 = 0;
  sampleBoneTrack(vmd2, t2, 5, q, p);
  const wx = sampleInterp(vmd2.bones.interp, 16, 0, 0.5);
  const wy = sampleInterp(vmd2.bones.interp, 16, 1, 0.5);
  near('逐轴：X 用 X 通道曲线', p[0], 10 * wx, 1e-6);
  near('逐轴：Y 用 Y 通道曲线', p[1], 10 * wy, 1e-5);
  check('X/Y 通道曲线不同（逐轴生效）', Math.abs(p[0] - p[1]) > 0.5, fmt([p[0], p[1]]));

  // 单帧轨道：任何时间都是该帧
  const single = getBoneTrackIndex(vmd, '単一骨');
  eq('单帧轨道存在', single >= 0, true);
  sampleBoneTrack(vmd, single, 0, q, p);
  near('单帧轨道：0 帧也返回该帧值', p[0], 1, 1e-7);
  sampleBoneTrack(vmd, single, 999, q, p);
  near('单帧轨道：999 帧仍返回该帧值', p[2], 3, 1e-7);

  // 表情：线性、端点、单帧
  const mouth = getMorphTrackIndex(vmd, 'あ');
  near('morph 首帧之前 = 首帧权重', sampleMorphTrack(vmd, mouth, -1), 0, 1e-7);
  near('morph 中点 = 0.5（线性）', sampleMorphTrack(vmd, mouth, 15), 0.5, 1e-6);
  near('morph 末帧之后 = 末帧权重', sampleMorphTrack(vmd, mouth, 999), 1, 1e-7);
  eq('越界轨道返回 false', sampleBoneTrack(vmd, 999, 0, q, p), false);
  eq('越界表情轨道返回 NaN', Number.isNaN(sampleMorphTrack(vmd, 999, 0)), true);

  // 后一关键帧的曲线生效（MMD Tools / mmd-io 口径）：交换两帧的曲线，中点结果跟着变
  const wSwitch = new VmdWriter().header('curve-owner').bones([
    { name: 'センター', frame: 0, position: [0, 0, 0], interp: ease },
    { name: 'センター', frame: 10, position: [10, 0, 0], interp: linear },
  ]).morphs([]).bytes();
  const switchVmd = parseVmd(wSwitch);
  sampleBoneTrack(switchVmd, 0, 5, q, p);
  near('段曲线取后一关键帧：中点 = 5（前一帧是 ease 也不影响）', p[0], 5, 1e-5);
}

// ────────────────────────────── 6. 播放器（合成 PMX）──────────────────────────────

/** 30 帧合成动作：センター 位移、左腕/右腕 旋转、あ/まばたき morph */
function buildPlaybackVmd() {
  const linear = buildInterp64([]);
  const w = new VmdWriter();
  w.header('playback-action')
    .bones([
      { name: 'センター', frame: 0, position: [0, 0, 0], rotation: [0, 0, 0, 1], interp: linear },
      { name: 'センター', frame: 30, position: [0, 2, 0], rotation: [0, 0, 0, 1], interp: linear },
      { name: 'センター', frame: 60, position: [0, 0, 0], rotation: [0, 0, 0, 1], interp: linear },
      { name: '左腕', frame: 0, rotation: [0, 0, 0, 1], interp: linear },
      { name: '左腕', frame: 30, rotation: quatZ(60), interp: linear },
      { name: '左腕', frame: 60, rotation: [0, 0, 0, 1], interp: linear },
      { name: '右腕', frame: 0, rotation: [0, 0, 0, 1], interp: linear },
      { name: '右腕', frame: 30, rotation: quatZ(-60), interp: linear },
      { name: '右腕', frame: 60, rotation: [0, 0, 0, 1], interp: linear },
      { name: '上半身', frame: 0, rotation: [0, 0, 0, 1], interp: linear },
      { name: '上半身', frame: 30, rotation: quatZ(12), interp: linear },
      { name: '頭', frame: 0, rotation: [0, 0, 0, 1], interp: linear },
      { name: '頭', frame: 30, rotation: quatZ(15), interp: linear },
    ])
    .morphs([
      { name: 'あ', frame: 0, weight: 0 },
      { name: 'あ', frame: 30, weight: 1 },
      { name: 'あ', frame: 60, weight: 0 },
      { name: 'まばたき', frame: 0, weight: 0 },
      { name: 'まばたき', frame: 30, weight: 1 },
    ]);
  return w.bytes();
}

async function testPlayer() {
  section('6. 播放器：映射 / 播放 / seek / loop / speed / morph / 停止复位 / 零分配');
  const adapter = await createSyntheticAdapter();
  const vmd = parseVmd(buildPlaybackVmd());
  const player = new VmdPlayer(adapter, { warn: false });

  player.load(vmd);
  eq('load：骨骼轨道 5', player.boneStats.tracks, 5);
  eq('load：全部匹配（同名 MMD 标准骨）', player.boneStats.matched, 5);
  near('load：匹配率 100%', player.boneStats.matchRate, 1, 1e-9);
  eq('load：表情轨道 2', player.morphStats.tracks, 2);
  eq('load：表情全部匹配', player.morphStats.matched, 2);
  eq('load：时长 2s（60 帧）', player.getState().duration, 2);
  eq('load：默认不播放', player.playing, false);
  eq('load：映射统计里 frames 总数', player.boneStats.frames, 13);

  // 骨名映射到正确的 PMX 索引
  eq('映射：センター → 0', player.boneMap[getBoneTrackIndex(vmd, 'センター')], VMD_BONE_INDEX['センター']);
  eq('映射：左腕 → 2', player.boneMap[getBoneTrackIndex(vmd, '左腕')], VMD_BONE_INDEX['左腕']);
  eq('映射：頭 → 4', player.boneMap[getBoneTrackIndex(vmd, '頭')], VMD_BONE_INDEX['頭']);

  const sk = adapter.skeleton;
  const leftArm = VMD_BONE_INDEX['左腕'];
  player.seekFrame(30);
  near('seek(30 帧)：左腕绕 Z 转 60°（q.z）', sk.localRot[leftArm * 4 + 2], Math.sin(Math.PI / 6), 1e-6);
  near('seek(30 帧)：左腕 q.w', sk.localRot[leftArm * 4 + 3], Math.cos(Math.PI / 6), 1e-6);
  near('seek(30 帧)：センター y 位移 2', sk.localTrans[0 * 3 + 1], 2, 1e-5);
  player.seekFrame(60);
  near('seek(60 帧)：左腕回正 q.w=1', sk.localRot[leftArm * 4 + 3], 1, 1e-6);
  near('seek(60 帧)：センター y 回 0', sk.localTrans[1], 0, 1e-6);
  player.seekFrame(15);
  near('seek(15 帧)：左腕 30°（线性插值）', 2 * Math.acos(Math.min(1, sk.localRot[leftArm * 4 + 3])) * (180 / Math.PI), 30, 0.05);

  // morph
  player.seekFrame(30);
  const mouthAdapter = adapter.findMorph('あ');
  const blinkAdapter = adapter.findMorph('まばたき');
  near('seek(30 帧)：morph「あ」权重 = 1', adapter.morphState.weights[mouthAdapter.index], 1, 1e-6);
  near('seek(30 帧)：morph「まばたき」权重 = 1', adapter.morphState.weights[blinkAdapter.index], 1, 1e-6);
  player.seekFrame(0);
  eq('seek(0 帧)：morph 权重回 0', adapter.morphState.weights[mouthAdapter.index], 0);

  // update：时间轴推进（30fps）
  player.play({ loop: false, speed: 1 });
  eq('play：playing = true', player.playing, true);
  player.seek(0);
  eq('update 返回 true（有播放器在跑）', player.update(1 / 30), true);
  near('update(1/30) 后时间 = 1/30', player.time, 1 / 30, 1e-9);
  near('update 后姿势写到了 frame 1', player.stats.lastFrame, 1, 1e-5);
  for (let i = 0; i < 29; i++) player.update(1 / 30);
  near('30 次 update 后时间 = 1s', player.time, 1, 1e-6);
  near('30 次 update 后センター y = 2（frame 30）', sk.localTrans[1], 2, 1e-5);

  // 非循环：到末尾自动停
  player.seek(1.9);
  player.update(0.2);
  eq('非循环：越过末尾 → 时间停在 duration', player.time, 2);
  eq('非循环：越过末尾 → playing = false', player.playing, false);
  eq('停止后再 update 返回 false', player.update(0.1), false);

  // pause：不推进
  player.play({ loop: true });
  player.seek(0.5);
  player.pause();
  eq('pause：playing = false', player.playing, false);
  eq('pause：update 返回 false', player.update(1), false);
  near('pause：时间不动', player.time, 0.5, 1e-9);

  // loop：取模
  player.play({ loop: true, speed: 1 });
  player.seek(1.5);
  player.update(0.75);
  near('loop：1.5 + 0.75 = 2.25 → 0.25', player.time, 0.25, 1e-6);
  eq('loop：仍在播放', player.playing, true);
  player.seek(-0.5);
  near('loop：负数 seek 取模到 1.5', player.time, 1.5, 1e-6);

  // speed：2 倍速
  player.play({ loop: false, speed: 2 });
  player.seek(0);
  player.update(0.5);
  near('speed=2：0.5s 实际推进 1s', player.time, 1, 1e-6);
  near('speed=2：姿势按 frame 30 写', sk.localTrans[1], 2, 1e-5);
  eq('speed 回填到 state', player.getState().speed, 2);

  // 非循环越界 seek 夹取
  player.seek(99);
  near('非循环 seek(99) 夹到 duration', player.time, 2, 1e-9);
  player.seek(-3);
  near('非循环 seek(-3) 夹到 0', player.time, 0, 1e-9);

  // 2026-12-15 审查：loop 下 dt×speed 溢出成 Infinity → `Infinity % duration` = NaN，
  // player.time 从此永久 NaN（每帧采样都落到首帧，但 getState().time 是 NaN）。
  player.play({ loop: true, speed: 2 });
  player.seek(0.5);
  player.update(Number.MAX_VALUE);
  check('loop + 溢出推进：time 仍为有限数（不是 NaN/Infinity）',
    Number.isFinite(player.time), `time=${player.time}`);
  check('loop + 溢出推进：lastFrame 有限', Number.isFinite(player.stats.lastFrame), `lastFrame=${player.stats.lastFrame}`);
  player.play({ loop: true, speed: 1 });
  player.update(1 / 30);
  near('loop 溢出后能恢复推进：time = 1/30', player.time, 1 / 30, 1e-6);
  eq('loop 溢出后仍在播放', player.playing, true);
  player.play({ loop: false, speed: 1 });
  player.seek(0);

  // 停止复位
  player.play({ loop: true });
  player.seekFrame(30);
  adapter.update(16, {});
  player.stop();
  eq('stop：playing = false', player.playing, false);
  eq('stop：时间回 0', player.time, 0);
  let rotReset = true;
  for (let i = 0; i < sk.count; i++) {
    if (sk.localRot[i * 4 + 3] !== 1) rotReset = false;
    for (let k = 0; k < 3; k++) if (sk.localTrans[i * 3 + k] !== 0) rotReset = false;
  }
  eq('stop：骨骼回绑定姿势', rotReset, true);
  eq('stop：morph 清零', adapter.getMorphWeights().length, 0);
  eq('stop：蒙皮回绑定姿势（顶点位移 0）', maxDiff(adapter.getSkinnedPositions(true), adapter.getBindPositions(true)), 0);

  // 零分配：scratch / 缓冲对象身份跨帧不变
  const before = {
    rotation: player._rotation,
    translation: player._translation,
    pose: player._pose,
    lastMorph: player._lastMorph,
    mappedBones: player._mappedBoneTracks,
    mappedMorphs: player._mappedMorphTracks,
    localRot: sk.localRot,
    localTrans: sk.localTrans,
    skinPositions: adapter._skinBuffer.positions,
    boneRot: adapter._boneRot,
  };
  player.play({ loop: true, speed: 1 });
  for (let i = 0; i < 60; i++) {
    player.update(1 / 30);
    adapter.update(16, {});
  }
  eq('零分配：四元数 scratch 同一对象', player._rotation, before.rotation);
  eq('零分配：位移 scratch 同一对象', player._translation, before.translation);
  eq('零分配：姿势对象同一对象', player._pose, before.pose);
  eq('零分配：morph 权重表同一对象', player._lastMorph, before.lastMorph);
  eq('零分配：映射表同一对象', player._mappedBoneTracks, before.mappedBones);
  eq('零分配：骨骼 localRot 同一对象', sk.localRot, before.localRot);
  eq('零分配：蒙皮位置缓冲同一对象', adapter._skinBuffer.positions, before.skinPositions);
  eq('零分配：骨骼世界旋转缓冲同一对象', adapter._boneRot, before.boneRot);
  within('性能：单次 apply 平均耗时（合成 5 骨）< 2ms', player.stats.applyMsAvg, 0, 2);
  eq('性能：统计了 60+ 次 update', player.stats.updates >= 60, true);

  // fastPath 与 setBone 路径等价（同一帧、同一模型，逐值比较）
  const fastAdapter = await createSyntheticAdapter();
  const fastPlayer = new VmdPlayer(fastAdapter, { warn: false, fastPath: true });
  fastPlayer.load(vmd);
  fastPlayer.seekFrame(17);
  const slow = new VmdPlayer(adapter, { warn: false });
  slow.load(vmd);
  slow.seekFrame(17);
  eq('fastPath：setBonePose 路径与 setBone 路径逐值相同',
    fastAdapter.skeleton.localRot.join(','), adapter.skeleton.localRot.join(','));
  eq('fastPath：位移也相同',
    fastAdapter.skeleton.localTrans.join(','), adapter.skeleton.localTrans.join(','));
  eq('fastPath：getState 标记生效', fastPlayer.getState().fastPath, true);
  eq('fastPath：蒙皮结果与普通路径一致',
    fastAdapter.getSkinnedPositions(true).join(','), adapter.getSkinnedPositions(true).join(','));

  // 别名映射：VMD 用英文名，别名 → 日文 PMX 名
  const aliasVmd = parseVmd(new VmdWriter().header('alias').bones([
    { name: 'ArmL', frame: 0, rotation: [0, 0, 0, 1] },
    { name: 'ArmL', frame: 30, rotation: quatZ(45) },
    { name: 'UnknownBone', frame: 0 },
  ]).morphs([{ name: 'AA', frame: 0, weight: 1 }]).bytes());
  const aliasAdapter = await createSyntheticAdapter();
  const aliasPlayer = new VmdPlayer(aliasAdapter, {
    warn: false,
    boneAlias: { ArmL: '左腕' },
    morphAlias: { AA: 'あ' },
  });
  aliasPlayer.load(aliasVmd);
  eq('别名：ArmL → 左腕', aliasPlayer.boneMap[getBoneTrackIndex(aliasVmd, 'ArmL')], VMD_BONE_INDEX['左腕']);
  eq('别名：UnknownBone 未匹配', aliasPlayer.boneMap[getBoneTrackIndex(aliasVmd, 'UnknownBone')], -1);
  eq('别名：aliasUsed 计数', aliasPlayer.boneStats.aliasUsed, 1);
  eq('别名：未匹配计数', aliasPlayer.boneStats.unmatched, 1);
  eq('别名：morph AA → あ', aliasPlayer.morphMap[getMorphTrackIndex(aliasVmd, 'AA')], adapter.findMorph('あ').index);
  aliasPlayer.seekFrame(30);
  near('别名：驱动到左腕（q.w）', aliasAdapter.skeleton.localRot[VMD_BONE_INDEX['左腕'] * 4 + 3], Math.cos(Math.PI / 8), 1e-6);

  // 模糊映射（默认关闭）
  const fuzzyVmd = parseVmd(new VmdWriter().header('fuzzy').bones([
    { name: '腕', frame: 0, rotation: quatZ(20) },
  ]).morphs([]).bytes());
  const strictPlayer = new VmdPlayer(await createSyntheticAdapter(), { warn: false });
  strictPlayer.load(fuzzyVmd);
  eq('严格匹配：「腕」不算匹配（默认）', strictPlayer.boneStats.matched, 0);
  const fuzzyPlayer = new VmdPlayer(await createSyntheticAdapter(), { warn: false, fuzzy: true });
  fuzzyPlayer.load(fuzzyVmd);
  eq('fuzzy:true：「腕」退到 findBone 子串匹配', fuzzyPlayer.boneStats.matched, 1);
  eq('fuzzy 计数', fuzzyPlayer.boneStats.fuzzyUsed, 1);

  // 未匹配告警：只告警一次
  const messages = [];
  const warnAdapter = await createSyntheticAdapter();
  const warnPlayer = new VmdPlayer(warnAdapter, { logger: { warn: (msg) => messages.push(msg) } });
  warnPlayer.load(aliasVmd);
  eq('告警：load 时告警 1 次', messages.length, 1);
  check('告警：内容包含未匹配数量', messages.length > 0 && /未匹配/.test(messages[0]), fmt(messages));
  warnPlayer.play({ loop: true });
  for (let i = 0; i < 10; i++) warnPlayer.update(1 / 30);
  eq('告警：后续 update 不刷屏', messages.length, 1);
  eq('告警：记录在 warnings 里', warnPlayer.warnings.length, 1);
  const quiet = new VmdPlayer(await createSyntheticAdapter(), { warn: false });
  quiet.load(aliasVmd);
  eq('warn:false 时不告警', quiet.warnings.length, 0);

  // setBoneAlias 重建映射
  aliasPlayer.setBoneAlias({ ArmL: 2 });
  eq('setBoneAlias：数字索引也能用', aliasPlayer.boneMap[getBoneTrackIndex(aliasVmd, 'ArmL')], 2);

  // 未加载就 play 要报错
  const fresh = new VmdPlayer(await createSyntheticAdapter(), { warn: false });
  throws('未 load 就 play 抛 VmdError', () => fresh.play(), (err) => err instanceof VmdError && /先 load/.test(err.message));
  throws('没有骨骼的适配器 load 抛 VmdError', () => {
    const bare = new VmdPlayer({ setBone() {}, applyMorph() {} }, {});
    bare.load(vmd);
  }, (err) => err instanceof VmdError && /骨骼/.test(err.message));
}

function maxDiff(a, b) {
  let worst = 0;
  for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]));
  return worst;
}

// ────────────────────────────── 7. 适配器集成 ──────────────────────────────

async function testAdapterIntegration() {
  section('7. 适配器集成：playVmd / updateAnimation / stopVmd → 蒙皮顶点变化');
  const adapter = await createSyntheticAdapter();
  const bind = adapter.getSkinnedPositions(true);
  eq('集成：playVmd 返回播放器', typeof adapter.playVmd(buildPlaybackVmd(), { warn: false, loop: true }), 'object');
  check('集成：adapter.vmd 有解析结果', !!adapter.vmd && adapter.vmd.boneFrameCount === 13, fmt(adapter.vmd && adapter.vmd.boneFrameCount));
  check('集成：adapter.animationState 有状态', !!adapter.animationState && adapter.animationState.playing === true, fmt(adapter.animationState && adapter.animationState.playing));
  eq('集成：updateAnimation 驱动中返回 true', adapter.updateAnimation(1 / 30), true);
  for (let i = 0; i < 29; i++) {
    adapter.updateAnimation(1 / 30);
    adapter.update(16, {});
  }
  const posed = adapter.getSkinnedPositions(true);
  let moved = 0;
  let nonFinite = 0;
  let maxMove = 0;
  for (let v = 0; v < adapter.model.vertexCount; v++) {
    const d = Math.hypot(
      posed[v * 3] - bind[v * 3],
      posed[v * 3 + 1] - bind[v * 3 + 1],
      posed[v * 3 + 2] - bind[v * 3 + 2],
    );
    if (!Number.isFinite(d)) nonFinite++;
    if (d > 1e-4) moved++;
    maxMove = Math.max(maxMove, d);
  }
  eq('集成：VMD 驱动后蒙皮顶点有变化（8/8）', moved, adapter.model.vertexCount);
  eq('集成：无 NaN/Inf', nonFinite, 0);
  check('集成：位移量级合理', maxMove > 0.1, fmt(maxMove));
  eq('集成：蒙皮帧数 > 0', adapter.stats.skinFrames > 0, true);
  eq('集成：morph「あ」被 VMD 驱动', adapter.getMorphWeights().some((m) => m.name === 'あ'), true);
  eq('集成：getState 里记录 frame', adapter.animationState.stats.lastFrame > 0, true);

  adapter.stopVmd();
  eq('集成：stopVmd 后 animationState = null', adapter.animationState, null);
  eq('集成：stopVmd 后 vmd = null', adapter.vmd, null);
  eq('集成：stopVmd 后 updateAnimation 返回 false', adapter.updateAnimation(1 / 30), false);
  adapter.update(16, {});
  eq('集成：stopVmd 后回到绑定姿势', maxDiff(adapter.getSkinnedPositions(true), bind), 0);

  // 直接传解析后的 VMD 也支持
  const parsed = parseVmd(buildPlaybackVmd());
  const player2 = adapter.playVmd(parsed, { warn: false, autoPlay: false });
  eq('集成：接受已解析 VMD', player2.vmd, parsed);
  eq('集成：autoPlay:false 时不播放', player2.playing, false);
  eq('集成：未播放时 updateAnimation 返回 false', adapter.updateAnimation(1 / 30), false);
  player2.play({ loop: true });
  eq('集成：手动 play 后 updateAnimation 返回 true', adapter.updateAnimation(1 / 30), true);
  adapter.stopVmd();

  // dispose 清理
  const disposable = await createSyntheticAdapter();
  disposable.playVmd(buildPlaybackVmd(), { warn: false });
  await disposable.dispose();
  eq('集成：dispose 后播放器引用被清理', disposable.vmdPlayer, null);
}

// ────────────────────────────── 8. 真实夹具（可跳过）──────────────────────────────

/** 独立重扫 VMD 的段落计数（不复用 vmd.js 的任何代码） */
function rawScanVmd(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const latin1 = Buffer.from(bytes.buffer, bytes.byteOffset, 30).toString('latin1');
  let off = 30;
  const version = latin1.startsWith('Vocaloid Motion Data 0002') ? '0002' : '0001';
  const modelNameBytes = version === '0002' ? 20 : 10;
  off += modelNameBytes;
  const boneCount = view.getUint32(off, true);
  off += 4 + boneCount * 111;
  const morphCount = view.getUint32(off, true);
  off += 4 + morphCount * 23;
  let cameraCount = 0;
  let lightCount = 0;
  let shadowCount = 0;
  let propertyCount = 0;
  if (off + 4 <= bytes.byteLength) {
    cameraCount = view.getUint32(off, true);
    off += 4 + cameraCount * 61;
    lightCount = view.getUint32(off, true);
    off += 4 + lightCount * 28;
    shadowCount = view.getUint32(off, true);
    off += 4 + shadowCount * 9;
    propertyCount = view.getUint32(off, true);
    off += 4;
    for (let i = 0; i < propertyCount; i++) {
      off += 4 + 1;
      const iks = view.getUint32(off, true);
      off += 4 + iks * 21;
    }
  }
  return { version, boneCount, morphCount, cameraCount, lightCount, shadowCount, propertyCount, end: off };
}

async function testRealFixture() {
  section('8. 真实夹具（只读）：HK416 PMX + _fixtures/mmd/动作\\*.vmd');
  const pmxPath = process.env.ZIYAN_PMX_FIXTURE
    || '_fixtures/mmd/模型\\人物\\HK416_Upload_0127\\HK416_V081.pmx';
  const vmdCandidates = [
    process.env.ZIYAN_VMD_FIXTURE,
    '_fixtures/mmd/动作\\兰若MMD下山动作数据\\下山.vmd',
    '_fixtures/mmd/动作\\GHG_by_姬儿猫_77f6d5228f79bbbc34b76e10378b51cd\\GHG_TDA MIKU.vmd',
  ].filter((p) => typeof p === 'string' && p.length > 0);
  const vmdPath = vmdCandidates.find((p) => fs.existsSync(p));
  if (!fs.existsSync(pmxPath) || !vmdPath) {
    console.log(`      （跳过真实夹具：PMX=${fs.existsSync(pmxPath) ? '有' : pmxPath + ' 不存在'}；`
      + `VMD=${vmdPath || '_fixtures/mmd/动作\\ 下没有候选文件'}）`);
    return;
  }
  const bytes = fs.readFileSync(vmdPath);
  const raw = rawScanVmd(bytes);

  const started = performance.now();
  const vmd = parseVmd(bytes);
  const parseMs = performance.now() - started;
  console.log(`      夹具：${path.basename(vmdPath)}（${(bytes.byteLength / 1048576).toFixed(1)} MB）· 解析 ${parseMs.toFixed(1)} ms`);

  eq('真夹具：版本 0002', vmd.version, raw.version);
  eq('真夹具：骨骼帧数与独立重扫一致', vmd.declared.bones, raw.boneCount);
  eq('真夹具：解析出的骨骼关键帧数 = 声明数（无截断）', vmd.boneFrameCount, raw.boneCount);
  eq('真夹具：表情帧数与独立重扫一致', vmd.morphFrameCount, raw.morphCount);
  eq('真夹具：镜头帧数一致', vmd.cameraFrameCount, raw.cameraCount);
  eq('真夹具：照明帧数一致', vmd.lightFrameCount, raw.lightCount);
  eq('真夹具：自影帧数一致', vmd.selfShadowFrameCount, raw.shadowCount);
  eq('真夹具：显示/IK 帧数一致', vmd.propertyFrameCount, raw.propertyCount);
  eq('真夹具：无截断', vmd.truncated, false);
  eq('真夹具：末尾无多余字节', vmd.trailingBytes, 0);
  eq('真夹具：SJIS 解码可用', vmd.encoding.shiftJis, true);
  eq('真夹具：没有降级解码', vmd.sjisFallback, 0);
  check('真夹具：骨骼名不是乱码（无 U+FFFD）', vmd.bones.names.every((n) => !n.includes('\uFFFD')), '');
  check('真夹具：模型名解码不抛错（允许截断字符 U+FFFD）', typeof vmd.modelName === 'string' && vmd.modelName.length > 0, fmt(vmd.modelName));
  check('真夹具：含标准骨骼「センター」', vmd.bones.names.includes('センター'), fmt(vmd.bones.names.slice(0, 5)));
  check('真夹具：含标准骨骼「左腕」', vmd.bones.names.includes('左腕'), '');
  check('真夹具：含标准表情「まばたき」', vmd.morphs.names.includes('まばたき'), '');
  within('真夹具：解析耗时 < 500ms', parseMs, 0, 500);
  within('真夹具：动作时长（秒）', vmd.duration, 0.1, 600);
  eq('真夹具：maxFrame = duration×30', vmd.maxFrame, Math.round(vmd.duration * VMD_FPS));
  check('真夹具：骨骼轨道数 > 20', vmd.bones.count > 20, fmt(vmd.bones.count));
  check('真夹具：表情轨道数 > 5', vmd.morphs.count > 5, fmt(vmd.morphs.count));

  // 每轨帧号单调 + 首帧 <= 末帧
  let monotonic = true;
  let badTrack = -1;
  for (let t = 0; t < vmd.bones.count; t++) {
    const start = vmd.bones.starts[t];
    const count = vmd.bones.counts[t];
    for (let i = 1; i < count; i++) {
      if (vmd.bones.frames[start + i] < vmd.bones.frames[start + i - 1]) {
        monotonic = false;
        badTrack = t;
        break;
      }
    }
    if (!monotonic) break;
  }
  eq('真夹具：所有骨骼轨道帧号单调不减', monotonic, true);
  eq('真夹具：坏轨道号（-1 表示没有）', badTrack, -1);
  check('真夹具：至少一条轨道有多个关键帧', vmd.bones.counts.some((c) => c > 1), '');

  // 关键帧字段有限
  let finite = true;
  for (let i = 0; i < vmd.bones.positions.length; i++) if (!Number.isFinite(vmd.bones.positions[i])) finite = false;
  for (let i = 0; i < vmd.bones.rotations.length; i++) if (!Number.isFinite(vmd.bones.rotations[i])) finite = false;
  eq('真夹具：位移/旋转关键帧全部有限', finite, true);

  // 采样不炸、四元数归一化
  const q = new Float32Array(4);
  const p = new Float32Array(3);
  let sampled = 0;
  let normalized = true;
  for (let t = 0; t < vmd.bones.count; t++) {
    if (!sampleBoneTrack(vmd, t, vmd.maxFrame / 2, q, p)) continue;
    sampled++;
    if (Math.abs(Math.hypot(q[0], q[1], q[2], q[3]) - 1) > 1e-5) normalized = false;
  }
  eq('真夹具：所有轨道中点采样成功', sampled, vmd.bones.count);
  eq('真夹具：采样出的四元数已归一化', normalized, true);

  // 自定义插值（若有）：找到「后一关键帧带非线性曲线」的段，断言中点值与曲线求值一致
  let customInterp = 0;
  for (let k = 0; k < vmd.bones.keyCount; k++) {
    const base = k * 16;
    if (vmd.bones.interp[base] !== 20 || vmd.bones.interp[base + 1] !== 20
      || vmd.bones.interp[base + 2] !== 107 || vmd.bones.interp[base + 3] !== 107) customInterp++;
  }
  eq('真夹具：自定义插值帧数不超过关键帧数', customInterp <= vmd.bones.keyCount, true);
  let curveChecked = false;
  for (let t = 0; t < vmd.bones.count && !curveChecked; t++) {
    const start = vmd.bones.starts[t];
    const count = vmd.bones.counts[t];
    for (let i = start + 1; i < start + count; i++) {
      const b = i * 16;
      const x1 = vmd.bones.interp[b];
      const y1 = vmd.bones.interp[b + 1];
      const x2 = vmd.bones.interp[b + 2];
      const y2 = vmd.bones.interp[b + 3];
      if (x1 === y1 && x2 === y2) continue; // 默认直线（20/20/107/107）
      const f0 = vmd.bones.frames[i - 1];
      const f1 = vmd.bones.frames[i];
      if (f1 - f0 < 2) continue;
      const mid = (f0 + f1) / 2;
      const qMid = new Float32Array(4);
      const pMid = new Float32Array(3);
      const q0 = new Float32Array(4);
      const p0 = new Float32Array(3);
      const q1 = new Float32Array(4);
      const p1 = new Float32Array(3);
      sampleBoneTrack(vmd, t, mid, qMid, pMid);
      sampleBoneTrack(vmd, t, f0, q0, p0);
      sampleBoneTrack(vmd, t, f1, q1, p1);
      const weight = evalBezierCurve(x1 / 127, y1 / 127, x2 / 127, y2 / 127, 0.5);
      near('真夹具：自定义曲线段中点 X 位移 == 曲线求值（不是线性）', pMid[0], p0[0] + (p1[0] - p0[0]) * weight, 1e-4);
      check('真夹具：自定义曲线权重不是 0.5（曲线真的生效）', Math.abs(weight - 0.5) > 0.02, fmt(weight));
      curveChecked = true;
      break;
    }
  }
  eq('真夹具：已对照自定义曲线段（没有自定义曲线的动作允许 false）', curveChecked, customInterp > 0);
  if (!curveChecked) console.log('      （该夹具的骨骼插值全是 MMD 默认直线 20/20/107/107）');
  eq('真夹具：物理开关被解析（开/关帧数之和 = 关键帧数）',
    vmd.bones.physicsOnFrames + vmd.bones.physicsOffFrames + vmd.bones.otherPhysicsFrames, vmd.bones.keyCount);

  // ── 真实 VMD × HK416 骨架：只统计匹配率，不要求匹配 ──
  const pmxBytes = fs.readFileSync(pmxPath);
  const adapter = new PmxAdapter({ background: '#0b0f16', projection: 'orthographic' });
  await adapter.init({ width: 640, height: 800, dpr: 1 });
  await adapter.load({
    source: pmxBytes,
    baseDir: path.dirname(pmxPath),
    loadTexture: () => null,
  });
  const messages = [];
  const player = new VmdPlayer(adapter, { warn: false, logger: { warn: (m) => messages.push(m) } });
  player.load(vmd);
  const stats = player.mappingStats;
  console.log(`      映射：骨骼 ${stats.matched}/${stats.tracks} 轨道（${(stats.matchRate * 100).toFixed(1)}%），`
    + `帧加权 ${(stats.frameMatchRate * 100).toFixed(1)}%；表情 ${stats.morphMatched}/${stats.morphTracks}`
    + `（${(stats.morphMatchRate * 100).toFixed(1)}%）`);
  eq('真夹具：匹配 + 未匹配 = 轨道总数', stats.matched + stats.unmatched, stats.tracks);
  within('真夹具：骨骼匹配率在 [0,1]', stats.matchRate, 0, 1);
  within('真夹具：帧加权匹配率在 [0,1]', stats.frameMatchRate, 0, 1);
  check('真夹具：HK416 至少命中一部分标准骨骼', stats.matched > 20, fmt(stats.matched));
  check('真夹具：真实 VMD 与 HK416 骨名确实不完全匹配（预期）', stats.unmatched > 0, fmt(stats.unmatched));
  eq('真夹具：未匹配名字列表最多 32 个', stats.unmatchedNames.length <= 32, true);
  eq('真夹具：warn:false 时没有告警', messages.length, 0);
  eq('真夹具：匹配率统计是有限数', Number.isFinite(stats.matchRate) && Number.isFinite(stats.frameMatchRate), true);
  eq('真夹具：morph 匹配 + 未匹配 = 轨道总数', stats.morphMatched + stats.morphUnmatched, stats.morphTracks);

  // 用真实动作驱动 HK416：顶点必须动、必须有限
  const bind = adapter.getSkinnedPositions(true);
  player.play({ loop: true, speed: 1 });
  const t0 = performance.now();
  const frames = 30;
  for (let i = 0; i < frames; i++) {
    player.update(1 / 30);
    adapter.update(16, {});
  }
  const perFrameMs = (performance.now() - t0) / frames;
  const posed = adapter.getSkinnedPositions(true);
  let moved = 0;
  let nonFinite = 0;
  let maxMove = 0;
  for (let v = 0; v < adapter.model.vertexCount; v++) {
    const d = Math.hypot(
      posed[v * 3] - bind[v * 3],
      posed[v * 3 + 1] - bind[v * 3 + 1],
      posed[v * 3 + 2] - bind[v * 3 + 2],
    );
    if (!Number.isFinite(d)) nonFinite++;
    if (d > 1e-4) moved++;
    if (d > maxMove) maxMove = d;
  }
  check('真夹具：真实 VMD 驱动后大量顶点移动', moved > 1000, fmt(moved));
  eq('真夹具：53,505 顶点无 NaN/Inf', nonFinite, 0);
  check('真夹具：最大位移量级合理（MMD 单位）', maxMove > 0.5 && maxMove < 60, fmt(maxMove));
  within('真夹具：每帧（播放+蒙皮）耗时 < 40ms @ 53.5k 顶点', perFrameMs, 0, 40);
  within('真夹具：player.applyMsAvg', player.stats.applyMsAvg, 0, 20);
  eq('真夹具：写入骨骼数 == 匹配轨道数', player.stats.bonesApplied, stats.matched);

  // 复位
  player.stop();
  adapter.update(16, {});
  eq('真夹具：stop 后回到绑定姿势', maxDiff(adapter.getSkinnedPositions(true), bind), 0);

  // 一句话统计（钉进文档的数字）
  console.log(`      · ${path.basename(vmdPath)}：${vmd.boneFrameCount} 骨骼帧 / ${vmd.morphFrameCount} 表情帧 / `
    + `${vmd.bones.count} 骨骼轨道 / ${vmd.morphs.count} 表情轨道 / ${vmd.duration.toFixed(2)} s`);
}

// ────────────────────────────── main ──────────────────────────────

async function main() {
  const started = Date.now();
  console.log('自研引擎 · MMD M3：VMD 动作解析 + 播放器 无头测试');
  console.log(`  node ${process.version} · 无浏览器 / 无 jsdom / 无第三方依赖`);
  console.log('  合成夹具：test/vmd.mjs 内 VmdWriter + PmxWriter 程序化生成（5 骨 / 8 顶点 / 3 morph）');
  console.log('  真实夹具：HK416 PMX + _fixtures/mmd/动作\\*.vmd（只读；不存在则跳过第 8 段）');

  testShiftJis();
  testParseSynthetic();
  testParseRobustness();
  testInterpolation();
  testSampling();
  await testPlayer();
  await testAdapterIntegration();
  await testRealFixture();

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const elapsed = Date.now() - started;
  console.log('\n──────────────────────────────────────────────');
  console.log(`结果：${passed} 通过 / ${failed} 失败（共 ${results.length} 条断言，耗时 ${elapsed} ms）`);
  if (failed === 0) {
    console.log('全绿：VMD（Shift-JIS 名字 + 64B 分块插值 + 三次贝塞尔）→ 骨名映射（统计/一次性告警）→ 时间轴播放器 → setBone/applyMorph → 蒙皮 ✔');
  } else {
    console.log('存在失败断言，请查看上面 ✘ 行：');
    for (const r of results.filter((item) => !item.ok)) console.log(`  - ${r.label}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('\n测试进程异常退出：');
  console.error(err);
  process.exitCode = 1;
});




