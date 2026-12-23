/**
 * 适配器 ↔ 渲染器桥接层（image / spine / inochi / gltf 共用，零依赖）。
 *
 * 为什么需要它：四个适配器都要做「**同一件事的三件套**」——
 *   1) 识别 sink 是「直连 `src/render/webgl.js`」还是「通用 sink」；
 *   2) 直连模式下把贴图**只注册一次**，之后传 registerTexture 的返回值（纹理记录）；
 *   3) 把各自的坐标换算成渲染器要求的 **NDC**（[-1,1]，y 向上）。
 * 三件事各抄一份 = 四个文件里四份分叉的口径（贴图注册两次、UV 翻两次、NDC 公式写错一处）。
 * 所以收进本文件；适配器只负责「本帧有哪些几何、透明度多少、混合是哪种」。
 *
 * ── 两种 sink（识别规则与 live2d.js / docs/PERF_KIRIN.md §8 完全一致）────────
 *
 *   A. 直连（SINK_MODE.DIRECT）
 *      sink 同时具备 `submitMesh` + `registerTexture` + `beginFrame`（即 WebGLRenderer）
 *      → positions 必须是 **NDC**，texture 必须传 `registerTexture()` 的返回值，
 *        mesh.id 是渲染器缓存静态拓扑的键（同 id 要求 uv/索引稳定）；
 *        帧边界由适配器调 `beginFrame/endFrame`（调用方不要再手动调，会双重清屏）。
 *
 *   B 通用 sink（SINK_MODE.GENERIC）
 *      function 或 `{submitMesh()}` 的任意对象（自研/远端渲染器、测试替身）
 *      → positions 是**模型单位**（各适配器的语义见 docs/GPU_BACKENDS.md §3），
 *        texture 是图片对象本身；beginFrame/endFrame 可选。
 *
 * ── 坐标约定 ────────────────────────────────────────────────────────────
 *   本文件的 `matrixToNdc(m, w, h)` 把「**CSS 像素、y 向下**的仿射矩阵 m」换成
 *   「局部坐标 → NDC」的仿射矩阵，换算就是两行：
 *       nx = 2*px/w - 1        ny = 1 - 2*py/h
 *   `deviceMatrixToNdc(m, w, h, dpr)` 是给「矩阵里已经乘过 dpr（设备像素）」的
 *   适配器（spine 沿用 Canvas2D 的 `setTransform(dpr…)` 口径）用的：先把 m 除以 dpr
 *   还原成 CSS 像素，再套同一个公式。**不要**自己再翻一次 y、也不要自己乘 dpr。
 *
 * ── 热路径纪律（docs/PERF_KIRIN.md §9）────────────────────────────────────
 *   适配器每帧复用自己的 mesh 命令对象 / 位置缓冲 / frameInfo；本文件只在
 *   「新几何 / 新 sink / 新贴图」时分配，稳态帧里 `begin/end/texture/submit/frameInfo`
 *   都不产生新对象。
 */

/** sink 形态（与 live2d.js 的识别结果同名，方便跨后端统一日志/文档） */
export const SINK_MODE = Object.freeze({
  DIRECT: 'direct',
  GENERIC: 'generic',
});

/**
 * 混合模式编号 —— 必须与 `src/render/webgl.js` 的 `BLEND` / docs/WEBGL_RENDERER.md §3.6 一致。
 * 这里不 import webgl.js：本文件要能单独给通用 sink 用，且常量是 4 个数字，重复定义
 * 比隐式依赖安全（有 test/webgl.mjs 与 test/gpu-adapters.mjs 两侧钉住）。
 */
export const BLEND_ID = Object.freeze({
  NORMAL: 0,
  ADD: 1,
  MULTIPLY: 2,
  SCREEN: 3,
});

