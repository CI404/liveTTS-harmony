/**
 * SpineAdapter —— 自研 Spine **播放器**后端（加载 → 播放 → 参数驱动 → 渲染）。
 *
 * 法律口径（`docs/CONTENT-POLICY.md` §3）：Spine 走「**自研解析器**」，本文件
 * **不包含、不链接** Esoteric 的 Spine Runtimes（spine-webgl / spine-ts / pixi-spine 等），
 * 因此不触发其运行时分发许可。格式知识来自公开的 JSON 导出格式 + 对官方示例数据的
 * 行为观察，逐条写在 `docs/SPINE_RUNTIME.md`；实现与官方运行时的差异也记在那里。
 *
 * 定位（别写成编辑器）：
 *   - 只做「加载 + 播放动画 + 参数驱动 + 画出来」，**不做**绑定/编辑 UI；
 *   - 不做内容分发：示例资源里不含任何第三方角色资产（见 assets/spine-sample/README.md）。
 *
 * 已实现的格式子集：
 *   - 数据：Spine **JSON**（3.8 / 4.x 的字段差异都做了兼容），`.skel` 二进制 → TODO(M3.x)；
 *   - 骨架：`bones`（parent / rotation / x / y / scaleX / scaleY / length）、`slots`、`skins`、`animations`；
 *   - 附件：**region**（含 atlas 裁剪 offset / orig / rotate 的 best-effort）；
 *     mesh / skinnedmesh / clipping / path / point / boundingbox → 跳过并计数（TODO M3.x）；
 *   - 动画：bone timeline 的 `rotate` / `translate` / `scale`（linear / stepped / 单通道 bezier）；
 *     slot 的 `attachment` 切换（stepped）；IK / transform / path 约束、physics、events、
 *     slot 颜色时间轴、shear、deform → 不实现（TODO，见 docs/SPINE_RUNTIME.md 的支持表）。
 *
 * 硬约束（`src/core/adapter.js`）：
 *   - 构造函数零副作用（node 里直接 import 不炸）；
 *   - `update(dt, params)` 只读 params 快照，**不写回总线**；
 *   - 异步/加载失败抛明确错误，让引擎决定降级；
 *   - 运行期遇到未知字段、缺失贴图、坏数据一律**优雅降级**（计数 + warnings），
 *     并且**绝不让 NaN/Infinity 流进画布**。
 */
import { RendererAdapter, CAP } from '../core/adapter.js';
import {
  AdapterBridge,
  SINK_MODE,
  BLEND_ID,
  frozenLookup,
  lookupFrozen,
  blendIdFromName,
  deviceMatrixToNdc,
  imageSizeOf,
  parseCssColor,
  transformPoints2D,
} from '../render/adapter-bridge.js';

const DEG = Math.PI / 180;
const IDENTITY = [1, 0, 0, 1, 0, 0];
/** y 轴翻转（Spine 是 y 向上，Canvas2D 是 y 向下）：绘制帧里把图片按 y 向下摆 */
const FLIP_Y = [1, 0, 0, -1, 0, 0];

/** 本适配器支持的格式范围（getInfo / 文档共用同一份声明，避免文档与代码漂移） */
export const SPINE_SUPPORT = {
  data: ['spine-json (3.8)', 'spine-json (4.x)'],
  next: ['.skel 二进制（M3.x）'],
  attachments: ['region'],
  timelines: ['bones.rotate', 'bones.translate', 'bones.scale', 'slots.attachment'],
  curves: ['linear', 'stepped', 'bezier（单通道；多通道按 linear 降级）'],
  skipped: [
    'mesh / skinnedmesh / clipping / path / point / boundingbox 附件',
    'IK / transform / path 约束',
    'physics 物理',
    'events 事件',
    'slot color / rgb / rgba / alpha 时间轴',
    'shear / deform 时间轴',
    'drawOrder 时间轴',
  ],
};

/** Canvas2D 能表达的混合模式；表达不了的降级为 source-over 并计数 */
const BLEND_MAP = frozenLookup({
  normal: 'source-over',
  additive: 'lighter',
  multiply: 'multiply',
  screen: 'screen',
});

/** blend 名归一化：与 GPU 路径的 blendIdFromName 同口径（trim + 小写）。 */
function spineBlendKey(blend) {
  return typeof blend === 'string' ? blend.trim().toLowerCase() : '';
}

/**
 * 参数总线 → 骨骼/附件 的**默认**绑定。
 *
 * 卡片（skeleton JSON 旁的 bundle）可以用 `params` 精确覆盖，例如：
 *   "params": { "mouthOpen": { "bone": "mouth", "property": "scaleY", "from": 1, "to": 2.2 } }
 * 未声明时按下面的 `boneNames` / `slotNames` 做「名字包含」启发式匹配；
 * 一个都匹配不上就记进 `getInfo().missing.params`，**不抛错**。
 *
 * 语义：
 *   - `property`: `rotation` / `translateX` / `translateY`（**累加**）
 *                 `scaleX` / `scaleY`（**相乘**）；
 *   - `from` / `to`: 总线值归一化到 t∈[0,1] 后做的 lerp 端点。
 *     lookX / lookY 的总线范围是 -1..1，内部先映射成 (v+1)/2；
 *     其余参数（mouthOpen / eyeBlink）已经是 0..1。
 *   - `eyeBlink` 的总线语义是**睁眼程度**（1 睁 / 0 闭），所以 `to` 是「睁」的一端。
 */
export const DEFAULT_BINDINGS = {
  mouthOpen: {
    boneNames: ['mouth', 'jaw', '口', '嘴'],
    property: 'scaleY',
    from: 1,
    to: 2,
    // 没有嘴部骨骼时的退路：找名字含 mouth 的 slot，缩放它的附件
    slotNames: ['mouth', '口'],
  },
  eyeBlink: {
    boneNames: ['eye', 'lid', '眼'],
    property: 'scaleY',
    from: 0.15,
    to: 1,
    slotNames: ['eye', '眼'],
    // 附件切换模式：当前附件名 + closedSuffix 存在时，闭眼直接换图（比缩放出效果）
    closedSuffix: '-closed',
  },
  lookX: {
    boneNames: ['head', 'neck', 'root'],
    property: 'rotation',
    from: -6,
    to: 6,
  },
  lookY: {
    boneNames: ['head', 'neck', 'root'],
    property: 'translateY',
    from: 2.5,
    to: -2.5,
  },
};

/** 绑定能接受的 property → 作用方式 */
const PROPERTY_MODE = {
  rotation: 'add',
  translateX: 'add',
  translateY: 'add',
  scaleX: 'multiply',
  scaleY: 'multiply',
};

/** 绑定 property → bone.pose 上的真实字段名（pose 里叫 x/y，不叫 translateX/Y） */
const POSE_FIELD = {
  rotation: 'rotation',
  translateX: 'x',
  translateY: 'y',
  scaleX: 'scaleX',
  scaleY: 'scaleY',
};

// ─────────────────────────────── 小工具 ───────────────────────────────

/** 有限数字才认，否则给 fallback（坏数据不能变成 NaN 流进画布） */
function num(v, fallback = 0) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

/** 名字归一化：小写 + 去空白/下划线/连字符（启发式匹配与 3.x/4.x 命名共用的基础） */
function normName(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/[\s\-_]+/g, '');
}

function isFiniteMatrix(m) {
  for (let i = 0; i < 6; i++) if (!Number.isFinite(m[i])) return false;
  return true;
}

/** 2D 仿射矩阵 [a,b,c,d,e,f]：x' = a*x + c*y + e; y' = b*x + d*y + f */
function matTRS(x, y, rotationDeg, scaleX, scaleY) {
  const c = Math.cos(rotationDeg * DEG);
  const s = Math.sin(rotationDeg * DEG);
  return [c * scaleX, s * scaleX, -s * scaleY, c * scaleY, x, y];
}

/** matTRS 的零分配版：结果写进 out（submitMesh 热路径用） */
function matTRSInto(x, y, rotationDeg, scaleX, scaleY, out) {
  const c = Math.cos(rotationDeg * DEG);
  const s = Math.sin(rotationDeg * DEG);
  out[0] = c * scaleX;
  out[1] = s * scaleX;
  out[2] = -s * scaleY;
  out[3] = c * scaleY;
  out[4] = x;
  out[5] = y;
  return out;
}

/** 先 l 再 p（p ∘ l） */
function matMul(p, l) {
  return [
    p[0] * l[0] + p[2] * l[1],
    p[1] * l[0] + p[3] * l[1],
    p[0] * l[2] + p[2] * l[3],
    p[1] * l[2] + p[3] * l[3],
    p[0] * l[4] + p[2] * l[5] + p[4],
    p[1] * l[4] + p[3] * l[5] + p[5],
  ];
}

/** matMul 的零分配版：结果写进 out（out 不能与 p/l 是同一块内存） */
function matMulInto(p, l, out) {
  const a = p[0] * l[0] + p[2] * l[1];
  const b = p[1] * l[0] + p[3] * l[1];
  const c = p[0] * l[2] + p[2] * l[3];
  const d = p[1] * l[2] + p[3] * l[3];
  const e = p[0] * l[4] + p[2] * l[5] + p[4];
  const f = p[1] * l[4] + p[3] * l[5] + p[5];
  out[0] = a;
  out[1] = b;
  out[2] = c;
  out[3] = d;
  out[4] = e;
  out[5] = f;
  return out;
}

/** 颜色 "rrggbb" / "rrggbbaa" → {r,g,b,a}（0..1）；坏值返回 fallback 并让调用方计数 */
function parseColor(hex, fallback = { r: 1, g: 1, b: 1, a: 1 }) {
  if (typeof hex !== 'string') return fallback;
  const body = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(body)) return fallback;
  return {
    r: parseInt(body.slice(0, 2), 16) / 255,
    g: parseInt(body.slice(2, 4), 16) / 255,
    b: parseInt(body.slice(4, 6), 16) / 255,
    a: body.length === 8 ? parseInt(body.slice(6, 8), 16) / 255 : 1,
  };
}

/**
 * 诊断收集器：warnings 里只留第一条同类信息（避免 67 根骨头 × 一堆网格刷爆日志），
 * counts 里保留真实出现次数，便于 UI 显示「本卡片有 12 个不支持的附件」。
 */
class Diag {
  constructor() {
    this.warnings = [];
    this.counts = Object.create(null);
    this._seen = new Set();
  }

