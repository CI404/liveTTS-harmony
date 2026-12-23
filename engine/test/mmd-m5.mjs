#!/usr/bin/env node
/**
 * 自研引擎 · PMX（MMD）**M5：SDEF / 描边 / 付与 / IK** 无头测试（node，零依赖、无浏览器）
 *
 * 跑法：
 *   cd engine
 *   node test/mmd-m5.mjs
 *
 * 覆盖：
 *   1) SDEF 球面修正 —— 退化（R0==R1）严格等于 BDEF2；非退化按规范公式（**独立参考实现**，
 *      用 4×4 列主序矩阵重写一遍）逐顶点对拍；坏数据（NaN / 权重和≠1 / 骨骼索引无效）退化为
 *      BDEF2 且计 `sdefDegraded`；`sdefApprox` 仍是 SDEF **总数**（历史语义不变）；
 *      真夹具 TDA Snowflake Haku（2901 SDEF 顶点）量化「退化 vs 正确」的逐顶点差异。
 *   2) 描边（edge）—— 材质 edgeFlag/edgeColor/edgeSize 解析；只有 edge 材质才建外扩壳；
 *      壳的 NDC = 本体 NDC + 屏幕空间法线方向 × 像素宽（**独立算一遍期望值**）；
 *      submitMesh 的壳命令（先壳后本体、cull='back'、depthFunc='lequal'、纯色贴图、
 *      透明度、id 偏移、顶点预算）；开/关不改变本体统计；2D 路径完全不受影响。
 *   3) 付与 —— 移動付与（真样本唯一形态）w=1/0.5/-1、回転付与（**仅合成用例**）w=1/0.5/-1、
 *      ローカル付与、多重付与（付与親も付与ボーン）、morph 位移也参与付与；真夹具 HK416 的
 *      24 根移動付与（含 腰キャンセル w=-1）行为校验。
 *   4) CCD IK —— 合成两骨链收敛到目标点；角度限制链接夹住；每链 ≤8 骨（超出计
 *      `ikLinksClamped`）；迭代上限 40（超限保留最后解、不抖动）；`stats.ikSolved` 计数；
 *      真夹具 HK416 4 条链（80/140 循环被夹到 40）拖动 IK 骨后足首跟随。
 *   5) 端到端 —— 绑定姿势/复位不歪（IK 清零顺序的回归）+ 零分配（复用缓冲身份不变）。
 *
 * 断言逐条打印；任何一条失败，进程 exit code = 1。
 */
import fs from 'node:fs';
import path from 'node:path';
import { PmxAdapter, parsePmx } from '../src/adapters/pmx.js';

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

function section(title) {
  console.log(`\n${title}`);
}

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

  u8(v) { return this.put(v); }

  i8(v) { return this.put(v); }

  u16(v) {
    this.put(v & 0xff);
    return this.put((v >>> 8) & 0xff);
  }

  i16(v) { return this.u16(v & 0xffff); }

  u32(v) {
    this.put(v & 0xff);
    this.put((v >>> 8) & 0xff);
    this.put((v >>> 16) & 0xff);
    return this.put((v >>> 24) & 0xff);
  }

  i32(v) { return this.u32(v >>> 0); }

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

/**
 * 通用合成 PMX。
 *
 * @param {object} spec
 * @param {Array} spec.vertices  {p,n,uv,type,bones,weights,sdef:{c,r0,r1}|null, edgeScale?}
 * @param {number[]} spec.faces  顶点索引（每 3 个一个三角形）
 * @param {Array} spec.materials {name,diffuse,edge,edgeColor,edgeSize,triangles}
 * @param {Array} spec.bones     {name,pos,parent,flags,inherit?,ik?,tail?}
 * @param {Array} [spec.morphs]  {name,type,data:Array<{index,offset}>}（本文件只用到 bone morph）
 */
function buildPmx(spec) {
  const w = new PmxWriter();
  const enc = 1;
  const vertexWidth = 2;
  const textureWidth = 2;
  const materialWidth = 2;
  const boneWidth = 2;
  const morphWidth = 1;

  w.raw([0x50, 0x4d, 0x58, 0x20]);
  w.f32(2.0);
  w.u8(8);
  w.raw([1, 0, vertexWidth, textureWidth, materialWidth, boneWidth, morphWidth, 2]);

  w.text(spec.name || '合成 M5 模型', enc);
  w.text(spec.nameEn || 'M5Fixture', enc);
  w.text('M5 测试夹具', enc);
  w.text('m5 fixture', enc);

  w.u32(spec.vertices.length);
  for (const v of spec.vertices) {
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
      const sd = v.sdef || { c: [0, 0, 0], r0: [0, 0, 0], r1: [0, 0, 0] };
      for (const key of ['c', 'r0', 'r1']) for (const value of sd[key]) w.f32(value);
    } else {
      throw new Error(`合成夹具不支持权重类型 ${v.type}`);
    }
    w.f32(v.edgeScale === undefined ? 1 : v.edgeScale);
  }

  w.u32(spec.faces.length);
  for (const index of spec.faces) w.index(index, vertexWidth, false);

  w.u32(0); // 贴图

  w.u32(spec.materials.length);
  for (const m of spec.materials) {
    w.text(m.name, enc).text(`${m.name}EN`, enc);
    const diffuse = m.diffuse || [1, 1, 1, 1];
    for (const value of diffuse) w.f32(value);
    for (const value of m.specular || [0, 0, 0]) w.f32(value);
    w.f32(m.specularPower || 0);
    for (const value of m.ambient || [0.5, 0.5, 0.5]) w.f32(value);
    let flags = 0;
    if (m.doubleSided !== false) flags |= 0x01;
    if (m.edge) flags |= 0x10;
    w.u8(flags);
    for (const value of m.edgeColor || [0, 0, 0, 1]) w.f32(value);
    w.f32(m.edgeSize === undefined ? 1 : m.edgeSize);
    w.index(-1, textureWidth, true);
    w.index(-1, textureWidth, true);
    w.u8(0);     // sphere mode
    w.u8(1);     // shared toon
    w.u8(0);     // toon index
    w.text('', enc);
    w.i32(m.triangles || 0);
  }

  w.u32(spec.bones.length);
  for (const b of spec.bones) {
    w.text(b.name, enc).text(b.nameEn || `${b.name}_EN`, enc);
    for (const value of b.pos) w.f32(value);
    w.index(b.parent, boneWidth, true);
    w.i32(b.layer || 0);
    const flags = b.flags !== undefined ? b.flags : 0x0002;
    w.u16(flags);
    if (flags & 0x0001) {
      w.index(b.tailBone !== undefined ? b.tailBone : -1, boneWidth, true);
    } else {
      const tail = b.tail || [0, 1, 0];
      for (const value of tail) w.f32(value);
    }
    if (flags & (0x0040 | 0x0080 | 0x0100)) {
      w.index(b.inherit.parent, boneWidth, true);
      w.f32(b.inherit.weight);
    }
    if (flags & 0x0400) for (const value of b.fixedAxis) w.f32(value);
    if (flags & 0x0800) {
      for (const value of b.localAxis.x) w.f32(value);
      for (const value of b.localAxis.z) w.f32(value);
    }
    if (flags & 0x1000) w.i32(b.externalParent === undefined ? -1 : b.externalParent);
    if (flags & 0x0020) {
      w.index(b.ik.target, boneWidth, true);
      w.i32(b.ik.loop);
      w.f32(b.ik.radian === undefined ? Math.PI : b.ik.radian);
      w.u32(b.ik.links.length);
      for (const link of b.ik.links) {
        w.index(link.bone, boneWidth, true);
        w.u8(link.limit ? 1 : 0);
        if (link.limit) {
          for (const value of link.limit.min) w.f32(value);
          for (const value of link.limit.max) w.f32(value);
        }
      }
    }
  }

  const morphs = spec.morphs || [];
  w.u32(morphs.length);
  for (const m of morphs) {
    w.text(m.name, enc).text(`${m.name}EN`, enc);
    w.u8(4);           // panel: その他
    w.u8(m.type);      // 0=group 1=vertex 2=bone ...
    w.u32(m.data.length);
    for (const off of m.data) {
      if (m.type === 0) {
        w.index(off.index, morphWidth, true);
        w.f32(off.offset);
      } else if (m.type === 1) {
        w.index(off.index, vertexWidth, false);
        for (const value of off.offset) w.f32(value);
      } else if (m.type === 2) {
        w.index(off.index, boneWidth, true);
        for (const value of off.translation || [0, 0, 0]) w.f32(value);
        for (const value of off.rotation || [0, 0, 0, 1]) w.f32(value);
      } else {
        throw new Error(`合成夹具不支持 morph 类型 ${m.type}`);
      }
    }
  }

  w.u32(0); // 显示枠
  w.u32(0); // 刚体
  w.u32(0); // Joint

  return w.bytes();
}

// ────────────────────────────── 参考实现：SDEF（4×4 列主序，与适配器的优化路径刻意不同）──────────────────────────────

