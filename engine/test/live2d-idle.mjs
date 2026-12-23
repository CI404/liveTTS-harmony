#!/usr/bin/env node
/**
 * 自研引擎 · Live2D 通用程序化待机（src/anim/live2d-idle.js）无头验证。
 *
 * 跑法：
 *   cd engine
 *   node test/live2d-idle.mjs
 *
 * 覆盖：
 *   1) 语义参数解析：标准名 / 别名 / 模糊匹配 / 缺失计数 / 不误匹配；
 *   2) 纯数学：非对称呼吸波、双频重心波（非周期）、easing；
 *   3) 模块（合成模型）：呼吸非对称、随机头微目标范围与随机性/seed 可复现、
 *      偶尔歪头与错开、双连眨概率与随机节律、与 eyeBlink 的 min 合成与让位、
 *      mood 调制（幅度/频率/可关/未知回退/平滑）、说话轻点头、指针跟随与回中、
 *      缺参数优雅降级、极端参数安全阀、无 NaN、revert 防累加、blend/yield/开关、
 *      热路径零分配；
 *   4) 适配器集成（真 Cubism Core + 真模型 Hiyori/xya/hk416/春田）：同一套参数，
 *      三个以上模型都动、都在参数范围内、顶点无 NaN；外部 eyeBlink 协调、口型不被写、
 *      动作让位与恢复、blend 0.5 减半、关掉回基准、切卡后重解析、零分配与每帧耗时。
 *
 * 零第三方依赖。任何断言失败 → exit code 1。
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import {
  Live2DIdle, LIVE2D_IDLE_VERSION, LIVE2D_IDLE_ROLES, LIVE2D_IDLE_DEFAULTS,
  resolveLive2DIdleParams, normalizeLive2DParamId, asymmetricBreathWave, dualFreqSway, easeSine01,
} from '../src/anim/live2d-idle.js';
import { Live2DAdapter } from '../src/adapters/live2d.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CORE_PATH = join(ROOT, 'assets', 'live2d-core', 'live2dcubismcore.min.js');
const HIYORI_PATH = join(ROOT, 'assets', 'live2d-hiyori', 'Hiyori.model3.json');
const XYA_CANDIDATES = [join(ROOT, '_fixtures', 'live2d', 'xya', 'live2d', 'xya.model3.json')];
const HK416_CANDIDATES = [join(ROOT, '_fixtures', 'live2d', 'hk416', 'live2d', 'hk416.model3.json')];
const SPRINGFIELD_CANDIDATES = [join(ROOT, '_fixtures', 'live2d', 'springfield', 'live2d', 'normal.model3.json')];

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

// ────────────────────────────── 合成标准模型（22 个语义角色） ──────────────────────────────

const STD_IDS = [
  'ParamAngleX', 'ParamAngleY', 'ParamAngleZ',
  'ParamBodyAngleX', 'ParamBodyAngleY', 'ParamBodyAngleZ',
  'ParamBreath', 'ParamChest', 'ParamShoulder',
  'ParamEyeLOpen', 'ParamEyeROpen', 'ParamEyeLSmile', 'ParamEyeRSmile',
  'ParamEyeBallX', 'ParamEyeBallY',
  'ParamMouthOpenY', 'ParamMouthForm', 'ParamCheek',
  'ParamHairFront', 'ParamHairBack', 'ParamHairSide', 'ParamHairAhoge',
];
const STD_MINS = [-30, -30, -30, -10, -10, -10, 0, 0, -1, 0, 0, 0, 0, -1, -1, 0, -1, -1, -1, -1, -1, -10];
const STD_MAXS = [30, 30, 30, 10, 10, 10, 1, 1, 1, 1.2, 1.2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 10];
const STD_DEFS = [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0];
const IDX = Object.fromEntries(STD_IDS.map((id, i) => [id, i]));

const DEFAULT_SEED = 0x2f6e2b1;
const CTX = { mood: 'neutral', speaking: false, eyeBlink: 1, motionWeight: 0 };

function makeIdle(options = {}, overrides = {}) {
  return new Live2DIdle({
    ids: overrides.ids || STD_IDS,
    mins: overrides.mins || STD_MINS,
    maxs: overrides.maxs || STD_MAXS,
    defaults: overrides.defs || STD_DEFS,
    options: { enabled: true, seed: DEFAULT_SEED, ...options },
  });
}

function newValues(defs = STD_DEFS) {
  return Float64Array.from(defs);
}

function cloneCtx(ctx = CTX) {
  return { mood: ctx.mood, speaking: ctx.speaking, eyeBlink: ctx.eyeBlink, motionWeight: ctx.motionWeight };
}

/** 模拟一帧（和适配器一致：revert → （基准写入）→ update → apply） */
function stepIdle(idle, values, dt, ctx, base = null) {
  idle.revert(values);
  if (base) for (let i = 0; i < base.length; i++) values[i] = base[i];
  idle.update(dt, ctx);
  return idle.apply(values);
}

function firstExisting(paths) {
  for (const p of paths) if (existsSync(p)) return p;
  return null;
}

function createMockCanvas() {
  return { width: 600, height: 800, getContext() { return null; } };
}

const BASE_PARAMS = { mouthOpen: 0, eyeBlink: 1, lookX: 0, lookY: 0, mood: 'neutral', speaking: false };

async function bootAdapter(model3Path, idleOptions, extra = {}) {
  const adapter = new Live2DAdapter({
    live2d: { enabled: true, corePath: CORE_PATH },
    ...(idleOptions !== undefined ? { idle: idleOptions } : {}),
  });
  await adapter.init({ canvas: createMockCanvas(), width: 600, height: 800, dpr: 1, allowNo2d: true });
  await adapter.load({ model3Path, ...extra });
  return adapter;
}

// ────────────────────────────── 1. 语义参数解析 ──────────────────────────────

function testResolution() {
  section('1. 语义参数解析：标准名 / 别名 / 模糊 / 缺失计数 / 不误匹配');

  eq('归一化：ParamAngleX → anglex', normalizeLive2DParamId('ParamAngleX'), 'anglex');
  eq('归一化：PARAM_CHEEK → cheek', normalizeLive2DParamId('PARAM_CHEEK'), 'cheek');
  eq('归一化：ParameterBodyAngleX → bodyanglex', normalizeLive2DParamId('ParameterBodyAngleX'), 'bodyanglex');
  eq('归一化：Param_Angle_Rotation_1_ArtMesh62 → anglerotation1artmesh62',
    normalizeLive2DParamId('Param_Angle_Rotation_1_ArtMesh62'), 'anglerotation1artmesh62');
  eq('归一化：null → 空串', normalizeLive2DParamId(null), '');
  eq('归一化：数字 → 空串', normalizeLive2DParamId(123), '');

  const full = resolveLive2DIdleParams(STD_IDS);
  eq('标准 22 个角色全部解析（22/22）', full.resolvedCount, 22);
  eq('缺失数 = 0', full.missingCount, 0);
  eq('缺失列表为空', full.missing.length, 0);
  eq('totalRoles = 22', full.totalRoles, 22);
  eq('resolvedCount + missingCount = totalRoles', full.resolvedCount + full.missingCount, full.totalRoles);
  for (const role of LIVE2D_IDLE_ROLES) {
    check(`角色 ${role} 解析到正确参数`, typeof full.roles[role] === 'string' && full.roles[role].length > 0, fmt(full.roles[role]));
    eq(`角色 ${role} 的匹配方式是 exact`, full.methods[role], 'exact');
  }
  eq('byGroup.head = 3/3', full.byGroup.head.resolved, 3);
  eq('byGroup.body = 3/3', full.byGroup.body.resolved, 3);
  eq('byGroup.breath = 3/3', full.byGroup.breath.resolved, 3);
  eq('byGroup.eye = 6/6', full.byGroup.eye.resolved, 6);
  eq('byGroup.mouth = 3/3', full.byGroup.mouth.resolved, 3);
  eq('byGroup.secondary = 4/4', full.byGroup.secondary.resolved, 4);
  eq('matchCounts.exact = 22', full.matchCounts.exact, 22);
  eq('matchCounts.normalized = 0', full.matchCounts.normalized, 0);
  eq('matchCounts.fuzzy = 0', full.matchCounts.fuzzy, 0);
  eq('aliasMatches 为空', full.aliasMatches.length, 0);
  eq('fuzzyMatches 为空', full.fuzzyMatches.length, 0);

  // hk416 风格：PARAM_CHEEK 别名、缺笑眼/肩/胸/呆毛、忽略 PARAM_HAIR_FLUFFY/PARAM_RAGE/PARAM_TEAR/旋转参数
  const hkIds = [
    'ParamAngleX', 'ParamAngleY', 'ParamAngleZ', 'ParamEyeROpen', 'ParamEyeLOpen',
    'PARAM_HAIR_FLUFFY', 'PARAM_RAGE', 'ParamEyeBallX', 'ParamEyeBallY',
    'ParamMouthForm', 'ParamMouthOpenY', 'PARAM_CHEEK', 'PARAM_TEAR',
    'ParamBodyAngleX', 'ParamBodyAngleY', 'ParamBodyAngleZ', 'ParamBreath',
    'ParamHairFront', 'ParamHairSide', 'ParamHairBack', 'Param_Angle_Rotation11',
  ];
  const hk = resolveLive2DIdleParams(hkIds);
  eq('hk416 风格：resolvedCount = 17', hk.resolvedCount, 17);
  eq('hk416 风格：missingCount = 5', hk.missingCount, 5);
  eq('hk416 风格：cheek 解析到 PARAM_CHEEK', hk.roles.cheek, 'PARAM_CHEEK');
  eq('hk416 风格：cheek 是别名精确匹配', hk.methods.cheek, 'exact');
  eq('hk416 风格：hairSide 解析到 ParamHairSide', hk.roles.hairSide, 'ParamHairSide');
  eq('hk416 风格：eyeLSmile 缺失（null）', hk.roles.eyeLSmile, null);
  eq('hk416 风格：eyeRSmile 缺失（null）', hk.roles.eyeRSmile, null);
  eq('hk416 风格：shoulder 缺失（null）', hk.roles.shoulder, null);
  eq('hk416 风格：chest 缺失（null）', hk.roles.chest, null);
  eq('hk416 风格：hairAhoge 缺失（null）', hk.roles.hairAhoge, null);
  eq('hk416 风格：matchCounts.exact = 17（PARAM_CHEEK 在别名表里）', hk.matchCounts.exact, 17);
  eq('hk416 风格：matchCounts.normalized = 0', hk.matchCounts.normalized, 0);
  eq('hk416 风格：aliasMatches 为空（全部精确命中）', hk.aliasMatches.length, 0);
  eq('hk416 风格：fuzzyMatches 为空', hk.fuzzyMatches.length, 0);
  eq('hk416 风格：byGroup.secondary = 3/4', hk.byGroup.secondary.resolved, 3);
  eq('hk416 风格：byGroup.eye = 4/6', hk.byGroup.eye.resolved, 4);
  check('hk416 风格：PARAM_HAIR_FLUFFY 不被任何角色认领',
    !Object.values(hk.roles).includes('PARAM_HAIR_FLUFFY'));
  check('hk416 风格：PARAM_RAGE 不被任何角色认领', !Object.values(hk.roles).includes('PARAM_RAGE'));
  check('hk416 风格：PARAM_TEAR 不被任何角色认领', !Object.values(hk.roles).includes('PARAM_TEAR'));
  check('hk416 风格：旋转参数不被任何角色认领', !Object.values(hk.roles).includes('Param_Angle_Rotation11'));

  // xya 风格：只有 15 个标准角色，缺 chest/shoulder/cheek/hair*
  const xyaIds = [
    'Param11', 'ParamAngleX', 'ParamAngleY', 'ParamAngleZ',
    'ParamBodyAngleX', 'ParamBodyAngleY', 'ParamBodyAngleZ', 'ParamBreath',
    'ParamEyeLOpen', 'ParamEyeLSmile', 'ParamEyeROpen', 'ParamEyeRSmile',
    'ParamEyeBallX', 'ParamEyeBallY', 'ParamMouthForm', 'ParamMouthOpenY',
    'Param_Angle_Rotation_1_ArtMesh66',
  ];
  const xya = resolveLive2DIdleParams(xyaIds);
  eq('xya 风格：resolvedCount = 15', xya.resolvedCount, 15);
  eq('xya 风格：missingCount = 7', xya.missingCount, 7);
  eq('xya 风格：cheek 缺失', xya.roles.cheek, null);
  eq('xya 风格：hairFront 缺失', xya.roles.hairFront, null);
  eq('xya 风格：shoulder 缺失', xya.roles.shoulder, null);
  eq('xya 风格：bodyAngleX 仍解析到 ParamBodyAngleX', xya.roles.bodyAngleX, 'ParamBodyAngleX');
  eq('xya 风格：breath 仍解析到 ParamBreath', xya.roles.breath, 'ParamBreath');
  check('xya 风格：Param_Angle_Rotation_1_ArtMesh66 不被认领',
    !Object.values(xya.roles).includes('Param_Angle_Rotation_1_ArtMesh66'));
  check('xya 风格：missing 含 chest', xya.missing.includes('chest'));

  // 别名/模糊混合：PARAM_ANGLE_X 归一化、ParamAnglX/ParamAnglY/ParamHairFrnt 模糊
  const aliasIds = [
    'ParamAnglX', 'ParamAnglY', 'ParamAngleZ', 'param_eye_l_open', 'param_eye_r_open',
    'ParamEyeBallX', 'ParamEyeBallY', 'param_mouth_open_y', 'param_mouth_form',
    'ParamCheek', 'ParamHairFrnt', 'Param_Angle_Rotation_1_ArtMesh62', 'ParamFoo',
  ];
  const alias = resolveLive2DIdleParams(aliasIds);
  eq('模糊：ParamAnglX → angleX', alias.roles.angleX, 'ParamAnglX');
  eq('模糊：ParamAnglX 匹配方式 fuzzy', alias.methods.angleX, 'fuzzy');
  eq('模糊：ParamAnglY → angleY', alias.roles.angleY, 'ParamAnglY');
  eq('模糊：ParamAnglY 匹配方式 fuzzy', alias.methods.angleY, 'fuzzy');
  eq('归一键：param_eye_l_open → eyeLOpen（normalized）', alias.roles.eyeLOpen, 'param_eye_l_open');
  eq('归一键：param_eye_l_open 匹配方式 normalized', alias.methods.eyeLOpen, 'normalized');
  eq('归一键：param_eye_r_open → eyeROpen（normalized）', alias.roles.eyeROpen, 'param_eye_r_open');
  eq('归一键：param_mouth_open_y → mouthOpen（normalized）', alias.roles.mouthOpen, 'param_mouth_open_y');
  eq('归一键：param_mouth_form → mouthForm（normalized）', alias.roles.mouthForm, 'param_mouth_form');
  eq('模糊：ParamHairFrnt → hairFront', alias.roles.hairFront, 'ParamHairFrnt');
  eq('模糊：ParamHairFrnt 匹配方式 fuzzy', alias.methods.hairFront, 'fuzzy');
  eq('归一键：ParamAngleZ 精确匹配（exact 优先）', alias.methods.angleZ, 'exact');
  check('模糊：ParamFoo 不被任何角色认领', !Object.values(alias.roles).includes('ParamFoo'));
  check('模糊：旋转参数不被任何角色认领', !Object.values(alias.roles).includes('Param_Angle_Rotation_1_ArtMesh62'));
  eq('模糊：fuzzyMatches 含 angleX/angleY/hairFront',
    ['angleX', 'angleY', 'hairFront'].every((r) => alias.fuzzyMatches.includes(r)), true);
  eq('模糊：matchCounts.fuzzy = 3', alias.matchCounts.fuzzy, 3);
  eq('模糊：matchCounts.normalized = 4', alias.matchCounts.normalized, 4);
  const resolvedIds = Object.values(alias.roles).filter((v) => v !== null);
  eq('每个解析出的参数 ID 只被一个角色认领（无重复）', new Set(resolvedIds).size, resolvedIds.length);
  for (const role of LIVE2D_IDLE_ROLES) {
    check(`角色 ${role} 的 method 与 resolved 一致`,
      (alias.roles[role] === null) === (alias.methods[role] === null));
  }

  // 不过度匹配：只给 Y/Z 时不能把 X 模糊成 Y
  const partial = resolveLive2DIdleParams(['ParamAngleY', 'ParamAngleZ']);
  eq('只有 ParamAngleY/Z 时 angleX 保持缺失', partial.roles.angleX, null);
  eq('只有 ParamAngleY/Z 时 angleY 精确解析', partial.roles.angleY, 'ParamAngleY');
  eq('只有 ParamAngleY/Z 时 angleZ 精确解析', partial.roles.angleZ, 'ParamAngleZ');
  eq('只有 ParamAngleY/Z 时 missing 含 angleX', partial.missing.includes('angleX'), true);

  // 空/非法输入
  const empty = resolveLive2DIdleParams([]);
  eq('空数组：resolvedCount = 0', empty.resolvedCount, 0);
  eq('空数组：missingCount = 22', empty.missingCount, 22);
  eq('空数组：missing.length = 22', empty.missing.length, 22);
  eq('空数组：totalRoles = 22', empty.totalRoles, 22);
  eq('空数组：angleX 为 null', empty.roles.angleX, null);
  eq('空数组：byGroup.eye = 0/6', empty.byGroup.eye.resolved, 0);
  eq('空数组：missing 含 eyeLOpen', empty.missing.includes('eyeLOpen'), true);
  let threw = false;
  let nullRes = null;
  try { nullRes = resolveLive2DIdleParams(null); } catch { threw = true; }
  eq('null 输入不抛错', threw, false);
  eq('null 输入 resolvedCount = 0', nullRes.resolvedCount, 0);
  let objRes = null;
  try { objRes = resolveLive2DIdleParams({ foo: 1 }); } catch { objRes = 'threw'; }
  eq('对象输入不抛错且解析为空', objRes.resolvedCount, 0);
  const withJunk = resolveLive2DIdleParams([null, 42, 'ParamBreath', undefined]);
  eq('非法数组项被跳过、合法项照常解析', withJunk.roles.breath, 'ParamBreath');
  eq('非法数组项不产生误解析', withJunk.resolvedCount, 1);
}

