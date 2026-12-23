#!/usr/bin/env node
/**
 * 自研引擎 · Live2D 后端无头验证（真 Cubism Core + 真 Hiyori 模型）
 *
 * 跑法：
 *   cd engine
 *   node test/live2d.mjs
 *
 * 和 test/headless.mjs 的思路一致：不引 jsdom、不引浏览器，用记录型 mock canvas
 * 验证「链路正确、数值合法、状态正确」，像素级外观交给 test/live2d.html + 截图。
 *
 * 本测试的重点是**口型真的动了**：
 *   用 `adapter.snapshotVertices()` 在 mouthOpen=0 / 1 / 回 0 三个时刻抓 Core 算出来的
 *   顶点快照，断言「顶点确有可测量变化（>1e-4 模型单位，且集中在嘴部少量 drawable）」
 *   并且「回到 0 后网格复原」——是核心算出来的，不是我们嘴里说说。
 *
 * 2026-12-15 新增 §6：语义情绪 setEmotion（9 词 + 别名 / `.exp3` Add·Multiply·Overwrite / 标准表情参数兜底 /
 * 权重与 3s 自动衰减 / 无参数与未知名字降级 / 切换无残留）。205 条断言。
 *
 * 任何断言失败 → exit code 1。
 */
import { readFile, stat, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { ParameterBus } from '../src/core/parameter-bus.js';
import { Engine } from '../src/core/engine.js';
import { CAP } from '../src/core/adapter.js';
import {
  Live2DAdapter,
  DEFAULT_PARAM_MAP,
  MOOD_TABLE,
  LIVE2D_CAPS,
  LIVE2D_EMOTIONS,
  LIVE2D_EMOTION_DEFAULTS,
  normalizeLive2DEmotion,
  buildLive2DEmotionPlans,
} from '../src/adapters/live2d.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CORE_PATH = join(ROOT, 'assets', 'live2d-core', 'live2dcubismcore.min.js');
const MODEL_DIR = join(ROOT, 'assets', 'live2d-hiyori');
const MODEL3_PATH = join(MODEL_DIR, 'Hiyori.model3.json');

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
 * 记录型 2D context：
 *   - 统计每个方法调用次数（证明真的在画）
 *   - 所有数值参数必须是有限数（证明 Core 算出来的网格没有 NaN）
 *   - drawImage 单独计数，并检查除图片外的参数
 */
function createMockContext() {
  const ctx = {
    globalAlpha: 1, lineWidth: 1, fillStyle: '#000', strokeStyle: '#000',
    imageSmoothingEnabled: false, imageSmoothingQuality: 'low',
  };
  const methodCalls = Object.create(null);
  const badArgs = [];
  const images = [];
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
  for (const name of ['createLinearGradient', 'createRadialGradient']) {
    ctx[name] = (...args) => { record(name, args); return { addColorStop() {} }; };
  }
  ctx.drawImage = (img, ...args) => {
    drawCalls++;
    drawImages++;
    images.push(img);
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
    images: { get: () => images },
  });
  return ctx;
}

function createMockCanvas(width = 600, height = 800) {
  const ctx = createMockContext();
  return {
    width,
    height,
    ctx,
    getContext(type) { return type === '2d' ? ctx : null; },
  };
}

/** mock 图片：node 里没有 Image / PNG 解码，用 2048² 的占位对象走通贴图分支 */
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

function within(label, actual, low, high) {
  const ok = typeof actual === 'number' && Number.isFinite(actual) && actual >= low && actual <= high;
  return check(label, ok, `期望 [${low}, ${high}]，实际 ${fmt(actual)}`);
}