/**
 * 查表用对象：**null 原型**。
 * 为什么不用对象字面量：`OP_TO_BLEND['constructor']` / `['__proto__']` / `['toString']`
 * 会穿透到 Object.prototype 上（返回函数/对象），于是 `blendIdFromOp('constructor')` 不是 -1
 * 而是一个函数 → 适配器把它写进 `cmd.blend` → 渲染器的混合分发拿到非数字。
 * 资产里的混合名来自 JSON，属于不可信输入，必须当作「未知 → -1」处理。
 * @param {object} entries
 * @returns {object} 冻结的 null 原型查表
 */
export function frozenLookup(entries) {
  const table = Object.create(null);
  for (const key of Object.keys(entries)) table[key] = entries[key];
  return Object.freeze(table);
}

/**
 * 原型安全查表（配 frozenLookup() 建的表用）：未命中返回 fallback。
 * 资产 JSON 里的枚举名是不可信输入：'constructor' / '__proto__' / 'toString' 等
 * Object.prototype 键不能命中；key 的归一化（trim/小写/去分隔符）由调用方先做完。
 * @param {object} table frozenLookup() 建的表
 * @param {any} key
 * @param {any} [fallback=-1]
 */
export function lookupFrozen(table, key, fallback = -1) {
  if (typeof key !== 'string' || key === '') return fallback;
  const value = table[key];
  return value === undefined ? fallback : value;
}

/** Canvas2D `globalCompositeOperation` → 渲染器混合编号；不认识返回 -1 */
const OP_TO_BLEND = frozenLookup({
  'source-over': BLEND_ID.NORMAL,
  'lighter': BLEND_ID.ADD,
  'multiply': BLEND_ID.MULTIPLY,
  'screen': BLEND_ID.SCREEN,
});

/** 后端自己的混合名 → 渲染器混合编号；不认识返回 -1 */
const NAME_TO_BLEND = frozenLookup({
  normal: BLEND_ID.NORMAL,
  none: BLEND_ID.NORMAL,
  add: BLEND_ID.ADD,
  additive: BLEND_ID.ADD,
  plus: BLEND_ID.ADD,
  glow: BLEND_ID.ADD,
  lineardodge: BLEND_ID.ADD,
  multiply: BLEND_ID.MULTIPLY,
  multiplicative: BLEND_ID.MULTIPLY,
  screen: BLEND_ID.SCREEN,
});

/**
 * Canvas2D 合成操作 → 渲染器混合编号。
 * 渲染器只支持 normal/additive/multiply/screen 四种；其余（darken/overlay/…）
 * 返回 -1，调用方回退 NORMAL 并计数（不要静默画错）。
 * @param {string} op
 * @returns {number} 0..3，或 -1（不支持）
 */
export function blendIdFromOp(op) {
  if (typeof op !== 'string') return -1;
  const v = OP_TO_BLEND[op.trim().toLowerCase()];
  return v === undefined ? -1 : v;
}

/**
 * 后端命名的混合模式 → 渲染器混合编号。
 * @param {string} name 例如 spine 的 'additive' / inochi 的 'glow'
 * @returns {number} 0..3，或 -1（不支持）
 */
export function blendIdFromName(name) {
  if (typeof name !== 'string') return -1;
  const v = NAME_TO_BLEND[name.trim().toLowerCase()];
  return v === undefined ? -1 : v;
}

/**
 * sink 形态识别（与 live2d.js 的指纹一致：**registerTexture + beginFrame 同时存在**）。
 * @param {any} sink
 * @returns {'direct'|'generic'|null} null = 不能当 sink 用（调用方应抛可读错误）
 */
export function sinkModeOf(sink) {
  if (!sink) return null;
  const hasSubmit = typeof sink === 'function' || typeof sink.submitMesh === 'function';
  if (!hasSubmit) return null;
  if (typeof sink !== 'function'
    && typeof sink.registerTexture === 'function'
    && typeof sink.beginFrame === 'function') {
    return SINK_MODE.DIRECT;
  }
  return SINK_MODE.GENERIC;
}

