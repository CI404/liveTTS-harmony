#!/usr/bin/env node
/**
 * 自研引擎 · Live2D「隐蔽参数（hidden flag）」启用机制无头验证
 *
 * 跑法：
 *   cd engine
 *   node test/live2d-config.mjs
 *
 * 和 `test/live2d.mjs` 的分工：
 *   - live2d.mjs 证明「真 Core + 真 Hiyori 能画、口型真让网格动」（83 条，全部显式传参）；
 *   - 本文件证明「开关对不对」：默认关闭、三种启用入口、coreSource 三种来源
 *     （path / text / base64）、paramMap 只覆盖给出的键 + 未知参数跳过并计数。
 *
 * 关键立场：**默认关闭**。没有任何配置时 `load()` 必须给出可读的「未启用」错误
 * （code = LIVE2D_NOT_ENABLED），`getInfo().enabled === false`，不加载 Core、不崩。
 *
 * 任何断言失败 → exit code 1。
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import {
  Live2DAdapter,
  DEFAULT_PARAM_MAP,
  LIVE2D_CAPS,
  LIVE2D_ENV_VAR,
  LIVE2D_GLOBAL_KEY,
  LIVE2D_NOT_ENABLED_CODE,
  LIVE2D_CONFIG_SOURCES,
  resolveLive2DConfig,
  normalizeCoreSource,
  describeCoreSource,
  createNotEnabledError,
  buildParamMapWithOverrides,
} from '../src/adapters/live2d.js';
import { CAP } from '../src/core/adapter.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CORE_PATH = join(ROOT, 'assets', 'live2d-core', 'live2dcubismcore.min.js');
const MODEL_DIR = join(ROOT, 'assets', 'live2d-hiyori');
const MODEL3_PATH = join(MODEL_DIR, 'Hiyori.model3.json');

/** Hiyori 用 model3.json 的 Groups 之后的默认映射条数（口型 1 + 眨眼 2 + 其余 10） */
const HIYORI_DEFAULT_MAP_ENTRIES = 13;

// ────────────────────────────── mock canvas ──────────────────────────────

const NUMERIC_METHODS = [
  'setTransform', 'translate', 'rotate', 'scale', 'clearRect', 'fillRect',
  'moveTo', 'lineTo', 'quadraticCurveTo', 'bezierCurveTo', 'arc', 'ellipse',
  'transform',
];
const ANY_METHODS = [
  'save', 'restore', 'beginPath', 'closePath', 'fill', 'stroke', 'clip',
];

/**
 * 记录型 2D context（与 test/live2d.mjs 同款思路）：统计调用次数、
 * 检查所有数值参数是有限数（证明 Core 算出来的网格没有 NaN）。
 */
function createMockContext() {
  const ctx = {
    globalAlpha: 1, lineWidth: 1, fillStyle: '#000', strokeStyle: '#000',
    imageSmoothingEnabled: false, imageSmoothingQuality: 'low',
  };
  const methodCalls = Object.create(null);
  const badArgs = [];
  let drawCalls = 0;
  let drawImages = 0;

  const record = (name, args) => {
    drawCalls++;
    methodCalls[name] = (methodCalls[name] || 0) + 1;
    if (NUMERIC_METHODS.includes(name)) {
      for (const arg of args) {
        if (typeof arg !== 'number' || !Number.isFinite(arg)) {
          badArgs.push({ method: name, args: args.slice() });
          break;
        }
      }
    }
  };

  for (const name of [...NUMERIC_METHODS, ...ANY_METHODS]) ctx[name] = (...args) => record(name, args);
  ctx.drawImage = (img, ...args) => {
    drawCalls++;
    drawImages++;
    methodCalls.drawImage = (methodCalls.drawImage || 0) + 1;
    for (const arg of args) {
      if (typeof arg !== 'number' || !Number.isFinite(arg)) {
        badArgs.push({ method: 'drawImage', args: [img, ...args] });
        break;
      }
    }
  };

  Object.defineProperties(ctx, {
    drawCalls: { get: () => drawCalls },
    methodCalls: { get: () => methodCalls },
    badArgs: { get: () => badArgs },
    drawImages: { get: () => drawImages },
  });
  return ctx;
}

function createMockCanvas(width = 600, height = 800) {
  const ctx = createMockContext();
  return { width, height, ctx, getContext(type) { return type === '2d' ? ctx : null; } };
}

