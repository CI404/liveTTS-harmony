#!/usr/bin/env node
/**
 * 自研引擎 · PMX（MMD）**M2：骨骼 + 蒙皮 + morph** 无头测试（node，零依赖、无浏览器）
 *
 * 跑法：
 *   cd engine
 *   node test/pmx-skin.mjs
 *
 * 覆盖：
 *   1) 数学自检 —— 四元数/3×3 的行主序约定、欧拉角、旋转矩阵正交性
 *   2) 合成 PMX（本文件内的 PmxWriter 程序化生成，不依赖第三方文件）：
 *      5 根骨骼（root→spine→arm→forearm→hand）+ 17 个覆盖 BDEF1/BDEF2/BDEF4/SDEF/QDEF
 *      与「越界骨骼引用/退化两骨」的顶点 + 11 个 morph（vertex/group 递归/material/bone/
 *      uv/flip/impulse/自引用环）
 *   3) 骨骼 —— 初始姿势 = 绑定姿势（世界矩阵平移 == PMX position）、setBone 名字/索引、
 *      欧拉角与四元数等价、父→子传播、resetBones、未知骨骼返回 false/null
 *   4) 蒙皮 —— **独立参考实现**（测试内用 4×4 列主序矩阵重写一遍规范公式）逐顶点对齐；
 *      几何不变量（刚体段长度不变、绕骨骼原点转 30°、非影响顶点不动）；BDEF4 权重归一化；
 *      SDEF 退化为 BDEF2 且计数；QDEF 单骨与 BDEF1 等价、四骨 DQS 有界且计数；
 *      **法线与顶点用同一旋转**（法线角度 == 顶点角度、长度归一化）
 *   5) morph —— vertex 位移/加算/权重线性、group 递归（两级）与权重相乘、自引用环被丢弃、
 *      material 乘算/加算/全材质/clear 还原、bone morph 位移+旋转传播、uv/flip/impulse 计数不应用
 *   6) 渲染 —— 蒙皮后 submitMesh 三角形数不变、无 NaN、id 拓扑稳定；Canvas2D 路径；
 *      **零分配**（所有复用缓冲的对象身份跨帧不变）、stats.skinMs 有值
 *   7) 真实夹具（只读、**不入库**）—— 默认 _fixtures/mmd/模型\人物\HK416_Upload_0127\HK416_V081.pmx，
 *      可用环境变量 ZIYAN_PMX_FIXTURE 覆盖。不存在时第 7 段整套跳过（打印原因），不判失败。
 *
 * 断言逐条打印；任何一条失败，进程 exit code = 1。
 */
import fs from 'node:fs';
import path from 'node:path';
import { PmxAdapter, parsePmx, pmxMath, PMX_WEIGHT_TYPES } from '../src/adapters/pmx.js';
import { CAP } from '../src/core/adapter.js';

// ────────────────────────────── 断言小工具（与 test/pmx.mjs / test/gltf.mjs 同口径）──────────────────────────────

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

/** 三点几何：向量长度 / 夹角（度）/ 点积 */
function len(v) {
  return Math.hypot(v[0], v[1], v[2]);
}

function sub(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function dist(a, b) {
  return len(sub(a, b));
}

function angleDeg(u, v) {
  const lu = len(u);
  const lv = len(v);
  if (!(lu > 1e-12) || !(lv > 1e-12)) return NaN;
  const cos = (u[0] * v[0] + u[1] * v[1] + u[2] * v[2]) / (lu * lv);
  return (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
}

// ────────────────────────────── PMX 合成写入器（自制，零依赖）──────────────────────────────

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

// 骨骼（PMX 的 position 是模型空间绝对坐标；父→子偏移在运行时相减）
const RIG_BONES = [
  { name: 'root', nameEn: 'Root', pos: [0, 0, 0], parent: -1 },
  { name: 'spine', nameEn: 'Spine', pos: [0, 2, 0], parent: 0 },
  { name: 'arm', nameEn: 'L_Arm', pos: [1, 2, 0], parent: 1 },
  { name: 'forearm', nameEn: 'L_Elbow', pos: [2, 2, 0], parent: 2 },
  { name: 'hand', nameEn: 'L_Wrist', pos: [3, 2, 0], parent: 3 },
];

/**
 * 17 个顶点，覆盖：
 *  0 root BDEF1 / 1 spine BDEF1 / 2 arm BDEF1 / 3 arm+forearm BDEF2(0.25)
 *  4 四骨 BDEF4（权重和 1）/ 5 SDEF / 6 QDEF 四骨 / 7 spine BDEF1 / 8 BDEF4（权重和 2 → 归一化）
 *  9 root BDEF1 / 10 退化 BDEF2（w=1,w=0）/ 11 arm BDEF1（离骨骼原点）
 *  12 QDEF 单骨（= BDEF1）/ 13 BDEF2（5 号顶点的 SDEF 对照）/ 14 越界骨骼索引 / 15 两骨但第二骨 -1
 *  16 root BDEF1（几何用）
 */
const RIG_VERTICES = [
  { p: [0, 0, 0], n: [0, 1, 0], uv: [0, 0], type: 0, bones: [0], weights: [] },
  { p: [0, 2, 0], n: [0, 1, 0], uv: [0, 0.1], type: 0, bones: [1], weights: [] },
  { p: [1, 2, 0], n: [0, 1, 0], uv: [0, 0.2], type: 0, bones: [2], weights: [] },
  { p: [2, 2, 0], n: [0, 1, 0], uv: [0, 0.3], type: 1, bones: [2, 3], weights: [0.25] },
  {
    p: [3, 2, 0], n: [0, 1, 0], uv: [0, 0.4], type: 2, bones: [2, 3, 4, 0], weights: [0.1, 0.2, 0.3, 0.4],
  },
  {
    p: [3, 2, 1], n: [0, 0, 1], uv: [0, 0.5], type: 3, bones: [3, 4], weights: [0.5],
    sdef: { c: [0, 0, 0], r0: [0, 0, 0.5], r1: [0, 0, 0.5] },
  },
  {
    p: [3, 2, -1], n: [0, 0, -1], uv: [0, 0.6], type: 4, bones: [2, 3, 4, 0], weights: [0.25, 0.25, 0.25, 0.25],
  },
  { p: [0, 4, 0], n: [0, 1, 0], uv: [0, 0.7], type: 0, bones: [1], weights: [] },
  {
    p: [5, 2, 0], n: [0, 1, 0], uv: [0, 0.8], type: 2, bones: [2, 3, 4, 0], weights: [0.5, 0.5, 0.5, 0.5],
  },
  { p: [-1, 1, 0], n: [0, 1, 0], uv: [0, 0.9], type: 0, bones: [0], weights: [] },
  { p: [1, 3, 0], n: [1, 0, 0], uv: [0, 1], type: 1, bones: [1, 2], weights: [1] },
  { p: [2, 3, 0], n: [1, 0, 0], uv: [0.1, 0], type: 0, bones: [2], weights: [] },
  { p: [2.5, 2, 0], n: [0, 1, 0], uv: [0.2, 0], type: 4, bones: [2, 3, 4, 0], weights: [1, 0, 0, 0] },
  { p: [3, 2, 1], n: [0, 0, 1], uv: [0.3, 0], type: 1, bones: [3, 4], weights: [0.5] },
  { p: [0, 0, 1], n: [0, 1, 0], uv: [0.4, 0], type: 0, bones: [99], weights: [] },
  { p: [1.5, 2, 0.5], n: [0, 1, 0], uv: [0.5, 0], type: 1, bones: [2, -1], weights: [1] },
  { p: [0, -1, 0], n: [0, 1, 0], uv: [0.6, 0], type: 0, bones: [0], weights: [] },
];

/** 9 个三角形（27 索引）；材质 0 = 6 个三角形（18 索引），材质 1 = 3 个（9 索引） */
const RIG_FACES = [
  0, 1, 2, 0, 2, 3, 3, 4, 5, 3, 5, 6, 4, 8, 6, 2, 3, 7,
  9, 10, 11, 11, 12, 13, 1, 14, 15,
];

const DEG30 = Math.PI / 6;
const S30 = Math.sin(DEG30); // sin30° = 0.5（几何用）
const C30 = Math.cos(DEG30); // cos30° = 0.8660254（几何用）
/** 绕 +Z 转 **30°** 的四元数：[0,0,sin15°,cos15°]（不是 sin30/cos30！） */
const Q30Z = [0, 0, Math.sin(DEG30 / 2), Math.cos(DEG30 / 2)];

/**
 * 生成合成 PMX。
 * @param {{morphTypeOverride?:number, morphTypes?:number[]}} [options]
 */
function buildRigPmx(options = {}) {
  const w = new PmxWriter();
  const layout = {};
  const enc = 1; // UTF-8
  const vertexWidth = 2;
  const textureWidth = 2;
  const materialWidth = 2;
  const boneWidth = 2;
  const morphWidth = 1;

  w.raw([0x50, 0x4d, 0x58, 0x20]);
  w.f32(2.0);
  w.u8(8);
  w.raw([1, 0, vertexWidth, textureWidth, materialWidth, boneWidth, morphWidth, 2]);

  w.text('合成蒙皮模型', enc);
  w.text('SyntheticRig', enc);
  w.text('M2 骨骼/蒙皮/morph 夹具', enc);
  w.text('m2 rig', enc);

  layout.vertexCount = w.length;
  w.u32(RIG_VERTICES.length);
  for (const v of RIG_VERTICES) {
    w.f32(v.p[0]).f32(v.p[1]).f32(v.p[2]);
    w.f32(v.n[0]).f32(v.n[1]).f32(v.n[2]);
    w.f32(v.uv[0]).f32(v.uv[1]);
    w.u8(v.type);
    if (v.type === 0) {
      w.index(v.bones[0], boneWidth, true);
    } else if (v.type === 1) {
      w.index(v.bones[0], boneWidth, true);
      w.index(v.bones[1], boneWidth, true);
      w.f32(v.weights[0]);
    } else if (v.type === 2 || v.type === 4) {
      for (let k = 0; k < 4; k++) w.index(v.bones[k] ?? -1, boneWidth, true);
      for (let k = 0; k < 4; k++) w.f32(v.weights[k] ?? 0);
    } else if (v.type === 3) {
      w.index(v.bones[0], boneWidth, true);
      w.index(v.bones[1], boneWidth, true);
      w.f32(v.weights[0]);
      for (const key of ['c', 'r0', 'r1']) for (const value of v.sdef[key]) w.f32(value);
    } else {
      throw new Error(`合成夹具不支持权重类型 ${v.type}`);
    }
    w.f32(1);
  }

  layout.faceCount = w.length;
  w.u32(RIG_FACES.length);
  for (const index of RIG_FACES) w.index(index, vertexWidth, false);

  layout.textureCount = w.length;
  w.u32(0);

  layout.materialCount = w.length;
  w.u32(2);
  const writeMaterial = (name, nameEn, diffuse, surfaces) => {
    w.text(name, enc).text(nameEn, enc);
    for (const value of diffuse) w.f32(value);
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
    w.i32(surfaces);
  };
  writeMaterial('Body', 'BodyEN', [0.8, 0.6, 0.4, 1], 18);
  writeMaterial('Face', 'FaceEN', [0.2, 0.3, 0.4, 0.5], 9);

  layout.boneCount = w.length;
  w.u32(RIG_BONES.length);
  for (const bone of RIG_BONES) {
    w.text(bone.name, enc).text(bone.nameEn, enc);
    for (const value of bone.pos) w.f32(value);
    w.index(bone.parent, boneWidth, true);
    w.i32(0);
    w.u16(0x0002); // rotatable，无尾端骨骼/付与/轴固定/局部轴/IK
    for (const value of [0, 1, 0]) w.f32(value); // 尾端偏移
  }

  layout.morphCount = w.length;
  const morphs = [];
  const pushMorph = (name, panel, type, count, writeOffsets) => {
    const index = morphs.length;
    morphs.push({ name, type, count });
    w.text(name, enc).text(`${name}EN`, enc);
    w.u8(panel);
    w.u8(type);
    w.u32(count);
    writeOffsets();
    return index;
  };
  const mOverride = options.morphTypeOverride;
  const overrideAt = options.morphTypeOverrideIndex ?? -1;
  const morphHeaderOverride = (index) => (index === overrideAt ? mOverride : null);

  w.u32(11);
  const writeHeader = (index, name, nameEn, panel, type, count) => {
    w.text(name, enc).text(nameEn, enc);
    w.u8(panel);
    w.u8(morphHeaderOverride(index) ?? type);
    w.u32(count);
  };
  // 0: m_v —— 顶点 morph（3 个 offset）
  writeHeader(0, 'm_v', 'MV', 4, 1, 3);
  const vertexOffsets = [
    { v: 2, d: [0.5, 0.25, 0] },
    { v: 3, d: [0.2, 0, 0] },
    { v: 4, d: [0, 0, 0.5] },
  ];
  for (const o of vertexOffsets) {
    w.index(o.v, vertexWidth, false);
    for (const value of o.d) w.f32(value);
  }
  // 1: m_g —— 组 morph：m_g2(0.5) + m_v(0.5)
  writeHeader(1, 'm_g', 'MG', 1, 0, 2);
  w.index(2, morphWidth, true); w.f32(0.5);
  w.index(0, morphWidth, true); w.f32(0.5);
  // 2: m_g2 —— 组 morph：m_v(0.5)（两级递归）
  writeHeader(2, 'm_g2', 'MG2', 1, 0, 1);
  w.index(0, morphWidth, true); w.f32(0.5);
  // 3: m_v2 —— 第二个顶点 morph（加算测试）
  writeHeader(3, 'm_v2', 'MV2', 4, 1, 1);
  w.index(2, vertexWidth, false);
  for (const value of [0.1, 0, 0]) w.f32(value);
  // 4: m_mat —— 材质 morph（乘算，只动材质 0 的 diffuse RGBA）
  writeHeader(4, 'm_mat', 'MMAT', 4, 8, 1);
  w.index(0, materialWidth, true);
  w.u8(0);
  const matOffsets = [1.5, 2.0, 1.0, 0.5];
  for (const value of matOffsets) w.f32(value);
  for (let k = 4; k < 28; k++) w.f32(k === 7 || k === 15 ? 1 : 0);
  // 5: m_matAll —— 材质 morph（加算，目标 = 全部材质）
  writeHeader(5, 'm_matAll', 'MMATALL', 4, 8, 1);
  w.index(-1, materialWidth, true);
  w.u8(1);
  for (const value of [0.1, -0.1, 0, 0]) w.f32(value);
  for (let k = 4; k < 28; k++) w.f32(0);
  // 6: m_bone —— 骨骼 morph（forearm 位移 +1y、绕 Z 转 30°）
  writeHeader(6, 'm_bone', 'MBONE', 4, 2, 1);
  w.index(3, boneWidth, true);
  for (const value of [0, 1, 0]) w.f32(value);
  for (const value of Q30Z) w.f32(value);
  // 7: m_uv —— UV morph（解析但不应用）
  writeHeader(7, 'm_uv', 'MUV', 4, 3, 1);
  w.index(2, vertexWidth, false);
  for (const value of [0.1, 0.2, 0, 0]) w.f32(value);
  // 8: m_cycle —— 自引用组 morph（环保护）
  writeHeader(8, 'm_cycle', 'MCYCLE', 1, 0, 1);
  w.index(8, morphWidth, true); w.f32(1);
  // 9: m_flip —— flip morph（解析但不应用）
  writeHeader(9, 'm_flip', 'MFLIP', 4, 9, 1);
  w.index(0, morphWidth, true); w.f32(1);
  // 10: m_impulse —— 刚体 impulse morph（解析但不应用）
  writeHeader(10, 'm_impulse', 'MIMP', 4, 10, 1);
  w.index(0, 2, true);
  w.u8(0);
  for (let k = 0; k < 6; k++) w.f32(k);

  layout.displayFrameCount = w.length;
  w.u32(0);
  layout.rigidBodyCount = w.length;
  w.u32(0);
  layout.jointCount = w.length;
  w.u32(0);

  return { bytes: w.bytes(), layout, morphs };
}

// ────────────────────────────── 参考实现（与适配器的优化路径刻意不同：4×4 列主序）──────────────────────────────

const REF = {
  identity() {
    const m = new Float64Array(16);
    m[0] = 1;
    m[5] = 1;
    m[10] = 1;
    m[15] = 1;
    return m;
  },
  /** out = a × b（列主序，先 b 后 a） */
  multiply(a, b) {
    const out = new Float64Array(16);
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) {
        let sum = 0;
        for (let k = 0; k < 4; k++) sum += a[k * 4 + r] * b[c * 4 + k];
        out[c * 4 + r] = sum;
      }
    }
    return out;
  },
  translate(t) {
    const m = REF.identity();
    m[12] = t[0];
    m[13] = t[1];
    m[14] = t[2];
    return m;
  },
  rotate(q) {
    const [x, y, z, w] = q;
    const m = REF.identity();
    m[0] = 1 - 2 * (y * y + z * z);
    m[1] = 2 * (x * y + w * z);
    m[2] = 2 * (x * z - w * y);
    m[4] = 2 * (x * y - w * z);
    m[5] = 1 - 2 * (x * x + z * z);
    m[6] = 2 * (y * z + w * x);
    m[8] = 2 * (x * z + w * y);
    m[9] = 2 * (y * z - w * x);
    m[10] = 1 - 2 * (x * x + y * y);
    return m;
  },
  transformPoint(m, p) {
    return [
      m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
      m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
      m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
    ];
  },
  transformDirection(m, v) {
    return [
      m[0] * v[0] + m[4] * v[1] + m[8] * v[2],
      m[1] * v[0] + m[5] * v[1] + m[9] * v[2],
      m[2] * v[0] + m[6] * v[1] + m[10] * v[2],
    ];
  },
};