/**
 * 校验 sink 并给出**可读错误**（错误信息要能让宿主知道该传什么）。
 * @param {string} label 例如 'ImageAdapter'
 * @param {any} sink
 * @returns {'direct'|'generic'}
 */
export function assertSink(label, sink) {
  const mode = sinkModeOf(sink);
  if (!mode) {
    throw new Error(`${label}.submitMesh: sink 必须是函数或带 submitMesh() 的渲染器对象`);
  }
  return mode;
}

/** 图片尺寸（优先 naturalWidth/naturalHeight，覆盖 HTMLImageElement） */
export function imageSizeOf(image) {
  if (!image || typeof image !== 'object') return { width: 0, height: 0 };
  const width = Number(image.naturalWidth || image.width || 0);
  const height = Number(image.naturalHeight || image.height || 0);
  return {
    width: Number.isFinite(width) && width > 0 ? width : 0,
    height: Number.isFinite(height) && height > 0 ? height : 0,
  };
}

/**
 * 图片是否已经可以上传（HTMLImageElement 解码完成前 width=0 → 必须跳过而不是画黑块）。
 * @param {any} image
 */
export function isImageReady(image) {
  const size = imageSizeOf(image);
  return size.width > 0 && size.height > 0;
}

/**
 * 「CSS 像素、y 向下」仿射矩阵 → 「局部 → NDC」仿射矩阵。
 *
 * 输入 m = [a,b,c,d,e,f]（x' = a*x + c*y + e；y' = b*x + d*y + f，与 Canvas2D setTransform 同序），
 * 输出同样 6 元组，语义是：
 *   nx = A*x + C*y + E
 *   ny = B*x + D*y + F
 * 推导：px = a*x + c*y + e → nx = 2*px/w - 1；py = b*x + d*y + f → ny = 1 - 2*py/h。
 *
 * @param {ArrayLike<number>} m 6 元组
 * @param {number} width CSS 像素宽
 * @param {number} height CSS 像素高
 * @param {ArrayLike<number>} [out] 复用缓冲（热路径务必传，长度 6）
 * @returns {Array|Float32Array|null} 6 元组；入参非法返回 null（调用方跳过 + 计数）
 */
export function matrixToNdc(m, width, height, out) {
  if (!m || m.length < 6 || !(width > 0) || !(height > 0)) return null;
  for (let i = 0; i < 6; i++) if (!Number.isFinite(m[i])) return null;
  // 默认用 Float64Array：调用方省略 out 时也别把 2/w 之类的常量降到 float32 精度
  const target = out || new Float64Array(6);
  const sx = 2 / width;
  const sy = 2 / height;
  target[0] = m[0] * sx;
  target[1] = -m[1] * sy;
  target[2] = m[2] * sx;
  target[3] = -m[3] * sy;
  target[4] = m[4] * sx - 1;
  target[5] = 1 - m[5] * sy;
  return target;
}

/** deviceMatrixToNdc 的内部临时矩阵（模块级复用：不做每帧分配） */
const tempMatrix = new Float64Array(6);

/**
 * 「设备像素、y 向下」仿射矩阵 → 「局部 → NDC」：先除以 dpr 还原 CSS 像素再套公式。
 * 给 spine 这种沿用 Canvas2D `setTransform(scale*dpr, …, ox*dpr, oy*dpr)` 口径的适配器。
 */
export function deviceMatrixToNdc(m, width, height, dpr, out) {
  const k = dpr > 0 && Number.isFinite(dpr) ? dpr : 1;
  if (!m || m.length < 6) return null;
  const css = tempMatrix;
  css[0] = m[0] / k;
  css[1] = m[1] / k;
  css[2] = m[2] / k;
  css[3] = m[3] / k;
  css[4] = m[4] / k;
  css[5] = m[5] / k;
  return matrixToNdc(css, width, height, out);
}

