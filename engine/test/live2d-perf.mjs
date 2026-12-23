#!/usr/bin/env node
/**
 * 自研引擎 · Live2D 后端性能层验证（真 Cubism Core + 真 Hiyori，零第三方依赖）
 *
 * 跑法：
 *   cd engine
 *   node test/live2d-perf.mjs
 *
 * 这份测试只验证 **CPU 侧** 的东西：
 *   1. 热路径零分配（allocStats + 运行时 API 探针 + 粗粒度堆增长）
 *   2. drawable 静态信息只读一次（把 Core 的 drawables 属性包成计数 getter 来证明）
 *   3. 绘制序预排序复用（drawOrders 不变时不重建、不 sort）
 *   4. 视口剔除（改 zoom 把模型推出视口，断言 culled / drawn / triangles）
 *   5. idle 降帧 / 脏帧跳过（configurePerf 显式打开后生效）
 *   6. dpr 上限（devicePixelRatio / 显式 dpr / dprMax 三路钳制）
 *   7. profile 字段合理（非 NaN、total ≥ 各部分、环形缓冲回卷）
 *   8. submitMesh 接口（WebGL 渲染器对接契约，池化对象、顺序、剔除）
 *
 * **不验真实帧率**：node 里没有 vsync / 宿主 Canvas2D / GPU，真实 fps 只能在
 * 浏览器（chrome --headless 也算宿主）或麒麟手机上确认。见 docs/PERF_KIRIN.md §2。
 *
 * 任何断言失败 → exit code 1。
 */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  Live2DAdapter,
  LIVE2D_PERF_DEFAULTS,
} from '../src/adapters/live2d.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CORE_PATH = join(ROOT, 'assets', 'live2d-core', 'live2dcubismcore.min.js');
const MODEL_DIR = join(ROOT, 'assets', 'live2d-hiyori');
const MODEL3_PATH = join(MODEL_DIR, 'Hiyori.model3.json');

// ────────────────────────────── mock canvas（零分配记录型） ──────────────────────────────
//
// 注意：这里的 mock 方法**不做任何数组/对象分配**（不 record 参数、不 push 图片），
// 否则会影响「热路径零分配」的堆增长断言。只累加数字。

const NUMERIC_METHODS = [
  'setTransform', 'translate', 'rotate', 'scale', 'clearRect', 'fillRect',
  'moveTo', 'lineTo', 'quadraticCurveTo', 'bezierCurveTo', 'arc', 'ellipse',
  'transform',
];
const ANY_METHODS = ['save', 'restore', 'beginPath', 'closePath', 'fill', 'stroke', 'clip'];

function createCountingContext() {
  const counts = { calls: 0, drawImage: 0, save: 0, clip: 0, transform: 0 };
  const ctx = {
    globalAlpha: 1,
    lineWidth: 1,
    fillStyle: '#000',
    strokeStyle: '#000',
    imageSmoothingEnabled: false,
    imageSmoothingQuality: 'low',
  };
  for (const name of NUMERIC_METHODS) ctx[name] = () => { counts.calls++; };
  for (const name of ANY_METHODS) {
    if (name === 'save') ctx[name] = () => { counts.calls++; counts.save++; };
    else if (name === 'clip') ctx[name] = () => { counts.calls++; counts.clip++; };
    else ctx[name] = () => { counts.calls++; };
  }
  // transform 单独计数（每个三角形一次）——用计数证明「真的在画」
  const baseTransform = ctx.transform;
  ctx.transform = () => { counts.calls++; counts.transform++; baseTransform(); };
  ctx.drawImage = () => { counts.calls++; counts.drawImage++; };
  return { ctx, counts };
}

function createMockCanvas(width = 600, height = 800) {
  const { ctx, counts } = createCountingContext();
  return { width, height, ctx, counts, getContext: (type) => (type === '2d' ? ctx : null) };
}

/** node 没有 Image / PNG 解码：注入 2 张 2048² 占位贴图走通贴图分支 */
function createMockImages(count = 2) {
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = { width: 2048, height: 2048, naturalWidth: 2048, naturalHeight: 2048, src: `mock-${i}.png`, mock: true };
  }
  return out;
}

// ────────────────────────────── 断言小工具 ──────────────────────────────

const results = [];