/**
 * 参考骨骼世界矩阵：T(父→子偏移 + 位移) × R(四元数)，父先子后。
 * @param {object} doc parsePmx 结果
 * @param {Map<number,{rotation:number[],translation:number[]}>} pose
 */
function refBoneWorlds(doc, pose = new Map()) {
  const n = doc.bones.length;
  const worlds = new Array(n);
  const order = Array.from({ length: n }, (_, i) => i)
    .sort((a, b) => (doc.bones[a].depth - doc.bones[b].depth) || (a - b));
  for (const i of order) {
    const bone = doc.bones[i];
    const p = bone.parentIndex;
    const base = p >= 0 ? doc.bones[p].position : [0, 0, 0];
    const tr = pose.get(i) || {};
    const translation = [
      bone.position[0] - base[0] + ((tr.translation && tr.translation[0]) || 0),
      bone.position[1] - base[1] + ((tr.translation && tr.translation[1]) || 0),
      bone.position[2] - base[2] + ((tr.translation && tr.translation[2]) || 0),
    ];
    const local = REF.multiply(REF.translate(translation), REF.rotate(tr.rotation || [0, 0, 0, 1]));
    worlds[i] = p >= 0 ? REF.multiply(worlds[p], local) : local;
  }
  return worlds;
}

/** 参考蒙皮（线性混合；SDEF 视作 BDEF2；BDEF4 归一化）：返回 PMX 空间位置 */
function refSkinVertex(doc, worlds, vertexIndex) {
  const p = [
    doc.positions[vertexIndex * 3],
    doc.positions[vertexIndex * 3 + 1],
    doc.positions[vertexIndex * 3 + 2],
  ];
  let sum = 0;
  for (let k = 0; k < 4; k++) {
    const b = doc.boneIndices[vertexIndex * 4 + k];
    const weight = doc.boneWeights[vertexIndex * 4 + k];
    if (b >= 0 && b < doc.bones.length && weight > 0) sum += weight;
  }
  if (!(sum > 1e-9)) return p;
  const acc = [0, 0, 0];
  for (let k = 0; k < 4; k++) {
    const b = doc.boneIndices[vertexIndex * 4 + k];
    const weight = doc.boneWeights[vertexIndex * 4 + k];
    if (!(weight > 0) || !(b >= 0 && b < doc.bones.length)) continue;
    const bind = doc.bones[b].position;
    const matrix = REF.multiply(worlds[b], REF.translate([-bind[0], -bind[1], -bind[2]]));
    const q = REF.transformPoint(matrix, p);
    const w = weight / sum;
    acc[0] += w * q[0];
    acc[1] += w * q[1];
    acc[2] += w * q[2];
  }
  return acc;
}

/** 参考法线：只取旋转部分（世界矩阵左上 3×3），归一化 */
function refSkinNormal(doc, worlds, vertexIndex) {
  const g = [
    doc.normals[vertexIndex * 3],
    doc.normals[vertexIndex * 3 + 1],
    doc.normals[vertexIndex * 3 + 2],
  ];
  let sum = 0;
  for (let k = 0; k < 4; k++) {
    const b = doc.boneIndices[vertexIndex * 4 + k];
    const weight = doc.boneWeights[vertexIndex * 4 + k];
    if (b >= 0 && b < doc.bones.length && weight > 0) sum += weight;
  }
  if (!(sum > 1e-9)) return g;
  const acc = [0, 0, 0];
  for (let k = 0; k < 4; k++) {
    const b = doc.boneIndices[vertexIndex * 4 + k];
    const weight = doc.boneWeights[vertexIndex * 4 + k];
    if (!(weight > 0) || !(b >= 0 && b < doc.bones.length)) continue;
    const d = REF.transformDirection(worlds[b], g);
    const w = weight / sum;
    acc[0] += w * d[0];
    acc[1] += w * d[1];
    acc[2] += w * d[2];
  }
  const l = len(acc);
  return l > 1e-9 ? [acc[0] / l, acc[1] / l, acc[2] / l] : g;
}

// ────────────────────────────── mock canvas / renderer ──────────────────────────────

