/**
 * Live2DAdapter —— 官方 Cubism Core + `.moc3` 模型的后端（MVP）。
 *
 * 定位：这不是"自研 moc3 解析器"。`.moc3` 是专有二进制格式，解析必须依赖
 * Live2D 官方的 Cubism Core（.moc3 解码、参数求值、网格变形都在 Core 里完成）。
 * 按 `docs/CONTENT-POLICY.md` §3 的口径，引擎**不分发** Core：用户自行获取
 * 官方 `live2dcubismcore.min.js` 放到 `assets/live2d-core/`，我们只提供加载器、
 * 参数映射与渲染。
 *
 * 已验证的 API 来源（不是猜的）：
 *   - `C:\...\CubismSdkForWeb-5-r.5\Core\live2dcubismcore.d.ts`
 *   - `Framework\src\rendering\cubismrenderer_webgl.ts`（官方怎么消费 drawables）
 *
 * 本文件做四件事：
 *   1) 在 node / 浏览器里把 Core 装起来，并**等它真正 ready**；
 *   2) 每帧把参数总线（口型/眨眼/视线/情绪/时间）按参数名写进 model.parameters，
 *      再 `model.update()` 让 Core 重新算网格；
 *   3) 把 Core 算好的三角形网格用 Canvas2D 逐三角形仿射贴图画出来；
 *   4) 动作 / 物理 / 姿势：按 model3.json 自动加载 `Motions` / `Physics` / `Pose`，
 *      每帧顺序对齐 Cubism（参数 → motion → 输入覆盖(口型/眨眼/视线) → physics → pose → Core update）。
 *      解析器在 `src/anim/{motion3,physics3,pose3}.js`，本文件只做绑定与编排；
 *      三个子系统都遵守热路径零分配（见 `test/live2d-perf.mjs` 与 `test/motion.mjs`）。
 *
 * ── 隐蔽参数（hidden flag）：本后端**默认关闭** ──────────────────────────
 * 没有任何启用配置时：`load()` 抛一个带 `code = 'LIVE2D_NOT_ENABLED'` 的**可读**错误，
 * `getInfo().enabled === false`，不加载 Core、不读任何模型文件、不会崩。
 * 启用入口三个（优先级从高到低，见 `docs/LIVE2D_RUNTIME.md` §2「启用方式（隐蔽参数）」）：
 *   1) 构造 / load 参数：`new Live2DAdapter({ live2d: { enabled: true, corePath } })`
 *      或 `load({ live2d: { enabled: true, coreSource: { type: 'path' | 'text' | 'base64' } } })`
 *   2) 全局变量 `__ZIYAN_LIVE2D__` / 环境变量 `ZIYAN_LIVE2D`（JSON 字符串）
 *   3) 沙箱配置文件内容（JSON 字符串）：`new Live2DAdapter({ live2dConfig: '{"enabled":true,…}' })`
 * 为什么默认关闭：见 `docs/CONTENT-POLICY.md` §3 —— 引擎**不分发** Cubism Core，Core 由使用者
 * 自备并自行遵守许可。默认关闭意味着"未启用时引擎完全接触不到 Core"，没有"偷偷内置运行时"的路径。
 *
 * 关键经验（写这个文件时踩过的坑，别再踩）：
 *   - Core 的运行时初始化是**异步**的：`Live2DCubismCore` 命名空间 eval 完就存在，
 *     但 `Version.csmGetVersion()` 要等一个宏任务才不抛错。必须先轮询到 ready
 *     再去 `Moc.fromArrayBuffer`，否则报 "Cannot read properties of undefined"。
 *   - node 24 的 `globalThis.navigator` 只有 getter，`global.navigator = {...}` 会
 *     TypeError，必须走 `Object.defineProperty` 兜底。
 *   - ESM 里直接 `eval(code)` 不会把 `var Live2DCubismCore` 挂到 global（严格模式
 *     + 模块作用域），必须用**间接 eval** `(0, eval)(code)` 或 `vm.runInThisContext`。
 *   - Core 给的是 2D 网格（每 drawable 一条 `Float32Array`，x/y 交错），
 *     坐标单位是"模型单位"（Hiyori 约 1×1.4），不是像素；`canvasinfo` 才给出
 *     CanvasWidth/Height/Origin/PixelsPerUnit，换算再画。
 *   - `drawables.blendModes` 在 Cubism 5.3 的 Core 里是 `(alpha << 8) | color`，
 *     本 MVP 一律 source-over（TODO）。
 */

import { RendererAdapter, CAP } from '../core/adapter.js';
import { parseMotion3, easeSine, DEFAULT_FADE_SECONDS } from '../anim/motion3.js';
import { parsePhysics3 } from '../anim/physics3.js';
import { parsePose3 } from '../anim/pose3.js';
import {
  Live2DIdle,
  LIVE2D_IDLE_VERSION,
  mergeLive2DIdleOptions,
} from '../anim/live2d-idle.js';

/** 本后端能力位：有网格 + 支持贴图（贴图来自 model3.json 的 Textures） */
export const LIVE2D_CAPS = CAP.MESH | CAP.TEXTURE_SWAP;

/**
 * 默认 Core / 模型路径：按 `test/live2d.html` 的相对位置写。
 * node 无头测试会显式传绝对路径；浏览器页面也可用 `?core=...&model=...` 覆盖。
 */
export const DEFAULT_CORE_PATH = '../assets/live2d-core/live2dcubismcore.min.js';
export const DEFAULT_MODEL_PATH = '../assets/live2d-hiyori/Hiyori.model3.json';

/** Core ready 轮询超时。Core 是 asm.js/wasm 单文件，正常几十 ms 内就绪。 */
export const CORE_READY_TIMEOUT_MS = 5000;

// ───────────────────────── 隐蔽参数（hidden flag）常量 ─────────────────────────

/** 环境变量名（node）。值是 JSON，也接受 `1`/`true` 或一个 Core 路径。 */
export const LIVE2D_ENV_VAR = 'ZIYAN_LIVE2D';

/** 全局变量名（浏览器 / ArkTS `runJavaScript` 注入）。值是配置对象或 JSON 字符串。 */
export const LIVE2D_GLOBAL_KEY = '__ZIYAN_LIVE2D__';

/** 「未启用」错误码：外层（ArkTS / 页面）据此区分"没开开关"和"开了但加载失败"。 */
export const LIVE2D_NOT_ENABLED_CODE = 'LIVE2D_NOT_ENABLED';

/** 配置层优先级（高 → 低）。用于 enabled 决策与排错信息。 */
export const LIVE2D_CONFIG_SOURCES = ['load', 'options', 'global', 'env', 'config'];

/** 每一层配置里我们认的字段（其余字段（如 model3Path）不走这套开关，保持原有语义）。 */
const CONFIG_FIELD_KEYS = ['enabled', 'coreSource', 'corePath', 'paramMap'];

/** 配置文件内容（JSON 字符串）可能出现的键名。 */
const CONFIG_STRING_KEYS = ['live2dConfig', 'configJson', 'config'];

/**
 * 情绪 → 模型参数（**相对偏移**，不是绝对值）。
 *
 * 值域是 -1..1，最终写入 `default + value * (max - min) / 2`，所以换模型也成立：
 * 例如 Hiyori 的 `ParamMouthForm` 默认 1（自带微笑），`angry` 取 -0.9 会把它压到
 * 约 -0.35，而不是硬写一个不属于这个模型的绝对值。
 */
export const MOOD_TABLE = {
  neutral: { mouthForm: 0, eyeSmile: 0, cheek: 0 },
  happy: { mouthForm: 0.15, eyeSmile: 0.7, cheek: 0.7 },
  angry: { mouthForm: -0.9, eyeSmile: 0, cheek: 0.2 },
  sad: { mouthForm: -0.75, eyeSmile: 0, cheek: 0 },
};

/**
 * 默认参数映射。语义：
 *   from  —— 参数总线里的参数名（见 src/core/parameter-bus.js）
 *   to    —— moc3 里的 Parameter ID（按名字查，找不到就跳过并记入 missingParams）
 *   mode  —— unit: 0..1 映射到 [min,max]；signed: -1..1 映射到 default±span/2；
 *            breath: time 驱动的单频呼吸；mood: 查 MOOD_TABLE
 *   scale —— signed/breath 的幅度系数（默认 1）
 *   sign  —— 方向翻转（视线 Y 在总线里 +1=向下，而模型 Y 轴向上，所以取 -1）
 *   key   —— mood 取 MOOD_TABLE 里的哪个键
 */
export const DEFAULT_PARAM_MAP = [
  // 口型：model3.json 的 Groups.LipSync 会覆盖这一条（见 buildParamMap）
  { from: 'mouthOpen', to: 'ParamMouthOpenY', mode: 'unit' },
  // 眨眼：eyeBlink 语义是"睁眼程度"（1=睁），和 ParamEyeLOpen 完全一致，不要取反
  { from: 'eyeBlink', to: 'ParamEyeLOpen', mode: 'unit', max: 1 },
  { from: 'eyeBlink', to: 'ParamEyeROpen', mode: 'unit', max: 1 },
  // 视线：头部角度 + 眼球
  { from: 'lookX', to: 'ParamAngleX', mode: 'signed' },
  { from: 'lookY', to: 'ParamAngleY', mode: 'signed', sign: -1 },
  { from: 'lookX', to: 'ParamEyeBallX', mode: 'signed' },
  { from: 'lookY', to: 'ParamEyeBallY', mode: 'signed', sign: -1 },
  { from: 'lookX', to: 'ParamBodyAngleX', mode: 'signed', scale: 0.5 },
  // 时间：轻微呼吸（Hiyori 有 ParamBreath，别的模型没有就自动跳过）
  { from: 'time', to: 'ParamBreath', mode: 'breath', scale: 1, speed: 1.9 },
  // 情绪：嘴角 / 眯眼 / 腮红
  { from: 'mood', to: 'ParamMouthForm', mode: 'mood', key: 'mouthForm' },
  { from: 'mood', to: 'ParamEyeLSmile', mode: 'mood', key: 'eyeSmile' },
  { from: 'mood', to: 'ParamEyeRSmile', mode: 'mood', key: 'eyeSmile' },
  { from: 'mood', to: 'ParamCheek', mode: 'mood', key: 'cheek' },
];

const TAU = Math.PI * 2;

/**
 * 运行时判定必须在**模块加载时**确定一次：node 里给 Core 装 shim 之后
 * `window`/`document` 都会出现，那时再判断会把 node 误判成浏览器。
 */
const IS_BROWSER = typeof window !== 'undefined'
  && typeof document !== 'undefined'
  && typeof document.createElement === 'function';

// ────────────────────────────── 小工具 ──────────────────────────────

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function clamp01(v) {
  return clamp(v, 0, 1);
}

function finite(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function positive(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback;
}

function isBrowserRuntime() {
  return IS_BROWSER;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function dirnameOf(path) {
  const s = String(path ?? '');
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i >= 0 ? s.slice(0, i) : '.';
}

function lastSegment(path) {
  const s = String(path ?? '');
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i >= 0 ? s.slice(i + 1) : s;
}

function isAbsoluteLike(path) {
  const s = String(path ?? '');
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)          // http(s)/file/data URL
    || s.startsWith('/')
    || s.startsWith('\\')
    || /^[a-zA-Z]:[\\/]/.test(s);                          // Windows 盘符
}

/** 取自有属性（区分 `undefined` 与"没给"——默认关闭的判定全靠这个区分）。 */
function own(obj, key) {
  if (obj === null || typeof obj !== 'object') return undefined;
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

/** 宽松布尔：配置可能来自 JSON（真布尔）、环境变量（"1"/"true"）或卡片（0/1）。 */
function toBool(value) {
  if (typeof value === 'boolean') return value;
  if (value === 1) return true;
  if (value === 0) return false;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'on', 'enabled'].includes(s)) return true;
    if (['false', '0', 'no', 'off', 'disabled'].includes(s)) return false;
  }
  return undefined;
}

// ───────────────────────────── 性能层：常量与热路径纪律 ─────────────────────────────

/**
 * 默认性能配置。**默认值刻意保守**，保证与优化前的行为逐帧一致：
 *   - `idleFps: 0`           不降帧（浏览器页面 / 手机端用 `configurePerf` 打开）
 *   - `dprMax: 2`            `dpr = min(devicePixelRatio, 2)`，高分屏不再盲目 ×3
 *   - `skipUnchanged: false`  不跳帧（打开后「参数没变 + 姿态静止 + 没有时间驱动动画」才跳过整帧）
 *   - `cull: true`            视口剔除（模型整体在视口内时一个 drawable 都不会被剔除）
 *   - `profile: true`         采样各阶段 CPU 耗时（环形缓冲，热路径只写数字）
 *
 * 热路径纪律（改这个文件前先读 docs/PERF_KIRIN.md §4）：
 *   `update()` / `_applyParameters()` / `_planFrame()` / `render()` / `_drawDrawable()` /
 *   `_drawTriangle()` / `submitMesh()` / `_buildMaskList()` 里**不允许** new 数组/对象、
 *   不允许 `Object.keys()`、`.map/.filter/.slice/.sort()`、字符串拼接、闭包创建。
 *   新增任何分配都必须调用 `_noteAlloc()`（`test/live2d-perf.mjs` 会断言 60 帧
 *   allocStats.hotAllocs === 0）。模板遮罩用的「列表 + 元素」在 `_ensureGpuResources()`
 *   （冷路径）里一次建好，热路径只改 positions/uvs/indices 三个引用。
 */
export const LIVE2D_PERF_DEFAULTS = Object.freeze({
  idleFps: 0,
  dprMax: 2,
  skipUnchanged: false,
  cull: true,
  profile: true,
  profileRing: 240,
});

/** 参数映射模式（数字编码：热路径里不比较字符串、不查 Map） */
const MODE_UNIT = 0;
const MODE_SIGNED = 1;
const MODE_BREATH = 2;
const MODE_MOOD = 3;

/**
 * 参数映射的「输入通道」分类（用于**动作之后**再覆盖一次：口型/眨眼/视线必须赢过动作）。
 *
 * 为什么需要：Cubism 的每帧顺序是「动作先写参数，EyeBlink / LipSync / Drag(look) 再覆盖」，
 * 否则待机动作里的 `ParamMouthOpenY` 曲线会把音频包络（口型）抢掉 —— 真机就是这样翻车的。
 * 官方 v5 的 updater 顺序（`Framework/src/motion/icubismupdater.ts`）：
 *   Motion → EyeBlink(200) → Expression(300) → Drag/look(400) → Breath(500)
 *          → Physics(600) → LipSync(700) → Pose(800)
 * 本引擎把 LipSync 提到 Physics 之前（口型不是物理输入，视觉结果等价），保证物理读到最终角度。
 */
const CHANNEL_NONE = 0;
const CHANNEL_MOUTH = 1;   // mouthOpen -> ParamMouthOpenY 等
const CHANNEL_EYE = 2;     // eyeBlink  -> ParamEyeLOpen / ParamEyeROpen 等
const CHANNEL_LOOK = 3;    // lookX/lookY -> ParamAngleX/Y、EyeBallX/Y、BodyAngleX 等

/** mood 的数值表：把 MOOD_TABLE 摊平成 Float64Array，热路径只做下标运算 */
const MOOD_IDS = ['neutral', 'happy', 'angry', 'sad'];
const MOOD_KEY_IDS = ['mouthForm', 'eyeSmile', 'cheek'];
const MOOD_TABLE_NUM = new Float64Array(MOOD_IDS.length * MOOD_KEY_IDS.length);
for (let m = 0; m < MOOD_IDS.length; m++) {
  const row = MOOD_TABLE[MOOD_IDS[m]] || {};
  for (let k = 0; k < MOOD_KEY_IDS.length; k++) {
    MOOD_TABLE_NUM[m * MOOD_KEY_IDS.length + k] = clamp(finite(row[MOOD_KEY_IDS[k]], 0), -1, 1);
  }
}
const MOOD_INDEX = Object.create(null);
for (let i = 0; i < MOOD_IDS.length; i++) MOOD_INDEX[MOOD_IDS[i]] = i;

/** 剔除留边（CSS px）：三角形外扩 2.5px + 抗锯齿，留 8px 足够 */
const CULL_MARGIN_PX = 8;

/**
 * 物理输出变化量阈值（参数单位）：超过就认为「物理还在动」，本帧算脏帧。
 * 取 1e-6 而不是 0：物理是指数与插值混合的迭代，稳态会有 1e-15 量级的浮点抖动；
 * 用 0 会让 skipUnchanged 永远失效（等于把优化吃掉）。
 */
const PHYSICS_DIRTY_EPSILON = 1e-6;

/** 动作没有声明 FadeInTime / model3.json 没给 FadeInTime 时的默认淡入（秒） */
const DEFAULT_MOTION_FADE = DEFAULT_FADE_SECONDS;

/**
 * 非循环动作**自然播到末点**时的默认淡出（秒）。
 *
 * 为什么需要：以前到末点直接 `active=false; weight=0` —— 下一帧参数回到
 * `_applyParameters()` 写的基准值，动作驱动的头部/身体角度**一帧跳回绑定姿势**
 * （真机 hk416 实测 BodyAngleX 6°/帧，就是用户说的「动作播完啪一下抽回初始帧」）。
 * 现在改成和 `stopMotion(fadeOut)` 同一条淡出通道：0.35s 内按权重插值回 base。
 */
const DEFAULT_MOTION_STOP_FADE = 0.35;

/** 空参数对象：`params || {}` 每帧都会分配一个对象，用常量替掉（只读，不能改） */
const EMPTY_PARAMS = Object.freeze(Object.create(null));

/** 单调时钟（node / 浏览器都可用；热路径每次调用 1 次） */
function nowMs() {
  return (typeof performance !== 'undefined' && typeof performance.now === 'function')
    ? performance.now()
    : Date.now();
}

/**
 * 背景色 → [r,g,b,a] 0..1（冷路径：只在 load 时算一次）。
 * 支持 `#rgb` / `#rrggbb`；解析不了就保留默认深色。
 * WebGL 渲染器的 beginFrame 需要数值 clearColor，不能每帧从字符串解析。
 */
function parseBackgroundRgba(value, out) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (/^#[0-9a-f]{6}$/i.test(s)) {
    out[0] = parseInt(s.slice(1, 3), 16) / 255;
    out[1] = parseInt(s.slice(3, 5), 16) / 255;
    out[2] = parseInt(s.slice(5, 7), 16) / 255;
    out[3] = 1;
  } else if (/^#[0-9a-f]{3}$/i.test(s)) {
    out[0] = parseInt(s[1] + s[1], 16) / 255;
    out[1] = parseInt(s[2] + s[2], 16) / 255;
    out[2] = parseInt(s[3] + s[3], 16) / 255;
    out[3] = 1;
  }
  return out;
}

/** 给 GPU 渲染器用的稳定 mesh id：多个模型共用一个渲染器时不能撞 id */
let gpuModelSequence = 1;

// ──────────────────── 隐蔽参数：启用配置解析（纯函数，方便无头测试） ────────────────────

/**
 * 解析"配置文件内容"（JSON 字符串）。返回 `{ value, error }`，**从不抛错**：
 * 配置解析失败不能让引擎崩，只能变成可读的告警 + 未启用提示里的一句话。
 */
function parseConfigString(text, sourceName) {
  const s = String(text ?? '').trim();
  if (!s) return { value: null, error: null };
  try {
    const parsed = JSON.parse(s);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { value: null, error: `${sourceName} 的配置内容必须是 JSON 对象，实际是 ${Array.isArray(parsed) ? '数组' : typeof parsed}` };
    }
    return { value: parsed, error: null };
  } catch (err) {
    return { value: null, error: `${sourceName} 的配置内容不是合法 JSON：${err && err.message ? err.message : err}` };
  }
}

/** 从一层配置对象里挑出认得的字段（支持 `{live2d:{...}}` 嵌套写法，扁平字段优先）。 */
function pickConfigFields(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const fields = Object.create(null);
  const holders = [own(raw, 'live2d'), raw];
  for (const holder of holders) {
    if (!holder || typeof holder !== 'object' || Array.isArray(holder)) continue;
    for (const key of CONFIG_FIELD_KEYS) {
      const v = own(holder, key);
      if (v !== undefined) fields[key] = v;
    }
  }
  return Object.keys(fields).length ? fields : null;
}

/**
 * 环境变量 / 全局变量这种"只有一个值"的入口。
 * 值是 JSON 就按 JSON；是 `1`/`true` 就只是开开关；其它就当成 Core 路径
 * （shell 里 `set ZIYAN_LIVE2D=D:\core.js` 最直接）。
 */
function readLooseConfigString(raw, sourceName) {
  const s = String(raw ?? '').trim();
  if (!s) return { fields: null, error: null };
  if (s.startsWith('{')) {
    const parsed = parseConfigString(s, sourceName);
    if (parsed.error) return { fields: null, error: parsed.error };
    return { fields: pickConfigFields(parsed.value), error: null };
  }
  const flag = toBool(s);
  if (flag !== undefined) return { fields: { enabled: flag }, error: null };
  if (/\.js(\?.*)?$/i.test(s) || isAbsoluteLike(s) || /[\\/]/.test(s)) {
    return { fields: { enabled: true, corePath: s }, error: null };
  }
  return { fields: null, error: `${sourceName} 不是 JSON / 布尔值 / Core 路径，已忽略：${JSON.stringify(s.slice(0, 60))}` };
}

/**
 * 解析启用配置。**从不抛错**、不改全局状态，纯输入 → 输出，便于无头测试直接断言优先级。
 *
 * 层优先级（高 → 低）：`load`（bundle 参数）> `options`（构造参数）> `global`（`__ZIYAN_LIVE2D__`）
 * > `env`（`ZIYAN_LIVE2D`）> `config`（配置文件内容的 JSON 字符串）。
 * 合并规则：逐字段覆盖，只覆盖"给了"的字段。
 *
 * enabled 决策：
 *   1. 从上往下找第一个**显式布尔** `enabled` —— 它说了算（`false` 就是关闭开关，优先级最高）；
 *   2. 没有任何显式布尔时，**给了 coreSource / corePath 就算开启**（自备运行时 = 明确意图）；
 *   3. 都没有 → `enabled: false`（默认关闭）。
 *
 * @param {{options?:object, bundle?:object, env?:object, globalObject?:object}} input
 * @returns {{
 *   enabled:boolean, enabledSource:string, enabledBy:'flag'|'core-source'|'none',
 *   coreSource:object|null, coreSourceError:string|null,
 *   paramMap:object|null, paramMapError:string|null,
 *   configError:string|null, warnings:string[], layers:{source:string,fields:string[]}[],
 *   fieldOrigin:object,
 * }}
 */
export function resolveLive2DConfig({
  options = {},
  bundle = {},
  env = (typeof process !== 'undefined' && process && process.env) || null,
  globalObject = typeof globalThis !== 'undefined' ? globalThis : null,
} = {}) {
  const layers = [];
  const warnings = [];
  let configError = null;

  const pushLayer = (source, fields) => {
    if (fields && Object.keys(fields).length) layers.push({ source, fields });
  };

  // 1) load 参数（最高）
  pushLayer('load', pickConfigFields(bundle));
  // 2) 构造参数
  pushLayer('options', pickConfigFields(options));
  // 3) 全局变量
  if (globalObject) {
    const raw = own(globalObject, LIVE2D_GLOBAL_KEY);
    if (raw !== undefined && raw !== null && raw !== '') {
      if (typeof raw === 'object') pushLayer('global', pickConfigFields(raw));
      else {
        const loose = readLooseConfigString(raw, `全局变量 ${LIVE2D_GLOBAL_KEY}`);
        if (loose.error) { warnings.push(loose.error); configError = configError || loose.error; }
        pushLayer('global', loose.fields);
      }
    }
  }
  // 4) 环境变量
  if (env) {
    const raw = own(env, LIVE2D_ENV_VAR);
    if (raw !== undefined && raw !== null && raw !== '') {
      const loose = readLooseConfigString(raw, `环境变量 ${LIVE2D_ENV_VAR}`);
      if (loose.error) { warnings.push(loose.error); configError = configError || loose.error; }
      pushLayer('env', loose.fields);
    }
  }
  // 5) 配置文件内容（JSON 字符串，最低：它解析后等价于构造参数，但改不动显式参数）
  let configString = null;
  for (const holder of [bundle, options]) {
    for (const key of CONFIG_STRING_KEYS) {
      const v = own(holder, key);
      if (typeof v === 'string' && v.trim()) { configString = v; break; }
    }
    if (configString) break;
  }
  if (configString) {
    const parsed = parseConfigString(configString, '配置文件内容');
    if (parsed.error) { warnings.push(parsed.error); configError = configError || parsed.error; }
    else pushLayer('config', pickConfigFields(parsed.value));
  }

  // 合并：低 → 高，逐字段覆盖
  const fields = Object.create(null);
  const fieldOrigin = Object.create(null);
  for (const layer of layers.slice().reverse()) {
    for (const key of Object.keys(layer.fields)) {
      fields[key] = layer.fields[key];
      fieldOrigin[key] = layer.source;
    }
  }

  // coreSource 归一化（coreSource 比 corePath 更具体，优先）
  let coreSource = null;
  let coreSourceError = null;
  if (fields.coreSource !== undefined && fields.coreSource !== null) {
    try {
      coreSource = normalizeCoreSource(fields.coreSource);
    } catch (err) {
      coreSourceError = err && err.message ? err.message : String(err);
    }
  }
  if (!coreSource && typeof fields.corePath === 'string' && fields.corePath.trim()) {
    coreSource = { type: 'path', path: fields.corePath.trim() };
  }

  // paramMap 校验（必须是对象；数组是"完全替换"语义，走 bundle.params）
  let paramMap = null;
  let paramMapError = null;
  if (fields.paramMap !== undefined && fields.paramMap !== null) {
    if (typeof fields.paramMap !== 'object' || Array.isArray(fields.paramMap)) {
      paramMapError = `paramMap 必须是对象（形如 { mouthOpen: ["ParamMouthOpenY"] }），收到：${JSON.stringify(fields.paramMap)}`;
    } else {
      paramMap = fields.paramMap;
    }
  }

  // enabled 决策
  let enabledFlag;
  let enabledFlagSource = null;
  for (const source of LIVE2D_CONFIG_SOURCES) {
    const layer = layers.find((item) => item.source === source);
    if (!layer || !Object.prototype.hasOwnProperty.call(layer.fields, 'enabled')) continue;
    const flag = toBool(layer.fields.enabled);
    if (flag === undefined) {
      warnings.push(`${source} 层的 enabled 期望布尔值，收到 ${JSON.stringify(layer.fields.enabled)}，已忽略`);
      continue;
    }
    enabledFlag = flag;
    enabledFlagSource = source;
    break;
  }

  const hasCore = !!coreSource;
  const enabled = enabledFlag !== undefined ? enabledFlag : hasCore;
  const enabledBy = enabledFlag !== undefined ? 'flag' : (hasCore ? 'core-source' : 'none');
  const enabledSource = enabledFlag !== undefined
    ? enabledFlagSource
    : (hasCore ? (fieldOrigin.coreSource || fieldOrigin.corePath || 'none') : 'none');

  // 显式关闭但更高优先级的层给了 Core：说清楚"是显式关闭赢了"，否则排错时会怀疑人生
  if (enabledFlag === false) {
    const coreOrigin = fieldOrigin.coreSource || fieldOrigin.corePath;
    if (coreOrigin && LIVE2D_CONFIG_SOURCES.indexOf(coreOrigin) < LIVE2D_CONFIG_SOURCES.indexOf(enabledFlagSource)) {
      warnings.push(
        `enabled=false（来源 ${enabledFlagSource}）覆盖了更高优先级层给的 coreSource（来源 ${coreOrigin}）：按显式关闭处理`,
      );
    }
  }

  return {
    enabled,
    enabledSource,
    enabledBy,
    coreSource,
    coreSourceError,
    paramMap,
    paramMapError,
    configError,
    warnings,
    layers: layers.map((layer) => ({ source: layer.source, fields: Object.keys(layer.fields) })),
    fieldOrigin,
  };
}

/** 构造「未启用」错误：可读、带 code / hint，外层可以据此弹提示而不是崩。 */
export function createNotEnabledError(config = {}) {
  const lines = [
    'Live2D 后端未启用（enabled = false）：这是「隐蔽参数」的默认状态，没有任何配置时不会加载 Cubism Core。',
    '引擎不分发 Live2D Cubism Core 运行时；要让 Live2D 卡片动起来，请显式开启（三种入口任选其一）：',
    '  1) 构造 / load 参数：new Live2DAdapter({ live2d: { enabled: true, corePath: "…/live2dcubismcore.min.js" } })',
    '     或 load({ live2d: { enabled: true, coreSource: { type: "path" | "text" | "base64", … } } })',
    `  2) 全局变量 ${LIVE2D_GLOBAL_KEY} 或环境变量 ${LIVE2D_ENV_VAR}（JSON 字符串）`,
    '  3) 沙箱配置文件内容（JSON 字符串）：new Live2DAdapter({ live2dConfig: "{\\"enabled\\":true,…}" })',
    'Core 默认放置位置：assets/live2d-core/live2dcubismcore.min.js（或用 corePath / coreSource 指向自备文件）；',
    '详见 docs/LIVE2D_RUNTIME.md 的「启用方式（隐蔽参数）」一节。',
  ];
  if (config.configError) lines.push(`注意：外层传入的配置内容解析失败：${config.configError}`);
  if (config.coreSourceError) lines.push(`注意：coreSource 配置不合法：${config.coreSourceError}`);
  if (config.paramMapError) lines.push(`注意：paramMap 配置不合法：${config.paramMapError}`);
  if (Array.isArray(config.warnings) && config.warnings.length) {
    lines.push(`其它配置告警：${config.warnings.join('；')}`);
  }
  const err = new Error(lines.join('\n'));
  err.code = LIVE2D_NOT_ENABLED_CODE;
  err.enabled = false;
  err.enabledSource = config.enabledSource || 'none';
  err.hint = '在构造参数 / load 参数 / 环境变量 / 全局变量 / 配置文件内容里给出 enabled: true + Core 来源';
  return err;
}

// ────────────────────────────── Core 装载 ──────────────────────────────

/**
 * node 里模拟浏览器全局。已经存在的不覆盖（例如以后跑在 jsdom 里）。
 * 注意 navigator 在 node 24 是只读 getter，必须 defineProperty。
 */