// ────────────────────────────── 2. 纯数学 ──────────────────────────────

function testPureMath() {
  section('2. 纯数学：easing / 非对称呼吸波 / 双频重心波');

  near('easeSine01(0) = 0', easeSine01(0), 0);
  near('easeSine01(0.5) = 0.5', easeSine01(0.5), 0.5);
  near('easeSine01(1) = 1', easeSine01(1), 1);
  near('easeSine01(-1) 钳到 0', easeSine01(-1), 0);
  near('easeSine01(2) 钳到 1', easeSine01(2), 1);

  near('呼吸波 phase=0 → 0（呼尽）', asymmetricBreathWave(0, 0.42), 0, 1e-12);
  near('呼吸波 phase=inhaleFraction → 1（吸满）', asymmetricBreathWave(0.42, 0.42), 1, 1e-12);
  near('呼吸波 phase=1（回绕）→ 0', asymmetricBreathWave(1, 0.42), 0, 1e-12);
  near('呼吸波负相位 -0.58 回绕到 0.42 → 1', asymmetricBreathWave(-0.58, 0.42), 1, 1e-9);
  check('呼吸波 peak 之后已开始回落', asymmetricBreathWave(0.5, 0.42) < 1 && asymmetricBreathWave(0.5, 0.42) > 0.9,
    fmt(asymmetricBreathWave(0.5, 0.42)));
  // 非对称：上升（0→峰）比下降（峰→0）短
  let riseCross = -1;
  let fallCross = -1;
  let peakPhase = -1;
  let peakV = -1;
  let prev = asymmetricBreathWave(0, 0.42);
  for (let i = 1; i <= 1000; i++) {
    const p = i / 1000;
    const v = asymmetricBreathWave(p, 0.42);
    if (riseCross < 0 && prev < 0.5 && v >= 0.5) riseCross = p;
    if (v > peakV) { peakV = v; peakPhase = p; }
    if (riseCross >= 0 && fallCross < 0 && p > 0.5 && prev >= 0.5 && v < 0.5) fallCross = p;
    prev = v;
  }
  check('呼吸波 0.5 上升交叉 ≈ 0.21（吸气前半）', Math.abs(riseCross - 0.21) < 0.01, fmt(riseCross));
  check('呼吸波 0.5 下降交叉 ≈ 0.71（呼气后半）', Math.abs(fallCross - 0.71) < 0.01, fmt(fallCross));
  check('上升时间 < 下降时间（0.42 < 0.58）', riseCross < fallCross - 0.3, `${riseCross} vs ${fallCross}`);
  near('峰值相位 = inhaleFraction(0.42)', peakPhase, 0.42, 0.001);
  let rangeOk = true;
  let maxV = 0;
  let minV = 1;
  let monoRise = true;
  let monoFall = true;
  let prevV = 0;
  for (let i = 0; i <= 420; i++) {
    const v = asymmetricBreathWave(i / 1000, 0.42);
    if (!Number.isFinite(v) || v < -1e-12 || v > 1 + 1e-12) rangeOk = false;
    if (v > maxV) maxV = v;
    if (v < minV) minV = v;
    if (i > 0 && v < prevV - 1e-12) monoRise = false;
    prevV = v;
  }
  for (let i = 421; i <= 1000; i++) {
    const v = asymmetricBreathWave(i / 1000, 0.42);
    if (!Number.isFinite(v) || v < -1e-12 || v > 1 + 1e-12) rangeOk = false;
    if (v > maxV) maxV = v;
    if (v < minV) minV = v;
    if (v > prevV + 1e-12) monoFall = false;
    prevV = v;
  }
  check('呼吸波全程在 [0,1] 且有限', rangeOk);
  near('呼吸波峰值 = 1', maxV, 1, 1e-9);
  check('呼吸波谷值 ≤ 0.001', minV <= 0.001, fmt(minV));
  check('吸气段单调上升', monoRise);
  check('呼气段单调下降', monoFall);
  near('f=0.3：phase=0.3 → 1', asymmetricBreathWave(0.3, 0.3), 1, 1e-12);
  near('f=0.7：phase=0.7 → 1', asymmetricBreathWave(0.7, 0.7), 1, 1e-12);
  check('同一 phase 在 f=0.3 与 f=0.7 下波形不同',
    Math.abs(asymmetricBreathWave(0.15, 0.3) - asymmetricBreathWave(0.15, 0.7)) > 0.1);
  check('非法 phase=NaN → 0', asymmetricBreathWave(NaN, 0.42) === 0);
  check('非法 inhaleFraction=NaN 回退默认（phase=0.42 → 1）', Math.abs(asymmetricBreathWave(0.42, NaN) - 1) < 1e-9);
  check('inhaleFraction 过小被钳到 0.05（仍有限）', Number.isFinite(asymmetricBreathWave(0.5, -1)));
  check('inhaleFraction 过大被钳到 0.95（仍有限）', Number.isFinite(asymmetricBreathWave(0.5, 5)));

  // 双频重心波
  let swayMax = 0;
  let swayFinite = true;
  for (let i = 0; i < 4000; i++) {
    const v = dualFreqSway(i * 0.05, 0.1, 0.037, 0.3, 1.7);
    if (!Number.isFinite(v)) swayFinite = false;
    if (Math.abs(v) > swayMax) swayMax = Math.abs(v);
  }
  check('双频重心波全程有限', swayFinite);
  check('双频重心波 |value| ≤ 1（归一化）', swayMax <= 1 + 1e-12, fmt(swayMax));
  let monoErr = 0;
  for (let i = 0; i < 50; i++) {
    const t = i * 0.37;
    const a = dualFreqSway(t, 0.1, 0.037, 0, 1.7);
    const b = Math.sin(Math.PI * 2 * 0.1 * t);
    monoErr = Math.max(monoErr, Math.abs(a - b));
  }
  near('driftWeight=0 退化为单频正弦', monoErr, 0, 1e-12);
  let periodic = true;
  let nonPeriodicDiff = 0;
  for (let i = 0; i < 3000; i++) {
    const t = i * 0.05;
    const a = dualFreqSway(t, 0.1, 0.037, 0.3, 1.7);
    const b = dualFreqSway(t + 10, 0.1, 0.037, 0.3, 1.7);
    const d = Math.abs(a - b);
    if (d > nonPeriodicDiff) nonPeriodicDiff = d;
    if (d > 0.05) periodic = false;
  }
  check('双频叠加 t 与 t+10s 明显不同（非周期）', nonPeriodicDiff > 0.2, fmt(nonPeriodicDiff));
  eq('0.037 / 0.1 = 0.37 不是整数比 → 不会严格周期', Number.isInteger(0.037 / 0.1), false);
  check('driftWeight=0 时 t 与 t+10s 严格周期', (() => {
    let m = 0;
    for (let i = 0; i < 500; i++) {
      const t = i * 0.05;
      m = Math.max(m, Math.abs(dualFreqSway(t, 0.1, 0.037, 0, 1.7) - dualFreqSway(t + 10, 0.1, 0.037, 0, 1.7)));
    }
    return m < 1e-9;
  })());
  const shifted = Math.abs(dualFreqSway(3.3, 0.1, 0.037, 0.3, 1.7) - dualFreqSway(3.3, 0.1, 0.037, 0.3, 2.9));
  check('driftPhase 相位改变波形', shifted > 1e-3, fmt(shifted));
  check('负时间/大时间仍有限', Number.isFinite(dualFreqSway(-1234.5, 0.1, 0.037, 0.3, 1.7))
    && Number.isFinite(dualFreqSway(1e9, 0.1, 0.037, 0.3, 1.7)));
  check('非法时间/参数不产生 NaN', Number.isFinite(dualFreqSway(NaN, NaN, NaN, NaN, NaN)));
}

// ────────────────────────────── 3. 模块行为（合成模型） ──────────────────────────────

function testModuleBasics() {
  section('3.1 模块构造 / 默认值 / 初始增益');

  const idle = makeIdle();
  eq('模块版本号', idle.version, LIVE2D_IDLE_VERSION);
  eq('默认 enabled = true（适配器会传自己的默认 false）', idle.enabled, true);
  eq('默认 blend = 1', idle.blend, 1);
  eq('初始 gain = 0', idle.gain, 0);
  eq('标准模型可写槽 = 17', idle.writableCount, 17);
  eq('paramInfo.resolvedCount = 22', idle.paramInfo.resolvedCount, 22);
  eq('paramInfo.missingCount = 0', idle.paramInfo.missingCount, 0);
  eq('paramInfo.matchCounts.exact = 22', idle.paramInfo.matchCounts.exact, 22);
  const pi = idle.getParamInfo();
  eq('getParamInfo().version 一致', pi.version, LIVE2D_IDLE_VERSION);
  eq('getParamInfo().writableCount = 17', pi.writableCount, 17);
  eq('getParamInfo().roles.angleX = ParamAngleX', pi.roles.angleX, 'ParamAngleX');
  check('默认配置包含所有动作段', ['breath', 'sway', 'headTarget', 'tilt', 'look', 'blink', 'mood', 'speaking', 'safety']
    .every((k) => LIVE2D_IDLE_DEFAULTS[k] && typeof LIVE2D_IDLE_DEFAULTS[k] === 'object'));
  eq('DEFAULTS.blink.doubleChance = 0.15', LIVE2D_IDLE_DEFAULTS.blink.doubleChance, 0.15);
  eq('DEFAULTS.headTarget.minIntervalSec = 4', LIVE2D_IDLE_DEFAULTS.headTarget.minIntervalSec, 4);
  eq('DEFAULTS.headTarget.maxIntervalSec = 10', LIVE2D_IDLE_DEFAULTS.headTarget.maxIntervalSec, 10);
  eq('DEFAULTS.blink.minPeriodSec = 2.4', LIVE2D_IDLE_DEFAULTS.blink.minPeriodSec, 2.4);
  eq('DEFAULTS.blink.maxPeriodSec = 5.8', LIVE2D_IDLE_DEFAULTS.blink.maxPeriodSec, 5.8);
  eq('DEFAULTS.breath.inhaleFraction = 0.42', LIVE2D_IDLE_DEFAULTS.breath.inhaleFraction, 0.42);
  eq('DEFAULTS.safety.maxHeadDeg = 10', LIVE2D_IDLE_DEFAULTS.safety.maxHeadDeg, 10);
  eq('DEFAULTS.safety.maxBodyDeg = 6', LIVE2D_IDLE_DEFAULTS.safety.maxBodyDeg, 6);
  const vals = newValues();
  eq('gain=0 时 apply 不写参数', idle.apply(vals), 0);
  idle.update(1 / 60, CTX);
  check('第一帧后 gain 在 (0,1) 之间（平滑淡入）', idle.gain > 0 && idle.gain < 1, fmt(idle.gain));
  const info = idle.getInfo();
  eq('getInfo().active = true', info.active, true);
  check('getInfo().out 字段齐全', ['angleX', 'angleY', 'angleZ', 'bodyAngleX', 'bodyAngleY', 'bodyAngleZ',
    'breath', 'chest', 'shoulder', 'eyeOpen', 'eyeBallX', 'eyeBallY', 'hairFront', 'hairBack', 'hairSide', 'hairAhoge']
    .every((k) => typeof info.out[k] === 'number' && Number.isFinite(info.out[k])));
  eq('getInfo().limits.maxHeadDeg = 10', info.limits.maxHeadDeg, 10);
  check('getInfo().state 含呼吸相位/事件/眨眼状态',
    typeof info.state.breathPhase === 'number' && typeof info.state.targetActive === 'boolean'
    && typeof info.state.blinkState === 'number');
}

