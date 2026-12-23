/**
 * live2d-idle.js —— **Live2D 通用程序化待机**（v1.0.0，自研、零依赖）。
 *
 * 为什么需要它：Live2D 卡片经常只有模型/Idle 动作，但 Idle 动作要么缺失、要么首尾差很大
 * 不能循环（hk416 的 Idle 首尾差 30°，`_idleLoopSafe` 会拒绝循环，结果角色停在绑定姿势，
 * 看起来「很呆」）。这个模块不依赖任何 motion3 动作、不按模型写死参数量，而是在参数总线上
 * 叠一层**保守的程序化待机**：非对称呼吸 / 双频重心漂移 / 随机头部微目标 / 偶尔歪头 /
 * 视线跟随 / 随机节律眨眼 + 双连眨 / 心情调制 / 说话轻点头。语义与 3D 侧的
 * `src/anim/idle-pose.js` v2.0.0 对齐，但全部作用在 Live2D 参数上。
 *
 * ── 跨模型通用（硬约束）─────────────────────────────────────────────────────
 * 1. **参数名不写死**：`resolveLive2DIdleParams(ids)` 先精确、再归一化（去掉 Param/大小写/
 *    下划线/连字符）、最后有界编辑距离（≤1）模糊匹配，自动识别
 *    `ParamAngleX/Y/Z`、`ParamBodyAngleX/Y/Z`、`ParamBreath`、`ParamChest`、`ParamShoulder`、
 *    `ParamEyeLOpen/ROpen`、`ParamEyeBallX/Y`、`ParamMouthOpenY`、`ParamHairFront/Back/Side/Ahoge`、
 *    `ParamCheek` 等；也认别名（如 hk416 的 `PARAM_CHEEK`）。**找不到的角色跳过并计数**
 *    （`missing` / `missingCount`），不抛错、不影响其它角色。
 * 2. **振幅两套语义**：角度类参数（ParamAngle* / ParamBodyAngle*）用**度**，并按参数自身
 *    min/max 与安全阀（`safety.maxHeadDeg` / `maxBodyDeg`）裁剪；其余参数用**半幅比例**
 *    （`frac × (max-min)/2`）或 `ParamBreath` 的 `default + (max-default) × amp × wave`，
 *    不同模型的参数范围不同也成立。
 * 3. **组合语义**（与参数总线/动作层共存）：
 *    - 角度/身体/眼球/头发/胸肩：**加性**偏移（加在 bus 映射与 motion3 曲线之后）；
 *    - `ParamBreath`：**替换式**（默认 `time→ParamBreath` 是单频正弦，待机启用时改由本模块
 *      的非对称呼吸接管；`gain=0` 时原映射照常生效）；
 *    - 眼睛：**min 合成**（`min(当前睁眼归一化, 待机睁眼)`）——宿主自动眨眼/`eyeBlink` 与
 *      本模块的眨眼不会叠加变黑。并且当检测到外部 `eyeBlink` 在动（EyeBlink 自动眨眼已有）时
 *      本模块**自动让出自己的眨眼节律**（`blink.respectEyeBlink`，默认开），外部恢复后自己再眨。
 *    - 口型：**完全不写** `ParamMouthOpenY` / `ParamMouthForm`（bus 驱动，待机只做语义解析）。
 * 4. **优先级/让位**：显式动作（TapHead/TapBody/VMD 等）播放时，适配器把动作权重作为
 *    `ctx.motionWeight` 传入，本模块用 `yieldGain` 平滑让位（权重 1 → 待机输出 0）；
 *    动作结束/淡出后自动恢复。动作淡入淡出的中间态按权重交叉。`blend` 再做整体缩放。
 * 5. **心情调制**（`mood.enabled=false` 可关）：happy 头部/摆动更活跃、sad 呼吸更慢、
 *    angry 呼吸更快；系数平滑过渡，未知心情按 neutral。`speaking=true` 时叠一层轻点头。
 * 6. **安全阀**：合成角先按 `maxHeadDeg`/`maxBodyDeg` 裁剪；写回参数前再按参数自身
 *    min/max 裁剪，并跳过 NaN/非有限值；指针/呼吸/眨眼状态机都在合法区间。
 * 7. **热路径零分配**：`update()` / `apply()` 只改数字字段，不创建对象/数组/闭包、不调用
 *    Object.keys/数组高阶方法；随机数用 mulberry32 状态机（固定 seed 完全可复现）。
 *
 * 用法（适配器集成见 `src/adapters/live2d.js`）：
 * ```js
 * import { Live2DIdle } from './src/anim/live2d-idle.js';
 * const idle = new Live2DIdle({
 *   ids: model.parameters.ids,
 *   mins: model.parameters.minimumValues,
 *   maxs: model.parameters.maximumValues,
 *   defaults: model.parameters.defaultValues,
 *   options: { enabled: true, blend: 1, seed: 0x2f6e2b1 },
 * });
 * idle.update(dtSeconds, { mood: 'happy', speaking: false, eyeBlink: 1, motionWeight: 0 });
 * idle.apply(model.parameters.values);   // 原地写 Core 参数数组
 * idle.getInfo();                        // 冷路径：解析结果/统计/当前输出
 * ```
 */

/** 版本号（写进 getIdleInfo() / 报告，便于回溯） */
export const LIVE2D_IDLE_VERSION = '1.0.0';

/** 语义角色（固定顺序；解析结果/统计/文档都按它） */
export const LIVE2D_IDLE_ROLES = Object.freeze([
  'angleX', 'angleY', 'angleZ',
  'bodyAngleX', 'bodyAngleY', 'bodyAngleZ',
  'breath', 'chest', 'shoulder',
  'eyeLOpen', 'eyeROpen', 'eyeLSmile', 'eyeRSmile',
  'eyeBallX', 'eyeBallY',
  'mouthOpen', 'mouthForm', 'cheek',
  'hairFront', 'hairBack', 'hairSide', 'hairAhoge',
]);

/** 角色分组（覆盖率统计/文档用） */
export const LIVE2D_IDLE_ROLE_GROUPS = Object.freeze({
  head: Object.freeze(['angleX', 'angleY', 'angleZ']),
  body: Object.freeze(['bodyAngleX', 'bodyAngleY', 'bodyAngleZ']),
  breath: Object.freeze(['breath', 'chest', 'shoulder']),
  eye: Object.freeze(['eyeLOpen', 'eyeROpen', 'eyeLSmile', 'eyeRSmile', 'eyeBallX', 'eyeBallY']),
  mouth: Object.freeze(['mouthOpen', 'mouthForm', 'cheek']),
  secondary: Object.freeze(['hairFront', 'hairBack', 'hairSide', 'hairAhoge']),
});

/** 心情名（未知/非字符串回退 neutral；顺序 = 内部系数表下标） */
export const LIVE2D_IDLE_MOODS = Object.freeze(['neutral', 'happy', 'sad', 'angry', 'relaxed']);

const TAU = Math.PI * 2;

// 写入类型（纯数字编码：热路径不比较字符串）
const K_SKIP = 0;   // 只解析、不写（口型/嘴角/腮红/笑眼由 bus/mood 管）
const K_ABS = 1;    // 角度：绝对值偏移（度）
const K_NORM = 2;   // 归一化偏移：frac × (max-min)/2
const K_BREATH = 3; // 替换式：default + (max-default) × breathAmp × wave
const K_EYE = 4;    // min 合成：min(当前睁眼归一化, 待机睁开度)

/**
 * 角色 → 候选参数名（别名按优先级）。匹配分三轮：原始精确 → 归一化精确 → 模糊（编辑距离 ≤1）。
 * 归一化会去掉 `Param`/`Parameter` 前缀、大小写、下划线与连字符，因此
 * `PARAM_CHEEK` / `ParamCheek` / `param-cheek` 都认；`ParamAnglX` 这种漏字母的也能模糊命中。
 */
