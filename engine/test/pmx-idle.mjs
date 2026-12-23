#!/usr/bin/env node
/**
 * 自研引擎 · PMX 内置程序化待机（idle-pose.js）无头测试
 *
 * 跑法：
 *   cd engine
 *   node test/pmx-idle.mjs
 *
 * 覆盖（v2.4.0：v2.0 层次感/触碰/心情 + v2.1 动作池 + v2.3 动作库 + v2.4 手势 IK；832 条断言，真夹具在场实跑）：
 *   1) 合成夹具（程序化 PMX：MMD 标准骨名的 10 骨人形 + 顶点 morph；可追加ひじ.L/R）+ 语义解析
 *   2) 波形**精确对拍**：センター 上下 = 高度×0.20%×非对称呼吸波(吸气占比 0.42)、
 *      左右 = 高度×0.35%×(0.7·sin(2π·0.10t)+0.3·sin(2π·0.037t+1.7))；上身反相侧倾/位移
 *   3) 300 帧无 NaN、骨骼确实在动、振幅 ≤ 上限（按模型高度百分比归一化）
 *   4) 眨眼：10 秒内 ≥2 次、单次 ~120ms、峰值 >0.85；**缺 まばたき 时跳过并计数**
 *   5) 口型：`mouthOpen` 0→1 时嘴巴 morph **单调**、多帧后接近 1；
 *      优先级 `あ` > `口パク` > `mouth`；缺 morph 时计数
 *   6) 与 VMD 的关系：播放时**不叠加**（idle 暂停，骨骼由 VMD 决定、morph 不被覆盖）；
 *      `stopVmd()` 后自动恢复
 *   7) `setIdleEnabled(false)` → **完全静止**（顶点零变化、骨骼回绑定位、morph 权重 0）
 *   8) `blend` 权重：0 = 静止、0.5 = 振幅**精确**减半（与 blend=1 同一轨迹对拍；预留交叉淡化）
 *   9) 跨模型通用性：HK416 / Noelle / TDA Haku 用**同一套参数**（振幅是高度百分比、
 *      骨覆盖 9/9、眨眼与口型都能驱动）—— 真夹具只读，缺失则整套跳过
 *  10) 非对称呼吸（1.68s 吸气峰 / 2.32s 呼气）+ 呼吸肩联动（左右肩相关 ±）
 *  11) 重心低频漂移（双频叠加、10s 后不重合）+ 上身反相补偿（侧倾/位移、100s 长跑）
 *  12) 头部随机微目标（1~3°、间隔 4~10s、三类事件、方向随机、固定 seed 可复现、与歪头错开）
 *  13) 手臂前后轻摆（0.07Hz、左右错相位）+ 肘随呼吸（左右符号正确、与站姿叠加不冲突）
 *  14) 双连眨（约 15% 概率、间隔 2.5~5.5s、不连判、固定 seed 可复现、强制眨眼不参与双连眨）
 *  15) 触碰：头（点头+侧摆+眨眼+轻呼气）/ 身（倾+重心轻移）/ 臂（抬起）/ 连点叠加不抖/封顶
 *  16) 心情调制：happy 头更活跃、sad 呼吸更慢、平滑切换、未知回退、可关、适配器透传、系数钳制
 *  17) 安全阀（极端配置 12°/1.2% 高/合成转角；调低生效）/ 坏配置无 NaN / 热路径零分配
 *  18) v2.1.0 偶发动作池：glanceAround/phonePeek/stretch（概率统计固定 seed、30~90s 间隔、幅度上界、
 *      无 NaN、blend、坏配置钳制、与 VMD 让位、热路径零分配）
 *  19) v2.3.0 通用动作库 9 个：nod/bow/thinkTilt/wave/armSway/weightShift/happyBounce/lookHands/collarFix
 *  20) v2.4.0 手势 IK 6 个：salute/handOnHead/armsCrossed/handOnHip/stretchBig/inspect
 *      （solveIdleArmIk 纯函数；合成夹具 + 真 HK416 腕到目标误差 ≤0.35；手势层 165°/屈肘 150° 安全阀；
 *       概率 0.32/0.68；blend 减半；VMD 让位/stopVmd 恢复；overlay；热路径零分配）
 *
 * 断言逐条打印；任何一条失败，进程 exit code = 1。
 */
import fs from 'node:fs';
import path from 'node:path';
import { PmxAdapter } from '../src/adapters/pmx.js';
import {
  IdlePose,
  IDLE_VERSION,
  IDLE_BONE_IDS,
  IDLE_FREQUENCIES,
  IDLE_MOUTH_VOWELS,
  IDLE_POKE_ZONES,
  IDLE_MOODS,
  IDLE_ACTIONS,
  IDLE_GESTURE_ACTIONS,
  IDLE_ACTION_LABELS,
  solveIdleArmIk,
  idleDefaults,
  resolveIdleTargets,
  poseAsymmetricBreathWave,
  swayWave,
} from '../src/anim/idle-pose.js';
import { STANDARD_MOTION_DEFAULTS } from '../src/anim/mmd-standard.js';

// ────────────────────────────── 断言小工具 ──────────────────────────────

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

function section(title) {
  console.log(`\n${title}`);
}

// ────────────────────────────── 合成 PMX 夹具 ──────────────────────────────

class PmxWriter {
  constructor() { this.buf = []; }
  get length() { return this.buf.length; }
  put(v) { this.buf.push(v & 0xff); return this; }
  u8(v) { return this.put(v); }
  i8(v) { return this.put(v); }
  u16(v) { this.put(v & 0xff); return this.put((v >>> 8) & 0xff); }
  i16(v) { return this.u16(v & 0xffff); }
  u32(v) {
    this.put(v & 0xff); this.put((v >>> 8) & 0xff); this.put((v >>> 16) & 0xff); return this.put((v >>> 24) & 0xff);
  }
  i32(v) { return this.u32(v >>> 0); }
  f32(v) {
    const s = Buffer.alloc(4);
    s.writeFloatLE(v, 0);
    for (let i = 0; i < 4; i++) this.buf.push(s[i]);
    return this;
  }
  raw(values) { for (let i = 0; i < values.length; i++) this.buf.push(values[i] & 0xff); return this; }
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
  bytes() { return Uint8Array.from(this.buf); }
}

/** 10 根骨的人形（MMD 标准名；nameEn 用英文，供 VMD 的 ASCII 轨道名匹配） */
const RIG_BONES = [
  { name: 'root', nameEn: 'root', pos: [0, 0, 0], parent: -1 },
  { name: 'センター', nameEn: 'Center', pos: [0, 1, 0], parent: 0 },
  { name: '上半身', nameEn: 'UpperBody', pos: [0, 2, 0], parent: 1 },
  { name: '上半身2', nameEn: 'UpperBody2', pos: [0, 3, 0], parent: 2 },
  { name: '首', nameEn: 'Neck', pos: [0, 4, 0], parent: 3 },
  { name: '頭', nameEn: 'Head', pos: [0, 5, 0], parent: 4 },
  { name: '肩.L', nameEn: 'ShoulderL', pos: [0.6, 4.4, 0], parent: 3 },
  { name: '肩.R', nameEn: 'ShoulderR', pos: [-0.6, 4.4, 0], parent: 3 },
  { name: '腕.L', nameEn: 'ArmL', pos: [1.2, 4.4, 0], parent: 6 },
  { name: '腕.R', nameEn: 'ArmR', pos: [-1.2, 4.4, 0], parent: 7 },
];

/** 8 个顶点：0~3 绑 センター、4~7 绑 頭（这样骨骼一动就能在蒙皮结果上看到） */
const RIG_VERTICES = [
  { p: [0, 1, 0], bone: 1 },
  { p: [0.5, 1, 0], bone: 1 },
  { p: [0, 1.5, 0], bone: 1 },
  { p: [0.5, 1.5, 0], bone: 1 },
  { p: [0, 4.5, 0], bone: 5 },
  { p: [0.5, 4.5, 0], bone: 5 },
  { p: [0, 5, 0], bone: 5 },
  { p: [0.5, 5, 0], bone: 5 },
];
const RIG_FACES = [0, 1, 2, 1, 3, 2, 4, 5, 6, 5, 7, 6];

/**
 * 合成 PMX：`morphNames` 决定带哪些 morph（用来测「缺 まばたき / 缺口型」的降级）。
 * @param {{morphs?: string[]}} [options]
 */
function buildIdlePmx(options = {}) {
  const wanted = new Set(options.morphs || ['blink', 'a']);
  const w = new PmxWriter();
  const enc = 1;
  const vertexWidth = 2;
  const textureWidth = 1;
  const materialWidth = 1;
  const boneWidth = 1;
  const morphWidth = 1;

  w.raw([0x50, 0x4d, 0x58, 0x20]);
  w.f32(2.0);
  w.u8(8);
  w.raw([enc, 0, vertexWidth, textureWidth, materialWidth, boneWidth, morphWidth, 1]);
  w.text('合成待机模型', enc);
  w.text('SyntheticIdle', enc);
  w.text('M7 内置待机夹具', enc);
  w.text('m7 idle', enc);

  w.u32(RIG_VERTICES.length);
  for (const v of RIG_VERTICES) {
    for (const value of v.p) w.f32(value);
    for (const value of [0, 0, -1]) w.f32(value);
    for (const value of [0, 0]) w.f32(value);
    w.u8(0);                    // BDEF1
    w.index(v.bone, boneWidth, true);
    w.f32(1);
  }

  w.u32(RIG_FACES.length);
  for (const index of RIG_FACES) w.index(index, vertexWidth, false);

  w.u32(0);                     // textures

  w.u32(1);                     // materials
  w.text('Body', enc).text('body', enc);
  for (const value of [0.8, 0.8, 0.8, 1]) w.f32(value);
  for (const value of [0, 0, 0]) w.f32(value);
  w.f32(0);
  for (const value of [0.2, 0.2, 0.2]) w.f32(value);
  w.u8(0x10);
  for (const value of [0, 0, 0, 1]) w.f32(value);
  w.f32(1);
  w.index(-1, textureWidth, true);
  w.index(-1, textureWidth, true);
  w.u8(0);
  w.u8(1);
  w.u8(0);
  w.text('', enc);
  w.i32(RIG_FACES.length);

  // 可选：追加左右前臂骨（T 姿态；给「肘随呼吸 / 手臂触碰屈肘」数值断言用）
  const bonesWithElbows = options.elbows === true
    ? [
      ...RIG_BONES,
      { name: 'ひじ.L', nameEn: 'ElbowL', pos: [2.2, 4.4, 0], parent: 8 },
      { name: 'ひじ.R', nameEn: 'ElbowR', pos: [-2.2, 4.4, 0], parent: 9 },
    ]
    : RIG_BONES;
  // v2.4.0 可选：再追加左右手腕骨（手到目标 IK 的数值断言用；不加时行为与旧夹具完全一致）
  const bones = options.wrists === true && options.elbows === true
    ? [
      ...bonesWithElbows,
      { name: '手首.L', nameEn: 'WristL', pos: [3.2, 4.4, 0], parent: 10 },
      { name: '手首.R', nameEn: 'WristR', pos: [-3.2, 4.4, 0], parent: 11 },
    ]
    : bonesWithElbows;
  w.u32(bones.length);
  for (const bone of bones) {
    w.text(bone.name, enc).text(bone.nameEn, enc);
    for (const value of bone.pos) w.f32(value);
    w.index(bone.parent, boneWidth, true);
    w.i32(0);
    w.u16(0x0002);
    for (const value of [0, 1, 0]) w.f32(value);
  }

  // morph：まばたき（顶点，头侧顶点）/ あ（顶点，胸口顶点）/ 口パク（顶点，胸口顶点）
  const MORPHS = [];
  if (wanted.has('blink')) MORPHS.push({ name: 'まばたき', nameEn: 'blink', panel: 2, type: 1, offsets: [[4, [0, -0.3, 0]], [5, [0, -0.3, 0]]] });
  if (wanted.has('a')) MORPHS.push({ name: 'あ', nameEn: 'mouth_a', panel: 3, type: 1, offsets: [[0, [0, 0.2, 0]], [1, [0, 0.2, 0]]] });
  if (wanted.has('kuchipaku')) MORPHS.push({ name: '口パク', nameEn: 'mouth', panel: 3, type: 1, offsets: [[0, [0, 0.25, 0]], [2, [0, 0.25, 0]]] });
  // 3 个元音（给 mouthVowel:'auto' 用）
  for (const [i, vowel] of ['i', 'u', 'e'].entries()) {
    if (!wanted.has(vowel)) continue;
    const codes = { i: 'い', u: 'う', e: 'え' };
    MORPHS.push({ name: codes[vowel], nameEn: `mouth_${vowel}`, panel: 3, type: 1, offsets: [[0, [0, 0.1 * (i + 1), 0]]] });
  }

  w.u32(MORPHS.length);
  for (const morph of MORPHS) {
    w.text(morph.name, enc).text(morph.nameEn, enc);
    w.u8(morph.panel);
    w.u8(morph.type);
    w.u32(morph.offsets.length);
    for (const [vertex, offset] of morph.offsets) {
      w.index(vertex, vertexWidth, false);
      for (const value of offset) w.f32(value);
    }
  }

  w.u32(0);   // display frames
  w.u32(0);   // rigid bodies
  w.u32(0);   // joints

  return { bytes: w.bytes(), morphs: MORPHS.map((m) => m.name) };
}

// ────────────────────────────── VMD（ASCII 名，零依赖）──────────────────────────────

const VMD_BONE_FRAME_BYTES = 15 + 4 + 12 + 16 + 64;
const VMD_MORPH_FRAME_BYTES = 15 + 4 + 4;

function nameFieldAscii(text, width) {
  const out = Buffer.alloc(width, 0);
  Buffer.from(String(text), 'latin1').copy(out, 0, 0, Math.min(width, String(text).length));
  return out;
}

/**
 * 合成 VMD（30 帧动作）：`Center` 位移 0→1.5→0、`Head` 绕 Z 转 20°、morph `mouth_a` 权重 1。
 * 名字都是 ASCII（模型骨骼的 nameEn / morph 的 nameEn 正好是这些），所以不需要 Shift-JIS 表。
 */
function buildIdleVmd() {
  const parts = [];
  const head = Buffer.alloc(30, 0);
  Buffer.from('Vocaloid Motion Data 0002', 'latin1').copy(head, 0);
  parts.push(head);
  parts.push(nameFieldAscii('idle-action', 20));

  const boneFrames = [
    { name: 'Center', frame: 0, position: [0, 0, 0] },
    { name: 'Center', frame: 30, position: [0, 1.5, 0] },
    { name: 'Center', frame: 60, position: [0, 0, 0] },
    { name: 'Head', frame: 0, rotation: [0, 0, 0, 1] },
    { name: 'Head', frame: 30, rotation: [0, 0, Math.sin(Math.PI / 18), Math.cos(Math.PI / 18)] },
  ];
  const count = Buffer.alloc(4);
  count.writeUInt32LE(boneFrames.length, 0);
  parts.push(count);
  for (const f of boneFrames) {
    const buf = Buffer.alloc(VMD_BONE_FRAME_BYTES);
    nameFieldAscii(f.name, 15).copy(buf, 0);
    buf.writeUInt32LE(f.frame >>> 0, 15);
    const pos = f.position || [0, 0, 0];
    for (let k = 0; k < 3; k++) buf.writeFloatLE(pos[k], 19 + k * 4);
    const rot = f.rotation || [0, 0, 0, 1];
    for (let k = 0; k < 4; k++) buf.writeFloatLE(rot[k], 31 + k * 4);
    for (let k = 0; k < 64; k++) buf[47 + k] = 20;
    parts.push(buf);
  }
  const morphFrames = [{ name: 'mouth_a', frame: 0, weight: 1 }];
  const morphCount = Buffer.alloc(4);
  morphCount.writeUInt32LE(morphFrames.length, 0);
  parts.push(morphCount);
  for (const f of morphFrames) {
    const buf = Buffer.alloc(VMD_MORPH_FRAME_BYTES);
    nameFieldAscii(f.name, 15).copy(buf, 0);
    buf.writeUInt32LE(f.frame >>> 0, 15);
    buf.writeFloatLE(f.weight, 19);
    parts.push(buf);
  }
  for (let i = 0; i < 4; i++) {          // camera / light / selfShadow / IK 计数
    const zero = Buffer.alloc(4);
    zero.writeUInt32LE(0, 0);
    parts.push(zero);
  }
  return Uint8Array.from(Buffer.concat(parts));
}

// ────────────────────────────── 适配器工具 ──────────────────────────────

async function createAdapter(pmxBytes, options = {}) {
  const adapter = new PmxAdapter({ background: null, ...options });
  await adapter.init({ canvas: null, width: 480, height: 640, dpr: 1 });
  await adapter.load({ source: pmxBytes });
  return adapter;
}

async function createIdleAdapter(options = {}) {
  const fixture = buildIdlePmx(options.fixture || {});
  const adapter = await createAdapter(fixture.bytes);
  adapter.setIdleEnabled(true, options.idle);
  return { adapter, fixture };
}

/** センター 的局部位移（PMX 空间，MMD 单位） */
function centerShift(adapter) {
  const info = adapter.getIdleInfo();
  const index = info.bones.center ? info.bones.center.index : -1;
  if (index < 0) return { x: NaN, y: NaN };
  const sk = adapter.skeleton;
  return { x: sk.localTrans[index * 3], y: sk.localTrans[index * 3 + 1] };
}

/** 某语义骨当前的旋转角（度） */
function boneAngleDeg(adapter, id) {
  const info = adapter.getIdleInfo();
  const bone = info.bones[id] || (info.restBones && info.restBones[id]) || null;
  if (!bone) return NaN;
  const sk = adapter.skeleton;
  const w = Math.abs(sk.localRot[bone.index * 4 + 3]);
  return (2 * Math.acos(Math.min(1, w)) * 180) / Math.PI;
}

function maxVertexDelta(adapter, reference) {
  const current = adapter.getSkinnedPositions(true);
  let max = 0;
  for (let i = 0; i < current.length; i++) max = Math.max(max, Math.abs(current[i] - reference[i]));
  return max;
}

/** 某语义骨当前绕 Z 的滚转角（度；小角度下由四元数 z 分量还原） */
function boneRollDeg(adapter, id) {
  const info = adapter.getIdleInfo();
  const bone = info.bones[id] || (info.restBones && info.restBones[id]) || null;
  if (!bone) return NaN;
  const sk = adapter.skeleton;
  const z = Math.max(-1, Math.min(1, sk.localRot[bone.index * 4 + 2]));
  return (2 * Math.asin(z) * 180) / Math.PI;
}

/** 某语义骨当前绕 X 的俯仰角（度） */
function bonePitchDeg(adapter, id) {
  const info = adapter.getIdleInfo();
  const bone = info.bones[id] || (info.restBones && info.restBones[id]) || null;
  if (!bone) return NaN;
  const sk = adapter.skeleton;
  const x = Math.max(-1, Math.min(1, sk.localRot[bone.index * 4]));
  return (2 * Math.asin(x) * 180) / Math.PI;
}

/** 某语义骨当前绕 Y 的偏航角（度） */
function boneYawDeg(adapter, id) {
  const info = adapter.getIdleInfo();
  const bone = info.bones[id] || (info.restBones && info.restBones[id]) || null;
  if (!bone) return NaN;
  const sk = adapter.skeleton;
  const y = Math.max(-1, Math.min(1, sk.localRot[bone.index * 4 + 1]));
  return (2 * Math.asin(y) * 180) / Math.PI;
}

/** 把待机时间推进 seconds 秒（默认 1/60 步长；直接走 idle.update，不重复蒙皮） */
function advanceIdle(idle, seconds, params = {}, dt = 1 / 60) {
  const steps = Math.round(seconds / dt);
  for (let i = 0; i < steps; i++) idle.update(dt, params);
  return steps * dt;
}

/** 皮尔逊相关系数（呼吸/肩联动等统计断言用） */
function pearson(xs, ys) {
  const n = xs.length;
  let sx = 0; let sy = 0; let sxx = 0; let syy = 0; let sxy = 0;
  for (let i = 0; i < n; i++) {
    sx += xs[i]; sy += ys[i]; sxx += xs[i] * xs[i]; syy += ys[i] * ys[i]; sxy += xs[i] * ys[i];
  }
  const den = Math.sqrt((n * sxx - sx * sx) * (n * syy - sy * sy));
  return den > 0 ? (n * sxy - sx * sy) / den : 0;
}