  /** 同类（key 相同）只记一条文本，但每次都计数 */
  once(key, message) {
    this.counts[key] = (this.counts[key] || 0) + 1;
    if (this._seen.has(key)) return;
    this._seen.add(key);
    if (this.warnings.length < 40) this.warnings.push(message);
  }

  /** 单次性的普通告警（同文本去重） */
  warn(message) {
    this.once(`msg:${message}`, message);
  }

  count(key) {
    return this.counts[key] || 0;
  }

  get total() {
    let n = 0;
    for (const k of Object.keys(this.counts)) n += this.counts[k];
    return n;
  }
}

/**
 * 三次贝塞尔缓动（等价 CSS cubic-bezier，但允许 y 越界 —— Spine 的曲线控制点在数值空间）。
 * 用二分求 t（cx1/cx2 已 clamp 到 [0,1]，x(t) 单调，二分稳定且没有 Newton 的发散风险）。
 */
function cubicBezierEase(cx1, cy1, cx2, cy2, x) {
  if (!(x > 0)) return 0;
  if (x >= 1) return 1;
  const bx = (t) => 3 * (1 - t) * (1 - t) * t * cx1 + 3 * (1 - t) * t * t * cx2 + t * t * t;
  const by = (t) => 3 * (1 - t) * (1 - t) * t * cy1 + 3 * (1 - t) * t * t * cy2 + t * t * t;
  let lo = 0;
  let hi = 1;
  let t = x;
  for (let i = 0; i < 18; i++) {
    const v = bx(t);
    if (Math.abs(v - x) < 1e-5) break;
    if (v < x) lo = t;
    else hi = t;
    t = (lo + hi) / 2;
  }
  return by(t);
}

// ─────────────────────────────── atlas 解析 ───────────────────────────────

/** 解析 "12, 34" / "12,34" 这类二元组 */
function parsePair(text, fallback = [0, 0]) {
  if (typeof text !== 'string') return fallback.slice();
  const parts = text.split(',');
  if (parts.length < 2) return fallback.slice();
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  return [Number.isFinite(a) ? a : fallback[0], Number.isFinite(b) ? b : fallback[1]];
}

/**
 * 解析 Spine `.atlas` 文本（页 + 区域）。
 *
 * 结构（缩进敏感）：
 *   page.png            ← 顶格一行 = 区块头
 *     size: 1024,1024   ← 缩进行 = 该区块的属性
 *   regionName
 *     rotate: false
 *     xy: 0, 0
 *     size: 128, 64     ← 未旋转时的逻辑尺寸
 *     orig: 128, 64     ← 裁剪前尺寸（trim 用）
 *     offset: 0, 0
 *
 * 判据：有 `xy` 属性 = 区域；有 `size` 无 `xy` = 图集页。
 * 容错：手写 atlas 常把页属性也顶格写，所以顶格的已知属性键（size/format/…）也算当前区块的属性。
 */
export function parseAtlas(text) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('[spine] parseAtlas: atlas 需要非空文本（.atlas 内容）');
  }
  const ATTR_KEYS = new Set(['size', 'format', 'filter', 'repeat', 'pma', 'rotate', 'xy', 'orig', 'offset', 'index', 'bounds']);
  const diag = new Diag();
  const sections = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const indented = /^\s/.test(line);
    const colon = line.indexOf(':');
    const rawKey = colon > 0 ? line.slice(0, colon).trim().toLowerCase() : null;
    // 缩进行 = 当前区块属性；顶格的已知属性键也算（容错：手写 atlas 不缩进）
    if (colon > 0 && cur && (indented || (rawKey && ATTR_KEYS.has(rawKey)))) {
      cur.attrs[rawKey] = line.slice(colon + 1).trim();
      continue;
    }
    cur = { name: line.trim(), attrs: Object.create(null) };
    sections.push(cur);
  }

  const pages = [];
  const regions = new Map();
  const pageByName = new Map();
  let page = null;
  for (const sec of sections) {
    const attrs = sec.attrs;
    if (attrs.xy === undefined) {
      // 图集页
      if (attrs.size === undefined) {
        diag.once(`section:${sec.name}`, `无法识别的区块 "${sec.name}"（既不是页也不是区域）→ 忽略`);
        continue;
      }
      const [w, h] = parsePair(attrs.size, [0, 0]);
      page = {
        name: sec.name,
        width: num(w, 0),
        height: num(h, 0),
        format: attrs.format || null,
        filter: attrs.filter || null,
        repeat: attrs.repeat || null,
        pma: attrs.pma === 'true',
      };
      pages.push(page);
      pageByName.set(page.name, page);
      continue;
    }

    const regionName = sec.name;
    const [x, y] = parsePair(attrs.xy, [0, 0]);
    const [w, h] = parsePair(attrs.size, [0, 0]);
    const [origW, origH] = parsePair(attrs.orig, [w, h]);
    const [offX, offY] = parsePair(attrs.offset, [0, 0]);
    if (regions.has(regionName)) {
      diag.warn(`区域 "${regionName}" 重复定义，保留第一份`);
      continue;
    }
    regions.set(regionName, {
      name: regionName,
      page: page ? page.name : null,
      x,
      y,
      w,
      h,
      origW,
      origH,
      offX,
      offY,
      rotate: attrs.rotate === 'true',
      index: Number.isFinite(Number(attrs.index)) ? Number(attrs.index) : -1,
      trimmed: w !== origW || h !== origH || offX !== 0 || offY !== 0,
    });
  }

  if (!pages.length) diag.warn('没有解析到任何图集页（贴图将全部走占位绘制）');
  return { pages, pageByName, regions, warnings: diag.warnings, diag };
}

// ─────────────────────────────── 骨架解析 ───────────────────────────────

/** 读一个可能缺失/坏掉的数值字段，坏值记一次告警后回退 */
function readNum(obj, key, fallback, label, diag) {
  const v = obj ? obj[key] : undefined;
  if (v === undefined || v === null) return fallback;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  diag.warn(`${label}.${key} 不是有限数字（${JSON.stringify(v)}）→ 按 ${fallback} 处理`);
  return fallback;
}

function normalizeBones(raw, diag) {
  const list = raw.bones;
  if (!Array.isArray(list)) throw new Error('[spine] skeleton.bones 缺失或不是数组（不是 Spine JSON？）');
  const bones = [];
  const byName = new Map();
  for (let i = 0; i < list.length; i++) {
    const src = list[i] && typeof list[i] === 'object' ? list[i] : {};
    const name = typeof src.name === 'string' && src.name ? src.name : `bone-${i}`;
    if (byName.has(name)) {
      diag.warn(`重复骨骼名 "${name}" → 保留第一根，跳过后续`);
      continue;
    }
    const label = `骨骼(${name})`;
    const bone = {
      index: bones.length,
      name,
      parentName: typeof src.parent === 'string' ? src.parent : null,
      parentIndex: -1,
      transform: typeof src.transform === 'string' ? src.transform : 'normal',
      setup: {
        x: readNum(src, 'x', 0, label, diag),
        y: readNum(src, 'y', 0, label, diag),
        rotation: readNum(src, 'rotation', 0, label, diag),
        scaleX: readNum(src, 'scaleX', 1, label, diag),
        scaleY: readNum(src, 'scaleY', 1, label, diag),
        length: readNum(src, 'length', 0, label, diag),
      },
      pose: { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 },
      world: IDENTITY.slice(),
    };
    bones.push(bone);
    byName.set(name, bone);
  }
  if (!bones.length) throw new Error('[spine] 骨架里没有可用骨骼（bones 为空或全被跳过）');

  // 父级索引 + 环检测（环形父子会让世界变换递归死循环，必须挡在加载期）
  for (const bone of bones) {
    if (!bone.parentName) continue;
    const parent = byName.get(bone.parentName);
    if (!parent) {
      diag.warn(`骨骼 "${bone.name}" 的父级 "${bone.parentName}" 不存在 → 按根骨骼处理`);
      continue;
    }
    if (parent === bone) {
      diag.warn(`骨骼 "${bone.name}" 的父级是自己 → 按根骨骼处理`);
      continue;
    }
    bone.parentIndex = parent.index;
  }

  // 拓扑排序：保证父骨骼先算世界变换（JSON 顺序不保证父在前）
  const order = [];
  const state = new Uint8Array(bones.length); // 0 未访问 / 1 访问中 / 2 完成
  const visit = (bone) => {
    if (state[bone.index] === 2) return;
    if (state[bone.index] === 1) return; // 环：直接返回，稍后断开
    state[bone.index] = 1;
    if (bone.parentIndex >= 0) {
      const parent = bones[bone.parentIndex];
      if (state[parent.index] === 1) {
        diag.warn(`检测到骨骼父子环："${bone.name}" ← "${parent.name}" → 断开父级`);
        bone.parentIndex = -1;
      } else {
        visit(parent);
      }
    }
    state[bone.index] = 2;
    order.push(bone.index);
  };
  for (const bone of bones) visit(bone);
  for (let i = 0; i < bones.length; i++) if (state[i] !== 2) order.push(i);

  return { bones, byName, order };
}

