#!/usr/bin/env node
/**
 * 自研引擎 · PMX 表情（材质 morph / 组合 morph）与元素显隐 无头测试
 *
 * 跑法：
 *   cd engine
 *   node test/pmx-expression.mjs
 *
 * 覆盖（`_tools/verify-all.ps1` 里注册的是本文件的最小断言数）：
 *   1) 合成夹具自检（本文件内的 PmxWriter 程序化生成，零第三方 PMX 依赖）
 *   2) **材质 morph 的 28 个 float 字段完整语义**：diffuse RGBA / specular RGB + power /
 *      ambient / edge color + size / texture 系数 / sphere 系数 / toon 系数，
 *      乘算 `v = cur·(1+(m−1)·w)` 与加算 `v = cur + m·w` 两种 calcMode，逐字段与**手算值**对拍
 *   3) 组合 morph（group）递归引用材质 morph：权重逐层相乘、多级递归、环保护
 *   4) **有效 alpha ≤ 0.004 的材质不提交**（`hiddenByAlpha`）：mesh 数减少、恢复后回来、
 *      不参与半透明排序
 *   5) 元素显隐 API：`setMaterialVisible` / `getMaterialList` / `setMaterialHiddenPatterns`
 *      （`hide: ["影","輪郭"]` 子串匹配、matched 计数、未命中告警一次）
 *   6) 表情 API：`resolveExpressionName`（5 级解析：卡片映射 → morph 名 → 语义组 → 别名 → 模糊）、
 *      `setExpression` / `resetExpression` / `listExpressions` / `getExpressionSummary`、
 *      低置信默认不生效（`expressionAllowed`）、未命中统计、无 NaN
 *   7) Canvas2D 画家算法路径（`collectTriangles`）也用同一套显隐过滤
 *   8) 真夹具（只读，缺失则整套跳过）：HK416 表情/材质 morph/hide 计数；
 *      Haku 的 `照れ消`（材质 morph 把 cheek 变全透明）与 `dissapear`（全材质消失）
 *
 * 断言逐条打印；任何一条失败，进程 exit code = 1。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  PmxAdapter,
  parsePmx,
  PMX_MATERIAL_MORPH_FIELDS,
  PMX_MATERIAL_MORPH_LAYOUT,
  MATERIAL_ALPHA_HIDE_THRESHOLD,
  expressionAllowed,
  semanticGroupOfAlias,
} from '../src/adapters/pmx.js';
import {
  EXPRESSION_GROUPS,
  MMD_EMOTIONS,
  normalizeMmdEmotion,
  buildEmotionPlan,
} from '../src/anim/mmd-expression.js';

// ────────────────────────────── 断言小工具（与 pmx/pmx-skin 测试同口径）──────────────────────────────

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

const LAYOUT = PMX_MATERIAL_MORPH_LAYOUT;

/** 材质对象上的 28 字段视图 → 数组（测试里手算对拍用） */
function materialFields(material) {
  const out = new Array(28).fill(0);
  for (let c = 0; c < 4; c++) out[LAYOUT.diffuse + c] = material.diffuse[c];
  for (let c = 0; c < 3; c++) out[LAYOUT.specular + c] = material.specular[c];
  out[LAYOUT.specularPower] = material.specularPower;
  for (let c = 0; c < 3; c++) out[LAYOUT.ambient + c] = material.ambient[c];
  for (let c = 0; c < 4; c++) out[LAYOUT.edgeColor + c] = material.edgeColor[c];
  out[LAYOUT.edgeSize] = material.edgeSize;
  for (let c = 0; c < 4; c++) {
    out[LAYOUT.textureTint + c] = material.textureTint[c];
    out[LAYOUT.sphereTint + c] = material.sphereTint[c];
    out[LAYOUT.toonTint + c] = material.toonTint[c];
  }
  return out;
}

/** 手算参考：加算 / 乘算各一遍（与适配器实现刻意用不同的循环结构） */
function refApply(base, morph, mode, weight) {
  return base.map((cur, k) => (mode === 1 ? cur + morph[k] * weight : cur * (1 + (morph[k] - 1) * weight)));
}

// ────────────────────────────── PMX 合成写入器 ──────────────────────────────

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
 * 合成表情夹具：4×4 网格（18 个三角形 / 54 索引 / 5 个材质）+ 10 个 morph。
 *
 * 材质（基准值设计成「手算不会撞上 clamp」的整数/半整数）：
 * | # | 名称 | diffuse | specular | power | ambient | edgeColor | edgeSize |
 * |---|---|---|---|---|---|---|---|
 * | 0 | Face / face | .9 .8 .7 1 | .1 .2 .3 | 10 | .5 .5 .5 | 0 0 0 1 | 1 |
 * | 1 | Cheek / blush | 1 .6 .6 **.8** | .2 0 0 | 5 | .5 .2 .2 | .1 0 0 .5 | 2 |
 * | 2 | Shadow / shadow | .2 .2 .2 .5 | 0 0 0 | 0 | .1 .1 .1 | 0 0 0 1 | .5 |
 * | 3 | ZeroAlpha / zero | .1 .1 .1 **0** | 0 0 0 | 0 | .1 .1 .1 | 0 0 0 1 | .5 |
 * | 4 | Body / body | .4 .5 .6 1 | .05 .05 .05 | 8 | .2 .2 .2 | 0 0 1 1 | 1.5 |
 *
 * morph：0=组「照れ」→3、1=顶点「あ」、2=顶点「まばたき」、3=材质「照れ」加算(材质1)、
 * 4=材质「dissapear」乘算(全部材质，全 0)、5=材质「edge_mul」乘算(材质0，28 字段)、
 * 6=组「group2」→0、7=材质「add_fields」加算(材质2，28 字段)、8=材质「tint_zero」乘算(材质0，
 * 只把 textureTint.a 变 0)、9=自引用组「cycle」。
 */

// ────────────────────────────── 正式夹具构造（count 先写）──────────────────────────────

/**
 * 之所以分两段：PMX 的 morph 数量 u32 必须在**所有 morph 之前**，而 morph 体里又要写
 * 引用别的 morph 的索引，所以先把 body 写进子写入器、再一次拼上 count。
 */