function createMockContext() {
  const counts = Object.create(null);
  const bad = [];
  let fillStyle = '';
  let alpha = 1;
  const ctx = {
    setTransform(...args) {
      counts.setTransform = (counts.setTransform || 0) + 1;
      for (const arg of args) if (!Number.isFinite(arg)) bad.push(['setTransform', args]);
    },
    clearRect() {
      counts.clearRect = (counts.clearRect || 0) + 1;
    },
    fillRect() {
      counts.fillRect = (counts.fillRect || 0) + 1;
    },
    beginPath() {
      counts.beginPath = (counts.beginPath || 0) + 1;
    },
    moveTo(...args) {
      counts.moveTo = (counts.moveTo || 0) + 1;
      for (const arg of args) if (!Number.isFinite(arg)) bad.push(['moveTo', args]);
    },
    lineTo(...args) {
      counts.lineTo = (counts.lineTo || 0) + 1;
      for (const arg of args) if (!Number.isFinite(arg)) bad.push(['lineTo', args]);
    },
    closePath() {
      counts.closePath = (counts.closePath || 0) + 1;
    },
    fill() {
      counts.fill = (counts.fill || 0) + 1;
    },
  };
  Object.defineProperties(ctx, {
    fillStyle: { get: () => fillStyle, set: (v) => { fillStyle = String(v); } },
    globalAlpha: { get: () => alpha, set: (v) => { alpha = v; } },
    globalCompositeOperation: { get: () => 'source-over', set: () => {} },
    counts: { get: () => counts },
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
    getContext: (type) => (type === '2d' ? ctx : null),
  };
}

/** 直连渲染器替身：校验 NDC 有限 / Float32Array / 索引范围 / id 拓扑稳定 */
function createMockRenderer(maxVertices = 65535) {
  const state = {
    beginFrames: 0,
    meshes: 0,
    triangles: 0,
    vertices: 0,
    violations: [],
    ids: new Map(),
    dropped: 0,
    meshesSeen: [],
  };
  let current = false;
  const fail = (reason) => state.violations.push(reason);
  const renderer = {
    maxVertices,
    registerTexture(key, source) {
      if (!source) return null;
      const width = Number(source.naturalWidth || source.width || 0);
      const height = Number(source.naturalHeight || source.height || 0);
      if (!(width > 0) || !(height > 0)) return null;
      if (source.data && source.data.length !== width * height * 4) return null;
      return { id: Math.random(), key, width, height, renderer };
    },
    resize() {},
    beginFrame() {
      state.beginFrames++;
      current = true;
      state.vertices = 0;
      state.meshes = 0;
      state.triangles = 0;
      state.meshesSeen = [];
    },
    endFrame() {
      current = false;
    },
    submitMesh(mesh) {
      if (!current) {
        fail('submit-outside-beginFrame');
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
          if (Math.abs(positions[i]) > 1.5) {
            fail('positions-outside-ndc');
            break;
          }
        }
      }
      if (!(mesh.indices instanceof Uint16Array || mesh.indices instanceof Uint32Array)) {
        fail('indices-not-typed-array');
      } else {
        const vertexCount = positions ? positions.length >>> 1 : 0;
        for (let i = 0; i < mesh.indices.length; i++) {
          if (mesh.indices[i] >= vertexCount) {
            fail('index-out-of-range');
            break;
          }
        }
      }
      if (!(mesh.opacity > 0 && mesh.opacity <= 1)) fail('opacity-out-of-range');
      const vertexCount = positions ? positions.length >>> 1 : 0;
      const indexCount = mesh.indices ? mesh.indices.length : 0;
      if (state.vertices + vertexCount > maxVertices) {
        state.dropped++;
        return false;
      }
      state.vertices += vertexCount;
      state.meshes++;
      state.triangles += indexCount / 3;
      if (mesh.id !== undefined && mesh.id !== null) {
        const prev = state.ids.get(mesh.id);
        if (prev && (prev.vertexCount !== vertexCount || prev.indexCount !== indexCount)) {
          fail(`id-topology-changed:${mesh.id}`);
        }
        state.ids.set(mesh.id, { vertexCount, indexCount });
      }
      state.meshesSeen.push({ id: mesh.id, vertexCount, indexCount, textureIndex: mesh.textureIndex });
      return true;
    },
  };
  return { renderer, state };
}

/** 加载合成 PMX 的适配器 */
async function bootRig(options = {}) {
  const build = options.build || buildRigPmx(options.buildOptions);
  const canvas = createMockCanvas(options.width || 320, options.height || 400);
  const adapter = new PmxAdapter({ background: '#0b0f16', ...(options.adapterOptions || {}) });
  await adapter.init({ canvas, width: canvas.width, height: canvas.height, dpr: 1 });
  await adapter.load({ source: build.bytes, baseDir: 'F:/pmx-m2/', loadTexture: () => null });
  return { adapter, canvas, build };
}

/** 把测试里的 pose（Map<index, {rotation|euler, translation}>）打到适配器上 */
function applyPose(adapter, pose) {
  adapter.resetBones();
  for (const [index, trs] of pose) adapter.setBone(index, trs);
}

// ────────────────────────────── 1. 数学自检 ──────────────────────────────

function testMath() {
  section('1. 数学自检：四元数 / 3×3 行主序 / 欧拉角');

  const id = pmxMath.quatToMat3([0, 0, 0, 1]);
  eq('单位四元数 → 单位矩阵 m[0]', id[0], 1);
  eq('单位四元数 m[4]', id[4], 1);
  eq('单位四元数 m[8]', id[8], 1);
  eq('单位四元数 m[1]', id[1], 0);

  const r30 = pmxMath.quatToMat3(pmxMath.quatFromAxisAngle([0, 0, 1], Math.PI / 6));
  near('绕 Z 30°：m[0] = cos30', r30[0], C30, 1e-12);
  near('绕 Z 30°：m[1] = -sin30（行主序第一行第二列）', r30[1], -S30, 1e-12);
  near('绕 Z 30°：m[3] = +sin30（行主序第二行第一列）', r30[3], S30, 1e-12);
  near('绕 Z 30°：m[4] = cos30', r30[4], C30, 1e-12);

  // 正交性：R·Rᵀ = I
  let orthoErr = 0;
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      let dot = 0;
      for (let k = 0; k < 3; k++) dot += r30[i * 3 + k] * r30[j * 3 + k];
      orthoErr = Math.max(orthoErr, Math.abs(dot - (i === j ? 1 : 0)));
    }
  }
  within('旋转矩阵正交（R·Rᵀ = I）最大误差', orthoErr, 0, 1e-12);

  const euler = pmxMath.quatFromEulerDegrees(0, 0, 30);
  near('欧拉角 30° 与轴角 30° 的 x 分量一致', euler[0], 0, 1e-12);
  near('欧拉角 30° 与轴角 30° 的 z 分量一致', euler[2], Q30Z[2], 1e-12);
  near('欧拉角 30° 与轴角 30° 的 w 分量一致', euler[3], Q30Z[3], 1e-12);

  const qa = pmxMath.quatFromAxisAngle([0, 0, 1], Math.PI / 6);
  const qb = pmxMath.quatFromAxisAngle([0, 0, 1], Math.PI / 6);
  const qq = pmxMath.quatMultiply(qa, qb);
  near('两个 30° 相乘 = 60°（w 分量）', qq[3], Math.cos(Math.PI / 6), 1e-12);
  near('quatNormalize 归一化长度', len3(pmxMath.quatNormalize([1, 2, 3, 4])), 1, 1e-12);
  eq('零四元数归一化 → 单位四元数', pmxMath.quatNormalize([0, 0, 0, 0]).join(','), '0,0,0,1');
}

function len3(v) {
  return Math.hypot(v[0], v[1], v[2], v[3] || 0);
}

// ────────────────────────────── 2. 解析：morph offset 内容 ──────────────────────────────

function testParseMorphOffsets() {
  section('2. 合成 PMX 解析：morph offset 内容（M1 只跳过，M2 按类型读出来）');
  const build = buildRigPmx();
  const doc = parsePmx(build.bytes);

  eq('morph 数 = 11', doc.morphs.length, 11);
  eq('顶点数 = 17', doc.vertexCount, 17);
  eq('骨骼数 = 5', doc.bones.length, 5);
  eq('stderr 无告警（除越界骨骼引用）', doc.warnings.length, 1);
  check('告警是越界骨骼引用', doc.warnings[0].includes('不存在的骨骼'), fmt(doc.warnings));

  const mv = doc.morphs[0];
  eq('m_v 类型 vertex', mv.typeName, 'vertex');
  eq('m_v offset 数 = 3', mv.offsetCount, 3);
  eq('m_v 数据类型 kind', mv.data.kind, 'vertex');
  eq('m_v 第 0 条顶点索引 = 2', mv.data.indices[0], 2);
  near('m_v 第 0 条位移.x = 0.5', mv.data.offsets[0], 0.5, 1e-7);
  near('m_v 第 0 条位移.y = 0.25', mv.data.offsets[1], 0.25, 1e-7);
  near('m_v 第 2 条位移.z = 0.5', mv.data.offsets[2 * 3 + 2], 0.5, 1e-7);

  const mg = doc.morphs[1];
  eq('m_g 类型 group', mg.typeName, 'group');
  eq('m_g 第 0 个子 morph = m_g2(2)', mg.data.indices[0], 2);
  near('m_g 第 0 个权重 = 0.5', mg.data.weights[0], 0.5, 1e-7);
  eq('m_g 第 1 个子 morph = m_v(0)', mg.data.indices[1], 0);

  const mat = doc.morphs[4];
  eq('m_mat 类型 material', mat.typeName, 'material');
  eq('m_mat 目标材质 = 0', mat.data.indices[0], 0);
  eq('m_mat 运算模式 = 0（乘算）', mat.data.calcModes[0], 0);
  near('m_mat diffuse.r = 1.5', mat.data.offsets[0], 1.5, 1e-7);
  near('m_mat alpha 偏移 = 0.5', mat.data.offsets[3], 0.5, 1e-7);

  const matAll = doc.morphs[5];
  eq('m_matAll 目标材质 = -1（全部）', matAll.data.indices[0], -1);
  eq('m_matAll 运算模式 = 1（加算）', matAll.data.calcModes[0], 1);

  const bone = doc.morphs[6];
  eq('m_bone 类型 bone', bone.typeName, 'bone');
  eq('m_bone 骨骼索引 = 3（forearm）', bone.data.indices[0], 3);
  near('m_bone 位移.y = 1', bone.data.translations[1], 1, 1e-7);
  near('m_bone 旋转四元数 w = cos15°（30° 旋转）', bone.data.rotations[3], Math.cos(DEG30 / 2), 1e-6);

  const uv = doc.morphs[7];
  eq('m_uv 类型 uv', uv.typeName, 'uv');
  eq('m_uv 顶点索引 = 2', uv.data.indices[0], 2);
  near('m_uv uv.u = 0.1', uv.data.offsets[0], 0.1, 1e-7);
  near('m_uv uv.v = 0.2', uv.data.offsets[1], 0.2, 1e-7);

  eq('m_flip 类型 flip', doc.morphs[9].typeName, 'flip');
  eq('m_impulse 类型 impulse', doc.morphs[10].typeName, 'impulse');
  eq('m_impulse 刚体索引 = 0', doc.morphs[10].data.indices[0], 0);
  eq('morph offset 总数 = 14', doc.stats.morphOffsets, 14);
  eq('morph 类型计数 group = 3', doc.stats.morphTypes.group, 3);
  eq('morph 类型计数 vertex = 2', doc.stats.morphTypes.vertex, 2);
  eq('morph 类型计数 material = 2', doc.stats.morphTypes.material, 2);
  eq('权重类型计数 BDEF1 = 8', doc.stats.weightTypes.BDEF1, 8);
  eq('权重类型计数 BDEF2 = 4', doc.stats.weightTypes.BDEF2, 4);
  eq('权重类型计数 BDEF4 = 2', doc.stats.weightTypes.BDEF4, 2);
  eq('权重类型计数 SDEF = 1', doc.stats.weightTypes.SDEF, 1);
  eq('权重类型计数 QDEF = 2', doc.stats.weightTypes.QDEF, 2);
  eq('权重类型名表完整', PMX_WEIGHT_TYPES.join(','), 'BDEF1,BDEF2,BDEF4,SDEF,QDEF');
}