function normalizeSlots(raw, bonesByName, diag) {
  const list = raw.slots;
  if (list === undefined || list === null) {
    diag.warn('骨架没有 slots → 没有任何可绘制层');
    return [];
  }
  if (!Array.isArray(list)) throw new Error('[spine] skeleton.slots 必须是数组');
  const slots = [];
  const byName = new Map();
  for (let i = 0; i < list.length; i++) {
    const src = list[i] && typeof list[i] === 'object' ? list[i] : {};
    const name = typeof src.name === 'string' && src.name ? src.name : `slot-${i}`;
    if (byName.has(name)) {
      diag.warn(`重复 slot 名 "${name}" → 保留第一个`);
      continue;
    }
    const boneName = typeof src.bone === 'string' ? src.bone : null;
    const bone = boneName ? bonesByName.get(boneName) : null;
    if (boneName && !bone) diag.warn(`slot "${name}" 引用了不存在的骨骼 "${boneName}" → 按单位变换绘制`);
    let color;
    if (typeof src.color === 'string') {
      color = parseColor(src.color, { r: 1, g: 1, b: 1, a: 1 });
      if (src.color.replace(/^#/, '').trim().length !== 6 && src.color.replace(/^#/, '').trim().length !== 8) {
        diag.warn(`slot "${name}" 的 color "${src.color}" 无法解析 → 按白色不透明处理`);
      }
    } else {
      color = { r: 1, g: 1, b: 1, a: 1 };
    }
    const blend = typeof src.blend === 'string' ? src.blend : 'normal';
    if (!lookupFrozen(BLEND_MAP, spineBlendKey(blend), null)) {
      diag.once(`blend:${blend}`, `slot 混合模式 "${blend}" Canvas2D 不支持 → 降级 source-over`);
    }
    const slot = {
      index: slots.length,
      name,
      boneIndex: bone ? bone.index : -1,
      boneName,
      color,
      blend,
      setupAttachment: typeof src.attachment === 'string' && src.attachment ? src.attachment : null,
    };
    slots.push(slot);
    byName.set(name, slot);
  }
  return { slots, byName };
}

function normalizeAttachment(name, raw, diag) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const type = typeof src.type === 'string' ? src.type : 'region';
  const label = `附件(${name})`;
  const att = {
    name,
    type,
    path: typeof src.path === 'string' && src.path ? src.path : name,
    x: readNum(src, 'x', 0, label, diag),
    y: readNum(src, 'y', 0, label, diag),
    rotation: readNum(src, 'rotation', 0, label, diag),
    scaleX: readNum(src, 'scaleX', 1, label, diag),
    scaleY: readNum(src, 'scaleY', 1, label, diag),
    width: readNum(src, 'width', 0, label, diag),
    height: readNum(src, 'height', 0, label, diag),
    color: typeof src.color === 'string' ? parseColor(src.color) : null,
    supported: type === 'region',
  };
  if (type === 'region') {
    if (!(att.width > 0) || !(att.height > 0)) {
      diag.once(`region-size:${name}`, `region 附件 "${name}" 的 width/height 无效 → 绘制成 0 尺寸（不崩）`);
    }
  } else {
    // 只记一次同类，避免 mesh 多的骨架刷屏
    diag.once(`att-type:${type}`, `暂不支持附件类型 "${type}"（首个：${name}）→ 跳过绘制，TODO(M3.x)`);
  }
  return att;
}

function normalizeSkins(raw, diag) {
  const skins = new Map();
  const src = raw.skins;
  if (src === undefined || src === null) {
    diag.warn('骨架没有 skins → 所有 slot 都没有附件可画（播放器仍可运行）');
    return skins;
  }
  const entries = Array.isArray(src)
    ? src.map((skin, i) => [
        skin && typeof skin.name === 'string' && skin.name ? skin.name : `skin-${i}`,
        skin,
      ])
    // 3.8：skins 是 { 皮肤名: { slot名: { 附件名: {...} } } }
    : Object.entries(src);

  for (const [skinName, skinRaw] of entries) {
    if (!skinRaw || typeof skinRaw !== 'object') continue;
    // 4.x：{ name, attachments: { slot: { att: {...} } } }；3.8：直接是 { slot: {...} }
    const attachments = skinRaw.attachments && typeof skinRaw.attachments === 'object'
      ? skinRaw.attachments
      : (Array.isArray(src) ? null : skinRaw);
    if (!attachments) {
      diag.warn(`skin "${skinName}" 没有 attachments → 跳过`);
      continue;
    }
    const map = new Map();
    for (const [slotName, atts] of Object.entries(attachments)) {
      if (!atts || typeof atts !== 'object') continue;
      const slotMap = new Map();
      for (const [attName, attRaw] of Object.entries(atts)) {
        // 4.x 的 mesh 皮肤里会夹带非对象值（undefined/null），统一兜底
        slotMap.set(attName, normalizeAttachment(attName, attRaw, diag));
      }
      map.set(slotName, slotMap);
    }
    skins.set(skinName, map);
  }
  return skins;
}

/** 归一化一条 timeline 的关键帧；通道值从 setup 兜底（Spine 导出会省略与 setup 相同的值） */
function normalizeKeys(channel, keysRaw, bone, diag, animName) {
  const out = [];
  for (let i = 0; i < keysRaw.length; i++) {
    const src = keysRaw[i] && typeof keysRaw[i] === 'object' ? keysRaw[i] : {};
    const time = readNum(src, 'time', 0, `动画(${animName}).${bone.name}.${channel}[${i}]`, diag);
    let values;
    if (channel === 'rotate') {
      // 4.x 用 value；3.8 用 angle；省略 = 与 setup 相同
      const nested = src.value !== undefined ? src.value : src.angle;
      values = [readNum({ v: nested }, 'v', bone.setup.rotation, `动画(${animName}).${bone.name}.rotate`, diag)];
    } else if (channel === 'translate') {
      values = [
        readNum(src, 'x', bone.setup.x, `动画(${animName}).${bone.name}.translate`, diag),
        readNum(src, 'y', bone.setup.y, `动画(${animName}).${bone.name}.translate`, diag),
      ];
    } else if (channel === 'scale') {
      values = [
        readNum(src, 'x', bone.setup.scaleX, `动画(${animName}).${bone.name}.scale`, diag),
        readNum(src, 'y', bone.setup.scaleY, `动画(${animName}).${bone.name}.scale`, diag),
      ];
    } else {
      // shear：3.8/4.x 都是 x/y，但本适配器暂不支持 shear（采样出来也没处用）
      values = [readNum(src, 'x', 0, `动画(${animName}).${bone.name}.shear`, diag),
        readNum(src, 'y', 0, `动画(${animName}).${bone.name}.shear`, diag)];
    }
    // 曲线：'stepped' / [c1x,c1y,c2x,c2y]（单通道，y 在数值空间）/ 其他 → linear 降级
    let curve = null;
    if (src.curve === 'stepped') curve = 'stepped';
    else if (Array.isArray(src.curve)) {
      if (src.curve.length === 4 && values.length === 1) {
        curve = [
          clamp(num(src.curve[0], 0), 0, 1),
          num(src.curve[1], 0),
          clamp(num(src.curve[2], 1), 0, 1),
          num(src.curve[3], 1),
        ];
      } else {
        diag.once(`curve-multi:${channel}`, `多通道 bezier 曲线（${channel}，${src.curve.length} 个控制点）暂按 linear 处理，TODO(M3.x)`);
      }
    }
    if (src.c2 !== undefined || src.c3 !== undefined) {
      diag.once('curve-c2', '3.8 的 c2/c3 多通道曲线字段暂按 linear 处理，TODO(M3.x)');
    }
    out.push({ time: Math.max(0, time), values, curve });
  }
  out.sort((a, b) => a.time - b.time);
  return out;
}

function normalizeAnimations(raw, bonesByName, slotsByName, diag) {
  const anims = new Map();
  const src = raw.animations;
  if (src === undefined || src === null) {
    diag.warn('骨架没有 animations → 只能显示 setup pose');
    return anims;
  }
  if (typeof src !== 'object' || Array.isArray(src)) throw new Error('[spine] skeleton.animations 必须是对象（{ 动画名: {...} }）');
  for (const [name, animRaw] of Object.entries(src)) {
    if (!animRaw || typeof animRaw !== 'object') {
      diag.warn(`动画 "${name}" 不是对象 → 跳过`);
      continue;
    }
    const anim = { name, duration: 0, bones: new Map(), slots: new Map() };
    const boneSrc = animRaw.bones;
    if (boneSrc && typeof boneSrc === 'object') {
      for (const [boneName, channels] of Object.entries(boneSrc)) {
        const bone = bonesByName.get(boneName);
        if (!bone) {
          diag.once(`anim-bone:${boneName}`, `动画 "${name}" 引用了不存在的骨骼 "${boneName}" → 忽略该通道`);
          continue;
        }
        if (!channels || typeof channels !== 'object') continue;
        const entry = {};
        for (const channel of ['rotate', 'translate', 'scale', 'shear']) {
          const keysRaw = channels[channel];
          if (!Array.isArray(keysRaw) || !keysRaw.length) continue;
          const keys = normalizeKeys(channel, keysRaw, bone, diag, name);
          if (!keys.length) continue;
          entry[channel] = keys;
          anim.duration = Math.max(anim.duration, keys[keys.length - 1].time);
        }
        if (channelCount(entry)) anim.bones.set(bone.index, entry);
      }
    }
    const slotSrc = animRaw.slots;
    if (slotSrc && typeof slotSrc === 'object') {
      for (const [slotName, channels] of Object.entries(slotSrc)) {
        const slot = slotsByName.get(slotName);
        if (!slot) {
          diag.once(`anim-slot:${slotName}`, `动画 "${name}" 引用了不存在的 slot "${slotName}" → 忽略`);
          continue;
        }
        if (!channels || typeof channels !== 'object') continue;
        const attachment = channels.attachment;
        if (Array.isArray(attachment) && attachment.length) {
          const keys = [];
          for (let i = 0; i < attachment.length; i++) {
            const k = attachment[i] && typeof attachment[i] === 'object' ? attachment[i] : {};
            const time = readNum(k, 'time', 0, `动画(${name}).slot(${slotName}).attachment`, diag);
            const attName = typeof k.name === 'string' ? k.name : null;
            keys.push({ time: Math.max(0, time), name: attName });
          }
          keys.sort((a, b) => a.time - b.time);
          anim.slots.set(slot.index, { attachment: keys });
          anim.duration = Math.max(anim.duration, keys[keys.length - 1].time);
        }
        // 其余 slot 通道（color/rgba/alpha/drawOrder）→ 不实现，计数
        for (const ignored of ['color', 'rgb', 'rgba', 'alpha']) {
          if (channels[ignored]) diag.once(`anim-slot-${ignored}`, `slot ${ignored} 时间轴暂未实现，TODO(M3.x)`);
        }
      }
    }
    if (anim.duration <= 0) {
      diag.warn(`动画 "${name}" 没有有效关键帧（duration=0）→ 播放时停在 setup pose`);
      anim.duration = 0;
    }
    anims.set(name, anim);
  }
  return anims;
}

function channelCount(entry) {
  let n = 0;
  for (const k of Object.keys(entry)) if (entry[k]) n++;
  return n;
}

/**
 * 解析 Spine JSON 骨架（对象或文本）。
 * 返回值是**纯数据模型**，不含 canvas/贴图；渲染状态由适配器实例持有。
 */