function testGeneralSimulation() {
  section('3.2 标准模型 30s 模拟：呼吸/摆动/眨眼/歪头都动且在范围内 + 关闭回基准');

  const idle = makeIdle();
  const vals = newValues();
  const seenMin = {};
  const seenMax = {};
  for (const id of STD_IDS) { seenMin[id] = Infinity; seenMax[id] = -Infinity; }
  let allFinite = true;
  let outFinite = true;
  let frames = 0;
  const total = 60 * 30;
  const ctx = cloneCtx();
  for (let i = 0; i < total; i++) {
    stepIdle(idle, vals, 1 / 60, ctx);
    frames++;
    for (const id of STD_IDS) {
      const v = vals[IDX[id]];
      if (!Number.isFinite(v)) allFinite = false;
      if (v < seenMin[id]) seenMin[id] = v;
      if (v > seenMax[id]) seenMax[id] = v;
    }
    const o = idle.out;
    for (const k of ['angleX', 'angleY', 'angleZ', 'bodyAngleX', 'bodyAngleY', 'bodyAngleZ',
      'breath', 'chest', 'shoulder', 'eyeOpen', 'eyeBallX', 'eyeBallY',
      'hairFront', 'hairBack', 'hairSide', 'hairAhoge', 'gain']) {
      if (!Number.isFinite(o[k])) outFinite = false;
    }
  }
  eq('模拟帧数 = 1800', frames, total);
  check('30s 内所有参数值全程有限（无 NaN/Infinity）', allFinite);
  check('30s 内 out 字段全程有限', outFinite);
  const range = (id) => seenMax[id] - seenMin[id];
  check('ParamAngleX 有可见摆动（range > 0.5°）', range('ParamAngleX') > 0.5, `range=${range('ParamAngleX')}`);
  check('ParamAngleY 有可见微动（range > 0.3°）', range('ParamAngleY') > 0.3, `range=${range('ParamAngleY')}`);
  check('ParamAngleZ 有歪头事件（range > 0.5°）', range('ParamAngleZ') > 0.5, `range=${range('ParamAngleZ')}`);
  check('ParamBodyAngleX 重心摆动（range > 0.5°）', range('ParamBodyAngleX') > 0.5, `range=${range('ParamBodyAngleX')}`);
  check('ParamBodyAngleY 呼吸微起伏（range > 0.1°）', range('ParamBodyAngleY') > 0.1, `range=${range('ParamBodyAngleY')}`);
  check('ParamBodyAngleZ 侧倾（range > 0.2°）', range('ParamBodyAngleZ') > 0.2, `range=${range('ParamBodyAngleZ')}`);
  near('ParamBreath 最小 ≈ 0', seenMin.ParamBreath, 0, 0.02);
  near('ParamBreath 最大 ≈ 0.55（默认 amplitude）', seenMax.ParamBreath, 0.55, 0.02);
  check('ParamEyeLOpen 眨到接近闭合（min < 0.2）', seenMin.ParamEyeLOpen < 0.2, fmt(seenMin.ParamEyeLOpen));
  check('ParamEyeLOpen 能重新睁开（max > 0.99）', seenMax.ParamEyeLOpen > 0.99, fmt(seenMax.ParamEyeLOpen));
  check('ParamChest 随呼吸变化（range > 0.05）', range('ParamChest') > 0.05, `range=${range('ParamChest')}`);
  check('ParamShoulder 随呼吸变化（range > 0.02）', range('ParamShoulder') > 0.02, `range=${range('ParamShoulder')}`);
  check('ParamHairFront 有滞后摆动（range > 0.005）', range('ParamHairFront') > 0.005, `range=${range('ParamHairFront')}`);
  check('ParamHairBack 有滞后摆动（range > 0.005）', range('ParamHairBack') > 0.005, `range=${range('ParamHairBack')}`);
  check('ParamHairSide 有滞后摆动（range > 0.005）', range('ParamHairSide') > 0.005, `range=${range('ParamHairSide')}`);
  check('ParamHairAhoge 有滞后摆动（range > 0.005）', range('ParamHairAhoge') > 0.005, `range=${range('ParamHairAhoge')}`);
  let inRange = true;
  for (const id of STD_IDS) {
    if (seenMin[id] < STD_MINS[IDX[id]] - 1e-4 || seenMax[id] > STD_MAXS[IDX[id]] + 1e-4) inRange = false;
  }
  check('30s 内所有参数都在参数自身 min/max 内', inRange);
  const st = idle.getInfo().stats;
  check('30s 内触发了头部随机微目标（>=3 次）', st.targetCount >= 3, `targetCount=${st.targetCount}`);
  check('30s 内触发了歪头事件（>=1 次）', st.tiltCount >= 1, `tiltCount=${st.tiltCount}`);
  check('30s 内触发了眨眼（>=3 次）', st.blinkEpisodes >= 3, `blinkEpisodes=${st.blinkEpisodes}`);
  check('写回统计：appliedFrames = 1800', st.appliedFrames === total, `appliedFrames=${st.appliedFrames}`);
  check('写回统计：writes > 0', st.writes > 0, `writes=${st.writes}`);
  eq('updates 计数 = 1800', st.updates, total);
  near('30s 后 gain 收敛到 1', idle.gain, 1, 1e-3);
  const gi = idle.getInfo();
  near('out.breath 等于 phase 处的非对称波值', gi.out.breath, asymmetricBreathWave(gi.state.breathPhase, 0.42), 1e-9);

  // 关闭 → 增益平滑到 0、参数回到基准（revert 后 apply 不再写）
  idle.setEnabled(false);
  let angleMaxAfter = 0;
  for (let i = 0; i < 60 * 3; i++) {
    stepIdle(idle, vals, 1 / 60, ctx);
    if (i > 60) angleMaxAfter = Math.max(angleMaxAfter, Math.abs(vals[IDX.ParamAngleX]));
  }
  eq('setEnabled(false) 后 gain 落到 0', idle.gain, 0);
  eq('setEnabled(false) 后 active = false', idle.getInfo().active, false);
  let maxDiff = 0;
  for (let i = 0; i < STD_IDS.length; i++) maxDiff = Math.max(maxDiff, Math.abs(vals[i] - STD_DEFS[i]));
  check('关闭后参数全部回到基准（maxΔ < 1e-5）', maxDiff < 1e-5, `maxDiff=${maxDiff}`);
  eq('关闭后 revert 无待还原项（返回 0）', idle.revert(vals), 0);
  eq('关闭后 apply 不再写参数（返回 0）', idle.apply(vals), 0);
}

function testHeadTargetsAndTilt() {
  section('3.3 头部随机微目标（4~10s / 1~3°）与偶尔歪头（7~15s）');

  const noEvents = { tilt: { enabled: false }, blink: { enabled: false }, look: { enabled: false }, speaking: { enabled: false } };
  // 首个事件在 0.4~0.7×minInterval 之间出现
  {
    const idle = makeIdle(noEvents);
    const ctx = cloneCtx();
    for (let i = 0; i < Math.round(60 * 3.5); i++) idle.update(1 / 60, ctx);
    const st = idle.getInfo().stats;
    eq('前 3.5s 触发 1 次头部事件', st.targetCount, 1);
    within('首次事件时间在 [1.6, 2.8]s（0.4~0.7×4s）', st.lastTargetAt, 1.55, 2.85);
    check('首次事件 yaw 幅度在 [1,3]°', st.targetYawMin >= 1 && st.targetYawMax <= 3,
      `${st.targetYawMin}..${st.targetYawMax}`);
  }
  {
    const idle = makeIdle(noEvents);
    const ctx = cloneCtx();
    for (let i = 0; i < 60 * 120; i++) idle.update(1 / 60, ctx);
    const st = idle.getInfo().stats;
    check('120s 触发 >= 8 次头部微目标', st.targetCount >= 8, `targetCount=${st.targetCount}`);
    within('头微目标 yaw 最小幅度 ∈ [1,3]°', st.targetYawMin, 1 - 1e-6, 3 + 1e-6);
    within('头微目标 yaw 最大幅度 ∈ [1,3]°', st.targetYawMax, 1 - 1e-6, 3 + 1e-6);
    within('头微目标 pitch 最小幅度 ∈ [1,2.2]°', st.targetPitchMin, 1 - 1e-6, 2.2 + 1e-6);
    within('头微目标 pitch 最大幅度 ∈ [1,2.2]°', st.targetPitchMax, 1 - 1e-6, 2.2 + 1e-6);
    check('yaw 幅度有随机变化（max > min）', st.targetYawMax > st.targetYawMin);
    check('pitch 幅度有随机变化（max > min）', st.targetPitchMax > st.targetPitchMin);
    within('头微目标最小间隔 >= 4s', st.targetIntervalMin, 4 - 0.02, 100);
    within('头微目标最大间隔 <= 10s', st.targetIntervalMax, 0, 10 + 0.02);
    check('头微目标间隔随机（max - min > 0.5s）', st.targetIntervalMax - st.targetIntervalMin > 0.5,
      `${st.targetIntervalMin}..${st.targetIntervalMax}`);
    check('out.angleX 在事件期间真的偏离（120s 内角度有限）', Number.isFinite(idle.out.angleX));
  }
  // seed 可复现 / 不同 seed 不同
  {
    const a = makeIdle(noEvents);
    const b = makeIdle(noEvents);
    const c = makeIdle({ ...noEvents, seed: 12345 });
    const ctx = cloneCtx();
    for (let i = 0; i < 60 * 60; i++) { a.update(1 / 60, ctx); b.update(1 / 60, ctx); c.update(1 / 60, ctx); }
    const sa = a.getInfo().stats;
    const sb = b.getInfo().stats;
    const sc = c.getInfo().stats;
    eq('同 seed：targetCount 相同', sa.targetCount, sb.targetCount);
    eq('同 seed：lastTargetAt 逐位相同', sa.lastTargetAt, sb.lastTargetAt);
    eq('同 seed：targetYawMin 相同', sa.targetYawMin, sb.targetYawMin);
    eq('同 seed：targetYawMax 相同', sa.targetYawMax, sb.targetYawMax);
    near('同 seed：out.angleX 逐位相同', a.out.angleX, b.out.angleX, 1e-12);
    eq('同 seed：blinkEpisodes 相同', sa.blinkEpisodes, 0);
    check('不同 seed：事件时间/幅度不同', sc.lastTargetAt !== sa.lastTargetAt || sc.targetYawMax !== sa.targetYawMax);
  }
  // 歪头事件（关掉头微目标）
  {
    const idle = makeIdle({ headTarget: { enabled: false }, blink: { enabled: false }, look: { enabled: false }, speaking: { enabled: false } });
    const ctx = cloneCtx();
    for (let i = 0; i < 60 * 120; i++) idle.update(1 / 60, ctx);
    const st = idle.getInfo().stats;
    check('120s 触发 >= 4 次歪头', st.tiltCount >= 4, `tiltCount=${st.tiltCount}`);
    within('歪头幅度最小 ∈ [3,5.5]°', st.tiltAbsMin, 3 - 1e-6, 5.5 + 1e-6);
    within('歪头幅度最大 ∈ [3,5.5]°', st.tiltAbsMax, 3 - 1e-6, 5.5 + 1e-6);
    check('歪头幅度有随机变化（max > min）', st.tiltAbsMax > st.tiltAbsMin);
    within('歪头最小间隔 >= 7s', st.tiltIntervalMin, 7 - 0.02, 200);
    within('歪头最大间隔 <= 15s', st.tiltIntervalMax, 0, 15 + 0.02);
    check('歪头间隔随机（max - min > 0.5s）', st.tiltIntervalMax - st.tiltIntervalMin > 0.5,
      `${st.tiltIntervalMin}..${st.tiltIntervalMax}`);
    check('歪头期间 out.angleZ 有限且非 NaN', Number.isFinite(idle.out.angleZ));
  }
  // 两事件不同时活跃
  {
    const idle = makeIdle({ blink: { enabled: false }, look: { enabled: false }, speaking: { enabled: false } });
    const ctx = cloneCtx();
    let both = 0;
    for (let i = 0; i < 60 * 180; i++) {
      idle.update(1 / 60, ctx);
      if (idle._targetActive && idle._tiltActive) both++;
    }
    eq('头微目标与歪头事件从不同时活跃（0 帧重叠）', both, 0);
    const st = idle.getInfo().stats;
    check('180s 两种事件都发生（目标 + 歪头）', st.targetCount > 0 && st.tiltCount > 0,
      `target=${st.targetCount}, tilt=${st.tiltCount}`);
  }
}

function testBlink() {
  section('3.4 眨眼：随机节律 / 双连眨 15% / 与 eyeBlink 的 min 合成与自动让位');

  const blinkOnly = { headTarget: { enabled: false }, tilt: { enabled: false }, look: { enabled: false }, speaking: { enabled: false } };
  // 120s 基本统计
  {
    const idle = makeIdle(blinkOnly);
    const vals = newValues();
    const ctx = cloneCtx();
    let minEye = 1;
    let maxEye = 0;
    for (let i = 0; i < 60 * 120; i++) {
      stepIdle(idle, vals, 1 / 60, ctx);
      const e = vals[IDX.ParamEyeLOpen];
      if (e < minEye) minEye = e;
      if (e > maxEye) maxEye = e;
    }
    const st = idle.getInfo().stats;
    check('120s 眨眼 >= 15 次', st.blinkEpisodes >= 15, `episodes=${st.blinkEpisodes}`);
    check('闭眼次数 >= 眨眼回合数', st.blinkCount >= st.blinkEpisodes, `${st.blinkCount} vs ${st.blinkEpisodes}`);
    eq('闭眼次数 - 回合数 = 双连眨次数', st.blinkCount - st.blinkEpisodes, st.doubleBlinkCount);
    within('眨眼最小间隔 >= 2.4s', st.blinkIntervalMin, 2.4 - 0.02, 100);
    within('眨眼最大间隔 <= 6.6s（含双连眨额外时长）', st.blinkIntervalMax, 0, 6.6);
    check('眨眼间隔随机（max - min > 1.5s）', st.blinkIntervalMax - st.blinkIntervalMin > 1.5,
      `${st.blinkIntervalMin}..${st.blinkIntervalMax}`);
    check('闭眼时参数降到最低睁开度附近（0.03~0.06）', minEye > 0.03 && minEye < 0.06, fmt(minEye));
    check('眨眼后能完全睁开（max >= 0.999）', maxEye >= 0.999, fmt(maxEye));
    const o = idle.out;
    check('out.eyeOpen 落在 [minOpen, 1]', o.eyeOpen >= 0.04 - 1e-9 && o.eyeOpen <= 1 + 1e-9, fmt(o.eyeOpen));
  }
  // 双连眨概率：多 seed 汇总
  {
    let episodes = 0;
    let doubles = 0;
    let minRatio = 1;
    let maxRatio = 0;
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, DEFAULT_SEED]) {
      const idle = makeIdle({ ...blinkOnly, seed });
      const ctx = cloneCtx();
      for (let i = 0; i < 60 * 3600; i++) idle.update(1 / 60, ctx);
      const st = idle.getInfo().stats;
      episodes += st.blinkEpisodes;
      doubles += st.doubleBlinkCount;
      const r = st.blinkEpisodes > 0 ? st.doubleBlinkCount / st.blinkEpisodes : 0;
      if (r < minRatio) minRatio = r;
      if (r > maxRatio) maxRatio = r;
    }
    const ratio = doubles / episodes;
    check('双连眨汇总回合数 > 5000', episodes > 5000, `episodes=${episodes}`);
    within('双连眨概率（9 seed × 3600s 汇总）≈ 0.15', ratio, 0.13, 0.17);
    check('单 seed 概率也在合理波动范围 [0.08, 0.25]', minRatio >= 0.08 && maxRatio <= 0.25,
      `${minRatio.toFixed(3)}..${maxRatio.toFixed(3)}`);
  }
  // 眨眼 seed 可复现
  {
    const a = makeIdle({ ...blinkOnly, seed: 777 });
    const b = makeIdle({ ...blinkOnly, seed: 777 });
    const c = makeIdle({ ...blinkOnly, seed: 778 });
    const ctx = cloneCtx();
    for (let i = 0; i < 60 * 60; i++) { a.update(1 / 60, ctx); b.update(1 / 60, ctx); c.update(1 / 60, ctx); }
    const sa = a.getInfo().stats;
    const sb = b.getInfo().stats;
    const sc = c.getInfo().stats;
    eq('同 seed：眨眼回合数相同', sa.blinkEpisodes, sb.blinkEpisodes);
    eq('同 seed：最后眨眼时刻相同', sa.lastBlinkAt, sb.lastBlinkAt);
    eq('同 seed：双连眨次数相同', sa.doubleBlinkCount, sb.doubleBlinkCount);
    eq('同 seed：最小眨眼间隔相同', sa.blinkIntervalMin, sb.blinkIntervalMin);
    check('不同 seed：眨眼时刻/回合数不同', sc.lastBlinkAt !== sa.lastBlinkAt || sc.blinkEpisodes !== sa.blinkEpisodes);
  }
  // blink.enabled=false
  {
    const idle = makeIdle({ ...blinkOnly, blink: { enabled: false } });
    const vals = newValues();
    const ctx = cloneCtx();
    for (let i = 0; i < 60 * 30; i++) stepIdle(idle, vals, 1 / 60, ctx);
    eq('blink.enabled=false：0 次眨眼', idle.getInfo().stats.blinkEpisodes, 0);
    near('blink.enabled=false：ParamEyeLOpen 保持 1', vals[IDX.ParamEyeLOpen], 1, 1e-6);
  }
  // 外部 eyeBlink 驱动时让出眨眼节律
  {
    const idle = makeIdle(blinkOnly);
    const vals = newValues();
    const eyeIdx = IDX.ParamEyeLOpen;
    const ctx = cloneCtx();
    ctx.eyeBlink = 0.3;
    let maxEye = 0;
    let minEye = 1;
    for (let i = 0; i < 60 * 10; i++) {
      idle.revert(vals);
      vals[eyeIdx] = 0.3; // 模拟总线把 eyeBlink=0.3 写进参数
      idle.update(1 / 60, ctx);
      idle.apply(vals);
      if (vals[eyeIdx] > maxEye) maxEye = vals[eyeIdx];
      if (vals[eyeIdx] < minEye) minEye = vals[eyeIdx];
    }
    const st = idle.getInfo().stats;
    check('检测到外部 eyeBlink（externalBlinkHolds >= 1）', st.externalBlinkHolds >= 1);
    eq('外部眨眼期间模块自己 0 次眨眼', st.blinkEpisodes, 0);
    near('外部 eyeBlink=0.3 时参数不被抬起（max = 0.3）', maxEye, 0.3, 1e-6);
    near('外部 eyeBlink=0.3 时参数不被叠闭（min = 0.3）', minEye, 0.3, 1e-6);
    // 外部恢复后（hold 8s 过期 + 下一轮 2.4~5.8s）自己会重新眨
    ctx.eyeBlink = 1;
    let resumedMinEye = 1;
    for (let i = 0; i < 60 * 25; i++) {
      idle.revert(vals);
      vals[eyeIdx] = 1;
      idle.update(1 / 60, ctx);
      idle.apply(vals);
      if (vals[eyeIdx] < resumedMinEye) resumedMinEye = vals[eyeIdx];
    }
    const st2 = idle.getInfo().stats;
    check('外部 eyeBlink 停止后模块恢复自己的眨眼（episodes > 0）', st2.blinkEpisodes > 0, `episodes=${st2.blinkEpisodes}`);
    check('恢复后眨到闭合（minEye < 0.2）', resumedMinEye < 0.2, fmt(resumedMinEye));
  }
  // respectEyeBlink=false 时由 min 合成兜底（不会叠黑，也不会被抬开）
  {
    const idle = makeIdle({ ...blinkOnly, blink: { respectEyeBlink: false } });
    const vals = newValues();
    const eyeIdx = IDX.ParamEyeLOpen;
    const ctx = cloneCtx();
    ctx.eyeBlink = 0.3;
    let minEye = 1;
    for (let i = 0; i < 60 * 15; i++) {
      idle.revert(vals);
      vals[eyeIdx] = 0.3;
      idle.update(1 / 60, ctx);
      idle.apply(vals);
      if (vals[eyeIdx] < minEye) minEye = vals[eyeIdx];
    }
    const st = idle.getInfo().stats;
    eq('respectEyeBlink=false 时不触发外部让位', st.externalBlinkHolds, 0);
    check('respectEyeBlink=false 时模块仍眨眼（episodes > 0）', st.blinkEpisodes > 0);
    check('min 合成：忙碌/闭眼时更低（可闭到 < 0.2），不会叠加两次', minEye < 0.2 && minEye >= 0.04, fmt(minEye));
  }
  // 基线眼睛半睁（0.35）时，min 合成只会更闭不会更睁
  {
    const idle = makeIdle(blinkOnly);
    const vals = newValues();
    const eyeIdx = IDX.ParamEyeLOpen;
    const ctx = cloneCtx();
    let maxEye = 0;
    let minEye = 1;
    for (let i = 0; i < 60 * 20; i++) {
      idle.revert(vals);
      vals[eyeIdx] = 0.35;
      idle.update(1 / 60, ctx);
      idle.apply(vals);
      if (vals[eyeIdx] > maxEye) maxEye = vals[eyeIdx];
      if (vals[eyeIdx] < minEye) minEye = vals[eyeIdx];
    }
    check('基线 0.35：待机眨眼不会把眼睛抬开（max <= 0.35）', maxEye <= 0.35 + 1e-6, fmt(maxEye));
    check('基线 0.35：待机眨眼可以闭得更紧（min < 0.3）', minEye < 0.3, fmt(minEye));
    check('基线 0.35：20s 内确实眨了（episodes > 0）', idle.getInfo().stats.blinkEpisodes > 0);
  }
}