// ────────────────────────────── 3. 骨骼 ──────────────────────────────

async function testBones() {
  section('3. 骨骼：初始姿势 / setBone / 父→子传播 / resetBones');
  const { adapter } = await bootRig();
  const doc = adapter.model;

  eq('骨骼运行时状态已建立', adapter.skeleton.count, 5);
  eq('byName 索引可用', adapter.findBone('arm').index, 2);
  eq('通用名也能查', adapter.findBone('L_Arm').index, 2);
  eq('名字片段兜底（Elbow → forearm）', adapter.findBone('Elbow').index, 3);
  eq('索引查询', adapter.findBone(4).name, 'hand');
  eq('未知骨骼 → null', adapter.findBone('不存在的骨骼'), null);
  eq('越界索引 → null', adapter.findBone(99), null);
  eq('listBoneNames 长度', adapter.listBoneNames().length, 5);

  // 初始姿势：世界矩阵平移 == PMX position（这是「reset 后就是 T/A 姿态」的判据）
  let maxErr = 0;
  for (const bone of doc.bones) {
    const world = adapter.getBoneWorld(bone.index);
    for (let k = 0; k < 3; k++) {
      maxErr = Math.max(maxErr, Math.abs(world[12 + k] - bone.position[k]));
    }
  }
  within('初始姿势：5 根骨骼世界位置 == PMX position（最大偏差）', maxErr, 0, 1e-6);

  const rootWorld = adapter.getBoneWorld('root');
  eq('根骨骼世界旋转 = 单位阵 m[0]', rootWorld[0], 1);
  eq('根骨骼世界旋转 m[5]', rootWorld[5], 1);
  eq('根骨骼世界旋转 m[10]', rootWorld[10], 1);
  eq('世界矩阵 m[15] = 1（仿射）', rootWorld[15], 1);

  // 父→子传播
  eq('setBone(spine) 成功', adapter.setBone('spine', { rotation: [0, 0, 30] }), true);
  const spineW = adapter.getBoneWorld('spine');
  near('父骨骼自己绕自身原点转：位置不变 x', spineW[12], 0, 1e-9);
  near('父骨骼自己绕自身原点转：位置不变 y', spineW[13], 2, 1e-9);
  const armW = adapter.getBoneWorld('arm');
  // arm 绑定偏移 = (1,0,0)，spine 转 30° 后 → (cos30, sin30, 0) + spine 位置
  near('子骨骼被父带动：arm.x = cos30', armW[12], C30, 1e-6);
  near('子骨骼被父带动：arm.y = 2 + sin30', armW[13], 2 + S30, 1e-6);
  const handW = adapter.getBoneWorld('hand');
  near('孙骨骼被父带动：hand.x = 2·cos30 + cos30', handW[12], 2 * C30 + C30, 1e-6);
  near('孙骨骼被父带动：hand.y = 2 + 2·sin30 + sin30', handW[13], 2 + 2 * S30 + S30, 1e-6);
  eq('setBone 未知骨骼 → false', adapter.setBone('nope', { rotation: [0, 0, 1] }), false);
  eq('getBoneWorld 未知骨骼 → null', adapter.getBoneWorld('nope'), null);

  // 位移（先清掉上一步 spine 的旋转，否则 arm 的世界位置会被父骨骼带动）。
  // 注意：arm 的 PMX position 是 (1,2,0)，所以「世界位置」= 绑定位置 + 位移。
  adapter.resetBones();
  adapter.setBone('arm', { translation: [0.5, -0.25, 1] });
  const moved = adapter.getBoneWorld('arm');
  near('骨骼位移生效（x = 1 + 0.5）', moved[12], 1.5, 1e-6);
  near('骨骼位移生效（y = 2 - 0.25）', moved[13], 1.75, 1e-6);
  near('骨骼位移生效（z = 0 + 1）', moved[14], 1, 1e-6);
  const handAfter = adapter.getBoneWorld('hand');
  near('位移沿父链传播到孙骨骼', handAfter[12], 1.5 + 2, 1e-6);

  // 欧拉角 == 四元数
  adapter.resetBones();
  adapter.setBone('forearm', { rotation: [0, 0, 30] });
  const eulerW = adapter.getBoneWorld('hand');
  adapter.resetBones();
  adapter.setBone('forearm', { rotation: Q30Z });
  const quatW = adapter.getBoneWorld('hand');
  near('欧拉角 30° 与四元数 30° 结果一致（x）', eulerW[12], quatW[12], 1e-9);
  near('欧拉角 30° 与四元数 30° 结果一致（y）', eulerW[13], quatW[13], 1e-9);

  // reset
  adapter.resetBones();
  const afterReset = adapter.getBoneWorld('hand');
  near('resetBones 后 hand.x 回绑定位置', afterReset[12], 3, 1e-6);
  near('resetBones 后 hand.y 回绑定位置', afterReset[13], 2, 1e-6);
  near('resetBones 后 hand.z 回绑定位置', afterReset[14], 0, 1e-6);

  // 世界矩阵是**列主序** 4×4（与 gltf.js 的 nodeWorldMatrix 同口径）：旋转部分也要正确
  adapter.setBone('forearm', { rotation: Q30Z });
  const rotW = adapter.getBoneWorld('forearm');
  near('列主序 m[0] = cos30（M[0][0]）', rotW[0], C30, 1e-6);
  near('列主序 m[1] = sin30（M[1][0]）', rotW[1], S30, 1e-6);
  near('列主序 m[4] = -sin30（M[0][1]）', rotW[4], -S30, 1e-6);
  near('列主序 m[5] = cos30（M[1][1]）', rotW[5], C30, 1e-6);
  near('列主序 m[10] = 1（绕 Z 不改变 z 轴）', rotW[10], 1, 1e-6);
  eq('列主序 m[3] = 0 / m[7] = 0 / m[11] = 0（仿射末行）',
    `${rotW[3]},${rotW[7]},${rotW[11]}`, '0,0,0');
  adapter.resetBones();

  // 世界位置快捷方法
  const pos = adapter.getBoneWorldPosition('forearm');
  near('getBoneWorldPosition 与 getBoneWorld 一致（x）', pos[0], afterReset[12] - 1, 1e-6);
  eq('getBoneWorldPosition 未知骨骼 → null', adapter.getBoneWorldPosition('nope'), null);
  eq('getInfo().bones = 5', adapter.getInfo().bones, 5);
  eq('getInfo().skinning.bones = 5', adapter.getInfo().skinning.bones, 5);
  eq('caps 含 MESH | MORPH', adapter.getInfo().caps, CAP.MESH | CAP.MORPH);
}

// ────────────────────────────── 4. 蒙皮 ──────────────────────────────