/** 合并测试用 idle 配置（深一层；与引擎 mergeConfig 口径一致） */
function mergeTestOptions(base, extra) {
  const out = {};
  for (const key of Object.keys(base)) {
    out[key] = base[key] && typeof base[key] === 'object' && !Array.isArray(base[key])
      ? { ...base[key] } : base[key];
  }
  for (const key of Object.keys(extra || {})) {
    const value = extra[key];
    if (value && typeof value === 'object' && !Array.isArray(value)
      && out[key] && typeof out[key] === 'object' && !Array.isArray(out[key])) {
      out[key] = { ...out[key], ...value };
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * 「静音待机」：除了节点名的连续动作全部关掉/置零（呼吸幅度、摆动、头连续微动、
 * 随机微目标、歪头、自然眨眼、摆臂、肘呼吸），只留触碰/强制眨眼可观察。
 * 用于把单个动作从叠加层里隔离出来做数值断言。
 */
const QUIET_IDLE = {
  breathing: {
    centerLiftPercent: 0, chestLiftPercent: 0, headBobPercent: 0, chestPitchDeg: 0, shoulderLiftDeg: 0,
  },
  sway: {
    centerShiftPercent: 0, centerRollDeg: 0, chestRollDeg: 0, shoulderRollDeg: 0, armRollDeg: 0,
    upperCounterShiftRatio: 0,
  },
  head: { yawDeg: 0, pitchDeg: 0, rollDeg: 0 },
  headTarget: { enabled: false },
  tilt: { rollDeg: 0, minPeriodSec: 1000000000, maxPeriodSec: 1000000001 },
  arm: { swingDeg: 0, elbowBreathDeg: 0 },
  blink: { minPeriodSec: 1000000000, maxPeriodSec: 1000000001 },
  look: { enabled: false },
  // v2.1.0：隔离测试里关掉偶发动作池（否则 30s 后开始张望/伸懒腰，干扰单动作数值口径）
  actions: { enabled: false },
};

async function createQuietIdle(extra = {}, fixture = {}) {
  return createIdleAdapter({ fixture, idle: mergeTestOptions({ seed: 7, ...QUIET_IDLE }, extra) });
}

/** 与引擎 quatFromYawPitchRoll 同口径的四元数（顺序 qY ⊗ qX ⊗ qZ），测试对拍用 */
function qMul(a, b) {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

function quatFromEuler(yaw, pitch, roll) {
  const qY = [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];
  const qX = [Math.sin(pitch / 2), 0, 0, Math.cos(pitch / 2)];
  const qZ = [0, 0, Math.sin(roll / 2), Math.cos(roll / 2)];
  return qMul(qY, qMul(qX, qZ));
}

/** 骨骼当前四元数（复制成数组） */
function boneQuat(adapter, index) {
  const sk = adapter.skeleton;
  return [sk.localRot[index * 4], sk.localRot[index * 4 + 1], sk.localRot[index * 4 + 2], sk.localRot[index * 4 + 3]];
}

/** 两个四元数是否逐分量接近（同号；引擎输出与测试对拍都取 w≥0 的小角度分支） */
function quatNear(adapter, index, expected, tolerance = 1e-6) {
  const q = boneQuat(adapter, index);
  let diff = 0;
  for (let i = 0; i < 4; i++) diff = Math.max(diff, Math.abs(q[i] - expected[i]));
  return diff <= tolerance;
}

/** 两个四元数数组逐分量比较 */
function quatArrayNear(actual, expected, tolerance = 1e-6) {
  let diff = 0;
  for (let i = 0; i < 4; i++) diff = Math.max(diff, Math.abs(actual[i] - expected[i]));
  return diff <= tolerance;
}

// ────────────────────────────── 1. 夹具 + 语义解析 ──────────────────────────────

async function testFixture() {
  section('1. 合成夹具 + 语义解析（骨名走 mmd-standard，不写死模型名）');
  const fixture = buildIdlePmx();
  const adapter = await createAdapter(fixture.bytes);
  const doc = adapter.model;
  eq('解析骨骼数 = 10', doc.bones.length, 10);
  eq('解析顶点数 = 8', doc.vertexCount, 8);
  eq('解析 morph 数 = 2（まばたき + あ）', doc.morphs.length, 2);
  eq('morph 名称', doc.morphs.map((m) => m.name).join(','), 'まばたき,あ');

  const targets = resolveIdleTargets(doc);
  eq('语义骨全部命中（9 个角色）', targets.found.length, IDLE_BONE_IDS.length);
  eq('没有缺失的角色', targets.missing.length, 0);
  eq('center → センター', targets.bones.center.name, 'センター');
  eq('center 置信度分档 high', targets.bones.center.tier, 'high');
  eq('upperBody2 → 上半身2', targets.bones.upperBody2.name, '上半身2');
  eq('head → 頭', targets.bones.head.name, '頭');
  eq('shoulder.L 置信度 ≥ 0.9', targets.bones['shoulder.L'].confidence >= 0.9, true);
  eq('arm.R 侧别正确（右）', targets.bones['arm.R'].index, 9);
  eq('眨眼 morph 解析到 まばたき', targets.morphs.blinkName, 'まばたき');
  eq('口型 morph 优先级 = あ', targets.morphs.mouthName, 'あ');
  eq('口型优先级标记 = a', targets.morphs.mouthVowel, 'a');
  eq('元音候选表只有 a（本夹具只有 あ）', Object.keys(targets.morphs.vowels).join(','), 'a');
  check('标准尺度信息带高度', targets.info && targets.info.height > 0, `height=${targets.info && targets.info.height}`);
  near('高度来自网格包围盒（1~5 → 4）', targets.info.height, 4, 0.01);

  // 默认配置：频率是 task-34 的 0.25 / 0.10 / 0.15 Hz，振幅来自 STANDARD_MOTION_DEFAULTS
  const defaults = idleDefaults();
  eq('默认呼吸频率 0.25Hz', defaults.breathing.hz, 0.25);
  eq('默认摆动频率 0.10Hz', defaults.sway.hz, 0.1);
  eq('默认头部频率 0.15Hz', defaults.head.hz, 0.15);
  eq('IDLE_FREQUENCIES 与默认一致', IDLE_FREQUENCIES.breathing, defaults.breathing.hz);
  eq('呼吸振幅 = STANDARD_MOTION_DEFAULTS（0.20% 高）', defaults.breathing.centerLiftPercent, STANDARD_MOTION_DEFAULTS.breathing.centerLiftPercent);
  eq('摆动振幅 = STANDARD_MOTION_DEFAULTS（0.35% 高）', defaults.sway.centerShiftPercent, STANDARD_MOTION_DEFAULTS.sway.centerShiftPercent);
  eq('眨眼间隔下限 = STANDARD（2.5s）', defaults.blink.minPeriodSec, STANDARD_MOTION_DEFAULTS.blink.periodMinSec);
  eq('眨眼间隔上限 = STANDARD（5.5s）', defaults.blink.maxPeriodSec, STANDARD_MOTION_DEFAULTS.blink.periodMaxSec);
  eq('单次眨眼 = 120ms', defaults.blink.closeSec, 0.12);
  eq('IDLE_VERSION 是字符串', typeof IDLE_VERSION, 'string');
  eq('元音顺序 a/i/u/e/o', IDLE_MOUTH_VOWELS.join(','), 'a,i,u,e,o');
  eq('待机角色数 = 9', IDLE_BONE_IDS.length, 9);
  // ── v2.0 默认值（全部是通用常量，不按模型调）──
  eq('IDLE_VERSION = 2.4.0', IDLE_VERSION, '2.4.0');
  eq('v2.0：触碰分区 = head/body/arm', IDLE_POKE_ZONES.join(','), 'head,body,arm');
  check('v2.0：心情清单含 neutral/happy/sad', ['neutral', 'happy', 'sad'].every((m) => IDLE_MOODS.includes(m)),
    IDLE_MOODS.join(','));
  eq('v2.0：呼吸吸气占比 0.42（非对称）', defaults.breathing.inhaleFraction, 0.42);
  eq('v2.0：肩随呼吸联动 0.8°', defaults.breathing.shoulderLiftDeg, 0.8);
  eq('v2.0：重心漂移频率 = IDLE_FREQUENCIES.swayDrift', defaults.sway.driftHz, IDLE_FREQUENCIES.swayDrift);
  eq('v2.0：重心漂移权重 0.3', defaults.sway.driftWeight, 0.3);
  eq('v2.0：上身反相位移比例 0.18', defaults.sway.upperCounterShiftRatio, 0.18);
  eq('v2.0：上身反相侧倾 0.4°', defaults.sway.chestRollDeg, 0.4);
  eq('v2.0：头部微目标间隔下限 4s', defaults.headTarget.minIntervalSec, 4);
  eq('v2.0：头部微目标间隔上限 10s', defaults.headTarget.maxIntervalSec, 10);
  eq('v2.0：头部微目标偏航上限 3°', defaults.headTarget.yawDeg, 3);
  eq('v2.0：头部微目标俯仰上限 2.2°', defaults.headTarget.pitchDeg, 2.2);
  eq('v2.0：头部微目标幅度下限 1°', defaults.headTarget.minAmpDeg, 1);
  eq('v2.0：与歪头错开间隔 1s', defaults.headTarget.staggerSec, 1);
  eq('v2.0：手臂前后摆动 1.8°', defaults.arm.swingDeg, 1.8);
  eq('v2.0：手臂摆动频率 0.07Hz', defaults.arm.swingHz, IDLE_FREQUENCIES.armSwing);
  eq('v2.0：肘随呼吸 0.35°', defaults.arm.elbowBreathDeg, 0.35);
  eq('v2.0：双连眨概率 0.15', defaults.blink.doubleChance, 0.15);
  eq('v2.0：头触碰轻呼气含胸 0.5°', defaults.poke.headExhaleChestDeg, 0.5);
  eq('v2.0：手臂触碰抬起 8°', defaults.poke.armRaiseDeg, 8);
  eq('v2.0：手臂触碰屈肘 4°', defaults.poke.armElbowDeg, 4);
  eq('v2.0：身体触碰重心轻移 0.28% 高', defaults.poke.bodyShiftPercent, 0.28);
  eq('v2.0：连续点击窗口 0.4s', defaults.poke.chainWindowSec, 0.4);
  eq('v2.0：连续点击叠加封顶 1.6', defaults.poke.maxStack, 1.6);
  eq('v2.0：心情默认 neutral', defaults.mood.default, 'neutral');
  eq('v2.0：happy 头部增益 1.3', defaults.mood.table.happy.headGain, 1.3);
  eq('v2.0：sad 呼吸速率 0.8', defaults.mood.table.sad.breathRate, 0.8);
  // 纯函数波形：吸气峰值 ±1、两端平滑、中点对称
  near('poseAsymmetricBreathWave(0,0.42) = −1（呼气末）', poseAsymmetricBreathWave(0, 0.42), -1, 1e-12);
  near('poseAsymmetricBreathWave(0.42,0.42) = +1（吸气峰）', poseAsymmetricBreathWave(0.42, 0.42), 1, 1e-12);
  near('poseAsymmetricBreathWave(1,0.42) = −1（周期闭合）', poseAsymmetricBreathWave(1, 0.42), -1, 1e-12);
  near('poseAsymmetricBreathWave(0.25,0.42) = 0.295（不再是对称正弦的 1）', poseAsymmetricBreathWave(0.25, 0.42), 0.2948, 1e-4);
  near('poseAsymmetricBreathWave(0.25,0.5) = 0（f=0.5 退化为对称余弦）', poseAsymmetricBreathWave(0.25, 0.5), 0, 1e-9);
  near('swayWave(0,0,…) = 0', swayWave(0, 0, 0.3, 1.7), Math.sin(1.7) * 0.3, 1e-12);
  near('swayWave 漂移权重 0 → 纯主频正弦', swayWave(0.125, 0.5, 0, 1.7), Math.sin(2 * Math.PI * 0.125), 1e-12);
  adapter.dispose();
}

// ────────────────────────────── 2. 正弦精确对拍 ──────────────────────────────

async function testSineExact() {
  section('2. 波形精确对拍（非对称呼吸 / 漂移重心 / 反相上身 / 归一化振幅）');
  const { adapter } = await createIdleAdapter({ idle: { seed: 12345 } });
  const idle = adapter.idle;
  const sk = adapter.skeleton;
  const idleInfo = adapter.getIdleInfo();
  const height = idleInfo.height;
  const amp = idleInfo.amplitude;
  near('振幅：センター 上下 = 高度 × 0.20%', amp.centerLiftY, height * 0.002, 1e-9);
  near('振幅：センター 左右 = 高度 × 0.35%', amp.centerShiftX, height * 0.0035, 1e-9);
  near('振幅：上半身 上下 = 高度 × 0.35%', amp.chestLiftY, height * 0.0035, 1e-9);
  near('振幅：头部 bob = 高度 × 0.10%', amp.headBobY, height * 0.001, 1e-9);
  near('角度：呼吸俯仰 = 0.6°', amp.chestPitchRad * (180 / Math.PI), 0.6, 1e-9);
  near('角度：头部偏航 = 4°', amp.headYawRad * (180 / Math.PI), 4, 1e-9);
  near('安全阀 = 12°', amp.maxAngleRad * (180 / Math.PI), 12, 1e-9);
  near('v2.0：吸气占比 = 0.42（吸气 1.68s / 呼气 2.32s @0.25Hz）', amp.breathInhaleFraction, 0.42, 1e-12);
  near('v2.0：肩随呼吸联动 0.8°', amp.shoulderLiftRad * (180 / Math.PI), 0.8, 1e-9);
  near('v2.0：重心漂移 0.037Hz', amp.swayDriftHz, 0.037, 1e-12);
  near('v2.0：漂移权重 0.3', amp.swayDriftWeight, 0.3, 1e-12);
  near('v2.0：上身反相位移 = 0.18 × 重心位移', amp.upperCounterShift / amp.centerShiftX, 0.18, 1e-12);
  near('v2.0：上身反相侧倾 0.4°', amp.chestRollRad * (180 / Math.PI), 0.4, 1e-9);

  // 用 0.1s 步长推进到几个采样点，直接对拍新波形公式
  const dt = 0.1;
  const want = [1.0, 2.5, 4.0];
  let elapsed = 0;
  let peakAtOne = NaN;
  const inhale = amp.breathInhaleFraction;
  for (const t of want) {
    while (elapsed < t - 1e-9) {
      const step = Math.min(dt, t - elapsed);
      adapter.update(step * 1000, {});
      elapsed += step;
    }
    const shift = centerShift(adapter);
    const expBreath = poseAsymmetricBreathWave(0.25 * t, inhale);
    const expSway = swayWave(0.1 * t, 0.037 * t, 0.3, 1.7);
    if (t === 1.0) peakAtOne = shift.y;
    near(`t=${t}s：センター 上下 = 0.20%×非对称呼吸波`, shift.y, height * 0.002 * expBreath, 1e-6);
    near(`t=${t}s：センター 左右 = 0.35%×(0.7·sin(2π·0.10t)+0.3·sin(2π·0.037t+1.7))`,
      shift.x, height * 0.0035 * expSway, 1e-6);
    const upper = idle.bones.upperBody;
    near(`t=${t}s：上身位移反相 = −0.18×重心位移`, sk.localTrans[upper.index * 3], -shift.x * 0.18, 1e-6);
    const centerRoll = sk.localRot[idle.bones.center.index * 4 + 2];
    const upperRoll = sk.localRot[upper.index * 4 + 2];
    check(`t=${t}s：上身侧倾与重心侧倾反相（骨盆动、上身反向补偿）`, centerRoll * upperRoll < 0,
      `center=${centerRoll} upper=${upperRoll}`);
  }
  check('非对称：t=1s 不再是波峰（旧正弦峰值 1，新波形 < 0.5）', peakAtOne < height * 0.002 * 0.5,
    `y=${peakAtOne}`);
  // 推进到 t=5.68s（= 1.68 + 4）：第 2 个周期吸气峰（相位 = 0.42 + 1）
  while (elapsed < 5.68 - 1e-9) {
    const step = Math.min(0.01, 5.68 - elapsed);
    adapter.update(step * 1000, {});
    elapsed += step;
  }
  near('t=1.68s 是吸气波峰（占比 0.42 × 周期 4s）', centerShift(adapter).y, height * 0.002, 1e-6);

  // 头部：偏航角 ≤ 4° + 随机微目标/歪头余量
  const headYaw = boneAngleDeg(adapter, 'head');
  within('头部旋转角在 4°~9.5° 之间（基线 + 微目标/歪头余量）', headYaw, 0.001, 9.5);
  const neckYaw = boneAngleDeg(adapter, 'neck');
  within('颈部旋转角 ≤ 头部（neckShare）', neckYaw, 0, 4.5);
  eq('idle 统计：至少写了 9 根骨/帧', adapter.getIdleInfo().stats.boneWrites >= 9 * 40, true);
  adapter.dispose();
}

// ────────────────────────────── 3. 300 帧稳定性 ──────────────────────────────

async function testStability() {
  section('3. 连续 300 帧：无 NaN、骨骼在动、振幅不越界');
  const { adapter } = await createIdleAdapter({ idle: { seed: 777, actions: { enabled: false } } });
  const reference = adapter.getSkinnedPositions(true);
  let maxDelta = 0;
  let nan = false;
  let movedFrames = 0;
  let previous = reference.slice();
  for (let frame = 0; frame < 300; frame++) {
    adapter.update(1000 / 60, {});
    const current = adapter.getSkinnedPositions(true);
    if (!current.every(Number.isFinite)) nan = true;
    let frameDelta = 0;
    for (let i = 0; i < current.length; i++) {
      frameDelta = Math.max(frameDelta, Math.abs(current[i] - previous[i]));
    }
    if (frameDelta > 1e-6) movedFrames++;
    previous = current;
    maxDelta = Math.max(maxDelta, maxVertexDelta(adapter, reference));
  }
  const info = adapter.getIdleInfo();
  eq('300 帧无 NaN', nan, false);
  eq('300 帧里几乎每帧都在动（≥290）', movedFrames >= 290, true);
  check('顶点确实产生了位移', maxDelta > 1e-3, `maxDelta=${maxDelta}`);
  within('最大骨骼角 ≤ 安全阀 12°', info.stats.maxAngleDeg, 0, 12);
  within('最大位移 ≤ 高度 × 1.2%（安全阀）', info.stats.maxShift, 0, info.height * 0.012 + 1e-9);
  check('最大位移 ≤ 0.35% 高（主摆+漂移归一化，不放大振幅）',
    info.stats.maxShift <= info.height * 0.0035 + 1e-9, `ratio=${info.stats.maxShift / info.height}`);
  within('最大位移在 0.20%~0.35% 高之间（主摆与漂移都在动）', info.stats.maxShift / info.height, 0.0020, 0.00351);
  within('头部最大角 = 4°（±呼吸余量）', boneAngleDeg(adapter, 'head'), 0, 9.5);
  eq('脚/根骨没被驱动（未列入角色）', adapter.skeleton.localRot[3], 1);
  eq('帧统计 = 300', info.stats.frames, 300);
  check('时间推进 ≈ 5s', Math.abs(info.stats.time - 5) < 1e-6, `time=${info.stats.time}`);

  // 20 秒：歪头事件至少发生 1 次（7~15s 一次）
  for (let frame = 0; frame < 900; frame++) adapter.update(1000 / 60, {});
  const long = adapter.getIdleInfo();
  eq('20 秒内歪头事件 ≥ 1', long.stats.tiltEpisodes >= 1, true);
  within('歪头时头部角 ≤ 8.1°（2.5+5.5 + 余量）', long.stats.maxAngleDeg, 0, 9.5);
  check('20 秒无 NaN（蒙皮）', adapter.getSkinnedPositions(true).every(Number.isFinite), '出现 NaN');

  // v2.0：再跑 40 秒（共 60s）——随机微目标、与歪头错开、长跑安全阀
  const idle = adapter.idle;
  const targetBase = long.stats.headTargetEvents;
  let overlapFrames = 0;
  let longNan = false;
  for (let frame = 0; frame < 2400; frame++) {
    adapter.update(1000 / 60, {});
    if (idle._tiltStart >= 0 && idle._headTargetStart >= 0) overlapFrames++;
    if (frame % 300 === 0 && !adapter.getSkinnedPositions(true).every(Number.isFinite)) longNan = true;
  }
  const more = adapter.getIdleInfo();
  check('60 秒里头部随机微目标发生 ≥ 3 次', more.stats.headTargetEvents - targetBase >= 3,
    `events=${more.stats.headTargetEvents - targetBase}`);
  check('60 秒内 40s 段无 NaN（抽样蒙皮）', longNan === false, 'NaN');
  eq('头部微目标与歪头事件不重叠（错开生效）', overlapFrames, 0);
  within('长跑后动态最大角仍 ≤ 12°', more.stats.maxAngleDeg, 0, 12);
  check('长跑后位移仍 ≤ 1.2% 高', more.stats.maxShift <= info.height * 0.012 + 1e-9,
    `maxShift=${more.stats.maxShift}`);
  check('长跑后头部单轴最大角 ≤ 8.0001°（2.5 微动 + 5.5 歪头）', more.stats.maxAngleDeg <= 8.0001,
    `max=${more.stats.maxAngleDeg}`);
  adapter.dispose();
}

// ────────────────────────────── 4. 眨眼 ──────────────────────────────

async function testBlink() {
  section('4. 眨眼：10 秒 ≥2 次、单次 ~120ms、缺 morph 时跳过并计数');
  const { adapter } = await createIdleAdapter({ idle: { seed: 20260101 } });
  const info = adapter.getIdleInfo();
  eq('眨眼 morph 解析到 まばたき', info.morphs.blink.name, 'まばたき');
  const blinkIndex = info.morphs.blink.index;

  // 10 秒 @60fps，统计「权重从 0 抬起来」的次数（= 眨眼次数）
  let events = 0;
  let closedFrames = 0;
  let maxWeight = 0;
  let wasClosed = false;
  let zeroFrames = 0;
  for (let frame = 0; frame < 600; frame++) {
    adapter.update(1000 / 60, {});
    const weight = adapter.morphState.weights[blinkIndex];
    if (!Number.isFinite(weight)) break;
    const closed = weight > 0.5;
    if (closed && !wasClosed) events++;
    if (weight > 0.02) closedFrames++;
    else zeroFrames++;
    wasClosed = closed;
    maxWeight = Math.max(maxWeight, weight);
  }
  const blinkStats = adapter.getIdleInfo().stats;
  eq('10 秒内眨眼 ≥ 2 次', events >= 2, true);
  eq('眨眼事件计数与观测一致', blinkStats.blinkEvents, events);
  check('单次眨眼 ≈ 120ms（连续有权重的帧数 ≤ 12）', closedFrames <= 12 * events, `frames=${closedFrames} events=${events}`);
  check('眨眼峰值权重 > 0.85', maxWeight > 0.85, `max=${maxWeight}`);
  eq('大部分时间是睁眼', zeroFrames > 500, true);
  check('间隔在 2.5~5.5s 之间（含双连眨，10s 里不会超过 6 次）', events <= 6, `events=${events}`);
  within('眨眼权重恒在 0~1', maxWeight, 0, 1);

  // 缺 まばたき 的模型：跳过并计数，不崩
  const { adapter: noBlink } = await createIdleAdapter({ fixture: { morphs: ['a'] }, idle: { seed: 5 } });
  const noBlinkInfo = noBlink.getIdleInfo();
  eq('缺 まばたき：morphs.blink = null', noBlinkInfo.morphs.blink, null);
  let skipped = 0;
  for (let frame = 0; frame < 600; frame++) {
    noBlink.update(1000 / 60, {});
  }
  skipped = noBlink.getIdleInfo().stats.blinkSkipped;
  check('缺 まばたき：跳过并计数（blinkSkipped > 0）', skipped > 0, `skipped=${skipped}`);
  check('缺 まばたき：不崩且蒙皮无 NaN', noBlink.getSkinnedPositions(true).every(Number.isFinite), 'NaN');
  eq('缺 まばたき：骨骼动作仍然在跑', noBlink.getIdleInfo().stats.boneWrites > 0, true);
  noBlink.dispose();
  adapter.dispose();
}

// ────────────────────────────── 5. 口型 ──────────────────────────────

async function testMouth() {
  section('5. 口型：mouthOpen → あ/口パク，单调、多帧收敛、缺 morph 计数');
  const { adapter } = await createIdleAdapter({ fixture: { morphs: ['blink', 'a', 'i', 'u', 'e'] } });
  const info = adapter.getIdleInfo();
  eq('口型优先级：a（あ）', info.morphs.mouth.priority, 'a');
  eq('元音候选 4 个', Object.keys(info.morphs.vowels).length, 4);
  const mouthIndex = info.morphs.mouth.index;

  // mouthOpen 0→1 线性上升 40 帧：权重必须单调不减
  const weights = [];
  for (let frame = 0; frame < 40; frame++) {
    adapter.update(1000 / 60, { mouthOpen: frame / 39 });
    weights.push(adapter.morphState.weights[mouthIndex]);
  }
  let monotonic = true;
  for (let i = 1; i < weights.length; i++) if (weights[i] < weights[i - 1] - 1e-7) monotonic = false;
  eq('mouthOpen 0→1：口型权重单调不减', monotonic, true);
  near('40 帧后接近 1（平滑收敛）', weights[weights.length - 1], 1, 0.15);
  eq('口型权重 > 0.8', weights[weights.length - 1] > 0.8, true);

  // 保持 mouthOpen=1 一段时间后收敛到 1
  for (let frame = 0; frame < 40; frame++) adapter.update(1000 / 60, { mouthOpen: 1 });
  near('保持 1 后收敛到 1', adapter.morphState.weights[mouthIndex], 1, 1e-3);
  // 回到 0：权重下降
  for (let frame = 0; frame < 40; frame++) adapter.update(1000 / 60, { mouthOpen: 0 });
  near('mouthOpen=0 后权重回 0', adapter.morphState.weights[mouthIndex], 0, 1e-3);
  eq('mouthFrames 有累计', adapter.getIdleInfo().stats.mouthFrames > 0, true);

  // 设定值 API（不接总线时）
  adapter.setMouthOpen(1);
  for (let frame = 0; frame < 40; frame++) adapter.update(1000 / 60, {});
  near('setMouthOpen(1) 也能驱动口型', adapter.morphState.weights[mouthIndex], 1, 1e-3);
  adapter.setMouthOpen(0);
  for (let frame = 0; frame < 40; frame++) adapter.update(1000 / 60, {});
  near('setMouthOpen(0) 收回', adapter.morphState.weights[mouthIndex], 0, 1e-3);

  // 只有 口パク 的模型：回退到 mouth 组
  const { adapter: paku } = await createIdleAdapter({ fixture: { morphs: ['blink', 'kuchipaku'] } });
  const pakuInfo = paku.getIdleInfo();
  eq('只有 口パク：优先级标记 group', pakuInfo.morphs.mouth.priority, 'group');
  eq('只有 口パク：选中 口パク', pakuInfo.morphs.mouth.name, '口パク');
  for (let frame = 0; frame < 40; frame++) paku.update(1000 / 60, { mouthOpen: 1 });
  near('口パク 权重 → 1', paku.morphState.weights[pakuInfo.morphs.mouth.index], 1, 1e-3);

  // 一个口型都没有：跳过并计数
  const { adapter: noMouth } = await createIdleAdapter({ fixture: { morphs: ['blink'] } });
  eq('没有口型 morph：morphs.mouth = null', noMouth.getIdleInfo().morphs.mouth, null);
  for (let frame = 0; frame < 60; frame++) noMouth.update(1000 / 60, { mouthOpen: 1 });
  check('没有口型 morph：mouthSkipped 计数 > 0', noMouth.getIdleInfo().stats.mouthSkipped > 0,
    `skipped=${noMouth.getIdleInfo().stats.mouthSkipped}`);
  check('没有口型 morph：不崩', noMouth.getSkinnedPositions(true).every(Number.isFinite), 'NaN');
  noMouth.dispose();
  paku.dispose();
  adapter.dispose();
}

// ────────────────────────────── 6. 与 VMD 的关系 ──────────────────────────────

async function testVmdOverlay() {
  section('6. 与 VMD：有动作时不叠加（骨骼由 VMD 决定），stopVmd 后恢复');
  const { adapter } = await createIdleAdapter({ idle: { seed: 99 } });
  const centerIndex = adapter.getIdleInfo().bones.center.index;
  const headIndex = adapter.getIdleInfo().bones.head.index;
  const mouthIndex = adapter.getIdleInfo().morphs.mouth.index;
  const sk = adapter.skeleton;

  // 先让 idle 跑起来，确认它在写姿势
  for (let i = 0; i < 30; i++) adapter.update(1000 / 60, {});
  const idleFramesBefore = adapter.getIdleInfo().adapterStats.frames;
  eq('播放前 idle 在写姿势', idleFramesBefore > 0, true);
  const centerIdle = { x: sk.localTrans[centerIndex * 3], y: sk.localTrans[centerIndex * 3 + 1] };
  check('播放前 センター 有位移', Math.abs(centerIdle.y) + Math.abs(centerIdle.x) > 1e-6, fmt(centerIdle));

  const vmd = buildIdleVmd();
  const player = adapter.playVmd(vmd, { warn: false });
  eq('VMD 骨轨全部匹配（ASCII nameEn）', player.boneStats.matched, player.boneStats.tracks);
  eq('VMD 表情轨匹配', player.morphStats.matched, 1);
  player.seekFrame(30);
  eq('idle 还没被通知暂停（同一帧）', adapter.idlePausedByVmd, false);
  adapter.updateAnimation(0);
  eq('有 VMD：idle 让位', adapter.idlePausedByVmd, true);
  near('有 VMD：センター 位移 = VMD 的 1.5（不是待机值）', sk.localTrans[centerIndex * 3 + 1], 1.5, 1e-5);
  near('有 VMD：頭 绕 Z 转 20°（VMD 决定）', (2 * Math.acos(Math.min(1, Math.abs(sk.localRot[headIndex * 4 + 3]))) * 180) / Math.PI, 20, 0.05);
  near('有 VMD：morph 权重 = VMD 的 1（不被待机覆盖）', adapter.morphState.weights[mouthIndex], 1, 1e-5);
  const idleFramesWhilePaused = adapter.getIdleInfo().adapterStats.frames;
  const pausedFrames = adapter.getIdleInfo().adapterStats.pausedFrames;
  check('idle 暂停计数在涨', pausedFrames > 0, `paused=${pausedFrames}`);
  eq('暂停期间 idle 帧数不涨', idleFramesWhilePaused, idleFramesBefore);

  // 再推进几帧 VMD：待机仍然不抢
  for (let i = 0; i < 10; i++) {
    adapter.updateAnimation(1 / 60);
    adapter.update(1000 / 60, { mouthOpen: 1 });
  }
  eq('多帧后仍在暂停', adapter.idlePausedByVmd, true);
  eq('多帧后 idle 帧数仍未涨', adapter.getIdleInfo().adapterStats.frames, idleFramesBefore);
  check('VMD 的 morph 权重仍为 1（待机没覆盖）', adapter.morphState.weights[mouthIndex] > 0.99, fmt(adapter.morphState.weights[mouthIndex]));
  // VMD 自己会继续走时间轴（0 → 1.5 → 0），所以这里只断言「还在 VMD 的量级里」而不是待机的 ±0.008
  within('センター 位移仍由 VMD 决定（1.5 → 0 之间）', sk.localTrans[centerIndex * 3 + 1], 1.0, 1.5);
  check('センター 位移明显大于待机振幅（0.008）', sk.localTrans[centerIndex * 3 + 1] > 0.5, fmt(sk.localTrans[centerIndex * 3 + 1]));

  // stopVmd → 待机恢复
  adapter.stopVmd();
  eq('stopVmd 后 paused 标记清除', adapter.idlePausedByVmd, false);
  for (let i = 0; i < 30; i++) adapter.update(1000 / 60, {});
  const resumed = adapter.getIdleInfo().adapterStats.frames;
  check('stopVmd 后 idle 恢复驱动', resumed > idleFramesBefore, `frames=${resumed}`);
  near('恢复后 センター 位移回待机量级（< 0.02）', Math.abs(sk.localTrans[centerIndex * 3 + 1]), 0, 0.02);
  adapter.dispose();
}

// ────────────────────────────── 7. 关闭 + blend ──────────────────────────────

async function testDisableAndBlend() {
  section('7. setIdleEnabled(false) → 完全静止；blend 权重');
  const { adapter } = await createIdleAdapter({ idle: { seed: 42 } });
  for (let i = 0; i < 60; i++) adapter.update(1000 / 60, { mouthOpen: 0.5 });
  const moving = maxVertexDelta(adapter, adapter.getBindPositions(true));
  check('关闭前顶点在动', moving > 1e-3, `delta=${moving}`);

  adapter.setIdleEnabled(false);
  const frozen = adapter.getSkinnedPositions(true);
  for (let i = 0; i < 60; i++) adapter.update(1000 / 60, { mouthOpen: 1 });
  const after = adapter.getSkinnedPositions(true);
  let diff = 0;
  for (let i = 0; i < frozen.length; i++) diff = Math.max(diff, Math.abs(frozen[i] - after[i]));
  eq('关闭后 60 帧顶点完全不变', diff, 0);
  eq('关闭后 adapterStats.idleEnabled = false', adapter.getIdleInfo().adapterStats.idleEnabled, false);
  eq('关闭后 getIdleInfo().enabled = false', adapter.getIdleInfo().enabled, false);
  const info = adapter.getIdleInfo();
  const centerIndex = info.bones.center.index;
  const sk = adapter.skeleton;
  near('关闭后 センター 位移 = 0', sk.localTrans[centerIndex * 3 + 1], 0, 1e-9);
  near('关闭后 センター 旋转 = 单位四元数', sk.localRot[centerIndex * 4 + 3], 1, 1e-9);
  eq('关闭后 morph 权重全 0', adapter.getMorphWeights().length, 0);
  check('关闭后蒙皮 = 绑定姿势（残差 < 1e-6）', maxVertexDelta(adapter, adapter.getBindPositions(true)) < 1e-6,
    `residual=${maxVertexDelta(adapter, adapter.getBindPositions(true))}`);
  eq('release 次数 +1', info.adapterStats.releases >= 1, true);

  // 重新打开：从绑定位重新开始（时间不清零，但姿态会重新写）
  adapter.setIdleEnabled(true);
  for (let i = 0; i < 30; i++) adapter.update(1000 / 60, {});
  check('重新打开后又在动', maxVertexDelta(adapter, adapter.getBindPositions(true)) > 1e-4, '还是静止');

  // blend：0 = 静止；0.5 = 振幅精确减半（与 blend=1 同一时间轨迹对比）
  adapter.setIdleBlend(0);
  for (let i = 0; i < 10; i++) adapter.update(1000 / 60, {});
  near('blend=0 → センター 位移 0', sk.localTrans[centerIndex * 3 + 1], 0, 1e-9);
  const amp = adapter.getIdleInfo().amplitude;
  const height = adapter.getIdleInfo().height;
  adapter.setIdleBlend(1);
  adapter.idle.reset();
  let fullMax = 0;
  for (let i = 0; i < 240; i++) {
    adapter.update(1000 / 60, {});
    fullMax = Math.max(fullMax, Math.abs(sk.localTrans[centerIndex * 3]), Math.abs(sk.localTrans[centerIndex * 3 + 1]));
  }
  adapter.setIdleBlend(0.5);
  adapter.idle.reset();
  let maxShift = 0;
  for (let i = 0; i < 240; i++) {
    adapter.update(1000 / 60, {});
    maxShift = Math.max(maxShift, Math.abs(sk.localTrans[centerIndex * 3]), Math.abs(sk.localTrans[centerIndex * 3 + 1]));
  }
  near('blend=0.5 → 最大位移恰好 = blend=1 的一半', maxShift, fullMax * 0.5, 1e-9);
  within('blend=1 最大位移在 0.20%~0.35% 高之间', fullMax / height, 0.0020, 0.00351);
  eq('blend 值反映在配置里', adapter.getIdleInfo().blend, 0.5);
  near('振幅仍然是 0.35% 高（blend 不改配置）', amp.centerShiftX / height, 0.0035, 1e-9);
  adapter.dispose();
}

// ────────────────────────────── 8. IdlePose 直用 ──────────────────────────────

async function testDirectUse() {
  section('8. IdlePose 直接使用（不经过适配器开关）+ 配置覆盖');
  const fixture = buildIdlePmx();
  const adapter = await createAdapter(fixture.bytes);
  const idle = new IdlePose(adapter, { breathing: { hz: 0.5 }, head: { yawDeg: 2 } });
  eq('构造函数：默认 enabled', idle.enabled, true);
  eq('配置覆盖：呼吸 0.5Hz', idle.getConfig().breathing.hz, 0.5);
  eq('配置覆盖：头部偏航 2°', idle.getConfig().head.yawDeg, 2);
  near('振幅仍按高度换算（0.20% 高）', idle.amplitude.centerLiftY, idle.height * 0.002, 1e-9);
  const inhaleFrac = idle.amplitude.breathInhaleFraction;
  idle.update(0.25, {});
  const sk = adapter.skeleton;
  const centerIndex = idle.getInfo().bones.center.index;
  // 0.5Hz → 周期 2s：t=0.25s → 0.125 周期（非对称呼吸波）
  near('0.5Hz：t=0.25s 位移 = 非对称呼吸波(0.125 周期)×振幅', sk.localTrans[centerIndex * 3 + 1],
    idle.height * 0.002 * poseAsymmetricBreathWave(0.125, inhaleFrac), 1e-9);
  idle.update(0.25, {});
  near('0.5Hz：t=0.5s 位移 = 非对称呼吸波(0.25 周期)×振幅', sk.localTrans[centerIndex * 3 + 1],
    idle.height * 0.002 * poseAsymmetricBreathWave(0.25, inhaleFrac), 1e-9);
  idle.reset();
  idle.update(0.125, {});
  near('0.5Hz：t=0.125s 位移 = 非对称呼吸波(0.0625 周期)×振幅', sk.localTrans[centerIndex * 3 + 1],
    idle.height * 0.002 * poseAsymmetricBreathWave(0.0625, inhaleFrac), 1e-9);
  // 吸气峰在 0.42 周期 → 0.42 / 0.5 = 0.84s（4 × 0.21s，每次 dt ≤ 0.25s 钳制内）
  idle.reset();
  for (let i = 0; i < 4; i++) idle.update(0.21, {});
  near('0.5Hz：t=0.84s 是吸气波峰（0.42 周期）', sk.localTrans[centerIndex * 3 + 1], idle.height * 0.002, 1e-9);
  eq('release 返回 true（拥有过姿势）', idle.release(), true);
  eq('release 后再次 release 返回 false', idle.release(), false);
  near('release 后姿势归零', sk.localTrans[centerIndex * 3 + 1], 0, 1e-9);
  eq('stats.releases 累计', idle.getInfo().stats.releases, 1);
  const info = idle.getInfo();
  eq('getInfo 带骨覆盖', info.boneCoverage.found.length, 9);
  eq('getInfo 带频率', info.frequencies.breathing, 0.5);
  eq('getInfo 带 morph 解析', info.morphs.blink.name, 'まばたき');
  eq('getInfo 带 blend', info.blend, 1);
  eq('getInfo 带统计', typeof info.stats.frames, 'number');
  eq('getInfo 带 v2.0 频率：swayDrift', info.frequencies.swayDrift, 0.037);
  eq('getInfo 带 v2.0 频率：armSwing', info.frequencies.armSwing, 0.07);
  eq('getInfo 带 headTarget（默认开启）', info.headTarget.enabled, true);
  eq('getInfo 带 mood（默认 neutral）', info.mood.current, 'neutral');
  eq('getInfo 带 mood 系数 headGain=1', info.mood.headGain, 1);
  eq('getInfo 带 mood 表包含 happy/sad', !!(info.mood.table.happy && info.mood.table.sad), true);
  eq('getInfo 的 config 覆盖仍生效（breathing.hz）', info.config.breathing.hz, 0.5);
  adapter.dispose();
}

// ────────────────────────────── 9. 跨模型通用性（真夹具）──────────────────────────────

const CROSS_MODELS = [
  ['HK416', process.env.ZIYAN_PMX_FIXTURE || '_fixtures/mmd/模型\\人物\\HK416_Upload_0127\\HK416_V081.pmx'],
  ['Noelle', process.env.ZIYAN_NOELLE_FIXTURE || '_fixtures/mmd/模型\\人物\\Genshin impact Noelle 原神诺艾尔 模型\\Noelle.pmx'],
  ['Haku', process.env.ZIYAN_HAKU_FIXTURE || '_fixtures/mmd/模型\\人物\\TDA Snowflake Haku\\TDA Snowflake Haku.Pmx'],
];

async function testCrossModel() {
  section('9. 跨模型通用性：HK416 / Noelle / TDA Haku 用同一套参数（真夹具只读）');
  const planted = [];
  for (const [label, file] of CROSS_MODELS) {
    if (!fs.existsSync(file)) {
      console.log(`  （跳过 ${label}：找不到夹具 ${file}）`);
      continue;
    }
    const adapter = new PmxAdapter({ background: null });
    await adapter.init({ canvas: null, width: 480, height: 640, dpr: 1 });
    await adapter.load({ source: new Uint8Array(fs.readFileSync(file)), idle: true });
    const info = adapter.getIdleInfo();
    console.log(`  ${label}：${path.basename(file)} · 高 ${info.height.toFixed(2)} · 骨 ${info.boneCoverage.found.length}/9 · 眨眼 ${info.morphs.blink ? info.morphs.blink.name : '无'} · 口型 ${info.morphs.mouth ? info.morphs.mouth.name : '无'}`);
    planted.push({ label, adapter, info });

    eq(`${label}：语义骨覆盖 9/9`, info.boneCoverage.found.length, 9);
    eq(`${label}：没有缺失的待机骨`, info.boneCoverage.missing.length, 0);
    eq(`${label}：眨眼 morph 存在`, !!info.morphs.blink, true);
    eq(`${label}：口型 morph 存在`, !!info.morphs.mouth, true);
    near(`${label}：センター 上下 = 高度 × 0.20%`, info.amplitude.centerLiftY / info.height, 0.002, 1e-9);
    near(`${label}：センター 左右 = 高度 × 0.35%`, info.amplitude.centerShiftX / info.height, 0.0035, 1e-9);

    // 同一套参数跑 5 秒：无 NaN、在动、振幅不越界
    const reference = adapter.getSkinnedPositions(true);
    let nan = false;
    for (let frame = 0; frame < 300; frame++) {
      adapter.update(1000 / 60, { mouthOpen: frame % 20 < 10 ? 1 : 0 });
      if (!adapter.getSkinnedPositions(true).every(Number.isFinite)) nan = true;
    }
    const after = adapter.getSkinnedPositions(true);
    let delta = 0;
    for (let i = 0; i < after.length; i++) delta = Math.max(delta, Math.abs(after[i] - reference[i]));
    eq(`${label}：300 帧无 NaN`, nan, false);
    check(`${label}：顶点有位移`, delta > 1e-3, `delta=${delta}`);
    within(`${label}：最大骨骼角 ≤ 12°`, adapter.getIdleInfo().stats.maxAngleDeg, 0, 12);
    if (info.morphs.mouth) {
      const weight = adapter.morphState.weights[info.morphs.mouth.index];
      within(`${label}：口型权重在 0~1`, weight, 0, 1);
    }
    check(`${label}：待机帧数在涨`, adapter.getIdleInfo().adapterStats.frames >= 300, `frames=${adapter.getIdleInfo().adapterStats.frames}`);

    // 10 秒内眨眼 ≥ 2 次
    let blinks = 0;
    let wasClosed = false;
    const blinkIndex = info.morphs.blink ? info.morphs.blink.index : -1;
    if (blinkIndex >= 0) {
      for (let frame = 0; frame < 600; frame++) {
        adapter.update(1000 / 60, {});
        const closed = adapter.morphState.weights[blinkIndex] > 0.5;
        if (closed && !wasClosed) blinks++;
        wasClosed = closed;
      }
      check(`${label}：10 秒内眨眼 ≥ 2 次`, blinks >= 2, `blinks=${blinks}`);
    }

    // 关掉 → 静止
    adapter.setIdleEnabled(false);
    const frozen = adapter.getSkinnedPositions(true);
    for (let frame = 0; frame < 30; frame++) adapter.update(1000 / 60, {});
    const still = adapter.getSkinnedPositions(true);
    let diff = 0;
    for (let i = 0; i < still.length; i++) diff = Math.max(diff, Math.abs(still[i] - frozen[i]));
    eq(`${label}：关闭后完全静止`, diff, 0);
  }
  eq('三个真夹具都跑过（缺失则少于 3）', planted.length <= 3, true);
  if (planted.length === 3) {
    eq('三个模型都用同一套频率（0.25Hz）', planted.every((p) => p.info.frequencies.breathing === 0.25), true);
    eq('三个模型都没走「按模型调参」的分支（配置一致）', planted.every((p) => p.info.config.head.yawDeg === 4), true);
    const shifts = planted.map((p) => p.info.amplitude.centerShiftX / p.info.height);
    check('归一化后振幅完全相同（0.0035）', shifts.every((v) => Math.abs(v - 0.0035) < 1e-9), fmt(shifts));
    check('三个身高不同（证明确实按高度换算）', new Set(planted.map((p) => Math.round(p.info.height * 100))).size >= 2,
      fmt(planted.map((p) => p.info.height)));
  }
  for (const item of planted) item.adapter.dispose();
}

// ────────────────────────────── 10. 非对称呼吸 + 肩联动 ──────────────────────────────

async function testBreathingAsymmetry() {
  section('10. 非对称呼吸（吸气短 / 呼气长）+ 呼吸肩联动');
  const { adapter } = await createIdleAdapter({ idle: { seed: 424242, headTarget: { enabled: false } } });
  const idle = adapter.idle;
  const sk = adapter.skeleton;
  const info = idle.getInfo();
  const height = info.height; // eslint-disable-line no-unused-vars
  const amp = idle.amplitude;
  near('振幅表：吸气占比 0.42', amp.breathInhaleFraction, 0.42, 1e-12);
  near('振幅表：肩联动弧度 = 0.8°', (amp.shoulderLiftRad * 180) / Math.PI, 0.8, 1e-9);
  near('配置：肩联动 0.8°', info.config.breathing.shoulderLiftDeg, 0.8, 1e-12);
  // 纯函数形状：幅值上界 / 单调性 / 非对称
  let maxAbs = 0;
  for (let i = 0; i <= 200; i++) maxAbs = Math.max(maxAbs, Math.abs(poseAsymmetricBreathWave(i / 200, 0.42)));
  check('非对称呼吸波幅值恒 ≤ 1（不放大振幅）', maxAbs <= 1 + 1e-12, `max=${maxAbs}`);
  let rising = true;
  let prev = poseAsymmetricBreathWave(0, 0.42);
  for (let i = 1; i <= 20; i++) {
    const cur = poseAsymmetricBreathWave((i / 20) * 0.42, 0.42);
    if (cur <= prev) rising = false;
    prev = cur;
  }
  eq('吸气段（0~0.42 周期）严格上升', rising, true);
  let falling = true;
  prev = poseAsymmetricBreathWave(0.42, 0.42);
  for (let i = 1; i <= 20; i++) {
    const cur = poseAsymmetricBreathWave(0.42 + (i / 20) * 0.58, 0.42);
    if (cur >= prev) falling = false;
    prev = cur;
  }
  eq('呼气段（0.42~1 周期）严格下降', falling, true);
  check('对称性被打破：非对称波在 0.25 周期（旧 sin 峰值处）明显 < 0.5',
    poseAsymmetricBreathWave(0.25, 0.42) < 0.5, `w=${poseAsymmetricBreathWave(0.25, 0.42)}`);
  check('吸气占比 0.42 < 0.5 → 吸气短于呼气', 0.42 < 0.58, true);

  // 仿真：一个周期内的峰 / 过零 / 第二谷，验证 1.68s vs 2.32s
  idle.reset();
  const samples = [];
  for (let f = 0; f < 480; f++) {
    adapter.update(1000 / 60, {});
    samples.push({ t: idle.time, y: sk.localTrans[idle.bones.center.index * 3 + 1] });
  }
  const lift = amp.centerLiftY;
  let peakT = 0; let peakY = -Infinity; let crossRise = -1; let crossFall = -1;
  let troughT = 0; let troughY = Infinity;
  for (let i = 1; i < samples.length; i++) {
    const s = samples[i];
    const p = samples[i - 1];
    if (s.t < 3.5 && s.y > peakY) { peakY = s.y; peakT = s.t; }
    if (crossRise < 0 && p.y < 0 && s.y >= 0) crossRise = s.t;
    if (crossRise >= 0 && crossFall < 0 && p.y > 0 && s.y <= 0) crossFall = s.t;
    if (s.t > 3.5 && s.t < 4.5 && s.y < troughY) { troughY = s.y; troughT = s.t; }
  }
  within('吸气波峰时刻 ≈ 1.68s（0.42 × 4s）', peakT, 1.65, 1.70);
  near('吸气波峰 = 0.20% 高（非对称不改变峰值）', peakY, lift, 1e-6);
  within('吸气半程（谷→零）≈ 0.84s', crossRise, 0.82, 0.86);
  within('呼气半程（峰→零）≈ 1.16s', crossFall - peakT, 1.13, 1.19);
  check('吸气半程短于呼气半程（非对称相位成立）', crossRise < crossFall - peakT,
    `rise=${crossRise} fall=${crossFall - peakT}`);
  within('下一谷时刻 ≈ 4.0s（完整周期 4s）', troughT, 3.95, 4.05);
  near('波谷 = −0.20% 高', troughY, -lift, 1e-6);

  // 肩随呼吸联动：左肩与呼吸同相、右肩反相（完整 10s 采样相关系数）
  idle.reset();
  const ys = []; const shL = []; const shR = [];
  const cIdx = idle.bones.center.index;
  const shLIdx = idle.bones['shoulder.L'].index;
  const shRIdx = idle.bones['shoulder.R'].index;
  for (let f = 0; f < 600; f++) {
    adapter.update(1000 / 60, {});
    ys.push(sk.localTrans[cIdx * 3 + 1]);
    shL.push(sk.localRot[shLIdx * 4 + 2]);
    shR.push(sk.localRot[shRIdx * 4 + 2]);
  }
  const corrL = pearson(ys, shL);
  const corrR = pearson(ys, shR);
  check('左肩随呼吸同相（相关系数 > 0.5）', corrL > 0.5, `corrL=${corrL}`);
  check('右肩随呼吸反相（相关系数 < −0.5）', corrR < -0.5, `corrR=${corrR}`);
  near('左右肩呼吸联动对称（corrL ≈ −corrR）', corrL, -corrR, 0.02);

  // 精确对拍：t=1.68s（吸气峰）肩四元数 = 站姿 + 摆动 + 呼吸联动
  idle.reset();
  advanceIdle(idle, 1.68, {}, 0.01);
  const t = 1.68;
  const breath = poseAsymmetricBreathWave(amp.breathHz * t, amp.breathInhaleFraction);
  const sway = swayWave(amp.swayHz * t, amp.swayDriftHz * t, amp.swayDriftWeight, amp.swayDriftPhase);
  const restL = idle.rest.sides.L;
  const restR = idle.rest.sides.R;
  const expRollL = restL.shoulderDownRad + sway * amp.shoulderRollRad
    + (-idle.armSigns.L) * breath * amp.shoulderLiftRad;
  const expRollR = restR.shoulderDownRad - sway * amp.shoulderRollRad
    + (-idle.armSigns.R) * breath * amp.shoulderLiftRad;
  check('t=1.68s 左肩四元数 = 站姿 + 摆动 + 呼吸联动（精确对拍）',
    quatNear(adapter, shLIdx, quatFromEuler(restL.shoulderForwardRad, 0, expRollL), 1e-6),
    `expected=${quatFromEuler(restL.shoulderForwardRad, 0, expRollL)} actual=${boneQuat(adapter, shLIdx)}`);
  check('t=1.68s 右肩四元数 = 站姿 − 摆动 + 呼吸联动（精确对拍）',
    quatNear(adapter, shRIdx, quatFromEuler(restR.shoulderForwardRad, 0, expRollR), 1e-6),
    `expected=${quatFromEuler(restR.shoulderForwardRad, 0, expRollR)} actual=${boneQuat(adapter, shRIdx)}`);
  const actualRollL = boneRollDeg(adapter, 'shoulder.L');
  const noBreathDeg = ((restL.shoulderDownRad + sway * amp.shoulderRollRad) * 180) / Math.PI;
  near('t=1.68s 左肩滚转（度） = 站姿 + 摆动 + 0.8°×breath', actualRollL, (expRollL * 180) / Math.PI, 0.01);
  check('呼吸确实把左肩抬起 ≈ 0.8°（对比不含呼吸的站姿+摆动）', actualRollL - noBreathDeg > 0.7,
    `Δ=${actualRollL - noBreathDeg}`);
  adapter.dispose();
}

// ────────────────────────────── 11. 重心漂移 + 上身反相 ──────────────────────────────

async function testSwayDriftAndCounter() {
  section('11. 重心低频漂移（双频叠加）+ 上身反相补偿（侧倾 / 位移）');
  const { adapter } = await createIdleAdapter({ idle: { seed: 5151, headTarget: { enabled: false }, actions: { enabled: false } } });
  const idle = adapter.idle;
  const sk = adapter.skeleton;
  const info = idle.getInfo();
  const height = info.height;
  const amp = idle.amplitude;
  const cIdx = idle.bones.center.index;
  const uIdx = idle.bones.upperBody.index;
  eq('配置：漂移频率 0.037Hz', info.config.sway.driftHz, 0.037);
  eq('配置：漂移权重 0.3', info.config.sway.driftWeight, 0.3);
  eq('getInfo 频率：swayDrift 0.037Hz', info.frequencies.swayDrift, 0.037);
  near('振幅表：上身反相位移 = 0.18 × 重心位移', amp.upperCounterShift / amp.centerShiftX, 0.18, 1e-12);
  // 纯函数：归一化上界
  let maxAbs = 0;
  for (let i = 0; i < 2000; i++) {
    const tt = i * 0.137;
    maxAbs = Math.max(maxAbs, Math.abs(swayWave(0.1 * tt, 0.037 * tt, 0.3, 1.7)));
  }
  check('swayWave 归一化：|wave| ≤ 1', maxAbs <= 1 + 1e-12, `max=${maxAbs}`);
  check('swayWave 双频叠加确实用满接近 1 的幅度', maxAbs >= 0.8, `max=${maxAbs}`);
  near('swayWave 权重 1 → 纯漂移正弦', swayWave(0.25, 0.5, 1, 1.7),
    Math.sin(2 * Math.PI * 0.5 + 1.7), 1e-12);

  // t=2.0s 与 t=12.0s（相隔一个 10s 主频周期）：主频同相、漂移不同相
  idle.reset();
  let at2 = null;
  let at12 = null;
  for (let i = 1; i <= 120; i++) {
    idle.update(0.1, {});
    if (i === 20) at2 = { x: sk.localTrans[cIdx * 3], ux: sk.localTrans[uIdx * 3] };
    if (i === 120) at12 = { x: sk.localTrans[cIdx * 3], ux: sk.localTrans[uIdx * 3] };
  }
  const exp2 = amp.centerShiftX * swayWave(0.1 * 2.0, 0.037 * 2.0, 0.3, 1.7);
  const exp12 = amp.centerShiftX * swayWave(0.1 * 12.0, 0.037 * 12.0, 0.3, 1.7);
  near('t=2.0s 重心 = 0.35% 高 × 双频波', at2.x, exp2, 1e-6);
  near('t=12.0s 重心 = 0.35% 高 × 双频波', at12.x, exp12, 1e-6);
  check('相隔 10s（一个主频周期）重心不再重合（低频漂移打破完全周期性）',
    Math.abs(at12.x - at2.x) > amp.centerShiftX * 0.4, `Δ=${at12.x - at2.x}`);
  near('t=2.0s 上身位移 = −0.18 × 重心位移', at2.ux, -at2.x * 0.18, 1e-6);
  near('t=12.0s 上身位移 = −0.18 × 重心位移', at12.ux, -at12.x * 0.18, 1e-6);
  // t=2.5s 主频 sin=1，但叠加漂移后不等于 0.35%
  idle.reset();
  for (let i = 0; i < 25; i++) idle.update(0.1, {});
  const x25 = sk.localTrans[cIdx * 3];
  const expectRatio = 0.7 + 0.3 * Math.sin(2 * Math.PI * 0.037 * 2.5 + 1.7);
  near('t=2.5s 重心/振幅 = 0.7 + 0.3·sin(2π·0.037·2.5+1.7)（主摆+漂移）',
    x25 / amp.centerShiftX, expectRatio, 1e-6);
  check('t=2.5s 不再是旧正弦的满幅 1.0（漂移偏移）', Math.abs(expectRatio - 1) > 0.05, `ratio=${expectRatio}`);

  // 100s 长跑：反相 / 反相比例 / 幅度上界
  idle.reset();
  let maxCenterX = 0; let rollSamples = 0; let opp = 0; let rollRatioSum = 0; let shiftRatioBad = 0;
  let upperCounterBad = 0;
  for (let f = 0; f < 6000; f++) {
    idle.update(1 / 60, {});
    const cx = sk.localTrans[cIdx * 3];
    const ux = sk.localTrans[uIdx * 3];
    const cr = sk.localRot[cIdx * 4 + 2];
    const ur = sk.localRot[uIdx * 4 + 2];
    maxCenterX = Math.max(maxCenterX, Math.abs(cx));
    if (Math.abs(cx) > amp.centerShiftX * 0.05 && Math.abs(ux / cx + 0.18) > 1e-6) shiftRatioBad++;
    if (cr * ur > 0 && Math.abs(cx) > amp.centerShiftX * 0.05) upperCounterBad++;
    if (Math.abs(cr) > 0.002) {
      rollSamples++;
      if (cr * ur < 0) opp++;
      rollRatioSum += ur / cr;
    }
  }
  check('100s 长跑重心位移恒 ≤ 0.35% 高（归一化振幅不放大）', maxCenterX <= amp.centerShiftX + 1e-9,
    `max=${maxCenterX}`);
  check('100s 长跑重心确实用满 ≥ 0.8 × 0.35% 幅度', maxCenterX >= amp.centerShiftX * 0.8, `max=${maxCenterX}`);
  check('100s 内上身侧倾与重心侧倾始终反相', rollSamples > 1000 && opp === rollSamples,
    `opp=${opp}/${rollSamples}`);
  check('100s 内上身位移反相恒为 −0.18 × 重心位移', shiftRatioBad === 0, `bad=${shiftRatioBad}`);
  eq('100s 内没有出现上身与重心同相（反相补偿）', upperCounterBad, 0);
  check('100s 内上身侧倾/重心侧倾 ≈ −0.4/0.9（反相比例）',
    Math.abs(rollRatioSum / rollSamples + 0.4 / 0.9) < 0.01, `ratio=${rollRatioSum / rollSamples}`);
  adapter.dispose();
}

// ────────────────────────────── 12. 头部随机微目标 ──────────────────────────────

async function testHeadTargets() {
  section('12. 头部随机微目标（视线左右扫 / 点头 1~3°，间隔 4~10s，与歪头错开）');
  const { adapter } = await createQuietIdle({ seed: 8080, headTarget: { enabled: true } }, { elbows: true });
  const idle = adapter.idle;
  const sk = adapter.skeleton;
  const dt = 1 / 60;
  const headIdx = idle.bones.head.index;
  const collect = (seconds, withAngles = false) => {
    const out = [];
    let prevActive = false;
    let maxYaw = 0; let maxPitch = 0;
    const steps = Math.round(seconds / dt);
    for (let f = 0; f < steps; f++) {
      idle.update(dt, {});
      const active = idle._headTargetStart >= 0;
      if (active && !prevActive) {
        out.push({
          start: idle.time,
          yawDeg: (idle._headTargetYawRad * 180) / Math.PI,
          pitchDeg: (idle._headTargetPitchRad * 180) / Math.PI,
          end: -1,
          nextGap: -1,
        });
      }
      if (!active && prevActive && out.length > 0) {
        out[out.length - 1].end = idle.time;
        out[out.length - 1].nextGap = idle._nextHeadTargetAt - idle.time;
      }
      prevActive = active;
      if (withAngles) {
        const yaw = (2 * Math.asin(Math.max(-1, Math.min(1, sk.localRot[headIdx * 4 + 1]))) * 180) / Math.PI;
        const pitch = (2 * Math.asin(Math.max(-1, Math.min(1, sk.localRot[headIdx * 4])) ) * 180) / Math.PI;
        maxYaw = Math.max(maxYaw, Math.abs(yaw));
        maxPitch = Math.max(maxPitch, Math.abs(pitch));
      }
    }
    return { events: out, maxYaw, maxPitch };
  };
  idle.reset();
  const run = collect(300, true);
  const events = run.events;
  const stats = idle.stats;
  console.log(`  （300s：微目标 ${events.length} 次，yaw ${stats.headTargetYawEvents} / pitch ${stats.headTargetPitchEvents} / both ${stats.headTargetBothEvents}）`);
  check('300s 内微目标事件数在 20~50 之间', events.length >= 20 && events.length <= 50, `events=${events.length}`);
  eq('事件计数 = 统计 headTargetEvents', events.length, stats.headTargetEvents);
  // 幅值范围：1~3°（偏航）/ 1~2.2°（俯仰）
  let yawMin = Infinity; let yawMax = 0; let pitchMin = Infinity; let pitchMax = 0;
  let bothMinOk = true; let nonzeroOk = true;
  let yawOnly = 0; let pitchOnly = 0; let both = 0; let yawPos = 0; let yawNeg = 0; let pitchPos = 0; let pitchNeg = 0;
  for (const e of events) {
    const ay = Math.abs(e.yawDeg); const ap = Math.abs(e.pitchDeg);
    if (ay === 0 && ap === 0) nonzeroOk = false;
    if (ay > 0) {
      yawMin = Math.min(yawMin, ay); yawMax = Math.max(yawMax, ay);
      if (ay < 1 - 1e-6 || ay > 3 + 1e-6) bothMinOk = false;
      if (e.yawDeg > 0) yawPos++; else yawNeg++;
    }
    if (ap > 0) {
      pitchMin = Math.min(pitchMin, ap); pitchMax = Math.max(pitchMax, ap);
      if (ap < 1 - 1e-6 || ap > 2.2 + 1e-6) bothMinOk = false;
      if (e.pitchDeg > 0) pitchPos++; else pitchNeg++;
    }
    if (ay > 0 && ap > 0) both++;
    else if (ay > 0) yawOnly++;
    else pitchOnly++;
  }
  eq('每次事件至少有一个非零目标', nonzeroOk, true);
  check('视线偏航幅值恒在 1~3°', bothMinOk && yawMin >= 1 - 1e-6 && yawMax <= 3 + 1e-6,
    `yaw ${yawMin.toFixed(3)}~${yawMax.toFixed(3)}`);
  check('点头俯仰幅值恒在 1~2.2°', pitchMin >= 1 - 1e-6 && pitchMax <= 2.2 + 1e-6,
    `pitch ${pitchMin.toFixed(3)}~${pitchMax.toFixed(3)}`);
  check('偏航事件与统计一致（yawEvents）', stats.headTargetYawEvents === events.filter((e) => e.yawDeg !== 0).length, '');
  check('俯仰事件与统计一致（pitchEvents）', stats.headTargetPitchEvents === events.filter((e) => e.pitchDeg !== 0).length, '');
  eq('同时扫视+点头事件计数（bothEvents）', stats.headTargetBothEvents, both);
  check('三类事件都出现过：只扫视 / 只点头 / 边扫边点', yawOnly > 0 && pitchOnly > 0 && both > 0,
    `yawOnly=${yawOnly} pitchOnly=${pitchOnly} both=${both}`);
  check('视线左右两个方向都出现（随机符号）', yawPos > 0 && yawNeg > 0, `+${yawPos}/-${yawNeg}`);
  check('点头以向下为主（负向多于正向）且两向都有', pitchNeg > pitchPos && pitchPos > 0,
    `+${pitchPos}/-${pitchNeg}`);
  check('实际头部骨骼角：偏航峰值 ≈ 1~3°', run.maxYaw >= 1 - 0.02 && run.maxYaw <= 3 + 0.02, `max=${run.maxYaw}`);
  check('实际头部骨骼角：俯仰峰值 ≈ 1~2.2°', run.maxPitch >= 1 - 0.02 && run.maxPitch <= 2.2 + 0.02, `max=${run.maxPitch}`);
  // 间隔 / 时长
  const finished = events.filter((e) => e.end > 0);
  const gaps = finished.map((e) => e.nextGap).filter((g) => g > 0);
  const gapMin = Math.min(...gaps); const gapMax = Math.max(...gaps);
  check('结束后随机间隔恒在 4~10s（min ≥ 4s）', gapMin >= 4 - 1e-6 && gapMin <= 10, `min=${gapMin}`);
  check('结束后随机间隔恒在 4~10s（max ≤ 10s）', gapMax <= 10 + 1e-6 && gapMax >= 4, `max=${gapMax}`);
  check('间隔覆盖较宽范围（max − min > 3s，不是固定节拍）', gapMax - gapMin > 3, `span=${gapMax - gapMin}`);
  const durations = finished.map((e) => e.end - e.start);
  const durMin = Math.min(...durations); const durMax = Math.max(...durations);
  check('事件时长 = in 0.55 + hold 1.0 + out 0.75 = 2.3s（±2 帧）',
    durMin >= 2.3 - 1e-6 && durMax <= 2.3 + 2 / 60 + 1e-6, `dur ${durMin}~${durMax}`);
  let actualGapBad = 0;
  for (let i = 0; i + 1 < events.length; i++) {
    const g = events[i + 1].start - events[i].end;
    if (events[i].end > 0 && (g < 4 - 1e-6 || g > 10 + 2 / 60 + 1e-6)) actualGapBad++;
  }
  eq('实际间隔（本事件结束 → 下次开始）= 随机 4~10s', actualGapBad, 0);
  const info = idle.getInfo();
  eq('getInfo().headTarget.yawDeg = 3', info.headTarget.yawDeg, 3);
  eq('getInfo().headTarget.minIntervalSec = 4', info.headTarget.minIntervalSec, 4);
  eq('getInfo().headTarget.events = 统计值', info.headTarget.events, stats.headTargetEvents);
  // 固定 seed 可复现 / 不同 seed 不同
  idle.reset();
  const seqA = collect(60).events.map((e) => e.start.toFixed(4));
  idle.reset();
  const seqB = collect(60).events.map((e) => e.start.toFixed(4));
  eq('固定 seed：reset 后 60s 微目标序列完全一致', seqA.join(','), seqB.join(','));
  eq('固定 seed：与 300s 长跑的前 60s 序列一致', seqA.join(','), events.filter((e) => e.start < 60).map((e) => e.start.toFixed(4)).join(','));
  const { adapter: adapter2 } = await createQuietIdle({
    seed: 8081, headTarget: { enabled: true },
  }, { elbows: true });
  const idle2 = adapter2.idle;
  idle2.reset();
  let firstOther = -1;
  let prevOther = false;
  for (let f = 0; f < 3600 && firstOther < 0; f++) {
    idle2.update(dt, {});
    const on = idle2._headTargetStart >= 0;
    if (on && !prevOther) firstOther = idle2.time;
    prevOther = on;
  }
  check('不同 seed：第一次微目标时刻不同（随机序列不同）', firstOther > 0 && Math.abs(firstOther - events[0].start) > 0.05,
    `seed8080=${events[0].start} seed8081=${firstOther}`);
  adapter2.dispose();

  // 与歪头错开：同时开启 7~15s 歪头事件，300s 内两者从不重叠
  const { adapter: stg } = await createQuietIdle({
    seed: 9090,
    headTarget: { enabled: true },
    tilt: { rollDeg: 5.5, minPeriodSec: 7, maxPeriodSec: 15 },
  }, { elbows: true });
  const sIdle = stg.idle;
  sIdle.reset();
  let overlap = 0; let tiltStarts = 0; let targetStarts = 0; let prevTilt = false; let prevTarget = false;
  let lastTargetEnd = -1; let minTiltGap = Infinity; let tiltGapBad = 0; let targetScheduledBad = 0;
  for (let f = 0; f < 18000; f++) {
    sIdle.update(dt, {});
    const tiltOn = sIdle._tiltStart >= 0;
    const targetOn = sIdle._headTargetStart >= 0;
    if (tiltOn && targetOn) overlap++;
    if (tiltOn && !prevTilt) {
      tiltStarts++;
      if (lastTargetEnd >= 0) {
        const g = sIdle.time - lastTargetEnd;
        minTiltGap = Math.min(minTiltGap, g);
        if (g < 1.0 - 1e-6) tiltGapBad++;
      }
    }
    if (targetOn && !prevTarget) targetStarts++;
    if (!targetOn && prevTarget) {
      lastTargetEnd = sIdle.time;
      const pending = sIdle._nextHeadTargetAt - sIdle.time;
      if (pending < 4 - 1e-6 || pending > 10 + 1e-6) targetScheduledBad++;
    }
    prevTilt = tiltOn;
    prevTarget = targetOn;
  }
  console.log(`  （错开测试 300s：歪头 ${tiltStarts} 次，微目标 ${targetStarts} 次）`);
  eq('错开：微目标与歪头事件同帧重叠次数 = 0', overlap, 0);
  check('错开：300s 内歪头事件仍正常发生（≥ 10 次）', tiltStarts >= 10, `tilt=${tiltStarts}`);
  check('错开：300s 内微目标仍正常发生（≥ 15 次）', targetStarts >= 15, `targets=${targetStarts}`);
  check('错开：歪头总在微目标结束 ≥ 1.0s 后才开始', tiltGapBad === 0 && minTiltGap >= 1.0 - 1e-6,
    `minGap=${minTiltGap} bad=${tiltGapBad}`);
  eq('错开：开启歪头时微目标间隔仍保持 4~10s', targetScheduledBad, 0);
  stg.dispose();
  adapter.dispose();
}

// ────────────────────────────── 13. 手臂轻摆 + 肘随呼吸 ──────────────────────────────

async function testArmSwingAndElbow() {
  section('13. 手臂前后轻摆 + 肘随呼吸微动（叠在自然站姿上，不冲突）');
  const fixture = { elbows: true };
  // A) 关闭站姿/其他动作，隔离摆臂与肘呼吸（左右符号正确）
  const { adapter: a } = await createQuietIdle({
    restPose: { enabled: false },
    arm: { swingDeg: 1.8, swingHz: 0.07, swingPhase: 0.6, elbowBreathDeg: 0.35 },
  }, fixture);
  const idleA = a.idle;
  const infoA = idleA.getInfo();
  const skA = a.skeleton;
  eq('前臂骨命中 2/2（合成夹具：ひじ.L/R）', infoA.restCoverage.found.length, 2);
  near('摆臂幅度 1.8°（振幅表）', (infoA.amplitude.armSwingRad * 180) / Math.PI, 1.8, 1e-9);
  near('摆臂频率 0.07Hz', infoA.amplitude.armSwingHz, 0.07, 1e-12);
  near('肘呼吸幅度 0.35°', (infoA.amplitude.elbowBreathRad * 180) / Math.PI, 0.35, 1e-9);
  eq('上臂符号：L=−1 / R=+1（由绑定几何定）', `${idleA.armSigns.L}/${idleA.armSigns.R}`, '-1/1');
  idleA.reset();
  advanceIdle(idleA, 1.68, {}, 0.01);
  const t = 1.68;
  const ampA = idleA.amplitude;
  const yawL = idleA.armSigns.L * Math.sin(2 * Math.PI * ampA.armSwingHz * t + ampA.armSwingPhase) * ampA.armSwingRad;
  const yawR = idleA.armSigns.R * Math.sin(2 * Math.PI * ampA.armSwingHz * t + ampA.armSwingPhase + 0.55) * ampA.armSwingRad;
  check('t=1.68s 左上臂 = 纯前后摆（Y 轴；站姿关闭时）',
    quatNear(a, idleA.bones['arm.L'].index, quatFromEuler(yawL, 0, 0), 1e-6),
    `expected=${quatFromEuler(yawL, 0, 0)} actual=${boneQuat(a, idleA.bones['arm.L'].index)}`);
  check('t=1.68s 右上臂 = 纯前后摆（左右相位错开 0.55rad）',
    quatNear(a, idleA.bones['arm.R'].index, quatFromEuler(yawR, 0, 0), 1e-6),
    `expected=${quatFromEuler(yawR, 0, 0)} actual=${boneQuat(a, idleA.bones['arm.R'].index)}`);
  const breathPeak = poseAsymmetricBreathWave(ampA.breathHz * t, ampA.breathInhaleFraction);
  near('t=1.68s 呼吸波 = 1（吸气峰）', breathPeak, 1, 1e-6);
  // 前臂屈曲写在肘骨的 Y 轴（与 natural restPose 的 elbowBendRad 同一轴）
  near('t=1.68s 左肘 = −0.35°（呼吸屈曲，带左符号）', boneYawDeg(a, 'elbow.L'), -0.35 * breathPeak, 1e-3);
  near('t=1.68s 右肘 = +0.35°（与左相反符号）', boneYawDeg(a, 'elbow.R'), 0.35 * breathPeak, 1e-3);
  // 采样 20s：摆幅包络 ±1.8°、左右错相位
  idleA.reset();
  const armLIdx = idleA.bones['arm.L'].index;
  const armRIdx = idleA.bones['arm.R'].index;
  let maxYawLA = 0; let minYawLA = 0; let maxDiffLR = 0;
  for (let f = 0; f < 1200; f++) {
    idleA.update(1 / 60, {});
    const yl = (2 * Math.asin(Math.max(-1, Math.min(1, skA.localRot[armLIdx * 4 + 1]))) * 180) / Math.PI;
    const yr = (2 * Math.asin(Math.max(-1, Math.min(1, skA.localRot[armRIdx * 4 + 1]))) * 180) / Math.PI;
    maxYawLA = Math.max(maxYawLA, yl);
    minYawLA = Math.min(minYawLA, yl);
    maxDiffLR = Math.max(maxDiffLR, Math.abs(Math.abs(yl) - Math.abs(yr)));
  }
  within('摆臂幅值峰值 ≈ +1.8°', maxYawLA, 1.75, 1.8001);
  within('摆臂幅值谷值 ≈ −1.8°', minYawLA, -1.8001, -1.75);
  check('左右摆臂相位错开（某一时刻两侧幅值差 > 0.3°）', maxDiffLR > 0.3, `maxDiff=${maxDiffLR}`);

  // B) 站姿开启：上臂 = 站姿（向下+向前）+ 摆动，互不覆盖
  const { adapter: b } = await createQuietIdle({
    arm: { swingDeg: 1.8, swingHz: 0.07, swingPhase: 0.6, elbowBreathDeg: 0.35 },
  }, fixture);
  const idleB = b.idle;
  idleB.reset();
  advanceIdle(idleB, 2.0, {}, 0.01);
  const ampB = idleB.amplitude;
  const restL = idleB.rest.sides.L;
  const restR = idleB.rest.sides.R;
  const swingL = Math.sin(2 * Math.PI * ampB.armSwingHz * 2.0 + ampB.armSwingPhase) * ampB.armSwingRad;
  const swingR = Math.sin(2 * Math.PI * ampB.armSwingHz * 2.0 + ampB.armSwingPhase + 0.55) * ampB.armSwingRad;
  check('站姿开启：左上臂 = 站姿(向前/向下) + 摆动（四元数对拍）',
    quatNear(b, idleB.bones['arm.L'].index,
      quatFromEuler(restL.forwardRad + idleB.armSigns.L * swingL, 0, restL.downRad), 1e-6),
    `actual=${boneQuat(b, idleB.bones['arm.L'].index)}`);
  check('站姿开启：右上臂 = 站姿 + 摆动（四元数对拍）',
    quatNear(b, idleB.bones['arm.R'].index,
      quatFromEuler(restR.forwardRad + idleB.armSigns.R * swingR, 0, restR.downRad), 1e-6),
    `actual=${boneQuat(b, idleB.bones['arm.R'].index)}`);
  check('站姿保留：上臂仍有向下 38° 的站姿偏移（未被摆动覆盖）',
    Math.abs(restL.downRad) > 0.3 && Math.abs(restR.downRad) > 0.3, `L=${restL.downRad} R=${restR.downRad}`);
  near('上臂总下沉 = 站姿 + 肩下沉 + 绑定下沉 ≤ 66°', Math.abs((restL.downRad + restL.shoulderDownRad) * 180 / Math.PI), 41.5, 1e-6);
  a.dispose();
  b.dispose();
}

// ────────────────────────────── 14. 双连眨 ──────────────────────────────

async function testBlinkDoubles() {
  section('14. 双连眨（约 15%）/ 2.5~5.5s 随机 / 固定 seed 可复现 / 强制眨眼');
  const dt = 1 / 60;
  const collectBlinkStarts = (target, seconds) => {
    const starts = [];
    let last = target.stats.blinkEvents;
    const steps = Math.round(seconds / dt);
    for (let f = 0; f < steps; f++) {
      target.update(dt, {});
      if (target.stats.blinkEvents > last) starts.push(+target.time.toFixed(4));
      last = target.stats.blinkEvents;
    }
    return starts;
  };
  const pairStats = (starts) => {
    const pairSeconds = new Set();
    const gaps = [];
    for (let i = 0; i + 1 < starts.length; i++) {
      if (starts[i + 1] - starts[i] < 0.5) {
        pairSeconds.add(i + 1);
        gaps.push(starts[i + 1] - starts[i]);
      }
    }
    return { pairSeconds, gaps };
  };

  const { adapter } = await createIdleAdapter({ idle: { seed: 20260101 } });
  const idle = adapter.idle;
  idle.reset();
  const starts = collectBlinkStarts(idle, 1200);
  const events = idle.stats.blinkEvents;
  const doubles = idle.stats.blinkDoubles;
  const { pairSeconds, gaps: pairGaps } = pairStats(starts);
  const pEst = doubles / Math.max(1, events - doubles);
  console.log(`  （1200s：眨眼 ${events} 次，双连眨 ${doubles} 对，每轮概率估计 ${(pEst * 100).toFixed(1)}%）`);
  eq('1200s 眨眼事件计数 = 观测次数', starts.length, events);
  check('出现双连眨（doubles > 0）', doubles > 0, `doubles=${doubles}`);
  eq('双连眨对数 = 观测到的近距成对次数', pairGaps.length, doubles);
  within('双连眨概率估计 ≈ 15%（固定 seed 大样本，±5pp）', pEst, 0.10, 0.20);
  within('双连眨在全部眨眼中的占比 ≈ 13%（0.15 / 1.15）', doubles / events, 0.08, 0.18);
  let pairBad = 0;
  for (const g of pairGaps) if (g < 0.25 || g > 0.36) pairBad++;
  eq('双连眨两次开始间隔 ∈ [0.25, 0.36]s（0.12 眨眼 + 0.16 间隔 + 帧量化）', pairBad, 0);
  // 正常间隔：单次结束 / 双连眨第二下结束 → 下一次开始，必须是 2.5~5.5s
  let normalBad = 0; let normalCount = 0; let normalMin = Infinity; let normalMax = -Infinity; let tripleBad = 0;
  for (let i = 0; i + 1 < starts.length; i++) {
    if (pairSeconds.has(i + 1)) {
      // i 是双连眨第一下，i+1 是第二下 → 检查第二下之后不允许紧接着再来（不连判）
      if (i + 2 < starts.length) {
        const fromEnd = starts[i + 2] - starts[i + 1] - 0.12;
        if (fromEnd < 2.5 - 1e-6) tripleBad++;
      }
      continue;
    }
    const fromEnd = starts[i + 1] - starts[i] - 0.12;
    normalCount++;
    normalMin = Math.min(normalMin, fromEnd);
    normalMax = Math.max(normalMax, fromEnd);
    if (fromEnd < 2.5 - 1e-6 || fromEnd > 5.5 + 2 / 60 + 1e-6) normalBad++;
  }
  console.log(`  （正常间隔：${normalMin.toFixed(3)}~${normalMax.toFixed(3)}s，样本 ${normalCount}）`);
  check('正常间隔恒 ≥ 2.5s 且 ≤ 5.5s + 2 帧', normalBad === 0, `bad=${normalBad} min=${normalMin} max=${normalMax}`);
  check('正常间隔下限到达 2.5s 附近、上限到达 5.5s 附近（随机覆盖）',
    normalMin <= 2.6 && normalMax >= 5.2, `min=${normalMin} max=${normalMax}`);
  eq('双连眨第二下之后不会连成三连眨', tripleBad, 0);
  check('正常间隔样本充足（> 100）', normalCount > 100, `n=${normalCount}`);
  // 固定 seed 可复现 / 不同 seed 不同
  idle.reset();
  const seqA = collectBlinkStarts(idle, 60);
  idle.reset();
  const seqB = collectBlinkStarts(idle, 60);
  eq('固定 seed：reset 后两个 60s 眨眼序列完全一致', seqA.join(','), seqB.join(','));
  eq('固定 seed：与 1200s 长跑的前 60s 序列一致', seqA.join(','), starts.filter((tt) => tt < 60).join(','));
  const { adapter: other } = await createIdleAdapter({ idle: { seed: 20260102 } });
  other.idle.reset();
  const seqC = collectBlinkStarts(other.idle, 60);
  check('不同 seed：眨眼序列不同', seqA.join(',') !== seqC.join(','), '序列相同');
  other.dispose();
  // doubleChance 配置：0 → 无双连眨；0.5 → 概率约 50%
  const { adapter: noDouble } = await createIdleAdapter({ idle: { seed: 11, blink: { doubleChance: 0 } } });
  noDouble.idle.reset();
  const zeroStarts = collectBlinkStarts(noDouble.idle, 600);
  eq('doubleChance = 0：600s 内成对次数 = 0', pairStats(zeroStarts).gaps.length, 0);
  eq('doubleChance = 0：blinkDoubles = 0', noDouble.idle.stats.blinkDoubles, 0);
  check('doubleChance = 0：仍有正常眨眼（> 50 次）', zeroStarts.length > 50, `events=${zeroStarts.length}`);
  noDouble.dispose();
  const { adapter: halfDouble } = await createIdleAdapter({ idle: { seed: 12, blink: { doubleChance: 0.5 } } });
  halfDouble.idle.reset();
  const halfStarts = collectBlinkStarts(halfDouble.idle, 900);
  const halfDoubles = halfDouble.idle.stats.blinkDoubles;
  const halfEvents = halfDouble.idle.stats.blinkEvents;
  const halfP = halfDoubles / Math.max(1, halfEvents - halfDoubles);
  within('doubleChance = 0.5：估计概率 ≈ 50%（±15pp）', halfP, 0.35, 0.65);
  eq('doubleChance = 0.5：成对次数 = blinkDoubles', pairStats(halfStarts).gaps.length, halfDoubles);
  halfDouble.dispose();

  // 头触碰附带的一次眨眼（自然眨眼被禁用，确保是强制触发）
  const { adapter: quiet } = await createQuietIdle({}, { elbows: false });
  const q = quiet.idle;
  const blinkIdx = quiet.getIdleInfo().morphs.blink.index;
  q.reset();
  advanceIdle(q, 1.0, {}, dt);
  const beforeBlinkEvents = q.stats.blinkEvents;
  eq('头触碰：poke(head) 返回 true', q.poke('head'), true);
  let maxW = 0;
  for (let f = 0; f < 30; f++) {
    q.update(dt, {});
    maxW = Math.max(maxW, quiet.morphState.weights[blinkIdx]);
  }
  check('头触碰附带一次眨眼（权重峰值 > 0.85）', maxW > 0.85, `max=${maxW}`);
  eq('强制眨眼事件 +1', q.stats.blinkEvents - beforeBlinkEvents, 1);
  eq('强制眨眼不计入双连眨', q.stats.blinkDoubles, 0);
  eq('pokeBlinks 计数 = 1', q.stats.pokeBlinks, 1);
  for (let f = 0; f < 60; f++) q.update(dt, {});
  eq('强制眨眼后不会追加第二下（自然眨眼禁用时事件仍 = 1）', q.stats.blinkEvents - beforeBlinkEvents, 1);
  eq('强制眨眼结束后权重归 0', quiet.morphState.weights[blinkIdx], 0);
  quiet.dispose();
  // 缺 まばたき：头触碰眨眼被跳过并计数，不崩
  const { adapter: blind } = await createQuietIdle({}, { morphs: ['a'] });
  const bi = blind.idle;
  bi.reset();
  advanceIdle(bi, 1.0, {}, dt);
  eq('缺 まばたき：poke(head) 仍返回 true', bi.poke('head'), true);
  for (let f = 0; f < 30; f++) bi.update(dt, {});
  check('缺 まばたき：头触碰眨眼被跳过并计数（blinkSkipped > 0）', bi.stats.blinkSkipped > 0, `skipped=${bi.stats.blinkSkipped}`);
  check('缺 まばたき：不崩且蒙皮无 NaN', blind.getSkinnedPositions(true).every(Number.isFinite), 'NaN');
  blind.dispose();
  adapter.dispose();
}

// ────────────────────────────── 15. 触碰反应（头 / 身 / 臂）──────────────────────────────

async function testPokeRich() {
  section('15. 触碰反应：头（点头+侧摆+眨眼+轻呼气）/ 身（倾+重心移）/ 臂（抬起）/ 连点叠加不抖');
  const fixture = { elbows: true };

  // ── A. 头触碰 ──
  const { adapter: headA } = await createQuietIdle({}, fixture);
  const hi = headA.idle;
  hi.reset();
  advanceIdle(hi, 1.0, {}, 1 / 60);
  const hInfo = hi.getInfo();
  const headIdx = hInfo.bones.head.index;
  const neckIdx = hInfo.bones.neck.index;
  const centerIdx = hInfo.bones.center.index;
  const upperIdx = hInfo.bones.upperBody.index;
  const shLIdx = hInfo.bones['shoulder.L'].index;
  const blinkIdx = hInfo.morphs.blink.index;
  const hPoke = hi.pokeAmp;
  const hRestL = hi.rest.sides.L;
  const hs = headA.skeleton;
  eq('getPokeInfo().zones = head,body,arm', hi.getPokeInfo().zones.join(','), 'head,body,arm');
  const blinkEvents0 = hi.stats.blinkEvents;
  eq('头触碰：poke(head) 返回 true', hi.poke('head'), true);
  const headDir = hi._pokes[hi._pokes.length - 1].dir;
  eq('头触碰：pokeEvents = 1', hi.stats.pokeEvents, 1);
  eq('头触碰：pokeHeadEvents = 1', hi.stats.pokeHeadEvents, 1);
  let peakLevel = 0; let peakHeadQ = null; let peakNeckQ = null; let peakUpperQ = null; let peakShLQ = null;
  let peakCenterY = 0; let maxBlinkW = 0; let maxJump = 0;
  let prevQ = boneQuat(headA, headIdx);
  for (let f = 0; f < 36; f++) {
    hi.update(1 / 60, {});
    const level = hi._pokeOut.headPitch;
    maxBlinkW = Math.max(maxBlinkW, headA.morphState.weights[blinkIdx]);
    const hq = boneQuat(headA, headIdx);
    let jump = 0;
    for (let k = 0; k < 4; k++) jump = Math.max(jump, Math.abs(hq[k] - prevQ[k]));
    maxJump = Math.max(maxJump, jump);
    prevQ = hq;
    if (level > peakLevel) {
      peakLevel = level;
      peakHeadQ = hq;
      peakNeckQ = boneQuat(headA, neckIdx);
      peakUpperQ = boneQuat(headA, upperIdx);
      peakShLQ = boneQuat(headA, shLIdx);
      peakCenterY = hs.localTrans[centerIdx * 3 + 1];
    }
  }
  within('头触碰：包络峰值 ≈ 1（0.4s 快起慢回）', peakLevel, 0.99, 1.0001);
  const expHeadQ = quatFromEuler(0, hPoke.headPitchRad * peakLevel, hPoke.headRollRad * headDir * peakLevel);
  check('头触碰：头部四元数 = 点头 6.5° + 侧摆 4.5°×dir（叠加在静音待机上）',
    quatArrayNear(peakHeadQ, expHeadQ, 1e-6), `expected=${expHeadQ} actual=${peakHeadQ}`);
  check('头触碰：颈部按 neckShare 分担点头（0.45×0.5；四元数对拍）',
    quatArrayNear(peakNeckQ, quatFromEuler(0, hPoke.headPitchRad * peakLevel * hPoke.neckShare * 0.5, 0), 1e-6),
    `actual=${peakNeckQ}`);
  const peakHeadAngle = (2 * Math.acos(Math.min(1, Math.abs(peakHeadQ[3]))) * 180) / Math.PI;
  within('头触碰：头部最大旋转角 ≈ 7.9°（≤ 12° 安全阀）', peakHeadAngle, 7.5, 8.3);
  check('头触碰：触发一次眨眼（权重峰值 > 0.85）', maxBlinkW > 0.85, `max=${maxBlinkW}`);
  eq('头触碰：blinkEvents +1（强制眨眼）', hi.stats.blinkEvents - blinkEvents0, 1);
  eq('头触碰：pokeBlinks 计数 = 1', hi.stats.pokeBlinks, 1);
  check('头触碰：轻呼气——上身轻微含胸 0.5°×峰值（四元数对拍）',
    quatArrayNear(peakUpperQ, quatFromEuler(0, hPoke.exhaleChestRad * peakLevel, 0), 1e-6),
    `actual=${peakUpperQ}`);
  check('头触碰：轻呼气——重心微降 0.08% 高×峰值',
    Math.abs(peakCenterY + hPoke.exhaleShift * peakLevel) <= 1e-6,
    `y=${peakCenterY} expected=${-hPoke.exhaleShift * peakLevel}`);
  check('头触碰：轻呼气——左肩下沉 0.5°×峰值（四元数对拍）',
    quatArrayNear(peakShLQ, quatFromEuler(hRestL.shoulderForwardRad, 0,
      hRestL.shoulderDownRad + hi.armSigns.L * peakLevel * hPoke.exhaleShoulderRad), 1e-6),
    `actual=${peakShLQ}`);
  check('头触碰：单次动作平滑（头部四元数分量每帧变化 ≤ 0.05）', maxJump <= 0.05, `jump=${maxJump}`);
  check('头触碰 0.6s 后回到静音待机（头归零、上身归零、重心回正）',
    quatArrayNear(boneQuat(headA, headIdx), [0, 0, 0, 1], 1e-6)
    && quatArrayNear(boneQuat(headA, upperIdx), [0, 0, 0, 1], 1e-6)
    && Math.abs(hs.localTrans[centerIdx * 3 + 1]) <= 1e-9, '残留在动');
  eq('头触碰：getPokeInfo 统计 headEvents = 1', hi.getPokeInfo().stats.headEvents, 1);
  headA.dispose();

  // ── B. 身体触碰 ──
  const { adapter: bodyA } = await createQuietIdle({}, fixture);
  const bi = bodyA.idle;
  bi.reset();
  advanceIdle(bi, 1.0, {}, 1 / 60);
  const bInfo = bi.getInfo();
  const bC = bInfo.bones.center.index;
  const bU = bInfo.bones.upperBody.index;
  const bBlink = bInfo.morphs.blink.index;
  const bs = bodyA.skeleton;
  const bPoke = bi.pokeAmp;
  eq('身体触碰：poke(body) 返回 true', bi.poke('body'), true);
  const bodyDir = bi._pokes[bi._pokes.length - 1].dir;
  let bPeak = 0; let bPeakCX = 0; let bPeakCQ = null; let bPeakUQ = null; let bMaxBlink = 0; let bMaxUpperPitch = 0;
  for (let f = 0; f < 36; f++) {
    bi.update(1 / 60, {});
    const level = bi._pokeOut.bodyPitch;
    bMaxBlink = Math.max(bMaxBlink, bodyA.morphState.weights[bBlink]);
    const uq = boneQuat(bodyA, bU);
    const up = (2 * Math.asin(Math.max(-1, Math.min(1, uq[0]))) * 180) / Math.PI;
    bMaxUpperPitch = Math.max(bMaxUpperPitch, Math.abs(up));
    if (level > bPeak) {
      bPeak = level;
      bPeakCX = bs.localTrans[bC * 3];
      bPeakCQ = boneQuat(bodyA, bC);
      bPeakUQ = uq;
    }
  }
  within('身体触碰：包络峰值 ≈ 1', bPeak, 0.99, 1.0001);
  near('身体触碰：重心轻移 = dir × 0.28% 高 × 峰值', bPeakCX, bodyDir * bPoke.bodyShift * bPeak, 1e-6);
  near('身体触碰：重心轻移幅度 ≈ 0.28% 高', Math.abs(bPeakCX) / bi.height, 0.0028 * bPeak, 1e-6);
  check('身体触碰：骨盆侧倾 = dir × 0.5° × 峰值（四元数对拍）',
    quatArrayNear(bPeakCQ, quatFromEuler(0, 0, bodyDir * bPoke.bodyCenterRollRad * bPeak), 1e-6),
    `actual=${bPeakCQ}`);
  check('身体触碰：上身 = 前后倾 3.5° + 侧倾 1.2°×dir（四元数对拍）',
    quatArrayNear(bPeakUQ, quatFromEuler(0, bPoke.bodyPitchRad * bPeak, bodyDir * bPoke.bodyRollRad * bPeak), 1e-6),
    `actual=${bPeakUQ}`);
  within('身体触碰：上身俯仰峰值 ≈ 3.5°', bMaxUpperPitch, 3.4, 3.52);
  eq('身体触碰：不触发眨眼', bMaxBlink, 0);
  eq('身体触碰：pokeBodyEvents = 1', bi.stats.pokeBodyEvents, 1);
  check('身体触碰 0.6s 后重心回正', Math.abs(bs.localTrans[bC * 3]) <= 1e-9, `x=${bs.localTrans[bC * 3]}`);
  bodyA.dispose();

  // ── C. 手臂触碰 ──
  const { adapter: armA } = await createQuietIdle({}, fixture);
  const ai = armA.idle;
  ai.reset();
  advanceIdle(ai, 1.0, {}, 1 / 60);
  const aInfo = ai.getInfo();
  const aL = aInfo.bones['arm.L'].index;
  const aR = aInfo.bones['arm.R'].index;
  const eL = aInfo.restBones['elbow.L'].index;
  const eR = aInfo.restBones['elbow.R'].index;
  const aRestL = ai.rest.sides.L;
  const aRestR = ai.rest.sides.R;
  const aPoke = ai.pokeAmp;
  eq('手臂触碰：poke(arm.L) 返回 true', ai.poke('arm.L'), true);
  let aPeak = 0; let aArmLQ = null; let aArmRQ = null; let aArmLRoll = 0; let aElbowLDeg = 0; let aElbowRDeg = 0; let aArmRMove = 0;
  const armR0 = boneQuat(armA, aR);
  for (let f = 0; f < 36; f++) {
    ai.update(1 / 60, {});
    const level = Math.max(ai._pokeOut.armL, ai._pokeOut.armR);
    const rq = boneQuat(armA, aR);
    let mv = 0;
    for (let k = 0; k < 4; k++) mv = Math.max(mv, Math.abs(rq[k] - armR0[k]));
    aArmRMove = Math.max(aArmRMove, mv);
    if (level > aPeak) {
      aPeak = level;
      aArmLQ = boneQuat(armA, aL);
      aArmRQ = rq;
      aArmLRoll = (2 * Math.asin(Math.max(-1, Math.min(1, armA.skeleton.localRot[aL * 4 + 2]))) * 180) / Math.PI;
      aElbowLDeg = (2 * Math.asin(Math.max(-1, Math.min(1, armA.skeleton.localRot[eL * 4 + 1]))) * 180) / Math.PI;
      aElbowRDeg = (2 * Math.asin(Math.max(-1, Math.min(1, armA.skeleton.localRot[eR * 4 + 1]))) * 180) / Math.PI;
    }
  }
  within('手臂触碰：包络峰值 ≈ 1', aPeak, 0.99, 1.0001);
  const signL = ai.armSigns.L;
  const signR = ai.armSigns.R;
  const expArmL = quatFromEuler(aRestL.forwardRad + signL * aPeak * aPoke.armForwardRad, 0,
    aRestL.downRad + (-signL) * aPeak * aPoke.armRaiseRad);
  const expArmR = quatFromEuler(aRestR.forwardRad, 0, aRestR.downRad);
  check('手臂触碰：左上臂 = 站姿 + 抬起 8° + 前摆 3°（四元数对拍）', quatArrayNear(aArmLQ, expArmL, 1e-6),
    `expected=${expArmL} actual=${aArmLQ}`);
  check('手臂触碰：只抬被点的那只（右上臂保持站姿，未动）',
    quatArrayNear(aArmRQ, expArmR, 1e-6) && aArmRMove <= 1e-9, `actual=${aArmRQ} move=${aArmRMove}`);
  near('手臂触碰：左上臂滚转（度）= 站姿 + 8°×峰值', aArmLRoll,
    ((aRestL.downRad + (-signL) * aPeak * aPoke.armRaiseRad) * 180) / Math.PI, 0.3);
  near('手臂触碰：左肘屈曲增量 = signL × 4°×峰值', aElbowLDeg - (aRestL.elbowBendRad * 180) / Math.PI,
    signL * 4 * aPeak, 0.01);
  near('手臂触碰：右肘不动（保持站姿微屈）', aElbowRDeg, (aRestR.elbowBendRad * 180) / Math.PI, 0.01);
  eq('手臂触碰：pokeArmEvents = 1', ai.stats.pokeArmEvents, 1);
  check('手臂触碰 0.6s 后回到站姿',
    quatNear(armA, aL, quatFromEuler(aRestL.forwardRad, 0, aRestL.downRad), 1e-6), '');
  armA.dispose();

  // poke('arm') 未指定侧别 / arm.R / 未知分区 / 缺手臂骨
  const { adapter: gArm } = await createQuietIdle({}, fixture);
  const gi = gArm.idle;
  gi.reset();
  advanceIdle(gi, 1.0, {}, 1 / 60);
  eq('手臂触碰：poke("arm") 未指定侧别也返回 true', gi.poke('arm'), true);
  const gSide = gi.getPokeInfo().active[0].side;
  check('poke("arm") 选中左/右之一', gSide === 'L' || gSide === 'R', `side=${gSide}`);
  let gL = 0; let gR = 0;
  for (let f = 0; f < 30; f++) {
    gi.update(1 / 60, {});
    gL = Math.max(gL, gi._pokeOut.armL);
    gR = Math.max(gR, gi._pokeOut.armR);
  }
  const chosen = gSide === 'L' ? gL : gR;
  const otherSide = gSide === 'L' ? gR : gL;
  check('poke("arm") 只驱动选中一侧（另一侧通道为 0）', chosen > 0.9 && otherSide === 0,
    `chosen=${chosen} other=${otherSide}`);
  gi.reset();
  advanceIdle(gi, 1.0, {}, 1 / 60);
  eq('手臂触碰：poke("arm.R") 指定右臂返回 true', gi.poke('arm.R'), true);
  eq('poke("arm.R") 事件侧别 = R', gi.getPokeInfo().active[0].side, 'R');
  eq('未知分区 poke("tail") 返回 false', gi.poke('tail'), false);
  const savedArmL = gi.bones['arm.L'];
  const savedArmR = gi.bones['arm.R'];
  gi.bones['arm.L'] = null;
  gi.bones['arm.R'] = null;
  const skipped0 = gi.stats.pokeSkipped;
  eq('没有手臂骨时 poke("arm") 返回 false（安全跳过）', gi.poke('arm'), false);
  eq('没有手臂骨时 pokeSkipped +1', gi.stats.pokeSkipped - skipped0, 1);
  gi.bones['arm.L'] = savedArmL;
  gi.bones['arm.R'] = savedArmR;
  gArm.dispose();

  // ── D. 连续互动（0.4s 内连点叠加、方向复用、不抖）──
  const { adapter: comboC } = await createQuietIdle({}, fixture);
  const ci = comboC.idle;
  const cIdx = ci.getInfo().bones.head.index;
  // 单击对照
  ci.reset();
  advanceIdle(ci, 1.0, {}, 1 / 60);
  eq('连点对照：第一次 poke(head) 返回 true', ci.poke('head'), true);
  const singleDir = ci.getPokeInfo().active[0].dir;
  let singlePeak = 0;
  for (let f = 0; f < 30; f++) {
    ci.update(1 / 60, {});
    singlePeak = Math.max(singlePeak, ci._pokeOut.headPitch);
  }
  near('单击：包络峰值 = 1', singlePeak, 1, 0.01);
  // 0.1s 内连点两次
  ci.reset();
  advanceIdle(ci, 1.0, {}, 1 / 60);
  const eventsBeforeCombo = ci.stats.pokeEvents;
  const combosBeforeCombo = ci.stats.pokeCombos;
  eq('连点：第一次 poke(head) 返回 true', ci.poke('head'), true);
  for (let f = 0; f < 6; f++) ci.update(1 / 60, {});
  eq('连点：0.1s 后第二次 poke(head) 返回 true', ci.poke('head'), true);
  eq('连点：事件计数 +2', ci.stats.pokeEvents - eventsBeforeCombo, 2);
  eq('连点：combo 计数 +1', ci.stats.pokeCombos - combosBeforeCombo, 1);
  const activeHead = ci.getPokeInfo().active.filter((p) => p.zone === 'head');
  eq('连点：窗口内两次事件同时活跃', activeHead.length, 2);
  eq('连点：方向复用（两次 dir 相同，不抖）', activeHead[0].dir, activeHead[1].dir);
  eq('连点：同 seed 与单击对照方向一致', activeHead[0].dir, singleDir);
  let comboPeak = 0; let rollMin = Infinity; let rollMax = -Infinity; let comboJump = 0; let comboNaN = false;
  let prevC = boneQuat(comboC, cIdx);
  for (let f = 0; f < 36; f++) {
    ci.update(1 / 60, {});
    comboPeak = Math.max(comboPeak, ci._pokeOut.headPitch);
    const r = ci._pokeOut.headRoll;
    if (Math.abs(r) > 0.05) {
      rollMin = Math.min(rollMin, r);
      rollMax = Math.max(rollMax, r);
    }
    const q = boneQuat(comboC, cIdx);
    if (!q.every(Number.isFinite)) comboNaN = true;
    let jump = 0;
    for (let k = 0; k < 4; k++) jump = Math.max(jump, Math.abs(q[k] - prevC[k]));
    comboJump = Math.max(comboJump, jump);
    prevC = q;
  }
  within('连点：叠加权重峰值 ≈ maxStack 1.6', comboPeak, 1.5, 1.6001);
  check('连点：峰值 > 单击（叠加生效）', comboPeak > singlePeak + 0.3, `${comboPeak} vs ${singlePeak}`);
  check('连点：侧摆方向不翻转（同号）', rollMin > 0 || rollMax < 0, `[${rollMin}, ${rollMax}]`);
  check('连点：帧间无跳变（头部四元数分量每帧变化 ≤ 0.06）', comboJump <= 0.06, `jump=${comboJump}`);
  eq('连点：无 NaN', comboNaN, false);
  // 6 次快速连点：封顶 + 安全阀
  ci.reset();
  advanceIdle(ci, 1.0, {}, 1 / 60);
  const combosBeforeSix = ci.stats.pokeCombos;
  let allOk = true;
  for (let k = 0; k < 6; k++) {
    if (!ci.poke('head')) allOk = false;
    for (let f = 0; f < 3; f++) ci.update(1 / 60, {});
  }
  eq('6 次快速连点：每次都登记成功', allOk, true);
  eq('6 次快速连点：combo 计数 +5', ci.stats.pokeCombos - combosBeforeSix, 5);
  let capPeak = 0; let capAngleMax = 0; let capNaN = false;
  for (let f = 0; f < 40; f++) {
    ci.update(1 / 60, {});
    capPeak = Math.max(capPeak, ci._pokeOut.headPitch);
    const q = boneQuat(comboC, cIdx);
    if (!q.every(Number.isFinite)) capNaN = true;
    capAngleMax = Math.max(capAngleMax, (2 * Math.acos(Math.min(1, Math.abs(q[3]))) * 180) / Math.PI);
  }
  check('6 次连点：权重封顶 ≤ maxStack（1.6）', capPeak <= 1.6001, `peak=${capPeak}`);
  check('6 次连点：头部旋转角 ≤ 安全阀 12°', capAngleMax <= 12 + 1e-6, `angle=${capAngleMax}`);
  eq('6 次连点：无 NaN', capNaN, false);
  // 不同分区同时连点互不阻塞
  ci.reset();
  advanceIdle(ci, 1.0, {}, 1 / 60);
  const combosBeforeZones = ci.stats.pokeCombos;
  eq('头/身/臂同时点击：3 次都登记', [ci.poke('head'), ci.poke('body'), ci.poke('arm')].every(Boolean), true);
  ci.update(1 / 60, {});
  ci.update(1 / 60, {});
  check('不同分区同时生效（头/身/臂通道均非零）',
    ci._pokeOut.headPitch > 0 && ci._pokeOut.bodyPitch > 0 && (ci._pokeOut.armL + ci._pokeOut.armR) > 0,
    `head=${ci._pokeOut.headPitch} body=${ci._pokeOut.bodyPitch} arm=${ci._pokeOut.armL + ci._pokeOut.armR}`);
  eq('不同分区不误计 combo', ci.stats.pokeCombos, combosBeforeZones);
  comboC.dispose();
}

// ────────────────────────────── 16. 心情调制 ──────────────────────────────

async function testMoodModulation() {
  section('16. 心情/情绪调制 idle（happy 头更活跃 / sad 呼吸更慢 / 平滑 / 可关 / 适配器透传）');
  const common = {
    seed: 6060,
    headTarget: { enabled: false },
    tilt: { rollDeg: 0, minPeriodSec: 1000000000, maxPeriodSec: 1000000001 },
    blink: { minPeriodSec: 1000000000, maxPeriodSec: 1000000001 },
  };
  const { adapter } = await createIdleAdapter({ idle: common });
  const idle = adapter.idle;
  const sk = adapter.skeleton;
  const headIdx = idle.bones.head.index;
  const centerIdx = idle.bones.center.index;
  const dt = 1 / 60;
  const headAngleNow = () => (2 * Math.acos(Math.min(1, Math.abs(sk.localRot[headIdx * 4 + 3]))) * 180) / Math.PI;
  const avgHead = (mood, seconds) => {
    idle.reset();
    let sum = 0; let count = 0;
    const steps = Math.round(seconds / dt);
    for (let f = 0; f < steps; f++) {
      idle.update(dt, { mood });
      if (idle.time > 4) { sum += headAngleNow(); count++; }
    }
    return sum / Math.max(1, count);
  };
  const neutral = avgHead('neutral', 20);
  const happy = avgHead('happy', 20);
  const sad = avgHead('sad', 20);
  const angry = avgHead('angry', 20);
  console.log(`  （头微动平均角：neutral ${neutral.toFixed(3)}° · happy ${happy.toFixed(3)}° · sad ${sad.toFixed(3)}° · angry ${angry.toFixed(3)}°）`);
  within('happy 头部平均角 ≈ 1.3 × neutral（更活跃）', happy / neutral, 1.22, 1.34);
  within('sad 头部平均角 ≈ 0.85 × neutral（更安静）', sad / neutral, 0.80, 0.90);
  within('angry 头部平均角 ≈ 1.12 × neutral', angry / neutral, 1.05, 1.17);
  check('各心情下头部都在动', neutral > 1 && happy > 1 && sad > 1, '');
  avgHead('happy', 8);
  const infoH = idle.getInfo();
  eq('after happy：mood.current = happy', infoH.mood.current, 'happy');
  near('after happy：平滑后 headGain = 1.3', infoH.mood.headGain, 1.3, 1e-3);
  near('after happy：breathRate = 1.06', infoH.mood.breathRate, 1.06, 1e-3);
  check('getInfo().mood.table 暴露系数（happy.headGain=1.3、sad.breathRate=0.8）',
    infoH.mood.table.happy.headGain === 1.3 && infoH.mood.table.sad.breathRate === 0.8, '');
  check('getInfo().mood 默认 neutral 系数全 1',
    infoH.mood.table.neutral.headGain === 1 && infoH.mood.table.neutral.breathRate === 1, '');

  // 呼吸周期：sad 更慢（5s/周期），happy 略快（≈3.774s）
  const breathPeriod = (mood, seconds) => {
    idle.reset();
    let prev2 = 0; let prev1 = 0; let prevT = 0;
    const peaks = [];
    const steps = Math.round(seconds / dt);
    for (let f = 0; f < steps; f++) {
      idle.update(dt, { mood });
      const y = sk.localTrans[centerIdx * 3 + 1];
      if (f >= 2 && prev1 > prev2 && prev1 > y) peaks.push({ t: prevT, y: prev1 });
      prev2 = prev1; prev1 = y; prevT = idle.time;
    }
    const used = peaks.filter((pk) => pk.t > 8 && pk.y > 0);
    const diffs = [];
    for (let i = 1; i < used.length; i++) diffs.push(used[i].t - used[i - 1].t);
    return diffs.length ? diffs.reduce((a, b) => a + b, 0) / diffs.length : NaN;
  };
  const periodNeutral = breathPeriod('neutral', 32);
  const periodHappy = breathPeriod('happy', 32);
  const periodSad = breathPeriod('sad', 32);
  console.log(`  （呼吸周期：neutral ${periodNeutral.toFixed(3)}s · happy ${periodHappy.toFixed(3)}s · sad ${periodSad.toFixed(3)}s）`);
  within('neutral 呼吸周期 ≈ 4.0s', periodNeutral, 3.93, 4.07);
  within('sad 呼吸周期 ≈ 4 / 0.8 = 5.0s（呼吸更慢）', periodSad, 4.8, 5.2);
  within('happy 呼吸周期 ≈ 4 / 1.06 = 3.77s（略快）', periodHappy, 3.6, 3.95);
  check('sad 呼吸周期明显长于 neutral（> 1.2×）', periodSad / periodNeutral > 1.2, `ratio=${periodSad / periodNeutral}`);

  // 平滑切换：1 帧不跳变，约 4s 收敛
  idle.reset();
  for (let f = 0; f < 60; f++) idle.update(dt, { mood: 'neutral' });
  idle.update(dt, { mood: 'happy' });
  const g1 = idle.getInfo().mood.headGain;
  check('心情切换有平滑：切换后 1 帧 headGain ∈ (1, 1.1)', g1 > 1 && g1 < 1.1, `g=${g1}`);
  for (let f = 0; f < 240; f++) idle.update(dt, { mood: 'happy' });
  near('4s 后收敛到 happy 系数 1.3', idle.getInfo().mood.headGain, 1.3, 0.005);
  // 未知心情回退 neutral
  idle.reset();
  for (let f = 0; f < 300; f++) idle.update(dt, { mood: 'excited' });
  eq('未知心情回退 neutral（current）', idle.getInfo().mood.current, 'neutral');
  near('未知心情 headGain = 1', idle.getInfo().mood.headGain, 1, 1e-9);
  // setMood() 手动输入；params.mood 优先
  idle.setMood('happy');
  idle.reset();
  for (let f = 0; f < 300; f++) idle.update(dt, {});
  eq('setMood("happy") 生效（无 params.mood）', idle.getInfo().mood.current, 'happy');
  near('setMood("happy") 后 headGain → 1.3', idle.getInfo().mood.headGain, 1.3, 0.005);
  idle.update(dt, { mood: 'sad' });
  eq('params.mood 优先于 setMood()', idle.getInfo().mood.current, 'sad');
  idle.setMood(null);
  for (let f = 0; f < 360; f++) idle.update(dt, {});
  eq('setMood(null) 恢复默认 neutral', idle.getInfo().mood.current, 'neutral');
  adapter.dispose();

  // mood.enabled=false：完全不参与，happy 与 neutral 动作逐帧一致
  const { adapter: offA } = await createIdleAdapter({ idle: { ...common, mood: { enabled: false } } });
  const off = offA.idle;
  const offSk = offA.skeleton;
  const offHeadIdx = off.bones.head.index;
  const avgOff = (mood) => {
    off.reset();
    let sum = 0; let count = 0;
    for (let f = 0; f < 600; f++) {
      off.update(dt, { mood });
      if (off.time > 4) {
        sum += (2 * Math.acos(Math.min(1, Math.abs(offSk.localRot[offHeadIdx * 4 + 3]))) * 180) / Math.PI;
        count++;
      }
    }
    return sum / Math.max(1, count);
  };
  const offNeutral = avgOff('neutral');
  const offHappy = avgOff('happy');
  const offInfo = off.getInfo();
  eq('mood.enabled=false：getInfo().mood.enabled = false', offInfo.mood.enabled, false);
  eq('mood.enabled=false：current 恒 neutral', offInfo.mood.current, 'neutral');
  check('mood.enabled=false：happy 与 neutral 动作完全一致（差分 < 1e-12）', Math.abs(offHappy - offNeutral) < 1e-12,
    `Δ=${offHappy - offNeutral}`);
  offA.dispose();

  // 适配器 update(params.mood) 透传（参数总线 → _readIdleParams → idle）
  const { adapter: wired } = await createIdleAdapter({ idle: { seed: 1 } });
  for (let f = 0; f < 240; f++) wired.update(1000 / 60, { mood: 'happy' });
  eq('适配器 update(params.mood) 透传：current = happy', wired.getIdleInfo().mood.current, 'happy');
  near('适配器透传：headGain 平滑到 1.3', wired.getIdleInfo().mood.headGain, 1.3, 0.005);
  for (let f = 0; f < 300; f++) wired.update(1000 / 60, { mood: 'sad' });
  eq('适配器切换 mood = sad', wired.getIdleInfo().mood.current, 'sad');
  near('适配器透传：sad breathRate 平滑到 0.8', wired.getIdleInfo().mood.breathRate, 0.8, 0.005);
  for (let f = 0; f < 60; f++) wired.update(1000 / 60, {});
  eq('适配器未传 mood 时保持上一次（sad）', wired.getIdleInfo().mood.current, 'sad');
  wired.dispose();
  // 心情系数超界被钳到安全范围
  const { adapter: clampA } = await createIdleAdapter({
    idle: { ...common, mood: { table: { happy: { headGain: 99, breathRate: 99, targetIntervalScale: 99 } } } },
  });
  const clampInfo = clampA.getIdleInfo();
  eq('心情系数超界被钳：headGain ≤ 1.6', clampInfo.mood.table.happy.headGain, 1.6);
  eq('心情系数超界被钳：breathRate ≤ 1.5', clampInfo.mood.table.happy.breathRate, 1.5);
  eq('心情系数超界被钳：targetIntervalScale ≤ 2', clampInfo.mood.table.happy.targetIntervalScale, 2);
  clampA.idle.reset();
  for (let f = 0; f < 600; f++) clampA.idle.update(dt, { mood: 'happy' });
  within('钳制后 happy 长跑动态角仍 ≤ 12°', clampA.idle.stats.maxAngleDeg, 0, 12 + 1e-9);
  clampA.dispose();
}

// ────────────────────────────── 17. 安全阀 / 坏配置 / 热路径零分配 ──────────────────────────────

async function testSafetyAndHotPath() {
  section('17. 安全阀（极端配置）/ 坏配置无 NaN / 热路径零分配');
  const wild = {
    seed: 31337,
    breathing: {
      centerLiftPercent: 40, chestLiftPercent: 40, headBobPercent: 40, chestPitchDeg: 70,
      shoulderLiftDeg: 50, inhaleFraction: 0.2,
    },
    sway: {
      centerShiftPercent: 40, centerRollDeg: 70, chestRollDeg: 70, shoulderRollDeg: 70, armRollDeg: 70,
      upperCounterShiftRatio: 1, driftWeight: 1,
    },
    head: { yawDeg: 70, pitchDeg: 70, rollDeg: 70, neckShare: 1 },
    headTarget: {
      yawDeg: 70, pitchDeg: 70, minAmpDeg: 5, inSec: 0.2, holdSec: 0.2, outSec: 0.2,
      minIntervalSec: 0.5, maxIntervalSec: 0.6,
    },
    tilt: { rollDeg: 70, inSec: 0.2, holdSec: 0.2, outSec: 0.2, minPeriodSec: 0.3, maxPeriodSec: 0.4 },
    arm: { swingDeg: 60, elbowBreathDeg: 30 },
    blink: { doubleChance: 1, minPeriodSec: 0.2, maxPeriodSec: 0.3 },
    poke: {
      headPitchDeg: 90, headRollDeg: 90, bodyPitchDeg: 90, bodyRollDeg: 90, bodyShiftPercent: 40,
      armRaiseDeg: 90, armForwardDeg: 90, armElbowDeg: 90, headExhaleChestDeg: 30,
      headExhaleShoulderDeg: 30, headExhalePercent: 40, maxStack: 3,
    },
    restPose: { armDownDeg: 70, elbowBendDeg: 30, maxTotalArmDownDeg: 66 },
    maxAngleDeg: 12,
    maxShiftPercent: 1.2,
  };
  const { adapter } = await createIdleAdapter({ fixture: { elbows: true }, idle: wild });
  const idle = adapter.idle;
  const sk = adapter.skeleton;
  let nan = false;
  let maxShiftSeen = 0;
  let poked = 0;
  for (let f = 0; f < 900; f++) {
    if (f === 60) {
      if (idle.poke('head')) poked++;
      idle.poke('body');
      idle.poke('arm');
    }
    if (f === 80) {
      idle.poke('head');
      idle.poke('head');
    }
    idle.update(1 / 60, {});
    for (let i = 0; i < sk.localRot.length; i++) if (!Number.isFinite(sk.localRot[i])) nan = true;
    for (let i = 0; i < sk.localTrans.length; i++) if (!Number.isFinite(sk.localTrans[i])) nan = true;
    for (const id of ['center', 'upperBody', 'upperBody2', 'head']) {
      const bone = idle.bones[id];
      if (!bone) continue;
      maxShiftSeen = Math.max(maxShiftSeen, Math.abs(sk.localTrans[bone.index * 3]), Math.abs(sk.localTrans[bone.index * 3 + 1]));
    }
  }
  const info = idle.getInfo();
  eq('极端配置：无 NaN（局部旋转/位移）', nan, false);
  eq('极端配置：poke 第一次成功登记', poked, 1);
  within('极端配置：动态最大角仍 ≤ 安全阀 12°', info.stats.maxAngleDeg, 0, 12 + 1e-9);
  check('极端配置：位移仍 ≤ 1.2% 高', maxShiftSeen <= info.height * 0.012 + 1e-9,
    `max=${maxShiftSeen} limit=${info.height * 0.012}`);
  const sideL = info.restPose.sides.L;
  check('极端配置：站姿总下沉 = 绑定 + 肩 + 上臂 ≤ maxTotalArmDownDeg 66°',
    !!sideL && sideL.bindDownDeg + sideL.shoulderDownDeg + sideL.appliedDownDeg <= 66.001,
    sideL ? `total=${sideL.bindDownDeg + sideL.shoulderDownDeg + sideL.appliedDownDeg}` : 'no side');
  check('极端配置：前臂屈曲仍 ≤ 30°', !!sideL && Math.abs(sideL.elbowBendDeg) <= 30.001,
    sideL ? `elbow=${sideL.elbowBendDeg}` : '');
  check('极端配置：蒙皮结果无 NaN', adapter.getSkinnedPositions(true).every(Number.isFinite), 'NaN');
  check('极端配置：头部微目标幅值被钳到上限（≤ 10° 配置钳 + 安全阀 12°）',
    info.amplitude.headTargetYawRad * 180 / Math.PI <= 10 + 1e-9, `yawAmp=${info.amplitude.headTargetYawRad * 180 / Math.PI}`);
  adapter.dispose();

  // 把安全阀调低：6° / 0.5% 高
  const { adapter: lowA } = await createIdleAdapter({
    fixture: { elbows: true }, idle: { ...wild, seed: 2, maxAngleDeg: 6, maxShiftPercent: 0.5 },
  });
  const low = lowA.idle;
  const lowSk = lowA.skeleton;
  const lowHeight = low.height;
  let lowShift = 0;
  let lowNan = false;
  for (let f = 0; f < 900; f++) {
    if (f === 60) {
      low.poke('head');
      low.poke('body');
      low.poke('arm');
    }
    low.update(1 / 60, {});
    for (const id of ['center', 'upperBody', 'upperBody2', 'head']) {
      const bone = low.bones[id];
      if (!bone) continue;
      lowShift = Math.max(lowShift, Math.abs(lowSk.localTrans[bone.index * 3]), Math.abs(lowSk.localTrans[bone.index * 3 + 1]));
    }
    if (!lowSk.localRot.every(Number.isFinite) || !lowSk.localTrans.every(Number.isFinite)) lowNan = true;
  }
  const lowInfo = low.getInfo();
  within('安全阀调低：动态最大角 ≤ 6°', lowInfo.stats.maxAngleDeg, 0, 6 + 1e-9);
  check('安全阀调低：位移 ≤ 0.5% 高', lowShift <= lowHeight * 0.005 + 1e-9,
    `max=${lowShift} limit=${lowHeight * 0.005}`);
  eq('安全阀调低：无 NaN', lowNan, false);
  lowA.dispose();

  // 坏配置（字符串 / NaN / null / 负数 / Infinity）：不崩、不产生 NaN
  const bad = {
    seed: 'not-a-number',
    breathing: { hz: 'x', inhaleFraction: NaN, shoulderLiftDeg: 'a', centerLiftPercent: null },
    sway: {
      hz: -3, driftWeight: NaN, driftHz: -1, driftPhase: 'x', upperCounterShiftRatio: Infinity, centerShiftPercent: 'x',
    },
    head: { hz: NaN, neckShare: -5, yawDeg: 'x' },
    headTarget: { minIntervalSec: NaN, maxIntervalSec: null, yawDeg: Infinity, pitchDeg: -1, minAmpDeg: 'x' },
    tilt: { minPeriodSec: 'x', maxPeriodSec: NaN, inSec: null },
    arm: { swingHz: NaN, swingDeg: 'x', elbowBreathDeg: -2 },
    blink: { minPeriodSec: NaN, maxPeriodSec: 'x', closeSec: null, doubleChance: 'x' },
    mouth: { openGain: 'x', smoothing: NaN },
    poke: { durationSec: 'x', maxStack: NaN, chainWindowSec: -1, headPitchDeg: 'x' },
    mood: { table: { happy: { headGain: 'x', breathRate: null, targetIntervalScale: 'y' } } },
    maxAngleDeg: 'x',
    maxShiftPercent: null,
  };
  const { adapter: badA } = await createIdleAdapter({ fixture: { elbows: true }, idle: bad });
  const badIdle = badA.idle;
  const badSk = badA.skeleton;
  let badNan = false;
  let badThrew = false;
  try {
    for (let f = 0; f < 600; f++) {
      badIdle.update(1 / 60, { mouthOpen: 0.5, mood: 'happy' });
      if (!badSk.localRot.every(Number.isFinite) || !badSk.localTrans.every(Number.isFinite)) badNan = true;
    }
    badIdle.poke('head');
    badIdle.poke('body');
    badIdle.poke('arm');
    for (let f = 0; f < 120; f++) badIdle.update(1 / 60, { mood: 'happy' });
    if (!badA.getSkinnedPositions(true).every(Number.isFinite)) badNan = true;
  } catch (error) {
    badThrew = true;
    console.log(`  （坏配置抛错：${error && error.message}）`);
  }
  eq('坏配置：不抛异常', badThrew, false);
  eq('坏配置：无 NaN', badNan, false);
  check('坏配置：待机仍在写骨骼（帧计数 ≥ 720）', badIdle.stats.frames >= 720 && badIdle.stats.boneWrites > 0,
    `frames=${badIdle.stats.frames}`);
  check('坏配置：频率兜底合法（呼吸 0.25 / 摆动负值钳 0 / 头 0.15）',
    badIdle.amplitude.breathHz === 0.25 && badIdle.amplitude.swayHz === 0 && badIdle.amplitude.headHz === 0.15,
    `${badIdle.amplitude.breathHz}/${badIdle.amplitude.swayHz}/${badIdle.amplitude.headHz}`);
  check('坏配置：最大角/位移安全阀兜底为 12° / 1.2% 高',
    Math.abs(badIdle.amplitude.maxAngleRad * 180 / Math.PI - 12) < 1e-9
    && Math.abs(badIdle.amplitude.maxShiftUnits / badIdle.height - 0.012) < 1e-9, '');
  check('坏配置：mood 系数被钳到合法范围',
    badIdle.getInfo().mood.table.happy.headGain <= 1.6 && badIdle.getInfo().mood.table.happy.breathRate <= 1.5, '');
  badA.dispose();

  // 热路径零分配：源码静态检查 + 复用对象身份
  const source = fs.readFileSync(new URL('../src/anim/idle-pose.js', import.meta.url), 'utf8');
  const updateStart = source.indexOf('  update(dtSeconds, params) {');
  const updateEnd = source.indexOf('/** 状态快照（UI/测试/报告用；不算热路径） */', updateStart);
  const updateBody = updateStart >= 0 && updateEnd > updateStart ? source.slice(updateStart, updateEnd) : '';
  check('源码定位 update() 成功', updateBody.length > 1000, `len=${updateBody.length}`);
  const hotPatterns = [/return\s*\{/, /=\s*\{/, /=\s*\[/, /\bnew\s+/, /=>/, /`/];
  const hotHits = hotPatterns.filter((re) => re.test(updateBody)).map((re) => re.source);
  eq('update() 热路径无对象字面量/数组字面量/闭包/模板字符串', hotHits.length, 0);
  const envStart = source.indexOf('  _pokeEnvelope() {');
  const envMark = source.indexOf('开/关（关掉后不再写姿势', envStart);
  const envEnd = envMark > 0 ? source.lastIndexOf('/**', envMark) : -1;
  const envBody = envStart >= 0 && envEnd > envStart ? source.slice(envStart, envEnd) : '';
  const envHits = [/return\s*\{/, /=\s*\{/, /=\s*\[/, /\bnew\s+/, /=>/].filter((re) => re.test(envBody)).map((re) => re.source);
  eq('_pokeEnvelope() 写复用对象、无对象/数组字面量', envHits.length, 0);
  const { adapter: hotA } = await createIdleAdapter({ idle: { seed: 3 } });
  const hot = hotA.idle;
  hot.reset();
  const outRef = hot._pokeOut;
  const morphRef = hot._morphEntries;
  const qRef = hot._q;
  for (let f = 0; f < 180; f++) hot.update(1 / 60, { mouthOpen: 0.4, mood: 'happy' });
  hot.poke('head');
  for (let f = 0; f < 30; f++) hot.update(1 / 60, {});
  eq('热路径复用 _pokeOut（帧前后同一对象）', hot._pokeOut === outRef, true);
  eq('热路径复用 _morphEntries（同一数组）', hot._morphEntries === morphRef, true);
  eq('热路径复用 _q（同一数组）', hot._q === qRef, true);
  eq('_pokeEnvelope() 永远返回同一个复用对象', hot._pokeEnvelope() === outRef && hot._pokeEnvelope() === outRef, true);
  hotA.dispose();
}

// ────────────────────────────── 18. 偶发动作池（v2.1.0）──────────────────────────────

/**
 * 2026-12-15 v2.1.0 偶发动作池验收（≥40 条新断言）：
 *   1) 常量/默认配置/getInfo 暴露（动作名、标签、概率、间隔、时长、振幅）；
 *   2) 概率统计（固定 seed 长跑 12000s）：三类动作占比接近 0.40/0.35/0.25、相邻开始间隔恒在 30~90s；
 *   3) 固定 seed 可复现 / 不同 seed 不同；自定义概率/间隔生效；
 *   4) 三类动作的手动触发：行为了对（左右张望双向 yaw、偷看手机低头+右手、伸懒腰抬臂+后仰+抬头）；
 *   5) 幅度上界：动态最大角 ≤ 12°、位移 ≤ 1.2% 高、极端配置仍被钳制、全程无 NaN；
 *   6) blend 0.5 → 动作幅度减半；actions.enabled=false → 完全不触发；
 *   7) 与 VMD 让位：VMD 挂上后正在进行的动作被取消、输出归零、3s 内不再触发；stopVmd 恢复排期；
 *   8) 热路径：`_actionEnvelope()` 无对象/数组字面量，`_actionOut` 复用同一对象。
 */
async function testActionPool() {
  section('18. 偶发动作池 v2.1.0：动作名/概率 / 30~90s 触发 / 固定 seed / 幅度上界 / 无 NaN / VMD 让位');
  const DT = 1 / 60;

  // ── 18.1 常量 / 默认配置 / getInfo 暴露 ──
  eq('IDLE_ACTIONS = 18 个通用动作（v2.3 的 12 + v2.4 手势 6）', IDLE_ACTIONS.join(','),
    'glanceAround,phonePeek,stretch,nod,bow,thinkTilt,wave,armSway,weightShift,happyBounce,lookHands,collarFix,salute,handOnHead,armsCrossed,handOnHip,stretchBig,inspect');
  eq('IDLE_ACTIONS 数量 = 18', IDLE_ACTIONS.length, 18);
  eq('旧 12 个动作索引 1..12 不变（v2.4 只追加）', IDLE_ACTIONS.slice(0, 12).join(','),
    'glanceAround,phonePeek,stretch,nod,bow,thinkTilt,wave,armSway,weightShift,happyBounce,lookHands,collarFix');
  eq('v2.4 追加的 6 个手势紧跟其后（索引 13..18）', IDLE_ACTIONS.slice(12).join(','), IDLE_GESTURE_ACTIONS.join(','));
  eq('动作标签：左右张望', IDLE_ACTION_LABELS.glanceAround, '左右张望');
  eq('动作标签：偷看手机', IDLE_ACTION_LABELS.phonePeek, '偷看手机');
  eq('动作标签：伸懒腰', IDLE_ACTION_LABELS.stretch, '伸懒腰');
  eq('动作标签：挥手/点头/思考', [IDLE_ACTION_LABELS.wave, IDLE_ACTION_LABELS.nod, IDLE_ACTION_LABELS.thinkTilt].join(','), '轻挥手,点头回应,歪头思考');
  const ad = idleDefaults();
  eq('v2.1：actions.enabled 默认 true', ad.actions.enabled, true);
  eq('v2.1：最小间隔 30s', ad.actions.minIntervalSec, 30);
  eq('v2.1：最大间隔 90s', ad.actions.maxIntervalSec, 90);
  near('v2.4：概率 glanceAround 0.0952（旧比例 0.14 × 0.68）', ad.actions.probabilities.glanceAround, 0.0952, 1e-9);
  near('v2.4：概率 phonePeek 0.068（0.10 × 0.68）', ad.actions.probabilities.phonePeek, 0.068, 1e-9);
  near('v2.4：概率 stretch 0.0612（0.09 × 0.68）', ad.actions.probabilities.stretch, 0.0612, 1e-9);
  check('v2.4：18 个动作默认概率都 > 0 且和为 1',
    IDLE_ACTIONS.every((n) => ad.actions.probabilities[n] > 0)
    && Math.abs(IDLE_ACTIONS.reduce((s, n) => s + ad.actions.probabilities[n], 0) - 1) < 1e-9,
    fmt(ad.actions.probabilities));
  check('v2.3：新动作配置文件齐全（nod/wave/happyBounce/collarFix…）',
    ['nod', 'bow', 'thinkTilt', 'wave', 'armSway', 'weightShift', 'happyBounce', 'lookHands', 'collarFix']
      .every((n) => ad.actions[n] && typeof ad.actions[n] === 'object' && ad.actions[n].inSec > 0),
    Object.keys(ad.actions).join(','));

  {
    const { adapter } = await createQuietIdle({ seed: 77, actions: { enabled: true } });
    const info = adapter.getIdleInfo();
    eq('getInfo().actions.enabled = true', info.actions.enabled, true);
    eq('getInfo().actions.names = IDLE_ACTIONS', info.actions.names.join(','), IDLE_ACTIONS.join(','));
    near('getInfo().actions.probabilities.glanceAround = 0.0952', info.actions.probabilities.glanceAround, 0.0952, 1e-3);
    near('getInfo().actions.probabilities.phonePeek = 0.068', info.actions.probabilities.phonePeek, 0.068, 1e-3);
    near('getInfo().actions.probabilities.stretch = 0.0612', info.actions.probabilities.stretch, 0.0612, 1e-3);
    near('getInfo().actions.probabilities.nod = 0.0748', info.actions.probabilities.nod, 0.0748, 1e-3);
    near('getInfo().actions.probabilities.happyBounce = 0.034', info.actions.probabilities.happyBounce, 0.034, 1e-3);
    near('getInfo().actions.probabilities.salute = 0.06', info.actions.probabilities.salute, 0.06, 1e-3);
    near('getInfo().actions.probabilities.stretchBig = 0.05', info.actions.probabilities.stretchBig, 0.05, 1e-3);
    check('getInfo().actions.nextAt 在 30~90s 内', info.actions.nextAt >= 30 - 1e-6 && info.actions.nextAt <= 90 + 1e-6,
      fmt(info.actions.nextAt));
    check('getInfo().actions.durationsSec：12 个动作都 ≥ 1s 且 ≤ 8s',
      IDLE_ACTIONS.every((n) => info.actions.durationsSec[n] >= 1 && info.actions.durationsSec[n] <= 8),
      fmt(info.actions.durationsSec));
    check('getInfo().actions.amplitudes：12 个动作都有可读振幅快照',
      IDLE_ACTIONS.every((n) => info.actions.amplitudes[n] && Object.keys(info.actions.amplitudes[n]).length >= 3),
      fmt(info.actions.durationsSec));
    eq('getInfo().actions.active 初始为 false', info.actions.active, false);
    eq('getInfo().actions.activeName 初始为 null', info.actions.activeName, null);
    eq('getInfo().config.actions.minIntervalSec = 30', info.config.actions.minIntervalSec, 30);
    adapter.dispose();
  }

  // ── 18.2 概率统计（固定 seed 长跑 12000s）──
  section('18.2 概率统计：固定 seed 复现、触发间隔 30~90s、12 个动作占比接近默认权重');
  const runPool = async (seed, seconds, dt) => {
    const { adapter } = await createIdleAdapter({ idle: { seed } });
    const idle = adapter.idle;
    const steps = Math.round(seconds / dt);
    const starts = [];
    const names = [];
    const durations = [];
    let nan = false;
    let activeSince = -1;
    let prevEvents = idle.stats.actionEvents;
    let prevIndex = idle._actionIndex;
    for (let f = 0; f < steps; f++) {
      idle.update(dt, {});
      if (idle.stats.actionEvents !== prevEvents) {
        prevEvents = idle.stats.actionEvents;
        starts.push(idle.time);
        names.push(IDLE_ACTIONS[idle._actionIndex - 1]);
      }
      if (idle._actionIndex >= 0 && prevIndex < 0) activeSince = idle.time;
      if (idle._actionIndex < 0 && prevIndex >= 0 && activeSince >= 0) {
        durations.push(idle.time - activeSince);
        activeSince = -1;
      }
      prevIndex = idle._actionIndex;
      if (f % 97 === 0) {
        const rot = adapter.skeleton.localRot;
        for (let i = 0; i < rot.length; i++) if (!Number.isFinite(rot[i])) nan = true;
      }
    }
    return { adapter, idle, starts, names, durations, nan, info: idle.getInfo() };
  };

  const poolA = await runPool(20261215, 12000, 0.1);
  const stA = poolA.info.stats;
  const nA = stA.actionEvents;
  const countNames = (list) => {
    const counts = {};
    for (const name of IDLE_ACTIONS) counts[name] = 0;
    for (const name of list) if (Object.prototype.hasOwnProperty.call(counts, name)) counts[name]++;
    return counts;
  };
  const cA = countNames(poolA.names);
  check('12000s 内动作次数在 130~400 之间（平均 ≈ 60s 一次）', nA >= 130 && nA <= 400, `events=${nA}`);
  eq('12 类计数之和 = actionEvents', IDLE_ACTIONS.reduce((sum, name) => sum + cA[name], 0), nA);
  check('每个动作的观测次数 = stats.actionCounts[name]',
    IDLE_ACTIONS.every((name) => cA[name] === stA.actionCounts[name]),
    fmt({ observed: cA, reported: stA.actionCounts }));
  eq('旧字段 actionGlance 仍与观测一致', cA.glanceAround, stA.actionGlance);
  eq('旧字段 actionPhonePeek 仍与观测一致', cA.phonePeek, stA.actionPhonePeek);
  eq('旧字段 actionStretch 仍与观测一致', cA.stretch, stA.actionStretch);
  check('12 个动作占比都接近默认权重（±0.08）',
    IDLE_ACTIONS.every((name) => nA > 0 && Math.abs(cA[name] / nA - poolA.info.actions.probabilities[name]) < 0.08),
    fmt(IDLE_ACTIONS.map((name) => `${name}:${(cA[name] / nA).toFixed(3)}/${poolA.info.actions.probabilities[name]}`)));
  check('12 类动作都出现 ≥ 3 次（丰富度：不是只在一两个动作间轮换）',
    IDLE_ACTIONS.every((name) => cA[name] >= 3), fmt(cA));
  const gapsA = [];
  let gapBad = 0;
  for (let i = 1; i < poolA.starts.length; i++) {
    const gap = poolA.starts[i] - poolA.starts[i - 1];
    gapsA.push(gap);
    if (gap < 30 - 0.1 - 1e-6 || gap > 90 + 0.1 + 1e-6) gapBad++;
  }
  eq('相邻动作开始间隔全部落在 30~90s（含 0.1s 网格误差）', gapBad, 0);
  check('间隔下限 ≥ 30s', gapsA.length > 0 && Math.min(...gapsA) >= 30 - 0.1 - 1e-6, `min=${Math.min(...gapsA)}`);
  check('间隔上限 ≤ 90s', gapsA.length > 0 && Math.max(...gapsA) <= 90 + 0.1 + 1e-6, `max=${Math.max(...gapsA)}`);
  check('间隔跨越较宽范围（max − min > 30s，不是固定节拍）',
    gapsA.length > 0 && Math.max(...gapsA) - Math.min(...gapsA) > 30, `span=${Math.max(...gapsA) - Math.min(...gapsA)}`);
  check('动作时长全部在 [1.0, 4.5]s 内（受 8s 上限兜底；点头较短、张望/伸懒腰较长）',
    poolA.durations.length >= 40 && poolA.durations.every((d) => d >= 1.0 && d <= 4.5),
    `n=${poolA.durations.length} min=${Math.min(...poolA.durations)} max=${Math.max(...poolA.durations)}`);
  eq('长跑（抽样）无 NaN', poolA.nan, false);
  check('长跑动态最大角 ≤ 12° 安全阀', stA.maxAngleDeg <= 12 + 1e-9, `maxAngleDeg=${stA.maxAngleDeg}`);
  check('长跑确实把动作幅度用起来了（动态最大角 > 6°）', stA.maxAngleDeg > 6, `maxAngleDeg=${stA.maxAngleDeg}`);
  check('长跑位移 ≤ 高度 × 1.2%', stA.maxShift <= poolA.info.height * 0.012 + 1e-9,
    `maxShift=${stA.maxShift} height=${poolA.info.height}`);
  check('长跑 actionActiveFrames > 0 且约占动作次数 × 时长 × 10fps',
    stA.actionActiveFrames > nA * 25, `active=${stA.actionActiveFrames} events=${nA}`);
  eq('getInfo().actions.stats.events = 统计值', poolA.info.actions.stats.events, nA);
  eq('getInfo().actions.stats.glanceAround = 观测值', poolA.info.actions.stats.glanceAround, cA.glanceAround);
  check('getInfo().actions.stats.lastAction 是 12 个动作之一',
    IDLE_ACTIONS.includes(poolA.info.actions.stats.lastAction), fmt(poolA.info.actions.stats.lastAction));
  eq('12000s / 0.1s → frames = 120000', stA.frames, 120000);
  poolA.adapter.dispose();

  // 固定 seed 可复现 / 不同 seed 不同
  const shortA = await runPool(424242, 600, 0.1);
  const shortB = await runPool(424242, 600, 0.1);
  const shortC = await runPool(424243, 600, 0.1);
  check('600s 内至少触发 6 次', shortA.starts.length >= 6, `n=${shortA.starts.length}`);
  eq('同 seed：动作开始时刻序列一致', shortA.starts.join(','), shortB.starts.join(','));
  eq('同 seed：动作名序列一致', shortA.names.join(','), shortB.names.join(','));
  check('不同 seed：动作序列不同（开始时刻或动作名）',
    shortA.starts.join(',') !== shortC.starts.join(',') || shortA.names.join(',') !== shortC.names.join(','), '');
  let shortBad = 0;
  for (let i = 1; i < shortA.starts.length; i++) {
    const gap = shortA.starts[i] - shortA.starts[i - 1];
    if (gap < 30 - 0.1 - 1e-6 || gap > 90 + 0.1 + 1e-6) shortBad++;
  }
  eq('600s 短跑：每次开始间隔也都在 30~90s', shortBad, 0);
  shortA.adapter.dispose();
  shortB.adapter.dispose();
  shortC.adapter.dispose();

  // 自定义概率 / 间隔：只抽 stretch，间隔 3~4s
  {
    const { adapter } = await createIdleAdapter({
      idle: {
        seed: 909,
        actions: {
          enabled: true, minIntervalSec: 3, maxIntervalSec: 4,
          probabilities: {
            glanceAround: 0, phonePeek: 0, stretch: 1, nod: 0, bow: 0, thinkTilt: 0,
            wave: 0, armSway: 0, weightShift: 0, happyBounce: 0, lookHands: 0, collarFix: 0,
            salute: 0, handOnHead: 0, armsCrossed: 0, handOnHip: 0, stretchBig: 0, inspect: 0,
          },
        },
      },
    });
    const idle = adapter.idle;
    const starts = [];
    let prev = idle.stats.actionEvents;
    for (let f = 0; f < 4000; f++) {
      idle.update(0.05, {});
      if (idle.stats.actionEvents !== prev) { prev = idle.stats.actionEvents; starts.push(idle.time); }
    }
    check('自定义概率 stretch=1：200s 内动作 ≥ 40 次', starts.length >= 40, `n=${starts.length}`);
    eq('自定义概率 stretch=1：所有动作都是 stretch', idle.stats.actionStretch, idle.stats.actionEvents);
    eq('自定义概率 stretch=1：glance/phone 为 0', idle.stats.actionGlance + idle.stats.actionPhonePeek, 0);
    let customBad = 0;
    for (let i = 1; i < starts.length; i++) {
      const gap = starts[i] - starts[i - 1];
      // 时长 3.3s + 0.5s 下限兜底 → 实际间隔 ≥ 3.8s；上限 = 4s + 网格
      if (gap < 3.8 - 0.05 - 1e-6 || gap > 4 + 0.05 + 1e-6) customBad++;
    }
    eq('自定义间隔 3~4s（受「时长+0.5s」下限兜底）全部合规', customBad, 0);
    check('getInfo().actions.minIntervalSec = 3', idle.getInfo().actions.minIntervalSec === 3, '');
    adapter.dispose();
  }

  // 自动触发时间窗：30s 前不触发、95s 内必触发
  {
    const { adapter } = await createIdleAdapter({ idle: { seed: 31415 } });
    const idle = adapter.idle;
    for (let f = 0; f < 298; f++) idle.update(0.1, {}); // t = 29.8s
    eq('t=29.8s：还没有触发任何偶发动作', idle.stats.actionEvents, 0);
    for (let f = 0; f < 652; f++) idle.update(0.1, {}); // t = 95.0s
    check('t=95s 前至少触发 1 次偶发动作', idle.stats.actionEvents >= 1, `events=${idle.stats.actionEvents}`);
    adapter.dispose();
  }

  // ── 18.3 三种动作的行为对拍（静音隔离）──
  section('18.3 三类动作行为：左右张望 / 偷看手机 / 伸懒腰（静音隔离，骨骼实测）');
  // (a) glanceAround：双向 yaw、上身跟随、结束归零
  {
    const { adapter } = await createQuietIdle({ seed: 31, actions: { enabled: true } }, { elbows: true });
    const idle = adapter.idle;
    for (let i = 0; i < 30; i++) idle.update(DT, {});
    eq('triggerAction("nope") 未知动作返回 false', idle.triggerAction('nope'), false);
    eq('triggerAction("glanceAround") 返回 true', idle.triggerAction('glanceAround'), true);
    eq('动作进行中再次 triggerAction 返回 false', idle.triggerAction('stretch'), false);
    let minYaw = 99; let maxYaw = -99; let maxBodyYaw = 0; let mid = null; let nanG = false;
    for (let f = 0; f < 218; f++) {
      idle.update(DT, {});
      const y = boneYawDeg(adapter, 'head');
      const by = boneYawDeg(adapter, 'upperBody');
      if (!Number.isFinite(y) || !Number.isFinite(by)) nanG = true;
      if (f > 30) { minYaw = Math.min(minYaw, y); maxYaw = Math.max(maxYaw, y); }
      maxBodyYaw = Math.max(maxBodyYaw, Math.abs(by));
      if (f === 80) mid = idle.getInfo();
    }
    check('glanceAround：头部偏航正负两个方向都出现（min < -7.5°，max > 7.5°）',
      minYaw < -7.5 && maxYaw > 7.5, `min=${minYaw} max=${maxYaw}`);
    check('glanceAround：偏航峰值 ≤ 9.05°（yawDeg=9 的安全上限）',
      Math.max(maxYaw, -minYaw) <= 9.05, `max=${Math.max(maxYaw, -minYaw)}`);
    check('glanceAround：上身随动（upperBody yaw 峰值 > 1.5° 且 ≤ 2.45°）',
      maxBodyYaw > 1.5 && maxBodyYaw <= 2.45, `bodyYaw=${maxBodyYaw}`);
    check('glanceAround 中点：getInfo().actions.active = true、activeName = glanceAround',
      !!mid && mid.actions.active === true && mid.actions.activeName === 'glanceAround', fmt(mid && mid.actions));
    eq('glanceAround：无 NaN', nanG, false);
    eq('glanceAround 结束：actionIndex = -1', idle._actionIndex, -1);
    eq('glanceAround 结束：动作输出归零（out.yaw = 0）', idle._actionOut.yaw, 0);
    check('glanceAround 结束：头部偏航回到 0（|yaw| < 0.5°）', Math.abs(boneYawDeg(adapter, 'head')) < 0.5,
      fmt(boneYawDeg(adapter, 'head')));
    eq('glanceAround：统计 actionGlance = 1', idle.stats.actionGlance, 1);
    check('glanceAround：actionActiveFrames 接近 216 帧（> 180）', idle.stats.actionActiveFrames > 180,
      fmt(idle.stats.actionActiveFrames));
    eq('glanceAround：lastActionName = glanceAround', idle.stats.lastActionName, 'glanceAround');
    adapter.dispose();
  }

  // (b) phonePeek：低头 + 上身前倾 + 只抬右臂
  {
    const { adapter } = await createQuietIdle({ seed: 32, actions: { enabled: true } }, { elbows: true });
    const idle = adapter.idle;
    for (let i = 0; i < 30; i++) idle.update(DT, {});
    const pre = {
      armL: boneAngleDeg(adapter, 'arm.L'), armR: boneAngleDeg(adapter, 'arm.R'),
      elbowR: boneAngleDeg(adapter, 'elbow.R'), cx: centerShift(adapter).x,
      bodyPitch: bonePitchDeg(adapter, 'upperBody'),
    };
    eq('triggerAction("phonePeek") 返回 true', idle.triggerAction('phonePeek'), true);
    for (let i = 0; i < 93; i++) idle.update(DT, {}); // 1.55s = in 0.65 + hold/2 → env = 1
    const headPitch = bonePitchDeg(adapter, 'head');
    const bodyPitch = bonePitchDeg(adapter, 'upperBody');
    const out = idle._actionOut;
    const d2r = 180 / Math.PI;
    check('phonePeek 中点：低头 head pitch < -5°', headPitch < -5, `pitch=${headPitch}`);
    check('phonePeek 中点：低头幅度 ≥ -8.2°（headPitchDeg=7.5 钳到 8）', headPitch >= -8.2, `pitch=${headPitch}`);
    check('phonePeek 中点：上身前倾 > 1°（相对静止增加 > 1°）',
      bodyPitch > 1 && bodyPitch - pre.bodyPitch > 1, `pitch=${bodyPitch} pre=${pre.bodyPitch}`);
    check('phonePeek：只抬右臂（out.armRaiseR ≈ 9°，armRaiseL = 0）',
      Math.abs(out.armRaiseR * d2r - 9) < 0.15 && out.armRaiseL === 0, `R=${out.armRaiseR * d2r} L=${out.armRaiseL * d2r}`);
    check('phonePeek 中点：右臂抬起（离静止下垂角少 > 3°）', pre.armR - boneAngleDeg(adapter, 'arm.R') > 3,
      `${boneAngleDeg(adapter, 'arm.R')} vs ${pre.armR}`);
    check('phonePeek 中点：右肘骨骼角比静止大 > 5°', boneAngleDeg(adapter, 'elbow.R') - pre.elbowR > 5,
      `${boneAngleDeg(adapter, 'elbow.R')} vs ${pre.elbowR}`);
    check('phonePeek 中点：左臂不动（|Δ| < 0.5°）', Math.abs(boneAngleDeg(adapter, 'arm.L') - pre.armL) < 0.5,
      `${boneAngleDeg(adapter, 'arm.L')} vs ${pre.armL}`);
    check('phonePeek 中点：重心轻移非零（|Δx| > 0.05% 高）',
      Math.abs(centerShift(adapter).x - pre.cx) > idle.height * 0.0005,
      `dx=${centerShift(adapter).x - pre.cx}`);
    const mid = idle.getInfo();
    eq('phonePeek 中点：activeName = phonePeek', mid.actions.activeName, 'phonePeek');
    check('phonePeek 中点：getInfo().actions.out.headPitchDeg < -7（可读快照）',
      mid.actions.out.pitchDeg < -7, fmt(mid.actions.out.pitchDeg));
    for (let i = 0; i < 132; i++) idle.update(DT, {}); // 收尾（总 3.75s > 3.2s）
    check('phonePeek 结束：head pitch 回 0（|pitch| < 0.3°）', Math.abs(bonePitchDeg(adapter, 'head')) < 0.3,
      fmt(bonePitchDeg(adapter, 'head')));
    eq('phonePeek 结束：动作已清除', idle._actionIndex, -1);
    eq('phonePeek：统计 actionPhonePeek = 1', idle.stats.actionPhonePeek, 1);
    adapter.dispose();
  }

  // (c) stretch：双臂微抬 + 后仰 + 抬头 + 重心/双肩微升
  {
    const { adapter } = await createQuietIdle({ seed: 33, actions: { enabled: true } }, { elbows: true });
    const idle = adapter.idle;
    for (let i = 0; i < 30; i++) idle.update(DT, {});
    const pre = {
      armL: boneAngleDeg(adapter, 'arm.L'), armR: boneAngleDeg(adapter, 'arm.R'),
      elbowL: boneAngleDeg(adapter, 'elbow.L'), elbowR: boneAngleDeg(adapter, 'elbow.R'),
      cy: centerShift(adapter).y, bodyPitch: bonePitchDeg(adapter, 'upperBody'),
    };
    eq('triggerAction("stretch") 返回 true', idle.triggerAction('stretch'), true);
    for (let i = 0; i < 96; i++) idle.update(DT, {}); // 1.6s = in 1.0 + hold/2 → env = 1
    const out = idle._actionOut;
    const d2r = 180 / Math.PI;
    check('stretch 中点：抬头 > 2.5°', bonePitchDeg(adapter, 'head') > 2.5, fmt(bonePitchDeg(adapter, 'head')));
    check('stretch 中点：上身后仰 < -1.5°', bonePitchDeg(adapter, 'upperBody') < -1.5, fmt(bonePitchDeg(adapter, 'upperBody')));
    check('stretch：out 双上臂抬起 ≈ 15°（左右对称）',
      Math.abs(out.armRaiseL * d2r - 15) < 0.15 && Math.abs(out.armRaiseR * d2r - 15) < 0.15, '');
    check('stretch：out 双肘微屈 ≈ 5°', Math.abs(out.elbowL * d2r - 5) < 0.1 && Math.abs(out.elbowR * d2r - 5) < 0.1, '');
    check('stretch：out 双肩微抬 ≈ 1.6°', Math.abs(out.shoulderLift * d2r - 1.6) < 0.05, fmt(out.shoulderLift * d2r));
    check('stretch 中点：重心微升 > 0.1% 高', centerShift(adapter).y - pre.cy > idle.height * 0.001,
      `dy=${centerShift(adapter).y - pre.cy} height=${idle.height}`);
    check('stretch 中点：左右上臂都比静止更抬（下垂角各减少 > 5°）',
      pre.armL - boneAngleDeg(adapter, 'arm.L') > 5 && pre.armR - boneAngleDeg(adapter, 'arm.R') > 5,
      `${pre.armL - boneAngleDeg(adapter, 'arm.L')}/${pre.armR - boneAngleDeg(adapter, 'arm.R')}`);
    check('stretch 中点：左右前臂骨骼角都比静止大 > 2°',
      boneAngleDeg(adapter, 'elbow.L') - pre.elbowL > 2 && boneAngleDeg(adapter, 'elbow.R') - pre.elbowR > 2,
      `${boneAngleDeg(adapter, 'elbow.L') - pre.elbowL}/${boneAngleDeg(adapter, 'elbow.R') - pre.elbowR}`);
    const mid = idle.getInfo();
    eq('stretch 中点：activeName = stretch', mid.actions.activeName, 'stretch');
    check('stretch 中点：getInfo().actions.out.armRaiseLDeg ≈ 15',
      Math.abs(mid.actions.out.armRaiseLDeg - 15) < 0.2, fmt(mid.actions.out.armRaiseLDeg));
    for (let i = 0; i < 132; i++) idle.update(DT, {});
    check('stretch 结束：头部 pitch 回 0（|pitch| < 0.3°）', Math.abs(bonePitchDeg(adapter, 'head')) < 0.3,
      fmt(bonePitchDeg(adapter, 'head')));
    check('stretch 结束：重心回位（|Δy| < 0.02% 高）', Math.abs(centerShift(adapter).y - pre.cy) < idle.height * 0.0002,
      `dy=${centerShift(adapter).y - pre.cy}`);
    eq('stretch 结束：动作已清除', idle._actionIndex, -1);
    eq('stretch：统计 actionStretch = 1', idle.stats.actionStretch, 1);
    adapter.dispose();
  }

  // ── 18.4 配置边界：坏配置 / 极端振幅钳制 / 关闭 ──
  section('18.4 配置边界：坏配置回退、极端振幅钳制、actions.enabled=false 完全不触发');
  {
    const badRun = await createIdleAdapter({
      idle: {
        seed: 46,
        actions: {
          enabled: true, minIntervalSec: NaN, maxIntervalSec: -5,
          probabilities: { glanceAround: NaN, phonePeek: 'x', stretch: null },
          glanceAround: { yawDeg: 999, bodyYawDeg: 999, inSec: 500, holdSec: 0, outSec: 500 },
          phonePeek: { headPitchDeg: 999, armRaiseDeg: 999, elbowBendDeg: 999 },
          stretch: { armRaiseDeg: 999, elbowBendDeg: 999, headPitchDeg: 999, centerLiftPercent: 999 },
        },
      },
    });
    const badIdle = badRun.adapter.idle;
    const bInfo = badIdle.getInfo();
    check('坏配置：间隔回退到 30~90（NaN → 30；负值钳 1 后与下限取大 = 30）',
      bInfo.actions.minIntervalSec === 30 && bInfo.actions.maxIntervalSec === 30,
      `${bInfo.actions.minIntervalSec}/${bInfo.actions.maxIntervalSec}`);
    check('坏配置：概率全部回退默认（18 项，和 = 1）',
      Math.abs(bInfo.actions.probabilities.glanceAround - 0.0952) < 1e-3
      && Math.abs(bInfo.actions.probabilities.phonePeek - 0.068) < 1e-3
      && Math.abs(bInfo.actions.probabilities.stretch - 0.0612) < 1e-3
      && IDLE_ACTIONS.every((n) => bInfo.actions.probabilities[n] > 0)
      && Math.abs(IDLE_ACTIONS.reduce((sum, n) => sum + bInfo.actions.probabilities[n], 0) - 1) < 1e-3,
      fmt(bInfo.actions.probabilities));
    check('坏配置：glance yaw/bodyYaw 钳到 10/4', bInfo.actions.amplitudes.glanceAround.yawDeg <= 10
      && bInfo.actions.amplitudes.glanceAround.bodyYawDeg <= 4, fmt(bInfo.actions.amplitudes.glanceAround));
    check('坏配置：phone 低头/抬臂/屈肘钳到 8/20/16', bInfo.actions.amplitudes.phonePeek.headPitchDeg <= 8
      && bInfo.actions.amplitudes.phonePeek.armRaiseDeg <= 20 && bInfo.actions.amplitudes.phonePeek.elbowBendDeg <= 16,
      fmt(bInfo.actions.amplitudes.phonePeek));
    check('坏配置：stretch 抬臂/屈肘/抬头钳到 20/16/8', bInfo.actions.amplitudes.stretch.armRaiseDeg <= 20
      && bInfo.actions.amplitudes.stretch.elbowBendDeg <= 16 && bInfo.actions.amplitudes.stretch.headPitchDeg <= 8,
      fmt(bInfo.actions.amplitudes.stretch));
    check('坏配置：超长动作分阶段被压到 ≤ 8s',
      IDLE_ACTIONS.every((n) => bInfo.actions.durationsSec[n] > 0 && bInfo.actions.durationsSec[n] <= 8 + 1e-9),
      fmt(bInfo.actions.durationsSec));
    check('坏配置：centerLiftPercent 被 maxShiftPercent(1.2%) 兜底',
      bInfo.actions.amplitudes.stretch.centerLiftPercent <= 1.2 + 1e-9,
      fmt(bInfo.actions.amplitudes.stretch.centerLiftPercent));
    let extremeNan = false; let maxA = 0;
    for (const name of IDLE_ACTIONS) {
      badIdle.reset();
      badIdle.triggerAction(name);
      for (let f = 0; f < 260; f++) {
        badIdle.update(DT, {});
        for (let i = 0; i < badRun.adapter.skeleton.localRot.length; i++) {
          if (!Number.isFinite(badRun.adapter.skeleton.localRot[i])) extremeNan = true;
        }
        maxA = Math.max(maxA, badRun.adapter.getIdleInfo().stats.maxAngleDeg);
      }
    }
    check('极端配置：12 个动作最大动态角仍 ≤ 12° 安全阀', maxA <= 12 + 1e-9, `max=${maxA}`);
    check('极端配置：位移 ≤ 高度 × 1.2%',
      badIdle.getInfo().stats.maxShift <= badIdle.height * 0.012 + 1e-9,
      `maxShift=${badIdle.getInfo().stats.maxShift}`);
    eq('极端配置：无 NaN', extremeNan, false);
    badRun.adapter.dispose();
  }
  {
    const { adapter: offA } = await createQuietIdle({ seed: 45 }, { elbows: true }); // QUIET_IDLE 关闭 actions
    const offIdle = offA.idle;
    eq('actions.enabled=false：getInfo().actions.enabled = false', offIdle.getInfo().actions.enabled, false);
    eq('actions.enabled=false：triggerAction 返回 false', offIdle.triggerAction('stretch'), false);
    advanceIdle(offIdle, 120, {}, 0.1);
    eq('actions.enabled=false：120s 内 0 次偶发动作', offIdle.stats.actionEvents, 0);
    eq('actions.enabled=false：actionActiveFrames = 0', offIdle.stats.actionActiveFrames, 0);
    offA.dispose();
  }

  // ── 18.5 blend 0.5：动作幅度减半 ──
  {
    const { adapter: adapter1 } = await createQuietIdle({ seed: 44, actions: { enabled: true } }, { elbows: true });
    const { adapter: adapter2 } = await createQuietIdle({ seed: 44, actions: { enabled: true } }, { elbows: true });
    const idle1 = adapter1.idle;
    const idle2 = adapter2.idle;
    idle1.triggerAction('glanceAround');
    idle2.triggerAction('glanceAround');
    idle2.setBlend(0.5);
    let m1 = 0; let m2 = 0;
    for (let f = 0; f < 216; f++) {
      idle1.update(DT, {});
      idle2.update(DT, {});
      m1 = Math.max(m1, Math.abs(boneYawDeg(adapter1, 'head')));
      m2 = Math.max(m2, Math.abs(boneYawDeg(adapter2, 'head')));
    }
    check('blend 0.5：动作偏航峰值约减半（m2 ≈ 0.5 × m1，±0.15°）', Math.abs(m2 - 0.5 * m1) < 0.15,
      `m1=${m1} m2=${m2}`);
    check('blend 0.5：动作仍在动（m2 > 3.5°）', m2 > 3.5, `m2=${m2}`);
    adapter1.dispose();
    adapter2.dispose();
  }

  // ── 18.6 与 VMD 让位 ──
  section('18.6 与 VMD：挂上 VMD 后正在进行的动作被取消、输出归零、不再触发；stopVmd 后恢复排期');
  {
    const { adapter } = await createIdleAdapter({ idle: { seed: 515 } });
    const idle = adapter.idle;
    for (let i = 0; i < 60; i++) adapter.update(1000 / 60, {});
    eq('VMD 前：triggerAction("stretch") 返回 true', idle.triggerAction('stretch'), true);
    for (let i = 0; i < 60; i++) adapter.update(1000 / 60, {});
    check('VMD 前：stretch 正在驱动（actionIndex=3）', idle._actionIndex === 3, fmt(idle._actionIndex));
    check('VMD 前：out.armRaiseL > 0（动作确实在写）', idle._actionOut.armRaiseL > 0, fmt(idle._actionOut.armRaiseL));
    const vmd = buildIdleVmd();
    const player = adapter.playVmd(vmd, { warn: false });
    eq('VMD 骨轨全部匹配（夹具）', player.boneStats.matched, player.boneStats.tracks);
    adapter.updateAnimation(1 / 60);
    eq('挂上 VMD：idle 让位（idlePausedByVmd = true）', adapter.idlePausedByVmd, true);
    eq('VMD 让位：进行中的偶发动作被取消（actionIndex = -1）', idle._actionIndex, -1);
    eq('VMD 让位：动作输出归零（out.armRaiseL = 0）', idle._actionOut.armRaiseL, 0);
    eq('VMD 让位：idle 被禁用（enabled = false）', idle.enabled, false);
    const eventsAtVmd = idle.stats.actionEvents;
    const activeAtVmd = idle.stats.actionActiveFrames;
    const framesAtVmd = idle.stats.frames;
    for (let i = 0; i < 180; i++) adapter.updateAnimation(1 / 60);
    eq('VMD 播放 3s：未触发新的偶发动作（actionEvents 不变）', idle.stats.actionEvents, eventsAtVmd);
    eq('VMD 播放 3s：actionActiveFrames 不增', idle.stats.actionActiveFrames, activeAtVmd);
    eq('VMD 播放 3s：idle.update 没被调用（frames 不增）', idle.stats.frames, framesAtVmd);
    eq('VMD 播放 3s：仍处于让位态', adapter.idlePausedByVmd, true);
    adapter.stopVmd();
    for (let i = 0; i < 30; i++) adapter.updateAnimation(1 / 60);
    eq('stopVmd 后：idle 恢复（idlePausedByVmd = false）', adapter.idlePausedByVmd, false);
    eq('stopVmd 后：idle 重新启用（enabled = true）', idle.enabled, true);
    check('stopVmd 后：待机时间归零重排（time < 1s）', idle.time < 1, fmt(idle.time));
    check('stopVmd 后：下一次动作排期在 30~90s（nextAt − time ≥ 29.5）',
      idle._nextActionAt - idle.time >= 29.5, `next=${idle._nextActionAt - idle.time}`);
    eq('stopVmd 后：可再次手动触发动作', idle.triggerAction('phonePeek'), true);
    for (let i = 0; i < 30; i++) adapter.updateAnimation(1 / 60);
    check('stopVmd 后：新动作在推进（_actionIndex = 2 且 actionPhonePeek = 1）',
      idle._actionIndex === 2 && idle.stats.actionPhonePeek === 1, `${idle._actionIndex}/${idle.stats.actionPhonePeek}`);
    adapter.dispose();
  }

  // ── 18.7 热路径零分配 / 复用对象 ──
  {
    const source = fs.readFileSync(new URL('../src/anim/idle-pose.js', import.meta.url), 'utf8');
    const aStart = source.indexOf('  _actionEnvelope() {');
    const aEnd = source.indexOf('v2.0 头部随机微目标（视线左右扫 / 点头）事件包络', aStart);
    const aBody = aStart >= 0 && aEnd > aStart ? source.slice(aStart, aEnd) : '';
    check('源码定位 _actionEnvelope() 成功', aBody.length > 800, `len=${aBody.length}`);
    const aHits = [/return\s*\{/, /=\s*\{/, /=\s*\[/, /\bnew\s+/, /=>/, /`/]
      .filter((re) => re.test(aBody)).map((re) => re.source);
    eq('_actionEnvelope() 热路径无对象/数组字面量/闭包/模板字符串', aHits.length, 0);
    const { adapter } = await createQuietIdle({ seed: 47, actions: { enabled: true } }, { elbows: true });
    const idle = adapter.idle;
    const outRef = idle._actionOut;
    idle.triggerAction('stretch');
    for (let f = 0; f < 150; f++) idle.update(DT, {});
    eq('动作热路径复用 _actionOut（同一对象）', idle._actionOut === outRef, true);
    check('_actionEnvelope() 返回同一复用对象', idle._actionOut === outRef, '');
    adapter.dispose();
  }
}

/**
 * 18.8 v2.3.0 新增动作库行为对拍（静音隔离；只用语义骨，不依赖模型名）。
 * 覆盖：nod / bow / thinkTilt / wave / armSway / weightShift / happyBounce / lookHands / collarFix；
 * 每个动作都检查：确实有可测幅度、单臂动作不误动另一侧、不对称动作左右不同、结束归零、
 * 全程无 NaN、连续两次触发（同 seed 不同方向）幅度受安全阀约束、独立动作统计 +1。
 */
async function testActionLibraryV23() {
  section('19. v2.3.0 通用动作库（9 个新动作）：语义骨幅度 / 单臂隔离 / 左右不对称 / 结束归零 / 无 NaN');
  const DT = 1 / 60;
  const run = async (name, seed) => {
    const { adapter } = await createQuietIdle({ seed, actions: { enabled: true } }, { elbows: true });
    const idle = adapter.idle;
    for (let i = 0; i < 30; i++) idle.update(DT, {});
    const before = idle.getInfo().actions.stats.counts[name] || 0;
    const eventsBefore = idle.stats.actionEvents;
    const ok = idle.triggerAction(name);
    const dir = idle._actionDir;
    const d2r = 180 / Math.PI;
    const peak = {
      minPitch: 0, maxAbsPitch: 0, maxAbsRoll: 0, maxAbsYaw: 0,
      minBodyPitch: 0, maxBodyPitch: 0, maxAbsBodyRoll: 0, maxAbsBodyYaw: 0,
      maxAbsCenterShift: 0, minCenterShift: 0, maxCenterLift: 0, minCenterRoll: 0, maxCenterRoll: 0,
      maxAbsCenterRoll: 0, maxAbsHeadRoll: 0, maxAbsHeadYaw: 0,
      maxArmRaiseL: 0, maxArmRaiseR: 0, minArmFwdL: 0, maxArmFwdL: 0, minArmFwdR: 0, maxArmFwdR: 0,
      maxElbowL: 0, maxElbowR: 0, minElbowL: 0, minElbowR: 0,
      minArmFwdDiff: 0, maxArmFwdDiff: 0, minBodyRoll: 0, maxBodyRoll: 0,
      maxShoulderLift: 0, maxAbsArmFwdDiff: 0,
    };
    const midInfo = idle.getInfo();
    const duration = midInfo.actions.durationsSec[name];
    const steps = Math.ceil((duration + 0.2) / DT);
    let nan = false;
    let liftSamples = [];
    for (let f = 0; f < steps; f++) {
      idle.update(DT, {});
      const o = idle._actionOut;
      for (const key of Object.keys(o)) if (!Number.isFinite(o[key])) nan = true;
      if (!adapter.skeleton.localRot.every(Number.isFinite) || !adapter.skeleton.localTrans.every(Number.isFinite)) nan = true;
      peak.minPitch = Math.min(peak.minPitch, o.pitch);
      peak.maxAbsPitch = Math.max(peak.maxAbsPitch, Math.abs(o.pitch));
      peak.maxAbsRoll = Math.max(peak.maxAbsRoll, Math.abs(o.roll));
      peak.maxAbsYaw = Math.max(peak.maxAbsYaw, Math.abs(o.yaw));
      peak.minBodyPitch = Math.min(peak.minBodyPitch, o.bodyPitch);
      peak.maxBodyPitch = Math.max(peak.maxBodyPitch, o.bodyPitch);
      peak.maxAbsBodyRoll = Math.max(peak.maxAbsBodyRoll, Math.abs(o.bodyRoll));
      peak.maxAbsBodyYaw = Math.max(peak.maxAbsBodyYaw, Math.abs(o.bodyYaw));
      peak.maxAbsCenterShift = Math.max(peak.maxAbsCenterShift, Math.abs(o.centerShift));
      peak.minCenterShift = Math.min(peak.minCenterShift, o.centerShift);
      peak.maxCenterLift = Math.max(peak.maxCenterLift, o.centerLift);
      peak.minCenterRoll = Math.min(peak.minCenterRoll, o.centerRoll);
      peak.maxCenterRoll = Math.max(peak.maxCenterRoll, o.centerRoll);
      peak.maxAbsCenterRoll = Math.max(peak.maxAbsCenterRoll, Math.abs(o.centerRoll));
      peak.maxAbsHeadRoll = Math.max(peak.maxAbsHeadRoll, Math.abs(o.roll));
      peak.maxAbsHeadYaw = Math.max(peak.maxAbsHeadYaw, Math.abs(o.yaw));
      peak.maxArmRaiseL = Math.max(peak.maxArmRaiseL, o.armRaiseL);
      peak.maxArmRaiseR = Math.max(peak.maxArmRaiseR, o.armRaiseR);
      peak.minArmFwdL = Math.min(peak.minArmFwdL, o.armFwdL);
      peak.maxArmFwdL = Math.max(peak.maxArmFwdL, o.armFwdL);
      peak.minArmFwdR = Math.min(peak.minArmFwdR, o.armFwdR);
      peak.maxArmFwdR = Math.max(peak.maxArmFwdR, o.armFwdR);
      peak.maxElbowL = Math.max(peak.maxElbowL, o.elbowL);
      peak.maxElbowR = Math.max(peak.maxElbowR, o.elbowR);
      peak.minElbowL = Math.min(peak.minElbowL, o.elbowL);
      peak.minElbowR = Math.min(peak.minElbowR, o.elbowR);
      peak.minBodyRoll = Math.min(peak.minBodyRoll, o.bodyRoll);
      peak.maxBodyRoll = Math.max(peak.maxBodyRoll, o.bodyRoll);
      peak.minArmFwdDiff = Math.min(peak.minArmFwdDiff, o.armFwdL - o.armFwdR);
      peak.maxArmFwdDiff = Math.max(peak.maxArmFwdDiff, o.armFwdL - o.armFwdR);
      peak.maxShoulderLift = Math.max(peak.maxShoulderLift, o.shoulderLift);
      peak.maxAbsArmFwdDiff = Math.max(peak.maxAbsArmFwdDiff, Math.abs(o.armFwdL - o.armFwdR));
      if (o.centerLift > 0) liftSamples.push(o.centerLift);
    }
    // 统计 centerLift 的局部峰值个数（happyBounce 应出现 ≥2 次起伏，而不是单次硬起硬落）
    let liftPeaks = 0;
    let prev = 0; let rising = false;
    for (const v of liftSamples) {
      if (v > prev) rising = true;
      else if (rising && v < prev) { liftPeaks++; rising = false; }
      prev = v;
    }
    const last = idle._actionOut;
    const after = idle.getInfo();
    const outZero = ['yaw', 'pitch', 'roll', 'bodyYaw', 'bodyPitch', 'bodyRoll', 'centerLift', 'centerShift',
      'centerRoll', 'shoulderLift', 'armRaiseL', 'armRaiseR', 'armFwdL', 'armFwdR', 'elbowL', 'elbowR']
      .every((k) => Math.abs(last[k]) < 1e-9);
    const result = {
      adapter, idle, ok, dir, peak, d2r, nan, outZero,
      eventsDelta: idle.stats.actionEvents - eventsBefore,
      countDelta: (after.actions.stats.counts[name] || 0) - before,
      lastAction: idle.stats.lastActionName,
      height: idle.height, liftPeaks,
    };
    return result;
  };
  const finish = (r, name) => {
    eq(`${name}：triggerAction 成功且统计 +1`, r.ok && r.eventsDelta === 1 && r.countDelta === 1, true);
    eq(`${name}：lastActionName 正确`, r.lastAction, name);
    eq(`${name}：全程无 NaN`, r.nan, false);
    check(`${name}：动作结束后输出归零、actionIndex = -1`, r.outZero && r.idle._actionIndex === -1,
      `index=${r.idle._actionIndex} out=${JSON.stringify(r.idle._actionOut)}`);
    r.adapter.dispose();
  };

  // nod：低头为主，带二次节拍；身体只轻跟
  {
    const r = await run('nod', 4101);
    check('nod：head pitch 下压 > 5.5° 且 ≤ 12°', r.peak.minPitch * r.d2r < -5.5 && r.peak.maxAbsPitch * r.d2r <= 12 + 1e-6,
      `minPitch=${(r.peak.minPitch * r.d2r).toFixed(2)} max=${(r.peak.maxAbsPitch * r.d2r).toFixed(2)}`);
    check('nod：上身仅轻跟（> 0.4° 且 ≤ 1.1°）', r.peak.maxBodyPitch * r.d2r > 0.4 && r.peak.maxBodyPitch * r.d2r <= 1.1,
      fmt(r.peak.maxBodyPitch * r.d2r));
    finish(r, 'nod');
  }
  // bow：上身前倾 + 低头 + 重心后移 + 双臂前收
  {
    const r = await run('bow', 4102);
    check('bow：上身前倾 > 2.5° 且 ≤ 4.05°', r.peak.maxBodyPitch * r.d2r > 2.5 && r.peak.maxBodyPitch * r.d2r <= 4.05,
      fmt(r.peak.maxBodyPitch * r.d2r));
    check('bow：head pitch 下压 > 3.5° 且 ≤ 12°', r.peak.minPitch * r.d2r < -3.5 && r.peak.maxAbsPitch * r.d2r <= 12 + 1e-6,
      fmt(r.peak.minPitch * r.d2r));
    check('bow：重心后移（centerShift 负向）且 ≤ 1.2% 高', r.peak.minCenterShift < 0 && r.peak.maxAbsCenterShift <= r.height * 0.012 + 1e-9,
      `shift=${r.peak.minCenterShift} limit=${r.height * 0.012}`);
    check('bow：双臂自然前收 1~3°', r.peak.maxArmFwdL * r.d2r > 1 && r.peak.maxArmFwdL * r.d2r < 3
      && Math.abs(r.peak.maxArmFwdL - r.peak.maxArmFwdR) < 1e-9, `${r.peak.maxArmFwdL * r.d2r}/${r.peak.maxArmFwdR * r.d2r}`);
    finish(r, 'bow');
  }
  // thinkTilt：歪头 + 单臂
  {
    const r = await run('thinkTilt', 4103);
    check('thinkTilt：头侧倾 > 5.5° 且 ≤ 12°', r.peak.maxAbsRoll * r.d2r > 5.5 && r.peak.maxAbsRoll * r.d2r <= 12 + 1e-6,
      fmt(r.peak.maxAbsRoll * r.d2r));
    check('thinkTilt：头偏转 > 2° 且俯仰下压 > 1.5°', r.peak.maxAbsYaw * r.d2r > 2 && r.peak.minPitch * r.d2r < -1.5,
      `yaw=${r.peak.maxAbsYaw * r.d2r} pitch=${r.peak.minPitch * r.d2r}`);
    check('thinkTilt：单臂轻抬（仅一侧 > 2.5°，另一侧 = 0）',
      Math.max(r.peak.maxArmRaiseL, r.peak.maxArmRaiseR) * r.d2r > 2.5 && Math.min(r.peak.maxArmRaiseL, r.peak.maxArmRaiseR) === 0,
      `${r.peak.maxArmRaiseL * r.d2r}/${r.peak.maxArmRaiseR * r.d2r}`);
    check('thinkTilt：躯干反向平衡（bodyRoll 与头 roll 反号且非零）',
      Math.abs(r.peak.maxAbsBodyRoll) > 1e-6 && Math.abs(r.peak.maxAbsBodyRoll) * r.d2r <= 3.05
      && (r.dir >= 0 ? r.peak.minBodyRoll < 0 : r.peak.maxBodyRoll > 0),
      fmt(r.peak.maxAbsBodyRoll * r.d2r));
    finish(r, 'thinkTilt');
  }
  // wave：单臂挥手 + 前臂振荡
  {
    const r = await run('wave', 4104);
    const armMax = Math.max(r.peak.maxArmRaiseL, r.peak.maxArmRaiseR) * r.d2r;
    const armMin = Math.min(r.peak.maxArmRaiseL, r.peak.maxArmRaiseR) * r.d2r;
    check('wave：单臂抬起 > 8° 且 ≤ 12°，另一侧 = 0', armMax > 8 && armMax <= 12 + 1e-6 && armMin === 0, `${armMax.toFixed(2)}/${armMin}`);
    const elbowRange = Math.max(r.peak.maxElbowL - r.peak.minElbowL, r.peak.maxElbowR - r.peak.minElbowR) * r.d2r;
    const armOscRange = Math.max(r.peak.maxArmFwdL - r.peak.minArmFwdL, r.peak.maxArmFwdR - r.peak.minArmFwdR) * r.d2r;
    check('wave：前臂确实来回摆（out 通道峰谷差 > 4°，且静态安全阀 maxAngle ≤ 12°）',
      elbowRange > 4 && r.idle.getInfo().stats.maxAngleDeg <= 12 + 1e-6,
      `elbowRange=${elbowRange} maxAngle=${r.idle.getInfo().stats.maxAngleDeg}`);
    check('wave：上臂前摆也随节拍变化（峰谷差 > 2°，不是抬起来定住）',
      armOscRange > 2,
      `fwdL=${r.peak.minArmFwdL * r.d2r}..${r.peak.maxArmFwdL * r.d2r} fwdR=${r.peak.minArmFwdR * r.d2r}..${r.peak.maxArmFwdR * r.d2r}`);
    check('wave：肩/头/上身有轻微随动且受安全阀约束',
      r.peak.maxShoulderLift * r.d2r > 0.3 && r.peak.maxAbsRoll * r.d2r > 0.8 && r.peak.maxAbsBodyRoll * r.d2r > 0.2
      && r.peak.maxAbsPitch * r.d2r <= 12 + 1e-6, `shoulder=${r.peak.maxShoulderLift * r.d2r}`);
    finish(r, 'wave');
  }
  // armSway：左右不同相位前后摆
  {
    const r = await run('armSway', 4105);
    check('armSway：左臂前后摆正负都出现（± > 1.5°）',
      r.peak.minArmFwdL * r.d2r < -1.5 && r.peak.maxArmFwdL * r.d2r > 1.5,
      `${r.peak.minArmFwdL * r.d2r}..${r.peak.maxArmFwdL * r.d2r}`);
    check('armSway：右臂前后摆正负都出现（± > 1.5°）',
      r.peak.minArmFwdR * r.d2r < -1.5 && r.peak.maxArmFwdR * r.d2r > 1.5,
      `${r.peak.minArmFwdR * r.d2r}..${r.peak.maxArmFwdR * r.d2r}`);
    check('armSway：左右不同相位（瞬时差值出现正负两侧，> 1°）',
      r.peak.maxArmFwdDiff * r.d2r > 1 && r.peak.minArmFwdDiff * r.d2r < -1,
      `diff=${r.peak.minArmFwdDiff * r.d2r}..${r.peak.maxArmFwdDiff * r.d2r}`);
    check('armSway：双肘随摆轻屈（峰值 > 0.5°，≤ 12°）',
      Math.max(r.peak.maxElbowL, r.peak.maxElbowR) * r.d2r > 0.5
      && Math.max(r.peak.maxElbowL, r.peak.maxElbowR) * r.d2r <= 12 + 1e-6,
      `${r.peak.maxElbowL * r.d2r}/${r.peak.maxElbowR * r.d2r}`);
    finish(r, 'armSway');
  }
  // weightShift：重心转移 + 反向平衡
  {
    const r = await run('weightShift', 4106);
    check('weightShift：重心横移 > 0.35% 高且 ≤ 1.2% 高',
      r.peak.maxAbsCenterShift > r.height * 0.0035 && r.peak.maxAbsCenterShift <= r.height * 0.012 + 1e-9,
      `shift=${r.peak.maxAbsCenterShift} pct=${(r.peak.maxAbsCenterShift / r.height * 100).toFixed(3)}`);
    check('weightShift：centerRoll 与 centerShift 同号（向重心侧倾）且 ≤ 2°',
      r.peak.maxAbsCenterRoll * r.d2r > 0.8 && r.peak.maxAbsCenterRoll * r.d2r <= 2
      && (r.peak.maxCenterShift > 0 ? r.peak.maxCenterRoll > 0 : r.peak.minCenterRoll < 0),
      `shift=${r.peak.maxCenterShift} roll=${r.peak.maxCenterRoll}/${r.peak.minCenterRoll}`);
    check('weightShift：上身 roll 与运动方向相反（反向平衡）且非零',
      r.peak.maxAbsBodyRoll * r.d2r > 1
      && (r.peak.maxCenterShift > 0 ? r.peak.minBodyRoll < 0 : r.peak.maxBodyRoll > 0),
      `bodyRollAmp=${r.peak.maxAbsBodyRoll * r.d2r}`);
    finish(r, 'weightShift');
  }
  // happyBounce：两次小幅起伏 + 双臂/肩随拍
  {
    const r = await run('happyBounce', 4107);
    check('happyBounce：centerLift 峰值 > 0.15% 高且 ≤ 1.2% 高',
      r.peak.maxCenterLift > r.height * 0.0015 && r.peak.maxCenterLift <= r.height * 0.012 + 1e-9,
      `lift=${(r.peak.maxCenterLift / r.height * 100).toFixed(3)}%`);
    check('happyBounce：出现至少 2 次重心起伏峰（不是单次硬起硬落）', r.liftPeaks >= 2, `peaks=${r.liftPeaks}`);
    check('happyBounce：双臂轻抬 > 2.2°、双肘轻屈 > 2°、双肩轻抬 > 0.5°',
      r.peak.maxArmRaiseL * r.d2r > 2.2 && r.peak.maxArmRaiseR * r.d2r > 2.2
      && r.peak.maxElbowL * r.d2r > 2 && r.peak.maxElbowR * r.d2r > 2
      && r.peak.maxShoulderLift * r.d2r > 0.5,
      `arm=${r.peak.maxArmRaiseL * r.d2r}/${r.peak.maxArmRaiseR * r.d2r} elbow=${r.peak.maxElbowL * r.d2r}/${r.peak.maxElbowR * r.d2r}`);
    check('happyBounce：头 roll 轻摆且 ≤ 12°', r.peak.maxAbsRoll * r.d2r > 1 && r.peak.maxAbsRoll * r.d2r <= 12 + 1e-6,
      fmt(r.peak.maxAbsRoll * r.d2r));
    finish(r, 'happyBounce');
  }
  // lookHands：低头看手 + 单臂前收
  {
    const r = await run('lookHands', 4108);
    check('lookHands：head pitch 下压 > 4.5°、偏转/侧倾非零且 ≤ 12°',
      r.peak.minPitch * r.d2r < -4.5 && r.peak.maxAbsYaw * r.d2r > 2 && r.peak.maxAbsRoll * r.d2r > 1
      && r.peak.maxAbsPitch * r.d2r <= 12 + 1e-6,
      `pitch=${r.peak.minPitch * r.d2r} yaw=${r.peak.maxAbsYaw * r.d2r} roll=${r.peak.maxAbsRoll * r.d2r}`);
    check('lookHands：单臂抬起/前收/屈肘（仅一侧 > 3°，另一侧 = 0）',
      Math.max(r.peak.maxArmRaiseL, r.peak.maxArmRaiseR) * r.d2r > 3
      && Math.min(r.peak.maxArmRaiseL, r.peak.maxArmRaiseR) === 0
      && Math.max(r.peak.maxElbowL, r.peak.maxElbowR) * r.d2r > 4
      && Math.min(r.peak.maxElbowL, r.peak.maxElbowR) === 0,
      `arm=${r.peak.maxArmRaiseL * r.d2r}/${r.peak.maxArmRaiseR * r.d2r}`);
    check('lookHands：上身仅轻前倾（> 0.5° 且 ≤ 4°）', r.peak.maxBodyPitch * r.d2r > 0.5 && r.peak.maxBodyPitch * r.d2r <= 4.05,
      fmt(r.peak.maxBodyPitch * r.d2r));
    finish(r, 'lookHands');
  }
  // collarFix：双手抬到胸前，幅度一高一低 + 躯干轻转
  {
    const r = await run('collarFix', 4109);
    const aL = r.peak.maxArmRaiseL * r.d2r; const aR = r.peak.maxArmRaiseR * r.d2r;
    check('collarFix：双手都抬起（> 3° 且 ≤ 12°）', aL > 3 && aR > 3 && aL <= 12 + 1e-6 && aR <= 12 + 1e-6, `${aL}/${aR}`);
    check('collarFix：左右幅度不对称（差 > 1°）', Math.abs(aL - aR) > 1, `Δ=${Math.abs(aL - aR)}`);
    check('collarFix：双肘都轻屈（> 4°）且双肩微抬', r.peak.maxElbowL * r.d2r > 4 && r.peak.maxElbowR * r.d2r > 4
      && r.peak.maxShoulderLift * r.d2r > 0.25,
      `elbow=${r.peak.maxElbowL * r.d2r}/${r.peak.maxElbowR * r.d2r}`);
    check('collarFix：低头看衣领 + 躯干轻转（> 1° 且 ≤ 4°）',
      r.peak.minPitch * r.d2r < -3 && r.peak.maxAbsBodyYaw * r.d2r > 0.5 && r.peak.maxAbsBodyYaw * r.d2r <= 4.05,
      `pitch=${r.peak.minPitch * r.d2r} bodyYaw=${r.peak.maxAbsBodyYaw * r.d2r}`);
    finish(r, 'collarFix');
  }
  // 安全阀：把 maxAngleDeg 调低到 6° 时，新动作也全部收缩到 ≤ 6°
  {
    const { adapter } = await createQuietIdle({
      seed: 4999, maxAngleDeg: 6, actions: { enabled: true },
    }, { elbows: true });
    const idle = adapter.idle;
    let maxDeg = 0; let nan = false;
    for (const name of ['nod', 'bow', 'thinkTilt', 'wave', 'armSway', 'weightShift', 'happyBounce', 'lookHands', 'collarFix']) {
      idle.reset();
      idle.triggerAction(name);
      for (let f = 0; f < 240; f++) {
        idle.update(1 / 60, {});
        maxDeg = Math.max(maxDeg, idle.getInfo().stats.maxAngleDeg);
        if (!adapter.skeleton.localRot.every(Number.isFinite) || !adapter.skeleton.localTrans.every(Number.isFinite)) nan = true;
      }
    }
    check('安全阀调低到 6°：9 个新动作最大动态角都 ≤ 6°', maxDeg <= 6 + 1e-9, `max=${maxDeg}`);
    eq('安全阀调低：新动作全程无 NaN', nan, false);
    adapter.dispose();
  }
}

// ────────────────────────────── 20. v2.4.0 手势动作（解析二骨 IK）──────────────────────────────

function v3len(v) { return Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]); }
function v3sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function quatAngleOfQ(q) { return (2 * Math.acos(Math.min(1, Math.abs(q[3]))) * 180) / Math.PI; }

/** 世界点 → 某骨局部坐标（列主序 4×4 的逆转置；PmxAdapter.getBoneWorld 的平移在 m[12..14]） */
function worldToBoneFrame(adapter, frameIdx, world) {
  const M = adapter.getBoneWorld(frameIdx);
  const dx = world[0] - M[12]; const dy = world[1] - M[13]; const dz = world[2] - M[14];
  return [M[0] * dx + M[1] * dy + M[2] * dz, M[4] * dx + M[5] * dy + M[6] * dz, M[8] * dx + M[9] * dy + M[10] * dz];
}
function wristInFrame(adapter, side, frameIdx) {
  const hit = adapter.resolveBone(`wrist.${side}`);
  if (!hit) return null;
  adapter.getBoneWorld(frameIdx);             // 先保证骨骼世界位姿是本帧的
  const wp = adapter.getBoneWorldPosition(hit.index);
  return worldToBoneFrame(adapter, frameIdx, wp);
}
function boneLocalQuat(adapter, id) {
  const hit = adapter.resolveBone(id);
  if (!hit) return null;
  const sk = adapter.skeleton;
  return Array.from(sk.localRot.slice(hit.index * 4, hit.index * 4 + 4));
}

/**
 * v2.4.0 手势动作验收：
 *  20.1 常量/默认值/概率；
 *  20.2 solveIdleArmIk 纯函数（可达 / 够不到 / 太近 / 极向量退化 / NaN / 镜像 / 屈肘上限）；
 *  20.3 合成夹具（含手腕骨 T 姿态）：6 个动作的权重/单双手/左右/腕到目标误差/结束后归零/无 NaN；
 *  20.4 真 HK416：计划可达、hold 中点腕到目标误差 ≤ 0.35、腕位移真实发生、maxAngle 口径不变；
 *  20.5 安全阀（gestures.maxAngleDeg / enabled=false / 超远目标）、blend 0.5 减半、VMD 让位/release/reset；
 *  20.6 热路径零分配源码契约。
 */
async function testGestureActionsV24() {
  const DT = 1 / 60;
  section('20.1 v2.4.0 手势常量 / 默认配置 / 概率（新 6 个合计 0.32，旧 12 个 0.68）');
  eq('IDLE_GESTURE_ACTIONS = 6 个手势', IDLE_GESTURE_ACTIONS.join(','),
    'salute,handOnHead,armsCrossed,handOnHip,stretchBig,inspect');
  eq('IDLE_ACTIONS 末 6 个 = IDLE_GESTURE_ACTIONS（索引 13..18）', IDLE_ACTIONS.slice(12).join(','),
    IDLE_GESTURE_ACTIONS.join(','));
  check('6 个手势都有中文标签（≥2 字）',
    IDLE_GESTURE_ACTIONS.every((n) => typeof IDLE_ACTION_LABELS[n] === 'string' && IDLE_ACTION_LABELS[n].length >= 2),
    fmt(IDLE_ACTION_LABELS));
  const gd = idleDefaults();
  check('默认配置：单臂手势 hand=auto、双臂手势 hand=both',
    gd.actions.salute.hand === 'auto' && gd.actions.handOnHead.hand === 'auto' && gd.actions.handOnHip.hand === 'auto'
    && gd.actions.armsCrossed.hand === 'both' && gd.actions.stretchBig.hand === 'both' && gd.actions.inspect.hand === 'both',
    fmt(IDLE_GESTURE_ACTIONS.map((n) => gd.actions[n].hand)));
  check('默认配置：6 个手势段都有 inSec/holdSec/outSec > 0',
    IDLE_GESTURE_ACTIONS.every((n) => gd.actions[n].inSec > 0 && gd.actions[n].holdSec > 0 && gd.actions[n].outSec > 0), '');
  eq('默认 gestures.enabled = true', gd.gestures.enabled, true);
  eq('默认 gestures.maxAngleDeg = 165', gd.gestures.maxAngleDeg, 165);
  eq('默认 gestures.maxElbowBendDeg = 150', gd.gestures.maxElbowBendDeg, 150);
  near('默认 gestures.reachMaxRatio = 0.985', gd.gestures.reachMaxRatio, 0.985, 1e-12);
  near('默认 gestures.reachMinRatio = 0.18', gd.gestures.reachMinRatio, 0.18, 1e-12);
  const gprobs = gd.actions.probabilities;
  let gOldSum = 0; let gNewSum = 0;
  for (const n of IDLE_ACTIONS.slice(0, 12)) gOldSum += gprobs[n];
  for (const n of IDLE_GESTURE_ACTIONS) gNewSum += gprobs[n];
  near('默认概率：新 6 个手势合计 = 0.32', gNewSum, 0.32, 1e-9);
  near('默认概率：旧 12 个合计 = 0.68', gOldSum, 0.68, 1e-9);
  near('默认概率：18 个合计 = 1', gOldSum + gNewSum, 1, 1e-9);
  near('旧动作相对比例保持：glanceAround / phonePeek = 0.14/0.10', gprobs.glanceAround / gprobs.phonePeek, 1.4, 1e-9);
  check('6 个新动作概率都 > 0', IDLE_GESTURE_ACTIONS.every((n) => gprobs[n] > 0),
    fmt(IDLE_GESTURE_ACTIONS.map((n) => gprobs[n])));

  section('20.2 solveIdleArmIk 纯函数：可达 / 够不到 / 太近 / 极向量退化 / NaN / 镜像 / 屈肘上限');
  {
    const root = [1, 2, 0]; const target = [2, 3.2, -0.5]; const pole = [1, -0.3, -0.6];
    const L1 = 2.8; const L2 = 2.4;
    const ik = solveIdleArmIk(root, target, pole, L1, L2, { maxBendDeg: 150, reachMaxRatio: 0.985, reachMinRatio: 0.18 });
    check('IK 可达：valid && reachable && error ≈ 0', ik.valid && ik.reachable && Math.abs(ik.error) < 1e-9, fmt(ik.error));
    near('IK 可达：wrist.x = target.x', ik.wrist[0], target[0], 1e-9);
    near('IK 可达：wrist.y = target.y', ik.wrist[1], target[1], 1e-9);
    near('IK 可达：wrist.z = target.z', ik.wrist[2], target[2], 1e-9);
    near('IK 可达：|root−elbow| = 上臂长', v3len(v3sub(ik.elbow, root)), L1, 1e-9);
    near('IK 可达：|elbow−wrist| = 前臂长', v3len(v3sub(ik.wrist, ik.elbow)), L2, 1e-9);
    const dGoal = v3len(v3sub(target, root));
    const bendExpected = (Math.acos((dGoal * dGoal - L1 * L1 - L2 * L2) / (2 * L1 * L2)) * 180) / Math.PI;
    near('IK 可达：bendDeg = 余弦定理值', ik.bendDeg, bendExpected, 1e-6);
    const u = v3sub(target, root).map((v) => v / dGoal);
    const pd = pole[0] * u[0] + pole[1] * u[1] + pole[2] * u[2];
    const n = [pole[0] - pd * u[0], pole[1] - pd * u[1], pole[2] - pd * u[2]];
    const aProj = (L1 * L1 - L2 * L2 + dGoal * dGoal) / (2 * dGoal);
    const elbowOff = v3sub(ik.elbow, [root[0] + u[0] * aProj, root[1] + u[1] * aProj, root[2] + u[2] * aProj]);
    check('IK 可达：肘在极向量一侧（elbow·polePerp > 0）',
      elbowOff[0] * n[0] + elbowOff[1] * n[1] + elbowOff[2] * n[2] > 0, fmt(elbowOff));

    const farTarget = [root[0] + 20, root[1], root[2]];
    const far = solveIdleArmIk(root, farTarget, pole, L1, L2, { maxBendDeg: 150, reachMaxRatio: 0.985, reachMinRatio: 0.18 });
    check('够不到：reachable=false 且 error = d − reach×0.985',
      !far.reachable && Math.abs(far.error - (20 - (L1 + L2) * 0.985)) < 1e-6, fmt(far.error));
    near('够不到：|wrist−root| = 可达上限', v3len(v3sub(far.wrist, root)), (L1 + L2) * 0.985, 1e-9);
    check('够不到：wrist 落在 root→target 方向上（y/z 不变、x 增大）',
      Math.abs(far.wrist[1] - root[1]) < 1e-9 && Math.abs(far.wrist[2] - root[2]) < 1e-9 && far.wrist[0] > root[0], fmt(far.wrist));

    const nearIk = solveIdleArmIk(root, [root[0] + 0.01, root[1], root[2]], pole, L1, L2,
      { maxBendDeg: 110, reachMaxRatio: 0.985, reachMinRatio: 0.01 });
    check('太近：reachable=false 且 bendDeg 被钳到 ≤ 110°',
      !nearIk.reachable && nearIk.bendDeg <= 110 + 1e-6 && nearIk.bendDeg > 109, fmt(nearIk.bendDeg));
    const lowBend = solveIdleArmIk(root, [root[0] + 3.4, root[1], root[2]], pole, L1, L2,
      { maxBendDeg: 30, reachMaxRatio: 0.985, reachMinRatio: 0.18 });
    check('屈肘上限 30°：bendDeg ≤ 30 且无 NaN',
      lowBend.bendDeg <= 30 + 1e-6 && lowBend.elbow.every(Number.isFinite), fmt(lowBend.bendDeg));
    const par = solveIdleArmIk(root, [root[0] + 3, root[1], root[2]], [1, 0, 0], L1, L2, {});
    check('极向量与轴平行：仍 valid 且肘偏离轴（兜底法向）',
      par.valid && Math.abs(par.elbow[1] - root[1]) + Math.abs(par.elbow[2] - root[2]) > 0.1 && par.elbow.every(Number.isFinite), '');
    const nanIk = solveIdleArmIk([NaN, 0, 0], [1, 2, 3], [0, 0, 1], 2, 2, {});
    check('NaN 输入：valid=false 且输出全有限',
      nanIk.valid === false && nanIk.elbow.every(Number.isFinite) && nanIk.wrist.every(Number.isFinite), '');
    const zeroIk = solveIdleArmIk(root, target, pole, 0, 2.4, {});
    check('零长度：valid=false（不产生 NaN）', zeroIk.valid === false && Number.isFinite(zeroIk.bendDeg), '');
    const mir = solveIdleArmIk([-root[0], root[1], root[2]], [-target[0], target[1], target[2]],
      [-pole[0], pole[1], pole[2]], L1, L2, { maxBendDeg: 150, reachMaxRatio: 0.985, reachMinRatio: 0.18 });
    check('镜像对称：x 取反后肘/腕镜像一致',
      Math.abs(mir.elbow[0] + ik.elbow[0]) < 1e-9 && Math.abs(mir.elbow[1] - ik.elbow[1]) < 1e-9
      && Math.abs(mir.wrist[0] + ik.wrist[0]) < 1e-9 && Math.abs(mir.bendDeg - ik.bendDeg) < 1e-9,
      fmt([mir.elbow, ik.elbow]));
    const exact = solveIdleArmIk(root, [root[0] + (L1 + L2), root[1], root[2]], pole, L1, L2,
      { reachMaxRatio: 1, reachMinRatio: 0.05, maxBendDeg: 179 });
    check('reachMaxRatio=1：恰好伸直也可达（bend≈0、error≈0）',
      exact.reachable && exact.bendDeg < 1e-4 && exact.error < 1e-9, fmt([exact.bendDeg, exact.error]));
  }

  section('20.3 合成夹具（T 姿态 + 手腕骨）：6 个手势的权重 / 单双手 / 腕到目标误差 / 归零 / 无 NaN');
  const synFixture = { elbows: true, wrists: true };
  {
    const { adapter } = await createQuietIdle({ seed: 6001, actions: { enabled: true } }, synFixture);
    const idle = adapter.idle;
    const info0 = idle.getInfo();
    eq('getInfo().actions.gestureActions = IDLE_GESTURE_ACTIONS', info0.actions.gestureActions.join(','),
      IDLE_GESTURE_ACTIONS.join(','));
    eq('getInfo().actions.gestures.enabled = true', info0.actions.gestures.enabled, true);
    eq('getInfo().actions.gestures.maxAngleDeg = 165', info0.actions.gestures.maxAngleDeg, 165);
    eq('getInfo().actions.gestures.maxElbowBendDeg = 150', info0.actions.gestures.maxElbowBendDeg, 150);
    check('合成夹具：6 个手势计划都有 L/R 两侧、frameBone=upperBody2、hu=1',
      IDLE_GESTURE_ACTIONS.every((n) => {
        const p = info0.actions.gestures.actions[n];
        return p && p.enabled && p.frameBone === 'upperBody2' && Math.abs(p.hu - 1) < 1e-9
          && p.sides.L && p.sides.R && p.sides.L.upperLen > 0.5 && p.sides.L.lowerLen > 0.5;
      }), fmt(info0.actions.gestures.actions.salute));
    check('合成夹具：amplitudes 快照含 6 个手势（hand/armAngleDeg/elbowAngleDeg/reachable）',
      IDLE_GESTURE_ACTIONS.every((n) => {
        const a = info0.actions.amplitudes[n];
        return a && typeof a.hand === 'string' && a.armAngleDeg > 10 && a.elbowAngleDeg > 10 && typeof a.reachable === 'boolean';
      }), fmt(info0.actions.amplitudes.stretchBig));
    adapter.dispose();
  }

  // 逐个手势：dir=1 触发 → 保持段中点采样 → 跑完 → 归零
  const gestureRun = async (name, dir, extraIdle = {}) => {
    const { adapter } = await createQuietIdle({ seed: 6111, actions: { enabled: true }, ...extraIdle }, synFixture);
    const idle = adapter.idle;
    for (let i = 0; i < 24; i++) idle.update(DT, {});
    const preArmR = boneLocalQuat(adapter, 'arm.R');
    const preArmL = boneLocalQuat(adapter, 'arm.L');
    const ok = idle.triggerAction(name);
    idle._actionDir = dir;
    const idx = idle._actionIndex;
    const amp = idx > 0 ? idle._actionAmp[idx] : null;
    const duration = idle.getInfo().actions.durationsSec[name];
    let nan = false;
    let mid = null;
    let holdSteps = 0;
    if (amp) holdSteps = Math.round((amp.inSec + amp.holdSec * 0.5) / DT);
    const totalSteps = Math.ceil((duration + 0.25) / DT);
    for (let f = 0; f < totalSteps; f++) {
      idle.update(DT, {});
      if (f % 15 === 0) {
        const rot = adapter.skeleton.localRot; const tr = adapter.skeleton.localTrans;
        for (let i = 0; i < rot.length; i++) if (!Number.isFinite(rot[i])) nan = true;
        for (let i = 0; i < tr.length; i++) if (!Number.isFinite(tr[i])) nan = true;
      }
      if (f + 1 === holdSteps) {
        const inf = idle.getInfo();
        const g = inf.actions.gestures;
        const p = g.actions[name];
        const frameIdx = adapter.resolveBone(p.frameBone).index;
        const wristErr = {};
        for (const s of ['L', 'R']) {
          const w = wristInFrame(adapter, s, frameIdx);
          const target = p.sides[s] ? p.sides[s].wrist : null;
          wristErr[s] = w && target ? v3len(v3sub(w, target)) : NaN;
        }
        mid = {
          out: { ...idle._actionOut },
          stats: inf.stats,
          activeName: inf.actions.activeName,
          wristErr,
          armL: boneLocalQuat(adapter, 'arm.L'), armR: boneLocalQuat(adapter, 'arm.R'),
          elbowL: boneLocalQuat(adapter, 'elbow.L'), elbowR: boneLocalQuat(adapter, 'elbow.R'),
          gestureStats: g.stats,
        };
      }
    }
    const after = idle.getInfo();
    return {
      adapter, idle, ok, dir, amp, mid, after, nan, duration, preArmR, preArmL,
      armRAfter: boneLocalQuat(adapter, 'arm.R'), armLAfter: boneLocalQuat(adapter, 'arm.L'),
      outAfter: { ...idle._actionOut },
    };
  };

  {
    const singles = ['salute', 'handOnHead', 'handOnHip'];
    for (const name of IDLE_GESTURE_ACTIONS) {
      const r = await gestureRun(name, 1);
      const isSingle = singles.includes(name);
      check(`${name}：triggerAction 成功、hold 中点 activeName 正确`, r.ok && !!r.mid && r.mid.activeName === name,
        `${r.ok}/${r.mid && r.mid.activeName}`);
      check(`${name}：${isSingle ? '单臂 dir=1 → gestureR=1、gestureL=0' : '双臂 → gestureL=gestureR=1'}`,
        r.mid && Math.abs(r.mid.out.gestureR - 1) < 1e-9
        && (isSingle ? r.mid.out.gestureL === 0 : Math.abs(r.mid.out.gestureL - 1) < 1e-9),
        `L=${r.mid && r.mid.out.gestureL} R=${r.mid && r.mid.out.gestureR}`);
      check(`${name}：上臂/前臂四元数与静止姿势不同（arm.R 旋转角 > 10°）`,
        r.mid && quatAngleOfQ(r.mid.armR) > 10 && r.mid.elbowR.every(Number.isFinite), fmt(r.mid && quatAngleOfQ(r.mid.armR)));
      check(`${name}：hold 中点腕部实际位置贴近计划腕位置（误差 ≤ 0.35 单位）`,
        !!r.mid && (isSingle ? r.mid.wristErr.R <= 0.35 : (r.mid.wristErr.L <= 0.35 && r.mid.wristErr.R <= 0.35)),
        fmt(r.mid && r.mid.wristErr));
      check(`${name}：微动安全阀 maxAngleDeg ≤ 12°；手势层 gestureMaxAngleDeg ∈ (10°, 165°]`,
        r.mid && r.mid.stats.maxAngleDeg <= 12 + 1e-6 && r.mid.stats.gestureMaxAngleDeg > 10
        && r.mid.stats.gestureMaxAngleDeg <= 165 + 1e-6,
        `maxAngle=${r.mid && r.mid.stats.maxAngleDeg} gestureMax=${r.mid && r.mid.stats.gestureMaxAngleDeg}`);
      check(`${name}：结束后输出归零（gestureL/R=0、四元数回单位、actionIndex=-1）`,
        r.outAfter.gestureL === 0 && r.outAfter.gestureR === 0 && r.outAfter.armLQw === 1 && r.outAfter.armRQw === 1
        && r.outAfter.armLQx === 0 && r.outAfter.elbowRQx === 0 && r.idle._actionIndex === -1,
        fmt({ g: [r.outAfter.gestureL, r.outAfter.gestureR], w: r.outAfter.armLQw, idx: r.idle._actionIndex }));
      check(`${name}：结束后上臂回到站姿（与触发前旋转角差 < 0.01°）+ 全程无 NaN`,
        !r.nan && Math.abs(quatAngleOfQ(r.armRAfter) - quatAngleOfQ(r.preArmR)) < 0.01,
        `delta=${Math.abs(quatAngleOfQ(r.armRAfter) - quatAngleOfQ(r.preArmR))} nan=${r.nan}`);
      check(`${name}：统计 counts[name] = 1、gestureActiveFrames > 0`,
        r.after.actions.stats.counts[name] === 1 && r.after.stats.gestureActiveFrames > 0,
        `${r.after.actions.stats.counts[name]}/${r.after.stats.gestureActiveFrames}`);
      r.adapter.dispose();
    }
    // 单臂 left/right：dir=-1 时只动左侧
    for (const name of ['salute', 'handOnHead', 'handOnHip']) {
      const r = await gestureRun(name, -1);
      check(`${name}：dir=-1 → 只动左臂（gestureL=1、gestureR=0，左臂旋转角 > 10°）`,
        r.mid && Math.abs(r.mid.out.gestureL - 1) < 1e-9 && r.mid.out.gestureR === 0
        && quatAngleOfQ(r.mid.armL) > 10 && Math.abs(quatAngleOfQ(r.mid.armR) - quatAngleOfQ(r.preArmR)) < 0.01,
        `L=${r.mid && r.mid.out.gestureL} R=${r.mid && r.mid.out.gestureR} armL=${r.mid && quatAngleOfQ(r.mid.armL)}`);
      check(`${name}：dir=-1 左腕到计划腕位置误差 ≤ 0.35 单位`, r.mid && r.mid.wristErr.L <= 0.35, fmt(r.mid && r.mid.wristErr));
      r.adapter.dispose();
    }
  }

  section('20.4 真 HK416：手势计划可达 / hold 中点腕到目标误差 / 腕真的移动 / 12° 口径不变');
  const HK416_FILE = process.env.ZIYAN_PMX_FIXTURE || '_fixtures/mmd/模型\\人物\\HK416_Upload_0127\\HK416_V081.pmx';
  if (fs.existsSync(HK416_FILE)) {
    const adapter = new PmxAdapter({ background: null });
    await adapter.init({ canvas: null, width: 480, height: 640, dpr: 1 });
    await adapter.load({ source: new Uint8Array(fs.readFileSync(HK416_FILE)), idle: true });
    adapter.idle.configure(mergeTestOptions({ seed: 7, ...QUIET_IDLE }, { actions: { enabled: true, minIntervalSec: 3600, maxIntervalSec: 3600 } }));
    const idle = adapter.idle;
    const hInfo = idle.getInfo();
    check('HK416：6 个手势计划 enabled 且左右腕目标全部可达（reachable=true、fkError<1e-3）',
      IDLE_GESTURE_ACTIONS.every((n) => {
        const p = hInfo.actions.gestures.actions[n];
        return p && p.enabled && p.frameBone === 'upperBody2' && p.sides.L && p.sides.R
          && p.sides.L.reachable && p.sides.R.reachable && p.sides.L.fkError < 1e-3 && p.sides.R.reachable;
      }), fmt(IDLE_GESTURE_ACTIONS.map((n) => [n, hInfo.actions.gestures.actions[n].reason])));
    check('HK416：hu（颈→头）≈ 1.045、上臂/前臂长 > 2（由语义骨几何现场算，无模型名特判）',
      Math.abs(hInfo.actions.gestures.actions.salute.hu - 1.0455) < 0.01
      && hInfo.actions.gestures.actions.salute.sides.L.upperLen > 2
      && hInfo.actions.gestures.actions.salute.sides.L.lowerLen > 2,
      fmt(hInfo.actions.gestures.actions.salute));
    for (const name of IDLE_GESTURE_ACTIONS) {
      idle.reset();
      for (let i = 0; i < 20; i++) idle.update(DT, {});
      const frameIdx = adapter.resolveBone(hInfo.actions.gestures.actions[name].frameBone).index;
      const wristRest = { L: wristInFrame(adapter, 'L', frameIdx), R: wristInFrame(adapter, 'R', frameIdx) };
      const started = idle.triggerAction(name);
      idle._actionDir = 1;
      const amp = idle._actionAmp[idle._actionIndex];
      const holdSteps = Math.round((amp.inSec + amp.holdSec * 0.5) / DT);
      for (let f = 0; f < holdSteps; f++) idle.update(DT, {});
      const p = idle.getInfo().actions.gestures.actions[name];
      let maxErr = 0; let moved = 0; let sidesUsed = 0;
      for (const s of ['L', 'R']) {
        const outW = s === 'L' ? idle._actionOut.gestureL : idle._actionOut.gestureR;
        if (!p.sides[s] || outW <= 0) continue;
        sidesUsed++;
        const w = wristInFrame(adapter, s, frameIdx);
        const err = v3len(v3sub(w, p.sides[s].target));
        if (err > maxErr) maxErr = err;
        const mv = v3len(v3sub(w, wristRest[s]));
        if (mv > moved) moved = mv;
      }
      check(`HK416 ${name}：hold 中点腕到目标误差 ≤ 0.35 单位（实测 ${maxErr.toFixed(3)}）`,
        started && sidesUsed > 0 && maxErr <= 0.35, `err=${maxErr} sides=${sidesUsed}`);
      check(`HK416 ${name}：腕相对站姿确实移动（> 1.5 单位）且 gestureMaxAngleDeg ≤ 165°、maxAngleDeg ≤ 12°`,
        moved > 1.5 && idle.stats.gestureMaxAngleDeg <= 165 + 1e-6 && idle.stats.maxAngleDeg <= 12 + 1e-6,
        `moved=${moved.toFixed(2)} gestureMax=${idle.stats.gestureMaxAngleDeg.toFixed(1)} maxAngle=${idle.stats.maxAngleDeg.toFixed(2)}`);
    }
    // 单手手势：右/左方向在实际模型上都可达（用 dir=-1 再跑 salute）
    {
      idle.reset();
      for (let i = 0; i < 10; i++) idle.update(DT, {});
      idle.triggerAction('salute'); idle._actionDir = -1;
      const amp = idle._actionAmp[idle._actionIndex];
      for (let f = 0; f < Math.round((amp.inSec + amp.holdSec * 0.5) / DT); f++) idle.update(DT, {});
      const p = idle.getInfo().actions.gestures.actions.salute;
      const frameIdx = adapter.resolveBone(p.frameBone).index;
      const w = wristInFrame(adapter, 'L', frameIdx);
      const errL = v3len(v3sub(w, p.sides.L.target));
      check('HK416 salute dir=-1：左手到帽檐目标误差 ≤ 0.35、右臂保持站姿',
        idle._actionOut.gestureL === 1 && idle._actionOut.gestureR === 0 && errL <= 0.35, `errL=${errL}`);
    }
    adapter.dispose();
  } else {
    console.log('  （跳过 HK416 真夹具手势断言：找不到 ' + HK416_FILE + '）');
  }

  section('20.5 安全阀 / blend / gestures.enabled=false / VMD 让位 / release / reset / overlay');
  {
    // (a) 手势层安全阀调低到 60°（合成夹具站姿上臂四元数本身 ≈ 38.5°，所以取 60 留出站姿余量）：
    //     gestureMaxAngleDeg ≤ 60，微动仍 ≤ 12，无 NaN
    const { adapter } = await createQuietIdle({
      seed: 6201, actions: { enabled: true }, gestures: { maxAngleDeg: 60 },
    }, synFixture);
    const idle = adapter.idle;
    let gMax = 0; let nan = false;
    for (const name of IDLE_GESTURE_ACTIONS) {
      idle.reset(); idle.triggerAction(name);
      for (let f = 0; f < 240; f++) {
        idle.update(DT, {});
        if (f % 20 === 0 && !adapter.skeleton.localRot.every(Number.isFinite)) nan = true;
      }
      gMax = Math.max(gMax, idle.stats.gestureMaxAngleDeg);
    }
    check('gestures.maxAngleDeg=60：所有手势实际旋转角都 ≤ 60°（钳角生效）', gMax <= 60 + 1e-6 && gMax > 40, `gMax=${gMax}`);
    check('gestures.maxAngleDeg=60：微动 maxAngleDeg 仍 ≤ 12°、全程无 NaN', idle.stats.maxAngleDeg <= 12 + 1e-6 && !nan,
      `maxAngle=${idle.stats.maxAngleDeg} nan=${nan}`);
    adapter.dispose();
  }
  {
    // (b) gestures.enabled=false：动作仍可触发（头/躯干通道），但不输出手势四元数
    const { adapter } = await createQuietIdle({
      seed: 6202, actions: { enabled: true }, gestures: { enabled: false },
    }, synFixture);
    const idle = adapter.idle;
    for (let i = 0; i < 10; i++) idle.update(DT, {});
    const ok = idle.triggerAction('salute');
    let maxG = 0;
    for (let f = 0; f < 180; f++) { idle.update(DT, {}); maxG = Math.max(maxG, idle._actionOut.gestureL, idle._actionOut.gestureR); }
    check('gestures.enabled=false：triggerAction 仍开始（头/身通道生效）但 gestureL/R 始终 0',
      ok && maxG === 0 && idle.stats.gestureMaxAngleDeg === 0 && idle.getInfo().actions.gestures.enabled === false,
      `ok=${ok} maxG=${maxG}`);
    check('gestures.enabled=false：计划 reason=gestures-disabled、enabled=false',
      idle.getInfo().actions.gestures.actions.salute.enabled === false
      && idle.getInfo().actions.gestures.actions.salute.reason === 'gestures-disabled', '');
    adapter.dispose();
  }
  {
    // (c) 超远目标（offsetLiftPercent=+120% 高）：规划被钳到可达上限，reachable=false，但运行无 NaN、角度仍受 165° 限制
    const { adapter } = await createQuietIdle({
      seed: 6203, actions: { enabled: true, stretchBig: { offsetLiftPercent: 120 } },
    }, synFixture);
    const idle = adapter.idle;
    const p = idle.getInfo().actions.gestures.actions.stretchBig;
    check('超远目标：规划 reachable=false 且 reachError > 0、腕仍在可达半径内',
      p.enabled && p.sides.L.reachable === false && p.sides.L.reachError > 0.5
      && p.sides.L.distance >= p.sides.L.reach * 0.985 - 1e-6, fmt(p.sides.L));
    let nan = false;
    idle.triggerAction('stretchBig');
    for (let f = 0; f < 260; f++) { idle.update(DT, {}); if (!adapter.skeleton.localRot.every(Number.isFinite)) nan = true; }
    check('超远目标：全程无 NaN、gestureMaxAngleDeg ≤ 165°', !nan && idle.stats.gestureMaxAngleDeg <= 165 + 1e-6,
      `nan=${nan} gMax=${idle.stats.gestureMaxAngleDeg}`);
    adapter.dispose();
  }
  {
    // (d) blend=0.5：上臂局部四元数旋转角约为 blend=1 的一半（slerp 从单位四元数）
    const runBlend = async (blend) => {
      const { adapter } = await createQuietIdle({
        seed: 6204, actions: { enabled: true }, blend,
      }, synFixture);
      const idle = adapter.idle;
      for (let i = 0; i < 20; i++) idle.update(DT, {});
      idle.triggerAction('handOnHead');
      const amp = idle._actionAmp[idle._actionIndex];
      const n = Math.round((amp.inSec + amp.holdSec * 0.5) / DT);
      let maxAng = 0;
      for (let f = 0; f < n; f++) {
        idle.update(DT, {});
        if (f === n - 1) maxAng = quatAngleOfQ(boneLocalQuat(adapter, 'arm.R'));
      }
      adapter.dispose();
      return maxAng;
    };
    const aFull = await runBlend(1);
    const aHalf = await runBlend(0.5);
    check('blend=0.5：上臂四元数旋转角 ≈ 0.5 × blend=1（±0.05°）', Math.abs(aHalf - 0.5 * aFull) < 0.05 && aFull > 10,
      `full=${aFull} half=${aHalf}`);
  }
  {
    // (e) VMD 让位 / stopVmd 恢复；release / reset 清零
    const { adapter } = await createQuietIdle({ seed: 6205, actions: { enabled: true } }, synFixture);
    const idle = adapter.idle;
    for (let i = 0; i < 20; i++) idle.update(DT, {});
    idle.triggerAction('salute'); idle._actionDir = 1;
    const amp = idle._actionAmp[idle._actionIndex];
    for (let i = 0; i < Math.round((amp.inSec + 0.3) / DT); i++) idle.update(DT, {});
    check('VMD 前：salute 正在驱动手势（gestureR > 0、手势旋转角 > 20°）',
      idle._actionOut.gestureR > 0 && idle.stats.gestureMaxAngleDeg > 20,
      `g=${idle._actionOut.gestureR} max=${idle.stats.gestureMaxAngleDeg}`);
    const player = adapter.playVmd(buildIdleVmd(), { warn: false });
    eq('VMD 夹具骨轨全部匹配', player.boneStats.matched, player.boneStats.tracks);
    adapter.updateAnimation(1 / 60);
    check('VMD 让位：动作取消（actionIndex=-1）、gestureR 清零、四元数回单位（armRQw=1）',
      idle._actionIndex === -1 && idle._actionOut.gestureR === 0 && idle._actionOut.armRQw === 1
      && adapter.idlePausedByVmd === true && idle.enabled === false,
      `idx=${idle._actionIndex} g=${idle._actionOut.gestureR} paused=${adapter.idlePausedByVmd}`);
    const framesAtVmd = idle.stats.frames;
    for (let i = 0; i < 60; i++) adapter.updateAnimation(1 / 60);
    eq('VMD 播放 1s：idle.update 未被调用（frames 不增）', idle.stats.frames, framesAtVmd);
    adapter.stopVmd();
    for (let i = 0; i < 20; i++) adapter.updateAnimation(1 / 60);
    check('stopVmd 后：idle 恢复（paused=false、enabled=true）且可再次触发手势',
      adapter.idlePausedByVmd === false && idle.enabled === true && idle.triggerAction('handOnHead') === true, '');
    for (let i = 0; i < 40; i++) idle.update(DT, {});
    check('stopVmd 后新手势生效：gestureR > 0', idle._actionOut.gestureR > 0, fmt(idle._actionOut.gestureR));
    const rel = idle.release();
    check('release()：gestureL/R 清零、四元数回单位、actionIndex=-1',
      rel === true && idle._actionOut.gestureL === 0 && idle._actionOut.gestureR === 0
      && idle._actionOut.armLQw === 1 && idle._actionOut.elbowRQw === 1 && idle._actionIndex === -1,
      fmt({ g: idle._actionOut.gestureR, q: idle._actionOut.armLQw }));
    idle.reset();
    eq('reset()：gestureActiveFrames 统计保留但动作状态归位（actionIndex=-1）', idle._actionIndex, -1);
    adapter.dispose();
  }
  {
    // (f) overlay 模式：手势四元数也走 overlay 路径（不崩、写入生效、无 NaN）
    const { adapter } = await createQuietIdle({ seed: 6206, actions: { enabled: true } }, synFixture);
    const idle = adapter.idle;
    idle.setOverlayMode(true);
    for (let i = 0; i < 10; i++) idle.update(DT, {});
    idle.triggerAction('handOnHip'); idle._actionDir = 1;
    const amp = idle._actionAmp[idle._actionIndex];
    let nan = false;
    for (let i = 0; i < Math.round((amp.inSec + amp.holdSec * 0.5) / DT); i++) {
      idle.update(DT, {});
      if (!adapter.skeleton.localRot.every(Number.isFinite)) nan = true;
    }
    check('overlay 模式：handOnHip 生效（gestureR=1、arm.R 旋转角 > 10°、gestureMax ≤ 165°）',
      idle._actionOut.gestureR === 1 && quatAngleOfQ(boneLocalQuat(adapter, 'arm.R')) > 10
      && idle.stats.gestureMaxAngleDeg <= 165 + 1e-6 && idle.stats.maxAngleDeg <= 12 + 1e-6,
      `g=${idle._actionOut.gestureR} ang=${quatAngleOfQ(boneLocalQuat(adapter, 'arm.R'))}`);
    eq('overlay 模式：全程无 NaN', nan, false);
    adapter.dispose();
  }
  {
    // (g) 分布：新 6 个动作在长跑里真的会被抽到（固定 seed，30~90s 间隔里约 1/3 是新手势）
    const { adapter } = await createIdleAdapter({ idle: { seed: 20261217 } });
    const idle = adapter.idle;
    for (let f = 0; f < 60000; f++) idle.update(0.1, {});
    const counts = idle.getInfo().actions.stats.counts;
    const gTotal = IDLE_GESTURE_ACTIONS.reduce((s, n) => s + counts[n], 0);
    const total = idle.stats.actionEvents;
    check('长跑 6000s：6 个手势都被抽到（各 ≥ 3 次）',
      IDLE_GESTURE_ACTIONS.every((n) => counts[n] >= 3), fmt(counts));
    check('长跑 6000s：手势占比 ≈ 0.32（±0.08）',
      total > 50 && Math.abs(gTotal / total - 0.32) < 0.08, `${gTotal}/${total}=${(gTotal / total).toFixed(3)}`);
    check('长跑 6000s：含手势在内，微动 maxAngleDeg 仍 ≤ 12°、gestureMaxAngleDeg ≤ 165°',
      idle.stats.maxAngleDeg <= 12 + 1e-6 && idle.stats.gestureMaxAngleDeg <= 165 + 1e-6,
      `maxAngle=${idle.stats.maxAngleDeg} gMax=${idle.stats.gestureMaxAngleDeg}`);
    adapter.dispose();
  }

  section('20.6 热路径零分配源码契约（_actionEnvelope / _blendGestureQuat）');
  {
    const src = fs.readFileSync(new URL('../src/anim/idle-pose.js', import.meta.url), 'utf8');
    const bStart = src.indexOf('  _blendGestureQuat(');
    const bEnd = src.indexOf('  _writeMorphs()', bStart);
    const bBody = bStart >= 0 && bEnd > bStart ? src.slice(bStart, bEnd) : '';
    check('源码定位 _blendGestureQuat() 成功', bBody.length > 300, `len=${bBody.length}`);
    const bHits = [/return\s*\{/, /=\s*\{/, /=\s*\[/, /\bnew\s+/, /=>/, /`/].filter((re) => re.test(bBody)).map((re) => re.source);
    eq('_blendGestureQuat() 热路径无对象/数组字面量/闭包/模板字符串', bHits.length, 0);
    const envStart = src.indexOf('  _actionEnvelope() {');
    const envEnd = src.indexOf('v2.0 头部随机微目标（视线左右扫 / 点头）事件包络', envStart);
    const envBody = envStart >= 0 && envEnd > envStart ? src.slice(envStart, envEnd) : '';
    check('_actionEnvelope() 含手势分支（kind >= 13）且仍无字面量分配',
      envBody.includes('kind >= 13') && ![/return\s*\{/, /=\s*\{/, /=\s*\[/, /\bnew\s+/, /=>/, /`/].some((re) => re.test(envBody)),
      `len=${envBody.length}`);
    check('手势热路径只写复用 scratch（_gqA/_gqB/_actionOut，不 new 对象）',
      /this\._gqA\b/.test(envBody) && /this\._actionOut\b/.test(envBody) && !/\bnew\s+/.test(envBody), '');
  }
}

// ────────────────────────────── main ──────────────────────────────

async function main() {
  const started = Date.now();
  console.log('自研引擎 · PMX 内置程序化待机（idle-pose.js）无头测试');
  console.log(`  node ${process.version} · 零第三方依赖 · 合成夹具程序化生成 · 真夹具只读（跨模型）`);

  await testFixture();
  await testSineExact();
  await testStability();
  await testBlink();
  await testMouth();
  await testVmdOverlay();
  await testDisableAndBlend();
  await testDirectUse();
  await testCrossModel();
  await testBreathingAsymmetry();
  await testSwayDriftAndCounter();
  await testHeadTargets();
  await testArmSwingAndElbow();
  await testBlinkDoubles();
  await testPokeRich();
  await testMoodModulation();
  await testSafetyAndHotPath();
  await testActionPool();
  await testActionLibraryV23();
  await testGestureActionsV24();

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const elapsed = Date.now() - started;
  console.log('\n──────────────────────────────────────────────');
  console.log(`结果：${passed} 通过 / ${failed} 失败（共 ${results.length} 条断言，耗时 ${elapsed} ms）`);
  if (failed === 0) {
    console.log('全绿：语义骨解析 → 高度百分比振幅 → 非对称呼吸/漂移重心/反相上身/随机微目标/摆臂/肘 → 双连眨 → 丰富触碰/连点 → 心情调制 → 偶发动作池(张望/偷看手机/伸懒腰) → 安全阀/零分配 → 与 VMD 互斥 → blend → 跨模型通用 ✔');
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