/**
 * 用仿射矩阵变换一串二维点（就地写入 out）。源和目标可以是同一块内存。
 * @param {Float32Array} src 顶点 x,y 交错
 * @param {ArrayLike<number>} m 6 元组（"局部 → 目标"）
 * @param {Float32Array} out 等长输出
 */
export function transformPoints2D(src, m, out) {
  if (!src || !out || !m || m.length < 6) return out;
  const n = src.length < out.length ? src.length : out.length;
  const a = m[0];
  const b = m[1];
  const c = m[2];
  const d = m[3];
  const e = m[4];
  const f = m[5];
  for (let i = 0; i + 1 < n; i += 2) {
    const x = src[i];
    const y = src[i + 1];
    out[i] = a * x + c * y + e;
    out[i + 1] = b * x + d * y + f;
  }
  return out;
}

/**
 * sink 是否具备**真深度缓冲**（3D 后端用它决定走 GPU 深度还是退回 CPU 画家排序）。
 *
 * 判据只有一个：渲染器自己的能力协商结果 `capabilities.depth === true`
 * （由 `src/render/webgl.js` 在 `_init` 里探测：上下文有深度位 + 着色器有 a_depth + 入口齐全）。
 * 通用 sink（函数 / 只有 submitMesh 的对象 / 测试替身）一律视为**没有**深度 →
 * 适配器保留 CPU 平均深度排序，行为与引入深度缓冲前一致。
 *
 * @param {any} sink
 * @returns {boolean}
 */
export function sinkSupportsDepth(sink) {
  if (!sink || typeof sink !== 'object') return false;
  const caps = sink.capabilities;
  return !!caps && caps.depth === true;
}

/**
 * 3D 世界坐标 → NDC（gltf 这类「相机 + 弱透视」后端用）。
 *
 * 与 gltf 的 `projectPoint()` 同一套公式（透视：k = focal/depth；正交：k = orthoScale），
 * 但**不产生每顶点对象**，并且把「在相机背后/太近」作为结果上报：
 * 这样的顶点无法用 2D NDC 表达（没有裁剪），调用方应整块跳过该 primitive，
 * 而不是写一个假坐标把三角形拉满屏幕。
 *
 * `outZ` 是**可选的逐顶点 NDC z**（[−1,1]，近小远大，配渲染器的 `depthFunc(LESS)`）：
 * 深度缓冲要的是「每个顶点的前后关系」，不是每块网格一个平均深度。
 * 映射用相机自带的 `dist` + `radius`（两者都在自动取景时算好）：
 *
 *     z = (depth − dist) / (2·radius)，再夹到 ±0.999
 *
 * 为什么这么取：`depth = dist − vz`，模型的 z 范围 ≤ 直径 2·radius，所以
 * |z| ≤ 0.5 左右——既保证**不被裁剪**（|z| < 1），又把整段深度缓冲的精度都用在
 * 模型的前后范围上（不浪费在相机到模型之间的空气上）。线性世界距离做深度键是单调的，
 * 排序正确性与透视除法无关（我们本来也不做逐三角形透视校正）。
 *
 * @param {Float32Array} positions 世界坐标 x,y,z 交错（长度 3n）
 * @param {Float32Array} out NDC x,y 交错（长度 2n）
 * @param {{center:number[],dist:number,cx:number,cy:number,focal:number,orthoScale:number,near:number,radius?:number}} camera
 * @param {boolean} orthographic
 * @param {number} width CSS 宽
 * @param {number} height CSS 高
 * @param {{ok:boolean,depth:number,vertices:number,behind:number}} result 复用结果对象
 * @param {Float32Array|null} [outZ] NDC z（长度 2n；省略 = 不写 z，2D 后端的旧行为）
 */