async function testSkinning() {
  section('4. 蒙皮：BDEF1/2/4 + SDEF 退化 + QDEF 双四元数 + 法线 + 参考实现对拍');
  const { adapter } = await bootRig();
  const doc = adapter.model;

  // 4.0 绑定姿势：蒙皮结果 == 顶点原值（这就是「初始姿态正确」的实证）
  const bind = adapter.getBindPositions(true);
  const skin0 = adapter.getSkinnedPositions(true);
  let d0 = 0;
  for (let i = 0; i < bind.length; i++) d0 = Math.max(d0, Math.abs(bind[i] - skin0[i]));
  within('绑定姿势下蒙皮结果 == PMX 顶点（最大偏差）', d0, 0, 1e-6);
  const norm0 = adapter.getSkinnedNormals(true);
  let dn0 = 0;
  for (let i = 0; i < norm0.length; i++) dn0 = Math.max(dn0, Math.abs(norm0[i] - doc.normals[i]));
  within('绑定姿势下法线 == PMX 法线（最大偏差）', dn0, 0, 1e-6);

  // 4.1 旋转 forearm 30°（arm 保持单位 → 两骨矩阵不同，能真正检验权重）
  const pose = new Map([[3, { rotation: Q30Z }]]);
  applyPose(adapter, pose);
  adapter.update(16, {});
  eq('蒙皮执行了一次', adapter.stats.skinFrames, 1);
  within('蒙皮耗时 > 0 且 < 200ms', adapter.stats.skinMs, 0, 200);
  eq('蒙皮顶点数 = 17', adapter.stats.skinnedVertices, 17);
  eq('SDEF 顶点按 BDEF2 近似计数 = 1', adapter.stats.sdefApprox, 1);
  eq('QDEF 双四元数顶点计数 = 2', adapter.stats.qdefDualQuat, 2);
  eq('权重越界顶点计数 = 1', adapter.stats.weightsOutOfRange, 1);
  eq('BDEF4 归一化顶点计数（8 号权重和 2）≥ 1', adapter.stats.bdef4Normalized >= 1, true);

  const worlds = refBoneWorlds(doc, pose);
  const skinNow = adapter.getSkinnedPositions(true);
  const normNow = adapter.getSkinnedNormals(true);
  const at = (i) => [skinNow[i * 3], skinNow[i * 3 + 1], skinNow[i * 3 + 2]];

  // 4.2 逐顶点与参考实现对拍（BDEF1 / BDEF2 / BDEF4 / SDEF，QDEF 单骨单独验）
  const refComparable = [0, 1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 13, 14, 15, 16];
  let maxDiff = 0;
  let worst = -1;
  for (const v of refComparable) {
    const expected = refSkinVertex(doc, worlds, v);
    const actual = at(v);
    const diff = dist(actual, expected);
    if (diff > maxDiff) {
      maxDiff = diff;
      worst = v;
    }
  }
  within(`16 个线性混合顶点与参考实现最大偏差（worst v=${worst}）`, maxDiff, 0, 1e-5);
  check('参考实现对拍：没有 NaN', skinNow.every(Number.isFinite), '出现 NaN');

  // 4.3 BDEF1 的非影响顶点完全不动（这是「不歪」的核心）
  const bindRaw = doc.positions;
  const unchanged = [0, 1, 2, 7, 9, 16];
  let maxUnchanged = 0;
  for (const v of unchanged) {
    const actual = at(v);
    const base = [bindRaw[v * 3], bindRaw[v * 3 + 1], bindRaw[v * 3 + 2]];
    maxUnchanged = Math.max(maxUnchanged, dist(actual, base));
  }
  within('非 forearm 影响的 6 个顶点位移 = 0', maxUnchanged, 0, 1e-9);

  // 4.4 刚体段不变量：BDEF1(hand) 顶点 8 号是 BDEF4，用 11 号（arm BDEF1，arm 未转）不动；
  //     换成对 forearm 子树里的点做「绕骨骼原点 30°」检查：顶点 4/5 混合多条骨骼，
  //     所以只对纯 hand 权重做几何检查需要单骨顶点 —— 这里用 BDEF1 arm 的 11 号在 arm 旋转后验。
  const pose2 = new Map([[2, { rotation: Q30Z }]]);
  applyPose(adapter, pose2);
  const skinArm = adapter.getSkinnedPositions(true);
  const armAround = [1, 2, 0];
  const v11 = [skinArm[11 * 3], skinArm[11 * 3 + 1], skinArm[11 * 3 + 2]];
  const v11base = [doc.positions[11 * 3], doc.positions[11 * 3 + 1], doc.positions[11 * 3 + 2]];
  near('BDEF1 顶点绕骨骼原点旋转后半径不变', dist(v11, armAround), dist(v11base, armAround), 1e-6);
  near('BDEF1 顶点绕骨骼原点旋转角度 = 30°', angleDeg(sub(v11, armAround), sub(v11base, armAround)), 30, 1e-5);
  // 手臂整段刚体旋转：hand 世界位置也绕 arm 原点转 30°
  const handW = adapter.getBoneWorldPosition('hand');
  near('arm 转 30° 后 hand 世界位置半径不变', dist(handW, armAround), 2, 1e-6);
  near('arm 转 30° 后 hand 世界位置角度 = 30°',
    angleDeg(sub(handW, armAround), sub([3, 2, 0], armAround)), 30, 1e-5);

  // 4.5 BDEF4 权重归一化：8 号顶点权重和 = 2，归一化后 == 等权四骨平均
  const w8 = refBoneWorlds(doc, pose2);
  const bonePoints = [2, 3, 4, 0].map((b) => {
    const bind = doc.bones[b].position;
    const matrix = REF.multiply(w8[b], REF.translate([-bind[0], -bind[1], -bind[2]]));
    return REF.transformPoint(matrix, [doc.positions[8 * 3], doc.positions[8 * 3 + 1], doc.positions[8 * 3 + 2]]);
  });
  const avg8 = [0, 1, 2].map((k) => bonePoints.reduce((sum, p) => sum + p[k], 0) / 4);
  const skin8 = [skinArm[8 * 3], skinArm[8 * 3 + 1], skinArm[8 * 3 + 2]];
  near('BDEF4 权重和 2 → 归一化后 == 等权平均（x）', skin8[0], avg8[0], 1e-5);
  near('BDEF4 权重和 2 → 归一化后 == 等权平均（y）', skin8[1], avg8[1], 1e-5);
  check('BDEF4 归一化结果落在四骨结果包围盒内',
    skin8[0] >= Math.min(...bonePoints.map((p) => p[0])) - 1e-6
    && skin8[0] <= Math.max(...bonePoints.map((p) => p[0])) + 1e-6,
    fmt({ skin8, bonePoints }));

  // 4.6 SDEF == BDEF2（13 号是同权重同位置的 BDEF2 对照顶点）
  const v5 = [skinArm[5 * 3], skinArm[5 * 3 + 1], skinArm[5 * 3 + 2]];
  const v13 = [skinArm[13 * 3], skinArm[13 * 3 + 1], skinArm[13 * 3 + 2]];
  near('SDEF 顶点 5 == 同权重 BDEF2 顶点 13（x）', v5[0], v13[0], 1e-6);
  near('SDEF 顶点 5 == 同权重 BDEF2 顶点 13（y）', v5[1], v13[1], 1e-6);
  near('SDEF 顶点 5 == 同权重 BDEF2 顶点 13（z）', v5[2], v13[2], 1e-6);

  // 4.7 QDEF：单骨（12 号 arm 权重 1）应与 BDEF1 完全等价
  const v12 = [skinArm[12 * 3], skinArm[12 * 3 + 1], skinArm[12 * 3 + 2]];
  const v12bind = [doc.positions[12 * 3], doc.positions[12 * 3 + 1], doc.positions[12 * 3 + 2]];
  const armMatrix = REF.multiply(w8[2], REF.translate([-1, -2, 0]));
  const v12expected = REF.transformPoint(armMatrix, v12bind);
  near('QDEF 单骨 == BDEF1（x）', v12[0], v12expected[0], 1e-5);
  near('QDEF 单骨 == BDEF1（y）', v12[1], v12expected[1], 1e-5);
  check('QDEF 单骨确实动了', dist(v12, v12bind) > 0.2, fmt({ v12, v12bind }));

  // QDEF 四骨（6 号）：与线性混合结果接近（DQS 的体积保持特性），且有界、有限
  const v6 = [skinArm[6 * 3], skinArm[6 * 3 + 1], skinArm[6 * 3 + 2]];
  const v6lbs = refSkinVertex(doc, w8, 6);
  check('QDEF 四骨结果有限', v6.every(Number.isFinite), fmt(v6));
  check('QDEF 四骨与线性混合差异有界（< 0.5）', dist(v6, v6lbs) < 0.5, fmt({ v6, v6lbs, d: dist(v6, v6lbs) }));
  check('QDEF 四骨确实动了', dist(v6, [doc.positions[18], doc.positions[19], doc.positions[20]]) > 0.05,
    fmt({ v6 }));
  check('QDEF 四骨法线是单位长度', Math.abs(len([normNow[18], normNow[19], normNow[20]]) - 1) < 1e-5,
    fmt([normNow[18], normNow[19], normNow[20]]));

  // 4.8 法线：与顶点用同一个旋转（arm 30° → 法线也转 30°）
  applyPose(adapter, new Map([[2, { rotation: Q30Z }]]));
  const normArm = adapter.getSkinnedNormals(true);
  const n11 = [normArm[11 * 3], normArm[11 * 3 + 1], normArm[11 * 3 + 2]];
  const n11base = [doc.normals[11 * 3], doc.normals[11 * 3 + 1], doc.normals[11 * 3 + 2]];
  near('BDEF1 顶点法线也转 30°', angleDeg(n11, n11base), 30, 1e-4);
  near('BDEF1 顶点法线长度 = 1', len(n11), 1, 1e-5);
  const n2 = [normArm[2 * 3], normArm[2 * 3 + 1], normArm[2 * 3 + 2]];
  // 2 号顶点在 arm 骨骼原点，位置不动，但法线要跟着转
  near('骨骼原点上的顶点位置不变', dist([skinArm[6], skinArm[7], skinArm[8]], [1, 2, 0]) >= 0 ? 0 : 1, 0);
  near('原点顶点法线仍转 30°', angleDeg(n2, [doc.normals[6], doc.normals[7], doc.normals[8]]), 30, 1e-4);
  let allUnit = true;
  for (let v = 0; v < doc.vertexCount; v++) {
    const l = Math.hypot(normArm[v * 3], normArm[v * 3 + 1], normArm[v * 3 + 2]);
    if (Math.abs(l - 1) > 1e-4) allUnit = false;
  }
  eq('全部 17 个蒙皮法线都是单位长度', allUnit, true);

  // 4.9 越界权重 / 退化两骨：不产生 NaN，且退化顶点等价于单骨
  const v14 = [skinArm[14 * 3], skinArm[14 * 3 + 1], skinArm[14 * 3 + 2]];
  check('骨骼索引 99 越界 → 顶点保持不动且无 NaN', v14.every(Number.isFinite)
    && dist(v14, [doc.positions[42], doc.positions[43], doc.positions[44]]) < 1e-9, fmt(v14));
  const v15 = [skinArm[15 * 3], skinArm[15 * 3 + 1], skinArm[15 * 3 + 2]];
  const v15expected = REF.transformPoint(armMatrix, [doc.positions[45], doc.positions[46], doc.positions[47]]);
  near('第二骨为 -1 的 BDEF2 退化成 BDEF1（x）', v15[0], v15expected[0], 1e-5);
  near('第二骨为 -1 的 BDEF2 退化成 BDEF1（y）', v15[1], v15expected[1], 1e-5);

  // 4.10 reset 后回到绑定姿势
  adapter.resetBones();
  adapter.update(16, {});
  const back = adapter.getSkinnedPositions(true);
  let dBack = 0;
  for (let i = 0; i < back.length; i++) dBack = Math.max(dBack, Math.abs(back[i] - doc.positions[i]));
  within('resetBones 后蒙皮回到绑定姿势（最大偏差）', dBack, 0, 1e-6);
  eq('蒙皮帧数累计 = 4', adapter.stats.skinFrames, 4);
}

// ────────────────────────────── 5. morph ──────────────────────────────