function installNodeShims(corePath) {
  if (typeof globalThis.window === 'undefined') globalThis.window = globalThis;

  const navigatorStub = { userAgent: 'node', platform: 'win32', languages: ['zh-CN'] };
  try {
    if (typeof globalThis.navigator === 'undefined') {
      Object.defineProperty(globalThis, 'navigator', { value: navigatorStub, configurable: true, writable: true });
    }
  } catch {
    try {
      Object.defineProperty(globalThis, 'navigator', { value: navigatorStub, configurable: true });
    } catch {
      /* 老环境直接忽略：Core 不一定要 navigator */
    }
  }

  if (typeof globalThis.document === 'undefined') {
    const raw = String(corePath ?? 'live2dcubismcore.min.js').replace(/\\/g, '/');
    const segment = raw.split('/').pop() || '';
    // text / base64 来源没有真实文件名（label 形如 "inline:text(…)"），给个稳定假名
    const fileName = /\.js$/i.test(segment) ? segment : 'live2dcubismcore.min.js';
    const scriptUrl = 'file:///' + fileName;
    const noop = () => {};
    globalThis.document = {
      currentScript: { src: scriptUrl },
      createElement: () => ({ style: {}, appendChild: noop, setAttribute: noop, setAttributeNS: noop }),
      head: { appendChild: noop },
      body: { appendChild: noop },
      getElementsByTagName: () => [{ appendChild: noop }],
    };
  }
  if (typeof globalThis.performance === 'undefined') globalThis.performance = { now: () => Date.now() };
  if (typeof globalThis.location === 'undefined') globalThis.location = { href: 'file:///live2dcubismcore.min.js' };
}

/** 等 Core 运行时真正可用（csmGetVersion 不抛错）。 */
async function waitCoreReady(ns, timeoutMs = CORE_READY_TIMEOUT_MS) {
  const started = Date.now();
  let lastError = null;
  for (;;) {
    try {
      const version = ns.Version.csmGetVersion();
      return { version, readyMs: Date.now() - started };
    } catch (err) {
      lastError = err;
    }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(
        `Core 已加载但运行时在 ${timeoutMs}ms 内未就绪（最后错误：${lastError && lastError.message ? lastError.message : lastError}）`,
      );
    }
    await sleep(1);
  }
}

/**
 * Core **来源**归一化：支持 `path` / `text` / `base64` 三种。
 *
 * 为什么要泛化：node 侧读本地文件最方便；ArkTS 侧用 `runJavaScript` 直接注入 Core 源码
 * （`text`），这样 web 层不用去读沙箱文件；打包/传输时 `base64` 省掉转义与编码麻烦。
 * 合法输入：
 *   - 字符串       → 路径；`data:…;base64,…` → base64
 *   - `{ type: 'path',   path | file | value | src | source }`
 *   - `{ type: 'text',   text | code | source | value | content }`
 *   - `{ type: 'base64', base64 | data | value | content }`（自带 data URL 前缀也认）
 *   - 不带 type 时按字段名推断
 *
 * @returns {{type:'path'|'text'|'base64', path?:string, text?:string, base64?:string}|null}
 * @throws 输入不合法时抛**可读**错误（由调用方决定是告警还是中断）
 */
export function normalizeCoreSource(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return null;
    const dataUrl = /^data:/i.test(s);
    if (dataUrl) {
      const comma = s.indexOf(',');
      const head = comma > 0 ? s.slice(0, comma) : '';
      if (!/;base64$/i.test(head)) {
        throw new Error('coreSource 是 data URL 但不是 base64 编码（只支持 data:…;base64,…）');
      }
      return { type: 'base64', base64: s.slice(comma + 1) };
    }
    return { type: 'path', path: s };
  }
  if (typeof raw !== 'object') {
    throw new Error(`coreSource 必须是字符串或对象，收到：${JSON.stringify(raw)}`);
  }

  const str = (...keys) => {
    for (const key of keys) {
      const v = own(raw, key);
      if (typeof v === 'string' && v.trim()) return v;
    }
    return null;
  };
  const stripDataUrl = (s) => {
    const trimmed = String(s).trim();
    if (!/^data:/i.test(trimmed)) return trimmed;
    const comma = trimmed.indexOf(',');
    if (comma < 0) throw new Error('coreSource.base64 是 data URL 但没有逗号分隔的内容');
    return trimmed.slice(comma + 1);
  };

  const typeRaw = own(raw, 'type') ?? own(raw, 'kind') ?? own(raw, 'from');
  const type = typeof typeRaw === 'string' ? typeRaw.trim().toLowerCase() : '';

  const asPath = () => {
    const p = str('path', 'file', 'url', 'value', 'src', 'source');
    if (!p) throw new Error(`coreSource.type='path' 缺少路径（path / file）`);
    return { type: 'path', path: p };
  };
  const asText = () => {
    const t = str('text', 'code', 'script', 'source', 'value', 'content');
    if (!t) throw new Error(`coreSource.type='text' 缺少源码文本（text / code）`);
    return { type: 'text', text: t };
  };
  const asBase64 = () => {
    const b = str('base64', 'data', 'value', 'content');
    if (!b) throw new Error(`coreSource.type='base64' 缺少 base64 文本（base64 / data）`);
    return { type: 'base64', base64: stripDataUrl(b) };
  };

  switch (type) {
    case 'path':
    case 'file':
    case 'url':
      return asPath();
    case 'text':
    case 'code':
    case 'js':
    case 'script':
    case 'source':
      return asText();
    case 'base64':
    case 'b64':
    case 'data':
      return asBase64();
    case '':
      break;
    default:
      throw new Error(`coreSource.type 不认识：${type}（支持 path / text / base64）`);
  }

  // 没有 type：按字段名推断，最后才按内容猜
  if (own(raw, 'path') !== undefined || own(raw, 'file') !== undefined) return asPath();
  if (own(raw, 'text') !== undefined || own(raw, 'code') !== undefined) return asText();
  if (own(raw, 'base64') !== undefined || own(raw, 'data') !== undefined) return asBase64();
  const only = str('value', 'content', 'source', 'src');
  if (only) {
    const trimmed = only.trim();
    if (/^data:/i.test(trimmed)) return { type: 'base64', base64: stripDataUrl(trimmed) };
    // 单行长且没有换行的当路径；一大段源码 obviously 是 text
    if (trimmed.length > 4096 || trimmed.includes('\n') || /Live2DCubismCore/.test(trimmed)) {
      return { type: 'text', text: only };
    }
    return { type: 'path', path: trimmed };
  }
  throw new Error('coreSource 里没找到可用的内容（需要 path / text / base64 之一）');
}

/** 展示用的来源描述（写进 getInfo / 错误信息，便于排查"到底从哪加载的"）。 */
export function describeCoreSource(source) {
  if (!source || !source.type) return 'none';
  if (source.type === 'path') return `path:${source.path}`;
  if (source.type === 'text') return `text:${source.text.length}字符`;
  return `base64:${source.base64.length}字符`;
}

/** base64 → UTF-8 文本。node 用 Buffer，浏览器用 atob + TextDecoder。 */
function decodeBase64ToText(b64) {
  const clean = String(b64 ?? '').replace(/^data:[^,]*,/i, '').replace(/\s+/g, '');
  if (!clean) throw new Error('coreSource.base64 是空的');
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(clean)) {
    throw new Error('coreSource.base64 含非 base64 字符（是不是把文件路径当成 base64 了？）');
  }
  const normalized = clean.replace(/-/g, '+').replace(/_/g, '/');
  const NodeBuffer = typeof globalThis.Buffer !== 'undefined' ? globalThis.Buffer : null;
  let text = null;
  if (NodeBuffer && typeof NodeBuffer.from === 'function') {
    text = NodeBuffer.from(normalized, 'base64').toString('utf8');
  } else if (typeof atob === 'function') {
    const bin = atob(normalized);
    if (typeof TextDecoder === 'function') {
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      text = new TextDecoder('utf-8').decode(bytes);
    } else {
      text = bin;
    }
  } else {
    throw new Error('当前环境没有 Buffer / atob，无法解码 base64（改用 coreSource.type = "text"）');
  }
  if (!text || !text.trim()) throw new Error('coreSource.base64 解码后是空文本');
  return text;
}

/**
 * 装载 Cubism Core。`source` 可以是字符串路径，也可以是 `{type:'path'|'text'|'base64'}`。
 *
 * path：浏览器注入 `<script>`；node 读文件 + 间接 eval。
 * text / base64：node 与浏览器都走间接 eval（ArkTS `runJavaScript` 注入的就是这条路）。
 * 已经加载过就直接复用（返回 `kind: 'cached'`），`forceReload` 则丢掉全局命名空间重新 eval。
 */
async function loadCubismCore(source, { timeoutMs = CORE_READY_TIMEOUT_MS, forceReload = false } = {}) {
  const src = normalizeCoreSource(source);
  if (!src) throw new Error('Core 来源为空（coreSource / corePath 都没给）');

  const existing = globalThis.Live2DCubismCore;
  if (existing && typeof existing.Version?.csmGetVersion === 'function' && !forceReload) {
    const ready = await waitCoreReady(existing, timeoutMs);
    return { ns: existing, version: ready.version, readyMs: 0, source: describeCoreSource(src), kind: 'cached', type: src.type };
  }

  if (src.type === 'path' && isBrowserRuntime()) {
    const url = new URL(src.path, document.baseURI).href;
    await injectScript(url);
    const ns = globalThis.Live2DCubismCore;
    if (!ns) {
      throw new Error(`Core 脚本执行后没有暴露 Live2DCubismCore（路径：${url}）`);
    }
    const ready = await waitCoreReady(ns, timeoutMs);
    return { ns, version: ready.version, readyMs: ready.readyMs, source: url, kind: 'path', type: 'path' };
  }

  // ── 代码文本从哪来 ──
  let code;
  let label;
  if (src.type === 'path') {
    const [{ readFile }, path] = await Promise.all([import('node:fs/promises'), import('node:path')]);
    const abs = isAbsoluteLike(src.path) ? src.path : path.resolve(process.cwd(), src.path);
    try {
      code = await readFile(abs, 'utf8');
    } catch (err) {
      throw new Error(`读不到 Core 文件：${abs}（${err && err.message ? err.message : err}）`);
    }
    label = abs;
  } else if (src.type === 'text') {
    code = src.text;
    label = `inline:text(${code.length} 字符)`;
  } else {
    code = decodeBase64ToText(src.base64);
    label = `inline:base64(解码后 ${code.length} 字符)`;
  }

  if (!isBrowserRuntime()) installNodeShims(label);
  if (forceReload) {
    // Core 的 `var Live2DCubismCore` 挂在全局；要真的重新执行就必须先摘掉旧的
    try { delete globalThis.Live2DCubismCore; } catch { /* 删不掉就让它被覆盖 */ }
  }
  try {
    // 间接 eval 跑在全局非严格作用域，`var Live2DCubismCore` 才会挂到 globalThis
    (0, eval)(code);
  } catch (err) {
    throw new Error(`Core 脚本执行失败（来源：${label}）：${err && err.message ? err.message : err}`);
  }
  const ns = globalThis.Live2DCubismCore;
  if (!ns) throw new Error(`Core 脚本执行后没有暴露 Live2DCubismCore（来源：${label}）`);
  const ready = await waitCoreReady(ns, timeoutMs);
  return { ns, version: ready.version, readyMs: ready.readyMs, source: label, kind: src.type, type: src.type };
}


function injectScript(src) {
  return new Promise((resolve, reject) => {
    const scripts = Array.from(document.getElementsByTagName('script') || []);
    const already = scripts.find((s) => s && s.src === src);
    if (already) {
      if (already.dataset && already.dataset.live2dLoaded === '1') return resolve();
      already.addEventListener('load', () => resolve(), { once: true });
      already.addEventListener('error', () => reject(new Error(`Core 脚本加载失败：${src}`)), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = src;
    script.async = false;
    script.onload = () => {
      if (script.dataset) script.dataset.live2dLoaded = '1';
      resolve();
    };
    script.onerror = () => reject(new Error(`Core 脚本加载失败：${src}（文件放了吗？见 docs/LIVE2D_RUNTIME.md）`));
    (document.head || document.body || document.documentElement).appendChild(script);
  });
}

// ────────────────────────────── 参数映射 ──────────────────────────────

/** 由一个 bus 参数名推断映射模式 */
function inferMode(from) {
  switch (from) {
    case 'mouthOpen':
    case 'eyeBlink':
      return 'unit';
    case 'lookX':
    case 'lookY':
      return 'signed';
    case 'time':
      return 'breath';
    case 'mood':
      return 'mood';
    default:
      return 'unit';
  }
}

/** 由目标参数名推断 mood 表的键 */
function inferMoodKey(to) {
  const id = String(to || '');
  if (/Eye.*Smile/i.test(id)) return 'eyeSmile';
  if (/Cheek/i.test(id)) return 'cheek';
  return 'mouthForm';
}

function normalizeEntry(entry) {
  if (!entry || typeof entry !== 'object') throw new Error(`参数映射必须是对象，收到：${JSON.stringify(entry)}`);
  const from = entry.from ?? entry.bus;
  const to = entry.to ?? entry.id ?? entry.name;
  if (typeof from !== 'string' || !from) throw new Error(`参数映射缺 from：${JSON.stringify(entry)}`);
  if (typeof to !== 'string' || !to) throw new Error(`参数映射缺 to：${JSON.stringify(entry)}`);
  const mode = entry.mode || inferMode(from);
  const out = { from, to, mode };
  if (entry.scale !== undefined) out.scale = Number(entry.scale);
  if (entry.sign !== undefined) out.sign = Number(entry.sign) < 0 ? -1 : 1;
  if (entry.min !== undefined) out.min = Number(entry.min);
  if (entry.max !== undefined) out.max = Number(entry.max);
  if (entry.speed !== undefined) out.speed = Number(entry.speed);
  if (entry.key !== undefined) out.key = entry.key;
  else if (mode === 'mood') out.key = inferMoodKey(to);
  if (!Number.isFinite(out.scale ?? 1)) out.scale = 1;
  if (!Number.isFinite(out.sign ?? 1)) out.sign = 1;
  return out;
}

/**
 * 生成映射表。优先级：
 *   bundle.params（用户卡片显式给的） > model3.json Groups（LipSync / EyeBlink） > DEFAULT_PARAM_MAP
 *
 * bundle.params 支持两种写法：
 *   1) 数组：完全替换默认映射（每项 {from,to,mode?,scale?,sign?,min?,max?,key?}）
 *   2) 对象：{ mouthOpen: ['ParamMouthOpenY'], eyeBlink: 'ParamEyeLOpen', lookX: [...] }
 *      —— 值可以是字符串/数组/entry 对象数组，mode 按 bus 参数名自动推断
 */
export function buildParamMap(model3, overrides) {
  if (Array.isArray(overrides)) return overrides.map(normalizeEntry);

  if (overrides && typeof overrides === 'object') {
    const out = [];
    for (const [from, value] of Object.entries(overrides)) {
      if (value === null || value === undefined) continue;
      const list = Array.isArray(value) ? value : [value];
      for (const item of list) {
        if (typeof item === 'string') {
          out.push(normalizeEntry({ from, to: item }));
        } else if (item && typeof item === 'object') {
          out.push(normalizeEntry({ from, ...item }));
        } else {
          throw new Error(`bundle.params.${from} 里的项不认识：${JSON.stringify(item)}`);
        }
      }
    }
    if (out.length === 0) throw new Error('bundle.params 是空对象，至少给一个映射');
    return out;
  }

  // 默认：口型/眨眼优先用 model3.json 声明的 Groups（这是官方推荐的参数发现方式）
  const groups = Array.isArray(model3 && model3.Groups) ? model3.Groups : [];
  const findGroup = (name) => {
    const g = groups.find((item) => item && item.Name === name && item.Target === 'Parameter');
    return g && Array.isArray(g.Ids) ? g.Ids.filter((id) => typeof id === 'string' && id) : null;
  };
  const lipSync = findGroup('LipSync');
  const eyeBlink = findGroup('EyeBlink');

  const map = [];
  if (lipSync && lipSync.length) {
    for (const id of lipSync) map.push(normalizeEntry({ from: 'mouthOpen', to: id, mode: 'unit' }));
  } else {
    map.push(normalizeEntry({ from: 'mouthOpen', to: 'ParamMouthOpenY', mode: 'unit' }));
  }
  if (eyeBlink && eyeBlink.length) {
    for (const id of eyeBlink) map.push(normalizeEntry({ from: 'eyeBlink', to: id, mode: 'unit', max: 1 }));
  } else {
    map.push(normalizeEntry({ from: 'eyeBlink', to: 'ParamEyeLOpen', mode: 'unit', max: 1 }));
    map.push(normalizeEntry({ from: 'eyeBlink', to: 'ParamEyeROpen', mode: 'unit', max: 1 }));
  }
  for (const entry of DEFAULT_PARAM_MAP) {
    if (entry.from === 'mouthOpen' || entry.from === 'eyeBlink') continue; // 已经按 Groups 处理
    if (map.some((e) => e.from === entry.from && e.to === entry.to)) continue;
    map.push(normalizeEntry(entry));
  }
  return map;
}

/**
 * 把 `paramMap`（隐蔽参数里的参数映射表）盖到基础映射上。
 *
 * 语义（和 `bundle.params` 的区别就在这里）：
 *   - **只覆盖给出的键**：`{ lookX: [...] }` 只重建 `lookX`，其它总线参数仍用默认/卡片映射；
 *   - 给出的键是**整体替换**：该键原有的所有条目先被移除，再按新值重建（想保留原条目就写全）；
 *   - 值为 `null` = 删掉这个键的映射（例如卡片不需要呼吸）；
 *   - 映射到**模型里不存在的参数**不算错误：不在构建期抛错，由调用方按 `paramIndex` 统计
 *     （`mappingStats.unknown`）并在 `_applyParameters()` 里跳过。
 *
 * @returns {{map:object[], overriddenKeys:string[], removedEntries:number}}
 */
export function applyParamMapOverrides(baseMap, paramMap) {
  const base = Array.isArray(baseMap) ? baseMap.slice() : [];
  if (paramMap === undefined || paramMap === null) {
    return { map: base, overriddenKeys: [], removedEntries: 0 };
  }
  if (typeof paramMap !== 'object' || Array.isArray(paramMap)) {
    throw new Error(`paramMap 必须是对象（形如 { mouthOpen: ["ParamMouthOpenY"] }），收到：${JSON.stringify(paramMap)}`);
  }
  let map = base;
  let removedEntries = 0;
  const overriddenKeys = Object.keys(paramMap);
  for (const key of overriddenKeys) {
    const before = map.length;
    map = map.filter((entry) => entry.from !== key);
    removedEntries += before - map.length;
    const value = paramMap[key];
    if (value === null || value === undefined) continue; // null = 删掉该键
    const list = Array.isArray(value) ? value : [value];
    if (list.length === 0) continue; // 空数组 = 删掉该键
    for (const item of list) {
      if (typeof item === 'string') {
        map.push(normalizeEntry({ from: key, to: item }));
      } else if (item && typeof item === 'object') {
        map.push(normalizeEntry({ ...item, from: key })); // key 是权威的通道名，不被条目里的 from 覆盖
      } else {
        throw new Error(`paramMap.${key} 里的项不认识：${JSON.stringify(item)}`);
      }
    }
  }
  return { map, overriddenKeys, removedEntries };
}

/**
 * 一站的映射构建入口：`bundle.params`（整体替换 / 卡片覆盖）→ 再叠 `paramMap`（按键覆盖）。
 * @returns {{map:object[], overriddenKeys:string[], removedEntries:number}}
 */
export function buildParamMapWithOverrides(model3, { params, paramMap } = {}) {
  return applyParamMapOverrides(buildParamMap(model3, params), paramMap);
}

// ────────────────────────────── 适配器 ──────────────────────────────

// ─────────────────── 动作 / 物理 / 姿势：冷路径辅助（load 只跑一次） ───────────────────

/**
 * 动画子系统的统计骨架（每次 load 重新建一个；热路径只读，不写）。
 * 字段语义见 docs/MOTION_PHYSICS_POSE.md「统计与排错」。
 */
function createAnimStats() {
  return {
    motionGroups: 0,      // 成功加载的动作组数
    motionFiles: 0,       // model3.json 声明的动作文件数
    motionLoaded: 0,      // 成功解析数
    motionFailed: 0,      // 读不到/解析失败（静默跳过，不抛错）
    motionCurves: 0,      // 所有动作的曲线总数
    motionCurvesBound: 0, // 成功绑定到模型参数（Parameter + PartOpacity）的曲线数
    motionModelCurves: 0, // 模型级曲线（EyeBlink/LipSync/Opacity）：解析但不由本实现应用
    physicsLoaded: false,
    physicsErrors: 0,     // physics3 加载失败次数（0/1）
    physicsSettings: 0,
    physicsInputs: 0,
    physicsOutputs: 0,
    physicsVertices: 0,
    physicsMissingParams: 0, // 输入/输出里模型不存在的参数个数（跳过）
    poseLoaded: false,
    poseErrors: 0,
    poseGroups: 0,
    poseParts: 0,
    poseMissingParts: 0,  // pose 声明了但模型里没有的 Part
  };
}

/** 单个动作引用（string / { File, FadeInTime, FadeOutTime }）→ 统一结构 */
function readMotionEntries(value) {
  const out = [];
  const addOne = (item) => {
    if (typeof item === 'string') {
      const file = item.trim();
      if (file) out.push({ file, fadeIn: -1, fadeOut: -1 });
      return;
    }
    if (!item || typeof item !== 'object') return;
    const file = typeof item.File === 'string' ? item.File
      : typeof item.file === 'string' ? item.file : '';
    if (!file) return;
    out.push({
      file,
      fadeIn: Number.isFinite(item.FadeInTime) ? item.FadeInTime : -1,
      fadeOut: Number.isFinite(item.FadeOutTime) ? item.FadeOutTime : -1,
    });
  };
  if (Array.isArray(value)) {
    for (const item of value) addOne(item);
  } else {
    addOne(value);
  }
  return out;
}

/**
 * 把 model3.json 的 `Motions` 归一化成 `[{name, entries:[{file, fadeIn, fadeOut}]}]`。
 *
 * 兼容真实卡片里见到的三种写法（各导出工具不一样）：
 *   A. 官方：`{ "Idle": [ { "File": "motions/x.motion3.json", "FadeInTime": 0.5 } ] }`
 *   B. 内联：`{ "Idle": [ "motions/x.motion3.json" ] }` 或 `{ "Idle": "motions/x.motion3.json" }`
 *   C. 单对象：`{ "Idle": { "File": "motions/x.motion3.json" } }`
 * `Motions` 本身是数组（非标准）时当成一个 `Idle` 组。
 *
 * 注意：`File` 指向的文件**必须**是 motion3.json 本体；有的卡把它命名成 `motions/x.json`
 * （hk416 就是这样，没有 `.motion3` 后缀），所以这里不看扩展名，按内容解析。
 */
function normalizeMotionRefs(raw) {
  const groups = [];
  if (!raw || typeof raw !== 'object') return groups;
  if (Array.isArray(raw)) {
    const entries = readMotionEntries(raw);
    if (entries.length) groups.push({ name: 'Idle', entries });
    return groups;
  }
  for (const name of Object.keys(raw)) {
    const entries = readMotionEntries(raw[name]);
    if (entries.length) groups.push({ name, entries });
  }
  return groups;
}

/** `normalizeMotionRefs` 对外导出（测试覆盖三种 model3 写法；冷路径纯函数） */
export { normalizeMotionRefs };

// ─────────────────────── 语义情绪 / 表情（setEmotion，2026-12-15 新增） ───────────────────────
//
// 目标：让 Live2D 角色能随对话 / 触摸切换**语义情绪**（happy/angry/sad/surprised/blush/
// tear/blink/smile/neutral），而不是只有 mood 那 4 档嘴角/笑眼/腮红偏移。
//
// 映射优先级（每个情绪独立）：
//   1) 模型 model3.json 的 `FileReferences.Expressions`（.exp3.json）：名字按语义别名命中
//      （如 `笑顔` / `happy` / `joy` → happy）。按官方 Blend（Add / Multiply / Overwrite）写参数。
//   2) 没有命中表达式，或表达式里的参数在本模型一个都不存在 → **通用参数兜底**：
//      Cubism 标准表情参数（ParamEyeLSmile/ParamEyeRSmile/ParamCheek/ParamBrow*/
//      ParamMouthForm/ParamMouthOpenY/ParamEye*Open/ParamTear*）按「范围一半」为单位的偏移写入。
//      参数 ID 精确匹配优先，其次归一化（忽略 Param/Parameter 前缀、大小写、下划线、连字符），
//      所以 hk416 的 `PARAM_CHEEK` / `PARAM_TEAR` 和 Hiyori 的 `ParamCheek` 走同一张表。
//   3) 一个可写目标都没有 → 优雅跳过（`setEmotion` 返回 false、`emotionStats.skipped++`、不抛错）。
//
// 叠加顺序：参数基准 → motion → 输入覆盖（口型/眨眼/视线）→ **情绪** → physics → 程序化待机。
// 情绪帧开始前会先 revert 上一帧自己写过的参数（只还原它碰过的下标，倒序恢复），所以：
//   - 自动衰减/清除后，**未被参数总线映射的参数**（眉毛/泪/腮红）也会回到基准，不会残留；
//   - motion / physics 读到的是「含情绪」的最终值，与官方 Expression(300) → Physics(600) 同序。
// 热路径零分配（全标量 + load 时预分配的下标/基准数组；`test/live2d-perf.mjs` 会兜底）。

/** 语义情绪规范名（顺序固定：报告/列表都按它） */
export const LIVE2D_EMOTIONS = Object.freeze([
  'neutral', 'happy', 'angry', 'sad', 'surprised', 'blush', 'tear', 'blink', 'smile',
]);

/** `setEmotion` 默认参数（可经构造参数 `emotion: { holdSec, smoothSec }` 覆盖） */
export const LIVE2D_EMOTION_DEFAULTS = Object.freeze({
  /** 保持秒数：到点自动回 neutral（0 = 不自动衰减，由调用方 clearEmotion） */
  holdSec: 3,
  /** 权重平滑时间常数（秒）：淡入、淡出、衰减都走它 */
  smoothSec: 0.22,
});

/** 情绪别名（归一化后 → 规范名）；`shy` 是宿主页旧 mood 词，映射到 blush */
const EMOTION_ALIAS_ROWS = Object.freeze({
  neutral: ['neutral', 'normal', 'default', 'none', 'base', 'calm', 'relaxed', '平静', '普通', '通常', '中性', 'ニュートラル', 'デフォルト'],
  happy: ['happy', 'joy', 'joyful', 'fun', 'cheerful', 'glad', 'delight', 'delighted', '开心', '高兴', '快乐', '嬉しい', '楽しい', '笑顔', '喜び', 'よろこび'],
  angry: ['angry', 'anger', 'mad', 'furious', 'fury', 'rage', '生气', '愤怒', '怒り', '怒る'],
  sad: ['sad', 'sadness', 'sorrow', 'unhappy', 'blue', 'cry', '难过', '伤心', '悲伤', '悲しい', '悲しみ'],
  surprised: ['surprised', 'surprise', 'shocked', 'shock', 'astonished', 'amazed', '惊讶', '吃惊', '驚き', '驚く', 'びっくり'],
  blush: ['blush', 'shy', 'embarrassed', 'embarrassment', 'bashful', 'flustered', '害羞', '脸红', '照れ', '恥ずかしい', '赤面'],
  tear: ['tear', 'tears', 'crying', 'weep', 'weeping', '流泪', '眼泪', '涙', '泣き', '泣く'],
  blink: ['blink', 'wink', 'closed', 'closeeyes', 'closedeyes', '眨眼', 'まばたき', 'ウィンク', '瞬き'],
  smile: ['smile', 'smiling', 'grin', 'grinning', '微笑', '微笑み', '笑み', 'ほほえみ'],
});

function normalizeEmotionKey(value) {
  return String(value == null ? '' : value).trim().toLowerCase().replace(/[\s_\-\.]+/g, '');
}

const EMOTION_ALIAS_MAP = (() => {
  const map = Object.create(null);
  for (const name of Object.keys(EMOTION_ALIAS_ROWS)) {
    for (const alias of EMOTION_ALIAS_ROWS[name]) {
      const key = normalizeEmotionKey(alias);
      if (key && map[key] === undefined) map[key] = name;
    }
  }
  return map;
})();

/**
 * 情绪名归一化：规范名 / 别名 → `LIVE2D_EMOTIONS` 里的规范名；未知/非字符串 → null。
 * 纯函数；大小写、空格、下划线、连字符不敏感（`Shy` / `surprised` / `笑顔` 都认）。
 */
export function normalizeLive2DEmotion(name) {
  if (typeof name !== 'string') return null;
  const key = normalizeEmotionKey(name);
  if (!key) return null;
  const hit = EMOTION_ALIAS_MAP[key];
  return hit === undefined ? null : hit;
}

/** Cubism 标准表情参数的候选 ID（精确命中优先；其次按归一化匹配） */
const EMOTION_PARAM_GROUPS = Object.freeze({
  eyeLSmile: ['ParamEyeLSmile', 'ParamEyeSmileL', 'PARAM_EYE_L_SMILE', 'EyeLSmile'],
  eyeRSmile: ['ParamEyeRSmile', 'ParamEyeSmileR', 'PARAM_EYE_R_SMILE', 'EyeRSmile'],
  cheek: ['ParamCheek', 'PARAM_CHEEK', 'ParamCheeks', 'Cheek'],
  browLY: ['ParamBrowLY', 'PARAM_BROW_L_Y', 'ParamBrowL_Y', 'BrowLY'],
  browRY: ['ParamBrowRY', 'PARAM_BROW_R_Y', 'ParamBrowR_Y', 'BrowRY'],
  browLAngle: ['ParamBrowLAngle', 'PARAM_BROW_L_ANGLE', 'BrowLAngle'],
  browRAngle: ['ParamBrowRAngle', 'PARAM_BROW_R_ANGLE', 'BrowRAngle'],
  browLForm: ['ParamBrowLForm', 'PARAM_BROW_L_FORM', 'BrowLForm'],
  browRForm: ['ParamBrowRForm', 'PARAM_BROW_R_FORM', 'BrowRForm'],
  mouthForm: ['ParamMouthForm', 'PARAM_MOUTH_FORM', 'MouthForm'],
  mouthOpen: ['ParamMouthOpenY', 'ParamMouthOpen', 'PARAM_MOUTH_OPEN_Y', 'MouthOpenY', 'MouthOpen'],
  eyeLOpen: ['ParamEyeLOpen', 'PARAM_EYE_L_OPEN', 'ParamEyeL_Open', 'EyeLOpen'],
  eyeROpen: ['ParamEyeROpen', 'PARAM_EYE_R_OPEN', 'ParamEyeR_Open', 'EyeROpen'],
  tearL: ['ParamTearL', 'PARAM_TEAR_L', 'ParamEyeTearL', 'TearL'],
  tearR: ['ParamTearR', 'PARAM_TEAR_R', 'ParamEyeTearR', 'TearR'],
  tear: ['ParamTear', 'PARAM_TEAR', 'ParamTears', 'ParamTear01', 'ParamTear1', 'Tear'],
});

// 目标算子（纯数字编码；热路径只做下标判断）
const EMOTION_OP_ADD = 0;   // 基准值 + a（a 已按参数范围一半换算成参数单位）
const EMOTION_OP_SET = 1;   // 向绝对目标 a 线性混合（a 是参数单位、已 clamp 到范围；.exp3 的 Overwrite）
const EMOTION_OP_MUL = 2;   // 乘性：cur → cur × a（按权重线性混合）
const EMOTION_OP_ADDA = 3;  // 基准值 + a（a 是**参数单位**的绝对值；.exp3 的 Add）

/**
 * 各情绪的参数映射（模型没有对应 .exp3 表达式时的通用兜底）。
 * 每项 `[参数组, 值, 算子?]`：
 *   - 默认 ADD：值是「参数范围一半」的比例（0.5 = 半幅，负值向下压）
 *   - `mul`：乘性系数（0.88 = 收窄到 88%）
 *   - `set`：0..1 的范围分数（0.03 = 几乎闭合）
 * 只有标准 Cubism 表情参数，没有任何模型专属名字；缺哪个组就跳过哪个。
 */
const EMOTION_PARAM_SPECS = Object.freeze({
  neutral: Object.freeze([]),
  happy: Object.freeze([
    ['eyeLSmile', 0.75], ['eyeRSmile', 0.75], ['cheek', 0.7], ['mouthForm', 0.55], ['mouthOpen', 0.18],
    ['browLY', 0.18], ['browRY', 0.18],
  ]),
  smile: Object.freeze([
    ['eyeLSmile', 0.5], ['eyeRSmile', 0.5], ['cheek', 0.32], ['mouthForm', 0.45],
    ['browLY', 0.08], ['browRY', 0.08],
  ]),
  angry: Object.freeze([
    ['browLY', -0.6], ['browRY', -0.6], ['browLAngle', -0.55], ['browRAngle', -0.55],
    ['browLForm', -0.35], ['browRForm', -0.35], ['mouthForm', -0.55], ['cheek', 0.2], ['mouthOpen', 0.12],
  ]),
  sad: Object.freeze([
    ['browLY', 0.45], ['browRY', 0.45], ['browLAngle', 0.5], ['browRAngle', 0.5],
    ['browLForm', 0.3], ['browRForm', 0.3], ['mouthForm', -0.6],
    ['eyeLOpen', 0.88, 'mul'], ['eyeROpen', 0.88, 'mul'],
  ]),
  surprised: Object.freeze([
    ['browLY', 0.65], ['browRY', 0.65], ['browLForm', 0.3], ['browRForm', 0.3],
    ['mouthOpen', 0.5], ['mouthForm', -0.1],
  ]),
  blush: Object.freeze([
    ['cheek', 0.9], ['eyeLSmile', 0.25], ['eyeRSmile', 0.25], ['browLY', 0.1], ['browRY', 0.1], ['mouthForm', 0.08],
  ]),
  tear: Object.freeze([
    ['tearL', 0.9], ['tearR', 0.9], ['tear', 0.9], ['browLY', 0.35], ['browRY', 0.35],
    ['browLAngle', 0.4], ['browRAngle', 0.4], ['mouthForm', -0.45],
    ['eyeLOpen', 0.9, 'mul'], ['eyeROpen', 0.9, 'mul'], ['cheek', 0.15],
  ]),
  blink: Object.freeze([
    ['eyeLOpen', 0.03, 'set'], ['eyeROpen', 0.03, 'set'], ['browLY', 0.12], ['browRY', 0.12],
  ]),
});

/** blend 名（.exp3.json 的 Blend）→ 数字算子；未知按官方默认 Add */
function emotionBlendOp(blend) {
  const key = String(blend == null ? '' : blend).trim().toLowerCase();
  if (key === 'multiply') return EMOTION_OP_MUL;
  if (key === 'overwrite') return EMOTION_OP_SET;
  return EMOTION_OP_ADD;
}

/** 表情参数 ID 归一化：去 Param/Parameter 前缀，小写，只留字母数字 */
function normalizeEmotionParamId(id) {
  let s = String(id == null ? '' : id).trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (s.startsWith('parameter')) s = s.slice(9);
  else if (s.startsWith('param')) s = s.slice(5);
  return s;
}

/**
 * 解析「情绪 → 可用目标」计划（纯函数、冷路径）。
 *
 * @param {ArrayLike<string>} ids 模型参数 ID（`model.parameters.ids`）
 * @param {ArrayLike<number>} mins 参数最小值
 * @param {ArrayLike<number>} maxs 参数最大值
 * @param {Array<{name:string, params:Array<{id:string, value:number, blend?:string}>}>} [expressions]
 *   model3.json FileReferences.Expressions 加载出来的 .exp3.json 内容（未绑定参数下标）
 * @returns {{order:string[], byName:Object<string,{
 *   name:string, available:boolean, source:'none'|'expression'|'parameters',
 *   expressionIndex:number, expressionName:string|null,
 *   targets:Array<{index:number, op:number, a:number, lo:number, hi:number}>, missing:string[]
 * }>}}
 */
export function buildLive2DEmotionPlans(ids = [], mins = [], maxs = [], expressions = []) {
  const count = Math.min(ids.length, mins.length, maxs.length);
  const exact = new Map();
  const norm = new Map();
  for (let i = 0; i < count; i++) {
    const id = String(ids[i]);
    if (!exact.has(id)) exact.set(id, i);
    const key = normalizeEmotionParamId(id);
    if (key && !norm.has(key)) norm.set(key, i);
  }
  const lookup = (candidates) => {
    if (!Array.isArray(candidates)) return -1;
    for (let i = 0; i < candidates.length; i++) {
      const hit = exact.get(candidates[i]);
      if (hit !== undefined) return hit;
    }
    for (let i = 0; i < candidates.length; i++) {
      const hit = norm.get(normalizeEmotionParamId(candidates[i]));
      if (hit !== undefined) return hit;
    }
    return -1;
  };
  const rangeOk = (idx) => Number.isFinite(mins[idx]) && Number.isFinite(maxs[idx]) && maxs[idx] > mins[idx];
  const makeTarget = (idx, op, raw) => {
    const lo = mins[idx];
    const hi = maxs[idx];
    const half = (hi - lo) * 0.5;
    if (op === EMOTION_OP_SET) {
      // .exp3 的 Overwrite 给的是**参数单位的绝对值**（不是 0..1 比例）
      return { index: idx, op, a: clamp(finite(Number(raw), lo), lo, hi), lo, hi };
    }
    if (op === EMOTION_OP_MUL) {
      return { index: idx, op, a: clamp(finite(Number(raw), 1), 0, 4), lo, hi };
    }
    if (op === EMOTION_OP_ADD) {
      // 参数表里的 ADD 是「范围一半」的比例
      return { index: idx, op, a: finite(Number(raw), 0) * half, lo, hi };
    }
    // EMOTION_OP_ADDA：.exp3 的 Add 给的是参数单位绝对值
    return { index: idx, op, a: finite(Number(raw), 0), lo, hi };
  };

  // ① 模型自带表达式：名字 → 规范情绪（同一情绪只认第一个命中的 .exp3）
  const list = Array.isArray(expressions) ? expressions : [];
  const claim = Object.create(null);
  for (let e = 0; e < list.length; e++) {
    const exp = list[e];
    if (!exp || typeof exp.name !== 'string') continue;
    const emotion = normalizeLive2DEmotion(exp.name);
    if (!emotion || emotion === 'neutral') continue;
    if (claim[emotion] !== undefined) continue;
    claim[emotion] = e;
  }

  const byName = Object.create(null);
  for (const name of LIVE2D_EMOTIONS) {
    const plan = {
      name, available: false, source: 'none', expressionIndex: -1, expressionName: null, targets: [], missing: [],
    };
    if (name === 'neutral') {
      plan.available = true;
      byName[name] = plan;
      continue;
    }
    // ② 表达式优先
    const exprIdx = claim[name];
    if (exprIdx !== undefined) {
      const exp = list[exprIdx];
      const params = Array.isArray(exp.params) ? exp.params : [];
      const exprMissing = [];
      for (let p = 0; p < params.length; p++) {
        const item = params[p];
        if (!item || typeof item.id !== 'string') continue;
        const idx = lookup([item.id]);
        if (idx < 0 || !rangeOk(idx)) {
          exprMissing.push(item.id);
          continue;
        }
        const blendOp = emotionBlendOp(item.blend);
        plan.targets.push(makeTarget(idx, blendOp === EMOTION_OP_ADD ? EMOTION_OP_ADDA : blendOp, item.value));
      }
      if (plan.targets.length > 0) {
        plan.available = true;
        plan.source = 'expression';
        plan.expressionIndex = exprIdx;
        plan.expressionName = exp.name;
        byName[name] = plan;
        continue;
      }
      plan.targets.length = 0; // 表达式参数在本模型一个都不存在 → 回退通用参数
    }
    // ③ 通用参数兜底
    const specs = EMOTION_PARAM_SPECS[name] || [];
    for (let s = 0; s < specs.length; s++) {
      const spec = specs[s];
      const idx = lookup(EMOTION_PARAM_GROUPS[spec[0]]);
      if (idx < 0 || !rangeOk(idx)) {
        plan.missing.push(spec[0]);
        continue;
      }
      const op = spec[2] === 'set' ? EMOTION_OP_SET : spec[2] === 'mul' ? EMOTION_OP_MUL : EMOTION_OP_ADD;
      // 参数表里的 `set` 值是 0..1 的范围分数 → 换算成绝对参数值再交给 makeTarget
      const raw = op === EMOTION_OP_SET
        ? mins[idx] + (maxs[idx] - mins[idx]) * clamp(finite(Number(spec[1]), 0), 0, 1)
        : spec[1];
      plan.targets.push(makeTarget(idx, op, raw));
    }
    if (plan.targets.length > 0) {
      plan.available = true;
      plan.source = 'parameters';
    }
    byName[name] = plan;
  }
  return { order: LIVE2D_EMOTIONS.slice(), byName };
}

/** 情绪配置（构造参数 `emotion: { holdSec, smoothSec }`）→ 运行时默认值（钳到安全范围） */
function buildEmotionConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    holdSec: clamp(finite(Number(src.holdSec), LIVE2D_EMOTION_DEFAULTS.holdSec), 0, 600),
    smoothSec: clamp(finite(Number(src.smoothSec), LIVE2D_EMOTION_DEFAULTS.smoothSec), 0.02, 5),
  };
}

