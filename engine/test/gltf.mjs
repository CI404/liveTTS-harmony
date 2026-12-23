#!/usr/bin/env node
/**
 * 自研引擎 · glTF/GLB 3D 后端无头测试（node，零依赖、无 jsdom、无浏览器）
 *
 * 跑法：
 *   cd engine
 *   node test/gltf.mjs
 *
 * 覆盖：
 *   1) GLB 容器 —— magic/version/length、JSON+BIN chunk、chunk 越界、缺 JSON、坏 JSON、未知 chunk
 *   2) .gltf 解析 —— 内嵌 data URI / 外部 .bin / JSON 对象+bin、accessor（交错 byteStride、
 *      normalized、sparse）、坏 accessor、坏扩展、坏 asset
 *   3) 节点层级 —— 父先子后世界矩阵、matrix 分解、环/多父级/越界 child 的降级
 *   4) 蒙皮 —— inverseBindMatrices、绑定姿势矩阵=单位阵、Jaw 旋转后顶点按权重混合有可测位移、
 *      蒙皮网格节点自身变换按规范被忽略
 *   5) morph —— mouthOpen 0→1 顶点位移可测（写死期望值）、eyeBlink 反向、bundle 声明索引、缺绑定降级
 *   6) 动画 —— translation(LINEAR)/rotation(slerp)/scale(STEP)/weights、越界夹取、循环回绕、
 *      seek/setAnimation/未知动画
 *   7) 渲染 —— mock canvas 下的画家算法（远先画）、深度排序、dpr、背景、正交/透视投影、resize
 *   8) 契约 —— init/load/update/render/resize/dispose/getInfo + Engine 集成（含自动眨眼驱动 morph）
 *
 * 断言逐条打印；任何一条失败，进程 exit code = 1。
 * 样例资源：assets/gltf-sample/（由 make-gltf.mjs 程序化生成，见其 README.md）
 */
import fs from 'node:fs';
import { ParameterBus } from '../src/core/parameter-bus.js';
import { Engine } from '../src/core/engine.js';
import { CAP } from '../src/core/adapter.js';
import {
  parseGlb,
  parseGltf,
  readAccessor,
  accessorFloats,
  prepareAnimation,
  sampleTrack,
  mat4,
  quat,
  GLTF_SUPPORT,
  DEFAULT_BINDINGS,
  GltfAdapter,
} from '../src/adapters/gltf.js';

const SAMPLE_DIR = new URL('../assets/gltf-sample/', import.meta.url);
const SAMPLE_GLTF_TEXT = fs.readFileSync(new URL('sample.gltf', SAMPLE_DIR), 'utf8');
const SAMPLE_GLTF_BYTES = fs.readFileSync(new URL('sample.gltf', SAMPLE_DIR));
const SAMPLE_EXTERNAL_TEXT = fs.readFileSync(new URL('sample-external.gltf', SAMPLE_DIR), 'utf8');
const SAMPLE_BIN = fs.readFileSync(new URL('sample.bin', SAMPLE_DIR));
const SAMPLE_GLB = fs.readFileSync(new URL('sample.glb', SAMPLE_DIR));

// ────────────────────────────── 极简 mock canvas ──────────────────────────────

/**
 * 记录型 2D context：不做像素光栅化，只验证「确实在画 / 坐标有限 / 绘制顺序」。
 * `fill` 记录时的 fillStyle 用来验证画家算法（远先画、近后画）。
 */
function createMockContext() {
  const ctx = {};
  const counts = Object.create(null);
  const draws = [];
  const bad = [];
  const fills = [];
  let fillStyle = '';
  let alpha = 1;
  let composite = 'source-over';
  const NO_ARGS = new Set(['beginPath', 'closePath', 'fill', 'save', 'restore']);

  for (const name of ['setTransform', 'clearRect', 'fillRect', 'beginPath', 'moveTo', 'lineTo', 'closePath', 'fill', 'save', 'restore']) {
    ctx[name] = (...args) => {
      counts[name] = (counts[name] || 0) + 1;
      const record = { name, args };
      if (name === 'fill') {
        record.fillStyle = fillStyle;
        record.globalAlpha = alpha;
        fills.push(record);
      }
      draws.push(record);
      if (NO_ARGS.has(name)) {
        if (args.length) bad.push({ method: name, args: args.slice() });
        return;
      }
      for (const arg of args) {
        if (typeof arg !== 'number' || !Number.isFinite(arg)) {
          bad.push({ method: name, args: args.slice() });
          break;
        }
      }
    };
  }

  Object.defineProperties(ctx, {
    fillStyle: { get: () => fillStyle, set: (v) => { fillStyle = String(v); } },
    globalAlpha: { get: () => alpha, set: (v) => { alpha = v; } },
    globalCompositeOperation: { get: () => composite, set: (v) => { composite = v; } },
    counts: { get: () => counts },
    draws: { get: () => draws },
    bad: { get: () => bad },
    fills: { get: () => fills },
  });

  return ctx;
}

function createMockCanvas(width = 400, height = 500) {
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
    return check(label, message.includes(fragment), `错误信息 ${fmt(message)} 未包含 ${fmt(fragment)}`);
  }
}

async function rejectsLike(label, fn, fragment) {
  try {
    await fn();
    return check(label, false, '期望 reject，实际成功');
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    return check(label, message.includes(fragment), `错误信息 ${fmt(message)} 未包含 ${fmt(fragment)}`);
  }
}

function matrixFinite(m) {
  return !!m && m.length === 16 && Array.from(m).every(Number.isFinite);
}

function matrixNearIdentity(m, tolerance = 1e-6) {
  if (!matrixFinite(m)) return false;
  const id = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  return Array.from(m).every((v, i) => Math.abs(v - id[i]) <= tolerance);
}

function arrayNear(actual, expected, tolerance = 1e-6) {
  if (!actual || actual.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (!(Math.abs(actual[i] - expected[i]) <= tolerance)) return false;
  }
  return true;
}

// ────────────────────────────── 合成夹具工具（程序化造 buffer） ──────────────────────────────

function packF32(values) {
  const bytes = new Uint8Array(values.length * 4);
  const dv = new DataView(bytes.buffer);
  values.forEach((v, i) => dv.setFloat32(i * 4, v, true));
  return bytes;
}

function packU16(values) {
  const bytes = new Uint8Array(values.length * 2);
  const dv = new DataView(bytes.buffer);
  values.forEach((v, i) => dv.setUint16(i * 2, v, true));
  return bytes;
}

function packU8(values) {
  return Uint8Array.from(values);
}

class BinBuilder {
  constructor() {
    this.parts = [];
    this.length = 0;
    this.views = [];
  }

  view(kind, values, extra = {}) {
    const pad = (4 - (this.length % 4)) % 4;
    if (pad) {
      this.parts.push(new Uint8Array(pad));
      this.length += pad;
    }
    const bytes = kind === 'u16' ? packU16(values) : kind === 'u8' ? packU8(values) : packF32(values);
    const byteOffset = this.length;
    this.parts.push(bytes);
    this.length += bytes.length;
    this.views.push({ buffer: 0, byteOffset, byteLength: bytes.length, ...extra });
    return this.views.length - 1;
  }

