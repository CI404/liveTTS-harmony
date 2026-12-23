/**
 * Inochi2D 适配器（骨架实现 / M2 前置）
 *
 * 依据：`docs/INOCHI_FORMAT.md`（本仓库的格式调研报告，所有字段名都标了出处）。
 * 关键事实（实测源码得出，勿凭印象改）：
 *   1) Inochi Creator 0.8.x 的 `.inx` 与 `.inp` **是同一个 INP1 二进制容器**，
 *      区别只在导出时是否重打图集/裁剪节点（见报告 §1.2/§1.3）。所以本适配器
 *      **按魔数判断**，不按扩展名判断；同时保留纯 JSON payload 入口。
 *   2) INP1 全部**大端**（报告 §2）。JSON payload 为明文 UTF-8。
 *   3) 网格 `verts` 必须 `- origin`（官方 `Mesh.createFromLegacy` 行为，报告 §3.5）。
 *   4) 参数绑定 `param_name` 为 `transform.*` / `zSort` / `deform`；
 *      `t/r` 累加、`s` 累乘、`zSort` 累加、`deform` 顶点偏移压栈累加（报告 §3.3）。
 *   5) 0.8 节点用数字 `uuid`，0.9 用字符串 `guid`（报告 §3.2）→ 两个都认。
 *
 * 硬约束（见 `src/core/adapter.js`）：
 *   - `update(dt, params)` 里的 params 是只读快照，本文件**不写回总线**；
 *   - **构造时不做任何 DOM 访问**（可在 node 里 `import` 而不炸）；
 *   - 加载失败要抛错，让引擎决定降级。
 *
 * 未实现处统一标 `TODO(M2.x)` + 依据章节。
 */

import { RendererAdapter, CAP } from '../core/adapter.js';
import {
  AdapterBridge,
  SINK_MODE,
  BLEND_ID,
  frozenLookup,
  lookupFrozen,
  blendIdFromOp,
  imageSizeOf,
  matrixToNdc,
  transformPoints2D,
} from '../render/adapter-bridge.js';

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** INP1 魔数：`TRNSRTS\0`（报告 §2.1） */
const MAGIC_INP1 = 'TRNSRTS\u0000';
/** INP2 魔数：`TRNSRTS2`（0.9 开发线，报告 §2.5） */
const MAGIC_INP2 = 'TRNSRTS2';
const TEX_SECTION = 'TEX_SECT';
const EXT_SECTION = 'EXT_SECT';

/** 纹理编码：0=PNG 1=TGA 2=BC7（报告 §2.2；0.8 写入器永远写 TGA） */
const TEX_FMT = { PNG: 0, TGA: 1, BC7: 2 };

/** 空纹理槽 `NO_TEXTURE = 0xFFFFFFFF`（报告 §3.5） */
const NO_TEXTURE = 0xffffffff;

/** 单位矩阵（缺 world 时兜底；复用同一个数组，热路径不分配） */
const IDENTITY2D = Object.freeze([1, 0, 0, 1, 0, 0]);

/**
 * 0.8 的混合模式是**字符串**；0.9 变成数字枚举（报告 §10 踩坑表）。
 * Canvas2D 能直接表达的做映射，表达不了的降级为 normal 并计数（报告 §5.2）。
 */
const BLEND_MAP = frozenLookup({
  normal: 'source-over',
  multiply: 'multiply',
  screen: 'screen',
  lighten: 'lighten',
  darken: 'darken',
  difference: 'difference',
  overlay: 'overlay',
  softlight: 'soft-light',
  hardlight: 'hard-light',
  colordodge: 'color-dodge',
  colorburn: 'color-burn',
  add: 'lighter',
  glow: 'lighter',
  lineardodge: 'lighter',
  destinationin: 'destination-in',
  // TODO(M2.4): subtract / inverse / cliptolower / slicefromlower 需要离屏合成，
  // 依据报告 §5.2 的方程表（Clip to Lower 用 DstAlpha 做 Src，Canvas2D 无等价 API）。
});

/**
 * 参数总线 → 模型参数 的默认别名表。
 *
 * Inochi2D **不约束参数命名**（作者自定义，报告 §3.4），所以只能按名字启发式匹配。
 * 用户可通过 `new InochiAdapter({ paramMap: { mouthOpen: { name: 'MouthOpen (2D)', axis: 0 } } })`
 * 精确覆盖。匹配是「小写 + 去空格/下划线」后的相等比较。
 */
const DEFAULT_PARAM_MAP = {
  mouthOpen: {
    names: ['mouthopen', 'mouthopen2d', 'mouth', 'moutha', 'mouth1', '口', '口开', '嘴'],
    axis: 0,
  },
  eyeBlink: {
    names: ['eyeblink', 'eyeblink2d', 'blink', 'eyeclose', 'eyeopen', 'eye', '眨眼'],
    axis: 0,
    // 名字含 blink/close 的参数通常是「1=闭眼」，而总线的 eyeBlink 是「1=睁眼」，
    // 所以默认自动取反。这是启发式，报告 §7 标注为【推测·需实测】。
    autoInvertOn: ['blink', 'close', '闭'],
  },
  // 注意：这里只放"明确专指"的名字。`Eye`/`Look` 这类泛化名不做猜测，
  // 因为 2D 视线参数可能同时叫 Eye，会和眼睑参数抢同一个目标（见报告 §7 第 4 条）。
  lookX: {
    names: ['lookx', 'eyex', 'headx', 'gazex', '视线x', '眼球x'],
    axis: 0,
  },
  lookY: {
    names: ['looky', 'eyey', 'heady', 'gazey', '视线y', '眼球y'],
    axis: 1,
  },
};

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const lerp = (a, b, t) => a + (b - a) * t;
const num = (v, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

/** 参数名归一化：小写 + 去掉空白与下划线（报告 §7 的模糊匹配基础） */
function normName(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/[\s_\-]+/g, '');
}

/** 读 ASCII（用于魔数/段名） */
function readAscii(bytes, offset, length) {
  let s = '';
  for (let i = 0; i < length; i++) s += String.fromCharCode(bytes[offset + i]);
  return s;
}

let _utf8Decoder = null;
/** UTF-8 解码（node 与浏览器都有 TextDecoder；兜底手写，避免无 DOM 环境炸） */
function decodeUtf8(bytes) {
  if (typeof TextDecoder === 'function') {
    if (!_utf8Decoder) _utf8Decoder = new TextDecoder('utf-8');
    return _utf8Decoder.decode(bytes);
  }
  // 极简兜底：只处理 BMP，够 JSON 里的 ASCII + 常见中文
  let out = '';
  for (let i = 0; i < bytes.length; ) {
    const b = bytes[i++];
    if (b < 0x80) out += String.fromCharCode(b);
    else if (b < 0xe0) out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[i++] & 0x3f));
    else out += String.fromCharCode(((b & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f));
  }
  return out;
}

/** 转 Uint8Array（接受 ArrayBuffer / 任意 TypedArray / number[]） */
function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (Array.isArray(input)) return Uint8Array.from(input);
  return null;
}

/** base64 → bytes（纯 JSON 内嵌纹理用；不依赖 atob/Buffer） */
function decodeBase64(str) {
  const table = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const clean = String(str).replace(/[^A-Za-z0-9+/=]/g, '');
  const out = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '=') break;
    const idx = table.indexOf(ch);
    if (idx < 0) continue;
    buffer = (buffer << 6) | idx;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

/** 从 JSON 数值/数组统一成 [x,y]（1D 参数常写成 `[v]` 或裸数字，报告 §10） */
function vec2ish(v, defX = 0, defY = defX) {
  if (typeof v === 'number') return [v, defY];
  if (Array.isArray(v) && v.length) return [num(v[0], defX), num(v.length > 1 ? v[1] : v[0], defY)];
  return [defX, defY];
}

// ---------------------------------------------------------------------------
// INP1 容器解析
// ---------------------------------------------------------------------------

/**
 * 解析 INP1 容器，返回 `{ json, textures, extensions, version }`。
 * 抛出明确错误（绝不静默返回空），依据报告 §2.1 / §2.5。
 *
 * @param {Uint8Array} bytes
 */