function runMoodSim(mood, options = {}) {
  const idle = makeIdle({
    headTarget: { enabled: false }, tilt: { enabled: false }, blink: { enabled: false },
    look: { enabled: false }, speaking: { enabled: false }, ...options,
  });
  const ctx = { mood, speaking: false, eyeBlink: 1, motionWeight: 0 };
  let maxBody = 0;
  let cycles = 0;
  let prev = 0;
  for (let i = 0; i < 60 * 62; i++) {
    idle.update(1 / 60, ctx);
    const o = idle.out;
    if (i > 60 * 4) {
      if (Math.abs(o.bodyAngleX) > maxBody) maxBody = Math.abs(o.bodyAngleX);
      if (i > 60 * 10 && prev < 0.5 && o.breath >= 0.5) cycles++;
    }
    prev = o.breath;
  }
  return { maxBody, cycles, state: idle.getInfo().state };
}

function testMood() {
  section('3.5 mood 调制：幅度/频率、可关、未知回退、平滑过渡');

  const neutral = runMoodSim('neutral');
  const happy = runMoodSim('happy');
  const sad = runMoodSim('sad');
  const angry = runMoodSim('angry');
  const relaxed = runMoodSim('relaxed');
  const ratio = (x) => x.maxBody / neutral.maxBody;
  check('happy 摆动幅度更大（60s 峰值比 neutral 高）', ratio(happy) > 1.08, fmt(ratio(happy)));
  within('happy / neutral 摆动比 ≈ 1.12', ratio(happy), 1.10, 1.14);
  within('sad / neutral 摆动比 ≈ 0.82', ratio(sad), 0.80, 0.84);
  within('angry / neutral 摆动比 ≈ 1.15', ratio(angry), 1.13, 1.17);
  within('relaxed / neutral 摆动比 ≈ 1.05', ratio(relaxed), 1.0, 1.08);
  check('angry 呼吸更快（50s 内上升圈数 > neutral）', angry.cycles > neutral.cycles, `${angry.cycles} vs ${neutral.cycles}`);
  check('sad 呼吸更慢（上升圈数 < neutral）', sad.cycles < neutral.cycles, `${sad.cycles} vs ${neutral.cycles}`);
  check('happy 呼吸略快（上升圈数 >= neutral）', happy.cycles >= neutral.cycles, `${happy.cycles} vs ${neutral.cycles}`);
  check('relaxed 呼吸略慢（上升圈数 <= neutral）', relaxed.cycles <= neutral.cycles, `${relaxed.cycles} vs ${neutral.cycles}`);
  near('happy 的 headGain 平滑到 1.3', happy.state.headGain, 1.3, 0.02);
  near('sad 的 headGain 平滑到 0.85', sad.state.headGain, 0.85, 0.02);
  near('happy 的 swayGain = 1.12', happy.state.swayGain, 1.12, 0.02);
  near('sad 的 breathRate = 0.8', sad.state.breathRate, 0.8, 0.02);
  near('happy 的 targetIntervalScale = 0.8', happy.state.targetIntervalScale, 0.8, 0.02);
  near('happy 的 blinkRate = 1.05', happy.state.blinkRate, 1.05, 0.02);
  near('angry 的 lookGain = 1.12', angry.state.lookGain, 1.12, 0.02);
  near('happy 的 speakingGainMood = 1.15', happy.state.speakingGainMood, 1.15, 0.02);

  // 可关 + 未知心情
  const offHappy = runMoodSim('happy', { mood: { enabled: false } });
  const offNeutral = runMoodSim('neutral', { mood: { enabled: false } });
  near('mood.enabled=false：happy 与 neutral 输出一致（maxBody）', offHappy.maxBody, offNeutral.maxBody, 1e-12);
  eq('mood.enabled=false：呼吸圈数一致', offHappy.cycles, offNeutral.cycles);
  near('mood.enabled=false：headGain 保持 1', offHappy.state.headGain, 1, 1e-9);
  const weird = runMoodSim('totally-unknown');
  near('未知 mood 回退 neutral（maxBody 一致）', weird.maxBody, neutral.maxBody, 1e-12);
  eq('未知 mood 回退 neutral（呼吸圈数一致）', weird.cycles, neutral.cycles);
  near('未知 mood 回退 neutral（headGain = 1）', weird.state.headGain, 1, 1e-9);

  // 平滑过渡：切换 mood 不能一帧跳变
  {
    const idle = makeIdle({
      headTarget: { enabled: false }, tilt: { enabled: false }, blink: { enabled: false },
      look: { enabled: false }, speaking: { enabled: false },
    });
    const ctx = { mood: 'neutral', speaking: false, eyeBlink: 1, motionWeight: 0 };
    for (let i = 0; i < 60 * 5; i++) idle.update(1 / 60, ctx);
    let prev = idle.out.bodyAngleX;
    let maxStep = 0;
    ctx.mood = 'happy';
    for (let i = 0; i < 60 * 3; i++) {
      idle.update(1 / 60, ctx);
      const step = Math.abs(idle.out.bodyAngleX - prev);
      if (step > maxStep) maxStep = step;
      prev = idle.out.bodyAngleX;
    }
    check('mood 从 neutral 切到 happy 是平滑过渡（单帧摆动变化 < 0.05°）', maxStep < 0.05, fmt(maxStep));
    check('3s 内 headGain 过渡到 happy（>1.25）', idle.out && idle.getInfo().state.headGain > 1.25,
      fmt(idle.getInfo().state.headGain));
  }
}

function testSpeaking() {
  section('3.6 说话：轻点头节奏、口型不被写、可关');

  const opts = {
    headTarget: { enabled: false }, tilt: { enabled: false }, blink: { enabled: false }, look: { enabled: false },
    sway: { bodyAngleX: 0, bodyAngleZ: 0, headCounterRatio: 0, hairFront: 0, hairBack: 0, hairSide: 0, hairAhoge: 0 },
    breath: { bodyLiftDeg: 0 },
  };
  const idle = makeIdle(opts);
  const vals = newValues();
  const ctx = cloneCtx();
  let maxSilent = 0;
  for (let i = 0; i < 60 * 10; i++) {
    stepIdle(idle, vals, 1 / 60, ctx);
    maxSilent = Math.max(maxSilent, Math.abs(idle.out.angleY));
  }
  near('不说话时 angleY 只有 0（无随机头目标/视线）', maxSilent, 0, 1e-9);
  ctx.speaking = true;
  let maxNod = 0;
  let minNod = 0;
  const base = newValues();
  base[IDX.ParamMouthOpenY] = 0.6;
  base[IDX.ParamMouthForm] = 0.4;
  let mouthMoved = false;
  for (let i = 0; i < 60 * 20; i++) {
    stepIdle(idle, vals, 1 / 60, ctx, base);
    maxNod = Math.max(maxNod, idle.out.angleY);
    minNod = Math.min(minNod, idle.out.angleY);
    if (Math.abs(vals[IDX.ParamMouthOpenY] - 0.6) > 1e-9 || Math.abs(vals[IDX.ParamMouthForm] - 0.4) > 1e-9) mouthMoved = true;
  }
  check('说话时角 Y 有正向点头（max > 0.1°）', maxNod > 0.1, fmt(maxNod));
  check('说话时角 Y 有负向点头（min < -0.1°）', minNod < -0.1, fmt(minNod));
  check('说话点头幅度不超过 nodDeg（0.85°）', Math.max(Math.abs(maxNod), Math.abs(minNod)) <= 0.85 + 1e-6,
    `${minNod}..${maxNod}`);
  near('说话增益平滑到 1', idle.getInfo().state.speakingGain, 1, 0.01);
  check('说话时 idle 完全不改口型（ParamMouthOpenY / ParamMouthForm 保持基准）', !mouthMoved);
  eq('apply 后 ParamMouthOpenY 仍为 0.6', vals[IDX.ParamMouthOpenY], 0.6);
  eq('apply 后 ParamMouthForm 仍为 0.4', vals[IDX.ParamMouthForm], 0.4);
  ctx.speaking = false;
  for (let i = 0; i < 60 * 3; i++) stepIdle(idle, vals, 1 / 60, ctx, base);
  check('停止说话后 speakingGain 回落 < 0.01', idle.getInfo().state.speakingGain < 0.01,
    fmt(idle.getInfo().state.speakingGain));
  check('停止说话后 angleY 回到 ~0', Math.abs(idle.out.angleY) < 0.02, fmt(idle.out.angleY));

  const idleOff = makeIdle({ ...opts, speaking: { enabled: false } });
  const ctxOn = { mood: 'neutral', speaking: true, eyeBlink: 1, motionWeight: 0 };
  let maxOff = 0;
  for (let i = 0; i < 60 * 10; i++) {
    idleOff.update(1 / 60, ctxOn);
    maxOff = Math.max(maxOff, Math.abs(idleOff.out.angleY));
  }
  near('speaking.enabled=false：说话时也不点头', maxOff, 0, 1e-9);
}

function testPointer() {
  section('3.7 视线跟随：指针平滑趋近、方向、回中、clamp、可关');

  const opts = {
    headTarget: { enabled: false }, tilt: { enabled: false }, blink: { enabled: false }, speaking: { enabled: false },
    sway: { bodyAngleX: 0, bodyAngleZ: 0, headCounterRatio: 0, hairFront: 0, hairBack: 0, hairSide: 0, hairAhoge: 0 },
    breath: { bodyLiftDeg: 0, chestFrac: 0, shoulderFrac: 0, amplitude: 0 },
  };
  const idle = makeIdle(opts);
  const vals = newValues();
  const ctx = cloneCtx();
  eq('setPointer(0.8, 0.5) 返回 true', idle.setPointer(0.8, 0.5), true);
  for (let i = 0; i < 60 * 2; i++) stepIdle(idle, vals, 1 / 60, ctx);
  near('指针 X=0.8：out.angleX ≈ 0.8×3.5 = 2.8', idle.out.angleX, 2.8, 0.01);
  near('指针 Y=0.5（向下）：out.angleY ≈ -0.5×2.8 = -1.4', idle.out.angleY, -1.4, 0.01);
  near('指针 X=0.8：out.eyeBallX ≈ 0.44', idle.out.eyeBallX, 0.44, 0.002);
  near('指针 Y=0.5：out.eyeBallY ≈ -0.275', idle.out.eyeBallY, -0.275, 0.002);
  near('指针 X=0.8：身体跟随 out.bodyAngleX ≈ 0.98', idle.out.bodyAngleX, 0.98, 0.005);
  near('写回 ParamAngleX ≈ 2.8', vals[IDX.ParamAngleX], 2.8, 0.01);
  near('写回 ParamAngleY ≈ -1.4', vals[IDX.ParamAngleY], -1.4, 0.01);
  near('写回 ParamEyeBallX ≈ 0.44', vals[IDX.ParamEyeBallX], 0.44, 0.002);
  near('写回 ParamEyeBallY ≈ -0.275', vals[IDX.ParamEyeBallY], -0.275, 0.002);
  near('写回 ParamBodyAngleX ≈ 0.98', vals[IDX.ParamBodyAngleX], 0.98, 0.005);
  check('方向：指针向右 → 头部向右（angleX > 0）', idle.out.angleX > 0);
  check('方向：指针向下 → 头部向下（angleY < 0）', idle.out.angleY < 0);
  idle.clearPointer();
  for (let i = 0; i < 60 * 5; i++) stepIdle(idle, vals, 1 / 60, ctx);
  check('松手 5s 后回中：|angleX| < 0.02', Math.abs(idle.out.angleX) < 0.02, fmt(idle.out.angleX));
  check('松手 5s 后回中：|angleY| < 0.02', Math.abs(idle.out.angleY) < 0.02, fmt(idle.out.angleY));
  check('松手 5s 后回中：|eyeBallX| < 0.01', Math.abs(idle.out.eyeBallX) < 0.01, fmt(idle.out.eyeBallX));
  check('松手 5s 后回中：|bodyAngleX| < 0.02', Math.abs(idle.out.bodyAngleX) < 0.02, fmt(idle.out.bodyAngleX));
  idle.setPointer(2, -3);
  for (let i = 0; i < 60 * 2; i++) stepIdle(idle, vals, 1 / 60, ctx);
  near('指针 X 超界 clamp 到 1 → angleX = 3.5', idle.out.angleX, 3.5, 0.01);
  near('指针 Y 超界 clamp 到 -1 → angleY = +2.8', idle.out.angleY, 2.8, 0.01);
  near('指针 Y 超界且 clamp：eyeBallY = +0.55', idle.out.eyeBallY, 0.55, 0.002);
  eq('setPointer(NaN, 0) 返回 false 并松开', idle.setPointer(NaN, 0), false);
  eq('setPointer(null, null) 返回 false', idle.setPointer(null, null), false);
  eq('clearPointer 返回 this（可链式）', idle.clearPointer() === idle, true);
  idle.setPointer(0.5);
  for (let i = 0; i < 60 * 2; i++) stepIdle(idle, vals, 1 / 60, ctx);
  near('setPointer(0.5) 缺省 y=0：eyeBallY 回到 ~0', idle.out.eyeBallY, 0, 0.002);
  const idleLookOff = makeIdle({ ...opts, look: { enabled: false } });
  idleLookOff.setPointer(1, 1);
  for (let i = 0; i < 60 * 2; i++) idleLookOff.update(1 / 60, ctx);
  near('look.enabled=false：指针不产生 angleX', idleLookOff.out.angleX, 0, 1e-9);
  near('look.enabled=false：指针不产生 eyeBallX', idleLookOff.out.eyeBallX, 0, 1e-9);
}