const ROLE_SPECS = Object.freeze([
  { role: 'angleX', aliases: ['ParamAngleX', 'AngleX', 'PARAM_ANGLE_X', 'ParamAngle_X'], kind: K_ABS },
  { role: 'angleY', aliases: ['ParamAngleY', 'AngleY', 'PARAM_ANGLE_Y', 'ParamAngle_Y'], kind: K_ABS },
  { role: 'angleZ', aliases: ['ParamAngleZ', 'AngleZ', 'PARAM_ANGLE_Z', 'ParamAngle_Z'], kind: K_ABS },
  { role: 'bodyAngleX', aliases: ['ParamBodyAngleX', 'BodyAngleX', 'PARAM_BODY_ANGLE_X'], kind: K_ABS },
  { role: 'bodyAngleY', aliases: ['ParamBodyAngleY', 'BodyAngleY', 'PARAM_BODY_ANGLE_Y'], kind: K_ABS },
  { role: 'bodyAngleZ', aliases: ['ParamBodyAngleZ', 'BodyAngleZ', 'PARAM_BODY_ANGLE_Z'], kind: K_ABS },
  { role: 'breath', aliases: ['ParamBreath', 'Breath', 'PARAM_BREATH'], kind: K_BREATH },
  { role: 'chest', aliases: ['ParamChest', 'Chest', 'PARAM_CHEST'], kind: K_NORM },
  { role: 'shoulder', aliases: ['ParamShoulder', 'Shoulder', 'PARAM_SHOULDER'], kind: K_NORM },
  { role: 'eyeLOpen', aliases: ['ParamEyeLOpen', 'EyeLOpen', 'PARAM_EYE_L_OPEN', 'ParamEyeL_Open', 'ParamEyeOpenL'], kind: K_EYE },
  { role: 'eyeROpen', aliases: ['ParamEyeROpen', 'EyeROpen', 'PARAM_EYE_R_OPEN', 'ParamEyeR_Open', 'ParamEyeOpenR'], kind: K_EYE },
  { role: 'eyeLSmile', aliases: ['ParamEyeLSmile', 'EyeLSmile', 'PARAM_EYE_L_SMILE'], kind: K_SKIP },
  { role: 'eyeRSmile', aliases: ['ParamEyeRSmile', 'EyeRSmile', 'PARAM_EYE_R_SMILE'], kind: K_SKIP },
  { role: 'eyeBallX', aliases: ['ParamEyeBallX', 'EyeBallX', 'PARAM_EYE_BALL_X'], kind: K_NORM },
  { role: 'eyeBallY', aliases: ['ParamEyeBallY', 'EyeBallY', 'PARAM_EYE_BALL_Y'], kind: K_NORM },
  { role: 'mouthOpen', aliases: ['ParamMouthOpenY', 'MouthOpenY', 'ParamMouthOpen', 'MouthOpen', 'PARAM_MOUTH_OPEN_Y'], kind: K_SKIP },
  { role: 'mouthForm', aliases: ['ParamMouthForm', 'MouthForm', 'PARAM_MOUTH_FORM'], kind: K_SKIP },
  { role: 'cheek', aliases: ['ParamCheek', 'Cheek', 'PARAM_CHEEK'], kind: K_SKIP },
  { role: 'hairFront', aliases: ['ParamHairFront', 'HairFront', 'PARAM_HAIR_FRONT'], kind: K_NORM },
  { role: 'hairBack', aliases: ['ParamHairBack', 'HairBack', 'PARAM_HAIR_BACK'], kind: K_NORM },
  { role: 'hairSide', aliases: ['ParamHairSide', 'HairSide', 'PARAM_HAIR_SIDE'], kind: K_NORM },
  { role: 'hairAhoge', aliases: ['ParamHairAhoge', 'HairAhoge', 'PARAM_HAIR_AHOGE'], kind: K_NORM },
]);

/**
 * 默认参数（**保守**；所有字段都可经 `options` 覆盖）。
 *
 * 角度单位是度；`*Frac` 是「参数最大范围的一半」的比例；`*Sec` 是秒；`*Hz` 是 Hz。
 * 心情系数表（中性全 1）：headGain 头部微目标/歪头/说话点头；swayGain 重心摆动；
 * breathRate 呼吸相位速度；targetIntervalScale 头部事件间隔倍率；blinkRate 眨眼频率；
 * lookGain 视线跟随；speakingGain 说话点头。未知心情回退 neutral；mood.enabled=false 时始终 neutral。
 */
export const LIVE2D_IDLE_DEFAULTS = deepFreeze({
  version: LIVE2D_IDLE_VERSION,
  enabled: true,
  blend: 1,
  seed: 0x2f6e2b1,
  /** 整体使能/混合权重平滑时间常数（秒） */
  gainTauSec: 0.22,
  /** 显式动作让位平滑时间常数（秒） */
  yieldTauSec: 0.18,
  moodTauSec: 0.9,
  speakingTauSec: 0.25,
  breath: {
    hz: 0.25,              // 4s 周期
    inhaleFraction: 0.42,  // 吸气 1.68s / 呼气 2.32s（非对称）
    amplitude: 0.55,       // ParamBreath 目标 = default + (max-default)*amplitude*wave
    bodyLiftDeg: 0.35,     // ParamBodyAngleY 随呼吸起伏（±）
    chestFrac: 0.28,       // ParamChest（半幅比例）
    shoulderFrac: 0.12,    // ParamShoulder（半幅比例）
  },
  sway: {
    hz: 0.1,               // 主摆 10s
    driftHz: 0.037,        // 漂移 27.03s（与 0.1Hz 不成整数比 → 非周期）
    driftWeight: 0.3,
    driftPhase: 1.7,
    bodyAngleX: 1.3,       // ParamBodyAngleX（度）
    bodyAngleZ: 0.5,       // ParamBodyAngleZ（度）
    bodyZOffsetSec: 1.1,   // 身体侧倾相对主摆的相位错开
    headCounterRatio: 0.45,// 头部反向补偿 = -bodyAngleX * ratio（度）
    hairLagSec: 0.28,      // 头发滞后摆动基准（前发）
    hairFront: 0.12,       // 以下为半幅比例
    hairBack: 0.10,
    hairSide: 0.08,
    hairAhoge: 0.14,
  },
  headTarget: {
    enabled: true,
    minIntervalSec: 4,
    maxIntervalSec: 10,
    minAmpDeg: 1,          // 每次幅度 1..yawDeg / 1..pitchDeg
    yawDeg: 3,
    pitchDeg: 2.2,
    inSec: 0.55,
    holdSec: 1.0,
    outSec: 0.75,
    staggerSec: 1.0,       // 与歪头事件错开的最小间隔
  },
  tilt: {
    enabled: true,
    minPeriodSec: 7,
    maxPeriodSec: 15,
    rollDeg: 5.5,
    minAmpDeg: 3,
    inSec: 0.7,
    holdSec: 1.2,
    outSec: 0.9,
  },
  look: {
    enabled: true,
    yawDeg: 3.5,
    pitchDeg: 2.8,         // 指针 y 向下为正 → 模型 AngleY 取负
    bodyRatio: 0.35,       // 身体跟随 = pointerX * bodyRatio * yawDeg
    eyeBallGain: 0.55,
    attackSec: 0.22,
    releaseSec: 0.9,
  },
  blink: {
    enabled: true,
    minPeriodSec: 2.4,
    maxPeriodSec: 5.8,
    closeSec: 0.085,
    holdSec: 0.045,
    openSec: 0.12,
    doubleChance: 0.15,    // 双连眨概率（自然眨眼结束时判定）
    doubleGapSec: 0.16,
    minOpen: 0.04,         // 闭眼时最低睁开度（归一化）
    respectEyeBlink: true, // 检测到外部 eyeBlink 时让出自己的眨眼节律
    externalBlinkHoldSec: 8,
    externalBlinkThreshold: 0.98,
  },
  mood: {
    enabled: true,
    factors: {
      neutral: { headGain: 1, swayGain: 1, breathRate: 1, targetIntervalScale: 1, blinkRate: 1, lookGain: 1, speakingGain: 1 },
      happy: { headGain: 1.3, swayGain: 1.12, breathRate: 1.06, targetIntervalScale: 0.8, blinkRate: 1.05, lookGain: 1.0, speakingGain: 1.15 },
      sad: { headGain: 0.85, swayGain: 0.82, breathRate: 0.8, targetIntervalScale: 1.2, blinkRate: 0.9, lookGain: 0.9, speakingGain: 0.75 },
      angry: { headGain: 1.12, swayGain: 1.15, breathRate: 1.14, targetIntervalScale: 0.9, blinkRate: 1.05, lookGain: 1.12, speakingGain: 1.3 },
      relaxed: { headGain: 0.95, swayGain: 1.05, breathRate: 0.9, targetIntervalScale: 1.1, blinkRate: 0.85, lookGain: 0.95, speakingGain: 0.8 },
    },
  },
  speaking: {
    enabled: true,
    nodDeg: 0.85,
    nodHz: 2.1,
    nodPhase: 0.7,
  },
  safety: {
    maxHeadDeg: 10,
    maxBodyDeg: 6,
    maxHairFrac: 0.5,
    maxEyeBall: 1,
  },
});

// ────────────────────────────── 小工具 ──────────────────────────────

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