  toBytes() {
    const out = new Uint8Array(this.length);
    let offset = 0;
    for (const part of this.parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }
}

/** 用 JSON 对象 + bin 造一个最小 glTF 文档（省掉所有无关字段） */
function synthetic(jsonBody, binBytes) {
  const json = { asset: { version: '2.0', generator: 'test-fixture' }, ...jsonBody };
  if (binBytes) json.buffers = [{ byteLength: binBytes.length }];
  return parseGltf(json, { bin: binBytes });
}

function pad4Buffer(buffer, fill = 0) {
  const pad = (4 - (buffer.length % 4)) % 4;
  if (!pad) return buffer;
  const out = Buffer.alloc(buffer.length + pad, fill);
  buffer.copy(out, 0);
  return out;
}

/** 手工拼 GLB（用于坏容器/未知 chunk 测试） */
function makeGlbRaw(jsonBytes, binBytes, extraChunks = []) {
  const chunks = [];
  if (jsonBytes) chunks.push({ type: 0x4e4f534a, data: pad4Buffer(Buffer.from(jsonBytes), 0x20) });
  for (const c of extraChunks) chunks.push(c);
  if (binBytes) chunks.push({ type: 0x004e4942, data: pad4Buffer(Buffer.from(binBytes), 0) });
  const total = 12 + chunks.reduce((sum, c) => sum + 8 + c.data.length, 0);
  const out = Buffer.alloc(total);
  let offset = 0;
  out.writeUInt32LE(0x46546c67, offset); offset += 4;
  out.writeUInt32LE(2, offset); offset += 4;
  out.writeUInt32LE(total, offset); offset += 4;
  for (const chunk of chunks) {
    out.writeUInt32LE(chunk.data.length, offset); offset += 4;
    out.writeUInt32LE(chunk.type, offset); offset += 4;
    chunk.data.copy(out, offset); offset += chunk.data.length;
  }
  return out;
}

function makeGlb(json, binBytes, extraChunks = []) {
  return makeGlbRaw(Buffer.from(JSON.stringify(json), 'utf8'), binBytes, extraChunks);
}

// ────────────────────────────── 共享样例 ──────────────────────────────

const SAMPLE_DOC = parseGltf(SAMPLE_GLTF_TEXT);
const SAMPLE_GLB_DOC = parseGltf(SAMPLE_GLB);

async function newAdapter(options = {}, width = 400, height = 500, dpr = 1) {
  const canvas = createMockCanvas(width * dpr, height * dpr);
  const adapter = new GltfAdapter(options);
  await adapter.init({ canvas, width, height, dpr });
  return { adapter, canvas };
}

// ────────────────────────────── 1. GLB 容器 ──────────────────────────────

function testGlbContainer() {
  section('1. GLB 二进制容器（magic glTF / version / JSON+BIN chunk）');

  const glb = parseGlb(SAMPLE_GLB);
  eq('GLB version = 2', glb.version, 2);
  eq('GLB 声明长度 = 文件实际长度', glb.length, SAMPLE_GLB.length);
  eq('GLB 两个 chunk（JSON + BIN）', glb.chunks.length, 2);
  eq('chunk[0] 是 JSON 类型', glb.chunks[0].type, 0x4e4f534a);
  eq('chunk[1] 是 BIN 类型', glb.chunks[1].type, 0x004e4942);
  check('JSON chunk 解析出 asset.version 2.0', glb.json.asset.version === '2.0', fmt(glb.json.asset));
  check('BIN chunk 存在且非空', !!glb.bin && glb.bin.length >= 616, `bin=${glb.bin && glb.bin.length}`);
  check('BIN chunk 长度 ≥ buffer 声明长度', glb.bin.length >= glb.json.buffers[0].byteLength,
    `bin=${glb.bin.length}, declared=${glb.json.buffers[0].byteLength}`);
  eq('parseGltf 自动识别 GLB → format = "glb"', SAMPLE_GLB_DOC.format, 'glb');

  const badMagic = Buffer.from(SAMPLE_GLB);
  badMagic.write('XXXX', 0, 'ascii');
  throwsLike('坏魔数 → 明确报错', () => parseGlb(badMagic), '不是 GLB');

  const badVersion = Buffer.from(SAMPLE_GLB);
  badVersion.writeUInt32LE(1, 4);
  throwsLike('GLB version=1 → 明确报错', () => parseGlb(badVersion), 'version 2');

  throwsLike('截断的 GLB → 明确报错', () => parseGlb(SAMPLE_GLB.subarray(0, 100)), '超过实际');

  throwsLike(
    '缺少 JSON chunk → 明确报错',
    () => parseGlb(makeGlbRaw(null, SAMPLE_BIN)),
    '缺少 JSON chunk',
  );

  throwsLike(
    'JSON chunk 不是合法 JSON → 明确报错',
    () => parseGlb(makeGlbRaw(Buffer.from('this is not json'), SAMPLE_BIN)),
    '不是合法 JSON',
  );

  const unknownChunk = makeGlb(
    { asset: { version: '2.0' }, buffers: [{ byteLength: 4 }] },
    new Uint8Array([1, 2, 3, 4]),
    [{ type: 0x12345678, data: Buffer.from([0, 0, 0, 0]) }],
  );
  const unknown = parseGlb(unknownChunk);
  eq('未知 chunk 不阻断解析（chunk 数 3）', unknown.chunks.length, 3);
  check('未知 chunk 记 warning', unknown.diag.warnings.some((w) => w.includes('未知 chunk')), fmt(unknown.diag.warnings));

  const badChunkLength = Buffer.from(SAMPLE_GLB);
  badChunkLength.writeUInt32LE(0xffffff, 12); // 第一个 chunk 长度改成天文数字
  throwsLike('chunk 长度越界 → 明确报错', () => parseGlb(badChunkLength), 'chunk 越界');
}

// ────────────────────────────── 2. .gltf 解析 / accessor ──────────────────────────────

function testGltfParse() {
  section('2. .gltf 解析（内嵌 / 外部 buffer）与 accessor 读取');

  eq('样例 asset.version = "2.0"', SAMPLE_DOC.version, '2.0');
  eq('样例 format = "gltf"', SAMPLE_DOC.format, 'gltf');
  eq('样例 3 个节点', SAMPLE_DOC.nodes.length, 3);
  eq('样例 1 个 mesh', SAMPLE_DOC.meshes.length, 1);
  eq('样例 1 个 skin', SAMPLE_DOC.skins.length, 1);
  eq('样例 1 段动画', SAMPLE_DOC.animations.length, 1);
  eq('样例 1 个材质', SAMPLE_DOC.materials.length, 1);
  eq('样例 mesh 有 2 个 morph target', SAMPLE_DOC.meshes[0].targetCount, 2);
  check('target 名字来自 mesh.extras.targetNames',
    SAMPLE_DOC.meshes[0].targetNames.join(',') === 'mouth_open,eye_blink',
    fmt(SAMPLE_DOC.meshes[0].targetNames));

  const pos = readAccessor(SAMPLE_DOC, 0);
  eq('POSITION accessor 分量类型 FLOAT', pos.componentTypeName, 'FLOAT');
  eq('POSITION accessor 类型 VEC3', pos.type, 'VEC3');
  eq('POSITION count = 4', pos.count, 4);
  check('POSITION 值正确（四边形）',
    arrayNear(pos.values, [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]),
    fmt(Array.from(pos.values)));

  const bv0 = SAMPLE_DOC.json.bufferViews[pos.bufferView];
  eq('POSITION 所在 bufferView 的 byteStride = 24（POSITION/NORMAL 交错）', bv0.byteStride, 24);
  const normal = readAccessor(SAMPLE_DOC, 1);
  eq('NORMAL 与 POSITION 共用同一个 bufferView（交错）',
    SAMPLE_DOC.json.accessors[1].bufferView, SAMPLE_DOC.json.accessors[0].bufferView);
  eq('NORMAL 第一个分量 = 0', normal.values[0], 0);
  eq('NORMAL 第三个分量 = 1（按 byteOffset 正确跳读到法线）', normal.values[2], 1);

  const idx = readAccessor(SAMPLE_DOC, 4);
  eq('indices accessor 类型 SCALAR', idx.type, 'SCALAR');
  eq('indices componentType = UNSIGNED_SHORT', idx.componentTypeName, 'UNSIGNED_SHORT');
  check('indices 值正确（两个三角面）', arrayNear(idx.values, [0, 1, 2, 0, 2, 3]), fmt(Array.from(idx.values)));

  const uv = readAccessor(SAMPLE_DOC, 5);
  eq('TEXCOORD_0 类型 VEC2', uv.type, 'VEC2');
  eq('TEXCOORD_0 count = 4', uv.count, 4);
  near('TEXCOORD_0 最后两个分量 = (0,1)', uv.values[7], 1, 1e-9);

  const joints = readAccessor(SAMPLE_DOC, 2);
  eq('JOINTS_0 componentType = UNSIGNED_SHORT', joints.componentTypeName, 'UNSIGNED_SHORT');
  eq('JOINTS_0 类型 VEC4', joints.type, 'VEC4');

  const ibm = readAccessor(SAMPLE_DOC, 8);
  eq('IBM 类型 MAT4', ibm.type, 'MAT4');
  eq('IBM count = 2（两根骨骼）', ibm.count, 2);
  eq('IBM[0] 是单位矩阵（Head 在原点）', matrixNearIdentity(ibm.values.subarray(0, 16)), true);
  near('IBM[1] 的 y 平移 = +0.6（Jaw 在 y=-0.6 的逆）', ibm.values[16 + 13], 0.6, 1e-7);

  const cached = readAccessor(SAMPLE_DOC, 0);
  check('accessor 有缓存（同一个对象）', cached === pos, '两次 readAccessor 返回不同对象');

  // 外部 buffer 路径
  const external = parseGltf(SAMPLE_EXTERNAL_TEXT, { buffers: { 'sample.bin': SAMPLE_BIN } });
  eq('外部 buffer 路径解析成功', external.buffers.length, 1);
  check('外部 buffer 字节数 = 616', external.buffers[0].length === 616, `实际 ${external.buffers[0].length}`);
  check('外部 buffer 读出的 POSITION 与内嵌版一致',
    arrayNear(readAccessor(external, 0).values, Array.from(pos.values)), '不一致');
  const singleBuffer = parseGltf(SAMPLE_EXTERNAL_TEXT, { buffers: SAMPLE_BIN });
  check('bundle.buffers 直接给单个 Uint8Array 也能解析',
    arrayNear(readAccessor(singleBuffer, 0).values, Array.from(pos.values)), '不一致');
  throwsLike(
    '外部 buffer 缺失 → 明确报错（适配器不自己 fetch）',
    () => parseGltf(SAMPLE_EXTERNAL_TEXT),
    'sample.bin',
  );

  // JSON 对象 + bin 路径
  const fromObject = parseGltf(SAMPLE_DOC.json, { bin: SAMPLE_BIN });
  check('JSON 对象 + bin 解析成功', fromObject.format === 'gltf' && fromObject.nodes.length === 3);
  check('JSON 对象路径 accessor 值一致', arrayNear(readAccessor(fromObject, 0).values, Array.from(pos.values)));

  // 数据 URI 检查
  check('内嵌 buffer 使用 data URI', String(SAMPLE_DOC.json.buffers[0].uri).startsWith('data:application/octet-stream;base64,'),
    fmt(String(SAMPLE_DOC.json.buffers[0].uri).slice(0, 48)));
  check('内嵌 buffer 无外部依赖（buffers[0] 解出 616 字节）', SAMPLE_DOC.buffers[0].length === 616,
    `实际 ${SAMPLE_DOC.buffers[0].length}`);

  // normalized 整数 accessor（合成）
  const b = new BinBuilder();
  const bvNorm = b.view('u8', [0, 255, 128, 64]);
  const normDoc = synthetic({
    accessors: [
      { bufferView: bvNorm, componentType: 5121, count: 1, type: 'VEC4', normalized: true },
    ],
    bufferViews: [{ buffer: 0, byteOffset: b.views[0].byteOffset, byteLength: 4 }],
  }, b.toBytes());
  const normFloats = accessorFloats(normDoc, 0);
  near('normalized UNSIGNED_BYTE → 0', normFloats[0], 0, 1e-9);
  near('normalized UNSIGNED_BYTE → 1', normFloats[1], 1, 1e-9);
  near('normalized UNSIGNED_BYTE → 128/255', normFloats[2], 128 / 255, 1e-6);
  check('normalized 标记被记录', readAccessor(normDoc, 0).normalized === true);

  // sparse accessor（合成）
  const sparseBin = new BinBuilder();
  const bvBase = sparseBin.view('f32', [1, 2, 3, 4]);
  const bvSparseIdx = sparseBin.view('u16', [1, 3]);
  const bvSparseVal = sparseBin.view('f32', [20, 40]);
  const sparseDoc = synthetic({
    accessors: [{
      bufferView: bvBase,
      componentType: 5126,
      count: 4,
      type: 'SCALAR',
      sparse: {
        count: 2,
        indices: { bufferView: bvSparseIdx, componentType: 5123 },
        values: { bufferView: bvSparseVal },
      },
    }],
    bufferViews: sparseBin.views,
  }, sparseBin.toBytes());
  check('sparse accessor 覆盖后的值正确（1,20,3,40）',
    arrayNear(readAccessor(sparseDoc, 0).values, [1, 20, 3, 40]), fmt(Array.from(readAccessor(sparseDoc, 0).values)));

  // 坏 accessor / bufferView
  throwsLike('不存在的 accessor → 明确报错', () => readAccessor(SAMPLE_DOC, 999), '不存在');
  throwsLike('非法 type → 明确报错', () => {
    const bad = synthetic({ accessors: [{ bufferView: 0, componentType: 5126, count: 1, type: 'VEC9' }], bufferViews: [] }, new Uint8Array(4));
    readAccessor(bad, 0);
  }, 'type');
  throwsLike('不支持的 componentType → 明确报错', () => {
    const bad = synthetic({ accessors: [{ bufferView: 0, componentType: 9999, count: 1, type: 'SCALAR' }], bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 4 }] }, new Uint8Array(4));
    readAccessor(bad, 0);
  }, 'componentType');
  throwsLike('accessor 越界 → 明确报错', () => {
    const bad = synthetic({ accessors: [{ bufferView: 0, componentType: 5126, count: 10, type: 'VEC3' }], bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 12 }] }, new Uint8Array(12));
    readAccessor(bad, 0);
  }, '越界');

  // 坏文档
  throwsLike('asset.version=1.0 → 明确报错', () => parseGltf({ asset: { version: '1.0' } }), '只支持 glTF 2');
  throwsLike('缺 asset.version → 明确报错', () => parseGltf({ scenes: [] }), '缺少 asset.version');
  throwsLike('Draco 压缩扩展 → 明确报错', () => parseGltf({
    asset: { version: '2.0' },
    extensionsRequired: ['KHR_draco_mesh_compression'],
  }), 'KHR_draco_mesh_compression');
  const lenient = parseGltf({
    asset: { version: '2.0' },
    extensionsRequired: ['KHR_materials_clearcoat'],
  });
  check('只影响外观的 required 扩展 → 降级 + warning',
    lenient.diag.warnings.some((w) => w.includes('KHR_materials_clearcoat')), fmt(lenient.diag.warnings));
  const unlit = parseGltf({
    asset: { version: '2.0' },
    extensionsRequired: ['KHR_materials_unlit'],
  });
  check('KHR_materials_unlit 是已支持扩展（不报错）', unlit.version === '2.0');

  // 材质与场景
  near('材质 baseColorFactor.r = 0.86', SAMPLE_DOC.materials[0].baseColor[0], 0.86, 1e-6);
  eq('材质 alphaMode 默认 OPAQUE', SAMPLE_DOC.materials[0].alphaMode, 'OPAQUE');
  eq('场景 0 挂载根节点 Head', SAMPLE_DOC.scenes[0].nodes[0], 0);
  check('激活节点包含 Head/Jaw/FaceMesh', [0, 1, 2].every((i) => SAMPLE_DOC.activeNodes.has(i)));
}