function testDegradationAndSafety() {
  section('3.8 缺参数降级 / 非法输入 / 安全阀 / 极端配置');

  // 只有 angleX + mouthOpen + chest 的模型
  {
    const ids = ['ParamAngleX', 'ParamMouthOpenY', 'ParamChest', 'ParamFoo'];
    const mins = [-30, 0, 0, 0];
    const maxs = [30, 1, 1, 1];
    const defs = [0, 0, 0, 0];
    const idle = new Live2DIdle({ ids, mins, maxs, defaults: defs, options: { enabled: true, seed: DEFAULT_SEED } });
    const pi = idle.getParamInfo();
    eq('缺参数：resolvedCount = 3（angleX/mouthOpen/chest）', pi.resolvedCount, 3);
    eq('缺参数：missingCount = 19', pi.missingCount, 19);
    check('缺参数：missing 含 breath', pi.missing.includes('breath'));
    check('缺参数：missing 含 eyeLOpen', pi.missing.includes('eyeLOpen'));
    check('缺参数：missing 含 hairFront', pi.missing.includes('hairFront'));
    eq('缺参数：mouth 解析到但不可写（writable 只有 angleX/chest = 2）', idle.writableCount, 2);
    const vals = Float64Array.from([0, 0, 0, 7]);
    const ctx = cloneCtx();
    let threw = false;
    let touched = false;
    try {
      for (let i = 0; i < 600; i++) {
        stepIdle(idle, vals, 1 / 60, ctx, [0, 0, 0, 7]);
        if (vals[3] !== 7) touched = true;
      }
    } catch { threw = true; }
    eq('缺参数：模拟 10s 不抛错', threw, false);
    check('缺参数：未解析的 ParamFoo 不被写（保持 7）', !touched, fmt(vals[3]));
    check('缺参数：已解析的 angleX 被写（非 0）', Math.abs(vals[0]) > 0.01, fmt(vals[0]));
    check('缺参数：已解析的 chest 被写（> 0）', vals[2] > 0.01, fmt(vals[2]));
    check('缺参数：未解析的 mouth 参数保持 0', vals[1] === 0, fmt(vals[1]));
    check('缺参数：out 仍全有限', Number.isFinite(idle.out.angleX) && Number.isFinite(idle.out.eyeOpen));
    check('缺参数：out.breath 仍在动（本模型无 breath 参数但计算无妨）', Number.isFinite(idle.out.breath));
  }
  // 所有角色缺失
  {
    const idle = new Live2DIdle({ ids: ['ParamFoo', 'ParamBar'], mins: [0, 0], maxs: [1, 1], defaults: [0, 0], options: { enabled: true } });
    eq('全缺失：resolvedCount = 0', idle.getParamInfo().resolvedCount, 0);
    eq('全缺失：writableCount = 0', idle.writableCount, 0);
    eq('全缺失：engaged = false（即使 enabled=true）', idle.engaged, false);
    const vals = Float64Array.from([0.3, 0.4]);
    let threw = false;
    try {
      for (let i = 0; i < 120; i++) { idle.update(1 / 60, CTX); idle.apply(vals); idle.revert(vals); }
    } catch { threw = true; }
    eq('全缺失：update/apply/revert 不抛错', threw, false);
    eq('全缺失：apply 写 0 个参数', idle.apply(vals), 0);
    check('全缺失：values 未被改', vals[0] === 0.3 && vals[1] === 0.4);
  }
  // 空数组 & 非法范围
  {
    const idle = new Live2DIdle({ options: { enabled: true } });
    eq('无 ids：resolvedCount = 0', idle.getParamInfo().resolvedCount, 0);
    eq('无 ids：missingCount = 22', idle.getParamInfo().missingCount, 22);
    eq('无 ids：apply = 0', idle.apply(new Float64Array(0)), 0);
    let threw = false;
    try { idle.revert(null); idle.apply(null); idle.apply(undefined); idle.update(NaN, null); } catch { threw = true; }
    eq('无 ids：空/非法 values 不抛错', threw, false);
    const badRange = new Live2DIdle({
      ids: ['ParamAngleX'], mins: [0], maxs: [0], defaults: [0], options: { enabled: true },
    });
    eq('非法范围（min=max）：不建写槽', badRange.writableCount, 0);
    eq('非法范围：engaged = false', badRange.engaged, false);
  }
  // 安全阀：极端幅度/非法 ctx/非法 dt 都不能越界或 NaN
  {
    const huge = {
      headTarget: { yawDeg: 100, pitchDeg: 100, minAmpDeg: 50, inSec: 0.1, holdSec: 0.1, outSec: 0.1, minIntervalSec: 0.5, maxIntervalSec: 0.6 },
      tilt: { rollDeg: 100, inSec: 0.1, holdSec: 0.1, outSec: 0.1, minPeriodSec: 0.5, maxPeriodSec: 0.6 },
      look: { yawDeg: 100, pitchDeg: 100, bodyRatio: 2, eyeBallGain: 5 },
      sway: { bodyAngleX: 100, bodyAngleZ: 100, headCounterRatio: 5, hairFront: 5, hairBack: 5, hairSide: 5, hairAhoge: 5 },
      breath: { amplitude: 5, bodyLiftDeg: 50 },
      speaking: { nodDeg: 50 },
      blink: { doubleChance: 5 },
      safety: { maxHeadDeg: 10, maxBodyDeg: 6, maxHairFrac: 0.5, maxEyeBall: 1 },
    };
    const idle = makeIdle(huge);
    const vals = newValues();
    const ctx = { mood: 'happy', speaking: true, eyeBlink: 1, motionWeight: 0 };
    idle.setPointer(1, 1);
    let finiteOk = true;
    let limitOk = true;
    let rangeOk = true;
    let sawOdd = false;
    for (let i = 0; i < 60 * 20; i++) {
      if (i % 7 === 0) {
        // 混入非法 ctx / dt，不能产生 NaN
        idle.update(NaN, { mood: '???', speaking: 'yes', eyeBlink: NaN, motionWeight: 99 });
        idle.update(-1, null);
        idle.update(Infinity, { mood: null });
        idle.update(1 / 60, ctx);
        sawOdd = true;
      } else {
        idle.update(1 / 60, ctx);
      }
      idle.revert(vals);
      for (let k = 0; k < STD_DEFS.length; k++) vals[k] = STD_DEFS[k];
      idle.apply(vals);
      const o = idle.out;
      for (const k of Object.keys(o)) if (!Number.isFinite(o[k])) finiteOk = false;
      if (Math.abs(o.angleX) > 10 + 1e-9 || Math.abs(o.angleY) > 10 + 1e-9 || Math.abs(o.angleZ) > 10 + 1e-9) limitOk = false;
      if (Math.abs(o.bodyAngleX) > 6 + 1e-9 || Math.abs(o.bodyAngleY) > 6 + 1e-9 || Math.abs(o.bodyAngleZ) > 6 + 1e-9) limitOk = false;
      if (Math.abs(o.hairFront) > 0.5 + 1e-9 || Math.abs(o.hairBack) > 0.5 + 1e-9
        || Math.abs(o.hairSide) > 0.5 + 1e-9 || Math.abs(o.hairAhoge) > 0.5 + 1e-9) limitOk = false;
      if (Math.abs(o.eyeBallX) > 1 + 1e-9 || Math.abs(o.eyeBallY) > 1 + 1e-9) limitOk = false;
      for (let k = 0; k < STD_IDS.length; k++) {
        if (!Number.isFinite(vals[k]) || vals[k] < STD_MINS[k] - 1e-4 || vals[k] > STD_MAXS[k] + 1e-4) rangeOk = false;
      }
    }
    check('极端配置：混入非法 ctx/dt 后仍全程有限（无 NaN）', finiteOk);
    check('极端配置：安全阀限制合成头角 ≤10°、身角 ≤6°', limitOk);
    check('极端配置：最终参数全部 clamp 在模型 min/max 内', rangeOk);
    check('极端配置：确实跑过非法 ctx（sawOdd）', sawOdd);
    const info = idle.getInfo();
    check('极端配置：out.eyeOpen 在 [0,1]', info.out.eyeOpen >= 0 && info.out.eyeOpen <= 1);
    check('极端配置：limits 如实报告', info.limits.maxHeadDeg === 10 && info.limits.maxBodyDeg === 6);
  }
  // 畸形 options 不崩
  {
    let threw = false;
    let idle = null;
    try {
      idle = new Live2DIdle({
        ids: STD_IDS, mins: null, maxs: undefined, defaults: null,
        options: { enabled: true, breath: 5, sway: null, headTarget: { yawDeg: 'x' }, blink: { minPeriodSec: -1, doubleChance: 9 }, safety: 'bad' },
      });
    } catch { threw = true; }
    eq('畸形 options 构造不抛错', threw, false);
    check('畸形 options 仍能解析参数', idle && idle.paramInfo.resolvedCount === 22);
    let finite = true;
    if (idle) {
      for (let i = 0; i < 600; i++) {
        idle.update(1 / 60, { mood: 'happy', speaking: true, eyeBlink: 1, motionWeight: 0 });
        for (const v of Object.values(idle.out)) if (!Number.isFinite(v)) finite = false;
      }
    }
    check('畸形 options 跑 10s 输出有限', finite);
  }
}

function testReproducibilityAndBlend() {
  section('3.9 可复现 / reset / blend 缩放 / yield 让位 / revert 防累加 / 外部节律');

  const quiet = {
    headTarget: { enabled: false }, tilt: { enabled: false }, blink: { enabled: false },
    look: { enabled: false }, speaking: { enabled: false },
  };
  // 同 seed 两个实例逐位一致 + reset 一致
  {
    const a = makeIdle();
    const b = makeIdle();
    const ctx = cloneCtx();
    for (let i = 0; i < 60 * 60; i++) { a.update(1 / 60, ctx); b.update(1 / 60, ctx); }
    const ia = a.getInfo();
    const ib = b.getInfo();
    near('同 seed：out.angleX 相同', ia.out.angleX, ib.out.angleX, 1e-12);
    near('同 seed：out.bodyAngleX 相同', ia.out.bodyAngleX, ib.out.bodyAngleX, 1e-12);
    near('同 seed：out.breath 相同', ia.out.breath, ib.out.breath, 1e-12);
    eq('同 seed：blinkEpisodes 相同', ia.stats.blinkEpisodes, ib.stats.blinkEpisodes);
    eq('同 seed：targetCount 相同', ia.stats.targetCount, ib.stats.targetCount);
    eq('同 seed：tiltCount 相同', ia.stats.tiltCount, ib.stats.tiltCount);
    a.reset();
    eq('reset 后 gain 归 0', a.gain, 0);
    eq('reset 后 updates 归 0', a.getInfo().stats.updates, 0);
    near('reset 后 time 归 0', a.getInfo().time, 0, 0);
    for (let i = 0; i < 60 * 60; i++) a.update(1 / 60, ctx);
    const ia2 = a.getInfo();
    near('reset 后重跑与首次逐位一致（angleX）', ia2.out.angleX, ia.out.angleX, 1e-12);
    eq('reset 后重跑与首次逐位一致（blinkEpisodes）', ia2.stats.blinkEpisodes, ia.stats.blinkEpisodes);
    eq('reset 后重跑与首次逐位一致（targetYawMax）', ia2.stats.targetYawMax, ia.stats.targetYawMax);
  }
  // blend 0.5 振幅减半
  {
    const a = makeIdle({ ...quiet, blend: 1 });
    const b = makeIdle({ ...quiet, blend: 0.5 });
    const ctx = cloneCtx();
    let maxA = 0;
    let maxB = 0;
    for (let i = 0; i < 60 * 15; i++) {
      a.update(1 / 60, ctx);
      b.update(1 / 60, ctx);
      if (i > 60 * 3) {
        // out 是原始分量，增益在 apply 里乘上；这里按实际写回幅度比较
        maxA = Math.max(maxA, Math.abs(a.out.bodyAngleX * a.gain));
        maxB = Math.max(maxB, Math.abs(b.out.bodyAngleX * b.gain));
      }
    }
    near('blend 0.5 的 gain 收敛到 0.5', b.gain, 0.5, 1e-4);
    near('blend 0.5 时摆动幅度是 blend 1 的 0.5 倍', maxB / maxA, 0.5, 0.002);
    b.setBlend(0);
    for (let i = 0; i < 60 * 3; i++) b.update(1 / 60, ctx);
    eq('setBlend(0) 后 gain = 0（平滑淡出）', b.gain, 0);
    eq('setBlend(0) 后 active = false', b.getInfo().active, false);
    eq('setBlend 返回 clamp 后的值（setBlend(2) → 1）', b.setBlend(2), 1);
    eq('setBlend(-1) → 0', b.setBlend(-1), 0);
  }
  // yield：motionWeight=1 时待机让位；回 0 后恢复
  {
    const idle = makeIdle({ ...quiet, seed: 4242 });
    const ctx = cloneCtx();
    for (let i = 0; i < 60 * 10; i++) { idle.update(1 / 60, ctx); ctx.motionWeight = 0; }
    const beforeBody = Math.abs(idle.out.bodyAngleX);
    check('让位前待机在动（|bodyAngleX| > 0.1）', beforeBody > 0.1, fmt(beforeBody));
    ctx.motionWeight = 1;
    for (let i = 0; i < 60 * 2; i++) idle.update(1 / 60, ctx);
    check('motionWeight=1 时 yield 让位到 0（gain < 1e-3）', idle.gain < 1e-3, fmt(idle.gain));
    eq('motionWeight=1 时 active = false', idle.getInfo().active, false);
    eq('让位时 apply 不写参数（0）', idle.apply(newValues()), 0);
    ctx.motionWeight = 0.5;
    for (let i = 0; i < 60 * 2; i++) idle.update(1 / 60, ctx);
    near('motionWeight=0.5 时 gain 收敛到 0.5', idle.gain, 0.5, 1e-3);
    ctx.motionWeight = 0;
    for (let i = 0; i < 60 * 2; i++) idle.update(1 / 60, ctx);
    check('动作结束（motionWeight=0）后待机恢复（gain > 0.99）', idle.gain > 0.99, fmt(idle.gain));
    check('恢复后待机重新在动（|bodyAngleX| > 0.1）', Math.abs(idle.out.bodyAngleX) > 0.1, fmt(idle.out.bodyAngleX));
  }
  // revert 防累加（基准不写这些参数时也不能越跑越大）
  {
    const idle = makeIdle({
      headTarget: { enabled: false }, blink: { enabled: false }, look: { enabled: false }, speaking: { enabled: false },
    });
    const vals = newValues();
    const ctx = cloneCtx();
    let maxZ = 0;
    let maxBodyY = 0;
    let maxBodyZ = 0;
    for (let i = 0; i < 60 * 30; i++) {
      const wrote = stepIdle(idle, vals, 1 / 60, ctx); // base=null：只靠 revert 还原
      void wrote;
      maxZ = Math.max(maxZ, Math.abs(vals[IDX.ParamAngleZ]));
      maxBodyY = Math.max(maxBodyY, Math.abs(vals[IDX.ParamBodyAngleY]));
      maxBodyZ = Math.max(maxBodyZ, Math.abs(vals[IDX.ParamBodyAngleZ]));
    }
    check('无基准写入的 ParamAngleZ 不累加（max ≤ 5.6°）', maxZ <= 5.6, fmt(maxZ));
    check('无基准写入的 ParamBodyAngleY 不累加（max ≤ 6）', maxBodyY <= 6, fmt(maxBodyY));
    check('无基准写入的 ParamBodyAngleZ 不累加（max ≤ 6）', maxBodyZ <= 6, fmt(maxBodyZ));
    const restored = idle.revert(vals);
    check('revert 还原上一帧写过的槽（restored > 0）', restored > 0, fmt(restored));
    let maxDiff = 0;
    for (let k = 0; k < STD_DEFS.length; k++) maxDiff = Math.max(maxDiff, Math.abs(vals[k] - STD_DEFS[k]));
    check('revert 后所有参数回到基准（maxΔ < 1e-6）', maxDiff < 1e-6, fmt(maxDiff));
    eq('连续第二次 revert 返回 0（幂等）', idle.revert(vals), 0);
  }
  // 基准映射写 angleX 时：待机是加性而不是覆盖/累加
  {
    const idle = makeIdle({
      headTarget: { enabled: false }, tilt: { enabled: false }, blink: { enabled: false }, look: { enabled: false }, speaking: { enabled: false },
    });
    const vals = newValues();
    const ctx = cloneCtx();
    const base = newValues();
    base[IDX.ParamAngleX] = 5;
    let maxX = -Infinity;
    let minX = Infinity;
    for (let i = 0; i < 60 * 15; i++) {
      stepIdle(idle, vals, 1 / 60, ctx, base);
      maxX = Math.max(maxX, vals[IDX.ParamAngleX]);
      minX = Math.min(minX, vals[IDX.ParamAngleX]);
    }
    check('基准 angleX=5 时叠加上限内（max < 6，不累加）', maxX < 6, fmt(maxX));
    check('基准 angleX=5 时叠加下限内（min > 4，不覆盖）', minX > 4, fmt(minX));
    check('基准 angleX=5 时幅度在 ±0.6° 内（头部反向补偿）', maxX - minX > 0.3 && maxX - minX < 1.3, fmt(maxX - minX));
  }
}

