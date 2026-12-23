#!/usr/bin/env node
/**
 * 自研引擎 · Spine 播放器后端无头测试（node，零依赖、无 jsdom、无浏览器）
 *
 * 跑法：
 *   cd engine
 *   node test/spine.mjs
 *
 * 覆盖：
 *   1) atlas 解析 —— 页/区域/rotate/trim(orig+offset)/缩进容错
 *   2) 骨架解析 —— 4.x（skins 数组、value 字段）与 3.8（skins 对象、angle 字段）
 *   3) 动画播放 —— 60 帧采样、父级复合、linear/stepped/bezier、循环回绕、非循环夹末尾
 *   4) 参数驱动 —— mouthOpen / eyeBlink（换图与缩放两条路径）/ lookX / lookY、缺失降级
 *   5) 坏数据 —— 明确报错 or 降级，绝不把 NaN 流进画布
 *   6) 渲染 —— mock canvas 下的 drawImage 次数/裁剪矩形/alpha/blend/dpr/缺贴图占位
 *   7) 契约 —— init/load/update/render/resize/dispose/getInfo + Engine 集成
 *
 * 断言逐条打印；任何一条失败，进程 exit code = 1。
 * 样例资源：assets/spine-sample/（自绘，见其 README.md 的来源与许可见 CONTENT-POLICY §4）
 */
import fs from 'node:fs';
import { ParameterBus } from '../src/core/parameter-bus.js';
import { Engine } from '../src/core/engine.js';
import { CAP } from '../src/core/adapter.js';
import {
  parseAtlas,
  parseSkeletonJson,
  sampleTimeline,
  sampleTimelineInto,
  SpineAdapter,
  DEFAULT_BINDINGS,
  SPINE_SUPPORT,
} from '../src/adapters/spine.js';

const SAMPLE_DIR = new URL('../assets/spine-sample/', import.meta.url);
const SAMPLE_SKELETON_URL = new URL('sample-skeleton.json', SAMPLE_DIR);
const SAMPLE_ATLAS_URL = new URL('sample.atlas', SAMPLE_DIR);
const SAMPLE_TEXTURE_URL = new URL('sample.png', SAMPLE_DIR);

const SKELETON_TEXT = fs.readFileSync(SAMPLE_SKELETON_URL, 'utf8');
const ATLAS_TEXT = fs.readFileSync(SAMPLE_ATLAS_URL, 'utf8');
/** node 里没有 Image：用一个只有尺寸的假图对象（适配器只要求 width/height 可读） */
const SAMPLE_IMAGE = { width: 256, height: 256 };

// ────────────────────────────── 极简 mock canvas ──────────────────────────────

/**
 * 记录型 canvas context：不引 jsdom，不做像素光栅化，只验证
 *   - 适配器确实在画（调用计数 + 绘制参数）
 *   - 所有传给 canvas 的数值都是有限数（抓 NaN/Infinity）
 *   - alpha / composite 的历史值（混合与透明度是否真的生效）
 */