function section(title) {
  console.log(`\n${title}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ────────────────────────────── 1. 缺 Core 的降级 ──────────────────────────────

async function testMissingCore() {
  section('1. BYO Core：缺失时的可读错误（不白屏、不静默失败）');

  const adapter = new Live2DAdapter();
  eq('适配器 name = "live2d"', adapter.name, 'live2d');

  const infoBefore = adapter.getInfo();
  eq('load 前 getInfo().loaded = false', infoBefore.loaded, false);
  eq('getInfo().caps = CAP.MESH | CAP.TEXTURE_SWAP', infoBefore.caps, CAP.MESH | CAP.TEXTURE_SWAP);
  eq('CAP.MESH | CAP.TEXTURE_SWAP 位值 = 9', CAP.MESH | CAP.TEXTURE_SWAP, 9);
  eq('LIVE2D_CAPS 与 getInfo().caps 一致', LIVE2D_CAPS, infoBefore.caps);

  let initError = null;
  try { await new Live2DAdapter().init({}); } catch (err) { initError = err; }
  check('缺 canvas 时 init 抛错（不静默白屏）', initError instanceof Error, fmt(initError));

  const canvas = createMockCanvas();
  await adapter.init({ canvas, width: 600, height: 800, dpr: 1 });

  // 必须放在「第一次成功加载 Core」之前：否则会命中 Core 缓存，测不到缺文件分支
  let loadError = null;
  try {
    await adapter.load({
      corePath: join(ROOT, 'assets', 'live2d-core', '__missing_core__.min.js'),
      model3Path: MODEL3_PATH,
    });
  } catch (err) {
    loadError = err;
  }
  check('缺 Core 文件时 load 抛错（而不是加载成功）', loadError instanceof Error, fmt(loadError));
  check('错误信息是可读的（提到 Live2D Cubism Core / 自备运行时）',
    !!loadError && /Cubism Core/i.test(loadError.message) && /运行时/.test(loadError.message),
    loadError && loadError.message);
  check('错误信息带上了用户需要的放置说明（assets/live2d-core 或文档）',
    !!loadError && /assets[\\/]live2d-core|LIVE2D_RUNTIME/.test(loadError.message),
    loadError && loadError.message);
  eq('加载失败后 loaded 仍为 false', adapter.loaded, false);
}

// ────────────────────────────── 2. 真 Core + 真模型 ──────────────────────────────

async function loadHiyori(adapter, extra = {}) {
  const canvas = createMockCanvas();
  await adapter.init({ canvas, width: 600, height: 800, dpr: 1 });
  await adapter.load({
    corePath: CORE_PATH,
    model3Path: MODEL3_PATH,
    baseDir: MODEL_DIR,
    images: createMockImages(2),
    ...extra,
  });
  return { canvas, ctx: canvas.ctx };
}

async function testRealModel() {
  section('2. 真 Cubism Core + 真 Hiyori：解析、参数、贴图引用');

  const adapter = new Live2DAdapter();
  const { ctx } = await loadHiyori(adapter);

  check('load 后 loaded = true', adapter.loaded === true, fmt(adapter.loaded));
  check('getInfo().loaded 跟随 load', adapter.getInfo().loaded === true);
  check('拿到了 Core 命名空间', !!adapter.core && typeof adapter.core.Moc.fromArrayBuffer === 'function');

  const coreVersion = adapter.coreVersion >>> 0;
  check('Core 版本可用（csmGetVersion > 0）', coreVersion > 0, `coreVersion=${adapter.coreVersion}`);
  console.log(`      Core 版本：0x${coreVersion.toString(16)}（Cubism Core 06.00.0001）· 就绪耗时 ${adapter.coreReadyMs} ms`);
  check('Core ready 就绪发生在 5s 内（异步初始化被正确等待）', adapter.coreReadyMs >= 0 && adapter.coreReadyMs < 5000, `${adapter.coreReadyMs} ms`);

  check('moc 解析成功（adapter.moc 非空）', !!adapter.moc, fmt(adapter.moc));
  check('model 创建成功（adapter.model 非空）', !!adapter.model, fmt(adapter.model));
  check('drawable 数 > 0', adapter.drawableCount > 0, `drawableCount=${adapter.drawableCount}`);
  check('parameter 数 > 0', adapter.parameterCount > 0, `parameterCount=${adapter.parameterCount}`);
  eq('Hiyori 的 drawable 数 = 134', adapter.drawableCount, 134);
  eq('Hiyori 的 parameter 数 = 70', adapter.parameterCount, 70);
  eq('Hiyori 没有 offscreen（offscreenCount = 0）', adapter.offscreenCount, 0);
  console.log(`      drawables=${adapter.drawableCount} parameters=${adapter.parameterCount} parts=${adapter.partCount} offscreens=${adapter.offscreenCount}`);

  const mouthIdx = adapter.paramIndex.get('ParamMouthOpenY');
  check('parameter 里能找到 ParamMouthOpenY（按名字查找）', mouthIdx !== undefined, `index=${mouthIdx}`);
  within('ParamMouthOpenY 的 index 合理', mouthIdx, 0, adapter.parameterCount - 1);
  const range = adapter.getParameterRange('ParamMouthOpenY');
  check('ParamMouthOpenY 范围是 [0,1]', range && range.min === 0 && range.max === 1, fmt(range));

  check('model3.json Textures 引用读到 2 张', adapter.texturePaths.length === 2, JSON.stringify(adapter.texturePaths));
  check('Textures[0] 指向 Hiyori.2048/texture_00.png', adapter.texturePaths[0] === 'Hiyori.2048/texture_00.png', fmt(adapter.texturePaths[0]));
  check('Textures[1] 指向 Hiyori.2048/texture_01.png', adapter.texturePaths[1] === 'Hiyori.2048/texture_01.png', fmt(adapter.texturePaths[1]));
  eq('node 下注入的 2 张 mock 贴图都接上了', adapter.textures.filter(Boolean).length, 2);
  eq('texture 文件在磁盘上存在（texture_00）', (await stat(join(MODEL_DIR, 'Hiyori.2048', 'texture_00.png'))).isFile(), true);
  eq('moc3 文件在磁盘上存在', (await stat(join(MODEL_DIR, 'Hiyori.moc3'))).isFile(), true);

  // 参数映射：Groups.LipSync / EyeBlink 被尊重
  const mapFroms = adapter.paramMap.map((e) => `${e.from}->${e.to}`);
  check('参数映射里有 mouthOpen -> ParamMouthOpenY', mapFroms.includes('mouthOpen->ParamMouthOpenY'), JSON.stringify(mapFroms));
  check('参数映射里有 eyeBlink -> ParamEyeLOpen', mapFroms.includes('eyeBlink->ParamEyeLOpen'), JSON.stringify(mapFroms));
  check('参数映射里有 eyeBlink -> ParamEyeROpen', mapFroms.includes('eyeBlink->ParamEyeROpen'), JSON.stringify(mapFroms));
  check('参数映射里有 lookX -> ParamAngleX', mapFroms.includes('lookX->ParamAngleX'), JSON.stringify(mapFroms));
  check('参数映射里有 lookY -> ParamAngleY', mapFroms.includes('lookY->ParamAngleY'), JSON.stringify(mapFroms));
  check('参数映射里有 time -> ParamBreath', mapFroms.includes('time->ParamBreath'), JSON.stringify(mapFroms));
  check('参数映射里有 mood -> ParamMouthForm', mapFroms.includes('mood->ParamMouthForm'), JSON.stringify(mapFroms));
  eq('Hiyori 上所有映射参数都能在模型里找到（missingParams 为空）', adapter.missingParams.size, 0);

  // model3.json 的分组确实是官方声明的
  const lipGroup = adapter.model3.Groups.find((g) => g.Name === 'LipSync');
  check('model3.json Groups.LipSync 声明了 ParamMouthOpenY', !!lipGroup && lipGroup.Ids.includes('ParamMouthOpenY'), fmt(lipGroup));
  check('默认映射表 DEFAULT_PARAM_MAP 非空且含 mouthOpen', DEFAULT_PARAM_MAP.some((e) => e.from === 'mouthOpen'));
  check('MOOD_TABLE 覆盖 neutral/happy/angry/sad',
    ['neutral', 'happy', 'angry', 'sad'].every((m) => MOOD_TABLE[m]), Object.keys(MOOD_TABLE).join(','));

  // 第一帧已经 update 过，网格是有效数
  const first = adapter.snapshotVertices();
  check('model.update 后顶点快照非空', first.length === adapter.drawableCount, `${first.length}`);
  let nan = 0;
  for (const arr of first) for (const v of arr) if (!Number.isFinite(v)) nan++;
  eq('第一帧网格没有 NaN/Infinity', nan, 0);

  await adapter.dispose();
}

// ────────────────────────────── 3. 口型：顶点真的动 ──────────────────────────────

async function testMouthMovesVertices() {
  section('3. 口型证明：mouthOpen → ParamMouthOpenY → drawables.vertexPositions 可测量变化');

  // 这个实例只映射 mouthOpen → ParamMouthOpenY，排除呼吸/视线等其它参数干扰，
  // 这样"回 0 后网格复原"才能作为因果证据。
  const adapter = new Live2DAdapter();
  const { ctx } = await loadHiyori(adapter, {
    params: [{ from: 'mouthOpen', to: 'ParamMouthOpenY', mode: 'unit' }],
  });
  eq('自定义卡片 params 覆盖默认映射（只剩 1 条）', adapter.paramMap.length, 1);
  eq('覆盖后的映射就是 mouthOpen -> ParamMouthOpenY', adapter.paramMap[0].to, 'ParamMouthOpenY');

  const step = (params, n = 1) => {
    for (let i = 0; i < n; i++) adapter.update(16, params);
  };

  // A：闭嘴
  step({ mouthOpen: 0 }, 40);
  near('闭嘴时 ParamMouthOpenY ≈ 0', adapter.getParameterValue('ParamMouthOpenY'), 0, 1e-3);
  const closed = adapter.snapshotVertices();
  const callsBeforeRender = ctx.drawCalls;
  adapter.render();
  const stats = adapter.renderStats;
  check('render 产生真实绘制调用（逐三角形贴图）', ctx.drawCalls - callsBeforeRender > 1000,
    `本帧 drawCalls=${ctx.drawCalls - callsBeforeRender}`);
  eq('render 后坐标没有 NaN / Infinity', ctx.badArgs.length, 0);
  check('一帧画出的三角形 > 1000（Hiyori 网格 2822 顶点 / 10278 索引）', stats.triangles > 1000, `triangles=${stats.triangles}`);
  check('有 drawable 被实际描画（>100）', stats.drawn > 100, `drawn=${stats.drawn}`);
  check('带遮罩的 drawable 走了"简单裁切"降级路径（>0）', stats.masked + stats.skippedMasked > 0,
    `masked=${stats.masked}, skippedMasked=${stats.skippedMasked}`);
  eq('drawable 遍历总数与模型一致', stats.drawables, adapter.drawableCount);
  console.log(`      渲染：triangles=${stats.triangles} drawn=${stats.drawn} masked=${stats.masked} skippedMasked=${stats.skippedMasked} noTexture=${stats.skippedNoTexture}`);

  // B：张嘴
  step({ mouthOpen: 1 }, 60);
  const openValue = adapter.getParameterValue('ParamMouthOpenY');
  check('张嘴后 ParamMouthOpenY 收敛到 ~1（总线值真的写进了 Core 参数）', openValue > 0.95, `value=${openValue}`);
  const opened = adapter.snapshotVertices();
  const diff = adapter.diffVertices(closed, opened);

  console.log(`      顶点差异：changedVertices=${diff.changedVertices} maxDelta=${diff.maxDelta.toFixed(6)} 模型单位`
    + ` 涉及 drawable=${diff.changedDrawables.length}`);
  for (const item of diff.changedDrawables.slice(0, 8)) {
    console.log(`        - #${item.index} ${item.id}: ${item.changed} 顶点变化，maxΔ=${item.maxDelta.toFixed(6)}`);
  }

  check('张嘴让顶点数量级上发生了变化（>100 个顶点分量变化）', diff.changedVertices > 100,
    `changedVertices=${diff.changedVertices}`);
  check('顶点变化幅度可测量（maxDelta > 1e-4 模型单位）', diff.maxDelta > 1e-4,
    `maxDelta=${diff.maxDelta}`);
  check('变化集中在少量 drawable（1..20 个，不是整张模型在乱动）',
    diff.changedDrawables.length >= 1 && diff.changedDrawables.length <= 20,
    `changedDrawables=${diff.changedDrawables.length}`);
  check('发生变化的 drawable 都在嘴部区域（bbox 中心 |x|<0.15 且 y>0.2）',
    diff.changedDrawables.every((item) => {
      const v = adapter.model.drawables.vertexPositions[item.index];
      let sx = 0, sy = 0, n = 0;
      for (let k = 0; k < v.length; k += 2) { sx += v[k]; sy += v[k + 1]; n++; }
      return n > 0 && Math.abs(sx / n) < 0.15 && sy / n > 0.2;
    }),
    JSON.stringify(diff.changedDrawables.map((d) => d.id)));

  // C：回到闭嘴，网格应复原（证明变化由口型参数驱动，而不是随机抖动）
  step({ mouthOpen: 0 }, 60);
  const closedAgain = adapter.snapshotVertices();
  const revertDiff = adapter.diffVertices(closed, closedAgain);
  check('mouthOpen 回 0 后网格复原（与闭嘴快照 maxΔ < 1e-5）', revertDiff.maxDelta < 1e-5,
    `maxDelta=${revertDiff.maxDelta}`);
  check('复原后 ParamMouthOpenY 回到 0', Math.abs(adapter.getParameterValue('ParamMouthOpenY')) < 1e-3,
    `value=${adapter.getParameterValue('ParamMouthOpenY')}`);

  await adapter.dispose();
}