function testZeroAllocModule() {
  section('3.10 热路径零分配（模块级探针）');

  const idle = makeIdle();
  const vals = newValues();
  const ctx = cloneCtx();
  for (let i = 0; i < 120; i++) stepIdle(idle, vals, 1 / 60, ctx);
  const probe = { sort: 0, slice: 0, map: 0, filter: 0, every: 0, keys: 0, newFloat32: 0, push: 0 };
  const orig = {
    sort: Array.prototype.sort, slice: Array.prototype.slice, map: Array.prototype.map,
    filter: Array.prototype.filter, every: Array.prototype.every, push: Array.prototype.push,
    keys: Object.keys, Float32Array: globalThis.Float32Array,
  };
  Array.prototype.sort = function pSort(...a) { probe.sort++; return orig.sort.apply(this, a); };
  Array.prototype.slice = function pSlice(...a) { probe.slice++; return orig.slice.apply(this, a); };
  Array.prototype.map = function pMap(...a) { probe.map++; return orig.map.apply(this, a); };
  Array.prototype.filter = function pFilter(...a) { probe.filter++; return orig.filter.apply(this, a); };
  Array.prototype.every = function pEvery(...a) { probe.every++; return orig.every.apply(this, a); };
  Array.prototype.push = function pPush(...a) { probe.push++; return orig.push.apply(this, a); };
  Object.keys = function pKeys(...a) { probe.keys++; return orig.keys.apply(Object, a); };
  globalThis.Float32Array = new Proxy(orig.Float32Array, {
    construct(target, args) { probe.newFloat32++; return new target(...args); },
  });
  let threw = null;
  try {
    for (let i = 0; i < 120; i++) {
      if (i % 10 === 0) idle.setPointer(Math.sin(i), Math.cos(i));
      if (i % 15 === 0) { ctx.speaking = !ctx.speaking; ctx.mood = i % 30 === 0 ? 'happy' : 'sad'; ctx.motionWeight = i % 45 === 0 ? 1 : 0; }
      idle.revert(vals);
      idle.update(1 / 60, ctx);
      idle.apply(vals);
    }
  } catch (err) {
    threw = err;
  } finally {
    Array.prototype.sort = orig.sort; Array.prototype.slice = orig.slice; Array.prototype.map = orig.map;
    Array.prototype.filter = orig.filter; Array.prototype.every = orig.every; Array.prototype.push = orig.push;
    Object.keys = orig.keys; globalThis.Float32Array = orig.Float32Array;
  }
  eq('120 帧 update/apply/revert：不抛错', threw, null);
  eq('120 帧：没有 Array.prototype.sort', probe.sort, 0);
  eq('120 帧：没有 Array.prototype.slice', probe.slice, 0);
  eq('120 帧：没有 Array.prototype.map', probe.map, 0);
  eq('120 帧：没有 Array.prototype.filter', probe.filter, 0);
  eq('120 帧：没有 Array.prototype.every', probe.every, 0);
  eq('120 帧：没有 Array.prototype.push', probe.push, 0);
  eq('120 帧：没有 Object.keys', probe.keys, 0);
  eq('120 帧：没有 new Float32Array', probe.newFloat32, 0);
}

// ────────────────────────────── 4. 适配器集成（真 Core + 真模型） ──────────────────────────────

async function testRealModels() {
  section('4.1 跨模型通用性：Hiyori / xya / hk416 / 春田 同一套默认参数');

  const modelSpecs = [
    {
      name: 'hiyori', path: HIYORI_PATH,
      resolvedCount: 20, missing: ['chest', 'hairSide'],
      cheek: 'ParamCheek', cheekMethod: 'exact',
    },
    {
      name: 'xya', path: firstExisting(XYA_CANDIDATES),
      resolvedCount: 15, missing: ['chest', 'shoulder', 'cheek', 'hairFront', 'hairBack', 'hairSide', 'hairAhoge'],
      cheek: null, cheekMethod: null,
    },
    {
      name: 'hk416', path: firstExisting(HK416_CANDIDATES),
      resolvedCount: 17, missing: ['chest', 'shoulder', 'eyeLSmile', 'eyeRSmile', 'hairAhoge'],
      cheek: 'PARAM_CHEEK', cheekMethod: 'exact',
    },
    {
      name: 'springfield', path: firstExisting(SPRINGFIELD_CANDIDATES),
      resolvedCount: 19, missing: ['chest', 'shoulder', 'hairAhoge'],
      cheek: 'ParamCheek', cheekMethod: 'exact',
    },
  ].filter((m) => m.path && existsSync(m.path));
  check('找到至少 3 个本地 Live2D 模型（Hiyori + xya + hk416）', modelSpecs.length >= 3, modelSpecs.map((m) => m.name).join(','));
  check('Hiyori/xya/hk416 三个都在', ['hiyori', 'xya', 'hk416'].every((n) => modelSpecs.some((m) => m.name === n)),
    modelSpecs.map((m) => m.name).join(','));
  console.log(`      模型：${modelSpecs.map((m) => m.name).join(' / ')}`);

  const amplitudeTable = [];
  for (const spec of modelSpecs) {
    const adapter = await bootAdapter(spec.path, { enabled: true, seed: DEFAULT_SEED });
    check(`[${spec.name}] load 成功`, adapter.loaded === true);
    const info0 = adapter.getIdleInfo();
    eq(`[${spec.name}] getIdleInfo().loaded = true`, info0.loaded, true);
    eq(`[${spec.name}] 程序化待机 enabled = true`, info0.configured.enabled, true);
    eq(`[${spec.name}] 语义解析行数（resolvedCount）`, info0.paramInfo.resolvedCount, spec.resolvedCount);
    check(`[${spec.name}] 缺失角色与预期一致`,
      spec.missing.every((r) => info0.missing.includes(r)) && info0.missing.length === spec.missing.length,
      `missing=${info0.missing.join(',')}`);
    for (const role of ['angleX', 'angleY', 'angleZ', 'bodyAngleX', 'bodyAngleY', 'bodyAngleZ',
      'breath', 'eyeLOpen', 'eyeROpen', 'eyeBallX', 'eyeBallY', 'mouthOpen', 'mouthForm']) {
      check(`[${spec.name}] 角色 ${role} 解析成功`, typeof info0.resolved[role] === 'string', fmt(info0.resolved[role]));
    }
    eq(`[${spec.name}] mouthOpen 解析到 ParamMouthOpenY`, info0.resolved.mouthOpen, 'ParamMouthOpenY');
    eq(`[${spec.name}] cheek 解析结果`, info0.resolved.cheek, spec.cheek);
    eq(`[${spec.name}] cheek 匹配方式`, info0.methods.cheek, spec.cheekMethod);
    eq(`[${spec.name}] missing 含 chest`, info0.missing.includes('chest'), true);
    check(`[${spec.name}] writableCount > 0`, info0.writableCount > 0, fmt(info0.writableCount));

    const watched = ['ParamAngleX', 'ParamAngleY', 'ParamAngleZ', 'ParamBodyAngleX', 'ParamBodyAngleY', 'ParamBodyAngleZ',
      'ParamBreath', 'ParamEyeLOpen', 'ParamEyeROpen', 'ParamEyeBallX', 'ParamEyeBallY'].filter((id) => adapter.getParameterRange(id));
    const min = {};
    const max = {};
    for (const id of watched) { const v = adapter.getParameterValue(id); min[id] = v; max[id] = v; }
    let finite = true;
    let nanSeen = false;
    for (let i = 0; i < 60 * 20; i++) {
      adapter.update(16, BASE_PARAMS);
      for (const id of watched) {
        const v = adapter.getParameterValue(id);
        if (!Number.isFinite(v)) { finite = false; nanSeen = true; continue; }
        if (v < min[id]) min[id] = v;
        if (v > max[id]) max[id] = v;
      }
    }
    const range = (id) => (id in min ? max[id] - min[id] : 0);
    check(`[${spec.name}] 20s：watched 参数全程有限`, finite && !nanSeen);
    check(`[${spec.name}] ParamAngleX 动起来（range > 1.0°）`, range('ParamAngleX') > 1.0, `range=${range('ParamAngleX')}`);
    check(`[${spec.name}] ParamAngleY 动起来（range > 0.8°）`, range('ParamAngleY') > 0.8, `range=${range('ParamAngleY')}`);
    check(`[${spec.name}] ParamAngleZ 歪头（range > 1.2°）`, range('ParamAngleZ') > 1.2, `range=${range('ParamAngleZ')}`);
    check(`[${spec.name}] ParamBodyAngleX 重心摆动（range > 0.5°）`, range('ParamBodyAngleX') > 0.5, `range=${range('ParamBodyAngleX')}`);
    check(`[${spec.name}] ParamBodyAngleY 呼吸起伏（range > 0.2°）`, range('ParamBodyAngleY') > 0.2, `range=${range('ParamBodyAngleY')}`);
    check(`[${spec.name}] ParamBodyAngleZ 侧倾（range > 0.3°）`, range('ParamBodyAngleZ') > 0.3, `range=${range('ParamBodyAngleZ')}`);
    check(`[${spec.name}] ParamBreath 呼吸（range > 0.3）`, range('ParamBreath') > 0.3, `range=${range('ParamBreath')}`);
    check(`[${spec.name}] 眨眼（ParamEyeLOpen min < 0.5）`, min.ParamEyeLOpen < 0.5, fmt(min.ParamEyeLOpen));
    check(`[${spec.name}] 眨眼后睁开（ParamEyeLOpen max > 0.9）`, max.ParamEyeLOpen > 0.9, fmt(max.ParamEyeLOpen));
    let inRange = true;
    for (const id of watched) {
      const r = adapter.getParameterRange(id);
      if (max[id] > r.max + 1e-4 || min[id] < r.min - 1e-4) inRange = false;
    }
    check(`[${spec.name}] 所有 watched 参数在模型 min/max 范围内`, inRange);
    let vertexNan = 0;
    for (const arr of adapter.model.drawables.vertexPositions) {
      for (let k = 0; k < arr.length; k++) if (!Number.isFinite(arr[k])) vertexNan++;
    }
    eq(`[${spec.name}] 20s 后所有 drawable 顶点有限（无 NaN）`, vertexNan, 0);
    const info = adapter.getIdleInfo();
    check(`[${spec.name}] targetCount >= 2`, info.stats.targetCount >= 2, `target=${info.stats.targetCount}`);
    check(`[${spec.name}] tiltCount >= 1`, info.stats.tiltCount >= 1, `tilt=${info.stats.tiltCount}`);
    check(`[${spec.name}] blinkEpisodes >= 2`, info.stats.blinkEpisodes >= 2, `blink=${info.stats.blinkEpisodes}`);
    check(`[${spec.name}] enabled 保持 true`, info.enabled === true);
    check(`[${spec.name}] lastFrameMs 有限且 >= 0`, Number.isFinite(info.lastFrameMs) && info.lastFrameMs >= 0, fmt(info.lastFrameMs));
    eq(`[${spec.name}] getStats().idle.version 可读`, adapter.getStats().idle.version, LIVE2D_IDLE_VERSION);
    check(`[${spec.name}] getAnimInfo().lastFrame.idleMs 有限`, Number.isFinite(adapter.getAnimInfo().lastFrame.idleMs));
    check(`[${spec.name}] 程序化待机确实在写参数（lastChanged > 0 或 stats.writes > 0）`,
      info.stats.writes > 0, `writes=${info.stats.writes}`);
    amplitudeTable.push({
      model: spec.name,
      params: adapter.parameterCount,
      resolved: info.paramInfo.resolvedCount,
      missing: info.missing.length,
      angleX: range('ParamAngleX'),
      angleY: range('ParamAngleY'),
      angleZ: range('ParamAngleZ'),
      bodyX: range('ParamBodyAngleX'),
      bodyY: range('ParamBodyAngleY'),
      bodyZ: range('ParamBodyAngleZ'),
      breath: range('ParamBreath'),
      eyeMin: min.ParamEyeLOpen,
      eyeMax: max.ParamEyeLOpen,
    });
    await adapter.dispose();
  }
  console.log('\n      动作幅度统计（20s，默认参数，mood=neutral，无外部 eyeBlink）：');
  console.log('      模型        参数  解析  缺  AngleX  AngleY  AngleZ  BodyX  BodyY  BodyZ  Breath  EyeMin  EyeMax');
  for (const row of amplitudeTable) {
    console.log(`      ${row.model.padEnd(10)} ${String(row.params).padStart(4)}  ${String(row.resolved).padStart(2)}/${22}  ${String(row.missing).padStart(2)}`
      + `  ${row.angleX.toFixed(2).padStart(6)}  ${row.angleY.toFixed(2).padStart(6)}  ${row.angleZ.toFixed(2).padStart(6)}`
      + `  ${row.bodyX.toFixed(2).padStart(5)}  ${row.bodyY.toFixed(2).padStart(5)}  ${row.bodyZ.toFixed(2).padStart(5)}`
      + `  ${row.breath.toFixed(2).padStart(6)}  ${row.eyeMin.toFixed(3).padStart(6)}  ${row.eyeMax.toFixed(3).padStart(6)}`);
  }
  results.amplitudeTable = amplitudeTable;
}