function fmt(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return String(value);
  if (value === undefined) return 'undefined';
  try { return JSON.stringify(value); } catch { return String(value); }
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

function allFinite(label, values) {
  const bad = Array.isArray(values) ? values.find((v) => typeof v !== 'number' || !Number.isFinite(v)) : NaN;
  return check(label, !(typeof values !== 'object' || values === null) && values.length > 0 && bad === undefined,
    `发现非有限数：${fmt(bad)}`);
}

function section(title) {
  console.log(`\n${title}`);
}

// ────────────────────────────── 夹具 ──────────────────────────────

async function bootAdapter({ options = {}, bundle = {}, configure = null } = {}) {
  const adapter = new Live2DAdapter(options);
  const canvas = createMockCanvas();
  await adapter.init({ canvas, width: 600, height: 800, dpr: 1 });
  await adapter.load({
    corePath: CORE_PATH,
    model3Path: MODEL3_PATH,
    baseDir: MODEL_DIR,
    images: createMockImages(2),
    ...bundle,
  });
  if (configure) adapter.configurePerf(configure);
  return { adapter, canvas, ctx: canvas.ctx, counts: canvas.counts };
}

/** 复用同一个参数对象（测零分配时测试自身也不能每帧分配） */
function makeParams() {
  return { mouthOpen: 0, eyeBlink: 1, lookX: 0, lookY: 0, mood: 'neutral', speaking: false, time: 0 };
}

/** 驱动 n 帧（update + render），参数逐帧变化（避免触发 idle/脏帧跳过） */
function drive(adapter, p, n, startT = 0, timeStep = 16) {
  let t = startT;
  for (let i = 0; i < n; i++) {
    p.mouthOpen = 0.5 + 0.5 * Math.sin(i * 0.3);
    p.lookX = Math.sin(i * 0.11);
    if (i % 20 === 0) p.eyeBlink = 0.1;
    adapter.update(timeStep, p);
    adapter.render(t);
    t += timeStep;
  }
  return t;
}

// ────────────────────────────── 1. 默认配置与 configurePerf ──────────────────────────────

async function testPerfConfig() {
  section('1. 性能配置：默认值保守（不改变既有行为）、configurePerf 立即生效');

  check('LIVE2D_PERF_DEFAULTS 是冻结常量', Object.isFrozen(LIVE2D_PERF_DEFAULTS));
  eq('默认 idleFps = 0（关）', LIVE2D_PERF_DEFAULTS.idleFps, 0);
  eq('默认 dprMax = 2', LIVE2D_PERF_DEFAULTS.dprMax, 2);
  eq('默认 skipUnchanged = false（关）', LIVE2D_PERF_DEFAULTS.skipUnchanged, false);
  eq('默认 cull = true（开）', LIVE2D_PERF_DEFAULTS.cull, true);
  eq('默认 profile = true（开）', LIVE2D_PERF_DEFAULTS.profile, true);
  eq('profile 环形缓冲默认 240 帧', LIVE2D_PERF_DEFAULTS.profileRing, 240);

  const { adapter } = await bootAdapter();
  const perf = adapter.getPerf();
  eq('getPerf().idleFps 默认 0', perf.idleFps, 0);
  eq('getPerf().dprMax 默认 2', perf.dprMax, 2);
  eq('getPerf().skipUnchanged 默认 false', perf.skipUnchanged, false);
  eq('getPerf().cull 默认 true', perf.cull, true);
  eq('getPerf().profile 默认 true', perf.profile, true);
  eq('getPerf().dpr 来自 init（1）', perf.dpr, 1);
  eq('getPerf().source 默认 "default"', perf.source, 'default');

  const next = adapter.configurePerf({ idleFps: 30, skipUnchanged: true, cull: false });
  eq('configurePerf 返回新配置：idleFps = 30', next.idleFps, 30);
  eq('configurePerf 返回新配置：skipUnchanged = true', next.skipUnchanged, true);
  eq('configurePerf 返回新配置：cull = false', next.cull, false);
  near('idleFps → 间隔 = 1000/30 ms', adapter._idleIntervalMs, 1000 / 30, 1e-9);
  eq('configurePerf 后 source = "configure"', adapter.getPerf().source, 'configure');

  adapter.configurePerf({ idleFps: -5 });
  eq('非法 idleFps（负数）被钳到 0', adapter.getPerf().idleFps, 0);
  adapter.configurePerf({ idleFps: 0 });
  eq('idleFps=0 → 关闭降帧（间隔 0）', adapter._idleIntervalMs, 0);
  adapter.configurePerf({ cull: true, skipUnchanged: false });
  eq('cull 可以再打开', adapter.getPerf().cull, true);
  eq('skipUnchanged 可以再关掉', adapter.getPerf().skipUnchanged, false);

  // profile 关闭后不再采样（但渲染/logic 不受影响）
  adapter.resetProfile();
  adapter.configurePerf({ profile: false });
  adapter.update(16, { mouthOpen: 0.2 });
  const before = adapter.renderStats.drawn;
  adapter.render(5000);
  eq('profile=false 时不写环形缓冲（frames = 0）', adapter.profile.frames, 0);
  check('profile=false 时渲染照常（drawn 被刷新）', adapter.renderStats.drawn > 0, `drawn=${adapter.renderStats.drawn}`);
  check('profile=false 时 drawn 与上一帧同量级', Math.abs(adapter.renderStats.drawn - before) <= 134);
  adapter.configurePerf({ profile: true });

  await adapter.dispose();
}

// ────────────────────────────── 2. 静态信息只读一次 ──────────────────────────────

/**
 * 把 Core `model.drawables` 上的静态数组属性换成计数 getter，跑若干帧后断言：
 *   - uv / indices / drawOrders / maskCounts / ... 的读取次数为 0（只有 load 时读过一次）
 *   - vertexPositions / opacities / dynamicFlags 每帧各读 1 次（每帧只刷新动态数据）
 * 这是**独立于 allocStats 自报**的结构性证据。
 */
async function testStaticCache() {
  section('2. 静态缓存：uv/indices/drawOrders/maskCounts 只在 load 时读一次，每帧只刷动态数据');

  const { adapter } = await bootAdapter();
  const cache = adapter.staticCache;
  check('staticCache 不为空', !!cache, fmt(cache));
  eq('静态缓存只构建 1 次', cache.builds, 1);
  eq('缓存 drawable 数 = 134', cache.drawables, 134);
  eq('缓存了 134 组 uv', cache.cachedArrays.uvs, 134);
  eq('缓存了 134 组 indices', cache.cachedArrays.indices, 134);
  eq('缓存了 134 个 drawOrders', cache.cachedArrays.drawOrders, 134);
  eq('缓存了 134 个 maskCounts', cache.cachedArrays.maskCounts, 134);
  eq('缓存了 134 个 textureIndices', cache.cachedArrays.textureIndices, 134);
  eq('缓存了 134 个 vertexCounts', cache.cachedArrays.vertexCounts, 134);
  eq('缓存了 134 个 indexCounts', cache.cachedArrays.indexCounts, 134);
  eq('缓存了 268 个 blendModes（每个 drawable 2 个混合槽：alpha/color）', cache.cachedArrays.blendModes, 268);
  eq('缓存了 134 个 constantFlags', cache.cachedArrays.constantFlags, 134);
  eq('包围盒缓存 = 134 × 4 floats = 2144 B', cache.bboxBytes, 2144);
  eq('每帧刷新的字段是 vertexPositions/opacities/dynamicFlags',
    JSON.stringify(cache.refreshedPerFrame), JSON.stringify(['vertexPositions', 'opacities', 'dynamicFlags']));

  const d = adapter.model.drawables;
  const STATIC_KEYS = [
    'vertexUvs', 'indices', 'maskCounts', 'textureIndices', 'drawOrders',
    'vertexCounts', 'indexCounts', 'blendModes', 'constantFlags', 'ids',
  ];
  const DYNAMIC_KEYS = ['vertexPositions', 'opacities', 'dynamicFlags'];
  const reads = Object.create(null);
  const saved = Object.create(null);
  const wrappable = [];
  for (const key of [...STATIC_KEYS, ...DYNAMIC_KEYS]) {
    const desc = Object.getOwnPropertyDescriptor(d, key);
    if (!desc || desc.value === undefined || desc.get) continue;
    saved[key] = desc.value; // 保存原数组引用
    reads[key] = 0;
    wrappable.push(key);
    Object.defineProperty(d, key, {
      configurable: true,
      get() { reads[key]++; return saved[key]; },
    });
  }
  eq('成功包装的可观测属性数 = 13', wrappable.length, 13);

  const p = makeParams();
  const frames = 12;
  let t = 1000;
  for (let i = 0; i < frames; i++) {
    p.mouthOpen = i / frames;
    adapter.update(16, p);
    adapter.render(t);
    t += 16;
  }

  for (const key of STATIC_KEYS) {
    eq(`静态字段 ${key} 在 ${frames} 帧里读取 0 次`, reads[key], 0);
  }
  eq(`vertexPositions 每帧刷新 1 次（${frames} 帧）`, reads.vertexPositions, frames);
  eq(`opacities 每帧刷新 1 次（${frames} 帧）`, reads.opacities, frames);
  eq(`dynamicFlags 每帧刷新 1 次（${frames} 帧）`, reads.dynamicFlags, frames);
  eq('静态缓存构建次数仍为 1', adapter.staticCache.builds, 1);

  // 缓存里存的确实是 Core 的数组视图（引用相等，不是每帧拷贝）
  check('缓存 uv 数组元素与 Core 是同一个 Float32Array',
    adapter._cache.uvs[0] === saved.vertexUvs[0] && adapter._cache.uvs[0] instanceof Float32Array);
  check('缓存 indices 数组元素与 Core 是同一个 Uint16Array',
    adapter._cache.indices[0] === saved.indices[0] && adapter._cache.indices[0] instanceof Uint16Array);
  eq('缓存 positions 数组长度 = 134', adapter._cache.positions.length, 134);

  // 还原 Core 对象（避免影响后续测试）
  for (const key of wrappable) {
    Object.defineProperty(d, key, { configurable: true, writable: true, value: saved[key] });
  }
  await adapter.dispose();
}

// ────────────────────────────── 3. 预排序复用 ──────────────────────────────

async function testDrawOrderReuse() {
  section('3. 绘制序预排序：drawOrders 不变时复用序列（每帧不 sort、不新建数组）');

  const { adapter } = await bootAdapter();
  const p = makeParams();
  drive(adapter, p, 20);

  const stats = adapter.allocStats;
  eq('序列只构建 1 次', stats.sequenceBuilds, 1);
  check('其余帧全部复用（sequenceReuses ≥ 19）', stats.sequenceReuses >= 19, `reuses=${stats.sequenceReuses}`);
  const seqRef = adapter._drawSequence;
  eq('序列容量 = 134', seqRef.length, 134);

  // 序列是 rank → drawableIndex 的完整排列（每个 drawable 恰好出现一次）
  const seen = new Uint8Array(adapter.drawableCount);
  let duplicates = 0;
  let missing = 0;
  let negatives = 0;
  for (let i = 0; i < seqRef.length; i++) {
    const index = seqRef[i];
    if (index < 0) { negatives++; continue; }
    if (index >= adapter.drawableCount) { missing++; continue; }
    if (seen[index]) duplicates++;
    seen[index] = 1;
  }
  eq('绘制序里没有重复 drawable', duplicates, 0);
  eq('绘制序覆盖全部 134 个 drawable', seqRef.length - negatives, adapter.drawableCount);
  check('绘制序里没有越界下标', missing === 0, `missing=${missing}`);

  // 与 Core 的 renderOrders 反演关系一致：rank = orders[i] 时 seq[rank] = i
  const orders = adapter.model.getRenderOrders();
  let rankMismatch = 0;
  for (let i = 0; i < orders.length; i++) {
    if (seqRef[orders[i]] !== i) rankMismatch++;
  }
  eq('序列 rank 与 Core renderOrders 一致（0 处不匹配）', rankMismatch, 0);

  drive(adapter, p, 40);
  eq('再跑 40 帧：序列仍只构建 1 次', adapter.allocStats.sequenceBuilds, 1);
  eq('再跑 40 帧：序列仍是同一个 Int32Array（没有每帧新建）', adapter._drawSequence, seqRef);
  check('复用计数继续增长（≥ 59）', adapter.allocStats.sequenceReuses >= 59, `reuses=${adapter.allocStats.sequenceReuses}`);

  // 强制重建：接口保留、重建后仍然正确
  const rebuilt = adapter._buildDrawSequence();
  eq('_buildDrawSequence() 强制重建后构建次数 = 2', adapter.allocStats.sequenceBuilds, 2);
  eq('重建后仍是同一个预分配数组', rebuilt, seqRef);
  eq('重建后容量不变', rebuilt.length, 134);
  await adapter.dispose();
}

// ────────────────────────────── 4. 热路径零分配 ──────────────────────────────

/**
 * 三重证据：
 *   A. allocStats.hotAllocs（适配器自报的显式分配钩子，应为 0）
 *   B. 运行时 API 探针（把这个窗口里所有会分配的内建方法包起来计数，应为 0）
 *   C. 粗粒度堆增长（60 帧 heapUsed 增量，作为量级兜底；Core 自身也会分配，所以不要求 0）
 */
async function testZeroAlloc() {
  section('4. 热路径零分配：连续 60 帧 update+render，allocStats 与分配 API 探针都为 0');

  const { adapter } = await bootAdapter();
  const p = makeParams();
  // 预热：让 V8 完成解释/优化（堆增长只作参考，不参与断言）
  for (let i = 0; i < 200; i++) {
    p.mouthOpen = 0.5 + 0.5 * Math.sin(i * 0.3);
    adapter.update(16, p);
    adapter.render(i * 16);
  }

  // ── B. 分配 API 探针 ──
  // 除了 Object.keys / slice / map / filter / sort，还特意包住 `every`：
  // 优化前的 _drawTriangle 每个三角形调用 `[...].every(Number.isFinite)`（3366 三角/帧
  // ≈ 6700 个短数组/帧），`every` 探针是**独立于 allocStats 自报**的直接证据。
  const probe = {
    sort: 0, slice: 0, map: 0, filter: 0, every: 0, concat: 0, reduce: 0,
    keys: 0, entries: 0, assign: 0, newFloat32: 0,
  };
  const orig = {
    sort: Array.prototype.sort,
    slice: Array.prototype.slice,
    map: Array.prototype.map,
    filter: Array.prototype.filter,
    every: Array.prototype.every,
    concat: Array.prototype.concat,
    reduce: Array.prototype.reduce,
    keys: Object.keys,
    entries: Object.entries,
    assign: Object.assign,
    Float32Array: globalThis.Float32Array,
  };
  Array.prototype.sort = function patchedSort(...args) { probe.sort++; return orig.sort.apply(this, args); };
  Array.prototype.slice = function patchedSlice(...args) { probe.slice++; return orig.slice.apply(this, args); };
  Array.prototype.map = function patchedMap(...args) { probe.map++; return orig.map.apply(this, args); };
  Array.prototype.filter = function patchedFilter(...args) { probe.filter++; return orig.filter.apply(this, args); };
  Array.prototype.every = function patchedEvery(...args) { probe.every++; return orig.every.apply(this, args); };
  Array.prototype.concat = function patchedConcat(...args) { probe.concat++; return orig.concat.apply(this, args); };
  Array.prototype.reduce = function patchedReduce(...args) { probe.reduce++; return orig.reduce.apply(this, args); };
  Object.keys = function patchedKeys(...args) { probe.keys++; return orig.keys.apply(Object, args); };
  Object.entries = function patchedEntries(...args) { probe.entries++; return orig.entries.apply(Object, args); };
  Object.assign = function patchedAssign(...args) { probe.assign++; return orig.assign.apply(Object, args); };
  globalThis.Float32Array = new Proxy(orig.Float32Array, {
    construct(target, args) { probe.newFloat32++; return new target(...args); },
  });

  let heap0 = 0;
  let heap1 = 0;
  try {
    heap0 = process.memoryUsage().heapUsed;
    for (let i = 0; i < 60; i++) {
      p.mouthOpen = 0.5 + 0.5 * Math.sin(i * 0.37);
      p.lookX = Math.sin(i * 0.13);
      adapter.update(16, p);
      adapter.render(100000 + i * 16);
    }
    heap1 = process.memoryUsage().heapUsed;
  } finally {
    Array.prototype.sort = orig.sort;
    Array.prototype.slice = orig.slice;
    Array.prototype.map = orig.map;
    Array.prototype.filter = orig.filter;
    Array.prototype.every = orig.every;
    Array.prototype.concat = orig.concat;
    Array.prototype.reduce = orig.reduce;
    Object.keys = orig.keys;
    Object.entries = orig.entries;
    Object.assign = orig.assign;
    globalThis.Float32Array = orig.Float32Array;
  }

  eq('60 帧里没有调用 Array.prototype.sort', probe.sort, 0);
  eq('60 帧里没有调用 Array.prototype.slice', probe.slice, 0);
  eq('60 帧里没有调用 Array.prototype.map', probe.map, 0);
  eq('60 帧里没有调用 Array.prototype.filter', probe.filter, 0);
  eq('60 帧里没有调用 Array.prototype.every（旧实现的每三角形数组分配源）', probe.every, 0);
  eq('60 帧里没有调用 Array.prototype.concat', probe.concat, 0);
  eq('60 帧里没有调用 Array.prototype.reduce', probe.reduce, 0);
  eq('60 帧里没有调用 Object.keys', probe.keys, 0);
  eq('60 帧里没有调用 Object.entries', probe.entries, 0);
  eq('60 帧里没有调用 Object.assign', probe.assign, 0);
  eq('60 帧里没有 new Float32Array', probe.newFloat32, 0);

  // ── A. allocStats 自报 ──
  const alloc = adapter.allocStats;
  eq('allocStats.hotAllocs = 0（适配器热路径零分配）', alloc.hotAllocs, 0);
  eq('allocStats.hotAllocSites = 0', alloc.hotAllocSites, 0);
  eq('allocStats.allocsPerFrame = 0', alloc.allocsPerFrame, 0);
  eq('静态缓存 60 帧里没有重建（builds = 1）', alloc.staticCacheBuilds, 1);
  eq('绘制序 60 帧里没有重建（builds = 1）', alloc.sequenceBuilds, 1);
  eq('帧池没有扩容（poolAllocations = 0）', alloc.poolAllocations, 0);
  check('60 帧里绘制序都走复用（reuses ≥ 60）', alloc.sequenceReuses >= 60, `reuses=${alloc.sequenceReuses}`);
  eq('renderFrames 计数 = 260（200 预热 + 60 测量）', alloc.renderFrames, 260);
  eq('updateFrames 计数 = 260', alloc.updateFrames, 260);

  // ── C. 堆增长只作参考（不参与断言）──
  // 原因：1) Cubism Core 的 model.update() 内部会分配（不在适配器控制范围）；
  //       2) 探针会临时改写 Array.prototype，V8 可能在窗口内重优化，噪声很大；
  //       3) 无 GC 的 60 帧窗口只能看到「未触发回收的毛分配」，不是分配次数。
  // 真正的分配断言靠 A + B；堆增长数字留给 test/bench-live2d.mjs 的 GC/泄漏检查。
  const perFrame = (heap1 - heap0) / 60;
  console.log(`      堆增长参考（含 Core 内部 + 探针重优化噪声，不作为断言）：${perFrame.toFixed(1)} B/帧`);

  await adapter.dispose();
}

// ────────────────────────────── 5. 视口剔除 ──────────────────────────────

async function testCulling() {
  section('5. 视口剔除：默认整模型在视口内不剔除；放大 zoom 把 drawable 推出视口后被剔除并计数');

  const { adapter } = await bootAdapter();
  const p = makeParams();
  adapter.update(16, p);
  adapter.render(1000);
  const stats = adapter.renderStats;
  eq('默认视图：剔除数 = 0', stats.culled, 0);
  eq('默认视图：遍历 drawable 总数 = 134', stats.drawables, 134);
  check('默认视图：可见 drawable > 100', stats.visible > 100, `visible=${stats.visible}`);
  check('默认视图：三角形 > 1000（说明真的在画）', stats.triangles > 1000, `triangles=${stats.triangles}`);

  const identity = stats.visible + stats.culled + stats.skippedInvisible
    + stats.skippedTransparent + stats.skippedNoTexture;
  eq('可见 + 剔除 + 各类跳过 = 遍历总数（统计自洽）', identity, stats.drawables);
  eq('drawn + 遮罩跳过 = visible（绘制阶段只补遮罩降级）', stats.drawn + stats.skippedMasked, stats.visible);

  // 包围盒缓存自洽：缓存 bbox 必须包住进入绘制的 drawable 的所有顶点
  const cache = adapter._cache;
  const visibleNow = Array.from(adapter._framePool.visible).slice(0, adapter._framePool.visibleCount);
  let bboxBad = 0;
  for (const i of visibleNow) {
    const pos = cache.positions[i];
    const base = i * 4;
    for (let k = 0; k + 1 < pos.length; k += 2) {
      if (pos[k] < cache.bbox[base] - 1e-6 || pos[k] > cache.bbox[base + 2] + 1e-6
        || pos[k + 1] < cache.bbox[base + 1] - 1e-6 || pos[k + 1] > cache.bbox[base + 3] + 1e-6) {
        bboxBad++;
        break;
      }
    }
  }
  eq('缓存包围盒包住所有可见 drawable 的顶点（0 处越界）', bboxBad, 0);

  // 把模型放大 6 倍：大量 drawable 被推出视口
  adapter.options.zoom = 6;
  adapter.invalidate();
  adapter.update(16, p);
  const drawBefore = adapter.renderStats.triangles;
  adapter.render(2000);
  const zoomed = {
    culled: adapter.renderStats.culled,
    drawn: adapter.renderStats.drawn,
    triangles: adapter.renderStats.triangles,
    visible: adapter.renderStats.visible,
    drawables: adapter.renderStats.drawables,
    skippedMasked: adapter.renderStats.skippedMasked,
  };
  console.log(`      zoom=6：culled=${zoomed.culled} drawn=${zoomed.drawn} visible=${zoomed.visible} triangles=${zoomed.triangles}`);
  check('zoom=6：大量 drawable 被剔除（culled > 100）', zoomed.culled > 100, `culled=${zoomed.culled}`);
  check('zoom=6：仍然画出一部分（0 < drawn < 30）', zoomed.drawn > 0 && zoomed.drawn < 30, `drawn=${zoomed.drawn}`);
  check('zoom=6：三角形数显著下降（< 1000）', zoomed.triangles < 1000, `triangles=${zoomed.triangles}`);
  check('zoom=6：三角形数比 zoom=1 少（剔除真的省了绘制）', zoomed.triangles < drawBefore, `${zoomed.triangles} vs ${drawBefore}`);
  eq('zoom=6：统计仍自洽', zoomed.visible + zoomed.culled + adapter.renderStats.skippedInvisible
    + adapter.renderStats.skippedTransparent + adapter.renderStats.skippedNoTexture, 134);

  // 被剔除的 drawable 一定在视口外（用缓存 bbox + 同一套变换复算）
  const view = adapter._computeView(adapter.width, adapter.height);
  let drawnButOutside = 0;
  let culledButShouldDraw = 0;
  const drawnSet = new Set(Array.from(adapter._framePool.visible).slice(0, adapter._framePool.visibleCount));
  const utils = adapter._utils;
  for (let i = 0; i < cache.count; i++) {
    const base = i * 4;
    const sx0 = view.offsetX + cache.bbox[base] * view.scale;
    const sx1 = view.offsetX + cache.bbox[base + 2] * view.scale;
    const sy0 = view.offsetY - cache.bbox[base + 3] * view.scale;
    const sy1 = view.offsetY - cache.bbox[base + 1] * view.scale;
    const intersects = !(sx1 < -8 || sy1 < -8 || sx0 > adapter.width + 8 || sy0 > adapter.height + 8);
    if (!intersects && drawnSet.has(i)) drawnButOutside++;
    const visibleBit = !utils || !utils.hasIsVisibleBit || utils.hasIsVisibleBit(cache.dynamicFlags[i]);
    const drawableCandidate = visibleBit
      && cache.opacities[i] > 0.002
      && cache.vertexCounts[i] >= 3 && cache.indexCounts[i] >= 3
      && !!adapter._textureInfo[cache.textureIndices[i]];
    if (intersects && drawableCandidate && !drawnSet.has(i)) culledButShouldDraw++;
  }
  eq('没有把视口外的 drawable 提交绘制', drawnButOutside, 0);
  check('没有把视口内、可见、不透明、有贴图的 drawable 误剔除', culledButShouldDraw === 0, `误剔除=${culledButShouldDraw}`);

  // 关掉剔除：同样的 zoom 也不剔除
  adapter.configurePerf({ cull: false });
  adapter.invalidate();
  adapter.update(16, p);
  adapter.render(3000);
  eq('cull=false 时 zoom=6 也不剔除', adapter.renderStats.culled, 0);
  check('cull=false 时绘制数恢复到 > 100', adapter.renderStats.drawn > 100, `drawn=${adapter.renderStats.drawn}`);
  eq('cull=false 时统计仍自洽', adapter.renderStats.visible + adapter.renderStats.skippedInvisible
    + adapter.renderStats.skippedTransparent + adapter.renderStats.skippedNoTexture, 134);

  adapter.options.zoom = 1;
  adapter.configurePerf({ cull: true });
  adapter.invalidate();
  adapter.update(16, p);
  adapter.render(4000);
  eq('恢复 zoom=1 + cull=true：剔除数回到 0', adapter.renderStats.culled, 0);
  check('恢复后三角形数回到 > 1000', adapter.renderStats.triangles > 1000, `triangles=${adapter.renderStats.triangles}`);
  await adapter.dispose();
}

// ────────────────────────────── 6. idle 降帧 / 脏帧跳过 ──────────────────────────────

async function testIdleAndDirty() {
  section('6. idle 降帧 / 脏帧跳过：configurePerf 显式打开后才生效，默认行为不变');

  // ── 6.1 默认（idleFps=0, skipUnchanged=false）：每帧都画 ──
  {
    const { adapter, counts } = await bootAdapter();
    const p = makeParams();
    for (let i = 0; i < 30; i++) { adapter.update(16, p); adapter.render(1000 + i * 16); }
    const d0 = counts.drawImage;
    adapter.update(16, p);
    adapter.render(2000);
    const d1 = counts.drawImage;
    adapter.update(16, p);
    adapter.render(2016);
    const d2 = counts.drawImage;
    check('默认配置：参数没变也每帧重绘（与优化前行为一致）', d1 > d0 && d2 > d1, `${d0} → ${d1} → ${d2}`);
    eq('默认配置：idleThrottled = 0', adapter.allocStats.idleThrottled, 0);
    eq('默认配置：skippedDirty = 0', adapter.allocStats.skippedDirty, 0);
    await adapter.dispose();
  }

  // ── 6.2 idleFps=30：输入没变时按 33ms 节流，脏帧不节流 ──
  {
    const { adapter, counts } = await bootAdapter({ configure: { idleFps: 30 } });
    const p = makeParams(); // mouthOpen=0, eyeBlink=1, look=0 → 就是静止姿态
    for (let i = 0; i < 20; i++) { adapter.update(16, p); adapter.render(1000 + i * 16); }
    check('静止姿态下 _idle = true', adapter._idle === true, `idle=${adapter._idle}`);
    eq('上次渲染后 _dirty = false', adapter._dirty, false);

    adapter.update(16, p);
    adapter.render(5000);
    const r1 = counts.drawImage;
    adapter.update(16, p);
    adapter.render(5010); // 10ms < 33ms → 跳过
    const r2 = counts.drawImage;
    adapter.update(16, p);
    adapter.render(5020); // 20ms < 33ms → 跳过
    const r3 = counts.drawImage;
    adapter.update(16, p);
    adapter.render(5040); // 40ms ≥ 33ms → 重绘
    const r4 = counts.drawImage;
    eq('idleFps 节流：10ms 内的帧被跳过（drawImage 增量 0）', r2, r1);
    eq('idleFps 节流：20ms 内的帧也被跳过', r3, r2);
    check('idleFps 节流：超过 33ms 后恢复重绘', r4 > r3, `${r3} → ${r4}`);
    check('idleThrottled 计数 > 0', adapter.allocStats.idleThrottled > 0, `throttled=${adapter.allocStats.idleThrottled}`);

    // 脏帧不节流：参数一变，立刻重绘
    adapter.update(16, { mouthOpen: 1, eyeBlink: 1, lookX: 0, lookY: 0 });
    check('参数变化后 _dirty = true', adapter._dirty === true);
    const beforeDirty = counts.drawImage;
    adapter.render(5001); // 距上次渲染只有 1ms，但脏帧必须画
    check('脏帧不节流（1ms 内也重绘）', counts.drawImage > beforeDirty, `${beforeDirty} → ${counts.drawImage}`);
    await adapter.dispose();
  }

  // ── 6.3 skipUnchanged：无时间驱动动画时，静止帧整帧跳过 ──
  {
    const { adapter, counts } = await bootAdapter({
      bundle: { params: [{ from: 'mouthOpen', to: 'ParamMouthOpenY', mode: 'unit' }] },
    });
    const p = { mouthOpen: 0 };
    for (let i = 0; i < 120; i++) { adapter.update(16, p); adapter.render(1000 + i * 16); }
    eq('只有 mouthOpen 映射（没有 breath）→ hasTimeDrivenMotion = false', adapter._hasTimeDrivenMotion, false);
    check('静止后 _idle = true', adapter._idle === true);
    check('上次渲染后 _dirty = false', adapter._dirty === false);

    // 打开脏帧跳过：configurePerf 本身会把 _dirty 置 true，先让它渲染一帧
    adapter.configurePerf({ skipUnchanged: true });
    adapter.update(16, p); // 同一参数 → 仍然 idle
    adapter.render(6000); // configurePerf 带来的 dirty 帧：这一帧会画
    check('configurePerf 后的第一帧仍会重绘（dirty 优先）', counts.drawImage > 0);
    eq('第一帧之后 _dirty = false', adapter._dirty, false);
    const renderFramesBefore = adapter.allocStats.renderFrames;
    const imagesBefore = counts.drawImage;
    adapter.render(6001);
    adapter.render(6002);
    eq('静止帧整帧跳过（drawImage 增量为 0）', counts.drawImage, imagesBefore);
    eq('跳过的帧不增加 renderFrames', adapter.allocStats.renderFrames, renderFramesBefore);
    eq('skippedDirty 计数 = 2', adapter.allocStats.skippedDirty, 2);

    // 参数变化 → 不再跳过
    const skippedBefore = adapter.allocStats.skippedDirty;
    adapter.update(16, { mouthOpen: 1 });
    adapter.render(6002);
    check('参数变化后恢复绘制（drawImage 有增量）', counts.drawImage > imagesBefore, `${imagesBefore} → ${counts.drawImage}`);
    eq('参数变化后不再累计 skippedDirty', adapter.allocStats.skippedDirty, skippedBefore);
    check('dirty 帧后 _dirty 复位', adapter._dirty === false);
    await adapter.dispose();
  }

  // ── 6.4 skipUnchanged + 默认映射（含 breath）：动画一直在动，不能整帧跳过 ──
  {
    const { adapter, counts } = await bootAdapter({ configure: { skipUnchanged: true } });
    const p = makeParams();
    for (let i = 0; i < 30; i++) { adapter.update(16, p); adapter.render(1000 + i * 16); }
    check('默认映射含 breath → hasTimeDrivenMotion = true', adapter._hasTimeDrivenMotion === true);
    adapter.update(16, p);
    adapter.render(7000);
    const b1 = counts.drawImage;
    adapter.update(16, p);
    adapter.render(7001);
    const b2 = counts.drawImage;
    check('有呼吸动画时静止帧仍然绘制（不能整帧跳过）', b2 > b1, `${b1} → ${b2}`);
    eq('有呼吸动画时 skippedDirty 保持 0', adapter.allocStats.skippedDirty, 0);
    await adapter.dispose();
  }
}

// ────────────────────────────── 7. profile ──────────────────────────────

async function testProfile() {
  section('7. profile：环形缓冲、字段非 NaN、total ≥ 各部分、回卷正确');

  const { adapter } = await bootAdapter();
  const p = makeParams();
  drive(adapter, p, 30);

  const prof = adapter.profile;
  const fields = ['coreUpdateMs', 'readVertsMs', 'submitMs', 'totalMs'];
  for (const key of fields) {
    check(`profile.${key} 是有限数`, typeof prof[key] === 'number' && Number.isFinite(prof[key]), fmt(prof[key]));
  }
  check('profile.coreUpdateMs ≥ 0', prof.coreUpdateMs >= 0);
  check('profile.readVertsMs ≥ 0', prof.readVertsMs >= 0);
  check('profile.submitMs ≥ 0', prof.submitMs >= 0);
  check('totalMs ≥ coreUpdateMs（整帧包含 Core 求值）', prof.totalMs >= prof.coreUpdateMs);
  check('totalMs ≥ readVertsMs', prof.totalMs >= prof.readVertsMs);
  check('totalMs ≥ submitMs', prof.totalMs >= prof.submitMs);
  eq('profile.frames 随帧增长（≥ 30）', prof.frames >= 30, true);
  eq('profile.ringSize = 240', prof.ringSize, 240);

  // 300 帧：环形缓冲回卷（frames 继续涨，可采样数封顶 240）
  adapter.resetProfile();
  drive(adapter, p, 300);
  eq('resetProfile 后跑 300 帧：profile.frames = 300', adapter.profile.frames, 300);
  eq('环形缓冲回卷：profileSamples = 240', adapter.allocStats.profileSamples, 240);

  const agg = adapter.profileStats();
  eq('profileStats().frames = 300', agg.frames, 300);
  eq('profileStats().totalMs.samples = 240（环形缓冲容量）', agg.totalMs.samples, 240);
  for (const key of fields) {
    const s = agg[key];
    check(`${key}: samples/avg/p50/p95/max 都是有限数`,
      Number.isFinite(s.avg) && Number.isFinite(s.p50) && Number.isFinite(s.p95) && Number.isFinite(s.max)
      && Number.isFinite(s.samples));
    check(`${key}: avg ≥ 0`, s.avg >= 0);
    check(`${key}: 0 ≤ p50 ≤ p95 ≤ max`, s.p50 <= s.p95 && s.p95 <= s.max && s.max >= 0);
    check(`${key}: avg ≤ max`, s.avg <= s.max + 1e-9);
  }

  // 每帧采样值都不能 NaN（扫描环形缓冲）
  let nan = 0;
  const ring = adapter._profileRing;
  const n = adapter._profileCount;
  for (let i = 0; i < n * 4; i++) if (!Number.isFinite(ring[i])) nan++;
  eq('环形缓冲里没有 NaN / Infinity', nan, 0);

  // profile 是复用对象（HUD 每帧读取不产生垃圾）
  eq('adapter.profile 两次读取是同一个对象（零分配视图）', adapter.profile, adapter.profile);

  adapter.resetProfile();
  eq('resetProfile 后 frames = 0', adapter.profile.frames, 0);
  eq('resetProfile 后 samples = 0', adapter.allocStats.profileSamples, 0);
  eq('resetProfile 后 totalMs = 0', adapter.profile.totalMs, 0);
  eq('resetProfile 后 profileStats().totalMs.samples = 0', adapter.profileStats().totalMs.samples, 0);
  await adapter.dispose();
}

// ────────────────────────────── 8. dpr 上限 ──────────────────────────────

async function testDprCap() {
  section('8. dpr 上限：dpr = min(devicePixelRatio, dprMax)，默认 dprMax = 2');

  const hadDpr = Object.prototype.hasOwnProperty.call(globalThis, 'devicePixelRatio');
  Object.defineProperty(globalThis, 'devicePixelRatio', { value: 3, configurable: true, writable: true });
  try {
    // 不传 dpr：按 devicePixelRatio 推，并受 dprMax=2 钳制
    const auto = new Live2DAdapter();
    const canvas = createMockCanvas();
    await auto.init({ canvas, width: 600, height: 800 });
    eq('devicePixelRatio=3、未传 dpr → dpr = 2（受默认 dprMax 钳制）', auto.dpr, 2);
    eq('canvas 后备缓冲宽 = 600 × 2', canvas.width, 1200);
    eq('canvas 后备缓冲高 = 800 × 2', canvas.height, 1600);
    eq('getPerf().dpr 与 dpr 一致', auto.getPerf().dpr, 2);
    eq('getPerf().devicePixelRatio = 3', auto.getPerf().devicePixelRatio, 3);
    await auto.dispose();

    // 显式 dpr 4 也要被钳到 2
    const explicit = new Live2DAdapter();
    const canvas2 = createMockCanvas();
    await explicit.init({ canvas: canvas2, width: 600, height: 800, dpr: 4 });
    eq('显式 dpr=4 → 钳到 2', explicit.dpr, 2);
    await explicit.dispose();

    // 降到 1.5（移动端建议值）
    const mobile = new Live2DAdapter();
    const canvas3 = createMockCanvas();
    await mobile.init({ canvas: canvas3, width: 600, height: 800, dpr: 2 });
    eq('init dpr=2', mobile.dpr, 2);
    mobile.configurePerf({ dprMax: 1.5 });
    eq('configurePerf({dprMax:1.5}) → dpr = 1.5', mobile.dpr, 1.5);
    eq('降低 dpr 后 canvas 后备缓冲同步：900', canvas3.width, 900);
    eq('降低 dpr 后 canvas 后备缓冲同步：1200', canvas3.height, 1200);
    eq('getPerf().idleIntervalMs 存在（数值）', typeof mobile.getPerf().idleIntervalMs, 'number');
    mobile.resize(300, 400, 3);
    eq('resize(dpr=3) 仍受 dprMax=1.5 钳制', mobile.dpr, 1.5);
    eq('resize 后 canvas 宽 = 300 × 1.5', canvas3.width, 450);
    mobile.configurePerf({ dprMax: 0 }); // 非法：忽略
    eq('非法 dprMax=0 被忽略（仍为 1.5）', mobile.getPerf().dprMax, 1.5);
    mobile.configurePerf({ dprMax: 2 });
    eq('dprMax 恢复 2 后 dpr 仍是 1.5（不会自动升 dpr）', mobile.dpr, 1.5);
    await mobile.dispose();
  } finally {
    if (hadDpr) {
      Object.defineProperty(globalThis, 'devicePixelRatio', { value: 1, configurable: true, writable: true });
    } else {
      delete globalThis.devicePixelRatio;
    }
  }
}

// ────────────────────────────── 9. submitMesh 对接契约 ──────────────────────────────

async function testSubmitMesh() {
  section('9. submitMesh：WebGL 渲染器对接（顺序 / 剔除 / 池化对象 / 零分配 / 错误可读）');

  const { adapter } = await bootAdapter();
  const p = makeParams();
  adapter.update(16, p);

  const seen = [];
  const meshes = [];
  let beginInfo = null;
  let endStats = null;
  const sink = {
    beginFrame(info) { beginInfo = { width: info.width, height: info.height, dpr: info.dpr, scale: info.scale, frames: info.frames }; },
    submitMesh(mesh) {
      if (meshes.length === 0) meshes.push(mesh);
      seen.push(mesh.drawableIndex);
    },
    endFrame(stats) { endStats = { drawn: stats.drawn, triangles: stats.triangles }; },
  };
  const stats = adapter.submitMesh(sink);

  const visible = Array.from(adapter._framePool.visible).slice(0, adapter._framePool.visibleCount);
  eq('提交数量 = 可见 drawable 数', seen.length, visible.length);
  eq('提交顺序与绘制序一致（rank 升序的 visible 列表）', JSON.stringify(seen), JSON.stringify(visible));
  eq('提交顺序与 Canvas2D 绘制数一致（drawn）', stats.drawn, visible.length);
  check('提交的三角形总数 > 1000', stats.triangles > 1000, `triangles=${stats.triangles}`);
  check('beginFrame 收到画布信息', !!beginInfo && beginInfo.width === 600 && beginInfo.height === 800, fmt(beginInfo));
  check('beginFrame 收到 view scale（> 0）', beginInfo && beginInfo.scale > 0, fmt(beginInfo));
  check('endFrame 收到本帧统计（drawn 一致）', !!endStats && endStats.drawn === stats.drawn, fmt(endStats));
  check('endFrame 收到三角形数（与 renderStats 一致）', !!endStats && endStats.triangles === stats.triangles, fmt(endStats));
  eq('framesSubmitted 计数 = 1', stats.framesSubmitted, 1);
  eq('allocStats.submittedFrames = 1', adapter.allocStats.submittedFrames, 1);

  // mesh 字段（与 task-13 的 submitMesh 形态对齐：texture/positions/uvs/indices/opacity/blend）
  const mesh = meshes[0];
  check('mesh 有 texture', !!mesh.texture, fmt(mesh.texture));
  check('mesh.positions 是 Float32Array', mesh.positions instanceof Float32Array);
  check('mesh.uvs 是 Float32Array', mesh.uvs instanceof Float32Array);
  check('mesh.indices 是 Uint16Array', mesh.indices instanceof Uint16Array);
  check('mesh.opacity ∈ (0,1]', mesh.opacity > 0 && mesh.opacity <= 1, `opacity=${mesh.opacity}`);
  check('mesh.blend 是数字（Cubism blendModes 原值）', typeof mesh.blend === 'number');
  check('mesh.maskCount 是数字', typeof mesh.maskCount === 'number');
  eq('mesh.textureWidth = 2048', mesh.textureWidth, 2048);
  eq('mesh.textureHeight = 2048', mesh.textureHeight, 2048);
  eq('mesh.uvFlipY = true（Cubism UV 是 V-up）', mesh.uvFlipY, true);
  eq('mesh.modelUnits = true（positions 是模型单位）', mesh.modelUnits, true);
  eq('mesh.vertexCount 与缓存一致', mesh.vertexCount, adapter._cache.vertexCounts[mesh.drawableIndex]);
  eq('mesh.indexCount 与缓存一致', mesh.indexCount, adapter._cache.indexCounts[mesh.drawableIndex]);
  eq('mesh.drawOrder 与缓存一致', mesh.drawOrder, adapter._cache.drawOrders[mesh.drawableIndex]);
  check('mesh bbox 是有限数且 min ≤ max',
    [mesh.bboxX0, mesh.bboxY0, mesh.bboxX1, mesh.bboxY1].every(Number.isFinite)
    && mesh.bboxX0 <= mesh.bboxX1 && mesh.bboxY0 <= mesh.bboxY1, fmt(mesh));

  // 池化对象：下一帧提交的是同一个对象（渲染器必须同步消费，不能存引用）
  adapter.update(16, { mouthOpen: 0.9 });
  let sameObject = false;
  adapter.submitMesh((m) => { if (m === mesh) sameObject = true; });
  check('mesh 描述对象是池化的（两帧是同一个对象）', sameObject);

  // 剔除生效：zoom 放大后提交数明显下降
  adapter.options.zoom = 6;
  adapter.invalidate();
  adapter.update(16, p);
  const zoomSeen = [];
  const zoomStats = adapter.submitMesh((m) => zoomSeen.push(m.drawableIndex));
  check('zoom=6 时 submitMesh 也剔除（提交数 < 30）', zoomSeen.length < 30, `submitted=${zoomSeen.length}`);
  check('zoom=6 时 culled 计数 > 100', zoomStats.culled > 100, `culled=${zoomStats.culled}`);
  adapter.options.zoom = 1;

  // 函数形态的 sink 也支持
  let fnCount = 0;
  adapter.invalidate();
  adapter.update(16, p);
  adapter.submitMesh(() => { fnCount++; });
  eq('sink 传函数也能用（= 单 drawable 回调）', fnCount, adapter._framePool.visibleCount);

  // 错误可读
  let err = null;
  try { adapter.submitMesh({}); } catch (e) { err = e; }
  check('sink 不合法时抛可读错误（提到 submitMesh）', err instanceof Error && /submitMesh/.test(err.message), fmt(err));

  // 提交期间零分配（探针）
  const probe = { sort: 0, slice: 0, map: 0, filter: 0, keys: 0, newFloat32: 0 };
  const orig = {
    sort: Array.prototype.sort, slice: Array.prototype.slice, map: Array.prototype.map,
    filter: Array.prototype.filter, keys: Object.keys, Float32Array: globalThis.Float32Array,
  };
  Array.prototype.sort = function (...a) { probe.sort++; return orig.sort.apply(this, a); };
  Array.prototype.slice = function (...a) { probe.slice++; return orig.slice.apply(this, a); };
  Array.prototype.map = function (...a) { probe.map++; return orig.map.apply(this, a); };
  Array.prototype.filter = function (...a) { probe.filter++; return orig.filter.apply(this, a); };
  Object.keys = function (...a) { probe.keys++; return orig.keys.apply(Object, a); };
  globalThis.Float32Array = new Proxy(orig.Float32Array, { construct(t, a) { probe.newFloat32++; return new t(...a); } });
  try {
    for (let i = 0; i < 10; i++) {
      adapter.update(16, { mouthOpen: i / 10 });
      adapter.submitMesh(sink);
    }
  } finally {
    Array.prototype.sort = orig.sort; Array.prototype.slice = orig.slice; Array.prototype.map = orig.map;
    Array.prototype.filter = orig.filter; Object.keys = orig.keys; globalThis.Float32Array = orig.Float32Array;
  }
  eq('submitMesh 10 帧：无 sort/slice/map/filter/Object.keys/new Float32Array',
    probe.sort + probe.slice + probe.map + probe.filter + probe.keys + probe.newFloat32, 0);

  // 未 load 的实例：submitMesh 不抛错、安全返回
  const bare = new Live2DAdapter();
  await bare.init({ canvas: createMockCanvas(), width: 600, height: 800, dpr: 1 });
  let bareThrew = false;
  try { bare.submitMesh(sink); } catch { bareThrew = true; }
  check('未 load 时 submitMesh 是安全 no-op（不抛错）', !bareThrew);
  await bare.dispose();
  await adapter.dispose();
}

// ────────────────────────────── 10. WebGL 渲染器直连模式 ──────────────────────────────

/** 按 src/render/webgl.js 的真实 API 形态做 mock（不依赖 GL）：registerTexture/beginFrame/submitMesh/endFrame/resize */
function createMockWebGLRenderer() {
  const calls = { register: 0, begin: 0, end: 0, submit: 0, resize: 0, rejected: 0 };
  const ids = [];
  const meshes = [];
  let lastInRange = true;
  const renderer = {
    calls,
    ids,
    meshes,
    lastBegin: null,
    lastMesh: null,
    newIds: null,
    stats: { drawCalls: 0, triangles: 0, textures: 0, culled: 0 },
    registerTexture(key, source) {
      calls.register++;
      renderer.stats.textures++;
      return { id: renderer.stats.textures, key, renderer, glTexture: {}, width: 2048, height: 2048, source };
    },
    beginFrame(options) {
      calls.begin++;
      renderer.lastBegin = { clearColor: options && options.clearColor, clear: options && options.clear };
      renderer.newIds = [];
    },
    submitMesh(mesh) {
      calls.submit++;
      if (meshes.length < 400) meshes.push(mesh);
      renderer.lastMesh = mesh;
      renderer.newIds.push(mesh.id);
      lastInRange = true;
      const pos = mesh.positions;
      for (let i = 0; i + 1 < pos.length; i += 2) {
        if (!(pos[i] >= -1.01 && pos[i] <= 1.01) || !(pos[i + 1] >= -1.01 && pos[i + 1] <= 1.01)) {
          lastInRange = false;
          break;
        }
      }
      renderer.stats.triangles += mesh.indexCount / 3;
      return true;
    },
    endFrame() { calls.end++; },
    resize(w, h, dpr) { calls.resize++; renderer.size = [w, h, dpr]; },
  };
  renderer.getLastInRange = () => lastInRange;
  return renderer;
}

async function testWebGLRendererMode() {
  section('10. WebGL 渲染器直连：NDC 坐标 / 贴图注册一次 / 稳定 id / 混合编号 / 帧边界');

  const { adapter } = await bootAdapter();
  const p = makeParams();
  adapter.update(16, p);

  const renderer = createMockWebGLRenderer();
  const view = adapter._computeView(adapter.width, adapter.height); // 复用对象，先取基准
  adapter.submitMesh(renderer);

  eq('直连模式被识别（allocStats.gpuRenderer = true）', adapter.allocStats.gpuRenderer, true);
  eq('贴图只注册一次（2 张图集 → 2 次 registerTexture）', renderer.calls.register, 2);
  eq('每帧一次 beginFrame', renderer.calls.begin, 1);
  eq('每帧一次 endFrame', renderer.calls.end, 1);
  eq('提交 mesh 数 = 可见 drawable 数', renderer.calls.submit, adapter._framePool.visibleCount);
  check('beginFrame 收到数值 clearColor（4 个有限数）',
    Array.isArray(renderer.lastBegin.clearColor) || (renderer.lastBegin.clearColor && renderer.lastBegin.clearColor.length === 4),
    fmt(renderer.lastBegin));
  check('clearColor 分量都是 0..1',
    renderer.lastBegin.clearColor.every((v) => Number.isFinite(v) && v >= 0 && v <= 1),
    fmt(renderer.lastBegin.clearColor));

  const mesh = renderer.lastMesh;
  check('mesh.texture 是 registerTexture 返回的记录（不是原始图片对象）',
    !!mesh.texture && mesh.texture.renderer === renderer && !!mesh.texture.glTexture, fmt(mesh.texture));
  eq('mesh.modelUnits = false（直连模式必须是 NDC）', mesh.modelUnits, false);
  eq('mesh.uvFlipY = true（Core UV 是 V-up，渲染器上传时已 FLIP_Y）', mesh.uvFlipY, true);
  check('mesh.blend 是 0..3 的整数（渲染器混合编号）',
    Number.isInteger(mesh.blend) && mesh.blend >= 0 && mesh.blend <= 3, fmt(mesh.blend));
  eq('mesh.positions 长度 = vertexCount × 2', mesh.positions.length, mesh.vertexCount * 2);

  // NDC 换算正确性：用模型坐标 + 适配器 view 复算第一个顶点
  const firstIndex = mesh.drawableIndex;
  const modelPos = adapter._cache.positions[firstIndex];
  const v = adapter._computeView(adapter.width, adapter.height);
  const expectX = ((v.offsetX + modelPos[0] * v.scale) * 2) / adapter.width - 1;
  const expectY = 1 - ((v.offsetY - modelPos[1] * v.scale) * 2) / adapter.height;
  near('NDC x 与模型坐标换算一致', mesh.positions[0], expectX, 1e-6);
  near('NDC y 与模型坐标换算一致（Y 轴已翻转）', mesh.positions[1], expectY, 1e-6);
  check('所有提交顶点都在 NDC 范围内（视口内）', renderer.getLastInRange());

  eq('全部 mesh 被渲染器接受（gpuRejected = 0）', adapter.renderStats.gpuRejected, 0);
  eq('renderStats.drawn = 被接受的 mesh 数', adapter.renderStats.drawn, renderer.calls.submit);

  // 第二帧：贴图不重复注册、id 稳定且唯一
  const firstIds = renderer.newIds.slice();
  adapter.update(16, { mouthOpen: 0.8 });
  adapter.submitMesh(renderer);
  eq('第二帧不重复注册贴图（仍为 2 次）', renderer.calls.register, 2);
  eq('第二帧 begin/end 各 +1', renderer.calls.begin, 2);
  eq('第二帧 endFrame 也 +1', renderer.calls.end, 2);
  eq('两帧提交的 mesh id 序列一致（稳定 id，渲染器可复用静态拓扑）',
    JSON.stringify(renderer.newIds), JSON.stringify(firstIds));
  const unique = new Set(renderer.newIds);
  eq('mesh id 唯一（134 个 drawable 不同 id）', unique.size, renderer.newIds.length);
  check('mesh id 是数字（渲染器拓扑缓存键，支持跨模型不撞）',
    renderer.newIds.every((id) => typeof id === 'number' && Number.isInteger(id)), fmt(renderer.newIds.slice(0, 3)));

  // NDC 位置缓冲复用（不每帧 new）
  const ndcRef = mesh.positions;
  adapter.update(16, { mouthOpen: 0.2 });
  adapter.submitMesh(renderer);
  eq('NDC 位置缓冲是每个 drawable 预分配复用的（同一个 Float32Array）',
    renderer.lastMesh.positions, ndcRef);

  // 尺寸变化会同步给渲染器
  const resizesBefore = renderer.calls.resize;
  adapter.resize(700, 900, 1.5);
  eq('adapter.resize 会通知渲染器（viewport/后备缓冲）', renderer.calls.resize, resizesBefore + 1);
  eq('同步给渲染器的尺寸是 CSS 像素 + 钳制后的 dpr', JSON.stringify(renderer.size), JSON.stringify([700, 900, 1.5]));

  // 剔除在直连模式下同样生效
  adapter.options.zoom = 6;
  adapter.invalidate();
  adapter.update(16, p);
  const submitsBefore = renderer.calls.submit;
  adapter.submitMesh(renderer);
  const submittedNow = renderer.calls.submit - submitsBefore;
  check('zoom=6 时直连提交数大幅下降（< 30）', submittedNow < 30, `submitted=${submittedNow}`);
  eq('zoom=6 时 culled 计数 > 100', adapter.renderStats.culled > 100, true);
  adapter.options.zoom = 1;

  // 直连提交期间零分配
  const probe = { sort: 0, slice: 0, map: 0, filter: 0, every: 0, keys: 0, newFloat32: 0 };
  const orig = {
    sort: Array.prototype.sort, slice: Array.prototype.slice, map: Array.prototype.map,
    filter: Array.prototype.filter, every: Array.prototype.every,
    keys: Object.keys, Float32Array: globalThis.Float32Array,
  };
  Array.prototype.sort = function (...a) { probe.sort++; return orig.sort.apply(this, a); };
  Array.prototype.slice = function (...a) { probe.slice++; return orig.slice.apply(this, a); };
  Array.prototype.map = function (...a) { probe.map++; return orig.map.apply(this, a); };
  Array.prototype.filter = function (...a) { probe.filter++; return orig.filter.apply(this, a); };
  Array.prototype.every = function (...a) { probe.every++; return orig.every.apply(this, a); };
  Object.keys = function (...a) { probe.keys++; return orig.keys.apply(Object, a); };
  globalThis.Float32Array = new Proxy(orig.Float32Array, { construct(t, a) { probe.newFloat32++; return new t(...a); } });
  try {
    adapter.invalidate();
    for (let i = 0; i < 10; i++) {
      adapter.update(16, { mouthOpen: i / 10 });
      adapter.submitMesh(renderer);
    }
  } finally {
    Array.prototype.sort = orig.sort; Array.prototype.slice = orig.slice; Array.prototype.map = orig.map;
    Array.prototype.filter = orig.filter; Array.prototype.every = orig.every;
    Object.keys = orig.keys; globalThis.Float32Array = orig.Float32Array;
  }
  eq('直连模式 10 帧：无 sort/slice/map/filter/every/Object.keys/new Float32Array',
    probe.sort + probe.slice + probe.map + probe.filter + probe.every + probe.keys + probe.newFloat32, 0);
  eq('直连模式 10 帧：allocStats.hotAllocs 仍为 0', adapter.allocStats.hotAllocs, 0);

  await adapter.dispose();
}

// ────────────────────────────── 11. 单 canvas（2d 被 WebGL 占用） ──────────────────────────────

/**
 * 浏览器里一个 canvas 只能拿到一种上下文：给 WebGL 渲染器用过 `getContext('webgl2')` 之后，
 * `getContext('2d')` 永远返回 null。真实集成可能希望共用同一个可见 canvas，
 * 所以适配器提供 `init({ allowNo2d: true })`：只做 Core 求值 + submitMesh，不持有 2D 上下文。
 * 这里用「getContext 永远返回 null」的 canvas 模拟 WebGL 占用。
 */
async function testSingleCanvasMode() {
  section('11. 单 canvas 集成：2d 上下文被 WebGL 占用时（allowNo2d）只走 submitMesh');

  const glCanvas = { width: 320, height: 480, getContext: () => null };

  // 默认（严格模式）仍然抛可读错误，不静默白屏
  const strict = new Live2DAdapter();
  let strictError = null;
  try {
    await strict.init({ canvas: glCanvas, width: 600, height: 800, dpr: 1 });
  } catch (err) { strictError = err; }
  check('严格模式（默认）拿不到 2d 上下文时抛可读错误', strictError instanceof Error, fmt(strictError));
  check('错误信息提示了 allowNo2d 与文档', !!strictError && /allowNo2d/.test(strictError.message)
    && /PERF_KIRIN/.test(strictError.message), strictError && strictError.message);
  await strict.dispose();

  // allowNo2d：共用渲染器拥有的 canvas，适配器不碰它的后备缓冲尺寸
  const adapter = new Live2DAdapter();
  await adapter.init({ canvas: glCanvas, width: 600, height: 800, dpr: 1, allowNo2d: true });
  eq('allowNo2d：init 成功，canvasMode = "submit-only"', adapter.canvasMode, 'submit-only');
  eq('allowNo2d：不持有 2d 上下文', adapter.ctx, null);
  eq('allowNo2d：不改写渲染器拥有的 canvas 后备缓冲尺寸', glCanvas.width, 320);
  await adapter.load({
    corePath: CORE_PATH,
    model3Path: MODEL3_PATH,
    baseDir: MODEL_DIR,
    images: createMockImages(2),
  });
  eq('allowNo2d：load 正常完成（真 Core + 真 Hiyori）', adapter.loaded, true);
  eq('allowNo2d：drawable 数 = 134', adapter.drawableCount, 134);
  eq('allowNo2d：getStats().canvasMode = "submit-only"', adapter.getStats().canvasMode, 'submit-only');
  let threw = false;
  try {
    adapter.update(16, { mouthOpen: 0.5 });
    adapter.render(1000); // 没有 2d 上下文：必须是安全 no-op
  } catch { threw = true; }
  check('allowNo2d：render() 是安全 no-op（不抛错）', !threw);
  check('allowNo2d：warnings 里说明 render 不可用、要走 submitMesh',
    adapter.warnings.some((w) => w.includes('submit-only') && w.includes('submitMesh')), JSON.stringify(adapter.warnings));

  const renderer = createMockWebGLRenderer();
  adapter.update(16, { mouthOpen: 0.5 });
  const stats = adapter.submitMesh(renderer);
  eq('allowNo2d：submitMesh(renderer) 能出图（提交数 = 可见数）', renderer.calls.submit, adapter._framePool.visibleCount);
  eq('allowNo2d：beginFrame 调一次', renderer.calls.begin, 1);
  eq('allowNo2d：endFrame 调一次', renderer.calls.end, 1);
  check('allowNo2d：提交三角形 > 1000', stats.triangles > 1000, `triangles=${stats.triangles}`);
  eq('allowNo2d：allocStats.gpuRenderer = true', adapter.allocStats.gpuRenderer, true);

  const resizeBefore = renderer.calls.resize;
  adapter.resize(700, 900, 2);
  eq('allowNo2d：resize 转发给渲染器', renderer.calls.resize, resizeBefore + 1);
  eq('allowNo2d：resize 仍不碰渲染器 canvas 尺寸', glCanvas.width, 320);
  eq('allowNo2d：adapter 的 CSS 尺寸已更新（用于 view/NDC）', adapter.width, 700);
  await adapter.dispose();

  // WebGL 完全不可用时的标准降级：另一个 2d canvas 走 Canvas2D
  const { adapter: fallback, counts } = await bootAdapter();
  fallback.update(16, { mouthOpen: 0.5 });
  fallback.render(1000);
  check('WebGL 不可用时可回落到 Canvas2D render()', counts.drawImage > 1000, `drawImage=${counts.drawImage}`);
  eq('回落路径的 canvasMode = "2d"', fallback.canvasMode, '2d');
  await fallback.dispose();
}

// ────────────────────────────── 12. 收尾 / 回归护栏 ──────────────────────────────

async function testTeardown() {
  section('12. 收尾：dispose 后缓存释放、统计仍可读、渲染是 no-op');

  const { adapter, counts } = await bootAdapter();
  adapter.update(16, { mouthOpen: 0.5 });
  adapter.render(1000);
  const drawImages = counts.drawImage;
  check('dispose 前画了三角形（drawImage > 1000）', drawImages > 1000, `drawImage=${drawImages}`);
  const stats = adapter.getStats();
  check('getStats().allocStats 可读（hotAllocs = 0）', stats.allocStats && stats.allocStats.hotAllocs === 0, fmt(stats.allocStats));
  check('getStats().profile 字段可读（非 NaN）',
    Number.isFinite(stats.profile.coreUpdateMs) && Number.isFinite(stats.profile.totalMs), fmt(stats.profile));
  check('getStats().perf 字段可读（dprMax = 2）', stats.perf && stats.perf.dprMax === 2, fmt(stats.perf));
  check('getStats().staticCache 可读（builds = 1）', stats.staticCache && stats.staticCache.builds === 1, fmt(stats.staticCache));

  await adapter.dispose();
  eq('dispose 后 staticCache = null', adapter.staticCache, null);
  let threw = false;
  try {
    adapter.render(2000);
    adapter.allocStats.hotAllocs;
    adapter.getStats();
    adapter.snapshotVertices();
  } catch (err) { threw = true; }
  check('dispose 后 render/allocStats/getStats 都不抛错', !threw);
  eq('dispose 后 render 是 no-op（drawImage 不再增加）', counts.drawImage, drawImages);
  eq('dispose 后 allocStats 仍可读（hotAllocs = 0）', adapter.allocStats.hotAllocs, 0);
}

// ────────────────────────────── main ──────────────────────────────

async function main() {
  const started = Date.now();
  console.log('自研引擎 · Live2D 性能层验证（CPU 侧；真实帧率需浏览器/手机）');
  console.log(`  node ${process.version} · 真 Cubism Core + 真 Hiyori · 零第三方依赖`);
  console.log(`  Core : ${CORE_PATH}`);
  console.log(`  Model: ${MODEL3_PATH}`);

  await testPerfConfig();
  await testStaticCache();
  await testDrawOrderReuse();
  await testZeroAlloc();
  await testCulling();
  await testIdleAndDirty();
  await testProfile();
  await testDprCap();
  await testSubmitMesh();
  await testWebGLRendererMode();
  await testSingleCanvasMode();
  await testTeardown();

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const elapsed = Date.now() - started;
  console.log('\n──────────────────────────────────────────────');
  console.log(`结果：${passed} 通过 / ${failed} 失败（共 ${results.length} 条断言，耗时 ${elapsed} ms）`);
  console.log('说明：以上全部是 CPU 侧行为（分配 / 剔除 / 顺序 / 降帧 / 耗时采样）。');
  console.log('      node 无 vsync、无宿主 Canvas2D/GPU，**不能**测真实 fps；真实帧率见 docs/PERF_KIRIN.md §2。');
  if (failed === 0) {
    console.log('全绿：Live2D 适配器热路径零分配、静态缓存只读一次、剔除/降帧/dpr/profile/submitMesh 均符合契约 ✔');
  } else {
    console.log('存在失败断言：');
    for (const r of results.filter((item) => !item.ok)) console.log(`  - ${r.label}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('\n测试进程异常退出：');
  console.error(err);
  process.exitCode = 1;
});