export class Live2DAdapter extends RendererAdapter {
  constructor(options = {}) {
    super();
    /** 用户真正传进来的选项（不含我们的默认值）——「隐蔽参数」只认它，默认值不算开启 */
    this.rawOptions = options && typeof options === 'object' ? options : {};
    this.options = {
      corePath: DEFAULT_CORE_PATH,
      model3Path: DEFAULT_MODEL_PATH,
      background: '#0b0f16',
      // 遮罩实现：'offscreen'（默认，对照官方 Cubism 4/5 的离屏贴图遮罩）/
      //            'stencil'（1 bit 模板，旧实现）/ 'none'（不裁切，排障用）。
      // 真正的降级判定在渲染器里（上下文能力协商），这里只是「想要哪个」。
      maskMode: 'offscreen',
      ...this.rawOptions,
    };

    this.canvas = null;
    this.ctx = null;
    this.canvasMode = 'none';   // 'none' | '2d' | 'submit-only'（allowNo2d：canvas 被 WebGL 占用）
    this._no2d = false;
    this._warnedNo2dRender = false;
    this.width = 800;
    this.height = 1000;
    this.dpr = 1;

    this.loaded = false;
    this.disposed = false;
    this.bundle = null;

    this.core = null;          // Live2DCubismCore 命名空间
    this.coreVersion = 0;
    this.moc = null;
    this.model = null;
    this.model3 = null;
    this.model3Path = '';
    this.corePath = '';        // 实际装载来源的展示串（path 是绝对路径，text/base64 是 inline:…）
    this.coreSourceType = null; // 'path' | 'text' | 'base64'
    this.coreSourceLabel = '';
    this.coreSourceInfo = null; // 本次 load 实际用的来源对象 {type, …}
    this.baseDir = '';
    this.texturePaths = [];
    this.textures = [];
    this.paramMap = [];
    this.paramMapOverrides = [];
    this.paramIndex = new Map();
    this.partIndex = new Map();   // Part id → 下标（pose3 用，load 时填一次）
    this.missingParams = new Set();
    this.mappingStats = {
      entries: 0,
      resolved: 0,
      unknown: 0,
      unknownIds: [],
      overriddenKeys: [],
      removedEntriesByOverride: 0,
      source: 'default',
    };
    this.unknownParamCount = 0;
    this.warnings = [];

    // ── 隐蔽参数：构造期先解析一次，让 getInfo() 在 load() 之前就能回答"启没启用" ──
    this.config = resolveLive2DConfig({ options: this.rawOptions });
    this.enabled = this.config.enabled;
    this.enabledSource = this.config.enabledSource;
    this.enabledBy = this.config.enabledBy;
    this.disabledReason = this.config.enabled ? null : 'no-config';

    this.time = 0;
    this.frames = 0;
    this.framesRendered = 0;
    this.framesSubmitted = 0;
    this.pose = { mouthOpen: 0, eyeOpen: 1, lookX: 0, lookY: 0, mood: 'neutral' };

    /** 只读参数副本（调试/测试用；复用对象避免每帧分配） */
    this.lastParams = Object.create(null);

    // ── 动作 / 物理 / 姿势（motions + physics + pose）──────────────────────────
    // 三个子系统都遵循同一条纪律：**解析与绑定只在 load**，每帧只做数字运算。
    /** 动作组：组名 → [{ file, motion, fadeIn, fadeOut }]（load 时填，之后只读） */
    this.motionGroups = Object.create(null);
    /** 组名列表（冷路径；playIdle / 排错用） */
    this.motionGroupNames = [];
    /** motion3 / physics3 / pose3 的加载与运行统计（load 后只读） */
    this.animStats = createAnimStats();
    /** physics3 求解器（null = 模型没物理/加载失败） */
    this.physics3 = null;
    /** 物理开关（默认开；`setPhysicsEnabled(false)` 后输出不再更新） */
    this.physicsEnabled = true;
    /** pose3 运行时（null = 模型没 pose/加载失败） */
    this.pose3 = null;
    /** 姿势开关（默认开；pose3.json 存在时生效） */
    this.poseEnabled = true;
    /**
     * 当前动作的播放状态（**复用对象**，热路径只改字段）。
     * `active=false` 时 `_updateMotion` 直接返回，不碰任何数组。
     */
    this._motion = {
      active: false,
      group: '',
      index: -1,
      motion: null,
      source: '',
      time: 0,
      duration: 0,
      loop: false,
      fadeIn: 0,
      fadeOut: 0,
      priority: 0,
      elapsed: 0,
      weight: 0,
      stopping: false,
      stopElapsed: 0,
      stopFadeOut: 0,
      finished: false,
      /** 动作曲线里「参数总线每帧不写」的参数下标（淡出时先复位到绑定姿势，见 _resetBindParams） */
      bindIdx: null,
      bindCount: 0,
      /** bindIdx 的复用缓冲（冷路径分配：playMotion 时按参数总量一次给足） */
      bindScratch: null,
    };
    /**
     * 待机（Idle）**底层**：动作结束 → 淡入 Idle，Idle 时间轴一直走（不回第 0 帧）。
     *
     * 为什么单独一层而不是复用 `_motion`：待机要能在一次性动作播放期间**继续走**，
     * 动作淡出时直接露出「当前时刻」的待机姿势（时间轴连续）。单槽位会把它重置到第 0 帧。
     *
     * 默认关闭：宿主页载入模型后调 `setAutoIdle(true)` 才生效；且只有**首尾无跳变**
     * 的 Idle 动作才会被采用（`_idleLoopSafe`）—— 首尾差 30° 的片段循环起来
     * 本身就是新的「抽回第 0 帧」，比不播更糟。
     */
    this._idleLayer = {
      armed: false,          // setAutoIdle(true)
      requireLoopSafe: true, // 只接受首尾无跳变的 Idle（setAutoIdle 第二参数可放宽）
      active: false,
      stopping: false,
      stopElapsed: 0,
      stopFadeOut: 0,
      motion: null,
      source: '',
      time: 0,
      duration: 0,
      loop: true,
      fadeIn: 0,
      elapsed: 0,
      weight: 0,
      /** 循环回绕交叉淡化（秒）与进度 */
      wrapFade: DEFAULT_MOTION_STOP_FADE,
      wrapActive: false,
      wrapElapsed: 0,
      bindIdx: null,
      bindCount: 0,
      bindScratch: null,
      loopSafe: false,
    };
    /** 绑定姿势（load 后填：Core 参数默认值）；动作淡出时按它做插值基底 */
    this._bindParams = null;
    /** 哪些参数每帧由 `_applyParameters()` 写（这些参数淡出时不能被复位成默认值） */
    this._mappedParamMask = null;
    /** `_collectBindIdx` 的去重标记（参数总量大小的复用数组） */
    this._bindSeen = null;
    /** playIdle() 的轮播游标（冷路径） */
    this._idleCursor = 0;
    // ── 程序化待机（src/anim/live2d-idle.js）──────────────────────────────────
    // 默认 **关**（保守默认，保持既有行为/测试逐帧不变）；宿主页 load 后调
    // `setIdleEnabled(true)` 才启用。`options.idle` / `load({ idle })` 可给整套动作参数
    // （见 docs/LIVE2D_RUNTIME.md「程序化待机」）。切卡时 enabled/blend/options 保留。
    this._procIdleConfig = { enabled: false, blend: 1, options: {} };
    this._mergeProcIdleConfig(own(this.rawOptions, 'idle'));
    /** Live2DIdle 实例（load 时按模型参数创建；null = 未加载/初始化失败） */
    this._procIdle = null;
    /** 每帧传给 Live2DIdle.update 的复用上下文（热路径零分配） */
    this._idleCtx = { mood: 'neutral', speaking: false, eyeBlink: 1, motionWeight: 0 };
    /** 上一帧程序化待机写了几条参数（统计/调试） */
    this._idleChanged = 0;
    /** 指针目标（load 前也可设置，模块建好后转发） */
    this._procIdlePointerX = 0;
    this._procIdlePointerY = 0;
    this._procIdlePointerActive = false;
    // ── 语义情绪 / 表情（setEmotion，2026-12-15）──────────────────────────────
    // 全部在 load 时按模型建计划/分配数组；热路径只改标量与预分配数组。
    /** 情绪默认参数（构造参数 emotion 可覆盖） */
    this._emotionConfig = buildEmotionConfig(own(this.rawOptions, 'emotion'));
    /** .exp3.json 解析结果：[{ name, file, params: [{ id, value, blend }] }]（load 时填） */
    this._expressions = [];
    /** buildLive2DEmotionPlans 的结果（load 后非空；null = 未加载） */
    this._emotionPlans = null;
    /**
     * 当前情绪运行时（复用对象，热路径只改标量）：
     * name=当前显示的情绪（衰减完回 neutral）；requested=最近一次请求；
     * plan=当前计划（null=无）；weight=当前权重（0..1）；target=目标权重；holdRemaining=保持剩余秒数。
     */
    this._emotion = {
      name: 'neutral', requested: 'neutral', plan: null, weight: 0, target: 0,
      holdRemaining: 0, holdSec: 0, smoothSec: this._emotionConfig.smoothSec,
    };
    /** 上一帧情绪写过的参数下标与基准值（帧开始倒序 revert；load 时按最大目标数分配） */
    this._emotionAppliedIdx = null;
    this._emotionSaved = null;
    this._emotionAppliedCount = 0;
    /** 上一帧情绪改写的参数条数（诊断） */
    this._emotionChanged = 0;
    /** 情绪请求/加载统计（冷路径写，热路径只读标量） */
    this.emotionStats = {
      changes: 0,        // setEmotion 成功切换次数（含 neutral）
      cleared: 0,        // setEmotion('neutral') / clearEmotion 次数
      skipped: 0,        // 情绪有效但本模型无任何可写目标（优雅跳过）
      missed: 0,         // 无法识别的情绪名
      decays: 0,         // 保持到期 → 自动回 neutral 的次数
      expressionFiles: 0,
      expressionLoaded: 0,
      expressionFailed: 0,
      expressionParams: 0,
      paramFallbacks: 0, // 当前计划里走「通用参数兜底」的情绪数
    };
    /** 动画阶段耗时（**复用对象**；profile 打开时每帧原地写，零分配） */
    this._animProfile = {
      applyParamsMs: 0,
      motionMs: 0,
      overrideMs: 0,
      idleMs: 0,
      physicsMs: 0,
      poseMs: 0,
      coreUpdateMs: 0,
      motionCurvesApplied: 0,
    };
    /** 上一帧物理输出的最大变化量（脏帧判定；0 = 物理已静）
     *  物理仍在收敛时不能整帧跳过，否则头发/裙摆会“冻住”。 */
    this._physicsDelta = 0;
    /** 上一帧 pose 改动的透明度条目数（脏帧判定） */
    this._poseChanged = 0;
    /** 上一帧「动作后输入覆盖」改写了几条参数（口型/眨眼/视线赢过动作的直接证据） */
    this._overrideChanged = 0;
    /** 动作曲线写参数的下标表（load 时按当前动作切引用；热路径只读） */
    this._motionValues = null;

    this.renderStats = {
      drawables: 0,
      drawn: 0,
      skippedInvisible: 0,
      skippedTransparent: 0,
      skippedNoTexture: 0,
      skippedMasked: 0,      // 遮罩数据不可用（masks 为空/越界）而跳过（降级路径）
      masked: 0,            // 真正带遮罩画出来的 drawable 数（Canvas2D=clip，WebGL=stencil）
      maskInverted: 0,      // 真正画成反向遮罩的源个数（masks 负索引 / csmIsInvertedMaskBit）
      triangles: 0,
      offscreenSkips: 0,
      unknownBlend: 0,
      culled: 0,            // 视口剔除掉的 drawable（性能优化新增，单独计数）
      visible: 0,           // 通过可见性/透明度/贴图/剔除后真正进入绘制的 drawable 数
      framesSubmitted: 0,   // submitMesh 出去的帧数（与 Canvas2D 的 framesRendered 分开算）
      gpuRejected: 0,       // GPU 直连模式下被渲染器拒收的 mesh 数（缺纹理/NDC 剔除/容量）
    };
    this._renderOrderCache = null;
    this._warnedNo2dTransform = false;
    this._warnedUnknownBlend = false;

    // ── 性能层状态：全部在冷路径（构造 / load）分配一次，热路径只改数字、不 new ──
    this.perf = {
      idleFps: LIVE2D_PERF_DEFAULTS.idleFps,
      dprMax: LIVE2D_PERF_DEFAULTS.dprMax,
      skipUnchanged: LIVE2D_PERF_DEFAULTS.skipUnchanged,
      cull: LIVE2D_PERF_DEFAULTS.cull,
      profile: LIVE2D_PERF_DEFAULTS.profile,
    };
    this.perfSource = 'default';
    this._idleIntervalMs = 0;

    this._allocStats = {
      hotAllocs: 0,        // 热路径显式分配计数：新增分配必须调用 _noteAlloc()，应该恒为 0
      hotAllocSites: 0,
      updateFrames: 0,
      renderFrames: 0,
      submittedFrames: 0,
      staticCacheBuilds: 0,
      sequenceBuilds: 0,
      sequenceReuses: 0,
      poolAllocations: 0,  // 帧池扩容次数（稳态必须为 0）
      skippedDirty: 0,
      idleThrottled: 0,
    };
    this._dirty = true;          // 需要重绘（参数/姿态/尺寸/配置变化）
    this._idle = false;          // 上一帧输入参数完全没变（idleFps 降帧的依据）
    this._lastRenderNow = 0;
    this._pendingCoreUpdateMs = 0;
    this._hasTimeDrivenMotion = false; // 有 breath 映射时「动画永远在动」，不能整帧跳过

    this._view = { scale: 1, offsetX: 0, offsetY: 0, left: 0, right: 1, bottom: 0, top: 1 };
    this._cache = null;
    this._framePool = null;
    this._paramPlan = null;
    this._textureInfo = [];
    this._utils = null;
    this._flatColors = null;

    // 帧耗时环形缓冲：4 个 double / 帧，预分配后热路径只写数组元素
    this._profileRingSize = LIVE2D_PERF_DEFAULTS.profileRing;
    this._profileRing = new Float64Array(this._profileRingSize * 4);
    this._profileHead = 0;
    this._profileCount = 0;
    this._profileFrame = 0;
    this._profileSample = {
      coreUpdateMs: 0,
      readVertsMs: 0,
      submitMs: 0,
      totalMs: 0,
      frames: 0,
      ringSize: this._profileRingSize,
    };
    this._profileScratch = new Float64Array(this._profileRingSize); // profileStats() 的排序暂存（冷路径）

    // 与 WebGL 渲染器对接用的池化对象：每帧复用同一个对象，sink 必须同步消费
    this._meshCmd = {
      drawableIndex: 0,
      drawOrder: 0,
      textureIndex: 0,
      texture: null,
      positions: null,
      uvs: null,
      indices: null,
      vertexCount: 0,
      indexCount: 0,
      opacity: 1,
      blend: 0,
      blendMode: 'normal',
      maskCount: 0,
      maskIndices: null,
      textureWidth: 0,
      textureHeight: 0,
      uvFlipY: true,       // Core 的 UV 是 V-up（OpenGL 习惯），WebGL 上传纹理时注意翻转
      modelUnits: true,    // positions 是模型单位（Y 向上），不是像素
      bboxX0: 0,
      bboxY0: 0,
      bboxX1: 0,
      bboxY1: 0,
    };
    this._sinkFrame = {
      width: 0,
      height: 0,
      dpr: 1,
      scale: 1,
      offsetX: 0,
      offsetY: 0,
      background: '#0b0f16',
      frames: 0,
      drawables: 0,
    };

    // ── 面向 WebGL 渲染器（src/render/webgl.js）的直连模式 ──
    // 该渲染器要求 positions 是 **NDC**、texture 是 registerTexture 返回的记录/key，
    // 所以这里给每个 drawable 预分配一块 NDC 位置缓冲（稳定复用），load 时注册纹理一次。
    this._gpuSink = null;
    this._gpuModelId = 0;
    this._gpuIds = null;          // Int32Array(count)：稳定 mesh id（renderer 的拓扑缓存键）
    this._gpuNdc = [];            // 每个 drawable 一块 Float32Array(vertexCount*2)
    this._gpuTextureKeys = [];    // 贴图下标 → registerTexture 的 key/记录
    this._gpuMaskLists = [];      // drawable → 池化遮罩源列表（null = 无遮罩）
    this._gpuMaskIds = null;      // Int32Array(count)：遮罩源 id（负数命名空间）
    this._gpuMaskStamp = null;    // Int32Array(count)：本帧写过 NDC 的标记（遮罩源同帧保证）
    this._gpuFrameStamp = 0;
    // 遮罩实现（'offscreen' | 'stencil' | 'none'）的「想要值 / 实际生效值」缓存：
    // 每帧只在变化时推给渲染器，稳态帧零调用。
    this._appliedMaskMode = null;
    this._appliedMaskModeEffective = null;
    this.maskModeEffective = 'offscreen';
    this._backgroundRgba = [0.043, 0.059, 0.086, 1]; // #0b0f16
  }

  get name() {
    return 'live2d';
  }

  // ───────────────────────────── 生命周期 ─────────────────────────────

  /**
   * 初始化。
   *
   * @param {{canvas:any,width?:number,height?:number,dpr?:number,allowNo2d?:boolean}} options
   *   `allowNo2d: true` 用于「同一个 canvas 已经被 WebGL 渲染器占用」的场景：
   *   浏览器里一个 canvas 只能拿到一种上下文（先 `getContext('webgl2')` 之后就永远拿不到 2d），
   *   所以这时适配器只做 Core 求值 + `submitMesh()` 提交，不再持有 Canvas2D 上下文，
   *   `render()` 自动变成 no-op（不崩）。默认 false：拿不到 2d 上下文仍然抛可读错误
   *   （既不白屏也不静默降级）。见 docs/PERF_KIRIN.md §8.1。
   */
  async init({ canvas, width, height, dpr, allowNo2d = false } = {}) {
    if (this.disposed) throw new Error('Live2DAdapter.init: 实例已 dispose');
    if (!canvas || typeof canvas.getContext !== 'function') {
      throw new Error('Live2DAdapter.init: 需要带 getContext 的 canvas（无头测试请传 mock canvas）');
    }
    let ctx = null;
    let getCtxError = null;
    try {
      ctx = canvas.getContext('2d');
    } catch (err) {
      getCtxError = err;
    }
    if (!ctx && allowNo2d !== true) {
      if (getCtxError) {
        throw new Error(`Live2DAdapter.init: getContext('2d') 抛错: ${getCtxError && getCtxError.message ? getCtxError.message : getCtxError}`);
      }
      throw new Error(
        "Live2DAdapter.init: canvas 没有 2d 上下文（同一个 canvas 若已给 WebGL 渲染器用，"
        + '请传 allowNo2d: true 走 submitMesh 路径；详见 docs/PERF_KIRIN.md §8.1）',
      );
    }

    this.canvas = canvas;
    this.ctx = ctx;
    this.canvasMode = ctx ? '2d' : 'submit-only';
    this._no2d = ctx === null;
    // dpr 上限：调用方显式给了就尊重（但仍受 dprMax 钳制），没给就按 devicePixelRatio 推
    this.dpr = this._capDpr(dpr === undefined ? this._deviceDpr() : positive(dpr, 1));
    const fallbackW = positive(canvas.width, 0) ? canvas.width / this.dpr : 800;
    const fallbackH = positive(canvas.height, 0) ? canvas.height / this.dpr : 1000;
    this._applySize(positive(width, fallbackW), positive(height, fallbackH));
    return this;
  }