async function testAdapterBehavior() {
  section('4.2 适配器默认关 / 打开 / eyeBlink 协调 / 口型不被写 / 位移 / 切卡 / 零分配 / 耗时');

  // (a) 默认关：不改变既有行为
  {
    const adapter = await bootAdapter(HIYORI_PATH, undefined);
    eq('默认：getIdleInfo().enabled = false', adapter.getIdleInfo().enabled, false);
    eq('默认：load 后模块已建（loaded = true）', adapter.getIdleInfo().loaded, true);
    eq('默认：未启用时 active = false', adapter.getIdleInfo().active, false);
    let angleMax = 0;
    let breathMin = 1;
    let breathMax = 0;
    for (let i = 0; i < 60 * 5; i++) {
      adapter.update(16, BASE_PARAMS);
      angleMax = Math.max(angleMax, Math.abs(adapter.getParameterValue('ParamAngleX')));
      const b = adapter.getParameterValue('ParamBreath');
      breathMin = Math.min(breathMin, b);
      breathMax = Math.max(breathMax, b);
    }
    check('默认关：ParamAngleX 保持基准（|x| < 0.01）', angleMax < 0.01, fmt(angleMax));
    check('默认关：ParamBreath 仍走旧的 time→ParamBreath 正弦（range > 0.3）', breathMax - breathMin > 0.3,
      fmt(breathMax - breathMin));
    eq('默认关：stats.updates = 0（模块不被每帧调用）', adapter.getIdleInfo().stats.updates, 0);
    await adapter.dispose();
  }

  // (b) 打开：眼睛/口型/coordinated eyeBlink
  {
    const adapter = await bootAdapter(HIYORI_PATH, undefined);
    eq('setIdleEnabled(true) 返回 true', adapter.setIdleEnabled(true), true);
    eq('打开后 getIdleInfo().enabled = true', adapter.getIdleInfo().enabled, true);
    let angleMin = Infinity;
    let angleMax = -Infinity;
    let mouthNear = true;
    for (let i = 0; i < 60 * 5; i++) {
      adapter.update(16, { ...BASE_PARAMS, mouthOpen: 0.7 });
      const a = adapter.getParameterValue('ParamAngleX');
      if (a < angleMin) angleMin = a;
      if (a > angleMax) angleMax = a;
      if (i > 90 && Math.abs(adapter.getParameterValue('ParamMouthOpenY') - 0.7) > 0.03) mouthNear = false;
    }
    check('打开后 ParamAngleX 真的在动（range > 0.3°）', angleMax - angleMin > 0.3, fmt(angleMax - angleMin));
    check('打开后 ParamMouthOpenY 仍由总线驱动（≈0.7，待机不写口型）', mouthNear,
      fmt(adapter.getParameterValue('ParamMouthOpenY')));
    const idleInfo = adapter.getIdleInfo();
    check('getIdleInfo().stats.updates > 0', idleInfo.stats.updates > 0);
    const episodesBefore = idleInfo.stats.blinkEpisodes;
    // 模拟宿主自动眨眼（约 2s 一次，每次 6 帧 eyeBlink=0.25）
    let eyeOk = true;
    let holdsMin = Infinity;
    let minEyeDuring = 1;
    for (let i = 0; i < 60 * 10; i++) {
      const blink = (i % 120) < 10 ? 0.25 : 1;
      adapter.update(16, { ...BASE_PARAMS, mouthOpen: 0.7, eyeBlink: blink });
      const eye = adapter.getParameterValue('ParamEyeLOpen');
      if (blink < 1) {
        // 过渡帧允许平滑落后（≤0.55）；稳定帧必须落在 0.25 附近（不被待机抬开/叠闭）
        if (eye > 0.55 + 1e-4) eyeOk = false;
        if (i % 120 >= 8 && (eye > 0.26 || eye < 0.24)) eyeOk = false;
      }
      minEyeDuring = Math.min(minEyeDuring, eye);
    }
    const infoAfter = adapter.getIdleInfo();
    check('外部 eyeBlink 期间检测到外部节律（externalBlinkHolds >= 1）', infoAfter.stats.externalBlinkHolds >= 1,
      fmt(infoAfter.stats.externalBlinkHolds));
    eq('外部 eyeBlink 期间待机不再叠加自己的眨眼（episodes 不增加）', infoAfter.stats.blinkEpisodes, episodesBefore);
    check('外部 eyeBlink 写 0.25 时 ParamEyeLOpen 不被抬开/不被叠闭', eyeOk, fmt(minEyeDuring));
    // 外部停止后（8s hold + 下一轮 2.4~5.8s）待机恢复自己的眨眼
    let minEyeAfter = 1;
    for (let i = 0; i < 60 * 20; i++) {
      adapter.update(16, { ...BASE_PARAMS, mouthOpen: 0.7 });
      minEyeAfter = Math.min(minEyeAfter, adapter.getParameterValue('ParamEyeLOpen'));
    }
    check('外部 eyeBlink 停止后待机恢复自己的眨眼（minEye < 0.2）', minEyeAfter < 0.2, fmt(minEyeAfter));
    check('恢复后 episodes 增加', adapter.getIdleInfo().stats.blinkEpisodes > episodesBefore,
      `${episodesBefore} -> ${adapter.getIdleInfo().stats.blinkEpisodes}`);
    holdsMin = adapter.getIdleInfo().stats.externalBlinkHolds;
    check('externalBlinkHolds 记录合理', holdsMin >= 1 && Number.isFinite(holdsMin));
    // 指针（在带完整动作的适配器上只测方向/平滑/回中，不要求隔离）
    adapter.setIdlePointer(0.8, 0.5);
    for (let i = 0; i < 60 * 2; i++) adapter.update(16, BASE_PARAMS);
    check('setIdlePointer(0.8,0.5)：ParamEyeBallX > 0.2', adapter.getParameterValue('ParamEyeBallX') > 0.2,
      fmt(adapter.getParameterValue('ParamEyeBallX')));
    check('setIdlePointer(0.8,0.5)：ParamEyeBallY < -0.1（指针向下 → 眼球向下）', adapter.getParameterValue('ParamEyeBallY') < -0.1,
      fmt(adapter.getParameterValue('ParamEyeBallY')));
    adapter.clearIdlePointer();
    for (let i = 0; i < 60 * 5; i++) adapter.update(16, BASE_PARAMS);
    check('松开指针后 ParamEyeBallX 回中（|x| < 0.05）', Math.abs(adapter.getParameterValue('ParamEyeBallX')) < 0.05,
      fmt(adapter.getParameterValue('ParamEyeBallX')));
    eq('getIdleInfo().pointer.active = false', adapter.getIdleInfo().pointer.active, false);
    // API 边界
    eq('setIdleEnabled(true) 返回 true', adapter.setIdleEnabled(true), true);
    eq('setIdleBlend(0.5) 返回 0.5', adapter.setIdleBlend(0.5), 0.5);
    eq('setIdleBlend(2) clamp 到 1', adapter.setIdleBlend(2), 1);
    eq('setIdleBlend(-3) clamp 到 0', adapter.setIdleBlend(-3), 0);
    eq('setIdleBlend 恢复 1', adapter.setIdleBlend(1), 1);
    eq('setIdlePointer(0.5,0.5) 返回 true', adapter.setIdlePointer(0.5, 0.5), true);
    eq('setIdlePointer(NaN,0) 返回 false', adapter.setIdlePointer(NaN, 0), false);
    await adapter.dispose();
  }

  // (c) 指针隔离（Hiyori，关闭其它动作分量）
  {
    const isolated = {
      enabled: true, seed: DEFAULT_SEED,
      headTarget: { enabled: false }, tilt: { enabled: false }, blink: { enabled: false }, speaking: { enabled: false },
      sway: { bodyAngleX: 0, bodyAngleZ: 0, headCounterRatio: 0, hairFront: 0, hairBack: 0, hairSide: 0, hairAhoge: 0 },
      breath: { bodyLiftDeg: 0, chestFrac: 0, shoulderFrac: 0, amplitude: 0 },
    };
    const adapter = await bootAdapter(HIYORI_PATH, isolated);
    adapter.setIdlePointer(0.8, 0.5);
    for (let i = 0; i < 60 * 2; i++) adapter.update(16, BASE_PARAMS);
    near('隔离：ParamAngleX ≈ 2.8（指针 X=0.8 × yaw 3.5）', adapter.getParameterValue('ParamAngleX'), 2.8, 0.02);
    near('隔离：ParamAngleY ≈ -1.4（指针 Y=0.5）', adapter.getParameterValue('ParamAngleY'), -1.4, 0.02);
    near('隔离：ParamEyeBallX ≈ 0.44', adapter.getParameterValue('ParamEyeBallX'), 0.44, 0.005);
    near('隔离：ParamEyeBallY ≈ -0.275', adapter.getParameterValue('ParamEyeBallY'), -0.275, 0.005);
    near('隔离：ParamBodyAngleX ≈ 0.98（身体跟随）', adapter.getParameterValue('ParamBodyAngleX'), 0.98, 0.01);
    adapter.clearIdlePointer();
    for (let i = 0; i < 60 * 5; i++) adapter.update(16, BASE_PARAMS);
    near('隔离：松开后 ParamAngleX 回 0', adapter.getParameterValue('ParamAngleX'), 0, 0.03);
    near('隔离：松开后 ParamEyeBallX 回 0', adapter.getParameterValue('ParamEyeBallX'), 0, 0.01);
    await adapter.dispose();
  }

  // (d) blend 0.5 → 幅度减半；关闭 → 回基准
  {
    const quiet = {
      headTarget: { enabled: false }, tilt: { enabled: false }, blink: { enabled: false }, look: { enabled: false }, speaking: { enabled: false },
    };
    const a = await bootAdapter(HIYORI_PATH, { ...quiet, enabled: true, blend: 1 });
    const b = await bootAdapter(HIYORI_PATH, { ...quiet, enabled: true, blend: 0.5 });
    let maxA = 0;
    let maxB = 0;
    for (let i = 0; i < 60 * 15; i++) {
      a.update(16, BASE_PARAMS);
      b.update(16, BASE_PARAMS);
      if (i > 180) {
        maxA = Math.max(maxA, Math.abs(a.getParameterValue('ParamBodyAngleX')));
        maxB = Math.max(maxB, Math.abs(b.getParameterValue('ParamBodyAngleX')));
      }
    }
    near('适配器：blend 0.5 的 gain ≈ 0.5', b.getIdleInfo().gain, 0.5, 1e-3);
    near('适配器：blend 0.5 时摆动幅度减半', maxB / maxA, 0.5, 0.01);
    b.setIdleEnabled(false);
    for (let i = 0; i < 60 * 4; i++) b.update(16, BASE_PARAMS);
    near('适配器：关闭后 gain = 0', b.getIdleInfo().gain, 0, 1e-6);
    eq('适配器：关闭后 active = false', b.getIdleInfo().active, false);
    near('适配器：关闭后 ParamBodyAngleX 回基准 0', b.getParameterValue('ParamBodyAngleX'), 0, 1e-4);
    near('适配器：关闭后 ParamAngleX 回基准 0', b.getParameterValue('ParamAngleX'), 0, 1e-4);
    // 关闭后呼吸回到旧的正弦映射
    let bMin = 1;
    let bMax = 0;
    for (let i = 0; i < 60 * 4; i++) {
      b.update(16, BASE_PARAMS);
      const v = b.getParameterValue('ParamBreath');
      bMin = Math.min(bMin, v);
      bMax = Math.max(bMax, v);
    }
    check('适配器：关闭后 ParamBreath 走回旧的 time→ParamBreath 正弦（range > 0.3）', bMax - bMin > 0.3, fmt(bMax - bMin));
    await a.dispose();
    await b.dispose();
  }

  // (e) 动作让位（hk416 TapHead，真 motion3）
  {
    const a = await bootAdapter(firstExisting(HK416_CANDIDATES), { enabled: true, seed: DEFAULT_SEED });
    const b = await bootAdapter(firstExisting(HK416_CANDIDATES), undefined);
    a.playMotion('TapHead', 0, { fadeIn: 0.1, fadeOut: 0.35, loop: false, priority: 10 });
    b.playMotion('TapHead', 0, { fadeIn: 0.1, fadeOut: 0.35, loop: false, priority: 10 });
    const diffAt = (n) => {
      let d = 0;
      for (let i = 0; i < n; i++) {
        a.update(16, BASE_PARAMS);
        b.update(16, BASE_PARAMS);
        d = Math.max(d,
          Math.abs(a.getParameterValue('ParamAngleX') - b.getParameterValue('ParamAngleX')),
          Math.abs(a.getParameterValue('ParamAngleY') - b.getParameterValue('ParamAngleY')),
          Math.abs(a.getParameterValue('ParamAngleZ') - b.getParameterValue('ParamAngleZ')),
          Math.abs(a.getParameterValue('ParamBodyAngleX') - b.getParameterValue('ParamBodyAngleX')));
      }
      return d;
    };
    const earlyMax = diffAt(60);
    check('动作刚起（1s 内）待机已开始平滑让位（最大差 < 0.2°）', earlyMax < 0.2, fmt(earlyMax));
    const settledDiff = diffAt(60);
    check('动作权重满时待机几乎不叠加（1~2s 差 < 0.05°）', settledDiff < 0.05, fmt(settledDiff));
    check('动作权重满时 idle gain < 0.02', a.getIdleInfo().gain < 0.02, fmt(a.getIdleInfo().gain));
    check('动作期间 motion 仍 active', a.motionState().active === true);
    // 播完（TapHead 4.7s + 0.35s 淡出）→ 待机自动恢复
    let maxResumedDiff = 0;
    for (let i = 0; i < 60 * 5; i++) {
      a.update(16, BASE_PARAMS);
      b.update(16, BASE_PARAMS);
      if (i > 60) {
        maxResumedDiff = Math.max(maxResumedDiff, Math.abs(a.getParameterValue('ParamAngleX') - b.getParameterValue('ParamAngleX')));
      }
    }
    eq('动作播完后 motion active = false', a.motionState().active, false);
    check('动作播完后待机恢复（与无待机适配器出现可见差 > 0.3°）', maxResumedDiff > 0.3, fmt(maxResumedDiff));
    check('动作播完后 idle active = true', a.getIdleInfo().active === true);
    check('动作让位后已重新写入参数（lastChanged > 0）', a.getIdleInfo().lastChanged > 0, fmt(a.getIdleInfo().lastChanged));
    await a.dispose();
    await b.dispose();
  }

  // (f) 切卡：enabled/options 保留、参数重解析
  {
    const adapter = await bootAdapter(HIYORI_PATH, { enabled: true, seed: DEFAULT_SEED });
    for (let i = 0; i < 60 * 2; i++) adapter.update(16, BASE_PARAMS);
    check('切卡前：解析到 ParamCheek 与 hairSide 缺失', adapter.getIdleInfo().resolved.cheek === 'ParamCheek'
      && adapter.getIdleInfo().missing.includes('hairSide'));
    await adapter.load({ model3Path: firstExisting(HK416_CANDIDATES), idle: { blend: 0.8 } });
    const after = adapter.getIdleInfo();
    eq('切卡后：仍保持 enabled = true（配置跨 load 保留）', after.configured.enabled, true);
    near('切卡后：bundle.idle.blend 合并为 0.8', after.configured.blend, 0.8, 1e-9);
    eq('切卡后：resolvedCount 变为 hk416 的 17', after.paramInfo.resolvedCount, 17);
    eq('切卡后：cheek 变为 PARAM_CHEEK（归一化别名）', after.resolved.cheek, 'PARAM_CHEEK');
    eq('切卡后：cheek 匹配方式 exact（PARAM_CHEEK 别名表命中）', after.methods.cheek, 'exact');
    let range = 0;
    let minA = Infinity;
    let maxA = -Infinity;
    for (let i = 0; i < 60 * 5; i++) {
      adapter.update(16, BASE_PARAMS);
      const v = adapter.getParameterValue('ParamAngleX');
      if (v < minA) minA = v;
      if (v > maxA) maxA = v;
    }
    range = maxA - minA;
    check('切卡后待机继续工作（ParamAngleX range > 0.3°）', range > 0.3, fmt(range));
    near('切卡后 blend 0.8 生效（gain ≈ 0.8）', adapter.getIdleInfo().gain, 0.8, 0.05);
    await adapter.dispose();
  }

  // (g) 零分配 + 每帧耗时（改前/改后）
  {
    const adapter = await bootAdapter(HIYORI_PATH, undefined);
    adapter.setIdleEnabled(true);
    for (let i = 0; i < 60 * 3; i++) adapter.update(16, BASE_PARAMS);
    const probe = { sort: 0, slice: 0, map: 0, filter: 0, every: 0, keys: 0, newFloat32: 0 };
    const orig = {
      sort: Array.prototype.sort, slice: Array.prototype.slice, map: Array.prototype.map,
      filter: Array.prototype.filter, every: Array.prototype.every, keys: Object.keys,
      Float32Array: globalThis.Float32Array,
    };
    Array.prototype.sort = function pSort(...a) { probe.sort++; return orig.sort.apply(this, a); };
    Array.prototype.slice = function pSlice(...a) { probe.slice++; return orig.slice.apply(this, a); };
    Array.prototype.map = function pMap(...a) { probe.map++; return orig.map.apply(this, a); };
    Array.prototype.filter = function pFilter(...a) { probe.filter++; return orig.filter.apply(this, a); };
    Array.prototype.every = function pEvery(...a) { probe.every++; return orig.every.apply(this, a); };
    Object.keys = function pKeys(...a) { probe.keys++; return orig.keys.apply(Object, a); };
    globalThis.Float32Array = new Proxy(orig.Float32Array, {
      construct(target, args) { probe.newFloat32++; return new target(...args); },
    });
    let idleMsSum = 0;
    try {
      for (let i = 0; i < 60; i++) {
        if (i % 5 === 0) adapter.setIdlePointer(Math.sin(i * 0.1), Math.cos(i * 0.1));
        adapter.update(16, { ...BASE_PARAMS, speaking: i % 20 >= 10 });
        idleMsSum += adapter._animProfile.idleMs;
      }
    } finally {
      Array.prototype.sort = orig.sort; Array.prototype.slice = orig.slice; Array.prototype.map = orig.map;
      Array.prototype.filter = orig.filter; Array.prototype.every = orig.every;
      Object.keys = orig.keys; globalThis.Float32Array = orig.Float32Array;
    }
    eq('适配器：60 帧（待机+指针+说话）没有 sort/slice/map/filter/every/Object.keys/new Float32Array',
      probe.sort + probe.slice + probe.map + probe.filter + probe.every + probe.keys + probe.newFloat32, 0);
    eq('适配器：60 帧 allocStats.hotAllocs = 0', adapter.allocStats.hotAllocs, 0);
    eq('适配器：staticCacheBuilds 仍为 1', adapter.allocStats.staticCacheBuilds, 1);
    const idleAvgUs = (idleMsSum / 60) * 1000;
    check('适配器：待机阶段平均耗时 < 200µs/帧', idleAvgUs < 200, `${idleAvgUs.toFixed(2)} µs`);
    check('适配器：待机阶段耗时为有限数', Number.isFinite(idleAvgUs));
    const stats = adapter.getStats();
    check('getStats().idle 存在且带上一次耗时', !!stats.idle && typeof stats.idle.lastFrameMs === 'number');
    check('getAnimInfo().lastFrame.idleMs 存在', Number.isFinite(adapter.getAnimInfo().lastFrame.idleMs));

    // 改前/改后：同一适配器 update 总耗时（关待机 = 改前路径，开待机 = 改后路径）
    const measure = (label) => {
      for (let i = 0; i < 60; i++) adapter.update(16, BASE_PARAMS); // warmup
      const t0 = performance.now();
      const n = 600;
      for (let i = 0; i < n; i++) adapter.update(16, BASE_PARAMS);
      const ms = performance.now() - t0;
      return (ms / n) * 1000;
    };
    adapter.setIdleEnabled(false);
    for (let i = 0; i < 120; i++) adapter.update(16, BASE_PARAMS);
    const beforeUs = measure('before');
    adapter.setIdleEnabled(true);
    for (let i = 0; i < 120; i++) adapter.update(16, BASE_PARAMS);
    const afterUs = measure('after');
    console.log(`      每帧 update 总耗时（Hiyori，含 Core）：改前（待机关）${beforeUs.toFixed(1)} µs → 改后（待机开）${afterUs.toFixed(1)} µs；`
      + ` 待机阶段 ${idleAvgUs.toFixed(2)} µs/帧`);
    check('改前/改后每帧 update 都是有限数', Number.isFinite(beforeUs) && Number.isFinite(afterUs));
    check('打开待机的额外开销 < 500µs/帧', afterUs - beforeUs < 500, `${(afterUs - beforeUs).toFixed(1)} µs`);
    check('待机开启后 update 总耗时量级合理（< 5ms/帧）', afterUs < 5000, `${afterUs.toFixed(1)} µs`);
    await adapter.dispose();
  }
}

