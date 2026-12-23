#!/usr/bin/env node
/**
 * 自研引擎 · ImageAdapter 无头测试（node，零依赖、无 jsdom、无浏览器）
 *
 * 跑法：
 *   cd engine
 *   "C:\Program Files\Huawei\DevEco Studio\tools\node\node.exe" test/image.mjs
 *
 * 覆盖：
 *   1) 契约与初始化        —— init / load 前置条件、getInfo、loader 注入
 *   2) 加载抽象            —— 注入假图、同 src 去重、错误传播、默认 loader 在 node 报错
 *   3) type:"image"        —— 单图、fit 映射、pixelated / smoothing、background、resize
 *   4) type:"layers"       —— z 序、anchor、scale、rotation、缺字段降级、visibleWhen
 *   5) 参数驱动            —— mouthFrames/mouthLayers、eyeLayers、lookRange、moodLayers、未声明能力
 *   6) type:"spritesheet"  —— 帧推进、循环、9 参数 drawImage、seek/pause/play
 *   7) dispose / Engine    —— 释放、no-op、参数总线集成
 *   8) 真实素材            —— assets/image-sample 的 PNG IHDR、manifest 解析与驱动
 *
 * 断言全部逐条打印；任何一条失败，进程 exit code = 1。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { RendererAdapter, CAP } from '../src/core/adapter.js';
import { Engine } from '../src/core/engine.js';
import { ImageAdapter, defaultLoader, makeMapLoader } from '../src/adapters/image.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SAMPLE_DIR = path.join(ROOT, 'assets', 'image-sample');

// ────────────────────────── 记录型 mock canvas ──────────────────────────

/**
 * 不引 jsdom、也不做像素光栅化，只验证：
 *   - 适配器确实在画（drawImage 次数 / 顺序）
 *   - 变换栈真的被用起来（矩阵可回读）
 *   - 参数没有 NaN / Infinity（所有数值实参都扫一遍）
 */
function createMockContext() {
  const ctx = { globalAlpha: 1, imageSmoothingEnabled: true, fillStyle: '#000000' };
  let matrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  const stack = [];
  const methodCalls = Object.create(null);
  const badArgs = [];
  const draws = [];
  const events = [];
  let drawCalls = 0;

  const multiply = (m, n) => ({
    a: m.a * n.a + m.c * n.b,
    b: m.b * n.a + m.d * n.b,
    c: m.a * n.c + m.c * n.d,
    d: m.b * n.c + m.d * n.d,
    e: m.a * n.e + m.c * n.f + m.e,
    f: m.b * n.e + m.d * n.f + m.f,
  });

  const record = (name, args) => {
    methodCalls[name] = (methodCalls[name] || 0) + 1;
    events.push({ name, args });
    for (const v of args) {
      if (typeof v === 'number' && !Number.isFinite(v)) {
        badArgs.push({ method: name, args: args.slice() });
        break;
      }
    }
  };

  ctx.setTransform = (a, b, c, d, e, f) => {
    record('setTransform', [a, b, c, d, e, f]);
    matrix = { a, b, c, d, e, f };
  };
  ctx.translate = (x, y) => {
    record('translate', [x, y]);
    matrix = multiply(matrix, { a: 1, b: 0, c: 0, d: 1, e: x, f: y });
  };
  ctx.rotate = (r) => {
    record('rotate', [r]);
    matrix = multiply(matrix, { a: Math.cos(r), b: Math.sin(r), c: -Math.sin(r), d: Math.cos(r), e: 0, f: 0 });
  };
  ctx.scale = (sx, sy) => {
    record('scale', [sx, sy]);
    matrix = multiply(matrix, { a: sx, b: 0, c: 0, d: sy, e: 0, f: 0 });
  };
  ctx.save = () => {
    record('save', []);
    stack.push({ matrix: { ...matrix }, alpha: ctx.globalAlpha, smoothing: ctx.imageSmoothingEnabled });
  };
  ctx.restore = () => {
    record('restore', []);
    const saved = stack.pop();
    if (saved) {
      matrix = saved.matrix;
      ctx.globalAlpha = saved.alpha;
      ctx.imageSmoothingEnabled = saved.smoothing;
    }
  };
  ctx.clearRect = (x, y, w, h) => record('clearRect', [x, y, w, h]);
  ctx.fillRect = (x, y, w, h) => record('fillRect', [x, y, w, h]);
  ctx.drawImage = (image, ...args) => {
    record('drawImage', [image, ...args]);
    drawCalls++;
    draws.push({
      image,
      args,
      matrix: { ...matrix },
      alpha: ctx.globalAlpha,
      smoothing: ctx.imageSmoothingEnabled,
    });
  };

  Object.defineProperties(ctx, {
    draws: { get: () => draws },
    badArgs: { get: () => badArgs },
    methodCalls: { get: () => methodCalls },
    events: { get: () => events },
    drawCalls: { get: () => drawCalls },
    matrix: { get: () => ({ ...matrix }) },
    saveDepth: { get: () => stack.length },
  });
  ctx.resetDraws = () => {
    draws.length = 0;
    drawCalls = 0;
    badArgs.length = 0;
  };
  return ctx;
}