function numOr(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function clamped(v, fallback, lo, hi) {
  let x = numOr(v, fallback);
  if (x < lo) x = lo;
  else if (x > hi) x = hi;
  return x;
}

function positiveOr(v, fallback) {
  const x = numOr(v, fallback);
  return x > 0 ? x : fallback;
}

function sectionOf(cfg, key) {
  const v = cfg ? cfg[key] : null;
  return isPlainObject(v) ? v : {};
}

function clonePlain(v) {
  if (!isPlainObject(v)) return v;
  const out = {};
  for (const key of Object.keys(v)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const val = v[key];
    out[key] = isPlainObject(val) ? clonePlain(val) : val;
  }
  return out;
}

function mergePlain(base, patch) {
  const out = isPlainObject(base) ? { ...base } : {};
  if (!isPlainObject(patch)) return out;
  for (const key of Object.keys(patch)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const pv = patch[key];
    if (isPlainObject(pv)) out[key] = mergePlain(out[key], pv);
    else if (pv !== undefined) out[key] = pv;
  }
  return out;
}

function deepFreeze(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  for (const key of Object.keys(obj)) deepFreeze(obj[key]);
  return Object.freeze(obj);
}

/** 默认配置 + 用户覆盖（深合并，返回新对象；不改默认值） */
export function normalizeLive2DIdleOptions(userOptions) {
  const base = clonePlain(LIVE2D_IDLE_DEFAULTS);
  return isPlainObject(userOptions) ? mergePlain(base, userOptions) : base;
}

/** 合并两份**部分配置**（深合并，返回新对象；不套默认值）。适配器用它累积多次 load 的 idle 配置。 */
export function mergeLive2DIdleOptions(base, patch) {
  return mergePlain(clonePlain(isPlainObject(base) ? base : {}), patch);
}

// ────────────────────────────── 纯数学（导出便于无头断言） ──────────────────────────────

/** 官方 CubismMath.getEasingSine 同款（0.5 - 0.5cos(πx)，裁剪到 [0,1]） */
export function easeSine01(x) {
  if (!(x > 0)) return 0;
  if (x >= 1) return 1;
  return 0.5 - 0.5 * Math.cos(x * Math.PI);
}

/**
 * **非对称呼吸波**：phase ∈ [0,1) 一个周期，0=呼尽，1=吸满。
 * `inhaleFraction`（默认 0.42）是吸气占周期比例：吸气 0→f 用 easeSine 升到 1，
 * 呼气 f→1 用 easeSine 降到 0。所以吸气比呼气短，峰值固定在 phase = f，值域 [0,1]。
 * 非法输入不抛错：NaN phase → 0；inhaleFraction 钳到 [0.05, 0.95]。
 */
export function asymmetricBreathWave(phase, inhaleFraction = 0.42) {
  if (typeof phase !== 'number' || !Number.isFinite(phase)) return 0;
  let p = phase - Math.floor(phase);
  if (!(p >= 0)) p = 0;
  let f = numOr(inhaleFraction, 0.42);
  if (f < 0.05) f = 0.05;
  else if (f > 0.95) f = 0.95;
  if (p < f) return easeSine01(p / f);
  return 1 - easeSine01((p - f) / (1 - f));
}

/**
 * **双频重心波**：`(sin(2π·hz·t) + w·sin(2π·driftHz·t + driftPhase)) / (1+w)`。
 * 两个频率不成整数比时永不严格周期（默认 0.1Hz 与 0.037Hz），值域 [-1,1]。
 * w=0 时退化为单频正弦（用于 A/B 断言）。
 */
export function dualFreqSway(time, hz, driftHz, driftWeight = 0.3, driftPhase = 0) {
  const t = numOr(time, 0);
  const a = Math.sin(TAU * numOr(hz, 0.1) * t);
  const w = clamped(driftWeight, 0.3, 0, 1);
  if (w === 0) return a;
  const b = Math.sin(TAU * numOr(driftHz, 0.037) * t + numOr(driftPhase, 0));
  const inv = 1 / (1 + w);
  return (a + w * b) * inv;
}

export function normalizeLive2DParamId(id) {
  if (typeof id !== 'string') return '';
  let s = id.trim().toLowerCase();
  if (s.startsWith('parameter')) s = s.slice(9);
  else if (s.startsWith('param')) s = s.slice(5);
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c >= 48 && c <= 57) || (c >= 97 && c <= 122)) out += s[i];
  }
  return out;
}

/** 有界 Levenshtein（只关心 ≤max 的距离；冷路径，允许分配） */
function editDistanceAtMost(a, b, max) {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > max) return max + 1;
  if (a === b) return 0;
  let prev = new Array(lb + 1);
  let cur = new Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    cur[0] = i;
    let rowMin = cur[0];
    for (let j = 1; j <= lb; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      let v = prev[j - 1] + cost;
      const del = prev[j] + 1;
      const ins = cur[j - 1] + 1;
      if (del < v) v = del;
      if (ins < v) v = ins;
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }
  return prev[lb] <= max ? prev[lb] : max + 1;
}

/**
 * 语义参数解析（冷路径，纯函数，不抛错）。
 *
 * @param {string[]|ArrayLike<string>} parameterIds 模型参数 ID 列表（Core 的 `parameters.ids`）
 * @returns {{
 *   roles: Record<string, string|null>, methods: Record<string, 'exact'|'normalized'|'fuzzy'|null>,
 *   missing: string[], missingCount: number, resolvedCount: number, totalRoles: number,
 *   byGroup: Record<string, {resolved:number,total:number,missing:string[]}>,
 *   matchCounts: {exact:number,normalized:number,fuzzy:number},
 *   aliasMatches: string[], fuzzyMatches: string[],
 * }}
 */
export function resolveLive2DIdleParams(parameterIds) {
  const ids = [];
  if (parameterIds && typeof parameterIds.length === 'number') {
    for (let i = 0; i < parameterIds.length; i++) {
      const raw = parameterIds[i];
      ids.push(typeof raw === 'string' ? raw : '');
    }
  }
  const n = ids.length;
  const norm = new Array(n);
  for (let i = 0; i < n; i++) norm[i] = normalizeLive2DParamId(ids[i]);
  const roles = {};
  const methods = {};
  for (let i = 0; i < ROLE_SPECS.length; i++) {
    roles[ROLE_SPECS[i].role] = null;
    methods[ROLE_SPECS[i].role] = null;
  }
  const claimed = new Array(n).fill(false);
  const claim = (spec, index, method) => {
    roles[spec.role] = ids[index];
    methods[spec.role] = method;
    claimed[index] = true;
  };

  // 第 1 轮：原始 ID 精确匹配（区分大小写）
  for (const spec of ROLE_SPECS) {
    if (roles[spec.role] !== null) continue;
    for (const alias of spec.aliases) {
      for (let i = 0; i < n; i++) {
        if (!claimed[i] && ids[i] === alias) { claim(spec, i, 'exact'); break; }
      }
      if (roles[spec.role] !== null) break;
    }
  }
  // 第 2 轮：归一化精确匹配（PARAM_CHEEK / param_angle_x / ParamEyeL_Open …）
  for (const spec of ROLE_SPECS) {
    if (roles[spec.role] !== null) continue;
    for (const alias of spec.aliases) {
      const an = normalizeLive2DParamId(alias);
      if (!an) continue;
      for (let i = 0; i < n; i++) {
        if (!claimed[i] && norm[i] === an) { claim(spec, i, 'normalized'); break; }
      }
      if (roles[spec.role] !== null) break;
    }
  }
  // 第 3 轮：有界模糊匹配（只在未认领 ID 上做，避免把 ParamAngleY 模糊成 ParamAngleX）
  for (const spec of ROLE_SPECS) {
    if (roles[spec.role] !== null) continue;
    let bestIndex = -1;
    let bestDist = 2;
    for (const alias of spec.aliases) {
      const an = normalizeLive2DParamId(alias);
      if (an.length < 5) continue;
      for (let i = 0; i < n; i++) {
        if (claimed[i] || !norm[i]) continue;
        const d = editDistanceAtMost(norm[i], an, 1);
        if (d <= 1 && d < bestDist) { bestIndex = i; bestDist = d; }
      }
    }
    if (bestIndex >= 0) claim(spec, bestIndex, 'fuzzy');
  }

  const missing = [];
  let resolvedCount = 0;
  const matchCounts = { exact: 0, normalized: 0, fuzzy: 0 };
  const aliasMatches = [];
  const fuzzyMatches = [];
  for (const spec of ROLE_SPECS) {
    const m = methods[spec.role];
    if (m === null) { missing.push(spec.role); continue; }
    resolvedCount++;
    matchCounts[m]++;
    if (m === 'normalized') aliasMatches.push(spec.role);
    else if (m === 'fuzzy') { aliasMatches.push(spec.role); fuzzyMatches.push(spec.role); }
  }
  const byGroup = {};
  for (const group of Object.keys(LIVE2D_IDLE_ROLE_GROUPS)) {
    const list = LIVE2D_IDLE_ROLE_GROUPS[group];
    const groupMissing = [];
    let groupResolved = 0;
    for (const role of list) {
      if (roles[role] === null) groupMissing.push(role);
      else groupResolved++;
    }
    byGroup[group] = { resolved: groupResolved, total: list.length, missing: groupMissing };
  }
  return {
    roles,
    methods,
    missing,
    missingCount: missing.length,
    resolvedCount,
    totalRoles: ROLE_SPECS.length,
    byGroup,
    matchCounts,
    aliasMatches,
    fuzzyMatches,
  };
}