// ────────────────────────────── 3.x 情绪 × 指针（2026-12-15）──────────────────────────────

/**
 * Live2D 待机打开时的「语义情绪 × 指针 lookAt」共存验收：
 *   - 指针改变 → Live2DIdle 视线/眼球平滑跟手（非瞬移）；
 *   - setEmotion 与指针同时生效（腮红/笑眼 + 眼球/头部跟随互不覆盖）；
 *   - clearIdlePointer 只让视角回中，情绪保留；clearEmotion 只让表情回落，视角保持回中；
 *   - 情绪活跃时热路径依旧零分配（hotAllocs = 0）。
 */
async function testEmotionWithPointer() {
  section('3.x 情绪 × 指针 lookAt：平滑跟手、互不覆盖、回中/衰减后不残留、零分配');
  const adapter = await bootAdapter(HIYORI_PATH, { enabled: true, seed: DEFAULT_SEED });
  // 对照实例：同 seed 同帧数、不设指针 → 用来隔离「指针带来的头部跟随量」
  const control = await bootAdapter(HIYORI_PATH, { enabled: true, seed: DEFAULT_SEED });
  for (let i = 0; i < 90; i++) {
    adapter.update(16, BASE_PARAMS);
    control.update(16, BASE_PARAMS);
  }
  const cheek0 = adapter.getParameterValue('ParamCheek');
  const smile0 = adapter.getParameterValue('ParamEyeLSmile');
  eq('情绪×指针：初始 current = neutral', adapter.getEmotionInfo().current, 'neutral');
  eq('setIdlePointer(0.8, 0.5) 返回 true', adapter.setIdlePointer(0.8, 0.5), true);
  eq('指针激活：getEmotionInfo 之外的 getIdleInfo().pointer.active = true', adapter.getIdleInfo().pointer.active, true);
  near('指针坐标记录 x = 0.8', adapter.getIdleInfo().pointer.x, 0.8, 1e-9);
  near('指针坐标记录 y = 0.5', adapter.getIdleInfo().pointer.y, 0.5, 1e-9);
  for (let i = 0; i < 90; i++) {
    adapter.update(16, BASE_PARAMS);
    control.update(16, BASE_PARAMS);
  }
  const ex0 = adapter.getParameterValue('ParamEyeBallX');
  check('指针 → 眼球跟手：ParamEyeBallX > 0.2', ex0 > 0.2, fmt(ex0));
  check('指针向下 → 眼球向下：ParamEyeBallY < -0.1', adapter.getParameterValue('ParamEyeBallY') < -0.1,
    fmt(adapter.getParameterValue('ParamEyeBallY')));
  const pointerHeadDelta = adapter.getParameterValue('ParamAngleX') - control.getParameterValue('ParamAngleX');
  check('指针 → 头部跟随：ParamAngleX 比无指针对照高 ≈ 2.8°（> 2）', pointerHeadDelta > 2,
    `delta=${pointerHeadDelta}`);
  check('无指针对照：ParamEyeBallX 仍在 0 附近（|x| < 0.05）',
    Math.abs(control.getParameterValue('ParamEyeBallX')) < 0.05, fmt(control.getParameterValue('ParamEyeBallX')));

  eq('带指针时 setEmotion("happy") 返回 true', adapter.setEmotion('happy', 1, { holdSec: 0 }), true);
  for (let i = 0; i < 90; i++) adapter.update(16, BASE_PARAMS);
  check('情绪 × 指针：ParamCheek 抬高（情绪生效）', adapter.getParameterValue('ParamCheek') > cheek0 + 0.2,
    fmt(adapter.getParameterValue('ParamCheek')));
  check('情绪 × 指针：ParamEyeLSmile 抬高（情绪生效）', adapter.getParameterValue('ParamEyeLSmile') > smile0 + 0.2,
    fmt(adapter.getParameterValue('ParamEyeLSmile')));
  check('情绪 × 指针：ParamEyeBallX 仍 > 0.2（lookAt 不被情绪覆盖）',
    adapter.getParameterValue('ParamEyeBallX') > 0.2, fmt(adapter.getParameterValue('ParamEyeBallX')));

  // 指针移到另一侧：一帧内平滑过渡（不瞬移），多帧后到位
  adapter.setIdlePointer(-0.8, 0.5);
  adapter.update(16, BASE_PARAMS);
  const ex1 = adapter.getParameterValue('ParamEyeBallX');
  check('指针换边：一帧后尚未瞬移（ex1 仍 > 0.05 且明显小于 ex0）', ex1 > 0.05 && ex1 < ex0 - 0.01,
    `ex0=${ex0} ex1=${ex1}`);
  for (let i = 0; i < 120; i++) adapter.update(16, BASE_PARAMS);
  check('指针换边：最终 ParamEyeBallX < -0.2', adapter.getParameterValue('ParamEyeBallX') < -0.2,
    fmt(adapter.getParameterValue('ParamEyeBallX')));

  // 松开指针：眼球回中，情绪保留
  adapter.clearIdlePointer();
  eq('clearIdlePointer 后 pointer.active = false', adapter.getIdleInfo().pointer.active, false);
  for (let i = 0; i < 180; i++) adapter.update(16, BASE_PARAMS);
  check('松开指针：ParamEyeBallX 回中（|x| < 0.05）', Math.abs(adapter.getParameterValue('ParamEyeBallX')) < 0.05,
    fmt(adapter.getParameterValue('ParamEyeBallX')));
  check('松开指针后情绪仍在：ParamCheek 仍 > cheek0 + 0.2',
    adapter.getParameterValue('ParamCheek') > cheek0 + 0.2, fmt(adapter.getParameterValue('ParamCheek')));
  eq('松开指针后情绪仍在：current = happy', adapter.getEmotionInfo().current, 'happy');

  // 清情绪：表情回落，不再残留
  adapter.clearEmotion();
  for (let i = 0; i < 150; i++) adapter.update(16, BASE_PARAMS);
  eq('清情绪后 current = neutral', adapter.getEmotionInfo().current, 'neutral');
  check('清情绪后 ParamCheek 回 neutral 基准（±0.01）',
    Math.abs(adapter.getParameterValue('ParamCheek') - cheek0) < 0.01,
    `${adapter.getParameterValue('ParamCheek')} vs ${cheek0}`);
  check('清情绪后 ParamEyeLSmile 回 neutral 基准（±0.01）',
    Math.abs(adapter.getParameterValue('ParamEyeLSmile') - smile0) < 0.01,
    `${adapter.getParameterValue('ParamEyeLSmile')} vs ${smile0}`);
  check('清情绪后指针仍回中：|ParamEyeBallX| < 0.05',
    Math.abs(adapter.getParameterValue('ParamEyeBallX')) < 0.05, fmt(adapter.getParameterValue('ParamEyeBallX')));

  // 情绪活跃 + 指针移动的 60 帧：热路径零分配
  adapter.setEmotion('happy', 1, { holdSec: 0 });
  for (let i = 0; i < 30; i++) adapter.update(16, BASE_PARAMS);
  const allocBefore = adapter.allocStats.hotAllocs;
  const staticBefore = adapter.allocStats.staticCacheBuilds;
  for (let i = 0; i < 60; i++) {
    if (i % 10 === 0) adapter.setIdlePointer(Math.sin(i * 0.2), Math.cos(i * 0.2));
    adapter.update(16, BASE_PARAMS);
  }
  eq('情绪+指针 60 帧：hotAllocs 不增（仍为 0）', adapter.allocStats.hotAllocs - allocBefore, 0);
  eq('情绪+指针 60 帧：不重建静态缓存', adapter.allocStats.staticCacheBuilds, staticBefore);
  check('情绪+指针 60 帧后待机仍活跃', adapter.getIdleInfo().active === true, '');
  check('情绪+指针 60 帧后所有输出参数有限（抽样）',
    ['ParamCheek', 'ParamEyeLOpen', 'ParamEyeBallX', 'ParamAngleX', 'ParamMouthForm']
      .every((id) => Number.isFinite(adapter.getParameterValue(id))), '');
  await adapter.dispose();
  await control.dispose();
}

// ────────────────────────────── main ──────────────────────────────

async function main() {
  const started = Date.now();
  console.log('自研引擎 · Live2D 通用程序化待机（live2d-idle.js）无头验证');
  console.log(`  node ${process.version} · 真 Cubism Core + 真模型 · 零第三方依赖`);
  console.log(`  Core : ${CORE_PATH}`);
  for (const p of [CORE_PATH, HIYORI_PATH]) await readFile(p);

  testResolution();
  testPureMath();
  testModuleBasics();
  testGeneralSimulation();
  testHeadTargetsAndTilt();
  testBlink();
  testMood();
  testSpeaking();
  testPointer();
  testDegradationAndSafety();
  testReproducibilityAndBlend();
  testZeroAllocModule();
  await testRealModels();
  await testAdapterBehavior();
  await testEmotionWithPointer();
  await sleep(10);

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const elapsed = Date.now() - started;
  console.log('\n──────────────────────────────────────────────');
  console.log(`结果：${passed} 通过 / ${failed} 失败（共 ${results.length} 条断言，耗时 ${elapsed} ms）`);
  if (failed === 0) {
    console.log('全绿：语义解析 / 非对称呼吸 / 双频漂移 / 随机头微目标 / 双连眨 / mood / 说话 / 指针 / 降级 / 安全阀 / 跨模型 / 零分配 ✔');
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