export function project3DToNdc(positions, out, camera, orthographic, width, height, result, outZ) {
  const res = result || { ok: false, depth: 0, vertices: 0, behind: 0 };
  res.ok = false;
  res.depth = 0;
  res.vertices = 0;
  res.behind = 0;
  if (!positions || !out || !camera || !(width > 0) || !(height > 0)) return res;
  const center = camera.center;
  if (!center || center.length < 3) return res;
  const vertexCount = Math.min((positions.length / 3) | 0, (out.length / 2) | 0);
  if (vertexCount <= 0) return res;

  const cx0 = center[0];
  const cy0 = center[1];
  const cz0 = center[2];
  const dist = camera.dist;
  const near = camera.near > 0 ? camera.near : 1e-5;
  const halfW = width / 2;
  const halfH = height / 2;
  const focal = camera.focal;
  const orthoScale = camera.orthoScale;
  const invHalfW = 1 / halfW;
  const invHalfH = 1 / halfH;
  // 深度键的归一化尺度（见函数注释）：模型直径 2·radius ⇒ z ∈ ≈[−0.5, 0.5]
  const zRadius = Number(camera.radius) > 1e-6 ? Number(camera.radius) : 1;
  const invZSpan = 1 / (zRadius * 2);
  let depthSum = 0;
  let count = 0;
  let behind = 0;
  let finite = true;

  for (let v = 0; v < vertexCount; v++) {
    const o = v * 3;
    const vx = positions[o] - cx0;
    const vy = positions[o + 1] - cy0;
    const vz = positions[o + 2] - cz0;
    const depth = dist - vz;
    if (!(depth > near) || !Number.isFinite(depth)) {
      behind++;
      out[v * 2] = 0;
      out[v * 2 + 1] = 0;
      if (outZ) outZ[v] = 0;
      continue;
    }
    let px;
    let py;
    if (orthographic) {
      px = camera.cx + vx * orthoScale;
      py = camera.cy - vy * orthoScale;
    } else {
      const k = focal / depth;
      px = camera.cx + vx * k;
      py = camera.cy - vy * k;
    }
    if (!Number.isFinite(px) || !Number.isFinite(py)) {
      behind++;
      finite = false;
      out[v * 2] = 0;
      out[v * 2 + 1] = 0;
      if (outZ) outZ[v] = 0;
      continue;
    }
    // CSS 像素（y 向下）→ NDC：nx = px/halfW - 1，ny = 1 - py/halfH
    out[v * 2] = px * invHalfW - 1;
    out[v * 2 + 1] = 1 - py * invHalfH;
    if (outZ) {
      // NDC z：近小远大（与 gl.depthFunc(LESS) 配套）；夹住保证不被近/远平面裁掉
      let z = (depth - dist) * invZSpan;
      if (z < -0.999) z = -0.999;
      else if (z > 0.999) z = 0.999;
      outZ[v] = z;
    }
    depthSum += depth;
    count++;
  }

  res.vertices = count;
  res.behind = behind;
  res.depth = count > 0 ? depthSum / count : 0;
  res.ok = finite && behind === 0 && count === vertexCount;
  return res;
}

/**
 * 解析 CSS 颜色字符串 → [r,g,b,a]（0..1）。只认 #rgb / #rrggbb / #rrggbbaa /
 * rgb() / rgba()；不认识返回 null（调用方按「不设清屏色」处理，不猜）。
 * @param {any} color
 * @returns {number[]|null}
 */