export function parseSkeletonJson(source, options = {}) {
  let raw = source;
  if (typeof source === 'string') {
    const text = source.trim();
    if (!text) throw new Error('[spine] 骨架字符串为空');
    if (!text.startsWith('{')) {
      throw new Error('[spine] 不是 Spine JSON 骨架（二进制 .skel 暂不支持，见 docs/SPINE_RUNTIME.md）');
    }
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new Error(`[spine] 骨架 JSON 解析失败: ${err && err.message ? err.message : err}`);
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('[spine] 骨架数据必须是 JSON 对象');
  }

  const diag = new Diag();
  const { bones, byName: boneByName, order } = normalizeBones(raw, diag);
  const { slots, byName: slotByName } = normalizeSlots(raw, boneByName, diag);
  const skins = normalizeSkins(raw, diag);
  const animations = normalizeAnimations(raw, boneByName, slotByName, diag);

  const skelInfo = raw.skeleton && typeof raw.skeleton === 'object' ? raw.skeleton : {};
  const version = typeof skelInfo.spine === 'string' ? skelInfo.spine : null;
  if (!version) diag.warn('骨架没有 skeleton.spine 版本号（3.x 之前的老文件？）→ 按 3.8/4.x 字段兼容模式解析');

  // 世界变换：setup pose 下先算一遍（计算 bounds 与默认绘制都要用）
  for (const bone of bones) {
    bone.pose = { ...bone.setup };
    bone.world = IDENTITY.slice();
  }
  computeWorld(bones, order);

  const model = {
    version,
    hash: typeof skelInfo.hash === 'string' ? skelInfo.hash : null,
    images: typeof skelInfo.images === 'string' ? skelInfo.images : null,
    skeletonBounds: null,
    bones,
    boneByName,
    boneByNorm: buildNormMap(bones),
    order,
    slots,
    slotByName,
    slotByNorm: buildNormMap(slots),
    skins,
    skinNames: [...skins.keys()],
    animations,
    animationNames: [...animations.keys()],
    regions: new Map(),
    pages: [],
    textures: new Map(),
    bounds: { x0: -100, y0: -100, x1: 100, y1: 100 },
    diag,
    warnings: diag.warnings,
    support: options.support || SPINE_SUPPORT,
  };

  // 骨架自带画布边界（Spine 编辑器导出的 x/y/width/height，y 向上、原点是左下角）
  const bw = num(skelInfo.width, 0);
  const bh = num(skelInfo.height, 0);
  if (bw > 0 && bh > 0) {
    const bx = num(skelInfo.x, 0);
    const by = num(skelInfo.y, 0);
    model.skeletonBounds = { x0: bx, y0: by, x1: bx + bw, y1: by + bh };
  } else {
    diag.warn('骨架没有 skeleton.width/height → 按 region 附件的 setup 包围盒自适应取景');
  }

  attachAtlas(model, options.atlas || null, diag);
  model.bounds = computeBounds(model, diag);
  return model;
}

function buildNormMap(list) {
  const map = new Map();
  for (const item of list) {
    const key = normName(item.name);
    if (!map.has(key)) map.set(key, item);
  }
  return map;
}

/** 把 atlas 解析结果挂到模型上（也可以在 load 里稍后挂） */
function attachAtlas(model, atlas, diag) {
  let parsed = atlas;
  if (typeof parsed === 'string') parsed = parseAtlas(parsed);
  if (!parsed) return model;
  if (!parsed.regions || !(parsed.regions instanceof Map)) {
    diag.warn('atlas 结构不合法（缺少 regions Map）→ 贴图区域不可用，走占位绘制');
    return model;
  }
  model.regions = parsed.regions;
  model.pages = parsed.pages || [];
  if (Array.isArray(parsed.warnings)) {
    for (const w of parsed.warnings) diag.warn(`atlas: ${w}`);
  }
  return model;
}

/** 每根骨骼 pose → world（父先子后），并对非有限矩阵做兜底 */
function computeWorld(bones, order) {
  for (let k = 0; k < order.length; k++) {
    const bone = bones[order[k]];
    const pose = bone.pose;
    const parent = bone.parentIndex >= 0 ? bones[bone.parentIndex] : null;
    const local = matTRS(pose.x, pose.y, pose.rotation, pose.scaleX, pose.scaleY);
    bone.world = parent ? matMul(parent.world, local) : local;
    if (!isFiniteMatrix(bone.world)) {
      const setup = bone.setup;
      bone.world = parent
        ? matMul(parent.world, matTRS(setup.x, setup.y, setup.rotation, setup.scaleX, setup.scaleY))
        : matTRS(setup.x, setup.y, setup.rotation, setup.scaleX, setup.scaleY);
      if (!isFiniteMatrix(bone.world)) bone.world = IDENTITY.slice();
    }
  }
}

/** 附件在 setup pose 下的四边形（局部空间，y 向上，考虑 atlas 裁剪） */
function regionQuad(att, region) {
  const w = att.width;
  const h = att.height;
  const sx = region && region.origW > 0 ? w / region.origW : 1;
  const sy = region && region.origH > 0 ? h / region.origH : 1;
  const left = -w / 2 + (region ? region.offX * sx : 0);
  const bottom = -h / 2 + (region ? region.offY * sy : 0);
  return {
    left,
    bottom,
    width: region ? region.w * sx : w,
    height: region ? region.h * sy : h,
  };
}

/**
 * 取景包围盒：优先用 skeleton.width/height，否则按所有 region 附件在 setup pose 下求包围盒。
 * 都拿不到就给一个安全默认值（不抛错，画面仍可看）。
 */
function computeBounds(model, diag) {
  if (model.skeletonBounds) return model.skeletonBounds;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  const skin = model.skins.get('default') || model.skins.values().next().value || null;
  if (skin) {
    for (const slot of model.slots) {
      const attachments = skin.get(slot.name);
      if (!attachments) continue;
      const att = attachments.get(slot.setupAttachment || '');
      if (!att || !att.supported) continue;
      const bone = slot.boneIndex >= 0 ? model.bones[slot.boneIndex] : null;
      if (!bone) continue;
      const m = matMul(bone.world, matTRS(att.x, att.y, att.rotation, att.scaleX, att.scaleY));
      const q = regionQuad(att, model.regions.get(att.path));
      for (const [lx, ly] of [
        [q.left, q.bottom],
        [q.left + q.width, q.bottom],
        [q.left, q.bottom + q.height],
        [q.left + q.width, q.bottom + q.height],
      ]) {
        const x = m[0] * lx + m[2] * ly + m[4];
        const y = m[1] * lx + m[3] * ly + m[5];
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
      }
    }
  }
  if (!Number.isFinite(x0) || !Number.isFinite(x1) || x1 - x0 < 1 || y1 - y0 < 1) {
    diag.warn('无法从 region 附件推断画布范围 → 使用默认取景 [-100,100]²');
    return { x0: -100, y0: -100, x1: 100, y1: 100 };
  }
  const padX = (x1 - x0) * 0.05;
  const padY = (y1 - y0) * 0.05;
  return { x0: x0 - padX, y0: y0 - padY, x1: x1 + padX, y1: y1 + padY };
}

// ─────────────────────────────── 时间轴采样 ───────────────────────────────

/**
 * 在关键帧序列上采样（数组形式返回，长度 = 通道数）。
 *
 * 语义（与 Spine 官方 JSON 一致）：
 *   - 关键帧值就是**绝对**局部值（rotate=绝对角度，translate=绝对局部位移，scale=绝对缩放）；
 *   - `time` 省略 = 0，值省略 = setup 值（归一化时已补好）；
 *   - `curve: "stepped"` = 保持前一帧值；4 个控制点的 bezier 只对单通道做缓动，
 *     控制点 y 在数值空间，先按线段值域归一化；
 *   - 超出最后一帧 = 停在最后一帧（循环由上层按 duration 回绕）。
 */
export function sampleTimeline(keys, time) {
  const n = keys.length;
  if (!n) return null;
  const out = new Array(keys[0].values.length);
  return sampleTimelineInto(keys, time, out) ? out : null;
}

/**
 * `sampleTimeline` 的**零分配**版本：把结果写进 `out`（长度 >= 首帧通道数）。
 * 适配器每帧 `_resetPose()` 对每根骨骼的 rotate/translate/scale 各采样一次，
 * 之前每次 `sampleTimeline()` 都 new 一个数组（300 骨的模型 = 900 个短命数组/帧）。
 * @returns {boolean} keys 为空或 out 太短时 false
 */
export function sampleTimelineInto(keys, time, out) {
  const n = keys.length;
  if (!n || !out) return false;
  const first = keys[0];
  const len = first.values.length;
  if (out.length < len) return false;
  if (time <= first.time) {
    const values = first.values;
    for (let c = 0; c < len; c++) out[c] = values[c];
    return true;
  }
  let i = 0;
  while (i + 1 < n && time >= keys[i + 1].time) i++;
  const k0 = keys[i];
  if (i + 1 >= n) {
    const values = k0.values;
    for (let c = 0; c < len; c++) out[c] = values[c];
    return true;
  }
  const k1 = keys[i + 1];
  const span = k1.time - k0.time;
  if (!(span > 0)) {
    const values = k1.values;
    for (let c = 0; c < len; c++) out[c] = values[c];
    return true;
  }
  const rawT = clamp((time - k0.time) / span, 0, 1);
  const curve = k0.curve;
  const stepped = curve === 'stepped';
  const smooth = !stepped && Array.isArray(curve) && curve.length === 4;
  for (let c = 0; c < len; c++) {
    const v0 = k0.values[c];
    const v1 = k1.values[c];
    let t = rawT;
    if (stepped) {
      t = 0;
    } else if (smooth) {
      const valueSpan = v1 - v0;
      const cy1 = valueSpan !== 0 ? (curve[1] - v0) / valueSpan : 0;
      const cy2 = valueSpan !== 0 ? (curve[3] - v0) / valueSpan : 1;
      t = cubicBezierEase(curve[0], cy1, curve[2], cy2, rawT);
    }
    out[c] = lerp(v0, v1, t);
  }
  return true;
}

/** 附件切换时间轴：离散取值（取最后一个 time <= t 的 key） */
function sampleAttachment(keys, time) {
  const n = keys.length;
  if (!n) return null;
  if (time < keys[0].time) return null; // 首帧之前 = setup 附件
  let i = 0;
  while (i + 1 < n && time >= keys[i + 1].time) i++;
  return keys[i].name;
}

// ─────────────────────────────── 适配器 ───────────────────────────────