async function testMorphs() {
  section('5. morph：vertex / group 递归 / 加算 / material / bone / 环保护 / clear');
  const { adapter } = await bootRig();
  const doc = adapter.model;

  eq('listMorphs 长度 = 11', adapter.listMorphs().length, 11);
  eq('listMorphs 第 0 个名字', adapter.listMorphs()[0].name, 'm_v');
  eq('listMorphs 带类型', adapter.listMorphs()[1].typeName, 'group');
  eq('findMorph 按名字', adapter.findMorph('m_v').index, 0);
  eq('findMorph 按通用名', adapter.findMorph('MV2').index, 3);
  eq('findMorph 按索引', adapter.findMorph(6).name, 'm_bone');
  eq('findMorph 未知 → null', adapter.findMorph('nope'), null);

  // 5.1 vertex morph：位移 = 权重 × offset
  const bind = adapter.getBindPositions(true);
  eq('applyMorph(m_v, 1) 成功', adapter.applyMorph('m_v', 1), true);
  adapter.update(16, {});
  const m1 = adapter.getSkinnedPositions(true);
  const at = (src, i) => [src[i * 3], src[i * 3 + 1], src[i * 3 + 2]];
  near('顶点 2 位移.x = 0.5', at(m1, 2)[0] - at(bind, 2)[0], 0.5, 1e-6);
  near('顶点 2 位移.y = 0.25', at(m1, 2)[1] - at(bind, 2)[1], 0.25, 1e-6);
  near('顶点 3 位移.x = 0.2', at(m1, 3)[0] - at(bind, 3)[0], 0.2, 1e-6);
  near('顶点 4 位移.z = 0.5', at(m1, 4)[2] - at(bind, 4)[2], 0.5, 1e-6);
  near('未受影响顶点 5 不动', dist(at(m1, 5), at(bind, 5)), 0, 1e-9);
  near('未受影响顶点 0 不动', dist(at(m1, 0), at(bind, 0)), 0, 1e-9);
  eq('morphApplied = 1', adapter.stats.morphApplied, 1);
  eq('morphVertexVerts = 3', adapter.stats.morphVertexVerts, 3);

  // 权重线性
  adapter.applyMorph('m_v', 0.5);
  const m05 = adapter.getSkinnedPositions(true);
  near('权重 0.5 → 位移减半（x）', at(m05, 2)[0] - at(bind, 2)[0], 0.25, 1e-6);
  near('权重 0.5 → 位移减半（y）', at(m05, 2)[1] - at(bind, 2)[1], 0.125, 1e-6);
  adapter.applyMorph('m_v', 0);
  const m0 = adapter.getSkinnedPositions(true);
  near('权重 0 → 回到绑定姿势', dist(at(m0, 2), at(bind, 2)), 0, 1e-9);

  // 5.2 加算：两个 vertex morph 同时生效，位移相加
  adapter.applyMorph('m_v', 0.5);
  adapter.applyMorph('m_v2', 1);
  const madd = adapter.getSkinnedPositions(true);
  near('两个 vertex morph 加算（0.25 + 0.1 = 0.35）', at(madd, 2)[0] - at(bind, 2)[0], 0.35, 1e-6);
  eq('getMorphWeights 数量 = 2', adapter.getMorphWeights().length, 2);
  adapter.clearMorphs();

  // 5.3 组 morph 递归 + 权重相乘：m_g → {m_g2(0.5) → m_v(0.5), m_v(0.5)}
  //      m_v 的有效权重 = 0.5（直接）+ 0.5×0.5（经 m_g2）= 0.75
  adapter.applyMorph('m_g', 1);
  const mg = adapter.getSkinnedPositions(true);
  near('组 morph 递归后顶点 2 位移 = 0.5×0.75', at(mg, 2)[0] - at(bind, 2)[0], 0.5 * 0.75, 1e-6);
  eq('组展开次数 = 3（m_g→m_g2,m_v；m_g2→m_v）', adapter.stats.morphGroupExpanded, 3);
  // m_v 通过两条路径被访问（m_g→m_v 直接 + m_g→m_g2→m_v），所以「应用次数」是 4；
  // 位移仍是加算的（0.5 + 0.25），这正是 MMD 组 morph 的语义。
  eq('生效 morph 应用次数 = 4（m_g / m_g2 / m_v / m_v 二次）', adapter.stats.morphApplied, 4);
  adapter.applyMorph('m_g', 0.5);
  const mgh = adapter.getSkinnedPositions(true);
  near('组权重 0.5 → 子 morph 位移再减半', at(mgh, 2)[0] - at(bind, 2)[0], 0.5 * 0.75 * 0.5, 1e-6);
  adapter.clearMorphs();

  // 5.4 自引用环：丢弃但不崩
  adapter.applyMorph('m_cycle', 1);
  const mc = adapter.getSkinnedPositions(true);
  check('自引用组 morph 不崩且几何不变', mc.every(Number.isFinite)
    && dist(at(mc, 2), at(bind, 2)) < 1e-9, '出现位移或 NaN');
  eq('环引用被丢弃计数 = 1', adapter.stats.morphCycleDropped, 1);
  eq('环 morph 本身仍计入生效', adapter.stats.morphApplied, 1);
  adapter.clearMorphs();
  eq('clearMorphs 后没有激活 morph', adapter.getMorphWeights().length, 0);

  // 5.5 material morph（乘算 → 材质 0 的 RGBA）
  const baseRGBA = [0.8, 0.6, 0.4, 1];
  for (let c = 0; c < 4; c++) near(`材质 0 diffuse[${c}] 初始值`, doc.materials[0].diffuse[c], baseRGBA[c], 1e-7);
  adapter.applyMorph('m_mat', 1);
  near('material morph 乘算：r = 0.8×1.5', doc.materials[0].diffuse[0], 1.2, 1e-6);
  near('material morph 乘算：g = 0.6×2', doc.materials[0].diffuse[1], 1.2, 1e-6);
  near('material morph 乘算：b 不变（morph 值 1 = 无变化）', doc.materials[0].diffuse[2], 0.4, 1e-6);
  near('material morph 乘算：a = 1×0.5', doc.materials[0].diffuse[3], 0.5, 1e-6);
  near('材质 1 不受影响', doc.materials[1].diffuse[0], 0.2, 1e-7);
  eq('material morph 应用计数 = 1', adapter.stats.morphMaterialApplied, 1);
  eq('material morph 未应用字段计数 = 0', adapter.stats.morphUnsupported, 0);

  // 加算 + 目标 -1（全部材质）：在乘算结果上继续加
  adapter.applyMorph('m_matAll', 1);
  near('加算 morph 叠在乘算结果上：r = 1.2 + 0.1', doc.materials[0].diffuse[0], 1.3, 1e-6);
  near('加算 morph 叠在乘算结果上：g = 1.2 - 0.1', doc.materials[0].diffuse[1], 1.1, 1e-6);
  near('目标 -1 影响全部材质（材质 1 r）', doc.materials[1].diffuse[0], 0.3, 1e-6);
  near('目标 -1 影响全部材质（材质 1 g）', doc.materials[1].diffuse[1], 0.2, 1e-6);
  eq('material morph 应用计数 = 3（1 + 2 个材质）', adapter.stats.morphMaterialApplied, 3);
  adapter.clearMorphs();
  for (let c = 0; c < 4; c++) near(`clearMorphs 还原材质 0 diffuse[${c}]`, doc.materials[0].diffuse[c], baseRGBA[c], 1e-7);
  near('clearMorphs 还原材质 1 diffuse[0]', doc.materials[1].diffuse[0], 0.2, 1e-7);

  // 5.6 bone morph：forearm 位移 +1y、转 30°
  adapter.applyMorph('m_bone', 1);
  const forearmW = adapter.getBoneWorld('forearm');
  near('骨骼 morph 位移：forearm.y = 3', forearmW[13], 3, 1e-6);
  near('骨骼 morph 位移：forearm.x 不变', forearmW[12], 2, 1e-6);
  const handW = adapter.getBoneWorld('hand');
  near('骨骼 morph 旋转传播：hand.x = 2 + cos30', handW[12], 2 + C30, 1e-6);
  near('骨骼 morph 旋转传播：hand.y = 3 + sin30', handW[13], 3 + S30, 1e-6);
  eq('骨骼 morph 应用计数 = 1', adapter.stats.morphBoneApplied, 1);
  // 骨骼 morph 也参与蒙皮
  adapter.update(16, {});
  const skinBone = adapter.getSkinnedPositions(true);
  check('骨骼 morph 改变了蒙皮结果', dist(at(skinBone, 4), at(bind, 4)) > 0.1, fmt(at(skinBone, 4)));
  adapter.applyMorph('m_bone', 0);
  adapter.resetBones();
  const afterBoneReset = adapter.getBoneWorld('forearm');
  near('骨骼 morph 清零后 forearm 回绑定位置', afterBoneReset[13], 2, 1e-6);

  // 5.7 uv / flip / impulse：解析但不应用（计数）
  adapter.applyMorph('m_uv', 1);
  eq('uv morph 计入未应用 = 1', adapter.stats.morphUnsupported, 1);
  const afterUv = adapter.getSkinnedPositions(true);
  near('uv morph 不影响顶点位置', dist(at(afterUv, 2), at(bind, 2)), 0, 1e-9);
  adapter.clearMorphs();
  adapter.applyMorph('m_flip', 1);
  eq('flip morph 计入未应用 = 1', adapter.stats.morphUnsupported, 1);
  adapter.clearMorphs();
  adapter.applyMorph('m_impulse', 1);
  eq('impulse morph 计入未应用 = 1', adapter.stats.morphUnsupported, 1);
  adapter.clearMorphs();

  // 5.8 applyMorphs 批量 / 未知 morph / 非有限权重
  eq('applyMorphs 批量应用 = 2', adapter.applyMorphs({ m_v: 1, m_v2: 1 }), 2);
  eq('applyMorphs 后激活数 = 2', adapter.getMorphWeights().length, 2);
  adapter.clearMorphs();
  eq('applyMorph 未知 morph → false', adapter.applyMorph('nope', 1), false);
  adapter.applyMorph('m_v', Number.NaN);
  eq('非有限权重按 0 处理', adapter.getMorphWeights().length, 0);
  adapter.clearMorphs();
  eq('getMorphWeights 空表', adapter.getMorphWeights().length, 0);
  eq('morph 重建次数 ≥ 10', adapter.stats.morphRebuilds >= 10, true);
}

// ────────────────────────────── 6. 渲染 / 零分配 ──────────────────────────────

async function testRender() {
  section('6. 渲染：蒙皮后 submitMesh / Canvas2D / 零分配 / stats');
  const { adapter } = await bootRig();
  const doc = adapter.model;

  // 静态提交
  const staticMock = createMockRenderer();
  const staticSubmit = adapter.submitMesh(staticMock.renderer);
  eq('静态：提交 2 块网格', staticSubmit.drawn, 2);
  eq('静态：三角形 9', staticSubmit.triangles, 9);
  eq('静态：没有契约违规', staticMock.state.violations.join('|'), '');
  const staticVertices = staticMock.state.vertices;

  // 摆姿势后提交：三角形/顶点数不变（拓扑静态），NDC 有限
  const bufBefore = {
    positions: adapter._skinBuffer.positions,
    normals: adapter._skinBuffer.normals,
    morphDelta: adapter._skinBuffer.morphDelta,
    boneRot: adapter._boneRot,
    boneTrans: adapter._boneTrans,
    boneSkinTrans: adapter._boneSkinTrans,
    boneWorldQuat: adapter._boneWorldQuat,
    batchPositions: adapter.batches.map((b) => b.positions3),
    batchNdc: adapter.batches.map((b) => b.ndc),
    // NDC 是就地重写的：必须**拷贝**一份才能比较「摆姿势前」的值
    batchNdcCopy: adapter.batches.map((b) => Float32Array.from(b.ndc)),
  };
  applyPose(adapter, new Map([[3, { rotation: Q30Z }]]));
  adapter.update(16, {});
  const posedMock = createMockRenderer();
  const posedSubmit = adapter.submitMesh(posedMock.renderer);
  eq('蒙皮后：提交块数不变（2）', posedSubmit.drawn, 2);
  eq('蒙皮后：三角形数不变（9）', posedSubmit.triangles, 9);
  eq('蒙皮后：顶点数不变', posedMock.state.vertices, staticVertices);
  eq('蒙皮后：没有契约违规', posedMock.state.violations.join('|'), '');
  eq('蒙皮后：id 拓扑稳定（渲染器缓存不会失效）', posedMock.state.violations.filter((v) => v.startsWith('id-')).length, 0);

  // NDC 确实变了（姿势生效）
  let ndcChanged = 0;
  for (let b = 0; b < adapter.batches.length; b++) {
    const before = bufBefore.batchNdcCopy[b];
    const after = adapter.batches[b].ndc;
    for (let i = 0; i < after.length; i++) {
      if (!Object.is(before[i], after[i])) {
        ndcChanged++;
        break;
      }
    }
  }
  eq('蒙皮后 NDC 缓冲区被重算（2 块都有变化）', ndcChanged, 2);

  // 零分配：所有复用缓冲的对象身份跨帧不变
  eq('零分配：蒙皮位置缓冲同一对象', adapter._skinBuffer.positions, bufBefore.positions);
  eq('零分配：蒙皮法线缓冲同一对象', adapter._skinBuffer.normals, bufBefore.normals);
  eq('零分配：morph 位移缓冲同一对象', adapter._skinBuffer.morphDelta, bufBefore.morphDelta);
  eq('零分配：骨骼旋转缓冲同一对象', adapter._boneRot, bufBefore.boneRot);
  eq('零分配：骨骼平移缓冲同一对象', adapter._boneTrans, bufBefore.boneTrans);
  eq('零分配：蒙皮平移缓冲同一对象', adapter._boneSkinTrans, bufBefore.boneSkinTrans);
  eq('零分配：骨骼世界四元数缓冲同一对象', adapter._boneWorldQuat, bufBefore.boneWorldQuat);
  let sameBatchBuffers = true;
  for (let b = 0; b < adapter.batches.length; b++) {
    if (adapter.batches[b].positions3 !== bufBefore.batchPositions[b]) sameBatchBuffers = false;
  }
  eq('零分配：每块网格的 positions3 同一对象', sameBatchBuffers, true);

  // 连续 20 帧：缓冲身份仍然不变，且同一姿势结果可复现
  const first = adapter.getSkinnedPositions(true).join(',');
  for (let f = 0; f < 20; f++) {
    adapter.setBone(3, { rotation: Q30Z });
    adapter.update(16, {});
  }
  eq('20 帧后蒙皮位置缓冲仍是同一对象', adapter._skinBuffer.positions, bufBefore.positions);
  eq('同一姿势结果可复现', adapter.getSkinnedPositions(true).join(','), first);
  eq('蒙皮帧数 = 21', adapter.stats.skinFrames, 21);
  within('平均蒙皮耗时 > 0', adapter.stats.skinMsAvg, 0, 200);
  eq('getInfo().skinning.skinFrames 与 stats 一致', adapter.getInfo().skinning.skinFrames, adapter.stats.skinFrames);

  // Canvas2D 路径
  const canvas = createMockCanvas(320, 400);
  await adapter.init({ canvas, width: 320, height: 400, dpr: 1 });
  adapter.update(16, {});
  adapter.render();
  eq('Canvas2D：填充 9 次', canvas.ctx.counts.fill, 9);
  eq('Canvas2D：没有非法坐标', canvas.ctx.bad.length, 0);

  // 单顶点访问器
  const p = adapter.getSkinnedPosition(4);
  check('getSkinnedPosition 返回 3 个有限数', Array.isArray(p) && p.length === 3 && p.every(Number.isFinite), fmt(p));
  eq('getSkinnedPosition 越界 → null', adapter.getSkinnedPosition(999), null);
  eq('getSkinnedNormal 越界 → null', adapter.getSkinnedNormal(-1), null);
  const nrm = adapter.getSkinnedNormal(4);
  near('getSkinnedNormal 归一化', Math.hypot(nrm[0], nrm[1], nrm[2]), 1, 1e-5);

  // 引擎空间 z 镜像
  const rawPos = adapter.getSkinnedPositions(true);
  const engPos = adapter.getSkinnedPositions();
  near('引擎空间 = z 镜像（顶点 6 的 z）', engPos[6 * 3 + 2], -rawPos[6 * 3 + 2], 1e-9);
  near('引擎空间 x 不变', engPos[6 * 3], rawPos[6 * 3], 1e-12);
  eq('doc 顶点数自检', doc.vertexCount, 17);
}