export function parseCssColor(color) {
  if (typeof color !== 'string') return null;
  const text = color.trim().toLowerCase();
  if (!text) return null;
  if (text.charCodeAt(0) === 35) { // '#'
    const body = text.slice(1);
    if (/^[0-9a-f]{3}$/.test(body)) {
      return [
        parseInt(body[0] + body[0], 16) / 255,
        parseInt(body[1] + body[1], 16) / 255,
        parseInt(body[2] + body[2], 16) / 255,
        1,
      ];
    }
    if (/^[0-9a-f]{6}$/.test(body)) {
      return [
        parseInt(body.slice(0, 2), 16) / 255,
        parseInt(body.slice(2, 4), 16) / 255,
        parseInt(body.slice(4, 6), 16) / 255,
        1,
      ];
    }
    if (/^[0-9a-f]{8}$/.test(body)) {
      return [
        parseInt(body.slice(0, 2), 16) / 255,
        parseInt(body.slice(2, 4), 16) / 255,
        parseInt(body.slice(4, 6), 16) / 255,
        parseInt(body.slice(6, 8), 16) / 255,
      ];
    }
    return null;
  }
  const fn = /^rgba?\(([^)]+)\)$/.exec(text);
  if (!fn) return null;
  const parts = fn[1].split(',').map((s) => Number(s.trim()));
  if (parts.length < 3 || parts.length > 4) return null;
  if (!parts.every((v) => Number.isFinite(v))) return null;
  const to01 = (v) => (v > 1 ? v / 255 : v);
  return [
    Math.min(1, Math.max(0, to01(parts[0]))),
    Math.min(1, Math.max(0, to01(parts[1]))),
    Math.min(1, Math.max(0, to01(parts[2]))),
    parts.length === 4 ? Math.min(1, Math.max(0, parts[3])) : 1,
  ];
}

/** 桥接实例序号：贴图 key 前缀用它，保证两个适配器实例不会互相顶掉纹理 */
let bridgeSequence = 0;

/**
 * 一个适配器持有一个 bridge（构造时 new，load 时 `reset()`）。
 *
 * 用法（适配器内部）：
 * ```js
 * const mode = bridge.resolve(sink);          // 'direct' | 'generic'；非法 sink 抛可读错误
 * bridge.begin(this._frameInfo, this._clearColor); // 内部按模式调 beginFrame / resize
 * for (每个可见几何) {
 *   const texture = bridge.texture(mode, img);     // 直连：纹理记录；通用：图片对象
 *   if (!texture) { bridge.frame.skippedNoTexture++; continue; }
 *   const cmd = this._meshCmd;                     // 适配器复用的同一个对象
 *   cmd.texture = texture; ...
 *   bridge.submit(mode, cmd);                      // 直连返回渲染器是否接收
 * }
 * bridge.end(mode, this.stats);
 * ```
 */
export class AdapterBridge {
  /** @param {string} name 适配器名（'image'/'spine'/'inochi'/'gltf'），用于错误信息与纹理 key */
  constructor(name) {
    this.name = typeof name === 'string' && name ? name : 'adapter';
    this.id = ++bridgeSequence;
    this._sink = null;
    this._mode = null;
    /** 图片对象 → 纹理记录（直连模式用；同一张图只注册一次） */
    this._textures = new Map();
    /** 纯色 → 纹理记录（gltf 的材质平涂用） */
    this._solids = new Map();
    this._nextTexture = 0;
    this._sizeW = 0;
    this._sizeH = 0;
    this._sizeDpr = 0;
    /** 累计 registerTexture 成功次数（getInfo/测试可见） */
    this.registrations = 0;
    /** 每帧计数（begin() 清零；与适配器自己的 stats 分开，免得污染 Canvas2D 口径） */
    this.frame = {
      meshes: 0,
      triangles: 0,
      textures: 0,
      rejected: 0,
      skippedUnloaded: 0,
      skippedNoTexture: 0,
      skippedUnsupported: 0,
      blendFallbacks: 0,
      textureFailures: 0,
      frames: 0,
    };
  }

  /** 当前 sink（只读，调试用） */
  get sink() {
    return this._sink;
  }

  /** 当前模式（'direct' | 'generic' | null） */
  get mode() {
    return this._mode;
  }

  /** 换模型/换装时清掉贴图缓存（渲染器的纹理是按 key 缓存的，同 key 不会重传） */
  reset() {
    this._textures.clear();
    this._solids.clear();
    this._sizeW = 0;
    this._sizeH = 0;
    this._sizeDpr = 0;
  }