// ────────────────────────────── 运行时参数（构造时一次性整理成标量） ──────────────────────────────

function buildRuntimeParams(cfg) {
  const breath = sectionOf(cfg, 'breath');
  const sway = sectionOf(cfg, 'sway');
  const target = sectionOf(cfg, 'headTarget');
  const tilt = sectionOf(cfg, 'tilt');
  const look = sectionOf(cfg, 'look');
  const blink = sectionOf(cfg, 'blink');
  const mood = sectionOf(cfg, 'mood');
  const speaking = sectionOf(cfg, 'speaking');
  const safety = sectionOf(cfg, 'safety');

  let targetMin = positiveOr(target.minIntervalSec, 4);
  let targetMax = positiveOr(target.maxIntervalSec, 10);
  if (targetMax < targetMin) { const tmp = targetMin; targetMin = targetMax; targetMax = tmp; }
  let tiltMin = positiveOr(tilt.minPeriodSec, 7);
  let tiltMax = positiveOr(tilt.maxPeriodSec, 15);
  if (tiltMax < tiltMin) { const tmp = tiltMin; tiltMin = tiltMax; tiltMax = tmp; }

  const targetYaw = clamped(target.yawDeg, 3, 0, 45);
  const targetPitch = clamped(target.pitchDeg, 2.2, 0, 45);
  const targetMinAmp = Math.max(0, Math.min(clamped(target.minAmpDeg, 1, 0, 45), targetYaw, targetPitch));
  const tiltRoll = clamped(tilt.rollDeg, 5.5, 0, 45);
  const tiltMinAmp = Math.max(0, Math.min(clamped(tilt.minAmpDeg, 3, 0, 45), tiltRoll));

  return {
    gainTau: positiveOr(cfg.gainTauSec, 0.22),
    yieldTau: positiveOr(cfg.yieldTauSec, 0.18),
    moodTau: positiveOr(cfg.moodTauSec, 0.9),
    speakingTau: positiveOr(cfg.speakingTauSec, 0.25),

    breathHz: positiveOr(breath.hz, 0.25),
    inhaleFraction: clamped(breath.inhaleFraction, 0.42, 0.05, 0.95),
    breathAmp: clamped(breath.amplitude, 0.55, 0, 2),
    breathBodyLiftDeg: clamped(breath.bodyLiftDeg, 0.35, 0, 5),
    chestFrac: clamped(breath.chestFrac, 0.28, 0, 1),
    shoulderFrac: clamped(breath.shoulderFrac, 0.12, 0, 1),

    swayHz: positiveOr(sway.hz, 0.1),
    driftHz: positiveOr(sway.driftHz, 0.037),
    driftWeight: clamped(sway.driftWeight, 0.3, 0, 1),
    driftPhase: numOr(sway.driftPhase, 1.7),
    bodyX: clamped(sway.bodyAngleX, 1.3, 0, 30),
    bodyZ: clamped(sway.bodyAngleZ, 0.5, 0, 30),
    bodyZOffsetSec: numOr(sway.bodyZOffsetSec, 1.1),
    headCounterRatio: clamped(sway.headCounterRatio, 0.45, 0, 2),
    hairLagSec: clamped(sway.hairLagSec, 0.28, 0, 2),
    hairFront: clamped(sway.hairFront, 0.12, 0, 1),
    hairBack: clamped(sway.hairBack, 0.10, 0, 1),
    hairSide: clamped(sway.hairSide, 0.08, 0, 1),
    hairAhoge: clamped(sway.hairAhoge, 0.14, 0, 1),

    targetEnabled: target.enabled !== false,
    targetMinInterval: targetMin,
    targetMaxInterval: targetMax,
    targetMinAmp,
    targetYaw,
    targetPitch,
    targetIn: positiveOr(target.inSec, 0.55),
    targetHold: Math.max(0, numOr(target.holdSec, 1.0)),
    targetOut: positiveOr(target.outSec, 0.75),
    staggerSec: clamped(target.staggerSec, 1.0, 0, 5),

    tiltEnabled: tilt.enabled !== false,
    tiltMinPeriod: tiltMin,
    tiltMaxPeriod: tiltMax,
    tiltRoll,
    tiltMinAmp,
    tiltIn: positiveOr(tilt.inSec, 0.7),
    tiltHold: Math.max(0, numOr(tilt.holdSec, 1.2)),
    tiltOut: positiveOr(tilt.outSec, 0.9),

    lookEnabled: look.enabled !== false,
    lookYawDeg: clamped(look.yawDeg, 3.5, 0, 20),
    lookPitchDeg: clamped(look.pitchDeg, 2.8, 0, 20),
    lookBodyRatio: clamped(look.bodyRatio, 0.35, 0, 2),
    lookEyeBallGain: clamped(look.eyeBallGain, 0.55, 0, 1),
    lookAttackSec: positiveOr(look.attackSec, 0.22),
    lookReleaseSec: positiveOr(look.releaseSec, 0.9),

    blinkEnabled: blink.enabled !== false,
    blinkMinPeriod: positiveOr(blink.minPeriodSec, 2.4),
    blinkMaxPeriod: Math.max(positiveOr(blink.minPeriodSec, 2.4), positiveOr(blink.maxPeriodSec, 5.8)),
    blinkCloseSec: positiveOr(blink.closeSec, 0.085),
    blinkHoldSec: Math.max(0, numOr(blink.holdSec, 0.045)),
    blinkOpenSec: positiveOr(blink.openSec, 0.12),
    blinkDoubleChance: clamped(blink.doubleChance, 0.15, 0, 1),
    blinkDoubleGapSec: Math.max(0, numOr(blink.doubleGapSec, 0.16)),
    blinkMinOpen: clamped(blink.minOpen, 0.04, 0, 1),
    blinkRespect: blink.respectEyeBlink !== false,
    blinkExternalHold: positiveOr(blink.externalBlinkHoldSec, 8),
    blinkExternalThreshold: clamped(blink.externalBlinkThreshold, 0.98, 0, 1),

    moodEnabled: mood.enabled !== false,
    speakingEnabled: speaking.enabled !== false,
    speakingNodDeg: clamped(speaking.nodDeg, 0.85, 0, 6),
    speakingHz: positiveOr(speaking.nodHz, 2.1),
    speakingPhase: numOr(speaking.nodPhase, 0.7),

    maxHeadDeg: clamped(safety.maxHeadDeg, 10, 0, 45),
    maxBodyDeg: clamped(safety.maxBodyDeg, 6, 0, 45),
    maxHairFrac: clamped(safety.maxHairFrac, 0.5, 0, 2),
    maxEyeBall: clamped(safety.maxEyeBall, 1, 0, 1),
  };
}

function createStats() {
  return {
    updates: 0,
    appliedFrames: 0,
    writes: 0,
    targetCount: 0,
    tiltCount: 0,
    blinkEpisodes: 0,
    blinkCount: 0,
    doubleBlinkCount: 0,
    externalBlinkHolds: 0,
    targetYawMin: 0,
    targetYawMax: 0,
    targetPitchMin: 0,
    targetPitchMax: 0,
    tiltAbsMin: 0,
    tiltAbsMax: 0,
    targetIntervalMin: 0,
    targetIntervalMax: 0,
    tiltIntervalMin: 0,
    tiltIntervalMax: 0,
    blinkIntervalMin: 0,
    blinkIntervalMax: 0,
    lastTargetAt: -1,
    lastTiltAt: -1,
    lastBlinkAt: -1,
  };
}

function createOut() {
  return {
    angleX: 0,
    angleY: 0,
    angleZ: 0,
    bodyAngleX: 0,
    bodyAngleY: 0,
    bodyAngleZ: 0,
    breath: 0,
    chest: 0,
    shoulder: 0,
    eyeOpen: 1,
    eyeBallX: 0,
    eyeBallY: 0,
    hairFront: 0,
    hairBack: 0,
    hairSide: 0,
    hairAhoge: 0,
    gain: 0,
  };
}