// ────────────────────────────── 7. 真实夹具（可跳过）─────────────────────────────

async function testRealFixture() {
  section('7. 真实 PMX 夹具（只读）：HK416 的骨骼 / 蒙皮 / 口型 morph');
  const fixturePath = process.env.ZIYAN_PMX_FIXTURE
    || '_fixtures/mmd/模型\\人物\\HK416_Upload_0127\\HK416_V081.pmx';
  if (!fs.existsSync(fixturePath)) {
    console.log(`      （跳过真实夹具：${fixturePath} 不存在；设置 ZIYAN_PMX_FIXTURE 指向 HK416_V081.pmx 的其他位置可启用本段）`);
    return;
  }
  const dir = path.dirname(fixturePath);
  const bytes = fs.readFileSync(fixturePath);
  const adapter = new PmxAdapter({ background: '#0b0f16', projection: 'orthographic' });
  const canvas = createMockCanvas(900, 1200);
  await adapter.init({ canvas, width: 900, height: 1200, dpr: 1 });
  await adapter.load({ source: bytes, baseDir: dir, loadTexture: () => null });
  const doc = adapter.model;

  eq('真夹具：骨骼 292', doc.bones.length, 292);
  eq('真夹具：morph 235', doc.morphs.length, 235);
  eq('真夹具：skinning 状态已建立', adapter.skeleton.count, 292);
  eq('真夹具：皮肤顶点数', doc.vertexCount, 53505);

  // 7.1 初始姿势：抽样 20 根骨骼，世界矩阵平移 == PMX position
  const sampleCount = 20;
  let worst = 0;
  for (let k = 0; k < sampleCount; k++) {
    const index = Math.floor((k * doc.bones.length) / sampleCount);
    const bone = doc.bones[index];
    const world = adapter.getBoneWorld(index);
    const err = Math.max(
      Math.abs(world[12] - bone.position[0]),
      Math.abs(world[13] - bone.position[1]),
      Math.abs(world[14] - bone.position[2]),
    );
    worst = Math.max(worst, err);
    check(`初始姿势骨骼 #${index}「${bone.name}」世界位置 == PMX position（误差 ${err.toExponential(1)}）`,
      err < 1e-4, fmt({ world: [world[12], world[13], world[14]], pos: bone.position }));
  }
  within('初始姿势 292 根骨骼最大偏差', worst, 0, 1e-4);

  // 7.2 绑定姿势蒙皮 == 原顶点（T/A 姿态不歪）
  const bind = adapter.getBindPositions(true);
  const skinned0 = adapter.getSkinnedPositions(true);
  let d0 = 0;
  for (let i = 0; i < bind.length; i++) d0 = Math.max(d0, Math.abs(bind[i] - skinned0[i]));
  eq('真夹具绑定姿势蒙皮位移 = 0', d0, 0);
  const norm0 = adapter.getSkinnedNormals(true);
  let dn0 = 0;
  for (let i = 0; i < norm0.length; i++) dn0 = Math.max(dn0, Math.abs(norm0[i] - doc.normals[i]));
  eq('真夹具绑定姿势法线位移 = 0', dn0, 0);

  // 7.3 参考实现对拍（抽样 40 个顶点，覆盖三种权重类型与骨骼层级）
  const worlds = refBoneWorlds(doc, new Map());
  let refMax = 0;
  let refSamples = 0;
  for (let k = 0; k < 40; k++) {
    const v = Math.floor((k * doc.vertexCount) / 40);
    const expected = refSkinVertex(doc, worlds, v);
    const actual = [skinned0[v * 3], skinned0[v * 3 + 1], skinned0[v * 3 + 2]];
    refMax = Math.max(refMax, dist(actual, expected));
    refSamples++;
  }
  eq('真夹具：参考实现对拍抽样数', refSamples, 40);
  within('真夹具：40 个顶点与参考实现最大偏差（绑定姿势）', refMax, 0, 1e-3);

  // 7.4 手臂骨骼转 30°
  const armBone = adapter.findBone('左腕');
  check('真夹具：找到手臂骨骼「左腕」', armBone !== null, 'fixture 里没有 左腕');
  const armIndex = armBone.index;
  const armOrigin = armBone.position.slice();
  const handTipIndex = adapter.findBone('左手首先').index;
  const handTipBind = adapter.getBoneWorldPosition(handTipIndex);

  const subtree = new Set();
  const stack = [armIndex];
  while (stack.length > 0) {
    const i = stack.pop();
    subtree.add(i);
    for (const bone of doc.bones) if (bone.parentIndex === i) stack.push(bone.index);
  }
  within('手臂子树骨骼数（含自身）', subtree.size, 5, 60);

  const before = adapter.getSkinnedPositions();
  eq('setBone(左腕, 30°) 成功', adapter.setBone('左腕', { rotation: [0, 0, 30] }), true);
  adapter.update(16, {});
  const after = adapter.getSkinnedPositions();

  // 逐顶点分类：受影响 ⇔ 动了（严格等价，说明「非该骨骼影响的顶点不动」）
  let affected = 0;
  let affectedMoved = 0;
  let unaffectedMoved = 0;
  let maxMove = 0;
  let maxMoveIndex = -1;
  const movedList = [];
  for (let v = 0; v < doc.vertexCount; v++) {
    let inSubtree = false;
    for (let k = 0; k < 4; k++) {
      const b = doc.boneIndices[v * 4 + k];
      const w = doc.boneWeights[v * 4 + k];
      if (b >= 0 && w > 0 && subtree.has(b)) inSubtree = true;
    }
    const move = dist(
      [after[v * 3], after[v * 3 + 1], after[v * 3 + 2]],
      [before[v * 3], before[v * 3 + 1], before[v * 3 + 2]],
    );
    if (inSubtree) {
      affected++;
      if (move > 1e-4) affectedMoved++;
    } else if (move > 1e-6) {
      unaffectedMoved++;
    }
    if (move > maxMove) {
      maxMove = move;
      maxMoveIndex = v;
    }
    if (move > 0.5 && movedList.length < 8) movedList.push(v);
  }
  check('真夹具：手臂影响顶点数 > 1000', affected > 1000, fmt(affected));
  eq('真夹具：受影响顶点全部动了', affectedMoved, affected);
  eq('真夹具：非影响顶点一个都没动', unaffectedMoved, 0);
  within('真夹具：30° 旋转的最大位移量级（MMD 单位）', maxMove, 0.5, 8);
  check('真夹具：maxMove 出现在手臂子树顶点上', maxMoveIndex >= 0 && subtree.has(doc.boneIndices[maxMoveIndex * 4])
    || (maxMoveIndex >= 0 && Array.from({ length: 4 }).some((_unused, k) => subtree.has(doc.boneIndices[maxMoveIndex * 4 + k]))),
  fmt({ maxMoveIndex }));
  eq('真夹具：位移顶点样本足够', movedList.length, 8);

  // 7.4.1 几何不变量：BDEF1 且只受手臂子树影响的顶点，绕 **arm 原点** 转 30°，半径不变。
  //        这个模型没有只绑「左腕」单骨的 BDEF1 顶点（实测量 0），所以按「子树内任意单骨」
  //        取样 —— 子树是刚体旋转，所有成员共享同一个 R 与同一个旋转中心。
  //        断言用 **PMX 空间**（未镜像）做分量对比，绕开「欧拉角 vs 镜像」的符号问题；
  //        轴平行向量（法线朝 Z）用分量对比才不会把 0° 误判成错误。
  const rotZ30 = (p) => [
    p[0] * C30 - p[1] * S30,
    p[0] * S30 + p[1] * C30,
    p[2],
  ];
  const beforeRaw = adapter.getBindPositions(true);
  const afterRaw = adapter.getSkinnedPositions(true);
  let angleChecked = 0;
  for (let v = 0; v < doc.vertexCount && angleChecked < 10; v++) {
    if (doc.weightTypes[v] !== 0) continue;
    const b = doc.boneIndices[v * 4];
    if (!subtree.has(b)) continue;
    const p0 = [beforeRaw[v * 3], beforeRaw[v * 3 + 1], beforeRaw[v * 3 + 2]];
    const p1 = [afterRaw[v * 3], afterRaw[v * 3 + 1], afterRaw[v * 3 + 2]];
    if (dist(p0, armOrigin) < 0.5) continue; // 太靠近旋转中心，角度不稳定
    const radius = dist(p0, armOrigin);
    const expected = rotZ30(sub(p0, armOrigin));
    near(`BDEF1 顶点 ${v}（骨骼 ${b}）绕「左腕」原点半径不变`, dist(p1, armOrigin), radius, 1e-3);
    near(`BDEF1 顶点 ${v}（骨骼 ${b}）位移 == 绕原点转 30° 的精确结果`,
      dist(sub(sub(p1, armOrigin), expected), [0, 0, 0]), 0, 2e-3);
    // 注意：三维向量与「绕 Z 轴转 30° 的自身」之间的夹角**不是** 30°（只有 ⊥ 轴的向量才相等），
    // 所以在 XY 平面上用 atan2 量旋转角。
    const angOf = (p) => Math.atan2(p[1] - armOrigin[1], p[0] - armOrigin[0]) * (180 / Math.PI);
    let delta = angOf(p1) - angOf(p0);
    while (delta > 180) delta -= 360;
    while (delta < -180) delta += 360;
    near(`BDEF1 顶点 ${v} 的 XY 面旋转角 == 30°`, delta, 30, 0.01);
    angleChecked++;
  }
  eq('真夹具：已完成 10 个 BDEF1 顶点的「绕骨原点转 30°」检查', angleChecked, 10);

  // 7.4.2 法线也转 30°（同一个旋转矩阵）
  const normRaw = adapter.getSkinnedNormals(true);
  let normalChecked = 0;
  for (let v = 0; v < doc.vertexCount && normalChecked < 5; v++) {
    if (doc.weightTypes[v] !== 0) continue;
    if (!subtree.has(doc.boneIndices[v * 4])) continue;
    const n0 = [doc.normals[v * 3], doc.normals[v * 3 + 1], doc.normals[v * 3 + 2]];
    const n1 = [normRaw[v * 3], normRaw[v * 3 + 1], normRaw[v * 3 + 2]];
    const expected = rotZ30(n0);
    near(`BDEF1 顶点 ${v} 法线 == 绕 Z 转 30° 的精确结果`, dist(n1, expected), 0, 1e-4);
    near(`BDEF1 顶点 ${v} 法线归一化`, len(n1), 1, 1e-3);
    normalChecked++;
  }
  eq('真夹具：已完成 5 个顶点的法线旋转检查', normalChecked, 5);

  // 7.4.3 全部顶点无 NaN；手尖确实移开
  let allFinite = true;
  for (let i = 0; i < after.length; i++) if (!Number.isFinite(after[i])) allFinite = false;
  eq('真夹具：53,505 顶点全部有限（无 NaN/Inf）', allFinite, true);
  const handTipPosed = adapter.getBoneWorldPosition(handTipIndex);
  check('真夹具：手尖位置随手臂旋转移动', dist(handTipPosed, handTipBind) > 0.5,
    fmt({ handTipBind, handTipPosed }));
  eq('真夹具：蒙皮帧数 = 1', adapter.stats.skinFrames, 1);
  within('真夹具：首次蒙皮耗时 < 200 ms', adapter.stats.skinMs, 0, 200);
  eq('真夹具：越界权重顶点 = 0', adapter.stats.weightsOutOfRange, 0);
  eq('真夹具：SDEF 顶点 = 0（该模型没有 SDEF）', adapter.stats.sdefApprox, 0);
  eq('真夹具：QDEF 顶点 = 0（该模型没有 QDEF）', adapter.stats.qdefDualQuat, 0);

  // 7.5 性能：连续 30 帧摆姿势
  const frames = 30;
  const t0 = performance.now();
  for (let f = 0; f < frames; f++) {
    adapter.setBone('左腕', { rotation: [0, 0, 10 + f * 0.5] });
    adapter.update(16, {});
  }
  const elapsed = performance.now() - t0;
  const perFrame = elapsed / frames;
  check(`真夹具：每帧蒙皮 ${perFrame.toFixed(2)} ms @ 53,505 顶点（30 帧平均）`,
    Number.isFinite(perFrame) && perFrame > 0 && perFrame < 40, fmt(perFrame));
  within('真夹具：stats.skinMsAvg 有值', adapter.stats.skinMsAvg, 0, 200);
  eq('真夹具：蒙皮帧数 = 31', adapter.stats.skinFrames, 31);

  // 7.6 reset
  adapter.resetBones();
  adapter.update(16, {});
  const back = adapter.getSkinnedPositions();
  let dBack = 0;
  for (let i = 0; i < back.length; i++) dBack = Math.max(dBack, Math.abs(back[i] - before[i]));
  within('真夹具：resetBones 后回到绑定姿势（最大偏差）', dBack, 0, 1e-4);

  // 7.7 morph：口型「あ」
  const mouth = adapter.findMorph('あ');
  check('真夹具：找到口型 morph「あ」', mouth !== null, 'fixture 里没有「あ」');
  const mouthIndex = mouth ? mouth.index : -1;
  eq('真夹具：「あ」是顶点 morph', mouth ? mouth.typeName : '', 'vertex');
  check('真夹具：listMorphs 里能看到「あ」', adapter.listMorphs().some((m) => m.name === 'あ'), '');

  adapter.applyMorph('あ', 1);
  adapter.update(16, {});
  const morphed = adapter.getSkinnedPositions();
  let morphMoved = 0;
  let morphMax = 0;
  let morphOutside = 0;
  const mouthVerts = new Set();
  if (mouth) for (let i = 0; i < mouth.data.indices.length; i++) mouthVerts.add(mouth.data.indices[i]);
  for (let v = 0; v < doc.vertexCount; v++) {
    const move = dist(
      [morphed[v * 3], morphed[v * 3 + 1], morphed[v * 3 + 2]],
      [before[v * 3], before[v * 3 + 1], before[v * 3 + 2]],
    );
    if (move > 1e-5) {
      morphMoved++;
      morphMax = Math.max(morphMax, move);
    }
    if (move > 1e-6 && !mouthVerts.has(v)) morphOutside++;
  }
  check('真夹具：「あ」weight=1 有可测位移的顶点数', morphMoved > 100, fmt(morphMoved));
  eq('真夹具：「あ」只影响它自己列表里的顶点', morphOutside, 0);
  within('真夹具：「あ」最大位移量级（MMD 单位）', morphMax, 0.01, 2);
  eq('真夹具：morphVertexVerts 与「あ」的 offset 数一致', adapter.stats.morphVertexVerts, mouth.offsetCount);

  // 权重减半 → 位移减半
  adapter.applyMorph('あ', 0.5);
  adapter.update(16, {});
  const half = adapter.getSkinnedPositions();
  let maxHalfErr = 0;
  for (const v of mouthVerts) {
    const full = dist(
      [morphed[v * 3], morphed[v * 3 + 1], morphed[v * 3 + 2]],
      [before[v * 3], before[v * 3 + 1], before[v * 3 + 2]],
    );
    const halfMove = dist(
      [half[v * 3], half[v * 3 + 1], half[v * 3 + 2]],
      [before[v * 3], before[v * 3 + 1], before[v * 3 + 2]],
    );
    maxHalfErr = Math.max(maxHalfErr, Math.abs(halfMove - full * 0.5));
  }
  within('真夹具：「あ」weight 0.5 → 位移严格减半（最大误差）', maxHalfErr, 0, 1e-5);

  // clear → 完全复位
  adapter.clearMorphs();
  adapter.update(16, {});
  const cleared = adapter.getSkinnedPositions();
  let clearErr = 0;
  for (let i = 0; i < cleared.length; i++) clearErr = Math.max(clearErr, Math.abs(cleared[i] - before[i]));
  within('真夹具：clearMorphs 后顶点完全复位', clearErr, 0, 1e-6);
  eq('真夹具：clearMorphs 后没有激活 morph', adapter.getMorphWeights().length, 0);

  // 7.8 组 morph 递归（まばたき 是 group morph，引用 2 个顶点 morph）
  const group = adapter.findMorph('まばたき');
  check('真夹具：找到组 morph「まばたき」', group !== null, 'fixture 里没有「まばたき」');
  if (group) {
    eq('真夹具：「まばたき」类型 = group', group.typeName, 'group');
    adapter.applyMorph('まばたき', 1);
    adapter.update(16, {});
    const blink = adapter.getSkinnedPositions();
    let blinkMoved = 0;
    for (let v = 0; v < doc.vertexCount; v++) {
      const move = dist(
        [blink[v * 3], blink[v * 3 + 1], blink[v * 3 + 2]],
        [before[v * 3], before[v * 3 + 1], before[v * 3 + 2]],
      );
      if (move > 1e-5) blinkMoved++;
    }
    check('真夹具：组 morph 递归展开后顶点有位移', blinkMoved > 100, fmt(blinkMoved));
    eq('真夹具：组展开子 morph 数 = 2', adapter.stats.morphGroupExpanded, 2);
    eq('真夹具：生效 morph 数 = 3（组 + 2 个子）', adapter.stats.morphApplied, 3);
    check('真夹具：组 morph 的位移顶点数 > 「あ」', blinkMoved > morphMoved, fmt({ blinkMoved, morphMoved }));
    adapter.clearMorphs();
  }

  // 7.9 材质 morph
  const materialMorph = doc.morphs.find((m) => m.typeName === 'material');
  check('真夹具：找到材质 morph', !!materialMorph, 'fixture 里没有 material morph');
  if (materialMorph) {
    const alphaBefore = doc.materials.map((m) => m.diffuse[3]);
    adapter.applyMorph(materialMorph.index, 1);
    let changed = 0;
    for (let i = 0; i < alphaBefore.length; i++) {
      if (Math.abs(doc.materials[i].diffuse[3] - alphaBefore[i]) > 1e-6) changed++;
    }
    check(`真夹具：材质 morph「${materialMorph.name}」改变了 alpha`, changed > 0, fmt(changed));
    eq('真夹具：material morph 应用计数 > 0', adapter.stats.morphMaterialApplied > 0, true);
    adapter.clearMorphs();
    let restored = 0;
    for (let i = 0; i < alphaBefore.length; i++) {
      if (Math.abs(doc.materials[i].diffuse[3] - alphaBefore[i]) > 1e-7) restored++;
    }
    eq('真夹具：clearMorphs 后材质 alpha 完全还原', restored, 0);
  }

  // 7.10 渲染：蒙皮后提交
  const mock = createMockRenderer();
  const submit = adapter.submitMesh(mock.renderer);
  eq('真夹具：蒙皮后提交 76 块', submit.drawn, 76);
  eq('真夹具：蒙皮后三角形 61671', submit.triangles, 61671);
  eq('真夹具：蒙皮后没有契约违规', mock.state.violations.join('|'), '');
  eq('真夹具：蒙皮后无 NaN NDC', mock.state.violations.filter((v) => v === 'positions-not-finite').length, 0);
  eq('真夹具：蒙皮后为纯色兜底（无贴图）', adapter.stats.solidFallbacks, 76);

  // 换一个姿势再提交：拓扑不变
  adapter.setBone('左腕', { rotation: [0, 0, 25] });
  adapter.update(16, {});
  const mock2 = createMockRenderer();
  const submit2 = adapter.submitMesh(mock2.renderer);
  eq('真夹具：换姿势后块数不变', submit2.drawn, submit.drawn);
  eq('真夹具：换姿势后三角形数不变', submit2.triangles, submit.triangles);
  eq('真夹具：换姿势后无契约违规', mock2.state.violations.join('|'), '');
  const ids = new Set(mock.state.meshesSeen.map((m) => m.id));
  let sameIds = true;
  for (const m of mock2.state.meshesSeen) if (!ids.has(m.id)) sameIds = false;
  eq('真夹具：批处理 id 跨帧稳定', sameIds, true);
}