  /**
   * 识别并锁定本帧 sink。
   * sink 变了（换了渲染器）→ 清贴图缓存（新渲染器不认识旧记录）；尺寸变化 → 重注册。
   * @param {any} sink
   * @returns {'direct'|'generic'}
   */
  resolve(sink) {
    const mode = assertSink(this.name, sink);
    if (sink !== this._sink) {
      this._sink = sink;
      this.reset();
    }
    this._mode = mode;
    return mode;
  }

  /**
   * 开始一帧。
   *  - 直连：按需 `sink.resize(cssW, cssH, dpr)`，再 `beginFrame({clearColor, clear:true})`；
   *  - 通用：`sink.beginFrame(info)`（可选）。
   * @param {{width:number,height:number,dpr:number}} info 本帧视口信息（适配器复用的对象）
   * @param {number[]|null} clearColor 直连模式的清屏色（[r,g,b,a] 0..1；null = 不设）
   */
  begin(info, clearColor) {
    const f = this.frame;
    f.meshes = 0;
    f.triangles = 0;
    f.textures = 0;
    f.rejected = 0;
    f.skippedUnloaded = 0;
    f.skippedNoTexture = 0;
    f.skippedUnsupported = 0;
    f.blendFallbacks = 0;
    f.textureFailures = 0;
    f.frames++;
    const sink = this._sink;
    if (!sink || !info) return;
    if (this._mode === SINK_MODE.DIRECT) {
      const width = Number(info.width) || 0;
      const height = Number(info.height) || 0;
      const dpr = Number(info.dpr) > 0 ? Number(info.dpr) : 1;
      if (typeof sink.resize === 'function'
        && (width !== this._sizeW || height !== this._sizeH || dpr !== this._sizeDpr)) {
        this._sizeW = width;
        this._sizeH = height;
        this._sizeDpr = dpr;
        sink.resize(width, height, dpr);
      }
      if (clearColor && clearColor.length >= 4) {
        sink.beginFrame({ clearColor, clear: true });
      } else {
        sink.beginFrame({ clear: true });
      }
      return;
    }
    if (typeof sink.beginFrame === 'function') sink.beginFrame(info);
  }

  /**
   * 结束一帧（直连 `sink.endFrame()`；通用 `sink.endFrame(stats)`，两者都可选）。
   * @param {object} [stats] 适配器的 stats（通用 sink 的只读视图）
   */
  end(stats) {
    const sink = this._sink;
    if (!sink) return;
    if (typeof sink === 'function') return;
    if (this._mode === SINK_MODE.DIRECT) {
      if (typeof sink.endFrame === 'function') sink.endFrame();
      return;
    }
    if (typeof sink.endFrame === 'function') sink.endFrame(stats);
  }

  /**
   * 提交一条 mesh。
   * @param {object} cmd 适配器复用的 mesh 命令对象
   * @returns {boolean} 直连：渲染器是否接受（false = 被剔除/拒绝）；通用：true
   */
  submit(cmd) {
    const sink = this._sink;
    if (!sink) return false;
    if (this._mode === SINK_MODE.DIRECT) {
      const accepted = sink.submitMesh(cmd);
      if (accepted === false) {
        this.frame.rejected++;
        return false;
      }
      this.frame.meshes++;
      this.frame.triangles += (cmd.indexCount >>> 0) / 3 || 0;
      return true;
    }
    this.frame.meshes++;
    this.frame.triangles += (cmd.indexCount >>> 0) / 3 || 0;
    if (typeof sink === 'function') {
      sink(cmd);
      return true;
    }
    sink.submitMesh(cmd);
    return true;
  }

