#!/usr/bin/env node
/**
 * 自研引擎 · 无头冒烟测试（node，零依赖、无 jsdom、无浏览器）
 *
 * 跑法：
 *   cd engine
 *   node test/headless.mjs
 *
 * 覆盖三块：
 *   1) ParameterBus —— clamp / 未知参数 / 订阅 / snapshot 复用
 *   2) Engine      —— 手动 tick 120 帧 / 时钟跳变钳制 / time 单调 / 自动眨眼 / start-stop
 *   3) StaticAdapter —— mock canvas 下的构造、init、load、100 帧绘制、参数驱动、mood、resize、dispose
 *
 * 所有断言逐条打印；任何一条失败，进程 exit code = 1。
 */
import { ParameterBus } from '../src/core/parameter-bus.js';
import { Engine } from '../src/core/engine.js';
import { CAP } from '../src/core/adapter.js';
import { StaticAdapter, MOOD_STYLE } from '../src/adapters/static.js';

// ────────────────────────────── 极简 mock canvas ──────────────────────────────

const NUMERIC_METHODS = [
  'setTransform', 'translate', 'rotate', 'scale', 'clearRect', 'fillRect',
  'moveTo', 'lineTo', 'quadraticCurveTo', 'bezierCurveTo', 'arc', 'ellipse',
];
const ANY_METHODS = [
  'save', 'restore', 'beginPath', 'closePath', 'fill', 'stroke', 'clip',
];

/**
 * 记录型 2D context：不引 jsdom，也不做像素光栅化，只验证
 *   - 适配器确实在画（调用计数）
 *   - 参数没有 NaN / Infinity（坐标全部有限）
 *   - dpr 变换确实生效
 */
function createMockContext() {
  const ctx = { globalAlpha: 1, lineWidth: 1 };
  const methodCalls = Object.create(null);
  const firstArgs = Object.create(null);
  const lastArgs = Object.create(null);
  const badArgs = [];
  let drawCalls = 0;

  const record = (name, args) => {
    drawCalls++;
    methodCalls[name] = (methodCalls[name] || 0) + 1;
    if (!(name in firstArgs)) firstArgs[name] = args;
    lastArgs[name] = args;
    if (NUMERIC_METHODS.includes(name)) {
      for (const arg of args) {
        if (typeof arg !== 'number' || !Number.isFinite(arg)) {
          badArgs.push({ method: name, args: args.slice() });
          break;
        }
      }
    }
  };

  for (const name of [...NUMERIC_METHODS, ...ANY_METHODS]) {
    ctx[name] = (...args) => record(name, args);
  }

  // 渐变工厂也走记录（Adapter 内部对不支持的环境有兜底）
  for (const name of ['createLinearGradient', 'createRadialGradient']) {
    ctx[name] = (...args) => {
      record(name, args);
      return { addColorStop() {} };
    };
  }

  Object.defineProperties(ctx, {
    drawCalls: { get: () => drawCalls },
    methodCalls: { get: () => methodCalls },
    firstArgs: { get: () => firstArgs },
    lastArgs: { get: () => lastArgs },
    badArgs: { get: () => badArgs },
  });

  return ctx;
}