export class SpineAdapter extends RendererAdapter {
  /**
   * @param {{
   *   paramMap?: object,        // 覆盖 DEFAULT_BINDINGS（卡片也可以在 bundle.params 里声明）
   *   fitMargin?: number,       // 取景留白系数，默认 0.96
   *   placeholder?: boolean,    // 缺贴图时画占位色块（默认 true）
   *   background?: string|null, // 背景色；默认透明（由页面决定底色）
   *   skin?: string,            // 默认皮肤名
   *   animation?: string,       // 默认动画名
   *   loop?: boolean,           // 默认循环
   *   speed?: number,           // 播放倍速
   * }} [options]
   */
  constructor(options = {}) {
    super();
    this.options = options || {};
    this.paramMap = mergeBindings(DEFAULT_BINDINGS, this.options.paramMap);

    this.canvas = null;
    this.ctx = null;
    this.width = 0;
    this.height = 0;
    this.dpr = 1;

    this.model = null;
    this.loaded = false;
    this.disposed = false;
    this.error = null;

    this.skinName = this.options.skin || 'default';
    this.animationName = this.options.animation || null;
    this.animation = null;
    this.animTime = 0;
    this.loop = this.options.loop !== false;
    this.speed = num(this.options.speed, 1) || 1;
    this.animationFinished = false;

    /** 参数驱动绑定（load 时按 paramMap 解析一次） */
    this.bindings = [];
    /** 每帧被驱动的目标摘要（getInfo/测试用；不进总线） */
    this.driven = Object.create(null);
    this.missing = { params: [], textures: 0 };

    /** 每帧的 slot 覆盖（闭眼换图 / 附件缩放） */
    this._slotScale = new Float32Array(0);
    this._attachNames = [];
    /** 时间轴采样复用缓冲（rotate 1 / translate 2 / scale 2；热路径零分配） */
    this._sampleTmp = new Float64Array(2);

    this._view = IDENTITY.slice();
    this._fit = { scale: 1, ox: 0, oy: 0 };
    this._boneByNameExact = new Map();

    this.stats = {
      frames: 0,
      framesRendered: 0,
      framesSubmitted: 0,
      drawnSlots: 0,
      missingTextures: 0,
      unsupportedAttachments: 0,
      placeholders: 0,
    };
    this.lastParams = Object.create(null);

    // ── GPU 直连（submitMesh）──
    // 每个 (slot, 附件名) 一个四边形；附件切换/换皮时按变体区分，id 稳定。
    this._bridge = new AdapterBridge('SpineAdapter');
    this._gpuVariants = new Map();
    this._gpuNextId = 0;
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
      slotIndex: -1,
      slotName: null,
      attachment: null,
      page: null,
      drawOrder: 0,
    };
    this._frameInfo = {
      name: 'spine',
      width: 0,
      height: 0,
      dpr: 1,
      scale: 1,
      offsetX: 0,
      offsetY: 0,
      yDown: false,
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
      skippedUnsupported: 0,
      blendFallbacks: 0,
      rejected: 0,
    };
    this._attWorld = [1, 0, 0, 1, 0, 0];
    this._trsMatrix = [1, 0, 0, 1, 0, 0];
    this._deviceMatrix = [1, 0, 0, 1, 0, 0];
    this._ndcMatrix = new Float64Array(6);
    this._textureIndexByImage = new Map();
    this._clearColorSource = null;
    this._clearColor = null;
  }

  get name() {
    return 'spine';
  }

  // ───────────────────────── 生命周期 ─────────────────────────

  /** @param {{canvas:any,width:number,height:number,dpr:number}} ctx */
  async init(ctx) {
    if (this.disposed) throw new Error('SpineAdapter.init: 实例已 dispose');
    const info = ctx || {};
    this.canvas = info.canvas || null;
    this.dpr = num(info.dpr, 1) > 0 ? num(info.dpr, 1) : 1;
    this.width = num(info.width, 0) > 0 ? num(info.width, 0) : 0;
    this.height = num(info.height, 0) > 0 ? num(info.height, 0) : 0;

    this.ctx = null;
    if (this.canvas && typeof this.canvas.getContext === 'function') {
      try {
        const got = this.canvas.getContext('2d');
        // mock canvas / 无 2d 上下文时允许降级为「纯逻辑播放」（契约要求无 DOM 也能跑）
        if (got && typeof got === 'object') this.ctx = got;
      } catch (_) {
        this.ctx = null;
      }
    }
    if (!this.width || !this.height) {
      const cw = this.canvas && num(this.canvas.width, 0);
      const ch = this.canvas && num(this.canvas.height, 0);
      this.width = this.width || (cw > 0 ? cw / this.dpr : 0);
      this.height = this.height || (ch > 0 ? ch / this.dpr : 0);
    }
    this._computeFit();
    return this;
  }

  async resize(width, height, dpr) {
    if (this.disposed) return;
    const nextDpr = num(dpr, 0) > 0 ? num(dpr, 0) : this.dpr;
    this.dpr = nextDpr;
    this.width = num(width, 0) > 0 ? num(width, 0) : this.width;
    this.height = num(height, 0) > 0 ? num(height, 0) : this.height;
    if (this.canvas && typeof this.canvas === 'object') {
      try {
        this.canvas.width = Math.max(1, Math.round(this.width * this.dpr));
        this.canvas.height = Math.max(1, Math.round(this.height * this.dpr));
      } catch (_) {
        /* mock canvas 只读尺寸时忽略 */
      }
    }
    this._computeFit();
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.loaded = false;
    this.model = null;
    this.ctx = null;
    this.canvas = null;
    this.bindings = [];
    this._attachNames = [];
    this.driven = Object.create(null);
    this._resetGpuState();
  }

  /** 换模型/换皮时丢掉 GPU 几何与贴图缓存（id 前缀按 bridge 实例，重建后不会撞旧记录） */
  _resetGpuState() {
    this._gpuVariants.clear();
    this._gpuNextId = 0;
    this._textureIndexByImage.clear();
    this._bridge.reset();
  }

  // ───────────────────────── 加载 ─────────────────────────

  /**
   * 加载资源。**适配器不自己 fetch**（与 inochi.js 一致：由调用方读好再传入，
   * 避免把 fetch/路径语义绑死在后端里）。
   *
   * @param {{
   *   skeleton: object|string,          // Spine JSON（对象或文本）
   *   atlas?: string|{pages:any[],regions:Map}, // .atlas 文本或已解析结果
   *   textures?: object|Map,            // { 页名: 图片对象 }（无头环境可传 {width,height}）
   *   skin?: string, animation?: string, loop?: boolean, loop?, time?: number,
   *   params?: object,                  // 卡片声明的参数绑定（覆盖默认）
   *   speed?: number,
   * }} bundle
   */
  async load(bundle) {
    if (this.disposed) throw new Error('SpineAdapter.load: 实例已 dispose');
    if (bundle == null) throw new Error('[spine] load(bundle) 需要 { skeleton, atlas?, textures? }');
    if (typeof bundle !== 'object') throw new Error('[spine] load(bundle) 参数必须是对象');

    const skeletonSrc = bundle.skeleton !== undefined ? bundle.skeleton : bundle.json;
    if (skeletonSrc == null) throw new Error('[spine] bundle 缺少 skeleton（Spine JSON 对象或字符串）');
    const atlasSrc = bundle.atlas !== undefined ? bundle.atlas : bundle.atlasText;

    this.error = null;
    this._resetGpuState();
    const model = parseSkeletonJson(skeletonSrc, { atlas: atlasSrc });

    // 贴图：缺页不抛错，渲染时走占位色块（内容责任归用户，缺文件不能白屏）
    const textures = normalizeTextures(bundle.textures, model, model.diag);
    model.textures = textures;

    this.model = model;
    this._boneByNameExact = model.boneByName;

    // 皮肤：优先 bundle.skin，其次 default，再次第一个可用
    this.skinName = typeof bundle.skin === 'string' && model.skins.has(bundle.skin)
      ? bundle.skin
      : (model.skins.has(this.skinName) ? this.skinName : model.skinNames[0] || 'default');
    if (!model.skins.has(this.skinName)) {
      model.diag.warn(`骨架里没有皮肤 "${this.skinName}" → 所有 slot 都不会有附件`);
    }
    this.missing.textures = countMissingTextures(model, this.skinName);

    // 参数绑定：默认 ← 构造参数 ← 卡片声明
    this.paramMap = mergeBindings(DEFAULT_BINDINGS, this.options.paramMap, bundle.params);
    this.bindings = resolveBindings(this.paramMap, model);
    this.missing.params = this.bindings.filter((b) => !b.target).map((b) => b.busKey);

    // 动画
    this.loop = bundle.loop === undefined ? this.options.loop !== false : bundle.loop !== false;
    this.speed = num(bundle.speed, this.speed) || this.speed;
    const wanted = typeof bundle.animation === 'string' ? bundle.animation : this.animationName;
    const first = model.animationNames[0] || null;
    this.animationName = wanted && model.animations.has(wanted)
      ? wanted
      : (this.options.animation && model.animations.has(this.options.animation) ? this.options.animation : first);
    if (wanted && !model.animations.has(wanted)) {
      model.diag.warn(`请求的动画 "${wanted}" 不存在 → 回退 "${this.animationName || '(无)'}"`);
    }
    this.animation = this.animationName ? model.animations.get(this.animationName) : null;
    this.animTime = num(bundle.time, 0) % (this.animation && this.animation.duration > 0 ? this.animation.duration : 1);
    this.animationFinished = false;

    const slotCount = model.slots.length;
    this._slotScale = new Float32Array(slotCount * 2).fill(1);
    this._attachNames = new Array(slotCount).fill(null);

    this._resetPose(0);
    this.loaded = true;
    this._computeFit();
    return this;
  }

  // ───────────────────────── 每帧 ─────────────────────────

  /**
   * @param {number} dtMs 毫秒（引擎已钳制）
   * @param {object} params 参数总线只读快照
   */
  update(dtMs, params) {
    if (this.disposed || !this.model) return;
    const dt = clamp(num(dtMs, 0), 0, 100) / 1000;
    this.stats.frames++;

    this._advance(dt);
    this._resetPose(this.animTime);
    this._applySlotTimelines(this.animTime);
    const p = params || {};
    this._applyBindings(p);
    computeWorld(this.model.bones, this.model.order);

    for (const key of Object.keys(p)) this.lastParams[key] = p[key];
  }

  /** 推进动画时钟（循环回绕 / 非循环夹到末尾） */
  _advance(dt) {
    const anim = this.animation;
    if (!anim) return;
    this.animTime += dt * this.speed;
    if (anim.duration > 0) {
      if (this.loop) {
        this.animTime = ((this.animTime % anim.duration) + anim.duration) % anim.duration;
        this.animationFinished = false;
      } else if (this.animTime >= anim.duration) {
        this.animTime = anim.duration;
        this.animationFinished = true;
      }
    } else {
      this.animTime = 0;
    }
  }

  /** pose ← setup + 当前动画（每帧重建，避免上一帧状态残留） */
  _resetPose(time) {
    const model = this.model;
    if (!model) return;
    const anim = this.animation;
    const tmp = this._sampleTmp;
    for (const bone of model.bones) {
      const setup = bone.setup;
      const pose = bone.pose;
      pose.x = setup.x;
      pose.y = setup.y;
      pose.rotation = setup.rotation;
      pose.scaleX = setup.scaleX;
      pose.scaleY = setup.scaleY;
      if (!anim) continue;
      const entry = anim.bones.get(bone.index);
      if (!entry) continue;
      if (entry.rotate) {
        if (sampleTimelineInto(entry.rotate, time, tmp)) {
          pose.rotation = num(tmp[0], setup.rotation);
        } else {
          const v = sampleTimeline(entry.rotate, time);
          if (v) pose.rotation = num(v[0], setup.rotation);
        }
      }
      if (entry.translate) {
        if (sampleTimelineInto(entry.translate, time, tmp)) {
          pose.x = num(tmp[0], setup.x);
          pose.y = num(tmp[1], setup.y);
        } else {
          const v = sampleTimeline(entry.translate, time);
          if (v) {
            pose.x = num(v[0], setup.x);
            pose.y = num(v[1], setup.y);
          }
        }
      }
      if (entry.scale) {
        if (sampleTimelineInto(entry.scale, time, tmp)) {
          pose.scaleX = num(tmp[0], setup.scaleX);
          pose.scaleY = num(tmp[1], setup.scaleY);
        } else {
          const v = sampleTimeline(entry.scale, time);
          if (v) {
            pose.scaleX = num(v[0], setup.scaleX);
            pose.scaleY = num(v[1], setup.scaleY);
          }
        }
      }
      // shear / deform：不支持（见 SPINE_SUPPORT.skipped）
      if (entry.shear) model.diag.once('shear-applied', 'shear 时间轴暂未参与变换，TODO(M3.x)');
    }
  }

  /** slot 的附件切换时间轴 → this._attachNames */
  _applySlotTimelines(time) {
    const model = this.model;
    if (!model) return;
    const anim = this.animation;
    for (const slot of model.slots) {
      let name = slot.setupAttachment;
      const entry = anim && anim.slots.get(slot.index);
      if (entry && entry.attachment) {
        const sampled = sampleAttachment(entry.attachment, time);
        if (sampled !== null) name = sampled;
      }
      this._attachNames[slot.index] = name || null;
    }
  }

  // ───────────────────────── 参数驱动 ─────────────────────────

  /**
   * 总线参数 → 骨骼/附件。只在这里读 params，绝不写回总线。
   * 目标没解析到（名字对不上卡片里的骨骼）时静默跳过 + 记 missing，不抛错。
   */
  _applyBindings(params) {
    const model = this.model;
    const slots = model.slots;
    const scale = this._slotScale;
    scale.fill(1);
    for (const key of Object.keys(this.driven)) delete this.driven[key];

    for (const binding of this.bindings) {
      const raw = params[binding.busKey];
      const t = busValue01(binding.busKey, raw);
      if (t === null) continue;
      const target = binding.target;
      if (!target) continue;

      const from = num(binding.from, 0);
      const to = num(binding.to, 0);
      const value = lerp(from, to, t);

      if (binding.kind === 'bone') {
        const bone = model.bones[target.index];
        if (!bone) continue;
        const field = POSE_FIELD[binding.property] || 'rotation';
        if (binding.mode === 'multiply') {
          const prev = bone.pose[field];
          const next = num(prev * value, num(prev, 1));
          bone.pose[field] = Number.isFinite(next) ? next : num(prev, 1);
        } else {
          const prev = num(bone.pose[field], 0);
          bone.pose[field] = num(prev + value, prev);
        }
      } else if (binding.kind === 'slot') {
        for (const slotIndex of target.slotIndices) {
          const slot = slots[slotIndex];
          if (!slot) continue;
          // 附件切换优先：当前附件名 + closedSuffix 存在时才切图，否则退化为缩放
          const base = this._attachNames[slotIndex] || slot.setupAttachment;
          const alreadyClosed = !!(base && binding.closedSuffix && base.endsWith(binding.closedSuffix));
          if (binding.closedSuffix && !alreadyClosed && t < binding.threshold && base) {
            const closed = `${base}${binding.closedSuffix}`;
            if (hasAttachment(model, this.skinName, slot.name, closed)) {
              this._attachNames[slotIndex] = closed;
              continue;
            }
          }
          // 时间轴已经切到闭眼图、当前也不需要缩放时，不要重复叠加
          if (alreadyClosed && t < binding.threshold) continue;
          if (binding.property === 'scaleY' || binding.property === 'scaleX') {
            const idx = slotIndex * 2 + (binding.property === 'scaleY' ? 1 : 0);
            const prev = num(scale[idx], 1);
            scale[idx] = num(prev * value, prev);
          }
        }
      }

      this.driven[binding.busKey] = {
        t,
        value,
        kind: binding.kind,
        property: binding.property,
        name: target.name,
      };
    }
  }

  // ───────────────────────── 渲染 ─────────────────────────

  render() {
    const ctx = this.ctx;
    const model = this.model;
    if (!ctx || !model || !this.loaded || this.disposed) return;
    if (!this.width || !this.height) return;
    if (typeof ctx.setTransform !== 'function' || typeof ctx.clearRect !== 'function') return;

    const dpr = this.dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1;
    if (typeof ctx.globalCompositeOperation === 'string') ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, this.width, this.height);
    if (typeof this.options.background === 'string') {
      ctx.fillStyle = this.options.background;
      ctx.fillRect(0, 0, this.width, this.height);
    }

    const view = this._view;
    const placeholder = this.options.placeholder !== false;
    let drawn = 0;

    for (const slot of model.slots) {
      const attName = this._attachNames[slot.index] || slot.setupAttachment;
      if (!attName) continue;
      const att = getAttachment(model, this.skinName, slot.name, attName);
      if (!att) continue;
      if (!att.supported) {
        this.stats.unsupportedAttachments++;
        continue;
      }
      const bone = slot.boneIndex >= 0 ? model.bones[slot.boneIndex] : null;
      const boneWorld = bone ? bone.world : IDENTITY;

      const scaleX = att.scaleX * num(this._slotScale[slot.index * 2], 1);
      const scaleY = att.scaleY * num(this._slotScale[slot.index * 2 + 1], 1);
      const attWorld = matMul(
        matMul(boneWorld, matTRS(att.x, att.y, att.rotation, scaleX, scaleY)),
        FLIP_Y, // 进入「图片 y 向下」的绘制帧
      );
      const m = matMul(view, attWorld);
      if (!isFiniteMatrix(m)) continue;

      const alpha = clamp(slot.color.a * (att.color ? att.color.a : 1), 0, 1);
      if (alpha <= 0) continue;
      ctx.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
      ctx.globalAlpha = alpha;
      const op = lookupFrozen(BLEND_MAP, spineBlendKey(slot.blend), 'source-over');
      if (typeof ctx.globalCompositeOperation === 'string') ctx.globalCompositeOperation = op;

      const region = model.regions.get(att.path) || model.regions.get(att.name) || null;
      const image = region && region.page ? model.textures.get(region.page) : null;
      if (region && image && typeof ctx.drawImage === 'function') {
        this._drawRegion(ctx, att, region, image);
      } else if (placeholder) {
        this._drawPlaceholder(ctx, slot, att, region);
        this.stats.placeholders++;
      } else {
        this.stats.missingTextures++;
        this.missing.textures = Math.max(this.missing.textures, countMissingTextures(model, this.skinName));
        continue;
      }
      drawn++;
    }

    ctx.globalAlpha = 1;
    if (typeof ctx.globalCompositeOperation === 'string') ctx.globalCompositeOperation = 'source-over';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.stats.drawnSlots = drawn;
    this.stats.framesRendered++;
  }

  /**
   * 把本帧的 region 附件按 slot 顺序提交给外部渲染器（双模式，识别规则同 live2d.js）。
   *
   * ── A. WebGL 直连 ───────────────────────────────────────────────────────
   * ```js
   * const renderer = createRenderer({ canvas, prefer: 'webgl2' });
   * adapter.update(dt, params);
   * if (renderer) adapter.submitMesh(renderer); else adapter.render(); // 每帧二选一
   * ```
   *   - 每个 region 附件 → 1 个四边形（2 三角形）；`positions` 是 **NDC**；
   *   - 骨骼/附件变换沿用与 Canvas2D 完全相同的矩阵链
   *     （`view ∘ boneWorld ∘ TRS ∘ FLIP_Y`），只是最后再除以 dpr 换成 NDC；
   *   - atlas 裁剪（orig/offset）与 `rotate:true` 的「绕中心转回」都按现有实现复刻；
   *   - **暂不支持 mesh / skinnedmesh / boundingbox 附件**：跳过并计入
   *     `stats.unsupportedAttachments`（与 Canvas2D 现状一致）；
   *   - 缺贴图（页没有图）在 Canvas2D 画占位色块，GPU 没有纯色块通道 → 跳过 + 计数。
   *
   * ── B. 通用 sink ────────────────────────────────────────────────────────
   * `positions` 是**世界坐标（模型单位、y 向上）**；帧信息里
   * `scale/offsetX/offsetY` 即 `screenX = offsetX + x*scale, screenY = offsetY - y*scale`。
   *
   * @param {object|Function} sink 渲染器对象（带 submitMesh）或单个函数
   * @returns {object} 本帧提交统计（`this._submitStats`，复用对象）
   */
  submitMesh(sink) {
    const bridge = this._bridge;
    const mode = bridge.resolve(sink);
    const out = this._submitStats;
    const model = this.model;
    if (!model || !this.loaded || this.disposed) return out;
    if (!this.width || !this.height) return out;
    const direct = mode === SINK_MODE.DIRECT;
    const stats = this.stats;

    const background = typeof this.options.background === 'string' && this.options.background
      ? this.options.background
      : null;
    if (this._clearColorSource !== background) {
      this._clearColorSource = background;
      this._clearColor = parseCssColor(background);
    }

    const info = this._frameInfo;
    info.width = this.width;
    info.height = this.height;
    info.dpr = this.dpr;
    info.scale = this._fit.scale;
    info.offsetX = this._fit.ox;
    info.offsetY = this._fit.oy;
    info.background = background;
    info.frames = this.stats.frames;
    info.drawables = model.slots.length;
    bridge.begin(info, direct ? this._clearColor : null);

    const view = this._view;
    const cmd = this._meshCmd;
    const trs = this._trsMatrix;
    const attWorld = this._attWorld;
    let submitted = 0;

    for (let s = 0; s < model.slots.length; s++) {
      const slot = model.slots[s];
      const attName = this._attachNames[slot.index] || slot.setupAttachment;
      if (!attName) continue;
      const att = getAttachment(model, this.skinName, slot.name, attName);
      if (!att) continue;
      if (!att.supported) {
        // mesh / skinnedmesh 等附件：几何需要逐顶点蒙皮/形变，当前实现不画（与 Canvas2D 一致）
        stats.unsupportedAttachments++;
        bridge.frame.skippedUnsupported++;
        continue;
      }
      const alpha = clamp(slot.color.a * (att.color ? att.color.a : 1), 0, 1);
      if (alpha <= 0) continue;

      const region = model.regions.get(att.path) || model.regions.get(att.name) || null;
      const image = region && region.page ? model.textures.get(region.page) : null;
      if (!region || !image) {
        stats.missingTextures++;
        bridge.frame.skippedNoTexture++;
        continue;
      }
      const size = imageSizeOf(image);
      if (!(size.width > 0) || !(size.height > 0)) {
        bridge.frame.skippedUnloaded++;
        continue;
      }

      const bone = slot.boneIndex >= 0 ? model.bones[slot.boneIndex] : null;
      const boneWorld = bone ? bone.world : IDENTITY;
      const scaleX = att.scaleX * num(this._slotScale[slot.index * 2], 1);
      const scaleY = att.scaleY * num(this._slotScale[slot.index * 2 + 1], 1);
      matTRSInto(att.x, att.y, att.rotation, scaleX, scaleY, trs);
      matMulInto(boneWorld, trs, attWorld);
      matMulInto(attWorld, FLIP_Y, attWorld);
      if (!isFiniteMatrix(attWorld)) {
        bridge.frame.skippedUnsupported++;
        continue;
      }

      const g = this._gpuVariant(slot, attName, att, region, image, size);
      if (!g) {
        bridge.frame.skippedUnsupported++;
        continue;
      }

      if (direct) {
        const device = matMulInto(view, attWorld, this._deviceMatrix);
        const ndc = deviceMatrixToNdc(device, this.width, this.height, this.dpr, this._ndcMatrix);
        if (!ndc) {
          bridge.frame.skippedUnsupported++;
          continue;
        }
        transformPoints2D(g.local, ndc, g.positions);
      } else {
        transformPoints2D(g.local, attWorld, g.positions);
      }

      const texture = bridge.texture(mode, image, { filter: 'linear' });
      if (!texture) {
        bridge.frame.skippedNoTexture++;
        continue;
      }

      let blendId = blendIdFromName(slot.blend);
      if (blendId < 0) {
        bridge.frame.blendFallbacks++;
        blendId = BLEND_ID.NORMAL;
      }

      cmd.id = direct ? g.id : undefined;
      cmd.texture = texture;
      cmd.positions = g.positions;
      cmd.uvs = g.uvs;
      cmd.indices = g.indices;
      cmd.vertexCount = 4;
      cmd.indexCount = 6;
      cmd.opacity = alpha;
      cmd.blend = blendId;
      cmd.blendMode = blendId === BLEND_ID.NORMAL
        ? 'normal'
        : blendId === BLEND_ID.ADD ? 'additive' : blendId === BLEND_ID.MULTIPLY ? 'multiply' : 'screen';
      cmd.visible = true;
      cmd.modelUnits = !direct;
      cmd.uvFlipY = true;
      cmd.textureIndex = g.textureIndex;
      cmd.textureWidth = size.width;
      cmd.textureHeight = size.height;
      cmd.slotIndex = slot.index;
      cmd.slotName = slot.name;
      cmd.attachment = attName;
      cmd.page = region.page;
      cmd.drawOrder = slot.index;
      if (bridge.submit(cmd)) submitted++;
    }

    stats.drawnSlots = submitted;
    stats.framesSubmitted++;

    const f = bridge.frame;
    out.framesSubmitted = stats.framesSubmitted;
    out.drawn = f.meshes;
    out.triangles = f.triangles;
    out.textures = f.textures;
    out.skippedUnloaded = f.skippedUnloaded;
    out.skippedNoTexture = f.skippedNoTexture;
    out.skippedUnsupported = f.skippedUnsupported;
    out.blendFallbacks = f.blendFallbacks;
    out.rejected = f.rejected;
    bridge.end(out);
    return out;
  }

  /**
   * 取（必要时创建）某个 (slot, 附件名) 的四边形容器：稳定 id + 局部角点 + UV + 索引。
   * 附件切换（眨眼换图）会得到不同的容器 → 不同 id，渲染器不会把旧 UV 套到新图上。
   * @returns {object|null} null = 数据不可用（调用方计数跳过）
   */
  _gpuVariant(slot, attName, att, region, image, size) {
    let byName = this._gpuVariants.get(slot.index);
    if (!byName) {
      byName = new Map();
      this._gpuVariants.set(slot.index, byName);
    }
    const cached = byName.get(attName);
    if (cached && cached.imageW === size.width && cached.imageH === size.height) return cached;

    const quad = regionQuad(att, region);
    const local = new Float32Array(8);
    let u0;
    let u1;
    let vTop;
    let vBottom;
    if (region.rotate) {
      // 与 _drawRegion 的 rotate 分支同一套：绕自身中心转 -90°，打包宽高互换
      const dy = -(quad.bottom + quad.height);
      const cx = quad.left + quad.width / 2;
      const cy = dy + quad.height / 2;
      const pw = region.h;
      const ph = region.w;
      if (!(pw > 0) || !(ph > 0)) return null;
      const k = att.width > 0 ? quad.width / att.width : 1;
      const w = pw * k;
      const h = ph * k;
      const x0 = (-pw / 2) * k;
      const y0 = (-ph / 2) * k;
      // R(-90°)：(u,v) → (v + cx, -u + cy)
      const corners = [x0, y0, x0 + w, y0, x0 + w, y0 + h, x0, y0 + h];
      for (let i = 0; i < 4; i++) {
        const u = corners[i * 2];
        const v = corners[i * 2 + 1];
        local[i * 2] = v + cx;
        local[i * 2 + 1] = -u + cy;
      }
      u0 = region.x / size.width;
      u1 = (region.x + pw) / size.width;
      vTop = 1 - region.y / size.height;
      vBottom = 1 - (region.y + ph) / size.height;
    } else {
      const dy = -(quad.bottom + quad.height);
      local[0] = quad.left; local[1] = dy;
      local[2] = quad.left + quad.width; local[3] = dy;
      local[4] = quad.left + quad.width; local[5] = dy + quad.height;
      local[6] = quad.left; local[7] = dy + quad.height;
      u0 = region.x / size.width;
      u1 = (region.x + region.w) / size.width;
      vTop = 1 - region.y / size.height;
      vBottom = 1 - (region.y + region.h) / size.height;
    }

    const uvs = new Float32Array(8);
    uvs[0] = u0; uvs[1] = vTop;
    uvs[2] = u1; uvs[3] = vTop;
    uvs[4] = u1; uvs[5] = vBottom;
    uvs[6] = u0; uvs[7] = vBottom;

    let textureIndex = this._textureIndexByImage.get(image);
    if (textureIndex === undefined) {
      textureIndex = this._textureIndexByImage.size;
      this._textureIndexByImage.set(image, textureIndex);
    }
    const variant = {
      id: this._bridge.id * 100000 + this._gpuNextId++,
      local,
      positions: new Float32Array(8),
      uvs,
      indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
      textureIndex,
      imageW: size.width,
      imageH: size.height,
    };
    byName.set(attName, variant);
    return variant;
  }

  /** 画一个 region 附件（atlas 裁剪 offset/orig/rotate 都在这里落地） */
  _drawRegion(ctx, att, region, image) {
    const quad = regionQuad(att, region);
    // 绘制帧 y 向下：图片顶边在 -(bottom + height)
    const dy = -(quad.bottom + quad.height);
    if (region.rotate) {
      // best-effort：atlas 里旋转过的区域绕自身中心转回来（TODO(M3.x) 精确校验方向/非均匀缩放）
      const cx = quad.left + quad.width / 2;
      const cy = dy + quad.height / 2;
      const pw = region.h; // 打包尺寸（宽高互换）
      const ph = region.w;
      if (!(pw > 0) || !(ph > 0)) return;
      const k = att.width > 0 ? quad.width / att.width : 1;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(-Math.PI / 2);
      ctx.drawImage(image, region.x, region.y, pw, ph, (-pw / 2) * k, (-ph / 2) * k, pw * k, ph * k);
      ctx.restore();
      return;
    }
    ctx.drawImage(image, region.x, region.y, region.w, region.h,
      quad.left, dy, quad.width, quad.height);
  }

  /** 缺贴图时的占位色块：不能白屏，也不能静默失败 */
  _drawPlaceholder(ctx, slot, att, region) {
    const quad = regionQuad(att, region);
    const dy = -(quad.bottom + quad.height);
    if (typeof ctx.fillRect !== 'function') return;
    ctx.fillStyle = placeholderColor(slot.name || att.name);
    if (typeof ctx.fillRect === 'function') ctx.fillRect(quad.left, dy, quad.width, quad.height);
  }

  // ───────────────────────── 取景 / 查询 ─────────────────────────

  /** 世界坐标（y 向上）→ 设备像素的视图矩阵（含 dpr 与 y 翻转） */
  _computeFit() {
    const dpr = this.dpr;
    const model = this.model;
    if (!model || !this.width || !this.height) {
      this._view = [dpr, 0, 0, -dpr, 0, 0];
      this._fit = { scale: 1, ox: 0, oy: 0 };
      return;
    }
    const b = model.bounds;
    const bw = Math.max(1, b.x1 - b.x0);
    const bh = Math.max(1, b.y1 - b.y0);
    const margin = num(this.options.fitMargin, 0.96) > 0 ? num(this.options.fitMargin, 0.96) : 0.96;
    const scale = Math.min(this.width / bw, this.height / bh) * margin;
    const ox = (this.width - bw * scale) / 2 - b.x0 * scale;
    const oy = (this.height - bh * scale) / 2 + b.y1 * scale;
    this._fit = { scale, ox, oy };
    this._view = [scale * dpr, 0, 0, -scale * dpr, ox * dpr, oy * dpr];
  }

  /** 取骨骼世界矩阵副本（测试/调试用；不存在返回 null） */
  boneWorld(name) {
    if (!this.model) return null;
    const bone = this.model.boneByName.get(name) || this.model.boneByNorm.get(normName(name));
    return bone ? bone.world.slice() : null;
  }

  /** 取骨骼当前局部 pose（测试/调试用） */
  bonePose(name) {
    if (!this.model) return null;
    const bone = this.model.boneByName.get(name) || this.model.boneByNorm.get(normName(name));
    if (!bone) return null;
    const pose = bone.pose;
    return { x: pose.x, y: pose.y, rotation: pose.rotation, scaleX: pose.scaleX, scaleY: pose.scaleY };
  }

  /** 取 slot 当前绘制状态（测试/调试用） */
  slotState(name) {
    if (!this.model) return null;
    const slot = this.model.slotByName.get(name);
    if (!slot) return null;
    return {
      name: slot.name,
      attachment: this._attachNames[slot.index] || slot.setupAttachment,
      scaleX: num(this._slotScale[slot.index * 2], 1),
      scaleY: num(this._slotScale[slot.index * 2 + 1], 1),
      alpha: slot.color.a,
      blend: slot.blend,
    };
  }

  /** 切动画（未知名字不抛错，保持原动画） */
  setAnimation(name, { loop, speed } = {}) {
    if (!this.model) return false;
    const anim = this.model.animations.get(name);
    if (!anim) {
      this.model.diag.warn(`setAnimation("${name}")：动画不存在 → 保持 "${this.animationName || '(无)'}"`);
      return false;
    }
    this.animationName = name;
    this.animation = anim;
    this.animTime = 0;
    this.animationFinished = false;
    if (loop !== undefined) this.loop = loop !== false;
    if (speed !== undefined) this.speed = num(speed, this.speed) || this.speed;
    return true;
  }

  /** 定位到动画时间（秒）；超界按动画时长夹取 */
  seek(seconds) {
    const anim = this.animation;
    const t = num(seconds, 0);
    this.animTime = anim && anim.duration > 0 ? clamp(t, 0, anim.duration) : 0;
    this.animationFinished = false;
    return this.animTime;
  }

  getInfo() {
    const model = this.model;
    return {
      name: this.name,
      loaded: this.loaded,
      version: model ? model.version : null,
      bones: model ? model.bones.length : 0,
      slots: model ? model.slots.length : 0,
      skins: model ? model.skinNames.slice() : [],
      skin: this.skinName,
      animations: model ? model.animationNames.slice() : [],
      animation: this.animationName,
      duration: this.animation ? this.animation.duration : 0,
      time: this.animTime,
      loop: this.loop,
      regions: model ? model.regions.size : 0,
      textures: model ? model.textures.size : 0,
      // Spine 播放器：骨骼动画 + 附件切换（网格/物理/形变都没有）
      caps: CAP.TEXTURE_SWAP,
      support: SPINE_SUPPORT,
      missing: {
        params: this.missing.params.slice(),
        textures: model ? countMissingTextures(model, this.skinName) : 0,
      },
      driven: { ...this.driven },
      stats: { ...this.stats },
      warnings: model ? model.warnings.slice(0, 20) : [],
      warningCount: model ? model.diag.total : 0,
      error: this.error,
    };
  }

  /** GPU 直连统计（桥接层 + 提交计数；调试/HUD 用，冷路径） */
  getGpuInfo() {
    return this._bridge.getFrameStats();
  }
}