function numberAt(arr, index, fallback) {
  if (!arr || index < 0 || index >= arr.length) return fallback;
  const v = arr[index];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

// ────────────────────────────── 主类 ──────────────────────────────

/**
 * 程序化待机状态机。
 *
 * 热路径：`update(dt, ctx)` → `apply(values)`；两步都零分配。`ctx` 是任意带字段的对象，可复用：
 * `{ mood?: string, speaking?: boolean, eyeBlink?: number, motionWeight?: number }`。
 * `eyeBlink` 传总线的睁眼程度（1=睁，默认 1）；`motionWeight` 传显式动作权重（0..1）。
 */
export class Live2DIdle {
  /**
   * @param {{ids?:ArrayLike<string>, mins?:ArrayLike<number>, maxs?:ArrayLike<number>,
   *   defaults?:ArrayLike<number>, skipIndices?:Iterable<number>|null, options?:object}} input
   *   `skipIndices` 是可选参数下标黑名单：命中的参数只解析、不写（通用逃生口；当前
   *   Live2DAdapter 不用它——适配器把待机放在物理之后写，见 docs/LIVE2D_RUNTIME.md §9.4）。
   */
  constructor({ ids = [], mins = [], maxs = [], defaults = [], skipIndices = null, options = {} } = {}) {
    const cfg = normalizeLive2DIdleOptions(options);
    this.config = cfg;
    this.version = LIVE2D_IDLE_VERSION;
    this._p = buildRuntimeParams(cfg);

    const info = resolveLive2DIdleParams(ids);
    this.paramInfo = info;
    this.roles = info.roles;
    this.missing = info.missing;
    this.resolvedCount = info.resolvedCount;
    this.totalRoles = info.totalRoles;

    // 情绪系数表（0..6：head, sway, breathRate, targetIntervalScale, blinkRate, lookGain, speakingGain）
    const moodCfg = sectionOf(cfg, 'mood');
    const factorTable = isPlainObject(moodCfg.factors) ? moodCfg.factors : {};
    this._moodMap = Object.create(null);
    this._moodFactors = [];
    for (let m = 0; m < LIVE2D_IDLE_MOODS.length; m++) {
      const name = LIVE2D_IDLE_MOODS[m];
      this._moodMap[name] = m;
      const row = isPlainObject(factorTable[name]) ? factorTable[name] : {};
      this._moodFactors.push([
        clamped(row.headGain, 1, 0.5, 1.6),
        clamped(row.swayGain, 1, 0.6, 1.5),
        clamped(row.breathRate, 1, 0.5, 1.5),
        clamped(row.targetIntervalScale, 1, 0.5, 2),
        clamped(row.blinkRate, 1, 0.5, 1.5),
        clamped(row.lookGain, 1, 0.5, 1.5),
        clamped(row.speakingGain, 1, 0.5, 1.5),
      ]);
    }

    // 写入槽：只为「模型里存在 + 可写」的角色建槽
    const skipSet = new Set();
    if (skipIndices) {
      if (typeof skipIndices[Symbol.iterator] === 'function') {
        for (const idx of skipIndices) skipSet.add(idx);
      }
    }
    const indexById = new Map();
    for (let i = 0; i < ids.length; i++) indexById.set(ids[i], i);
    const slots = [];
    for (const spec of ROLE_SPECS) {
      if (spec.kind === K_SKIP) continue;
      const id = info.roles[spec.role];
      if (!id) continue;
      const idx = indexById.get(id);
      if (idx === undefined) continue;
      if (skipSet.has(idx)) continue;
      const mn = numberAt(mins, idx, spec.kind === K_ABS || spec.kind === K_NORM ? -1 : 0);
      const mx = numberAt(maxs, idx, spec.kind === K_ABS || spec.kind === K_NORM ? 1 : 1);
      if (!(mx > mn)) continue;
      const df = numberAt(defaults, idx, mn);
      slots.push({
        role: spec.role,
        key: spec.role,
        kind: spec.kind,
        idx,
        min: mn,
        max: mx,
        def: df,
        half: (mx - mn) * 0.5,
      });
    }
    this._slots = slots;
    this.writableCount = slots.length;
    /** 上一帧 apply 写的「基准值」：供下一帧 revert() 还原，避免非总线参数逐帧累加 */
    this._savedBase = new Float64Array(slots.length);
    this._savedDirty = false;

    this.enabled = cfg.enabled !== false;
    this.blend = clamp01(cfg.blend === undefined ? 1 : cfg.blend);
    this.seed = (numOr(cfg.seed, 0x2f6e2b1) >>> 0) || 0x9e3779b9;
    this.gain = 0;

    this._stats = createStats();
    this.out = createOut();
    this._resetState();
  }

  // ── 状态初始化/重置（冷路径） ──

  _resetState() {
    const P = this._p;
    this._rngState = this.seed >>> 0 || 0x9e3779b9;
    this._time = 0;
    this._gain = 0;
    this._yieldGain = 1;
    this._breathPhase = 0;
    this._headGain = 1;
    this._swayGain = 1;
    this._breathRate = 1;
    this._targetIntervalScale = 1;
    this._blinkRate = 1;
    this._lookGain = 1;
    this._speakingGainMood = 1;
    this._speakingGain = 0;
    this._pointerTargetX = 0;
    this._pointerTargetY = 0;
    this._pointerActive = false;
    this._pointerX = 0;
    this._pointerY = 0;
    this._targetActive = false;
    this._targetT = 0;
    this._targetYaw = 0;
    this._targetPitch = 0;
    this._tiltActive = false;
    this._tiltT = 0;
    this._tiltAmt = 0;
    this._blinkState = 0;
    this._blinkT = 0;
    this._blinkOpen = 1;
    this._blinkIsDouble = false;
    this._externalBlinkUntil = -1e9;
    this._externalLastAt = -1e9;
    this._nextTargetAt = P.targetMinInterval * (0.4 + 0.3 * this._rand());
    this._nextTiltAt = P.tiltMinPeriod * (0.4 + 0.3 * this._rand());
    this._blinkNextAt = P.blinkMinPeriod * (0.4 + 0.5 * this._rand());
    this.gain = 0;

    const st = this._stats;
    st.updates = 0;
    st.appliedFrames = 0;
    st.writes = 0;
    st.targetCount = 0;
    st.tiltCount = 0;
    st.blinkEpisodes = 0;
    st.blinkCount = 0;
    st.doubleBlinkCount = 0;
    st.externalBlinkHolds = 0;
    st.targetYawMin = 0;
    st.targetYawMax = 0;
    st.targetPitchMin = 0;
    st.targetPitchMax = 0;
    st.tiltAbsMin = 0;
    st.tiltAbsMax = 0;
    st.targetIntervalMin = 0;
    st.targetIntervalMax = 0;
    st.tiltIntervalMin = 0;
    st.tiltIntervalMax = 0;
    st.blinkIntervalMin = 0;
    st.blinkIntervalMax = 0;
    st.lastTargetAt = -1;
    st.lastTiltAt = -1;
    st.lastBlinkAt = -1;
    this._savedDirty = false;

    this._zeroOut();
  }

  _zeroOut() {
    const o = this.out;
    o.angleX = 0; o.angleY = 0; o.angleZ = 0;
    o.bodyAngleX = 0; o.bodyAngleY = 0; o.bodyAngleZ = 0;
    o.breath = 0; o.chest = 0; o.shoulder = 0;
    o.eyeOpen = 1; o.eyeBallX = 0; o.eyeBallY = 0;
    o.hairFront = 0; o.hairBack = 0; o.hairSide = 0; o.hairAhoge = 0;
    o.gain = this.gain;
  }

  // ── 确定性 RNG（mulberry32，不分配） ──

  _rand() {
    let t = (this._rngState = (this._rngState + 0x6d2b79f5) | 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  // ── 公共 API（冷/热都可调） ──

  get engaged() {
    return this.writableCount > 0 && (this.enabled || this._gain > 0);
  }

  get active() {
    return this.writableCount > 0 && this.gain > 1e-4;
  }

  setEnabled(enabled) {
    this.enabled = enabled !== false;
    return this.enabled;
  }

  setBlend(blend) {
    const v = Number(blend);
    this.blend = Number.isFinite(v) ? clamp01(v) : this.blend;
    return this.blend;
  }

  /** 指针/触摸目标（归一化 -1..1；x 向右为正，y 向下为正）。传 null/NaN 等同松手回中。 */
  setPointer(x, y) {
    if (x === null || x === undefined) { this.clearPointer(); return false; }
    const nx = Number(x);
    if (!Number.isFinite(nx)) { this.clearPointer(); return false; }
    const rawY = (y === null || y === undefined) ? 0 : Number(y);
    const ny = Number.isFinite(rawY) ? rawY : 0;
    this._pointerTargetX = clamp(nx, -1, 1);
    this._pointerTargetY = clamp(ny, -1, 1);
    this._pointerActive = true;
    return true;
  }

  clearPointer() {
    this._pointerActive = false;
    this._pointerTargetX = 0;
    this._pointerTargetY = 0;
    return this;
  }

  /**
   * 撤销上一帧 apply 写进 `values` 的偏移（**每帧在参数基准写入之前调用**）。
   *
   * 为什么需要：`apply()` 是「在当前参数值上加偏移」，但适配器每帧只重写 paramMap 里的参数；
   * ParamAngleZ / ParamBodyAngleY/Z / ParamChest / 无物理的头发等不在 paramMap 里的参数
   * 如果不还原，偏移会逐帧累加直到撞到 min/max。这里保存的是「apply 之前的基准值」，
   * 还原后基准映射/motion3 曲线/输入覆盖/物理照常在这个干净基准上工作；适配器把 apply 放在
   * 物理之后（下一帧先 revert 再跑基准/物理），所以物理状态也不会看到待机偏移。
   *
   * 热路径零分配：只遍历预分配槽。
   * @param {Float32Array|Float64Array|number[]} values
   * @returns {number} 还原的参数个数（没有上一帧写入时返回 0）
   */
  revert(values) {
    if (!values || !this._savedDirty) return 0;
    const slots = this._slots;
    let restored = 0;
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      const base = this._savedBase[i];
      if (!Number.isFinite(base)) continue;
      if (values[s.idx] !== base) { values[s.idx] = base; restored++; }
    }
    this._savedDirty = false;
    return restored;
  }

  /** 重置回起始状态（同 seed 下与新建实例逐帧一致）；冷路径 */
  reset() {
    const st = this._stats;
    const out = this.out;
    // 复用对象，不换引用（外部持有引用也不会失效）
    this._stats = st;
    this.out = out;
    this._resetState();
    return this;
  }

  /**
   * 解析结果（冷路径，返回新对象）。
   * @returns {object}
   */
  getParamInfo() {
    const info = this.paramInfo;
    const byGroup = {};
    for (const group of Object.keys(info.byGroup)) {
      const g = info.byGroup[group];
      byGroup[group] = { resolved: g.resolved, total: g.total, missing: g.missing.slice() };
    }
    return {
      version: this.version,
      roles: { ...info.roles },
      methods: { ...info.methods },
      missing: info.missing.slice(),
      missingCount: info.missingCount,
      resolvedCount: info.resolvedCount,
      totalRoles: info.totalRoles,
      byGroup,
      matchCounts: { ...info.matchCounts },
      aliasMatches: info.aliasMatches.slice(),
      fuzzyMatches: info.fuzzyMatches.slice(),
      writableCount: this.writableCount,
    };
  }

  /** 状态 + 统计 + 当前输出（冷路径，返回新对象；HUD/测试/排障用） */
  getInfo() {
    const P = this._p;
    const st = this._stats;
    const byGroup = {};
    for (const group of Object.keys(this.paramInfo.byGroup)) {
      const g = this.paramInfo.byGroup[group];
      byGroup[group] = { resolved: g.resolved, total: g.total, missing: g.missing.slice() };
    }
    return {
      version: this.version,
      enabled: this.enabled,
      blend: this.blend,
      gain: this.gain,
      active: this.gain > 1e-4,
      time: this._time,
      seed: this.seed,
      resolved: { ...this.paramInfo.roles },
      methods: { ...this.paramInfo.methods },
      missing: this.paramInfo.missing.slice(),
      resolvedCount: this.resolvedCount,
      missingCount: this.paramInfo.missingCount,
      totalRoles: this.totalRoles,
      writableCount: this.writableCount,
      byGroup,
      stats: { ...st },
      out: { ...this.out },
      state: {
        breathPhase: this._breathPhase,
        targetActive: this._targetActive,
        tiltActive: this._tiltActive,
        blinkState: this._blinkState,
        blinkOpen: this._blinkOpen,
        pointerX: this._pointerX,
        pointerY: this._pointerY,
        pointerActive: this._pointerActive,
        headGain: this._headGain,
        swayGain: this._swayGain,
        breathRate: this._breathRate,
        targetIntervalScale: this._targetIntervalScale,
        blinkRate: this._blinkRate,
        lookGain: this._lookGain,
        speakingGain: this._speakingGain,
        speakingGainMood: this._speakingGainMood,
        externalBlinkUntil: this._externalBlinkUntil,
        nextTargetAt: this._nextTargetAt,
        nextTiltAt: this._nextTiltAt,
        nextBlinkAt: this._blinkNextAt,
      },
      limits: {
        maxHeadDeg: P.maxHeadDeg,
        maxBodyDeg: P.maxBodyDeg,
        maxHairFrac: P.maxHairFrac,
        maxEyeBall: P.maxEyeBall,
      },
    };
  }

  /**
   * 推进一帧（热路径，零分配）。
   * @param {number} dt 秒
   * @param {{mood?:string, speaking?:boolean, eyeBlink?:number, motionWeight?:number}} [ctx]
   */
  update(dt, ctx) {
    const P = this._p;
    const out = this.out;
    const st = this._stats;
    const step = (typeof dt === 'number' && Number.isFinite(dt) && dt > 0) ? dt : 0;

    let moodName = 'neutral';
    let speaking = false;
    let eyeBus = 1;
    let motionWeight = 0;
    if (ctx) {
      if (typeof ctx.mood === 'string') moodName = ctx.mood;
      if (ctx.speaking === true) speaking = true;
      if (typeof ctx.eyeBlink === 'number' && Number.isFinite(ctx.eyeBlink)) eyeBus = ctx.eyeBlink;
      if (typeof ctx.motionWeight === 'number' && Number.isFinite(ctx.motionWeight)) {
        motionWeight = ctx.motionWeight < 0 ? 0 : ctx.motionWeight > 1 ? 1 : ctx.motionWeight;
      }
    }

    // ① 使能/blend 与「显式动作让位」两个平滑增益
    const gainTarget = this.enabled ? this.blend : 0;
    const kGain = step > 0 ? 1 - Math.exp(-step / P.gainTau) : 0;
    this._gain += (gainTarget - this._gain) * kGain;
    if (Math.abs(gainTarget - this._gain) < 1e-5) this._gain = gainTarget;
    const yieldTarget = 1 - motionWeight;
    const kYield = step > 0 ? 1 - Math.exp(-step / P.yieldTau) : 0;
    this._yieldGain += (yieldTarget - this._yieldGain) * kYield;
    if (Math.abs(yieldTarget - this._yieldGain) < 1e-5) this._yieldGain = yieldTarget;
    this.gain = this._gain * this._yieldGain;

    if (!this.enabled && this._gain <= 1e-6) {
      st.updates++;
      this._zeroOut();
      return;
    }
    st.updates++;
    this._time += step;
    const time = this._time;

    // ② 心情系数平滑（mood.enabled=false 时永远用 neutral 行）
    const moodIdx = P.moodEnabled ? this._moodMap[moodName] : 0;
    const row = this._moodFactors[moodIdx === undefined ? 0 : moodIdx];
    const kMood = step > 0 ? 1 - Math.exp(-step / P.moodTau) : 0;
    this._headGain += (row[0] - this._headGain) * kMood;
    this._swayGain += (row[1] - this._swayGain) * kMood;
    this._breathRate += (row[2] - this._breathRate) * kMood;
    this._targetIntervalScale += (row[3] - this._targetIntervalScale) * kMood;
    this._blinkRate += (row[4] - this._blinkRate) * kMood;
    this._lookGain += (row[5] - this._lookGain) * kMood;
    this._speakingGainMood += (row[6] - this._speakingGainMood) * kMood;

    // ③ 说话增益
    const speakTarget = (P.speakingEnabled && speaking) ? 1 : 0;
    const kSpeak = step > 0 ? 1 - Math.exp(-step / P.speakingTau) : 0;
    this._speakingGain += (speakTarget - this._speakingGain) * kSpeak;
    if (Math.abs(speakTarget - this._speakingGain) < 1e-5) this._speakingGain = speakTarget;

    // ④ 外部 eyeBlink 检测：宿主/Engine 已有自动眨眼时，本模块让出自己的眨眼节律
    if (P.blinkEnabled && P.blinkRespect && eyeBus < P.blinkExternalThreshold) {
      if (time - this._externalLastAt > 0.5) {
        st.externalBlinkHolds++;
        this._externalBlinkUntil = time + P.blinkExternalHold;
        this._blinkState = 0;
        this._blinkT = 0;
        this._blinkOpen = 1;
        this._blinkIsDouble = false;
        const period = P.blinkMinPeriod + this._rand() * (P.blinkMaxPeriod - P.blinkMinPeriod);
        this._blinkNextAt = this._externalBlinkUntil + period / (this._blinkRate > 0.1 ? this._blinkRate : 1);
      }
      this._externalLastAt = time;
    }
    const externalHold = time < this._externalBlinkUntil;

    // ⑤ 眨眼状态机（0 空闲 / 1 闭合 / 2 保持 / 3 睁开 / 4 双连眨间隔）
    let eyeOpen = 1;
    if (P.blinkEnabled && !externalHold) {
      if (this._blinkState === 0 && time >= this._blinkNextAt) {
        this._blinkState = 1;
        this._blinkT = 0;
        this._blinkIsDouble = false;
        st.blinkEpisodes++;
        st.blinkCount++;
        if (st.blinkEpisodes > 1 && st.lastBlinkAt >= 0) {
          const gap = time - st.lastBlinkAt;
          if (gap > 0) {
            if (st.blinkIntervalMin === 0 || gap < st.blinkIntervalMin) st.blinkIntervalMin = gap;
            if (gap > st.blinkIntervalMax) st.blinkIntervalMax = gap;
          }
        }
        st.lastBlinkAt = time;
      }
      if (this._blinkState !== 0) {
        this._blinkT += step;
        const t = this._blinkT;
        if (this._blinkState === 1) {
          const k = t / P.blinkCloseSec;
          this._blinkOpen = 1 - (1 - P.blinkMinOpen) * easeSine01(k);
          if (t >= P.blinkCloseSec) { this._blinkState = 2; this._blinkT = 0; }
        } else if (this._blinkState === 2) {
          this._blinkOpen = P.blinkMinOpen;
          if (t >= P.blinkHoldSec) { this._blinkState = 3; this._blinkT = 0; }
        } else if (this._blinkState === 3) {
          const k = t / P.blinkOpenSec;
          this._blinkOpen = P.blinkMinOpen + (1 - P.blinkMinOpen) * easeSine01(k);
          if (t >= P.blinkOpenSec) {
            if (!this._blinkIsDouble && this._rand() < P.blinkDoubleChance) {
              this._blinkIsDouble = true;
              st.doubleBlinkCount++;
              this._blinkState = 4;
              this._blinkT = 0;
              this._blinkOpen = 1;
            } else {
              this._blinkState = 0;
              this._blinkT = 0;
              this._blinkOpen = 1;
              const period = P.blinkMinPeriod + this._rand() * (P.blinkMaxPeriod - P.blinkMinPeriod);
              this._blinkNextAt = time + period / (this._blinkRate > 0.1 ? this._blinkRate : 1);
            }
          }
        } else {
          // 状态 4：双连眨的短暂间隔，随后再闭一次
          this._blinkOpen = 1;
          if (t >= P.blinkDoubleGapSec) {
            this._blinkState = 1;
            this._blinkT = 0;
            this._blinkIsDouble = true;
            st.blinkCount++;
          }
        }
        eyeOpen = this._blinkOpen;
      } else {
        this._blinkOpen = 1;
        eyeOpen = 1;
      }
    } else {
      if (!P.blinkEnabled) { this._blinkState = 0; this._blinkT = 0; }
      this._blinkOpen = 1;
      eyeOpen = 1;
    }

    // ⑥ 非对称呼吸
    this._breathPhase += step * P.breathHz * this._breathRate;
    if (this._breathPhase >= 1) this._breathPhase -= Math.floor(this._breathPhase);
    else if (this._breathPhase < 0) this._breathPhase = 0;
    const breathWave = asymmetricBreathWave(this._breathPhase, P.inhaleFraction);

    // ⑦ 双频重心 + 头部反向补偿 + 头发滞后
    const swayWave = dualFreqSway(time, P.swayHz, P.driftHz, P.driftWeight, P.driftPhase);
    const swayWaveZ = dualFreqSway(time + P.bodyZOffsetSec, P.swayHz, P.driftHz, P.driftWeight, P.driftPhase + 1.3);
    const swayBodyX = swayWave * P.bodyX * this._swayGain;
    const swayBodyZ = swayWaveZ * P.bodyZ * this._swayGain;
    const hairLag = P.hairLagSec;
    const hairWaveFront = dualFreqSway(time - hairLag, P.swayHz, P.driftHz, P.driftWeight, P.driftPhase + 0.4);
    const hairWaveBack = dualFreqSway(time - hairLag * 1.55, P.swayHz, P.driftHz, P.driftWeight, P.driftPhase + 0.9);
    const hairWaveSide = dualFreqSway(time - hairLag * 1.25, P.swayHz, P.driftHz, P.driftWeight, P.driftPhase - 0.5);
    const hairWaveAhoge = dualFreqSway(time - hairLag * 0.75, P.swayHz, P.driftHz, P.driftWeight, P.driftPhase + 1.4);
    const hairGain = this._swayGain;
    const maxHair = P.maxHairFrac;
    let hairFrontOut = -hairWaveFront * P.hairFront * hairGain;
    let hairBackOut = -hairWaveBack * P.hairBack * hairGain;
    let hairSideOut = -hairWaveSide * P.hairSide * hairGain;
    let hairAhogeOut = -hairWaveAhoge * P.hairAhoge * hairGain;
    if (hairFrontOut > maxHair) hairFrontOut = maxHair; else if (hairFrontOut < -maxHair) hairFrontOut = -maxHair;
    if (hairBackOut > maxHair) hairBackOut = maxHair; else if (hairBackOut < -maxHair) hairBackOut = -maxHair;
    if (hairSideOut > maxHair) hairSideOut = maxHair; else if (hairSideOut < -maxHair) hairSideOut = -maxHair;
    if (hairAhogeOut > maxHair) hairAhogeOut = maxHair; else if (hairAhogeOut < -maxHair) hairAhogeOut = -maxHair;

    // ⑧ 头部随机微目标（4~10s，扫视/点头 1~3°）
    let targetYawOut = 0;
    let targetPitchOut = 0;
    if (P.targetEnabled) {
      if (!this._targetActive && time >= this._nextTargetAt) {
        // 目标优先；歪头事件会自己避开目标事件
        if (P.tiltEnabled && this._tiltActive) {
          this._nextTargetAt = time + P.staggerSec * (0.5 + 0.5 * this._rand());
        } else {
          this._targetActive = true;
          this._targetT = 0;
          const yawMag = P.targetMinAmp + this._rand() * (P.targetYaw - P.targetMinAmp);
          const pitchMag = P.targetMinAmp + this._rand() * (P.targetPitch - P.targetMinAmp);
          const yawSign = this._rand() < 0.5 ? -1 : 1;
          const pitchSign = this._rand() < 0.5 ? -1 : 1;
          this._targetYaw = yawMag * yawSign;
          this._targetPitch = pitchMag * pitchSign;
          const interval = P.targetMinInterval + this._rand() * (P.targetMaxInterval - P.targetMinInterval);
          const total = P.targetIn + P.targetHold + P.targetOut;
          let nextGap = interval * this._targetIntervalScale;
          if (nextGap < total + 0.2) nextGap = total + 0.2;
          if (st.targetCount > 0) {
            const gap = time - st.lastTargetAt;
            if (gap > 0) {
              if (st.targetIntervalMin === 0 || gap < st.targetIntervalMin) st.targetIntervalMin = gap;
              if (gap > st.targetIntervalMax) st.targetIntervalMax = gap;
            }
          }
          st.targetCount++;
          st.lastTargetAt = time;
          if (st.targetYawMin === 0 || yawMag < st.targetYawMin) st.targetYawMin = yawMag;
          if (yawMag > st.targetYawMax) st.targetYawMax = yawMag;
          if (st.targetPitchMin === 0 || pitchMag < st.targetPitchMin) st.targetPitchMin = pitchMag;
          if (pitchMag > st.targetPitchMax) st.targetPitchMax = pitchMag;
          this._nextTargetAt = time + nextGap;
        }
      }
      if (this._targetActive) {
        this._targetT += step;
        const t = this._targetT;
        let env = 0;
        if (t < P.targetIn) env = easeSine01(t / P.targetIn);
        else if (t < P.targetIn + P.targetHold) env = 1;
        else env = 1 - easeSine01((t - P.targetIn - P.targetHold) / P.targetOut);
        if (t >= P.targetIn + P.targetHold + P.targetOut) {
          this._targetActive = false;
          env = 0;
        }
        targetYawOut = this._targetYaw * env * this._headGain;
        targetPitchOut = this._targetPitch * env * this._headGain;
      }
    }

    // ⑨ 偶尔歪头（7~15s 一次，与头部事件错开）
    let tiltOut = 0;
    if (P.tiltEnabled) {
      if (!this._tiltActive && time >= this._nextTiltAt) {
        let blocked = false;
        if (P.targetEnabled) {
          if (this._targetActive) blocked = true;
          else {
            const untilTarget = this._nextTargetAt - time;
            if (untilTarget >= 0 && untilTarget < P.staggerSec) blocked = true;
          }
        }
        if (blocked) {
          this._nextTiltAt = time + P.staggerSec * (0.5 + 0.5 * this._rand());
        } else {
          const mag = P.tiltMinAmp + this._rand() * (P.tiltRoll - P.tiltMinAmp);
          const sign = this._rand() < 0.5 ? -1 : 1;
          this._tiltAmt = mag * sign;
          this._tiltActive = true;
          this._tiltT = 0;
          const interval = P.tiltMinPeriod + this._rand() * (P.tiltMaxPeriod - P.tiltMinPeriod);
          const total = P.tiltIn + P.tiltHold + P.tiltOut;
          let nextGap = interval;
          if (nextGap < total + 0.2) nextGap = total + 0.2;
          if (st.tiltCount > 0) {
            const gap = time - st.lastTiltAt;
            if (gap > 0) {
              if (st.tiltIntervalMin === 0 || gap < st.tiltIntervalMin) st.tiltIntervalMin = gap;
              if (gap > st.tiltIntervalMax) st.tiltIntervalMax = gap;
            }
          }
          st.tiltCount++;
          st.lastTiltAt = time;
          if (st.tiltAbsMin === 0 || mag < st.tiltAbsMin) st.tiltAbsMin = mag;
          if (mag > st.tiltAbsMax) st.tiltAbsMax = mag;
          this._nextTiltAt = time + nextGap;
        }
      }
      if (this._tiltActive) {
        this._tiltT += step;
        const t = this._tiltT;
        let env = 0;
        if (t < P.tiltIn) env = easeSine01(t / P.tiltIn);
        else if (t < P.tiltIn + P.tiltHold) env = 1;
        else env = 1 - easeSine01((t - P.tiltIn - P.tiltHold) / P.tiltOut);
        if (t >= P.tiltIn + P.tiltHold + P.tiltOut) {
          this._tiltActive = false;
          env = 0;
        }
        tiltOut = this._tiltAmt * env * this._headGain;
      }
    }

    // ⑩ 视线跟随（指针平滑趋近、松手回中）
    let lookYawOut = 0;
    let lookPitchOut = 0;
    let lookBodyOut = 0;
    let eyeBallXOut = 0;
    let eyeBallYOut = 0;
    if (P.lookEnabled) {
      const tx = this._pointerActive ? this._pointerTargetX : 0;
      const ty = this._pointerActive ? this._pointerTargetY : 0;
      const moving = this._pointerActive && (tx !== 0 || ty !== 0);
      const tau = moving ? P.lookAttackSec : P.lookReleaseSec;
      const kLook = step > 0 ? 1 - Math.exp(-step / tau) : 0;
      this._pointerX += (tx - this._pointerX) * kLook;
      this._pointerY += (ty - this._pointerY) * kLook;
      const px = this._pointerX;
      const py = this._pointerY;
      lookYawOut = px * P.lookYawDeg * this._lookGain;
      lookPitchOut = -py * P.lookPitchDeg * this._lookGain;
      lookBodyOut = px * P.lookBodyRatio * P.lookYawDeg * this._lookGain;
      eyeBallXOut = px * P.lookEyeBallGain * this._lookGain;
      eyeBallYOut = -py * P.lookEyeBallGain * this._lookGain;
      if (eyeBallXOut > P.maxEyeBall) eyeBallXOut = P.maxEyeBall; else if (eyeBallXOut < -P.maxEyeBall) eyeBallXOut = -P.maxEyeBall;
      if (eyeBallYOut > P.maxEyeBall) eyeBallYOut = P.maxEyeBall; else if (eyeBallYOut < -P.maxEyeBall) eyeBallYOut = -P.maxEyeBall;
    }

    // ⑪ 说话轻点头（口型仍是 bus 驱动，这里不写 mouth 参数）
    let nodOut = 0;
    if (this._speakingGain > 1e-4) {
      const env = 0.6 * Math.sin(TAU * P.speakingHz * time)
        + 0.4 * Math.sin(TAU * P.speakingHz * 0.5 * time + P.speakingPhase);
      nodOut = this._speakingGain * this._speakingGainMood * P.speakingNodDeg * env;
    }

    // ⑫ 合成 + 安全阀
    const headCounter = -swayBodyX * P.headCounterRatio;
    const breathBodyY = (breathWave - 0.5) * 2 * P.breathBodyLiftDeg;
    let angleX = targetYawOut + headCounter + lookYawOut;
    let angleY = targetPitchOut + lookPitchOut + nodOut;
    let angleZ = tiltOut;
    let bodyX = swayBodyX + lookBodyOut;
    let bodyY = breathBodyY;
    let bodyZ = swayBodyZ;
    const maxH = P.maxHeadDeg;
    const maxB = P.maxBodyDeg;
    if (angleX > maxH) angleX = maxH; else if (angleX < -maxH) angleX = -maxH;
    if (angleY > maxH) angleY = maxH; else if (angleY < -maxH) angleY = -maxH;
    if (angleZ > maxH) angleZ = maxH; else if (angleZ < -maxH) angleZ = -maxH;
    if (bodyX > maxB) bodyX = maxB; else if (bodyX < -maxB) bodyX = -maxB;
    if (bodyY > maxB) bodyY = maxB; else if (bodyY < -maxB) bodyY = -maxB;
    if (bodyZ > maxB) bodyZ = maxB; else if (bodyZ < -maxB) bodyZ = -maxB;
    let chestOut = breathWave * P.chestFrac;
    let shoulderOut = breathWave * P.shoulderFrac;
    if (chestOut > maxHair) chestOut = maxHair;
    if (shoulderOut > maxHair) shoulderOut = maxHair;

    // ⑬ 写输出（复用对象，零分配）
    out.angleX = angleX;
    out.angleY = angleY;
    out.angleZ = angleZ;
    out.bodyAngleX = bodyX;
    out.bodyAngleY = bodyY;
    out.bodyAngleZ = bodyZ;
    out.breath = breathWave;
    out.chest = chestOut;
    out.shoulder = shoulderOut;
    out.eyeOpen = eyeOpen;
    out.eyeBallX = eyeBallXOut;
    out.eyeBallY = eyeBallYOut;
    out.hairFront = hairFrontOut;
    out.hairBack = hairBackOut;
    out.hairSide = hairSideOut;
    out.hairAhoge = hairAhogeOut;
    out.gain = this.gain;
  }

  /**
   * 把当前输出写进 Core 参数数组（热路径，零分配）。
   *
   * 写回顺序/语义（见文件头）：
   *   - K_ABS：`cur + out[key] * gain`（角度/身体，单位度）
   *   - K_NORM：`cur + out[key] * (max-min)/2 * gain`（眼球/头发/胸肩）
   *   - K_BREATH：`cur + (default + (max-default)*breathAmp*out.breath - cur) * gain`
   *   - K_EYE：`min` 合成（只闭不睁；外部 eyeBlink 更闭时不会被抬开）
   * 所有结果再 clamp 到参数自身 min/max；跳过非有限值。
   *
   * @param {Float32Array|Float64Array|number[]} values 模型参数值数组（原地写）
   * @returns {number} 实际改动的参数个数
   */
  apply(values) {
    if (!values) return 0;
    const gain = this.gain;
    if (!(gain > 1e-4)) return 0;
    const slots = this._slots;
    if (!slots || slots.length === 0) return 0;
    const out = this.out;
    const P = this._p;
    const st = this._stats;
    let wrote = 0;
    // 先保存本帧的基准值（apply 之前），下一帧 revert() 用
    const saved = this._savedBase;
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      const cur = values[s.idx];
      saved[i] = typeof cur === 'number' && Number.isFinite(cur) ? cur : NaN;
    }
    this._savedDirty = true;
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      const cur = values[s.idx];
      if (typeof cur !== 'number' || !Number.isFinite(cur)) continue;
      let nv;
      const kind = s.kind;
      if (kind === K_ABS) {
        nv = cur + out[s.key] * gain;
      } else if (kind === K_NORM) {
        nv = cur + out[s.key] * s.half * gain;
      } else if (kind === K_BREATH) {
        const target = s.def + (s.max - s.def) * P.breathAmp * out.breath;
        nv = cur + (target - cur) * gain;
      } else {
        const span = s.max - s.min;
        let curN = span > 0 ? (cur - s.min) / span : 1;
        if (curN < 0) curN = 0; else if (curN > 1) curN = 1;
        const targetN = out.eyeOpen < curN ? out.eyeOpen : curN;
        nv = cur + ((s.min + span * targetN) - cur) * gain;
      }
      if (!Number.isFinite(nv)) continue;
      if (nv < s.min) nv = s.min; else if (nv > s.max) nv = s.max;
      if (nv !== cur) {
        values[s.idx] = nv;
        wrote++;
      }
    }
    st.appliedFrames++;
    st.writes += wrote;
    return wrote;
  }
}