  // ───────────────────────────── 性能配置 / 度量 ─────────────────────────────

  /**
   * 调整性能策略（可随时调用，立即生效）。
   * @param {{idleFps?:number, dprMax?:number, skipUnchanged?:boolean, cull?:boolean, profile?:boolean}} patch
   * @returns 当前生效配置（新对象，冷路径）
   */
  configurePerf(patch = {}) {
    if (patch === null || typeof patch !== 'object') return this.getPerf();
    if (patch.idleFps !== undefined) {
      const v = Number(patch.idleFps);
      this.perf.idleFps = Number.isFinite(v) && v > 0 ? Math.min(240, v) : 0;
      this._idleIntervalMs = this.perf.idleFps > 0 ? 1000 / this.perf.idleFps : 0;
    }
    if (patch.dprMax !== undefined) {
      const v = Number(patch.dprMax);
      if (Number.isFinite(v) && v > 0) this.perf.dprMax = Math.min(4, Math.max(0.5, v));
    }
    if (patch.skipUnchanged !== undefined) this.perf.skipUnchanged = patch.skipUnchanged === true;
    if (patch.cull !== undefined) this.perf.cull = patch.cull !== false;
    if (patch.profile !== undefined) this.perf.profile = patch.profile !== false;
    this.perfSource = 'configure';
    // dprMax 降低时立即钳制，并同步 canvas 后备缓冲尺寸
    const capped = this._capDpr(this.dpr);
    if (capped !== this.dpr) {
      this.dpr = capped;
      this._applySize(this.width, this.height);
    }
    this._dirty = true;
    return this.getPerf();
  }

  /** 当前性能配置（冷路径，新对象） */
  getPerf() {
    return {
      idleFps: this.perf.idleFps,
      dprMax: this.perf.dprMax,
      skipUnchanged: this.perf.skipUnchanged,
      cull: this.perf.cull,
      profile: this.perf.profile,
      dpr: this.dpr,
      devicePixelRatio: this._deviceDpr(),
      idleIntervalMs: this._idleIntervalMs,
      source: this.perfSource,
    };
  }

  /** 强制下一帧重绘（换贴图 / 改 zoom / 外部 canvas 尺寸变化后调用） */
  invalidate() {
    this._dirty = true;
    this._lastRenderNow = 0;
    return this;
  }

  /** `dpr = min(devicePixelRatio, dprMax)` 里的 devicePixelRatio（无则 1） */
  _deviceDpr() {
    const v = typeof globalThis.devicePixelRatio === 'number' ? globalThis.devicePixelRatio : 1;
    return positive(v, 1);
  }

  /** dpr 上限钳制（默认 dprMax = 2） */
  _capDpr(dpr) {
    return Math.min(positive(dpr, 1), this.perf.dprMax);
  }

  /**
   * 热路径分配记录钩子。
   * **新增任何热路径分配都必须调用它**（否则 allocStats 会失去意义）。
   * 当前实现里热路径没有任何分配，所以计数恒为 0；test/live2d-perf.mjs 会断言这一点，
   * 并用运行时 API 探针（Object.keys / sort / slice / map / filter / new Float32Array）
   * 与堆增长做交叉验证。
   */
  _noteAlloc(reason) {
    this._allocStats.hotAllocs++;
    this._allocStats.hotAllocSites++;
    return reason;
  }

  /**
   * 分配行为统计（冷路径读一次对象；热路径只改数字）。
   * 语义说明：
   *   - `hotAllocs` 只统计**适配器自己**在热路径里的显式分配（Core 内部的分配不算，
   *     也无法在这里拦到；那部分由 test/bench-live2d.mjs 的堆增长/GC 观测交叉验证）。
   *   - `staticCacheBuilds` 稳态应为 1，`sequenceBuilds` 稳态应为 1（drawOrders 不变时复用），
   *     `poolAllocations` 稳态应为 0。
   */
  get allocStats() {
    const s = this._allocStats;
    const pool = this._framePool;
    return {
      frames: this.frames,
      updateFrames: s.updateFrames,
      renderFrames: s.renderFrames,
      submittedFrames: s.submittedFrames,
      hotAllocs: s.hotAllocs,
      hotAllocSites: s.hotAllocSites,
      allocsPerFrame: s.renderFrames > 0 ? s.hotAllocs / s.renderFrames : 0,
      staticCacheBuilds: s.staticCacheBuilds,
      sequenceBuilds: s.sequenceBuilds,
      sequenceReuses: s.sequenceReuses,
      poolAllocations: s.poolAllocations,
      skippedDirty: s.skippedDirty,
      idleThrottled: s.idleThrottled,
      drawables: this.drawableCount,
      visible: pool ? pool.visibleCount : 0,
      culled: this.renderStats.culled,
      profileSamples: this._profileCount,
      gpuRenderer: this._gpuSink !== null,
    };
  }

  /**
   * 最近一帧的各阶段耗时（**同一个对象被原地更新**，别长期持有；零分配，HUD 可每帧读）。
   *   coreUpdateMs —— `_applyParameters()` + `model.update()`（Core 求值，含 WASM）
   *   readVertsMs  —— 读 `drawables.vertexPositions` + 包围盒/剔除 + 排序复用检查
   *   submitMs     —— Canvas2D 绘制调用（或 submitMesh 的 sink 调用）
   *   totalMs      —— `coreUpdateMs + 本帧 render 墙钟`（整帧 CPU 侧）
   * 数值为 0 表示 `configurePerf({ profile: false })` 或还没跑过帧。
   */
  get profile() {
    return this._profileSample;
  }

  /**
   * 环形缓冲聚合统计（均值 / P50 / P95 / 最大值）。冷路径：会分配一个结果对象。
   * @returns {{coreUpdateMs:object, readVertsMs:object, submitMs:object, totalMs:object, frames:number, ringSize:number}}
   */
  profileStats() {
    const n = this._profileCount;
    const ring = this._profileRing;
    const scratch = this._profileScratch;
    const pick = (offset) => {
      for (let i = 0; i < n; i++) scratch[i] = ring[i * 4 + offset];
      const view = scratch.subarray(0, n); // 冷路径：这里允许一个对象
      view.sort();
      let sum = 0;
      for (let i = 0; i < n; i++) sum += view[i];
      return {
        samples: n,
        avg: n > 0 ? sum / n : 0,
        p50: n > 0 ? view[Math.min(n - 1, Math.floor(n * 0.5))] : 0,
        p95: n > 0 ? view[Math.min(n - 1, Math.floor(n * 0.95))] : 0,
        max: n > 0 ? view[n - 1] : 0,
      };
    };
    return {
      coreUpdateMs: pick(0),
      readVertsMs: pick(1),
      submitMs: pick(2),
      totalMs: pick(3),
      frames: this._profileFrame,
      ringSize: this._profileRingSize,
    };
  }

  /** 清空帧耗时环形缓冲（基准测试分轮统计用） */
  resetProfile() {
    this._profileHead = 0;
    this._profileCount = 0;
    this._profileFrame = 0;
    this._pendingCoreUpdateMs = 0;
    const s = this._profileSample;
    s.coreUpdateMs = 0;
    s.readVertsMs = 0;
    s.submitMs = 0;
    s.totalMs = 0;
    s.frames = 0;
    return this;
  }

  /** 写环形缓冲（热路径：只做数组下标赋值，不拼接字符串） */
  _recordProfile(coreMs, readMs, submitMs, renderMs) {
    if (this.perf.profile !== true) return;
    const totalMs = coreMs + renderMs;
    const base = this._profileHead * 4;
    const ring = this._profileRing;
    ring[base] = coreMs;
    ring[base + 1] = readMs;
    ring[base + 2] = submitMs;
    ring[base + 3] = totalMs;
    this._profileHead = (this._profileHead + 1) % this._profileRingSize;
    if (this._profileCount < this._profileRingSize) this._profileCount++;
    this._profileFrame++;
    const s = this._profileSample;
    s.coreUpdateMs = coreMs;
    s.readVertsMs = readMs;
    s.submitMs = submitMs;
    s.totalMs = totalMs;
    s.frames = this._profileFrame;
  }

  /** 静态缓存概览（调试 / 测试用；冷路径） */
  get staticCache() {
    const c = this._cache;
    if (!c) return null;
    return {
      builds: c.builds,
      drawables: c.count,
      cachedArrays: {
        uvs: c.uvs.length,
        indices: c.indices.length,
        drawOrders: c.drawOrders.length,
        maskCounts: c.maskCounts.length,
        textureIndices: c.textureIndices.length,
        vertexCounts: c.vertexCounts.length,
        indexCounts: c.indexCounts.length,
        blendModes: c.blendModes.length,
        constantFlags: c.constantFlags.length,
        ids: c.ids.length,
      },
      bboxBytes: c.bbox.byteLength,
      refreshedPerFrame: ['vertexPositions', 'opacities', 'dynamicFlags'],
    };
  }

  /**
   * 解析「隐蔽参数」配置，并把结果同步到实例字段（getInfo / getStats 都读这里）。
   * 纯解析，不加载任何资源；不可用的配置只变成 warnings / configError，不抛错。
   */
  _resolveConfig(bundle = {}) {
    const config = resolveLive2DConfig({ options: this.rawOptions, bundle });
    this.config = config;
    this.enabled = config.enabled;
    this.enabledSource = config.enabledSource;
    this.enabledBy = config.enabledBy;
    for (const warning of config.warnings) {
      if (!this.warnings.includes(warning)) this.warnings.push(warning);
    }
    return config;
  }

  async load(bundle = {}) {
    if (this.disposed) throw new Error('Live2DAdapter.load: 实例已 dispose');
    this.bundle = bundle || {};
    this.warnings = [];
    // 程序化待机：load 允许用 bundle.idle 覆盖配置；旧模型实例作废（建新模型时重建）
    this._mergeProcIdleConfig(own(this.bundle, 'idle'));
    this._procIdle = null;
    this._idleChanged = 0;
    this._procIdlePointerX = 0;
    this._procIdlePointerY = 0;
    this._procIdlePointerActive = false;
    // 情绪：换模型后按新模型的参数/表达式重建（load 末尾由 _buildStaticCache → _setupEmotion 完成）
    this._expressions = [];
    this._emotionPlans = null;
    this._emotionAppliedCount = 0;
    this._emotionChanged = 0;
    this._emotion.name = 'neutral';
    this._emotion.requested = 'neutral';
    this._emotion.plan = null;
    this._emotion.weight = 0;
    this._emotion.target = 0;
    this._emotion.holdRemaining = 0;

    // 0) 隐蔽参数：**默认关闭**。没有启用配置时给可读错误，不加载 Core、不读文件、不崩。
    const config = this._resolveConfig(this.bundle);
    if (!config.enabled) {
      this.disabledReason = config.coreSourceError || config.configError || 'no-config';
      throw createNotEnabledError(config);
    }
    this.disabledReason = null;
    if (config.coreSourceError) {
      const err = new Error(
        `Live2D 配置不合法：coreSource 无效（${config.coreSourceError}）。`
        + '支持 { type: "path" | "text" | "base64", … }；详见 docs/LIVE2D_RUNTIME.md「启用方式（隐蔽参数）」。',
      );
      err.code = 'LIVE2D_BAD_CORE_SOURCE';
      throw err;
    }
    if (config.paramMapError) {
      const err = new Error(
        `Live2D 配置不合法：${config.paramMapError}。`
        + 'paramMap 只覆盖给出的键，例如 { lookX: ["ParamAngleX"], lookY: ["ParamAngleY"] }；'
        + '详见 docs/LIVE2D_RUNTIME.md「启用方式（隐蔽参数）」。',
      );
      err.code = 'LIVE2D_BAD_PARAM_MAP';
      throw err;
    }
    if (config.configError) this.warnings.push(config.configError);

    if (!this.ctx && !this._no2d) throw new Error('Live2DAdapter.load: 必须先 init()');

    const coreSource = config.coreSource || { type: 'path', path: this.options.corePath };
    this.coreSourceInfo = coreSource;
    const model3Path = this.bundle.model3Path || this.options.model3Path;
    const baseDir = this.bundle.baseDir
      || dirnameOf(model3Path)
      || '.';

    // 1) Core：不分发，只加载；加载失败给可读提示（CONTENT-POLICY §3：不崩、不白屏）
    try {
      const core = await loadCubismCore(coreSource, {
        timeoutMs: this.bundle.coreTimeoutMs,
        forceReload: this.bundle.forceCoreReload === true || this.rawOptions.forceCoreReload === true,
      });
      this.core = core.ns;
      this.coreVersion = core.version;
      this.coreSourceLabel = core.source;
      this.coreSourceType = core.type || core.kind;
      this.coreReadyMs = core.readyMs;
      this.corePath = core.source;
    } catch (err) {
      throw new Error(
        'Live2D 后端加载失败：需要 Live2D Cubism Core 运行时。'
        + '引擎不分发 Core，请自行从 Live2D 官网获取 live2dcubismcore.min.js 并放到 assets/live2d-core/'
        + `（详见 docs/LIVE2D_RUNTIME.md）。Core 来源：${describeCoreSource(coreSource)}。`
        + `原始错误：${err && err.message ? err.message : err}`,
      );
    }

    // 2) model3.json：拿到 Moc / Textures / Groups；Physics / Pose / Motions 在 3.5) 里自动加载
    const { readText } = await this._io();
    let model3Json;
    try {
      this.model3Path = model3Path;
      this.baseDir = baseDir;
      const text = await readText(model3Path);
      model3Json = JSON.parse(text);
    } catch (err) {
      throw new Error(`Live2D 后端加载失败：读不到/解析不了 model3.json（${model3Path}）：${err && err.message ? err.message : err}`);
    }
    if (!model3Json || !model3Json.FileReferences || typeof model3Json.FileReferences.Moc !== 'string') {
      throw new Error(`Live2D 后端加载失败：model3.json 缺少 FileReferences.Moc（${model3Path}）`);
    }
    this.model3 = model3Json;

    const fileRefs = model3Json.FileReferences;
    this.texturePaths = Array.isArray(fileRefs.Textures) ? fileRefs.Textures.slice() : [];
    // 动画类引用。字段名 `ignoredRefs` 是历史命名（以前只读不应用），保留以兼容外部读取；
    // 现在 Physics / Pose / Motions 都在 `_loadAnimationRefs()` 里真正加载，结果见 `animStats`。
    this.ignoredRefs = {
      Physics: fileRefs.Physics || null,
      Pose: fileRefs.Pose || null,
      Motions: fileRefs.Motions || null,
      UserData: fileRefs.UserData || null,
      DisplayInfo: fileRefs.DisplayInfo || null,
    };

    // 3) moc3 → Moc → Model
    const { readBinary } = await this._io();
    let mocBytes;
    try {
      mocBytes = await readBinary(this._resolveAsset(fileRefs.Moc, baseDir));
    } catch (err) {
      throw new Error(`Live2D 后端加载失败：读不到 moc3 文件 ${this._resolveAsset(fileRefs.Moc, baseDir)}：${err && err.message ? err.message : err}`);
    }
    const arrayBuffer = mocBytes.buffer.slice(mocBytes.byteOffset, mocBytes.byteOffset + mocBytes.byteLength);
    let moc;
    try {
      moc = this.core.Moc.fromArrayBuffer(arrayBuffer);
    } catch (err) {
      throw new Error(`Live2D 后端加载失败：Core 解析 moc3 抛错：${err && err.message ? err.message : err}`);
    }
    if (!moc) {
      throw new Error(
        'Live2D 后端加载失败：moc3 解析返回 null。常见原因：Core 版本低于 moc3 版本（请换新版 Core）或文件损坏。',
      );
    }
    let model;
    try {
      model = this.core.Model.fromMoc(moc);
    } catch (err) {
      moc._release?.();
      throw new Error(`Live2D 后端加载失败：Core 创建 Model 抛错：${err && err.message ? err.message : err}`);
    }
    if (!model) {
      moc._release?.();
      throw new Error('Live2D 后端加载失败：Model.fromMoc 返回 null');
    }
    this.moc = moc;
    this.model = model;

    const parameters = model.parameters;
    this.parameterCount = parameters.count;
    this.paramIndex.clear();
    for (let i = 0; i < parameters.count; i++) this.paramIndex.set(parameters.ids[i], i);

    // 参数映射：bundle.params（卡片，整体替换/按通道覆盖）→ 再叠 paramMap（隐蔽参数，只覆盖给出的键）
    this.missingParams.clear();
    let built;
    try {
      built = buildParamMapWithOverrides(model3Json, {
        params: this.bundle.params,
        paramMap: config.paramMap,
      });
    } catch (err) {
      throw new Error(`Live2D 后端加载失败：参数映射不合法：${err && err.message ? err.message : err}`);
    }
    this.paramMap = built.map;
    this.paramMapOverrides = built.overriddenKeys.slice();

    // 映射到模型里不存在的参数：**跳过并计数**，不报错（模型千差万别，硬报错等于不可用）
    const unknownIds = [];
    for (const entry of this.paramMap) {
      if (!this.paramIndex.has(entry.to)) {
        this.missingParams.add(entry.to);
        unknownIds.push(entry.to);
      }
    }
    this.mappingStats = {
      entries: this.paramMap.length,
      resolved: this.paramMap.length - unknownIds.length,
      unknown: unknownIds.length,
      unknownIds: unknownIds.slice(),
      overriddenKeys: built.overriddenKeys.slice(),
      removedEntriesByOverride: built.removedEntries || 0,
      source: Array.isArray(this.bundle.params) ? 'params:array'
        : this.bundle.params ? 'params:object'
          : built.overriddenKeys.length ? 'paramMap' : 'default',
    };
    this.unknownParamCount = this.mappingStats.unknown;
    if (this.missingParams.size) {
      this.warnings.push(`以下映射参数在模型里找不到，已跳过：${Array.from(this.missingParams).join(', ')}`);
    }

    const drawables = model.drawables;
    this.drawableCount = drawables.count;
    this.partCount = model.parts.count;
    this.offscreenCount = model.offscreens ? model.offscreens.count : 0;

    // 部件索引：pose3 把 Part id 解析成 `parts.opacities` 的下标（load 一次，热路径不查）
    this.partIndex.clear();
    const partsAccess = model.parts;
    for (let i = 0; i < partsAccess.count; i++) this.partIndex.set(partsAccess.ids[i], i);

    // 3.5) 动作 / 物理 / 姿势：按 model3.json 的 Motions / Physics / Pose 自动加载。
    //      任何一项失败都只是「少一个能力」+ stats 计数 + 一条 warning，绝不让整个模型加载失败。
    await this._loadAnimationRefs(fileRefs, baseDir, model);
    // 3.6) 表情文件（FileReferences.Expressions → .exp3.json）：只读进内存，
    //      绑参数/建情绪计划在 _buildStaticCache → _setupEmotion 里完成；失败同样只降级。
    await this._loadExpressions(fileRefs, baseDir);

    // 4) 贴图：浏览器用 Image；node 只能用调用方注入的图片（node 没有 Image/PNG 解码）
    this.textures = await this._loadTextures(this.texturePaths, baseDir);

    // 5) 先 update 一次，让 Core 算出第一帧网格（否则 vertexPositions 全是初值 0）
    this.model.update();

    // 6) 静态信息缓存 + 参数计划 + 帧池：uv/indices/drawOrders/maskCounts/... 只在这里读一次，
    //    之后每帧只刷新 vertexPositions / opacities / dynamicFlags（见 _planFrame）
    this._utils = this.core.Utils || null;
    this._buildStaticCache();
    this.loaded = true;
    this._dirty = true;
    return this;
  }

  /**
   * 不抛错的 `load()` 包装：给"加载失败也要继续跑别的卡片"的场景（引擎降级、ArkTS 侧）。
   * 返回 `{ ok, enabled, disabled, loaded, error }`；未启用时 `disabled === true`。
   */
  async tryLoad(bundle = {}) {
    try {
      await this.load(bundle);
      return { ok: true, enabled: this.enabled !== false, disabled: false, loaded: !!this.loaded, error: null };
    } catch (error) {
      return {
        ok: false,
        enabled: this.enabled !== false,
        disabled: !!(error && error.code === LIVE2D_NOT_ENABLED_CODE),
        loaded: false,
        error,
      };
    }
  }

  /**
   * 推进一步：参数平滑 → Core 求值。
   *
   * 热路径版本（零分配）：
   *   - 不再每帧 `new target = {...}`：目标值只用标量局部变量；
   *   - 不再每帧 `Object.keys(p)`（每帧一个数组）与 `follow = (tau) => …`（每帧一个闭包）；
   *   - 参数映射在 load() 时已编译成纯数字计划（_paramPlan），_applyParameters 里不查 Map、不比字符串。
   * 同时做脏帧/idle 判定：输入参数与姿态都没变 → `_idle = true`，供 render()/submitMesh() 降帧。
   */
  update(dtMs, params) {
    if (this.disposed || !this.loaded) return;
    const dt = Math.min(100, Math.max(0, finite(dtMs, 0)));
    this.time += dt / 1000;
    this.frames++;
    this._allocStats.updateFrames++;

    const p = params || EMPTY_PARAMS;
    // 目标值：标量运算（眼 blink 语义 = 睁眼程度 1=睁，正好是 ParamEyeLOpen 的语义）
    const mouthTarget = clamp01(finite(p.mouthOpen, 0));
    const eyeTarget = clamp01(finite(p.eyeBlink, 1));
    const lookXTarget = clamp(finite(p.lookX, 0), -1, 1);
    const lookYTarget = clamp(finite(p.lookY, 0), -1, 1);
    // MOOD_TABLE 是普通对象字面量：'constructor' 等原型键会冒充合法 mood。MOOD_INDEX 是
    // null 原型白名单（与 MOOD_TABLE 同键），只认它的自有键。
    const moodTarget = typeof p.mood === 'string' && MOOD_INDEX[p.mood] !== undefined ? p.mood : 'neutral';

    // 只读参数副本：逐键比较（不 Object.keys），只写变化的键，稳态不新增属性
    const lp = this.lastParams;
    let inputChanged = false;
    for (const key in p) {
      if (!Object.prototype.hasOwnProperty.call(p, key)) continue;
      const next = p[key];
      if (lp[key] !== next) {
        inputChanged = true;
        lp[key] = next;
      }
    }
    lp.mouthOpen = mouthTarget;
    lp.eyeBlink = eyeTarget;

    // 指数平滑：内联（不每帧创建闭包）
    const pose = this.pose;
    const prevMouth = pose.mouthOpen;
    const prevEye = pose.eyeOpen;
    const prevLookX = pose.lookX;
    const prevLookY = pose.lookY;
    const prevMood = pose.mood;
    const kMouth = 1 - Math.exp(-dt / 30);
    const kEye = 1 - Math.exp(-dt / 16);
    const kLook = 1 - Math.exp(-dt / 55);
    pose.mouthOpen = prevMouth + (mouthTarget - prevMouth) * kMouth;
    pose.eyeOpen = prevEye + (eyeTarget - prevEye) * kEye;
    pose.lookX = prevLookX + (lookXTarget - prevLookX) * kLook;
    pose.lookY = prevLookY + (lookYTarget - prevLookY) * kLook;
    pose.mood = moodTarget;

    const poseChanged = moodTarget !== prevMood
      || Math.abs(pose.mouthOpen - prevMouth) > 1e-6
      || Math.abs(pose.eyeOpen - prevEye) > 1e-6
      || Math.abs(pose.lookX - prevLookX) > 1e-6
      || Math.abs(pose.lookY - prevLookY) > 1e-6;
    this._idle = !inputChanged && !poseChanged;
    if (!this._idle) this._dirty = true;

    // Core 求值：coreUpdateMs = 参数写入 + 动作 + 输入覆盖 + 程序化待机 + 物理 + 姿势 + model.update()
    // 每帧顺序对齐 Cubism（官方 updater：Motion → EyeBlink → Drag/look → Breath → Physics
    // → LipSync → Pose；本引擎把 LipSync 提到 Physics 之前——嘴不是物理输入，结果等价）：
    //   ① 参数（口型/眨眼/视线/情绪/呼吸，_applyParameters）
    //   ② motion 覆盖（读 ① 写完的参数作为 base，按淡入淡出权重混合）
    //   ②.5 输入覆盖（口型/眨眼/视线再写一次，**必须赢过动作**；见 _applyInputOverrides）
    //   ②.75 程序化待机（live2d-idle.js）：叠在物理之后的最终姿势上；显式动作权重让位
    //   ③ physics 求解（读最终参数值 —— 动作/视线带动的角度会驱动头发/裙摆）
    //   ④ pose 部件互斥
    //   ⑤ Core update（网格求值）
    const profiling = this.perf.profile === true;
    const dtSeconds = dt / 1000;
    // 先撤销上一帧程序化待机写入的偏移，让参数基准（bus 映射 / motion3 / 输入覆盖）在干净值上计算
    if (this._procIdle) this._procIdle.revert(this.model.parameters.values);
    // 再撤销上一帧情绪写过的参数（只还原它碰过的下标；随后基准/motion/覆盖/情绪会重新写）
    this._revertEmotion();
    const t0 = profiling ? nowMs() : 0;
    this._applyParameters();
    const tParams = profiling ? nowMs() : 0;
    const motionApplied = this._updateMotion(dtSeconds);
    // 待机底层也是「动作」：它在写参数（尤其动作结束后的淡入阶段），口型/眨眼/视线
    // 同样必须赢过它（否则待机动作里的嘴/眼曲线会把 lip sync 和眨眼压掉）。
    const anyMotion = motionApplied || this._motion.active || this._idleLayer.active;
    const tMotion = profiling ? nowMs() : 0;
    this._overrideChanged = this._applyInputOverrides(anyMotion);
    // 语义情绪（setEmotion）：motion / 输入覆盖之后、physics 之前 —— 对齐官方
    // Expression(300) → Drag(400) → Breath(500) → Physics(600) 的顺序（口型/眨眼/视线仍然最优先）。
    this._applyEmotion(dtSeconds);
    const tOverride = profiling ? nowMs() : 0;
    this._physicsDelta = this._updatePhysics(dtSeconds);
    const tPhysics = profiling ? nowMs() : 0;
    // 程序化待机放在物理之后：参数基准/动作/输入覆盖/物理都在干净值上跑完，待机只做最后的
    // 加性/替换合成（下一帧开头 revert 还原它写过的参数，物理状态不会看到待机偏移）。
    this._updateProcIdle(dtSeconds, pose, p, eyeTarget);
    const tIdle = profiling ? nowMs() : 0;
    this._poseChanged = this._updatePose(dtSeconds);
    const tPose = profiling ? nowMs() : 0;
    this.model.update();
    const tEnd = profiling ? nowMs() : 0;
    this._pendingCoreUpdateMs = profiling ? tEnd - t0 : 0;
    if (profiling) {
      const anim = this._animProfile;
      anim.applyParamsMs = tParams - t0;
      anim.motionMs = tMotion - tParams;
      anim.overrideMs = tOverride - tMotion;
      anim.physicsMs = tPhysics - tOverride;
      anim.idleMs = tIdle - tPhysics;
      anim.poseMs = tPose - tIdle;
      anim.coreUpdateMs = tEnd - tPose;
    }
    // 动画 / 物理 / 姿势还在动 → 本帧是脏帧：skipUnchanged 与 idleFps 都必须让路，
    // 否则头发会冻在半路、动作停住（这三条都用标量比较，零分配）。
    // 待机底层计时一直在走，也算「动画活跃」，绝不能整帧跳过。
    if (motionApplied || this._motion.active || this._idleLayer.active) {
      this._dirty = true;
      this._idle = false;
    }
    // 程序化待机在跑（增益 > 0）→ 每帧都在变，属于脏帧（skipUnchanged/idleFps 让路）
    if (this._procIdle && this._procIdle.active) {
      this._dirty = true;
      this._idle = false;
    }
    if (this._physicsDelta > PHYSICS_DIRTY_EPSILON) {
      this._dirty = true;
      this._idle = false;
    }
    if (this._poseChanged > 0) {
      this._dirty = true;
      this._idle = false;
    }
  }

  /**
   * 把 pose/总线值写进 model.parameters，随后由 Core 求值。
   * 热路径版本：完全走 load() 时编译好的**纯数字计划**（_paramPlan），
   * 没有 Map 查询 / 字符串比较 / 对象分配。数值公式与优化前逐项等价。
   */
  _applyParameters() {
    const plan = this._paramPlan;
    if (!plan) return;
    const values = this.model.parameters.values;
    const pose = this.pose;
    const lp = this.lastParams;
    for (let i = 0; i < plan.count; i++) {
      const mode = plan.mode[i];
      if (mode < 0) continue; // 映射到模型里不存在的参数：load() 时已计数，这里直接跳过
      const idx = plan.idx[i];
      let value;
      if (mode === MODE_UNIT) {
        const from = plan.from[i];
        const input = from === 0 ? pose.mouthOpen
          : from === 1 ? pose.eyeOpen
            : clamp01(finite(lp[plan.fromKeys[i]], 0));
        value = plan.lo[i] + plan.a[i] * input;
      } else if (mode === MODE_SIGNED) {
        const input = clamp(finite(lp[plan.fromKeys[i]], 0), -1, 1);
        value = plan.lo[i] + plan.a[i] * input;
      } else if (mode === MODE_BREATH) {
        value = plan.lo[i] + Math.sin(this.time * plan.b[i]) * plan.a[i];
      } else {
        const moodIndex = MOOD_INDEX[pose.mood];
        const offset = MOOD_TABLE_NUM[(moodIndex === undefined ? 0 : moodIndex) * MOOD_KEY_IDS.length + plan.b[i]];
        // 情绪参数用「范围中线」做基准，而不是模型默认值。
        // 为什么：hk416 的 ParamMouthForm 默认是 1（自带咧嘴），若以默认值为基准，
        // neutral 也会保持咧嘴——真机表现就是「角色一直露牙」。中线语义下 neutral=0。
        const moodMid = (plan.clampLo[i] + plan.clampHi[i]) * 0.5;
        value = moodMid + offset * plan.a[i];
      }
      if (!Number.isFinite(value)) continue;
      // 用参数自己的 min/max 兜底（不同模型范围不同，不能硬编码）
      const lo = plan.clampLo[i];
      const hi = plan.clampHi[i];
      values[idx] = value < lo ? lo : value > hi ? hi : value;
    }
  }

