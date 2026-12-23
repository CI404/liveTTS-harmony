#!/usr/bin/env node
/**
 * 自研引擎 · PMX（MMD）3D 后端无头测试（node，零依赖、无 jsdom、无浏览器）
 *
 * 跑法：
 *   cd engine
 *   node test/pmx.mjs
 *
 * 覆盖：
 *   1) 合成夹具 —— 头（编码/附加UV/索引宽度 1·2·4）、顶点五种权重（BDEF1/2/4/SDEF/QDEF）、
 *      面索引、贴图路径、材质（全部字段 + 面区间）、骨骼（父子/层级/尾端/轴固定/局部轴/付与/IK）、
 *      morph 六种类型、显示枠、刚体、关节、PMX 2.1 软体跳过
 *   2) 坏数据 —— 空文件/magic/版本/头长度/编码/附加UV/索引宽度/截断/文本长度/巨大 count/
 *      面数不是3倍数/面索引越界/未知权重类型/未知 morph 类型 → 抛可读 PmxError，不崩
 *   3) 贴图路径 —— 相对/绝对/反斜杠/空路径/扩展名归类
 *   4) 适配器 —— init/load/自动取景（正交+弱透视）/resize/Canvas2D 画家算法/
 *      submitMesh（直连 + 通用 sink，NDC/UV/混合/透明度/稳定 id/画家排序）/
 *      贴图缺失降级纯色 + 计数/顶点切块/dispose/getInfo
 *   5) 真实夹具（只读，**不入库**）—— 默认 _fixtures/mmd/模型\人物\HK416_Upload_0127\HK416_V081.pmx，
 *      可用环境变量 ZIYAN_PMX_FIXTURE 指向同一夹具的其他位置；如果换成别的模型，需要同步
 *      更新第 6 段的精确计数期望。夹具不存在时本段整套跳过并打印原因（不判失败）。
 *
 * 断言逐条打印；任何一条失败，进程 exit code = 1。
 * 注意：合成 PMX 由本文件的 PmxWriter 程序化生成（自研，不依赖任何第三方 PMX 文件）。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  PmxAdapter,
  PmxError,
  PMX_SUPPORT,
  PMX_WEIGHT_TYPES,
  PMX_MORPH_TYPES,
  PMX_MAGIC,
  parsePmx,
  resolveTexturePath,
  textureFormatOf,
} from '../src/adapters/pmx.js';
import { CAP } from '../src/core/adapter.js';

// ────────────────────────────── 断言小工具（与 gltf/spine 测试同口径）──────────────────────────────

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
  const ok = typeof actual === 'number' && actual >= low && actual <= high;
  return check(label, ok, `期望 [${low}, ${high}]，实际 ${fmt(actual)}`);
}

function section(title) {
  console.log(`\n${title}`);
}

function throwsLike(label, fn, fragment) {
  try {
    fn();
    return check(label, false, '期望抛错，实际没有抛');
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    return check(label, message.includes(fragment), `期望错误信息包含 ${fmt(fragment)}，实际 ${fmt(message)}`);
  }
}

// ────────────────────────────── PMX 合成写入器 ──────────────────────────────

/** 小端二进制写入器；`put(s)` 是内部统一入口，length 可读（用于记录字段偏移） */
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

  text(value, encoding) {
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

const SYNTHETIC_VERTICES = [
  { p: [0, 0, 0], n: [0, 1, 0], uv: [0.1, 0.2], weightType: 0, bones: [0], weights: [1], edge: 1 },
  { p: [1, 0, 0], n: [0, 0, 1], uv: [0.3, 0.4], weightType: 1, bones: [0, 1], weights: [0.25], edge: 0.5 },
  { p: [0, 1, 0], n: [1, 0, 0], uv: [0.5, 0.6], weightType: 2, bones: [0, 1, 2, 3], weights: [0.4, 0.3, 0.2, 0.1], edge: 0.25 },
  {
    p: [0, 0, 1], n: [0, 0, -1], uv: [0.7, 0.8], weightType: 3, bones: [1, 2], weights: [0.5],
    sdef: { c: [0.1, 0.2, 0.3], r0: [0.4, 0.5, 0.6], r1: [0.7, 0.8, 0.9] }, edge: 2,
  },
  { p: [-1, 0.5, 0], n: [0, -1, 0], uv: [0.9, 0], weightType: 4, bones: [0, 1, 2, 3], weights: [0.25, 0.25, 0.25, 0.25], edge: 0.75 },
  { p: [2, 0, 0], n: [0, 1, 0], uv: [1.1, 1.2], weightType: 0, bones: [2], weights: [1], edge: 1 },
  { p: [2, 1, 0], n: [0, 0, 1], uv: [0.2, 0.9], weightType: 1, bones: [2, 3], weights: [0.75], edge: 1 },
  { p: [2, 0.5, 1], n: [1, 0, 0], uv: [0, 0.3], weightType: 0, bones: [4], weights: [1], edge: 1 },
];

/** 10 个三角形 = 30 个索引；材质 0/1/2 分别 6/3/1 个三角形 */
const SYNTHETIC_FACES = [
  0, 1, 2, 2, 1, 3, 1, 4, 5,
  5, 4, 6, 2, 3, 7, 7, 3, 4,
  0, 5, 6, 1, 6, 7, 0, 7, 1,
  0, 2, 4,
];

const SYNTHETIC_TEXTURES = ['tex/body.png', 'sph/body_s.png', 'toon/toon.bmp'];

function buildSyntheticPmx(options = {}) {
  const o = {
    version: 2.0,
    encoding: 0,
    addUv: 0,
    vertexWidth: 2,
    textureWidth: 1,
    materialWidth: 1,
    boneWidth: 2,
    morphWidth: 1,
    rigidWidth: 2,
    softBodyCount: null,
    displayElementType: 0,
    weightTypeOverride: null,
    morphTypeOverride: null,
    faces: SYNTHETIC_FACES,
    ...options,
  };
  const w = new PmxWriter();
  const layout = {};

  w.raw([0x50, 0x4d, 0x58, 0x20]); // "PMX "
  w.f32(o.version);
  w.u8(8);
  w.raw([o.encoding, o.addUv, o.vertexWidth, o.textureWidth, o.materialWidth, o.boneWidth, o.morphWidth, o.rigidWidth]);

  layout.nameLength = w.length;
  w.text('合成模型', o.encoding);
  w.text('SyntheticModel', o.encoding);
  w.text('PMX 合成夹具（自制，不依赖第三方）', o.encoding);
  w.text('synthetic comment', o.encoding);

  layout.vertexCount = w.length;
  w.u32(SYNTHETIC_VERTICES.length);
  for (const v of SYNTHETIC_VERTICES) {
    w.f32(v.p[0]).f32(v.p[1]).f32(v.p[2]);
    w.f32(v.n[0]).f32(v.n[1]).f32(v.n[2]);
    w.f32(v.uv[0]).f32(v.uv[1]);
    for (let i = 0; i < o.addUv; i++) {
      for (let k = 0; k < 4; k++) w.f32(0.01 * (i + 1) * (k + 1));
    }
    const weightType = o.weightTypeOverride !== null && v === SYNTHETIC_VERTICES[0]
      ? o.weightTypeOverride
      : v.weightType;
    w.u8(weightType);
    const writeBones = (count) => {
      for (let i = 0; i < count; i++) w.index(v.bones[i] ?? -1, o.boneWidth, true);
    };
    const writeWeights = (count) => {
      for (let i = 0; i < count; i++) w.f32(v.weights[i] ?? 0);
    };
    if (weightType === 0) {
      writeBones(1);
    } else if (weightType === 1) {
      writeBones(2);
      writeWeights(1);
    } else if (weightType === 2 || weightType === 4) {
      writeBones(4);
      writeWeights(4);
    } else if (weightType === 3) {
      writeBones(2);
      writeWeights(1);
      for (const key of ['c', 'r0', 'r1']) {
        for (const value of v.sdef[key]) w.f32(value);
      }
    } else {
      throw new Error(`合成夹具不支持权重类型 ${weightType}`);
    }
    w.f32(v.edge);
  }

  layout.faceCount = w.length;
  w.u32(o.faces.length);
  for (const index of o.faces) w.index(index, o.vertexWidth, false);

  layout.textureCount = w.length;
  w.u32(SYNTHETIC_TEXTURES.length);
  for (const texture of SYNTHETIC_TEXTURES) w.text(texture, o.encoding);

  layout.materialCount = w.length;
  w.u32(3);
  // 材质 0：完整字段 + 贴图 + sph + toon 贴图 + 双面/描边
  w.text('Body', o.encoding).text('BodyEN', o.encoding);
  for (const value of [0.8, 0.6, 0.5, 1]) w.f32(value);
  for (const value of [0.1, 0.2, 0.3]) w.f32(value);
  w.f32(12.5);
  for (const value of [0.05, 0.06, 0.07]) w.f32(value);
  w.u8(0x11);
  for (const value of [0, 0, 0, 1]) w.f32(value);
  w.f32(1.5);
  w.index(0, o.textureWidth, true);
  w.index(1, o.textureWidth, true);
  w.u8(2);
  w.u8(0);
  w.index(2, o.textureWidth, true);
  w.text('body memo', o.encoding);
  w.i32(18);
  // 材质 1：无贴图 + 内嵌 toon + 半透明
  w.text('Face', o.encoding).text('FaceEN', o.encoding);
  for (const value of [0.2, 0.3, 0.4, 0.5]) w.f32(value);
  for (const value of [0, 0, 0]) w.f32(value);
  w.f32(0);
  for (const value of [0.1, 0.1, 0.1]) w.f32(value);
  w.u8(0);
  for (const value of [0, 0, 0, 0]) w.f32(value);
  w.f32(0);
  w.index(-1, o.textureWidth, true);
  w.index(-1, o.textureWidth, true);
  w.u8(0);
  w.u8(1);
  w.u8(5);
  w.text('', o.encoding);
  w.i32(9);
  // 材质 2：alpha=0（渲染应整块跳过）
  w.text('Hidden', o.encoding).text('HiddenEN', o.encoding);
  for (const value of [1, 1, 1, 0]) w.f32(value);
  for (const value of [0, 0, 0]) w.f32(value);
  w.f32(0);
  for (const value of [0, 0, 0]) w.f32(value);
  w.u8(0);
  for (const value of [0, 0, 0, 0]) w.f32(value);
  w.f32(0);
  w.index(-1, o.textureWidth, true);
  w.index(-1, o.textureWidth, true);
  w.u8(0);
  w.u8(1);
  w.u8(0);
  w.text('', o.encoding);
  w.i32(3);

  layout.boneCount = w.length;
  w.u32(5);
  // b0 root：尾端偏移
  w.text('root', o.encoding).text('Root', o.encoding);
  for (const value of [0, 0, 0]) w.f32(value);
  w.index(-1, o.boneWidth, true);
  w.i32(0);
  w.u16(0x001e);
  for (const value of [0, 1, 0]) w.f32(value);
  // b1 spine：尾端是骨骼索引
  w.text('spine', o.encoding).text('Spine', o.encoding);
  for (const value of [0, 1, 0]) w.f32(value);
  w.index(0, o.boneWidth, true);
  w.i32(1);
  w.u16(0x001f);
  w.index(0, o.boneWidth, true);
  // b2 arm：尾端骨骼 + 轴固定（3 float）
  w.text('arm', o.encoding).text('Arm', o.encoding);
  for (const value of [0, 2, 0]) w.f32(value);
  w.index(1, o.boneWidth, true);
  w.i32(2);
  w.u16(0x0403);
  w.index(3, o.boneWidth, true);
  for (const value of [0, 0, 1]) w.f32(value);
  // b3 forearm：尾端偏移 + 付与（父 + 权重）+ 局部轴（6 float）
  w.text('forearm', o.encoding).text('Forearm', o.encoding);
  for (const value of [0, 3, 0]) w.f32(value);
  w.index(2, o.boneWidth, true);
  w.i32(3);
  w.u16(0x0842);
  for (const value of [0, 0, 1]) w.f32(value);
  w.index(1, o.boneWidth, true);
  w.f32(0.5);
  for (const value of [1, 0, 0, 0, 0, 1]) w.f32(value);
  // b4 legIK：尾端骨骼 + IK（目标/循环/角度/1 个带限制的链接）
  w.text('leg_ik', o.encoding).text('LegIK', o.encoding);
  for (const value of [1, 0, 0]) w.f32(value);
  w.index(0, o.boneWidth, true);
  w.i32(4);
  w.u16(0x0023);
  w.index(0, o.boneWidth, true);
  w.index(2, o.boneWidth, true);
  w.i32(40);
  w.f32(1.5);
  w.u32(1);
  w.index(2, o.boneWidth, true);
  w.u8(1);
  for (const value of [-1, -2, -3, 1, 2, 3]) w.f32(value);

  layout.morphCount = w.length;
  w.u32(6);
  const writeMorphHeader = (name, panel, type, count) => {
    w.text(name, o.encoding).text(`${name}EN`, o.encoding);
    w.u8(panel);
    const morphType = o.morphTypeOverride !== null && name === 'm_group' ? o.morphTypeOverride : type;
    w.u8(morphType);
    w.u32(count);
  };
  // 0 group
  writeMorphHeader('m_group', 1, 0, 2);
  for (let k = 0; k < 2; k++) {
    w.index(k, o.morphWidth, true);
    w.f32(0.5);
  }
  // 1 vertex
  writeMorphHeader('m_vertex', 4, 1, 2);
  for (let k = 0; k < 2; k++) {
    w.index(k, o.vertexWidth, false);
    for (const value of [0.1, 0.2, 0.3]) w.f32(value);
  }
  // 2 bone
  writeMorphHeader('m_bone', 4, 2, 1);
  w.index(0, o.boneWidth, true);
  for (const value of [0.1, 0.2, 0.3, 0, 0, 0, 1]) w.f32(value);
  // 3 uv
  writeMorphHeader('m_uv', 4, 3, 2);
  for (let k = 0; k < 2; k++) {
    w.index(k, o.vertexWidth, false);
    for (const value of [0.01, 0.02, 0, 0]) w.f32(value);
  }
  // 4 material
  writeMorphHeader('m_material', 4, 8, 1);
  w.index(1, o.materialWidth, true);
  w.u8(0);
  for (let k = 0; k < 28; k++) w.f32(0.01 * k);
  // 5 impulse
  writeMorphHeader('m_impulse', 4, 10, 1);
  w.index(0, o.rigidWidth, true);
  w.u8(0);
  for (let k = 0; k < 6; k++) w.f32(k);

  layout.displayFrameCount = w.length;
  w.u32(1);
  w.text('Root枠', o.encoding).text('RootFrame', o.encoding);
  w.u8(1);
  w.u32(2);
  w.u8(o.displayElementType);
  w.index(0, o.boneWidth, true);
  w.u8(1);
  w.index(1, o.morphWidth, true);

  layout.rigidBodyCount = w.length;
  w.u32(1);
  w.text('rb0', o.encoding).text('RB0', o.encoding);
  w.index(0, o.boneWidth, true);
  w.u8(0);
  w.u16(0xffff);
  w.u8(0);
  for (const value of [1, 2, 3]) w.f32(value);
  for (const value of [0, 1, 0]) w.f32(value);
  for (const value of [0, 0, 0]) w.f32(value);
  w.f32(1.5);
  w.f32(0.9);
  w.f32(0.8);
  w.f32(0.5);
  w.f32(0.6);
  w.u8(0);

  layout.jointCount = w.length;
  w.u32(1);
  w.text('j0', o.encoding).text('J0', o.encoding);
  w.u8(0);
  w.index(0, o.rigidWidth, true);
  w.index(0, o.rigidWidth, true);
  for (const value of [0, 1, 0]) w.f32(value);
  for (const value of [0, 0, 0]) w.f32(value);
  for (const value of [-1, -1, -1, 1, 1, 1]) w.f32(value);
  for (const value of [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5]) w.f32(value);
  for (const value of [10, 10, 10]) w.f32(value);
  for (const value of [5, 5, 5]) w.f32(value);

  if (o.softBodyCount !== null) {
    layout.softBodyCount = w.length;
    w.u32(o.softBodyCount);
    // 软体记录对 M1 无意义：塞一点字节，验证「只读计数 + 跳过」不会错位/不崩
    for (let k = 0; k < 8 * o.softBodyCount; k++) w.u8(k & 0xff);
  }

  return { bytes: w.bytes(), layout };
}

// ────────────────────────────── mock canvas / renderer ──────────────────────────────

function createMockContext() {
  const counts = Object.create(null);
  const fills = [];
  const bad = [];
  let fillStyle = '';
  let alpha = 1;
  const noArgs = new Set(['beginPath', 'closePath', 'fill']);
  const ctx = {
    setTransform(...args) {
      counts.setTransform = (counts.setTransform || 0) + 1;
      for (const arg of args) if (!Number.isFinite(arg)) bad.push({ method: 'setTransform', args });
    },
    clearRect(...args) {
      counts.clearRect = (counts.clearRect || 0) + 1;
    },
    fillRect(...args) {
      counts.fillRect = (counts.fillRect || 0) + 1;
      counts.background = fillStyle;
    },
    beginPath(...args) {
      counts.beginPath = (counts.beginPath || 0) + 1;
      if (args.length) bad.push({ method: 'beginPath', args });
    },
    moveTo(...args) {
      counts.moveTo = (counts.moveTo || 0) + 1;
      for (const arg of args) if (!Number.isFinite(arg)) bad.push({ method: 'moveTo', args });
    },
    lineTo(...args) {
      counts.lineTo = (counts.lineTo || 0) + 1;
      for (const arg of args) if (!Number.isFinite(arg)) bad.push({ method: 'lineTo', args });
    },
    closePath(...args) {
      counts.closePath = (counts.closePath || 0) + 1;
      if (args.length) bad.push({ method: 'closePath', args });
    },
    fill(...args) {
      counts.fill = (counts.fill || 0) + 1;
      if (args.length) bad.push({ method: 'fill', args });
      fills.push({ fillStyle, alpha });
    },
  };
  // noArgs 变量仅用于说明语义；上面已逐个方法检查参数
  void noArgs;
  Object.defineProperties(ctx, {
    fillStyle: { get: () => fillStyle, set: (v) => { fillStyle = String(v); } },
    globalAlpha: { get: () => alpha, set: (v) => { alpha = v; } },
    globalCompositeOperation: { get: () => 'source-over', set: () => {} },
    counts: { get: () => counts },
    fills: { get: () => fills },
    bad: { get: () => bad },
  });
  return ctx;
}

function createMockCanvas(width = 320, height = 400) {
  const ctx = createMockContext();
  return {
    width,
    height,
    ctx,
    getContext(type) {
      return type === '2d' ? ctx : null;
    },
  };
}

/** 直连渲染器替身：校验 NDC/Float32Array/索引/纹理记录/id 拓扑稳定；可限制顶点预算 */
function createMockRenderer(maxVertices = 65535) {
  const state = {
    beginFrames: 0,
    endFrames: 0,
    resizeCalls: [],
    clearColors: [],
    registrations: [],
    frames: [],
    meshes: [],
    violations: [],
    ids: new Map(),
    dropped: 0,
    vertices: 0,
  };
  let current = null;
  const fail = (reason) => state.violations.push(reason);
  const renderer = {
    maxVertices,
    registerTexture(key, source, options) {
      if (!source) return null;
      const width = Number(source.naturalWidth || source.width || 0);
      const height = Number(source.naturalHeight || source.height || 0);
      if (!(width > 0) || !(height > 0)) return null;
      if (source.data && source.data.length !== width * height * 4) return null;
      const record = { id: state.registrations.length + 1, key, width, height, renderer, options };
      state.registrations.push(record);
      return record;
    },
    resize(width, height, dpr) {
      state.resizeCalls.push([width, height, dpr]);
    },
    beginFrame(options) {
      state.beginFrames++;
      state.clearColors.push(options && options.clearColor ? Array.from(options.clearColor) : null);
      state.vertices = 0;
      current = { meshes: [], ids: [] };
      state.frames.push(current);
    },
    submitMesh(mesh) {
      if (!current) {
        fail('submitMesh-outside-beginFrame');
        return false;
      }
      const positions = mesh && mesh.positions;
      if (!(positions instanceof Float32Array)) fail('positions-not-float32');
      if (!positions || positions.length < 6 || (positions.length & 1) !== 0) fail('positions-length');
      if (positions) {
        for (let i = 0; i < positions.length; i++) {
          if (!Number.isFinite(positions[i])) {
            fail('positions-not-finite');
            break;
          }
        }
      }
      if (mesh.uvs !== undefined && mesh.uvs !== null) {
        if (!(mesh.uvs instanceof Float32Array)) fail('uvs-not-float32');
        else if (mesh.uvs.length !== positions.length) fail('uvs-length-mismatch');
      }
      if (!(mesh.indices instanceof Uint16Array || mesh.indices instanceof Uint32Array
        || mesh.indices instanceof Uint8Array)) {
        fail('indices-not-typed-array');
      } else {
        if (mesh.indices.length % 3 !== 0) fail('indices-length-invalid');
        const vertexCount = positions ? positions.length >>> 1 : 0;
        for (let i = 0; i < mesh.indices.length; i++) {
          if (mesh.indices[i] >= vertexCount) {
            fail('index-out-of-range');
            break;
          }
        }
      }
      if (typeof mesh.opacity !== 'number' || !(mesh.opacity > 0) || mesh.opacity > 1) {
        fail('opacity-out-of-range');
      }
      if (mesh.blend !== 0 && mesh.blend !== 1 && mesh.blend !== 2 && mesh.blend !== 3) fail('blend-not-number');
      if (mesh.texture !== undefined && mesh.texture !== null) {
        if (!mesh.texture || mesh.texture.renderer !== renderer) fail('texture-not-record');
      }
      const vertexCount = positions ? positions.length >>> 1 : 0;
      const indexCount = mesh.indices ? mesh.indices.length : 0;
      if (state.vertices + vertexCount > maxVertices) {
        state.dropped++;
        return false;
      }
      state.vertices += vertexCount;
      if (mesh.id !== undefined && mesh.id !== null) {
        const prev = state.ids.get(mesh.id);
        if (prev && (prev.vertexCount !== vertexCount || prev.indexCount !== indexCount)) {
          fail(`id-topology-changed:${mesh.id}`);
        }
        state.ids.set(mesh.id, { vertexCount, indexCount });
        current.ids.push(mesh.id);
      }
      const snapshot = {
        id: mesh.id,
        texture: mesh.texture,
        positions: positions ? Float32Array.from(positions) : null,
        uvs: mesh.uvs ? Float32Array.from(mesh.uvs) : null,
        indices: mesh.indices,
        vertexCount,
        indexCount,
        opacity: mesh.opacity,
        blend: mesh.blend,
        uvFlipY: mesh.uvFlipY,
        textureIndex: mesh.textureIndex,
        depth: mesh.depth,
        material: mesh.material,
        nodeIndex: mesh.nodeIndex,
        primitiveIndex: mesh.primitiveIndex,
      };
      state.meshes.push(snapshot);
      current.meshes.push(snapshot);
      return true;
    },
    endFrame() {
      if (!current) fail('endFrame-without-beginFrame');
      current = null;
      state.endFrames++;
    },
  };
  return {
    renderer,
    state,
    lastFrame() {
      return state.frames.length ? state.frames[state.frames.length - 1] : null;
    },
    reset() {
      state.beginFrames = 0;
      state.endFrames = 0;
      state.resizeCalls.length = 0;
      state.clearColors.length = 0;
      state.registrations.length = 0;
      state.frames.length = 0;
      state.meshes.length = 0;
      state.violations.length = 0;
      state.ids.clear();
      state.dropped = 0;
      state.vertices = 0;
    },
  };
}

const FAKE_IMAGE = { width: 64, height: 64 };

async function bootAdapter(options = {}, bundleExtra = {}) {
  const adapter = new PmxAdapter(options);
  const canvas = createMockCanvas(320, 400);
  await adapter.init({ canvas, width: 320, height: 400, dpr: 1 });
  const { bytes } = buildSyntheticPmx(options.synthetic || {});
  await adapter.load({
    source: bytes,
    baseDir: 'F:/pmx-fixture',
    images: { 'tex/body.png': FAKE_IMAGE },
    ...bundleExtra,
  });
  return { adapter, canvas };
}

// ────────────────────────────── 1. 合成夹具解析 ──────────────────────────────

function testSyntheticParse() {
  section('1. 合成 PMX：头 / 顶点五种权重 / 面 / 材质 / 骨骼 / morph / 刚体 / 关节');
  const { bytes } = buildSyntheticPmx();
  const doc = parsePmx(bytes);
  const h = doc.header;
  eq('magic 保留 "PMX "', doc.magic, PMX_MAGIC);
  eq('版本 2.0', doc.version, 2.0);
  eq('版本标签 2.0', doc.versionLabel, '2.0');
  eq('编码 UTF-16LE', doc.stats.encoding, 'utf-16le');
  eq('头里 global 数 = 8', h.headerSize, 8);
  eq('附加 UV 数 = 0', doc.stats.additionalUvCount, 0);
  eq('顶点索引宽度 = 2', doc.stats.indexSizes.vertex, 2);
  eq('贴图索引宽度 = 1', doc.stats.indexSizes.texture, 1);
  eq('骨骼索引宽度 = 2', doc.stats.indexSizes.bone, 2);
  eq('模型名（UTF-16LE）', doc.name, '合成模型');
  eq('模型通用名', doc.nameEn, 'SyntheticModel');

  eq('顶点数 = 8', doc.vertexCount, 8);
  eq('面索引数 = 30', doc.faces.length, 30);
  eq('三角形数 = 10', doc.stats.triangleCount, 10);
  near('v1.position.x', doc.positions[3], 1);
  near('v2.normal.x', doc.normals[6], 1);
  near('v3.uv.u', doc.uvs[6], 0.7);
  near('v3.uv.v', doc.uvs[7], 0.8);
  near('v0.edge scale', doc.edgeScales[0], 1);
  near('v2.edge scale', doc.edgeScales[2], 0.25);

  const wt = doc.stats.weightTypes;
  eq('BDEF1 顶点数 = 3', wt.BDEF1, 3);
  eq('BDEF2 顶点数 = 2', wt.BDEF2, 2);
  eq('BDEF4 顶点数 = 1', wt.BDEF4, 1);
  eq('SDEF 顶点数 = 1', wt.SDEF, 1);
  eq('QDEF 顶点数 = 1', wt.QDEF, 1);
  eq('权重类型总和 = 顶点数', wt.BDEF1 + wt.BDEF2 + wt.BDEF4 + wt.SDEF + wt.QDEF, doc.vertexCount);
  eq('权重类型名表完整', PMX_WEIGHT_TYPES.join(','), 'BDEF1,BDEF2,BDEF4,SDEF,QDEF');

  // v1：BDEF2，bone0/1，w=0.25 → 第二个权重补 1-0.25
  eq('v1 权重类型 = BDEF2', doc.weightTypes[1], 1);
  eq('v1 bone0', doc.boneIndices[4], 0);
  eq('v1 bone1', doc.boneIndices[5], 1);
  near('v1 weight0', doc.boneWeights[4], 0.25);
  near('v1 weight1 = 1 - 0.25', doc.boneWeights[5], 0.75);
  // v2：BDEF4
  eq('v2 权重类型 = BDEF4', doc.weightTypes[2], 2);
  eq('v2 四根骨骼索引', doc.boneIndices.slice(8, 12).join(','), '0,1,2,3');
  near('v2 weight3', doc.boneWeights[11], 0.1);
  // v3：SDEF
  eq('v3 权重类型 = SDEF', doc.weightTypes[3], 3);
  eq('SDEF 顶点计数', doc.sdef.count, 1);
  near('SDEF C.x', doc.sdef.c[9], 0.1);
  near('SDEF R0.y', doc.sdef.r0[10], 0.5);
  near('SDEF R1.z', doc.sdef.r1[11], 0.9);
  // v4：QDEF（与 BDEF4 同布局，单独记录类型）
  eq('v4 权重类型 = QDEF', doc.weightTypes[4], 4);
  eq('QDEF 四根骨骼', doc.boneIndices.slice(16, 20).join(','), '0,1,2,3');
  near('QDEF weight0', doc.boneWeights[16], 0.25);
  eq('maxFaceIndex = 7', doc.stats.maxFaceIndex, 7);
  eq('面索引前 3 个', doc.faces.slice(0, 3).join(','), '0,1,2');

  eq('贴图数 = 3', doc.textures.length, 3);
  eq('贴图 0 路径', doc.textures[0], 'tex/body.png');
  eq('材质数 = 3', doc.materials.length, 3);
  const m0 = doc.materials[0];
  eq('m0 名称', m0.name, 'Body');
  eq('m0 通用名', m0.nameEn, 'BodyEN');
  near('m0 diffuse.r', m0.diffuse[0], 0.8);
  near('m0 diffuse.a', m0.diffuse[3], 1);
  near('m0 specular.g', m0.specular[1], 0.2);
  near('m0 specularPower', m0.specularPower, 12.5);
  near('m0 ambient.b', m0.ambient[2], 0.07);
  eq('m0 双面标志', m0.doubleSided, true);
  eq('m0 描边标志', m0.edge, true);
  eq('m0 地面影标志（未设）', m0.groundShadow, false);
  near('m0 描边大小', m0.edgeSize, 1.5);
  eq('m0 贴图索引', m0.textureIndex, 0);
  eq('m0 贴图路径', m0.texturePath, 'tex/body.png');
  eq('m0 sph 索引', m0.sphereTextureIndex, 1);
  eq('m0 sph 模式名', m0.sphereModeName, 'add');
  eq('m0 toon 模式 = 贴图', m0.toonMode, 0);
  eq('m0 toon 路径', m0.toonPath, 'toon/toon.bmp');
  eq('m0 备注', m0.memo, 'body memo');
  eq('m0 面区间起点', m0.indexStart, 0);
  eq('m0 面索引数', m0.indexCount, 18);
  eq('m0 三角形数', m0.triangles, 6);
  const m1 = doc.materials[1];
  eq('m1 无贴图（-1）', m1.textureIndex, -1);
  eq('m1 贴图路径为空', m1.texturePath, null);
  near('m1 diffuse.a = 0.5', m1.diffuse[3], 0.5);
  eq('m1 内嵌 toon 序号', m1.toonInternal, 5);
  eq('m1 面区间起点 = 18', m1.indexStart, 18);
  eq('m1 面索引数 = 9', m1.indexCount, 9);
  eq('m2 alpha = 0', doc.materials[2].diffuse[3], 0);
  eq('材质面区间总和 = 面索引总数', doc.materials.reduce((sum, m) => sum + m.indexCount, 0), doc.faces.length);
  eq('没有未分配面索引', doc.stats.materialsUnassignedIndices, 0);

  eq('骨骼数 = 5', doc.bones.length, 5);
  eq('b0 名称', doc.bones[0].name, 'root');
  eq('b0 父骨骼 = -1', doc.bones[0].parentIndex, -1);
  eq('b0 层级深度 = 0', doc.bones[0].depth, 0);
  eq('b1 层级深度 = 1', doc.bones[1].depth, 1);
  eq('b2 层级深度 = 2', doc.bones[2].depth, 2);
  eq('b3 层级深度 = 3', doc.bones[3].depth, 3);
  eq('b4 层级深度 = 1（挂在 root 下）', doc.bones[4].depth, 1);
  eq('骨骼最大层级 = 3', doc.stats.boneMaxDepth, 3);
  eq('根骨骼数 = 1', doc.stats.boneRoots, 1);
  eq('b1 尾端是骨骼索引 0', doc.bones[1].tailBoneIndex, 0);
  eq('b2 尾端是骨骼索引 3', doc.bones[2].tailBoneIndex, 3);
  eq('b2 轴固定 X', doc.bones[2].fixedAxis[0], 0);
  eq('b2 轴固定 Z', doc.bones[2].fixedAxis[2], 1);
  eq('b3 付与父索引 = 1', doc.bones[3].inherit.parentIndex, 1);
  near('b3 付与权重 = 0.5', doc.bones[3].inherit.weight, 0.5);
  eq('b3 付与 local 标志', doc.bones[3].inherit.local, true);
  eq('b3 局部轴 X.x', doc.bones[3].localAxis.x[0], 1);
  eq('b3 局部轴 Z.z', doc.bones[3].localAxis.z[2], 1);
  eq('IK 链数量 = 1', doc.stats.ikChains, 1);
  eq('b4 IK 目标骨骼 = 2', doc.bones[4].ik.targetIndex, 2);
  eq('b4 IK 循环次数 = 40', doc.bones[4].ik.loopCount, 40);
  near('b4 IK 单位角度', doc.bones[4].ik.limitRadian, 1.5);
  eq('b4 IK 链接数 = 1', doc.bones[4].ik.links.length, 1);
  eq('b4 IK 链接骨骼 = 2', doc.bones[4].ik.links[0].boneIndex, 2);
  eq('b4 IK 链接有角度限制', doc.bones[4].ik.links[0].hasLimit, true);
  near('b4 IK 链接下限.x', doc.bones[4].ik.links[0].limit.min[0], -1);

  eq('morph 数 = 6', doc.morphs.length, 6);
  eq('morph 类型表完整', PMX_MORPH_TYPES.length, 11);
  eq('morph0 类型 group', doc.morphs[0].typeName, 'group');
  eq('morph1 类型 vertex', doc.morphs[1].typeName, 'vertex');
  eq('morph2 类型 bone', doc.morphs[2].typeName, 'bone');
  eq('morph3 类型 uv', doc.morphs[3].typeName, 'uv');
  eq('morph4 类型 material', doc.morphs[4].typeName, 'material');
  eq('morph5 类型 impulse', doc.morphs[5].typeName, 'impulse');
  eq('morph0 offset 数 = 2', doc.morphs[0].offsetCount, 2);
  eq('morph 面板名 eyebrow', doc.morphs[0].panelName, 'eyebrow');
  eq('morph 类型计数（vertex）', doc.stats.morphTypes.vertex, 1);
  eq('morph offset 总数 = 9', doc.stats.morphOffsets, 9);

  eq('显示枠数 = 1', doc.displayFrames.length, 1);
  eq('显示枠特殊标志', doc.displayFrames[0].special, 1);
  eq('显示枠元素数 = 2', doc.displayFrames[0].elementCount, 2);
  eq('显示枠骨骼元素数', doc.displayFrames[0].bones, 1);
  eq('显示枠 morph 元素数', doc.displayFrames[0].morphs, 1);
  eq('刚体数 = 1', doc.rigidBodies.length, 1);
  eq('刚体关联骨骼 = 0', doc.rigidBodies[0].boneIndex, 0);
  eq('刚体碰撞掩码', doc.rigidBodies[0].collisionMask, 0xffff);
  near('刚体质量', doc.rigidBodies[0].mass, 1.5);
  eq('关节数 = 1', doc.joints.length, 1);
  eq('关节类型 = 0（6DOF 弹簧）', doc.joints[0].type, 0);
  eq('关节刚体 A/B', `${doc.joints[0].rigidA}/${doc.joints[0].rigidB}`, '0/0');
  near('关节移动上限.x', doc.joints[0].movementMax[0], 1);
  eq('合成文件没有告警', doc.warnings.length, 0);
  eq('尾部无剩余字节', doc.stats.trailingBytes, undefined);
}

// ────────────────────────────── 2. 变体：编码 / 索引宽度 / 附加UV / 2.1 ──────────────────────────────

function testVariants() {
  section('2. 变体：UTF-8 / 1·4 字节索引 / 附加 UV / PMX 2.1 软体');
  const utf8 = parsePmx(buildSyntheticPmx({ encoding: 1 }).bytes);
  eq('UTF-8 编码标记', utf8.stats.encoding, 'utf-8');
  eq('UTF-8 模型名（中文）', utf8.name, '合成模型');
  eq('UTF-8 材质名', utf8.materials[0].name, 'Body');
  eq('UTF-8 骨骼名', utf8.bones[0].name, 'root');
  eq('UTF-8 贴图路径', utf8.textures[2], 'toon/toon.bmp');

  const narrow = parsePmx(buildSyntheticPmx({
    vertexWidth: 1, textureWidth: 1, materialWidth: 1, boneWidth: 1, morphWidth: 1, rigidWidth: 1,
  }).bytes);
  eq('1 字节顶点索引宽度被读到', narrow.stats.indexSizes.vertex, 1);
  eq('1 字节索引下面数不变', narrow.faces.length, 30);
  eq('1 字节索引下骨骼 parent=-1 正确', narrow.bones[0].parentIndex, -1);
  eq('1 字节索引下材质贴图 -1 正确', narrow.materials[1].textureIndex, -1);
  eq('1 字节索引下 IK 目标骨骼', narrow.bones[4].ik.targetIndex, 2);

  const wide = parsePmx(buildSyntheticPmx({
    vertexWidth: 4, textureWidth: 4, materialWidth: 4, boneWidth: 4, morphWidth: 4, rigidWidth: 4,
  }).bytes);
  eq('4 字节顶点索引宽度被读到', wide.stats.indexSizes.vertex, 4);
  eq('4 字节索引下面数不变', wide.faces.length, 30);
  eq('4 字节索引下最大面索引', wide.stats.maxFaceIndex, 7);
  eq('4 字节索引下刚体/关节', `${wide.rigidBodies.length}/${wide.joints.length}`, '1/1');

  const addUv = parsePmx(buildSyntheticPmx({ addUv: 2 }).bytes);
  eq('附加 UV 数 = 2', addUv.stats.additionalUvCount, 2);
  eq('附加 UV 跳过的 float 数 = 顶点×2×4', addUv.stats.additionalUvValuesSkipped, 8 * 2 * 4);
  eq('附加 UV 跳过后顶点/面仍正确', `${addUv.vertexCount}/${addUv.faces.length}`, '8/30');

  const v21Empty = buildSyntheticPmx({ version: 2.1, softBodyCount: 0 });
  const doc21 = parsePmx(v21Empty.bytes);
  eq('2.1 版本标签', doc21.versionLabel, '2.1');
  eq('2.1 软体计数 = 0', doc21.stats.softBodyCount, 0);
  eq('2.1 软体不用跳过', doc21.stats.softBodiesSkipped, false);
  eq('2.1 尾部无剩余字节', doc21.stats.trailingBytes, undefined);

  const v21Soft = buildSyntheticPmx({ version: 2.1, softBodyCount: 2 });
  const docSoft = parsePmx(v21Soft.bytes);
  eq('2.1 软体计数 = 2', docSoft.stats.softBodyCount, 2);
  eq('2.1 软体已跳过', docSoft.stats.softBodiesSkipped, true);
  check('2.1 软体跳过有明确告警', docSoft.warnings.some((w) => w.includes('软体')), JSON.stringify(docSoft.warnings));
  eq('2.1 软体跳过后关节仍解析', docSoft.joints.length, 1);
}

// ────────────────────────────── 3. 坏数据 ──────────────────────────────

function testBadData() {
  section('3. 坏数据：截断 / magic / 版本 / 头 / 编码 / 计数 / 索引越界 → 可读 PmxError');
  const good = buildSyntheticPmx();
  const view = new DataView(good.bytes.buffer, good.bytes.byteOffset, good.bytes.byteLength);

  throwsLike('空字节 → 文件太小', () => parsePmx(new Uint8Array(0)), '文件太小');
  throwsLike('null → 文件太小', () => parsePmx(null), '文件太小');
  {
    const bad = good.bytes.slice();
    bad[0] = 0x58; // 'X'
    throwsLike('magic 错误 → 明确报错', () => parsePmx(bad), '不是 PMX 文件');
  }
  {
    const bad = good.bytes.slice();
    const v = new DataView(bad.buffer, bad.byteOffset, bad.byteLength);
    v.setFloat32(4, 1.5, true);
    throwsLike('版本 1.5 → 不支持', () => parsePmx(bad), '不支持的 PMX 版本');
  }
  {
    const bad = good.bytes.slice();
    bad[8] = 7;
    throwsLike('头长度 7 → 非法', () => parsePmx(bad), '头长度 7');
  }
  {
    const bad = good.bytes.slice();
    bad[9] = 2;
    throwsLike('编码标志 2 → 非法', () => parsePmx(bad), '文本编码标志 2');
  }
  {
    const bad = good.bytes.slice();
    bad[10] = 5;
    throwsLike('附加 UV 5 组 → 非法', () => parsePmx(bad), '附加 UV 数 5');
  }
  {
    const bad = good.bytes.slice();
    bad[11] = 3;
    throwsLike('顶点索引宽度 3 → 非法', () => parsePmx(bad), '索引宽度 3');
  }
  {
    const bad = good.bytes.slice();
    const v = new DataView(bad.buffer, bad.byteOffset, bad.byteLength);
    v.setInt32(good.layout.nameLength, -1, true);
    throwsLike('负文本长度 → 可读错误', () => parsePmx(bad), '不能为负');
  }
  throwsLike('头部截断 → 截断错误', () => parsePmx(good.bytes.slice(0, 20)), '截断');
  throwsLike('顶点区截断 → 截断错误', () => parsePmx(good.bytes.slice(0, good.layout.vertexCount + 20)), '顶点');
  {
    const bad = good.bytes.slice();
    const v = new DataView(bad.buffer, bad.byteOffset, bad.byteLength);
    v.setUint32(good.layout.vertexCount, 0xffffffff, true);
    throwsLike('巨大顶点数量 → 上限/字节校验', () => parsePmx(bad), '顶点');
  }
  {
    const bad = good.bytes.slice();
    const v = new DataView(bad.buffer, bad.byteOffset, bad.byteLength);
    v.setUint32(good.layout.faceCount, 28, true);
    throwsLike('面索引数 28 不是 3 的倍数', () => parsePmx(bad), '不是 3 的倍数');
  }
  {
    const bad = good.bytes.slice();
    const v = new DataView(bad.buffer, bad.byteOffset, bad.byteLength);
    v.setUint16(good.layout.faceCount + 4, 200, true); // 第一个面索引
    throwsLike('面索引越界 → 带索引序号与顶点数', () => parsePmx(bad), '面索引 #0 = 200 越界');
  }
  {
    const bad = good.bytes.slice();
    // 第一个顶点的权重类型紧跟在 8 个 float 之后
    const weightTypeOffset = good.layout.vertexCount + 4 + 8 * 4;
    bad[weightTypeOffset] = 5;
    throwsLike('权重类型 5 → 未知', () => parsePmx(bad), '权重类型 5 未知');
  }
  throwsLike('morph 类型 11 → 未知', () => parsePmx(buildSyntheticPmx({ morphTypeOverride: 11 }).bytes), '类型 11 未知');
  throwsLike('显示枠元素类型 2 → 未知', () => parsePmx(buildSyntheticPmx({ displayElementType: 2 }).bytes), '元素类型 2');

  try {
    parsePmx(good.bytes.slice(0, 200));
    check('坏文件抛的是 PmxError', false, '没有抛错');
  } catch (err) {
    check('坏文件抛的是 PmxError（带 offset）', err instanceof PmxError && err.name === 'PmxError',
      `${err && err.name}: ${err && err.message}`);
    check('PmxError 带偏移信息', typeof err.offset === 'number' && err.offset >= 0, `offset=${err && err.offset}`);
  }
  void view;

  // 各种字节容器都能进
  eq('Uint8Array 输入', parsePmx(good.bytes).vertexCount, 8);
  eq('ArrayBuffer 输入', parsePmx(good.bytes.buffer.slice(0)).vertexCount, 8);
  eq('Buffer 输入', parsePmx(Buffer.from(good.bytes)).vertexCount, 8);
  eq('普通数组输入', parsePmx(Array.from(good.bytes)).vertexCount, 8);
  eq('Uint8Array 子视图输入（byteOffset 非 0）', parsePmx(new Uint8Array(good.bytes.buffer, 0, good.bytes.length)).vertexCount, 8);
}

// ────────────────────────────── 4. 贴图路径 ──────────────────────────────

function testTexturePaths() {
  section('4. 贴图路径解析：相对 PMX 目录 / 反斜杠 / 绝对路径 / 扩展名');
  const rel = resolveTexturePath('_fixtures/mmd/模型\\HK416', 'sourceimages\\pupil_hk416.png');
  eq('反斜杠统一成 /', rel.path, 'sourceimages/pupil_hk416.png');
  eq('resolved = PMX 目录 + 相对路径', rel.resolved, 'F:/MMD/模型/HK416/sourceimages/pupil_hk416.png');
  eq('相对路径不是绝对路径', rel.absolute, false);
  eq('./ 前缀被去掉', resolveTexturePath('D:/m', './tex/a.png').normalized, 'tex/a.png');
  const abs = resolveTexturePath('D:/m', 'C:\\textures\\a.png');
  eq('Windows 绝对路径保留', abs.resolved, 'C:/textures/a.png');
  eq('绝对路径标记', abs.absolute, true);
  eq('空路径 → null', resolveTexturePath('D:/m', ''), null);
  eq('非字符串 → null', resolveTexturePath('D:/m', null), null);
  eq('PNG 扩展名', textureFormatOf('a/b/c.PNG'), 'png');
  eq('JPEG 扩展名', textureFormatOf('a.JPEG'), 'jpg');
  eq('BMP 扩展名', textureFormatOf('toon/toon_skin.bmp'), 'bmp');
  eq('TGA 扩展名', textureFormatOf('x.tga'), 'tga');
  eq('未知扩展名', textureFormatOf('noext'), 'unknown');
  check('支持表声明了索引宽度 1/2/4', PMX_SUPPORT.container.indexWidth.includes('1/2/4'));
  check('支持表声明了 BDEF/SDEF/QDEF', PMX_SUPPORT.vertices.weights.includes('QDEF'));
}

// ────────────────────────────── 5. 适配器：加载 / 取景 / 渲染 / 提交 ──────────────────────────────

async function testAdapter() {
  section('5. PmxAdapter：自动取景 / Canvas2D 画家算法 / submitMesh / 贴图降级 / dispose');
  const { adapter } = await bootAdapter({ background: '#0b0f16', projection: 'orthographic' });
  eq('load 后 loaded = true', adapter.loaded, true);
  eq('model.format = pmx', adapter.model.format, 'pmx');
  eq('getInfo().name = pmx', adapter.getInfo().name, 'pmx');
  eq('getInfo().vertices', adapter.getInfo().vertices, 8);
  eq('getInfo().triangles', adapter.getInfo().triangles, 10);
  eq('getInfo().caps 声明 MESH（M2 加上 MORPH，M4 起带刚体时再加 PHYSICS）',
    adapter.getInfo().caps, CAP.MESH | CAP.MORPH | (adapter.physics && adapter.physics.bodyCount > 0 ? CAP.PHYSICS : 0));
  eq('getInfo().caps 含 MORPH（M2 应用 morph）', (adapter.getInfo().caps & CAP.MORPH) !== 0, true);
  eq('getInfo().projection = orthographic', adapter.getInfo().projection, 'orthographic');
  check('相机已自动取景', adapter.camera && adapter.camera.orthoScale > 0, fmt(adapter.camera));
  check('包围盒覆盖 8 个顶点', adapter.bounds && adapter.bounds.vertices === 8, fmt(adapter.bounds));
  near('包围盒 center.y（模型 y 1..0）', adapter.bounds.center[1], 0.5);
  eq('批次 = 材质数（每个材质一块紧凑网格）', adapter.batches.length, 3);
  eq('提交顶点总数（紧凑重映射）', adapter.getInfo().submittedVertices, 16);
  eq('贴图统计：使用 1 张', adapter.textureStats.used, 1);
  eq('贴图统计：命中 1 张', adapter.textureStats.loaded, 1);
  eq('贴图统计：缺 0 张', adapter.textureStats.missing, 0);
  eq('贴图报告 path', adapter.getTextureReport().entries[0].path, 'tex/body.png');
  eq('贴图报告 format', adapter.getTextureReport().entries[0].format, 'png');
  eq('贴图报告 resolved 用 baseDir', adapter.getTextureReport().entries[0].resolved, 'F:/pmx-fixture/tex/body.png');

  // Canvas2D 画家算法
  const mock = createMockCanvas(320, 400);
  await adapter.init({ canvas: mock, width: 320, height: 400, dpr: 1 });
  adapter.update(16, {});
  adapter.render();
  eq('Canvas2D：背景填充一次', mock.ctx.counts.fillRect, 1);
  eq('Canvas2D：背景色', mock.ctx.counts.background, '#0b0f16');
  eq('Canvas2D：画了 9 个三角形（alpha=0 材质被跳过）', mock.ctx.counts.fill, 9);
  eq('Canvas2D：没有非法坐标', mock.ctx.bad.length, 0);
  eq('Canvas2D：stats.triangles = 9', adapter.stats.triangles, 9);
  eq('Canvas2D：stats.trianglesDrawn = 9', adapter.stats.trianglesDrawn, 9);
  check('Canvas2D：填充色是 rgb() 且带卡通明暗', mock.ctx.fills.every((f) => /^rgb\(\d+,\d+,\d+\)$/.test(f.fillStyle)), fmt(mock.ctx.fills.slice(0, 2)));
  check('Canvas2D：半透明材质 globalAlpha = 0.5', mock.ctx.fills.some((f) => Math.abs(f.alpha - 0.5) < 1e-9), fmt(mock.ctx.fills.map((f) => f.alpha)));
  eq('Canvas2D：alpha=0 材质只跳过 1 个三角形', adapter.stats.trianglesSkipped, 1);

  // 直连 sink
  const mockRenderer = createMockRenderer();
  const first = adapter.submitMesh(mockRenderer.renderer);
  eq('submitMesh：beginFrame 调用一次', mockRenderer.state.beginFrames, 1);
  eq('submitMesh：endFrame 调用一次', mockRenderer.state.endFrames, 1);
  eq('submitMesh：提交 2 块网格（alpha=0 整块跳过）', mockRenderer.state.meshes.length, 2);
  eq('submitMesh：三角形数 = 9', first.triangles, 9);
  eq('submitMesh：statistics.drawn = 2', first.drawn, 2);
  eq('submitMesh：纹理注册 2 次（1 张贴图 + 1 个纯色）', mockRenderer.state.registrations.length, 2);
  eq('submitMesh：无契约违规', mockRenderer.state.violations.join('|'), '');
  eq('submitMesh：稳定 id 数量', new Set(mockRenderer.state.meshes.map((m) => m.id)).size, 2);
  eq('submitMesh：透明材质 opacity = 0.5', mockRenderer.state.meshes.find((m) => m.opacity === 0.5)?.opacity, 0.5);
  eq('submitMesh：纹理索引区分材质', mockRenderer.state.meshes.map((m) => m.textureIndex).sort().join(','), '0,1');
  const ndc = mockRenderer.state.meshes.flatMap((m) => Array.from(m.positions));
  check('submitMesh：positions 全是有限数', ndc.every(Number.isFinite));
  check('submitMesh：positions 是 NDC（|x|,|y| ≤ 1.05）', ndc.every((v) => Math.abs(v) <= 1.05), `min=${Math.min(...ndc)}, max=${Math.max(...ndc)}`);
  check('submitMesh：uvs 长度 = positions 长度', mockRenderer.state.meshes.every((m) => m.uvs.length === m.positions.length));
  check('submitMesh：uv v 已翻成 V-up（0..1）', mockRenderer.state.meshes.every((m) => Array.from(m.uvs).filter((_, i) => i % 2 === 1).every((v) => v >= -0.5 && v <= 1.5)));
  eq('submitMesh：画家排序按 depth 降序', mockRenderer.state.meshes.map((m) => m.depth).every((d, i, arr) => i === 0 || arr[i - 1] >= d), true);
  eq('submitMesh：第一块带贴图记录', mockRenderer.state.meshes.some((m) => m.texture && m.texture.key.includes('-tex-')), true);
  eq('submitMesh：无贴图材质用 1x1 纯色', mockRenderer.state.meshes.some((m) => m.texture && m.texture.key.includes('-solid-')), true);

  // 第二帧：贴图不重复注册、id 结构不变
  const before = mockRenderer.state.registrations.length;
  adapter.submitMesh(mockRenderer.renderer);
  eq('第二帧不重复注册贴图', mockRenderer.state.registrations.length, before);
  eq('第二帧仍然无契约违规', mockRenderer.state.violations.join('|'), '');
  eq('framesSubmitted 累计 2', adapter.stats.framesSubmitted, 2);

  // 通用 sink：texture 直接给图片对象（命令对象是复用的，测试替身必须快照，不能存引用）
  const generic = { meshes: [], submitMesh(mesh) { this.meshes.push({ ...mesh }); } };
  const gStats = adapter.submitMesh(generic);
  eq('通用 sink：提交 2 块', generic.meshes.length, 2);
  eq('通用 sink：带贴图材质给图片对象', generic.meshes.some((m) => m.texture === FAKE_IMAGE), true);
  eq('通用 sink：无贴图材质 texture = null', generic.meshes.some((m) => m.texture === null), true);
  eq('通用 sink：ndc 坐标仍然有效', generic.meshes.every((m) => m.positions instanceof Float32Array), true);
  eq('通用 sink：统计 drawn', gStats.drawn, 2);
  throwsLike('submitMesh(null) → 可读错误', () => adapter.submitMesh(null), 'PmxAdapter.submitMesh');
  throwsLike('submitMesh({}) → 可读错误', () => adapter.submitMesh({}), 'submitMesh()');

  // 弱透视投影
  const perspective = await bootAdapter({ projection: 'perspective', distance: 3 });
  const pInfo = perspective.adapter.getInfo();
  eq('弱透视：projection = perspective', pInfo.projection, 'perspective');
  check('弱透视：focal > 0', pInfo.camera.focal > 0, fmt(pInfo.camera));
  const pMock = createMockRenderer();
  perspective.adapter.submitMesh(pMock.renderer);
  const pNdc = pMock.state.meshes.flatMap((m) => Array.from(m.positions));
  check('弱透视：NDC 仍然有限且不飞出视口', pNdc.every((v) => Number.isFinite(v) && Math.abs(v) <= 1.05),
    `min=${Math.min(...pNdc)}, max=${Math.max(...pNdc)}`);

  // resize：重新取景 + 画布尺寸按 dpr
  const resizeCanvas = createMockCanvas(320, 400);
  const r = await bootAdapter({});
  await r.adapter.init({ canvas: resizeCanvas, width: 320, height: 400, dpr: 1 });
  const scaleBefore = r.adapter.camera.orthoScale;
  await r.adapter.resize(640, 480, 2);
  eq('resize：dpr 更新', r.adapter.dpr, 2);
  eq('resize：canvas 宽 = 640*2', resizeCanvas.width, 1280);
  check('resize：重新取景（orthoScale 变化）', r.adapter.camera.orthoScale !== scaleBefore,
    `${scaleBefore} → ${r.adapter.camera.orthoScale}`);
  const rMock = createMockRenderer();
  r.adapter.submitMesh(rMock.renderer);
  eq('resize 后 beginFrame 前调用 resize', rMock.state.resizeCalls.length, 1);
  eq('resize 参数透传', rMock.state.resizeCalls[0].join(','), '640,480,2');

  // 顶点切块
  const chunked = await bootAdapter({ maxBatchVertices: 3 });
  eq('maxBatchVertices=3：每个三角形一块', chunked.adapter.batches.length, 10);
  check('maxBatchVertices=3：每块顶点数 ≤ 3', chunked.adapter.batches.every((b) => b.vertexCount <= 3),
    fmt(chunked.adapter.batches.map((b) => b.vertexCount)));
  eq('切块后三角形总数不变', chunked.adapter.batches.reduce((sum, b) => sum + b.triangleCount, 0), 10);
  const chunkMock = createMockRenderer();
  const chunkStats = chunked.adapter.submitMesh(chunkMock.renderer);
  eq('切块后仍全部提交（alpha=0 的 1 块跳过）', chunkStats.drawn, 9);
  eq('切块后无契约违规', chunkMock.state.violations.join('|'), '');

  // 贴图缺失 → 纯色降级 + 计数
  const missing = new PmxAdapter({ background: null });
  await missing.init({ canvas: createMockCanvas(), width: 320, height: 400, dpr: 1 });
  await missing.load({
    source: buildSyntheticPmx().bytes,
    baseDir: 'F:/pmx-fixture',
    loadTexture: () => null,
  });
  eq('缺贴图：used = 1', missing.textureStats.used, 1);
  eq('缺贴图：missing = 1', missing.textureStats.missing, 1);
  eq('缺贴图：loaded = 0', missing.textureStats.loaded, 0);
  eq('缺贴图：报告里列出缺失路径', missing.getTextureReport().missingTextures[0].path, 'tex/body.png');
  const missMock = createMockRenderer();
  const missStats = missing.submitMesh(missMock.renderer);
  eq('缺贴图：仍然画 2 块（回退纯色）', missStats.drawn, 2);
  eq('缺贴图：没有 skippedNoTexture（纯色兜底成功）', missStats.skippedNoTexture, 0);
  eq('缺贴图：solidFallbacks = 2', missing.stats.solidFallbacks, 2);

  // 解码回调抛错 → 只计数不崩
  const broken = new PmxAdapter();
  await broken.init({ canvas: createMockCanvas(), width: 320, height: 400, dpr: 1 });
  await broken.load({
    source: buildSyntheticPmx().bytes,
    baseDir: 'F:/pmx-fixture',
    loadTexture: () => { throw new Error('decode failed'); },
  });
  eq('loader 抛错：missing = 1', broken.textureStats.missing, 1);
  eq('loader 抛错：failed = 1', broken.textureStats.failed, 1);
  eq('loader 抛错：loaded = 0', broken.textureStats.loaded, 0);
  check('loader 抛错：缺失原因可见', broken.getTextureReport().missingTextures[0].reason.includes('decode failed'));

  // 宿主返回了「尚未解码」的空图片对象 → 按缺失处理（不要每帧注册空图）
  const notReady = new PmxAdapter();
  await notReady.init({ canvas: createMockCanvas(), width: 320, height: 400, dpr: 1 });
  await notReady.load({
    source: buildSyntheticPmx().bytes,
    baseDir: 'F:/pmx-fixture',
    loadTexture: () => ({}),
  });
  eq('未解码图片：missing = 1', notReady.textureStats.missing, 1);
  eq('未解码图片：原因 = image-not-ready', notReady.getTextureReport().missingTextures[0].reason, 'image-not-ready');

  // 参数总线只读契约（update 不写回）
  const busSnapshot = Object.freeze({ mouthOpen: 0.4, time: 1.2 });
  const frozen = { ...busSnapshot };
  adapter.update(16, frozen);
  eq('update 不改写参数快照', JSON.stringify(frozen), JSON.stringify(busSnapshot));

  // 错误 bundle / dispose
  await throwsLikeAsync('load({}) → 明确错误', () => adapter.load({}), 'source / pmx / bytes');
  await throwsLikeAsync('load(null) → 明确错误', () => adapter.load(null), 'load(bundle)');
  await adapter.dispose();
  eq('dispose 后 loaded = false', adapter.loaded, false);
  eq('dispose 后 getInfo().loaded = false', adapter.getInfo().loaded, false);
  await throwsLikeAsync('dispose 后 init → 抛错', () => adapter.init({}), '已 dispose');
  await throwsLikeAsync('dispose 后 load → 抛错', () => adapter.load({ source: buildSyntheticPmx().bytes }), '已 dispose');
  eq('dispose 后 submitMesh 返回零统计', adapter.submitMesh(createMockRenderer().renderer).drawn, 0);
}

async function throwsLikeAsync(label, fn, fragment) {
  try {
    await fn();
    return check(label, false, '期望抛错，实际没有抛');
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    return check(label, message.includes(fragment), `期望错误信息包含 ${fmt(fragment)}，实际 ${fmt(message)}`);
  }
}

// ────────────────────────────── 6. 真实夹具（可跳过）──────────────────────────────

async function testRealFixture() {
  section('6. 真实 PMX 夹具（只读）：HK416_V081.pmx');
  const fixturePath = process.env.ZIYAN_PMX_FIXTURE
    || '_fixtures/mmd/模型\\人物\\HK416_Upload_0127\\HK416_V081.pmx';
  if (!fs.existsSync(fixturePath)) {
    console.log(`      （跳过真实夹具：${fixturePath} 不存在；设置 ZIYAN_PMX_FIXTURE 指向 HK416_V081.pmx 的其他位置可启用本段）`);
    return;
  }
  const dir = path.dirname(fixturePath);
  const bytes = fs.readFileSync(fixturePath);
  const doc = parsePmx(bytes);
  eq('真夹具：版本 2.0', doc.versionLabel, '2.0');
  eq('真夹具：UTF-16LE', doc.stats.encoding, 'utf-16le');
  eq('真夹具：模型名 HK416', doc.name, 'HK416');
  eq('真夹具：顶点数 53505', doc.vertexCount, 53505);
  eq('真夹具：面索引数 186393', doc.faces.length, 186393);
  eq('真夹具：三角形数 62131', doc.stats.triangleCount, 62131);
  eq('真夹具：材质数 77', doc.materials.length, 77);
  eq('真夹具：贴图数 29', doc.textures.length, 29);
  eq('真夹具：骨骼数 292', doc.bones.length, 292);
  eq('真夹具：morph 数 235', doc.morphs.length, 235);
  eq('真夹具：刚体数 150', doc.rigidBodies.length, 150);
  eq('真夹具：关节数 132', doc.joints.length, 132);
  eq('真夹具：最大骨骼层级 17', doc.stats.boneMaxDepth, 17);
  eq('真夹具：IK 链 4 条', doc.stats.ikChains, 4);
  eq('真夹具：没有解析告警', doc.warnings.length, 0);
  eq('真夹具：没有未分配面索引', doc.stats.materialsUnassignedIndices, 0);
  eq('真夹具：材质面区间总和 = 面索引总数',
    doc.materials.reduce((sum, m) => sum + m.indexCount, 0), doc.faces.length);
  eq('真夹具：BDEF1 顶点数 35156', doc.stats.weightTypes.BDEF1, 35156);
  eq('真夹具：BDEF2 顶点数 15431', doc.stats.weightTypes.BDEF2, 15431);
  eq('真夹具：BDEF4 顶点数 2918', doc.stats.weightTypes.BDEF4, 2918);
  eq('真夹具：权重类型总和 = 顶点数',
    doc.stats.weightTypes.BDEF1 + doc.stats.weightTypes.BDEF2 + doc.stats.weightTypes.BDEF4
    + doc.stats.weightTypes.SDEF + doc.stats.weightTypes.QDEF, doc.vertexCount);

  let faceOk = true;
  for (let i = 0; i < doc.faces.length; i++) {
    if (doc.faces[i] >= doc.vertexCount) { faceOk = false; break; }
  }
  eq('真夹具：全部面索引都在顶点范围内', faceOk, true);
  let weightOk = true;
  for (let i = 0; i < doc.vertexCount * 4; i++) {
    const bone = doc.boneIndices[i];
    if (bone >= 0 && bone >= doc.bones.length) { weightOk = false; break; }
  }
  eq('真夹具：全部权重骨骼引用都在范围内', weightOk, true);
  let boneOk = true;
  for (const bone of doc.bones) {
    if (bone.parentIndex < -1 || bone.parentIndex >= doc.bones.length || bone.depth < 0) { boneOk = false; break; }
  }
  eq('真夹具：骨骼父子/层级自洽', boneOk, true);
  let uvOk = true;
  for (let i = 0; i < doc.uvs.length; i++) {
    if (!Number.isFinite(doc.uvs[i]) || doc.uvs[i] < -8 || doc.uvs[i] > 8) { uvOk = false; break; }
  }
  eq('真夹具：UV 全部有限且在 [-8, 8]', uvOk, true);
  check('真夹具：至少一种非 BDEF1 权重（BDEF2/BDEF4）',
    doc.stats.weightTypes.BDEF2 > 0 && doc.stats.weightTypes.BDEF4 > 0);
  check('真夹具：morph 类型都在已知集合内',
    doc.morphs.every((m) => PMX_MORPH_TYPES.includes(m.typeName)));

  const usedTextures = new Set(doc.materials.map((m) => m.textureIndex).filter((i) => i >= 0));
  eq('真夹具：材质主贴图引用 15 张', usedTextures.size, 15);
  let existing = 0;
  const missingPaths = [];
  for (const index of usedTextures) {
    const info = resolveTexturePath(dir, doc.textures[index]);
    if (info && fs.existsSync(info.resolved.replace(/\//g, '\\'))) existing++;
    else missingPaths.push(doc.textures[index]);
  }
  eq('真夹具：15 张贴图都能解析到磁盘文件', existing, 15);
  check('真夹具：无缺失贴图路径', missingPaths.length === 0, fmt(missingPaths));

  // 适配器加载 + 直连提交（预算 65535，必须不丢块）
  const adapter = new PmxAdapter({ background: '#0b0f16', projection: 'orthographic', fitFraction: 0.88 });
  await adapter.init({ canvas: createMockCanvas(900, 1200), width: 900, height: 1200, dpr: 1 });
  await adapter.load({
    source: bytes,
    baseDir: dir,
    loadTexture: (info) => (fs.existsSync(info.resolved.replace(/\//g, '\\')) ? FAKE_IMAGE : null),
  });
  eq('真夹具适配器：loaded', adapter.loaded, true);
  eq('真夹具适配器：批次 77', adapter.batches.length, 77);
  eq('真夹具适配器：紧凑顶点 53607', adapter.getInfo().submittedVertices, 53607);
  eq('真夹具适配器：贴图命中 15', adapter.textureStats.loaded, 15);
  eq('真夹具适配器：贴图缺失 0', adapter.textureStats.missing, 0);
  const info = adapter.getInfo();
  check('真夹具适配器：正交自动取景覆盖包围盒', info.camera.orthoScale > 0 && info.bounds.radius > 1,
    fmt({ camera: info.camera, radius: info.bounds.radius }));
  const mock = createMockRenderer();
  const submit = adapter.submitMesh(mock.renderer);
  eq('真夹具：提交未超顶点预算', mock.state.vertices <= 65535, true);
  eq('真夹具：渲染器没有丢块', mock.state.dropped, 0);
  eq('真夹具：没有契约违规', mock.state.violations.join('|'), '');
  eq('真夹具：提交 76 块（1 个 alpha=0 材质跳过）', submit.drawn, 76);
  eq('真夹具：提交三角形 61671', submit.triangles, 61671);
  eq('真夹具：rejected = 0', submit.rejected, 0);
  eq('真夹具：实际顶点数 53319', mock.state.vertices, 53319);
  check('真夹具：NDC 全部有限且不飞出视口',
    mock.state.meshes.every((m) => Array.from(m.positions).every((v) => Number.isFinite(v) && Math.abs(v) <= 1.05)));
  check('真夹具：UV 全部有限', mock.state.meshes.every((m) => Array.from(m.uvs).every(Number.isFinite)));

  const renderAdapter = new PmxAdapter({ background: '#0b0f16', maxTriangles: 2000 });
  await renderAdapter.init({ canvas: createMockCanvas(900, 1200), width: 900, height: 1200, dpr: 1 });
  await renderAdapter.load({ source: bytes, baseDir: dir, loadTexture: () => FAKE_IMAGE });
  renderAdapter.update(16, {});
  renderAdapter.render();
  eq('真夹具 Canvas2D：maxTriangles=2000 生效', renderAdapter.stats.triangles, 2000);
  eq('真夹具 Canvas2D：没有非法坐标', renderAdapter.ctx.bad.length, 0);
  check('真夹具 Canvas2D：填充次数 = 2000', renderAdapter.ctx.counts.fill === 2000);

  // 真夹具缺图：全部回退纯色，仍然完整出图
  const missingAdapter = new PmxAdapter({ background: '#0b0f16' });
  await missingAdapter.init({ canvas: createMockCanvas(900, 1200), width: 900, height: 1200, dpr: 1 });
  await missingAdapter.load({ source: bytes, baseDir: dir, loadTexture: () => null });
  eq('真夹具缺图：missing = 15', missingAdapter.textureStats.missing, 15);
  const missMock = createMockRenderer();
  const missSubmit = missingAdapter.submitMesh(missMock.renderer);
  eq('真夹具缺图：仍然提交 76 块', missSubmit.drawn, 76);
  eq('真夹具缺图：三角形数不变', missSubmit.triangles, 61671);
  eq('真夹具缺图：纯色兜底 = 76', missingAdapter.stats.solidFallbacks, 76);
  eq('真夹具缺图：没有 skippedNoTexture', missSubmit.skippedNoTexture, 0);
}

// ────────────────────────────── main ──────────────────────────────

async function main() {
  const started = Date.now();
  console.log('自研引擎 · PMX（MMD）3D 后端无头测试');
  console.log(`  node ${process.version} · 无浏览器 / 无 jsdom / 无第三方依赖`);
  console.log('  合成夹具：test/pmx.mjs 内的 PmxWriter 程序化生成（不依赖任何第三方 PMX 文件）');
  console.log('  真实夹具：_fixtures/mmd/模型\\人物\\HK416_Upload_0127\\HK416_V081.pmx（只读；不存在则跳过第 6 段）');

  testSyntheticParse();
  testVariants();
  testBadData();
  testTexturePaths();
  await testAdapter();
  await testRealFixture();

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const elapsed = Date.now() - started;
  console.log('\n──────────────────────────────────────────────');
  console.log(`结果：${passed} 通过 / ${failed} 失败（共 ${results.length} 条断言，耗时 ${elapsed} ms）`);
  if (failed === 0) {
    console.log('全绿：PMX 解析（含五种权重/morph/骨骼/贴图）→ 静态网格 → 自动取景 → 画家算法 / submitMesh 链路成立 ✔');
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