/** node 没有 Image/PNG 解码：注 2 张 2048² 的占位贴图走通贴图分支 */
function createMockImages(count = 2) {
  return Array.from({ length: count }, (_, i) => ({
    width: 2048,
    height: 2048,
    naturalWidth: 2048,
    naturalHeight: 2048,
    src: `mock-texture-${i}.png`,
    mock: true,
  }));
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

function contains(label, text, needle) {
  return check(label, typeof text === 'string' && text.includes(needle), `在 ${fmt(String(text).slice(0, 160))} 里找不到 ${fmt(needle)}`);
}

function deepEq(label, actual, expected) {
  return eq(label, JSON.stringify(actual), JSON.stringify(expected));
}

function section(title) {
  console.log(`\n${title}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ────────────────────────────── 夹具 ──────────────────────────────

let coreTextCache = null;

/** Core 源码文本（text 来源 / base64 来源共用） */
async function getCoreText() {
  if (coreTextCache === null) coreTextCache = await readFile(CORE_PATH, 'utf8');
  return coreTextCache;
}

/** 一条干净的启用配置：显式 + 真 Core 路径 */
function enabledOptions(extra = {}) {
  return { live2d: { enabled: true, corePath: CORE_PATH }, ...extra };
}

const BUNDLE_BASE = () => ({
  model3Path: MODEL3_PATH,
  baseDir: MODEL_DIR,
  images: createMockImages(2),
});

/** 按给定 options 启一个 adapter 并跑完 init + load */
async function bootAdapter(options = {}, bundle = {}, { initOnly = false } = {}) {
  const adapter = new Live2DAdapter(options);
  const canvas = createMockCanvas();
  await adapter.init({ canvas, width: 600, height: 800, dpr: 1 });
  if (!initOnly) await adapter.load({ ...BUNDLE_BASE(), ...bundle });
  return { adapter, canvas, ctx: canvas.ctx };
}

/** 推帧：把总线值送进去 n 次（指数平滑需要几十帧收敛） */
function drive(adapter, params, n = 100) {
  for (let i = 0; i < n; i++) adapter.update(16, params);
}

/** 环境变量 / 全局变量归零（避免开发机上的残留配置污染"默认关闭"的断言） */
function resetHiddenFlagEnv() {
  if (process.env[LIVE2D_ENV_VAR] !== undefined) {
    console.log(`  （清理环境里已有的 ${LIVE2D_ENV_VAR}=${process.env[LIVE2D_ENV_VAR]}，否则会影响默认关闭的判定）`);
    delete process.env[LIVE2D_ENV_VAR];
  }
  if (globalThis[LIVE2D_GLOBAL_KEY] !== undefined) {
    console.log(`  （清理全局变量 ${LIVE2D_GLOBAL_KEY}）`);
    delete globalThis[LIVE2D_GLOBAL_KEY];
  }
}

/** 取 load 的 rejection（不抛到外面） */
async function loadError(adapter, bundle) {
  try {
    await adapter.load(bundle);
    return null;
  } catch (err) {
    return err;
  }
}

// ────────────────────────────── 1. 默认关闭 ──────────────────────────────

async function testDefaultOff() {
  section('1. 默认关闭：没有任何配置 → getInfo().enabled === false，load 给可读「未启用」');
  resetHiddenFlagEnv();

  const adapter = new Live2DAdapter();
  const info = adapter.getInfo();
  eq('getInfo().name = "live2d"', info.name, 'live2d');
  eq('无配置时 getInfo().enabled === false', info.enabled, false);
  eq('无配置时 enabledSource = "none"', info.enabledSource, 'none');
  eq('无配置时 enabledBy = "none"', info.enabledBy, 'none');
  eq('无配置时 coreSourceType = null', info.coreSourceType, null);
  eq('无配置时 configError = null', info.configError, null);
  eq('无配置时 loaded = false', info.loaded, false);
  eq('能力位没被开关逻辑影响（caps = 9）', info.caps, CAP.MESH | CAP.TEXTURE_SWAP);
  eq('LIVE2D_CAPS 与 getInfo().caps 一致', LIVE2D_CAPS, info.caps);

  eq('构造期 enabled 字段 === false', adapter.enabled, false);
  eq('构造期 disabledReason = "no-config"', adapter.disabledReason, 'no-config');

  const canvas = createMockCanvas();
  await adapter.init({ canvas, width: 600, height: 800, dpr: 1 });

  const error = await loadError(adapter, BUNDLE_BASE());
  check('无配置时 load 抛错（不静默成功）', error instanceof Error, fmt(error));
  eq('错误 code = LIVE2D_NOT_ENABLED', error && error.code, LIVE2D_NOT_ENABLED_CODE);
  eq('错误对象上 enabled = false', error && error.enabled, false);
  contains('错误文案里有「未启用」', error && error.message, '未启用');
  contains('错误文案提到 Cubism Core', error && error.message, 'Cubism Core');
  contains('错误文案提到「运行时」', error && error.message, '运行时');
  contains('错误文案指向 docs/LIVE2D_RUNTIME.md', error && error.message, 'LIVE2D_RUNTIME');
  contains('错误文案给出默认放置位置 assets/live2d-core', error && error.message, 'assets/live2d-core');
  contains('错误文案列出入口 1（构造 / load 参数）', error && error.message, 'new Live2DAdapter({ live2d:');
  contains(`错误文案列出入口 2（全局 / 环境变量）`, error && error.message, LIVE2D_GLOBAL_KEY);
  contains('错误文案列出入口 3（配置文件 JSON 字符串）', error && error.message, 'live2dConfig');
  contains('错误文案说明这是「隐蔽参数」的默认状态', error && error.message, '隐蔽参数');
  check('错误对象带 hint（外层可直接展示）', !!(error && typeof error.hint === 'string' && error.hint.length > 0), fmt(error && error.hint));

  eq('未启用时不会加载 Core（adapter.core = null）', adapter.core, null);
  eq('未启用时 loaded 仍为 false', adapter.loaded, false);
  eq('未启用时 getInfo().enabled 仍为 false', adapter.getInfo().enabled, false);
  eq('未启用时没有任何参数映射', adapter.paramMap.length, 0);
  eq('未启用时 mappingStats.entries = 0', adapter.mappingStats.entries, 0);
  eq('未启用时 unknownParamCount = 0', adapter.unknownParamCount, 0);

  // 不抛错的版本（引擎降级 / ArkTS 侧用）
  const result = await adapter.tryLoad(BUNDLE_BASE());
  eq('tryLoad 未启用时 ok = false', result.ok, false);
  eq('tryLoad 未启用时 disabled = true', result.disabled, true);
  eq('tryLoad 未启用时 enabled = false', result.enabled, false);
  eq('tryLoad 未启用时 error.code 仍是 LIVE2D_NOT_ENABLED', result.error && result.error.code, LIVE2D_NOT_ENABLED_CODE);

  // 未启用状态下所有生命周期方法都必须是安全 no-op（不崩）
  let safe = true;
  try {
    adapter.update(16, { mouthOpen: 1, eyeBlink: 0, lookX: 1, mood: 'happy' });
    adapter.render();
    adapter.resize(300, 400, 2);
    adapter.getStats();
    adapter.snapshotVertices();
    adapter.diffVertices([]);
    adapter.getParameterValue('ParamMouthOpenY');
    adapter.getParameterRange('ParamMouthOpenY');
  } catch (err) {
    safe = false;
    console.log(`      no-op 检查抛错：${err && err.message}`);
  }
  check('未启用时 update/render/resize/getStats/snapshot 全都不抛错', safe);
  eq('未启用时 getStats().enabled = false', adapter.getStats().enabled, false);
  eq('未启用时 getStats().mapping.entries = 0', adapter.getStats().mapping.entries, 0);
  eq('未启用时 snapshotVertices() 返回空数组', adapter.snapshotVertices().length, 0);

  // 只给模型、不给 Core 来源：仍然算未启用
  const adapter2 = new Live2DAdapter();
  await adapter2.init({ canvas: createMockCanvas(), width: 600, height: 800, dpr: 1 });
  const error2 = await loadError(adapter2, { model3Path: MODEL3_PATH });
  eq('只给 model3Path（不给 Core 来源）仍是未启用', error2 && error2.code, LIVE2D_NOT_ENABLED_CODE);

  // 纯函数层：完全空的输入也是关闭
  const pure = resolveLive2DConfig({ options: {}, bundle: {}, env: {}, globalObject: {} });
  eq('resolveLive2DConfig(空) → enabled = false', pure.enabled, false);
  eq('resolveLive2DConfig(空) → 没有任何配置层', pure.layers.length, 0);
  eq('resolveLive2DConfig(空) → enabledBy = "none"', pure.enabledBy, 'none');
  deepEq('7 种配置层优先级常量顺序稳定', LIVE2D_CONFIG_SOURCES, ['load', 'options', 'global', 'env', 'config']);

  await adapter.dispose();
  await adapter2.dispose();
  const afterDispose = await loadError(adapter, BUNDLE_BASE());
  contains('dispose 后 load 抛「已 dispose」', afterDispose && afterDispose.message, 'dispose');
}

// ────────────────────────────── 2. 入口 a：构造参数 ──────────────────────────────

async function testEntryConstructor() {
  section('2. 入口 a：构造参数 { live2d: { enabled, coreSource: { type: "path" } } } → 真 Core + 真 Hiyori');

  const { adapter, ctx } = await bootAdapter(enabledOptions({ live2d: { enabled: true, coreSource: { type: 'path', path: CORE_PATH } } }));
  const info = adapter.getInfo();

  eq('构造参数启用后 getInfo().enabled = true', info.enabled, true);
  eq('enabledSource = "options"（构造参数层）', info.enabledSource, 'options');
  eq('enabledBy = "flag"（显式布尔）', info.enabledBy, 'flag');
  eq('coreSourceType = "path"', info.coreSourceType, 'path');
  contains('coreSourceLabel 指向真实文件', info.coreSourceLabel, 'live2dcubismcore.min.js');
  eq('load 成功（loaded = true）', adapter.loaded, true);
  eq('getInfo().loaded 跟随 load', adapter.getInfo().loaded, true);
  check('Core 版本 > 0（真的 eval 了官方 Core）', (adapter.coreVersion >>> 0) > 0, `coreVersion=${adapter.coreVersion}`);
  eq('Hiyori drawable = 134', adapter.drawableCount, 134);
  eq('Hiyori parameter = 70', adapter.parameterCount, 70);
  eq('默认映射条数 = 13', adapter.paramMap.length, HIYORI_DEFAULT_MAP_ENTRIES);
  eq('默认映射无未知参数', adapter.mappingStats.unknown, 0);
  eq('默认映射 missingParams 为空', adapter.missingParams.size, 0);
  eq('默认映射 source = "default"', adapter.mappingStats.source, 'default');
  eq('没给 paramMap → overriddenKeys 为空', adapter.paramMapOverrides.length, 0);
  check('paramMap 含 mouthOpen → ParamMouthOpenY',
    adapter.paramMap.some((e) => e.from === 'mouthOpen' && e.to === 'ParamMouthOpenY'));
  check('paramMap 含 mood → ParamMouthForm',
    adapter.paramMap.some((e) => e.from === 'mood' && e.to === 'ParamMouthForm'));

  drive(adapter, { mouthOpen: 1 }, 80);
  check('真模型上口型写进去了（ParamMouthOpenY > 0.95）', adapter.getParameterValue('ParamMouthOpenY') > 0.95,
    `value=${adapter.getParameterValue('ParamMouthOpenY')}`);

  const callsBefore = ctx.drawCalls;
  adapter.render();
  check('渲染真的有绘制调用（>1000 次）', ctx.drawCalls - callsBefore > 1000, `${ctx.drawCalls - callsBefore}`);
  eq('渲染坐标没有 NaN / Infinity', ctx.badArgs.length, 0);
  check('一帧三角形 > 1000', adapter.renderStats.triangles > 1000, `${adapter.renderStats.triangles}`);

  const stats = adapter.getStats();
  eq('getStats().enabled = true', stats.enabled, true);
  eq('getStats().coreSourceType = "path"', stats.coreSourceType, 'path');
  eq('getStats().mapping.entries = 13', stats.mapping.entries, 13);
  eq('getStats().mapping.unknown = 0', stats.mapping.unknown, 0);

  await adapter.dispose();
}

// ────────────────────────────── 3. 入口 a'：load 参数 ──────────────────────────────

async function testEntryLoadParams() {
  section('3. 入口 a′：load({ live2d: { enabled, coreSource } }) — load 参数层（优先级最高）');

  const adapter = new Live2DAdapter();
  eq('构造时无配置 → getInfo().enabled = false', adapter.getInfo().enabled, false);
  await adapter.init({ canvas: createMockCanvas(), width: 600, height: 800, dpr: 1 });
  await adapter.load({
    ...BUNDLE_BASE(),
    live2d: { enabled: true, coreSource: { type: 'path', path: CORE_PATH } },
  });
  eq('load 参数里启用后 loaded = true', adapter.loaded, true);
  eq('enabledSource = "load"', adapter.getInfo().enabledSource, 'load');
  eq('enabledSource 切换后 getInfo().enabled = true', adapter.getInfo().enabled, true);
  eq('coreSourceType = "path"', adapter.getInfo().coreSourceType, 'path');
  eq('真模型仍然是 134 drawable', adapter.drawableCount, 134);

  drive(adapter, { mouthOpen: 0.5 }, 80);
  const v = adapter.getParameterValue('ParamMouthOpenY');
  check('口型参数被驱动（0.3 < v < 0.7）', typeof v === 'number' && v > 0.3 && v < 0.7, `v=${v}`);

  await adapter.dispose();
}

// ────────────────────────────── 4. 入口 b：全局变量 / 环境变量 ──────────────────────────────

async function testEntryGlobalAndEnv() {
  section('4. 入口 b：全局变量 __ZIYAN_LIVE2D__ / 环境变量 ZIYAN_LIVE2D');
  resetHiddenFlagEnv();

  // 4.1 全局变量（JSON 对象）
  globalThis[LIVE2D_GLOBAL_KEY] = { enabled: true, corePath: CORE_PATH };
  const { adapter: gAdapter } = await bootAdapter();
  eq('全局变量启用 → getInfo().enabled = true', gAdapter.getInfo().enabled, true);
  eq('全局变量层 enabledSource = "global"', gAdapter.getInfo().enabledSource, 'global');
  eq('全局变量层 enabledBy = "flag"', gAdapter.getInfo().enabledBy, 'flag');
  eq('全局变量启用后 loaded = true', gAdapter.loaded, true);
  eq('全局变量给出的 corePath 被使用（type = path）', gAdapter.getInfo().coreSourceType, 'path');
  drive(gAdapter, { mouthOpen: 1 }, 60);
  check('全局变量启用的实例能驱动口型', gAdapter.getParameterValue('ParamMouthOpenY') > 0.9,
    `v=${gAdapter.getParameterValue('ParamMouthOpenY')}`);
  await gAdapter.dispose();

  // 4.2 全局变量（JSON 字符串）
  globalThis[LIVE2D_GLOBAL_KEY] = JSON.stringify({ enabled: true, coreSource: { type: 'path', path: CORE_PATH } });
  const g2 = new Live2DAdapter();
  eq('全局变量是 JSON 字符串也能启用', g2.getInfo().enabled, true);
  eq('全局变量字符串 → coreSourceType = "path"', g2.getInfo().coreSourceType, 'path');
  await g2.dispose();

  // 4.3 全局变量清掉 → 回到默认关闭
  delete globalThis[LIVE2D_GLOBAL_KEY];
  eq('清掉全局变量后新实例又是关闭的', new Live2DAdapter().getInfo().enabled, false);

  // 4.4 环境变量（JSON）
  process.env[LIVE2D_ENV_VAR] = JSON.stringify({ enabled: true, corePath: CORE_PATH });
  const { adapter: eAdapter } = await bootAdapter();
  eq('环境变量启用 → getInfo().enabled = true', eAdapter.getInfo().enabled, true);
  eq('环境变量层 enabledSource = "env"', eAdapter.getInfo().enabledSource, 'env');
  eq('环境变量启用后 loaded = true', eAdapter.loaded, true);
  drive(eAdapter, { mouthOpen: 1 }, 60);
  check('环境变量启用的实例能驱动口型', eAdapter.getParameterValue('ParamMouthOpenY') > 0.9,
    `v=${eAdapter.getParameterValue('ParamMouthOpenY')}`);
  await eAdapter.dispose();

  // 4.5 环境变量 = "1"：只开开关、不给来源 → 走默认路径
  //     注意：前面的用例已经把 Core eval 进全局，这里命中缓存，属于"开关放行"的正常路径
  process.env[LIVE2D_ENV_VAR] = '1';
  const bare = new Live2DAdapter();
  eq('ZIYAN_LIVE2D=1 → enabled = true', bare.getInfo().enabled, true);
  eq('ZIYAN_LIVE2D=1 → enabledBy = "flag"', bare.getInfo().enabledBy, 'flag');
  eq('ZIYAN_LIVE2D=1 没有显式来源 → coreSourceType = null', bare.getInfo().coreSourceType, null);
  await bare.init({ canvas: createMockCanvas(), width: 600, height: 800, dpr: 1 });
  const bareError = await loadError(bare, BUNDLE_BASE());
  check('ZIYAN_LIVE2D=1 时 load 走 Core 加载路径（不是「未启用」）',
    bareError === null || bareError.code !== LIVE2D_NOT_ENABLED_CODE, `code=${bareError && bareError.code}`);
  eq('ZIYAN_LIVE2D=1 时用的是默认路径（coreSourceType = "path"）', bare.getInfo().coreSourceType, 'path');
  contains('默认路径指向 assets/live2d-core/', bare.getInfo().coreSourceLabel, 'live2d-core');
  await bare.dispose();

  // 4.6 环境变量 = 裸路径（shell 里最顺手的写法）
  process.env[LIVE2D_ENV_VAR] = CORE_PATH;
  const barePath = new Live2DAdapter();
  eq('ZIYAN_LIVE2D=<core 路径> → enabled = true', barePath.getInfo().enabled, true);
  eq('ZIYAN_LIVE2D=<core 路径> → coreSourceType = "path"', barePath.getInfo().coreSourceType, 'path');
  contains('裸路径被当作 coreSource.path', barePath.getInfo().coreSourceLabel, 'live2dcubismcore.min.js');

  // 4.7 环境变量 = "0" → 显式关闭
  delete process.env[LIVE2D_ENV_VAR];
  process.env[LIVE2D_ENV_VAR] = '0';
  eq('ZIYAN_LIVE2D=0 → enabled = false', new Live2DAdapter().getInfo().enabled, false);
  delete process.env[LIVE2D_ENV_VAR];
  await barePath.dispose();
}

// ────────────────────────────── 5. 入口 c：配置文件内容（JSON 字符串） ──────────────────────────────

async function testEntryConfigString() {
  section('5. 入口 c：沙箱配置文件内容（JSON 字符串）——「解析后等价于构造参数」');
  resetHiddenFlagEnv();

  // 5.1 合法配置：enabled + coreSource path
  const configText = JSON.stringify({ enabled: true, coreSource: { type: 'path', path: CORE_PATH } });
  const { adapter } = await bootAdapter({ live2dConfig: configText });
  eq('配置文件内容启用 → getInfo().enabled = true', adapter.getInfo().enabled, true);
  eq('配置文件层 enabledSource = "config"', adapter.getInfo().enabledSource, 'config');
  eq('配置文件内容启用后 loaded = true', adapter.loaded, true);
  eq('配置文件内容给出的 coreSource 生效（type = path）', adapter.getInfo().coreSourceType, 'path');
  drive(adapter, { mouthOpen: 1 }, 60);
  check('配置文件启用的实例能驱动口型', adapter.getParameterValue('ParamMouthOpenY') > 0.9,
    `v=${adapter.getParameterValue('ParamMouthOpenY')}`);
  await adapter.dispose();

  // 5.2 只给 corePath、不给 enabled：自备运行时 = 明确意图 → 视为开启
  const { adapter: pathOnly } = await bootAdapter({ live2dConfig: JSON.stringify({ corePath: CORE_PATH }) });
  eq('配置里只给 corePath 也算开启', pathOnly.getInfo().enabled, true);
  eq('只给 corePath 时 enabledBy = "core-source"', pathOnly.getInfo().enabledBy, 'core-source');
  eq('只给 corePath 时 loaded = true', pathOnly.loaded, true);
  await pathOnly.dispose();

  // 5.3 坏 JSON：构造不抛错、getInfo 可读、load 给未启用错误并带上解析原因
  let ctorThrew = false;
  let broken = null;
  try {
    broken = new Live2DAdapter({ live2dConfig: '{"enabled": true, ' });
  } catch (err) {
    ctorThrew = true;
  }
  eq('坏 JSON 在构造期不抛错（不能崩）', ctorThrew, false);
  eq('坏 JSON 时 enabled = false', broken.getInfo().enabled, false);
  check('坏 JSON 在 getInfo().configError 里可读', !!(broken.getInfo().configError), fmt(broken.getInfo().configError));
  contains('configError 说明不是合法 JSON', broken.getInfo().configError, 'JSON');
  await broken.init({ canvas: createMockCanvas(), width: 600, height: 800, dpr: 1 });
  const badError = await loadError(broken, BUNDLE_BASE());
  eq('坏 JSON 时 load 报「未启用」', badError && badError.code, LIVE2D_NOT_ENABLED_CODE);
  contains('未启用错误里带上了配置解析失败的原因', badError && badError.message, '配置内容解析失败');
  await broken.dispose();

  // 5.4 显式关闭：enabled:false 即使给了 corePath 也不加载
  const off = new Live2DAdapter({ live2dConfig: JSON.stringify({ enabled: false, corePath: CORE_PATH }) });
  eq('配置 enabled:false → enabled = false', off.getInfo().enabled, false);
  eq('配置 enabled:false → enabledBy = "flag"', off.getInfo().enabledBy, 'flag');
  await off.init({ canvas: createMockCanvas(), width: 600, height: 800, dpr: 1 });
  const offError = await loadError(off, BUNDLE_BASE());
  eq('enabled:false 时 load 报「未启用」（kill switch 生效）', offError && offError.code, LIVE2D_NOT_ENABLED_CODE);
  eq('kill switch 下 loaded 仍为 false', off.loaded, false);
  await off.dispose();

  // 5.5 配置文件里带 paramMap：等价于构造参数
  const cfgMap = JSON.stringify({
    enabled: true,
    corePath: CORE_PATH,
    paramMap: { mouthOpen: ['ParamMouthOpenY'], lookX: ['ParamAngleZ'] },
  });
  const { adapter: withMap } = await bootAdapter({ live2dConfig: cfgMap });
  deepEq('配置文件里的 paramMap 生效（overriddenKeys）', withMap.getInfo().paramMapOverrides, ['mouthOpen', 'lookX']);
  check('配置文件里的 paramMap 让 lookX 走 ParamAngleZ',
    withMap.paramMap.some((e) => e.from === 'lookX' && e.to === 'ParamAngleZ'));
  await withMap.dispose();
}

// ────────────────────────────── 6. coreSource：path / text / base64 ──────────────────────────────

async function testCoreSources() {
  section('6. coreSource 泛化：path / text / base64 三种来源都能真正跑起来');
  resetHiddenFlagEnv();

  // 6.1 path（上面已覆盖，这里只做单元归一化断言）
  deepEq('normalizeCoreSource("a/b.js") → path', normalizeCoreSource('a/b.js'), { type: 'path', path: 'a/b.js' });
  deepEq('normalizeCoreSource({path}) → path', normalizeCoreSource({ path: 'a/b.js' }), { type: 'path', path: 'a/b.js' });
  deepEq('normalizeCoreSource({type:"path",path}) → path', normalizeCoreSource({ type: 'path', path: 'a/b.js' }),
    { type: 'path', path: 'a/b.js' });
  deepEq('normalizeCoreSource({text}) → text', normalizeCoreSource({ text: 'var a = 1;' }), { type: 'text', text: 'var a = 1;' });
  deepEq('normalizeCoreSource({type:"text",code}) → text', normalizeCoreSource({ type: 'text', code: 'x' }),
    { type: 'text', text: 'x' });
  deepEq('normalizeCoreSource({base64}) → base64', normalizeCoreSource({ base64: 'YWJj' }), { type: 'base64', base64: 'YWJj' });
  deepEq('normalizeCoreSource(dataURL) → base64', normalizeCoreSource('data:text/javascript;base64,YWJj'),
    { type: 'base64', base64: 'YWJj' });
  eq('normalizeCoreSource(null) → null', normalizeCoreSource(null), null);
  contains('describeCoreSource(path) 带路径', describeCoreSource({ type: 'path', path: 'C:/x/core.js' }), 'path:C:/x/core.js');
  contains('describeCoreSource(text) 带长度', describeCoreSource({ type: 'text', text: 'abc' }), 'text:3字符');

  let typeError = null;
  try { normalizeCoreSource({ type: 'magic' }); } catch (err) { typeError = err; }
  check('未知 coreSource.type 抛可读错误', typeError instanceof Error, fmt(typeError));
  contains('未知 type 的错误里列了支持的类型', typeError && typeError.message, 'path / text / base64');

  let missingError = null;
  try { normalizeCoreSource({ type: 'text' }); } catch (err) { missingError = err; }
  check('type=text 但没内容时抛可读错误', missingError instanceof Error, fmt(missingError));

  let numberError = null;
  try { normalizeCoreSource(42); } catch (err) { numberError = err; }
  check('coreSource 传数字抛可读错误', numberError instanceof Error, fmt(numberError));

  // 6.2 text：ArkTS 侧 runJavaScript 注入的形态（把 Core 文件读成字符串）
  const coreText = await getCoreText();
  check('Core 源码文本读到了（>100KB）', coreText.length > 100_000, `length=${coreText.length}`);
  const textAdapter = new Live2DAdapter({
    live2d: { enabled: true, coreSource: { type: 'text', text: coreText } },
  });
  await textAdapter.init({ canvas: createMockCanvas(), width: 600, height: 800, dpr: 1 });
  // forceCoreReload：前面几节已经把 Core eval 进全局了，必须丢掉缓存才真正走 text 解码路径
  await textAdapter.load({ ...BUNDLE_BASE(), forceCoreReload: true });
  eq('coreSource.text → loaded = true', textAdapter.loaded, true);
  eq('coreSource.text → coreSourceType = "text"', textAdapter.getInfo().coreSourceType, 'text');
  contains('coreSource.text → label 是 inline:text(...)', textAdapter.getInfo().coreSourceLabel, 'inline:text(');
  eq('coreSource.text → Hiyori drawable = 134', textAdapter.drawableCount, 134);
  eq('coreSource.text → 默认映射 13 条', textAdapter.paramMap.length, HIYORI_DEFAULT_MAP_ENTRIES);
  check('coreSource.text → Core 版本 > 0', (textAdapter.coreVersion >>> 0) > 0, `v=${textAdapter.coreVersion}`);
  drive(textAdapter, { mouthOpen: 1 }, 80);
  check('coreSource.text → 口型真的写进 Core', textAdapter.getParameterValue('ParamMouthOpenY') > 0.95,
    `v=${textAdapter.getParameterValue('ParamMouthOpenY')}`);
  await textAdapter.dispose();

  // 6.3 base64（带 data URL 前缀，模拟打包传输）
  const base64 = Buffer.from(coreText, 'utf8').toString('base64');
  const b64Adapter = new Live2DAdapter({
    live2d: { enabled: true, coreSource: { type: 'base64', base64: `data:text/javascript;base64,${base64}` } },
  });
  await b64Adapter.init({ canvas: createMockCanvas(), width: 600, height: 800, dpr: 1 });
  await b64Adapter.load({ ...BUNDLE_BASE(), forceCoreReload: true });
  eq('coreSource.base64 → loaded = true', b64Adapter.loaded, true);
  eq('coreSource.base64 → coreSourceType = "base64"', b64Adapter.getInfo().coreSourceType, 'base64');
  contains('coreSource.base64 → label 是 inline:base64(...)', b64Adapter.getInfo().coreSourceLabel, 'inline:base64(');
  eq('coreSource.base64 → Hiyori drawable = 134', b64Adapter.drawableCount, 134);
  check('coreSource.base64 → Core 版本 > 0', (b64Adapter.coreVersion >>> 0) > 0, `v=${b64Adapter.coreVersion}`);
  drive(b64Adapter, { mouthOpen: 1 }, 60);
  check('coreSource.base64 → 口型真的写进 Core', b64Adapter.getParameterValue('ParamMouthOpenY') > 0.9,
    `v=${b64Adapter.getParameterValue('ParamMouthOpenY')}`);
  await b64Adapter.dispose();

  // 6.4 坏 base64：可读错误，不是无意义的 TypeError
  //     forceCoreReload：不然会命中已加载的 Core 缓存，根本走不到解码
  const badB64 = new Live2DAdapter({ live2d: { enabled: true, coreSource: { type: 'base64', base64: '这不是 base64!!' } } });
  await badB64.init({ canvas: createMockCanvas(), width: 600, height: 800, dpr: 1 });
  const badB64Error = await loadError(badB64, { ...BUNDLE_BASE(), forceCoreReload: true });
  check('坏 base64 时 load 抛可读错误', badB64Error instanceof Error, fmt(badB64Error));
  contains('坏 base64 的错误里提到 base64 字符问题', badB64Error && badB64Error.message, 'base64');
  eq('坏 base64 后 loaded = false', badB64.loaded, false);
  await badB64.dispose();

  // 6.5 不存在的 path：错误里带路径（不是「未启用」）
  const missingPath = new Live2DAdapter({
    live2d: { enabled: true, coreSource: { type: 'path', path: join(ROOT, 'assets', 'live2d-core', '__missing_core__.js') } },
  });
  await missingPath.init({ canvas: createMockCanvas(), width: 600, height: 800, dpr: 1 });
  const missingPathError = await loadError(missingPath, { ...BUNDLE_BASE(), forceCoreReload: true });
  check('路径不存在时报 Core 加载错误（不是未启用）',
    missingPathError !== null && missingPathError.code !== LIVE2D_NOT_ENABLED_CODE, `code=${missingPathError && missingPathError.code}`);
  contains('缺 Core 的错误里带上了路径', missingPathError && missingPathError.message, '__missing_core__.js');
  eq('缺 Core 文件后 loaded = false', missingPath.loaded, false);
  await missingPath.dispose();
}

// ────────────────────────────── 7. paramMap 覆盖语义 ──────────────────────────────

async function testParamMapOverrides() {
  section('7. paramMap：只覆盖给出的键、按键整体替换、未知参数跳过并计数');
  resetHiddenFlagEnv();

  // 7.1 纯函数层（不需要 Core）
  const hiyoriModel3 = JSON.parse(await readFile(MODEL3_PATH, 'utf8'));
  const baseMap = buildParamMapWithOverrides(hiyoriModel3, {}).map;
  eq('纯函数：默认映射 13 条', baseMap.length, HIYORI_DEFAULT_MAP_ENTRIES);
  const oneKey = buildParamMapWithOverrides(hiyoriModel3, { paramMap: { lookX: ['ParamAngleZ'] } });
  eq('纯函数：只覆盖 lookX 后剩 11 条（移除 3 + 新增 1）', oneKey.map.length, 11);
  deepEq('纯函数：overriddenKeys 只有 lookX', oneKey.overriddenKeys, ['lookX']);
  eq('纯函数：removedEntries = 3', oneKey.removedEntries, 3);
  check('纯函数：lookX 现在指向 ParamAngleZ', oneKey.map.some((e) => e.from === 'lookX' && e.to === 'ParamAngleZ'));
  check('纯函数：旧的 lookX → ParamAngleX 已被移除',
    !oneKey.map.some((e) => e.from === 'lookX' && e.to === 'ParamAngleX'));
  check('纯函数：其它通道没被动（mouthOpen 还在）', oneKey.map.some((e) => e.from === 'mouthOpen'));
  check('纯函数：未知参数不在构建期抛错', buildParamMapWithOverrides(hiyoriModel3, { paramMap: { lookX: ['NoSuchParam'] } }).map
    .some((e) => e.to === 'NoSuchParam'));
  eq('纯函数：paramMap 值为 null → 删除该通道（11 条）',
    buildParamMapWithOverrides(hiyoriModel3, { paramMap: { lookY: null } }).map.length, 11);
  eq('纯函数：paramMap 空对象 → 不改（13 条）',
    buildParamMapWithOverrides(hiyoriModel3, { paramMap: {} }).map.length, HIYORI_DEFAULT_MAP_ENTRIES);

  // 7.2 真模型：改映射后"驱动的参数名确实变了"
  const { adapter, ctx } = await bootAdapter(enabledOptions({
    live2d: {
      enabled: true,
      corePath: CORE_PATH,
      paramMap: {
        lookX: ['ParamAngleZ'],          // 原来映射 ParamAngleX / ParamEyeBallX / ParamBodyAngleX
        lookY: ['ParamAngleY'],          // 原来映射 ParamAngleY(-1) / ParamEyeBallY(-1)，这里只剩一条且不带 sign
      },
    },
  }));

  eq('paramMap 覆盖后映射条数 = 10', adapter.paramMap.length, 10);
  deepEq('覆盖的键被记录（overriddenKeys）', adapter.paramMapOverrides, ['lookX', 'lookY']);
  eq('被覆盖掉的原条目数 = 5（lookX 3 + lookY 2）', adapter.mappingStats.removedEntriesByOverride, 5);
  eq('覆盖后没有未知参数', adapter.mappingStats.unknown, 0);
  eq('mappingStats.source = "paramMap"', adapter.mappingStats.source, 'paramMap');
  check('lookX → ParamAngleZ 生效', adapter.paramMap.some((e) => e.from === 'lookX' && e.to === 'ParamAngleZ'));
  check('lookX → ParamAngleX 已被移除', !adapter.paramMap.some((e) => e.from === 'lookX' && e.to === 'ParamAngleX'));
  check('lookX → ParamEyeBallX 已被移除', !adapter.paramMap.some((e) => e.from === 'lookX' && e.to === 'ParamEyeBallX'));
  check('lookY → ParamEyeBallY 已被移除', !adapter.paramMap.some((e) => e.from === 'lookY' && e.to === 'ParamEyeBallY'));
  check('没给出的键不受影响：mouthOpen 仍是 ParamMouthOpenY',
    adapter.paramMap.some((e) => e.from === 'mouthOpen' && e.to === 'ParamMouthOpenY'));
  check('没给出的键不受影响：eyeBlink 仍映射双眼',
    adapter.paramMap.filter((e) => e.from === 'eyeBlink').length === 2);
  check('没给出的键不受影响：mood 仍映射 ParamMouthForm',
    adapter.paramMap.some((e) => e.from === 'mood' && e.to === 'ParamMouthForm'));
  check('没给出的键不受影响：time 仍映射 ParamBreath',
    adapter.paramMap.some((e) => e.from === 'time' && e.to === 'ParamBreath'));

  // 驱动 lookX=1：ParamAngleZ 应该动，ParamAngleX 不应该是 ±30（映射已被替换）
  drive(adapter, { lookX: 1, lookY: 1, mouthOpen: 0.5 }, 140);
  const angleZ = adapter.getParameterValue('ParamAngleZ');
  const angleX = adapter.getParameterValue('ParamAngleX');
  const angleY = adapter.getParameterValue('ParamAngleY');
  const eyeBallX = adapter.getParameterValue('ParamEyeBallX');
  const eyeBallY = adapter.getParameterValue('ParamEyeBallY');
  check('lookX 驱动的新参数 ParamAngleZ 收敛到 ~30', angleZ > 29, `v=${angleZ}`);
  near('旧的 ParamAngleX 不再被驱动（停在默认 0）', angleX, 0, 1e-6);
  near('旧的 ParamEyeBallX 不再被驱动（停在默认 0）', eyeBallX, 0, 1e-6);
  check('lookY 只剩一条映射且 sign 回到默认 → ParamAngleY 收敛到 ~+30', angleY > 29, `v=${angleY}`);
  near('旧的 ParamEyeBallY 不再被驱动（停在默认 0）', eyeBallY, 0, 1e-6);
  check('同一次驱动里口型仍然工作（只覆盖给出的键）', adapter.getParameterValue('ParamMouthOpenY') > 0.45,
    `v=${adapter.getParameterValue('ParamMouthOpenY')}`);
  const callsBeforeOverride = ctx.drawCalls;
  adapter.render();
  check('覆盖映射后渲染仍然出图（>1000 次绘制）', ctx.drawCalls - callsBeforeOverride > 1000,
    `${ctx.drawCalls - callsBeforeOverride}`);
  eq('覆盖映射后渲染坐标没有 NaN', ctx.badArgs.length, 0);
  await adapter.dispose();

  // 7.3 映射到不存在的参数：跳过 + 计数 + 不崩
  const { adapter: unknownAdapter, ctx: unknownCtx } = await bootAdapter(enabledOptions({
    live2d: {
      enabled: true,
      corePath: CORE_PATH,
      paramMap: { lookX: ['Param_Does_Not_Exist_1'], lookY: ['Param_Does_Not_Exist_2'] },
    },
  }));
  eq('未知参数不影响加载成功', unknownAdapter.loaded, true);
  eq('unknownParamCount = 2', unknownAdapter.unknownParamCount, 2);
  eq('mappingStats.unknown = 2', unknownAdapter.mappingStats.unknown, 2);
  eq('映射条数 10，其中 resolved = 8（10 - 2 个未知）', unknownAdapter.mappingStats.resolved, 8);
  deepEq('mappingStats.unknownIds 记录具体名字', unknownAdapter.mappingStats.unknownIds,
    ['Param_Does_Not_Exist_1', 'Param_Does_Not_Exist_2']);
  eq('missingParams 里也是这两个', unknownAdapter.missingParams.size, 2);
  check('unknownIds 与 missingParams 一致',
    unknownAdapter.mappingStats.unknownIds.every((id) => unknownAdapter.missingParams.has(id)));
  check('warnings 里说明了「找不到，已跳过」',
    unknownAdapter.warnings.some((w) => w.includes('找不到') && w.includes('Param_Does_Not_Exist_1')),
    JSON.stringify(unknownAdapter.warnings));
  drive(unknownAdapter, { lookX: 1, lookY: 1 }, 100);
  near('未知映射不会让旧的 ParamAngleX 被动（停在默认 0）', unknownAdapter.getParameterValue('ParamAngleX'), 0, 1e-6);
  const callsBefore = unknownCtx.drawCalls;
  unknownAdapter.render();
  check('未知映射下渲染仍然出图（>1000 次绘制）', unknownCtx.drawCalls - callsBefore > 1000,
    `${unknownCtx.drawCalls - callsBefore}`);
  eq('未知映射下渲染坐标没有 NaN', unknownCtx.badArgs.length, 0);
  await unknownAdapter.dispose();

  // 7.4 paramMap 值非法：可读错误（不是静默忽略）
  const badParamMap = new Live2DAdapter({ live2d: { enabled: true, corePath: CORE_PATH, paramMap: 'lookX=ParamAngleX' } });
  await badParamMap.init({ canvas: createMockCanvas(), width: 600, height: 800, dpr: 1 });
  const badParamMapError = await loadError(badParamMap, BUNDLE_BASE());
  check('paramMap 不是对象时 load 抛可读错误', badParamMapError instanceof Error, fmt(badParamMapError));
  eq('paramMap 类型错误的 code', badParamMapError && badParamMapError.code, 'LIVE2D_BAD_PARAM_MAP');
  contains('paramMap 类型错误提示了正确写法', badParamMapError && badParamMapError.message, 'paramMap 必须是对象');
  await badParamMap.dispose();
}

// ────────────────────────────── 8. 优先级与合并 ──────────────────────────────

function testPrecedence() {
  section('8. 三个入口的优先级：load > options > global > env > config（纯函数层）');

  const pathA = { type: 'path', path: 'A.js' };
  const pathB = { type: 'path', path: 'B.js' };

  // load 最高：load 的 enabled:false 压过 options 的 true
  const s1 = resolveLive2DConfig({
    options: { live2d: { enabled: true, corePath: 'A.js' } },
    bundle: { live2d: { enabled: false } },
    env: {}, globalObject: {},
  });
  eq('load.enabled=false 压过 options.enabled=true', s1.enabled, false);
  eq('决策来源记为 "load"', s1.enabledSource, 'load');

  // options 压过 global
  const s2 = resolveLive2DConfig({
    options: { live2d: { enabled: false } },
    bundle: {},
    env: {},
    globalObject: { [LIVE2D_GLOBAL_KEY]: { enabled: true, corePath: 'G.js' } },
  });
  eq('options.enabled=false 压过 global.enabled=true', s2.enabled, false);
  eq('决策来源记为 "options"', s2.enabledSource, 'options');

  // global 压过 env
  const s3 = resolveLive2DConfig({
    options: {},
    bundle: {},
    env: { [LIVE2D_ENV_VAR]: JSON.stringify({ enabled: false }) },
    globalObject: { [LIVE2D_GLOBAL_KEY]: { enabled: true, corePath: 'G.js' } },
  });
  eq('global.enabled=true 压过 env.enabled=false', s3.enabled, true);
  eq('决策来源记为 "global"', s3.enabledSource, 'global');

  // env 压过 config 字符串
  const s4 = resolveLive2DConfig({
    options: { live2dConfig: JSON.stringify({ enabled: true, corePath: 'C.js' }) },
    bundle: {},
    env: { [LIVE2D_ENV_VAR]: JSON.stringify({ enabled: false }) },
    globalObject: {},
  });
  eq('env.enabled=false 压过 config.enabled=true', s4.enabled, false);
  eq('决策来源记为 "env"', s4.enabledSource, 'env');

  // 没有任何显式布尔：给了 coreSource 就算开
  const s5 = resolveLive2DConfig({
    options: { live2d: { coreSource: pathA } }, bundle: {}, env: {}, globalObject: {},
  });
  eq('只给 coreSource → enabled = true', s5.enabled, true);
  eq('只给 coreSource → enabledBy = "core-source"', s5.enabledBy, 'core-source');
  eq('只给 coreSource → enabledSource = "options"', s5.enabledSource, 'options');

  // 字段逐层合并：高层只给 coreSource 时，低层给的 paramMap 仍然生效
  const s6 = resolveLive2DConfig({
    options: {
      live2d: { enabled: true, paramMap: { lookX: ['ParamAngleZ'] } },
      live2dConfig: JSON.stringify({ paramMap: { mouthOpen: ['ParamMouthOpenY'] } }),
    },
    bundle: { live2d: { coreSource: pathB } },
    env: {}, globalObject: {},
  });
  deepEq('coreSource 来自 load 层', s6.coreSource, pathB);
  deepEq('paramMap 来自 options 层（整体替换低层的）', s6.paramMap, { lookX: ['ParamAngleZ'] });
  eq('合并后 enabled 仍为 true', s6.enabled, true);

  // 显式关闭 + 更高优先级给了 Core：要留下告警，别让排错无解
  const s7 = resolveLive2DConfig({
    options: { live2d: { enabled: false } },
    bundle: { live2d: { coreSource: pathA } },
    env: {}, globalObject: {},
  });
  eq('enabled=false 优先', s7.enabled, false);
  check('告警里说明显式关闭压过了更高优先级的 coreSource',
    s7.warnings.some((w) => w.includes('覆盖') && w.includes('coreSource')), JSON.stringify(s7.warnings));

  // 非布尔 enabled：忽略 + 告警，不崩
  const s8 = resolveLive2DConfig({
    options: {},
    bundle: {},
    env: { [LIVE2D_ENV_VAR]: JSON.stringify({ enabled: 'maybe' }) },
    globalObject: {},
  });
  eq('enabled 非布尔值时不算开启', s8.enabled, false);
  check('enabled 非布尔值留下告警', s8.warnings.some((w) => w.includes('enabled')), JSON.stringify(s8.warnings));

  // coreSource 非法：不抛进程级异常，只是 enabled 决策 + coreSourceError
  const s9 = resolveLive2DConfig({
    options: { live2d: { enabled: true, coreSource: { type: 'magic' } } },
    bundle: {}, env: {}, globalObject: {},
  });
  eq('非法 coreSource 时 enabled 仍按显式布尔', s9.enabled, true);
  check('非法 coreSource 记录在 coreSourceError', !!s9.coreSourceError, fmt(s9.coreSourceError));

  // 静态门面
  eq('Live2DAdapter.isEnabled({ live2d: { enabled: true } }) = true',
    Live2DAdapter.isEnabled({ live2d: { enabled: true } }), true);
  eq('Live2DAdapter.isEnabled({}) = false', Live2DAdapter.isEnabled({}), false);

  // 错误工厂
  const created = createNotEnabledError({ enabledSource: 'none', configError: '坏 JSON' });
  eq('createNotEnabledError().code', created.code, LIVE2D_NOT_ENABLED_CODE);
  contains('createNotEnabledError() 带 configError 说明', created.message, '坏 JSON');
  eq('createNotEnabledError().enabled = false', created.enabled, false);
}

// ────────────────────────────── 9. 兼容与收尾 ──────────────────────────────

async function testBackCompatAndCleanup() {
  section('9. 兼容：老写法（load 里直接给 corePath）仍然可用，且不影响默认关闭');

  // 老写法：没有 enabled 字段，但显式给了 corePath —— 属于入口 a，应当可用
  const { adapter } = await bootAdapter({}, { corePath: CORE_PATH });
  eq('老写法 load({corePath}) → loaded = true', adapter.loaded, true);
  eq('老写法 enabledSource = "load"', adapter.getInfo().enabledSource, 'load');
  eq('老写法 enabledBy = "core-source"', adapter.getInfo().enabledBy, 'core-source');
  eq('老写法 coreSourceType = "path"', adapter.getInfo().coreSourceType, 'path');
  drive(adapter, { mouthOpen: 1 }, 60);
  check('老写法口型仍然工作', adapter.getParameterValue('ParamMouthOpenY') > 0.9,
    `v=${adapter.getParameterValue('ParamMouthOpenY')}`);

  // bundle.params（卡片整体替换）与 paramMap（按键覆盖）叠加
  const { adapter: mix } = await bootAdapter({}, {
    corePath: CORE_PATH,
    params: {
      mouthOpen: 'ParamMouthOpenY',
      eyeBlink: ['ParamEyeLOpen', 'ParamEyeROpen'],
      lookX: ['ParamAngleX'],
    },
    live2d: { paramMap: { lookX: ['ParamAngleZ'] } },
  });
  check('params + paramMap 叠加后 lookX 指向 ParamAngleZ',
    mix.paramMap.some((e) => e.from === 'lookX' && e.to === 'ParamAngleZ'));
  eq('params 给的其它通道保留（4 条：口型 1 + 眨眼 2 + 覆盖后视线 1）', mix.paramMap.length, 4);
  eq('叠加后没有未知参数', mix.mappingStats.unknown, 0);
  await mix.dispose();

  await adapter.dispose();
  eq('dispose 后 getInfo().loaded = false', adapter.getInfo().loaded, false);
  const afterDispose = await loadError(adapter, { ...BUNDLE_BASE(), corePath: CORE_PATH });
  contains('dispose 后 load 抛「已 dispose」', afterDispose && afterDispose.message, 'dispose');

  // 收尾：确保没把环境变量 / 全局变量泄漏给同进程的其它用例
  resetHiddenFlagEnv();
  eq('收尾后环境变量已清空', process.env[LIVE2D_ENV_VAR], undefined);
  eq('收尾后全局变量已清空', globalThis[LIVE2D_GLOBAL_KEY], undefined);
  eq('收尾后新实例仍是默认关闭', new Live2DAdapter().getInfo().enabled, false);

  check('DEFAULT_PARAM_MAP 仍是公开的内置默认表', Array.isArray(DEFAULT_PARAM_MAP) && DEFAULT_PARAM_MAP.length > 0,
    `${DEFAULT_PARAM_MAP.length}`);
}

// ────────────────────────────── main ──────────────────────────────

async function main() {
  const started = Date.now();
  console.log('自研引擎 · Live2D 隐蔽参数（启用机制）无头验证');
  console.log(`  node ${process.version} · 真 Cubism Core + 真 Hiyori · 零第三方依赖`);
  console.log(`  Core : ${CORE_PATH}`);
  console.log(`  Model: ${MODEL3_PATH}`);

  // 缺文件时断言会以很奇怪的方式失败，先确认在
  const coreBytes = await readFile(CORE_PATH);
  const mocBytes = await readFile(join(MODEL_DIR, 'Hiyori.moc3'));
  console.log(`  Core 文件：${coreBytes.length} bytes · moc3：${mocBytes.length} bytes`);

  await testDefaultOff();
  await testEntryConstructor();
  await testEntryLoadParams();
  await testEntryGlobalAndEnv();
  await testEntryConfigString();
  await testCoreSources();
  await testParamMapOverrides();
  testPrecedence();
  await testBackCompatAndCleanup();

  await sleep(10); // 给 Core 的异步收尾一点时间，避免进程退出时误报未捕获异常

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const elapsed = Date.now() - started;
  console.log('\n──────────────────────────────────────────────');
  console.log(`结果：${passed} 通过 / ${failed} 失败（共 ${results.length} 条断言，耗时 ${elapsed} ms）`);
  if (failed === 0) {
    console.log('全绿：默认关闭成立、三个入口可用、path/text/base64 都能跑、paramMap 只覆盖给出的键 ✔');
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