  /**
   * 动作之后的「输入通道覆盖」：口型 / 眨眼 / 视线必须赢过动作。
   *
   * 为什么：待机动作里普遍带 `ParamMouthOpenY` / `ParamEyeLOpen` 曲线，动作写完参数后
   * 会把音频包络（口型）和眨眼压掉 —— 真机表现就是「说话时嘴不动」。
   * Cubism 官方 updater 顺序是 Motion → EyeBlink → Drag(look) → Physics → LipSync → Pose；
   * 本引擎做等价实现：动作之后、物理之前再写一次这几组参数（口型不是物理输入，结果等价）。
   *
   * 只覆盖 `paramMap` 里 from ∈ {mouthOpen, eyeBlink, lookX, lookY} 的条目，
   * **不碰动作驱动的其它参数**（眉毛 / 表情 / 肩 / 手等）。
   *
   * 视线的覆盖权重 = 输入活动度 `max(|lookX|, |lookY|)`：
   *   - 输入中性（0）→ 不覆盖，让待机动作的头部/身体动画保留（否则 look=0 会把头压平）；
   *   - 输入拉满 → 完全覆盖（用户主动看某处时视线优先）。
   * 口型 / 眨眼永远是权重 1（必须赢）。
   *
   * 热路径零分配：只读 load 时编译好的纯数字计划，原地写 Core 的参数数组。
   *
   * @param {boolean} anyMotion 本帧是否有动作参与（动作没动时 pre-pass 已经写过同样的值，直接跳过）
   * @returns {number} 实际改写（值发生变化）的参数条目数
   */
  _applyInputOverrides(anyMotion) {
    if (!anyMotion) return 0;
    const plan = this._paramPlan;
    if (!plan || plan.inputChannelCount === 0) return 0;
    const values = this.model.parameters.values;
    const pose = this.pose;
    const lp = this.lastParams;
    let lookActivity = pose.lookX < 0 ? -pose.lookX : pose.lookX;
    const absLookY = pose.lookY < 0 ? -pose.lookY : pose.lookY;
    if (absLookY > lookActivity) lookActivity = absLookY;
    if (!(lookActivity > 0)) lookActivity = 0;
    else if (lookActivity > 1) lookActivity = 1;
    let changed = 0;
    for (let i = 0; i < plan.count; i++) {
      const channel = plan.channel[i];
      if (channel === CHANNEL_NONE) continue;
      const idx = plan.idx[i];
      if (idx < 0) continue;
      let input;
      let weight = 1;
      if (channel === CHANNEL_MOUTH) {
        input = pose.mouthOpen;
      } else if (channel === CHANNEL_EYE) {
        input = pose.eyeOpen;
      } else {
        weight = lookActivity;
        if (!(weight > 0)) continue;
        input = lp[plan.fromKeys[i]];
        input = typeof input === 'number' && Number.isFinite(input)
          ? (input < -1 ? -1 : input > 1 ? 1 : input) : 0;
      }
      let value = plan.lo[i] + plan.a[i] * input;
      if (!Number.isFinite(value)) continue;
      const lo = plan.clampLo[i];
      const hi = plan.clampHi[i];
      if (value < lo) value = lo;
      else if (value > hi) value = hi;
      const current = values[idx];
      if (weight < 1) value = current + (value - current) * weight;
      if (value !== current) {
        values[idx] = value;
        changed++;
      }
    }
    return changed;
  }

  /**
   * 把 paramMap 编译成纯数字计划（load 时一次）。
   * 每条映射拆成：mode / from / 参数下标 / 两个系数 / clamp 上下界 / **输入通道**；
   * 字符串只在 `fromKeys` 里保留（generic 通道读 lastParams 用，字符串是 interned 的，不会分配）。
   *
   * `channel` 用来在**动作之后**再覆盖一次口型/眨眼/视线（见 `_applyInputOverrides`）：
   * 动作可以驱动几百个参数，但嘴唇和眼睛必须由引擎（音频包络 / 眨眼调度 / 视线）说了算。
   */
  _buildParamPlan() {
    const map = this.paramMap;
    const parameters = this.model.parameters;
    const n = map.length;
    const plan = {
      count: n,
      mode: new Int8Array(n).fill(-1),
      from: new Int8Array(n),
      idx: new Int32Array(n).fill(-1),
      lo: new Float64Array(n),
      a: new Float64Array(n),
      b: new Float64Array(n),
      clampLo: new Float64Array(n),
      clampHi: new Float64Array(n),
      channel: new Int8Array(n),   // CHANNEL_NONE / MOUTH / EYE / LOOK
      fromKeys: new Array(n),
      breathCount: 0,
      inputChannelCount: 0,
    };
    for (let i = 0; i < n; i++) {
      const entry = map[i];
      const idx = this.paramIndex.get(entry.to);
      if (idx === undefined) continue; // mode 保持 -1
      const min = parameters.minimumValues[idx];
      const max = parameters.maximumValues[idx];
      const def = parameters.defaultValues[idx];
      const spanHalf = (max - min) / 2;
      plan.idx[i] = idx;
      plan.clampLo[i] = min;
      plan.clampHi[i] = max;
      plan.fromKeys[i] = entry.from;
      switch (entry.mode) {
        case 'unit': {
          plan.mode[i] = MODE_UNIT;
          plan.from[i] = entry.from === 'mouthOpen' ? 0 : entry.from === 'eyeBlink' ? 1 : 2;
          plan.channel[i] = plan.from[i] === 0 ? CHANNEL_MOUTH
            : plan.from[i] === 1 ? CHANNEL_EYE : CHANNEL_NONE;
          const lo = Number.isFinite(entry.min) ? entry.min : min;
          const hi = Number.isFinite(entry.max) ? entry.max : max;
          plan.lo[i] = lo;
          plan.a[i] = hi - lo;
          break;
        }
        case 'signed': {
          plan.mode[i] = MODE_SIGNED;
          // 视线通道：只有 lookX/lookY 参与「动作后覆盖」；自定义其它 from 的 signed 映射不抢动作
          plan.channel[i] = (entry.from === 'lookX' || entry.from === 'lookY')
            ? CHANNEL_LOOK : CHANNEL_NONE;
          const scale = Number.isFinite(entry.scale) ? entry.scale : 1;
          const sign = entry.sign === -1 ? -1 : 1;
          plan.lo[i] = def;
          plan.a[i] = sign * scale * spanHalf;
          break;
        }
        case 'breath': {
          plan.mode[i] = MODE_BREATH;
          const speed = Number.isFinite(entry.speed) ? entry.speed : 1.9;
          const amp = Number.isFinite(entry.scale) ? entry.scale : 1;
          plan.lo[i] = def;
          plan.a[i] = spanHalf * amp;
          plan.b[i] = speed;
          plan.breathCount++;
          break;
        }
        case 'mood': {
          plan.mode[i] = MODE_MOOD;
          const keyIdx = MOOD_KEY_IDS.indexOf(entry.key);
          plan.lo[i] = def;
          plan.a[i] = spanHalf;
          plan.b[i] = keyIdx >= 0 ? keyIdx : 0;
          break;
        }
        default:
          plan.mode[i] = -1;
      }
      if (plan.mode[i] >= 0 && plan.channel[i] !== CHANNEL_NONE) plan.inputChannelCount++;
    }
    this._paramPlan = plan;
    this._hasTimeDrivenMotion = plan.breathCount > 0;

    // 绑定姿势 + 「总线每帧写的参数」遮罩：动作淡出时，只有总线不管的参数需要复位成默认值
    // （总线管的那部分每帧已经由 _applyParameters 写成基准值了，见 _resetBindParams）。
    const paramCount = parameters.values.length;
    const mapped = new Uint8Array(paramCount);
    for (let i = 0; i < plan.channel.length; i++) {
      const idx = plan.idx[i];
      if (plan.mode[i] >= 0 && idx >= 0 && idx < paramCount) mapped[idx] = 1;
    }
    this._mappedParamMask = mapped;
    this._bindSeen = new Uint8Array(paramCount);
    this._bindParams = Float32Array.from(parameters.defaultValues);
    this._motion.bindScratch = new Int32Array(paramCount);
    this._idleLayer.bindScratch = new Int32Array(paramCount);
  }

  // ─────────────────────── 动作 / 物理 / 姿势：加载 ───────────────────────

  /**
   * 按 model3.json 的 `Motions` / `Physics` / `Pose` 自动加载三个子系统。**只在 load 时调用。**
   *
   * 失败策略（三条都很重要）：
   *   - 文件不存在 / JSON 坏 / 结构不合法 → **不抛错**，只记 warning + `animStats` 计数；
   *   - 模型照常加载（缺了物理最多头发不摆，缺了动作最多不能播）；
   *   - 重新 load 会清空上一次的状态（同一实例可换模型）。
   */
  async _loadAnimationRefs(fileRefs, baseDir, model) {
    this.animStats = createAnimStats();
    const stats = this.animStats;
    this.motionGroups = Object.create(null);
    this.motionGroupNames = [];
    this.physics3 = null;
    this.pose3 = null;
    const m = this._motion;
    m.active = false;
    m.motion = null;
    m.source = '';
    m.weight = 0;
    m.stopping = false;
    m.bindIdx = null;
    m.bindCount = 0;
    // 换模型：待机底层状态全部作废（armed 保留：宿主页的设置不该被切卡重置）
    const idle = this._idleLayer;
    idle.active = false;
    idle.stopping = false;
    idle.motion = null;
    idle.source = '';
    idle.time = 0;
    idle.elapsed = 0;
    idle.weight = 0;
    idle.wrapActive = false;
    idle.wrapElapsed = 0;
    idle.bindIdx = null;
    idle.bindCount = 0;
    idle.loopSafe = false;
    this._idleCursor = 0;
    this._physicsDelta = 0;
    this._poseChanged = 0;
    const warn = (msg) => { if (this.warnings.length < 80) this.warnings.push(msg); };

    const { readText } = await this._io();
    const parameters = model.parameters;

    // ── ① Physics ────────────────────────────────────────────────────────
    if (fileRefs && typeof fileRefs.Physics === 'string' && fileRefs.Physics) {
      try {
        const text = await readText(this._resolveAsset(fileRefs.Physics, baseDir));
        const physics = parsePhysics3(text, { source: fileRefs.Physics });
        this.physics3 = physics.bind({
          parameterIds: parameters.ids,
          values: parameters.values,
          minimumValues: parameters.minimumValues,
          maximumValues: parameters.maximumValues,
          parameterIndexById: this.paramIndex,
        });
        this.physics3.setEnabled(this.physicsEnabled !== false);
        stats.physicsLoaded = true;
        stats.physicsSettings = physics.settingCount;
        stats.physicsInputs = physics.inputCount;
        stats.physicsOutputs = physics.outputCount;
        stats.physicsVertices = physics.vertexCount;
        stats.physicsMissingParams = this.physics3.missingInputs + this.physics3.missingOutputs;
        for (const item of physics.warnings) warn(`Physics：${item}`);
        if (stats.physicsMissingParams > 0) {
          warn(`Physics：${stats.physicsMissingParams} 个输入/输出参数在模型里找不到（已跳过，物理仍工作）`);
        }
      } catch (err) {
        stats.physicsErrors++;
        warn(`Physics 未应用（${fileRefs.Physics}）：${err && err.message ? err.message : err}`);
      }
    }

    // ── ② Pose ───────────────────────────────────────────────────────────
    if (fileRefs && typeof fileRefs.Pose === 'string' && fileRefs.Pose) {
      try {
        const text = await readText(this._resolveAsset(fileRefs.Pose, baseDir));
        const pose = parsePose3(text, { source: fileRefs.Pose });
        pose.bind({
          partIds: model.parts.ids,
          partIndexById: this.partIndex,
          parameterIds: parameters.ids,
          parameterIndexById: this.paramIndex,
          parameterValues: parameters.values,
        });
        stats.poseLoaded = true;
        stats.poseGroups = pose.groups.length;
        stats.poseParts = pose.parts.length;
        stats.poseMissingParts = pose.bindings.missing;
        // 官方语义：初始时每组第一个部件可见，其余 0（也是“没有动作时别叠两条手臂”的兜底）
        pose.reset(model.parts.opacities);
        this.pose3 = pose;
        for (const item of pose.warnings) warn(`Pose：${item}`);
        if (stats.poseMissingParts > 0) {
          warn(`Pose：${stats.poseMissingParts} 个 Part 在模型里找不到（已跳过）`);
        }
      } catch (err) {
        stats.poseErrors++;
        warn(`Pose 未应用（${fileRefs.Pose}）：${err && err.message ? err.message : err}`);
      }
    }

    // ── ③ Motions ────────────────────────────────────────────────────────
    if (fileRefs && fileRefs.Motions) {
      const groups = normalizeMotionRefs(fileRefs.Motions);
      const failures = [];
      for (const group of groups) {
        const entries = [];
        for (const ref of group.entries) {
          stats.motionFiles++;
          try {
            const text = await readText(this._resolveAsset(ref.file, baseDir));
            const motion = parseMotion3(text, { source: ref.file });
            // 曲线 id → 模型参数下标（PartOpacity 曲线也写同名参数，Pose 再按它选部件）
            motion.bind((id) => this.paramIndex.get(id));
            const bindings = motion.bindings;
            stats.motionLoaded++;
            stats.motionCurves += motion.curveCount;
            stats.motionCurvesBound += bindings.bound;
            stats.motionModelCurves += bindings.modelCurves;
            entries.push({ file: ref.file, motion, fadeIn: ref.fadeIn, fadeOut: ref.fadeOut });
            for (const item of motion.warnings) warn(`Motion ${ref.file}：${item}`);
          } catch (err) {
            stats.motionFailed++;
            if (failures.length < 5) failures.push(`${ref.file}（${err && err.message ? err.message : err}）`);
          }
        }
        if (entries.length > 0) {
          this.motionGroups[group.name] = entries;
          this.motionGroupNames.push(group.name);
        }
      }
      stats.motionGroups = this.motionGroupNames.length;
      if (failures.length > 0) {
        warn(`Motions：${stats.motionFailed}/${stats.motionFiles} 个动作文件加载失败并跳过：${failures.join('；')}`);
      }
    }
    return stats;
  }

  // ───────────────────────── 表情文件（.exp3.json，load 冷路径） ─────────────────────────

  /**
   * 读取 model3.json 的 `FileReferences.Expressions`（Cubism 标准 `.exp3.json`）。
   * 只解析成 `{ name, file, params: [{ id, value, blend }] }`；参数绑定与情绪映射在
   * `_setupEmotion()` 里做（那时参数 ID 索引早已建好）。
   *
   * 失败策略与 Physics/Pose/Motions 一致：文件不存在/JSON 坏 → 只记 warning + stats，
   * 模型照常加载（随后走通用参数兜底，情绪仍然可用）。
   */
  async _loadExpressions(fileRefs, baseDir) {
    this._expressions = [];
    this.emotionStats.expressionFiles = 0;
    this.emotionStats.expressionLoaded = 0;
    this.emotionStats.expressionFailed = 0;
    this.emotionStats.expressionParams = 0;
    const refs = fileRefs && Array.isArray(fileRefs.Expressions) ? fileRefs.Expressions : [];
    if (!refs.length) return;
    const { readText } = await this._io();
    for (let e = 0; e < refs.length; e++) {
      const ref = refs[e];
      const file = ref && (typeof ref.File === 'string' ? ref.File : typeof ref.file === 'string' ? ref.file : '');
      const name = ref && (typeof ref.Name === 'string' ? ref.Name : typeof ref.name === 'string' ? ref.name : '');
      if (!file) continue;
      this.emotionStats.expressionFiles++;
      try {
        const text = await readText(this._resolveAsset(file, baseDir));
        const json = JSON.parse(text);
        const params = [];
        const rawParams = json && Array.isArray(json.Parameters) ? json.Parameters : [];
        for (let p = 0; p < rawParams.length; p++) {
          const item = rawParams[p];
          if (!item || typeof item.Id !== 'string' || !item.Id) continue;
          params.push({
            id: item.Id,
            value: finite(Number(item.Value), 0),
            blend: typeof item.Blend === 'string' ? item.Blend : 'Add',
          });
        }
        this._expressions.push({
          name: name || file.replace(/^.*[\\/]/, ''),
          file,
          params,
        });
        this.emotionStats.expressionLoaded++;
        this.emotionStats.expressionParams += params.length;
      } catch (err) {
        this.emotionStats.expressionFailed++;
        if (this.warnings.length < 80) {
          this.warnings.push(`Expression 未加载（${file}）：${err && err.message ? err.message : err}`);
        }
      }
    }
  }

  // ───────────────────── 动作 / 物理 / 姿势：每帧求解 ─────────────────────

  /**
   * 把动作曲线里「参数总线每帧不写」的参数下标收集到 `out`（去重，返回个数）。
   *
   * 为什么需要：`Motion3.applyTo` 的 base 是**当前参数值**（对齐 Cubism 的 sourceValue）。
   * 总线每帧写的参数（口型/眨眼/视线/情绪/呼吸）base 是基准姿势，淡出会自然回到它；
   * 其余参数没人重写，base 就是上一帧的粘滞值 —— 权重降下来也只会「停在最后一帧」。
   * 所以淡出前要把这些参数复位成绑定姿势（`_bindParams`），让插值有正确的落点。
   *
   * 冷路径（playMotion / 待机层启动时各调一次，不在每帧里跑）。
   * @param {import('../anim/motion3.js').Motion3} motion
   * @param {Int32Array} out 复用缓冲（长度 >= 参数总数）
   * @returns {number} 收集到的参数个数
   */
  _collectBindIdx(motion, out) {
    const idx = motion ? motion._paramIdx : null;
    const mask = this._mappedParamMask;
    const seen = this._bindSeen;
    if (!idx || !mask || !seen || !out) return 0;
    let n = 0;
    for (let i = 0; i < idx.length; i++) {
      const p = idx[i];
      if (p < 0 || p >= mask.length || mask[p] === 1 || seen[p] === 1) continue;
      seen[p] = 1;
      out[n++] = p;
    }
    for (let i = 0; i < n; i++) seen[out[i]] = 0;
    return n;
  }

  /**
   * 把 `bindIdx[0..count)` 的参数复位成绑定姿势（热路径，只写数字、零分配）。
   * 在「权重 < 1」的淡入/淡出帧调用；权重 = 1 时动作本帧会写满这些参数，不需要复位。
   * @param {Int32Array|null} bindIdx
   * @param {number} count
   * @param {Float32Array|Float64Array} values 模型参数值数组（原地写）
   * @returns {number} 实际改动的参数个数
   */
  _resetBindParams(bindIdx, count, values) {
    const defaults = this._bindParams;
    if (!defaults || !bindIdx) return 0;
    let changed = 0;
    for (let i = 0; i < count; i++) {
      const p = bindIdx[i];
      const d = defaults[p];
      if (values[p] !== d) { values[p] = d; changed++; }
    }
    return changed;
  }

  /**
   * 动作**自然播到末点**：转进淡出通道（不是 `weight = 0` 硬停）。
   * @param {object} m 动作状态对象（`_motion`）
   * @param {number} fallbackFade 播放时没给 fadeOut 时的兜底时长（秒）
   */
  _beginStopFade(m, fallbackFade) {
    const fade = Number.isFinite(m.fadeOut) && m.fadeOut > 0 ? m.fadeOut
      : fallbackFade > 0 ? fallbackFade : DEFAULT_MOTION_STOP_FADE;
    m.stopping = true;
    m.stopElapsed = 0;
    m.stopFadeOut = fade;
  }

  /**
   * Idle 动作「首尾跳变」是否小到可以循环（冷路径）。
   *
   * 角度类参数（ParamAngle* / ParamBodyAngle*）容差 5°，其余参数容差 0.2：
   * 超过就不是一个可无缝循环的待机动作（hk416 的 Idle 首尾差 30°、MouthForm 差 2），
   * 硬循环只会把「动作结束抽回初始帧」变成「待机每 4 秒抽回初始帧」。
   * @param {import('../anim/motion3.js').Motion3} motion
   * @returns {boolean}
   */
  _idleLoopSafe(motion) {
    if (!motion || !Array.isArray(motion.curves) || !(motion.duration > 0)) return false;
    const dur = motion.duration;
    for (let i = 0; i < motion.curves.length; i++) {
      const curve = motion.curves[i];
      const id = curve && curve.id;
      if (typeof id !== 'string') continue;
      const gap = Math.abs(curve.sample(dur) - curve.sample(0));
      const isAngle = id.startsWith('ParamAngle') || id.startsWith('ParamBodyAngle');
      if (gap > (isAngle ? 5 : 0.2)) return false;
    }
    return true;
  }

  /** 待机层循环回绕的交叉淡化时长（冷路径）：姿势差越大柔和得越久 */
  _computeIdleWrapFade(motion) {
    if (!motion || !Array.isArray(motion.curves) || !(motion.duration > 0)) return DEFAULT_MOTION_STOP_FADE;
    let gap = 0;
    for (let i = 0; i < motion.curves.length; i++) {
      const curve = motion.curves[i];
      const id = curve && curve.id;
      if (typeof id !== 'string' || !(id.startsWith('ParamAngle') || id.startsWith('ParamBodyAngle'))) continue;
      const d = Math.abs(curve.sample(motion.duration) - curve.sample(0));
      if (d > gap) gap = d;
    }
    // 与 PMX 侧同一公式（smoothstep 峰值速率 1.5/dur）：单帧 Δ ≈ gap*1.5*dt/dur。
    // 取 dt = 33ms（30fps 兜底）并要求单帧 ≤ 5° → dur ≥ gap*0.010；这里留 2 倍余量
    // （0.02），因为待机动作自己回绕点附近也在动，实测 60fps 下叠加后 ≈2.9°/帧。
    let dur = gap * 0.02;
    if (!(dur >= DEFAULT_MOTION_STOP_FADE)) dur = DEFAULT_MOTION_STOP_FADE;
    if (dur > 1.5) dur = 1.5;
    return dur;
  }

  /**
   * 启动待机底层（冷路径；一次性动作结束、或显式 `setAutoIdle(true)` 后调用）。
   * @returns {boolean} 是否真的开始了
   */
  _startIdleLayer() {
    const idle = this._idleLayer;
    if (!idle.armed || idle.active || !this.loaded) return false;
    const entries = this.motionGroups.Idle;
    if (!entries || entries.length === 0) return false;
    const entry = entries[0];
    const motion = entry && entry.motion;
    if (!motion) return false;
    idle.loopSafe = this._idleLoopSafe(motion);
    if (idle.requireLoopSafe && !idle.loopSafe) return false;
    if (!idle.bindScratch) idle.bindScratch = new Int32Array(this.model.parameters.values.length);
    idle.active = true;
    idle.stopping = false;
    idle.stopElapsed = 0;
    idle.motion = motion;
    idle.source = entry.file || '';
    idle.time = 0;
    idle.elapsed = 0;
    idle.duration = motion.duration > 0 ? motion.duration : 0;
    idle.loop = true;
    idle.fadeIn = Number.isFinite(entry.fadeIn) && entry.fadeIn > 0 ? entry.fadeIn : DEFAULT_MOTION_FADE;
    idle.weight = 0;
    idle.wrapActive = false;
    idle.wrapElapsed = 0;
    idle.wrapFade = this._computeIdleWrapFade(motion);
    idle.bindIdx = idle.bindScratch;
    idle.bindCount = this._collectBindIdx(motion, idle.bindScratch);
    this._dirty = true;
    return true;
  }

  /**
   * 动作推进（热路径，零分配）。
   *
   * 顺序对齐 Cubism：先把 `_applyParameters()` 写完的参数值当 base，再按当前权重把动作曲线
   * 混进来（`applyTo`）。淡入用 easeSine(elapsed/fadeIn)；`stopMotion` 后再叠一个淡出。
   *
   * 两层：先叠**待机底层**（时间轴持续走，动作播放期间也不停），再叠**主动作**。
   * 非循环动作到末点不再硬停，而是转进 0.35s 淡出（`_beginStopFade`），淡出期间
   * 姿势按权重插值 —— 不会出现「一帧跳回绑定姿势」。
   *
   * @param {number} dtSeconds 帧间隔（秒）
   * @returns {boolean} 本帧是否真的写了参数（脏帧判定用）
   */
  _updateMotion(dtSeconds) {
    const m = this._motion;
    const idle = this._idleLayer;
    const mainOn = m.active && m.motion !== null;
    const idleOn = idle.active && idle.motion !== null;
    if (!mainOn && !idleOn) return false;
    const dt = Number.isFinite(dtSeconds) && dtSeconds > 0 ? dtSeconds : 0;
    const values = this.model.parameters.values;
    let applied = 0;

    // ① 主动作：推进时间轴 + 算权重（先算，淡出时要靠它决定是否复位绑定姿势）
    let mainWeight = 0;
    if (mainOn) {
      m.elapsed += dt;
      m.time += dt;
      const duration = m.duration;
      if (m.loop && duration > 0) {
        // 官方是 `while (time > duration) time -= duration`（`>` 不是 `>=`，末点那一拍保留）
        let guard = 0;
        while (m.time > duration && guard < 10000) { m.time -= duration; guard++; }
        if (m.time > duration) m.time = duration;
      } else if (m.time > duration) {
        m.time = duration;
      }
      let weight = 1;
      if (m.fadeIn > 0) weight = easeSine(m.elapsed / m.fadeIn);
      if (m.stopping) {
        m.stopElapsed += dt;
        if (m.stopFadeOut > 0) weight *= easeSine(1 - m.stopElapsed / m.stopFadeOut);
        else weight = 0;
      }
      if (!(weight > 0)) weight = 0;
      else if (weight > 1) weight = 1;
      m.weight = weight;
      mainWeight = weight;
    }

    // ② 待机底层：时间轴一直走（动作播放期间也走）；回绕处做交叉淡化，不硬回第 0 帧
    let idleWeight = 0;
    if (idleOn) {
      idle.elapsed += dt;
      idle.time += dt;
      if (idle.loop && idle.duration > 0 && idle.time > idle.duration) {
        let guard = 0;
        while (idle.time > idle.duration && guard < 10000) { idle.time -= idle.duration; guard++; }
        if (idle.time > idle.duration) idle.time = idle.duration;
        idle.wrapActive = true;
        idle.wrapElapsed = 0;
      } else if (idle.time > idle.duration) {
        idle.time = idle.duration;
      }
      let weight = 1;
      if (idle.fadeIn > 0) weight = easeSine(idle.elapsed / idle.fadeIn);
      if (idle.stopping) {
        idle.stopElapsed += dt;
        if (idle.stopFadeOut > 0) weight *= easeSine(1 - idle.stopElapsed / idle.stopFadeOut);
        else weight = 0;
      }
      if (!(weight > 0)) weight = 0;
      else if (weight > 1) weight = 1;
      idle.weight = weight;
      idleWeight = weight;
    }

    // ③ 淡入/淡出（权重 < 1，**含权重刚好归零的那一帧**）时先把「总线不管的参数」复位成绑定姿势：
    //    否则 applyTo 的 base 是上一帧的粘滞值，权重降下来也只会停在最后一帧；
    //    权重归零那帧 applyTo 会被跳过，必须靠这步把参数精确落在绑定姿势上（不再残留 -0.04° 之类）。
    if (idleOn && idleWeight < 1) {
      this._resetBindParams(idle.bindIdx, idle.bindCount, values);
    }
    if (mainOn && mainWeight < 1) {
      this._resetBindParams(m.bindIdx, m.bindCount, values);
    }

    // ④ 叠层顺序：待机（底）→ 主动作（顶）
    if (idleOn && idleWeight > 0) {
      if (idle.wrapActive) {
        idle.wrapElapsed += dt;
        let k = idle.wrapFade > 0 ? idle.wrapElapsed / idle.wrapFade : 1;
        if (!(k > 0)) k = 0; else if (k > 1) k = 1;
        k = easeSine(k);
        if (k >= 1) {
          idle.wrapActive = false;
          applied += idle.motion.applyTo(values, idle.time, idleWeight);
        } else {
          // 交叉淡化：末帧姿势 → 首帧姿势（权重和仍是 idleWeight，不改变「待机层有多强」）
          applied += idle.motion.applyTo(values, idle.duration, idleWeight * (1 - k));
          applied += idle.motion.applyTo(values, idle.time, idleWeight * k);
        }
      } else {
        applied += idle.motion.applyTo(values, idle.time, idleWeight);
      }
    }
    if (mainOn && mainWeight > 0) {
      applied += m.motion.applyTo(values, m.time, mainWeight);
    }
    this._animProfile.motionCurvesApplied = applied;

    // ⑤ 非循环动作到末点：当帧仍应用末帧姿势，随后转 0.35s 淡出（不再一帧跳回 base）
    if (mainOn && !m.loop && !m.stopping && m.duration >= 0 && m.time >= m.duration) {
      m.finished = true;
      this._beginStopFade(m, DEFAULT_MOTION_STOP_FADE);
    }
    if (mainOn && m.stopping && !(m.weight > 0)) {
      m.active = false;
      m.stopping = false;
      m.weight = 0;
      // 动作淡完 → 有可循环的 Idle 就淡入 Idle（时间轴从这一刻起持续走）
      if (idle.armed && !idle.active) this._startIdleLayer();
    }
    if (idleOn && idle.stopping && !(idle.weight > 0)) {
      idle.active = false;
      idle.stopping = false;
      idle.weight = 0;
      idle.motion = null;
    }
    return applied > 0;
  }

  /**
   * 物理推进（热路径，零分配）。`physicsEnabled === false` 时**完全不碰参数**。
   * @param {number} dtSeconds
   * @returns {number} 本帧输出参数的最大变化量（0 = 静）
   */
  _updatePhysics(dtSeconds) {
    const solver = this.physics3;
    if (!solver || this.physicsEnabled !== true) return 0;
    return solver.evaluate(dtSeconds);
  }