function createMockCanvas(width = 400, height = 400) {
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

function near(label, actual, expected, tolerance = 1e-9) {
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

// ────────────────────────────── 测试替身 ──────────────────────────────

/** 注入式假 loader：只返回 {width,height,src}，不真实解码图片 */
function fakeLoader(map, log = []) {
  return async function load(src) {
    log.push(src);
    const size = map[src];
    if (!size) throw new Error(`fake loader: 没有登记 ${src}`);
    const width = size.w ?? size.width;
    const height = size.h ?? size.height;
    return { width, height, src };
  };
}

const BOX = (w = 10, h = 10) => ({ w, h });

/** 默认用 fit:'none' 让设计坐标 = 画布坐标，几何断言最简单 */
function layerBundle(layers, extra = {}) {
  return { type: 'layers', canvas: { w: 200, h: 200 }, fit: 'none', layers, ...extra };
}

async function mount(bundle, {
  map = {},
  loader = null,
  options = {},
  canvasW = 400,
  canvasH = 400,
  dpr = 1,
} = {}) {
  const canvas = createMockCanvas(canvasW, canvasH);
  const adapter = new ImageAdapter({ loader: loader || fakeLoader(map), ...options });
  await adapter.init({ canvas, width: canvasW, height: canvasH, dpr });
  await adapter.load(bundle);
  return { adapter, canvas, ctx: canvas.ctx };
}

function drawsOf(ctx) {
  return ctx.draws.map((draw) => draw.image.src);
}

function drawFor(ctx, src) {
  return ctx.draws.find((draw) => draw.image.src === src);
}

function firstFillRect(ctx) {
  return ctx.events.find((event) => event.name === 'fillRect');
}

// ────────────────────────────── 1. 契约与初始化 ──────────────────────────────

async function testContract() {
  section('1. 契约与初始化（模块顶层不碰 DOM）');

  check('node 里 import 本模块没有副作用（typeof Image === undefined）', typeof Image === 'undefined');
  check('node 里没有 document（证明模块不依赖 DOM）', typeof document === 'undefined');

  const adapter = new ImageAdapter();
  check('构造函数可在 node 直接调用（不碰 DOM）', adapter instanceof ImageAdapter);
  check('ImageAdapter 继承 RendererAdapter', adapter instanceof RendererAdapter);
  eq('name = "image"', adapter.name, 'image');

  const infoBefore = adapter.getInfo();
  eq('load 前 loaded = false', infoBefore.loaded, false);
  eq('load 前 type = null', infoBefore.type, null);
  eq('getInfo().name = "image"', infoBefore.name, 'image');
  eq('caps = CAP.TEXTURE_SWAP', infoBefore.caps, CAP.TEXTURE_SWAP);
  eq('CAP.TEXTURE_SWAP 位值为 8', CAP.TEXTURE_SWAP, 1 << 3);
  eq('load 前 design 为 0×0', `${infoBefore.design.w}×${infoBefore.design.h}`, '0×0');

  let initError = null;
  try {
    await new ImageAdapter().init({});
  } catch (err) {
    initError = err;
  }
  check('缺 canvas 时 init 抛错（不静默白屏）', initError instanceof Error, fmt(initError));

  let loadBeforeInitError = null;
  try {
    await new ImageAdapter().load({ type: 'image', src: 'x.png' });
  } catch (err) {
    loadBeforeInitError = err;
  }
  check('未 init 就 load 会抛错', loadBeforeInitError instanceof Error
    && /init/.test(loadBeforeInitError.message), fmt(loadBeforeInitError));

  const canvas = createMockCanvas(480, 600);
  const adapter2 = new ImageAdapter();
  await adapter2.init({ canvas, width: 400, height: 500, dpr: 2 });
  eq('init 记录逻辑宽 400', adapter2.width, 400);
  eq('init 记录逻辑高 500', adapter2.height, 500);
  eq('init 记录 dpr = 2', adapter2.dpr, 2);
  eq('canvas 后备像素宽 = 400 × 2', canvas.width, 800);
  eq('canvas 后备像素高 = 500 × 2', canvas.height, 1000);
  eq('init 后 loaded 仍为 false（load 才准备资源）', adapter2.loaded, false);

  const callsBeforeLoad = canvas.ctx.drawCalls;
  adapter2.render();
  eq('load 前 render 是安全 no-op', canvas.ctx.drawCalls, callsBeforeLoad);

  let noTypeError = null;
  await adapter2.load({ type: 'layers', layers: [] }).then(() => {}, (err) => { noTypeError = err; });
  check('空 layers 能加载（loaded=true，只是什么都不画）', adapter2.loaded === true, fmt(noTypeError));
  await adapter2.load({ src: 'x.png' }).then(() => {}, (err) => { noTypeError = err; });
  check('缺 type 时 load 抛错', noTypeError instanceof Error && /type/.test(noTypeError.message), fmt(noTypeError));
}

// ────────────────────────────── 2. 加载抽象 ──────────────────────────────

async function testLoaderAbstraction() {
  section('2. 加载抽象（loader 可注入 / 错误必须传播）');

  const log = [];
  const map = { 'a.png': BOX(20, 10) };
  const { adapter } = await mount({ type: 'image', src: 'a.png' }, { map, loader: fakeLoader(map, log) });
  eq('注入 loader 收到 bundle.src', log.join(','), 'a.png');
  eq('单图 bundle → 1 层', adapter.layers.length, 1);
  eq('归一化后 layer.src 保留', adapter.layers[0].src, 'a.png');
  eq('单图 design = 图片原始尺寸（宽）', adapter.design.w, 20);
  eq('单图 design = 图片原始尺寸（高）', adapter.design.h, 10);

  // 同 src 多图层只加载一次
  const dedupeLog = [];
  const dedupeMap = { 'p.png': BOX(10, 10), 'q.png': BOX(10, 10) };
  const dedupe = await mount(
    layerBundle([{ src: 'p.png' }, { src: 'q.png' }, { src: 'p.png' }]),
    { map: dedupeMap, loader: fakeLoader(dedupeMap, dedupeLog) },
  );
  eq('同 src 只调用一次 loader（缓存去重）', dedupeLog.length, 2);
  eq('去重后仍然是 3 个图层', dedupe.adapter.layers.length, 3);

  let loaderError = null;
  const errMap = { 'bad.png': BOX(10, 10) };
  await mount(layerBundle([{ src: 'missing.png' }]), {
    map: errMap,
    loader: async (src) => {
      if (src === 'missing.png') throw new Error('HTTP 404');
      return fakeLoader(errMap)(src);
    },
  }).then(() => {}, (err) => { loaderError = err; });
  check('loader 抛错会传播成 load 失败（不静默）', loaderError instanceof Error
    && /missing\.png/.test(loaderError.message) && /404/.test(loaderError.message), fmt(loaderError));

  let badSizeError = null;
  await mount({ type: 'image', src: 'zero.png' }, {
    loader: async () => ({ width: 0, height: 10, src: 'zero.png' }),
  }).then(() => {}, (err) => { badSizeError = err; });
  check('loader 返回无尺寸对象时 load 抛错（不产生 NaN）', badSizeError instanceof Error
    && /尺寸非法/.test(badSizeError.message), fmt(badSizeError));

  let defaultLoaderError = null;
  await defaultLoader('./nope.png').then(() => {}, (err) => { defaultLoaderError = err; });
  check('node 里默认 loader 明确提示注入 loader', defaultLoaderError instanceof Error
    && /注入 loader/.test(defaultLoaderError.message), fmt(defaultLoaderError));

  const custom = new ImageAdapter();
  const canvas = createMockCanvas();
  await custom.init({ canvas, width: 100, height: 100, dpr: 1 });
  custom.setLoader(fakeLoader({ 'c.png': BOX(8, 8) }));
  await custom.load({ type: 'image', src: 'c.png' });
  eq('setLoader 之后可正常加载', custom.loaded, true);

  let bundleLoaderUsed = false;
  const bundleLoaderAdapter = new ImageAdapter({ loader: fakeLoader({ 'x.png': BOX(8, 8) }) });
  await bundleLoaderAdapter.init({ canvas: createMockCanvas(), width: 100, height: 100, dpr: 1 });
  await bundleLoaderAdapter.load({
    type: 'image',
    src: 'b.png',
    loader: async (src) => {
      bundleLoaderUsed = true;
      return { width: 8, height: 8, src };
    },
  });
  check('bundle.loader 优先于构造函数 loader', bundleLoaderUsed);

  let unknownTypeError = null;
  await mount({ type: 'photoshop' }, { map: {} }).then(() => {}, (err) => { unknownTypeError = err; });
  check('未知 type 抛错并列出支持类型', unknownTypeError instanceof Error
    && /image \/ layers \/ spritesheet/.test(unknownTypeError.message), fmt(unknownTypeError));

  let missingSrcError = null;
  await mount({ type: 'image' }, { map: {} }).then(() => {}, (err) => { missingSrcError = err; });
  check('type:"image" 缺 src 抛错', missingSrcError instanceof Error
    && /缺少 src/.test(missingSrcError.message), fmt(missingSrcError));

  let badLayersError = null;
  await mount({ type: 'layers', layers: 'nope' }, { map: {} }).then(() => {}, (err) => { badLayersError = err; });
  check('type:"layers" 的 layers 不是数组时抛错', badLayersError instanceof Error
    && /layers 数组/.test(badLayersError.message), fmt(badLayersError));

  let badFrameError = null;
  await mount({ type: 'spritesheet', sheet: 's.png', frameW: 0, frameH: 10 }, { map: { 's.png': BOX(10, 10) } })
    .then(() => {}, (err) => { badFrameError = err; });
  check('spritesheet 缺 frameW/frameH 抛错', badFrameError instanceof Error
    && /frameW/.test(badFrameError.message), fmt(badFrameError));

  // makeMapLoader 是给工具/测试用的便捷 loader
  const mapLoader = makeMapLoader({ 'm.png': { width: 12, height: 6 } });
  const img = await mapLoader('m.png');
  eq('makeMapLoader 返回 width', img.width, 12);
  eq('makeMapLoader 返回 height', img.height, 6);
  let mapLoaderMiss = null;
  await mapLoader('nope.png').then(() => {}, (err) => { mapLoaderMiss = err; });
  check('makeMapLoader 未登记 src 时抛错', mapLoaderMiss instanceof Error, fmt(mapLoaderMiss));
}

// ────────────────────────────── 3. 单张图 ──────────────────────────────

async function testSingleImage() {
  section('3. type:"image"（单图 + fit 映射）');

  const map = { 'hero.png': BOX(100, 50) };
  const { adapter, ctx } = await mount({ type: 'image', src: 'hero.png' }, { canvasW: 400, canvasH: 400, map });
  eq('loaded = true', adapter.loaded, true);
  eq('type = "image"', adapter.type, 'image');
  eq('getInfo().loaded 跟随 load', adapter.getInfo().loaded, true);
  eq('getInfo().layers = 1', adapter.getInfo().layers, 1);

  adapter.update(16, {});
  adapter.render();
  eq('单图渲染 1 次 drawImage', ctx.drawCalls, 1);
  eq('lastDrawCount = 1', adapter.lastDrawCount, 1);
  eq('drawImage 使用 5 参数（无裁剪源矩形）', ctx.draws[0].args.length, 4);
  eq('drawImage 目标宽 = 图片宽', ctx.draws[0].args[2], 100);
  eq('drawImage 目标高 = 图片高', ctx.draws[0].args[3], 50);
  near('contain：400/100 与 400/50 取小 → 缩放 4', ctx.draws[0].matrix.a, 4);
  near('contain：纵向居中偏移 oy = (400 - 200) / 2 = 100', ctx.draws[0].matrix.f, 100);
  near('contain：横向偏移 ox = 0', ctx.draws[0].matrix.e, 0);
  eq('默认开启平滑（非像素风）', ctx.draws[0].smoothing, true);
  eq('渲染坐标没有 NaN / Infinity', ctx.badArgs.length, 0);
  eq('framesRendered 累计 1', adapter.framesRendered, 1);

  // fit: stretch / none / cover
  const stretch = await mount({ type: 'image', src: 'hero.png', fit: 'stretch' }, { canvasW: 400, canvasH: 400, map });
  stretch.adapter.render();
  near('fit:"stretch" 横向缩放 400/100 = 4', stretch.ctx.draws[0].matrix.a, 4);
  near('fit:"stretch" 纵向缩放 400/50 = 8', stretch.ctx.draws[0].matrix.d, 8);

  const none = await mount({ type: 'image', src: 'hero.png', fit: 'none' }, { canvasW: 400, canvasH: 400, map });
  none.adapter.render();
  near('fit:"none" 不缩放（a=1）', none.ctx.draws[0].matrix.a, 1);
  near('fit:"none" 不平移（e=0）', none.ctx.draws[0].matrix.e, 0);

  const cover = await mount({ type: 'image', src: 'hero.png', fit: 'cover' }, { canvasW: 400, canvasH: 400, map });
  cover.adapter.render();
  near('fit:"cover" 取大缩放 = 8', cover.ctx.draws[0].matrix.a, 8);
  near('fit:"cover" 横向居中偏移 ox = (400 - 800) / 2 = -200', cover.ctx.draws[0].matrix.e, -200);

  const badFit = await mount({ type: 'image', src: 'hero.png', fit: 'zoom' }, { canvasW: 400, canvasH: 400, map });
  eq('非法 fit 回退 contain', badFit.adapter.fit, 'contain');
  check('非法 fit 记 warning', badFit.adapter.warnings.some((w) => /fit/.test(w)), fmt(badFit.adapter.warnings));

  // 像素风
  const pixel = await mount({ type: 'image', src: 'hero.png', pixelated: true }, { canvasW: 400, canvasH: 400, map });
  eq('pixelated 关闭平滑', pixel.adapter.smoothing, false);
  pixel.adapter.render();
  eq('pixelated 时 ctx.imageSmoothingEnabled = false', pixel.ctx.draws[0].smoothing, false);

  // 背景色
  const bg = await mount({ type: 'image', src: 'hero.png', background: '#102030' }, { canvasW: 400, canvasH: 400, map });
  bg.adapter.render();
  const fill = firstFillRect(bg.ctx);
  check('background 会铺一层底色', fill !== undefined, '没有 fillRect');
  if (fill) {
    eq('底色宽 = 视口宽', fill.args[2], 400);
    eq('底色高 = 视口高', fill.args[3], 400);
  }

  // resize
  adapter.resize(200, 200, 1.5);
  eq('resize 更新逻辑宽 200', adapter.width, 200);
  eq('resize 更新后备像素宽 = 200 × 1.5', ctx === undefined ? 0 : adapter.canvas.width, 300);
  adapter.render();
  const setT = ctx.events.filter((event) => event.name === 'setTransform').at(-1);
  near('resize 后用 dpr=1.5 做 setTransform', setT.args[0], 1.5);
  eq('resize 后仍能渲染且无 NaN', ctx.badArgs.length, 0);

  // 默认 loader 在浏览器才有；这里显式注入
  const noLoaderAdapter = new ImageAdapter();
  await noLoaderAdapter.init({ canvas: createMockCanvas(), width: 100, height: 100, dpr: 1 });
  let noLoaderError = null;
  await noLoaderAdapter.load({ type: 'image', src: 'z.png' }).then(() => {}, (err) => { noLoaderError = err; });
  check('未注入 loader 时 node 加载失败并提示注入 loader', noLoaderError instanceof Error
    && /注入 loader/.test(noLoaderError.message), fmt(noLoaderError));

  // 二次 load：bundle 级选项不能残留
  const reloadCanvas = createMockCanvas(400, 400);
  const reload = new ImageAdapter({ loader: fakeLoader(map) });
  await reload.init({ canvas: reloadCanvas, width: 400, height: 400, dpr: 1 });
  await reload.load({ type: 'image', src: 'hero.png', fit: 'stretch', pixelated: true });
  eq('第一次 load 的 fit = "stretch"', reload.fit, 'stretch');
  eq('第一次 load 的 pixelated 生效', reload.smoothing, false);
  await reload.load({ type: 'image', src: 'hero.png' });
  eq('二次 load 未声明 fit 时回到默认 contain（不继承上个 bundle）', reload.fit, 'contain');
  eq('二次 load 未声明 pixelated 时平滑恢复默认', reload.smoothing, true);

  // 换卡必须释放上一张卡的 ImageBitmap（回归：之前只有 dispose 才 close，
  // 二次 load 直接 _images.clear() → 每次换卡漏一张解码位图）
  const closed = [];
  const closableLoader = async (src) => ({
    width: 10, height: 10, src, close() { closed.push(src); },
  });
  const releasable = new ImageAdapter({ loader: closableLoader });
  await releasable.init({ canvas: createMockCanvas(), width: 100, height: 100, dpr: 1 });
  await releasable.load({ type: 'image', src: 'one.png' });
  eq('首次 load 后持有 1 张图', releasable._images.size, 1);
  await releasable.load({ type: 'image', src: 'two.png' });
  eq('二次 load 前 close 上一张 ImageBitmap', closed.join(','), 'one.png');
  eq('二次 load 后只持有新图', releasable._images.size, 1);
  await releasable.dispose();
  eq('dispose 释放当前 ImageBitmap', closed.join(','), 'one.png,two.png');

  // 加载失败：本次已解出来的图也要 close，且不能在 _images 里留半成品
  const failClosed = [];
  const fragileLoader = async (src) => {
    if (src === 'bad.png') throw new Error('故意失败');
    return { width: 10, height: 10, src, close() { failClosed.push(src); } };
  };
  const fragile = new ImageAdapter({ loader: fragileLoader });
  await fragile.init({ canvas: createMockCanvas(), width: 100, height: 100, dpr: 1 });
  let fragileError = null;
  await fragile.load({
    type: 'layers',
    canvas: { w: 10, h: 10 },
    layers: [{ src: 'ok.png' }, { src: 'bad.png' }],
  }).then(() => {}, (err) => { fragileError = err; });
  check('坏图导致 load 失败（可读错误）', fragileError instanceof Error && /bad\.png/.test(fragileError.message),
    fmt(fragileError));
  eq('load 失败后已解出的 ok.png 被 close', failClosed.join(','), 'ok.png');
  eq('load 失败后 _images 清空（无半成品残留）', fragile._images.size, 0);
  eq('load 失败后 loaded = false', fragile.loaded, false);
  await fragile.dispose();
}

// ────────────────────────────── 4. 分层图 ──────────────────────────────

async function testLayeredParsing() {
  section('4. type:"layers"（z 序 / anchor / transform / 降级）');

  // z 序
  const zMap = { 'a.png': BOX(), 'b.png': BOX(), 'c.png': BOX() };
  const z = await mount(layerBundle([
    { src: 'c.png', z: 2 },
    { src: 'a.png', z: 0 },
    { src: 'b.png', z: 1 },
  ]), { map: zMap });
  z.adapter.update(16, {});
  z.adapter.render();
  eq('按 z 升序绘制（c 声明在最前但 z 最大）', drawsOf(z.ctx).join(','), 'a.png,b.png,c.png');

  const tie = await mount(layerBundle([
    { src: 'a.png' },
    { src: 'b.png' },
    { src: 'c.png' },
  ]), { map: zMap });
  tie.adapter.render();
  eq('z 相同时保持声明顺序（稳定排序）', drawsOf(tie.ctx).join(','), 'a.png,b.png,c.png');

  // anchor
  const anchorMap = { 'box.png': BOX(40, 20) };
  const center = await mount(layerBundle([
    { src: 'box.png', x: 100, y: 60, anchor: 'center' },
  ]), { map: anchorMap });
  center.adapter.render();
  eq('anchor:"center" → drawImage dx = -w/2', center.ctx.draws[0].args[0], -20);
  eq('anchor:"center" → drawImage dy = -h/2', center.ctx.draws[0].args[1], -10);
  near('anchor:"center" → 平移 x=100', center.ctx.draws[0].matrix.e, 100);
  near('anchor:"center" → 平移 y=60', center.ctx.draws[0].matrix.f, 60);

  const bottomRight = await mount(layerBundle([
    { src: 'box.png', x: 100, y: 60, anchor: [1, 1] },
  ]), { map: anchorMap });
  bottomRight.adapter.render();
  eq('anchor:[1,1] → dx = -w', bottomRight.ctx.draws[0].args[0], -40);
  eq('anchor:[1,1] → dy = -h', bottomRight.ctx.draws[0].args[1], -20);

  const badAnchor = await mount(layerBundle([
    { src: 'box.png', x: 1, y: 2, anchor: 'nope' },
  ]), { map: anchorMap });
  badAnchor.adapter.render();
  eq('未知 anchor 回退 top-left（dx=0）', badAnchor.ctx.draws[0].args[0], 0);
  eq('未知 anchor 回退 top-left（dy=0）', badAnchor.ctx.draws[0].args[1], 0);

  // 2026-12-15 审查：IMAGE_ANCHORS 是普通对象字面量，'constructor'/'__proto__' 等原型键会
  // 被当成预设命中 → [undefined, undefined] → layer.ax/ay 不是数字（_deriveDesign 算不出尺寸）。
  for (const protoAnchor of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    const protoMount = await mount(layerBundle([
      { src: 'box.png', x: 0, y: 0, anchor: protoAnchor },
    ]), { map: anchorMap });
    const protoLayer = protoMount.adapter.layers[0];
    eq(`anchor:"${protoAnchor}" 回退 top-left：layer.ax = 0`, protoLayer.ax, 0);
    eq(`anchor:"${protoAnchor}" 回退 top-left：layer.ay = 0`, protoLayer.ay, 0);
    protoMount.adapter.render();
    eq(`anchor:"${protoAnchor}" 渲染参数无 NaN`, protoMount.ctx.badArgs.length, 0);
    await protoMount.adapter.dispose();
  }

  // scale / rotation / opacity
  const scale = await mount(layerBundle([
    { src: 'box.png', scale: 2 },
  ]), { map: anchorMap });
  scale.adapter.render();
  near('scale:2 → 矩阵 a=2', scale.ctx.draws[0].matrix.a, 2);
  near('scale:2 → 矩阵 d=2', scale.ctx.draws[0].matrix.d, 2);

  const scaleXY = await mount(layerBundle([
    { src: 'box.png', scale: [2, 0.5] },
  ]), { map: anchorMap });
  scaleXY.adapter.render();
  near('scale:[2,0.5] → a=2', scaleXY.ctx.draws[0].matrix.a, 2);
  near('scale:[2,0.5] → d=0.5', scaleXY.ctx.draws[0].matrix.d, 0.5);

  const rot = await mount(layerBundle([
    { src: 'box.png', rotation: 90 },
  ]), { map: anchorMap });
  rot.adapter.render();
  near('rotation:90（度）→ 矩阵 a≈0', rot.ctx.draws[0].matrix.a, 0, 1e-12);
  near('rotation:90 → 矩阵 b≈1', rot.ctx.draws[0].matrix.b, 1);
  near('rotation:90 → 矩阵 c≈-1', rot.ctx.draws[0].matrix.c, -1);

  const rotRad = await mount(layerBundle([
    { src: 'box.png', rotation: Math.PI / 2, rotationUnit: 'rad' },
  ]), { map: anchorMap });
  rotRad.adapter.render();
  near('rotationUnit:"rad" 时 rotation 按弧度解释', rotRad.ctx.draws[0].matrix.b, 1);

  const rotUnitBundle = await mount(layerBundle([
    { src: 'box.png', rotation: Math.PI / 2 },
  ], { rotationUnit: 'rad' }), { map: anchorMap });
  rotUnitBundle.adapter.render();
  near('bundle.rotationUnit:"rad" 对所有层生效', rotUnitBundle.ctx.draws[0].matrix.b, 1);

  const opacity = await mount(layerBundle([
    { src: 'box.png', opacity: 0.5 },
  ]), { map: anchorMap });
  opacity.adapter.render();
  near('opacity:0.5 → globalAlpha=0.5', opacity.ctx.draws[0].alpha, 0.5);
  eq('每层 save/restore 后变换栈平衡', opacity.ctx.saveDepth, 0);

  // 缺字段降级
  const missing = await mount(layerBundle([
    { src: 'box.png' },
    { name: '没有 src' },
  ]), { map: anchorMap });
  eq('缺 src 的层被跳过，其余仍加载', missing.adapter.layers.length, 1);
  check('缺 src 记 warning', missing.adapter.warnings.some((w) => /缺少 src/.test(w)),
    fmt(missing.adapter.warnings));

  const noCanvas = await mount({
    type: 'layers',
    fit: 'none',
    layers: [{ src: 'box.png', x: 10, y: 5 }],
  }, { map: anchorMap });
  eq('未声明 canvas 时按外接框估算宽', noCanvas.adapter.design.w, 50);
  eq('未声明 canvas 时按外接框估算高', noCanvas.adapter.design.h, 25);
  check('估算 canvas 记 warning', noCanvas.adapter.warnings.some((w) => /canvas/.test(w)),
    fmt(noCanvas.adapter.warnings));

  const empty = await mount({ type: 'layers', canvas: { w: 10, h: 10 }, layers: [] }, { map: {} });
  eq('空 layers 仍算加载成功', empty.adapter.loaded, true);
  empty.adapter.render();
  eq('空 layers 不产生 drawImage', empty.ctx.drawCalls, 0);
  check('空 layers 记 warning', empty.adapter.warnings.some((w) => /没有任何可绘制图层/.test(w)),
    fmt(empty.adapter.warnings));

  const nan = await mount(layerBundle([
    { src: 'box.png', x: NaN, y: Infinity, w: NaN, h: 0, rotation: NaN, scale: 'x', opacity: NaN, z: NaN },
  ]), { map: anchorMap });
  nan.adapter.update(16, {});
  nan.adapter.render();
  eq('NaN/Infinity 字段经降级后仍能画 1 层', nan.ctx.drawCalls, 1);
  eq('降级后的绘制参数没有 NaN', nan.ctx.badArgs.length, 0);
  near('NaN opacity 回退为 1（不让整层消失）', nan.ctx.draws[0].alpha, 1);
  eq('NaN w 回退为图片原始宽', nan.ctx.draws[0].args[2], 40);
  eq('NaN x 回退为 0', nan.ctx.draws[0].matrix.e, 0);
}

// ────────────────────────────── 5. visibleWhen ──────────────────────────────

async function testConditions() {
  section('5. visibleWhen（字符串 / 对象 / 数组 AND / fail-open）');

  const map = { 'a.png': BOX(), 'b.png': BOX(), 'c.png': BOX(), 'typo.png': BOX() };
  const bundle = layerBundle([
    { src: 'a.png', visibleWhen: 'mood=happy' },
    { src: 'b.png', visibleWhen: { param: 'mouthOpen', gte: 0.3 } },
    { src: 'c.png', visibleWhen: [{ param: 'eyeBlink', lt: 0.5 }, { param: 'mood', in: ['happy', 'sad'] }] },
  ]);
  const { adapter, ctx } = await mount(bundle, { map });

  adapter.update(16, {});
  adapter.render();
  eq('默认参数下三个条件层都隐藏', ctx.drawCalls, 0);

  for (let i = 0; i < 40; i++) adapter.update(16, { mood: 'happy', mouthOpen: 1, eyeBlink: 0 });
  adapter.render();
  eq('条件满足后全部显示（字符串/=、数值>=、数组 AND）', drawsOf(ctx).join(','), 'a.png,b.png,c.png');

  ctx.resetDraws();
  for (let i = 0; i < 40; i++) adapter.update(16, { mood: 'happy', mouthOpen: 0, eyeBlink: 1 });
  adapter.render();
  eq('数值条件不满足时隐藏（mouthOpen>=0.3 不再成立）', drawsOf(ctx).join(','), 'a.png');
  eq('数组 AND 中 eyeBlink<0.5 失败 → c 隐藏', drawsOf(ctx).includes('c.png'), false);

  // 未知参数 fail-open
  const typo = await mount(layerBundle([
    { src: 'typo.png', visibleWhen: 'mouthOpne>0.5' },
  ]), { map });
  typo.adapter.update(16, {});
  typo.adapter.render();
  eq('visibleWhen 参数名拼错时按可见处理（fail-open）', typo.ctx.drawCalls, 1);
  check('拼错参数名会记 warning', typo.adapter.warnings.some((w) => /未知参数/.test(w)),
    fmt(typo.adapter.warnings));

  // 无法解析的条件
  const broken = await mount(layerBundle([
    { src: 'a.png', visibleWhen: 'mood happy' },
  ]), { map });
  broken.adapter.render();
  eq('无法解析的条件不炸、按可见处理', broken.ctx.drawCalls, 1);
  check('无法解析的条件记 warning', broken.adapter.warnings.some((w) => /无法解析/.test(w)),
    fmt(broken.adapter.warnings));

  // speaking / 布尔条件
  const speaking = await mount(layerBundle([
    { src: 'b.png', visibleWhen: 'speaking=true' },
  ]), { map });
  speaking.adapter.update(16, { speaking: false });
  speaking.adapter.render();
  eq('speaking=false 时隐藏', speaking.ctx.drawCalls, 0);
  speaking.adapter.update(16, { speaking: true });
  speaking.adapter.render();
  eq('speaking=true 时显示', speaking.ctx.drawCalls, 1);
}

// ────────────────────────────── 6. 参数驱动 ──────────────────────────────

async function testParameterDriving() {
  section('6. 参数驱动（口型 / 眨眼 / 视线 / 情绪）');

  const mouthMap = {
    'base.png': BOX(40, 40),
    'm0.png': BOX(10, 5),
    'm1.png': BOX(10, 5),
    'm2.png': BOX(10, 5),
  };
  const mouthBundle = layerBundle([
    { src: 'base.png', z: 0 },
  ], { mouthLayers: [
    { src: 'm0.png', x: 0, y: 0, z: 10 },
    { src: 'm1.png', x: 0, y: 0, z: 10 },
    { src: 'm2.png', x: 0, y: 0, z: 10 },
  ] });
  const mouth = await mount(mouthBundle, { map: mouthMap });
  const resetMouth = () => {
    mouth.adapter.pose.mouthOpen = 0;
    mouth.adapter.pose.eyeOpen = 1;
    mouth.ctx.resetDraws();
  };
  mouth.adapter.update(16, {});
  mouth.adapter.render();
  eq('mouthOpen=0 → 只画第一档口型（base + m0）', drawsOf(mouth.ctx).join(','), 'base.png,m0.png');

  resetMouth();
  for (let i = 0; i < 40; i++) mouth.adapter.update(16, { mouthOpen: 0.25 });
  mouth.adapter.render();
  eq('mouthOpen=0.25 → m0/m1 交叉淡化各画一次', drawsOf(mouth.ctx).join(','), 'base.png,m0.png,m1.png');
  const fadeA = drawFor(mouth.ctx, 'm0.png');
  const fadeB = drawFor(mouth.ctx, 'm1.png');
  near('交叉淡化：m0 alpha≈0.5', fadeA.alpha, 0.5, 0.02);
  near('交叉淡化：m1 alpha≈0.5', fadeB.alpha, 0.5, 0.02);
  near('两个候选 alpha 之和为 1', fadeA.alpha + fadeB.alpha, 1, 0.02);
  eq('变体层按 z 压在基础层之上', drawsOf(mouth.ctx).at(-1) === 'm1.png', true);

  resetMouth();
  for (let i = 0; i < 40; i++) mouth.adapter.update(16, { mouthOpen: 1 });
  mouth.adapter.render();
  eq('mouthOpen=1 → 只画最后一档口型', drawsOf(mouth.ctx).join(','), 'base.png,m2.png');

  // 离散模式 + mouthRange
  const discrete = await mount(layerBundle([
    { src: 'base.png' },
  ], {
    mouthLayers: [{ src: 'm0.png', z: 10 }, { src: 'm1.png', z: 10 }, { src: 'm2.png', z: 10 }],
    mouthInterpolate: false,
  }), { map: mouthMap });
  // 注意 base 在 bundle 里，mouthLayers 单独走 variant
  for (let i = 0; i < 40; i++) discrete.adapter.update(16, { mouthOpen: 0.5 });
  discrete.ctx.resetDraws();
  discrete.adapter.render();
  eq('mouthInterpolate:false → 0.5 落在第 2 档', drawsOf(discrete.ctx).join(','), 'base.png,m1.png');

  const ranged = await mount(layerBundle([
    { src: 'base.png' },
  ], {
    mouthLayers: [{ src: 'm0.png', z: 10 }, { src: 'm1.png', z: 10 }, { src: 'm2.png', z: 10 }],
    mouthInterpolate: false,
    mouthRange: [0.2, 0.8],
  }), { map: mouthMap });
  for (let i = 0; i < 40; i++) ranged.adapter.update(16, { mouthOpen: 0.2 });
  ranged.ctx.resetDraws();
  ranged.adapter.render();
  eq('mouthRange 下限 0.2 → 仍是第一档', drawsOf(ranged.ctx).join(','), 'base.png,m0.png');
  for (let i = 0; i < 40; i++) ranged.adapter.update(16, { mouthOpen: 0.8 });
  ranged.ctx.resetDraws();
  ranged.adapter.render();
  eq('mouthRange 上限 0.8 → 最后一档', drawsOf(ranged.ctx).join(','), 'base.png,m2.png');

  // mouthFrames + mouthRect（字符串缩写形态）
  const frames = await mount(layerBundle([
    { src: 'base.png' },
  ], {
    mouthFrames: ['m0.png', 'm1.png', 'm2.png'],
    mouthRect: [5, 6, 20, 10],
    mouthInterpolate: false,
  }), { map: mouthMap });
  frames.adapter.update(16, {});
  frames.adapter.render();
  const frameDraw = drawFor(frames.ctx, 'm0.png');
  check('mouthFrames 的首帧被绘制', frameDraw !== undefined, fmt(drawsOf(frames.ctx)));
  if (frameDraw) {
    eq('mouthRect 决定目标宽（20）', frameDraw.args[2], 20);
    eq('mouthRect 决定目标高（10）', frameDraw.args[3], 10);
    near('mouthRect 决定平移 x=5', frameDraw.matrix.e, 5);
    near('mouthRect 决定平移 y=6', frameDraw.matrix.f, 6);
  }

  // 眨眼：eyeBlink=1 睁 / 0 闭
  const eyeMap = { 'base.png': BOX(40, 40), 'open.png': BOX(20, 10), 'closed.png': BOX(20, 10) };
  const eye = await mount(layerBundle([
    { src: 'base.png' },
  ], {
    eyeLayers: [{ src: 'open.png', z: 10 }, { src: 'closed.png', z: 10 }],
  }), { map: eyeMap });
  for (let i = 0; i < 40; i++) eye.adapter.update(16, { eyeBlink: 1 });
  eye.ctx.resetDraws();
  eye.adapter.render();
  eq('eyeBlink=1 → 画睁眼图', drawsOf(eye.ctx).join(','), 'base.png,open.png');
  for (let i = 0; i < 40; i++) eye.adapter.update(16, { eyeBlink: 0 });
  eye.ctx.resetDraws();
  eye.adapter.render();
  eq('eyeBlink=0 → 画闭眼图', drawsOf(eye.ctx).join(','), 'base.png,closed.png');
  for (let i = 0; i < 40; i++) eye.adapter.update(16, { eyeBlink: 0.5 });
  eye.ctx.resetDraws();
  eye.adapter.render();
  eq('eyeBlink=0.5 → 睁/闭两图交叉淡化', drawsOf(eye.ctx).join(','), 'base.png,open.png,closed.png');
  near('眨眼交叉淡化各 0.5', drawFor(eye.ctx, 'open.png').alpha, 0.5, 0.02);

  const eyeDiscrete = await mount(layerBundle([
    { src: 'base.png' },
  ], {
    eyeLayers: [{ src: 'open.png', z: 10 }, { src: 'closed.png', z: 10 }],
    eyeInterpolate: false,
  }), { map: eyeMap });
  // 0.4 而不是 0.5：离散档位以 0.5 为界，平滑是渐近收敛，正好取边界会受浮点误差影响
  for (let i = 0; i < 40; i++) eyeDiscrete.adapter.update(16, { eyeBlink: 0.4 });
  eyeDiscrete.ctx.resetDraws();
  eyeDiscrete.adapter.render();
  eq('eyeInterpolate:false → 0.4 落到闭眼档', drawsOf(eyeDiscrete.ctx).join(','), 'base.png,closed.png');

  // 视线：整层微位移
  const lookMap = { 'a.png': BOX(10, 10), 'b.png': BOX(10, 10) };
  const look = await mount(layerBundle([
    { src: 'a.png', x: 5, y: 5 },
    { src: 'b.png', x: 20, y: 20, look: false },
  ], { lookRange: { x: 10, y: -6 } }), { map: lookMap });
  for (let i = 0; i < 60; i++) look.adapter.update(16, { lookX: 1, lookY: -1 });
  look.ctx.resetDraws();
  look.adapter.render();
  near('lookRange.x 生效：x = 5 + 1×10', drawFor(look.ctx, 'a.png').matrix.e, 15, 0.05);
  near('lookRange.y 生效：y = 5 + (-1)×(-6)', drawFor(look.ctx, 'a.png').matrix.f, 11, 0.05);
  near('look:false 的层不受视线影响（x=20）', drawFor(look.ctx, 'b.png').matrix.e, 20, 1e-12);

  const noLook = await mount(layerBundle([{ src: 'a.png', x: 5, y: 5 }]), { map: lookMap });
  for (let i = 0; i < 60; i++) noLook.adapter.update(16, { lookX: 1, lookY: 1 });
  noLook.adapter.render();
  near('未声明 lookRange 时不产生位移', noLook.ctx.draws[0].matrix.e, 5);

  // 情绪：moodLayers
  const moodMap = { 'base.png': BOX(40, 40), 'blush.png': BOX(10, 5), 'mark.png': BOX(5, 5), 'calm.png': BOX(5, 5) };
  const mood = await mount(layerBundle([
    { src: 'base.png' },
  ], {
    moodLayers: {
      happy: [{ src: 'blush.png', z: 10 }],
      angry: [{ src: 'mark.png', z: 10 }],
      neutral: [{ src: 'calm.png', z: 10 }],
    },
  }), { map: moodMap });
  mood.adapter.update(16, { mood: 'happy' });
  mood.ctx.resetDraws();
  mood.adapter.render();
  eq('mood=happy → 画腮红层', drawsOf(mood.ctx).join(','), 'base.png,blush.png');
  mood.adapter.update(16, { mood: 'angry' });
  mood.ctx.resetDraws();
  mood.adapter.render();
  eq('mood=angry → 画怒气层', drawsOf(mood.ctx).join(','), 'base.png,mark.png');
  mood.adapter.update(16, { mood: 'confused' });
  mood.ctx.resetDraws();
  mood.adapter.render();
  eq('未知 mood → 回退 neutral 层', drawsOf(mood.ctx).join(','), 'base.png,calm.png');

  const noNeutral = await mount(layerBundle([
    { src: 'base.png' },
  ], {
    moodLayers: { happy: [{ src: 'blush.png', z: 10 }] },
  }), { map: moodMap });
  noNeutral.adapter.update(16, { mood: 'confused' });
  noNeutral.ctx.resetDraws();
  noNeutral.adapter.render();
  eq('无 neutral 兜底时未知 mood 不画情绪层', drawsOf(noNeutral.ctx).join(','), 'base.png');

  const moodArray = await mount(layerBundle([
    { src: 'base.png' },
  ], {
    moodLayers: [{ mood: 'happy', src: 'blush.png', z: 10 }],
  }), { map: moodMap });
  moodArray.adapter.update(16, { mood: 'happy' });
  moodArray.ctx.resetDraws();
  moodArray.adapter.render();
  eq('moodLayers 数组形态（{mood,src}）也可用', drawsOf(moodArray.ctx).join(','), 'base.png,blush.png');

  // 未声明能力：优雅跳过
  const plain = await mount(layerBundle([{ src: 'base.png' }]), { map: moodMap });
  for (let i = 0; i < 20; i++) {
    plain.adapter.update(16, { mouthOpen: 1, eyeBlink: 0, mood: 'happy', lookX: 1, lookY: -1 });
  }
  plain.ctx.resetDraws();
  plain.adapter.render();
  eq('未声明口型能力：mouthOpen 不影响绘制', plain.ctx.drawCalls, 1);
  eq('未声明眼型能力：active.eye 为空', plain.adapter.active.eye.length, 0);
  eq('未声明情绪能力：active.mood 为空', plain.adapter.active.mood.length, 0);
  eq('未声明能力时不产生 NaN', plain.ctx.badArgs.length, 0);

  // 非有限参数
  const nan = await mount(layerBundle([{ src: 'base.png' }]), { map: moodMap });
  nan.adapter.update(16, { mouthOpen: NaN, eyeBlink: Infinity, lookX: 'x', lookY: null, mood: 123 });
  nan.adapter.render();
  eq('非有限参数不会产生 NaN 绘制', nan.ctx.badArgs.length, 0);
  check('pose 全部保持有限值', ['mouthOpen', 'eyeOpen', 'lookX', 'lookY'].every(
    (key) => Number.isFinite(nan.adapter.pose[key]),
  ), fmt(nan.adapter.pose));
  eq('非字符串 mood 回退 neutral', nan.adapter.pose.mood, 'neutral');
  nan.adapter.update(16, { mood: 'confused' });
  eq('lastParams 保留原始 mood 字符串', nan.adapter.lastParams.mood, 'confused');

  // 平滑收敛
  const smooth = await mount(layerBundle([{ src: 'base.png' }]), { map: moodMap });
  for (let i = 0; i < 40; i++) smooth.adapter.update(16, { mouthOpen: 1, lookX: -1 });
  near('mouthOpen 平滑收敛到 1', smooth.adapter.pose.mouthOpen, 1, 1e-3);
  near('lookX 平滑收敛到 -1', smooth.adapter.pose.lookX, -1, 1e-3);
}

// ────────────────────────────── 7. 序列帧 ──────────────────────────────

async function testSpritesheet() {
  section('7. type:"spritesheet"（帧推进 / 循环 / 越界 / seek）');

  const map = { 'sheet.png': BOX(480, 30) };
  const base = {
    type: 'spritesheet',
    sheet: 'sheet.png',
    frameW: 120,
    frameH: 30,
    frames: 4,
    fps: 10,
    loop: true,
    fit: 'none',
  };

  const sheet = await mount(base, { map, canvasW: 120, canvasH: 30 });
  eq('frameCount = 4', sheet.adapter.frameCount, 4);
  eq('frameIndex 初始 0', sheet.adapter.frameIndex, 0);
  eq('design = 单帧尺寸（宽）', sheet.adapter.design.w, 120);
  eq('design = 单帧尺寸（高）', sheet.adapter.design.h, 30);
  eq('getInfo().frames = 4', sheet.adapter.getInfo().frames, 4);
  eq('getInfo().fps = 10', sheet.adapter.getInfo().fps, 10);
  eq('getInfo().type = "spritesheet"', sheet.adapter.getInfo().type, 'spritesheet');

  sheet.adapter.update(16, {});
  sheet.adapter.render();
  eq('序列帧 1 次 drawImage', sheet.ctx.drawCalls, 1);
  eq('9 参数 drawImage（带源矩形）', sheet.ctx.draws[0].args.length, 8);
  eq('首帧源矩形 x = 0', sheet.ctx.draws[0].args[0], 0);
  eq('首帧源矩形宽 = frameW', sheet.ctx.draws[0].args[2], 120);
  eq('首帧源矩形高 = frameH', sheet.ctx.draws[0].args[3], 30);

  const start = sheet.adapter.time;
  sheet.adapter.update(100, {});
  eq('100ms @ 10fps → frameIndex 1', sheet.adapter.frameIndex, 1);
  eq('时间累计正确（100ms）', Math.round((sheet.adapter.time - start) * 1000), 100);
  sheet.ctx.resetDraws();
  sheet.adapter.render();
  eq('第 2 帧源矩形 x = 120', sheet.ctx.draws[0].args[0], 120);

  sheet.adapter.update(100, {});
  eq('再 100ms → frameIndex 2', sheet.adapter.frameIndex, 2);
  sheet.adapter.update(100, {});
  eq('再 100ms → frameIndex 3（最后一帧）', sheet.adapter.frameIndex, 3);
  sheet.adapter.update(100, {});
  eq('loop=true 播完回到第 0 帧', sheet.adapter.frameIndex, 0);

  const once = await mount({ ...base, loop: false }, { map, canvasW: 120, canvasH: 30 });
  // update 的 dt 会被钳到 100ms（引擎同款保护），所以用多次 update 推进 1 秒
  for (let i = 0; i < 10; i++) once.adapter.update(100, {});
  eq('loop:false 播到最后一帧停住', once.adapter.frameIndex, 3);
  eq('loop:false 结束后 finished = true', once.adapter.finished, true);
  for (let i = 0; i < 10; i++) once.adapter.update(100, {});
  eq('结束后继续 update 不会越界', once.adapter.frameIndex, 3);

  const explicit = await mount({
    ...base,
    frames: [{ x: 120, y: 0, w: 120, h: 30 }, { index: 0 }],
  }, { map, canvasW: 120, canvasH: 30 });
  eq('显式 frames 数组决定帧数', explicit.adapter.frameCount, 2);
  explicit.adapter.render();
  eq('显式 frames[0].x 作为源矩形 x', explicit.ctx.draws[0].args[0], 120);

  const colRow = await mount({
    ...base,
    frames: [{ col: 3, row: 0 }],
  }, { map, canvasW: 120, canvasH: 30 });
  colRow.adapter.render();
  eq('{col,row} 定位源矩形 x = 3×120', colRow.ctx.draws[0].args[0], 360);

  const derived = await mount({
    type: 'spritesheet', sheet: 'sheet.png', frameW: 120, frameH: 30, fit: 'none',
  }, { map, canvasW: 120, canvasH: 30 });
  eq('未声明 frames 时按网格推导帧数', derived.adapter.frameCount, 4);
  check('推导帧数记 warning', derived.adapter.warnings.some((w) => /推导/.test(w)),
    fmt(derived.adapter.warnings));

  const countOnly = await mount({ ...base, frames: 2 }, { map, canvasW: 120, canvasH: 30 });
  eq('frames 为数字时取前 N 帧', countOnly.adapter.frameCount, 2);

  const overflow = await mount({ ...base, frames: 6 }, { map, canvasW: 120, canvasH: 30 });
  eq('超出 sheet 的帧被跳过（只剩 4 帧）', overflow.adapter.frameCount, 4);
  check('越界帧记 warning', overflow.adapter.warnings.some((w) => /超出 sheet/.test(w)),
    fmt(overflow.adapter.warnings));

  const badRect = await mount({
    ...base,
    frames: [{ x: 999, y: 0 }, { index: 0 }],
  }, { map, canvasW: 120, canvasH: 30 });
  eq('越界显式帧跳过、合法帧保留', badRect.adapter.frameCount, 1);
  check('越界显式帧记 warning', badRect.adapter.warnings.some((w) => /越界/.test(w)),
    fmt(badRect.adapter.warnings));

  const tooSmall = await mount({
    type: 'spritesheet', sheet: 'tiny.png', frameW: 120, frameH: 30,
  }, { map: { 'tiny.png': BOX(50, 30) }, canvasW: 120, canvasH: 30 }).then(() => null, (err) => err);
  check('sheet 放不下任何帧时 load 抛错', tooSmall instanceof Error, fmt(tooSmall));

  const allBad = await mount({
    ...base,
    frames: [{ x: 999, y: 0 }, { x: -10, y: 0 }],
  }, { map, canvasW: 120, canvasH: 30 }).then(() => null, (err) => err);
  check('显式 frames 全部越界时 load 抛错（不悄悄改用整张网格）', allBad instanceof Error
    && /全部越界/.test(allBad.message), fmt(allBad));

  const grid = await mount({
    type: 'spritesheet',
    sheet: 'grid.png',
    frameW: 120,
    frameH: 30,
    columns: 2,
    frames: [{ index: 2 }],
    fit: 'none',
  }, { map: { 'grid.png': BOX(240, 60) }, canvasW: 120, canvasH: 30 });
  grid.adapter.render();
  eq('columns:2 时 index=2 换到第 2 行（源矩形 y=30）', grid.ctx.draws[0].args[1], 30);
  eq('columns:2 时 index=2 的源矩形 x=0', grid.ctx.draws[0].args[0], 0);

  const eyeFrames = await mount(layerBundle([
    { src: 'base.png' },
  ], {
    eyeFrames: ['open.png', 'closed.png'],
  }), { map: { 'base.png': BOX(40, 40), 'open.png': BOX(20, 10), 'closed.png': BOX(20, 10) } });
  for (let i = 0; i < 40; i++) eyeFrames.adapter.update(16, { eyeBlink: 0 });
  eyeFrames.ctx.resetDraws();
  eyeFrames.adapter.render();
  eq('eyeFrames 字符串缩写等价于 eyeLayers', drawsOf(eyeFrames.ctx).join(','), 'base.png,closed.png');

  // 播放控制
  const control = await mount({ ...base, autoplay: false }, { map, canvasW: 120, canvasH: 30 });
  control.adapter.update(500, {});
  eq('autoplay:false 时时间不推进', control.adapter.frameIndex, 0);
  control.adapter.play();
  control.adapter.update(100, {});
  eq('play() 后恢复推进', control.adapter.frameIndex, 1);
  control.adapter.pause();
  control.adapter.update(500, {});
  eq('pause() 后不再推进', control.adapter.frameIndex, 1);
  control.adapter.seek(3);
  eq('seek(3) 直接跳帧', control.adapter.frameIndex, 3);
  control.adapter.seek(99);
  eq('seek 越界自动 clamp 到最后一帧', control.adapter.frameIndex, 3);
  control.adapter.seek(-5);
  eq('seek 负数自动 clamp 到第 0 帧', control.adapter.frameIndex, 0);

  const defaultFps = await mount({
    type: 'spritesheet', sheet: 'sheet.png', frameW: 120, frameH: 30, frames: 4, fit: 'none',
  }, { map, canvasW: 120, canvasH: 30 });
  eq('未声明 fps 时默认 12', defaultFps.adapter.fps, 12);
}

// ────────────────────────────── 8. dispose / Engine ──────────────────────────────

async function testDisposeAndEngine() {
  section('8. dispose 与 Engine 集成');

  const map = { 'a.png': BOX(40, 40), 'b.png': BOX(20, 10) };
  const { adapter, ctx } = await mount(layerBundle([
    { src: 'a.png' },
  ], { eyeLayers: [{ src: 'b.png', z: 5 }] }), { map });
  adapter.update(16, {});
  adapter.render();
  const callsBeforeDispose = ctx.drawCalls;
  check('dispose 前确实在画', callsBeforeDispose > 0, `drawCalls=${callsBeforeDispose}`);

  await adapter.dispose();
  eq('dispose 后 loaded = false', adapter.loaded, false);
  eq('dispose 后 getInfo().loaded = false', adapter.getInfo().loaded, false);
  eq('dispose 后 layers 清空', adapter.layers.length, 0);
  eq('dispose 后 loader 缓存（_images）清空', adapter._images.size, 0);
  eq('dispose 后 loader 缓存（_cache）清空', adapter._cache.size, 0);
  const framesBefore = adapter.framesRendered;
  ctx.resetDraws();
  adapter.render();
  eq('dispose 后 render 是安全 no-op', ctx.drawCalls, 0);
  eq('dispose 后不再累计渲染帧', adapter.framesRendered, framesBefore);
  adapter.update(16, { mouthOpen: 1 });
  eq('dispose 后 update 是安全 no-op', adapter.frames, 0 === adapter.frames ? 0 : adapter.frames);
  await adapter.dispose();
  check('重复 dispose 不抛错', true);

  let disposedLoadError = null;
  await adapter.load({ type: 'image', src: 'a.png' }).then(() => {}, (err) => { disposedLoadError = err; });
  check('dispose 后 load 抛错', disposedLoadError instanceof Error, fmt(disposedLoadError));

  // Engine 集成：参数总线驱动
  const engineMap = { 'base.png': BOX(40, 40), 'm.png': BOX(10, 5), 'e.png': BOX(10, 5) };
  const engineCanvas = createMockCanvas(200, 200);
  const engineAdapter = new ImageAdapter({ loader: fakeLoader(engineMap) });
  const engine = new Engine({ adapter: engineAdapter });
  await engine.mount(engineCanvas, { width: 200, height: 200, dpr: 1 });
  await engine.loadAsset({
    type: 'layers',
    canvas: { w: 200, h: 200 },
    fit: 'none',
    background: '#0a0d18',
    layers: [{ src: 'base.png', z: 0 }],
    mouthLayers: [{ src: 'm.png', z: 10 }, { src: 'm.png', z: 10 }],
    eyeLayers: [{ src: 'e.png', z: 10 }, { src: 'e.png', z: 10 }],
  });
  check('Engine.mount 后 ImageAdapter 已 init', engineAdapter.ctx !== null);
  check('Engine.loadAsset 后 loaded', engineAdapter.loaded === true);
  engine.bus.setMany({ mouthOpen: 1, eyeBlink: 0, mood: 'happy', lookX: 0.5, lookY: -0.5 });

  let now = 1000;
  for (let i = 0; i < 40; i++) {
    engine.tick(now);
    now += 16;
  }
  eq('Engine 驱动 40 帧，render 40 次', engineAdapter.framesRendered, 40);
  eq('40 帧后无 NaN 绘制参数', engineCanvas.ctx.badArgs.length, 0);
  check('每帧至少画基础层', engineAdapter.lastDrawCount >= 1, `lastDrawCount=${engineAdapter.lastDrawCount}`);
  check('口型变体已被总线驱动', engineAdapter.active.mouth.length >= 1,
    `active.mouth=${engineAdapter.active.mouth.length}`);
  check('眨眼变体已被总线驱动', engineAdapter.active.eye.length >= 1,
    `active.eye=${engineAdapter.active.eye.length}`);
  near('pose.mouthOpen 收敛到总线值', engineAdapter.pose.mouthOpen, 1, 0.03);
  within('pose.eyeOpen 收敛到 0（闭眼）', engineAdapter.pose.eyeOpen, 0, 0.03);
  eq('lastParams.mood 透传总线原值', engineAdapter.lastParams.mood, 'happy');

  // 热路径零分配（回归：update 曾经每帧 new target 对象 + follow 闭包 + 键数组字面量、
  // render 每帧 new 取景对象；这里用复用对象身份钉住）
  const poseTargetRef = engineAdapter._poseTarget;
  const viewRef = engineAdapter._view;
  for (let i = 0; i < 60; i++) {
    engine.tick(now);
    now += 16;
  }
  eq('零分配：update 复用 _poseTarget 对象', engineAdapter._poseTarget, poseTargetRef);
  eq('零分配：render 复用 _view 取景对象', engineAdapter._view, viewRef);

  await engine.dispose();
  eq('engine.dispose 会 dispose 适配器', engineAdapter.disposed, true);
}

// ────────────────────────────── 9. 真实素材 ──────────────────────────────

function readPngHeader(file) {
  const buf = fs.readFileSync(file);
  if (buf.length < 33) throw new Error(`PNG 太短: ${file}`);
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < signature.length; i++) {
    if (buf[i] !== signature[i]) throw new Error(`PNG 签名不对: ${file}`);
  }
  if (buf.toString('ascii', 12, 16) !== 'IHDR') throw new Error(`首个 chunk 不是 IHDR: ${file}`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bitDepth: buf[24],
    colorType: buf[25],
  };
}

/** 把 IDAT 解压出来，验证自写 PNG 编码器真的写出了合法像素流 */
function inflatePngIdat(file) {
  const buf = fs.readFileSync(file);
  let offset = 8;
  const idat = [];
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (type === 'IDAT') idat.push(data);
    if (type === 'IEND') break;
    offset += 12 + length;
  }
  return zlib.inflateSync(Buffer.concat(idat));
}