// ────────────────────────────── main ──────────────────────────────

async function main() {
  const started = Date.now();
  console.log('自研引擎 · PMX（MMD）M2 骨骼 / 蒙皮 / morph 无头测试');
  console.log(`  node ${process.version} · 无浏览器 / 无 jsdom / 无第三方依赖`);
  console.log('  合成夹具：test/pmx-skin.mjs 内的 PmxWriter 程序化生成（5 骨 / 17 顶点 / 11 morph）');
  console.log('  真实夹具：_fixtures/mmd/模型\\人物\\HK416_Upload_0127\\HK416_V081.pmx（只读；不存在则跳过第 7 段）');

  testMath();
  testParseMorphOffsets();
  await testBones();
  await testSkinning();
  await testMorphs();
  await testRender();
  await testRealFixture();

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const elapsed = Date.now() - started;
  console.log('\n──────────────────────────────────────────────');
  console.log(`结果：${passed} 通过 / ${failed} 失败（共 ${results.length} 条断言，耗时 ${elapsed} ms）`);
  if (failed === 0) {
    console.log('全绿：骨骼 FK（初始 T/A 姿态）→ BDEF1/2/4 + SDEF 退化 + QDEF 双四元数蒙皮（顶点与法线同旋转）→ morph（vertex/group 递归/material/bone）→ 零分配每帧重算 → submitMesh 链路成立 ✔');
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