// ─────────────────────────────── 绑定解析 ───────────────────────────────

/** 默认绑定 ← 覆盖层（构造参数 ← 卡片声明），逐参数浅合并 */
function mergeBindings(...layers) {
  const out = Object.assign({}, DEFAULT_BINDINGS);
  for (const layer of layers) {
    if (!layer || typeof layer !== 'object') continue;
    for (const key of Object.keys(layer)) {
      if (key === 'time' || key === 'speaking' || key === 'mood') continue; // 这些不是骨骼驱动项
      const base = out[key] || {};
      const next = layer[key] && typeof layer[key] === 'object' ? layer[key] : {};
      out[key] = { ...base, ...next };
    }
  }
  return out;
}

/**
 * 把 paramMap 解析成可执行的绑定列表。
 * `target` 为空表示「这张卡片没有对应骨骼/附件」→ 记 missing.params，运行期静默跳过。
 */
function resolveBindings(paramMap, model) {
  const bindings = [];
  for (const busKey of ['mouthOpen', 'eyeBlink', 'lookX', 'lookY']) {
    const cfg = paramMap[busKey];
    if (!cfg) continue;
    const property = PROPERTY_MODE[cfg.property] ? cfg.property : DEFAULT_BINDINGS[busKey].property;
    const mode = PROPERTY_MODE[property] || 'add';
    const binding = {
      busKey,
      kind: 'bone',
      property,
      mode,
      from: num(cfg.from, DEFAULT_BINDINGS[busKey].from),
      to: num(cfg.to, DEFAULT_BINDINGS[busKey].to),
      closedSuffix: typeof cfg.closedSuffix === 'string' ? cfg.closedSuffix : null,
      threshold: num(cfg.threshold, 0.5),
      target: null,
    };

    // 1) 骨骼目标：显式名字 → 名字列表 → 默认名字包含启发式
    const bone = findBone(model, cfg.bone)
      || findBoneInList(model, cfg.names)
      || findBoneByHints(model, cfg.boneNames);
    if (bone) {
      binding.target = { index: bone.index, name: bone.name };
    } else {
      // 2) 附件目标：眼睛这类常做成「换图」而不是缩放
      const slotIndices = findSlots(model, cfg.slots)
        || (cfg.slotNames ? findSlotsByHints(model, cfg.slotNames) : null);
      if (slotIndices && slotIndices.length) {
        binding.kind = 'slot';
        binding.property = property;
        binding.target = { slotIndices, name: slotIndices.map((i) => model.slots[i].name).join(',') };
        // 没有 closedSuffix 时只做缩放，别再往下找
        if (!binding.closedSuffix) binding.closedSuffix = null;
      }
    }
    if (!binding.target && cfg.required !== true) {
      model.diag.warn(`参数 "${busKey}" 找不到对应骨骼/slot（卡片可用 params.${busKey}.bone 指定）→ 该参数不驱动画面`);
    }
    bindings.push(binding);
  }
  return bindings;
}