export function decodeInp1(bytes) {
  // 先认魔数再查长度：否则一个 INP2 文件会被误报成"文件过短"（报告 §2.5）
  if (!bytes || bytes.length < 8) throw new Error('[inochi] 文件过短，不是有效的 INP');
  const magic = readAscii(bytes, 0, 8);
  if (magic === MAGIC_INP2) {
    // TODO(M3.1): INP2 是 0.9 的小端 tag 流（报告 §2.5）。目前明确报错好过乱解析。
    throw new Error('[inochi] 检测到 INP2（TRNSRTS2，Inochi2D 0.9 开发版），暂不支持；请用 Creator 0.8.x 导出 .inp');
  }
  if (magic !== MAGIC_INP1) {
    throw new Error(`[inochi] 魔数不匹配：期望 "TRNSRTS\\0"，实际 "${magic.replace(/\u0000/g, '\\0')}"`);
  }
  if (bytes.length < 12) throw new Error('[inochi] 文件过短：缺少 JSON 长度字段');

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 8;
  const jsonLength = dv.getUint32(off, false); // 大端
  off += 4;
  if (off + jsonLength > bytes.length) {
    throw new Error(`[inochi] JSON 段越界（声明 ${jsonLength} 字节，剩余 ${bytes.length - off}）`);
  }
  const jsonText = decodeUtf8(bytes.subarray(off, off + jsonLength));
  off += jsonLength;

  let json;
  try {
    json = JSON.parse(jsonText);
  } catch (e) {
    throw new Error(`[inochi] JSON payload 解析失败：${e.message}`);
  }

  const textures = [];
  let extensions = null;

  // TEX_SECT（报告 §2.1）
  if (off + 8 <= bytes.length && readAscii(bytes, off, 8) === TEX_SECTION) {
    off += 8;
    if (off + 4 > bytes.length) throw new Error('[inochi] TEX_SECT 缺少纹理数量');
    const count = dv.getUint32(off, false);
    off += 4;
    for (let i = 0; i < count; i++) {
      if (off + 5 > bytes.length) throw new Error('[inochi] 纹理块头越界');
      const len = dv.getUint32(off, false);
      off += 4;
      const format = bytes[off];
      off += 1;
      if (off + len > bytes.length) throw new Error(`[inochi] 纹理 #${i} 越界（声明 ${len}）`);
      textures.push({ id: i, format, bytes: bytes.subarray(off, off + len) });
      off += len;
    }
  }

  // EXT_SECT（可选，报告 §2.3）
  if (off + 8 <= bytes.length && readAscii(bytes, off, 8) === EXT_SECTION) {
    off += 8;
    if (off + 4 > bytes.length) throw new Error('[inochi] EXT_SECT 缺少条目数');
    const count = dv.getUint32(off, false);
    off += 4;
    extensions = [];
    for (let i = 0; i < count; i++) {
      if (off + 4 > bytes.length) throw new Error('[inochi] EXT 条目名长度越界');
      const nameLen = dv.getUint32(off, false);
      off += 4;
      if (off + nameLen > bytes.length) throw new Error('[inochi] EXT 条目名越界');
      const name = decodeUtf8(bytes.subarray(off, off + nameLen));
      off += nameLen;
      if (off + 4 > bytes.length) throw new Error('[inochi] EXT 载荷长度越界');
      const payloadLen = dv.getUint32(off, false);
      off += 4;
      if (off + payloadLen > bytes.length) throw new Error('[inochi] EXT 载荷越界');
      extensions.push({ name, payload: bytes.subarray(off, off + payloadLen) });
      off += payloadLen;
    }
  }

  return { json, textures, extensions, consumed: off };
}

// ---------------------------------------------------------------------------
// 纹理解码
// ---------------------------------------------------------------------------

/**
 * 极简 TGA 解码（uncompressed type 2 / RLE type 10，24/32bpp）。
 * 为什么必须自己写：Creator 0.8 的 `.inp/.inx` 纹理**固定 TGA**（报告 §2.2），
 * 而浏览器绝大多数不支持 `image/tga`。
 *
 * @returns {{width:number,height:number,data:Uint8ClampedArray}|null}
 */
export function decodeTga(bytes) {
  if (!bytes || bytes.length < 18) return null;
  const idLength = bytes[0];
  const colorMapType = bytes[1];
  const imageType = bytes[2];
  if (colorMapType !== 0) return null; // 调色板 TGA 不支持（Creator 不会产出）
  if (imageType !== 2 && imageType !== 10) return null;

  const width = bytes[12] | (bytes[13] << 8);
  const height = bytes[14] | (bytes[15] << 8);
  const bpp = bytes[16];
  const descriptor = bytes[17];
  const channels = bpp / 8;
  if (width <= 0 || height <= 0) return null;
  if (channels !== 3 && channels !== 4) return null;

  const out = new Uint8ClampedArray(width * height * 4);
  const topToBottom = (descriptor & 0x20) !== 0; // bit5: 1=自上而下
  let off = 18 + idLength;
  const total = width * height;
  let written = 0;

  const putPixel = (b, g, r, a) => {
    const y = Math.floor(written / width);
    const x = written % width;
    const dy = topToBottom ? y : height - 1 - y;
    const o = (dy * width + x) * 4;
    out[o] = r;
    out[o + 1] = g;
    out[o + 2] = b;
    out[o + 3] = a;
    written++;
  };

  try {
    if (imageType === 2) {
      while (written < total) {
        if (off + channels > bytes.length) return null;
        putPixel(bytes[off], bytes[off + 1], bytes[off + 2], channels === 4 ? bytes[off + 3] : 255);
        off += channels;
      }
    } else {
      // RLE：0x80 置位 = 重复包
      while (written < total) {
        if (off >= bytes.length) return null;
        const packet = bytes[off++];
        const count = (packet & 0x7f) + 1;
        if (packet & 0x80) {
          if (off + channels > bytes.length) return null;
          const b = bytes[off];
          const g = bytes[off + 1];
          const r = bytes[off + 2];
          const a = channels === 4 ? bytes[off + 3] : 255;
          off += channels;
          for (let i = 0; i < count && written < total; i++) putPixel(b, g, r, a);
        } else {
          for (let i = 0; i < count && written < total; i++) {
            if (off + channels > bytes.length) return null;
            putPixel(bytes[off], bytes[off + 1], bytes[off + 2], channels === 4 ? bytes[off + 3] : 255);
            off += channels;
          }
        }
      }
    }
  } catch (_) {
    return null;
  }

  return { width, height, data: out };
}

// ---------------------------------------------------------------------------
// 适配器
// ---------------------------------------------------------------------------

export class InochiAdapter extends RendererAdapter {
  /**
   * 构造**不做 DOM 访问**（契约要求，见文件头）。所有资源在 load/init 里准备。
   * @param {{paramMap?:object, flipY?:boolean, placeholder?:boolean, fitMargin?:number}} [options]
   */
  constructor(options = {}) {
    super();
    this.options = options || {};
    this.paramMap = Object.assign({}, DEFAULT_PARAM_MAP, this.options.paramMap || {});

    this.ctx = null;
    this.canvas = null;
    this.width = 0;
    this.height = 0;
    this.dpr = 1;

    this.model = null;
    this.loaded = false;
    this.error = null;

    this._fit = { scale: 1, ox: 0, oy: 0 };
    this._bounds = null;
    this._dirty = true;

    this.stats = {
      frames: 0,
      parts: 0,
      triangles: 0,
      deformBindings: 0,
      valueBindings: 0,
      missingTextures: 0,
      unsupportedBlend: 0,
      unknownNodes: 0,
      framesRendered: 0,
      framesSubmitted: 0,
    };
    this.missing = { params: [], textures: 0 };

    // ── GPU 直连（submitMesh）──
    // 每个 Part 一整块三角形网格：positions 每帧按变形重算，uv/索引只建一次。
    this._bridge = new AdapterBridge('InochiAdapter');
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
      drawableIndex: -1,
      nodeName: null,
      worldZ: 0,
    };
    this._frameInfo = {
      name: 'inochi',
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
    this._cssMatrix = [1, 0, 0, 1, 0, 0];
    this._yUpMatrix = [1, 0, 0, 1, 0, 0];
    this._ndcMatrix = new Float64Array(6);
    this._textureIndexByImage = new Map();
    this._drawList = [];
  }

  get name() {
    return 'inochi';
  }

  // -------------------------------------------------------------------------
  // 生命周期
  // -------------------------------------------------------------------------