  /**
   * 取贴图。
   *  - 通用模式 → 原样返回图片对象（sink 自己上传/缓存）；
   *  - 直连模式 → `registerTexture(name-id-tex-N, image)` 一次，之后返回纹理记录。
   * 图片没准备好 / 上传失败 → null（调用方计数并跳过，不静默画黑块）。
   * @param {'direct'|'generic'} mode
   * @param {any} image
   * @param {{filter?:'linear'|'nearest'}} [options]
   * @returns {any|null}
   */
  texture(mode, image, options) {
    if (!image) {
      this.frame.skippedUnloaded++;
      return null;
    }
    if (!isImageReady(image)) {
      this.frame.skippedUnloaded++;
      return null;
    }
    if (mode === SINK_MODE.GENERIC) return image;
    const cached = this._textures.get(image);
    if (cached !== undefined) return cached;
    const sink = this._sink;
    if (!sink || typeof sink.registerTexture !== 'function') {
      this.frame.textureFailures++;
      return null;
    }
    const key = `${this.name}-${this.id}-tex-${this._nextTexture++}`;
    let record = null;
    try {
      record = sink.registerTexture(key, image, options || { filter: 'linear' });
    } catch {
      record = null;
    }
    if (!record) {
      // 不缓存失败：下一帧（比如图片解码完成）允许重试
      this.frame.textureFailures++;
      return null;
    }
    this._textures.set(image, record);
    this.registrations++;
    this.frame.textures++;
    return record;
  }

  /**
   * 1×1 纯色贴图（gltf 的材质平涂用；Canvas2D 的逐三角形明暗在 GPU 路径不还原，
   * 见 docs/GPU_BACKENDS.md §5）。缓存键 = 8bit RGB。
   *  - 直连：注册一次 1×1 RGBA 裸数据，返回纹理记录；
   *  - 通用：返回 null（通用 sink 没有「颜色」通道，mesh.texture 允许为 null = 白）。
   * @param {'direct'|'generic'} mode
   * @param {number} r 0..1
   * @param {number} g 0..1
   * @param {number} b 0..1
   * @returns {any|null}
   */
  solidTexture(mode, r, g, b) {
    if (mode === SINK_MODE.GENERIC) return null;
    const ri = Math.round(Math.min(1, Math.max(0, r)) * 255);
    const gi = Math.round(Math.min(1, Math.max(0, g)) * 255);
    const bi = Math.round(Math.min(1, Math.max(0, b)) * 255);
    const colorKey = (ri << 16) | (gi << 8) | bi;
    const cached = this._solids.get(colorKey);
    if (cached !== undefined) return cached;
    const sink = this._sink;
    if (!sink || typeof sink.registerTexture !== 'function') {
      this.frame.textureFailures++;
      return null;
    }
    const key = `${this.name}-${this.id}-solid-${colorKey}`;
    // alpha 固定 255：透明度走 mesh.opacity（渲染器把它写 alpha 流），贴图不再带 alpha
    const data = new Uint8Array([ri, gi, bi, 255]);
    let record = null;
    try {
      record = sink.registerTexture(key, { width: 1, height: 1, data }, { filter: 'nearest' });
    } catch {
      record = null;
    }
    if (!record) {
      this.frame.textureFailures++;
      return null;
    }
    this._solids.set(colorKey, record);
    this.registrations++;
    this.frame.textures++;
    return record;
  }

  /** 本帧统计快照（测试/日志用；返回新对象，不进热路径） */
  getFrameStats() {
    const f = this.frame;
    return {
      name: this.name,
      mode: this._mode,
      frames: f.frames,
      meshes: f.meshes,
      triangles: f.triangles,
      textures: f.textures,
      registrations: this.registrations,
      rejected: f.rejected,
      skippedUnloaded: f.skippedUnloaded,
      skippedNoTexture: f.skippedNoTexture,
      skippedUnsupported: f.skippedUnsupported,
      blendFallbacks: f.blendFallbacks,
      textureFailures: f.textureFailures,
    };
  }
}

export default AdapterBridge;