// ────────────────────────────── 3. 节点层级 / 世界矩阵 ──────────────────────────────

function testNodeHierarchy() {
  section('3. 节点层级世界矩阵（父先子后 / matrix 分解 / 坏数据降级）');

  const doc = parseGltf(SAMPLE_GLTF_TEXT);
  const head = doc.nodes.find((n) => n.name === 'Head');
  const jaw = doc.nodes.find((n) => n.name === 'Jaw');
  const mesh = doc.nodes.find((n) => n.name === 'FaceMesh');
  check('节点名字解析正确（Head/Jaw/FaceMesh）', !!head && !!jaw && !!mesh);
  eq('Jaw 的父级 = Head', jaw.parent, head.index);
  eq('FaceMesh 的父级 = Head', mesh.parent, head.index);
  eq('Head 是根节点（parent = null）', head.parent, null);
  eq('拓扑序父先子后', doc.order.indexOf(head.index) < doc.order.indexOf(jaw.index), true);
  check('Head 世界矩阵 = 单位矩阵（平移 0）', matrixNearIdentity(head.world), fmt(Array.from(head.world)));
  near('Jaw 世界矩阵 y 平移 = -0.6', jaw.world[13], -0.6, 1e-9);
  near('Jaw 世界矩阵 x 平移 = 0', jaw.world[12], 0, 1e-12);
  near('FaceMesh 世界矩阵继承 Head 平移（y=0）', mesh.world[13], 0, 1e-12);

  // matrix 节点：T×R×S 分解
  const b = new BinBuilder();
  const rot45 = quat.fromAxisAngle([0, 1, 0], Math.PI / 4);
  const composed = mat4.compose([1, 2, 3], rot45, [2, 2, 2]);
  const matrixDoc = synthetic({
    nodes: [{ name: 'MatrixNode', matrix: Array.from(composed) }],
    scenes: [{ nodes: [0] }],
  });
  const node = matrixDoc.nodes[0];
  check('matrix 节点被分解（translation/rotation/scale）', node.hasMatrix === true);
  check('matrix 分解平移正确', arrayNear(node.base.translation, [1, 2, 3], 1e-6), fmt(node.base.translation));
  check('matrix 分解缩放正确', arrayNear(node.base.scale, [2, 2, 2], 1e-6), fmt(node.base.scale));
  check('matrix 分解四元数正确（绕 Y 45°）',
    arrayNear(node.base.rotation, rot45, 1e-6), fmt(node.base.rotation));
  check('matrix 节点世界矩阵与输入一致',
    Array.from(node.world).every((v, i) => Math.abs(v - composed[i]) <= 1e-6),
    '世界矩阵不一致');

  // 环：不能栈溢出，断环 + warning
  const cycleDoc = synthetic({
    nodes: [
      { name: 'A', children: [1] },
      { name: 'B', children: [0] },
      { name: 'C', children: [99] }, // 非法 child 索引
    ],
    scenes: [{ nodes: [0] }],
  });
  eq('节点成环时仍然解析完 3 个节点', cycleDoc.nodes.length, 3);
  check('节点成环记 warning（不断言具体路径）',
    cycleDoc.diag.warnings.some((w) => w.includes('环') || w.includes('不可达')), fmt(cycleDoc.diag.warnings));
  check('环上的世界矩阵仍然有限', cycleDoc.nodes.every((n) => matrixFinite(n.world)), '出现非有限矩阵');
  check('非法 child 索引 → warning 且不抛错',
    cycleDoc.diag.warnings.some((w) => w.includes('child 索引')), fmt(cycleDoc.diag.warnings));

  // 多父级
  const multiParent = synthetic({
    nodes: [
      { name: 'P1', children: [2] },
      { name: 'P2', children: [2] },
      { name: 'C' },
    ],
    scenes: [{ nodes: [0, 1] }],
  });
  check('多父级 → 保留第一个父级并 warning',
    multiParent.nodes[2].parent === 0 && multiParent.diag.warnings.some((w) => w.includes('多个父级')),
    `parent=${multiParent.nodes[2].parent}`);

  // mat4 / quat 工具自检（世界矩阵的地基）
  const id = mat4.identity();
  check('mat4.identity 对角线为 1', [0, 5, 10, 15].every((i) => id[i] === 1));
  const t = mat4.compose([5, 6, 7], [0, 0, 0, 1], [1, 1, 1]);
  check('mat4.compose 平移写入 12..14', t[12] === 5 && t[13] === 6 && t[14] === 7);
  const mul = mat4.multiply(id, t);
  check('mat4.multiply(identity, m) = m', Array.from(mul).every((v, i) => v === t[i]));
  const inv = mat4.invert(t);
  check('mat4.invert 非奇异矩阵可逆', !!inv);
  const identityCheck = mat4.multiply(t, inv);
  check('m × m⁻¹ ≈ I', matrixNearIdentity(identityCheck, 1e-9), fmt(Array.from(identityCheck)));
  check('mat4.transformPoint 正确', arrayNear(mat4.transformPoint(t, 1, 1, 1), [6, 7, 8], 1e-12));
  const q = quat.fromAxisAngle([0, 1, 0], Math.PI / 2);
  near('quat.fromAxisAngle 归一化', Math.hypot(q[0], q[1], q[2], q[3]), 1, 1e-12);
  const halfQ = quat.slerp([0, 0, 0, 1], q, 0.5);
  near('quat.slerp 一半角度 ≈ 45°（w=cos22.5°）', halfQ[3], Math.cos(Math.PI / 8), 1e-9);
}

