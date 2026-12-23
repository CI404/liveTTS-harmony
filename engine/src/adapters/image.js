/**
 * ImageAdapter —— 位图素材播放器（静态图 / 分层图 / 序列帧）。
 *
 * 定位：`static.js` 用代码画出示例角色，只证明「参数总线 → 适配器 → 画面」这条链路；
 * 本适配器把同一套契约接到**真实位图素材**上。用户把 PSD / Krita / Aseprite 的工程
 * 导出成一张张 PNG + 一份清单（manifest），引擎只负责播放与参数驱动 ——
 * **不做编辑、不解析 PSD、不内置任何角色内容**（边界见 `docs/CONTENT-POLICY.md`）。
 *
 * 支持的三种 bundle：
 *   a) 单张图    { type:'image',       src }
 *   b) 分层合成  { type:'layers',      canvas:{w,h}, layers:[{src,x,y,scale,rotation,z,anchor,visibleWhen?}] }
 *   c) 序列帧    { type:'spritesheet', sheet, frameW, frameH, frames, fps, loop }
 * 完整字段规范见 `docs/IMAGE_FORMAT.md`。
 *
 * 硬约束（与 static.js 同口径，读代码时先看这几条）：
 *   - **模块顶层不碰 DOM**：没有 `new Image()`、没有 `document`；真正的解码只发生在
 *     被调用的 loader 里，所以 node 里 import 本文件没有任何副作用；
 *   - **loader 可注入**：`new ImageAdapter({ loader })` / `adapter.setLoader(fn)` /
 *     `bundle.loader` 三级覆盖。node 测试注入假图 `{width,height}`，浏览器用 `defaultLoader`；
 *   - **update(dt, params) 只读 params**，绝不写回总线；
 *   - **未声明的能力优雅跳过**：没声明 `mouthFrames`/`mouthLayers` 就不做口型，
 *     没有 `eyeLayers` 就不眨眼，没有 `moodLayers` 就忽略 mood；缺字段一律走默认值；
 *     渲染前所有坐标再过一遍 finite 检查，**绝不把 NaN 送进 drawImage**；
 *   - **解析失败抛错**（契约要求：让引擎决定降级，不静默白屏）；单层缺 `src` 这类
 *     局部问题则跳过并记 warning（`getInfo().warnings`），不影响整张卡。
 *
 * 坐标约定（详见 docs/IMAGE_FORMAT.md §3）：
 *   - 设计坐标 = 左上角 (0,0)、+x 向右、+y 向下的像素坐标，与 Canvas2D 一致；
 *   - 设计画布整体按 `fit` 映射到视口：contain（默认）/ cover / stretch / none；
 *   - `rotation` 默认单位是**角度**（顺时针为正，因为 y 向下），可用 `rotationUnit:'rad'` 切换；
 *   - `anchor` 是归一化锚点（0..1），图层按「锚点落在 (x,y)」定位，默认 `top-left`；
 *   - `z` 升序绘制（大的盖住小的）；z 相同按声明顺序，且基础层在前、变体层（口型/眼型/
 *     情绪）在后 —— 所以变体层不写 z 也会压在基础层上面。
 */

import { RendererAdapter, CAP } from '../core/adapter.js';
import { PARAM_SCHEMA } from '../core/parameter-bus.js';
import {
  AdapterBridge,
  SINK_MODE,
  BLEND_ID,
  frozenLookup,
  lookupFrozen,
  imageSizeOf,
  matrixToNdc,
  parseCssColor,
  transformPoints2D,
} from '../render/adapter-bridge.js';

const DEG2RAD = Math.PI / 180;
const DEFAULT_VIEW_W = 512;
const DEFAULT_VIEW_H = 512;
const MAX_WARNINGS = 64;
const SUPPORTED_TYPES = new Set(['image', 'layers', 'spritesheet']);
const FIT_MODES = new Set(['contain', 'cover', 'stretch', 'none']);
const KNOWN_PARAMS = new Set(Object.keys(PARAM_SCHEMA));

/** anchor 预设。数组形式 [ax, ay] 也支持，取归一化 0..1。 */
export const IMAGE_ANCHORS = Object.freeze({
  'top-left': [0, 0],
  'top': [0.5, 0],
  'top-center': [0.5, 0],
  'top-right': [1, 0],
  'left': [0, 0.5],
  'left-center': [0, 0.5],
  'center': [0.5, 0.5],
  'middle': [0.5, 0.5],
  'right': [1, 0.5],
  'right-center': [1, 0.5],
  'bottom-left': [0, 1],
  'bottom': [0.5, 1],
  'bottom-center': [0.5, 1],
  'bottom-right': [1, 1],
});

/** 原型安全查表副本：anchor 来自卡片 JSON（不可信输入），'constructor' 等不能命中原型链。 */
const ANCHOR_LOOKUP = frozenLookup(IMAGE_ANCHORS);

// ────────────────────────────── 小工具 ──────────────────────────────