// ────────────────────────────── 4. 60 帧连续跑 + 默认映射 ──────────────────────────────

async function testSixtyFrames() {
  section('4. 默认映射跑 60 帧：不崩、无 NaN、参数都在动');

  const adapter = new Live2DAdapter();
  const canvas = createMockCanvas();
  const ctx = canvas.ctx;
  const bus = new ParameterBus();
  const engine = new Engine({ adapter, bus }); // 用同一个总线，否则写进去的值根本到不了适配器
  await engine.mount(canvas, { width: 600, height: 800, dpr: 1 });
  await engine.loadAsset({
    corePath: CORE_PATH,
    model3Path: MODEL3_PATH,
    baseDir: MODEL_DIR,
    images: createMockImages(2),
  });
  check('Engine.mount + loadAsset 后 adapter.loaded = true', adapter.loaded === true, fmt(adapter.loaded));
  check('Engine.mount 后 adapter.ctx 有效', !!adapter.ctx);

  const samples = [];
  let now = 1000;
  for (let i = 0; i < 60; i++) {
    bus.set('mouthOpen', 0.5 + 0.5 * Math.sin(i * 0.35));
    bus.set('eyeBlink', i % 20 < 2 ? 0.05 : 1);
    bus.set('lookX', Math.sin(i * 0.12));
    bus.set('lookY', Math.cos(i * 0.09) * 0.6);
    bus.set('mood', i < 20 ? 'neutral' : i < 40 ? 'happy' : 'angry');
    bus.set('speaking', i % 10 < 5);
    engine.tick(now);
    now += 16;
    samples.push({
      mouth: adapter.getParameterValue('ParamMouthOpenY'),
      eye: adapter.getParameterValue('ParamEyeLOpen'),
      angleX: adapter.getParameterValue('ParamAngleX'),
      mouthForm: adapter.getParameterValue('ParamMouthForm'),
      breath: adapter.getParameterValue('ParamBreath'),
    });
  }

  eq('60 帧后 framesRendered = 60', adapter.framesRendered, 60);
  eq('Engine.stats.frames = 60', engine.stats.frames, 60);
  eq('60 帧渲染坐标没有 NaN / Infinity', ctx.badArgs.length, 0);
  check('60 帧都真的在画（drawImage > 60000 次）', ctx.drawImages > 60000, `drawImage=${ctx.drawImages}`);

  const allFinite = (arr) => arr.every((v) => typeof v === 'number' && Number.isFinite(v));
  check('ParamMouthOpenY 全程有限', allFinite(samples.map((s) => s.mouth)));
  check('ParamEyeLOpen 全程有限', allFinite(samples.map((s) => s.eye)));
  check('ParamAngleX 全程有限', allFinite(samples.map((s) => s.angleX)));
  check('ParamMouthForm 全程有限（mood 映射生效）', allFinite(samples.map((s) => s.mouthForm)));
  check('ParamBreath 全程有限（time 映射生效）', allFinite(samples.map((s) => s.breath)));

  const mouthValues = samples.map((s) => s.mouth);
  check('口型参数在 60 帧里真的在动（max-min > 0.5）',
    Math.max(...mouthValues) - Math.min(...mouthValues) > 0.5,
    `range=${Math.max(...mouthValues) - Math.min(...mouthValues)}`);
  const eyeValues = samples.map((s) => s.eye);
  check('眨眼让 ParamEyeLOpen 下探过（min < 0.3）', Math.min(...eyeValues) < 0.3, `min=${Math.min(...eyeValues)}`);
  const angleValues = samples.map((s) => s.angleX);
  check('视线让 ParamAngleX 左右摆动（range > 10°）', Math.max(...angleValues) - Math.min(...angleValues) > 10,
    `range=${Math.max(...angleValues) - Math.min(...angleValues)}`);

  let nan = 0;
  for (const arr of adapter.model.drawables.vertexPositions) for (const v of arr) if (!Number.isFinite(v)) nan++;
  eq('60 帧后所有 drawable 顶点仍是有限数', nan, 0);

  // 图集/视口一致性：模型画布全在 canvas 可视范围内（等比适配，不出框）
  const view = adapter._computeView(adapter.width, adapter.height);
  check('视图等比适配（scale 有限且 > 0）', Number.isFinite(view.scale) && view.scale > 0, fmt(view.scale));

  // 2026-12-15 审查：MOOD_TABLE 是普通对象字面量，'constructor' 等原型键会被当成合法 mood。
  bus.set('mood', 'constructor');
  engine.tick(now); now += 16;
  eq('bus mood="constructor" 回退 neutral（pose.mood 规范化）', adapter.pose.mood, 'neutral');
  check('bus mood="constructor" 帧 ParamMouthForm 仍为有限数',
    Number.isFinite(adapter.getParameterValue('ParamMouthForm')));
  bus.set('mood', 'wobble');
  engine.tick(now); now += 16;
  eq('未知 mood 回退 neutral', adapter.pose.mood, 'neutral');

  await engine.dispose();
  check('Engine.dispose → adapter.loaded = false', adapter.loaded === false, fmt(adapter.loaded));
  const callsBefore = ctx.drawCalls;
  adapter.render();
  eq('dispose 后 render 是安全 no-op', ctx.drawCalls, callsBefore);
  eq('dispose 后 getInfo().loaded = false', adapter.getInfo().loaded, false);
  eq('dispose 后 snapshotVertices 返回空数组', adapter.snapshotVertices().length, 0);
}