  /**
   * 姿势（部件互斥）推进（热路径，零分配）。写的是 `model.parts.opacities`，
   * 必须在 `model.update()` 之前（Core 再把它合进 drawable 透明度）。
   * @param {number} dtSeconds
   * @returns {number} 本帧改动的透明度条目数（0 = 没变）
   */
  _updatePose(dtSeconds) {
    const pose = this.pose3;
    if (!pose || this.poseEnabled !== true) return 0;
    return pose.apply(this.model.parts.opacities, dtSeconds);
  }

  // ───────────────────────────── 动作 / 物理 / 姿势：API ─────────────────────────────

  /**
   * 播放一个动作。
   *
   * @param {string} group 动作组名（model3.json `Motions` 的键，例如 `Idle` / `TapBody`）
   * @param {number} [index=0] 组内下标（越界自动取模，负数从末尾数）
   * @param {{fadeIn?:number, fadeOut?:number, loop?:boolean, priority?:number}} [options]
   *   `fadeIn/fadeOut` 秒；不传时依次取 model3 组引用的 FadeInTime、动作自身的 FadeInTime、1.0s（官方默认）。
   *   `loop` 不传时跟随 motion3.json 的 `Meta.Loop`。
   *   `priority` 越大越优先：正在播高优先级动作时，低优先级请求会被拒绝（返回 false）。
   * @returns {boolean} 是否开始播放（组不存在/被更高优先级挡住 → false，不抛错）
   */
  playMotion(group, index = 0, options = {}) {
    if (this.disposed || !this.loaded) return false;
    const entries = this.motionGroups[group];
    if (!entries || entries.length === 0) return false;
    let i = typeof index === 'number' ? Math.floor(index) : parseInt(index, 10);
    if (!Number.isFinite(i)) i = 0;
    i = ((i % entries.length) + entries.length) % entries.length;
    const entry = entries[i];
    const motion = entry.motion;
    if (!motion) return false;
    const opts = options && typeof options === 'object' ? options : EMPTY_PARAMS;
    const priority = Number.isFinite(opts.priority) ? opts.priority : 0;
    const m = this._motion;
    if (m.active && !m.stopping && m.priority > priority) return false;

    const entryFadeIn = Number.isFinite(entry.fadeIn) && entry.fadeIn >= 0 ? entry.fadeIn : -1;
    const motionFadeIn = Number.isFinite(motion.fadeInTime) && motion.fadeInTime >= 0 ? motion.fadeInTime : -1;
    const fadeIn = Number.isFinite(opts.fadeIn) ? Math.max(0, opts.fadeIn)
      : entryFadeIn >= 0 ? entryFadeIn
        : motionFadeIn >= 0 ? motionFadeIn : DEFAULT_MOTION_FADE;
    const entryFadeOut = Number.isFinite(entry.fadeOut) && entry.fadeOut >= 0 ? entry.fadeOut : -1;
    const motionFadeOut = Number.isFinite(motion.fadeOutTime) && motion.fadeOutTime >= 0 ? motion.fadeOutTime : -1;
    const fadeOut = Number.isFinite(opts.fadeOut) ? Math.max(0, opts.fadeOut)
      : entryFadeOut >= 0 ? entryFadeOut
        : motionFadeOut >= 0 ? motionFadeOut : DEFAULT_MOTION_FADE;

    m.active = true;
    m.stopping = false;
    m.finished = false;
    m.group = group;
    m.index = i;
    m.motion = motion;
    m.source = entry.file;
    m.time = 0;
    m.elapsed = 0;
    m.duration = motion.duration > 0 ? motion.duration : 0;
    m.loop = opts.loop !== undefined ? opts.loop === true : motion.loop === true;
    m.fadeIn = fadeIn;
    m.fadeOut = fadeOut;
    m.priority = priority;
    m.weight = 0;
    m.stopElapsed = 0;
    m.stopFadeOut = 0;
    // 淡出时要复位的「总线不管的参数」下标：动作换掉就重算（冷路径，复用缓冲）
    m.bindIdx = m.bindScratch;
    m.bindCount = this._collectBindIdx(motion, m.bindScratch);
    this._animProfile.motionCurvesApplied = 0;
    this._dirty = true;
    return true;
  }

  /**
   * 播待机动作：从 `Motions.Idle` 组**轮播**（不是随机，测试可复现）。
   * 模型没有 Idle 组时返回 false，什么都不做、不抛错。
   * @returns {boolean}
   */
  playIdle() {
    const entries = this.motionGroups.Idle;
    if (!entries || entries.length === 0) return false;
    const i = this._idleCursor % entries.length;
    this._idleCursor = (i + 1) % entries.length;
    return this.playMotion('Idle', i);
  }

  /**
   * 待机**底层**开关：一次性动作结束后自动淡入 Idle，并让 Idle 的时间轴一直走
   * （动作播放期间也走，所以回到 Idle 时不会重置到第 0 帧）。
   *
   * 只在「Idle 动作本身首尾无跳变」时生效（`_idleLoopSafe`）：首尾差 30° 的片段
   * 循环起来就是新的「抽回第 0 帧」，宁可停回绑定姿势也不循环。
   *
   * @param {boolean} [enabled=true]
   * @param {{loopSafeOnly?:boolean, startNow?:boolean}} [options]
   *   `loopSafeOnly`（默认 true）：只接受可无缝循环的 Idle；false = 强制用（排障/测量用）
   *   `startNow`：立刻开始（默认 false，等第一个动作播完再淡入）
   * @returns {boolean} 打开后当前是否已经有待机层在跑
   */
  setAutoIdle(enabled, options) {
    const idle = this._idleLayer;
    const on = enabled !== false;
    const opts = options && typeof options === 'object' ? options : EMPTY_PARAMS;
    idle.requireLoopSafe = opts.loopSafeOnly !== false;
    idle.armed = on;
    if (!on) {
      if (idle.active && idle.motion) {
        // 显式关掉：走 0.35s 淡出，不硬切
        idle.stopping = true;
        idle.stopElapsed = 0;
        idle.stopFadeOut = DEFAULT_MOTION_STOP_FADE;
      }
      this._dirty = true;
      return false;
    }
    if (opts.startNow === true) this._startIdleLayer();
    this._dirty = true;
    return idle.active;
  }

  /**
   * 当前待机层状态（冷路径，返回新对象；HUD/测试用）。
   * @returns {{armed:boolean, active:boolean, stopping:boolean, source:string,
   *   time:number, duration:number, weight:number, loopSafe:boolean, wrapFade:number}}
   */
  idleState() {
    const idle = this._idleLayer;
    return {
      armed: idle.armed,
      active: idle.active,
      stopping: idle.stopping,
      source: idle.source,
      time: idle.time,
      duration: idle.duration,
      weight: idle.weight,
      loopSafe: idle.loopSafe,
      wrapFade: idle.wrapFade,
    };
  }

  // ───────────────────────── 程序化待机（src/anim/live2d-idle.js） ─────────────────────────

  /**
   * 合并一份程序化待机配置（布尔 / 对象）。对象里 `enabled` / `blend` 单独处理（兼容
   * `setIdleEnabled` / `setIdleBlend` 的状态），其余字段（breath/sway/headTarget/tilt/look/
   * blink/mood/speaking/safety/seed …）深合并进动作参数。冷路径。
   */
  _mergeProcIdleConfig(raw) {
    if (raw === undefined || raw === null) return;
    if (raw === true) { this._procIdleConfig.enabled = true; return; }
    if (raw === false) { this._procIdleConfig.enabled = false; return; }
    if (typeof raw !== 'object' || Array.isArray(raw)) return;
    const flagRaw = own(raw, 'enabled');
    if (flagRaw !== undefined) {
      const flag = toBool(flagRaw);
      if (flag !== undefined) this._procIdleConfig.enabled = flag;
    }
    if (own(raw, 'blend') !== undefined) {
      const v = Number(own(raw, 'blend'));
      if (Number.isFinite(v)) this._procIdleConfig.blend = clamp01(v);
    }
    const rest = {};
    let hasRest = false;
    for (const key of Object.keys(raw)) {
      if (key === 'enabled' || key === 'blend') continue;
      rest[key] = own(raw, key);
      hasRest = true;
    }
    if (hasRest) {
      this._procIdleConfig.options = mergeLive2DIdleOptions(this._procIdleConfig.options, rest);
    }
  }

  /**
   * 创建/重建程序化待机实例（load 冷路径）。
   * 待机在每帧物理**之后**才写参数（见 update），物理输出与待机偏移互不污染：
   * 下一帧开头 revert 还原待机写过的参数后，物理看到的仍是自己的上一帧输出。
   */
  _setupProcIdle() {
    this._procIdle = null;
    if (!this.model) return;
    const parameters = this.model.parameters;
    try {
      this._procIdle = new Live2DIdle({
        ids: parameters.ids,
        mins: parameters.minimumValues,
        maxs: parameters.maximumValues,
        defaults: parameters.defaultValues,
        options: {
          ...this._procIdleConfig.options,
          enabled: this._procIdleConfig.enabled,
          blend: this._procIdleConfig.blend,
        },
      });
      if (this._procIdlePointerActive) {
        this._procIdle.setPointer(this._procIdlePointerX, this._procIdlePointerY);
      }
    } catch (err) {
      this._procIdle = null;
      if (this.warnings.length < 80) {
        this.warnings.push(`程序化待机初始化失败（已跳过，不影响渲染）：${err && err.message ? err.message : err}`);
      }
    }
  }

  /**
   * 每帧推进程序化待机并写参数（热路径，零分配）。
   * 位置：物理之后、pose/model.update 之前 —— 参数基准/动作/输入覆盖/物理都在干净值上跑完，
   * 待机做最后合成；显式动作权重通过 ctx.motionWeight 传入，模块平滑让位。
   */
  _updateProcIdle(dtSeconds, pose, params, eyeTarget) {
    const idle = this._procIdle;
    if (!idle || !idle.engaged) {
      this._idleChanged = 0;
      return 0;
    }
    const ctx = this._idleCtx;
    ctx.mood = pose.mood;
    ctx.speaking = params.speaking === true;
    ctx.eyeBlink = eyeTarget;
    ctx.motionWeight = this._motion.active ? this._motion.weight : 0;
    idle.update(dtSeconds, ctx);
    const wrote = idle.apply(this.model.parameters.values);
    this._idleChanged = wrote;
    return wrote;
  }

  /**
   * 程序化待机开关（**默认关**；跨 load 保留，同一适配器切卡不用重复调用）。
   * 开关是平滑的（~0.22s 增益过渡，不硬切）。它和 `setAutoIdle`（卡片 motion3 Idle 层）互不替代：
   * 没有可用 Idle 动作的卡（如 hk416）打开本开关就有待机；有 Idle 动作的卡可以两者都开
   * （程序化待机是底层微动，显式 Tap 动作播放时自动让位）。
   * @param {boolean} [enabled=true]
   * @returns {boolean} 生效后的开关态
   */
  setIdleEnabled(enabled) {
    const on = enabled !== false;
    this._procIdleConfig.enabled = on;
    if (this._procIdle) this._procIdle.setEnabled(on);
    this._dirty = true;
    return on;
  }

  /**
   * 程序化待机整体权重（0..1，默认 1）。0 = 完全回到参数基准书写（呼吸走回 time→ParamBreath
   * 单频正弦）；0.5 = 振幅减半（待机↔动作交叉淡化/省电降幅用）。
   * @param {number} blend
   * @returns {number} 生效后的权重
   */
  setIdleBlend(blend) {
    const v = Number(blend);
    if (Number.isFinite(v)) this._procIdleConfig.blend = clamp01(v);
    if (this._procIdle) this._procIdle.setBlend(this._procIdleConfig.blend);
    this._dirty = true;
    return this._procIdleConfig.blend;
  }

  /**
   * 指针/触摸位置（归一化 -1..1；x 向右、y 向下为正）→ 视线跟随（平滑趋近、松开回中）。
   * 传 null/NaN 等同松开。总线 lookX/lookY（现有鼠标/触摸映射）照常独立工作，两者相加；
   * 宿主页若已有 lookX/lookY 驱动，可不接这个 API。
   * @returns {boolean} 是否处于跟随态
   */
  setIdlePointer(x, y) {
    const rawX = Number(x);
    if (x === null || x === undefined || !Number.isFinite(rawX)) {
      this.clearIdlePointer();
      return false;
    }
    const rawY = (y === null || y === undefined) ? 0 : Number(y);
    const nx = clamp(rawX, -1, 1);
    const ny = Number.isFinite(rawY) ? clamp(rawY, -1, 1) : 0;
    this._procIdlePointerX = nx;
    this._procIdlePointerY = ny;
    this._procIdlePointerActive = true;
    if (this._procIdle) this._procIdle.setPointer(nx, ny);
    this._dirty = true;
    return true;
  }

  /** 松开指针（视线平滑回中）。 */
  clearIdlePointer() {
    this._procIdlePointerActive = false;
    this._procIdlePointerX = 0;
    this._procIdlePointerY = 0;
    if (this._procIdle) this._procIdle.clearPointer();
    this._dirty = true;
    return this;
  }

  /**
   * 程序化待机快照（冷路径，返回新对象；HUD/测试/排错用）。load 前也可调用。
   * 含：语义解析结果（resolved / methods / missing / byGroup / matchCounts）、当前输出/统计、
   * 指针与配置态、上一帧耗时 `lastFrameMs`。
   */
  getIdleInfo() {
    let info;
    if (this._procIdle) {
      info = this._procIdle.getInfo();
      info.paramInfo = this._procIdle.getParamInfo();
    } else {
      info = {
        version: LIVE2D_IDLE_VERSION,
        enabled: this._procIdleConfig.enabled,
        blend: this._procIdleConfig.blend,
        gain: 0,
        active: false,
        time: 0,
        seed: null,
        resolved: {},
        methods: {},
        missing: [],
        resolvedCount: 0,
        missingCount: 0,
        totalRoles: 0,
        writableCount: 0,
        byGroup: {},
        stats: null,
        out: null,
        state: null,
        limits: null,
        paramInfo: null,
      };
    }
    return {
      ...info,
      loaded: this.loaded === true,
      configured: {
        enabled: this._procIdleConfig.enabled,
        blend: this._procIdleConfig.blend,
      },
      pointer: {
        active: this._procIdlePointerActive,
        x: this._procIdlePointerX,
        y: this._procIdlePointerY,
      },
      lastFrameMs: this._animProfile.idleMs,
      lastChanged: this._idleChanged,
    };
  }

  // ───────────────────────── 语义情绪 / 表情 API（2026-12-15） ─────────────────────────

  /**
   * 建情绪计划（load 冷路径）：把模型的参数 / 已加载的 .exp3 表达式绑成逐情绪计划。
   * 结果：`_emotionPlans.byName[name] = { available, source, expressionIndex, expressionName,
   * targets:[{ index, op, a, lo, hi }], missing }`；同时按最大目标数预分配 revert 数组。
   */
  _setupEmotion() {
    this._emotionPlans = null;
    this._emotionAppliedIdx = null;
    this._emotionSaved = null;
    this._emotionAppliedCount = 0;
    this._emotionChanged = 0;
    const E = this._emotion;
    E.name = 'neutral';
    E.requested = 'neutral';
    E.plan = null;
    E.weight = 0;
    E.target = 0;
    E.holdRemaining = 0;
    E.holdSec = 0;
    E.smoothSec = this._emotionConfig.smoothSec;
    if (!this.model) return;
    const p = this.model.parameters;
    const plans = buildLive2DEmotionPlans(p.ids, p.minimumValues, p.maximumValues, this._expressions);
    this._emotionPlans = plans;
    let maxTargets = 0;
    let fallbacks = 0;
    for (let i = 0; i < LIVE2D_EMOTIONS.length; i++) {
      const plan = plans.byName[LIVE2D_EMOTIONS[i]];
      if (!plan) continue;
      if (plan.targets.length > maxTargets) maxTargets = plan.targets.length;
      if (plan.source === 'parameters') fallbacks++;
    }
    this._emotionSaved = maxTargets > 0 ? new Float64Array(maxTargets) : null;
    this._emotionAppliedIdx = maxTargets > 0 ? new Int32Array(maxTargets) : null;
    this.emotionStats.paramFallbacks = fallbacks;
  }

  /** 帧开始：倒序还原上一帧情绪改写过的参数（只碰自己写过的下标；热路径零分配） */
  _revertEmotion() {
    const n = this._emotionAppliedCount;
    if (n <= 0) return;
    const values = this.model.parameters.values;
    const idx = this._emotionAppliedIdx;
    const saved = this._emotionSaved;
    for (let i = n - 1; i >= 0; i--) values[idx[i]] = saved[i];
    this._emotionAppliedCount = 0;
  }

  /**
   * 热路径：推进情绪权重（保持到期自动衰减 / 权重平滑）并把当前情绪写进参数。
   * 调用位置：motion 之后、输入覆盖之后、physics 之前（对齐官方 Expression(300) → Physics）。
   * 每个被改写的参数先把原值存进预分配数组（下一帧 `_revertEmotion` 倒序还原）。
   * 零分配；不活跃时只做几个标量判断。
   *
   * @param {number} dtSeconds
   * @returns {number} 本帧实际发生变化的参数条数
   */
  _applyEmotion(dtSeconds) {
    const E = this._emotion;
    let stateChanged = false;
    if (E.holdRemaining > 0) {
      E.holdRemaining -= dtSeconds;
      if (E.holdRemaining <= 0) {
        E.holdRemaining = 0;
        if (E.target > 0) {
          E.target = 0;
          this.emotionStats.decays++;
          stateChanged = true;
        }
      }
    }
    if (E.weight !== E.target) {
      const tau = E.smoothSec > 0 ? E.smoothSec : LIVE2D_EMOTION_DEFAULTS.smoothSec;
      const k = dtSeconds > 0 ? 1 - Math.exp(-dtSeconds / tau) : 1;
      E.weight += (E.target - E.weight) * k;
      if (Math.abs(E.target - E.weight) <= 0.001) E.weight = E.target;
      stateChanged = true;
    }
    const plan = E.plan;
    if (!plan || !(E.weight > 0)) {
      if (E.weight <= 0 && E.target <= 0 && plan) {
        E.name = 'neutral';
        E.plan = null;
        E.requested = 'neutral';
      }
      this._emotionChanged = 0;
      if (stateChanged) {
        this._dirty = true;
        this._idle = false;
      }
      return 0;
    }
    const values = this.model.parameters.values;
    const targets = plan.targets;
    const w = E.weight;
    const idxBuf = this._emotionAppliedIdx;
    const saved = this._emotionSaved;
    const cap = idxBuf ? idxBuf.length : 0;
    let n = 0;
    let changed = 0;
    for (let i = 0; i < targets.length && n < cap; i++) {
      const t = targets[i];
      const cur = values[t.index];
      if (!Number.isFinite(cur)) continue;
      let next;
      if (t.op === EMOTION_OP_ADD || t.op === EMOTION_OP_ADDA) next = cur + t.a * w;
      else if (t.op === EMOTION_OP_SET) next = cur + (t.a - cur) * w;
      else next = cur * (1 + (t.a - 1) * w);
      if (next < t.lo) next = t.lo;
      else if (next > t.hi) next = t.hi;
      if (!Number.isFinite(next)) continue;
      idxBuf[n] = t.index;
      saved[n] = cur;
      n++;
      if (next !== cur) {
        values[t.index] = next;
        changed++;
      }
    }
    this._emotionAppliedCount = n;
    this._emotionChanged = changed;
    if (changed > 0 || stateChanged) {
      this._dirty = true;
      this._idle = false;
    }
    return changed;
  }

  /**
   * 设置语义情绪（2026-12-15）。
   *
   * - `name`：happy / angry / sad / surprised / blush / tear / blink / smile / neutral
   *   （也认别名：shy→blush、joy→happy、surprise→surprised、笑顔→happy、照れ→blush…）；
   * - `weight`：0..1 目标权重（默认 1）；0 等价于 neutral；
   * - `options.holdSec`：保持多少秒后自动淡回 neutral（省略用 `emotion.holdSec`，默认 3；0 = 不自动衰减）；
   * - `options.smoothSec`：权重平滑时间常数（秒；默认 0.22）。
   *
   * 映射：模型有同名语义的 .exp3 表达式 → 用表达式；否则用 Cubism 标准表情参数兜底；
   * 两者都没有 → 优雅跳过（返回 false、`emotionStats.skipped++`、保持原状）。
   * 无法识别的名字 → 返回 false、`emotionStats.missed++`（不清空当前情绪）。
   *
   * @param {string} name
   * @param {number} [weight=1]
   * @param {{holdSec?:number, smoothSec?:number}} [options]
   * @returns {boolean} 是否接受（neutral 永远返回 true；无目标/未加载/未知名字返回 false）
   */
  setEmotion(name, weight = 1, options = {}) {
    const canonical = normalizeLive2DEmotion(name);
    if (!canonical) {
      this.emotionStats.missed++;
      this._lastEmotionMiss = name;
      return false;
    }
    const w = clamp01(finite(weight, 1));
    const E = this._emotion;
    if (canonical === 'neutral' || w <= 0) {
      E.requested = 'neutral';
      E.target = 0;
      E.holdRemaining = 0;
      if (!E.plan || E.weight <= 0) {
        E.name = 'neutral';
        E.plan = null;
        E.weight = 0;
      }
      this.emotionStats.cleared++;
      this._dirty = true;
      return true;
    }
    const plans = this._emotionPlans;
    const plan = plans ? plans.byName[canonical] : null;
    if (!plan || !plan.available) {
      this.emotionStats.skipped++;
      this._lastEmotionMiss = canonical;
      return false;
    }
    const opts = options && typeof options === 'object' ? options : EMPTY_PARAMS;
    const holdRaw = opts.holdSec;
    const hold = holdRaw === undefined
      ? this._emotionConfig.holdSec
      : clamp(finite(Number(holdRaw), this._emotionConfig.holdSec), 0, 600);
    if (E.plan !== plan) E.weight = 0; // 换表情：从基准淡入，避免上一张表情直接跳成新表情
    E.name = canonical;
    E.requested = canonical;
    E.plan = plan;
    E.target = w;
    E.holdSec = hold;
    E.holdRemaining = hold;
    E.smoothSec = clamp(finite(Number(opts.smoothSec), this._emotionConfig.smoothSec), 0.02, 5);
    this.emotionStats.changes++;
    this._dirty = true;
    return true;
  }

  /** 清除当前情绪（等价于 `setEmotion('neutral')`，权重按 smoothSec 淡回 0） */
  clearEmotion() {
    return this.setEmotion('neutral');
  }

  /**
   * 与 PMX `setExpression` 对齐的别名：设置语义表情（默认**不自动衰减**，显式传 holdSec 可开）。
   * @param {string} name
   * @param {number} [weight=1]
   * @param {{holdSec?:number, smoothSec?:number}} [options]
   * @returns {boolean}
   */
  setExpression(name, weight = 1, options = {}) {
    const opts = options && typeof options === 'object' ? { ...options } : {};
    if (opts.holdSec === undefined) opts.holdSec = 0;
    return this.setEmotion(name, weight, opts);
  }

  /**
   * 复位表情：不带参数 → 清除当前情绪；带名字 → 若是当前/最近请求的情绪则清除。
   * @param {string} [name]
   * @returns {boolean}
   */
  resetExpression(name) {
    if (name === undefined || name === null) return this.clearEmotion();
    const canonical = normalizeLive2DEmotion(name);
    if (!canonical) return false;
    const E = this._emotion;
    if (canonical === 'neutral') return this.clearEmotion();
    if (canonical !== E.name && canonical !== E.requested) return false;
    return this.clearEmotion();
  }

  /**
   * 列出 9 个语义情绪在本模型上的可用情况（冷路径，返回新数组）。
   * 每项：`{ name, available, source, expressionName, targets:[{id, op, amount}], active, weight }`。
   */
  listEmotions() {
    const plans = this._emotionPlans;
    const E = this._emotion;
    const ids = this.model ? this.model.parameters.ids : null;
    const out = [];
    for (let i = 0; i < LIVE2D_EMOTIONS.length; i++) {
      const name = LIVE2D_EMOTIONS[i];
      const plan = plans ? plans.byName[name] : null;
      const active = E.name === name && E.weight > 0;
      const targets = [];
      if (plan && ids) {
        for (let t = 0; t < plan.targets.length; t++) {
          const target = plan.targets[t];
          targets.push({
            id: ids[target.index],
            op: (target.op === EMOTION_OP_ADD || target.op === EMOTION_OP_ADDA)
              ? 'add' : target.op === EMOTION_OP_SET ? 'set' : 'mul',
            amount: Math.round(target.a * 10000) / 10000,
          });
        }
      }
      out.push({
        name,
        available: !!(plan && plan.available),
        source: plan ? plan.source : 'none',
        expressionName: plan ? plan.expressionName : null,
        targets,
        active,
        weight: active ? Math.round(E.weight * 1000) / 1000 : 0,
      });
    }
    return out;
  }

  /** 与 PMX `listExpressions` 对齐的别名（Live2D 侧即 9 个语义情绪的可用清单） */
  listExpressions() {
    return this.listEmotions();
  }

  /** 情绪状态快照（冷路径；HUD / 测试 / 宿主页排障用） */
  getEmotionInfo() {
    const E = this._emotion;
    const plan = E.plan;
    const round3 = (v) => Math.round((Number.isFinite(v) ? v : 0) * 1000) / 1000;
    return {
      version: '1.0.0',
      loaded: this.loaded === true,
      names: LIVE2D_EMOTIONS.slice(),
      current: E.name,
      requested: E.requested,
      weight: round3(E.weight),
      targetWeight: round3(E.target),
      holdSec: round3(E.holdSec),
      holdRemainingSec: round3(E.holdRemaining),
      smoothSec: E.smoothSec,
      defaultHoldSec: this._emotionConfig.holdSec,
      plan: plan
        ? {
          name: plan.name,
          source: plan.source,
          expressionName: plan.expressionName,
          targets: plan.targets.length,
        }
        : null,
      expressions: this._expressions.map((e) => ({ name: e.name, file: e.file, params: e.params.length })),
      stats: {
        changes: this.emotionStats.changes,
        cleared: this.emotionStats.cleared,
        skipped: this.emotionStats.skipped,
        missed: this.emotionStats.missed,
        decays: this.emotionStats.decays,
        expressionFiles: this.emotionStats.expressionFiles,
        expressionLoaded: this.emotionStats.expressionLoaded,
        expressionFailed: this.emotionStats.expressionFailed,
        expressionParams: this.emotionStats.expressionParams,
        paramFallbacks: this.emotionStats.paramFallbacks,
        frameWrites: this._emotionChanged,
      },
      items: this.listEmotions(),
    };
  }

  /**
   * 停止当前动作（可选淡出）。
   * @param {number} [fadeOut] 淡出秒数；不传则用播放时的 fadeOut；0 = 立即停
   * @returns {boolean} 是否有动作被停
   */
  stopMotion(fadeOut) {
    const m = this._motion;
    if (!m.active) return false;
    const fade = Number.isFinite(fadeOut) ? Math.max(0, fadeOut) : m.fadeOut;
    m.stopping = true;
    m.stopElapsed = 0;
    m.stopFadeOut = fade;
    if (!(fade > 0)) {
      m.active = false;
      m.stopping = false;
      m.weight = 0;
    }
    this._dirty = true;
    return true;
  }

  /**
   * 当前动作状态（冷路径，返回新对象；HUD/测试用，不要每帧调用）。
   * @returns {{active:boolean, stopping:boolean, finished:boolean, group:string, index:number,
   *   source:string, time:number, duration:number, progress:number, loop:boolean, weight:number,
   *   priority:number, fadeIn:number, fadeOut:number,
   *   curves:{bound:number, modelCurves:number, partCurves:number, total:number}, groups:string[]}}
   */
  motionState() {
    const m = this._motion;
    const motion = m.motion;
    const bindings = motion
      ? motion.bindings
      : { bound: 0, modelCurves: 0, partCurves: 0, total: 0 };
    return {
      active: m.active,
      stopping: m.stopping,
      finished: m.finished,
      group: m.group,
      index: m.index,
      source: m.source,
      time: m.time,
      duration: m.duration,
      progress: m.duration > 0 ? m.time / m.duration : 0,
      loop: m.loop,
      weight: m.weight,
      priority: m.priority,
      fadeIn: m.fadeIn,
      fadeOut: m.fadeOut,
      curves: bindings,
      groups: this.motionGroupNames.slice(),
      /** 待机底层（动作结束后的淡入 Idle；时间轴持续走） */
      idle: {
        armed: this._idleLayer.armed,
        active: this._idleLayer.active,
        stopping: this._idleLayer.stopping,
        source: this._idleLayer.source,
        time: this._idleLayer.time,
        duration: this._idleLayer.duration,
        weight: this._idleLayer.weight,
        loopSafe: this._idleLayer.loopSafe,
        wrapFade: this._idleLayer.wrapFade,
      },
    };
  }

  /**
   * 物理开关（默认开）。关掉后 `physics3.evaluate()` 不再被调用，物理输出参数保持最后一次的值。
   * @param {boolean} enabled
   * @returns {boolean} 生效后的状态
   */
  setPhysicsEnabled(enabled) {
    this.physicsEnabled = enabled !== false;
    if (this.physics3) this.physics3.setEnabled(this.physicsEnabled);
    this._dirty = true;
    return this.physicsEnabled;
  }

  /** 姿势（部件互斥）开关（默认开）。关掉后不再写 `parts.opacities`。 */
  setPoseEnabled(enabled) {
    this.poseEnabled = enabled !== false;
    this._dirty = true;
    return this.poseEnabled;
  }