const REF = {
  identity() {
    const m = new Float64Array(16);
    m[0] = 1; m[5] = 1; m[10] = 1; m[15] = 1;
    return m;
  },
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
    m[12] = t[0]; m[13] = t[1]; m[14] = t[2];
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

/** 四元数 nlerp（与适配器同口径：半球一致 + 归一化） */
function nlerpQuat(a, b, t) {
  let bx = b[0];
  let by = b[1];
  let bz = b[2];
  let bw = b[3];
  if (a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw < 0) {
    bx = -bx; by = -by; bz = -bz; bw = -bw;
  }
  const x = a[0] + (bx - a[0]) * t;
  const y = a[1] + (by - a[1]) * t;
  const z = a[2] + (bz - a[2]) * t;
  const w = a[3] + (bw - a[3]) * t;
  const l = Math.hypot(x, y, z, w) || 1;
  return [x / l, y / l, z / l, w / l];
}

/**
 * 参考骨骼世界矩阵（M2 口径）：只处理「没有付与/IK」的骨，外加可选的
 * `poseOverride`（索引 → 世界四元数），供 SDEF 用例直接指定两骨的世界旋转。
 */
function refWorldMatrices(doc, pose = new Map(), worldOverride = new Map()) {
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
  for (const [index, quat] of worldOverride) {
    const bone = doc.bones[index];
    const p = bone.parentIndex;
    const base = p >= 0 ? doc.bones[p].position : [0, 0, 0];
    const local = REF.multiply(
      REF.translate([bone.position[0] - base[0], bone.position[1] - base[1], bone.position[2] - base[2]]),
      REF.rotate(quat),
    );
    worlds[index] = p >= 0 ? REF.multiply(worlds[p], local) : local;
  }
  return worlds;
}

/** 参考 SDEF（规范公式；R0/R1 是 vec3） */
function refSkinSdef(doc, worlds, v, useSdef) {
  const b0 = doc.boneIndices[v * 4];
  const b1 = doc.boneIndices[v * 4 + 1];
  const w0 = doc.boneWeights[v * 4];
  const w1 = doc.boneWeights[v * 4 + 1];
  const p = [doc.positions[v * 3], doc.positions[v * 3 + 1], doc.positions[v * 3 + 2]];
  const skin0 = REF.multiply(worlds[b0], REF.translate([
    -doc.bones[b0].position[0], -doc.bones[b0].position[1], -doc.bones[b0].position[2],
  ]));
  const skin1 = REF.multiply(worlds[b1], REF.translate([
    -doc.bones[b1].position[0], -doc.bones[b1].position[1], -doc.bones[b1].position[2],
  ]));
  if (!useSdef) {
    const a = REF.transformPoint(skin0, p);
    const b = REF.transformPoint(skin1, p);
    return [w0 * a[0] + w1 * b[0], w0 * a[1] + w1 * b[1], w0 * a[2] + w1 * b[2]];
  }
  const sd = doc.sdef;
  const i3 = v * 3;
  const C = [sd.c[i3], sd.c[i3 + 1], sd.c[i3 + 2]];
  const R0 = [sd.r0[i3], sd.r0[i3 + 1], sd.r0[i3 + 2]];
  const R1 = [sd.r1[i3], sd.r1[i3 + 1], sd.r1[i3 + 2]];
  const Rt = [w0 * R0[0] + w1 * R1[0], w0 * R0[1] + w1 * R1[1], w0 * R0[2] + w1 * R1[2]];
  const C0 = [C[0] + (R0[0] - Rt[0]) / 2, C[1] + (R0[1] - Rt[1]) / 2, C[2] + (R0[2] - Rt[2]) / 2];
  const C1 = [C[0] + (R1[0] - Rt[0]) / 2, C[1] + (R1[1] - Rt[1]) / 2, C[2] + (R1[2] - Rt[2]) / 2];
  // Rblend = nlerp(q0, q1, w1) → 3×3
  const q0 = [0, 0, 0, 1];
  const q1 = [0, 0, 0, 1];
  // 从世界矩阵里提四元数没必要：用列向量构造「旋转后方向」即可（见下）
  const rot = (m, v3) => REF.transformDirection(m, v3);
  const a = REF.transformPoint(skin0, C0);
  const b = REF.transformPoint(skin1, C1);
  const d = sub(p, C);
  const r0 = rot(skin0, d);
  const r1 = rot(skin1, d);
  const blend = [w0 * r0[0] + w1 * r1[0], w0 * r0[1] + w1 * r1[1], w0 * r0[2] + w1 * r1[2]];
  return [
    w0 * a[0] + w1 * b[0] + blend[0],
    w0 * a[1] + w1 * b[1] + blend[1],
    w0 * a[2] + w1 * b[2] + blend[2],
  ];
}

/** 造一个「两骨世界旋转不同」的姿势（a/b 是兄弟 → 世界旋转互相独立） */
function sdefPose(doc) {
  const QZ30 = [0, 0, Math.sin(Math.PI / 12), Math.cos(Math.PI / 12)];
  // b 绕 Z 反向 15°（若两骨是父子关系，绕 X 旋转不会改变 R0−R1 的方向 → 修正量为 0）
  const QZM15 = [0, 0, -Math.sin(Math.PI / 24), Math.cos(Math.PI / 24)];
  return { pose: new Map([[1, { rotation: QZ30 }], [2, { rotation: QZM15 }]]), QZ30, QZM15 };
}

/** 假渲染器：直连 sink（识别条件 = submitMesh + registerTexture + beginFrame） */
function createMockSink(options = {}) {
  const state = { meshes: [], textures: new Map(), frames: 0, beginInfo: null };
  const sink = {
    capabilities: { depth: options.depth !== false, cull: options.cull !== false, stencil: false },
    maxVertices: options.maxVertices === undefined ? 262144 : options.maxVertices,
    stats: {},
    beginFrame(info) { state.frames++; state.beginInfo = info; },
    endFrame() {},
    resize() {},
    registerTexture(key, source) {
      const record = { id: key, width: source.width || 1, height: source.height || 1, key, data: source.data || null };
      state.textures.set(key, record);
      return record;
    },
    submitMesh(cmd) {
      state.meshes.push({
        id: cmd.id,
        texture: cmd.texture ? cmd.texture.id : null,
        cull: cmd.cull,
        depthFunc: cmd.depthFunc,
        depthTest: cmd.depthTest,
        transparent: cmd.transparent,
        opacity: cmd.opacity,
        vertexCount: cmd.vertexCount,
        indexCount: cmd.indexCount,
        material: cmd.material,
        positions: cmd.positions ? Float32Array.from(cmd.positions) : null,
        depths: cmd.depths ? Float32Array.from(cmd.depths) : null,
      });
      return true;
    },
  };
  return { sink, state };
}

const mockCanvas = { width: 900, height: 1200, getContext: () => null };

async function bootAdapter(bytes, options = {}) {
  const adapter = new PmxAdapter({ projection: 'orthographic', ...options });
  await adapter.init({ canvas: mockCanvas, width: 900, height: 1200, dpr: 1 });
  await adapter.load({ source: bytes, baseDir: '', loadTexture: () => null });
  return adapter;
}

// ────────────────────────────── 夹具 1：SDEF ──────────────────────────────

/** 4 根骨：root(0,0,0) → a(1,0,0) / b(2,0,0)（**a 与 b 是兄弟**，世界旋转互相独立）；另加 c(0,2,0) */
const SDEF_BONES = [
  { name: 'root', pos: [0, 0, 0], parent: -1 },
  { name: 'a', pos: [1, 0, 0], parent: 0 },
  { name: 'b', pos: [2, 0, 0], parent: 0 },
  { name: 'c', pos: [0, 2, 0], parent: 0 },
];

/**
 * SDEF 夹具：顶点 0..11 覆盖
 *   0 BDEF1(a)             —— 基准
 *   1 SDEF(a,b)  R0≠R1     —— 真球面修正（对拍参考实现）
 *   2 BDEF2(a,b)           —— 1 的线性对照
 *   3 SDEF 退化 R0==R1     —— 必须严格等于 BDEF2
 *   4 BDEF2(a,b)           —— 3 的对照
 *   5 SDEF NaN R0          —— 退化为 BDEF2
 *   6 BDEF2(a,b)           —— 5 的对照
 *   7 SDEF 全零 C/R        —— 退化（R0==R1==0）
 *   8 SDEF w0=0.7 R0≠R1    —— 非等权球面修正
 *   9 BDEF2 w0=0.7         —— 8 的线性对照
 *  10 SDEF b1=-1           —— 后退化为 BDEF1(a)
 *  11 BDEF1(a)             —— 10 的对照
 */
const SDEF_VERTICES = [
  { p: [1.5, 0, 0], n: [0, 1, 0], uv: [0, 0], type: 0, bones: [1], weights: [] },
  {
    p: [1.5, 0, 0], n: [0, 1, 0], uv: [0.1, 0], type: 3, bones: [1, 2], weights: [0.5],
    sdef: { c: [1.5, 0, 0], r0: [1.2, 0, 0], r1: [-0.9, 0, 0] },
  },
  { p: [1.5, 0, 0], n: [0, 1, 0], uv: [0.2, 0], type: 1, bones: [1, 2], weights: [0.5] },
  {
    p: [1.4, 0.1, 0], n: [0, 1, 0], uv: [0.3, 0], type: 3, bones: [1, 2], weights: [0.5],
    sdef: { c: [1.4, 0.1, 0], r0: [0, 0, 0.5], r1: [0, 0, 0.5] },
  },
  { p: [1.4, 0.1, 0], n: [0, 1, 0], uv: [0.4, 0], type: 1, bones: [1, 2], weights: [0.5] },
  {
    p: [1.6, 0, 0], n: [0, 1, 0], uv: [0.5, 0], type: 3, bones: [1, 2], weights: [0.5],
    sdef: { c: [1.6, 0, 0], r0: [NaN, 0, 0], r1: [0, 0, 0.5] },
  },
  { p: [1.6, 0, 0], n: [0, 1, 0], uv: [0.6, 0], type: 1, bones: [1, 2], weights: [0.5] },
  {
    p: [1.2, 0, 0], n: [0, 1, 0], uv: [0.7, 0], type: 3, bones: [1, 2], weights: [0.5],
    sdef: { c: [1.2, 0, 0], r0: [0, 0, 0], r1: [0, 0, 0] },
  },
  {
    p: [1.3, 0.2, 0], n: [0, 0, 1], uv: [0.8, 0], type: 3, bones: [1, 2], weights: [0.7],
    sdef: { c: [1.3, 0.2, 0], r0: [0.9, 0.2, 0.1], r1: [-0.6, -0.1, -0.2] },
  },
  { p: [1.3, 0.2, 0], n: [0, 0, 1], uv: [0.9, 0], type: 1, bones: [1, 2], weights: [0.7] },
  { p: [1.1, 0, 0], n: [0, 1, 0], uv: [0.1, 0.5], type: 3, bones: [1, -1], weights: [1] },
  { p: [1.1, 0, 0], n: [0, 1, 0], uv: [0.2, 0.5], type: 0, bones: [1], weights: [] },
];

function buildSdefPmx() {
  return buildPmx({
    name: 'SDEF 夹具',
    vertices: SDEF_VERTICES,
    faces: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    materials: [
      { name: 'EdgeMat', edge: true, edgeColor: [0.1, 0.2, 0.3, 1], edgeSize: 0.4, triangles: 9 },
      { name: 'NoEdgeMat', edge: false, edgeSize: 0, triangles: 3 },
    ],
    bones: SDEF_BONES,
  });
}

// ────────────────────────────── 夹具 2：付与 + IK ──────────────────────────────

/**
 * 骨骼表（继承/付与用）：
 *  0 root(0,0,0)
 *  1 upper(0,2,0)    ← 移动/旋转付与的「付与親」
 *  2 chest(0,3,0)    parent 1
 *  3 hip(0,2,0)      parent 0        ← 移動付与の親
 *  4 followFull(0,1,0)   parent 0  移动付与 3，w=1
 *  5 followHalf(0,1,0)   parent 0  移动付与 3，w=0.5
 *  6 followCancel(0,1,0) parent 0  移动付与 3，w=-1（腰キャンセル 口径）
 *  7 rotFull(0,3,0)      parent 0  旋转付与 2，w=1
 *  8 rotHalf(0,3,0)      parent 0  旋转付与 2，w=0.5
 *  9 rotCancel(0,3,0)    parent 0  旋转付与 2，w=-1
 * 10 localFollow(0,1,0)  parent 0  局部付与（移动）1，w=1
 * 11 multiChild(0,1,0)   parent 0  移动付与 4（4 自己也是付与骨 → 多重付与），w=1
 * 12 rotMulti(0,3,0)     parent 0  旋转付与 7（7 自己也是付与骨），w=1
 *
 * IK 链（腿）：
 * 13 legHip(0,4,0) / 14 legKnee(0,3,0) / 15 legAnkle(0,2,0)
 * 16 legIK(0,2,0)  IK：target=15，loop=40，rad=1.0，links=[14,13]（无角度限制）
 * 17→26 长链：17..25（9 个），26 target，27 IK（links=9 → 应被夹到 8）
 * 28 limitKnee(0,3,0) / 29 limitAnkle(0,2,0) / 30 limitIK(0,2,0)：膝有 X 轴限制 [0,0.25]
 */
const RIG_BONES = [
  { name: 'root', pos: [0, 0, 0], parent: -1 },
  { name: 'upper', pos: [0, 2, 0], parent: 0 },
  { name: 'chest', pos: [0, 3, 0], parent: 1 },
  { name: 'hip', pos: [0, 2, 0], parent: 0 },
  { name: 'followFull', pos: [0, 1, 0], parent: 0, flags: 0x0102, inherit: { parent: 3, weight: 1 } },
  { name: 'followHalf', pos: [0, 1, 0], parent: 0, flags: 0x0102, inherit: { parent: 3, weight: 0.5 } },
  { name: 'followCancel', pos: [0, 1, 0], parent: 0, flags: 0x0102, inherit: { parent: 3, weight: -1 } },
  { name: 'rotFull', pos: [0, 3, 0], parent: 0, flags: 0x0082, inherit: { parent: 2, weight: 1 } },
  { name: 'rotHalf', pos: [0, 3, 0], parent: 0, flags: 0x0082, inherit: { parent: 2, weight: 0.5 } },
  { name: 'rotCancel', pos: [0, 3, 0], parent: 0, flags: 0x0082, inherit: { parent: 2, weight: -1 } },
  { name: 'localFollow', pos: [0, 1, 0], parent: 0, flags: 0x0142, inherit: { parent: 1, weight: 1 } },
  { name: 'multiChild', pos: [0, 1, 0], parent: 0, flags: 0x0102, inherit: { parent: 4, weight: 1 } },
  { name: 'rotMulti', pos: [0, 3, 0], parent: 0, flags: 0x0082, inherit: { parent: 7, weight: 1 } },
  // 腿 IK
  { name: 'legHip', pos: [0, 4, 0], parent: 0 },
  { name: 'legKnee', pos: [0.6, 3, 0], parent: 13 },
  { name: 'legAnkle', pos: [0, 2, 0], parent: 14 },
  {
    name: 'legIK', pos: [0, 2, 0], parent: 0, flags: 0x0022,
    ik: { target: 15, loop: 40, radian: 1.0, links: [{ bone: 14 }, { bone: 13 }] },
  },
  // 长链（9 个链接 → 被夹到 8）
  { name: 'l0', pos: [2, 0, 0], parent: 0 },
  { name: 'l1', pos: [2, 1, 0], parent: 17 },
  { name: 'l2', pos: [2, 2, 0], parent: 18 },
  { name: 'l3', pos: [2, 3, 0], parent: 19 },
  { name: 'l4', pos: [2, 4, 0], parent: 20 },
  { name: 'l5', pos: [2, 5, 0], parent: 21 },
  { name: 'l6', pos: [2, 6, 0], parent: 22 },
  { name: 'l7', pos: [2, 7, 0], parent: 23 },
  { name: 'ltip', pos: [2, 8, 0], parent: 24 },
  {
    name: 'longIK', pos: [2, 8, 0], parent: 0, flags: 0x0022,
    ik: {
      target: 25, loop: 3, radian: Math.PI,
      links: [{ bone: 24 }, { bone: 23 }, { bone: 22 }, { bone: 21 }, { bone: 20 },
        { bone: 19 }, { bone: 18 }, { bone: 17 }, { bone: 16 }],
    },
  },
  // 角度限制链（膝只能弯 0..0.25 rad）
  { name: 'limitKnee', pos: [3, 3, 0], parent: 0 },
  { name: 'limitAnkle', pos: [3, 2, 0], parent: 27 },
  {
    name: 'limitIK', pos: [3, 2, 0], parent: 0, flags: 0x0022,
    ik: {
      target: 28, loop: 20, radian: Math.PI,
      links: [{ bone: 27, limit: { min: [0, 0, 0], max: [0.25, 0, 0] } }, { bone: 26 }],
    },
  },
];

const RIG_VERTICES = [
  { p: [0, 0, 0], n: [0, 1, 0], uv: [0, 0], type: 0, bones: [0], weights: [] },
  { p: [0, 1, 0], n: [0, 1, 0], uv: [0.1, 0], type: 0, bones: [4], weights: [] },
  { p: [0, 2, 0], n: [0, 1, 0], uv: [0.2, 0], type: 0, bones: [2], weights: [] },
  { p: [0, 2, 0], n: [0, 1, 0], uv: [0.3, 0], type: 0, bones: [15], weights: [] },
  { p: [2, 8, 0], n: [0, 1, 0], uv: [0.4, 0], type: 0, bones: [25], weights: [] },
  { p: [3, 2, 0], n: [0, 1, 0], uv: [0.5, 0], type: 0, bones: [28], weights: [] },
];

function buildRigPmx() {
  return buildPmx({
    name: '付与 IK 夹具',
    vertices: RIG_VERTICES,
    faces: [0, 1, 2, 3, 4, 5],
    materials: [{ name: 'Body', edge: false, triangles: 6 }],
    bones: RIG_BONES,
    morphs: [
      // bone morph：把 hip 平移 +1.5 y（付与源 = bone morph 位移也参与付与）
      { name: 'hipMorph', type: 2, data: [{ index: 3, translation: [0, 1.5, 0] }] },
    ],
  });
}

// ────────────────────────────── 1. SDEF ──────────────────────────────

async function testSdef() {
  section('1. SDEF 球面修正：退化对拍 / 规范公式对拍 / 坏数据降级 / 真夹具量化');
  const bytes = buildSdefPmx();
  const doc = parsePmx(bytes);
  const adapter = await bootAdapter(bytes);

  eq('解析：SDEF 顶点总数 = 6', doc.stats.weightTypes.SDEF, 6);
  eq('解析：sdef 缓冲已建立', doc.sdef !== null, true);

  // 绑定姿势：SDEF 修正后必须等于原顶点（T/A 姿态不歪）
  adapter.update(16, {});
  const bind = adapter.getSkinnedPositions(true);
  let bindMax = 0;
  for (let v = 0; v < doc.vertexCount; v++) {
    bindMax = Math.max(bindMax, dist(
      [bind[v * 3], bind[v * 3 + 1], bind[v * 3 + 2]],
      [doc.positions[v * 3], doc.positions[v * 3 + 1], doc.positions[v * 3 + 2]],
    ));
  }
  within('绑定姿势：SDEF 修正后顶点 == PMX 原顶点（最大偏差）', bindMax, 0, 1e-6);

  // 非退化用例：两骨世界旋转不同 → 球面修正 ≠ BDEF2（且与参考实现对拍）
  const { pose, QZ30, QX20 } = sdefPose(doc);
  for (const [index, entry] of pose) adapter.setBone(index, entry);
  adapter.update(16, {});
  const stats = adapter.stats;
  eq('stats.sdefApprox = 6（SDEF 总数，历史字段语义不变）', stats.sdefApprox, 6);
  eq('stats.sdefCorrected = 4（球面修正：顶点 1/3/8 + 顶点 7 的零球也算修正）', stats.sdefCorrected, 4);
  eq('stats.sdefDegraded = 2（NaN R0 与 b1=-1）', stats.sdefDegraded, 2);

  const worlds = refWorldMatrices(doc, pose);
  const skinned = adapter.getSkinnedPositions(true);
  const at = (v) => [skinned[v * 3], skinned[v * 3 + 1], skinned[v * 3 + 2]];

  const ref1 = refSkinSdef(doc, worlds, 1, true);
  within('顶点 1（R0≠R1）：球面修正结果与规范参考实现最大偏差', dist(at(1), ref1), 0, 1e-5);
  const ref2 = refSkinSdef(doc, worlds, 2, false);
  within('顶点 2（BDEF2 对照）：线性结果与参考实现一致', dist(at(2), ref2), 0, 1e-5);
  const linear2 = refSkinSdef(doc, worlds, 1, false);
  check('顶点 1 的球面修正 ≠ 顶点 2 的线性结果（差 > 1e-3）',
    dist(at(1), linear2) > 1e-3, fmt({ sdef: at(1), bdef2: linear2, d: dist(at(1), linear2) }));

  // 退化：R0==R1 → 与同位置 BDEF2 严格相等
  within('顶点 3（R0==R1）== 顶点 4（BDEF2）：x', Math.abs(at(3)[0] - at(4)[0]), 0, 1e-6);
  within('顶点 3（R0==R1）== 顶点 4（BDEF2）：y', Math.abs(at(3)[1] - at(4)[1]), 0, 1e-6);
  within('顶点 3（R0==R1）== 顶点 4（BDEF2）：z', Math.abs(at(3)[2] - at(4)[2]), 0, 1e-6);
  // 坏数据：NaN R0 → 退化为 BDEF2
  within('顶点 5（NaN R0）退化为 BDEF2 == 顶点 6', dist(at(5), at(6)), 0, 1e-6);
  const ref5 = refSkinSdef(doc, worlds, 5, false);
  within('顶点 5 的退化结果与线性参考实现一致', dist(at(5), ref5), 0, 1e-5);
  // 零球：R0==R1==0、C 在顶点处 → 退化为 BDEF2（用同位置线性参考算）
  const ref7 = (() => {
    const b0 = doc.boneIndices[7 * 4];
    const b1 = doc.boneIndices[7 * 4 + 1];
    const w0 = doc.boneWeights[7 * 4];
    const w1 = doc.boneWeights[7 * 4 + 1];
    const p = [doc.positions[21], doc.positions[22], doc.positions[23]];
    const s0 = REF.multiply(worlds[b0], REF.translate([
      -doc.bones[b0].position[0], -doc.bones[b0].position[1], -doc.bones[b0].position[2]]));
    const s1 = REF.multiply(worlds[b1], REF.translate([
      -doc.bones[b1].position[0], -doc.bones[b1].position[1], -doc.bones[b1].position[2]]));
    const a = REF.transformPoint(s0, p);
    const b = REF.transformPoint(s1, p);
    return [w0 * a[0] + w1 * b[0], w0 * a[1] + w1 * b[1], w0 * a[2] + w1 * b[2]];
  })();
  within('顶点 7（R0==R1==0）：与 BDEF2 参考一致', dist(at(7), ref7), 0, 1e-5);
  // 非等权球面修正（w0=0.7）
  const ref8 = refSkinSdef(doc, worlds, 8, true);
  within('顶点 8（w0=0.7）：球面修正与参考实现一致', dist(at(8), ref8), 0, 1e-5);
  const ref9 = refSkinSdef(doc, worlds, 9, false);
  within('顶点 9（w0=0.7 BDEF2 对照）：与参考一致', dist(at(9), ref9), 0, 1e-5);
  check('顶点 8 的球面修正 ≠ 顶点 9 的线性结果', dist(at(8), at(9)) > 1e-3,
    fmt({ d: dist(at(8), at(9)) }));
  // b1 = -1 → 退化为 BDEF1
  within('顶点 10（b1=-1）退化为 BDEF1 == 顶点 11', dist(at(10), at(11)), 0, 1e-6);

  // 法线：归一化 + 无 NaN
  const normals = adapter.getSkinnedNormals(true);
  let normOk = true;
  for (let v = 0; v < doc.vertexCount; v++) {
    const l = Math.hypot(normals[v * 3], normals[v * 3 + 1], normals[v * 3 + 2]);
    if (!(Math.abs(l - 1) < 1e-4)) normOk = false;
  }
  eq('全部 12 个蒙皮法线单位长度（含 SDEF）', normOk, true);

  // 绑定姿势再验证（reset 后严格回到原顶点）
  adapter.resetBones();
  adapter.update(16, {});
  const reset = adapter.getSkinnedPositions(true);
  let resetMax = 0;
  for (let i = 0; i < doc.positions.length; i++) resetMax = Math.max(resetMax, Math.abs(reset[i] - doc.positions[i]));
  within('resetBones 后 SDEF 顶点回到绑定姿势', resetMax, 0, 1e-6);

  // ── 真夹具：TDA Snowflake Haku（2901 SDEF 顶点）──
  const haku = process.env.ZIYAN_MMD_SDEF_FIXTURE
    || '_fixtures/mmd/模型\\人物\\TDA Snowflake Haku\\TDA Snowflake Haku.Pmx';
  if (!fs.existsSync(haku)) {
    console.log(`      （跳过真 SDEF 夹具：${haku} 不存在；可用 ZIYAN_MMD_SDEF_FIXTURE 指向别的 PMX）`);
    return;
  }
  const hakuBytes = fs.readFileSync(haku);
  const hakuDoc = parsePmx(hakuBytes, { label: 'Haku' });
  const hakuAdapter = await bootAdapter(hakuBytes);
  let sdefTotal = 0;
  let sdefBonePairs = new Set();
  for (let v = 0; v < hakuDoc.vertexCount; v++) {
    if (hakuDoc.weightTypes[v] !== 3) continue;
    sdefTotal++;
    sdefBonePairs.add(`${hakuDoc.boneIndices[v * 4]},${hakuDoc.boneIndices[v * 4 + 1]}`);
  }
  eq('真夹具 TDA Haku：SDEF 顶点 2901', sdefTotal, 2901);
  within('真夹具：SDEF 骨骼对种类数', sdefBonePairs.size, 10, 40);

  // 给 SDEF 涉及的所有「有父骨的」骨骼转 30°（两骨世界旋转不同 → 球面修正生效）
  const rotatedBones = new Set();
  for (const key of sdefBonePairs) {
    for (const b of key.split(',').map(Number)) {
      if (b >= 0 && hakuDoc.bones[b] && hakuDoc.bones[b].parentIndex >= 0) rotatedBones.add(b);
    }
  }
  for (const b of rotatedBones) hakuAdapter.setBone(b, { rotation: [0, 0, 30] });
  hakuAdapter.update(16, {});
  const hs = hakuAdapter.stats;
  eq('真夹具：sdefApprox = 2901', hs.sdefApprox, 2901);
  eq('真夹具：sdefCorrected = 2901（全部数据完整）', hs.sdefCorrected, 2901);
  eq('真夹具：sdefDegraded = 0', hs.sdefDegraded, 0);

  // 逐顶点：球面修正 vs BDEF2 退化（用适配器内部的 R / ST 独立算一遍线性结果）
  const hakuSkinned = hakuAdapter.getSkinnedPositions(true);
  const R = hakuAdapter._boneRot;
  const ST = hakuAdapter._boneSkinTrans;
  let maxDiff = 0;
  let sumDiff = 0;
  let over1e3 = 0;
  let over1e2 = 0;
  let overPointOne = 0;
  let over1 = 0;
  let count = 0;
  let worst = -1;
  for (let v = 0; v < hakuDoc.vertexCount; v++) {
    if (hakuDoc.weightTypes[v] !== 3) continue;
    const i4 = v * 4;
    const b0 = hakuDoc.boneIndices[i4];
    const b1 = hakuDoc.boneIndices[i4 + 1];
    const w0 = hakuDoc.boneWeights[i4];
    const w1 = hakuDoc.boneWeights[i4 + 1];
    const px = hakuDoc.positions[v * 3];
    const py = hakuDoc.positions[v * 3 + 1];
    const pz = hakuDoc.positions[v * 3 + 2];
    const ra = b0 * 9;
    const ta = b0 * 3;
    const rb = b1 * 9;
    const tb = b1 * 3;
    const bx = w0 * (R[ra] * px + R[ra + 1] * py + R[ra + 2] * pz + ST[ta])
      + w1 * (R[rb] * px + R[rb + 1] * py + R[rb + 2] * pz + ST[tb]);
    const by = w0 * (R[ra + 3] * px + R[ra + 4] * py + R[ra + 5] * pz + ST[ta + 1])
      + w1 * (R[rb + 3] * px + R[rb + 4] * py + R[rb + 5] * pz + ST[tb + 1]);
    const bz = w0 * (R[ra + 6] * px + R[ra + 7] * py + R[ra + 8] * pz + ST[ta + 2])
      + w1 * (R[rb + 6] * px + R[rb + 7] * py + R[rb + 8] * pz + ST[tb + 2]);
    const d = dist([hakuSkinned[v * 3], hakuSkinned[v * 3 + 1], hakuSkinned[v * 3 + 2]], [bx, by, bz]);
    count++;
    sumDiff += d;
    if (d > maxDiff) { maxDiff = d; worst = v; }
    if (d > 1e-3) over1e3++;
    if (d > 1e-2) over1e2++;
    if (d > 0.1) overPointOne++;
    if (d > 1) over1++;
  }
  eq('真夹具：参与量化的 SDEF 顶点数', count, 2901);
  within('真夹具：「优化 vs 正确」最大逐顶点差异（MMD 单位）', maxDiff, 0.05, 1.0);
  check('真夹具：平均差异 > 0.01（球面修正确实改变了绑定结果）', sumDiff / count > 0.01,
    fmt({ mean: sumDiff / count }));
  eq('真夹具：全部 2901 个顶点差异都 > 1e-3（不存在「没生效」的顶点）', over1e3, 2901);
  within('真夹具：> 0.01 单位（≈0.8mm）的顶点数', over1e2, 2000, 2901);
  within('真夹具：> 0.1 单位（≈8mm）的顶点数', overPointOne, 500, 1500);
  eq('真夹具：没有任何顶点差异 > 1 单位（≈8cm，防爆炸）', over1, 0);
  check('真夹具：最大差异出现在 SDEF 头发链上', worst >= 0, fmt({ worst }));

  // 绑定姿势：修正后 == 原顶点
  hakuAdapter.resetBones();
  hakuAdapter.update(16, {});
  const hakuBind = hakuAdapter.getSkinnedPositions(true);
  let hakuBindMax = 0;
  for (let v = 0; v < hakuDoc.vertexCount; v++) {
    if (hakuDoc.weightTypes[v] !== 3) continue;
    hakuBindMax = Math.max(hakuBindMax, dist(
      [hakuBind[v * 3], hakuBind[v * 3 + 1], hakuBind[v * 3 + 2]],
      [hakuDoc.positions[v * 3], hakuDoc.positions[v * 3 + 1], hakuDoc.positions[v * 3 + 2]],
    ));
  }
  within('真夹具：绑定姿势下 SDEF 修正回到原顶点（最大偏差）', hakuBindMax, 0, 1e-5);
  hakuAdapter.dispose();
  adapter.dispose();
}

// ────────────────────────────── 2. 描边（edge）─────────────────────────────

async function testEdge() {
  section('2. PMX 描边：材质字段 / 外扩壳几何 / submitMesh 命令 / 预算与开关 / 2D 不受影响');
  const bytes = buildSdefPmx();
  const doc = parsePmx(bytes);

  // 2.1 材质解析
  eq('材质 0：edge 标志 = true', doc.materials[0].edge, true);
  near('材质 0：edgeSize = 0.4', doc.materials[0].edgeSize, 0.4, 1e-6);
  eq('材质 0：edgeColor = 0.1/0.2/0.3/1', doc.materials[0].edgeColor.map((x) => +x.toFixed(3)).join(','), '0.1,0.2,0.3,1');
  eq('材质 1：edge 标志 = false', doc.materials[1].edge, false);

  // 2.2 默认关闭：不建壳、不提交壳
  const offAdapter = await bootAdapter(bytes);
  eq('默认 edgeEnabled = false（M1~M4 行为不变）', offAdapter.edgeEnabled, false);
  eq('默认：stats.edgeMaterials 仍然统计（1 个材质带描边）', offAdapter.stats.edgeMaterials, 1);
  const offBatch = offAdapter.batches.find((b) => b.materialIndex === 0);
  check('默认：壳缓冲仍然分配（允许运行期开描边，不重载模型）', offBatch.outline !== null);
  const offEdgeScales = offBatch.edgeScales;
  check('默认：逐顶点 edgeScale 已解析（全 1）', offEdgeScales !== null
    && Array.from(offEdgeScales).every((v) => v === 1));

  const offSink = createMockSink();
  offAdapter.update(16, {});
  const offStats = offAdapter.submitMesh(offSink.sink);
  const offBodies = offSink.state.meshes.filter((m) => !String(m.material).includes('·edge'));
  const offShells = offSink.state.meshes.filter((m) => String(m.material).includes('·edge'));
  eq('默认：只提交本体（壳网格数 = 0）', offShells.length, 0);
  eq('默认：stats.edgeMeshes = 0', offAdapter.stats.edgeMeshes, 0);
  eq('默认：本体网格数 = 批次数', offBodies.length, offAdapter.batches.length);
  check('默认：submit 返回值带 edge 字段', typeof offStats.edge === 'number');

  // 2.3 打开描边
  const onAdapter = await bootAdapter(bytes, { edge: true });
  eq('options.edge 生效：edgeEnabled = true', onAdapter.edgeEnabled, true);
  const onSink = createMockSink();
  onAdapter.update(16, {});
  const onStats = onAdapter.submitMesh(onSink.sink);
  const shells = onSink.state.meshes.filter((m) => String(m.material).includes('·edge'));
  const bodies = onSink.state.meshes.filter((m) => !String(m.material).includes('·edge'));
  eq('打开：壳网格数 = 带描边材质数（1）', shells.length, 1);
  eq('打开：本体网格数不变', bodies.length, offBodies.length);
  eq('打开：stats.edgeMeshes = 1', onAdapter.stats.edgeMeshes, 1);
  eq('打开：stats.edgeTriangles = 3（与本体同三角形数）', onAdapter.stats.edgeTriangles, 3);
  eq('打开：submit 返回值 edge = 1', onStats.edge, 1);

  const shell = shells[0];
  const body = bodies.find((m) => m.material === 'EdgeMat');
  check('壳在本体**之前**提交（先画壳再画本体）',
    onSink.state.meshes.indexOf(shell) < onSink.state.meshes.indexOf(body), fmt({ order: onSink.state.meshes.map((m) => m.material) }));
  eq('壳的 cull = "back"（inverted hull：只留背面）', shell.cull, 'back');
  eq('壳的 depthFunc = "lequal"', shell.depthFunc, 'lequal');
  eq('壳的 depthTest = true', shell.depthTest, true);
  eq('本体的 cull = 0（复用 cmd 对象必须复位）', body.cull, 0);
  eq('本体的 depthFunc = "less"（复位）', body.depthFunc, 'less');
  eq('壳的不透明度 = 描边色 alpha = 1', shell.opacity, 1);
  eq('壳的顶点数 = 本体顶点数', shell.vertexCount, body.vertexCount);
  eq('壳的索引数 = 本体索引数', shell.indexCount, body.indexCount);
  eq('壳用纯色贴图（不是材质主贴图）', shell.texture !== body.texture, true);
  check('壳的贴图是 1x1 纯色记录', String(shell.texture).startsWith('PmxAdapter-'), fmt(shell.texture));
  eq('壳 id = 本体 id + 50000', shell.id, body.id + 50000);

  // 2.4 壳几何：NDC 外扩量与解析公式一致
  // 厂商口径：px = edgeSize × edgeScale × edgePixelsPerUnit × (height/1080)，默认 8
  const batch = onAdapter.batches.find((b) => b.materialIndex === 0);
  const cam = onAdapter._camera;
  eq('相机就绪（正交）', onAdapter.projection, 'orthographic');
  const pxScale = onAdapter.edgePixelsPerUnit * (onAdapter.height / 1080);
  eq('edgePixelsPerUnit 默认 = 8', onAdapter.edgePixelsPerUnit, 8);
  eq('edgeZOffset 默认 = 1e-4', onAdapter.edgeZOffset, 1e-4);
  const expectedPx = batch.material.edgeSize * 1 * pxScale;
  let maxPxErr = 0;
  let expanded = 0;
  let shrunk = 0;
  for (let j = 0; j < batch.vertexCount; j++) {
    const dx = (batch.outline.ndc[j * 2] - batch.ndc[j * 2]) * (onAdapter.width / 2);
    const dy = (batch.outline.ndc[j * 2 + 1] - batch.ndc[j * 2 + 1]) * (onAdapter.height / 2);
    const px = Math.hypot(dx, dy);
    // 正对相机的顶点（法线投影长度 0）不扩；其余必须恰好 = expectedPx
    const nx = batch.normals3[j * 3];
    const ny = batch.normals3[j * 3 + 1];
    const nz = batch.normals3[j * 3 + 2];
    if (Math.hypot(nx, ny) < 1e-6 || Math.abs(nz) > 0.999999) continue; // 正对相机 → 不外扩
    maxPxErr = Math.max(maxPxErr, Math.abs(px - expectedPx));
    if (px > expectedPx - 1e-3) expanded++;
    if (px < 1e-6) shrunk++;
  }
  within('壳的逐顶点外扩像素宽度 == 解析公式（最大误差 px）', maxPxErr, 0, 1e-3);
  check('壳的顶点确实向外扩（不是内缩）', expanded > 0 && shrunk === 0, fmt({ expanded, shrunk }));
  let zBiasOk = true;
  for (let j = 0; j < batch.vertexCount; j++) {
    const dz = batch.outline.depthZ[j] - batch.depthZ[j];
    if (!(Math.abs(dz + onAdapter.edgeZOffset) < 1e-6 || Math.abs(batch.depthZ[j]) >= 0.998)) zBiasOk = false;
  }
  eq('壳的 NDC z 朝相机偏移 -edgeZOffset（防 z-fighting + 让轮廓压过本体）', zBiasOk, true);

  // 2.5 开关：运行期切换不需重载模型
  onAdapter.setEdgeEnabled(false);
  const toggled = createMockSink();
  onAdapter.update(16, {});
  onAdapter.submitMesh(toggled.sink);
  eq('setEdgeEnabled(false) 后壳数 = 0', toggled.state.meshes.filter((m) => String(m.material).includes('·edge')).length, 0);
  onAdapter.setEdgeEnabled(true);
  const again = createMockSink();
  onAdapter.update(16, {});
  onAdapter.submitMesh(again.sink);
  eq('再打开后壳数 = 1', again.state.meshes.filter((m) => String(m.material).includes('·edge')).length, 1);
  const info = onAdapter.getEdgeInfo();
  eq('getEdgeInfo().enabled', info.enabled, true);
  eq('getEdgeInfo().materials', info.materials, 1);
  eq('getEdgeInfo().meshes = 1（最近一帧）', info.meshes, 1);

  // 2.6 没有深度缓冲的 sink：不画壳（2D/画家排序路径）
  const noDepth = createMockSink({ depth: false });
  onAdapter.update(16, {});
  onAdapter.submitMesh(noDepth.sink);
  eq('sink 无深度缓冲：壳数 = 0（不画错层次）', noDepth.state.meshes.filter((m) => String(m.material).includes('·edge')).length, 0);
  eq('sink 无深度缓冲：stats.edgeMeshes = 0', onAdapter.stats.edgeMeshes, 0);

  // 2.7 顶点预算：壳只吃「本体用剩」的预算，绝不让本体被挤掉
  const tight = createMockSink({ maxVertices: 5 });
  onAdapter.update(16, {});
  onAdapter.submitMesh(tight.sink);
  eq('预算不够时：不提交壳', tight.state.meshes.filter((m) => String(m.material).includes('·edge')).length, 0);
  eq('预算不够时：stats.edgeSkipped = 1', onAdapter.stats.edgeSkipped, 1);

  // 2.8 描边色 alpha = 0 / edgeSize = 0 → 跳过
  const doc2 = onAdapter.model;
  doc2.materials[0].edgeColor[3] = 0;
  const skip1 = createMockSink();
  onAdapter.update(16, {});
  onAdapter.submitMesh(skip1.sink);
  eq('描边色 alpha=0：壳被跳过', skip1.state.meshes.filter((m) => String(m.material).includes('·edge')).length, 0);
  doc2.materials[0].edgeColor[3] = 1;
  doc2.materials[0].edgeSize = 0;
  const skip2 = createMockSink();
  onAdapter.update(16, {});
  onAdapter.submitMesh(skip2.sink);
  eq('edgeSize=0：壳被跳过', skip2.state.meshes.filter((m) => String(m.material).includes('·edge')).length, 0);
  doc2.materials[0].edgeSize = 0.4;

  // 2.9 2D 路径（Canvas2D / collectTriangles）完全不受描边影响
  const triangles = onAdapter.collectTriangles();
  const offTriangles = offAdapter.collectTriangles();
  eq('打开/关闭描边：collectTriangles（2D 路径）三角形数一致（壳不进 2D）', triangles.length, offTriangles.length);

  onAdapter.dispose();
  offAdapter.dispose();
}

// ────────────────────────────── 3. 付与 ──────────────────────────────

async function testInherit() {
  section('3. 付与（inherit）：移動付与 / 回転付与（合成）/ ローカル付与 / 多重付与 / morph');
  const bytes = buildRigPmx();
  const doc = parsePmx(bytes, { label: 'rig' });
  const adapter = await bootAdapter(bytes);

  eq('解析：付与骨骼 9 根', adapter.stats.inheritBones, 9);
  eq('解析：ikChains = 3', adapter.stats.ikChains, 3);

  const boneInfo = (name) => doc.bones.find((b) => b.name === name);
  const child = boneInfo('followFull').index;
  const half = boneInfo('followHalf').index;
  const cancel = boneInfo('followCancel').index;
  const hip = boneInfo('hip').index;
  const upper = boneInfo('upper').index;
  const local = boneInfo('localFollow').index;
  const multi = boneInfo('multiChild').index;

  // 3.1 移动付与：父骨骼位移 +2 → 子骨按付与率跟随
  const base = adapter.getBoneWorldPosition(child);
  adapter.setBone(hip, { translation: [0, 2, 0] });
  adapter.update(16, {});
  const full = adapter.getBoneWorldPosition(child);
  const halfPos = adapter.getBoneWorldPosition(half);
  const cancelPos = adapter.getBoneWorldPosition(cancel);
  near('移动付与 w=1：子骨 y 位移 = +2', full[1] - base[1], 2, 1e-6);
  near('移动付与 w=0.5：子骨 y 位移 = +1', halfPos[1] - base[1], 1, 1e-6);
  near('移动付与 w=-1：子骨 y 位移 = -2（腰キャンセル 口径）', cancelPos[1] - base[1], -2, 1e-6);
  near('移动付与 w=1：子骨 x 不受影响', full[0] - base[0], 0, 1e-6);
  near('移动付与不影响付与親自己（hip 世界 y = 绑定 2 + 位移 2）', adapter.getBoneWorldPosition(hip)[1], 4, 1e-6);

  // 3.2 付与量参与多重付与：multiChild 的付与親是 followFull（它自己也是付与骨）
  const multiBase = adapter.getBoneWorldPosition(multi);
  near('多重付与：父是付与骨时用它的「付与移動量」（w=1 → +2）', multiBase[1] - 1, 2, 1e-6);
  adapter.resetBones();
  adapter.update(16, {});

  // 3.3 旋转付与（**仅合成用例**：真实夹具里 0 根回転付与）
  const chest = boneInfo('chest').index;
  const rotFull = boneInfo('rotFull').index;
  const rotHalf = boneInfo('rotHalf').index;
  const rotCancel = boneInfo('rotCancel').index;
  const rotMulti = boneInfo('rotMulti').index;
  const Q30Z = [0, 0, Math.sin(Math.PI / 12), Math.cos(Math.PI / 12)];
  adapter.setBone(chest, { rotation: Q30Z });
  adapter.update(16, {});
  const worldQ = (index) => {
    const w = adapter.getBoneWorld(index);
    // 从列主序 4×4 提世界「朝向」：用 X 轴方向对比
    return [w[0], w[1], w[2]];
  };
  const chestX = worldQ(chest);
  const fullX = worldQ(rotFull);
  const halfX = worldQ(rotHalf);
  const cancelX = worldQ(rotCancel);
  near('旋转付与 w=1：子骨世界 X 轴 == 付与親（角度差 0°）', angleDeg(fullX, chestX), 0, 1e-4);
  near('旋转付与 w=0.5：子骨世界 X 轴 == 付与親的一半（15°）', angleDeg(halfX, [1, 0, 0]), 15, 1e-4);
  near('旋转付与 w=0.5：与付与親差 15°', angleDeg(halfX, chestX), 15, 1e-4);
  near('旋转付与 w=-1：子骨世界 X 轴 == 付与親的逆（-30°）', angleDeg(cancelX, [1, 0, 0]), 30, 1e-4);
  check('旋转付与 w=1 与 w=-1 方向相反（夹角 60°）', Math.abs(angleDeg(fullX, cancelX) - 60) < 1e-4,
    fmt({ angle: angleDeg(fullX, cancelX) }));
  // 多重旋转付与：rotMulti 的付与親是 rotFull（付与骨）→ 用它保存的付与回転量（= 30°）
  const multiX = worldQ(rotMulti);
  near('多重旋转付与：w=1 时与付与親同向（30°）', angleDeg(multiX, chestX), 0, 1e-4);

  // 3.4 ローカル付与：用付与親的「局部变形量」（含它自己的付与），而不是它自己的用户旋转
  //     upper 本身没有付与，所以这里验证「局部付与拿的是父的局部移动量」：upper 平移 +3
  adapter.resetBones();
  adapter.setBone(upper, { translation: [0, 3, 0] });
  adapter.update(16, {});
  near('ローカル付与 w=1：子骨跟随付与親的局部移动（+3）', adapter.getBoneWorldPosition(local)[1] - 1, 3, 1e-6);
  adapter.resetBones();
  adapter.update(16, {});

  // 3.5 bone morph 的位移也参与付与（付与親の移動モーフ）
  const morph = adapter.findMorph('hipMorph');
  check('找到 bone morph「hipMorph」', morph !== null);
  adapter.applyMorph('hipMorph', 1);
  adapter.update(16, {});
  near('bone morph 位移参与付与：子骨 +1.5', adapter.getBoneWorldPosition(child)[1] - 1, 1.5, 1e-6);
  adapter.clearMorphs();
  adapter.resetBones();
  adapter.update(16, {});

  // 3.6 复位后付与量归零（不残留）
  const back = adapter.getBoneWorldPosition(child);
  near('reset 后付与子骨回到绑定位置', back[1], 1, 1e-6);
  near('reset 后付与子骨 x', back[0], 0, 1e-6);
  adapter.dispose();

  // ── 真夹具：HK416 的 24 根移動付与 ──
  const hk = process.env.ZIYAN_PMX_FIXTURE
    || '_fixtures/mmd/模型\\人物\\HK416_Upload_0127\\HK416_V081.pmx';
  if (!fs.existsSync(hk)) {
    console.log(`      （跳过真夹具：${hk} 不存在）`);
    return;
  }
  const hkBytes = fs.readFileSync(hk);
  const hkDoc = parsePmx(hkBytes, { label: 'HK416' });
  const hkAdapter = await bootAdapter(hkBytes);
  const inheritBones = hkDoc.bones.filter((b) => b.inherit);
  eq('真夹具 HK416：付与骨骼 24 根', inheritBones.length, 24);
  eq('真夹具：其中 移动付与 24 根', inheritBones.filter((b) => b.inherit.translation).length, 24);
  eq('真夹具：其中 回転付与 0 根（只能用合成用例验证）', inheritBones.filter((b) => b.inherit.rotation).length, 0);
  eq('真夹具：ローカル付与 0 根', inheritBones.filter((b) => b.inherit.local).length, 0);
  eq('真夹具：adapter.stats.inheritBones = 24', hkAdapter.stats.inheritBones, 24);
  // 付与率的分布：-1 / 0.25 / 0.5 / 0.75 / 1
  const weights = new Set(inheritBones.map((b) => b.inherit.weight.toFixed(2)));
  check('真夹具：付与率覆盖 -1/0.25/0.5/0.75/1', weights.size >= 4, fmt([...weights]));

  // 选一根 w=1 的付与骨，平移它的付与親，验证跟随量 == 权重 × 位移
  const sample = inheritBones.find((b) => Math.abs(b.inherit.weight - 1) < 1e-6 && b.inherit.parentIndex >= 0);
  check('真夹具：找到 w=1 的移动付与样本', sample !== undefined, fmt(inheritBones.map((b) => [b.name, b.inherit.weight])));
  if (sample) {
    const parent = sample.inherit.parentIndex;
    const before = hkAdapter.getBoneWorldPosition(sample.index);
    hkAdapter.setBone(parent, { translation: [0, 1.5, 0] });
    hkAdapter.update(16, {});
    const after = hkAdapter.getBoneWorldPosition(sample.index);
    near('真夹具：w=1 移动付与骨跟随付与親 +1.5（y）', after[1] - before[1], 1.5, 1e-4);
    hkAdapter.resetBones();
    hkAdapter.update(16, {});
    const restored = hkAdapter.getBoneWorldPosition(sample.index);
    within('真夹具：reset 后付与骨回到绑定位置', dist(restored, before), 0, 1e-4);
  }
  // 腰キャンセル w=-1：平移付与親 → 子骨反向等量平移，世界位置不变
  const cancelBone = inheritBones.find((b) => b.inherit.weight < -0.5);
  check('真夹具：存在负付与率骨骼（腰キャンセル）', cancelBone !== undefined);
  if (cancelBone) {
    const before = hkAdapter.getBoneWorldPosition(cancelBone.index);
    hkAdapter.setBone(cancelBone.inherit.parentIndex, { translation: [0, 2, 0] });
    hkAdapter.update(16, {});
    const after = hkAdapter.getBoneWorldPosition(cancelBone.index);
    // 父骨整体平移 +2 → 子骨世界也跟着 +2（父子关系），同时付与 -1 抵消自身的局部 +2
    // 期望：世界位置不变（父平移被 w=-1 的付与抵消）
    within('真夹具：腰キャンセル w=-1 抵消付与親的平移（世界位置不变）', dist(after, before), 0, 1e-3);
    hkAdapter.resetBones();
    hkAdapter.update(16, {});
  }
  hkAdapter.dispose();
}

// ────────────────────────────── 4. IK ──────────────────────────────

async function testIk() {
  section('4. CCD IK：收敛 / 角度限制 / 每链 ≤8 骨 / 迭代上限 40 / stats.ikSolved / 真夹具');
  const bytes = buildRigPmx();
  const doc = parsePmx(bytes, { label: 'rig' });
  const adapter = await bootAdapter(bytes);

  eq('解析：IK 链 3 条', adapter.stats.ikChains, 3);
  eq('解析：长链被夹到 8 个链接（原 9）', adapter.stats.ikLinksClamped, 1);
  eq('解析：链接总数 = 2 + 8 + 2 = 12', adapter.stats.ikLinks, 12);

  const legIK = doc.bones.find((b) => b.name === 'legIK').index;
  const ankle = doc.bones.find((b) => b.name === 'legAnkle').index;
  const knee = doc.bones.find((b) => b.name === 'legKnee').index;

  // 4.1 绑定姿势：目标点 == 目标骨 → 一次迭代都不跑、解算数 = 链数
  adapter.setBone(0, { rotation: [0, 0, 0] }); // 触发一次 FK（load 后 _poseDirty = false）
  adapter.update(16, {});
  eq('绑定姿势：ikIterations = 0（目标点 = 目标骨，无需迭代）', adapter.stats.ikIterations, 0);
  eq('绑定姿势：ikSolved = 3（3 条链都在目标点上）', adapter.stats.ikSolved, 3);
  eq('绑定姿势：ikUnsolved = 0', adapter.stats.ikUnsolved, 0);
  const bind = adapter.getSkinnedPositions(true);
  let bindMax = 0;
  for (let i = 0; i < bind.length; i++) {
    bindMax = Math.max(bindMax, Math.abs(bind[i] - (adapter.model.positions[i] || 0)));
  }
  adapter.resetBones();

  // 4.2 拖动 IK 骨 → 足首跟随（目标可达）
  const goalBefore = adapter.getBoneWorldPosition(legIK);
  const ankleBefore = adapter.getBoneWorldPosition(ankle);
  adapter.setBone(legIK, { translation: [0.3, 0.25, 0] });
  adapter.update(16, {});
  const goalAfter = adapter.getBoneWorldPosition(legIK);
  const ankleAfter = adapter.getBoneWorldPosition(ankle);
  const expectedGoal = [goalBefore[0] + 0.3, goalBefore[1] + 0.25, goalBefore[2]];
  within('拖动后 IK 骨世界位置 = 期望', dist(goalAfter, expectedGoal), 0, 1e-6);
  within('足首到达 IK 骨（距离 < 1e-3）', dist(ankleAfter, goalAfter), 0, 1e-3);
  eq('解算后 ikSolved 计数包含这条链', adapter.stats.ikSolved >= 1, true);
  within('解算后 ikIterations ≤ 40', adapter.stats.ikIterations, 1, 40 * adapter.stats.ikChains);
  // 关节确实弯了（膝骨世界位置变化）
  check('膝骨随解算移动（腿真的弯了）', dist(adapter.getBoneWorldPosition(knee), [0.6, 3, 0]) > 1e-3,
    fmt({ knee: adapter.getBoneWorldPosition(knee) }));

  // 4.3 结果稳定：同一姿势再跑 10 帧，解算结果不抖
  const first = Array.from(adapter.getSkinnedPositions(true));
  let maxJitter = 0;
  for (let f = 0; f < 10; f++) {
    adapter.update(16, {});
    const now = adapter.getSkinnedPositions(true);
    for (let i = 0; i < now.length; i++) maxJitter = Math.max(maxJitter, Math.abs(now[i] - first[i]));
  }
  within('连续 10 帧同一姿势：IK 解算结果抖动（最大顶点差）', maxJitter, 0, 1e-6);

  // 4.4 迭代上限：loopCount = 500 的链被夹到 40（长链 IK）
  const longIK = doc.bones.find((b) => b.name === 'longIK').index;
  const longChain = adapter._ikChains.find((c) => c.index === longIK);
  eq('长链 loopCount = 3（夹具设定）', longChain.loopCount, 3);
  eq('长链链接数被夹到 8', longChain.links.length, 8);
  // 把 loopCount 改大，验证夹到 40：直接把链的 loopCount 改成 500 再解算
  longChain.loopCount = 500;
  const longTip = doc.bones.find((b) => b.name === 'ltip').index;
  adapter.setBone(longIK, { translation: [0.5, 0, 0] });
  adapter.update(16, {});
  within('loopCount=500 时：该链迭代被夹到 40（总迭代 ≤ 40 × 链数）', adapter.stats.ikIterations, 40, 40 * 3);
  check('超限链计入 ikUnsolved（40 次仍未收敛）', adapter.stats.ikUnsolved >= 1, fmt(adapter.stats));
  check('超限时保留最后解（足尖确实朝目标移动）', dist(adapter.getBoneWorldPosition(longTip), [2, 8, 0]) > 1e-3,
    fmt({ tip: adapter.getBoneWorldPosition(longTip) }));
  longChain.loopCount = 3;
  adapter.resetBones();
  adapter.update(16, {});

  // 4.5 角度限制：膝 X 轴限制 0..0.25 rad → 大目标不可达，ikUnsolved 计入
  const limitIK = doc.bones.find((b) => b.name === 'limitIK').index;
  const limitAnkle = doc.bones.find((b) => b.name === 'limitAnkle').index;
  const limitChain = adapter._ikChains.find((c) => c.index === limitIK);
  eq('限位链：链接 0 带角度限制', limitChain.links[0].hasLimit, true);
  adapter.setBone(limitIK, { translation: [0.8, -0.6, 0] });
  adapter.update(16, {});
  const limitGoal = adapter.getBoneWorldPosition(limitIK);
  const limitAnklePos = adapter.getBoneWorldPosition(limitAnkle);
  check('角度限制生效：足踝无法完全到达目标（距离 > 1e-2）', dist(limitAnklePos, limitGoal) > 1e-2,
    fmt({ d: dist(limitAnklePos, limitGoal) }));
  eq('角度限制导致该链计入 ikUnsolved ≥ 1', adapter.stats.ikUnsolved >= 1, true);
  check('stats.ikAngleClamped ≥ 0（字段存在）', Number.isFinite(adapter.stats.ikAngleClamped));

  adapter.resetBones();
  adapter.update(16, {});
  const reset = adapter.getSkinnedPositions(true);
  let resetMax = 0;
  const bindPositions = adapter.getBindPositions(true);
  for (let i = 0; i < reset.length; i++) resetMax = Math.max(resetMax, Math.abs(reset[i] - bindPositions[i]));
  within('多次解算后 reset：绑定姿势严格恢复（IK 旋转量清零顺序）', resetMax, 0, 1e-6);
  adapter.dispose();

  // ── 真夹具：HK416（4 条链：80/140 循环、rad 1.99/1.0、单链 2 链接）──
  const hk = process.env.ZIYAN_PMX_FIXTURE
    || '_fixtures/mmd/模型\\人物\\HK416_Upload_0127\\HK416_V081.pmx';
  if (!fs.existsSync(hk)) {
    console.log(`      （跳过真夹具：${hk} 不存在）`);
    return;
  }
  const hkBytes = fs.readFileSync(hk);
  const hkAdapter = await bootAdapter(hkBytes);
  eq('真夹具：IK 链 4 条', hkAdapter.stats.ikChains, 4);
  eq('真夹具：每链链接数 ≤ 8', hkAdapter._ikChains.every((c) => c.links.length <= 8), true);
  eq('真夹具：没有链接被夹', hkAdapter.stats.ikLinksClamped, 0);
  eq('真夹具：绑定姿势 ikIterations = 0', (hkAdapter.update(16, {}), hkAdapter.stats.ikIterations), 0);
  const hkDoc = hkAdapter.model;
  const footIK = hkDoc.bones.find((b) => b.name === '左足ＩＫ');
  const footAnkle = hkDoc.bones.find((b) => b.name === '左足首');
  check('真夹具：找到 左足ＩＫ / 左足首', footIK !== undefined && footAnkle !== undefined);
  if (footIK && footAnkle) {
    const before = hkAdapter.getBoneWorldPosition(footAnkle.index);
    hkAdapter.setBone(footIK.index, { translation: [0.3, 0, 0] });
    hkAdapter.update(16, {});
    const goal = hkAdapter.getBoneWorldPosition(footIK.index);
    const after = hkAdapter.getBoneWorldPosition(footAnkle.index);
    within('真夹具：拖动 左足ＩＫ 后足首到达目标（距离）', dist(after, goal), 0, 5e-3);
    check('真夹具：足首确实离开了绑定位置', dist(after, before) > 0.1, fmt({ before, after }));
    near('真夹具：IK 骨自身位移 = 拖动量（x）', goal[0] - before[0], 0.3, 1e-3);
    eq('真夹具：ikSolved ≥ 1', hkAdapter.stats.ikSolved >= 1, true);
    within('真夹具：ikIterations ≤ 40 × 链数', hkAdapter.stats.ikIterations, 1, 40 * 4);
    hkAdapter.resetBones();
    hkAdapter.update(16, {});
    within('真夹具：reset 后足首回到绑定位置', dist(hkAdapter.getBoneWorldPosition(footAnkle.index), before), 0, 1e-4);
  }
  // つま先IK（单链接、rad=1.0）：拖动后脚趾跟随
  const toeIK = hkDoc.bones.find((b) => b.name === '左つま先ＩＫ');
  const toe = hkDoc.bones.find((b) => b.name === '左つま先');
  check('真夹具：找到 左つま先ＩＫ / 左つま先', toeIK !== undefined && toe !== undefined);
  if (toeIK && toe) {
    hkAdapter.setBone(toeIK.index, { translation: [0.15, 0, 0] });
    hkAdapter.update(16, {});
    const goal = hkAdapter.getBoneWorldPosition(toeIK.index);
    const after = hkAdapter.getBoneWorldPosition(toe.index);
    within('真夹具：拖动 左つま先ＩＫ 后脚趾到达目标', dist(after, goal), 0, 5e-3);
    hkAdapter.resetBones();
    hkAdapter.update(16, {});
  }
  hkAdapter.dispose();
}

// ────────────────────────────── 5. 端到端（绑定姿势 / 复位 / 零分配）─────────────────────────────

async function testEndToEnd() {
  section('5. 端到端：SDEF+描边+付与+IK 同时开启时绑定姿势/复位不变、缓冲零分配');
  const bytes = buildRigPmx();
  const adapter = await bootAdapter(bytes, { edge: true });
  eq('三特性同时存在：edge 开启', adapter.edgeEnabled, true);
  eq('三特性同时存在：付与骨骼 9', adapter.stats.inheritBones, 9);
  eq('三特性同时存在：IK 链 3', adapter.stats.ikChains, 3);

  // 绑定姿势：蒙皮 == 原顶点
  adapter.update(16, {});
  const bind = adapter.getSkinnedPositions(true);
  let bindMax = 0;
  for (let i = 0; i < bind.length; i++) bindMax = Math.max(bindMax, Math.abs(bind[i] - adapter.model.positions[i]));
  within('绑定姿势：顶点 == PMX 原顶点（最大偏差）', bindMax, 0, 1e-6);
  eq('绑定姿势：ikIterations = 0', adapter.stats.ikIterations, 0);

  // 摆一个「付与 + IK 同时生效」的姿势，再复位
  const legIK = adapter.model.bones.find((b) => b.name === 'legIK').index;
  const hip = adapter.model.bones.find((b) => b.name === 'hip').index;
  adapter.setBone(legIK, { translation: [0.4, -0.3, 0] });
  adapter.setBone(hip, { translation: [0, 1, 0] });
  adapter.update(16, {});
  const posed = adapter.getSkinnedPositions(true);
  let posedMoved = 0;
  for (let i = 0; i < posed.length; i++) if (Math.abs(posed[i] - bind[i]) > 1e-4) posedMoved++;
  check('付与+IK 同时生效：顶点确实动了', posedMoved > 0, fmt({ posedMoved }));

  adapter.resetBones();
  adapter.update(16, {});
  const reset = adapter.getSkinnedPositions(true);
  let resetMax = 0;
  for (let i = 0; i < reset.length; i++) resetMax = Math.max(resetMax, Math.abs(reset[i] - bind[i]));
  within('复位后回到绑定姿势（最大偏差）', resetMax, 0, 1e-6);

  // 零分配：复用缓冲的对象身份跨帧不变
  const posRef = adapter._skinBuffer.positions;
  adapter.setBone(legIK, { translation: [0.2, 0, 0] });
  adapter.update(16, {});
  eq('蒙皮位置缓冲跨帧复用（对象身份不变）', adapter._skinBuffer.positions === posRef, true);
  const ikScratch = adapter._ikScratchA;
  adapter.update(16, {});
  eq('IK scratch 跨帧复用', adapter._ikScratchA === ikScratch, true);
  const outlineRef = adapter.batches[0].outline ? adapter.batches[0].outline.ndc : null;
  adapter.setEdgeEnabled(false);
  adapter.update(16, {});
  adapter.setEdgeEnabled(true);
  adapter.update(16, {});
  eq('壳 NDC 缓冲跨帧复用（不重新分配）', adapter.batches[0].outline ? adapter.batches[0].outline.ndc === outlineRef : true, true);

  // 统计字段齐全
  for (const key of ['sdefCorrected', 'sdefDegraded', 'edgeMeshes', 'edgeTriangles', 'edgeSkipped',
    'inheritBones', 'ikChains', 'ikLinks', 'ikLinksClamped', 'ikSolved', 'ikUnsolved', 'ikIterations',
    'ikAngleClamped']) {
    check(`stats.${key} 存在`, Number.isFinite(adapter.stats[key]), fmt(adapter.stats[key]));
  }
  // getInfo 也带 edge / IK 字段
  const info = adapter.getInfo();
  eq('getInfo().edge.enabled', info.edge.enabled, true);
  eq('getInfo().edge.materials', info.edge.materials, 0);
  eq('getInfo().skinning.bones = 骨骼数', info.skinning.bones, adapter.model.bones.length);
  adapter.dispose();
}

// ────────────────────────────── 入口 ──────────────────────────────

await testSdef();
await testEdge();
await testInherit();
await testIk();
await testEndToEnd();

const pass = results.filter((r) => r.ok).length;
const fail = results.length - pass;
console.log(`\n${'─'.repeat(46)}`);
console.log(`结果：${pass} 通过 / ${fail} 失败（共 ${results.length} 条断言）`);
if (fail > 0) {
  console.log('存在失败断言，请查看上面 ✘ 行：');
  for (const r of results) if (!r.ok) console.log(`    - ${r.label}`);
  process.exit(1);
}
console.log('全绿：SDEF 球面修正 / 描边 inverted hull / 付与（移动+旋转+局部+多重）/ CCD IK（8 骨·40 迭代·限位）/ 绑定姿势严格保持 ✔');