function findBone(model, name) {
  if (typeof name !== 'string' || !name) return null;
  return model.boneByName.get(name) || model.boneByNorm.get(normName(name)) || null;
}

function findBoneInList(model, names) {
  if (!Array.isArray(names)) return null;
  for (const n of names) {
    const bone = findBone(model, n);
    if (bone) return bone;
  }
  return null;
}

/** 「名字包含」启发式：eye-l / Eye_L / 眼 left 都能命中 'eye' */
function findBoneByHints(model, hints) {
  if (!Array.isArray(hints)) return null;
  for (const hint of hints) {
    const key = normName(hint);
    if (!key) continue;
    for (const bone of model.bones) {
      if (normName(bone.name).includes(key)) return bone;
    }
  }
  return null;
}

function findSlots(model, names) {
  if (!Array.isArray(names)) return null;
  const out = [];
  for (const name of names) {
    const slot = model.slotByName.get(name) || model.slotByNorm.get(normName(name));
    if (slot) out.push(slot.index);
  }
  return out.length ? out : null;
}

function findSlotsByHints(model, hints) {
  const out = [];
  for (const hint of hints) {
    const key = normName(hint);
    if (!key) continue;
    for (const slot of model.slots) {
      if (normName(slot.name).includes(key) && out.indexOf(slot.index) < 0) out.push(slot.index);
    }
    if (out.length) break;
  }
  return out.length ? out : null;
}