  /**
   * 动画子系统快照（冷路径；HUD / 排错用）。
   * 包含：加载统计、组名、物理结构、pose 结构、当前动作、最近一帧各阶段耗时。
   */
  getAnimInfo() {
    const physics = this.physics3;
    const pose = this.pose3;
    return {
      ...this.animStats,
      enabled: {
        motion: this.motionGroupNames.length > 0,
        physics: this.physics3 !== null && this.physicsEnabled === true,
        pose: this.pose3 !== null && this.poseEnabled === true,
      },
      groups: this.motionGroupNames.slice(),
      groupSizes: this.motionGroupNames.map((name) => ({
        name,
        count: this.motionGroups[name] ? this.motionGroups[name].length : 0,
      })),
      physics: physics ? {
        settings: physics.physics.settingCount,
        inputs: physics.physics.inputCount,
        outputs: physics.physics.outputCount,
        vertices: physics.physics.vertexCount,
        stepSeconds: physics.stepSeconds,
        steps: physics.steps,
        lastMaxDelta: physics.maxDelta,
        enabled: physics.enabled,
        missingInputs: physics.missingInputs,
        missingOutputs: physics.missingOutputs,
      } : null,
      pose: pose ? {
        groups: pose.groups.length,
        parts: pose.parts.length,
        fadeInTime: pose.fadeInTime,
        ...pose.bindings,
      } : null,
      /** 程序化待机（semantically resolved params / stats / output） */
      idle: this.getIdleInfo(),
      current: this.motionState(),
      lastFrame: {
        applyParamsMs: this._animProfile.applyParamsMs,
        motionMs: this._animProfile.motionMs,
        overrideMs: this._animProfile.overrideMs,
        idleMs: this._animProfile.idleMs,
        physicsMs: this._animProfile.physicsMs,
        poseMs: this._animProfile.poseMs,
        coreUpdateMs: this._animProfile.coreUpdateMs,
        motionCurvesApplied: this._animProfile.motionCurvesApplied,
        overrideChanged: this._overrideChanged,
        idleChanged: this._idleChanged,
        physicsDelta: this._physicsDelta,
        poseChanged: this._poseChanged,
      },
    };
  }

  // ───────────────────────────── 渲染 ─────────────────────────────

  /**
   * 画一帧（Canvas2D 降级路径）。
   *
   * 帧结构（三个阶段，全部对应 adapter.profile 的字段）：
   *   ① core：update() 里 `_applyParameters() + model.update()`；
   *   ② readVerts：`_planFrame()` —— 刷新 vertexPositions/opacities、复用绘制序、包围盒 + 视口剔除；
   *   ③ submit：按可见列表逐 drawable 绘制（WebGL 渲染器走 `submitMesh()`，不执行这段）。
   *
   * 降帧策略（configurePerf 打开后生效，默认关，保证与优化前逐帧一致）：
   *   - `skipUnchanged`：参数没变 + 姿态静止 + 无时间驱动动画（呼吸）→ 整帧不画；
   *   - `idleFps`：输入没变但还有呼吸在动 → 限制重绘频率（脏帧不节流）。
   *
   * @param {number} [nowOverrideMs] 可选单调时钟（测试用；浏览器/引擎不传）
   */
  render(nowOverrideMs) {
    const ctx = this.ctx;
    if (!ctx) {
      // submit-only 模式（allowNo2d）：canvas 被 WebGL 渲染器占用，Canvas2D 路径不可用
      if (this._no2d && this.loaded && !this._warnedNo2dRender) {
        this._warnedNo2dRender = true;
        this.warnings.push(
          'submit-only 模式（allowNo2d）下 render() 是 no-op：请改用 submitMesh(renderer) 出图（docs/PERF_KIRIN.md §8.1）',
        );
      }
      return;
    }
    if (!this.loaded || this.disposed) return;
    if (typeof ctx.setTransform !== 'function' || typeof ctx.clearRect !== 'function') return;
    if (typeof ctx.transform !== 'function' || typeof ctx.drawImage !== 'function') {
      if (!this._warnedNo2dTransform) {
        this._warnedNo2dTransform = true;
        this.warnings.push('当前 2D 上下文不支持 transform/drawImage，Live2D 网格贴图已跳过（降级，不会崩）');
      }
      return;
    }
    if (!this._cache) this._buildStaticCache();

    const now = Number.isFinite(nowOverrideMs) ? nowOverrideMs : nowMs();
    // ① 脏帧跳过（省掉整帧的 Core 读取 + 绘制；默认关闭）
    if (this.perf.skipUnchanged === true && this._dirty === false
      && this._idle === true && this._hasTimeDrivenMotion === false) {
      this._allocStats.skippedDirty++;
      return;
    }
    // ② idle 降帧（输入没变、但呼吸还在动：按 idleFps 限制重绘）
    const interval = this._idleIntervalMs;
    if (interval > 0 && this._idle === true && this._dirty === false
      && now - this._lastRenderNow < interval) {
      this._allocStats.idleThrottled++;
      return;
    }
    this._allocStats.renderFrames++;
    this._lastRenderNow = now;

    const profiling = this.perf.profile === true;
    const tRenderStart = profiling ? nowMs() : 0;

    const dpr = this.dpr;
    const w = this.width;
    const h = this.height;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = this.bundle && this.bundle.background ? this.bundle.background : '#0b0f16';
    ctx.fillRect(0, 0, w, h);

    const view = this._computeView(w, h);
    const tRead = profiling ? nowMs() : 0;
    const pool = this._planFrame(view);
    const readVertsMs = profiling ? nowMs() - tRead : 0;

    ctx.save();
    ctx.translate(view.offsetX, view.offsetY);
    ctx.scale(view.scale, -view.scale);
    ctx.imageSmoothingEnabled = true;
    if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'medium';

    const tSubmit = profiling ? nowMs() : 0;
    const coreUtils = this._utils;
    for (let v = 0; v < pool.visibleCount; v++) {
      const index = pool.visible[v];
      try {
        this._drawDrawable(ctx, index, view, coreUtils);
      } catch (err) {
        // 单个 drawable 出错不应该让整帧白屏：跳过并记录一次
        if (this.warnings.length < 50) this.warnings.push(`drawable ${index} 渲染失败并跳过：${err && err.message ? err.message : err}`);
      }
    }
    ctx.restore();
    this.framesRendered++;

    const submitMs = profiling ? nowMs() - tSubmit : 0;
    const renderMs = profiling ? nowMs() - tRenderStart : 0;
    this._dirty = false;
    this._recordProfile(this._pendingCoreUpdateMs, readVertsMs, submitMs, renderMs);
  }

  // ───────────────────── 性能层：静态缓存 / 帧池 / 提交 ─────────────────────

  /**
   * 静态信息缓存（load() 之后调用一次）。
   *
   * 只读一次：`textureIndices / drawOrders / maskCounts / vertexCounts / indexCounts /
   * blendModes / constantFlags / ids / vertexUvs / indices / masks`。
   * 每帧刷新：`vertexPositions`（引用）、`opacities`、`dynamicFlags`（Core 原地改写）。
   *
   * 为什么贴图尺寸也缓存：`img.naturalWidth` 是 DOM 属性，逐 drawable 每帧读会跨到宿主层；
   * 这里在 load 时算好 `{iw, ih}`，热路径只读两个数字。
   */
  _buildStaticCache() {
    const model = this.model;
    const d = model.drawables;
    const count = d.count;
    const offscreenCount = model.offscreens ? model.offscreens.count : 0;
    const total = count + offscreenCount;
    if (this._framePool && this._framePool.total !== total) this._allocStats.poolAllocations++;

    this._cache = {
      builds: (this._cache ? this._cache.builds : 0) + 1,
      drawables: d,
      count,
      ids: d.ids.slice(),
      textureIndices: new Int32Array(d.textureIndices),
      drawOrders: new Int32Array(d.drawOrders),
      maskCounts: new Int32Array(d.maskCounts),
      // 每个 drawable 的父部件下标（-1 = 无父部件）。
      // 官方渲染器会把「部件透明度」乘进 drawable 透明度，
      // 我们用 PartOpacity 曲线隐藏的图层（表情/眼型/嘴型变体）就是靠这个消失的 ——
      // 之前没乘，所以被隐藏的图层照样画出来（真机「图层隐藏没做」）。
      parentParts: (d.parentPartIndices ? new Int32Array(d.parentPartIndices) : null),
      vertexCounts: new Int32Array(d.vertexCounts),
      indexCounts: new Int32Array(d.indexCounts),
      blendModes: new Int32Array(d.blendModes),
      constantFlags: new Uint8Array(d.constantFlags),
      uvs: d.vertexUvs.slice(),          // 元素是 Core 的 Float32Array 视图（稳定，只读引用）
      indices: d.indices.slice(),        // 元素是 Core 的 Uint16Array 视图
      masks: d.masks.slice(),            // 每个元素是 Int32Array（长度 = maskCounts[i]）
      positions: d.vertexPositions.slice(), // 每帧刷新引用
      opacities: d.opacities,            // 每帧刷新引用
      dynamicFlags: d.dynamicFlags,      // 每帧刷新引用
      bbox: new Float32Array(count * 4), // 包围盒缓存（每帧按当前变形重算，不分配）
    };
    this._allocStats.staticCacheBuilds++;

    this._framePool = {
      capacity: total,
      total,
      drawableCount: count,
      offscreenCount,
      visible: new Int32Array(total),
      opacities: new Float32Array(total), // 每帧生效透明度 = drawable × 父部件（官方语义）
      visibleCount: 0,
      sequence: new Int32Array(total).fill(-1),
      ordersPrev: new Int32Array(total),
      ordersLength: -1, // -1 = 还没建过；与当前 orders 比较后决定复用还是重建
    };
    this._drawSequence = this._framePool.sequence;

    this._textureInfo = this.textures.map((img) => {
      if (!img) return null;
      const iw = positive(img.naturalWidth, positive(img.width, 0));
      const ih = positive(img.naturalHeight, positive(img.height, 0));
      return { iw, ih };
    });
    this._buildParamPlan();
    // 程序化待机：按模型参数语义建实例（必须在 _buildParamPlan 之后、physics 已加载之后）
    this._setupProcIdle();
    // 语义情绪：按模型参数 + 已加载的 .exp3 建计划（必须在 _loadExpressions 之后）
    this._setupEmotion();

    // 背景色（WebGL 渲染器 beginFrame 要数值 clearColor）+ GPU 直连资源重新准备
    this._backgroundRgba = parseBackgroundRgba(this.bundle ? this.bundle.background : null, [0.043, 0.059, 0.086, 1]);
    this._gpuSink = null;
    this._gpuModelId = 0;
    this._gpuIds = null;
    this._gpuNdc = [];
    this._gpuTextureKeys = [];
    this._gpuMaskLists = [];
    this._gpuMaskIds = null;
    this._gpuMaskStamp = null;
    this._gpuFrameStamp = 0;
  }

  /**
   * 为 `src/render/webgl.js`（WebGLRenderer）准备直连资源（冷路径，每个模型/渲染器一次）：
   *   - 每个 drawable 一块预分配 NDC 位置缓冲（热路径原地写，零分配）；
   *   - 稳定 mesh id（renderer 用 id + texture 缓存静态拓扑，要求 id 稳定、UV/索引不变）；
   *   - 贴图注册（renderer.registerTexture，同一个渲染器只注册一次）。
   * 识别方式：sink 同时有 `registerTexture` 与 `beginFrame`（即 WebGLRenderer），
   * 否则走 §8.3 的通用 sink 契约（positions 为模型单位）。
   * @returns {boolean} 是否进入 GPU 直连模式
   */
  _ensureGpuResources(sink) {
    if (!this._cache) return false;
    if (this._gpuSink === sink && this._gpuIds) return this._gpuTextureKeys.length > 0;
    this._gpuSink = sink;
    this._gpuModelId = gpuModelSequence++;
    const cache = this._cache;
    const count = cache.count;
    const ids = new Int32Array(count);
    const ndc = new Array(count);
    for (let i = 0; i < count; i++) {
      ids[i] = this._gpuModelId * 100000 + i;
      ndc[i] = new Float32Array(cache.vertexCounts[i] * 2);
    }
    this._gpuIds = ids;
    this._gpuNdc = ndc;

    const keys = new Array(this.textures.length);
    for (let t = 0; t < this.textures.length; t++) {
      const img = this.textures[t];
      if (!img) { keys[t] = null; continue; }
      const key = `live2d-${this._gpuModelId}-tex-${t}`;
      const record = typeof sink.registerTexture === 'function'
        // 缩小过滤：2048² 图集画到 ~300px 的头是 6~10 倍缩小，无 mipmap 的 LINEAR 会走样
      // （真机表现为睫毛/描边「虚线感」）。默认关，可由 adapter.options.mipmap 打开做 A/B。
      ? sink.registerTexture(key, img, { filter: 'linear', mipmap: this.options.mipmap === true })
        : null;
      keys[t] = record || key;
    }
    this._gpuTextureKeys = keys;

    // ── 模板遮罩用的池化资源（冷路径一次性建好，热路径只改引用 → 零分配）──
    // 每个带遮罩的 drawable 预先建一个「遮罩源列表」，元素对象也是预分配的；
    // 遮罩源的 mesh id 用**负数**：`-(modelId*100000 + 源 drawable 序号 + 1)`。
    //   - 负数不会和本体的正数 id 撞（渲染器的拓扑缓存键）；
    //   - 同一个遮罩源被多个 drawable 复用时 id 相同 → 渲染器只给它分配一段顶点 slot
    //     （Hiyori：8 次引用 / 2 个源；hk416：18 次引用 / 9 个源）。
    const maskCounts = cache.maskCounts;
    const maskLookup = cache.masks;
    const maskLists = new Array(count);
    const maskIds = new Int32Array(count);
    for (let i = 0; i < count; i++) {
      const maskCount = maskCounts[i];
      maskIds[i] = 0;
      if (!(maskCount > 0)) { maskLists[i] = null; continue; }
      const sources = maskLookup[i];
      const list = new Array(maskCount);
      for (let m = 0; m < maskCount; m++) {
        const source = sources && m < sources.length ? sources[m] : -1;
        const sourceId = source >= 0 && source < count
          ? -(this._gpuModelId * 100000 + source + 1)
          : 0;
        // 池化元素：positions/uvs/indices 每帧被重新指向当前帧的缓冲区；inverted 是反向遮罩位
        const srcIdx = source >= 0 ? source : -source - 1;
        const texIndex = srcIdx >= 0 && srcIdx < count ? cache.textureIndices[srcIdx] : -1;
        list[m] = {
          id: sourceId, positions: null, uvs: null, indices: null, inverted: false,
          texture: texIndex >= 0 ? (this._gpuTextureKeys[texIndex] || null) : null,
        };
      }
      maskLists[i] = list;
    }
    this._gpuMaskLists = maskLists;
    this._gpuMaskIds = maskIds;
    // 本帧已写过 NDC 顶点的 drawable（「本体」和「遮罩源」两种身份共用一份标记）：
    // Core 每帧原地改写 vertexPositions，遮罩源必须与本体同帧，否则遮罩滞后一帧。
    this._gpuMaskStamp = new Int32Array(count);
    this._gpuFrameStamp = 0;

    if (typeof sink.resize === 'function') sink.resize(this.width, this.height, this.dpr);
    return true;
  }

  /**
   * 组装本帧的遮罩源列表（热路径零分配：列表与元素对象在 `_ensureGpuResources` 里建好，
   * 这里只把 `positions/uvs/indices` 三个引用指向当前帧的缓冲区）。
   *
   * 关键点：**遮罩源必须和本体同帧**。Core 的 `drawables.vertexPositions` 是每帧原地改写的，
   * 适配器自己的 NDC 缓冲也是每帧覆盖写；如果遮罩源这一帧没被刷新（比如它被剔除/不可见），
   * 遮罩就会用上一帧的形状 —— 表现为「脸在动、眼窝/腮红的洞不动」的错位。
   * 所以这里用 `_gpuMaskStamp` 做「本帧是否已写过」的标记，遮罩源没写过就立刻写一次。
   *
   * 反向遮罩（真正实现，不降级）：Core 有两种表达，两种都认——
   *   ① `masks[i]` 里是**负索引**（老版本约定，`-idx-1`；越界时退回 `-idx`）；
   *   ② 遮罩源 drawable 的 `constantFlags` 上 `csmIsInvertedMaskBit`（bit3，Core 6 的正规位）。
   * 解出来的布尔位挂到 `entry.inverted`，渲染器用高半字节写反选、本体测试要求它没被覆盖。
   *
   * @returns {Array|null} 可直接挂到 mesh.mask 上的池化列表；null = 本帧不裁切
   */
  _buildMaskList(index, maskIndices, maskCount, view, stamp) {
    const list = this._gpuMaskLists ? this._gpuMaskLists[index] : null;
    if (!list || list.length !== maskCount) return null;
    const cache = this._cache;
    const count = cache.count;
    const stamps = this._gpuMaskStamp;
    if (!stamps) return null;
    const utils = this._utils;
    const constantFlags = cache.constantFlags;
    const hasInvertedBit = !!(utils && typeof utils.hasIsInvertedMaskBit === 'function');
    for (let m = 0; m < maskCount; m++) {
      const raw = maskIndices[m];
      let source = raw;
      let inverted = false;
      if (raw < 0) {
        // 老约定：负索引 = 反选。`-idx-1` 是 Cubism 3 的写法，越界时退回 `-idx`（另一种方言）
        inverted = true;
        source = -raw - 1;
        if (!(source >= 0 && source < count)) source = -raw;
      }
      if (!(source >= 0 && source < count)) return null;
      if (hasInvertedBit && utils.hasIsInvertedMaskBit(constantFlags[source])) inverted = true;
      // 同帧顶点：没写过就写（本体可能已经是本帧写过的那一个 → 直接复用）
      if (stamps[source] !== stamp) {
        this._writeNdcPositions(source, view);
        stamps[source] = stamp;
      }
      const entry = list[m];
      entry.positions = this._gpuNdc[source];
      entry.uvs = cache.uvs[source];
      entry.indices = cache.indices[source];
      entry.inverted = inverted;
      if (inverted) this.renderStats.maskInverted++;
    }
    return list;
  }

  /**
   * 把某个 drawable 的模型坐标顶点写成 NDC（渲染器要求的坐标）：
   *   模型 → CSS 像素：px = offsetX + x*scale，py = offsetY - y*scale
   *   CSS → NDC：      nx = 2*px/width - 1，ny = 1 - 2*py/height
   * 写进 load 时预分配的 `_gpuNdc[index]`，热路径零分配。
   */
  _writeNdcPositions(index, view) {
    const src = this._cache.positions[index];
    const out = this._gpuNdc[index];
    const scale = view.scale;
    const offsetX = view.offsetX;
    const offsetY = view.offsetY;
    const invW = 2 / this.width;
    const invH = 2 / this.height;
    for (let k = 0, j = 0; k + 1 < src.length; k += 2, j += 2) {
      out[j] = (offsetX + src[k] * scale) * invW - 1;
      out[j + 1] = 1 - (offsetY - src[k + 1] * scale) * invH;
    }
  }

  /**
   * 绘制序预排序 + 复用。
   *
   * `getRenderOrders()` 返回的是"drawable i 的绘制序号(rank)"（官方 renderer 反转成
   * `_sortedObjectsIndexList[rank]=i`）。直接按数组顺序画会把脸盖在眼睛上面（老坑）。
   *
   * 这里**不每帧 sort**：拿 Core 缓存的 orders 数组做签名比较，只有变化时才重建序列；
   * 比较/重建都用预分配 Int32Array，零分配。
   */
  _syncDrawSequence() {
    const pool = this._framePool;
    if (!pool) return;
    const orders = this.model.getRenderOrders();
    const total = pool.total;
    const n = Math.min(total, orders.length);
    const prev = pool.ordersPrev;
    let same = pool.ordersLength === n;
    if (same) {
      for (let i = 0; i < n; i++) {
        if (prev[i] !== orders[i]) { same = false; break; }
      }
    }
    if (same) {
      this._allocStats.sequenceReuses++;
      return;
    }
    const seq = pool.sequence;
    seq.fill(-1);
    const drawableCount = pool.drawableCount;
    for (let i = 0; i < n; i++) {
      const rank = orders[i];
      if (!(rank >= 0 && rank < total)) continue;
      seq[rank] = i < drawableCount ? i : -(i - drawableCount + 1);
    }
    for (let i = 0; i < n; i++) prev[i] = orders[i];
    pool.ordersLength = n;
    this._allocStats.sequenceBuilds++;
  }

  /**
   * readVerts 阶段（零分配）：
   *   1) 只刷新每帧会变的东西：顶点数组引用、opacities、dynamicFlags；
   *   2) 复用/重建绘制序（不 sort）；
   *   3) 按绘制序做可见性/透明度/贴图/包围盒视口剔除，填出 `visible` 列表。
   * 返回帧池（visibleCount 是本帧真正要画的 drawable 数）。
   */
  _planFrame(view) {
    const cache = this._cache;
    const pool = this._framePool;
    if (!cache || !pool) return pool;
    const d = cache.drawables;
    const count = cache.count;
    const stats = this.renderStats;

    // ① 每帧必须刷新的动态数据（静态 uv/indices/drawOrders/maskCounts 一律不碰）
    const positions = d.vertexPositions;
    for (let i = 0; i < count; i++) cache.positions[i] = positions[i];
    cache.opacities = d.opacities;
    cache.dynamicFlags = d.dynamicFlags;

    // ② 绘制序复用（orders 不变时只做一遍签名比较）
    this._syncDrawSequence();

    // ③ 统计清零（只写字段，不换对象，避免 HUD 每帧产生垃圾）
    stats.drawables = 0;
    stats.drawn = 0;
    stats.skippedInvisible = 0;
    stats.skippedTransparent = 0;
    stats.skippedNoTexture = 0;
    stats.skippedMasked = 0;
    stats.masked = 0;
    stats.maskInverted = 0;
    stats.triangles = 0;
    stats.offscreenSkips = 0;
    stats.unknownBlend = 0;
    stats.culled = 0;
    stats.visible = 0;
    stats.gpuRejected = 0;

    const seq = pool.sequence;
    const visible = pool.visible;
    const cull = this.perf.cull === true;
    const utils = this._utils;
    const hasIsVisibleBit = !!(utils && typeof utils.hasIsVisibleBit === 'function');
    const scale = view.scale;
    const offsetX = view.offsetX;
    const offsetY = view.offsetY;
    const width = this.width;
    const height = this.height;
    const bbox = cache.bbox;
    const opacities = cache.opacities;
    const dynamicFlags = cache.dynamicFlags;
    let visibleCount = 0;

    for (let rank = 0; rank < seq.length; rank++) {
      const index = seq[rank];
      if (index < 0) { stats.offscreenSkips++; continue; } // TODO: offscreen 渲染目标（Hiyori 没有）
      if (index >= count) continue;
      stats.drawables++;

      if (hasIsVisibleBit && !utils.hasIsVisibleBit(dynamicFlags[index])) { stats.skippedInvisible++; continue; }
      // ★ 不要自己乘部件透明度：实测 Core 已把 part opacity **烘焙**进 drawable opacity。
      //   实验（<local-workdir>/_scratch/t42-part-bake.mjs）：把 part.opacity 设 0.5 后 update，
      //   子 drawable 的 opacities[j] 直接变成 0.5。再乘一次就是 o²，
      //   眨眼/pose 过渡期整块偏透明、露出底层白色 —— 真机「一只眼变白」就是这么来的。
      //   （依据 docs/RENDERER_SPEC.md §4，T-4.2）
      const effOpacity = clamp01(opacities[index]);
      pool.opacities[index] = effOpacity;
      if (!(effOpacity > 0.002)) { stats.skippedTransparent++; continue; }
      if (cache.vertexCounts[index] < 3 || cache.indexCounts[index] < 3) { stats.skippedTransparent++; continue; }
      const textureIndex = cache.textureIndices[index];
      const info = this._textureInfo[textureIndex];
      if (!info || !(info.iw > 0) || !(info.ih > 0)) { stats.skippedNoTexture++; continue; }

      // 包围盒（按当前变形重算，写进预分配 Float32Array；同时给剔除 / submitMesh 用）
      const pos = cache.positions[index];
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let k = 0; k + 1 < pos.length; k += 2) {
        const x = pos[k];
        const y = pos[k + 1];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      const base = index * 4;
      bbox[base] = minX;
      bbox[base + 1] = minY;
      bbox[base + 2] = maxX;
      bbox[base + 3] = maxY;

      if (cull) {
        // 模型坐标（Y 向上）→ CSS 像素：screenX = offsetX + x*scale，screenY = offsetY - y*scale
        const sx0 = offsetX + minX * scale;
        const sx1 = offsetX + maxX * scale;
        const sy0 = offsetY - maxY * scale;
        const sy1 = offsetY - minY * scale;
        if (sx1 < -CULL_MARGIN_PX || sy1 < -CULL_MARGIN_PX
          || sx0 > width + CULL_MARGIN_PX || sy0 > height + CULL_MARGIN_PX) {
          stats.culled++;
          continue;
        }
      }
      visible[visibleCount++] = index;
    }
    pool.visibleCount = visibleCount;
    stats.visible = visibleCount;
    return pool;
  }

  /**
   * 把 `options.maskMode` 推给渲染器（幂等，只在变化时调用 setMaskMode）。
   *
   * 为什么要适配器来推：渲染器是宿主页创建的，适配器只拿到 sink 对象；遮罩实现的选择
   * 属于「画面策略」，应该由画面后端（Live2D）表达，而不是让宿主页去摸渲染器内部字段。
   * 没有 `setMaskMode` 的 sink（自研/远端渲染器、测试 mock）直接跳过 —— 它们的遮罩语义
   * 由自己决定，适配器不越权。
   */
  _syncMaskMode(sink) {
    const wanted = typeof this.options.maskMode === 'string' ? this.options.maskMode : 'offscreen';
    const effective0 = typeof sink.getMaskMode === 'function' ? sink.getMaskMode() : null;
    if (this._appliedMaskMode === wanted && effective0 === this._appliedMaskModeEffective) return;
    if (typeof sink.setMaskMode !== 'function') {
      this._appliedMaskMode = wanted;
      this._appliedMaskModeEffective = effective0;
      return;
    }
    const effective = sink.setMaskMode(wanted);
    this._appliedMaskMode = wanted;
    this._appliedMaskModeEffective = effective === undefined ? wanted : effective;
    this.maskModeEffective = this._appliedMaskModeEffective;
  }