  /** @param {{canvas:any,width:number,height:number,dpr:number}} ctx */
  async init(ctx) {
    const info = ctx || {};
    this.canvas = info.canvas || null;
    this.width = num(info.width, 0) || 0;
    this.height = num(info.height, 0) || 0;
    this.dpr = num(info.dpr, 1) || 1;
    this.ctx = null;

    // 只有真的给了 canvas 才碰 getContext（无头环境 canvas 可能为 null）
    if (this.canvas && typeof this.canvas.getContext === 'function') {
      try {
        this.ctx = this.canvas.getContext('2d');
      } catch (_) {
        this.ctx = null; // 无头/假 canvas：允许降级为纯逻辑运行
      }
    }
    this._computeFit();
  }

  async resize(width, height, dpr) {
    this.width = num(width, this.width) || 0;
    this.height = num(height, this.height) || 0;
    if (dpr) this.dpr = dpr;
    this._computeFit();
  }

  async dispose() {
    if (this.model && Array.isArray(this.model.textures)) {
      for (const tex of this.model.textures) {
        if (tex && tex.image && typeof tex.image.close === 'function') {
          try {
            tex.image.close();
          } catch (_) {
            /* ImageBitmap 关闭失败不影响 */
          }
        }
        if (tex) tex.image = null;
      }
    }
    this.model = null;
    this.loaded = false;
    this.ctx = null;
    this.canvas = null;
    this._bounds = null;
    this._dirty = true;
    this._resetGpuState();
  }

  // -------------------------------------------------------------------------
  // 加载
  // -------------------------------------------------------------------------

  /**
   * 支持三种输入（报告 §1.2 / §9.1）：
   *   - `{ type:'inx'|'inp'|'json', json: <object|string> }`  → 纯 JSON payload
   *   - `{ type:'inx'|'inp', arrayBuffer|bytes: <buffer> }`   → INP1 容器
   *   - 直接给 ArrayBuffer / JSON 字符串 / JSON 对象
   * 以**内容**判断格式，扩展名只作为提示（因为 0.8 的 .inx 也是二进制）。
   */
  async load(bundle) {
    this.error = null;
    this._resetGpuState();
    let json = null;
    let containerTextures = [];
    let extensions = null;
    let baseUrl = '';

    const src = bundle;
    if (src == null) throw new Error('[inochi] load(bundle) 需要资源描述');

    if (typeof src === 'string') {
      // 可能是 JSON 文本，也可能是 URL（URL 不在这里取，交给调用方 fetch）
      const trimmed = src.trim();
      if (trimmed.startsWith('{')) json = this._parseJsonText(trimmed);
      else throw new Error('[inochi] 传入字符串但不是 JSON；请传 { type, arrayBuffer } 或 { type, json }');
    } else if (src instanceof ArrayBuffer || ArrayBuffer.isView(src)) {
      const parsed = await this._loadBytes(toBytes(src), '.inp');
      json = parsed.json;
      containerTextures = parsed.textures;
      extensions = parsed.extensions;
    } else if (typeof src === 'object') {
      baseUrl = src.baseUrl || src.url || src.src || '';
      if (src.json != null) {
        json = typeof src.json === 'string' ? this._parseJsonText(src.json) : src.json;
      } else if (src.arrayBuffer != null || src.bytes != null || src.data != null) {
        const bytes = toBytes(src.arrayBuffer || src.bytes || src.data);
        if (!bytes) throw new Error('[inochi] bundle 里的二进制字段无法识别');
        const parsed = await this._loadBytes(bytes, src.type || src.ext || '.inp');
        json = parsed.json;
        containerTextures = parsed.textures;
        extensions = parsed.extensions;
      } else if (src.path || src.url) {
        // TODO(M2.1): 适配器不自己加载 URL（避免绑死 fetch 语义），由调用方读取后传入。
        throw new Error('[inochi] 请先在调用方 fetch 二进制，再以 { type, arrayBuffer } 传入');
      } else if (src.nodes || src.meta || src.puppet) {
        // 直接把模型 JSON 当 bundle
        json = src;
      }
    }

    if (!json || typeof json !== 'object') throw new Error('[inochi] 没有取到模型 JSON');

    if (!containerTextures.length) {
      containerTextures = await this._collectJsonTextures(json, baseUrl);
    }

    const ok = await this._buildModel(json, containerTextures, extensions);
    if (!ok) throw new Error('[inochi] 模型里没有可渲染的节点树（缺 nodes）');

    this.loaded = true;
    // 用默认参数跑一遍，保证首帧不是"零状态"（引擎第一帧就会 render）
    this.update(0, null);
    return this;
  }

  async _loadBytes(bytes, extHint) {
    if (!bytes || bytes.length === 0) throw new Error('[inochi] 空文件');
    // 魔数优先（报告 §10：别按扩展名分支）
    if (bytes.length >= 8) {
      const magic = readAscii(bytes, 0, 8);
      if (magic === MAGIC_INP1 || magic === MAGIC_INP2) return decodeInp1(bytes);
      if (magic === '{"meta":' || readAscii(bytes, 0, 1) === '{') {
        return { json: this._parseJsonText(decodeUtf8(bytes)), textures: [], extensions: null };
      }
    }
    if (readAscii(bytes, 0, 1) === '{') {
      return { json: this._parseJsonText(decodeUtf8(bytes)), textures: [], extensions: null };
    }
    throw new Error(`[inochi] 无法识别的文件格式（${extHint || '未知扩展名'}），魔数不是 TRNSRTS`);
  }