function finite(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function clamp01(v) {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function clampNum(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function positive(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback;
}

/** 平滑状态字段（热路径用下标遍历，避免每帧创建数组字面量） */
const POSE_NUMERIC_KEYS = ['mouthOpen', 'eyeOpen', 'lookX', 'lookY'];

/** 绘制序：z 升序（模块级比较器，避免每帧新建闭包） */
function layerZCompare(a, b) {
  return a.z - b.z;
}

function defaultDpr() {
  return typeof globalThis.devicePixelRatio === 'number' && globalThis.devicePixelRatio > 0
    ? globalThis.devicePixelRatio
    : 1;
}

function fmtValue(v) {
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') return String(v);
  if (v === undefined) return 'undefined';
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function requireSrc(raw, message) {
  if (typeof raw === 'string' && raw.trim()) return raw;
  throw new Error(`ImageAdapter.load: ${message}（实际 ${fmtValue(raw)}）`);
}

/** 条目既允许 `"a.png"` 缩写，也允许完整图层对象 */
function defFromItem(item) {
  if (typeof item === 'string') return { src: item };
  if (item && typeof item === 'object' && !Array.isArray(item)) return { ...item };
  return {};
}

// ────────────────────────────── loader ──────────────────────────────

/**
 * 浏览器默认可用的 loader。
 *
 * 注意：**只有被调用时**才碰全局 `Image` / `createImageBitmap`，模块顶层完全不引用它们；
 * node 环境调用它会明确报错并提示注入 loader（而不是抛 ReferenceError）。
 *
 * @param {string} src 图片路径 / URL / data URI
 * @returns {Promise<any>} Image 或 ImageBitmap（任何带 width/height 的对象）
 */
export async function defaultLoader(src) {
  if (typeof src !== 'string' || !src) {
    throw new Error(`默认 loader: src 必须是非空字符串（实际 ${fmtValue(src)}）`);
  }

  if (typeof Image === 'function') {
    return await new Promise((resolve, reject) => {
      let settled = false;
      const done = (img) => { if (!settled) { settled = true; resolve(img); } };
      const fail = (err) => { if (!settled) { settled = true; reject(err); } };
      try {
        const img = new Image();
        img.onload = () => done(img);
        img.onerror = () => fail(new Error(`图片解码失败: ${src}`));
        img.src = src;
        // 有 decode() 的浏览器用 decode 再做一次确认（解码失败要 reject，别一直悬着）
        if (typeof img.decode === 'function') {
          img.decode().then(() => done(img), (err) => fail(err || new Error(`图片解码失败: ${src}`)));
        }
      } catch (err) {
        fail(err);
      }
    });
  }

  if (typeof createImageBitmap === 'function' && typeof fetch === 'function') {
    const res = await fetch(src);
    if (res && res.ok === false) throw new Error(`图片请求失败: HTTP ${res.status} ${src}`);
    const blob = await res.blob();
    return await createImageBitmap(blob);
  }

  throw new Error(
    'ImageAdapter: 当前环境既没有 Image 也没有 createImageBitmap，'
    + '请注入 loader（例如 new ImageAdapter({ loader: (src) => ... })）',
  );
}

/**
 * 给测试/工具用的「内存素材表」loader：
 *   makeMapLoader({ 'a.png': { width: 100, height: 50 } })
 * 只返回尺寸（不真实解码），render 时被 mock canvas 的 drawImage 接收即可。
 * 测试注入假图就是这么来的，顺便也方便做清单校验工具。
 */
export function makeMapLoader(map, { fallbackSize = null } = {}) {
  if (!map || typeof map !== 'object') {
    throw new Error('makeMapLoader: 需要一张 { src: {width,height} } 映射表');
  }
  return async function mapLoader(src) {
    const raw = Object.prototype.hasOwnProperty.call(map, src) ? map[src] : undefined;
    const size = typeof raw === 'function' ? raw(src) : raw;
    const chosen = size || fallbackSize;
    if (!chosen) throw new Error(`makeMapLoader: 素材表里没有 src=${JSON.stringify(src)}`);
    const width = positive(chosen.width ?? chosen.w, 0);
    const height = positive(chosen.height ?? chosen.h, 0);
    if (!(width > 0) || !(height > 0)) {
      throw new Error(`makeMapLoader: src=${JSON.stringify(src)} 的尺寸非法（${fmtValue(chosen)}）`);
    }
    return { width, height, src };
  };
}

// ────────────────────────────── visibleWhen ──────────────────────────────

/** 条件字面量：'0.5' → 0.5，'true' → true，'happy' → 'happy' */
function parseLiteral(raw) {
  if (typeof raw === 'number' || typeof raw === 'boolean' || raw === null) return raw;
  if (typeof raw !== 'string') return raw;
  let s = raw.trim();
  if (s.length >= 2) {
    const first = s[0];
    const last = s[s.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) s = s.slice(1, -1);
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null') return null;
  if (s === '') return '';
  const n = Number(s);
  return Number.isFinite(n) ? n : s;
}

function looseEquals(actual, expected) {
  if (actual === expected) return true;
  if (typeof actual === 'number' && typeof expected === 'number') return actual === expected;
  if (typeof actual === 'boolean' || typeof expected === 'boolean') {
    const a = typeof actual === 'string' ? actual.trim().toLowerCase() : actual;
    const b = typeof expected === 'string' ? expected.trim().toLowerCase() : expected;
    return String(a) === String(b);
  }
  if (actual === undefined || actual === null) return false;
  return String(actual) === String(expected);
}

function compareNumeric(actual, expected, op) {
  const a = typeof actual === 'number' ? actual : Number(actual);
  const b = typeof expected === 'number' ? expected : Number(expected);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  switch (op) {
    case 'gt': return a > b;
    case 'gte': return a >= b;
    case 'lt': return a < b;
    case 'lte': return a <= b;
    default: return false;
  }
}

/**
 * 编译 visibleWhen。支持三种写法：
 *   'mood=happy' / 'mouthOpen>=0.2' / 'speaking=true'
 *   { param:'mood', in:['happy','angry'] } / { param:'mouthOpen', gte:0.05 }
 *   [{...},{...}]  ← 数组是 AND
 *
 * 失败策略：**fail-open（按可见处理）** + 记 warning。素材清单里一个参数名拼错，
 * 不该让整块头发/背景凭空消失；测试里也按这个语义断言。
 *
 * @returns {((vp:object)=>boolean)|null} null 表示无条件（永远可见）
 */
function compileCondition(raw, warn) {
  if (raw === undefined || raw === null || raw === '') return null;

  if (Array.isArray(raw)) {
    const parts = [];
    for (const item of raw) {
      const fn = compileCondition(item, warn);
      if (fn) parts.push(fn);
    }
    if (!parts.length) return null;
    return (vp) => parts.every((fn) => fn(vp));
  }

  if (typeof raw === 'string') {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(>=|<=|!=|==|=|>|<)\s*(.+?)\s*$/.exec(raw);
    if (!m) {
      warn(`visibleWhen 字符串无法解析 ${fmtValue(raw)}（形如 "mood=happy" / "mouthOpen>=0.2"）`);
      return null;
    }
    return makeConditionTest(m[1], m[2], parseLiteral(m[3]), warn);
  }

  if (typeof raw === 'object') {
    const param = raw.param;
    if (typeof param !== 'string' || !param) {
      warn(`visibleWhen 对象缺少 param，已忽略 ${fmtValue(raw)}`);
      return null;
    }
    if ('in' in raw) return makeConditionTest(param, 'in', raw.in, warn);
    if ('notIn' in raw) return makeConditionTest(param, 'notIn', raw.notIn, warn);
    for (const op of ['eq', 'ne', 'gt', 'gte', 'lt', 'lte']) {
      if (op in raw) return makeConditionTest(param, op, raw[op], warn);
    }
    if ('value' in raw) {
      return makeConditionTest(param, typeof raw.op === 'string' ? raw.op : 'eq', raw.value, warn);
    }
    if (raw.truthy === true) {
      if (!KNOWN_PARAMS.has(param)) warn(`visibleWhen 使用了未知参数 ${fmtValue(param)}（按可见处理）`);
      return (vp) => (param in vp ? !!vp[param] : true);
    }
    warn(`visibleWhen 对象没有可用的比较子（eq/ne/gt/gte/lt/lte/in/notIn/truthy），已忽略 ${fmtValue(raw)}`);
    return null;
  }

  warn(`visibleWhen 类型不支持，已忽略 ${fmtValue(raw)}`);
  return null;
}

function makeConditionTest(param, rawOp, rawExpected, warn) {
  const op = rawOp === '==' ? 'eq' : rawOp === '=' ? 'eq' : rawOp;
  const known = KNOWN_PARAMS.has(param);
  if (!known) {
    warn(`visibleWhen 使用了未知参数 ${fmtValue(param)}（已知参数：${[...KNOWN_PARAMS].join(', ')}；按可见处理）`);
  }

  if (op === 'in' || op === 'notIn') {
    const list = Array.isArray(rawExpected)
      ? rawExpected.map(parseLiteral)
      : (rawExpected === undefined || rawExpected === null ? [] : [parseLiteral(rawExpected)]);
    if (!list.length) warn(`visibleWhen 的 ${op} 列表为空（param=${fmtValue(param)}）`);
    return (vp) => {
      if (!known) return true;
      const actual = vp[param];
      if (actual === undefined) return true;
      const hit = list.some((expected) => looseEquals(actual, expected));
      return op === 'in' ? hit : !hit;
    };
  }

  const expected = parseLiteral(rawExpected);

  if (op === 'eq' || op === 'ne') {
    return (vp) => {
      if (!known) return true;
      const actual = vp[param];
      if (actual === undefined) return true; // fail-open：参数还没来过
      return op === 'eq' ? looseEquals(actual, expected) : !looseEquals(actual, expected);
    };
  }

  if (!['gt', 'gte', 'lt', 'lte'].includes(op)) {
    warn(`visibleWhen 的运算符 ${fmtValue(rawOp)} 不支持（按无条件处理）`);
    return null;
  }

  return (vp) => {
    if (!known) return true;
    const actual = vp[param];
    if (actual === undefined) return true;
    return compareNumeric(actual, expected, op);
  };
}

// ────────────────────────────── 字段解析 ──────────────────────────────

function resolveAnchor(raw) {
  if (Array.isArray(raw) && raw.length >= 2) {
    return [clamp01(finite(raw[0], 0)), clamp01(finite(raw[1], 0))];
  }
  if (raw && typeof raw === 'object') {
    return [clamp01(finite(raw.x ?? raw.ax, 0)), clamp01(finite(raw.y ?? raw.ay, 0))];
  }
  if (typeof raw === 'string') {
    const preset = lookupFrozen(ANCHOR_LOOKUP, raw.trim().toLowerCase(), null);
    if (preset) return [preset[0], preset[1]];
  }
  return [0, 0];
}

function resolveScale(raw) {
  if (typeof raw === 'number') {
    const v = Number.isFinite(raw) ? raw : 1;
    return [v, v];
  }
  if (Array.isArray(raw) && raw.length >= 2) {
    return [finite(raw[0], 1), finite(raw[1], 1)];
  }
  if (raw && typeof raw === 'object') {
    const x = finite(raw.x ?? raw.sx, 1);
    const y = finite(raw.y ?? raw.sy, 1);
    return [x, y];
  }
  return [1, 1];
}

function normalizeUnit(raw) {
  if (typeof raw !== 'string') return 'deg';
  const u = raw.trim().toLowerCase();
  return u === 'rad' || u === 'radian' || u === 'radians' ? 'rad' : 'deg';
}

function resolveRotation(raw, unit) {
  const v = finite(raw, 0);
  return normalizeUnit(unit) === 'rad' ? v : v * DEG2RAD;
}

function resolveRect(raw) {
  const arrToRect = (v) => {
    if (!Array.isArray(v) || v.length < 4) return null;
    const x = finite(v[0], NaN);
    const y = finite(v[1], NaN);
    const w = positive(v[2], 0);
    const h = positive(v[3], 0);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !(w > 0) || !(h > 0)) return null;
    return { x, y, w, h };
  };
  if (Array.isArray(raw)) return arrToRect(raw);
  if (raw && typeof raw === 'object') return arrToRect([raw.x, raw.y, raw.w, raw.h]);
  return null;
}

function resolveDesignSize(raw) {
  const arrToSize = (v) => {
    if (!Array.isArray(v) || v.length < 2) return null;
    const w = positive(v[0], 0);
    const h = positive(v[1], 0);
    return w > 0 && h > 0 ? { w, h } : null;
  };
  if (Array.isArray(raw)) return arrToSize(raw);
  if (raw && typeof raw === 'object') {
    return arrToSize([raw.w ?? raw.width, raw.h ?? raw.height]);
  }
  return null;
}

// ────────────────────────────── 变体选择 ──────────────────────────────

/**
 * 把连续位置 t∈[0,1] 映射到「候选图层 + alpha」。
 *   - 单个候选：永远 100%（不随参数变化，等价于静态叠加层）
 *   - interpolate=true：相邻两个候选交叉淡化（drawImage 各画一次，靠 globalAlpha 混合）
 *   - interpolate=false：等宽档位，第 i 档覆盖 [i/n, (i+1)/n)，t=1 归最后一档
 */
function selectInto(out, entries, t, interpolate) {
  out.length = 0;
  const n = entries.length;
  if (!n) return out;
  if (n === 1) {
    const layer = entries[0];
    layer._alpha = 1;
    out.push(layer);
    return out;
  }
  const tt = clamp01(t);
  if (!interpolate) {
    const idx = Math.min(n - 1, Math.floor(tt * n));
    const layer = entries[Math.max(0, idx)];
    layer._alpha = 1;
    out.push(layer);
    return out;
  }
  const pos = tt * (n - 1);
  let lo = Math.floor(pos);
  if (lo >= n - 1) lo = n - 2;
  if (lo < 0) lo = 0;
  const frac = pos - lo;
  const a = entries[lo];
  const b = entries[lo + 1];
  if (frac <= 1e-6) {
    a._alpha = 1;
    out.push(a);
    return out;
  }
  a._alpha = 1 - frac;
  b._alpha = frac;
  out.push(a);
  out.push(b);
  return out;
}

// ────────────────────────────── 适配器 ──────────────────────────────

export class ImageAdapter extends RendererAdapter {
  /**
   * @param {{
   *   loader?: (src:string)=>Promise<any>,
   *   smoothing?: boolean,
   *   pixelated?: boolean,
   *   fit?: 'contain'|'cover'|'stretch'|'none',
   *   lookRange?: {x:number,y:number}|[number,number],
   * }} [options]
   */
  constructor(options = {}) {
    super();
    const opt = options && typeof options === 'object' ? options : {};

    this.canvas = null;
    this.ctx = null;
    this.width = DEFAULT_VIEW_W;
    this.height = DEFAULT_VIEW_H;
    this.dpr = 1;

    this.loaded = false;
    this.disposed = false;
    this.bundle = null;
    this.type = null;

    /** 设计画布尺寸（分层图的 canvas；单图=图片原始尺寸；序列帧=单帧尺寸） */
    this.design = { w: 0, h: 0 };
    this._baseFit = FIT_MODES.has(opt.fit) ? opt.fit : 'contain';
    this.fit = this._baseFit;
    this.background = null;
    this._baseSmoothing = opt.smoothing !== false && opt.pixelated !== true;
    this.smoothing = this._baseSmoothing;
    this._rotationUnit = 'deg';

    /** 归一化后的基础层（已按 z 排序） */
    this.layers = [];
    /** 变体候选：mouth/eye 是数组，mood 是按情绪名分组的对象 */
    this._variants = { mouth: [], eye: [], mood: Object.create(null) };
    /** 本帧生效的变体（复用数组，避免每帧分配） */
    this.active = { mouth: [], eye: [], mood: [] };

    /** 序列帧状态 */
    this.sheet = null;
    this.frameW = 0;
    this.frameH = 0;
    this.frameRects = [];
    this.fps = 12;
    this.loop = true;
    this._frameClock = 0;
    this.frameIndexValue = 0;
    this._playing = true;
    this.finished = false;

    /** 平滑后的显示状态（总线是目标值，这里是跟随值） */
    this.pose = { mouthOpen: 0, eyeOpen: 1, lookX: 0, lookY: 0, mood: 'neutral' };
    this.lookRange = { x: 0, y: 0 };

    this.time = 0;
    this.frames = 0;
    this.framesRendered = 0;
    this.lastDrawCount = 0;

    /** 上一帧参数副本（只读；复用对象避免每帧 GC） */
    this.lastParams = Object.create(null);
    this._viewParams = Object.create(null);
    /** 本帧平滑目标（复用对象：update() 热路径零分配） */
    this._poseTarget = { mouthOpen: 0, eyeOpen: 1, lookX: 0, lookY: 0, mood: 'neutral' };
    /** 取景映射（复用对象：render/submitMesh 每帧只是重写字段） */
    this._view = { sx: 1, sy: 1, ox: 0, oy: 0 };

    this._mouthRange = [0, 1];
    this._mouthInterpolate = true;
    this._eyeInterpolate = true;

    this._loader = typeof opt.loader === 'function' ? opt.loader : null;
    this._images = new Map();  // src → 图片对象
    this._cache = new Map();   // src → Promise（并发去重）
    /**
     * 素材世代：每次 load/_resetAssetState 递增；失败回滚也递增。
     * 作用：load 失败后，仍在飞行的 `_getImage()` 不能在 `_images` 里留下「半成品」图片
     * （否则下一次 load 清 map 时它会漏掉一次 close）。
     */
    this._assetGeneration = 0;
    this._warnings = [];
    this._drawList = [];
    this._sheetLayer = null;

    // ── GPU 直连（submitMesh）──
    // 与 render() 共用同一份图层解析/状态；这里只多一套「每层一个四边形」的缓冲。
    this.framesSubmitted = 0;
    this._bridge = new AdapterBridge('ImageAdapter');
    this._meshCmd = {
      id: undefined,
      texture: null,
      positions: null,
      uvs: null,
      indices: null,
      vertexCount: 0,
      indexCount: 0,
      opacity: 1,
      blend: BLEND_ID.NORMAL,
      blendMode: 'normal',
      visible: true,
      modelUnits: true,
      uvFlipY: true,
      textureIndex: 0,
      textureWidth: 0,
      textureHeight: 0,
      layerIndex: -1,
      layerName: null,
      source: null,
      frame: null,
    };
    this._frameInfo = {
      name: 'image',
      width: 0,
      height: 0,
      dpr: 1,
      scale: 1,
      offsetX: 0,
      offsetY: 0,
      sx: 1,
      sy: 1,
      ox: 0,
      oy: 0,
      yDown: true,
      background: null,
      frames: 0,
      drawables: 0,
      modelUnits: true,
      uvFlipY: true,
    };
    this._submitStats = {
      framesSubmitted: 0,
      drawn: 0,
      triangles: 0,
      textures: 0,
      skippedUnloaded: 0,
      skippedNoTexture: 0,
      rejected: 0,
    };
    this._viewMatrix = new Float64Array(6);
    this._layerMatrix = new Float64Array(6);
    this._composedMatrix = new Float64Array(6);
    this._ndcMatrix = new Float64Array(6);
    this._textureIndexByImage = new Map();
    this._gpuNextId = 0;
    this._clearColorSource = null;
    this._clearColor = null;
  }

  get name() {
    return 'image';
  }

  /** 注入/替换 loader（例如浏览器里换成带缓存的 CDN loader） */
  setLoader(loader) {
    if (typeof loader !== 'function') throw new Error('ImageAdapter.setLoader: 需要函数 (src) => Promise<图片>');
    this._loader = loader;
    return this;
  }

  /** 加载期记录的非致命问题（缺 src、未知 anchor、条件拼错…），最多保留 64 条 */
  get warnings() {
    return this._warnings.slice();
  }

  /** 当前序列帧下标 */
  get frameIndex() {
    return this.frameIndexValue;
  }

  get frameCount() {
    return this.frameRects.length;
  }

  // ── 生命周期 ─────────────────────────────────────────────────────────

  /**
   * @param {{canvas:any,width?:number,height?:number,dpr?:number}} ctx
   * width/height 是**逻辑（CSS）像素**；canvas 后备像素 = width×dpr。
   */
  async init({ canvas, width, height, dpr } = {}) {
    if (this.disposed) throw new Error('ImageAdapter.init: 实例已 dispose');
    if (!canvas || typeof canvas.getContext !== 'function') {
      throw new Error('ImageAdapter.init: 需要带 getContext 的 canvas（无头测试请传 mock canvas）');
    }
    let ctx = null;
    try {
      ctx = canvas.getContext('2d');
    } catch (err) {
      throw new Error(`ImageAdapter.init: getContext('2d') 抛错: ${err && err.message ? err.message : err}`);
    }
    if (!ctx) throw new Error("ImageAdapter.init: canvas 没有 2d 上下文");

    this.canvas = canvas;
    this.ctx = ctx;
    this.dpr = positive(dpr, defaultDpr());

    const fallbackW = positive(canvas.width, 0) ? canvas.width / this.dpr : DEFAULT_VIEW_W;
    const fallbackH = positive(canvas.height, 0) ? canvas.height / this.dpr : DEFAULT_VIEW_H;
    this._applySize(positive(width, fallbackW), positive(height, fallbackH));
    this._applySmoothing();
    return this;
  }

  /**
   * 解析 bundle 并加载全部图片。
   * 失败（未知 type / 缺必需字段 / loader 抛错）一律抛错 —— 不静默白屏。
   */
  async load(bundle) {
    if (this.disposed) throw new Error('ImageAdapter.load: 实例已 dispose');
    if (!this.ctx) throw new Error('ImageAdapter.load: 必须先 init()');
    if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
      throw new Error(`ImageAdapter.load: bundle 必须是对象（形如 {type:"image", src}；实际 ${fmtValue(bundle)}）`);
    }

    const rawType = bundle.type;
    const type = typeof rawType === 'string' ? rawType.trim().toLowerCase() : '';
    if (!type) {
      throw new Error('ImageAdapter.load: bundle 缺少 type（支持 image / layers / spritesheet）');
    }
    if (!SUPPORTED_TYPES.has(type)) {
      throw new Error(`ImageAdapter.load: 不支持的 type ${fmtValue(rawType)}（支持 image / layers / spritesheet）`);
    }

    const loader = this._pickLoader(bundle);
    this._resetAssetState();
    this.type = type;
    this._rotationUnit = normalizeUnit(bundle.rotationUnit);
    this._applyCommonOptions(bundle);

    try {
      if (type === 'image') await this._loadSingleImage(bundle, loader);
      else if (type === 'layers') await this._loadLayered(bundle, loader);
      else await this._loadSpritesheet(bundle, loader);
    } catch (err) {
      // 加载失败也要释放「本次已经解出来的图」：ImageBitmap 不 close 会一直占着解码内存，
      // 而 _resetAssetState() 已经把上一张卡的图清掉了 —— 不清理就是纯泄漏。
      // 世代号 +1 让仍在飞行的 _getImage() 也不要在 _images 里留下半成品。
      this._assetGeneration++;
      this._releaseImages();
      this._cache.clear();
      this.loaded = false;
      throw err;
    }

    if (this.disposed) throw new Error('ImageAdapter.load: 加载过程中实例被 dispose');
    if (!this._hasDrawable()) {
      // 允许「空画面」但要说清楚：整张卡全是坏图层时仍算加载成功，只是什么都不画
      this._warn('bundle 解析完成但没有任何可绘制图层（检查 src 是否写错）');
    }

    this.bundle = bundle;
    this.loaded = true;
    this.framesRendered = 0;
    this.lastDrawCount = 0;
    return this;
  }

  /** 每帧：只读 params，推进平滑状态 / 变体选择 / 序列帧。dt 单位 ms。 */
  update(dtMs, params) {
    if (this.disposed) return;
    const dt = Math.min(100, Math.max(0, finite(dtMs, 0)));
    this.time += dt / 1000;
    this.frames++;

    const p = params && typeof params === 'object' ? params : {};
    // 复用目标对象（之前每帧 new 一个 target + 一个 follow 闭包 + 一个键数组，
    // 在 60fps 下是稳定的短命垃圾；这里原地写字段，热路径零分配）
    const target = this._poseTarget;
    target.mouthOpen = clamp01(finite(p.mouthOpen, 0));
    // eyeBlink 语义 = 睁眼程度（1 睁 / 0 闭），与 static.js 一致，不要取反
    target.eyeOpen = clamp01(finite(p.eyeBlink, 1));
    target.lookX = clampNum(finite(p.lookX, 0), -1, 1);
    target.lookY = clampNum(finite(p.lookY, 0), -1, 1);
    target.mood = typeof p.mood === 'string' && p.mood ? p.mood : 'neutral';

    // 指数平滑：口型稍慢、视线稍快，跟 static.js 保持同一种观感
    // （follow(tau) = 1 - exp(-dt/tau)，这里展开成 4 次内联，省掉每帧的闭包分配）
    const pose = this.pose;
    pose.mouthOpen += (target.mouthOpen - pose.mouthOpen) * (1 - Math.exp(-dt / 35));
    pose.eyeOpen += (target.eyeOpen - pose.eyeOpen) * (1 - Math.exp(-dt / 18));
    const lookFollow = 1 - Math.exp(-dt / 60);
    pose.lookX += (target.lookX - pose.lookX) * lookFollow;
    pose.lookY += (target.lookY - pose.lookY) * lookFollow;
    pose.mood = target.mood; // mood 是离散字符串，不做平滑

    // 兜底：任何原因导致的非有限值立刻回落到目标值，绝不让 NaN 进入渲染
    for (let i = 0; i < POSE_NUMERIC_KEYS.length; i++) {
      const key = POSE_NUMERIC_KEYS[i];
      if (!Number.isFinite(pose[key])) pose[key] = target[key];
    }

    this._selectMouth();
    this._selectEye();
    this._selectMood();
    this._advanceSheet(dt);

    // 上一帧参数副本：for-in + hasOwnProperty 与 Object.keys 同为「只枚举自有键」，
    // 但不分配键数组（热路径）
    const lp = this.lastParams;
    for (const key in p) {
      if (Object.prototype.hasOwnProperty.call(p, key)) lp[key] = p[key];
    }
  }

  /** 每帧：按 z 序把当前可见层画出来。没有 canvas / 未 load / 已释放时安全 no-op。 */
  render() {
    const ctx = this.ctx;
    if (!ctx || !this.loaded || this.disposed) return;
    if (typeof ctx.setTransform !== 'function' || typeof ctx.clearRect !== 'function'
      || typeof ctx.drawImage !== 'function') {
      return;
    }

    const vw = this.width;
    const vh = this.height;
    const dpr = this.dpr;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, vw, vh);
    this._applySmoothing();

    if (typeof this.background === 'string' && this.background) {
      ctx.fillStyle = this.background;
      if (typeof ctx.fillRect === 'function') ctx.fillRect(0, 0, vw, vh);
    }

    this._buildViewParams();

    const list = this._collectDrawList();

    const view = this._viewTransform(vw, vh);
    const lookDx = finite(this.pose.lookX, 0) * finite(this.lookRange.x, 0);
    const lookDy = finite(this.pose.lookY, 0) * finite(this.lookRange.y, 0);
    const safeLookX = Number.isFinite(lookDx) ? lookDx : 0;
    const safeLookY = Number.isFinite(lookDy) ? lookDy : 0;

    ctx.save();
    ctx.translate(view.ox, view.oy);
    ctx.scale(view.sx, view.sy);

    let drawn = 0;
    for (const layer of list) {
      if (this._drawLayer(ctx, layer, safeLookX, safeLookY)) drawn++;
    }

    ctx.restore();
    this.lastDrawCount = drawn;
    this.framesRendered++;
  }

  /**
   * 收集本帧要画的图层（render 与 submitMesh **共用**同一套顺序/可见性规则，
   * 否则 Canvas2D 与 GPU 两条路径会出现「层序不同」的隐蔽分叉）。
   * 顺序：z 升序，z 相同保持插入顺序（基础层 → 口型 → 眼型 → 情绪）。
   * @returns {Array} `this._drawList`（复用数组，调用方不要再持有）
   */
  _collectDrawList() {
    const list = this._drawList;
    list.length = 0;
    if (this.type === 'spritesheet') {
      this._pushSheetLayer(list);
      return list;
    }
    for (const layer of this.layers) {
      if (!this._isVisible(layer)) continue;
      layer._alpha = 1;
      list.push(layer);
    }
    this._pushActive(this.active.mouth, list);
    this._pushActive(this.active.eye, list);
    this._pushActive(this.active.mood, list);
    // 稳定排序：z 相同保持插入顺序（基础层 → 口型 → 眼型 → 情绪）
    if (list.length > 1) list.sort(layerZCompare);
    return list;
  }

  /**
   * 把本帧可见图层以 mesh 形式提交给外部渲染器（与 live2d.js 同一种**双模式**写法）：
   *
   * ── A. WebGL 直连（`src/render/webgl.js`）────────────────────────────────
   * ```js
   * const renderer = createRenderer({ canvas, prefer: 'webgl2' }); // 失败返回 null
   * adapter.update(dt, params);
   * if (renderer) adapter.submitMesh(renderer); else adapter.render(); // 每帧二选一
   * ```
   *   - 每个可见图层 → 1 个四边形（2 个三角形），`positions` 是 **NDC**；
   *   - 序列帧 → 仍然是 1 个四边形，UV 落在当前帧的矩形里；
   *   - 贴图（同一张图只注册一次）在首帧 `registerTexture()`，之后传纹理记录；
   *   - `id` 稳定（`bridgeId*100000 + 序号`），渲染器据此缓存静态 UV/索引，动画只改位置。
   *
   * ── B. 通用 sink ────────────────────────────────────────────────────────
   * `function` 或 `{beginFrame?, submitMesh, endFrame?}`：`positions` 是**设计坐标**
   * （左上原点、y 向下），`texture` 是图片对象本身；帧信息里带 `sx/sy/ox/oy`
   * （设计坐标 → CSS 像素：`cssX = ox + x*sx`，`cssY = oy + y*sy`）。
   *
   * 图片**没加载完成**（width/height = 0）或缺失 → 跳过并计数
   * （`skippedUnloaded`），绝不画黑块；单层数据非法只丢这一层。
   *
   * @param {object|Function} sink 渲染器对象（带 submitMesh）或单个函数
   * @returns {object} 本帧提交统计（`this._submitStats`，复用对象）
   */
  submitMesh(sink) {
    if (this.disposed) return this._submitStats;
    const bridge = this._bridge;
    const mode = bridge.resolve(sink);
    const out = this._submitStats;
    if (!this.loaded) return out;

    const vw = this.width;
    const vh = this.height;
    if (!(vw > 0) || !(vh > 0)) return out;
    const direct = mode === SINK_MODE.DIRECT;

    this._buildViewParams();
    const list = this._collectDrawList();
    const view = this._viewTransform(vw, vh);
    const safeLookX = finite(this.pose.lookX, 0) * finite(this.lookRange.x, 0) || 0;
    const safeLookY = finite(this.pose.lookY, 0) * finite(this.lookRange.y, 0) || 0;

    // 清屏色：Canvas2D 用 fillRect 铺 background，GPU 直连交给 beginFrame 的 clearColor
    const background = typeof this.background === 'string' && this.background ? this.background : null;
    if (this._clearColorSource !== background) {
      this._clearColorSource = background;
      this._clearColor = parseCssColor(background);
    }

    const info = this._frameInfo;
    info.width = vw;
    info.height = vh;
    info.dpr = this.dpr;
    info.sx = view.sx;
    info.sy = view.sy;
    info.ox = view.ox;
    info.oy = view.oy;
    info.scale = view.sx;
    info.offsetX = view.ox;
    info.offsetY = view.oy;
    info.background = background;
    info.frames = this.frames;
    info.drawables = list.length;
    bridge.begin(info, direct ? this._clearColor : null);

    const V = this._viewMatrix;
    V[0] = view.sx; V[1] = 0; V[2] = 0; V[3] = view.sy; V[4] = view.ox; V[5] = view.oy;

    const cmd = this._meshCmd;
    const L = this._layerMatrix;
    let submitted = 0;

    for (let i = 0; i < list.length; i++) {
      const layer = list[i];
      const alpha = clamp01(finite(layer._alpha, 1)) * clamp01(finite(layer.opacity, 1));
      if (!(alpha > 0.001)) continue;

      const x = finite(layer.x, 0) + (layer.look ? safeLookX : 0);
      const y = finite(layer.y, 0) + (layer.look ? safeLookY : 0);
      const w = positive(layer.w, 1);
      const h = positive(layer.h, 1);
      const sx = finite(layer.sx, 1);
      const sy = finite(layer.sy, 1);
      const ax = clamp01(finite(layer.ax, 0));
      const ay = clamp01(finite(layer.ay, 0));
      const rotation = finite(layer.rotation, 0);
      // 显式逐项检查（不用 `[...].every(闭包)`：那是每层每帧一个数组 + 一个闭包，
      // 25 层就是 25 组短命垃圾；这里的 9 个值本来也都经 finite/positive/clamp01 归一化过）
      if (!Number.isFinite(x) || !Number.isFinite(y) || !(w > 0) || !(h > 0)
        || !Number.isFinite(sx) || !Number.isFinite(sy)
        || !Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(rotation)) {
        bridge.frame.skippedUnsupported++;
        continue;
      }

      // 与 _drawLayer 完全同一套几何：anchor 决定左上角偏移，rotation 绕 (x,y) 转
      const dx = ax === 0 ? 0 : -ax * w;
      const dy = ay === 0 ? 0 : -ay * h;
      const frame = layer.frame;
      const hasFrame = !!frame
        && Number.isFinite(frame.x) && Number.isFinite(frame.y)
        && Number.isFinite(frame.w) && Number.isFinite(frame.h);
      const img = layer.image;
      if (!img) {
        bridge.frame.skippedUnloaded++;
        continue;
      }
      const size = imageSizeOf(img);
      if (!(size.width > 0) || !(size.height > 0)) {
        // 图片还没解码完（HTMLImageElement.width 为 0）：跳过 + 计数，等下一帧
        bridge.frame.skippedUnloaded++;
        continue;
      }

      const g = this._gpuGeometry(layer, hasFrame ? this.frameIndexValue : -1);
      const local = g.local;
      local[0] = dx; local[1] = dy;
      local[2] = dx + w; local[3] = dy;
      local[4] = dx + w; local[5] = dy + h;
      local[6] = dx; local[7] = dy + h;

      const uvs = g.uvs;
      if (hasFrame) {
        const u0 = frame.x / size.width;
        const u1 = (frame.x + frame.w) / size.width;
        const vTop = 1 - frame.y / size.height;
        const vBottom = 1 - (frame.y + frame.h) / size.height;
        uvs[0] = u0; uvs[1] = vTop;
        uvs[2] = u1; uvs[3] = vTop;
        uvs[4] = u1; uvs[5] = vBottom;
        uvs[6] = u0; uvs[7] = vBottom;
      } else {
        uvs[0] = 0; uvs[1] = 1;
        uvs[2] = 1; uvs[3] = 1;
        uvs[4] = 1; uvs[5] = 0;
        uvs[6] = 0; uvs[7] = 0;
      }

      const cos = Math.cos(rotation);
      const sin = Math.sin(rotation);
      L[0] = cos * sx; L[1] = sin * sx; L[2] = -sin * sy; L[3] = cos * sy; L[4] = x; L[5] = y;

      if (direct) {
        // M = 视图 ∘ 图层（先图层局部变换，再做 fit 映射）
        const M = this._composedMatrix;
        M[0] = V[0] * L[0] + V[2] * L[1];
        M[1] = V[1] * L[0] + V[3] * L[1];
        M[2] = V[0] * L[2] + V[2] * L[3];
        M[3] = V[1] * L[2] + V[3] * L[3];
        M[4] = V[0] * L[4] + V[2] * L[5] + V[4];
        M[5] = V[1] * L[4] + V[3] * L[5] + V[5];
        const ndc = matrixToNdc(M, vw, vh, this._ndcMatrix);
        if (!ndc) {
          bridge.frame.skippedUnsupported++;
          continue;
        }
        transformPoints2D(local, ndc, g.positions);
      } else {
        transformPoints2D(local, L, g.positions);
      }

      const texture = bridge.texture(mode, img, { filter: this.smoothing === true ? 'linear' : 'nearest' });
      if (!texture) {
        bridge.frame.skippedNoTexture++;
        continue;
      }

      cmd.id = direct ? g.id : undefined;
      cmd.texture = texture;
      cmd.positions = g.positions;
      cmd.uvs = uvs;
      cmd.indices = g.indices;
      cmd.vertexCount = 4;
      cmd.indexCount = 6;
      cmd.opacity = alpha;
      cmd.blend = BLEND_ID.NORMAL;
      cmd.blendMode = 'normal';
      cmd.visible = true;
      cmd.modelUnits = !direct;
      cmd.uvFlipY = true;
      cmd.textureIndex = g.textureIndex;
      cmd.textureWidth = size.width;
      cmd.textureHeight = size.height;
      cmd.layerIndex = g.index;
      cmd.layerName = layer.name;
      cmd.source = layer.source;
      cmd.frame = hasFrame ? frame : null;
      if (bridge.submit(cmd)) submitted++;
    }

    this.lastDrawCount = submitted;
    this.framesSubmitted++;

    const f = bridge.frame;
    out.framesSubmitted = this.framesSubmitted;
    out.drawn = f.meshes;
    out.triangles = f.triangles;
    out.textures = f.textures;
    out.skippedUnloaded = f.skippedUnloaded;
    out.skippedNoTexture = f.skippedNoTexture;
    out.rejected = f.rejected;
    bridge.end(out);
    return out;
  }

  /**
   * 每层一个四边形（懒创建，之后复用）：稳定 id + 位置/UV/索引缓冲。
   * UV/索引创建后只改值不改长度 —— 渲染器允许「同 id 只改 positions」。
   *
   * 序列帧例外：显式 `frames` 的每帧尺寸可以不同，UV 也随之不同，而渲染器把
   * 「同 id 的 UV」视为不可变 → 所以按**帧下标**各建一个四边形（id 也不同）。
   * 帧数有上限（图集切出来的），这份缓存是常数级内存。
   *
   * @param {object} layer
   * @param {number} [frameKey] 序列帧下标；-1/省略 = 非序列帧
   * @returns {{id:number,index:number,textureIndex:number,local:Float32Array,positions:Float32Array,uvs:Float32Array,indices:Uint16Array}}
   */
  _gpuGeometry(layer, frameKey) {
    const keyed = frameKey !== undefined && frameKey >= 0;
    if (keyed && layer._gpuFrames) {
      const existing = layer._gpuFrames.get(frameKey);
      if (existing) return existing;
    } else if (!keyed && layer._gpu) {
      return layer._gpu;
    }
    const index = this._gpuNextId++;
    const geometry = {
      id: this._bridge.id * 100000 + index,
      index,
      textureIndex: 0,
      local: new Float32Array(8),
      positions: new Float32Array(8),
      uvs: new Float32Array(8),
      // 四边形三角化：左上 → 右上 → 右下 / 左上 → 右下 → 左下
      indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
    };
    let textureIndex = this._textureIndexByImage.get(layer.image);
    if (textureIndex === undefined) {
      textureIndex = this._textureIndexByImage.size;
      this._textureIndexByImage.set(layer.image, textureIndex);
    }
    geometry.textureIndex = textureIndex;
    if (keyed) {
      if (!layer._gpuFrames) layer._gpuFrames = new Map();
      layer._gpuFrames.set(frameKey, geometry);
    } else {
      layer._gpu = geometry;
    }
    return geometry;
  }

  /** 换模型/换装时丢掉每层的 GPU 缓冲（贴图 key 由 bridge 统一管理） */
  _resetGpuLayers() {
    this._textureIndexByImage.clear();
    this._gpuNextId = 0;
    this.framesSubmitted = 0;
    this._bridge.reset();
  }

  resize(width, height, dpr) {
    if (this.disposed) return;
    const nextDpr = positive(dpr, this.dpr);
    const nextW = positive(width, this.width);
    const nextH = positive(height, this.height);
    this.dpr = nextDpr;
    this._applySize(nextW, nextH);
    this._applySmoothing();
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.loaded = false;

    this._releaseImages();
    this._cache.clear();
    this._variants = { mouth: [], eye: [], mood: Object.create(null) };
    this.active = { mouth: [], eye: [], mood: [] };
    this.layers = [];
    this._drawList.length = 0;
    this._sheetLayer = null;
    this.sheet = null;
    this.frameRects = [];
    this.ctx = null;
    this.canvas = null;
    this.bundle = null;
    this.type = null;
    this._resetGpuLayers();
  }

  /**
   * 释放解码后的图片：ImageBitmap 必须显式 close()（普通 HTMLImageElement 没有 close，
   * 静默跳过）。换卡（load 内部 `_resetAssetState()`）与 dispose 都走这里 ——
   * 之前只有 dispose 释放，第二次 load 直接 `_images.clear()` 会把上一张卡的位图漏在内存里。
   */
  _releaseImages() {
    for (const img of this._images.values()) {
      try {
        if (img && typeof img.close === 'function') img.close();
      } catch {
        /* 释放失败不影响主流程 */
      }
    }
    this._images.clear();
  }

  getInfo() {
    return {
      name: 'image',
      loaded: this.loaded,
      caps: CAP.TEXTURE_SWAP,
      type: this.type,
      design: { w: this.design.w, h: this.design.h },
      layers: this.layers.length,
      frames: this.frameRects.length,
      frame: this.frameIndexValue,
      fps: this.type === 'spritesheet' ? this.fps : 0,
      warnings: this._warnings.length,
      framesSubmitted: this.framesSubmitted,
    };
  }

  /** GPU 直连统计（渲染器侧计数 + 桥接层计数；调试/HUD 用，冷路径） */
  getGpuInfo() {
    return this._bridge.getFrameStats();
  }

  // ── 序列帧控制（对非 spritesheet 是安全 no-op） ─────────────────────

  play() {
    if (this.disposed || !this.frameRects.length) return this;
    this._playing = true;
    this.finished = false;
    if (!this.loop && this.frameIndexValue >= this.frameRects.length - 1) {
      this._frameClock = 0;
      this.frameIndexValue = 0;
    }
    return this;
  }

  pause() {
    this._playing = false;
    return this;
  }

  /** 跳到指定帧（越界自动 clamp） */
  seek(index) {
    if (this.disposed || !this.frameRects.length) return this;
    const n = this.frameRects.length;
    const i = Math.min(n - 1, Math.max(0, Math.floor(finite(index, 0))));
    this.frameIndexValue = i;
    this._frameClock = i;
    this.finished = !this.loop && i >= n - 1;
    return this;
  }

  // ── 内部：尺寸 / 变换 / 平滑 ─────────────────────────────────────────

  _applySize(width, height) {
    this.width = width;
    this.height = height;
    if (this.canvas && typeof this.canvas === 'object') {
      try {
        this.canvas.width = Math.max(1, Math.round(width * this.dpr));
        this.canvas.height = Math.max(1, Math.round(height * this.dpr));
      } catch {
        /* mock canvas 只读 width 时忽略 */
      }
    }
  }

  _applySmoothing() {
    const ctx = this.ctx;
    if (!ctx) return;
    try {
      ctx.imageSmoothingEnabled = this.smoothing === true;
    } catch {
      /* mock / 旧浏览器忽略 */
    }
  }

  /** 设计画布 → 视口的映射（像素风可用 pixelated + contain）；返回复用对象，调用方只读 */
  _viewTransform(vw, vh) {
    const view = this._view;
    const dw = this.design.w;
    const dh = this.design.h;
    if (!(dw > 0) || !(dh > 0)) {
      view.sx = 1; view.sy = 1; view.ox = 0; view.oy = 0;
      return view;
    }
    switch (this.fit) {
      case 'none':
        view.sx = 1; view.sy = 1; view.ox = 0; view.oy = 0;
        return view;
      case 'stretch':
        view.sx = vw / dw; view.sy = vh / dh; view.ox = 0; view.oy = 0;
        return view;
      case 'cover': {
        const s = Math.max(vw / dw, vh / dh);
        view.sx = s; view.sy = s; view.ox = (vw - dw * s) / 2; view.oy = (vh - dh * s) / 2;
        return view;
      }
      case 'contain':
      default: {
        const s = Math.min(vw / dw, vh / dh);
        view.sx = s; view.sy = s; view.ox = (vw - dw * s) / 2; view.oy = (vh - dh * s) / 2;
        return view;
      }
    }
  }

  /** 条件求值用的参数视图：先取平滑后的 pose，再看上一帧原始参数 */
  _buildViewParams() {
    const vp = this._viewParams;
    vp.mouthOpen = this.pose.mouthOpen;
    vp.eyeBlink = this.pose.eyeOpen;
    vp.lookX = this.pose.lookX;
    vp.lookY = this.pose.lookY;
    vp.mood = this.pose.mood;
    vp.speaking = this.lastParams.speaking === true;
    vp.time = this.time;
    return vp;
  }

  _isVisible(layer) {
    if (!layer || typeof layer._cond !== 'function') return true;
    try {
      return layer._cond(this._viewParams) !== false;
    } catch {
      return true; // 条件自己炸了也不能让整帧不画
    }
  }

  _pushActive(group, list) {
    if (!group || !group.length) return;
    for (const layer of group) {
      if (this._isVisible(layer)) list.push(layer);
    }
  }

  _pushSheetLayer(list) {
    if (!this.sheet || !this._sheetLayer) return;
    const rect = this.frameRects[this.frameIndexValue];
    if (!rect) return;
    const layer = this._sheetLayer;
    layer.frame = rect;
    layer.w = rect.w;
    layer.h = rect.h;
    layer._alpha = 1;
    list.push(layer);
  }

  /** 画一层；返回是否真的画了（失败/透明/无图都返回 false，不中断整帧） */
  _drawLayer(ctx, layer, lookDx, lookDy) {
    const img = layer && layer.image;
    if (!img) return false;

    const alpha = clamp01(finite(layer._alpha, 1)) * clamp01(finite(layer.opacity, 1));
    if (!(alpha > 0.001)) return false;

    const x = finite(layer.x, 0) + (layer.look ? finite(lookDx, 0) : 0);
    const y = finite(layer.y, 0) + (layer.look ? finite(lookDy, 0) : 0);
    const w = positive(layer.w, 1);
    const h = positive(layer.h, 1);
    const sx = finite(layer.sx, 1);
    const sy = finite(layer.sy, 1);
    const ax = clamp01(finite(layer.ax, 0));
    const ay = clamp01(finite(layer.ay, 0));
    const rotation = finite(layer.rotation, 0);
    // 显式逐项检查（理由同 submitMesh：避免每层每帧新建数组 + 闭包）
    if (!Number.isFinite(x) || !Number.isFinite(y) || !(w > 0) || !(h > 0)
      || !Number.isFinite(sx) || !Number.isFinite(sy)
      || !Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(rotation)) return false;

    // 特意避开 -0：它和 0 在 Object.is 下不相等，会让「锚点在左上角」的断言变脆
    const dx = ax === 0 ? 0 : -ax * w;
    const dy = ay === 0 ? 0 : -ay * h;
    const frame = layer.frame;
    const hasFrame = !!frame
      && Number.isFinite(frame.x) && Number.isFinite(frame.y)
      && Number.isFinite(frame.w) && Number.isFinite(frame.h);

    let saved = false;
    try {
      if (typeof ctx.save === 'function') {
        ctx.save();
        saved = true;
      }
      ctx.globalAlpha = alpha;
      if (typeof ctx.translate === 'function') ctx.translate(x, y);
      if (rotation !== 0 && typeof ctx.rotate === 'function') ctx.rotate(rotation);
      if ((sx !== 1 || sy !== 1) && typeof ctx.scale === 'function') ctx.scale(sx, sy);
      if (hasFrame) {
        ctx.drawImage(img, frame.x, frame.y, frame.w, frame.h, dx, dy, w, h);
      } else {
        ctx.drawImage(img, dx, dy, w, h);
      }
      if (saved) ctx.restore();
      return true;
    } catch {
      // 单层绘制失败（脏图/跨域 canvas/mock 缺方法）只丢这一层，整帧继续
      if (saved) {
        try { ctx.restore(); } catch { /* 忽略 */ }
      }
      return false;
    }
  }

  // ── 内部：加载 ───────────────────────────────────────────────────────

  _pickLoader(bundle) {
    if (bundle && typeof bundle.loader === 'function') return bundle.loader;
    if (typeof this._loader === 'function') return this._loader;
    return defaultLoader;
  }

  /** 取图（同一 src 只加载一次，并发也去重）。 */
  async _getImage(src, loader) {
    const generation = this._assetGeneration;
    if (this._cache.has(src)) return this._cache.get(src);
    const pending = (async () => {
      let img;
      try {
        img = await loader(src);
      } catch (err) {
        const detail = err && err.message ? err.message : String(err);
        throw new Error(`ImageAdapter: 素材加载失败 src=${JSON.stringify(src)}: ${detail}`);
      }
      if (!img || typeof img !== 'object') {
        throw new Error(`ImageAdapter: loader 没有返回图片对象 src=${JSON.stringify(src)}（实际 ${fmtValue(img)}）`);
      }
      const w = positive(img.width, 0);
      const h = positive(img.height, 0);
      if (!(w > 0) || !(h > 0)) {
        throw new Error(
          `ImageAdapter: 图片尺寸非法 src=${JSON.stringify(src)}`
          + `（width=${fmtValue(img.width)}, height=${fmtValue(img.height)}）`,
        );
      }
      return img;
    })();
    this._cache.set(src, pending);
    try {
      const img = await pending;
      if (generation === this._assetGeneration) {
        this._images.set(src, img);
      } else {
        // 本次 load 已经失败回滚 / 被新的 load 取代：不往 _images 里留半成品，
        // 并且把这张图当场释放（否则它永远不会被 close）
        try {
          if (img && typeof img.close === 'function') img.close();
        } catch {
          /* 释放失败不影响失败语义 */
        }
      }
      return img;
    } catch (err) {
      this._cache.delete(src);
      throw err;
    }
  }

  _resetAssetState() {
    this.loaded = false;
    this._assetGeneration++;
    this.type = null;
    this.layers = [];
    this._variants = { mouth: [], eye: [], mood: Object.create(null) };
    this.active = { mouth: [], eye: [], mood: [] };
    this._releaseImages();
    this._cache.clear();
    this.design = { w: 0, h: 0 };
    this._drawList.length = 0;
    this._sheetLayer = null;
    this.sheet = null;
    this.frameW = 0;
    this.frameH = 0;
    this.frameRects = [];
    this.fps = 12;
    this.loop = true;
    this._frameClock = 0;
    this.frameIndexValue = 0;
    this._playing = true;
    this.finished = false;
    this._mouthRange = [0, 1];
    this._mouthInterpolate = true;
    this._eyeInterpolate = true;
    this.lookRange = { x: 0, y: 0 };
    this.background = null;
    this.fit = this._baseFit;
    this.smoothing = this._baseSmoothing;
    this._warnings.length = 0;
    this.lastDrawCount = 0;
    this._resetGpuLayers();
  }

  _applyCommonOptions(bundle) {
    if (bundle.fit !== undefined) {
      const fit = typeof bundle.fit === 'string' ? bundle.fit.trim().toLowerCase() : '';
      if (FIT_MODES.has(fit)) this.fit = fit;
      else this._warn(`fit ${fmtValue(bundle.fit)} 不支持（contain/cover/stretch/none），回退 contain`);
    }

    if (bundle.background !== undefined && bundle.background !== null) {
      if (typeof bundle.background === 'string' && bundle.background) this.background = bundle.background;
      else this._warn(`background ${fmtValue(bundle.background)} 不是颜色字符串，已忽略`);
    }

    // 像素风优先：显式 pixelated 就是关掉平滑，不被 smoothing 默认值干扰
    if (bundle.pixelated === true) this.smoothing = false;
    else if (typeof bundle.smoothing === 'boolean') this.smoothing = bundle.smoothing;

    const lookRange = bundle.lookRange;
    if (lookRange !== undefined) {
      let x = 0;
      let y = 0;
      if (Array.isArray(lookRange)) {
        x = finite(lookRange[0], 0);
        y = finite(lookRange[1], 0);
      } else if (lookRange && typeof lookRange === 'object') {
        x = finite(lookRange.x, 0);
        y = finite(lookRange.y, 0);
      } else {
        this._warn(`lookRange ${fmtValue(lookRange)} 不是 [x,y] 或 {x,y}，已忽略`);
      }
      this.lookRange = { x, y };
    }

    const mouthRange = bundle.mouthRange;
    if (Array.isArray(mouthRange) && mouthRange.length >= 2) {
      const lo = finite(mouthRange[0], 0);
      const hi = finite(mouthRange[1], 1);
      if (hi > lo) this._mouthRange = [lo, hi];
      else this._warn(`mouthRange ${fmtValue(mouthRange)} 上限不大于下限，按 [0,1] 处理`);
    } else if (mouthRange !== undefined) {
      this._warn(`mouthRange ${fmtValue(mouthRange)} 不是 [lo,hi]，已忽略`);
    }

    if (bundle.mouthInterpolate === false) this._mouthInterpolate = false;
    if (bundle.eyeInterpolate === false) this._eyeInterpolate = false;
  }

  async _loadSingleImage(bundle, loader) {
    const src = requireSrc(bundle.src, 'type:"image" 缺少 src（字符串路径或 URL）');
    const img = await this._getImage(src, loader);
    this.design = { w: img.width, h: img.height };
    const layer = this._makeLayer({ src, x: 0, y: 0, z: 0, anchor: 'top-left' }, img, 'image');
    this.layers = layer ? [layer] : [];
  }

  async _loadLayered(bundle, loader) {
    if (!Array.isArray(bundle.layers)) {
      throw new Error('ImageAdapter.load: type:"layers" 需要 layers 数组（[{src,x,y,scale,rotation,z,anchor}]）');
    }

    const baseDefs = [];
    bundle.layers.forEach((raw, index) => {
      const def = defFromItem(raw);
      if (!def.src) {
        this._warn(`layers[${index}] 缺少 src，已跳过`);
        return;
      }
      baseDefs.push(def);
    });

    const mouthDefs = this._collectVariantDefs(bundle, 'mouth');
    const eyeDefs = this._collectVariantDefs(bundle, 'eye');
    const moodDefs = this._collectMoodDefs(bundle);

    const allDefs = [
      ...baseDefs,
      ...mouthDefs,
      ...eyeDefs,
      ...Object.values(moodDefs).flat(),
    ];
    const uniqueSrcs = [...new Set(allDefs.map((def) => def.src))];

    const loaded = new Map();
    await Promise.all(uniqueSrcs.map(async (src) => {
      loaded.set(src, await this._getImage(src, loader));
    }));
    if (this.disposed) throw new Error('ImageAdapter.load: 加载过程中实例被 dispose');

    this.layers = baseDefs
      .map((def) => this._makeLayer(def, loaded.get(def.src), 'base'))
      .filter(Boolean);
    if (this.layers.length > 1) this.layers.sort((a, b) => a.z - b.z);

    this._variants.mouth = mouthDefs
      .map((def) => this._makeLayer(def, loaded.get(def.src), 'mouth'))
      .filter(Boolean);
    this._variants.eye = eyeDefs
      .map((def) => this._makeLayer(def, loaded.get(def.src), 'eye'))
      .filter(Boolean);
    this._variants.mood = Object.create(null);
    for (const [mood, defs] of Object.entries(moodDefs)) {
      const list = defs
        .map((def) => this._makeLayer(def, loaded.get(def.src), 'mood'))
        .filter(Boolean);
      if (list.length) this._variants.mood[mood] = list;
    }

    const declared = resolveDesignSize(bundle.canvas);
    if (declared) {
      this.design = declared;
    } else {
      this.design = this._deriveDesign(this.layers);
      this._warn(
        `未声明 canvas 尺寸，按图层外接框估算 ${this.design.w}×${this.design.h}`
        + '（建议显式写 canvas:{w,h}，否则 fit 的居中会有偏差）',
      );
    }
  }

  /** 口型/眼型候选：既支持 `mouthFrames: ["a.png", ...]`，也支持 `mouthLayers: [{src,...}]` */
  _collectVariantDefs(bundle, kind) {
    const defs = [];
    const rect = kind === 'mouth' ? resolveRect(bundle.mouthRect) : null;
    const frames = kind === 'mouth' ? bundle.mouthFrames : bundle.eyeFrames;
    const layers = kind === 'mouth' ? bundle.mouthLayers : bundle.eyeLayers;

    if (frames !== undefined && !Array.isArray(frames)) {
      this._warn(`${kind}Frames 必须是数组，已忽略 ${fmtValue(frames)}`);
    }
    if (layers !== undefined && !Array.isArray(layers)) {
      this._warn(`${kind}Layers 必须是数组，已忽略 ${fmtValue(layers)}`);
    }

    const push = (item, tag) => {
      const def = defFromItem(item);
      if (!def.src) {
        this._warn(`${kind} 变体 ${tag} 缺少 src，已跳过`);
        return;
      }
      if (rect) {
        if (def.x === undefined) def.x = rect.x;
        if (def.y === undefined) def.y = rect.y;
        if (def.w === undefined) def.w = rect.w;
        if (def.h === undefined) def.h = rect.h;
      }
      defs.push(def);
    };

    if (Array.isArray(frames)) frames.forEach((item, index) => push(item, `frames[${index}]`));
    if (Array.isArray(layers)) layers.forEach((item, index) => push(item, `layers[${index}]`));
    if (Array.isArray(frames) && Array.isArray(layers) && frames.length && layers.length) {
      this._warn(`${kind}Frames 与 ${kind}Layers 同时声明，按「frames 在前、layers 在后」拼接成一条梯度`);
    }
    return defs;
  }

  /** 情绪层：`{happy:[{src,...}], sad:[...]}`，也接受 `[{mood:'happy', src}]` */
  _collectMoodDefs(bundle) {
    const map = Object.create(null);
    const raw = bundle.moodLayers;
    if (raw === undefined || raw === null) return map;

    const add = (mood, item, tag) => {
      if (typeof mood !== 'string' || !mood) {
        this._warn(`moodLayers ${tag} 缺少 mood 名，已跳过`);
        return;
      }
      const def = defFromItem(item);
      if (!def.src) {
        this._warn(`moodLayers[${mood}] ${tag} 缺少 src，已跳过`);
        return;
      }
      (map[mood] || (map[mood] = [])).push(def);
    };

    if (Array.isArray(raw)) {
      raw.forEach((item, index) => {
        const def = defFromItem(item);
        add(def.mood, item, `[${index}]`);
      });
      return map;
    }
    if (typeof raw !== 'object') {
      this._warn(`moodLayers ${fmtValue(raw)} 必须是对象或数组，已忽略`);
      return map;
    }
    for (const [mood, list] of Object.entries(raw)) {
      const items = Array.isArray(list) ? list : [list];
      items.forEach((item, index) => add(mood, item, `[${index}]`));
    }
    return map;
  }

  /**
   * 归一化一个图层。缺字段全部走默认值；数值非法一律落到安全值，
   * 保证渲染阶段不会出现 NaN（测试里会直接扫 drawImage 参数）。
   */
  _makeLayer(def, image, source) {
    if (!image) return null;
    const rawSrc = typeof def.src === 'string' ? def.src : '';
    const src = rawSrc || (typeof image.src === 'string' ? image.src : '');
    const anchor = resolveAnchor(def.anchor);
    const scale = resolveScale(def.scale);
    const rotation = resolveRotation(def.rotation, def.rotationUnit ?? this._rotationUnit);
    const cond = compileCondition(def.visibleWhen, (msg) => {
      this._warn(`${source} 层 ${src || '(无 src)'}: ${msg}`);
    });

    const naturalW = positive(image.width, 1);
    const naturalH = positive(image.height, 1);
    const w = positive(def.w, naturalW);
    const h = positive(def.h, naturalH);

    return {
      source,
      src,
      image,
      name: typeof def.name === 'string' ? def.name : (typeof def.id === 'string' ? def.id : null),
      x: finite(def.x, 0),
      y: finite(def.y, 0),
      z: finite(def.z, 0),
      ax: anchor[0],
      ay: anchor[1],
      sx: scale[0],
      sy: scale[1],
      rotation,
      // 非法 opacity 回落到 1（宁可多画一层，也不让素材因为一个笔误整层消失）
      opacity: Number.isFinite(def.opacity) ? clamp01(def.opacity) : 1,
      w,
      h,
      look: def.look !== false && def.followLook !== false,
      frame: null,
      _alpha: 1,
      _cond: cond,
      visibleWhen: def.visibleWhen,
    };
  }

  /** 未声明 canvas 时的兜底：按图层外接框估一个设计尺寸（忽略旋转，够用即可） */
  _deriveDesign(layers) {
    let maxRight = 0;
    let maxBottom = 0;
    for (const layer of layers) {
      const w = layer.w * Math.abs(finite(layer.sx, 1));
      const h = layer.h * Math.abs(finite(layer.sy, 1));
      const left = layer.x - layer.ax * w;
      const top = layer.y - layer.ay * h;
      const right = left + w;
      const bottom = top + h;
      if (Number.isFinite(right)) maxRight = Math.max(maxRight, right);
      if (Number.isFinite(bottom)) maxBottom = Math.max(maxBottom, bottom);
    }
    if (!(maxRight > 0) || !(maxBottom > 0)) return { w: DEFAULT_VIEW_W, h: DEFAULT_VIEW_H };
    return { w: Math.max(1, Math.round(maxRight)), h: Math.max(1, Math.round(maxBottom)) };
  }

  async _loadSpritesheet(bundle, loader) {
    const src = requireSrc(bundle.sheet, 'type:"spritesheet" 缺少 sheet');
    const frameW = positive(bundle.frameW, 0);
    const frameH = positive(bundle.frameH, 0);
    if (!(frameW > 0) || !(frameH > 0)) {
      throw new Error(
        `ImageAdapter.load: spritesheet 需要正数的 frameW / frameH（实际 ${fmtValue(bundle.frameW)} / ${fmtValue(bundle.frameH)}）`,
      );
    }

    const sheet = await this._getImage(src, loader);
    if (this.disposed) throw new Error('ImageAdapter.load: 加载过程中实例被 dispose');

    const gridCols = Math.max(1, Math.floor(sheet.width / frameW));
    const columns = Math.max(1, Math.floor(positive(bundle.columns, gridCols)));
    const frameRects = [];

    const validRect = (x, y, w, h) => {
      if (![x, y, w, h].every((v) => Number.isFinite(v))) return null;
      if (!(w > 0) || !(h > 0)) return null;
      if (x < 0 || y < 0 || x + w > sheet.width + 1e-6 || y + h > sheet.height + 1e-6) return null;
      return { x, y, w, h };
    };

    const gridRect = (index) => {
      const i = Math.max(0, Math.floor(index));
      const col = i % columns;
      const row = Math.floor(i / columns);
      return validRect(col * frameW, row * frameH, frameW, frameH);
    };

    const rawFrames = bundle.frames;
    const explicitFrames = (typeof rawFrames === 'number' && Number.isFinite(rawFrames) && rawFrames > 0)
      || (Array.isArray(rawFrames) && rawFrames.length > 0);
    if (typeof rawFrames === 'number' && Number.isFinite(rawFrames) && rawFrames > 0) {
      const count = Math.floor(rawFrames);
      for (let i = 0; i < count; i++) {
        const rect = gridRect(i);
        if (rect) frameRects.push(rect);
        else this._warn(`spritesheet 第 ${i} 帧超出 sheet 范围（${sheet.width}×${sheet.height}），已跳过`);
      }
    } else if (Array.isArray(rawFrames) && rawFrames.length) {
      rawFrames.forEach((item, index) => {
        let rect = null;
        if (typeof item === 'number') {
          rect = gridRect(item);
        } else if (typeof item === 'string' && item.trim() !== '' && Number.isFinite(Number(item))) {
          rect = gridRect(Number(item));
        } else if (item && typeof item === 'object') {
          if (typeof item.index === 'number') rect = gridRect(item.index);
          else if (typeof item.col === 'number' && typeof item.row === 'number') {
            rect = validRect(item.col * frameW, item.row * frameH, frameW, frameH);
          } else {
            rect = validRect(
              finite(item.x, NaN),
              finite(item.y, NaN),
              positive(item.w, frameW),
              positive(item.h, frameH),
            );
          }
        }
        if (rect) frameRects.push(rect);
        else this._warn(`spritesheet frames[${index}] 无法解析或越界，已跳过`);
      });
    } else if (rawFrames !== undefined) {
      const detail = typeof rawFrames === 'number'
        ? `frames=${rawFrames} 不是正整数`
        : `frames ${fmtValue(rawFrames)} 不是数字或数组`;
      this._warn(`spritesheet ${detail}，改为从 sheet 尺寸推导`);
    }

    // 显式声明过 frames 却一帧都不剩：说明清单写错了，不能悄悄换成整张网格
    if (explicitFrames && !frameRects.length) {
      throw new Error(
        `ImageAdapter.load: spritesheet 的 frames 全部越界或无法解析`
        + `（sheet ${sheet.width}×${sheet.height}，frameW=${frameW}, frameH=${frameH}）`,
      );
    }

    if (!frameRects.length) {
      const count = Math.max(0, Math.floor(sheet.width / frameW)) * Math.max(0, Math.floor(sheet.height / frameH));
      if (!(count > 0)) {
        throw new Error(
          `ImageAdapter.load: spritesheet 无法从 sheet ${sheet.width}×${sheet.height} 推导帧数`
          + `（frameW=${frameW}, frameH=${frameH}），请显式给 frames`,
        );
      }
      for (let i = 0; i < count; i++) {
        const rect = gridRect(i);
        if (rect) frameRects.push(rect);
      }
      this._warn(`spritesheet 未声明 frames，按网格推导出 ${frameRects.length} 帧`);
    }
    if (!frameRects.length) {
      throw new Error('ImageAdapter.load: spritesheet 没有可用帧（frames 为空或全部越界）');
    }

    this.sheet = sheet;
    this.frameW = frameW;
    this.frameH = frameH;
    this.columns = columns;
    this.frameRects = frameRects;
    this.fps = positive(bundle.fps, 12);
    this.loop = bundle.loop !== false;
    this._playing = bundle.autoplay !== false;
    this.design = { w: frameW, h: frameH };

    const startRaw = finite(bundle.startFrame, 0);
    const start = Math.min(frameRects.length - 1, Math.max(0, Math.floor(startRaw)));
    this.frameIndexValue = start;
    this._frameClock = start;
    this.finished = !this.loop && start >= frameRects.length - 1;

    this._sheetLayer = {
      source: 'sheet',
      src,
      image: sheet,
      name: 'sheet',
      x: 0,
      y: 0,
      z: 0,
      ax: 0,
      ay: 0,
      sx: 1,
      sy: 1,
      rotation: 0,
      opacity: 1,
      w: frameW,
      h: frameH,
      look: false,
      frame: frameRects[start],
      _alpha: 1,
      _cond: null,
      visibleWhen: undefined,
    };
  }

  // ── 内部：参数 → 变体 / 时间轴 ───────────────────────────────────────

  _mouthValue() {
    const lo = finite(this._mouthRange[0], 0);
    const hi = finite(this._mouthRange[1], 1);
    const span = hi - lo;
    if (!(span > 0)) return 0;
    return clamp01((clamp01(this.pose.mouthOpen) - lo) / span);
  }

  _selectMouth() {
    selectInto(this.active.mouth, this._variants.mouth, this._mouthValue(), this._mouthInterpolate);
  }

  _selectEye() {
    // eyeLayers 的顺序是「睁 → 闭」：eyeBlink=1（睁）落到第一个候选
    selectInto(this.active.eye, this._variants.eye, 1 - clamp01(this.pose.eyeOpen), this._eyeInterpolate);
  }

  _selectMood() {
    const out = this.active.mood;
    const map = this._variants.mood;
    out.length = 0;
    const key = this.pose.mood;
    let entries = null;
    if (key && Object.prototype.hasOwnProperty.call(map, key)) entries = map[key];
    else if (Object.prototype.hasOwnProperty.call(map, 'neutral')) entries = map.neutral;
    if (!entries || !entries.length) return;
    for (const layer of entries) {
      layer._alpha = 1;
      out.push(layer);
    }
  }

  _advanceSheet(dt) {
    if (this.type !== 'spritesheet' || !this.frameRects.length || !this._playing) return;
    const fps = positive(this.fps, 12);
    this._frameClock += (dt / 1000) * fps;
    const n = this.frameRects.length;
    let index = Math.floor(this._frameClock);
    if (!Number.isFinite(index) || index < 0) index = 0;
    if (this.loop) {
      index %= n;
    } else if (index >= n) {
      index = n - 1;
      this._playing = false;
      this.finished = true;
    }
    if (index !== this.frameIndexValue) this.frameIndexValue = index;
  }

  // ── 内部：杂项 ───────────────────────────────────────────────────────

  _hasDrawable() {
    if (this.type === 'spritesheet') return this.frameRects.length > 0;
    return this.layers.length > 0
      || this._variants.mouth.length > 0
      || this._variants.eye.length > 0
      || Object.keys(this._variants.mood).length > 0;
  }

  _warn(message) {
    if (this._warnings.length >= MAX_WARNINGS) return;
    this._warnings.push(String(message));
  }
}