/** 取附件：指定皮肤 → default → 任选一个皮肤（先看 slot 名，再看骨骼名） */
function getAttachment(model, skinName, slotName, attName) {
  const skin = model.skins.get(skinName) || model.skins.get('default') || null;
  if (skin) {
    const slotMap = skin.get(slotName);
    if (slotMap && slotMap.has(attName)) return slotMap.get(attName);
    if (slotMap && attName) {
      // 有些导出把附件挂在骨骼名下；这里做一次兜底查找
      for (const [, map] of skin) {
        if (map.has(attName)) return map.get(attName);
      }
    }
  }
  return null;
}

function hasAttachment(model, skinName, slotName, attName) {
  const skin = model.skins.get(skinName) || model.skins.get('default') || null;
  if (!skin) return false;
  const slotMap = skin.get(slotName);
  return !!(slotMap && slotMap.has(attName));
}

/**
 * 总线值 → t∈[0,1]。lookX/lookY 范围 -1..1，其余 0..1。
 * 返回 null 表示「这一帧没有有效值，跳过驱动」（不能把缺失当 0 去写死骨骼）。
 */
function busValue01(busKey, raw) {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  if (busKey === 'lookX' || busKey === 'lookY') return clamp((raw + 1) / 2, 0, 1);
  return clamp(raw, 0, 1);
}

/** 缺贴图统计：有附件的页却没有图 → 计数（占位块不算「缺」） */
function countMissingTextures(model, skinName = 'default') {
  let missing = 0;
  const seen = new Set();
  for (const slot of model.slots) {
    const attName = slot.setupAttachment;
    if (!attName) continue;
    const att = getAttachment(model, skinName, slot.name, attName);
    if (!att || !att.supported) continue;
    const region = model.regions.get(att.path) || model.regions.get(att.name);
    if (!region) {
      missing++;
      continue;
    }
    if (region.page && !model.textures.has(region.page) && !seen.has(region.page)) {
      seen.add(region.page);
      missing++;
    }
  }
  return missing;
}

/** 贴图表归一化：接受 { 页名: 图 } 或 Map；值可以是 Image/ImageBitmap/VideoFrame 或 {width,height} */
function normalizeTextures(source, model, diag) {
  const out = new Map();
  if (!source) {
    const pages = model.pages || [];
    if (pages.length) {
      diag.once('tex-missing', `bundle 没有 textures，但 atlas 声明了 ${pages.length} 个页 → 全部走占位色块`);
    }
    return out;
  }
  const entries = source instanceof Map ? [...source.entries()] : Object.entries(source);
  for (const [page, value] of entries) {
    if (value == null) continue;
    out.set(page, value);
  }
  for (const page of model.pages || []) {
    if (!out.has(page.name)) {
      diag.once(`tex-page:${page.name}`, `atlas 页 "${page.name}" 没有对应贴图 → 该页附件走占位色块`);
    }
  }
  return out;
}

/** 占位色：由名字哈希出稳定色相，避免所有缺图都长一样 */
function placeholderColor(seed) {
  const text = String(seed || 'x');
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) % 360;
  return `hsl(${hash}, 42%, 58%)`;
}

export default SpineAdapter;