// ────────────────────────────── 5. 错误路径：坏 model3 ──────────────────────────────

async function testBadModel3() {
  section('5. 坏 model3.json：抛可读错误（Core 已缓存，不能白屏）');

  const adapter = new Live2DAdapter();
  await adapter.init({ canvas: createMockCanvas(), width: 600, height: 800, dpr: 1 });
  let error = null;
  try {
    await adapter.load({
      corePath: CORE_PATH,
      model3Path: join(MODEL_DIR, '__missing_model__.model3.json'),
    });
  } catch (err) {
    error = err;
  }
  check('model3.json 不存在时 load 抛错', error instanceof Error, fmt(error));
  check('错误信息带路径（可排查）', !!error && /model3\.json/.test(error.message), error && error.message);
  eq('失败后 loaded = false', adapter.loaded, false);
}

// ────────────────────────────── 6. 语义情绪 / 表情 ──────────────────────────────

/**
 * 2026-12-15：Live2D 语义情绪 setEmotion（happy/angry/sad/surprised/blush/tear/blink/smile/neutral）
 *   - 纯函数：名字归一化 / 别名；无表情参数时优雅降级；.exp3 表达式的 Add / Multiply / Overwrite；
 *   - 真 Hiyori：参数兜底映射真的改参数、权重平滑、3s 自动衰减回 neutral 且参数无残留；
 *     setExpression/resetExpression 对齐 PMX；blink 用绝对目标；未知情绪/未加载的降级；
 *   - 真 hk416（若在）：PARAM_CHEEK / PARAM_TEAR 归一化命中；
 *   - 临时 model3.json + .exp3.json：表达式优先、损坏/缺失文件只降级不致命、缺失参数签名回退参数兜底。
 */