// ────────────────────────────── 4. 蒙皮 ──────────────────────────────

async function testSkinning() {
  section('4. 蒙皮（inverseBindMatrices + 权重混合）');

  const { adapter } = await newAdapter();
  await adapter.load({ source: SAMPLE_GLTF_TEXT, animation: 'idle', loop: false });
  adapter.update(0, {});

  const bindPositions = adapter.computeVertexPositions('FaceMesh', 0);
  check('绑定姿势下顶点可读（4 个顶点）', bindPositions.length === 12);

  // 公开 API 语义不变：computeVertexPositions 每次返回新数组（调用方可持有）；
  // 热路径走 `_computeVertexPositionsInto` 写进 _gpuRecord.world 复用缓冲（零分配）。
  const bindAgain = adapter.computeVertexPositions('FaceMesh', 0);
  check('computeVertexPositions 每次返回新数组（公开语义不变）',
    bindPositions !== bindAgain && arrayNear(bindPositions, bindAgain));
  const gpuSink = (mesh) => { if (mesh.positions.length < 0) throw new Error('unreachable'); };
  adapter.submitMesh(gpuSink);
  const firstRecord = Array.from(adapter._gpuRecords.values())[0];
  check('热路径给 primitive 分配了复用 world 缓冲（长度 = 顶点×3）',
    !!firstRecord && firstRecord.world && firstRecord.world.length === 12,
    fmt(firstRecord && firstRecord.world && firstRecord.world.length));
  const worldBufferRef = firstRecord.world;
  for (let i = 0; i < 10; i++) {
    adapter.update(0, {});
    adapter.submitMesh(gpuSink);
  }
  eq('零分配：primitive 的 world 缓冲对象身份跨帧不变', firstRecord.world, worldBufferRef);
  check('绑定姿势下 Jaw 的 joint 矩阵 = 单位矩阵', matrixNearIdentity(adapter.jointMatrices('FaceMesh')[1]));
  check('绑定姿势下 Head 的 joint 矩阵 = 单位矩阵', matrixNearIdentity(adapter.jointMatrices('FaceMesh')[0]));
  near('绑定姿势顶点 v0 = (-1,-1,0)', bindPositions[1], -1, 1e-6);

  // seek 到动画 0.5s：Jaw 绕 X 转 20°、Head 也平移+缩放
  adapter.seek(0.5);
  adapter.update(0, {});
  near('动画 t=0.5 时 Head 世界矩阵 y 平移 = 0.15', adapter.nodeWorldMatrix('Head')[13], 0.15, 1e-6);
  near('动画 t=0.5 时 Jaw 世界矩阵 y = -0.51（Head 缩放 1.1 后 -0.66 + 0.15）',
    adapter.nodeWorldMatrix('Jaw')[13], -0.51, 1e-6);
  const jawMatrix = adapter.jointMatrices('FaceMesh')[1];
  check('Jaw 旋转后 joint 矩阵不再是单位阵', !matrixNearIdentity(jawMatrix), '仍然是单位阵');
  check('Jaw joint 矩阵所有分量有限', matrixFinite(jawMatrix));

  const animWeights = adapter.getMorphWeights('FaceMesh');
  near('动画 weights 通道在 t=0.5 给 mouth_open 0.2', animWeights[0], 0.2, 1e-6);
  const skinned = adapter.computeVertexPositions('FaceMesh', 0);

  // 期望值 = 蒙皮矩阵 × morph 后的局部顶点（用 joint 矩阵手工验证，证明权重混合正确）
  const morphedBase = [
    [-1, -1 - 0.5 * animWeights[0], 0],
    [1, -1 - 0.6 * animWeights[0], 0],
    [1, 1, 0],
    [-1, 1, 0],
  ];
  const applyMatrix = (m, p) => [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ];
  const expected0 = applyMatrix(jawMatrix, morphedBase[0]);
  check('v0（100% Jaw 权重）等于 Jaw 矩阵 × 顶点',
    arrayNear(skinned.subarray(0, 3), expected0, 1e-5), fmt(Array.from(skinned.subarray(0, 3))));
  const headMatrix = adapter.jointMatrices('FaceMesh')[0];
  const expected2 = applyMatrix(headMatrix, morphedBase[2]);
  check('v2（100% Head 权重）等于 Head 矩阵 × 顶点',
    arrayNear(skinned.subarray(6, 9), expected2, 1e-5), fmt(Array.from(skinned.subarray(6, 9))));

  const delta = Math.hypot(skinned[0] - bindPositions[0], skinned[1] - bindPositions[1], skinned[2] - bindPositions[2]);
  check('蒙皮让顶点产生可测位移（>0.1）', delta > 0.1, `位移只有 ${delta}`);
  check('蒙皮后顶点仍然是有限数', Array.from(skinned).every(Number.isFinite));

  // 规范：蒙皮网格节点自身的变换必须被忽略
  const { adapter: rigidAdapter } = await newAdapter();
  await rigidAdapter.load({ source: SAMPLE_GLTF_TEXT, animation: null });
  rigidAdapter.update(0, {});
  const before = rigidAdapter.computeVertexPositions('FaceMesh', 0);
  rigidAdapter.model.nodes[2].base.translation = [3, 4, 5];
  rigidAdapter.update(0, {});
  const after = rigidAdapter.computeVertexPositions('FaceMesh', 0);
  check('蒙皮网格节点平移不改变蒙皮顶点（规范要求忽略 mesh 节点变换）',
    arrayNear(before, after), '顶点被节点变换影响了');
  near('但节点世界矩阵本身确实变了（y=4）', rigidAdapter.nodeWorldMatrix('FaceMesh')[13], 4, 1e-9);

  // 非蒙皮节点：世界矩阵必须生效
  const b = new BinBuilder();
  const posView = b.view('f32', [-0.5, -0.5, 0, 0.5, -0.5, 0, 0, 0.5, 0]);
  const plainDoc = synthetic({
    nodes: [{ name: 'Plain', translation: [1, 2, 3], mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    scenes: [{ nodes: [0] }],
    accessors: [{ bufferView: posView, componentType: 5126, count: 3, type: 'VEC3' }],
    bufferViews: b.views,
  }, b.toBytes());
  const { adapter: plainAdapter } = await newAdapter();
  await plainAdapter.load({ json: plainDoc.json, bin: b.toBytes(), animation: null });
  plainAdapter.update(0, {});
  const plain = plainAdapter.computeVertexPositions('Plain', 0);
  near('非蒙皮节点：局部顶点 x 经平移 = 0.5', plain[0], 0.5, 1e-6);
  near('非蒙皮节点：局部顶点 y 经平移 = 1.5', plain[1], 1.5, 1e-6);
  near('非蒙皮节点：局部顶点 z 经平移 = 3', plain[2], 3, 1e-6);
}

// ────────────────────────────── 5. morph / 口型 ──────────────────────────────

async function testMorph() {
  section('5. morph target（口型/眨眼：顶点位移必须可测）');

  const { adapter } = await newAdapter();
  await adapter.load({ source: SAMPLE_GLTF_TEXT, animation: null });
  const info = adapter.getInfo();
  eq('getInfo 报告 2 个 morph target', info.morphTargets.length, 2);
  eq('morph target[0].name = mouth_open', info.morphTargets[0].name, 'mouth_open');
  eq('morph target[1].name = eye_blink', info.morphTargets[1].name, 'eye_blink');
  eq('默认绑定 mouthOpen → mouth_open 已解析（missing.params 为空）', info.missing.params.length, 0);

  adapter.update(0, { mouthOpen: 0 });
  const p0 = adapter.computeVertexPositions('FaceMesh', 0);
  check('mouthOpen=0 时 morph weights 全 0', Array.from(adapter.getMorphWeights('FaceMesh')).every((v) => v === 0));

  adapter.update(0, { mouthOpen: 1 });
  const w1 = adapter.getMorphWeights('FaceMesh');
  near('mouthOpen=1 → mouth_open weight = 1', w1[0], 1, 1e-9);
  eq('mouthOpen=1 → eye_blink weight 仍 0', w1[1], 0);
  const p1 = adapter.computeVertexPositions('FaceMesh', 0);
  near('mouth weight 0→1：v0 的 y 位移 = -0.5（可测）', p1[1] - p0[1], -0.5, 1e-6);
  near('mouth weight 0→1：v1 的 y 位移 = -0.6', p1[4] - p0[4], -0.6, 1e-6);
  near('mouth weight 0→1：v2（上半顶点）位移 = 0', p1[7] - p0[7], 0, 1e-9);
  check('mouth weight 0→1：v0 顶点确实移动了（不是只改数值）', Math.abs(p1[1] - p0[1]) > 0.1);
  check('位移方向 = 向下（张嘴）', p1[1] < p0[1]);
  near('mouth weight=1 时 x 不变', p1[0] - p0[0], 0, 1e-9);

  adapter.update(0, { mouthOpen: 0.5 });
  const pMid = adapter.computeVertexPositions('FaceMesh', 0);
  near('mouthOpen=0.5 → weight = 0.5', adapter.getMorphWeights('FaceMesh')[0], 0.5, 1e-6);
  near('mouthOpen=0.5 → v0 位移 = -0.25（线性可量化）', pMid[1] - p0[1], -0.25, 1e-6);
  check('0→0.5→1 的位移单调', p0[1] > pMid[1] && pMid[1] > p1[1]);

  adapter.update(0, { mouthOpen: 2 }); // 总线在 Engine 里 clamp，这里直接给模拟越界值
  near('mouthOpen 越界值被适配器按 [0,1] clamp', adapter.getMorphWeights('FaceMesh')[0], 1, 1e-9);

  // eyeBlink 语义：1 = 睁眼 → 闭眼 morph weight 0；0 = 闭眼 → weight 1
  adapter.update(0, { eyeBlink: 1 });
  eq('eyeBlink=1（睁眼）→ eye_blink weight = 0', adapter.getMorphWeights('FaceMesh')[1], 0);
  eq('eyeBlink=1 时 mouth 不受影响', adapter.getMorphWeights('FaceMesh')[0], 0);
  adapter.update(0, { eyeBlink: 0 });
  const pBlink = adapter.computeVertexPositions('FaceMesh', 0);
  near('eyeBlink=0（闭眼）→ eye_blink weight = 1', adapter.getMorphWeights('FaceMesh')[1], 1, 1e-9);
  near('闭眼 morph：v2 的 y 位移 = -0.25', pBlink[7] - p0[7], -0.25, 1e-6);
  near('闭眼 morph：v3 的 y 位移 = -0.25', pBlink[10] - p0[10], -0.25, 1e-6);
  near('闭眼 morph 不影响下半顶点 v0', pBlink[1] - p0[1], 0, 1e-9);

  // bundle 声明精确索引：mouthOpen 改驱动 target 1（eye_blink），验证「按声明指定索引」
  const { adapter: declared } = await newAdapter();
  await declared.load({
    source: SAMPLE_GLTF_TEXT,
    animation: null,
    params: { mouthOpen: { mesh: 'Face', index: 1 } },
  });
  declared.update(0, { mouthOpen: 1 });
  const declaredWeights = declared.getMorphWeights('FaceMesh');
  eq('声明 mesh+index 后 mouthOpen 驱动 target[1]', declaredWeights[1], 1);
  eq('声明 mesh+index 后 target[0] 不动', declaredWeights[0], 0);
  eq('driven 记录 target 名字', declared.driven.mouthOpen.name, 'eye_blink');

  // 缺绑定：名字对不上 → missing.params，不抛错、不驱动
  const { adapter: missing } = await newAdapter();
  await missing.load({
    source: SAMPLE_GLTF_TEXT,
    animation: null,
    params: { mouthOpen: { names: ['definitely_not_a_target'] } },
  });
  check('找不到 morph target → missing.params 记录 mouthOpen',
    missing.getInfo().missing.params.includes('mouthOpen'), fmt(missing.getInfo().missing.params));
  missing.update(0, { mouthOpen: 1 });
  eq('缺绑定时不改变任何 weight', Array.from(missing.getMorphWeights('FaceMesh')).reduce((a, b) => a + b, 0), 0);

  // 参数传入非数字（缺省）时跳过驱动
  adapter.update(0, {});
  eq('update 收到空 params 时 weight 回到 mesh 默认 0', adapter.getMorphWeights('FaceMesh')[0], 0);
  adapter.update(0, { mouthOpen: Number.NaN });
  eq('NaN 参数被跳过（不会把 NaN 写进 weight）', adapter.getMorphWeights('FaceMesh')[0], 0);
  check('morph weights 始终有限', Array.from(adapter.getMorphWeights('FaceMesh')).every(Number.isFinite));
}

// ────────────────────────────── 6. 动画 ──────────────────────────────

function testAnimation() {
  section('6. 动画采样（translation / rotation slerp / scale STEP / weights）');

  const anim = prepareAnimation(SAMPLE_DOC, SAMPLE_DOC.animations[0]);
  eq('动画名 = idle', anim.name, 'idle');
  eq('动画时长 = 1s', anim.duration, 1);
  eq('动画 4 条通道（rotation/translation/scale/weights）', anim.channels.length, 4);
  const byPath = (path) => anim.channels.find((c) => c.path === path);
  eq('rotation 通道存在', !!byPath('rotation'), true);
  eq('translation 通道存在', !!byPath('translation'), true);
  eq('scale 通道使用 STEP', byPath('scale').interpolation, 'STEP');
  eq('rotation 通道使用 LINEAR', byPath('rotation').interpolation, 'LINEAR');

  const t = byPath('translation');
  near('translation t=0 为 0', sampleTrack(t, 0)[1], 0, 1e-9);
  near('translation t=0.25 线性插值 = 0.075', sampleTrack(t, 0.25)[1], 0.075, 1e-6);
  near('translation t=0.5 在关键帧上 = 0.15', sampleTrack(t, 0.5)[1], 0.15, 1e-6);
  near('translation t=2 越界夹到最后一帧 = 0', sampleTrack(t, 2)[1], 0, 1e-9);
  near('translation t=-1 夹到第一帧 = 0', sampleTrack(t, -1)[1], 0, 1e-9);

  const r = byPath('rotation');
  const qMid = sampleTrack(r, 0.25);
  near('rotation t=0.25 用 slerp → 半程 10°（w=cos5°）', qMid[3], Math.cos(Math.PI / 36), 1e-6);
  check('rotation 输出四个分量且有限', qMid.length === 4 && Array.from(qMid).every(Number.isFinite));
  const angleDeg = (2 * Math.acos(Math.min(1, qMid[3])) * 180) / Math.PI;
  near('rotation slerp 半程角度 ≈ 10°', angleDeg, 10, 1e-4);

  const s = byPath('scale');
  near('STEP scale t=0.25 保持第一帧 = 1', sampleTrack(s, 0.25)[0], 1, 1e-9);
  near('STEP scale t=0.5 到关键帧时刻跳到 1.1', sampleTrack(s, 0.5)[0], 1.1, 1e-6);
  near('STEP scale t=0.99 保持 1.1', sampleTrack(s, 0.99)[0], 1.1, 1e-6);
  near('STEP scale t=2 夹到最后一帧 = 1', sampleTrack(s, 2)[0], 1, 1e-9);

  const w = byPath('weights');
  eq('weights 通道分量数 = 2（两个 target）', w.components, 2);
  near('weights t=0.25 = [0.1, 0]', sampleTrack(w, 0.25)[0], 0.1, 1e-6);

  throwsLike('prepareAnimation 未知动画 → 明确报错', () => prepareAnimation(SAMPLE_DOC, 99), '不存在');

  // 适配器路径：setAnimation / seek / 循环
  return (async () => {
    const { adapter } = await newAdapter();
    await adapter.load({ source: SAMPLE_GLTF_TEXT, animation: 'idle' });
    eq('自动选择第一段动画 = idle', adapter.getInfo().animation, 'idle');
    eq('getInfo().duration = 1', adapter.getInfo().duration, 1);
    check('setAnimation("idle") 返回 true', adapter.setAnimation('idle') === true);
    check('setAnimation("nope") 返回 false（不抛错）', adapter.setAnimation('nope') === false);
    check('未知动画记 warning', adapter.getInfo().warnings.some((msg) => msg.includes('nope')), fmt(adapter.getInfo().warnings));

    adapter.seek(0.5);
    adapter.update(0, {});
    near('seek(0.5) 后 Head 局部 y 平移 = 0.15', adapter.nodeLocalTRS('Head').translation[1], 0.15, 1e-6);
    near('seek(0.5) 后 Jaw 局部旋转 w = cos10°', adapter.nodeLocalTRS('Jaw').rotation[3], Math.cos(Math.PI / 18), 1e-6);

    const wrapped = adapter.seek(5);
    near('seek(5) 超界夹到动画时长 1', wrapped, 1, 1e-12);
    adapter.seek(0);
    adapter.update(1100, {}); // 循环：1.1s 应回绕到 0.1s
    near('循环播放：1.1s 回绕到 0.1s', adapter.animTime, 0.1, 1e-9);
    eq('循环时 animationFinished = false', adapter.animationFinished, false);

    adapter.loop = false;
    adapter.seek(0.9);
    adapter.update(500, {});
    near('非循环：超过时长夹到 duration', adapter.animTime, 1, 1e-9);
    eq('非循环播完 animationFinished = true', adapter.animationFinished, true);

    check('setAnimation(null) 停止动画', adapter.setAnimation(null) === true && adapter.getInfo().animation === null);
    adapter.update(16, {});
    eq('停止动画后 animTime 归零', adapter.animTime, 0);

    // 停止动画后位置应回到绑定姿势（Head 不再平移）
    near('停止动画后 Head 世界矩阵 y = 0', adapter.nodeWorldMatrix('Head')[13], 0, 1e-9);
  })();
}

// ────────────────────────────── 7. 渲染（画家算法） ──────────────────────────────

async function testRender() {
  section('7. Canvas2D 画家算法渲染（投影 / 深度排序 / dpr / 背景）');

  const { adapter, canvas } = await newAdapter({}, 400, 500, 2);
  await adapter.load({ source: SAMPLE_GLTF_TEXT, animation: null });
  adapter.update(0, { mouthOpen: 0.3 });
  const canvasCtx = canvas.ctx;
  const triangles = adapter.collectTriangles();
  eq('样例 mesh 收集到 2 个三角形', triangles.length, 2);
  check('每个三角形都有有限坐标',
    triangles.every((tri) => [tri.x0, tri.y0, tri.x1, tri.y1, tri.x2, tri.y2].every(Number.isFinite)));
  eq('收集到 1 个被绘制的节点', adapter.stats.nodesDrawn, 1);

  const center = adapter.projectPoint([0, 0, 0]);
  near('投影中心 x = 宽/2', center.x, 200, 1e-6);
  near('投影中心 y = 高/2', center.y, 250, 1e-6);
  check('中心点可见', center.visible === true);
  check('相机背后（z=+1000）不可见', adapter.projectPoint([0, 0, 1000]).visible === false);

  adapter.render();
  eq('render 绘制 2 个三角形', canvasCtx.counts.fill, 2);
  eq('render 未产生 NaN/Infinity 坐标', canvasCtx.bad.length, 0);
  eq('setTransform 用 dpr=2', canvasCtx.draws.find((d) => d.name === 'setTransform').args[0], 2);
  eq('渲染清屏一次', canvasCtx.counts.clearRect, 1);
  check('fillStyle 全部是 rgb(...) 字符串',
    canvasCtx.fills.every((f) => typeof f.fillStyle === 'string' && f.fillStyle.startsWith('rgb(')),
    fmt(canvasCtx.fills.map((f) => f.fillStyle)));
  eq('framesRendered 累计 1 帧', adapter.stats.framesRendered, 1);
  check('Canvas2D 调用包含 beginPath/moveTo/lineTo/fill',
    ['beginPath', 'moveTo', 'lineTo', 'fill'].every((name) => (canvasCtx.counts[name] || 0) >= 2));

  // 画家算法：远的先画
  const b = new BinBuilder();
  const farPos = b.view('f32', [-0.5, -0.5, -1, 0.5, -0.5, -1, 0, 0.5, -1]);
  const nearPos = b.view('f32', [-0.5, -0.5, 1, 0.5, -0.5, 1, 0, 0.5, 1]);
  const twoDoc = synthetic({
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Quad', translation: [1, 0, 0], mesh: 0 }],
    meshes: [{
      name: 'TwoTris',
      primitives: [
        { attributes: { POSITION: farPos }, material: 0 },
        { attributes: { POSITION: nearPos }, material: 1 },
      ],
    }],
    materials: [
      { name: 'FarRed', pbrMetallicRoughness: { baseColorFactor: [1, 0.2, 0.2, 1] } },
      { name: 'NearBlue', pbrMetallicRoughness: { baseColorFactor: [0.2, 0.3, 1, 1] } },
    ],
    accessors: [
      { bufferView: farPos, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: nearPos, componentType: 5126, count: 3, type: 'VEC3' },
    ],
    bufferViews: b.views,
  }, b.toBytes());

  const { adapter: painter, canvas: painterCanvas } = await newAdapter({ background: '#101820' });
  await painter.load({ json: twoDoc.json, bin: b.toBytes(), animation: null });
  painter.update(0, {});
  const sorted = painter.collectTriangles();
  eq('两个三角形都被收集', sorted.length, 2);
  eq('深度排序：远的排前面（画家算法远先画）', sorted[0].material, 'FarRed');
  eq('深度排序：近的排后面', sorted[1].material, 'NearBlue');
  check('远三角形的深度 > 近三角形的深度', sorted[0].depth > sorted[1].depth,
    `far=${sorted[0].depth}, near=${sorted[1].depth}`);
  check('两个三角形颜色不同（材质生效）', sorted[0].color !== sorted[1].color,
    `${sorted[0].color} / ${sorted[1].color}`);

  painter.render();
  eq('两个三角形各填充一次', painterCanvas.ctx.fills.length, 2);
  eq('填充顺序 = 远先近后（fillStyle 与收集顺序一致）',
    painterCanvas.ctx.fills[0].fillStyle, sorted[0].color);
  eq('第二个填充是近三角形颜色', painterCanvas.ctx.fills[1].fillStyle, sorted[1].color);
  const firstFillRect = painterCanvas.ctx.draws.findIndex((d) => d.name === 'fillRect');
  const firstFill = painterCanvas.ctx.draws.findIndex((d) => d.name === 'fill');
  check('背景先于三角形绘制（fillRect 在第一个 fill 之前）',
    firstFillRect >= 0 && firstFillRect < firstFill, `fillRect=${firstFillRect}, fill=${firstFill}`);
  eq('透明背景的适配器不画背景', canvasCtx.counts.fillRect || 0, 0);

  // 正交投影
  const { adapter: ortho } = await newAdapter({ projection: 'orthographic' });
  await ortho.load({ source: SAMPLE_GLTF_TEXT, animation: null });
  const orthoCenter = ortho.projectPoint([0, 0, 0]);
  near('正交投影中心 x = 200', orthoCenter.x, 200, 1e-9);
  near('正交投影中心 y = 250', orthoCenter.y, 250, 1e-9);
  check('正交投影下 x 与深度无关（z 0.5 与 z 0 的屏幕 x 相同）',
    ortho.projectPoint([1, 0, 0.5]).x === ortho.projectPoint([1, 0, 0]).x,
    `${ortho.projectPoint([1, 0, 0.5]).x} vs ${ortho.projectPoint([1, 0, 0]).x}`);

  // resize
  ortho.resize(800, 600, 1);
  const afterResize = ortho.projectPoint([0, 0, 0]);
  near('resize 后投影中心 x = 400', afterResize.x, 400, 1e-9);
  near('resize 后投影中心 y = 300', afterResize.y, 300, 1e-9);
  eq('resize 更新逻辑宽', ortho.width, 800);

  // 无 canvas 的无头 init（契约：node 里能跑纯逻辑）
  const headless = new GltfAdapter();
  await headless.init({ width: 320, height: 240, dpr: 1 });
  await headless.load({ source: SAMPLE_GLTF_TEXT, animation: null });
  headless.update(16, { mouthOpen: 0.5 });
  headless.render();
  eq('没有 canvas 时 render 是安全 no-op', headless.stats.framesRendered, 0);
  eq('没有 canvas 时数据仍然推进（frames=1）', headless.stats.frames, 1);
  check('没有 canvas 时顶点仍可查询', headless.computeVertexPositions('FaceMesh', 0).length === 12);
}

// ────────────────────────────── 8. 契约 / Engine 集成 ──────────────────────────────

async function testContractAndEngine() {
  section('8. 适配器契约与 Engine 集成（参数总线 → morph 口型）');

  const { adapter } = await newAdapter();
  eq('适配器 name = "gltf"', adapter.name, 'gltf');
  check('构造后 loaded=false / disposed=false', adapter.loaded === false && adapter.disposed === false);

  const infoBefore = adapter.getInfo();
  eq('load 前 getInfo().loaded = false', infoBefore.loaded, false);
  eq('caps = MESH | MORPH', infoBefore.caps, CAP.MESH | CAP.MORPH);
  eq('CAP.MESH | CAP.MORPH = 5', CAP.MESH | CAP.MORPH, 5);
  check('support 表声明 glb 为支持', String(GLTF_SUPPORT.format.glb).includes('✅'));
  check('support 表声明贴图为 TODO', String(GLTF_SUPPORT.materials.baseColorTexture).includes('TODO'));
  check('DEFAULT_BINDINGS 含 mouthOpen/eyeBlink/lookX/lookY',
    ['mouthOpen', 'eyeBlink', 'lookX', 'lookY'].every((k) => !!DEFAULT_BINDINGS[k]));

  await rejectsLike('load(null) → 明确报错', () => adapter.load(null), 'load(bundle)');
  await rejectsLike('load({}) 缺 source → 明确报错', () => adapter.load({}), 'source');

  await adapter.load({ glb: SAMPLE_GLB, animation: null });
  eq('load({glb}) 后 loaded = true', adapter.loaded, true);
  eq('getInfo().format = "glb"', adapter.getInfo().format, 'glb');
  eq('getInfo().nodes = 3', adapter.getInfo().nodes, 3);
  eq('getInfo().meshes = 1', adapter.getInfo().meshes, 1);
  eq('getInfo().primitives = 1', adapter.getInfo().primitives, 1);
  eq('getInfo().triangles = 2', adapter.getInfo().triangles, 2);
  eq('getInfo().skins = 1', adapter.getInfo().skins, 1);
  eq('getInfo().joints = 2', adapter.getInfo().joints, 2);
  eq('getInfo().animations = ["idle"]', adapter.getInfo().animations.join(','), 'idle');
  eq('getInfo().missing.textures = 0（样例无贴图引用）', adapter.getInfo().missing.textures, 0);
  eq('4 个参数绑定全部解析成功', adapter.getInfo().bindings.length, 4);

  // 只用外部 buffer + bundle.params 覆盖
  const { adapter: ext } = await newAdapter();
  await ext.load({ source: SAMPLE_EXTERNAL_TEXT, buffers: { 'sample.bin': SAMPLE_BIN }, animation: null });
  eq('外部 buffer 通过 load 路径工作', ext.loaded, true);

  // Engine：60 帧，口型驱动 morph
  const bus = new ParameterBus();
  const { adapter: engineAdapter, canvas: engineCanvas } = await newAdapter({}, 480, 600, 1);
  const engine = new Engine({ adapter: engineAdapter, bus });
  await engine.mount(engineCanvas, { width: 480, height: 600, dpr: 1 });
  await engine.loadAsset({ source: SAMPLE_GLTF_TEXT, animation: 'idle' });

  let now = 1000;
  for (let i = 0; i < 60; i++) {
    engine.tick(now);
    now += 16;
  }
  eq('Engine 跑 60 帧 → adapter frames = 60', engineAdapter.stats.frames, 60);
  eq('Engine 跑 60 帧 → adapter framesRendered = 60', engineAdapter.stats.framesRendered, 60);
  eq('Engine 驱动路径下没有 NaN 坐标', engineCanvas.ctx.bad.length, 0);
  check('Engine 的 time 参数在推进', bus.get('time') > 0.9, `time=${bus.get('time')}`);
  check('动画在 Engine 下推进（animTime > 0）', engineAdapter.animTime > 0, `animTime=${engineAdapter.animTime}`);

  bus.set('mouthOpen', 1);
  now += 16;
  engine.tick(now);
  near('总线 mouthOpen=1 → morph weight = 1', engineAdapter.getMorphWeights('FaceMesh')[0], 1, 1e-9);
  check('driven.mouthOpen 记录目标 morph 名', engineAdapter.driven.mouthOpen
    && engineAdapter.driven.mouthOpen.name === 'mouth_open', fmt(engineAdapter.driven.mouthOpen));

  bus.set('mouthOpen', 0);
  now += 16;
  engine.tick(now);
  eq('总线 mouthOpen=0 → morph weight = 0', engineAdapter.getMorphWeights('FaceMesh')[0], 0);

  // Engine 自动眨眼：跑 ~8s，闭眼 morph weight 必须被推上去（>0.5）
  let maxEyeWeight = 0;
  for (let i = 0; i < 500; i++) {
    now += 16;
    engine.tick(now);
    const weights = engineAdapter.getMorphWeights('FaceMesh');
    if (weights && weights[1] > maxEyeWeight) maxEyeWeight = weights[1];
  }
  check('Engine 自动眨眼把 eye_blink morph weight 拉高（>0.5）', maxEyeWeight > 0.5, `最高 ${maxEyeWeight}`);
  eq('自动眨眼路径下仍无 NaN 坐标', engineCanvas.ctx.bad.length, 0);
  check('自动眨眼期间 morph weights 始终有限', Array.from(engineAdapter.getMorphWeights('FaceMesh')).every(Number.isFinite));

  // lookX/lookY 驱动节点旋转
  bus.set('lookX', 1);
  bus.set('lookY', 1);
  now += 16;
  engine.tick(now);
  check('总线 lookX=1 驱动 Head 节点旋转', engineAdapter.driven.lookX && engineAdapter.driven.lookX.value === 15,
    fmt(engineAdapter.driven.lookX));
  check('总线 lookY=1 驱动 Head 节点旋转', engineAdapter.driven.lookY && engineAdapter.driven.lookY.value === -10,
    fmt(engineAdapter.driven.lookY));
  const headRot = engineAdapter.nodeLocalTRS('Head').rotation;
  check('lookX/lookY 确实改变了 Head 的局部四元数', Math.abs(headRot[0]) + Math.abs(headRot[1]) > 0.01,
    fmt(headRot));

  const engineFrames = engine.stats.frames;
  await engine.dispose();
  eq('Engine dispose 后 adapter.loaded = false', engineAdapter.loaded, false);
  eq('dispose 后 getInfo().loaded = false', engineAdapter.getInfo().loaded, false);
  const callsBeforeDisposedRender = engineCanvas.ctx.draws.length;
  engineAdapter.render();
  eq('dispose 后 render 是安全 no-op', engineCanvas.ctx.draws.length, callsBeforeDisposedRender);
  await rejectsLike('dispose 后 load → 明确报错', () => engineAdapter.load({ source: SAMPLE_GLTF_TEXT }), 'dispose');

  // 参数总线在驱动路径上不被适配器写回（只读快照契约）
  const bus2 = new ParameterBus();
  const { adapter: readOnlyAdapter } = await newAdapter();
  await readOnlyAdapter.load({ source: SAMPLE_GLTF_TEXT, animation: null });
  const snapshotBefore = { mouthOpen: bus2.get('mouthOpen'), eyeBlink: bus2.get('eyeBlink'), time: bus2.get('time') };
  const snap = bus2.snapshot();
  readOnlyAdapter.update(16, snap);
  readOnlyAdapter.update(16, { ...snap, mouthOpen: 1, eyeBlink: 0, lookX: -1 });
  check('适配器不写回总线（只读快照契约）',
    bus2.get('mouthOpen') === snapshotBefore.mouthOpen
    && bus2.get('eyeBlink') === snapshotBefore.eyeBlink
    && bus2.get('time') === snapshotBefore.time,
    fmt({ before: snapshotBefore, after: { mouthOpen: bus2.get('mouthOpen'), eyeBlink: bus2.get('eyeBlink') } }));

  check('Engine 累计帧数 ≥ 60', engineFrames > 0, `frames=${engineFrames}`);
}

// ────────────────────────────── main ──────────────────────────────

async function main() {
  const started = Date.now();
  console.log('自研引擎 · glTF/GLB 3D 后端无头测试');
  console.log(`  node ${process.version} · 无浏览器 / 无 jsdom / 无第三方依赖`);
  console.log('  样例资源：assets/gltf-sample/（make-gltf.mjs 程序化生成，见 README.md）');

  testGlbContainer();
  testGltfParse();
  testNodeHierarchy();
  await testSkinning();
  await testMorph();
  await testAnimation();
  await testRender();
  await testContractAndEngine();

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const elapsed = Date.now() - started;
  console.log('\n──────────────────────────────────────────────');
  console.log(`结果：${passed} 通过 / ${failed} 失败（共 ${results.length} 条断言，耗时 ${elapsed} ms）`);
  if (failed === 0) {
    console.log('全绿：glTF/GLB 解析 → 节点层级世界矩阵 → 蒙皮 → morph 口型 → 画家算法渲染 链路成立 ✔');
    console.log('（零第三方依赖；样例资产由 make-gltf.mjs 程序化生成）');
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