function createMockCanvas(width = 400, height = 500) {
  const ctx = createMockContext();
  const canvas = {
    width,
    height,
    ctx,
    getContext(type) {
      return type === '2d' ? ctx : null;
    },
  };
  return canvas;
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

// ────────────────────────────── 测试替身 ──────────────────────────────

class RecordingAdapter {
  constructor() {
    this.initCalls = 0;
    this.initArgs = null;
    this.loadArgs = null;
    this.loaded = false;
    this.updates = 0;
    this.renders = 0;
    this.dtList = [];
    this.paramsList = [];
    this.disposed = false;
  }

  async init(ctx) {
    this.initCalls++;
    this.initArgs = { ...ctx };
  }

  async load(bundle) {
    this.loadArgs = bundle;
    this.loaded = true;
  }

  update(dt, params) {
    this.updates++;
    this.dtList.push(dt);
    this.paramsList.push({ ...params });
  }

  render() {
    this.renders++;
  }

  resize(width, height, dpr) {
    this.resizeArgs = { width, height, dpr };
  }

  async dispose() {
    this.disposed = true;
    this.loaded = false;
  }

  getInfo() {
    return { name: 'recording', loaded: this.loaded, caps: 0 };
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ────────────────────────────── 1. ParameterBus ──────────────────────────────

function testParameterBus() {
  section('1. ParameterBus（参数总线 = 唯一真源）');
  const bus = new ParameterBus();

  eq('默认 mouthOpen = 0', bus.get('mouthOpen'), 0);
  eq('默认 eyeBlink = 1（睁眼程度）', bus.get('eyeBlink'), 1);
  eq('默认 lookX = 0', bus.get('lookX'), 0);
  eq('默认 mood = "neutral"', bus.get('mood'), 'neutral');
  eq('默认 speaking = false', bus.get('speaking'), false);

  bus.set('mouthOpen', 5);
  eq('超上限 clamp：mouthOpen 5 → 1', bus.get('mouthOpen'), 1);
  bus.set('lookX', 9);
  eq('超上限 clamp：lookX 9 → 1', bus.get('lookX'), 1);
  bus.set('mouthOpen', -2);
  eq('超下限 clamp：mouthOpen -2 → 0', bus.get('mouthOpen'), 0);
  bus.set('lookY', -9);
  eq('超下限 clamp：lookY -9 → -1', bus.get('lookY'), -1);
  bus.set('eyeBlink', 1.7);
  eq('超上限 clamp：eyeBlink 1.7 → 1', bus.get('eyeBlink'), 1);
  bus.set('mouthOpen', Number.NaN);
  eq('NaN 归零（clamp 分支）', bus.get('mouthOpen'), 0);
  bus.set('mouthOpen', '0.5');
  eq('非 number 归零（不污染数值参数）', bus.get('mouthOpen'), 0);

  const unknownBefore = bus.unknownCount;
  const unknownReturn = bus.set('mouthOpne', 1);
  eq('未知参数 set 返回 false', unknownReturn, false);
  eq('未知参数计数 +1', bus.unknownCount, unknownBefore + 1);
  eq('lastUnknown 记下拼错的名字', bus.lastUnknown, 'mouthOpne');
  check('未知参数不会写进 values', bus.get('mouthOpne') === undefined, `实际 ${fmt(bus.get('mouthOpne'))}`);

  // 2026-12-15 审查：PARAM_SCHEMA 是普通对象，`this.schema[name]` 会命中原型链上的
  // constructor/__proto__/toString/hasOwnProperty —— 这些不是参数，却会被 set() 接受。
  for (const protoKey of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    const before = bus.unknownCount;
    eq(`原型键 ${protoKey} 不是已知参数：set 返回 false`, bus.set(protoKey, 0.5), false);
    eq(`原型键 ${protoKey}：unknownCount +1`, bus.unknownCount, before + 1);
    eq(`原型键 ${protoKey}：lastUnknown 记录`, bus.lastUnknown, protoKey);
    check(`原型键 ${protoKey}：不写入 values`,
      !Object.prototype.hasOwnProperty.call(bus.values, protoKey));
  }

  const received = [];
  let receivedName = '';
  const unsubscribe = bus.on('mouthOpen', (value, name) => {
    received.push(value);
    receivedName = name;
  });
  bus.set('mouthOpen', 0.42);
  eq('订阅收到 clamp 后的值', received.at(-1), 0.42);
  eq('订阅回调拿到参数名', receivedName, 'mouthOpen');
  unsubscribe();
  const countAfterUnsub = received.length;
  bus.set('mouthOpen', 0.8);
  eq('取消订阅后不再触发', received.length, countAfterUnsub);

  let secondFired = false;
  const offBad = bus.on('mouthOpen', () => { throw new Error('订阅者故意抛错'); });
  const offGood = bus.on('mouthOpen', () => { secondFired = true; });
  const setReturn = bus.set('mouthOpen', 0.33);
  check('订阅者抛异常不影响 set 返回 true', setReturn === true, `实际 ${fmt(setReturn)}`);
  check('一个订阅者抛异常不影响其它订阅者', secondFired, '第二个订阅者没有被调用');
  offBad();
  offGood();

  const snapA = bus.snapshot();
  const snapB = bus.snapshot();
  check('snapshot 复用同一个对象（避免每帧 GC）', snapA === snapB, '两次 snapshot 不是同一引用');
  eq('snapshot 内容正确', snapA.mouthOpen, 0.33);
  bus.set('mouthOpen', 0.66);
  eq('复用缓冲的 snapshot 内容仍会更新', bus.snapshot().mouthOpen, 0.66);

  const bus2 = new ParameterBus();
  bus2.setMany({ mouthOpen: 0.5, mood: 'happy', speaking: true });
  eq('setMany 批量写入 mouthOpen', bus2.get('mouthOpen'), 0.5);
  eq('setMany 批量写入 mood', bus2.get('mood'), 'happy');
  eq('setMany 批量写入 speaking', bus2.get('speaking'), true);
  bus2.reset();
  eq('reset 恢复 eyeBlink 默认值 1', bus2.get('eyeBlink'), 1);
  eq('reset 恢复 mood 默认值 neutral', bus2.get('mood'), 'neutral');
}

// ────────────────────────────── 2. Engine ──────────────────────────────

async function testEngine() {
  section('2. Engine（node 里手动 tick，无 requestAnimationFrame）');

  let missingAdapterThrew = false;
  try {
    new Engine({});
  } catch {
    missingAdapterThrew = true;
  }
  check('缺 adapter 构造抛错', missingAdapterThrew, '没有抛错');

  const canvas = createMockCanvas(320, 400);
  const adapter = new RecordingAdapter();
  const engine = new Engine({ adapter });
  await engine.mount(canvas, { width: 320, height: 400, dpr: 2 });
  eq('mount 调用一次 adapter.init', adapter.initCalls, 1);
  check(
    'mount 透传 canvas / width / height / dpr',
    adapter.initArgs && adapter.initArgs.canvas === canvas
      && adapter.initArgs.width === 320 && adapter.initArgs.height === 400 && adapter.initArgs.dpr === 2,
    fmt(adapter.initArgs),
  );

  await engine.loadAsset({ id: 'fake-asset' });
  eq('loadAsset 透传 bundle 给 adapter.load', adapter.loadArgs && adapter.loadArgs.id, 'fake-asset');

  const base = 1000;
  const dt0 = engine.tick(base);
  eq('第一帧 dt 默认 16ms', dt0, 16);
  check('第一帧调用了 update + render', adapter.updates === 1 && adapter.renders === 1,
    `updates=${adapter.updates}, renders=${adapter.renders}`);

  for (let i = 1; i < 120; i++) engine.tick(base + i * 16);
  eq('手动 tick 120 帧后 frames = 120', engine.stats.frames, 120);
  eq('120 帧 update 次数 = 120', adapter.updates, 120);
  eq('120 帧 render 次数 = 120', adapter.renders, 120);
  check('每帧 dt 都在 (0, 100] ms', adapter.dtList.every((dt) => dt > 0 && dt <= 100),
    `异常 dt: ${fmt(adapter.dtList.filter((dt) => !(dt > 0 && dt <= 100)))}`);

  const times = adapter.paramsList.map((p) => p.time);
  check('time 严格单调递增', times.every((t, i) => i === 0 || t > times[i - 1]),
    `times 长度 ${times.length}`);
  const dtSum = adapter.dtList.reduce((sum, dt) => sum + dt, 0);
  near('time 与 Σdt/1000 一致', times.at(-1), dtSum / 1000, 1e-9);
  eq('params.time 与 bus.get("time") 同步', times.at(-1), engine.bus.get('time'));

  let now = base + 119 * 16;
  now += 5000;
  const dtJump = engine.tick(now);
  eq('超大时间跳变（+5s）dt 钳制到 100ms', dtJump, 100);
  const framesBeforeBack = engine.stats.frames;
  now -= 50;
  const dtBack = engine.tick(now);
  eq('时钟回拨 dt 钳制为 0（不倒退）', dtBack, 0);
  eq('回拨帧仍然计数', engine.stats.frames, framesBeforeBack + 1);

  const stats = engine.stats;
  check(
    'stats 含 frames / fps / avgMs / overBudget',
    typeof stats.frames === 'number' && typeof stats.fps === 'number'
      && typeof stats.avgMs === 'number' && typeof stats.overBudget === 'number',
    fmt(stats),
  );
  check('overBudget 是非负整数', Number.isInteger(stats.overBudget) && stats.overBudget >= 0, fmt(stats.overBudget));

  // 帧成本口径（回归：曾经 `const t0 = nowMs` 把合成时钟当 performance.now 起点，
  // 手动 tick(base=1000) 120 帧后 avgMs = -2651ms、costFps = 0、overBudget 永远不触发）
  check('手动 tick：avgMs 是有限非负数（成本用单调时钟量，不用传入的合成时间戳）',
    Number.isFinite(stats.avgMs) && stats.avgMs >= 0, `avgMs=${fmt(stats.avgMs)}`);
  check('手动 tick：costFps 是有限非负数', Number.isFinite(stats.costFps) && stats.costFps >= 0,
    `costFps=${fmt(stats.costFps)}`);

  // 时间戳缺失/NaN 不能把 t、dt 累加器污染成 NaN（之前 tick(undefined) 之后 t 永久 NaN）
  const nanAdapter = new RecordingAdapter();
  const nanEngine = new Engine({ adapter: nanAdapter });
  await nanEngine.mount(createMockCanvas(120, 160), { width: 120, height: 160, dpr: 1 });
  await nanEngine.loadAsset({});
  nanEngine.tick(1000);
  for (let i = 0; i < 40; i++) nanEngine.tick(undefined);
  const nanStats = nanEngine.stats;
  check('tick(undefined)×40 后 t / fps / avgMs 仍是有限数',
    Number.isFinite(nanEngine.t) && Number.isFinite(nanStats.fps) && Number.isFinite(nanStats.avgMs),
    `t=${fmt(nanEngine.t)}, fps=${fmt(nanStats.fps)}, avgMs=${fmt(nanStats.avgMs)}`);
  check('tick(undefined) 按上一帧 +16ms 兜底（40 帧后 t > 0.5s）', nanEngine.t > 0.5,
    `t=${fmt(nanEngine.t)}`);

  // 自动眨眼：新起一个引擎，跑 ~6.7s 帧序列
  const blinkAdapter = new RecordingAdapter();
  const blinkEngine = new Engine({ adapter: blinkAdapter });
  await blinkEngine.mount(createMockCanvas(300, 360), { width: 300, height: 360, dpr: 1 });
  await blinkEngine.loadAsset({});
  let blinkNow = 5000;
  for (let i = 0; i < 420; i++) {
    blinkEngine.tick(blinkNow);
    blinkNow += 16;
  }
  const blinkSeries = blinkAdapter.paramsList.map((p) => p.eyeBlink);
  check('前 ~1.9s 眼睛保持睁开（eyeBlink 全为 1）', blinkSeries.slice(0, 120).every((v) => v === 1),
    `最小值 ${Math.min(...blinkSeries.slice(0, 120))}`);
  const minBlink = Math.min(...blinkSeries);
  check('若干秒内出现 eyeBlink < 1（自动眨眼触发）', minBlink < 1, `最低 ${minBlink}`);
  check('眨眼下探到接近闭合（< 0.2）', minBlink < 0.2, `最低 ${minBlink}`);
  check('eyeBlink 始终在 [0, 1]', blinkSeries.every((v) => v >= 0 && v <= 1),
    `越界值 ${fmt(blinkSeries.filter((v) => v < 0 || v > 1))}`);
  const minIndex = blinkSeries.indexOf(minBlink);
  check('眨眼结束后自动恢复睁眼（回到 1）', blinkSeries.slice(minIndex + 1, minIndex + 21).includes(1),
    `最小值后 20 帧: ${fmt(blinkSeries.slice(minIndex + 1, minIndex + 11))}`);

  // start/stop：node 没有 rAF 时应回退 setTimeout
  const loopAdapter = new RecordingAdapter();
  const loopEngine = new Engine({ adapter: loopAdapter });
  await loopEngine.mount(createMockCanvas(200, 240), { width: 200, height: 240, dpr: 1 });
  await loopEngine.loadAsset({});
  loopEngine.start();
  check('start() 后 running = true', loopEngine.running === true, fmt(loopEngine.running));
  await sleep(120);
  loopEngine.stop();
  check('stop() 后 running = false', loopEngine.running === false, fmt(loopEngine.running));
  check('node 无 rAF 时用 setTimeout 也能推进帧', loopEngine.frames >= 2, `frames=${loopEngine.frames}`);
  check('idle 帧同样走 update/render', loopAdapter.updates === loopEngine.frames && loopAdapter.renders === loopEngine.frames,
    `updates=${loopAdapter.updates}, renders=${loopAdapter.renders}, frames=${loopEngine.frames}`);

  await engine.dispose();
  check('dispose 调用 adapter.dispose', adapter.disposed === true, fmt(adapter.disposed));
  check('dispose 后 engine.running = false', engine.running === false, fmt(engine.running));
  await loopEngine.dispose();
}

// ────────────────────────────── 3. StaticAdapter ──────────────────────────────

async function testStaticAdapter() {
  section('3. StaticAdapter（mock canvas，无头 = 无 DOM）');

  const adapter = new StaticAdapter();
  eq('适配器 name = "static"', adapter.name, 'static');
  check('node 无 DOM 环境下可以直接 new StaticAdapter()', adapter.loaded === false && adapter.disposed === false);

  const infoBefore = adapter.getInfo();
  eq('getInfo().name = "static"', infoBefore.name, 'static');
  eq('load 前 getInfo().loaded = false', infoBefore.loaded, false);
  eq('caps = CAP.TEXTURE_SWAP', infoBefore.caps, CAP.TEXTURE_SWAP);
  eq('CAP.TEXTURE_SWAP 位值为 8', CAP.TEXTURE_SWAP, 1 << 3);

  let initError = null;
  try {
    await new StaticAdapter().init({});
  } catch (err) {
    initError = err;
  }
  check('缺 canvas 时 init 抛错（不静默白屏）', initError instanceof Error, fmt(initError));

  const canvas = createMockCanvas(480, 600);
  await adapter.init({ canvas, width: 400, height: 500, dpr: 2 });
  eq('init 记录逻辑宽 400', adapter.width, 400);
  eq('init 记录逻辑高 500', adapter.height, 500);
  eq('init 记录 dpr = 2', adapter.dpr, 2);
  eq('canvas 后备像素宽 = 400 × 2', canvas.width, 800);
  eq('canvas 后备像素高 = 500 × 2', canvas.height, 1000);
  eq('init 后 loaded 仍为 false（load 才准备资源）', adapter.loaded, false);

  const callsBeforeLoad = canvas.ctx.drawCalls;
  adapter.render();
  eq('load 前 render 是安全 no-op', canvas.ctx.drawCalls, callsBeforeLoad);

  await adapter.load({ id: 'procedural-demo', note: '零外部图片 / 零外部字体' });
  check('load 后 loaded = true', adapter.loaded === true, fmt(adapter.loaded));
  check('getInfo().loaded 跟随 load', adapter.getInfo().loaded === true);
  check('分层数 ≥ 10（真实分层绘制）', Array.isArray(adapter.layers) && adapter.layers.length >= 10,
    `layers=${adapter.layers && adapter.layers.length}`);
  for (const name of ['backdrop', 'hairBack', 'neck', 'body', 'ears', 'head', 'blush', 'hairFront', 'brows', 'eyes', 'nose', 'mouth', 'ahoge']) {
    check(`图层包含 ${name}`, adapter.layers.some((layer) => layer.name === name), JSON.stringify(adapter.layers));
  }

  // 直接手动 update（不经过 Engine），验证参数 → 状态
  const ctx = canvas.ctx;
  for (let i = 0; i < 30; i++) {
    adapter.update(16, { mouthOpen: 1, eyeBlink: 0, lookX: -1, lookY: 1, mood: 'angry', speaking: true });
  }
  near('update 收到 mouthOpen=1（lastParams 精确）', adapter.lastParams.mouthOpen, 1, 0);
  near('update 收到 eyeBlink=0（lastParams 精确）', adapter.lastParams.eyeBlink, 0, 0);
  eq('update 收到 mood="angry"', adapter.lastParams.mood, 'angry');
  near('嘴巴平滑收敛到 1', adapter.pose.mouthOpen, 1, 1e-3);
  within('睁眼程度平滑收敛到 0（闭眼）', adapter.pose.eyeOpen, 0, 0.01);
  near('视线 X 平滑收敛到 -1', adapter.pose.lookX, -1, 1e-3);
  near('视线 Y 平滑收敛到 1', adapter.pose.lookY, 1, 1e-3);
  within('speaking 活跃度收敛到 1（≥0.98）', adapter.pose.activity, 0.98, 1);
  eq('mood 应用于 pose', adapter.pose.mood, 'angry');

  const callsBeforeRender = ctx.drawCalls;
  adapter.render();
  check('render 产生实际绘制调用', ctx.drawCalls - callsBeforeRender > 50,
    `本帧 drawCalls=${ctx.drawCalls - callsBeforeRender}`);
  eq('render 后 framesRendered = 1', adapter.framesRendered, 1);
  check('张嘴时对口腔做了裁剪（clip）', (ctx.methodCalls.clip || 0) >= 1, fmt(ctx.methodCalls.clip));
  check('使用了 fill / stroke / ellipse / save / restore',
    ['fill', 'stroke', 'ellipse', 'save', 'restore'].every((m) => (ctx.methodCalls[m] || 0) > 0),
    fmt(ctx.methodCalls));
  eq('渲染坐标没有 NaN / Infinity', ctx.badArgs.length, 0);

  // 睁眼状态再画一帧：两只眼睛各自应有一次眼内裁剪（口腔再 +1，共 ≥3）
  for (let i = 0; i < 30; i++) {
    adapter.update(16, { mouthOpen: 1, eyeBlink: 1, lookX: -1, lookY: 1, mood: 'angry', speaking: true });
  }
  adapter.render();
  eq('第二帧 framesRendered = 2', adapter.framesRendered, 2);
  check('睁眼时每只眼睛各裁剪一次（眼白内虹膜）', (ctx.methodCalls.clip || 0) >= 3,
    `clip 次数=${ctx.methodCalls.clip}`);

  // Engine + StaticAdapter 集成：120 帧驱动
  const canvas2 = createMockCanvas(480, 600);
  const adapter2 = new StaticAdapter();
  const engine = new Engine({ adapter: adapter2 });
  await engine.mount(canvas2, { width: 480, height: 600, dpr: 1 });
  await engine.loadAsset({ id: 'demo' });
  check('Engine.mount 后 StaticAdapter 已 init', adapter2.ctx !== null);

  engine.bus.setMany({
    mouthOpen: 0.75,
    eyeBlink: 1,
    lookX: -0.5,
    lookY: 0.4,
    mood: 'happy',
    speaking: true,
  });
  let now = 2000;
  for (let i = 0; i < 100; i++) {
    engine.tick(now);
    now += 16;
  }
  eq('Engine 驱动 100 帧，render 100 次', adapter2.framesRendered, 100);
  near('pose.mouthOpen 收敛到总线值 0.75', adapter2.pose.mouthOpen, 0.75, 0.02);
  near('pose.lookX 收敛到 -0.5', adapter2.pose.lookX, -0.5, 0.02);
  near('pose.lookY 收敛到 0.4', adapter2.pose.lookY, 0.4, 0.02);
  near('speaking=true 时 activity 收敛到 1', adapter2.pose.activity, 1, 0.02);
  eq('mood="happy" 应用于 pose', adapter2.pose.mood, 'happy');
  near('lastParams.mouthOpen 是总线原值（不是平滑值）', adapter2.lastParams.mouthOpen, 0.75, 1e-12);
  eq('lastParams.speaking 透传 true', adapter2.lastParams.speaking, true);
  check('lastParams.time 随帧推进', adapter2.lastParams.time > 1.5, `time=${adapter2.lastParams.time}`);

  const ctx2 = canvas2.ctx;
  const drawCalls100 = ctx2.drawCalls;
  check('100 帧确实在每帧绘制（平均 >50 次调用/帧）', drawCalls100 / 100 > 50, `drawCalls=${drawCalls100}`);
  eq('Engine 驱动路径下无 NaN / Infinity 坐标', ctx2.badArgs.length, 0);
  near('setTransform 使用 dpr=1', ctx2.lastArgs.setTransform[0], 1, 0);

  // eyeBlink 语义：1 = 睁眼，0 = 闭眼
  engine.bus.set('eyeBlink', 0);
  for (let i = 0; i < 12; i++) { engine.tick(now); now += 16; }
  within('eyeBlink=0 时眼睛闭合（pose.eyeOpen ≈ 0）', adapter2.pose.eyeOpen, 0, 0.03);
  engine.bus.set('eyeBlink', 1);
  for (let i = 0; i < 12; i++) { engine.tick(now); now += 16; }
  within('eyeBlink=1 时眼睛睁开（pose.eyeOpen ≈ 1）', adapter2.pose.eyeOpen, 0.97, 1);

  // mood → 眉/嘴形
  eq('MOOD_STYLE.happy.smile > neutral.smile', MOOD_STYLE.happy.smile > MOOD_STYLE.neutral.smile, true);
  eq('MOOD_STYLE.angry.smile < neutral.smile', MOOD_STYLE.angry.smile < MOOD_STYLE.neutral.smile, true);
  const moods = {};
  for (const mood of ['neutral', 'happy', 'angry', 'sad']) {
    engine.bus.set('mood', mood);
    engine.tick(now);
    now += 16;
    eq(`mood=${mood} 同步到 pose`, adapter2.pose.mood, mood);
    moods[mood] = { ...adapter2.mouthGeometry(), ...adapter2.browGeometry(), moodApplied: adapter2.pose.mood };
    eq(`mood=${mood} 的 mouthGeometry 标记正确`, moods[mood].mood, mood);
  }
  check('happy 嘴角上扬幅度 > neutral', moods.happy.smile > moods.neutral.smile,
    `happy=${moods.happy.smile}, neutral=${moods.neutral.smile}`);
  check('angry 嘴角下压 < neutral', moods.angry.smile < moods.neutral.smile,
    `angry=${moods.angry.smile}, neutral=${moods.neutral.smile}`);
  check('sad 嘴角下扬 < neutral', moods.sad.smile < moods.neutral.smile,
    `sad=${moods.sad.smile}, neutral=${moods.neutral.smile}`);
  check('happy 眉毛抬得比 neutral 高', moods.happy.lift > moods.neutral.lift,
    `happy=${moods.happy.lift}, neutral=${moods.neutral.lift}`);
  check('angry 眉毛角度（内低外高）比 neutral 大', moods.angry.angle > moods.neutral.angle,
    `angry=${moods.angry.angle}, neutral=${moods.neutral.angle}`);

  engine.bus.set('mood', 'confused');
  engine.tick(now);
  now += 16;
  eq('未知 mood 回退 neutral', adapter2.pose.mood, 'neutral');
  eq('lastParams 保留原始 mood 字符串', adapter2.lastParams.mood, 'confused');

  // resize
  const framesBeforeResize = adapter2.framesRendered;
  adapter2.resize(800, 600, 1.5);
  eq('resize 更新逻辑宽 800', adapter2.width, 800);
  eq('resize 更新后备像素宽 = 800 × 1.5', canvas2.width, 1200);
  eq('resize 更新后备像素高 = 600 × 1.5', canvas2.height, 900);
  engine.tick(now);
  now += 16;
  eq('resize 后仍能渲染', adapter2.framesRendered, framesBeforeResize + 1);
  near('渲染据 dpr=1.5 做变换', ctx2.lastArgs.setTransform[0], 1.5, 1e-12);

  // 零外部图片：node 里没有 Image 全局，渲染仍然成功
  check('node 无 Image 全局但渲染成功（证明不依赖外部图片）',
    typeof Image === 'undefined' && adapter2.framesRendered > 0, `Image=${typeof Image}`);

  // dispose
  await adapter2.dispose();
  check('dispose 后 loaded = false', adapter2.loaded === false, fmt(adapter2.loaded));
  check('dispose 后 getInfo().loaded = false', adapter2.getInfo().loaded === false);
  const callsBeforeDisposedRender = ctx2.drawCalls;
  const framesBeforeDisposedRender = adapter2.framesRendered;
  adapter2.render();
  eq('dispose 后 render 是安全 no-op', ctx2.drawCalls, callsBeforeDisposedRender);
  eq('dispose 后不再累计渲染帧', adapter2.framesRendered, framesBeforeDisposedRender);
  await engine.dispose();
}

// ────────────────────────────── main ──────────────────────────────

async function main() {
  const started = Date.now();
  console.log('自研引擎 · 无头测试');
  console.log(`  node ${process.version} · 无浏览器 / 无 jsdom / 无第三方依赖`);

  await testParameterBus();
  await testEngine();
  await testStaticAdapter();

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const elapsed = Date.now() - started;
  console.log('\n──────────────────────────────────────────────');
  console.log(`结果：${passed} 通过 / ${failed} 失败（共 ${results.length} 条断言，耗时 ${elapsed} ms）`);
  if (failed === 0) {
    console.log('全绿：ParameterBus → Engine → StaticAdapter 链路在无头环境成立 ✔');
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