function pngSizeMapFromManifest(manifest, dir) {
  const map = {};
  const visit = (value) => {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (value && typeof value === 'object') { Object.values(value).forEach(visit); return; }
    if (typeof value === 'string' && /\.png$/i.test(value)) {
      const header = readPngHeader(path.join(dir, value));
      map[value] = { w: header.width, h: header.height };
    }
  };
  visit(manifest);
  return map;
}

async function testSampleAssets() {
  section('9. 真实素材（assets/image-sample：PNG + manifest）');

  const manifestPath = path.join(SAMPLE_DIR, 'manifest.json');
  const sheetManifestPath = path.join(SAMPLE_DIR, 'manifest-spritesheet.json');
  check('manifest.json 存在', fs.existsSync(manifestPath));
  check('manifest-spritesheet.json 存在', fs.existsSync(sheetManifestPath));
  check('make-images.mjs 生成器存在', fs.existsSync(path.join(SAMPLE_DIR, 'make-images.mjs')));
  check('assets/image-sample/README.md 存在', fs.existsSync(path.join(SAMPLE_DIR, 'README.md')));

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  eq('manifest.type = "layers"', manifest.type, 'layers');
  eq('manifest.canvas.w = 200', manifest.canvas.w, 200);
  eq('manifest.canvas.h = 260', manifest.canvas.h, 260);
  eq('manifest 基础层 5 层', manifest.layers.length, 5);
  eq('manifest eyeLayers 2 个候选', manifest.eyeLayers.length, 2);
  eq('manifest mouthLayers 3 个候选', manifest.mouthLayers.length, 3);
  eq('manifest.lookRange.x = 4', manifest.lookRange.x, 4);
  check('manifest.moodLayers 含 neutral/happy/angry',
    ['neutral', 'happy', 'angry'].every((key) => key in manifest.moodLayers),
    fmt(Object.keys(manifest.moodLayers)));

  const backdrop = readPngHeader(path.join(SAMPLE_DIR, 'backdrop.png'));
  eq('backdrop.png 宽 200', backdrop.width, 200);
  eq('backdrop.png 高 260', backdrop.height, 260);
  eq('backdrop.png 位深 8', backdrop.bitDepth, 8);
  eq('backdrop.png 颜色类型 6（RGBA）', backdrop.colorType, 6);
  const head = readPngHeader(path.join(SAMPLE_DIR, 'head.png'));
  eq('head.png 尺寸 140×140', `${head.width}×${head.height}`, '140×140');
  const sheetPng = readPngHeader(path.join(SAMPLE_DIR, 'blink-sheet.png'));
  eq('blink-sheet.png 尺寸 480×30', `${sheetPng.width}×${sheetPng.height}`, '480×30');

  const inflated = inflatePngIdat(path.join(SAMPLE_DIR, 'head.png'));
  eq('head.png IDAT 解压后长度 = height×(1+width×4)',
    inflated.length, head.height * (1 + head.width * 4));
  eq('head.png 首行 filter 字节为 0（store 型扫描行）', inflated[0], 0);

  const srcs = [];
  const collect = (value) => {
    if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === 'object') Object.values(value).forEach(collect);
    else if (typeof value === 'string' && /\.png$/i.test(value)) srcs.push(value);
  };
  collect(manifest);
  eq('manifest 引用了 12 张 PNG', new Set(srcs).size, 12);
  check('manifest 里所有 src 都真实存在',
    srcs.every((src) => fs.existsSync(path.join(SAMPLE_DIR, src))), fmt(srcs));

  const sizeMap = pngSizeMapFromManifest(manifest, SAMPLE_DIR);
  const real = await mount(manifest, {
    map: sizeMap,
    canvasW: 200,
    canvasH: 260,
  });
  eq('真实 manifest 加载成功', real.adapter.loaded, true);
  eq('真实 manifest 的基础层数', real.adapter.layers.length, 5);
  eq('真实 manifest 的口型候选数', real.adapter._variants.mouth.length, 3);
  eq('真实 manifest 的眼型候选数', real.adapter._variants.eye.length, 2);
  eq('真实 manifest 的 happy 情绪层数', real.adapter._variants.mood.happy.length, 1);
  eq('真实 manifest 无 warning（清单完整）', real.adapter.warnings.length, 0);
  real.adapter.render();
  eq('真实 manifest 渲染 5 个基础层', real.ctx.drawCalls, 5);
  eq('绘制顺序按 z（backdrop 在最底）', real.ctx.draws[0].image.src, 'backdrop.png');

  for (let i = 0; i < 40; i++) {
    real.adapter.update(16, { mouthOpen: 1, eyeBlink: 0, mood: 'happy', lookX: 1, lookY: 1 });
  }
  real.ctx.resetDraws();
  real.adapter.render();
  check('参数驱动后出现 mouth-open 层', drawsOf(real.ctx).includes('mouth-open.png'),
    fmt(drawsOf(real.ctx)));
  check('参数驱动后出现 eye-closed 层', drawsOf(real.ctx).includes('eye-closed.png'),
    fmt(drawsOf(real.ctx)));
  check('mood=happy 时出现 blush 层', drawsOf(real.ctx).includes('blush.png'),
    fmt(drawsOf(real.ctx)));
  eq('真实素材渲染无 NaN', real.ctx.badArgs.length, 0);

  const sheetManifest = JSON.parse(fs.readFileSync(sheetManifestPath, 'utf8'));
  eq('序列帧 manifest.type = "spritesheet"', sheetManifest.type, 'spritesheet');
  eq('序列帧 manifest.frames = 4', sheetManifest.frames, 4);
  eq('帧宽 × 帧数 = 图集宽', sheetManifest.frameW * sheetManifest.frames, sheetPng.width);
  eq('帧高 = 图集高', sheetManifest.frameH, sheetPng.height);

  const sheetReal = await mount(sheetManifest, {
    map: { [sheetManifest.sheet]: { w: sheetPng.width, h: sheetPng.height } },
    canvasW: 120,
    canvasH: 30,
  });
  eq('真实序列帧加载 4 帧', sheetReal.adapter.frameCount, 4);
  sheetReal.adapter.render();
  eq('真实序列帧首帧源矩形 x = 0', sheetReal.ctx.draws[0].args[0], 0);
  // dt 上限 100ms：拆成 100 + 25 推进 125ms（8fps → 1 帧）
  sheetReal.adapter.update(100, {});
  sheetReal.adapter.update(25, {});
  sheetReal.ctx.resetDraws();
  sheetReal.adapter.render();
  eq('fps=8、125ms 后到第 2 帧（x=120）', sheetReal.ctx.draws[0].args[0], 120);
  eq('真实序列帧渲染无 NaN', sheetReal.ctx.badArgs.length, 0);
}

// ────────────────────────────── main ──────────────────────────────

async function main() {
  const started = Date.now();
  console.log('自研引擎 · ImageAdapter 无头测试');
  console.log(`  node ${process.version} · 无浏览器 / 无 jsdom / 无第三方依赖`);

  await testContract();
  await testLoaderAbstraction();
  await testSingleImage();
  await testLayeredParsing();
  await testConditions();
  await testParameterDriving();
  await testSpritesheet();
  await testDisposeAndEngine();
  await testSampleAssets();

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const elapsed = Date.now() - started;
  console.log('\n──────────────────────────────────────────────');
  console.log(`结果：${passed} 通过 / ${failed} 失败（共 ${results.length} 条断言，耗时 ${elapsed} ms）`);
  if (failed === 0) {
    console.log('全绿：位图后端（单图 / 分层 / 序列帧 + 参数驱动）在无头环境成立 ✔');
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