  /**
   * 把本帧可见 drawable **按绘制序**提交给外部渲染器。
   *
   * 两种 sink 形态，自动识别：
   *
   * ── A. WebGL 渲染器直连（`src/render/webgl.js`）──────────────────────────
   * sink 同时有 `submitMesh / registerTexture / beginFrame`（即 `WebGLRenderer`）时走这条：
   *   - 贴图在首帧 `registerTexture(key, img)` 注册一次，之后传 key/记录；
   *   - `positions` 由适配器换算成 **NDC**（渲染器要求），写进每个 drawable 预分配的缓冲；
   *   - `id` 是稳定数值（渲染器的静态拓扑缓存键），`blend` 是 0..3 的混合编号；
   *   - 帧边界由适配器调 `sink.beginFrame({clearColor, clear})` / `sink.endFrame()`。
   * ```js
   * const renderer = createRenderer({ canvas, prefer: 'webgl2' }); // 可能为 null
   * adapter.update(dt, params);
   * if (renderer) adapter.submitMesh(renderer); else adapter.render();
   * ```
   *
   * ── B. 通用 sink（自研/远端渲染器、测试用）────────────────────────────
   * ```js
   * const sink = {
   *   beginFrame(info) {},   // 可选：{width,height,dpr,scale,offsetX,offsetY,background,frames,drawables}
   *   submitMesh(mesh) {},   // 必需：mesh 是同一个复用对象，必须同步消费/拷走
   *   endFrame(stats) {},    // 可选：适配器的 renderStats（只读视图）
   * };
   * ```
   * 这条里 `positions` 是**模型单位、Y 向上**，`texture` 是图片对象（见 docs/PERF_KIRIN.md §8）。
   *
   * @param {object|Function} sink 渲染器对象（带 submitMesh）或单个函数
   * @returns 本帧 renderStats（与 Canvas2D 共用同一套统计）
   */
  submitMesh(sink) {
    const hasSink = !!sink && (typeof sink.submitMesh === 'function' || typeof sink === 'function');
    if (!hasSink) throw new Error('Live2DAdapter.submitMesh: sink 必须是函数或带 submitMesh() 的渲染器对象');
    if (!this.loaded || this.disposed) return this.renderStats;
    if (!this._cache) this._buildStaticCache();

    const now = nowMs();
    if (this.perf.skipUnchanged === true && this._dirty === false
      && this._idle === true && this._hasTimeDrivenMotion === false) {
      this._allocStats.skippedDirty++;
      return this.renderStats;
    }
    const interval = this._idleIntervalMs;
    if (interval > 0 && this._idle === true && this._dirty === false
      && now - this._lastRenderNow < interval) {
      this._allocStats.idleThrottled++;
      return this.renderStats;
    }
    this._allocStats.submittedFrames++;
    this._lastRenderNow = now;

    const profiling = this.perf.profile === true;
    const tRenderStart = profiling ? nowMs() : 0;
    const view = this._computeView(this.width, this.height);
    const tRead = profiling ? nowMs() : 0;
    const pool = this._planFrame(view);
    const readVertsMs = profiling ? nowMs() - tRead : 0;

    const stats = this.renderStats;
    const cache = this._cache;

    // 识别 WebGLRenderer 直连模式（registerTexture + beginFrame 是它的指纹）
    const gpuMode = typeof sink !== 'function'
      && typeof sink.registerTexture === 'function'
      && typeof sink.beginFrame === 'function';
    if (gpuMode) this._ensureGpuResources(sink);
    if (gpuMode) this._syncMaskMode(sink);

    const frame = this._sinkFrame;
    frame.width = this.width;
    frame.height = this.height;
    frame.dpr = this.dpr;
    frame.scale = view.scale;
    frame.offsetX = view.offsetX;
    frame.offsetY = view.offsetY;
    frame.background = this.bundle && this.bundle.background ? this.bundle.background : '#0b0f16';
    frame.frames = this.frames;
    frame.drawables = this.drawableCount;

    const end = typeof sink.endFrame === 'function' ? sink.endFrame : null;
    if (gpuMode) {
      // WebGL 渲染器的 beginFrame 需要数值 clearColor；清屏由它在 GL 上做
      sink.beginFrame({ clearColor: this._backgroundRgba, clear: true });
    } else {
      const begin = typeof sink.beginFrame === 'function' ? sink.beginFrame : null;
      if (begin) begin.call(sink, frame);
    }

    const tSubmit = profiling ? nowMs() : 0;
    const cmd = this._meshCmd;
    const utils = this._utils;
    let submitted = 0;
    let triangles = 0;
    // 本帧的「NDC 已写过」代数：单调递增，用来保证遮罩源顶点与本体同帧（见 _buildMaskList）。
    // 到顶就清零重来（只是个标记，不参与正确性推导）。maskStamps 为空表示 GPU 资源没建好
    // （理论上不会发生）→ 退化成「每次都写 NDC」，正确性不变、只是多几次换算。
    let stamp = 0;
    const maskStamps = gpuMode ? this._gpuMaskStamp : null;
    if (maskStamps) {
      this._gpuFrameStamp = this._gpuFrameStamp >= 0x7ffffff0 ? 1 : this._gpuFrameStamp + 1;
      stamp = this._gpuFrameStamp;
    }
    for (let v = 0; v < pool.visibleCount; v++) {
      const index = pool.visible[v];
      const textureIndex = cache.textureIndices[index];
      const img = this.textures[textureIndex];
      const info = this._textureInfo[textureIndex];
      if (!img || !info) { stats.skippedNoTexture++; continue; }

      const maskCount = cache.maskCounts[index];
      let maskIndices = null;
      if (maskCount > 0 && this.options.ignoreMasks !== true) {
        maskIndices = cache.masks[index];
        if (!maskIndices || maskIndices.length === 0) { stats.skippedMasked++; continue; }
      }
      const blend = cache.blendModes[index];
      // Cubism 的 colorBlend 数值表（RENDERER_SPEC §3.1，依据 Core live2dcubismcore.js L218-262）：
      //   0 Normal / 1 AddCompatible / 2 MultiplyCompatible / 3 Add / 4 AddGlow / 5 Darken /
      //   6 Multiply / 7 ColorBurn / 8 LinearBurn / 9 Lighten / 10 Screen / 11 ColorDodge /
      //   12 Overlay / 13 SoftLight / 14 HardLight / 15 LinearLight / 16 Hue / 17 Color（-1 None）
      // ⚠️ 不能按「1=add, 2=multiply, 3=screen」理解：3 是 Add（加算），10 才是 Screen。
      // 我们只实现官方 demo 那三档混合函数（Normal/Add/Multiply），其余色值一律回退 Normal
      // 并计入 unknownBlend —— 不猜合成函数（精确实现需要读 dst，见 §3.4 / §7-#7）。
      const colorBlend = (blend < 0 ? 0 : blend) & 0xff;
      let blendId = 0;
      if (colorBlend === 1 || colorBlend === 3 || colorBlend === 4) blendId = 1;       // Add 系列
      else if (colorBlend === 2 || colorBlend === 6) blendId = 2;                       // Multiply 系列
      else if (colorBlend === 10) blendId = 3;                                          // Screen
      else if (colorBlend !== 0) stats.unknownBlend++;
      if (colorBlend > 17) stats.unknownBlend++;

      const base = index * 4;
      cmd.drawableIndex = index;
      cmd.drawOrder = cache.drawOrders[index];
      cmd.textureIndex = textureIndex;
      cmd.uvs = cache.uvs[index];
      cmd.indices = cache.indices[index];
      cmd.vertexCount = cache.vertexCounts[index];
      cmd.indexCount = cache.indexCounts[index];
      cmd.opacity = pool.opacities[index];
      cmd.blend = blendId;
      cmd.blendMode = blendId === 0 ? 'normal' : blendId === 1 ? 'additive' : 'multiplicative';
      cmd.maskCount = maskCount;
      cmd.maskIndices = maskIndices;
      cmd.mask = null;
      // 反向遮罩位属于**本 drawable**（官方 getDrawableInvertedMaskBit = constantFlags bit3），
      // 不是遮罩源的位（SPEC §2.6 / §7-#6）。XYA 全表没有 bit3，此位恒 0。
      cmd.maskInverted = (maskCount > 0 && utils && typeof utils.hasIsInvertedMaskBit === 'function'
        && utils.hasIsInvertedMaskBit(cache.constantFlags[index])) ? 1 : 0;
      cmd.textureWidth = info.iw;
      cmd.textureHeight = info.ih;
      cmd.bboxX0 = cache.bbox[base];
      cmd.bboxY0 = cache.bbox[base + 1];
      cmd.bboxX1 = cache.bbox[base + 2];
      cmd.bboxY1 = cache.bbox[base + 3];

      if (gpuMode) {
        // 渲染器要 NDC 位置 + 注册过的贴图 key/记录 + 稳定 id + 数字 blend（0..3）
        if (!maskStamps || maskStamps[index] !== stamp) {
          this._writeNdcPositions(index, view);
          if (maskStamps) maskStamps[index] = stamp;
        }
        cmd.id = this._gpuIds[index];
        cmd.texture = this._gpuTextureKeys[textureIndex] || null;
        cmd.positions = this._gpuNdc[index];
        cmd.visible = true;
        cmd.modelUnits = false;
        cmd.uvFlipY = true;
        // 遮罩：池化列表 + 同帧顶点（渲染器把它画进 stencil，再按 EQUAL(n) 画本体）
        if (maskIndices && this._gpuMaskLists.length > 0) {
          cmd.mask = this._buildMaskList(index, maskIndices, maskCount, view, stamp);
          if (cmd.mask) stats.masked++;
        }
        const accepted = sink.submitMesh(cmd);
        if (accepted === false) { stats.gpuRejected++; continue; }
      } else {
        cmd.id = undefined;
        cmd.texture = img;
        cmd.positions = cache.positions[index];
        cmd.modelUnits = true;
        if (typeof sink === 'function') sink(cmd);
        else sink.submitMesh(cmd);
      }
      submitted++;
      triangles += (cache.indexCounts[index] / 3) | 0;
    }
    stats.drawn = submitted;
    stats.triangles += triangles;
    stats.framesSubmitted++;
    if (gpuMode) {
      if (typeof sink.endFrame === 'function') sink.endFrame();
    } else if (end) {
      end.call(sink, stats);
    }

    const submitMs = profiling ? nowMs() - tSubmit : 0;
    const renderMs = profiling ? nowMs() - tRenderStart : 0;
    this._dirty = false;
    this._recordProfile(this._pendingCoreUpdateMs, readVertsMs, submitMs, renderMs);
    return stats;
  }

  /**
   * 兼容旧调用：强制重建一次绘制序并返回序列。
   * 热路径不再每帧调用它（render/_planFrame 用 `_syncDrawSequence()` 复用）。
   */
  _buildDrawSequence() {
    if (this._framePool) {
      this._framePool.ordersLength = -1;
      this._syncDrawSequence();
      return this._drawSequence;
    }
    const model = this.model;
    const drawableCount = model.drawables.count;
    const offscreenCount = model.offscreens ? model.offscreens.count : 0;
    const total = drawableCount + offscreenCount;
    if (!this._drawSequence || this._drawSequence.length !== total) {
      this._drawSequence = new Int32Array(total).fill(-1);
    } else {
      this._drawSequence.fill(-1);
    }
    const orders = model.getRenderOrders();
    const n = Math.min(total, orders.length);
    for (let i = 0; i < n; i++) {
      const rank = orders[i];
      if (!(rank >= 0 && rank < total)) continue;
      this._drawSequence[rank] = i < drawableCount ? i : -(i - drawableCount + 1);
    }
    return this._drawSequence;
  }

  /**
   * 模型坐标（Y 向上，原点由 canvasinfo 决定）→ CSS 像素的等比适配。
   * 返回**复用对象** `_view`（热路径零分配）；需要跨帧保存请自己拷字段。
   */
  _computeView(w, h) {
    const view = this._view;
    if (!this.model) return view;
    const ci = this.model.canvasinfo;
    const ppu = positive(ci.PixelsPerUnit, 1);
    const left = -ci.CanvasOriginX / ppu;
    const right = (ci.CanvasWidth - ci.CanvasOriginX) / ppu;
    const bottom = -ci.CanvasOriginY / ppu;
    const top = (ci.CanvasHeight - ci.CanvasOriginY) / ppu;
    const modelW = Math.max(1e-6, right - left);
    const modelH = Math.max(1e-6, top - bottom);
    const scale = Math.min(w / modelW, h / modelH) * positive(this.options.zoom, 1);
    // 画布中心对齐模型画布中心（模型坐标原点就在画布中心：Origin=（W/2,H/2））
    view.scale = scale;
    // 手势平移：**必须在画布内部移动模型**，而不是移动 canvas 元素。
    // 移动 canvas 会让画布外的内容永远画不出来 —— 真机表现就是「拖动后上方出现截断」。
    const panX = finite(this.options.offsetX, 0);   // CSS 像素，向右为正
    const panY = finite(this.options.offsetY, 0);   // CSS 像素，向下为正
    view.offsetX = w / 2 + panX - (left + right) / 2 * scale;
    view.offsetY = h / 2 + panY + (bottom + top) / 2 * scale; // 因为接下来 scale(scale,-scale)
    view.left = left;
    view.right = right;
    view.bottom = bottom;
    view.top = top;
    return view;
  }

  /**
   * 画单个 drawable（Canvas2D 降级路径）。
   * 调用前 `_planFrame()` 已经做过可见性 / 透明度 / 贴图 / 视口剔除，
   * 所以这里只处理：混合模式记数、遮罩降级裁切、逐三角形仿射贴图。
   * 静态信息全部走 `_cache`，热路径不读 Core 的 uv/indices/drawOrders/...。
   */
  _drawDrawable(ctx, index, view, utils) {
    const cache = this._cache;
    const stats = this.renderStats;

    // 混合模式：MVP 一律 source-over。Cubism 5.3 的 blendModes 是 (alpha<<8)|color，
    // 这里只把"非 0"记个计数，视觉上按普通叠加（TODO：lighter/multiply/screen）
    if (cache.blendModes[index] !== 0) {
      stats.unknownBlend++;
      if (!this._warnedUnknownBlend) {
        this._warnedUnknownBlend = true;
        this.warnings.push('blendModes 非 Normal：MVP 按 source-over 画（TODO：支持加算/正片叠底等）');
      }
    }

    // 遮罩：有 maskCounts 的 drawable 用"遮罩 drawable 的三角形"做简单裁切（不是离屏遮罩）
    // options.ignoreMasks 是调试开关：用来确认"画面问题是不是遮罩造成的"
    const maskCount = cache.maskCounts[index];
    let maskIndices = null;
    if (maskCount > 0 && this.options.ignoreMasks !== true) {
      maskIndices = cache.masks[index];
      if (!maskIndices || maskIndices.length === 0) {
        stats.skippedMasked++;
        return;
      }
      for (let m = 0; m < maskIndices.length; m++) {
        const maskIndex = maskIndices[m];
        if (maskIndex < 0 || maskIndex >= cache.count) { stats.skippedMasked++; return; }
        // 反向遮罩（constantFlags bit3）没法用普通 clip 表达，直接跳过这个 drawable（降级，不崩）
        if (utils && typeof utils.hasIsInvertedMaskBit === 'function'
          && utils.hasIsInvertedMaskBit(cache.constantFlags[maskIndex])) {
          stats.skippedMasked++;
          return;
        }
      }
    }

    const positions = cache.positions[index];
    const uvs = cache.uvs[index];
    const indices = cache.indices[index];
    const indexCount = cache.indexCounts[index];
    const textureIndex = cache.textureIndices[index];
    const img = this.textures[textureIndex];
    const info = this._textureInfo[textureIndex];
    if (!img || !info) { stats.skippedNoTexture++; return; }
    const iw = info.iw;
    const ih = info.ih;

    ctx.save();
    if (maskIndices) {
      ctx.beginPath();
      for (let m = 0; m < maskIndices.length; m++) {
        const maskIndex = maskIndices[m];
        this._addMeshPath(ctx, cache.positions[maskIndex], cache.indices[maskIndex], cache.indexCounts[maskIndex]);
      }
      ctx.clip();
      stats.masked++;
    }
    ctx.globalAlpha = clamp01(cache.opacities[index]);

    // 调试开关：每个 drawable 一个纯色，用来确认"网格/顺序"没问题（不读贴图）
    if (this.options.flatShading === true) {
      if (!this._flatColors) {
        // 颜色字符串只在第一次用到时生成一次（冷路径），之后热路径只做下标查找
        this._flatColors = new Array(360);
        for (let c = 0; c < 360; c++) this._flatColors[c] = `hsl(${c} 70% 55%)`;
      }
      ctx.fillStyle = this._flatColors[(index * 47) % 360];
      const count = Math.min(indexCount, indices.length);
      for (let t = 0; t + 2 < count; t += 3) {
        const i0 = indices[t] * 2;
        const i1 = indices[t + 1] * 2;
        const i2 = indices[t + 2] * 2;
        if (i0 + 1 >= positions.length || i1 + 1 >= positions.length || i2 + 1 >= positions.length) continue;
        ctx.beginPath();
        ctx.moveTo(positions[i0], positions[i0 + 1]);
        ctx.lineTo(positions[i1], positions[i1 + 1]);
        ctx.lineTo(positions[i2], positions[i2 + 1]);
        ctx.closePath();
        ctx.fill();
        stats.triangles++;
      }
      ctx.restore();
      stats.drawn++;
      return;
    }

    const pad = 2.5 / Math.max(view.scale, 1e-6); // 约 2.5 CSS px 的外扩：相邻三角形在贴图上连续，重叠加一点可以盖住抗锯齿缝
    const count = Math.min(indexCount, indices.length);
    for (let t = 0; t + 2 < count; t += 3) {
      const i0 = indices[t];
      const i1 = indices[t + 1];
      const i2 = indices[t + 2];
      if (i0 * 2 + 1 >= positions.length || i1 * 2 + 1 >= positions.length || i2 * 2 + 1 >= positions.length) continue;
      const ok = this._drawTriangle(
        ctx, img, iw, ih, pad,
        positions[i0 * 2], positions[i0 * 2 + 1],
        positions[i1 * 2], positions[i1 * 2 + 1],
        positions[i2 * 2], positions[i2 * 2 + 1],
        uvs[i0 * 2], uvs[i0 * 2 + 1],
        uvs[i1 * 2], uvs[i1 * 2 + 1],
        uvs[i2 * 2], uvs[i2 * 2 + 1],
      );
      if (ok) stats.triangles++;
    }
    ctx.restore();
    stats.drawn++;
  }

  /** 把 mesh 的所有三角形加进当前 path（用于遮罩裁切） */
  _addMeshPath(ctx, positions, indices, indexCount) {
    if (!positions || !indices) return;
    const count = Math.min(indexCount, indices.length);
    for (let t = 0; t + 2 < count; t += 3) {
      const a = indices[t] * 2;
      const b = indices[t + 1] * 2;
      const c = indices[t + 2] * 2;
      if (a + 1 >= positions.length || b + 1 >= positions.length || c + 1 >= positions.length) continue;
      ctx.moveTo(positions[a], positions[a + 1]);
      ctx.lineTo(positions[b], positions[b + 1]);
      ctx.lineTo(positions[c], positions[c + 1]);
      ctx.closePath();
    }
  }

  /**
   * 单三角形仿射贴图。
   * 解 (u,v) → (x,y) 的仿射矩阵，然后 clip 三角形 + drawImage 整张贴图。
   * 坐标全是模型单位，外层 CTM 负责缩放/翻转/居中。
   *
   * 热路径纪律：原实现用 `[x0, …].every(Number.isFinite)` —— 每个三角形分配 1~2 个数组
   * （3366 三角形/帧 ≈ 7000 个数组/帧）。这里改成内联有限性判断，**零分配**。
   */
  _drawTriangle(ctx, img, iw, ih, pad,
    x0, y0, x1, y1, x2, y2,
    u0, v0, u1, v1, u2, v2) {
    const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
    if (!(Math.abs(area) > 1e-10)) return false;
    if (!(Number.isFinite(x0) && Number.isFinite(y0) && Number.isFinite(x1) && Number.isFinite(y1)
      && Number.isFinite(x2) && Number.isFinite(y2)
      && Number.isFinite(u0) && Number.isFinite(v0) && Number.isFinite(u1) && Number.isFinite(v1)
      && Number.isFinite(u2) && Number.isFinite(v2))) return false;

    // Cubism 的 UV 是 **V 轴向上**（OpenGL 习惯）：v=0 是贴图底部，v=1 是顶部。
    // Canvas2D 的 drawImage 以左上角为原点，所以换算成图片像素时要做 v → (1-v)。
    // 这一点用 Hiyori 图集验证过：不翻的话脸会采样到发丝/透明区，整张脸变透明。
    const U0 = u0 * iw, V0 = (1 - v0) * ih;
    const du1 = u1 * iw - U0;
    const dv1 = (1 - v1) * ih - V0;
    const du2 = u2 * iw - U0;
    const dv2 = (1 - v2) * ih - V0;
    const det = du1 * dv2 - du2 * dv1;
    if (!(Math.abs(det) > 1e-9)) return false;

    const dx1 = x1 - x0;
    const dy1 = y1 - y0;
    const dx2 = x2 - x0;
    const dy2 = y2 - y0;
    const a = (dx1 * dv2 - dx2 * dv1) / det;
    const b = (dy1 * dv2 - dy2 * dv1) / det;
    const c = (dx2 * du1 - dx1 * du2) / det;
    const d = (dy2 * du1 - dy1 * du2) / det;
    const e = x0 - a * U0 - c * V0;
    const f = y0 - b * U0 - d * V0;
    if (!(Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c)
      && Number.isFinite(d) && Number.isFinite(e) && Number.isFinite(f))) return false;

    // 外扩三角形（避免相邻三角形之间的抗锯齿接缝）
    const cx = (x0 + x1 + x2) / 3;
    const cy = (y0 + y1 + y2) / 3;
    const ex0 = x0 + (x0 - cx) * (pad / Math.max(1e-6, Math.hypot(x0 - cx, y0 - cy)));
    const ey0 = y0 + (y0 - cy) * (pad / Math.max(1e-6, Math.hypot(x0 - cx, y0 - cy)));
    const ex1 = x1 + (x1 - cx) * (pad / Math.max(1e-6, Math.hypot(x1 - cx, y1 - cy)));
    const ey1 = y1 + (y1 - cy) * (pad / Math.max(1e-6, Math.hypot(x1 - cx, y1 - cy)));
    const ex2 = x2 + (x2 - cx) * (pad / Math.max(1e-6, Math.hypot(x2 - cx, y2 - cy)));
    const ey2 = y2 + (y2 - cy) * (pad / Math.max(1e-6, Math.hypot(x2 - cx, y2 - cy)));

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(ex0, ey0);
    ctx.lineTo(ex1, ey1);
    ctx.lineTo(ex2, ey2);
    ctx.closePath();
    ctx.clip();
    ctx.transform(a, b, c, d, e, f);
    ctx.drawImage(img, 0, 0);
    ctx.restore();
    return true;
  }

  resize(width, height, dpr) {
    if (this.disposed) return;
    this.dpr = this._capDpr(dpr === undefined ? this.dpr : positive(dpr, this.dpr));
    this._applySize(positive(width, this.width), positive(height, this.height));
    // GPU 直连模式下把尺寸同步给渲染器（它负责 viewport / 后备缓冲）
    if (this._gpuSink && typeof this._gpuSink.resize === 'function') {
      this._gpuSink.resize(this.width, this.height, this.dpr);
    }
    this.invalidate();
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.loaded = false;
    try { this.model?.release?.(); } catch { /* ignore */ }
    try { this.moc?._release?.(); } catch { /* ignore */ }
    this.model = null;
    this.moc = null;
    this.textures = [];
    this.ctx = null;
    this.canvas = null;
    this.bundle = null;
    // 释放性能层缓存（实例复用重新 load 时会重建；这里主要是让 GC 能早点回收）
    this._cache = null;
    this._framePool = null;
    this._paramPlan = null;
    this._textureInfo = [];
    this._utils = null;
    // 动作 / 物理 / 姿势：丢掉运行时引用（解析数据随 motionGroups 一起释放）
    this.motionGroups = Object.create(null);
    this.motionGroupNames = [];
    this.physics3 = null;
    this.pose3 = null;
    this._motion.active = false;
    this._motion.motion = null;
    this._motion.weight = 0;
    // 程序化待机：丢掉实例引用（配置 enabled/blend/options 保留，重新 load 后按新模型重建）
    this._procIdle = null;
    this._idleChanged = 0;
    // GPU 直连资源：贴图由渲染器持有，这里只丢引用（不 dispose 渲染器）
    this._gpuSink = null;
    this._gpuIds = null;
    this._gpuNdc = [];
    this._gpuTextureKeys = [];
  }

  getInfo() {
    const config = this.config || {};
    const coreSource = this.coreSourceInfo || config.coreSource || null;
    return {
      name: 'live2d',
      loaded: this.loaded,
      caps: LIVE2D_CAPS,
      // ── 隐蔽参数：默认关闭，这里必须在 load() 之前就能读 ──
      enabled: config.enabled === true,
      enabledSource: config.enabledSource || 'none', // 'load' | 'options' | 'global' | 'env' | 'config' | 'none'
      enabledBy: config.enabledBy || 'none',         // 'flag' | 'core-source' | 'none'
      coreSourceType: this.coreSourceType || (coreSource ? coreSource.type : null),
      coreSourceLabel: this.coreSourceLabel || (coreSource ? describeCoreSource(coreSource) : null),
      paramMapOverrides: this.paramMapOverrides.slice(),
      configError: config.configError || null,
      configWarnings: Array.isArray(config.warnings) ? config.warnings.slice() : [],
    };
  }

  /** 未启用时 getInfo() 之外的判断入口（引擎可以不 try/catch 直接问） */
  static isEnabled(options = {}) {
    return resolveLive2DConfig({ options }).enabled;
  }

  // ───────────────────────────── 调试 / 验证辅助 ─────────────────────────────

  /** 当前所有 drawable 的顶点快照（深拷贝）。用于"口型真的让网格动了"的量化证明。 */
  snapshotVertices() {
    if (!this.model) return [];
    return this.model.drawables.vertexPositions.map((v) => new Float32Array(v));
  }

  /**
   * 对比两次快照，返回：
   *   { changedVertices, maxDelta, changedDrawables: [{index, id, maxDelta, changed}] }
   * 只统计差值 > threshold 的顶点（默认 1e-6，Float32 噪声级别以上）。
   */
  diffVertices(before, after = this.snapshotVertices(), threshold = 1e-6) {
    if (!this.model || !Array.isArray(before)) {
      return { changedVertices: 0, maxDelta: 0, changedDrawables: [] };
    }
    const d = this.model.drawables;
    let changedVertices = 0;
    let maxDelta = 0;
    const changedDrawables = [];
    for (let i = 0; i < d.count; i++) {
      const av = (after && after[i]) || d.vertexPositions[i];
      const bv = before[i];
      if (!av || !bv) continue;
      const n = Math.min(av.length, bv.length);
      let changed = 0;
      let localMax = 0;
      for (let k = 0; k < n; k++) {
        const delta = Math.abs(av[k] - bv[k]);
        if (delta > localMax) localMax = delta;
        if (delta > threshold) changed++;
      }
      if (changed > 0) {
        changedVertices += changed;
        if (localMax > maxDelta) maxDelta = localMax;
        changedDrawables.push({ index: i, id: d.ids[i], maxDelta: localMax, changed });
      }
    }
    return { changedVertices, maxDelta, changedDrawables };
  }

  /** 读模型参数当前值（测试/调试用） */
  getParameterValue(id) {
    if (!this.model) return undefined;
    const idx = this.paramIndex.get(id);
    if (idx === undefined) return undefined;
    return this.model.parameters.values[idx];
  }

  /** 某个参数在模型里的范围（测试/调试用） */
  getParameterRange(id) {
    if (!this.model) return null;
    const idx = this.paramIndex.get(id);
    if (idx === undefined) return null;
    return {
      min: this.model.parameters.minimumValues[idx],
      max: this.model.parameters.maximumValues[idx],
      default: this.model.parameters.defaultValues[idx],
    };
  }

  // ───────────────────────────── 内部 IO ─────────────────────────────

  _resolveAsset(relPath, baseDir) {
    if (isAbsoluteLike(relPath)) return relPath;
    if (isBrowserRuntime()) {
      // baseDir 是目录语义，必须补斜杠，否则 new URL 会把最后一段当文件名替换掉
      const dir = /[\\/]$/.test(baseDir) ? baseDir : `${baseDir}/`;
      const base = new URL(dir, document.baseURI);
      return new URL(String(relPath).replace(/^[\\/]+/, ''), base).href;
    }
    // node：用 path 拼接（保留 Windows 盘符）
    return `${String(baseDir).replace(/[\\/]+$/, '')}/${String(relPath).replace(/^[\\/]+/, '')}`;
  }

  async _io() {
    if (isBrowserRuntime()) {
      return {
        readText: async (p) => {
          const res = await fetch(p, { cache: 'no-store' });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.text();
        },
        readBinary: async (p) => {
          const res = await fetch(p, { cache: 'no-store' });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return new Uint8Array(await res.arrayBuffer());
        },
      };
    }
    const [fs, path] = await Promise.all([import('node:fs/promises'), import('node:path')]);
    const abs = (p) => (isAbsoluteLike(p) ? p : path.resolve(process.cwd(), p));
    return {
      readText: async (p) => fs.readFile(abs(p), 'utf8'),
      readBinary: async (p) => new Uint8Array(await fs.readFile(abs(p))),
    };
  }

  async _loadTextures(paths, baseDir) {
    const injected = Array.isArray(this.bundle.images) ? this.bundle.images.slice() : null;
    if (injected) {
      const out = paths.map((_, i) => injected[i] || null);
      const missing = out.filter((x) => !x).length;
      if (missing) this.warnings.push(`bundle.images 只提供了 ${injected.length} 张图，${missing} 张缺失（对应 drawable 会跳过）`);
      return out;
    }
    if (!isBrowserRuntime() || typeof Image === 'undefined') {
      if (paths.length) {
        this.warnings.push(
          'node 环境没有 Image（也不引入第三方 PNG 解码）：贴图未加载，'
          + '无头测试请用 bundle.images 注入图片；纯 node 下渲染只会画背景（降级，不崩）',
        );
      }
      return paths.map(() => null);
    }
    const results = await Promise.all(paths.map((rel) => new Promise((resolve) => {
      const url = this._resolveAsset(rel, baseDir);
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => resolve(img);
      img.onerror = () => {
        this.warnings.push(`贴图加载失败：${url}（对应 drawable 会跳过）`);
        resolve(null);
      };
      img.src = url;
    })));
    return results;
  }

  _applySize(width, height) {
    this.width = width;
    this.height = height;
    this._dirty = true;
    // submit-only 模式（allowNo2d）下 canvas 归 WebGL 渲染器所有，适配器不能改它的后备缓冲尺寸
    if (this.canvas && typeof this.canvas === 'object' && this.ctx) {
      try {
        this.canvas.width = Math.max(1, Math.round(width * this.dpr));
        this.canvas.height = Math.max(1, Math.round(height * this.dpr));
      } catch {
        /* mock canvas 只读 width 时忽略 */
      }
    }
  }

  /** 渲染统计（test/live2d.html 的 HUD 用；冷路径，会分配对象） */
  getStats() {
    const profile = this._profileSample;
    return {
      ...this.renderStats,
      frames: this.frames,
      framesRendered: this.framesRendered,
      framesSubmitted: this.renderStats.framesSubmitted,
      drawableCount: this.drawableCount,
      parameterCount: this.parameterCount,
      coreVersion: this.coreVersion,
      coreReadyMs: this.coreReadyMs,
      coreSourceType: this.coreSourceType || (this.coreSourceInfo ? this.coreSourceInfo.type : null),
      coreSourceLabel: this.coreSourceLabel || (this.coreSourceInfo ? describeCoreSource(this.coreSourceInfo) : null),
      enabled: this.enabled === true,
      enabledSource: this.enabledSource || 'none',
      canvasMode: this.canvasMode,
      mapping: {
        entries: this.mappingStats.entries,
        resolved: this.mappingStats.resolved,
        unknown: this.mappingStats.unknown,
        unknownIds: this.mappingStats.unknownIds.slice(),
        overriddenKeys: this.mappingStats.overriddenKeys.slice(),
      },
      textures: this.textures.filter(Boolean).length,
      texturePaths: this.texturePaths.slice(),
      warnings: this.warnings.slice(),
      // ── 性能层（给 HUD / 排障用）──
      perf: this.getPerf(),
      allocStats: this.allocStats,
      // ── 动作 / 物理 / 姿势（motions + physics + pose）──
      motion: {
        groups: this.motionGroupNames.length,
        groupNames: this.motionGroupNames.slice(),
        filesLoaded: this.animStats.motionLoaded,
        filesFailed: this.animStats.motionFailed,
        curves: this.animStats.motionCurves,
        curvesBound: this.animStats.motionCurvesBound,
        modelCurves: this.animStats.motionModelCurves,
        current: this.motionState(),
      },
      physics: {
        loaded: this.physics3 !== null,
        enabled: this.physicsEnabled === true,
        settings: this.animStats.physicsSettings,
        inputs: this.animStats.physicsInputs,
        outputs: this.animStats.physicsOutputs,
        vertices: this.animStats.physicsVertices,
        missingParams: this.animStats.physicsMissingParams,
        steps: this.physics3 ? this.physics3.steps : 0,
        lastMaxDelta: this._physicsDelta,
      },
      pose: {
        loaded: this.pose3 !== null,
        enabled: this.poseEnabled === true,
        groups: this.animStats.poseGroups,
        parts: this.animStats.poseParts,
        missingParts: this.animStats.poseMissingParts,
        lastChanged: this._poseChanged,
      },
      // ── 程序化待机（live2d-idle.js）──
      idle: this.getIdleInfo(),
      // ── 语义情绪 / 表情（setEmotion，2026-12-15）──
      emotion: this.getEmotionInfo(),
      animProfile: {
        applyParamsMs: this._animProfile.applyParamsMs,
        motionMs: this._animProfile.motionMs,
        overrideMs: this._animProfile.overrideMs,
        idleMs: this._animProfile.idleMs,
        physicsMs: this._animProfile.physicsMs,
        poseMs: this._animProfile.poseMs,
        coreUpdateMs: this._animProfile.coreUpdateMs,
        motionCurvesApplied: this._animProfile.motionCurvesApplied,
        overrideChanged: this._overrideChanged,
        idleChanged: this._idleChanged,
      },
      profile: {
        coreUpdateMs: profile.coreUpdateMs,
        readVertsMs: profile.readVertsMs,
        submitMs: profile.submitMs,
        totalMs: profile.totalMs,
        frames: profile.frames,
        ringSize: profile.ringSize,
      },
      staticCache: this.staticCache,
    };
  }
}

export { TAU, dirnameOf, lastSegment };