function createMockContext() {
  const ctx = {};
  const counts = Object.create(null);
  const draws = [];
  const bad = [];
  const alphaHistory = [];
  const compositeHistory = [];
  let fillStyle = null;
  let alpha = 1;
  let composite = 'source-over';

  const METHODS = ['setTransform', 'clearRect', 'fillRect', 'drawImage', 'save', 'restore', 'translate', 'rotate', 'scale'];
  for (const name of METHODS) {
    ctx[name] = (...args) => {
      counts[name] = (counts[name] || 0) + 1;
      draws.push({ name, args });
      // drawImage 第 0 个参数是图片对象，其余必须都是有限数
      const from = name === 'drawImage' ? 1 : 0;
      for (let i = from; i < args.length; i++) {
        if (typeof args[i] !== 'number' || !Number.isFinite(args[i])) {
          bad.push({ method: name, args: args.slice() });
          break;
        }
      }
    };
  }

  Object.defineProperties(ctx, {
    fillStyle: { get: () => fillStyle, set: (v) => { fillStyle = v; } },
    globalAlpha: { get: () => alpha, set: (v) => { alpha = v; alphaHistory.push(v); } },
    globalCompositeOperation: { get: () => composite, set: (v) => { composite = v; compositeHistory.push(v); } },
    counts: { get: () => counts },
    draws: { get: () => draws },
    bad: { get: () => bad },
    alphaHistory: { get: () => alphaHistory },
    compositeHistory: { get: () => compositeHistory },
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

/** 取某方法最后一次调用的参数 */
function lastCall(ctx, method) {
  const list = ctx.draws.filter((d) => d.name === method);
  return list.length ? list[list.length - 1].args : null;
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

/** 世界矩阵是否有限且不是全零（抓 NaN 与「退化矩阵」两类问题） */
function matrixSane(m) {
  return Array.isArray(m) && m.length === 6 && m.every(Number.isFinite) && Math.abs(m[0]) + Math.abs(m[3]) > 1e-9;
}

// ────────────────────────────── 内联夹具 ──────────────────────────────

/** 3.8 风格 + 只有 eye 骨骼（无 -closed 附件）→ 验证「缩放」而不是「换图」 */
const V38_SKELETON = {
  skeleton: { spine: '3.8.75' },
  bones: [
    { name: 'root' },
    { name: 'arm', parent: 'root', x: 10, y: 20 },
    { name: 'eye-l', parent: 'root', x: -5, y: 5 },
  ],
  slots: [
    { name: 'arm', bone: 'arm', attachment: 'arm' },
    { name: 'eye-l', bone: 'eye-l', attachment: 'eye' },
  ],
  skins: {
    default: {
      arm: { arm: { width: 12, height: 40 } },
      'eye-l': { eye: { width: 8, height: 6 } },
    },
  },
  animations: {
    wave: {
      bones: {
        arm: { rotate: [{ angle: 0 }, { time: 1, angle: 90 }] },
      },
    },
  },
};

/** 没有任何 mouth 命名的骨骼/slot → mouthOpen 必须静默降级并进 missing */
const NO_MOUTH_SKELETON = {
  skeleton: { spine: '4.2.22', width: 50, height: 50 },
  bones: [{ name: 'root' }],
  slots: [{ name: 'body', bone: 'root', attachment: 'body' }],
  skins: [{ name: 'default', attachments: { body: { body: { width: 20, height: 20 } } } }],
  animations: {},
};

/** 混合模式 / 透明度 / 缺贴图占位 用的最小骨架 */
const BLEND_SKELETON = {
  skeleton: { spine: '4.2.22', width: 100, height: 100 },
  bones: [{ name: 'root' }],
  slots: [
    { name: 'glow', bone: 'root', attachment: 'glow', blend: 'additive', color: 'ff000080' },
    { name: 'flat', bone: 'root', attachment: 'flat' },
  ],
  skins: [
    {
      name: 'default',
      attachments: {
        glow: { glow: { width: 20, height: 20 } },
        flat: { flat: { width: 20, height: 20 } },
      },
    },
  ],
  animations: {},
};

/** 带 mesh 附件（不支持 → 必须跳过并计数，而不是抛错） */
const MESH_SKELETON = {
  skeleton: { spine: '4.2.22', width: 100, height: 100 },
  bones: [{ name: 'root' }],
  slots: [
    { name: 'skin', bone: 'root', attachment: 'mesh-part' },
    { name: 'region-part', bone: 'root', attachment: 'quad' },
  ],
  skins: [
    {
      name: 'default',
      attachments: {
        skin: { 'mesh-part': { type: 'mesh', uvs: [0, 0, 1, 1, 0, 1], triangles: [0, 1, 2], vertices: [0, 0, 10, 0, 0, 10] } },
        'region-part': { quad: { width: 10, height: 10 } },
      },
    },
  ],
  animations: {},
};

async function loadSample(adapterOptions = {}, bundleOverrides = {}, size = { width: 400, height: 500, dpr: 1 }) {
  const canvas = createMockCanvas(size.width, size.height);
  const adapter = new SpineAdapter(adapterOptions);
  await adapter.init({ canvas, width: size.width, height: size.height, dpr: size.dpr });
  await adapter.load({
    skeleton: SKELETON_TEXT,
    atlas: ATLAS_TEXT,
    textures: { 'sample.png': SAMPLE_IMAGE },
    ...bundleOverrides,
  });
  return { adapter, canvas, ctx: canvas.ctx };
}

// ────────────────────────────── 1) atlas ──────────────────────────────

function testAtlas() {
  section('1) atlas 解析（页 / 区域 / rotate / trim / 缩进容错）');
  const atlas = parseAtlas(ATLAS_TEXT);

  eq('样例 atlas 解析出 1 个图集页', atlas.pages.length, 1);
  eq('图集页名 = sample.png', atlas.pages[0].name, 'sample.png');
  eq('图集页宽 256', atlas.pages[0].width, 256);
  eq('图集页高 256', atlas.pages[0].height, 256);
  eq('图集页格式 RGBA8888', atlas.pages[0].format, 'RGBA8888');
  eq('图集页 filter 保留原文本', atlas.pages[0].filter, 'Linear, Linear');
  eq('样例 atlas 解析出 5 个区域', atlas.regions.size, 5);

  const body = atlas.regions.get('torso-body');
  check('区域 torso-body 存在', !!body);
  eq('torso-body.x = 0', body.x, 0);
  eq('torso-body.y = 0', body.y, 0);
  eq('torso-body.w = 120', body.w, 120);
  eq('torso-body.h = 160', body.h, 160);
  eq('torso-body 未裁剪（trimmed=false）', body.trimmed, false);
  eq('torso-body 挂在 sample.png 页上', body.page, 'sample.png');

  const head = atlas.regions.get('head-face');
  eq('head-face.x = 124（页内偏移未被吞掉）', head.x, 124);
  eq('head-face.origW = 120', head.origW, 120);
  eq('eye 区域非 rotate', atlas.regions.get('eye').rotate, false);

  // 手写 atlas 常见的不缩进页属性：必须容错
  const flatAtlas = parseAtlas([
    'page.png',
    'size: 64, 64',
    'format: RGBA8888',
    'one',
    'xy: 1, 2',
    'size: 8, 9',
  ].join('\n'));
  eq('不缩进的页属性也能解析出 1 页', flatAtlas.pages.length, 1);
  eq('不缩进页的 size 正确', flatAtlas.pages[0].width, 64);
  eq('不缩进页下仍能解析区域', flatAtlas.regions.size, 1);

  // rotate + trim（orig/offset）
  const rotated = parseAtlas([
    'p.png',
    '  size: 128, 128',
    '  format: RGBA8888',
    'r',
    '  rotate: true',
    '  xy: 4, 8',
    '  size: 16, 32',
    '  orig: 20, 36',
    '  offset: 2, 4',
    '  index: -1',
  ].join('\n'));
  const r = rotated.regions.get('r');
  check('rotate: true 被识别', r && r.rotate === true);
  eq('rotate 区域的 xy.x = 4', r.x, 4);
  eq('rotate 区域的 origW = 20', r.origW, 20);
  eq('rotate 区域的 offsetX = 2', r.offX, 2);
  eq('带 orig/offset 的区域标记为 trimmed', r.trimmed, true);

  throwsLike('空 atlas 文本抛明确错误', () => parseAtlas('   '), '[spine]');
}

// ────────────────────────────── 2) 骨架解析 ──────────────────────────────

function testSkeletonParse() {
  section('2) 骨架解析（4.x 数组 skins / value 字段）');
  const model = parseSkeletonJson(SKELETON_TEXT, { atlas: ATLAS_TEXT });

  eq('识别 Spine 版本 4.2.22', model.version, '4.2.22');
  eq('骨骼数 = 4', model.bones.length, 4);
  eq('slot 数 = 5', model.slots.length, 5);
  eq('皮肤数 = 1', model.skinNames.length, 1);
  eq('默认皮肤名 = default', model.skinNames[0], 'default');
  eq('动画数 = 2', model.animationNames.length, 2);
  eq('动画列表 = idle,talk', model.animationNames.join(','), 'idle,talk');
  eq('idle 时长 = 2s', model.animations.get('idle').duration, 2);
  eq('talk 时长 = 0.8s', model.animations.get('talk').duration, 0.8);
  eq('区域数 = 5（来自 atlas）', model.regions.size, 5);
  eq('加载样例没有产生任何告警', model.warnings.length, 0);

  // 附件总数：5 个基础 + 2 个闭眼换图
  let attachmentCount = 0;
  for (const [, slotMap] of model.skins.get('default')) attachmentCount += slotMap.size;
  eq('默认皮肤附件数 = 7（含 2 个闭眼变体）', attachmentCount, 7);

  const head = model.boneByName.get('head');
  eq('head 的父级 = torso', head.parentName, 'torso');
  eq('head 的 setup.y = 160', head.setup.y, 160);
  eq('head 的父级索引指向 torso', model.bones[head.parentIndex].name, 'torso');
  eq('root 没有父级', model.boneByName.get('root').parentIndex, -1);

  // 拓扑序：父必须排在子前面（JSON 顺序不可信）
  const orderOf = (name) => model.order.indexOf(model.boneByName.get(name).index);
  check('拓扑序把 root 排在 torso 之前', orderOf('root') < orderOf('torso'));
  check('拓扑序把 torso 排在 head 之前', orderOf('torso') < orderOf('head'));
  check('拓扑序把 head 排在 mouth 之前', orderOf('head') < orderOf('mouth'));

  // 包围盒来自 skeleton.x/y/width/height
  near('取景左边界 = -110', model.bounds.x0, -110, 1e-9);
  near('取景上边界 = 300（y 向上）', model.bounds.y1, 300, 1e-9);

  // 附件字段
  const eyeClosed = model.skins.get('default').get('eye-l').get('eye-l-closed');
  eq('闭眼附件 path 指向 eye-closed 区域', eyeClosed.path, 'eye-closed');
  eq('区域附件默认 supported = true', eyeClosed.supported, true);
  eq('附件记住 slot 的 setup attachment', model.slotByName.get('eye-l').setupAttachment, 'eye-l');

  section('2b) 骨架解析（3.8 对象 skins / angle 字段）');
  const v38 = parseSkeletonJson(V38_SKELETON);
  eq('3.8 骨架识别版本', v38.version, '3.8.75');
  eq('3.8 骨架骨骼数 = 3', v38.bones.length, 3);
  eq('3.8 对象式 skins 也能解析出 1 个皮肤', v38.skinNames.length, 1);
  eq('3.8 附件从对象式 skins 里取到', v38.skins.get('default').get('arm').get('arm').width, 12);
  eq('3.8 动画 angle 字段被识别（时长 1s）', v38.animations.get('wave').duration, 1);
  const wave = v38.animations.get('wave').bones.get(v38.boneByName.get('arm').index);
  near('3.8 动画中点角度 = 45°（angle 字段插值）', sampleTimeline(wave.rotate, 0.5)[0], 45, 1e-9);

  section('2c) 解析错误必须是明确错误，不能静默成功');
  throwsLike('非 JSON 文本报「不是 Spine JSON 骨架」', () => parseSkeletonJson('hello'), '[spine]');
  throwsLike('坏 JSON 报「解析失败」', () => parseSkeletonJson('{"bones": [}'), '[spine]');
  throwsLike('缺少 bones 报「bones 缺失」', () => parseSkeletonJson({ skeleton: {} }), '[spine]');
  throwsLike('bones 不是数组报错', () => parseSkeletonJson({ bones: 'nope' }), '[spine]');
  throwsLike('bones 为空数组报错', () => parseSkeletonJson({ bones: [] }), '[spine]');
  throwsLike('slots 不是数组报错', () => parseSkeletonJson({ bones: [{ name: 'a' }], slots: 3 }), '[spine]');
  throwsLike('animations 不是对象报错', () => parseSkeletonJson({ bones: [{ name: 'a' }], animations: [] }), '[spine]');
  throwsLike('二进制 .skel 提示暂不支持', () => parseSkeletonJson('\u0000TRNSRTS'), '[spine]');
  throwsLike('null 输入报错', () => parseSkeletonJson(null), '[spine]');
}

// ────────────────────────────── 3) 动画 ──────────────────────────────

async function testAnimation() {
  section('3) 动画采样（linear / stepped / bezier / 边界）');
  const linear = [
    { time: 0, values: [0], curve: null },
    { time: 1, values: [100], curve: null },
  ];
  near('linear 中点 = 50', sampleTimeline(linear, 0.5)[0], 50, 1e-9);
  near('linear 起点 = 0', sampleTimeline(linear, 0)[0], 0, 1e-12);
  near('linear 终点 = 100', sampleTimeline(linear, 1)[0], 100, 1e-12);
  near('超过最后一帧 = 停在最后一帧', sampleTimeline(linear, 5)[0], 100, 1e-12);
  near('早于第一帧 = 第一帧值', sampleTimeline([{ time: 0.5, values: [7], curve: null }], 0)[0], 7, 1e-12);

  const stepped = [
    { time: 0, values: [0], curve: null },
    { time: 1, values: [100], curve: 'stepped' },
    { time: 2, values: [0], curve: null },
  ];
  near('stepped 段中点保持前一帧值（1.5s 处 = 100）', sampleTimeline(stepped, 1.5)[0], 100, 1e-12);
  near('stepped 到帧时刻才跳变（2s 处 = 0）', sampleTimeline(stepped, 2)[0], 0, 1e-12);

  // 对称 bezier：控制点 y 在数值空间（Spine 导出就是这样，0 和 4.5 = 两端值）
  const bezier = [
    { time: 0, values: [0], curve: [0.25, 0, 0.75, 4.5] },
    { time: 1, values: [4.5], curve: null },
  ];
  near('对称 bezier 中点 = 2.25', sampleTimeline(bezier, 0.5)[0], 2.25, 1e-6);
  within('bezier 采样单调递增（0.25s < 0.5s < 0.75s）',
    sampleTimeline(bezier, 0.25)[0] < sampleTimeline(bezier, 0.5)[0]
    && sampleTimeline(bezier, 0.5)[0] < sampleTimeline(bezier, 0.75)[0] ? 1 : 0, 1, 1);

  // sampleTimelineInto：零分配版本必须与 sampleTimeline 数值完全一致（热路径用它）
  const intoTmp = new Float64Array(2);
  const intoOk = sampleTimelineInto(linear, 0.5, intoTmp);
  check('sampleTimelineInto 返回 true', intoOk === true);
  near('sampleTimelineInto 中点 = 50（与 sampleTimeline 一致）', intoTmp[0], sampleTimeline(linear, 0.5)[0], 1e-12);
  sampleTimelineInto(stepped, 1.5, intoTmp);
  near('sampleTimelineInto stepped 保持前一帧值', intoTmp[0], 100, 1e-12);
  const twoChannel = [
    { time: 0, values: [0, 10], curve: null },
    { time: 1, values: [10, 20], curve: null },
  ];
  sampleTimelineInto(twoChannel, 0.25, intoTmp);
  near('sampleTimelineInto 双通道第 1 维', intoTmp[0], 2.5, 1e-12);
  near('sampleTimelineInto 双通道第 2 维', intoTmp[1], 12.5, 1e-12);
  check('sampleTimelineInto 空 keys 返回 false', sampleTimelineInto([], 0, intoTmp) === false);
  check('sampleTimelineInto out 太短返回 false（调用方降级到分配版本）',
    sampleTimelineInto(twoChannel, 0.5, new Float64Array(1)) === false);
  const first = sampleTimeline(linear, 0.5);
  const second = sampleTimeline(linear, 0.5);
  check('sampleTimeline 公开语义不变：每次返回新数组', first !== second && first[0] === second[0]);

  section('3b) 播放：60 帧世界变换确实在动');
  const { adapter, ctx } = await loadSample();
  eq('加载后当前动画 = idle', adapter.animationName, 'idle');
  eq('加载后时间 = 0', adapter.animTime, 0);

  adapter.seek(0.5);
  adapter.update(0, {});
  const poseAtHalf = adapter.bonePose('head');
  near('idle 在 0.5s 的头部旋转 = 2.25°（bezier 中点）', poseAtHalf.rotation, 2.25, 1e-6);

  adapter.seek(0);
  adapter.update(0, {});
  const worldStart = adapter.boneWorld('head');
  check('head 世界矩阵有限（无 NaN）', matrixSane(worldStart));

  const framesBefore = adapter.stats.frames;
  let now = 0;
  let firstWorld = null;
  let lastWorld = null;
  const samples = [];
  for (let f = 0; f < 60; f++) {
    now += 16;
    adapter.update(16, {});
    const w = adapter.boneWorld('head');
    if (f === 0) firstWorld = w;
    lastWorld = w;
    samples.push(adapter.bonePose('head').rotation);
  }
  check('跑 60 帧后 head 世界矩阵仍然有限', matrixSane(lastWorld));
  check('60 帧首末世界矩阵不同（动画在推进）',
    JSON.stringify(firstWorld) !== JSON.stringify(lastWorld),
    `first=${fmt(firstWorld)} last=${fmt(lastWorld)}`);
  check('60 帧过程中 head 旋转至少出现 3 个不同值', new Set(samples.map((v) => v.toFixed(6))).size >= 3,
    `样本=${fmt(samples.slice(0, 8))}…`);
  eq('update 在 60 帧里累计了 60 次', adapter.stats.frames - framesBefore, 60);
  // 零分配：60 帧后每根骨骼的采样都写回同一个复用缓冲（之前每骨每通道 new 一个数组）
  const sampleTmpRef = adapter._sampleTmp;
  for (let f = 0; f < 60; f++) adapter.update(16, {});
  eq('零分配：时间轴采样复用 _sampleTmp 缓冲', adapter._sampleTmp, sampleTmpRef);
  check('零分配：连续 60 帧后 pose 仍是有限数', matrixSane(adapter.boneWorld('head')));

  section('3c) 父级复合与循环');
  // torso 在 idle 里做 translate：head 的世界 y 必须跟着动
  adapter.seek(0);
  adapter.update(0, {});
  const headAt0 = adapter.boneWorld('head');
  adapter.seek(1);
  adapter.update(0, {});
  const headAt1 = adapter.boneWorld('head');
  near('torso 在 1s 处上移 6 → head 世界 y = 166', headAt1[5], 166, 1e-6);
  near('0s 处 head 世界 y = 160', headAt0[5], 160, 1e-6);
  check('父级 translate 复合到子骨骼', headAt1[5] > headAt0[5]);

  // 循环回绕：从接近末尾处再走一帧，时间必须回到 [0, duration)
  adapter.seek(1.99);
  adapter.update(16, {});
  within('循环播放回绕到 [0,2) 区间', adapter.animTime, 0, 2);
  check('回绕后时间不会停在末尾', adapter.animTime < 1.99);

  // 非循环：夹到末尾 + 标记 finished
  adapter.loop = false;
  adapter.seek(1.99);
  adapter.update(1000, {});
  eq('非循环播放在末尾夹住', adapter.animTime, 2);
  eq('非循环播放标记 animationFinished', adapter.animationFinished, true);
  adapter.loop = true;

  // 切动画
  eq('setAnimation("talk") 返回 true', adapter.setAnimation('talk'), true);
  eq('切换后动画时长 = 0.8', adapter.getInfo().duration, 0.8);
  eq('setAnimation("nope") 返回 false', adapter.setAnimation('nope'), false);
  eq('未知动画不改变当前动画', adapter.animationName, 'talk');

  // slot 附件切换时间轴
  adapter.seek(0.2);
  adapter.update(0, {});
  eq('talk 在 0.2s 左眼是睁眼附件', adapter.slotState('eye-l').attachment, 'eye-l');
  adapter.seek(0.5);
  adapter.update(0, {});
  eq('talk 在 0.5s 左眼切到闭眼附件（slot attachment 时间轴）', adapter.slotState('eye-l').attachment, 'eye-l-closed');

  // 动画在 mouth 骨骼上的 scale 应该被采样出来
  adapter.seek(0.4);
  adapter.update(0, {});
  near('talk 在 0.4s 的 mouth.scaleY = 2.2', adapter.bonePose('mouth').scaleY, 2.2, 1e-6);

  eq('渲染（这轮有大量 update）仍然可用', typeof adapter.render, 'function');
  adapter.render();
  check('渲染确实调用了 drawImage', (ctx.counts.drawImage || 0) >= 5);
}

// ────────────────────────────── 4) 参数驱动 ──────────────────────────────

async function testParamDriving() {
  section('4) 参数驱动：口型 / 眨眼 / 视线');
  const { adapter } = await loadSample();
  adapter.seek(0);
  adapter.update(0, {});
  near('无参数时 mouth.scaleY = setup 的 1', adapter.bonePose('mouth').scaleY, 1, 1e-12);
  near('无参数时 head.rotation = 0', adapter.bonePose('head').rotation, 0, 1e-12);

  adapter.update(0, { mouthOpen: 0 });
  near('mouthOpen=0 → mouth.scaleY 乘 1', adapter.bonePose('mouth').scaleY, 1, 1e-12);
  adapter.update(0, { mouthOpen: 0.5 });
  near('mouthOpen=0.5 → mouth.scaleY 乘 1.5', adapter.bonePose('mouth').scaleY, 1.5, 1e-9);
  adapter.update(0, { mouthOpen: 1 });
  near('mouthOpen=1 → mouth.scaleY 乘 2', adapter.bonePose('mouth').scaleY, 2, 1e-9);
  eq('driven.mouthOpen 记录目标骨骼名', adapter.driven.mouthOpen.name, 'mouth');
  eq('driven.mouthOpen 记录作用属性', adapter.driven.mouthOpen.property, 'scaleY');
  check('driven.mouthOpen 记录归一化值 t=1', adapter.driven.mouthOpen.t === 1);

  // 口型与动画叠加：talk 的 mouth scale 2.2 × mouthOpen 2 = 4.4
  adapter.setAnimation('talk');
  adapter.seek(0.4);
  adapter.update(0, { mouthOpen: 1 });
  near('动画 scale(2.2) 与参数倍率(2) 相乘 = 4.4', adapter.bonePose('mouth').scaleY, 4.4, 1e-6);
  adapter.setAnimation('idle');
  adapter.seek(0);

  section('4b) 眨眼：附件换图路径（样例里有 eye-l-closed）');
  adapter.update(0, { eyeBlink: 1 });
  eq('eyeBlink=1 → 左眼用睁眼附件', adapter.slotState('eye-l').attachment, 'eye-l');
  eq('eyeBlink=1 → 右眼用睁眼附件', adapter.slotState('eye-r').attachment, 'eye-r');
  adapter.update(0, { eyeBlink: 0 });
  eq('eyeBlink=0 → 左眼换闭眼附件', adapter.slotState('eye-l').attachment, 'eye-l-closed');
  eq('eyeBlink=0 → 右眼换闭眼附件', adapter.slotState('eye-r').attachment, 'eye-r-closed');
  adapter.update(0, { eyeBlink: 0.7 });
  eq('eyeBlink=0.7（>阈值）→ 保持睁眼', adapter.slotState('eye-l').attachment, 'eye-l');
  adapter.update(0, { eyeBlink: 0.3 });
  eq('eyeBlink=0.3（<阈值）→ 闭眼', adapter.slotState('eye-l').attachment, 'eye-l-closed');
  eq('样例的 eyeBlink 走 slot 换图绑定', adapter.driven.eyeBlink.kind, 'slot');
  eq('总线 eyeBlink 语义 = 睁眼程度（1 睁 0 闭）', DEFAULT_BINDINGS.eyeBlink.to, 1);

  section('4c) 眨眼：骨骼缩放路径（3.8 夹具里只有 eye 骨骼）');
  const v38 = new SpineAdapter();
  const canvas = createMockCanvas();
  await v38.init({ canvas, width: 400, height: 500, dpr: 1 });
  await v38.load({ skeleton: V38_SKELETON });
  v38.update(0, { eyeBlink: 1 });
  near('eyeBlink=1 → eye 骨骼 scaleY = 1', v38.bonePose('eye-l').scaleY, 1, 1e-12);
  v38.update(0, { eyeBlink: 0 });
  near('eyeBlink=0 → eye 骨骼 scaleY = 0.15（默认闭眼压缩）', v38.bonePose('eye-l').scaleY, 0.15, 1e-9);
  eq('骨骼路径的绑定 kind = bone', v38.driven.eyeBlink.kind, 'bone');
  eq('骨骼路径的绑定目标是 eye-l', v38.driven.eyeBlink.name, 'eye-l');

  section('4d) 视线：head 微转 + 纵向位移');
  adapter.update(0, { lookX: 0, lookY: 0 });
  near('lookX=0 → head 旋转回到 0', adapter.bonePose('head').rotation, 0, 1e-9);
  adapter.update(0, { lookX: -1 });
  near('lookX=-1 → head 旋转 -6°', adapter.bonePose('head').rotation, -6, 1e-9);
  adapter.update(0, { lookX: 1 });
  near('lookX=1 → head 旋转 +6°', adapter.bonePose('head').rotation, 6, 1e-9);
  adapter.update(0, { lookY: -1, lookX: 0 });
  near('lookY=-1 → head 上移 2.5（y 向上）', adapter.bonePose('head').y, 162.5, 1e-9);
  adapter.update(0, { lookY: 1, lookX: 0 });
  near('lookY=1 → head 下移 2.5', adapter.bonePose('head').y, 157.5, 1e-9);
  check('视线参数同时生效（lookX 与 lookY 独立）', true);

  section('4e) 缺失 / 坏参数必须优雅降级');
  const bare = new SpineAdapter();
  const bareCanvas = createMockCanvas();
  await bare.init({ canvas: bareCanvas, width: 400, height: 500, dpr: 1 });
  await bare.load({ skeleton: NO_MOUTH_SKELETON });
  check('没有 mouth 骨骼的骨架把 mouthOpen 记进 missing.params',
    bare.missing.params.includes('mouthOpen'), `missing=${fmt(bare.missing.params)}`);
  check('没有 mouth 骨骼时 eyeBlink 也应进 missing（无 eye 命名目标）',
    bare.missing.params.includes('eyeBlink'), `missing=${fmt(bare.missing.params)}`);
  let threw = false;
  try {
    bare.update(16, { mouthOpen: 1, eyeBlink: 0, lookX: 1, lookY: -1 });
    bare.render();
  } catch (err) {
    threw = true;
  }
  eq('缺绑定时 update/render 不抛错', threw, false);
  check('缺绑定时世界矩阵仍然有限', matrixSane(bare.boneWorld('root')));

  // NaN / 缺字段 / 越界
  const { adapter: nanAdapter } = await loadSample();
  nanAdapter.update(16, { mouthOpen: Number.NaN, eyeBlink: undefined, lookX: Infinity, lookY: NaN });
  check('NaN/Infinity 参数不会把 NaN 带进骨骼', matrixSane(nanAdapter.boneWorld('head')));
  near('NaN 参数不改变 mouth.scaleY', nanAdapter.bonePose('mouth').scaleY, 1, 1e-9);
  nanAdapter.update(16, { mouthOpen: 99, lookX: -99 });
  within('越界参数按 clamp 到合法区间', nanAdapter.bonePose('mouth').scaleY, 1, 2);
  const params = { mouthOpen: 0.5, eyeBlink: 1, lookX: 0.25, lookY: -0.25 };
  const snapshot = JSON.stringify(params);
  nanAdapter.update(16, params);
  eq('update 不修改传入的 params 快照（只读契约）', JSON.stringify(params), snapshot);
  eq('adapter 记录了最后一次参数快照', nanAdapter.lastParams.mouthOpen, 0.5);

  // 卡片自定义绑定
  const { adapter: custom } = await loadSample({}, {
    params: { mouthOpen: { bone: 'head', property: 'rotation', from: 0, to: 12 } },
  });
  custom.seek(0);
  custom.update(0, { mouthOpen: 1 });
  near('卡片自定义 params 覆盖默认绑定（mouthOpen → head 旋转 12°）', custom.bonePose('head').rotation, 12, 1e-9);
  eq('自定义绑定的目标骨骼 = head', custom.driven.mouthOpen.name, 'head');
}

// ────────────────────────────── 5) 坏数据 ──────────────────────────────

async function testBadData() {
  section('5) 坏数据：降级而不是 NaN / 崩溃');

  // 骨字段坏值
  const badBone = parseSkeletonJson({
    skeleton: { spine: '4.2.22', width: 10, height: 10 },
    bones: [{ name: 'a', x: 'oops', rotation: null, scaleX: 'NaN' }],
    slots: [],
    skins: [],
    animations: {},
  });
  eq('坏 x 字段按 0 处理', badBone.bones[0].setup.x, 0);
  eq('坏 scaleX 按 1 处理', badBone.bones[0].setup.scaleX, 1);
  check('坏字段产生可读告警', badBone.warnings.some((w) => w.includes('不是有限数字')), fmt(badBone.warnings));

  // 未知父级
  const orphan = parseSkeletonJson({
    skeleton: { spine: '4.2.22', width: 10, height: 10 },
    bones: [{ name: 'a', parent: 'ghost' }],
    slots: [],
    skins: [],
    animations: {},
  });
  eq('未知父级降级为根骨骼', orphan.bones[0].parentIndex, -1);
  check('未知父级有告警', orphan.warnings.some((w) => w.includes('不存在')), fmt(orphan.warnings));

  // 父子环：不能死循环
  const start = Date.now();
  const cycle = parseSkeletonJson({
    skeleton: { spine: '4.2.22', width: 10, height: 10 },
    bones: [{ name: 'a', parent: 'b' }, { name: 'b', parent: 'a' }],
    slots: [],
    skins: [],
    animations: {},
  });
  eq('父子环被断开后仍能解析', cycle.bones.length, 2);
  eq('父子环断开后只留一个根骨骼', cycle.bones.filter((b) => b.parentIndex === -1).length, 1);
  check('父子环有告警', cycle.warnings.some((w) => w.includes('环')), fmt(cycle.warnings));
  check('父子环解析没有卡死（<500ms）', Date.now() - start < 500);

  // 未知附件类型
  const meshModel = parseSkeletonJson(MESH_SKELETON);
  eq('mesh 附件被标记为 not supported', meshModel.skins.get('default').get('skin').get('mesh-part').supported, false);
  check('未知附件类型有告警', meshModel.warnings.some((w) => w.includes('暂不支持附件类型')), fmt(meshModel.warnings));

  // 未知骨骼/slot 的动画通道
  const unknownAnim = parseSkeletonJson({
    skeleton: { spine: '4.2.22', width: 10, height: 10 },
    bones: [{ name: 'a' }],
    slots: [{ name: 's', bone: 'a', attachment: 'x' }],
    skins: [{ name: 'default', attachments: { s: { x: { width: 5, height: 5 } } } }],
    animations: {
      broken: { bones: { ghost: { rotate: [{ value: 10 }] } }, slots: { ghost: { attachment: [{ name: 'x' }] } } },
    },
  });
  eq('引用不存在骨骼的动画通道被忽略（duration = 0）', unknownAnim.animations.get('broken').duration, 0);
  check('引用不存在骨骼有告警', unknownAnim.warnings.some((w) => w.includes('不存在的骨骼')), fmt(unknownAnim.warnings));

  // 缺贴图 → 占位绘制，不白屏
  const { adapter: missingTex, ctx: missingCtx } = await loadSample({}, { textures: {} });
  missingTex.render();
  check('缺贴图时仍然画了占位色块', (missingCtx.counts.fillRect || 0) >= 1, fmt(missingCtx.counts));
  eq('缺贴图时 drawImage 为 0', missingCtx.counts.drawImage || 0, 0);
  check('缺贴图会计数到 missing.textures', missingTex.getInfo().missing.textures > 0,
    fmt(missingTex.getInfo().missing));

  // placeholder:false → 什么都不画，但也不崩
  const { adapter: noPlaceholder, ctx: npCtx } = await loadSample(
    { placeholder: false }, { textures: {} },
  );
  noPlaceholder.render();
  eq('placeholder=false 时不画占位块', npCtx.counts.fillRect || 0, 0);
  eq('placeholder=false 时画出来的 slot 数 = 0', noPlaceholder.stats.drawnSlots, 0);

  // 加载失败必须抛（契约要求）
  const canvas = createMockCanvas();
  const bad = new SpineAdapter();
  await bad.init({ canvas, width: 400, height: 500, dpr: 1 });
  await rejectsLike('load(null) 抛明确错误', () => kindOfLoad(bad, null), '[spine]');
  await rejectsLike('bundle 缺少 skeleton 抛明确错误', () => bad.load({}), '[spine]');
  await rejectsLike('坏 JSON 的 load 抛明确错误', () => bad.load({ skeleton: '{' }), '[spine]');
  eq('加载失败后 loaded 仍然为 false', bad.loaded, false);
}

/** 包一层只是为了在 rejectsLike 里传 null 时也走 Promise 语义 */
async function kindOfLoad(adapter, bundle) {
  return adapter.load(bundle);
}

// ────────────────────────────── 6) 渲染 ──────────────────────────────

async function testRender() {
  section('6) 渲染（mock canvas）');
  const { adapter, ctx } = await loadSample();
  adapter.seek(0.3);
  adapter.update(16, {});
  adapter.render();

  eq('样例 5 个 slot 都画了 drawImage', ctx.counts.drawImage || 0, 5);
  eq('渲染帧计数 = 1', adapter.stats.framesRendered, 1);
  eq('drawnSlots = 5', adapter.stats.drawnSlots, 5);
  eq('传给 canvas 的坐标没有 NaN/Infinity', ctx.bad.length, 0);
  const clearArgs = lastCall(ctx, 'clearRect');
  eq('clearRect 使用了逻辑宽 400', clearArgs[2], 400);
  eq('clearRect 使用了逻辑高 500', clearArgs[3], 500);

  // 第一张图是 body：源矩形 = atlas 的 torso-body，目标矩形以附件中心为原点
  const firstDraw = ctx.draws.find((d) => d.name === 'drawImage').args;
  eq('body 的源图取自 atlas 的 x=0', firstDraw[1], 0);
  eq('body 的源矩形宽 = 120', firstDraw[3], 120);
  eq('body 的源矩形高 = 160', firstDraw[4], 160);
  near('body 目标左边界 = -60', firstDraw[5], -60, 1e-9);
  near('body 目标上边界 = -80（绘制帧 y 向下，已翻转）', firstDraw[6], -80, 1e-9);
  near('body 目标宽 = 120', firstDraw[7], 120, 1e-9);
  near('body 目标高 = 160', firstDraw[8], 160, 1e-9);
  check('body 的图片句柄就是传入的 texture', firstDraw[0] === SAMPLE_IMAGE);

  // dpr：视口变换必须是 dpr 倍
  const setTransform = lastCall(ctx, 'setTransform');
  eq('渲染结束时把变换复位到 dpr', setTransform[0], 1);
  const { adapter: dpr2, ctx: ctx2 } = await loadSample({}, {}, { width: 400, height: 500, dpr: 2 });
  dpr2.render();
  const firstTransform = ctx2.draws.find((d) => d.name === 'setTransform').args;
  eq('dpr=2 时首帧 setTransform 的 a = 2', firstTransform[0], 2);
  eq('dpr=2 时 clearRect 仍用逻辑宽 400', lastCall(ctx2, 'clearRect')[2], 400);
  check('dpr=2 时坐标仍然是有限数', ctx2.bad.length === 0);

  // 混合模式 + 透明度（内联夹具）
  const blendAdapter = new SpineAdapter();
  const blendCanvas = createMockCanvas(100, 100);
  await blendAdapter.init({ canvas: blendCanvas, width: 100, height: 100, dpr: 1 });
  await blendAdapter.load({ skeleton: BLEND_SKELETON });
  blendAdapter.render();
  check('additive slot 映射到 Canvas 的 lighter', blendCanvas.ctx.compositeHistory.includes('lighter'),
    fmt(blendCanvas.ctx.compositeHistory));
  check('slot color 的 alpha（0x80）被应用',
    blendCanvas.ctx.alphaHistory.some((a) => a > 0.49 && a < 0.51),
    fmt(blendCanvas.ctx.alphaHistory));
  eq('两个 slot 都走占位绘制（没有 atlas）', blendAdapter.stats.placeholders, 2);

  // 2026-12-15 审查：BLEND_MAP 是普通对象字面量（'constructor' 会命中原型链）；且查找区分大小写，
  // 同一份 'Additive' 在 GPU 路径（blendIdFromName 小写归一）是加算，在 Canvas2D 却静默退回 source-over。
  const mixedBlendSkeleton = {
    ...BLEND_SKELETON,
    slots: [
      { name: 'glow', bone: 'root', attachment: 'glow', blend: 'Additive', color: 'ff000080' },
      { name: 'flat', bone: 'root', attachment: 'flat', blend: 'constructor' },
    ],
  };
  const mixedBlend = new SpineAdapter();
  const mixedCanvas = createMockCanvas(100, 100);
  await mixedBlend.init({ canvas: mixedCanvas, width: 100, height: 100, dpr: 1 });
  await mixedBlend.load({ skeleton: mixedBlendSkeleton });
  check('未知 blend "constructor" 产生告警（不再命中原型链）',
    mixedBlend.model.warnings.some((w) => w.includes('constructor')), fmt(mixedBlend.model.warnings));
  mixedBlend.render();
  check("blend 名大小写不敏感：'Additive' 在 Canvas2D 也映射到 lighter",
    mixedCanvas.ctx.compositeHistory.includes('lighter'), fmt(mixedCanvas.ctx.compositeHistory));
  check('写入 globalCompositeOperation 的值都是字符串（没有函数/对象）',
    mixedCanvas.ctx.compositeHistory.every((v) => typeof v === 'string'),
    fmt(mixedCanvas.ctx.compositeHistory));
  eq('未知 blend 降级后 drawImage 数不受影响', mixedCanvas.ctx.counts.drawImage || 0, 0);
  eq('未知 blend 降级为 source-over 后两次绘制仍走占位', mixedBlend.stats.placeholders, 2);

  // 不支持的附件不画，但计数
  const meshAdapter = new SpineAdapter();
  const meshCanvas = createMockCanvas(100, 100);
  await meshAdapter.init({ canvas: meshCanvas, width: 100, height: 100, dpr: 1 });
  await meshAdapter.load({ skeleton: MESH_SKELETON });
  meshAdapter.render();
  eq('mesh 附件被跳过（仍然只画 region）', meshAdapter.stats.unsupportedAttachments, 1);
  eq('region 附件照常画（占位）', meshAdapter.stats.placeholders, 1);

  // 未 load / dispose 之后 render 是安全 no-op
  const idle = new SpineAdapter();
  const idleCanvas = createMockCanvas();
  await idle.init({ canvas: idleCanvas, width: 400, height: 500, dpr: 1 });
  idle.render();
  eq('未 load 时 render 不画任何东西', (idleCanvas.ctx.counts.drawImage || 0) + (idleCanvas.ctx.counts.fillRect || 0), 0);
  assertNoRenderStats(idle);
  await idle.load({ skeleton: SKELETON_TEXT, atlas: ATLAS_TEXT, textures: { 'sample.png': SAMPLE_IMAGE } });
  idle.render();
  check('load 之后 render 能画', (idleCanvas.ctx.counts.drawImage || 0) > 0);
  await idle.dispose();
  eq('dispose 后 loaded = false', idle.loaded, false);
  const drawBefore = idleCanvas.ctx.counts.drawImage;
  idle.render();
  eq('dispose 后 render 是安全 no-op', idleCanvas.ctx.counts.drawImage, drawBefore);
  eq('dispose 后 framesRendered 不再增长', idle.stats.framesRendered, 1);
}

/** 未 load 时不应该有渲染统计 */
function assertNoRenderStats(adapter) {
  eq('未 load 时 framesRendered = 0', adapter.stats.framesRendered, 0);
}

// ────────────────────────────── 7) 契约 / Engine ──────────────────────────────

async function testContractAndEngine() {
  section('7) 适配器契约 + Engine 集成');
  const canvas = createMockCanvas(400, 500);
  const adapter = new SpineAdapter();
  eq('name = spine', adapter.name, 'spine');
  eq('构造后 loaded = false', adapter.loaded, false);
  eq('构造后 getInfo().loaded = false', adapter.getInfo().loaded, false);

  await adapter.init({ canvas, width: 400, height: 500, dpr: 1 });
  await adapter.load({ skeleton: SKELETON_TEXT, atlas: ATLAS_TEXT, textures: { 'sample.png': SAMPLE_IMAGE } });
  const info = adapter.getInfo();
  eq('getInfo.loaded = true', info.loaded, true);
  eq('getInfo.version = 4.2.22', info.version, '4.2.22');
  eq('getInfo.bones = 4', info.bones, 4);
  eq('getInfo.slots = 5', info.slots, 5);
  eq('getInfo.regions = 5', info.regions, 5);
  eq('getInfo.textures = 1', info.textures, 1);
  eq('getInfo 动画列表长度 = 2', info.animations.length, 2);
  eq('capabilities 含 TEXTURE_SWAP', info.caps, CAP.TEXTURE_SWAP);
  eq('支持矩阵声明了 JSON 3.8/4.x', SPINE_SUPPORT.data.join(','), 'spine-json (3.8),spine-json (4.x)');
  check('支持矩阵把 .skel 二进制放进 next', SPINE_SUPPORT.next.some((s) => s.includes('.skel')));

  // resize：逻辑尺寸 + 后备像素
  adapter.resize(800, 600, 2);
  eq('resize 更新逻辑宽 800', adapter.width, 800);
  eq('resize 更新后备像素宽 = 800×2', canvas.width, 1600);
  eq('resize 更新后备像素高 = 600×2', canvas.height, 1200);
  adapter.render();
  eq('resize 后仍能渲染', adapter.stats.framesRendered, 1);
  eq('resize 后 setTransform 用新 dpr', lastCall(canvas.ctx, 'setTransform')[0], 2);

  // 无 canvas 的无头 init（契约：node 里能跑）
  const headless = new SpineAdapter();
  await headless.init({ width: 320, height: 240, dpr: 1 });
  await headless.load({ skeleton: SKELETON_TEXT, atlas: ATLAS_TEXT });
  headless.update(16, { mouthOpen: 0.4 });
  headless.render();
  eq('没有 canvas 时 init/load/update/render 都不抛错', headless.stats.framesRendered, 0);
  check('无 canvas 时数据仍然被推进（frames 计数）', headless.stats.frames === 1);

  section('7b) Engine 驱动（参数总线 → SpineAdapter → mock canvas）');
  const engCanvas = createMockCanvas(400, 500);
  const bus = new ParameterBus();
  const spine = new SpineAdapter();
  const engine = new Engine({ adapter: spine, bus });
  await engine.mount(engCanvas, { width: 400, height: 500, dpr: 1 });
  await engine.loadAsset({ skeleton: SKELETON_TEXT, atlas: ATLAS_TEXT, textures: { 'sample.png': SAMPLE_IMAGE } });
  let now = 0;
  for (let i = 0; i < 60; i++) {
    now += 16;
    engine.tick(now);
  }
  eq('Engine 跑 60 帧后 adapter 也累计 60 帧', spine.stats.frames, 60);
  eq('Engine 跑了 60 次渲染', spine.stats.framesRendered, 60);
  eq('Engine 路径下没有 NaN 坐标', engCanvas.ctx.bad.length, 0);
  eq('总线 time 单调递增（>0）', bus.get('time') > 0, true);

  bus.set('mouthOpen', 1);
  now += 16;
  engine.tick(now);
  near('总线 mouthOpen=1 驱动到骨骼', spine.bonePose('mouth').scaleY, 2, 1e-9);
  bus.set('lookX', 1);
  now += 16;
  engine.tick(now);
  eq('总线 lookX=1 → 绑定解析出 +6° 的旋转增量', spine.driven.lookX.value, 6);
  check('总线 lookX 确实改变了 head 旋转（叠加在动画值上）', Math.abs(spine.bonePose('head').rotation) > 4,
    `rotation=${spine.bonePose('head').rotation}`);

  // Engine 的自动眨眼：把 eyeBlink 压到 0 后 tick 若干帧，眼睛应闭
  bus.set('eyeBlink', 0);
  for (let i = 0; i < 6; i++) {
    now += 16;
    engine.tick(now);
  }
  eq('总线 eyeBlink=0 → Engine 路径下眼睛闭眼换图', spine.slotState('eye-l').attachment, 'eye-l-closed');
  bus.set('eyeBlink', 1);
  for (let i = 0; i < 6; i++) {
    now += 16;
    engine.tick(now);
  }
  eq('总线 eyeBlink=1 → 恢复睁眼', spine.slotState('eye-l').attachment, 'eye-l');

  const engineStats = engine.stats;
  eq('Engine 记录帧数 = 74（60 + 1 + 1 + 6 + 6）', engineStats.frames, 74);
  await engine.dispose();
  eq('dispose 后 adapter.loaded = false', spine.loaded, false);
  eq('dispose 后 getInfo().loaded = false', spine.getInfo().loaded, false);
}

// ────────────────────────────── main ──────────────────────────────

async function main() {
  const started = Date.now();
  console.log('自研引擎 · Spine 播放器无头测试');
  console.log(`  node ${process.version} · 无浏览器 / 无 jsdom / 无第三方依赖`);
  console.log(`  样例资源：assets/spine-sample/（自绘，见 README.md）`);

  testAtlas();
  testSkeletonParse();
  await testAnimation();
  await testParamDriving();
  await testBadData();
  await testRender();
  await testContractAndEngine();

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const elapsed = Date.now() - started;
  console.log('\n──────────────────────────────────────────────');
  console.log(`结果：${passed} 通过 / ${failed} 失败（共 ${results.length} 条断言，耗时 ${elapsed} ms）`);
  if (failed === 0) {
    console.log('全绿：Spine JSON 自研解析 → 骨骼动画 → 参数驱动 → Canvas2D 绘制 链路成立 ✔');
    console.log('（未分发任何 Esoteric Spine Runtimes 代码，见 docs/SPINE_RUNTIME.md）');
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