function buildExpressionFixture() {
  const w = new PmxWriter();
  const layout = {};
  const enc = 1;
  const vertexWidth = 2;
  const textureWidth = 1;
  const materialWidth = 2;
  const boneWidth = 1;
  const morphWidth = 1;

  const COLS = 4;
  const ROWS = 4;
  const vertices = [];
  for (let y = 0; y < ROWS; y++) {
    for (let x = 0; x < COLS; x++) {
      vertices.push({ p: [x - 1.5, y - 1.5, 0], n: [0, 0, -1], uv: [x / (COLS - 1), y / (ROWS - 1)] });
    }
  }
  const faces = [];
  for (let y = 0; y < ROWS - 1; y++) {
    for (let x = 0; x < COLS - 1; x++) {
      const a = y * COLS + x;
      const b = a + 1;
      const c = a + COLS;
      const d = c + 1;
      faces.push(a, b, c, b, d, c);
    }
  }

  w.raw([0x50, 0x4d, 0x58, 0x20]);
  w.f32(2.0);
  w.u8(8);
  w.raw([enc, 0, vertexWidth, textureWidth, materialWidth, boneWidth, morphWidth, 1]);
  w.text('合成表情模型', enc);
  w.text('SyntheticExpression', enc);
  w.text('M6 表情 / 材质 morph / 显隐夹具', enc);
  w.text('m6 expression', enc);

  layout.vertexCount = w.length;
  w.u32(vertices.length);
  for (const v of vertices) {
    for (const value of v.p) w.f32(value);
    for (const value of v.n) w.f32(value);
    for (const value of v.uv) w.f32(value);
    w.u8(0);
    w.index(0, boneWidth, true);
    w.f32(1);
  }

  layout.faceCount = w.length;
  w.u32(faces.length);
  for (const index of faces) w.index(index, vertexWidth, false);

  layout.textureCount = w.length;
  w.u32(0);

  const MATERIALS = [
    {
      name: 'Face', nameEn: 'face', diffuse: [0.9, 0.8, 0.7, 1], specular: [0.1, 0.2, 0.3], power: 10,
      ambient: [0.5, 0.5, 0.5], edgeColor: [0, 0, 0, 1], edgeSize: 1, triangles: 8,
    },
    {
      name: 'Cheek', nameEn: 'blush', diffuse: [1, 0.6, 0.6, 0.8], specular: [0.2, 0, 0], power: 5,
      ambient: [0.5, 0.2, 0.2], edgeColor: [0.1, 0, 0, 0.5], edgeSize: 2, triangles: 3,
    },
    {
      name: 'Shadow', nameEn: 'shadow', diffuse: [0.2, 0.2, 0.2, 0.5], specular: [0, 0, 0], power: 0,
      ambient: [0.1, 0.1, 0.1], edgeColor: [0, 0, 0, 1], edgeSize: 0.5, triangles: 3,
    },
    {
      name: 'ZeroAlpha', nameEn: 'zero', diffuse: [0.1, 0.1, 0.1, 0], specular: [0, 0, 0], power: 0,
      ambient: [0.1, 0.1, 0.1], edgeColor: [0, 0, 0, 1], edgeSize: 0.5, triangles: 2,
    },
    {
      name: 'Body', nameEn: 'body', diffuse: [0.4, 0.5, 0.6, 1], specular: [0.05, 0.05, 0.05], power: 8,
      ambient: [0.2, 0.2, 0.2], edgeColor: [0, 0, 1, 1], edgeSize: 1.5, triangles: 2,
    },
  ];

  layout.materialCount = w.length;
  w.u32(MATERIALS.length);
  for (const material of MATERIALS) {
    w.text(material.name, enc).text(material.nameEn, enc);
    for (const value of material.diffuse) w.f32(value);
    for (const value of material.specular) w.f32(value);
    w.f32(material.power);
    for (const value of material.ambient) w.f32(value);
    w.u8(0x10);
    for (const value of material.edgeColor) w.f32(value);
    w.f32(material.edgeSize);
    w.index(-1, textureWidth, true);
    w.index(-1, textureWidth, true);
    w.u8(0);
    w.u8(1);
    w.u8(0);
    w.text('', enc);
    w.i32(material.triangles * 3);
  }

  const BONES = [
    { name: 'root', nameEn: 'root', pos: [0, 0, 0], parent: -1 },
    { name: 'センター', nameEn: 'center', pos: [0, 1, 0], parent: 0 },
  ];
  layout.boneCount = w.length;
  w.u32(BONES.length);
  for (const bone of BONES) {
    w.text(bone.name, enc).text(bone.nameEn, enc);
    for (const value of bone.pos) w.f32(value);
    w.index(bone.parent, boneWidth, true);
    w.i32(0);
    w.u16(0x0002);
    for (const value of [0, 1, 0]) w.f32(value);
  }

  // morph body（子写入器；最后拼 count）
  const body = new PmxWriter();
  const morphNames = [];
  const morphHeader = (name, nameEn, panel, type, count) => {
    morphNames.push(name);
    body.text(name, enc).text(nameEn, enc);
    body.u8(panel);
    body.u8(type);
    body.u32(count);
  };
  const materialOffset = (target, mode, values) => {
    body.index(target, materialWidth, true);
    body.u8(mode);
    for (let k = 0; k < 28; k++) body.f32(values[k] ?? 0);
  };

  morphHeader('照れ', 'blush', 4, 0, 1);            // 0 组 → 3
  body.index(3, morphWidth, true);
  body.f32(1);

  morphHeader('あ', 'mouth_a', 3, 1, 2);            // 1 顶点
  body.index(0, vertexWidth, false);
  for (const value of [0.2, 0.1, 0]) body.f32(value);
  body.index(1, vertexWidth, false);
  for (const value of [0, 0.3, 0]) body.f32(value);

  morphHeader('まばたき', 'blink', 2, 1, 1);        // 2 顶点
  body.index(2, vertexWidth, false);
  for (const value of [0, -0.4, 0]) body.f32(value);

  morphHeader('照れ_mat', 'blush_mat', 4, 8, 1);    // 3 材质（加算 → 材质 1）
  const blushFields = new Array(28).fill(0);
  blushFields[0] = 0.3;
  blushFields[1] = 0.1;
  blushFields[2] = 0.1;
  blushFields[3] = 0.2;
  materialOffset(1, 1, blushFields);

  morphHeader('dissapear', 'dissapear', 4, 8, 1);   // 4 材质（乘算 → 全部材质，全 0）
  materialOffset(-1, 0, new Array(28).fill(0));

  morphHeader('edge_mul', 'edge_mul', 4, 8, 1);     // 5 材质（乘算 → 材质 0）
  const mulFields = new Array(28).fill(1);
  mulFields[0] = 2;
  mulFields[4] = 0.5;
  mulFields[7] = 3;
  mulFields[10] = 0.4;
  mulFields[14] = 0.5;
  mulFields[15] = 4;
  mulFields[16] = 0.5;
  mulFields[19] = 0.5;
  mulFields[20] = 2;
  mulFields[25] = 0;
  materialOffset(0, 0, mulFields);

  morphHeader('group2', 'group2', 4, 0, 1);         // 6 组 → 0（两级递归）
  body.index(0, morphWidth, true);
  body.f32(0.5);

  morphHeader('add_fields', 'add_fields', 4, 8, 1); // 7 材质（加算 → 材质 2，28 字段）
  const addFields = new Array(28).fill(0);
  for (let k = 0; k < 28; k++) addFields[k] = 0.25 + k * 0.125;
  materialOffset(2, 1, addFields);

  morphHeader('tint_zero', 'tint_zero', 4, 8, 1);   // 8 材质（乘算 → 材质 0，tint.a=0）
  const tintFields = new Array(28).fill(1);
  tintFields[19] = 0;
  materialOffset(0, 0, tintFields);

  morphHeader('cycle', 'cycle', 4, 0, 1);           // 9 自引用组
  body.index(9, morphWidth, true);
  body.f32(1);

  layout.morphCount = w.length;
  w.u32(morphNames.length);
  w.raw(body.buf);

  layout.displayFrameCount = w.length;
  w.u32(0);
  layout.rigidBodyCount = w.length;
  w.u32(0);
  layout.jointCount = w.length;
  w.u32(0);

  return {
    bytes: w.bytes(),
    layout,
    materialNames: MATERIALS.map((m) => m.name),
    materialBase: MATERIALS,
    morphNames,
    mulFields,
    addFields,
    blushFields,
  };
}

// ────────────────────────────── 渲染器替身 ──────────────────────────────

/**
 * 直连 sink 替身：记录每帧提交的网格数/材质名/透明度，并校验 NDC 与索引范围。
 * `depth: true` 时声明 `capabilities.depth`，适配器走「GPU 深度缓冲」分支（不排序、逐顶点 z）。
 */