async function testEmotion() {
  section('6. 语义情绪 setEmotion：映射 / 别名 / 权重 / 3s 衰减 / 优雅降级 / .exp3 表达式');
  const stepEmotion = (a, frames, extra = {}) => {
    for (let i = 0; i < frames; i++) {
      a.update(16, { eyeBlink: 1, mouthOpen: 0, lookX: 0, lookY: 0, mood: 'neutral', ...extra });
    }
  };

  // ── 6.1 常量与名字归一化 ──
  eq('LIVE2D_EMOTIONS 9 个且顺序固定', LIVE2D_EMOTIONS.join(','),
    'neutral,happy,angry,sad,surprised,blush,tear,blink,smile');
  eq('默认 holdSec = 3s（自动衰减）', LIVE2D_EMOTION_DEFAULTS.holdSec, 3);
  eq('默认 smoothSec = 0.22s', LIVE2D_EMOTION_DEFAULTS.smoothSec, 0.22);
  eq('normalize: happy', normalizeLive2DEmotion('happy'), 'happy');
  eq('normalize: 大小写/空白不敏感', normalizeLive2DEmotion('  Surprised '), 'surprised');
  eq('normalize: shy → blush', normalizeLive2DEmotion('shy'), 'blush');
  eq('normalize: 笑顔 → happy', normalizeLive2DEmotion('笑顔'), 'happy');
  eq('normalize: 照れ → blush', normalizeLive2DEmotion('照れ'), 'blush');
  eq('normalize: surprise → surprised', normalizeLive2DEmotion('surprise'), 'surprised');
  eq('normalize: 未知 → null', normalizeLive2DEmotion('excited'), null);
  eq('normalize: 空串 → null', normalizeLive2DEmotion('   '), null);
  eq('normalize: 非字符串 → null', normalizeLive2DEmotion(42), null);

  // ── 6.2 无表情参数的模型 → 全部优雅降级（不抛错） ──
  const none = buildLive2DEmotionPlans(['ParamAngleX', 'ParamBreath'], [-30, 0], [30, 1], []);
  eq('无表情参数：neutral 可用', none.byName.neutral.available, true);
  eq('无表情参数：neutral source = none', none.byName.neutral.source, 'none');
  eq('无表情参数：8 个非 neutral 全部不可用',
    LIVE2D_EMOTIONS.filter((n) => n !== 'neutral' && none.byName[n].available).length, 0);
  check('无表情参数：happy targets 为空、missing 非空（记录缺了哪些组）',
    none.byName.happy.targets.length === 0 && none.byName.happy.missing.length > 0, fmt(none.byName.happy));
  eq('无表情参数：order 仍是 9 个', none.order.length, 9);

  // ── 6.3 参数兜底：别名参数 ID（PARAM_CHEEK / PARAM_TEAR）归一化命中 ──
  const ids = ['ParamEyeLSmile', 'ParamEyeRSmile', 'PARAM_CHEEK', 'ParamMouthForm', 'ParamBrowLY', 'PARAM_TEAR', 'ParamEyeLOpen', 'ParamEyeROpen'];
  const mins = [-1, -1, 0, -1, -1, 0, 0, 0];
  const maxs = [1, 1, 1, 1, 1, 1, 1, 1];
  const plans = buildLive2DEmotionPlans(ids, mins, maxs, []);
  eq('参数兜底：happy available', plans.byName.happy.available, true);
  eq('参数兜底：happy source = parameters', plans.byName.happy.source, 'parameters');
  check('参数兜底：happy 目标含归一化命中的 PARAM_CHEEK', plans.byName.happy.targets.some((t) => t.index === 2),
    fmt(plans.byName.happy.targets));
  check('参数兜底：happy 缺失 browRY/mouthOpen 进 missing',
    plans.byName.happy.missing.includes('browRY') && plans.byName.happy.missing.includes('mouthOpen'),
    fmt(plans.byName.happy.missing));
  eq('参数兜底：tear 命中单个 PARAM_TEAR（不重复写两次）',
    plans.byName.tear.targets.filter((t) => t.index === 5).length, 1);
  check('参数兜底：blink 用 set（0.03 → 绝对目标 0.03）',
    plans.byName.blink.targets[0].op === 1 && Math.abs(plans.byName.blink.targets[0].a - 0.03) < 1e-9,
    fmt(plans.byName.blink.targets[0]));
  check('参数兜底：sad 对 eyeOpen 用 mul 0.88',
    plans.byName.sad.targets.some((t) => t.index === 6 && t.op === 2 && Math.abs(t.a - 0.88) < 1e-9),
    fmt(plans.byName.sad.targets));
  check('参数兜底：happy 的 eyeSmile 偏移 = 0.75 × 半幅（=0.75）',
    plans.byName.happy.targets.some((t) => t.index === 0 && t.op === 0 && Math.abs(t.a - 0.75) < 1e-9),
    fmt(plans.byName.happy.targets));

  // ── 6.4 .exp3 表达式映射（Add / Multiply / Overwrite）纯函数 ──
  const expr = [
    { name: '笑顔', params: [
      { id: 'ParamEyeLSmile', value: 0.3, blend: 'Add' },
      { id: 'ParamEyeRSmile', value: 0.5, blend: 'Multiply' },
      { id: 'ParamBrowLY', value: 0.4, blend: 'Overwrite' },
      { id: 'ParamNope', value: 1, blend: 'Add' },
    ] },
    { name: 'mad', params: [{ id: 'ParamNope', value: 1 }] },
  ];
  const ep = buildLive2DEmotionPlans(ids, mins, maxs, expr);
  eq('exp3：笑顔 → happy source = expression', ep.byName.happy.source, 'expression');
  eq('exp3：expressionName = 笑顔', ep.byName.happy.expressionName, '笑顔');
  eq('exp3：3 个命中参数（缺失的 ParamNope 被跳过）', ep.byName.happy.targets.length, 3);
  check('exp3：Add 0.3 → a = 0.3（参数单位绝对值，不按半幅缩放）',
    ep.byName.happy.targets.some((t) => t.index === 0 && (t.op === 0 || t.op === 3) && Math.abs(t.a - 0.3) < 1e-9),
    fmt(ep.byName.happy.targets[0]));
  check('exp3：Multiply 0.5 → op=mul a=0.5',
    ep.byName.happy.targets.some((t) => t.index === 1 && t.op === 2 && Math.abs(t.a - 0.5) < 1e-9),
    fmt(ep.byName.happy.targets[1]));
  check('exp3：Overwrite 0.4 → 绝对目标 a=0.4',
    ep.byName.happy.targets.some((t) => t.index === 4 && t.op === 1 && Math.abs(t.a - 0.4) < 1e-9),
    fmt(ep.byName.happy.targets[2]));
  eq('exp3：只有缺失参数的 mad → 回退 parameters 兜底', ep.byName.angry.source, 'parameters');

  // ── 6.5 未 load 的适配器：可读、可降级 ──
  const cold = new Live2DAdapter();
  eq('未 load：setEmotion("happy") 返回 false', cold.setEmotion('happy'), false);
  eq('未 load：skipped 计数 +1', cold.getEmotionInfo().stats.skipped, 1);
  eq('未 load：setEmotion("neutral") 返回 true', cold.setEmotion('neutral'), true);
  eq('未 load：未知名字返回 false', cold.setEmotion('__nope__'), false);
  eq('未 load：getEmotionInfo().current = neutral', cold.getEmotionInfo().current, 'neutral');
  eq('未 load：getEmotionInfo().loaded = false', cold.getEmotionInfo().loaded, false);

  // ── 6.6 真 Hiyori：参数兜底映射、权重、自动衰减、残留清理 ──
  const adapter = new Live2DAdapter();
  await loadHiyori(adapter);
  const info0 = adapter.getEmotionInfo();
  eq('Hiyori：列表 9 项', info0.items.length, 9);
  eq('Hiyori：没有 .exp3（expressionLoaded = 0）', info0.stats.expressionLoaded, 0);
  eq('Hiyori：8 个非 neutral 情绪全走 parameters 兜底',
    info0.items.filter((i) => i.name !== 'neutral' && i.available && i.source === 'parameters').length, 8);
  eq('Hiyori：paramFallbacks = 8', info0.stats.paramFallbacks, 8);
  check('listExpressions 与 listEmotions 同源（9 项，happy 第二）',
    adapter.listExpressions().length === 9 && adapter.listExpressions()[1].name === 'happy', '');
  stepEmotion(adapter, 90);
  const base = {
    eyeLSmile: adapter.getParameterValue('ParamEyeLSmile'),
    eyeRSmile: adapter.getParameterValue('ParamEyeRSmile'),
    cheek: adapter.getParameterValue('ParamCheek'),
    brow: adapter.getParameterValue('ParamBrowLY'),
    mouth: adapter.getParameterValue('ParamMouthForm'),
    eye: adapter.getParameterValue('ParamEyeLOpen'),
  };
  eq('neutral 稳定后 current = neutral', adapter.getEmotionInfo().current, 'neutral');
  eq('neutral 稳定：ParamEyeLOpen = 1', base.eye, 1);
  const happyOk = adapter.setEmotion('happy');
  eq('setEmotion("happy") 返回 true', happyOk, true);
  const afterSet = adapter.getEmotionInfo();
  eq('setEmotion 后立即 current = happy', afterSet.current, 'happy');
  eq('setEmotion 后 targetWeight = 1', afterSet.targetWeight, 1);
  near('setEmotion 后 holdRemainingSec = 3（默认 3s 自动衰减）', afterSet.holdRemainingSec, 3, 1e-9);
  stepEmotion(adapter, 60);
  const hi = adapter.getEmotionInfo();
  check('happy 60 帧后权重 ≈ 1', hi.weight > 0.95, `w=${hi.weight}`);
  check('happy：ParamEyeLSmile 明显高于 neutral 基准', adapter.getParameterValue('ParamEyeLSmile') > base.eyeLSmile + 0.2,
    `${adapter.getParameterValue('ParamEyeLSmile')} vs ${base.eyeLSmile}`);
  check('happy：ParamEyeRSmile 明显高于 neutral 基准', adapter.getParameterValue('ParamEyeRSmile') > base.eyeRSmile + 0.2,
    `${adapter.getParameterValue('ParamEyeRSmile')} vs ${base.eyeRSmile}`);
  check('happy：ParamCheek 明显 > 0', adapter.getParameterValue('ParamCheek') > 0.3,
    fmt(adapter.getParameterValue('ParamCheek')));
  check('happy：ParamBrowLY 抬高 > 0.05', adapter.getParameterValue('ParamBrowLY') > 0.05,
    fmt(adapter.getParameterValue('ParamBrowLY')));
  check('happy：ParamMouthForm 高于 neutral 基准', adapter.getParameterValue('ParamMouthForm') > base.mouth + 0.2,
    `${adapter.getParameterValue('ParamMouthForm')} vs ${base.mouth}`);
  eq('happy：plan.source = parameters', hi.plan.source, 'parameters');
  eq('happy：plan.targets = 7（eyeSmile×2 + cheek + mouthForm + mouthOpen + browLY + browRY）', hi.plan.targets, 7);
  eq('getStats().emotion.current = happy', adapter.getStats().emotion.current, 'happy');
  eq('stats.changes ≥ 1', hi.stats.changes >= 1, true);
  const missBefore = adapter.getEmotionInfo().stats.missed;
  eq('setEmotion("excited") 未知名字返回 false', adapter.setEmotion('excited'), false);
  eq('未知情绪：missed +1', adapter.getEmotionInfo().stats.missed, missBefore + 1);
  eq('未知情绪：当前情绪保持 happy', adapter.getEmotionInfo().current, 'happy');
  stepEmotion(adapter, 1);
  check('未知情绪：参数保持 happy 的值（没有被清空）', adapter.getParameterValue('ParamCheek') > 0.3,
    fmt(adapter.getParameterValue('ParamCheek')));

  // 权重 0.5 + holdSec 0：平滑到 0.5，3 秒内不衰减
  eq('setEmotion("smile", 0.5, {holdSec:0}) 返回 true', adapter.setEmotion('smile', 0.5, { holdSec: 0 }), true);
  stepEmotion(adapter, 90);
  const half = adapter.getEmotionInfo();
  check('权重 0.5：平滑到 0.5（±0.02）', Math.abs(half.weight - 0.5) < 0.02, `w=${half.weight}`);
  check('权重 0.5：holdSec=0 → 不自动衰减（holdRemaining=0）', half.holdRemainingSec === 0, fmt(half.holdRemainingSec));
  eq('权重 0.5：targetWeight = 0.5', half.targetWeight, 0.5);
  const cheekRange = adapter.getParameterRange('ParamCheek');
  const smileHalf = 0.32 * (cheekRange.max - cheekRange.min) / 2;
  const cheekDelta = adapter.getParameterValue('ParamCheek') - base.cheek;
  check('权重 0.5：腮红偏移 = 0.5 × smile 满权重偏移（0.32 × 半幅）',
    Math.abs(cheekDelta - smileHalf * 0.5) < 0.02, `delta=${cheekDelta} expect=${smileHalf * 0.5}`);

  // 自动衰减：holdSec 0.3 → 到期目标归 0 → 平滑淡出 → 回 neutral 且参数无残留
  eq('setEmotion("blush", 1, {holdSec:0.3}) 返回 true', adapter.setEmotion('blush', 1, { holdSec: 0.3 }), true);
  stepEmotion(adapter, 60);
  const midDecay = adapter.getEmotionInfo();
  eq('holdSec=0.3 到期：targetWeight 归 0', midDecay.targetWeight, 0);
  check('衰减中：权重在 0~0.2 之间（平滑淡出，不跳变）', midDecay.weight > 0 && midDecay.weight < 0.2, `w=${midDecay.weight}`);
  check('衰减到期计数 decays ≥ 1', midDecay.stats.decays >= 1, fmt(midDecay.stats.decays));
  stepEmotion(adapter, 120);
  const afterDecay = adapter.getEmotionInfo();
  eq('自动衰减结束：current = neutral', afterDecay.current, 'neutral');
  check('自动衰减结束：weight = 0 且 plan = null', afterDecay.weight === 0 && afterDecay.plan === null, fmt(afterDecay));
  near('自动衰减结束：ParamCheek 回到 neutral 基准', adapter.getParameterValue('ParamCheek'), base.cheek, 1e-4);
  near('自动衰减结束：ParamBrowLY 回到 neutral 基准（未映射参数不残留）', adapter.getParameterValue('ParamBrowLY'), base.brow, 1e-4);
  near('自动衰减结束：ParamEyeLSmile 回到 neutral 基准', adapter.getParameterValue('ParamEyeLSmile'), base.eyeLSmile, 1e-4);
  near('自动衰减结束：ParamMouthForm 回到 neutral 基准', adapter.getParameterValue('ParamMouthForm'), base.mouth, 1e-4);

  // blink：用 set 绝对目标把双眼闭到 0.03；clearEmotion 后恢复
  eq('setEmotion("blink", 1, {holdSec:0}) 返回 true', adapter.setEmotion('blink', 1, { holdSec: 0 }), true);
  stepEmotion(adapter, 90);
  check('blink：ParamEyeLOpen < 0.1', adapter.getParameterValue('ParamEyeLOpen') < 0.1, fmt(adapter.getParameterValue('ParamEyeLOpen')));
  check('blink：ParamEyeROpen < 0.1', adapter.getParameterValue('ParamEyeROpen') < 0.1, fmt(adapter.getParameterValue('ParamEyeROpen')));
  eq('clearEmotion 返回 true', adapter.clearEmotion(), true);
  stepEmotion(adapter, 150);
  eq('clearEmotion 后 current = neutral', adapter.getEmotionInfo().current, 'neutral');
  near('clearEmotion 后 ParamEyeLOpen 回到 1', adapter.getParameterValue('ParamEyeLOpen'), 1, 0.01);
  near('clearEmotion 后 ParamEyeROpen 回到 1', adapter.getParameterValue('ParamEyeROpen'), 1, 0.01);

  // setExpression / resetExpression（PMX 对齐）：默认不自动衰减
  eq('setExpression("angry", 1) 返回 true', adapter.setExpression('angry', 1), true);
  stepEmotion(adapter, 150);
  const angryInfo = adapter.getEmotionInfo();
  check('setExpression 默认不自动衰减（2.4s 后权重仍 > 0.95）', angryInfo.weight > 0.95, `w=${angryInfo.weight}`);
  check('angry：ParamBrowLY 下降 < -0.2', adapter.getParameterValue('ParamBrowLY') < -0.2, fmt(adapter.getParameterValue('ParamBrowLY')));
  check('angry：ParamMouthForm 低于 neutral 基准', adapter.getParameterValue('ParamMouthForm') < base.mouth - 0.2,
    `${adapter.getParameterValue('ParamMouthForm')} vs ${base.mouth}`);
  eq('resetExpression("happy") 非当前情绪 → false', adapter.resetExpression('happy'), false);
  eq('resetExpression("angry") 当前情绪 → true', adapter.resetExpression('angry'), true);
  stepEmotion(adapter, 150);
  eq('resetExpression 后 current = neutral', adapter.getEmotionInfo().current, 'neutral');
  near('resetExpression 后 ParamBrowLY 回 baseline', adapter.getParameterValue('ParamBrowLY'), base.brow, 1e-4);
  eq('setEmotion("neutral") 返回 true', adapter.setEmotion('neutral'), true);

  // 未映射参数在切换表情后不残留（bug 回归：happy → blush 只保留 blush 的偏移）
  adapter.setEmotion('happy', 1, { holdSec: 0 });
  stepEmotion(adapter, 90);
  adapter.setEmotion('surprised', 1, { holdSec: 0 });
  stepEmotion(adapter, 150);
  const sur = adapter.getEmotionInfo();
  eq('happy → surprised 切换：current = surprised', sur.current, 'surprised');
  const surCheekHalf = 0; // surprised 没有 cheek 目标
  near('happy → surprised：ParamCheek 不再残留 happy 的偏移', adapter.getParameterValue('ParamCheek'), base.cheek, 0.01);
  check('happy → surprised：surprised 的 brow 抬得比 happy 高',
    adapter.getParameterValue('ParamBrowLY') > base.brow + 0.25, fmt(adapter.getParameterValue('ParamBrowLY')));
  adapter.clearEmotion();
  stepEmotion(adapter, 150);
  await adapter.dispose();

  // ── 6.7 真 hk416（若在）：PARAM_CHEEK / PARAM_TEAR 归一化命中 ──
  const hkPath = join(ROOT, '_fixtures', 'live2d', 'hk416', 'live2d', 'hk416.model3.json');
  if (existsSync(hkPath)) {
    const hk = new Live2DAdapter();
    await hk.init({ canvas: createMockCanvas(), width: 600, height: 800, dpr: 1 });
    await hk.load({ corePath: CORE_PATH, model3Path: hkPath });
    stepEmotion(hk, 90);
    const hkCheek0 = hk.getParameterValue('PARAM_CHEEK');
    const hkTear0 = hk.getParameterValue('PARAM_TEAR');
    eq('hk416：setEmotion("happy") 返回 true', hk.setEmotion('happy', 1, { holdSec: 0 }), true);
    stepEmotion(hk, 90);
    check('hk416：PARAM_CHEEK 被 happy 抬高（归一化参数名命中）',
      hk.getParameterValue('PARAM_CHEEK') > hkCheek0 + 0.05, `${hk.getParameterValue('PARAM_CHEEK')} vs ${hkCheek0}`);
    eq('hk416：setEmotion("tear") 返回 true', hk.setEmotion('tear', 1, { holdSec: 0 }), true);
    stepEmotion(hk, 90);
    check('hk416：PARAM_TEAR 被 tear 抬高', hk.getParameterValue('PARAM_TEAR') > hkTear0 + 0.1,
      `${hk.getParameterValue('PARAM_TEAR')} vs ${hkTear0}`);
    await hk.dispose();
  } else {
    console.log('      （跳过 hk416：夹具不在本机）');
  }

  // ── 6.7b 遮罩语义（hk416，2026-12-17 眼睑截断 RCA）──
  // 回归锁：① hk416 的虹膜/眼部高光由 eyeback / eyeball 遮罩（模型真实数据，不能丢）；
  //        ② 适配器默认遮罩实现 = 'offscreen'（离屏图集 + 遮罩源**贴图 alpha** 覆盖度，对齐官方
  //           Cubism 4/5 渲染器）。旧真机默认 stencil 沿遮罩源网格剪影**硬切**虹膜上缘 →
  //           用户截图「上眼睑边缘被截断 / 眼白与虹膜错位」。对照数据与像素差见
  //           docs/EYE_ISSUE_RCA_2026-12-17.md（offscreen vs 官方 12 px >24；stencil vs 官方 701 px）。
  if (existsSync(hkPath)) {
    const hk2 = new Live2DAdapter();
    eq('hk416 遮罩：Live2DAdapter.options.maskMode 默认 offscreen（图集 alpha，不是 1-bit stencil）',
      hk2.options.maskMode, 'offscreen');
    eq('hk416 遮罩：ignoreMasks 默认不是 true（遮罩必须生效）', hk2.options.ignoreMasks === true, false);
    await hk2.init({ canvas: createMockCanvas(), width: 600, height: 800, dpr: 1 });
    await hk2.load({ corePath: CORE_PATH, model3Path: hkPath });
    hk2._buildStaticCache();
    const hkCache = hk2._cache;
    const hkMaskIds = (id) => {
      const i = hkCache.ids.indexOf(id);
      const list = i >= 0 && hkCache.maskCounts[i] > 0 ? hkCache.masks[i] : null;
      return list ? Array.from(list).map((k) => hkCache.ids[k]).sort() : [];
    };
    eq('hk416 遮罩：eyeball02（虹膜）的遮罩源 = eyeback（眼白）',
      JSON.stringify(hkMaskIds('eyeball02')), '["eyeback"]');
    eq('hk416 遮罩：eyeball03（另一眼虹膜）的遮罩源 = eyeback2',
      JSON.stringify(hkMaskIds('eyeball03')), '["eyeback2"]');
    eq('hk416 遮罩：eyeoutline 被 eyeball02 遮罩（虹膜轮廓）',
      JSON.stringify(hkMaskIds('eyeoutline')), '["eyeball02"]');
    eq('hk416 遮罩：eyehighR（眼部高光）被 eyeback 遮罩',
      JSON.stringify(hkMaskIds('eyehighR')), '["eyeback"]');
    let hkMasked = 0, hkNonPositive = 0;
    const hkSources = new Set();
    for (let i = 0; i < hkCache.count; i++) {
      const n = hkCache.maskCounts[i];
      if (!(n > 0)) continue;
      hkMasked++;
      const list = hkCache.masks[i];
      for (let m = 0; m < n; m++) {
        const raw = list[m];
        if (raw < 0) hkNonPositive++; else hkSources.add(raw);
      }
    }
    eq('hk416 遮罩：带遮罩的 drawable = 14 个', hkMasked, 14);
    eq('hk416 遮罩：遮罩源 9 个（4 个眼部位 + 5 个脸/身体）', hkSources.size, 9);
    eq('hk416 遮罩：无负索引/反向遮罩（图集不会因混合降级到 stencil）', hkNonPositive, 0);
    let hkInvertedBits = 0;
    if (hk2._utils && typeof hk2._utils.hasIsInvertedMaskBit === 'function') {
      for (let i = 0; i < hkCache.count; i++) {
        if (hkCache.maskCounts[i] > 0 && hk2._utils.hasIsInvertedMaskBit(hkCache.constantFlags[i])) hkInvertedBits++;
      }
    }
    eq('hk416 遮罩：带反向遮罩位的 drawable = 0', hkInvertedBits, 0);
    await hk2.dispose();
  }

  // ── 6.8 临时 model3 + .exp3.json：表达式优先 / 缺失文件降级 / 全缺失回退 ──
  const tmp = await mkdtemp(join(tmpdir(), 'ziyan-emotion-'));
  try {
    const m3 = JSON.parse(await readFile(MODEL3_PATH, 'utf8'));
    m3.FileReferences.Moc = join(MODEL_DIR, 'Hiyori.moc3');
    m3.FileReferences.Physics = join(MODEL_DIR, 'Hiyori.physics3.json');
    m3.FileReferences.Pose = join(MODEL_DIR, 'Hiyori.pose3.json');
    delete m3.FileReferences.Motions;
    m3.FileReferences.Expressions = [
      // baseDir 指向 Hiyori 目录（Moc/Physics/贴图沿用相对引用），所以这里给绝对路径
      { Name: '笑顔', File: join(tmp, 'happy.exp3.json') },
      { Name: 'mad', File: join(tmp, 'angry.exp3.json') },
      { Name: 'broken', File: join(tmp, 'missing.exp3.json') },
    ];
    await writeFile(join(tmp, 'happy.exp3.json'), JSON.stringify({
      Type: 'Live2D Expression',
      Parameters: [
        { Id: 'ParamEyeLSmile', Value: 0.4, Blend: 'Add' },
        { Id: 'ParamEyeRSmile', Value: 0.5, Blend: 'Multiply' },
        { Id: 'ParamBrowLY', Value: 0.6, Blend: 'Overwrite' },
        { Id: 'ParamNotExist', Value: 1, Blend: 'Add' },
      ],
    }));
    await writeFile(join(tmp, 'angry.exp3.json'), JSON.stringify({
      Type: 'Live2D Expression', Parameters: [{ Id: 'ParamNotExist2', Value: 1, Blend: 'Add' }],
    }));
    await writeFile(join(tmp, 'model3.json'), JSON.stringify(m3));

    const ex = new Live2DAdapter();
    await ex.init({ canvas: createMockCanvas(), width: 600, height: 800, dpr: 1 });
    await ex.load({ corePath: CORE_PATH, model3Path: join(tmp, 'model3.json'), baseDir: MODEL_DIR, images: createMockImages(2) });
    const exInfo = ex.getEmotionInfo();
    eq('exp3：3 个引用里 2 个加载成功', exInfo.stats.expressionLoaded, 2);
    eq('exp3：缺失文件失败 1 个（只降级，不致命）', exInfo.stats.expressionFailed, 1);
    eq('exp3：expressionFiles 读到 3 个', exInfo.stats.expressionFiles, 3);
    eq('exp3：loaded 列表名字 = 笑顔,mad', exInfo.expressions.map((e) => e.name).join(','), '笑顔,mad');
    check('exp3：缺失文件进 warnings', ex.warnings.some((w) => /Expression 未加载/.test(w)), fmt(ex.warnings));
    const happyItem = ex.listEmotions().find((e) => e.name === 'happy');
    eq('exp3：happy 走 expression', happyItem.source, 'expression');
    eq('exp3：happy expressionName = 笑顔', happyItem.expressionName, '笑顔');
    eq('exp3：happy 有 3 个目标（缺失参数被跳过）', happyItem.targets.length, 3);
    check('exp3：目标算子 = add/mul/set', happyItem.targets.map((t) => t.op).join(',') === 'add,mul,set', fmt(happyItem.targets));
    eq('exp3：angry 的表达式参数全缺失 → 回退 parameters',
      ex.listEmotions().find((e) => e.name === 'angry').source, 'parameters');
    stepEmotion(ex, 90);
    const exBase = {
      eyeL: ex.getParameterValue('ParamEyeLSmile'), eyeR: ex.getParameterValue('ParamEyeRSmile'),
      brow: ex.getParameterValue('ParamBrowLY'),
    };
    eq('exp3：setEmotion("happy") 返回 true', ex.setEmotion('happy', 1, { holdSec: 0 }), true);
    stepEmotion(ex, 120);
    near('exp3 Add：ParamEyeLSmile = 基准 + 0.4', ex.getParameterValue('ParamEyeLSmile'), exBase.eyeL + 0.4, 0.02);
    near('exp3 Multiply：ParamEyeRSmile = 基准 × 0.5', ex.getParameterValue('ParamEyeRSmile'), exBase.eyeR * 0.5, 0.02);
    near('exp3 Overwrite：ParamBrowLY = 0.6', ex.getParameterValue('ParamBrowLY'), 0.6, 0.02);
    eq('exp3：当前 plan.source = expression', ex.getEmotionInfo().plan.source, 'expression');
    eq('exp3：setEmotion("angry") 走参数兜底返回 true', ex.setEmotion('angry', 1, { holdSec: 0 }), true);
    stepEmotion(ex, 120);
    check('exp3：angry 回退后 ParamBrowLY < -0.2', ex.getParameterValue('ParamBrowLY') < -0.2,
      fmt(ex.getParameterValue('ParamBrowLY')));
    near('exp3：切到 angry 后 ParamEyeLSmile 回基准（Add 不残留）', ex.getParameterValue('ParamEyeLSmile'), exBase.eyeL, 0.02);
    await ex.dispose();
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

// ────────────────────────────── main ──────────────────────────────

async function main() {
  const started = Date.now();
  console.log('自研引擎 · Live2D 后端无头验证');
  console.log(`  node ${process.version} · 真 Cubism Core + 真 Hiyori · 零第三方依赖`);
  console.log(`  Core : ${CORE_PATH}`);
  console.log(`  Model: ${MODEL3_PATH}`);

  // 先确认文件真的在，否则断言会以很奇怪的方式失败
  await readFile(CORE_PATH).then((buf) => {
    console.log(`  Core 文件：${buf.length} bytes`);
  });
  await readFile(join(MODEL_DIR, 'Hiyori.moc3')).then((buf) => {
    console.log(`  moc3 文件：${buf.length} bytes`);
  });

  await testMissingCore();
  await testRealModel();
  await testMouthMovesVertices();
  await testSixtyFrames();
  await testBadModel3();
  await testEmotion();
  await sleep(10); // 给 Core 的异步收尾一点时间，避免进程退出时误报未捕获异常

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const elapsed = Date.now() - started;
  console.log('\n──────────────────────────────────────────────');
  console.log(`结果：${passed} 通过 / ${failed} 失败（共 ${results.length} 条断言，耗时 ${elapsed} ms）`);
  if (failed === 0) {
    console.log('全绿：真 Core + 真 Hiyori 解析成功，口型让顶点产生了可测量变化 ✔');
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