  _parseJsonText(text) {
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error(`[inochi] JSON 解析失败：${e.message}`);
    }
  }

  /**
   * 纯 JSON 场景：纹理可能是 base64 内嵌，或外链路径（相对 `baseUrl`）。
   * 报告 §2.4：0.8 容器内纹理是内嵌的，外链只可能出现在 JSON/工具链场景。
   */
  async _collectJsonTextures(json, baseUrl) {
    const list = json && Array.isArray(json.textures) ? json.textures : null;
    if (!list || !list.length) return [];
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const entry = list[i];
      if (entry == null) continue;
      if (typeof entry === 'string') {
        const bytes = await this._fetchTexture(entry, baseUrl);
        if (bytes) out.push({ id: i, format: TEX_FMT.PNG, bytes });
        continue;
      }
      if (typeof entry === 'object') {
        const path = entry.path || entry.url || entry.src || entry.file;
        if (path) {
          const bytes = await this._fetchTexture(path, baseUrl);
          if (bytes) out.push({ id: i, format: num(entry.encoding, TEX_FMT.PNG), bytes });
          continue;
        }
        if (entry.data != null) {
          const raw = Array.isArray(entry.data) ? Uint8Array.from(entry.data) : decodeBase64(entry.data);
          out.push({ id: i, format: num(entry.encoding, TEX_FMT.PNG), bytes: raw });
        }
      }
    }
    return out;
  }

  async _fetchTexture(path, baseUrl) {
    if (typeof fetch !== 'function') {
      this.missing.textures++;
      return null;
    }
    try {
      let url = path;
      if (baseUrl && typeof URL === 'function') url = new URL(path, baseUrl).href;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      this.missing.textures++;
      // 外链缺失不应让整个模型加载失败：透明降级（报告 §7 的"缺省回退"原则）
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // 模型构建
  // -------------------------------------------------------------------------

  async _buildModel(json, containerTextures, extensions) {
    const rootRaw = json.nodes || json.root || (json.puppet && json.puppet.nodes) || null;
    if (!rootRaw) return false;

    const model = {
      meta: json.meta || json.properties || {},
      physics: json.physics || {
        pixelsPerMeter: 1000,
        gravity: 9.8,
      },
      extensions,
      version: String((json.meta && json.meta.version) || '0.8'),
      textures: [],
      nodes: [],
      parts: [],
      params: [],
      paramByName: new Map(),
      paramById: new Map(),
      nodeById: new Map(),
      warnings: [],
    };

    // 纹理：容器优先；JSON 内嵌次之
    const texSources = containerTextures && containerTextures.length ? containerTextures : [];
    for (let i = 0; i < texSources.length; i++) {
      const srcTex = texSources[i];
      const tex = {
        id: srcTex.id != null ? srcTex.id : i,
        format: srcTex.format,
        bytes: srcTex.bytes,
        image: null,
        width: 0,
        height: 0,
      };
      await this._prepareTexture(tex);
      model.textures.push(tex);
    }

    // 参数（先建，绑定要引用）
    const rawParams = Array.isArray(json.param) ? json.param : Array.isArray(json.params) ? json.params : [];
    for (let i = 0; i < rawParams.length; i++) {
      const p = this._parseParam(rawParams[i], i);
      if (!p) continue;
      model.params.push(p);
      if (!model.paramByName.has(p.key)) model.paramByName.set(p.key, p);
      model.paramById.set(String(p.id), p);
    }

    // 节点树
    const root = this._parseNode(rootRaw, null, model);
    if (!root) return false;
    root.world = [1, 0, 0, 1, 0, 0];
    model.root = root;

    this.model = model;
    this.missing.params = model.params.length ? [] : ['*'];
    this._dirty = true;
    this._recomputeWorld();
    this._computeBounds();
    return true;
  }
  /** 纹理解码：PNG 交给平台；TGA 自己解（报告 §2.2）。无 DOM 时只保留字节。 */
  async _prepareTexture(tex) {
    const bytes = tex.bytes;
    if (!bytes || !bytes.length) return;

    if (tex.format === TEX_FMT.BC7) {
      // TODO(M2.5): BC7 需要 GPU 解码；官方 0.9 也 assert(0)。报告 §2.2。
      tex.unsupported = 'bc7';
      return;
    }

    if (tex.format === TEX_FMT.TGA) {
      const decoded = decodeTga(bytes);
      if (decoded) {
        tex.width = decoded.width;
        tex.height = decoded.height;
        tex.image = this._rgbaToImage(decoded);
        return;
      }
      tex.unsupported = 'tga-unsupported-variant';
      return;
    }

    // PNG（或未知编码）：优先 ImageBitmap，其次 <img>
    try {
      if (typeof createImageBitmap === 'function' && typeof Blob === 'function') {
        const blob = new Blob([bytes], { type: 'image/png' });
        tex.image = await createImageBitmap(blob);
        tex.width = tex.image.width;
        tex.height = tex.image.height;
        return;
      }
      if (typeof Image === 'function' && typeof URL === 'function' && typeof Blob === 'function') {
        const url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
        const img = new Image();
        tex.image = await new Promise((resolve) => {
          img.onload = () => resolve(img);
          img.onerror = () => resolve(null);
          img.src = url;
        });
        URL.revokeObjectURL(url);
        if (tex.image) {
          tex.width = img.naturalWidth || img.width || 0;
          tex.height = img.naturalHeight || img.height || 0;
        }
        return;
      }
    } catch (_) {
      tex.unsupported = 'png-decode-failed';
    }
    // 无 DOM（node 测试）：保留字节，render 时画占位色块
    tex.width = 0;
    tex.height = 0;
  }

  /** RGBA 像素 → 可被 drawImage 使用的 canvas（仅在浏览器里） */
  _rgbaToImage(decoded) {
    if (typeof document === 'undefined' || !document.createElement) return null;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = decoded.width;
      canvas.height = decoded.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      // TODO(M2.6): Creator 导入时会 premultiply（报告 §5.4），这里按直通 alpha 处理，
      // 边缘可能出现暗边；视觉验收后决定是否在此处反预乘。
      const data = typeof ImageData === 'function' ? new ImageData(decoded.data, decoded.width, decoded.height) : null;
      if (!data) return null;
      ctx.putImageData(data, 0, 0);
      return canvas;
    } catch (_) {
      return null;
    }
  }

  _parseParam(raw, index) {
    if (!raw || typeof raw !== 'object') return null;
    const id = raw.uuid != null ? raw.uuid : raw.guid != null ? raw.guid : index;
    const name = String(raw.name == null ? `param${index}` : raw.name);
    const isVec2 = !!raw.is_vec2;

    const defMin = isVec2 ? [0, 0] : [0, 0];
    const defMax = isVec2 ? [1, 1] : [1, 1];
    const min = vec2ish(raw.min, defMin[0], defMin[1]);
    const max = vec2ish(raw.max, defMax[0], defMax[1]);
    const defaults = vec2ish(raw.defaults, isVec2 ? 0 : min[0], isVec2 ? 0 : min[0]);

    // 0.8 用 axis_points；0.9 用 points（报告 §3.3 / §10）
    const pointsRaw = raw.axis_points || raw.points || raw.axisPoints || [];
    const points = [
      Array.isArray(pointsRaw[0]) ? pointsRaw[0].map((v) => num(v, 0)) : [],
      Array.isArray(pointsRaw[1]) ? pointsRaw[1].map((v) => num(v, 0)) : [],
    ];
    if (!points[0].length) points[0] = [min[0], max[0]];

    const bindings = [];
    if (Array.isArray(raw.bindings)) {
      for (const b of raw.bindings) {
        if (!b || typeof b !== 'object') continue;
        bindings.push({
          nodeId: b.node != null ? b.node : b.guid,
          paramName: String(b.param_name || b.paramName || ''),
          values: b.values,
          isSet: b.isSet,
          interpolate: String(b.interpolate_mode || b.interpolateMode || 'Linear'),
          target: null,
          _buf: null,
        });
      }
    }

    return {
      id,
      name,
      key: normName(name),
      isVec2,
      min,
      max,
      defaults,
      points,
      mergeMode: raw.merge_mode || raw.mergeMode || 'Additive',
      bindings,
      value: [defaults[0], defaults[1]],
      driven: false,
    };
  }

  _parseNode(raw, parent, model) {
    if (!raw || typeof raw !== 'object') return null;
    const type = String(raw.type || 'Node');
    const typeKey = type.toLowerCase();
    const id = raw.uuid != null ? raw.uuid : raw.guid != null ? raw.guid : `node${model.nodes.length}`;

    const node = {
      id,
      uuid: raw.uuid,
      guid: raw.guid,
      key: String(id),
      name: String(raw.name || ''),
      type,
      typeKey,
      enabled: raw.enabled !== false,
      zsort: num(raw.zsort, 0),
      lockToRoot: !!raw.lockToRoot,
      transform: this._parseTransform(raw.transform),
      opacity: num(raw.opacity, 1),
      blend: raw.blend_mode != null ? raw.blend_mode : raw.blendMode,
      tint: Array.isArray(raw.tint) ? raw.tint : [1, 1, 1],
      masks: Array.isArray(raw.masks) ? raw.masks : null,
      mesh: null,
      paramName: raw.param != null ? raw.param : null, // SimplePhysics 的驱动目标
      physics: null,
      children: [],
      parent,
      off: { tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0, sx: 1, sy: 1, z: 0, opacity: 1 },
      world: [1, 0, 0, 1, 0, 0],
      worldZ: 0,
      opacityEff: 1,
      deformDirty: false,
    };

    // 网格：Part / MeshGroup / MeshDeformer 都可能有（报告 §3.5 / §4）
    if (raw.mesh) node.mesh = this._parseMesh(raw.mesh);

    // SimplePhysics（报告 §6）
    if (typeKey === 'simplephysics') {
      node.physics = {
        param: raw.param,
        modelType: raw.model_type || 'Pendulum',
        mapMode: raw.map_mode || 'AngleLength',
        gravity: num(raw.gravity, 1),
        length: num(raw.length, 100),
        frequency: num(raw.frequency, 1),
        angleDamping: num(raw.angle_damping, 0.5),
        lengthDamping: num(raw.length_damping, 0.5),
        outputScale: vec2ish(raw.output_scale, 1, 1),
        localOnly: !!raw.local_only,
      };
    }

    model.nodes.push(node);
    if (raw.uuid != null) model.nodeById.set(String(raw.uuid), node);
    if (raw.guid != null) model.nodeById.set(String(raw.guid), node);
    if (node.key) model.nodeById.set(node.key, node);

    if (node.mesh && this._isDrawableType(typeKey)) {
      // 纹理槽位（报告 §3.5）：[Albedo, Emissive, Bumpmap]
      node.textures = this._parseTextureSlots(raw.textures);
      model.parts.push(node);
    } else if (node.mesh) {
      // MeshGroup/未知类型带 mesh：MVP 当分组，形状不参与绘制
      node.textures = this._parseTextureSlots(raw.textures);
    }

    if (Array.isArray(raw.children)) {
      for (const childRaw of raw.children) {
        const child = this._parseNode(childRaw, node, model);
        if (child) node.children.push(child);
      }
    }

    if (!this._isKnownType(typeKey)) {
      this.stats.unknownNodes++;
      model.warnings.push(`未知节点类型 "${type}"（${node.name}）→ 按分组处理`);
    }
    return node;
  }

  _isDrawableType(typeKey) {
    return typeKey === 'part' || typeKey === 'animatedpart';
  }

  _isKnownType(typeKey) {
    return (
      typeKey === 'node' ||
      typeKey === 'part' ||
      typeKey === 'animatedpart' ||
      typeKey === 'composite' ||
      typeKey === 'meshgroup' ||
      typeKey === 'meshdeformer' ||
      typeKey === 'deformer' ||
      typeKey === 'simplephysics' ||
      typeKey === 'camera' ||
      typeKey === 'mask' ||
      typeKey === 'solo' ||
      typeKey === 'puppet'
    );
  }

  _parseTransform(raw) {
    const t = raw && typeof raw === 'object' ? raw : {};
    return {
      trans: vec2ish(t.trans || t.translation, 0, 0).concat(num((t.trans || [])[2], 0)),
      rot: vec2ish(t.rot || t.rotation, 0, 0).concat(num((t.rot || [])[2], 0)),
      scale: vec2ish(t.scale, 1, 1),
    };
  }

  _parseTextureSlots(raw) {
    if (!Array.isArray(raw)) return [];
    return raw.map((v) => {
      const id = num(v, NO_TEXTURE);
      return id === NO_TEXTURE || id === -1 ? null : id;
    });
  }

  /**
   * 网格解析。**必须 `- origin`**（官方 `createFromLegacy`：`mesh.offset(-origin)`，报告 §3.5）。
   * 同时准备 deform 缓冲：base（静态）/ deform（每帧偏移）/ verts（渲染用）。
   */
  _parseMesh(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const rawVerts = Array.isArray(raw.verts) ? raw.verts : null;
    const rawUvs = Array.isArray(raw.uvs) ? raw.uvs : null;
    const rawIdx = Array.isArray(raw.indices) ? raw.indices : null;
    if (!rawVerts || rawVerts.length < 4) return null;

    const origin = vec2ish(raw.origin, 0, 0);
    const vertexCount = Math.floor(rawVerts.length / 2);
    const base = new Float32Array(vertexCount * 2);
    for (let i = 0; i < vertexCount; i++) {
      base[i * 2] = num(rawVerts[i * 2], 0) - origin[0];
      base[i * 2 + 1] = num(rawVerts[i * 2 + 1], 0) - origin[1];
    }

    const uvs = new Float32Array(vertexCount * 2);
    if (rawUvs) {
      for (let i = 0; i < vertexCount * 2 && i < rawUvs.length; i++) uvs[i] = num(rawUvs[i], 0);
    }

    const indices = rawIdx ? Uint32Array.from(rawIdx.map((v) => num(v, 0))) : new Uint32Array(0);

    return {
      base,
      deform: new Float32Array(vertexCount * 2),
      verts: new Float32Array(base), // 渲染读这个
      uvs,
      indices,
      origin,
      vertexCount,
      triangles: Math.floor(indices.length / 3),
      hasDeform: false,
    };
  }

  // -------------------------------------------------------------------------
  // 每帧：参数 → 绑定 → 变换
  // -------------------------------------------------------------------------

  /**
   * @param {number} dtMs 毫秒（引擎传入，已钳制）
   * @param {object} params 参数总线只读快照
   */
  update(dtMs, params) {
    if (!this.model) return;
    this.stats.frames++;

    // 1) 清空上一帧的绑定累加器（官方 Node.preUpdate：transformOffset.clear()）
    for (const node of this.model.nodes) {
      const off = node.off;
      off.tx = off.ty = off.tz = off.rx = off.ry = off.rz = 0;
      off.sx = off.sy = 1;
      off.z = 0;
      off.opacity = 1;
      if (node.mesh) node.mesh.deform.fill(0);
    }

    // 2) 总线参数 → 模型参数（报告 §7）
    if (params) this._applyBusParams(params);

    // 3) 参数值 → 绑定 → 节点偏移/顶点偏移（报告 §3.3）
    this._applyBindings();

    // 4) 把 deform 偏移合并进渲染顶点
    for (const node of this.model.nodes) {
      if (node.mesh && node.mesh.hasDeform) {
        const { base, deform, verts } = node.mesh;
        for (let i = 0; i < verts.length; i++) verts[i] = base[i] + deform[i];
      }
    }

    // 5) 更新世界变换/z/透明度
    this._recomputeWorld();
    this._dirty = false;

    // TODO(M2.3): SimplePhysics 求解（报告 §6）。MVP 不跑物理，头发/尾巴保持静止。
    // TODO(M2.5): animations 时间轴（params.time 驱动 AnimationLane）。
  }

  _applyBusParams(params) {
    for (const busKey of Object.keys(this.paramMap)) {
      const cfg = this.paramMap[busKey];
      if (!cfg) continue;
      const raw = params[busKey];
      if (typeof raw !== 'number' || Number.isNaN(raw)) continue;

      const param = this._resolveParam(cfg);
      if (!param) {
        if (this.missing.params.indexOf(busKey) < 0) this.missing.params.push(busKey);
        continue;
      }

      // 总线归一化：look* 是 -1..1，其余 0..1
      let t = busKey === 'lookX' || busKey === 'lookY' ? (raw + 1) / 2 : raw;
      t = clamp(t, 0, 1);
      if (cfg.invert) t = 1 - t;
      else if (cfg.autoInvertOn && cfg.autoInvertOn.some((k) => param.key.indexOf(k) >= 0)) t = 1 - t;

      const axis = param.isVec2 ? (cfg.axis || 0) & 1 : 0;
      const lo = param.min[axis];
      const hi = param.max[axis];
      param.value[axis] = lo + (hi - lo) * t;
      param.driven = true;
    }
  }

  _resolveParam(cfg) {
    if (cfg.name) {
      const p = this.model.paramByName.get(normName(cfg.name));
      if (p) return p;
    }
    const names = cfg.names || [];
    for (const n of names) {
      const p = this.model.paramByName.get(normName(n));
      if (p) return p;
    }
    return null;
  }

  _applyBindings() {
    this.stats.deformBindings = 0;
    this.stats.valueBindings = 0;

    for (const param of this.model.params) {
      if (!param.bindings.length) continue;
      for (const binding of param.bindings) {
        if (!binding.target) binding.target = this.model.nodeById.get(String(binding.nodeId)) || null;
        const target = binding.target;
        if (!target) continue; // 目标节点可能被导出裁剪了，忽略即可

        const name = binding.paramName;
        if (name === 'deform') {
          if (this._applyDeformBinding(param, binding, target)) this.stats.deformBindings++;
        } else if (this._applyValueBinding(param, binding, target, name)) {
          this.stats.valueBindings++;
        }
        // TODO(M2.2): isSet 网格里未设点应只做插值，当前直接对原始 values 插值，
        // 数值上等价（报告 §3.3），但 `interpolate_mode` 的 Stepped/Nearest/Cubic 未区分。
      }
    }
  }

  /** 值绑定：t/r 累加、s 累乘、zSort 累加（官方语义，报告 §3.3） */
  _applyValueBinding(param, binding, target, name) {
    const v = this._sampleScalar(binding, param);
    if (!Number.isFinite(v)) return false;
    const off = target.off;
    switch (name) {
      case 'transform.t.x':
        off.tx += v;
        return true;
      case 'transform.t.y':
        off.ty += v;
        return true;
      case 'transform.t.z':
        off.tz += v;
        return true;
      case 'transform.r.x':
        off.rx += v;
        return true;
      case 'transform.r.y':
        off.ry += v;
        return true;
      case 'transform.r.z':
        off.rz += v;
        return true;
      case 'transform.s.x':
        off.sx *= v;
        return true;
      case 'transform.s.y':
        off.sy *= v;
        return true;
      case 'zSort':
      case 'zsort':
        off.z += v;
        return true;
      case 'opacity': // 推测：0.8 Node.hasParam 不含，但 0.9 有 PROP_OPACITY（报告 §3.3）
        off.opacity *= v;
        return true;
      default:
        return false; // 未知 param_name：静默忽略，避免坏模型拖垮整帧
    }
  }

  /** 变形绑定：每个顶点 [dx,dy]，累加到 mesh.deform（报告 §3.3） */
  _applyDeformBinding(param, binding, target) {
    const mesh = target.mesh;
    if (!mesh || !mesh.vertexCount) return false;
    const buf = this._sampleVector(binding, param, mesh.vertexCount);
    if (!buf) return false;
    const deform = mesh.deform;
    for (let i = 0; i < deform.length; i++) deform[i] += buf[i];
    mesh.hasDeform = true;
    target.deformDirty = true;
    return true;
  }

  /** 找 `points` 上的区间：返回 [i0, i1, t] */
  _segment(points, value) {
    const n = points.length;
    if (!n) return [0, 0, 0];
    if (n === 1) return [0, 0, 0];
    if (value <= points[0]) return [0, 0, 0];
    if (value >= points[n - 1]) return [n - 1, n - 1, 0];
    for (let i = 0; i < n - 1; i++) {
      const lo = points[i];
      const hi = points[i + 1];
      if (value < hi || i === n - 2) {
        const span = hi - lo;
        return [i, i + 1, span === 0 ? 0 : (value - lo) / span];
      }
    }
    return [n - 1, n - 1, 0];
  }

  _gridCell(grid, i, j) {
    if (!Array.isArray(grid)) return null;
    const row = grid[i];
    if (row == null) return null;
    if (!Array.isArray(row)) return row; // 退化：一维网格
    return row[j];
  }

  _cellNumber(cell) {
    if (typeof cell === 'number') return cell;
    if (Array.isArray(cell)) return num(cell[0], 0);
    if (cell && typeof cell === 'object' && typeof cell.value === 'number') return cell.value;
    return 0;
  }

  _sampleScalar(binding, param) {
    const grid = binding.values;
    if (!Array.isArray(grid) || !grid.length) return 0;
    const [i0, i1, t0] = this._segment(param.points[0], param.value[0]);
    const use2d = param.isVec2 && Array.isArray(param.points[1]) && param.points[1].length;
    const [j0, j1, t1] = use2d ? this._segment(param.points[1], param.value[1]) : [0, 0, 0];

    const c00 = this._cellNumber(this._gridCell(grid, i0, j0));
    if (!use2d) return lerp(c00, this._cellNumber(this._gridCell(grid, i1, j0)), t0);

    const c10 = this._cellNumber(this._gridCell(grid, i1, j0));
    const c01 = this._cellNumber(this._gridCell(grid, i0, j1));
    const c11 = this._cellNumber(this._gridCell(grid, i1, j1));
    const top = lerp(c00, c10, t0);
    const bottom = lerp(c01, c11, t0);
    return lerp(top, bottom, t1);
  }

  /** 顶点偏移采样：values[x][y] = [[dx,dy], ...]（报告 §3.3） */
  _sampleVector(binding, param, vertexCount) {
    const grid = binding.values;
    if (!Array.isArray(grid) || !grid.length) return null;
    const len = vertexCount * 2;
    let buf = binding._buf;
    if (!buf || buf.length !== len) {
      buf = new Float32Array(len);
      binding._buf = buf;
    } else {
      buf.fill(0);
    }

    const [i0, i1, t0] = this._segment(param.points[0], param.value[0]);
    const use2d = param.isVec2 && Array.isArray(param.points[1]) && param.points[1].length;
    const [j0, j1, t1] = use2d ? this._segment(param.points[1], param.value[1]) : [0, 0, 0];

    const w00 = (1 - t0) * (1 - t1);
    const w10 = t0 * (1 - t1);
    const w01 = (1 - t0) * t1;
    const w11 = t0 * t1;

    const accumulate = (cell, w) => {
      if (!cell || !w) return;
      const verts = Array.isArray(cell) ? cell : [];
      for (let v = 0; v < vertexCount && v < verts.length; v++) {
        const pair = verts[v];
        if (!pair) continue;
        const dx = Array.isArray(pair) ? num(pair[0], 0) : num(pair, 0);
        const dy = Array.isArray(pair) ? num(pair[1], 0) : 0;
        buf[v * 2] += dx * w;
        buf[v * 2 + 1] += dy * w;
      }
    };

    if (!use2d) {
      accumulate(this._gridCell(grid, i0, 0), 1 - t0);
      accumulate(this._gridCell(grid, i1, 0), t0);
    } else {
      accumulate(this._gridCell(grid, i0, j0), w00);
      accumulate(this._gridCell(grid, i1, j0), w10);
      accumulate(this._gridCell(grid, i0, j1), w01);
      accumulate(this._gridCell(grid, i1, j1), w11);
    }
    return buf;
  }

  // -------------------------------------------------------------------------
  // 变换树
  // -------------------------------------------------------------------------

  _recomputeWorld() {
    if (!this.model || !this.model.root) return;
    this._walkWorld(this.model.root, null, 0, 1);
  }

  _walkWorld(node, parentWorld, parentZ, parentOpacity) {
    // 禁用节点连同子树一起跳过（官方 preUpdate/update 都是这个语义，报告 §3.2）
    if (!node.enabled) {
      node.opacityEff = 0;
      return;
    }

    const local = this._localMatrix(node);
    let world;
    if (node.lockToRoot && this.model.root) {
      // 官方：与根节点局部矩阵相乘（报告 §3.2 / 源码 transformUpdateImpl）
      world = mulMat(this._localMatrix(this.model.root), local);
    } else if (parentWorld) {
      world = mulMat(parentWorld, local);
    } else {
      world = local;
    }
    node.world = world;
    node.worldZ = (parentZ || 0) + node.zsort + node.off.z;
    node.opacityEff = (parentOpacity == null ? 1 : parentOpacity) * node.opacity * node.off.opacity;

    if (node.masks && node.masks.length) {
      // TODO(M2.4): 0.8 遮罩（`masks:[{source,mode}]`）需要离屏 alpha 模板（报告 §5.3）。
    }

    for (const child of node.children) {
      if (!child.enabled) continue;
      this._walkWorld(child, world, node.worldZ, node.opacityEff);
    }
  }

  _localMatrix(node) {
    const t = node.transform;
    const off = node.off;
    const tx = t.trans[0] + off.tx;
    const ty = t.trans[1] + off.ty;
    // 只取 Z 轴旋转；X/Y 旋转是伪 3D，MVP 忽略（报告 §3.2 + TODO(M2.2)）
    const rz = t.rot[2] + off.rz;
    const sx = t.scale[0] * off.sx;
    const sy = t.scale[1] * off.sy;
    const c = Math.cos(rz);
    const s = Math.sin(rz);
    // Canvas 仿射 [a,b,c,d,e,f]：x' = a*x + c*y + e; y' = b*x + d*y + f
    return [c * sx, s * sx, -s * sy, c * sy, tx, ty];
  }

  // -------------------------------------------------------------------------
  // 包围盒 / 自适应缩放
  // -------------------------------------------------------------------------

  _computeBounds() {
    if (!this.model) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const part of this.model.parts) {
      const mesh = part.mesh;
      if (!mesh || !mesh.vertexCount || !part.opacity) continue;
      const m = part.world || [1, 0, 0, 1, 0, 0];
      for (let i = 0; i < mesh.vertexCount; i++) {
        const x = mesh.base[i * 2];
        const y = mesh.base[i * 2 + 1];
        const wx = m[0] * x + m[2] * y + m[4];
        const wy = m[1] * x + m[3] * y + m[5];
        if (wx < minX) minX = wx;
        if (wy < minY) minY = wy;
        if (wx > maxX) maxX = wx;
        if (wy > maxY) maxY = wy;
      }
    }

    if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) {
      this._bounds = null;
      return;
    }
    this._bounds = { minX, minY, maxX, maxY };
    this._computeFit();
  }

  _computeFit() {
    const w = this.width || 0;
    const h = this.height || 0;
    const margin = num(this.options.fitMargin, 0.95) || 0.95;
    if (!this._bounds || !w || !h) {
      this._fit = { scale: 1, ox: w / 2, oy: h / 2 };
      return;
    }
    const bw = this._bounds.maxX - this._bounds.minX || 1;
    const bh = this._bounds.maxY - this._bounds.minY || 1;
    const scale = Math.min(w / bw, h / bh) * margin;
    this._fit = {
      scale,
      // 居中：模型坐标 → 屏幕坐标
      ox: w / 2 - ((this._bounds.minX + this._bounds.maxX) / 2) * scale,
      oy: h / 2 - ((this._bounds.minY + this._bounds.maxY) / 2) * scale,
    };
  }

  // -------------------------------------------------------------------------
  // 渲染（Canvas2D，逐三角形仿射贴图）
  // -------------------------------------------------------------------------

  render() {
    const ctx = this.ctx;
    if (!ctx || !this.model) {
      // 无头环境：不做任何绘制，但也不抛异常（契约：无 DOM 也能跑）
      return;
    }
    if (!this.width || !this.height) return;

    const canvasW = (this.canvas && this.canvas.width) || this.width * this.dpr;
    const canvasH = (this.canvas && this.canvas.height) || this.height * this.dpr;

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, canvasW, canvasH);

    // 模型坐标 → 设备像素
    const k = this.dpr * this._fit.scale;
    ctx.setTransform(k, 0, 0, k, this.dpr * this._fit.ox, this.dpr * this._fit.oy);
    ctx.imageSmoothingEnabled = !this.model.meta || !this.model.meta.preservePixels;

    // 收集可见 Part，按世界 z 升序（官方 sortNodes：大的后画，报告 §5.1）
    const drawables = this._collectParts();

    this.stats.parts = 0;
    this.stats.triangles = 0;

    for (const part of drawables) {
      this._drawPart(ctx, part);
      this.stats.parts++;
    }

    ctx.restore();
    this.stats.framesRendered++;
  }

  /**
   * 收集本帧要画的 Part（render 与 submitMesh **共用**同一套可见性 + z 序规则）。
   * 官方 sortNodes：`worldZ` 大的后画（盖在上面）。
   * @returns {Array} `this._drawList`（复用数组）
   */
  _collectParts() {
    const list = this._drawList;
    list.length = 0;
    const parts = this.model ? this.model.parts : null;
    if (parts) {
      for (const part of parts) {
        if (!part.enabled || part.opacityEff <= 0) continue;
        if (!part.mesh) continue;
        list.push(part);
      }
    }
    list.sort((a, b) => a.worldZ - b.worldZ);
    return list;
  }

  /**
   * 把本帧的 Part 网格提交给外部渲染器（双模式，识别规则同 live2d.js）。
   *
   * ── A. WebGL 直连 ───────────────────────────────────────────────────────
   * ```js
   * const renderer = createRenderer({ canvas, prefer: 'webgl2' });
   * adapter.update(dt, params);
   * if (renderer) adapter.submitMesh(renderer); else adapter.render(); // 每帧二选一
   * ```
   *   - 每个 Part → 一整块三角形网格（顶点已含变形），`positions` 是 **NDC**；
   *   - 顶点变换：`模型坐标 → CSS 像素（ox + x*scale, oy + y*scale）→ NDC`，
   *     与 Canvas2D 路径的 `setTransform(dpr*scale, …, dpr*ox, dpr*oy)` 完全一致；
   *   - UV 会翻成 GL 习惯（V-up）：inochi 的 UV 是「图片左上 = (0,0)」；
   *   - 索引：顶点数 ≤ 65535 时把 Uint32 降成 Uint16（WebGL1 兼容），只建一次；
   *   - 缺贴图（node/BC7/解码失败）时 Canvas2D 画占位色块，GPU 没有纯色通道 → 跳过 + 计数；
   *   - tint 仍不还原（与 Canvas2D 相同的已知缺口）。
   *
   * ── B. 通用 sink ────────────────────────────────────────────────────────
   * `positions` 是**模型坐标、y 向上**（inochi 的 y 轴向下，这里取反后交给 sink），
   * 帧信息 `scale/offsetX/offsetY` 满足 `screenX = offsetX + x*scale, screenY = offsetY - y*scale`。
   *
   * @param {object|Function} sink 渲染器对象（带 submitMesh）或单个函数
   * @returns {object} 本帧提交统计（`this._submitStats`，复用对象）
   */
  submitMesh(sink) {
    const bridge = this._bridge;
    const mode = bridge.resolve(sink);
    const out = this._submitStats;
    if (!this.model || !this.loaded || this.disposed) return out;
    if (!this.width || !this.height) return out;
    const direct = mode === SINK_MODE.DIRECT;
    const stats = this.stats;

    const info = this._frameInfo;
    info.width = this.width;
    info.height = this.height;
    info.dpr = this.dpr;
    info.scale = this._fit.scale;
    info.offsetX = this._fit.ox;
    info.offsetY = this._fit.oy;
    info.frames = stats.frames;
    info.drawables = this.model.parts.length;
    bridge.begin(info, null);

    const parts = this._collectParts();
    const cmd = this._meshCmd;
    const cssMatrix = this._cssMatrix;
    const yUpMatrix = this._yUpMatrix;
    const k = this._fit.scale;
    const preservePixels = !!(this.model.meta && this.model.meta.preservePixels);
    let submitted = 0;
    let triangles = 0;

    for (let p = 0; p < parts.length; p++) {
      const part = parts[p];
      const mesh = part.mesh;
      if (!mesh || !mesh.indices.length || !(mesh.vertexCount > 0)) continue;

      const texture = this._pickTexture(part);
      const image = texture && texture.image ? texture.image : null;
      const size = imageSizeOf(image);
      if (!image || !(size.width > 0) || !(size.height > 0)) {
        stats.missingTextures++;
        bridge.frame.skippedNoTexture++;
        continue;
      }

      const g = this._gpuGeometry(part, image, size);
      if (!g) {
        bridge.frame.skippedUnsupported++;
        continue;
      }

      const m = part.world || IDENTITY2D;
      // 模型坐标 → CSS 像素（y 向下）；与 render() 的 ctx.setTransform 同一口径
      cssMatrix[0] = k * m[0];
      cssMatrix[1] = k * m[1];
      cssMatrix[2] = k * m[2];
      cssMatrix[3] = k * m[3];
      cssMatrix[4] = this._fit.ox + k * m[4];
      cssMatrix[5] = this._fit.oy + k * m[5];

      if (direct) {
        const ndc = matrixToNdc(cssMatrix, this.width, this.height, this._ndcMatrix);
        if (!ndc) {
          bridge.frame.skippedUnsupported++;
          continue;
        }
        transformPoints2D(mesh.verts, ndc, g.positions);
      } else {
        // 通用 sink：模型单位、y 向上 → 把 y 取反（sink 用 offsetY - y*scale 还原）
        yUpMatrix[0] = m[0];
        yUpMatrix[1] = -m[1];
        yUpMatrix[2] = m[2];
        yUpMatrix[3] = -m[3];
        yUpMatrix[4] = m[4];
        yUpMatrix[5] = -m[5];
        transformPoints2D(mesh.verts, yUpMatrix, g.positions);
      }

      const drawTexture = bridge.texture(mode, image, { filter: preservePixels ? 'nearest' : 'linear' });
      if (!drawTexture) {
        bridge.frame.skippedNoTexture++;
        continue;
      }

      const op = this._blendOp(part.blend);
      let blendId = op ? blendIdFromOp(op) : BLEND_ID.NORMAL;
      if (blendId < 0) {
        bridge.frame.blendFallbacks++;
        blendId = BLEND_ID.NORMAL;
      }

      cmd.id = direct ? g.id : undefined;
      cmd.texture = drawTexture;
      cmd.positions = g.positions;
      cmd.uvs = g.uvs;
      cmd.indices = g.indices;
      cmd.vertexCount = mesh.vertexCount;
      cmd.indexCount = g.indices.length;
      cmd.opacity = clamp(part.opacityEff, 0, 1);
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
      cmd.drawableIndex = g.index;
      cmd.nodeName = part.name;
      cmd.worldZ = part.worldZ;
      if (bridge.submit(cmd)) {
        submitted++;
        triangles += g.indices.length / 3;
      }
    }

    stats.parts = submitted;
    stats.triangles = triangles;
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
   * 每个 Part 一块三角形网格（懒创建）：稳定 id + 翻转后的 UV + 索引。
   * 变形只改 `mesh.verts`，顶点数不变 → UV/索引只上传一次。
   * @returns {object|null} null = 索引越界/空网格（调用方计数跳过）
   */
  _gpuGeometry(part, image, size) {
    const mesh = part.mesh;
    const vertexCount = mesh.vertexCount;
    const cached = part._gpu;
    if (cached && cached.vertexCount === vertexCount
      && cached.imageW === size.width && cached.imageH === size.height) {
      return cached;
    }
    if (!mesh.indices.length || vertexCount < 3) return null;

    for (let i = 0; i < mesh.indices.length; i++) {
      if (mesh.indices[i] >= vertexCount) return null; // 坏索引：整块跳过（不画错）
    }

    // WebGL1 兼容：能用 Uint16 就不用 Uint32（索引只建一次，不影响拓扑稳定性）
    const indices = mesh.indices instanceof Uint16Array
      ? mesh.indices
      : (vertexCount <= 65535 ? Uint16Array.from(mesh.indices) : mesh.indices);

    const uvs = new Float32Array(vertexCount * 2);
    const srcUvs = mesh.uvs;
    const hasUV = srcUvs && srcUvs.length >= vertexCount * 2;
    for (let i = 0; i < vertexCount; i++) {
      const u = hasUV ? srcUvs[i * 2] : 0.5;
      const v = hasUV ? srcUvs[i * 2 + 1] : 0.5;
      // inochi 的 UV 原点在图片左上（y 向下）→ GL 习惯要翻成 V-up
      uvs[i * 2] = Number.isFinite(u) ? u : 0.5;
      uvs[i * 2 + 1] = Number.isFinite(v) ? 1 - v : 0.5;
    }

    let textureIndex = this._textureIndexByImage.get(image);
    if (textureIndex === undefined) {
      textureIndex = this._textureIndexByImage.size;
      this._textureIndexByImage.set(image, textureIndex);
    }

    const nextId = this._gpuNextId++;
    const geometry = {
      id: this._bridge.id * 100000 + nextId,
      index: nextId,
      vertexCount,
      positions: new Float32Array(vertexCount * 2),
      uvs,
      indices,
      textureIndex,
      imageW: size.width,
      imageH: size.height,
    };
    part._gpu = geometry;
    return geometry;
  }

  /** 换模型时丢掉 GPU 几何/贴图缓存 */
  _resetGpuState() {
    this._gpuNextId = 0;
    this._textureIndexByImage.clear();
    this._bridge.reset();
  }

  _drawPart(ctx, part) {
    const mesh = part.mesh;
    const indices = mesh.indices;
    if (!indices.length) return;

    const texture = this._pickTexture(part);
    const img = texture && texture.image ? texture.image : null;
    const iw = img ? img.width || img.naturalWidth || texture.width || 0 : 0;
    const ih = img ? img.height || img.naturalHeight || texture.height || 0 : 0;

    const m = part.world || [1, 0, 0, 1, 0, 0];
    const verts = mesh.verts;
    const vcount = mesh.vertexCount;

    // 三角形顶点先变换到世界坐标（每帧算一次，避免每三角形重复）
    const wx = new Float32Array(vcount);
    const wy = new Float32Array(vcount);
    for (let i = 0; i < vcount; i++) {
      const x = verts[i * 2];
      const y = verts[i * 2 + 1];
      wx[i] = m[0] * x + m[2] * y + m[4];
      wy[i] = m[1] * x + m[3] * y + m[5];
    }

    ctx.globalAlpha = clamp(part.opacityEff, 0, 1);
    if (part.tint && part.tint.length === 3 && (part.tint[0] !== 1 || part.tint[1] !== 1 || part.tint[2] !== 1)) {
      // TODO(M2.6): tint 需离屏 tinted copy；当前只跳过（不影响几何正确性）
    }
    const op = this._blendOp(part.blend);
    if (op) ctx.globalCompositeOperation = op;

    const placeholder = this.options.placeholder !== false;
    for (let t = 0; t < indices.length; t += 3) {
      const i0 = indices[t];
      const i1 = indices[t + 1];
      const i2 = indices[t + 2];
      if (i0 >= vcount || i1 >= vcount || i2 >= vcount) continue;
      const x0 = wx[i0];
      const y0 = wy[i0];
      const x1 = wx[i1];
      const y1 = wy[i1];
      const x2 = wx[i2];
      const y2 = wy[i2];

      if (img && iw > 0 && ih > 0 && mesh.uvs.length >= vcount * 2) {
        this._drawTexturedTriangle(
          ctx,
          img,
          iw,
          ih,
          x0,
          y0,
          x1,
          y1,
          x2,
          y2,
          mesh.uvs[i0 * 2],
          mesh.uvs[i0 * 2 + 1],
          mesh.uvs[i1 * 2],
          mesh.uvs[i1 * 2 + 1],
          mesh.uvs[i2 * 2],
          mesh.uvs[i2 * 2 + 1]
        );
      } else if (placeholder) {
        // 无纹理（node 环境/解码失败/BC7）：画半透明色块，保证"能看出骨架"
        ctx.fillStyle = 'rgba(150,170,220,0.35)';
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.closePath();
        ctx.fill();
      }
      this.stats.triangles++;
    }

    if (!img) this.stats.missingTextures++;
  }

  _pickTexture(part) {
    if (!part.textures || !part.textures.length) return null;
    const id = part.textures[0]; // 槽位 0 = Albedo（报告 §3.5）
    if (id == null) return null;
    return this.model.textures[id] || this.model.textures.find((x) => String(x.id) === String(id)) || null;
  }

  _blendOp(blend) {
    if (blend == null) return null;
    if (typeof blend === 'number') {
      // TODO(M2.4): 0.9 把 blend_mode 改成数字枚举（报告 §10）；枚举顺序未在 0.8.6 源码确认，
      // 为避免画错，先按 Normal 处理并计数。
      this.stats.unsupportedBlend++;
      return null;
    }
    const key = String(blend).toLowerCase().replace(/[\s_\-()]/g, '');
    if (key === 'normal' || key === '') return null;
    const op = lookupFrozen(BLEND_MAP, key, null);
    if (!op) {
      this.stats.unsupportedBlend++;
      return null;
    }
    return op;
  }

  /**
   * Canvas2D 无原生"三点贴图"，用标准做法：
   * clip 到目标三角形 → 求 UV→屏幕 的仿射 → transform → drawImage 整张纹理。
   * 每个三角形一次 save/restore，性能一般，MVP 可接受；TODO(M2.7) 批次化。
   */
  _drawTexturedTriangle(ctx, img, iw, ih, x0, y0, x1, y1, x2, y2, u0, v0, u1, v1, u2, v2) {
    // 纹理像素坐标
    const tu0 = u0 * iw;
    const tv0 = v0 * ih;
    const tu1 = u1 * iw;
    const tv1 = v1 * ih;
    const tu2 = u2 * iw;
    const tv2 = v2 * ih;

    const du1 = tu1 - tu0;
    const dv1 = tv1 - tv0;
    const du2 = tu2 - tu0;
    const dv2 = tv2 - tv0;
    const det = du1 * dv2 - du2 * dv1;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-9) return; // 退化三角形

    const dx1 = x1 - x0;
    const dy1 = y1 - y0;
    const dx2 = x2 - x0;
    const dy2 = y2 - y0;

    const a = (dx1 * dv2 - dx2 * dv1) / det;
    const c = (dx2 * du1 - dx1 * du2) / det;
    const b = (dy1 * dv2 - dy2 * dv1) / det;
    const d = (dy2 * du1 - dy1 * du2) / det;
    const e = x0 - a * tu0 - c * tv0;
    const f = y0 - b * tu0 - d * tv0;

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.closePath();
    ctx.clip();
    ctx.transform(a, b, c, d, e, f);
    ctx.drawImage(img, 0, 0);
    ctx.restore();
  }

  // -------------------------------------------------------------------------
  // 信息 / 诊断
  // -------------------------------------------------------------------------

  getInfo() {
    return {
      name: this.name,
      loaded: this.loaded,
      version: this.model ? this.model.version : null,
      parts: this.model ? this.model.parts.length : 0,
      params: this.model ? this.model.params.length : 0,
      textures: this.model ? this.model.textures.length : 0,
      // 能力位：目前只有网格（物理/遮罩/动画都还没做）
      capabilities: CAP.MESH,
      missing: this.missing,
      stats: this.stats,
      warnings: this.model ? this.model.warnings.slice(0, 20) : [],
    };
  }

  /** GPU 直连统计（桥接层 + 提交计数；调试/HUD 用，冷路径） */
  getGpuInfo() {
    return this._bridge.getFrameStats();
  }
}

// ---------------------------------------------------------------------------
// 矩阵工具（2D 仿射 [a,b,c,d,e,f]）
// ---------------------------------------------------------------------------

function mulMat(p, l) {
  // p * l ：先 l 再 p
  return [
    p[0] * l[0] + p[2] * l[1],
    p[1] * l[0] + p[3] * l[1],
    p[0] * l[2] + p[2] * l[3],
    p[1] * l[2] + p[3] * l[3],
    p[0] * l[4] + p[2] * l[5] + p[4],
    p[1] * l[4] + p[3] * l[5] + p[5],
  ];
}

export default InochiAdapter;