function createDirectSink({ depth = false } = {}) {
  const state = {
    frames: 0,
    meshes: 0,
    triangles: 0,
    names: [],
    ids: [],
    opacities: [],
    transparents: 0,
    violations: [],
    lastZ: null,
  };
  let current = false;
  const fail = (reason) => state.violations.push(reason);
  const renderer = {
    capabilities: { depth },
    registerTexture(key, source) {
      if (!source) return null;
      const width = Number(source.naturalWidth || source.width || 0);
      const height = Number(source.naturalHeight || source.height || 0);
      if (!(width > 0) || !(height > 0)) return null;
      return { id: key, width, height };
    },
    beginFrame() {
      current = true;
      state.frames++;
      state.meshes = 0;
      state.triangles = 0;
      state.names = [];
      state.ids = [];
      state.opacities = [];
      state.transparents = 0;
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
      else {
        for (let i = 0; i < positions.length; i++) {
          if (!Number.isFinite(positions[i])) {
            fail('positions-not-finite');
            break;
          }
          if (Math.abs(positions[i]) > 1.6) {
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
      if (!(mesh.opacity > 0 && mesh.opacity <= 1)) fail(`opacity-out-of-range:${mesh.opacity}`);
      state.meshes++;
      state.triangles += mesh.indexCount || 0;
      state.names.push(mesh.material);
      state.ids.push(mesh.id);
      state.opacities.push(mesh.opacity);
      if (mesh.transparent) state.transparents++;
      if (mesh.depths) {
        for (let i = 0; i < mesh.depths.length; i++) {
          if (!Number.isFinite(mesh.depths[i])) {
            fail('depths-not-finite');
            break;
          }
        }
      }
      return true;
    },
  };
  return { renderer, state };
}

/** Canvas2D 上下文替身（只统计调用次数并校验数值有限） */
function createMockContext() {
  const state = { calls: 0, bad: [] };
  const ctx = {
    setTransform() { state.calls++; },
    clearRect() { state.calls++; },
    fillRect() { state.calls++; },
    beginPath() { state.calls++; },
    moveTo(...args) {
      state.calls++;
      for (const value of args) if (!Number.isFinite(value)) state.bad.push(['moveTo', args]);
    },
    lineTo(...args) {
      state.calls++;
      for (const value of args) if (!Number.isFinite(value)) state.bad.push(['lineTo', args]);
    },
    closePath() { state.calls++; },
    fill() { state.calls++; },
  };
  let fillStyle = '#000';
  let alpha = 1;
  Object.defineProperties(ctx, {
    fillStyle: { get: () => fillStyle, set: (v) => { fillStyle = String(v); } },
    globalAlpha: { get: () => alpha, set: (v) => { alpha = v; } },
    globalCompositeOperation: { get: () => 'source-over', set: () => {} },
    state: { get: () => state },
  });
  return ctx;
}

// ────────────────────────────── 1. 合成夹具自检 ──────────────────────────────

function testFixture() {
  section('1. 合成夹具自检（PMX writer ↔ parser）');
  const fixture = buildExpressionFixture();
  const doc = parsePmx(fixture.bytes);
  eq('解析版本 = 2.0', doc.version, 2.0);
  eq('顶点数 = 16', doc.vertexCount, 16);
  eq('面索引数 = 54', doc.faces.length, 54);
  eq('材质数 = 5', doc.materials.length, 5);
  eq('骨骼数 = 2', doc.bones.length, 2);
  eq('morph 数 = 10', doc.morphs.length, 10);
  eq('morph 名称顺序', doc.morphs.map((m) => m.name).join(','),
    '照れ,あ,まばたき,照れ_mat,dissapear,edge_mul,group2,add_fields,tint_zero,cycle');
  eq('材质 0 名称', doc.materials[0].name, 'Face');
  eq('材质 1 名称', doc.materials[1].name, 'Cheek');
  eq('材质 3 diffuse.a = 0（load 时即不可见）', doc.materials[3].diffuse[3], 0);
  eq('材质 1 面索引数 = 9', doc.materials[1].indexCount, 9);
  eq('morph #3 类型 = material', doc.morphs[3].typeName, 'material');
  eq('morph #3 offset 数 = 1', doc.morphs[3].data.indices.length, 1);
  eq('morph #4 目标材质 = -1', doc.morphs[4].data.indices[0], -1);
  eq('morph #4 运算模式 = 0（乘算）', doc.morphs[4].data.calcModes[0], 0);
  eq('morph #7 运算模式 = 1（加算）', doc.morphs[7].data.calcModes[0], 1);
  eq('morph #0 是 group', doc.morphs[0].typeName, 'group');
  eq('morph #0 引用 #3', doc.morphs[0].data.indices[0], 3);
  eq('28 个字段常量长度', PMX_MATERIAL_MORPH_FIELDS.length, 28);
  eq('字段布局 stride', LAYOUT.stride, 28);
  eq('字段布局 diffuse 起点', LAYOUT.diffuse, 0);
  eq('字段布局 specular 起点', LAYOUT.specular, 4);
  eq('字段布局 specularPower', LAYOUT.specularPower, 7);
  eq('字段布局 ambient 起点', LAYOUT.ambient, 8);
  eq('字段布局 edgeColor 起点', LAYOUT.edgeColor, 11);
  eq('字段布局 edgeSize', LAYOUT.edgeSize, 15);
  eq('字段布局 textureTint 起点', LAYOUT.textureTint, 16);
  eq('字段布局 sphereTint 起点', LAYOUT.sphereTint, 20);
  eq('字段布局 toonTint 起点', LAYOUT.toonTint, 24);
  eq('字段名 0 = diffuse.r', PMX_MATERIAL_MORPH_FIELDS[0], 'diffuse.r');
  eq('字段名 15 = edgeSize', PMX_MATERIAL_MORPH_FIELDS[15], 'edgeSize');
  eq('字段名 27 = toonTint.a', PMX_MATERIAL_MORPH_FIELDS[27], 'toonTint.a');
  eq('隐藏阈值常量', MATERIAL_ALPHA_HIDE_THRESHOLD, 0.004);
  return { fixture, doc };
}

async function makeAdapter(fixture, options = {}) {
  const adapter = new PmxAdapter({ background: '#0b0f16', ...options });
  await adapter.init({ canvas: null, width: 480, height: 640, dpr: 1 });
  await adapter.load({ source: fixture.bytes });
  return adapter;
}

// ────────────────────────────── 2/3. 材质 morph 28 字段 ──────────────────────────────

async function testMaterialMorphMultiply(fixture) {
  section('2. 材质 morph 28 字段：乘算（calcMode=0）逐字段对拍手算值');
  const adapter = await makeAdapter(fixture);
  const doc = adapter.model;
  const base = materialFields(doc.materials[0]);
  const morph = fixture.mulFields;
  const w = 0.5;
  const expected = refApply(base, morph, 0, w);

  adapter.applyMorph('edge_mul', w);
  const actual = materialFields(doc.materials[0]);
  const labels = PMX_MATERIAL_MORPH_FIELDS;
  for (let k = 0; k < 28; k++) {
    near(`乘算 w=0.5 · ${labels[k]}`, actual[k], expected[k], 1e-6);
  }
  eq('28 字段里实际改写 10 个（m=1 的字段是 no-op 跳过）', adapter.stats.morphMaterialFields, 10);
  eq('材质条目计数 = 1', adapter.stats.morphMaterialApplied, 1);
  eq('offset 记录数 = 1', adapter.stats.morphMaterialOffsets, 1);
  eq('目标 -1 展开计数 = 0（本 morph 是单材质）', adapter.stats.morphMaterialAllTargets, 0);

  // 有效 alpha = diffuse.a × textureTint.a（textureTint.a 被乘成 0.75）
  near('有效 alpha = 1 × (1+(0.5−1)·0.5)', doc.materials[0].effectiveAlpha, 0.75, 1e-6);

  // 权重线性：w=0 → 完全不变；w=1 → cur × m
  adapter.applyMorph('edge_mul', 0);
  const atZero = materialFields(doc.materials[0]);
  let identity = true;
  for (let k = 0; k < 28; k++) if (Math.abs(atZero[k] - base[k]) > 1e-6) identity = false;
  eq('w=0 → 28 字段全部回到基准（乘算 identity）', identity, true);
  adapter.applyMorph('edge_mul', 1);
  const atOne = materialFields(doc.materials[0]);
  for (const k of [0, 4, 7, 10, 14, 15, 16, 19, 20, 25]) {
    near(`w=1 · ${labels[k]} = base × morph`, atOne[k], base[k] * morph[k], 1e-6);
  }
  near('w=1 · diffuse.r = 0.9×2', atOne[0], 1.8, 1e-6);
  near('w=1 · edgeSize = 1×4', atOne[15], 4, 1e-6);
  near('w=1 · toonTint.g = 1×0', atOne[25], 0, 1e-6);
  // 其它材质不受影响
  const cheek = materialFields(doc.materials[1]);
  near('目标以外材质不受影响（材质 1 diffuse.r）', cheek[0], 1, 1e-6);
  // 乘算 morph 里 m=1 的字段是 no-op（不计数）
  adapter.applyMorph('edge_mul', 0);
  adapter.applyMorph('edge_mul', 1);
  eq('m=1 的字段不算「改写」（fields < 28）', adapter.stats.morphMaterialFields < 28, true);
  adapter.dispose();
}

async function testMaterialMorphAdd(fixture) {
  section('3. 材质 morph 28 字段：加算（calcMode=1）逐字段对拍手算值');
  const adapter = await makeAdapter(fixture);
  const doc = adapter.model;
  const base = materialFields(doc.materials[2]);
  const morph = fixture.addFields;
  const w = 0.25;
  const expected = refApply(base, morph, 1, w);

  adapter.applyMorph('add_fields', w);
  const actual = materialFields(doc.materials[2]);
  for (let k = 0; k < 28; k++) {
    near(`加算 w=0.25 · ${PMX_MATERIAL_MORPH_FIELDS[k]}`, actual[k], expected[k], 1e-6);
  }
  near('加算 · diffuse.r = 0.2 + 0.25×morph[0]', actual[0], 0.2 + morph[0] * w, 1e-6);
  near('加算 · diffuse.a = 0.5 + morph[3]×0.25', actual[3], 0.5 + morph[3] * w, 1e-6);
  near('加算 · edgeColor.a = 1 + morph[14]×0.25', actual[14], 1 + morph[14] * w, 1e-6);
  near('加算 · specularPower = 0 + morph[7]×0.25', actual[7], morph[7] * w, 1e-6);
  near('加算 · textureTint.a = 1 + morph[19]×0.25', actual[19], 1 + morph[19] * w, 1e-6);
  // 有效 alpha = clamp01(diffuse.a × textureTint.a)：tint.a 被加到 1.65625 → 乘积 >1 → 1
  near('有效 alpha = clamp01(diffuse.a × tint.a)', doc.materials[2].effectiveAlpha,
    Math.min(1, actual[3] * actual[19]), 1e-6);
  eq('加算 morph 的 m=0 字段（本例无）不影响计数', adapter.stats.morphMaterialFields, 28);

  // 加算 w=1：全部 +1 倍
  adapter.applyMorph('add_fields', 1);
  const atOne = materialFields(doc.materials[2]);
  for (const k of [0, 3, 7, 14, 15, 19, 27]) {
    near(`加算 w=1 · ${PMX_MATERIAL_MORPH_FIELDS[k]} = base + morph`, atOne[k], base[k] + morph[k], 1e-6);
  }
  // 材质 morph 与顶点 morph 互不干扰
  adapter.applyMorph('あ', 1);
  const skin = adapter.getSkinnedPositions(true);
  check('顶点 morph 同时生效且无 NaN', skin.every(Number.isFinite), '出现 NaN');
  adapter.clearMorphs();
  const cleared = materialFields(doc.materials[2]);
  let restored = true;
  for (let k = 0; k < 28; k++) if (Math.abs(cleared[k] - base[k]) > 1e-6) restored = false;
  eq('clearMorphs 还原 28 字段', restored, true);
  adapter.dispose();
}

// ────────────────────────────── 4. 组合 morph 递归 ──────────────────────────────

async function testGroupRecursion(fixture) {
  section('4. 组合 morph（group）递归引用材质 morph');
  const adapter = await makeAdapter(fixture);
  const doc = adapter.model;
  const CHEEK_BASE = [1, 0.6, 0.6, 0.8];

  // 0「照れ」是 group → 3「照れ_mat」（材质 morph，加算 diffuse [0.3,0.1,0.1,0.2]）
  adapter.applyMorph('照れ', 1);
  const cheek1 = doc.materials[1].diffuse;
  for (let c = 0; c < 4; c++) {
    near(`组→材质 morph：材质 1 diffuse[${c}] = base + delta`, cheek1[c], CHEEK_BASE[c] + fixture.blushFields[c], 1e-6);
  }
  near('组递归后材质 1 有效 alpha = 0.8 + 0.2', doc.materials[1].effectiveAlpha, 1, 1e-6);
  eq('组展开计数 = 1', adapter.stats.morphGroupExpanded, 1);
  eq('生效 morph 数 = 2（组 + 材质）', adapter.stats.morphApplied, 2);
  eq('材质 morph 应用计数 = 1', adapter.stats.morphMaterialApplied, 1);

  // 两级递归 6「group2」(0.5) → 0「照れ」(1.0) → 3（材质，权重 0.5）
  adapter.clearMorphs();
  adapter.applyMorph('group2', 1);
  const cheek2 = doc.materials[1].diffuse;
  for (let c = 0; c < 4; c++) {
    near(`两级递归权重相乘：diffuse[${c}] = base + 0.5×delta`, cheek2[c], CHEEK_BASE[c] + 0.5 * fixture.blushFields[c], 1e-6);
  }
  eq('两级递归展开计数 = 2', adapter.stats.morphGroupExpanded, 2);
  eq('两级递归生效 morph 数 = 3', adapter.stats.morphApplied, 3);

  // 组权重 0.5 → 再乘 0.5
  adapter.applyMorph('group2', 0.5);
  near('组权重 0.5 → 0.25×delta', doc.materials[1].diffuse[0], 1 + 0.25 * 0.3, 1e-6);

  // 环保护
  adapter.clearMorphs();
  adapter.applyMorph('cycle', 1);
  eq('自引用组：环引用被丢弃', adapter.stats.morphCycleDropped, 1);
  near('自引用组：材质不变（材质 1 diffuse.r）', doc.materials[1].diffuse[0], 1, 1e-9);
  check('自引用组：无 NaN', materialFields(doc.materials[1]).every(Number.isFinite), '出现 NaN');

  // 组合 morph 与直接应用材质 morph 数值等价
  adapter.clearMorphs();
  adapter.applyMorph('照れ', 1);
  const viaGroup = materialFields(doc.materials[1]);
  adapter.clearMorphs();
  adapter.applyMorph('照れ_mat', 1);
  const direct = materialFields(doc.materials[1]);
  let same = true;
  for (let k = 0; k < 28; k++) if (Math.abs(viaGroup[k] - direct[k]) > 1e-6) same = false;
  eq('组递归结果 == 直接应用材质 morph', same, true);
  adapter.dispose();
}

// ────────────────────────────── 5. 有效 alpha 隐藏 + 提交 ──────────────────────────────

async function testAlphaHidden(fixture) {
  section('5. 有效 alpha ≤ 0.004 → 不提交（hiddenByAlpha），恢复后回来');
  const adapter = await makeAdapter(fixture);
  const depthSink = createDirectSink({ depth: true });
  adapter.update(16, {});
  const baseline = adapter.submitMesh(depthSink.renderer);
  eq('基准：5 个材质各 1 块网格 − 1 个 alpha=0 材质 = 4 块', baseline.drawn, 4);
  eq('基准：hiddenByAlpha = 1（ZeroAlpha 材质 load 时 alpha=0）', adapter.stats.hiddenByAlpha, 1);
  eq('基准：被隐藏的不同材质数 = 1', adapter.stats.hiddenMaterials, 1);
  eq('基准：sink 违规为空', depthSink.state.violations.length, 0);
  eq('基准：提交顺序不含 ZeroAlpha', depthSink.state.names.includes('ZeroAlpha'), false);

  // dissapear：乘算把全部 28 字段变 0 → 所有材质有效 alpha 0
  adapter.applyMorph('dissapear', 1);
  adapter.update(16, {});
  const hidden = adapter.submitMesh(depthSink.renderer);
  eq('全材质透明后：0 块网格提交', hidden.drawn, 0);
  eq('全材质透明后：hiddenByAlpha = 5', adapter.stats.hiddenByAlpha, 5);
  eq('全材质透明后：hiddenMaterials = 5', adapter.stats.hiddenMaterials, 5);
  eq('全材质透明后：半透明桶也没有提交', hidden.transparent, 0);
  eq('全材质透明后：三角形数 0', hidden.triangles, 0);
  eq('目标 -1 展开计数 = 5 个材质', adapter.stats.morphMaterialAllTargets, 5);
  eq('_drawBatches 仍是 5（隐藏不影响几何缓存）', adapter._drawBatches.length, 5);

  // 权重 0.5：alpha 减半，仍能提交（0.5 > 0.004）；ZeroAlpha 仍是 0（乘算不会把 0 变回来）
  adapter.applyMorph('dissapear', 0.5);
  adapter.update(16, {});
  const half = adapter.submitMesh(depthSink.renderer);
  eq('乘算 w=0.5：4 块网格提交（ZeroAlpha 仍然透明）', half.drawn, 4);
  eq('乘算 w=0.5：hiddenByAlpha = 1（只剩 load 时 alpha=0 的材质）', adapter.stats.hiddenByAlpha, 1);
  near('乘算 w=0.5：材质 1 有效 alpha = 0.8×0.5', adapter.model.materials[1].diffuse[3], 0.4, 1e-6);

  // textureTint.a 归零 → 有效 alpha 0（不是只看 diffuse.a）
  adapter.clearMorphs();
  adapter.applyMorph('tint_zero', 1);
  adapter.update(16, {});
  const tinted = adapter.submitMesh(depthSink.renderer);
  eq('textureTint.a=0 → 材质 0 不提交（4−1=3 块 + ZeroAlpha 也隐藏）', tinted.drawn, 3);
  eq('textureTint 路径 hiddenByAlpha = 2', adapter.stats.hiddenByAlpha, 2);
  near('textureTint.a=0 → 有效 alpha = 0', adapter.model.materials[0].effectiveAlpha, 0, 1e-9);
  eq('textureTint 隐藏后仍无违规', depthSink.state.violations.length, 0);

  // 恢复
  adapter.clearMorphs();
  adapter.update(16, {});
  const restored = adapter.submitMesh(depthSink.renderer);
  eq('clearMorphs 后恢复 4 块', restored.drawn, 4);
  eq('clearMorphs 后 hiddenByAlpha 回 1', adapter.stats.hiddenByAlpha, 1);
  near('clearMorphs 后材质 0 有效 alpha 回 1', adapter.model.materials[0].effectiveAlpha, 1, 1e-9);
  adapter.dispose();
}

// ────────────────────────────── 6. 显隐 API ──────────────────────────────

async function testVisibilityApi(fixture) {
  section('6. 元素显隐 API：setMaterialVisible / getMaterialList / hide 子串匹配');
  const adapter = await makeAdapter(fixture);
  const depthSink = createDirectSink({ depth: true });
  adapter.update(16, {});

  const list = adapter.getMaterialList();
  eq('getMaterialList 长度 = 5', list.length, 5);
  eq('清单条目含名称', list.map((m) => m.name).join(','), 'Face,Cheek,Shadow,ZeroAlpha,Body');
  eq('清单条目含贴图字段（无贴图 = null）', list[0].texture, null);
  eq('清单条目含 triangles', list[0].triangles, 8);
  eq('清单条目含 batches = 1', list[0].batches, 1);
  eq('清单条目含 visible = true', list[0].visible, true);
  eq('清单条目含 effectiveAlpha', list[0].effectiveAlpha, 1);
  eq('清单条目标记 hiddenByAlpha（ZeroAlpha）', list[3].hiddenByAlpha, true);
  eq('清单条目 hiddenByAlpha（Face）= false', list[0].hiddenByAlpha, false);
  eq('清单条目含 28 字段视图（specular）', Array.isArray(list[0].specular), true);
  eq('清单条目含 textureTint 基准 1', list[0].textureTint.join(','), '1,1,1,1');
  eq('清单条目含 sphereTint 基准 1', list[0].sphereTint.join(','), '1,1,1,1');
  eq('清单条目含 toonTint 基准 1', list[0].toonTint.join(','), '1,1,1,1');

  // setMaterialVisible：名字 / 索引 / 子串 / 数组
  eq('按名字隐藏 Cheek', adapter.setMaterialVisible('Cheek', false), true);
  eq('隐藏后 visible = false', adapter.getMaterialList()[1].visible, false);
  adapter.update(16, {});
  const hiddenOne = adapter.submitMesh(depthSink.renderer);
  eq('隐藏 1 个材质 → 3 块网格', hiddenOne.drawn, 3);
  eq('hiddenByUser = 1', adapter.stats.hiddenByUser, 1);
  eq('sink 收到的材质名里没有 Cheek', depthSink.state.names.includes('Cheek'), false);
  eq('按索引恢复', adapter.setMaterialVisible(1, true), true);
  adapter.update(16, {});
  eq('恢复后 4 块网格', adapter.submitMesh(depthSink.renderer).drawn, 4);
  eq('hiddenByUser 回 0', adapter.stats.hiddenByUser, 0);

  eq('按通用名隐藏（blush → Cheek）', adapter.setMaterialVisible('blush', false), true);
  eq('通用名命中检查', adapter.getMaterialList()[1].visible, false);
  adapter.setMaterialVisible('blush', true);
  eq('按子串隐藏（ad』→ Shadow）', adapter.setMaterialVisible('adow', false), true);
  eq('子串命中检查', adapter.getMaterialList()[2].visible, false);
  adapter.setMaterialVisible('adow', true);
  eq('数组形式全部命中 → true', adapter.setMaterialVisible(['Face', 'Body'], false), true);
  eq('数组隐藏生效（2 个）', adapter.getMaterialList().filter((m) => !m.visible).length, 2);
  eq('数组里有不存在的名字 → false', adapter.setMaterialVisible(['Face', 'nope'], false), false);
  adapter.resetMaterialVisibility();
  eq('resetMaterialVisibility 全部恢复', adapter.getMaterialList().every((m) => m.visible), true);
  eq('不存在的材质 → false', adapter.setMaterialVisible('nope', false), false);

  // hide 子串匹配 + matched 统计 + 未命中告警一次
  const shadowHide = adapter.setMaterialHiddenPatterns(['Shadow']);
  eq('hide ["Shadow"] matched = 1', shadowHide.matched, 1);
  eq('hide 命中索引', shadowHide.materials.join(','), '2');
  eq('hide 命中名称', shadowHide.matchedNames.join(','), 'Shadow');
  eq('hide 未命中列表为空', shadowHide.unmatched.length, 0);
  eq('hide 后材质 2 不可见', adapter.getMaterialList()[2].visible, false);
  eq('hide 统计累加', adapter.stats.materialPatternMatched, 1);

  const jaPatterns = adapter.setMaterialHiddenPatterns(['影', '輪郭']);
  eq('hide ["影","輪郭"]（日文名，本夹具没有）matched = 0', jaPatterns.matched, 0);
  eq('hide 未命中规则 2 条', jaPatterns.unmatched.length, 2);
  eq('hide 未命中计数累加 = 2', adapter.stats.materialPatternMissed, 2);
  const warningsAfterFirst = adapter.model.warnings.filter((w) => w.includes('hide 规则')).length;
  eq('未命中 → 告警 1 条', warningsAfterFirst, 1);
  adapter.setMaterialHiddenPatterns(['影', '輪郭']);
  const warningsAfterSecond = adapter.model.warnings.filter((w) => w.includes('hide 规则')).length;
  eq('重复调用不刷屏（仍然 1 条）', warningsAfterSecond, 1);

  // 子串匹配大小写/归一化：'shadow' 应该也能命中 Shadow
  adapter.resetMaterialVisibility();
  eq('hide 小写子串（归一化）命中', adapter.setMaterialHiddenPatterns(['shadow']).matched, 1);
  adapter.resetMaterialVisibility();
  eq('load({hide}) 在 load 时应用', (await (async () => {
    const a2 = new PmxAdapter({ background: null });
    await a2.init({ canvas: null, width: 320, height: 400, dpr: 1 });
    await a2.load({ source: fixture.bytes, hide: ['Shadow', '影'] });
    const ok = a2.getMaterialList()[2].visible === false && a2.hideManifest.matched === 1
      && a2.hideManifest.unmatched.length === 1;
    a2.dispose();
    return ok;
  })()), true);

  // 显隐 + Canvas2D 路径也过滤
  const ctx = createMockContext();
  const a3 = new PmxAdapter({ background: '#000' });
  await a3.init({ canvas: { width: 480, height: 640, getContext: () => ctx }, width: 480, height: 640, dpr: 1 });
  await a3.load({ source: fixture.bytes });
  a3.resetMaterialVisibility();
  a3.setMaterialVisible('Shadow', false);
  a3.update(16, {});
  const triangles = a3.collectTriangles();
  eq('Canvas2D：隐藏材质的三角形不出现', triangles.some((t) => t.material === 'Shadow'), false);
  eq('Canvas2D：hiddenByUser = 1', a3.stats.hiddenByUser, 1);
  check('Canvas2D：所有三角形数值有限', triangles.every((t) => Number.isFinite(t.depth) && Number.isFinite(t.alpha)), '出现 NaN');
  eq('Canvas2D：ZeroAlpha 材质也不出现', triangles.some((t) => t.material === 'ZeroAlpha'), false);
  a3.dispose();
  adapter.dispose();
}

// ────────────────────────────── 7. 表情 API ──────────────────────────────

async function testExpressionApi(fixture) {
  section('7. 表情 API：解析 / 设置 / 复位 / 列举 / 卡片映射 / 低置信');
  const adapter = await makeAdapter(fixture);
  const doc = adapter.model;

  // 7.1 5 级解析
  const byGroup = adapter.resolveExpressionName('blush');
  eq('语义组 blush 解析到 #0（组「照れ」）', byGroup.index, 0);
  eq('语义组解析 via = semantic', byGroup.via, 'semantic');
  eq('语义组带 tier', byGroup.tier, 'high');
  eq('语义组候选数 ≥ 2（组 + 材质 morph 同名）', byGroup.candidates >= 2, true);
  const byAliasJp = adapter.resolveExpressionName('照れ');
  eq('「照れ」在本夹具就是 morph 名 → 按名字精确命中（优先级 ③）', byAliasJp.via, 'morph');
  eq('「照れ」落到 #0', byAliasJp.index, 0);
  const byAliasCn = adapter.resolveExpressionName('脸红');
  eq('别名「脸红」→ 语义组 blush（优先级 ④）', byAliasCn.group, 'blush');
  eq('别名解析 via 带 expression-alias 前缀', byAliasCn.via.startsWith('expression-alias'), true);
  const byAliasEn = adapter.resolveExpressionName('blush');
  eq('英文组名 blush → #0', byAliasEn.index, 0);
  eq('material morph 同名「照れ_mat」按名字解析', adapter.resolveExpressionName('照れ_mat').index, 3);
  eq('morph 索引解析', adapter.resolveExpressionName(2).name, 'まばたき');
  eq('morph 索引越界 → null', adapter.resolveExpressionName(99), null);
  eq('空字符串 → null', adapter.resolveExpressionName('   '), null);
  eq('不认识的名字 → null', adapter.resolveExpressionName('zzz_不存在'), null);
  eq('数字以外类型 → null', adapter.resolveExpressionName(null), null);
  eq('别名表：脸红 → blush', semanticGroupOfAlias('脸红').group, 'blush');
  eq('别名表：Blush → blush', semanticGroupOfAlias('Blush').group, 'blush');
  eq('别名表：照れ → blush', semanticGroupOfAlias('照れ').group, 'blush');
  eq('别名表：まばたき → blink', semanticGroupOfAlias('まばたき').group, 'blink');
  eq('别名表：不认识 → null', semanticGroupOfAlias('zzz'), null);
  eq('别名表缓存命中（二次调用同对象）', semanticGroupOfAlias('照れ'), semanticGroupOfAlias('照れ'));

  // 7.2 setExpression / resetExpression
  const applied = adapter.setExpression('blush', 1);
  eq('setExpression("blush",1) 成功', applied, true);
  eq('blush 组把权重写进 #0', adapter.getMorphWeights().length, 1);
  eq('blush 权重 = 1', adapter.getMorphWeights()[0].weight, 1);
  eq('blush 触发了材质 morph（组 → 材质）', adapter.stats.morphMaterialApplied, 1);
  near('blush 让 Cheek 材质 alpha = 1.0', doc.materials[1].diffuse[3], 1, 1e-6);
  near('blush 让 Cheek 材质 diffuse.r = 1.3', doc.materials[1].diffuse[0], 1.3, 1e-6);
  check('blush 后无 NaN', materialFields(doc.materials[1]).every(Number.isFinite)
    && adapter.getSkinnedPositions(true).every(Number.isFinite), '出现 NaN');
  eq('lastExpression 记录解析结果', adapter._lastExpression.applied, true);
  eq('lastExpression.group = blush', adapter._lastExpression.group, 'blush');
  eq('expressionsApplied 累计 = 1', adapter.stats.expressionsApplied, 1);

  adapter.setExpression('blush', 0.5);
  near('blush 权重 0.5 → Cheek alpha = 0.9', doc.materials[1].diffuse[3], 0.9, 1e-6);
  eq('重复设置是覆盖不是叠加', adapter.getMorphWeights().length, 1);
  adapter.setExpression('blush', 0);
  eq('权重 0 → 没有激活 morph', adapter.getMorphWeights().length, 0);
  near('权重 0 → Cheek alpha 回 0.8', doc.materials[1].diffuse[3], 0.8, 1e-6);

  eq('setExpression 未知名字 → false', adapter.setExpression('zzz', 1), false);
  eq('expressionsMissed 计数 = 1', adapter.stats.expressionsMissed, 1);
  eq('setExpression 接受 morph 索引', adapter.setExpression(2, 1), true);
  eq('morph 索引直接设置权重', adapter.morphState.weights[2], 1);
  eq('resetExpression 全部复位', adapter.resetExpression(), true);
  eq('resetExpression 后无激活 morph', adapter.getMorphWeights().length, 0);
  eq('resetExpression 不抛错', adapter.resetExpression('nope'), false);
  eq('expressionResets 计数 = 2', adapter.stats.expressionResets, 2);

  // 7.3 listExpressions / summary
  const listed = adapter.listExpressions();
  eq('listExpressions 返回数组', Array.isArray(listed), true);
  eq('listExpressions 覆盖全部语义组条目', listed.length >= 3, true);
  eq('listExpressions 每条带 group', typeof listed[0].group, 'string');
  eq('listExpressions 每条带 name', typeof listed[0].name, 'string');
  eq('listExpressions 每条带 type', typeof listed[0].type, 'string');
  eq('listExpressions 每条带 weight 字段', typeof listed[0].weight, 'number');
  eq('listExpressions 每条带 applied 字段', typeof listed[0].applied, 'boolean');
  eq('blush 组在列表里', listed.some((e) => e.group === 'blush'), true);
  eq('blink 组在列表里', listed.some((e) => e.group === 'blink'), true);
  eq('mouth.a 组在列表里', listed.some((e) => e.group === 'mouth.a'), true);
  const summary = adapter.getExpressionSummary();
  eq('summary 带 version', typeof summary.version, 'string');
  eq('summary 覆盖 21 个语义组', Object.keys(summary.groups).length, EXPRESSION_GROUPS.length);
  eq('summary.blush 有名', typeof summary.groups.blush.name, 'string');
  eq('summary.missing 是数组', Array.isArray(summary.missing), true);
  eq('summary.missing 含未命中的组', summary.missing.includes('wink.L'), true);
  adapter.setExpression('blush', 1);
  eq('listExpressions 反映当前权重', adapter.listExpressions().find((e) => e.index === 0).weight, 1);
  adapter.resetExpression();

  // 7.4 卡片 manifest 映射
  const configured = adapter.configureExpressions({ smile: 'まばたき', blush: '照れ', nope: '不存在' });
  eq('configureExpressions 映射 2 个键', Object.keys(configured.mapped).length, 2);
  eq('configureExpressions 未命中 1 个键', configured.missing.join(','), 'nope');
  eq('映射 smile → #2', configured.mapped.smile.index, 2);
  const manifestHit = adapter.resolveExpressionName('smile');
  eq('setExpression("smile") 走 manifest', manifestHit.via, 'manifest');
  eq('manifest 解析到 #2', manifestHit.index, 2);
  eq('manifest 设置成功', adapter.setExpression('smile', 0.75), true);
  eq('manifest 权重写入 #2', adapter.morphState.weights[2], 0.75);
  eq('manifest 缺键告警一条', adapter.model.warnings.some((w) => w.includes('expressions 映射')), true);
  adapter.resetExpression();

  // load() 直接带 manifest
  const withManifest = new PmxAdapter({ background: null });
  await withManifest.init({ canvas: null, width: 320, height: 400, dpr: 1 });
  await withManifest.load({ source: fixture.bytes, expressions: { sad: 'あ' } });
  eq('load({expressions}) 生效', withManifest.resolveExpressionName('sad').via, 'manifest');
  eq('load({expressions}) 解析到 #1', withManifest.resolveExpressionName('sad').index, 1);

  // 2026-12-15 审查：同一个适配器 reload（不 dispose）时，上一次 load 的 expressions manifest /
  // _expressionApplied 会残留（load 只调了 _resetBaked，没有清这两张表）→ 旧别名在新型号上
  // 仍能解析（甚至指向不相关的 morph），resetExpression() 也会误清新会话的 morph。
  await withManifest.load({ source: fixture.bytes, expressions: { customKey: 'あ' } });
  eq('reload 前：manifest 键 customKey 生效', withManifest.resolveExpressionName('customKey')?.index, 1);
  eq('reload 前：setExpression(customKey) 成功', withManifest.setExpression('customKey', 1), true);
  eq('reload 前：morph #1 权重被设置', withManifest.morphState.weights[1], 1);
  await withManifest.load({ source: fixture.bytes }); // 新一次 load 不带 expressions
  eq('reload 后：旧 manifest 键不再解析（返回 null）', withManifest.resolveExpressionName('customKey'), null);
  eq('reload 后：_expressionAliases 已清空', withManifest._expressionAliases.size, 0);
  eq('reload 后：_expressionApplied 已清空', withManifest._expressionApplied.size, 0);
  withManifest.applyMorph(1, 0.5);
  withManifest.resetExpression();
  eq('reload 后：resetExpression 不误清新会话 applyMorph 设置的 morph', withManifest.morphState.weights[1], 0.5);
  withManifest.dispose();

  // 7.5 低置信默认不生效（expressionAllowed 是唯一判据）
  eq('低置信语义组默认不允许', expressionAllowed({ group: 'blush', tier: 'low' }), false);
  eq('低置信 + allowLow 允许', expressionAllowed({ group: 'blush', tier: 'low' }, true), true);
  eq('中置信允许', expressionAllowed({ group: 'blush', tier: 'medium' }), true);
  eq('高置信允许', expressionAllowed({ group: 'blush', tier: 'high' }), true);
  eq('显式 morph 名（group=null）永远允许', expressionAllowed({ group: null, tier: 'low' }), true);
  eq('未解析 → 不允许', expressionAllowed(null), false);
  eq('表达式 allowLow 选项生效（注入低置信解析结果）', (() => {
    const original = adapter.resolveExpressionName;
    adapter.resolveExpressionName = () => ({
      index: 0, group: 'blush', name: '照れ', nameEn: 'blush', type: 'group',
      panel: 'other', tier: 'low', score: 0.4, inverse: false, via: 'injected', candidates: 1,
    });
    const skipped = adapter.setExpression('blush', 1);
    const skippedCount = adapter.stats.expressionsSkippedLow;
    const allowed = adapter.setExpression('blush', 1, { allowLow: true });
    adapter.resolveExpressionName = original;
    return skipped === false && skippedCount === 1 && allowed === true;
  })(), true);
  eq('expressionAllowLow 构造参数可放行', (() => {
    const a2 = new PmxAdapter({ expressionAllowLow: true });
    return a2.expressionAllowLow === true;
  })(), true);
  adapter.dispose();
}

// ────────────────────────────── 8. 真夹具 HK416 ──────────────────────────────

const HK416_PATH = process.env.ZIYAN_PMX_FIXTURE
  || '_fixtures/mmd/模型\\人物\\HK416_Upload_0127\\HK416_V081.pmx';
const HAKU_PATH = process.env.ZIYAN_HAKU_FIXTURE
  || '_fixtures/mmd/模型\\人物\\TDA Snowflake Haku\\TDA Snowflake Haku.Pmx';

async function loadReal(file) {
  const adapter = new PmxAdapter({ background: '#0b0f16' });
  await adapter.init({ canvas: null, width: 600, height: 800, dpr: 1 });
  await adapter.load({ source: new Uint8Array(fs.readFileSync(file)) });
  return adapter;
}

async function testHk416() {
  section('8. 真夹具 HK416（只读）：表情解析 / 材质 morph / hide 计数 / 提交数');
  if (!fs.existsSync(HK416_PATH)) {
    console.log(`  （跳过：找不到夹具 ${HK416_PATH}）`);
    return;
  }
  const adapter = await loadReal(HK416_PATH);
  const doc = adapter.model;
  console.log(`  夹具：${path.basename(HK416_PATH)} · ${doc.materials.length} 材质 / ${doc.morphs.length} morph / ${doc.bones.length} 骨骼`);

  // 8.1 表情解析（多语言别名）
  eq('HK416：blush 组存在（顶点 morph テレ0）', adapter.resolveExpressionName('blush').index, 212);
  eq('HK416：照れ → blush', adapter.resolveExpressionName('照れ').index, 212);
  eq('HK416：Blush → blush', adapter.resolveExpressionName('Blush').index, 212);
  eq('HK416：脸红 → blush', adapter.resolveExpressionName('脸红').index, 212);
  eq('HK416：まばたき 精确 morph 名', adapter.resolveExpressionName('まばたき').via, 'morph');
  eq('HK416：blink → まばたき', adapter.resolveExpressionName('blink').index, 2);
  eq('HK416：smile → 笑い', adapter.resolveExpressionName('smile').index, 5);
  eq('HK416：angry → 睨み', adapter.resolveExpressionName('angry').name, '睨み');
  eq('HK416：sad → 泣き目', adapter.resolveExpressionName('sad').name, '泣き目');
  eq('HK416：びっくり → surprise', adapter.resolveExpressionName('びっくり').group, 'surprise');
  eq('HK416：mouth.a → あ', adapter.resolveExpressionName('mouth.a').index, 85);
  const listed = adapter.listExpressions();
  eq('HK416：listExpressions 非空', listed.length > 20, true);
  eq('HK416：listExpressions 语义组数 ≥ 15', new Set(listed.map((e) => e.group)).size >= 15, true);

  // 8.2 表情生效：blush 是顶点 morph，位移随权重线性
  const bind = adapter.getBindPositions(true);
  const maxDisp = (positions) => {
    let max = 0;
    for (let i = 0; i < positions.length; i += 3) {
      max = Math.max(max, Math.hypot(positions[i] - bind[i], positions[i + 1] - bind[i + 1], positions[i + 2] - bind[i + 2]));
    }
    return max;
  };
  eq('HK416：setExpression("照れ",1)', adapter.setExpression('照れ', 1), true);
  const full = maxDisp(adapter.getSkinnedPositions(true));
  adapter.setExpression('照れ', 0.5);
  const half = maxDisp(adapter.getSkinnedPositions(true));
  check('HK416：blush 产生顶点位移', full > 0.05, `位移 ${full}`);
  near('HK416：权重 0.5 位移 = 一半', half, full * 0.5, 0.02);
  check('HK416：无 NaN', adapter.getSkinnedPositions(true).every(Number.isFinite), '出现 NaN');
  adapter.resetExpression();
  check('HK416：resetExpression 回到绑定姿势（残差 < 1e-5）', maxDisp(adapter.getSkinnedPositions(true)) < 1e-5,
    `残差 ${maxDisp(adapter.getSkinnedPositions(true))}`);

  // 8.3 材质 morph（真实数据：ハイライト透過 = 加算 alpha −1）
  const matMorph = doc.morphs.find((m) => m.name === 'ハイライト透過');
  eq('HK416：找到材质 morph「ハイライト透過」', !!matMorph, true);
  const highlight = matMorph.data.indices[0];
  const baseAlpha = doc.materials[highlight].diffuse[3];
  adapter.applyMorph('ハイライト透過', 1);
  near('HK416：加算 alpha −1 生效', doc.materials[highlight].diffuse[3], baseAlpha - 1, 1e-6);
  eq('HK416：材质 morph 触发的有效 alpha = 0', doc.materials[highlight].effectiveAlpha, 0);
  const sink = createDirectSink({ depth: true });
  adapter.update(16, {});
  const submitHidden = adapter.submitMesh(sink.renderer);
  eq('HK416：高光材质透明后 hiddenByAlpha > 0', adapter.stats.hiddenByAlpha > 0, true);
  check('HK416：提交网格数 ≤ 材质数', submitHidden.drawn <= doc.materials.length, true);
  check('HK416：提交的 NDC 全部有限', sink.state.violations.length === 0, sink.state.violations.join(','));
  adapter.clearMorphs();
  near('HK416：clearMorphs 还原高光 alpha', doc.materials[highlight].diffuse[3], baseAlpha, 1e-6);

  // 8.4 hide 子串匹配（英文材质名）+ 未命中告警
  const shadowHide = adapter.setMaterialHiddenPatterns(['shadow']);
  eq('HK416：hide ["shadow"] matched = 2', shadowHide.matched, 2);
  eq('HK416：命中的是 Hair_Shadow/Eye_Shadow', shadowHide.matchedNames.join(','), 'Hair_Shadow_mtr,Eye_Shadow_mtr');
  adapter.resetMaterialVisibility();
  const pupilHide = adapter.setMaterialHiddenPatterns(['Pupil']);
  eq('HK416：hide ["Pupil"] matched = 6', pupilHide.matched, 6);
  adapter.resetMaterialVisibility();
  const jaHide = adapter.setMaterialHiddenPatterns(['影', '輪郭']);
  eq('HK416：日文 hide 规则在本模型 0 命中', jaHide.matched, 0);
  eq('HK416：未命中告警写进 warnings', doc.warnings.some((w) => w.includes('hide 规则')), true);
  adapter.resetMaterialVisibility();
  eq('HK416：getMaterialList 长度 = 材质数', adapter.getMaterialList().length, doc.materials.length);
  eq('HK416：load 时就有 alpha=0 材质（hiddenByAlpha > 0）', adapter.getMaterialList().some((m) => m.hiddenByAlpha), true);
  adapter.update(16, {});
  const beforeHideDrawn = adapter.submitMesh(sink.renderer).drawn;
  adapter.setMaterialHiddenPatterns(['USP']);
  adapter.update(16, {});
  const afterHideDrawn = adapter.submitMesh(sink.renderer).drawn;
  check('HK416：隐藏 13 个 USP 材质后提交网格数减少',
    afterHideDrawn === beforeHideDrawn - 13, `${beforeHideDrawn} → ${afterHideDrawn}`);
  eq('HK416：隐藏计数在 stats 上', adapter.stats.hiddenByUser, 13);
  adapter.dispose();
}

async function testHaku() {
  section('9. 真夹具 TDA Haku（只读）：材质 morph 表情 + 全材质消失');
  if (!fs.existsSync(HAKU_PATH)) {
    console.log(`  （跳过：找不到夹具 ${HAKU_PATH}）`);
    return;
  }
  const adapter = await loadReal(HAKU_PATH);
  const doc = adapter.model;
  console.log(`  夹具：${path.basename(HAKU_PATH)} · ${doc.materials.length} 材质 / ${doc.morphs.length} morph`);

  const disappear = doc.morphs.find((m) => m.name === 'dissapear');
  eq('Haku：找到「dissapear」', !!disappear, true);
  eq('Haku：dissapear 目标是全部材质', disappear.data.indices[0], -1);
  eq('Haku：dissapear 是乘算', disappear.data.calcModes[0], 0);
  adapter.applyMorph('dissapear', 1);
  const allGone = adapter.getMaterialList();
  eq('Haku：全部材质有效 alpha = 0', allGone.every((m) => m.effectiveAlpha === 0), true);
  eq('Haku：目标 -1 展开计量 = 材质数', adapter.stats.morphMaterialAllTargets, doc.materials.length);
  const sink = createDirectSink({ depth: true });
  adapter.update(16, {});
  const gone = adapter.submitMesh(sink.renderer);
  eq('Haku：全部材质消失 → 0 块网格提交', gone.drawn, 0);
  eq('Haku：hiddenByAlpha = 材质数', adapter.stats.hiddenByAlpha, adapter.getMaterialList().length);
  adapter.clearMorphs();

  const tereKeshi = doc.morphs.find((m) => m.name === '照れ消');
  eq('Haku：找到「照れ消」（材质 morph，反向）', !!tereKeshi, true);
  const target = tereKeshi.data.indices[0];
  eq('Haku：照れ消目标是 cheek 材质', doc.materials[target].name, 'cheek');
  adapter.applyMorph('照れ消', 1);
  near('Haku：照れ消把 cheek alpha 乘成 0', doc.materials[target].diffuse[3], 0, 1e-6);
  eq('Haku：cheek 有效 alpha = 0', adapter.getMaterialList()[target].hiddenByAlpha, true);
  adapter.update(16, {});
  const hiddenCheek = adapter.submitMesh(sink.renderer);
  eq('Haku：cheek 不提交，其余材质仍在', hiddenCheek.drawn > 0, true);
  adapter.clearMorphs();
  near('Haku：cheek 恢复 alpha', doc.materials[target].diffuse[3], 1, 1e-6);
  eq('Haku：blush 语义组首选是顶点 morph 照れ', adapter.resolveExpressionName('blush').name, '照れ');
  eq('Haku：照れ消 走 morph 名解析（不被语义归并）', adapter.resolveExpressionName('照れ消').via, 'morph');
  eq('Haku：照れ消 是 inverse（mmd-expression 标注）', adapter.resolveExpressionName('照れ消').inverse, true);
  adapter.dispose();
}

// ────────────────────────────── 10. 语义情绪 setEmotion（合成夹具）──────────────────────────────

async function testEmotionApi(fixture) {
  section('10. PMX 语义情绪 setEmotion：规范名 / 多 morph 组合 / 平滑淡入 / 保持衰减 / 无 morph 降级');
  eq('MMD_EMOTIONS 9 个规范名（与 Live2D 对齐）', MMD_EMOTIONS.join(','),
    'neutral,happy,angry,sad,surprised,blush,tear,blink,smile');
  eq('别名 shy → blush', normalizeMmdEmotion('shy'), 'blush');
  eq('别名 joy → happy', normalizeMmdEmotion('Joy'), 'happy');
  eq('别名 笑顔 → happy', normalizeMmdEmotion('笑顔'), 'happy');
  eq('别名 惊讶 → surprised', normalizeMmdEmotion('惊讶'), 'surprised');
  eq('别名 surprise → surprised', normalizeMmdEmotion('surprise'), 'surprised');
  eq('别名 normal → neutral', normalizeMmdEmotion('normal'), 'neutral');
  eq('未知名字 → null', normalizeMmdEmotion('zzz_未定义'), null);
  const plans = buildEmotionPlan({ detail: {} }, 'smile');
  check('空表达式表：buildEmotionPlan("smile") 可用=false（无 morph 优雅降级，不抛错）',
    plans && plans.name === 'smile' && plans.available === false && plans.entries.length === 0
    && plans.missingGroups.includes('smile'), fmt(plans));
  check('空表达式表："neutral" 永远可用（空组合）',
    buildEmotionPlan({ detail: {} }, 'neutral').available === true
    && buildEmotionPlan({ detail: {} }, 'neutral').entries.length === 0, '');

  const adapter = await makeAdapter(fixture);
  const doc = adapter.model;
  const listed = adapter.listEmotions();
  eq('listEmotions 返回 9 项', listed.length, 9);
  eq('listEmotions 顺序与 MMD_EMOTIONS 一致', listed.map((e) => e.name).join(','), MMD_EMOTIONS.join(','));
  const byName = Object.fromEntries(listed.map((e) => [e.name, e]));
  check('合成夹具（只有 照れ/mouth.a/blink）：blush/blink 可用，smile 等主语义组缺失 → 不可用',
    byName.neutral.available === true && byName.blush.available === true && byName.blink.available === true
    && byName.smile.available === false && byName.happy.available === false
    && byName.surprised.available === false && byName.angry.available === false
    && byName.sad.available === false && byName.tear.available === false,
    fmt(listed.map((e) => [e.name, e.available])));
  check('blush 组合在合成夹具上选了 blush 组（照れ），没有把缺失的 smile 辅助组算进去',
    byName.blush.morphs.length >= 1 && byName.blush.morphs.every((m) => m.group === 'blush')
    && byName.blush.missingGroups.includes('smile'),
    fmt(byName.blush));

  // 未知名字 / 无可用组合：返回 false + 计数，不改变当前状态
  const skipped0 = adapter.stats.emotionSkipped;
  const missed0 = adapter.stats.emotionMissed;
  eq('setEmotion 未知名字 → false', adapter.setEmotion('zzz_未定义'), false);
  eq('未知名字计数 emotionMissed +1', adapter.stats.emotionMissed, missed0 + 1);
  eq('setEmotion("smile") 在缺 smile 组的夹具上 → false', adapter.setEmotion('smile', 1), false);
  eq('无 morph 可写计数 emotionSkipped +1', adapter.stats.emotionSkipped, skipped0 + 1);
  const unchanged = adapter.getEmotionInfo();
  check('无 morph / 未知名被跳过后状态保持 neutral 且无 morph 权重变化',
    unchanged.current === 'neutral' && unchanged.weight === 0 && adapter.getMorphWeights().length === 0,
    fmt(unchanged));

  // 有效情绪：淡入、保持、到期衰减
  const alphaBefore = doc.materials[1].diffuse[3];
  const ok = adapter.setEmotion('shy', 0.8, { holdSec: 0.3, smoothSec: 0.08 });
  eq('setEmotion("shy", 0.8, {holdSec:0.3,smoothSec:0.08}) 接受并归一为 blush', ok, true);
  let info = adapter.getEmotionInfo();
  check('返回状态：current/requested=blush、targetWeight=0.8、holdSec=0.3、smoothSec=0.08',
    info.current === 'blush' && info.requested === 'blush' && Math.abs(info.targetWeight - 0.8) < 1e-6
    && Math.abs(info.holdSec - 0.3) < 1e-6 && Math.abs(info.smoothSec - 0.08) < 1e-6
    && info.plan && info.plan.name === 'blush' && info.plan.entries.length >= 1,
    fmt(info));
  adapter.update(50, {});
  const w1 = adapter.getEmotionInfo().weight;
  check('淡入第 50ms：权重处于 (0.2, 0.7)（指数平滑，不是一步跳到 0.8）', w1 > 0.2 && w1 < 0.7, `w1=${w1}`);
  const blushIndex = byName.blush.morphs[0].index;
  check('morph 权重跟随平滑权重（照れ ≈ w1）', Math.abs(adapter.morphState.weights[blushIndex] - w1) < 1e-3,
    `morph=${adapter.morphState.weights[blushIndex]} w=${w1}`);
  check('blush 材质 morph 实际生效（Cheek alpha 增大）', doc.materials[1].diffuse[3] > alphaBefore + 1e-4,
    `alpha=${doc.materials[1].diffuse[3]} before=${alphaBefore}`);
  adapter.update(150, {});
  const w2 = adapter.getEmotionInfo().weight;
  check('淡入第 200ms：权重继续上升并接近目标（w2 > w1 且 w2 > 0.7）', w2 > w1 && w2 > 0.7, `w1=${w1} w2=${w2}`);
  check('保持窗口内（200ms < 300ms）尚未触发 decay 计数', adapter.getEmotionInfo().stats.decays === 0,
    fmt(adapter.getEmotionInfo().stats));
  // 到期：剩 100ms hold + 之后按 smoothSec 淡出
  for (let i = 0; i < 40; i++) adapter.update(50, {});
  info = adapter.getEmotionInfo();
  check('保持 0.3s 到期后自动衰减：2.2s 后 weight < 0.03、current=neutral、decays ≥ 1',
    info.weight < 0.03 && info.current === 'neutral' && info.stats.decays >= 1 && info.holdRemainingSec === 0,
    fmt(info));
  check('衰减后 morph 权重/材质 alpha 回到基值（残留 < 0.03）',
    Math.abs(adapter.morphState.weights[blushIndex]) < 0.03
    && Math.abs(doc.materials[1].diffuse[3] - alphaBefore) < 0.01,
    `morph=${adapter.morphState.weights[blushIndex]} alpha=${doc.materials[1].diffuse[3]}`);

  // 第三参数字形式 holdSec；holdSec=0 不自动衰减
  eq('setEmotion("blink", 0.6, 0.15) 数字第三参 = holdSec', adapter.setEmotion('blink', 0.6, 0.15), true);
  info = adapter.getEmotionInfo();
  check('数字 holdSec=0.15 被写入状态', Math.abs(info.holdSec - 0.15) < 1e-6 && info.plan.name === 'blink', fmt(info));
  for (let i = 0; i < 12; i++) adapter.update(25, {});
  check('blink 保持短窗口后到期，权重开始下降', adapter.getEmotionInfo().targetWeight === 0,
    fmt(adapter.getEmotionInfo()));
  adapter.setEmotion('neutral');
  eq('clearEmotion() 等价 neutral 且返回 true', adapter.clearEmotion(), true);
  for (let i = 0; i < 90; i++) adapter.update(25, {});
  check('neutral 后 weight=0、current=neutral、无 morph 激活', adapter.getEmotionInfo().weight === 0
    && adapter.getEmotionInfo().current === 'neutral' && adapter.getMorphWeights().length === 0,
    fmt(adapter.getEmotionInfo()));

  adapter.setEmotion('blush', 1, 0);
  for (let i = 0; i < 60; i++) adapter.update(25, {});
  info = adapter.getEmotionInfo();
  check('holdSec=0 不自动衰减：1.5s 后仍保持 blush、weight > 0.98、holdRemaining=0',
    info.current === 'blush' && info.weight > 0.98 && info.holdRemainingSec === 0 && info.targetWeight === 1,
    fmt(info));
  adapter.setEmotion('neutral');
  for (let i = 0; i < 90; i++) adapter.update(25, {});
  eq('neutral 淡出后归零', adapter.getEmotionInfo().weight, 0);

  // 覆盖式无目标降级：把表达式表清空后重编译计划 → setEmotion 拒绝并计数，不抛错、不改变状态
  const originalAll = adapter._exprAll;
  adapter._exprAll = () => ({ detail: {} });
  adapter._emotion.plans = null;
  const skipped1 = adapter.stats.emotionSkipped;
  eq('替换为空表达式表后 setEmotion("blush") → false', adapter.setEmotion('blush', 1), false);
  eq('空表降级计数 emotionSkipped +1', adapter.stats.emotionSkipped, skipped1 + 1);
  adapter._exprAll = originalAll;
  adapter._emotion.plans = null;

  // reload 重置情绪状态与已编译计划
  adapter.setEmotion('blush', 1, 0);
  for (let i = 0; i < 8; i++) adapter.update(25, {});
  await adapter.load({ source: fixture.bytes });
  info = adapter.getEmotionInfo();
  check('同一适配器 reload 后情绪归零（current=neutral、weight=0、plan=null、无激活 morph）',
    info.current === 'neutral' && info.weight === 0 && info.plan === null && adapter.getMorphWeights().length === 0,
    fmt(info));
  adapter.dispose();
}

// ────────────────────────────── 11. 真夹具 HK416：语义情绪组合与形态差异 ──────────────────────────────

async function testEmotionReal() {
  section('11. 真夹具 HK416：setEmotion 多 morph 组合 / 笑与惊讶形态差异 / 平滑衰减');
  if (!fs.existsSync(HK416_PATH)) {
    console.log(`  （跳过：找不到夹具 ${HK416_PATH}）`);
    return;
  }
  const adapter = await loadReal(HK416_PATH);
  const list = adapter.listEmotions();
  const byName = Object.fromEntries(list.map((e) => [e.name, e]));
  const sig = (name) => byName[name].morphs.map((m) => `${m.group}:${m.morphName}@${m.weight}`).join('|');
  check('HK416：9 个情绪全部可用（neutral 空组合）',
    list.length === 9 && list.every((e) => e.available === true), fmt(list.map((e) => [e.name, e.available])));
  check('HK416 smile = 笑い(眼) + 微笑(口角) + にこり(眉) + テレ0(腮红 0.32)',
    sig('smile').includes('smile:笑い@1') && sig('smile').includes('smile:微笑@1')
    && sig('smile').includes('smile:にこり@1') && sig('smile').includes('blush:テレ0@0.32'),
    sig('smile'));
  check('HK416 surprised = びっくりL + びっくりR（双目睁大）+ あ(张嘴 0.72)',
    byName.surprised.morphs.length === 3
    && sig('surprised').includes('surprise:びっくりL@1') && sig('surprised').includes('surprise:びっくりR@1')
    && sig('surprised').includes('mouth.a:あ@0.72'),
    sig('surprised'));
  check('HK416 angry = 睨み(眼) + 怒り(眉)', byName.angry.morphs.length === 2
    && sig('angry').includes('angry:睨み@1') && sig('angry').includes('angry:怒り@1'),
    sig('angry'));
  check('HK416 sad = 泣き目(眼) + 困る(眉) + 左右口角下げ(口角)',
    byName.sad.morphs.length === 4 && sig('sad').includes('sad:泣き目@1')
    && sig('sad').includes('sad:困る@1') && sig('sad').includes('sad:左口角下げ@1')
    && sig('sad').includes('sad:右口角下げ@1'), sig('sad'));
  check('HK416 tear = 涙2 + sad 组合(0.65) + 仅一个泪组（不误拉 涙2L/涙2R 子项）',
    byName.tear.morphs.length === 5 && sig('tear').includes('tear:涙2@0.95')
    && !byName.tear.morphs.some((m) => m.morphName === '涙2L' || m.morphName === '涙2R'),
    sig('tear'));
  check('HK416 happy = smile 组合 + あ(0.28) + 腮红(0.38)', byName.happy.morphs.length === 5
    && sig('happy').includes('mouth.a:あ@0.28') && sig('happy').includes('blush:テレ0@0.38'), sig('happy'));

  const basePos = Float32Array.from(adapter.getSkinnedPositions(true));
  const peak = (a, b) => {
    let m = 0;
    for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
    return m;
  };
  eq('HK416：setEmotion("smile", 1, {holdSec:0.3,smoothSec:0.06}) 接受', adapter.setEmotion('smile', 1, { holdSec: 0.3, smoothSec: 0.06 }), true);
  for (let i = 0; i < 8; i++) adapter.update(25, {});
  const wSmile = adapter.getEmotionInfo().weight;
  const smileIdx = byName.smile.morphs[0].index;
  const blushIdx = byName.smile.morphs[3].index;
  check('HK416 smile 200ms：权重 > 0.9，笑い≈w、テレ0≈0.32w，状态平滑过渡',
    wSmile > 0.9 && wSmile < 1
    && Math.abs(adapter.morphState.weights[smileIdx] - wSmile) < 1e-3
    && Math.abs(adapter.morphState.weights[blushIdx] - 0.32 * wSmile) < 1e-3,
    `w=${wSmile} 笑い=${adapter.morphState.weights[smileIdx]} テレ0=${adapter.morphState.weights[blushIdx]}`);
  const smilePos = Float32Array.from(adapter.getSkinnedPositions(true));
  const smileDisp = peak(smilePos, basePos);
  check('HK416 smile 产生明显顶点形变（最大位移 > 0.02）且无 NaN',
    smileDisp > 0.02 && smilePos.every(Number.isFinite), `disp=${smileDisp}`);
  // 等 smile 完全衰减
  for (let i = 0; i < 80; i++) adapter.update(25, {});
  check('HK416 smile 保持到期后衰减回 neutral、回到基形态（残差 < 0.005）',
    adapter.getEmotionInfo().current === 'neutral' && adapter.getEmotionInfo().weight < 0.005
    && peak(adapter.getSkinnedPositions(true), basePos) < 0.005,
    `w=${adapter.getEmotionInfo().weight} disp=${peak(adapter.getSkinnedPositions(true), basePos)}`);
  eq('HK416：setEmotion("surprised", 1, {holdSec:0.3,smoothSec:0.06}) 接受', adapter.setEmotion('surprised', 1, { holdSec: 0.3, smoothSec: 0.06 }), true);
  for (let i = 0; i < 8; i++) adapter.update(25, {});
  const wSurprise = adapter.getEmotionInfo().weight;
  const surprisePos = Float32Array.from(adapter.getSkinnedPositions(true));
  check('HK416 surprised 200ms：びっくりL/R≈w、あ≈0.72w',
    wSurprise > 0.9 && Math.abs(adapter.morphState.weights[byName.surprised.morphs[0].index] - wSurprise) < 1e-3
    && Math.abs(adapter.morphState.weights[byName.surprised.morphs[2].index] - 0.72 * wSurprise) < 1e-3,
    `w=${wSurprise}`);
  const surpriseDisp = peak(surprisePos, basePos);
  const between = peak(smilePos, surprisePos);
  check('HK416「笑」与「惊讶」是不同形态（顶点差 > 0.02），且都偏离基形态',
    between > 0.02 && surpriseDisp > 0.02, `smile=${smileDisp} surprise=${surpriseDisp} between=${between}`);
  for (let i = 0; i < 90; i++) adapter.update(25, {});
  check('HK416 surprised 衰减回 neutral（weight < 0.005）', adapter.getEmotionInfo().current === 'neutral'
    && adapter.getEmotionInfo().weight < 0.005 && peak(adapter.getSkinnedPositions(true), basePos) < 0.005,
    `w=${adapter.getEmotionInfo().weight}`);
  adapter.dispose();
}

// ────────────────────────────── main ──────────────────────────────

async function main() {
  const started = Date.now();
  console.log('自研引擎 · PMX 表情（材质/组合 morph）与元素显隐 无头测试');
  console.log(`  node ${process.version} · 零第三方依赖 · 合成夹具程序化生成 · 真夹具只读`);

  const { fixture } = testFixture();
  await testMaterialMorphMultiply(fixture);
  await testMaterialMorphAdd(fixture);
  await testGroupRecursion(fixture);
  await testAlphaHidden(fixture);
  await testVisibilityApi(fixture);
  await testExpressionApi(fixture);
  await testHk416();
  await testHaku();
  await testEmotionApi(fixture);
  await testEmotionReal();

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const elapsed = Date.now() - started;
  console.log('\n──────────────────────────────────────────────');
  console.log(`结果：${passed} 通过 / ${failed} 失败（共 ${results.length} 条断言，耗时 ${elapsed} ms）`);
  if (failed === 0) {
    console.log('全绿：材质 morph 28 字段（乘算/加算）→ 组合 morph 递归 → 有效 alpha 隐藏 → 元素显隐 → 表情语义解析（21 组 / 多语言别名 / 卡片映射 / 低置信）链路成立 ✔');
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
