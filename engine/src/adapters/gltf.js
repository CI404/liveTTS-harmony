/**
 * GltfAdapter —— 自研 glTF 2.0 / GLB **3D 后端**（解析 → 蒙皮/morph → Canvas2D 画家算法渲染）。
 *
 * 为什么自研：glTF 2.0 是 Khronos 公开规范，**不需要任何第三方运行时**；这个后端的职责
 * 是把 3D 素材接进同一条参数总线（见 `docs/DESIGN.md` §5），验证从
 * 「accessor → 节点层级世界矩阵 → 蒙皮 → morph → 相机投影 → 逐三角填充」整条链路，
 * 而不是做一个生产级 3D 渲染器（正式应用应上 WebGL，见 `docs/GLTF_RUNTIME.md` §7）。
 *
 * 硬约束（`src/core/adapter.js`）：
 *  - 构造函数零副作用（node 里直接 import 不炸）；
 *  - `update(dt, params)` 只读 params 快照，**不写回总线**；
 *  - 加载失败 / 坏容器 / 必需扩展缺失 → 抛**明确**错误，让引擎决定降级；
 *  - 运行期缺特性（贴图 / PBR / 相机动画 / 第二套权重）一律优雅降级 + 计数，
 *    并且**绝不让 NaN / Infinity 流进画布**（画家算法的每个坐标在给 ctx 前都验有限）。
 *
 * 已实现的子集（逐项声明见 `GLTF_SUPPORT`，人读版见 `docs/GLTF_RUNTIME.md` §2）：
 *  - 容器：`.gltf`（JSON 文本/对象；buffer 支持 data URI 内嵌与外部 `.bin`）与 `.glb`
 *    （magic `glTF`、version=2、chunk 0=JSON / chunk 1=BIN）；
 *  - accessor：所有 componentType、byteStride 交错、normalized 整数、sparse 稀疏覆盖；
 *  - 网格：`POSITION`/`NORMAL`/`TEXCOORD_0`/`JOINTS_0`/`WEIGHTS_0`/`indices`，
 *    TRIANGLES(4) / TRIANGLE_STRIP(5) / TRIANGLE_FAN(6)；
 *  - morph targets：`POSITION` 位移（口型/眨眼的关键），weight 可被动画与参数总线驱动；
 *  - 蒙皮：`JOINTS_0`/`WEIGHTS_0` + `skins.inverseBindMatrices` + 节点层级世界矩阵；
 *  - 动画：`translation` / `rotation`(四元数 slerp) / `scale` / `weights`，
 *    `LINEAR` + `STEP`；`CUBICSPLINE` 目前降级为 linear（TODO）；
 *  - 材质：`baseColorFactor` + `alphaMode` + `doubleSided` + `KHR_materials_unlit`
 *    （只做纯色 + 按法线简易明暗，贴图/PBR 是 TODO）。
 *
 * 坐标与单位（与 glTF 2.0 规范一致）：
 *  - **右手系、Y 轴向上、+Z 朝向观察者**；单位**米**；
 *  - Canvas2D 的 y 轴向下，投影时统一做一次 y 翻转（`sy = cy - vy * k`）。
 */
import { RendererAdapter, CAP } from '../core/adapter.js';
import {
  AdapterBridge,
  SINK_MODE,
  BLEND_ID,
  parseCssColor,
  project3DToNdc,
  sinkSupportsDepth,
} from '../render/adapter-bridge.js';

// ─────────────────────────────── 常量 ───────────────────────────────

/** GLB magic：`"glTF"` 按小端读成 uint32 */
const GLB_MAGIC = 0x46546c67;
/** GLB chunk 类型：JSON（`JSON`） */
const CHUNK_JSON = 0x4e4f534a;
/** GLB chunk 类型：BIN（`BIN\0`） */
const CHUNK_BIN = 0x004e4942;

const COMPONENT_TYPES = {
  5120: { name: 'BYTE', bytes: 1, Ctor: Int8Array, signed: true, max: 127 },
  5121: { name: 'UNSIGNED_BYTE', bytes: 1, Ctor: Uint8Array, signed: false, max: 255 },
  5122: { name: 'SHORT', bytes: 2, Ctor: Int16Array, signed: true, max: 32767 },
  5123: { name: 'UNSIGNED_SHORT', bytes: 2, Ctor: Uint16Array, signed: false, max: 65535 },
  5125: { name: 'UNSIGNED_INT', bytes: 4, Ctor: Uint32Array, signed: false, max: 4294967295 },
  5126: { name: 'FLOAT', bytes: 4, Ctor: Float32Array, signed: true, max: 1 },
};

const TYPE_COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };

/** 家具：简单方向光（世界空间，单位向量在下面归一化） */
const LIGHT_DIR = (() => {
  const v = [-0.4, 0.6, 0.8];
  const len = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
})();

/**
 * 本适配器支持的格式范围（`getInfo().support` 与文档共用同一份声明，避免文档与代码漂移）。
 * 值里的 ✅ / ⚠️ / ⏳ / ❌ 与 `docs/GLTF_RUNTIME.md` §2 的支持表一一对应。
 */
export const GLTF_SUPPORT = {
  format: {
    gltf: '✅ .gltf（JSON 文本/对象；buffer 支持 data URI 内嵌与外部 .bin）',
    glb: '✅ .glb（magic "glTF" + version 2 + JSON/BIN chunk）',
  },
  accessor: {
    componentType: '✅ BYTE/SHORT/UNSIGNED_*/FLOAT',
    type: '✅ SCALAR/VEC2/VEC3/VEC4/MAT2/MAT3/MAT4',
    byteStride: '✅ 交错 bufferView',
    normalized: '✅ 整数归一化（WEIGHTS_0 常见）',
    sparse: '✅ sparse 覆盖',
  },
  attributes: {
    POSITION: '✅ 必填；支持 KHR_mesh_quantization 的整数 POSITION',
    NORMAL: '✅ 用于明暗；缺失时按三角面法线',
    TEXCOORD_0: '✅ 解析（贴图是 TODO，暂不参与绘制）',
    JOINTS_0: '✅ 单套骨骼索引',
    WEIGHTS_0: '✅ 单套权重（内部归一化）',
    JOINTS_1: '⏳ TODO 第二套骨骼（跳过并计数）',
    COLOR_0: '⏳ TODO 顶点色',
  },
  primitive: {
    TRIANGLES: '✅ mode=4',
    TRIANGLE_STRIP: '✅ mode=5（转三角）',
    TRIANGLE_FAN: '✅ mode=6（转三角）',
    POINTS_LINES: '⏭ 不绘制（3D 验证不覆盖点/线）',
  },
  morph: {
    target_POSITION: '✅ 口型/眨眼核心；weight 可由总线驱动',
    target_NORMAL_TANGENT: '⏳ TODO（不参与法线明暗）',
    mesh_weights: '✅ mesh.weights / node.weights / 动画 weights 通道',
  },
  skinning: {
    skin: '✅ JOINTS_0/WEIGHTS_0 + inverseBindMatrices + 节点层级',
    meshNodeTransform: '✅ 按规范忽略蒙皮网格节点自身的变换',
    multipleWeights: '⏳ TODO 只取 JOINTS_0/WEIGHTS_0',
  },
  animation: {
    translation: '✅ 线性插值',
    rotation: '✅ 四元数 slerp',
    scale: '✅ 线性插值',
    weights: '✅ 逐 target 线性插值',
    LINEAR: '✅',
    STEP: '✅',
    CUBICSPLINE: '⚠️ 降级 linear（TODO）',
  },
  materials: {
    baseColorFactor: '✅ 纯色 + 法线简易明暗',
    alphaMode: '✅ OPAQUE / BLEND / MASK（无贴图时按因子）',
    doubleSided: '✅（不做背面剔除）',
    baseColorTexture: '⏳ TODO 贴图取样（无 WebGL）',
    PBR: '⏳ TODO metallic/roughness 只记录不参与',
    unlit: '✅ KHR_materials_unlit → 不做明暗',
  },
  camera: {
    camera: '⏳ TODO glTF 相机与相机动画；当前是固定自动取景（弱透视/正交）',
  },
  extensions: {
    KHR_mesh_quantization: '✅ 整数 POSITION/NORMAL/TEXCOORD',
    KHR_materials_unlit: '✅',
    KHR_draco_mesh_compression: '❌ 明确报错（压缩几何无法降级）',
    EXT_meshopt_compression: '❌ 明确报错',
    otherRequired: '❌ 未支持的 required 扩展一律明确报错',
  },
  renderer: {
    canvas2d: '画家算法：投影 → 逐三角形深度排序 → 纯色填充（仅用于验证链路）',
    webgl: '⏭ 正式应用应改用 WebGL/WebGPU，见 docs/GLTF_RUNTIME.md §7',
  },
  units: '米制 / 右手系 / Y-up（glTF 2.0 规范）',
};

/**
 * 参数总线 → morph target / 节点旋转 的**默认**绑定。
 *
 * 卡片（bundle）可以用 `params` 精确覆盖，例如：
 *   params: { mouthOpen: { target: 'mouth_open', from: 0, to: 1 } }
 *   params: { eyeBlink: { mesh: 'Face', index: 1 } }
 *   params: { lookX: { bone: 'head', axis: 'y', from: -20, to: 20 } }
 *
 * 语义：
 *  - morph：总线值归一化到 t∈[0,1] 后 `weight = lerp(from, to, t)`；
 *    `lookX/lookY` 的 -1..1 先映射成 (v+1)/2；
 *  - nodeRotation：`from/to` 是**角度**，绕节点局部轴（`axis`）旋转，右乘到基础旋转上；
 *  - `eyeBlink` 是**睁眼程度**（1 睁 / 0 闭），所以默认 `from=1, to=0` 驱动
 *    「闭眼 morph weight」= 1 时闭眼。
 */
export const DEFAULT_BINDINGS = {
  mouthOpen: {
    kind: 'morph',
    names: ['mouth', 'jaw', 'lip', '口', '嘴'],
    from: 0,
    to: 1,
  },
  eyeBlink: {
    kind: 'morph',
    names: ['eye', 'blink', 'lid', 'closed', '眼'],
    from: 1,
    to: 0,
  },
  lookX: {
    kind: 'nodeRotation',
    names: ['head', 'neck', 'root', 'spine'],
    axis: 'y',
    from: -15,
    to: 15,
  },
  lookY: {
    kind: 'nodeRotation',
    names: ['head', 'neck', 'root', 'spine'],
    axis: 'x',
    from: 10,
    to: -10,
  },
};

/** 明确报错的压缩扩展（它们改变了几何数据本身，无法像材质扩展那样降级） */
const FATAL_REQUIRED_EXTENSIONS = new Set([
  'KHR_draco_mesh_compression',
  'EXT_meshopt_compression',
  'KHR_meshopt_compression',
]);

/** 只影响外观、可以降级的扩展 */
const DEGRADABLE_REQUIRED_EXTENSIONS = new Set([
  'KHR_materials_unlit',
  'KHR_materials_emissive_strength',
  'KHR_materials_ior',
  'KHR_materials_specular',
  'KHR_materials_clearcoat',
  'KHR_materials_sheen',
  'KHR_materials_transmission',
  'KHR_materials_volume',
  'KHR_materials_iridescence',
  'KHR_materials_anisotropy',
  'KHR_texture_transform',
  'KHR_texture_basisu',
]);

// ─────────────────────────────── 小工具 ───────────────────────────────

function num(v, fallback = 0) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function clamp01(v) {
  return clamp(v, 0, 1);
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

/** 名字归一化：小写 + 去空白/下划线/连字符（启发式匹配用） */
function normName(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/[\s_\-./]+/g, '');
}

/** 转 Uint8Array（ArrayBuffer / TypedArray / number[] / node Buffer） */
function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (Array.isArray(input)) return Uint8Array.from(input);
  return null;
}

/** 小端 uint32（不依赖 DataView，先做 magic/长度这类小读取） */
function u32(bytes, off) {
  return (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0;
}

function readAscii(bytes, off, len) {
  let out = '';
  for (let i = 0; i < len && off + i < bytes.length; i++) out += String.fromCharCode(bytes[off + i]);
  return out;
}

/** UTF-8 解码（浏览器/node 都有 TextDecoder；没有时退化为 BMP 兜底） */
let _utf8Decoder = null;
function decodeUtf8(bytes) {
  if (typeof TextDecoder === 'function') {
    if (!_utf8Decoder) _utf8Decoder = new TextDecoder('utf-8');
    try {
      return _utf8Decoder.decode(bytes);
    } catch (_) {
      /* 落到下面的兜底 */
    }
  }
  let out = '';
  for (let i = 0; i < bytes.length; ) {
    const b = bytes[i++];
    if (b < 0x80) out += String.fromCharCode(b);
    else if (b < 0xe0) out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[i++] & 0x3f));
    else out += String.fromCharCode(((b & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f));
  }
  return out;
}

const BASE64_TABLE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** base64 → bytes（data URI；纯 JS，不依赖 atob/Buffer） */
function decodeBase64(str) {
  const clean = String(str).replace(/[^A-Za-z0-9+/=]/g, '');
  const out = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '=') break;
    const idx = BASE64_TABLE.indexOf(ch);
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

/** data URI → bytes（glTF 内嵌 buffer 的常见形态） */
function decodeDataUri(uri) {
  const comma = uri.indexOf(',');
  if (comma < 0) throw new Error('[gltf] 非法 data URI：缺少逗号');
  const header = uri.slice(0, comma);
  const payload = uri.slice(comma + 1);
  if (/;base64/i.test(header)) return decodeBase64(payload);
  // 非 base64 data URI 很少见，按百分号编码解（UTF-8 编码回字节）
  const bytes = [];
  const utf8 = (cp) => {
    if (cp < 0x80) bytes.push(cp);
    else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  };
  for (let i = 0; i < payload.length; i++) {
    const ch = payload[i];
    if (ch === '%') {
      const hex = payload.slice(i + 1, i + 3);
      const v = parseInt(hex, 16);
      if (Number.isInteger(v)) {
        bytes.push(v);
        i += 2;
        continue;
      }
    }
    const cp = payload.codePointAt(i);
    utf8(cp);
    if (cp > 0xffff) i++;
  }
  return Uint8Array.from(bytes);
}

function parseJsonText(text, label) {
  let body = String(text).replace(/^\uFEFF/, '');
  try {
    return JSON.parse(body);
  } catch (e) {
    const preview = body.slice(0, 60).replace(/\s+/g, ' ');
    throw new Error(`[gltf] ${label} 不是合法 JSON：${e.message}（开头 "${preview}"）`);
  }
}

/**
 * 诊断收集器：warnings 里只留第一条同类信息（避免几千个顶点 × 一条告警刷爆日志），
 * counts 里保留真实出现次数，便于 UI 显示「本模型有 12 个不支持的图元」。
 */
class Diag {
  constructor() {
    this.warnings = [];
    this.counts = Object.create(null);
    this.total = 0;
    this._seen = new Set();
  }

  warn(message) {
    this.total++;
    if (this.warnings.length >= 40 || this._seen.has(message)) return;
    this._seen.add(message);
    this.warnings.push(String(message));
  }

  once(key, message) {
    if (this._seen.has(`once:${key}`)) return;
    this._seen.add(`once:${key}`);
    this.warn(message);
  }

  count(key, n = 1) {
    this.counts[key] = (this.counts[key] || 0) + n;
  }
}

// ─────────────────────────────── 四元数 ───────────────────────────────

function quatNormalize(q) {
  const len = Math.sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]);
  if (!(len > 1e-12)) return [0, 0, 0, 1];
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
}

/** a ⊗ b（先转 a 再转 b 的语义；glTF 四元数顺序 x,y,z,w） */
function quatMultiply(a, b) {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

function quatFromAxisAngle(axis, radians) {
  const len = Math.hypot(axis[0], axis[1], axis[2]);
  if (!(len > 1e-12)) return [0, 0, 0, 1];
  const half = radians / 2;
  const s = Math.sin(half) / len;
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(half)];
}

/** 球面线性插值（rotation 通道按规范必须用 slerp，不能直接 lerp quat） */
function quatSlerp(a, b, t) {
  let ax = a[0], ay = a[1], az = a[2], aw = a[3];
  let bx = b[0], by = b[1], bz = b[2], bw = b[3];
  let cosom = ax * bx + ay * by + az * bz + aw * bw;
  if (cosom < 0) {
    cosom = -cosom;
    bx = -bx; by = -by; bz = -bz; bw = -bw;
  }
  let s0;
  let s1;
  if (1 - cosom > 1e-6) {
    const omega = Math.acos(Math.min(1, cosom));
    const sinom = Math.sin(omega);
    s0 = Math.sin((1 - t) * omega) / sinom;
    s1 = Math.sin(t * omega) / sinom;
  } else {
    s0 = 1 - t;
    s1 = t;
  }
  return quatNormalize([s0 * ax + s1 * bx, s0 * ay + s1 * by, s0 * az + s1 * bz, s0 * aw + s1 * bw]);
}

// ─────────────────────────────── 4×4 矩阵（列主序，与 glTF 一致） ───────────────────────────────

function m4Identity() {
  const m = new Float64Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  return m;
}

/** out = a × b（先 b 后 a 的列主序乘法） */
function m4Multiply(a, b) {
  const out = new Float64Array(16);
  for (let c = 0; c < 4; c++) {
    const b0 = b[c * 4];
    const b1 = b[c * 4 + 1];
    const b2 = b[c * 4 + 2];
    const b3 = b[c * 4 + 3];
    out[c * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[c * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[c * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[c * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

/** T × R × S → mat4（列主序） */
function m4Compose(translation, rotation, scale) {
  const tx = translation[0], ty = translation[1], tz = translation[2];
  const qx = rotation[0], qy = rotation[1], qz = rotation[2], qw = rotation[3];
  const sx = scale[0], sy = scale[1], sz = scale[2];
  const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
  const xx = qx * x2, xy = qx * y2, xz = qx * z2;
  const yy = qy * y2, yz = qy * z2, zz = qz * z2;
  const wx = qw * x2, wy = qw * y2, wz = qw * z2;
  const m = new Float64Array(16);
  m[0] = (1 - (yy + zz)) * sx;
  m[1] = (xy + wz) * sx;
  m[2] = (xz - wy) * sx;
  m[3] = 0;
  m[4] = (xy - wz) * sy;
  m[5] = (1 - (xx + zz)) * sy;
  m[6] = (yz + wx) * sy;
  m[7] = 0;
  m[8] = (xz + wy) * sz;
  m[9] = (yz - wx) * sz;
  m[10] = (1 - (xx + yy)) * sz;
  m[11] = 0;
  m[12] = tx;
  m[13] = ty;
  m[14] = tz;
  m[15] = 1;
  return m;
}

/** 3×3 上左子块的行列式（判断镜像/负缩放） */
function m3Determinant(m) {
  return m[0] * (m[5] * m[10] - m[6] * m[9])
    - m[1] * (m[4] * m[10] - m[6] * m[8])
    + m[2] * (m[4] * m[9] - m[5] * m[8]);
}

/** 4×4 求逆（仿射矩阵即可；奇异返回 null） */
function m4Invert(m) {
  const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3];
  const a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7];
  const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11];
  const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];

  const b00 = a00 * a11 - a01 * a10;
  const b01 = a00 * a12 - a02 * a10;
  const b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11;
  const b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30;
  const b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31;
  const b10 = a21 * a33 - a23 * a31;
  const b11 = a22 * a33 - a23 * a32;

  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!det || !Number.isFinite(det)) return null;
  det = 1 / det;

  const out = new Float64Array(16);
  out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det;
  out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det;
  out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det;
  out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det;
  out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det;
  out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det;
  out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det;
  out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det;
  out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det;
  out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det;
  out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det;
  out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det;
  out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det;
  out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det;
  out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det;
  out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det;
  return out;
}

/** 变换一个点（w=1，忽略透视除法；glTF 节点矩阵都是仿射） */
function m4TransformPoint(m, x, y, z) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

/** 仿射矩阵 → { translation, rotation(quat), scale }（节点 `matrix` 支持；含镜像时仅记录告警） */
function m4Decompose(m) {
  const translation = [m[12], m[13], m[14]];
  let sx = Math.hypot(m[0], m[1], m[2]);
  const sy = Math.hypot(m[4], m[5], m[6]);
  const sz = Math.hypot(m[8], m[9], m[10]);
  const det = m3Determinant(m);
  if (det < 0) sx = -sx;
  const isx = sx !== 0 ? 1 / sx : 0;
  const isy = sy !== 0 ? 1 / sy : 0;
  const isz = sz !== 0 ? 1 / sz : 0;
  const sm11 = m[0] * isx, sm12 = m[4] * isy, sm13 = m[8] * isz;
  const sm21 = m[1] * isx, sm22 = m[5] * isy, sm23 = m[9] * isz;
  const sm31 = m[2] * isx, sm32 = m[6] * isy, sm33 = m[10] * isz;

  let qx = 0, qy = 0, qz = 0, qw = 1;
  const trace = sm11 + sm22 + sm33;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2;
    qw = 0.25 * s;
    qx = (sm32 - sm23) / s;
    qy = (sm13 - sm31) / s;
    qz = (sm21 - sm12) / s;
  } else if (sm11 > sm22 && sm11 > sm33) {
    const s = Math.sqrt(1 + sm11 - sm22 - sm33) * 2;
    qw = (sm32 - sm23) / s;
    qx = 0.25 * s;
    qy = (sm12 + sm21) / s;
    qz = (sm13 + sm31) / s;
  } else if (sm22 > sm33) {
    const s = Math.sqrt(1 + sm22 - sm11 - sm33) * 2;
    qw = (sm13 - sm31) / s;
    qx = (sm12 + sm21) / s;
    qy = 0.25 * s;
    qz = (sm23 + sm32) / s;
  } else {
    const s = Math.sqrt(1 + sm33 - sm11 - sm22) * 2;
    qw = (sm21 - sm12) / s;
    qx = (sm13 + sm31) / s;
    qy = (sm23 + sm32) / s;
    qz = 0.25 * s;
  }

  return {
    translation,
    rotation: quatNormalize([qx, qy, qz, qw]),
    scale: [sx, sy, sz],
  };
}

/** 矩阵工具（导出给测试/调试用；渲染内部也走同一套，避免两份实现漂移） */
export const mat4 = {
  identity: m4Identity,
  multiply: m4Multiply,
  compose: m4Compose,
  invert: m4Invert,
  decompose: m4Decompose,
  transformPoint: m4TransformPoint,
  determinant3: m3Determinant,
};

/** 四元数工具（导出给测试/调试用） */
export const quat = {
  normalize: quatNormalize,
  multiply: quatMultiply,
  fromAxisAngle: quatFromAxisAngle,
  slerp: quatSlerp,
};

// ─────────────────────────────── GLB 容器 ───────────────────────────────

/**
 * 解析 GLB 二进制容器。
 *
 * 布局（glTF 2.0 §4.4，小端）：
 *   header: uint32 magic("glTF") + uint32 version(=2) + uint32 length
 *   chunk : uint32 chunkLength + uint32 chunkType + payload[chunkLength]
 *           第 0 块必须是 JSON（0x4E4F534A），第 1 块可以是 BIN（0x004E4942）。
 *
 * @param {ArrayBuffer|Uint8Array|number[]} source
 * @param {{diag?:Diag}} [options]
 * @returns {{json:object, bin:Uint8Array|null, version:number, length:number, chunks:Array, diag:Diag}}
 */
export function parseGlb(source, options = {}) {
  const diag = options.diag instanceof Diag ? options.diag : new Diag();
  const bytes = toBytes(source);
  if (!bytes) throw new Error('[gltf] parseGlb 需要 ArrayBuffer / Uint8Array / Buffer');
  if (bytes.length < 12) throw new Error(`[gltf] GLB 文件过短（${bytes.length} 字节 < 12 字节头部）`);

  const magic = u32(bytes, 0);
  if (magic !== GLB_MAGIC) {
    throw new Error(`[gltf] 不是 GLB：魔数应为 "glTF"，实际 "${readAscii(bytes, 0, 4).replace(/[^\x20-\x7e]/g, '.')}"`);
  }
  const version = u32(bytes, 4);
  if (version !== 2) throw new Error(`[gltf] 只支持 GLB version 2，实际 ${version}`);

  const totalLength = u32(bytes, 8);
  if (totalLength < 20) throw new Error(`[gltf] GLB 声明长度 ${totalLength} 过短（至少需要 12 字节头 + 1 个 chunk 头）`);
  if (totalLength > bytes.length) {
    throw new Error(`[gltf] GLB 声明长度 ${totalLength} 超过实际 ${bytes.length}（文件被截断）`);
  }

  let off = 12;
  let json = null;
  let bin = null;
  const chunks = [];

  while (off + 8 <= totalLength) {
    const chunkLength = u32(bytes, off);
    const chunkType = u32(bytes, off + 4);
    off += 8;
    if (off + chunkLength > totalLength) {
      throw new Error(`[gltf] GLB chunk 越界：chunk 类型 0x${chunkType.toString(16)} 声明 ${chunkLength} 字节，剩余 ${totalLength - off}`);
    }
    if (chunkLength % 4 !== 0) {
      diag.once('glb-chunk-align', `GLB chunk 长度 ${chunkLength} 不是 4 的倍数（规范要求 4 字节对齐）`);
    }
    const payload = bytes.subarray(off, off + chunkLength);
    chunks.push({ type: chunkType, length: chunkLength });
    if (chunkType === CHUNK_JSON) {
      if (json) diag.warn('[gltf] GLB 出现多个 JSON chunk → 取第一个');
      else json = parseJsonText(decodeUtf8(payload), 'GLB JSON chunk');
    } else if (chunkType === CHUNK_BIN) {
      if (bin) diag.warn('[gltf] GLB 出现多个 BIN chunk → 取第一个');
      else bin = payload;
    } else {
      diag.once(`glb-chunk-${chunkType}`, `GLB 包含未知 chunk 类型 0x${chunkType.toString(16)} → 跳过`);
    }
    off += chunkLength;
  }
  if (!json) throw new Error('[gltf] GLB 缺少 JSON chunk（第 0 块必须是 JSON）');

  return { json, bin, version, length: totalLength, chunks, diag };
}

// ─────────────────────────────── accessor ───────────────────────────────

function resolveProvidedBuffer(provided, uri) {
  if (!provided) return null;
  if (provided instanceof Map) {
    for (const [key, value] of provided) {
      if (key === uri) return toBytes(value);
    }
    return null;
  }
  if (ArrayBuffer.isView(provided) || provided instanceof ArrayBuffer || Array.isArray(provided)) {
    // 单 buffer 便利写法：bundle.buffers 直接是字节
    return toBytes(provided);
  }
  if (typeof provided === 'object') {
    if (provided[uri] != null) return toBytes(provided[uri]);
    try {
      const decoded = decodeURIComponent(uri);
      if (decoded !== uri && provided[decoded] != null) return toBytes(provided[decoded]);
    } catch (_) {
      /* 非法转义直接用原串 */
    }
  }
  return null;
}

function resolveBuffers(json, options, diag) {
  const list = Array.isArray(json.buffers) ? json.buffers : [];
  if (json.buffers !== undefined && !Array.isArray(json.buffers)) diag.warn('[gltf] buffers 不是数组 → 按空处理');
  const bin = options.bin ? toBytes(options.bin) : null;
  return list.map((buf, i) => {
    if (!buf || typeof buf !== 'object') throw new Error(`[gltf] buffers[${i}] 不是对象`);
    let bytes = null;
    if (typeof buf.uri === 'string' && buf.uri.length) {
      if (/^data:/i.test(buf.uri)) {
        bytes = decodeDataUri(buf.uri);
      } else {
        bytes = resolveProvidedBuffer(options.buffers, buf.uri);
        if (!bytes) {
          throw new Error(`[gltf] 缺少外部 buffer "${buf.uri}"（适配器不自己 fetch，请通过 bundle.buffers 提供）`);
        }
      }
    } else if (i === 0 && bin) {
      bytes = bin;
    } else if (i === 0 && options.buffers) {
      const picked = resolveProvidedBuffer(options.buffers, '');
      if (picked && picked.length) bytes = picked;
    }
    if (!bytes) {
      throw new Error(`[gltf] buffer #${i} 既没有 uri 也没有对应的 BIN chunk`);
    }
    const declared = Number.isInteger(buf.byteLength) ? buf.byteLength : bytes.length;
    if (buf.byteLength === undefined) diag.warn(`[gltf] buffer #${i} 缺少 byteLength → 按实际 ${bytes.length} 处理`);
    if (bytes.length < declared) {
      throw new Error(`[gltf] buffer #${i} 数据不足：声明 ${declared} 字节，实际 ${bytes.length}`);
    }
    return bytes;
  });
}

/**
 * 读取一个 accessor（带缓存）。
 *
 * 支持 byteStride 交错、normalized 标记、sparse 覆盖；返回**原始分量类型**的 typed array，
 * 归一化换算交给 `accessorFloats()`（因为 JOINTS_0 的整数索引不能归一化）。
 *
 * @returns {{index:number,count:number,components:number,componentType:number,
 *            componentTypeName:string,type:string,normalized:boolean,values:TypedArray}}
 */
export function readAccessor(doc, accessorIndex) {
  if (!Number.isInteger(accessorIndex) || accessorIndex < 0) {
    throw new Error(`[gltf] 非法 accessor 索引：${accessorIndex}`);
  }
  const cache = doc._accessorCache || (doc._accessorCache = new Map());
  if (cache.has(accessorIndex)) return cache.get(accessorIndex);

  const json = doc.json;
  const accessors = Array.isArray(json.accessors) ? json.accessors : [];
  const acc = accessors[accessorIndex];
  if (!acc) throw new Error(`[gltf] accessor #${accessorIndex} 不存在（共 ${accessors.length} 个）`);

  const components = TYPE_COMPONENTS[acc.type];
  if (!components) throw new Error(`[gltf] accessor #${accessorIndex} 的 type "${acc.type}" 不是合法值`);
  const ct = COMPONENT_TYPES[acc.componentType];
  if (!ct) throw new Error(`[gltf] accessor #${accessorIndex} 的 componentType ${acc.componentType} 不受支持`);

  const count = acc.count;
  if (!Number.isInteger(count) || count < 0) {
    throw new Error(`[gltf] accessor #${accessorIndex} 的 count 非法：${acc.count}`);
  }
  const values = new ct.Ctor(count * components);

  if (acc.bufferView !== undefined && acc.bufferView !== null) {
    const bufferViews = Array.isArray(json.bufferViews) ? json.bufferViews : [];
    const bv = bufferViews[acc.bufferView];
    if (!bv) throw new Error(`[gltf] accessor #${accessorIndex} 引用的 bufferView #${acc.bufferView} 不存在`);
    const buffer = doc.buffers[bv.buffer];
    if (!buffer) throw new Error(`[gltf] bufferView #${acc.bufferView} 引用的 buffer #${bv.buffer} 不存在`);

    const elemBytes = ct.bytes * components;
    const stride = Number.isInteger(bv.byteStride) && bv.byteStride > 0 ? bv.byteStride : elemBytes;
    if (stride < elemBytes) {
      throw new Error(`[gltf] accessor #${accessorIndex}: byteStride ${stride} 小于元素大小 ${elemBytes}`);
    }
    const base = num(bv.byteOffset, 0) + num(acc.byteOffset, 0);
    if (base < 0) throw new Error(`[gltf] accessor #${accessorIndex}: 负的 byteOffset`);
    const last = count > 0 ? base + (count - 1) * stride + elemBytes : base;
    if (last > buffer.length) {
      throw new Error(`[gltf] accessor #${accessorIndex} 越界：需要 ${last} 字节，buffer #${bv.buffer} 只有 ${buffer.length}`);
    }

    // 快速路径：紧凑且对齐 → 直接建 typed view 再拷贝
    if (stride === elemBytes && (buffer.byteOffset + base) % ct.bytes === 0) {
      const view = new ct.Ctor(buffer.buffer, buffer.byteOffset + base, count * components);
      values.set(view);
    } else {
      const dv = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      const read = (o) => {
        switch (acc.componentType) {
          case 5120: return dv.getInt8(o);
          case 5121: return dv.getUint8(o);
          case 5122: return dv.getInt16(o, true);
          case 5123: return dv.getUint16(o, true);
          case 5125: return dv.getUint32(o, true);
          case 5126: return dv.getFloat32(o, true);
          default: throw new Error(`[gltf] 不支持的 componentType ${acc.componentType}`);
        }
      };
      for (let i = 0; i < count; i++) {
        const elemOff = base + i * stride;
        for (let c = 0; c < components; c++) {
          values[i * components + c] = read(elemOff + c * ct.bytes);
        }
      }
    }
  }

  // sparse：只覆盖被点名的元素（glTF 2.0 §3.6.2.3）
  if (acc.sparse && typeof acc.sparse === 'object') {
    const sparse = acc.sparse;
    const spCount = sparse.count;
    if (!Number.isInteger(spCount) || spCount < 0 || spCount > count) {
      throw new Error(`[gltf] accessor #${accessorIndex} 的 sparse.count 非法：${spCount}`);
    }
    const bufferViews = Array.isArray(json.bufferViews) ? json.bufferViews : [];
    const readSparseBlock = (info, comps, componentType, label) => {
      const bv = bufferViews[info.bufferView];
      if (!bv) throw new Error(`[gltf] accessor #${accessorIndex} 的 sparse.${label}.bufferView 不存在`);
      const buffer = doc.buffers[bv.buffer];
      if (!buffer) throw new Error(`[gltf] sparse.${label} 引用的 buffer 不存在`);
      const type = componentType;
      const ct2 = COMPONENT_TYPES[type];
      if (!ct2) throw new Error(`[gltf] sparse.${label}.componentType ${type} 不受支持`);
      const elemBytes = ct2.bytes * comps;
      const base = num(bv.byteOffset, 0) + num(info.byteOffset, 0);
      const last = base + spCount * elemBytes;
      if (last > buffer.length) throw new Error(`[gltf] sparse.${label} 越界：需要 ${last} 字节，实际 ${buffer.length}`);
      const dv = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      const read = (o) => {
        switch (type) {
          case 5120: return dv.getInt8(o);
          case 5121: return dv.getUint8(o);
          case 5122: return dv.getInt16(o, true);
          case 5123: return dv.getUint16(o, true);
          case 5125: return dv.getUint32(o, true);
          case 5126: return dv.getFloat32(o, true);
          default: throw new Error(`[gltf] 不支持的 componentType ${type}`);
        }
      };
      const out = new Array(spCount * comps);
      for (let i = 0; i < spCount * comps; i++) out[i] = read(base + i * ct2.bytes);
      return out;
    };

    if (!sparse.indices || !sparse.values) {
      throw new Error(`[gltf] accessor #${accessorIndex} 的 sparse 缺少 indices/values`);
    }
    if (![5121, 5123, 5125].includes(sparse.indices.componentType)) {
      throw new Error(`[gltf] accessor #${accessorIndex} 的 sparse.indices.componentType 必须是 UNSIGNED_BYTE/SHORT/INT`);
    }
    const indices = readSparseBlock(sparse.indices, 1, sparse.indices.componentType, 'indices');
    // 规范：sparse.values 不带 componentType，沿用 accessor 自己的类型
    const spValues = readSparseBlock(sparse.values, components, acc.componentType, 'values');
    for (let i = 0; i < spCount; i++) {
      const target = indices[i];
      if (!Number.isInteger(target) || target < 0 || target >= count) {
        throw new Error(`[gltf] accessor #${accessorIndex} 的 sparse 索引 ${target} 越界（count=${count}）`);
      }
      for (let c = 0; c < components; c++) {
        values[target * components + c] = spValues[i * components + c];
      }
    }
  }

  const out = {
    index: accessorIndex,
    count,
    components,
    componentType: acc.componentType,
    componentTypeName: ct.name,
    type: acc.type,
    normalized: !!acc.normalized,
    bufferView: acc.bufferView === undefined ? null : acc.bufferView,
    byteOffset: num(acc.byteOffset, 0),
    values,
  };
  if (Array.isArray(acc.min)) out.min = acc.min.slice();
  if (Array.isArray(acc.max)) out.max = acc.max.slice();
  if (typeof acc.name === 'string') out.name = acc.name;
  cache.set(accessorIndex, out);
  return out;
}

/**
 * 读 accessor 并转成 Float32Array（应用 normalized 规则）。
 * POSITION/WEIGHTS/NORMAL/UV/IBM/动画输出都走这里；JOINTS 索引请直接用 readAccessor。
 */
export function accessorFloats(doc, accessorIndex) {
  const acc = readAccessor(doc, accessorIndex);
  const out = new Float32Array(acc.values.length);
  const ct = COMPONENT_TYPES[acc.componentType];
  if (!ct) throw new Error(`[gltf] accessor #${accessorIndex}: 不支持的 componentType ${acc.componentType}`);
  if (acc.componentType === 5126) {
    out.set(acc.values);
    return out;
  }
  const scale = 1 / ct.max;
  for (let i = 0; i < acc.values.length; i++) {
    const v = acc.values[i];
    if (acc.normalized) {
      out[i] = ct.signed ? Math.max(v * scale, -1) : v * scale;
    } else {
      out[i] = v;
    }
  }
  return out;
}

// ─────────────────────────────── 文档归一化 ───────────────────────────────

function checkExtensions(json, diag) {
  const required = json.extensionsRequired;
  if (Array.isArray(required)) {
    for (const ext of required) {
      if (typeof ext !== 'string') continue;
      if (ext === 'KHR_mesh_quantization' || ext === 'KHR_materials_unlit') continue;
      if (FATAL_REQUIRED_EXTENSIONS.has(ext)) {
        throw new Error(`[gltf] 需要未支持的扩展 "${ext}"：压缩几何无法降级（需先离线解压成标准 glTF）`);
      }
      if (DEGRADABLE_REQUIRED_EXTENSIONS.has(ext)) {
        diag.once(`ext-${ext}`, `required 扩展 "${ext}" 未实现 → 按基础材质/贴图降级`);
        continue;
      }
      throw new Error(`[gltf] 需要未支持的扩展 "${ext}"（当前不支持；避免静默画错）`);
    }
  }
  const used = json.extensionsUsed;
  if (Array.isArray(used)) {
    for (const ext of used) {
      if (typeof ext !== 'string') continue;
      if (ext === 'KHR_mesh_quantization' || ext === 'KHR_materials_unlit') continue;
      if (DEGRADABLE_REQUIRED_EXTENSIONS.has(ext)) {
        diag.once(`used-${ext}`, `扩展 "${ext}" 只影响外观 → 忽略`);
      }
    }
  }
}

function normalizeNodes(json, meshCount, diag) {
  const raw = Array.isArray(json.nodes) ? json.nodes : [];
  if (json.nodes !== undefined && !Array.isArray(json.nodes)) diag.warn('[gltf] nodes 不是数组 → 按空处理');

  const nodes = raw.map((n, i) => {
    const src = n && typeof n === 'object' ? n : {};
    const rawName = typeof src.name === 'string' ? src.name : '';
    const name = rawName.trim() || `node${i}`;
    const node = {
      index: i,
      name,
      rawName,
      norm: normName(name),
      mesh: null,
      skin: null,
      children: [],
      parent: null,
      base: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
      weights: Array.isArray(src.weights) ? src.weights.map((v) => num(v, 0)) : null,
      hasMatrix: false,
      world: m4Identity(),
      orphan: false,
    };

    if (src.mesh !== undefined) {
      if (Number.isInteger(src.mesh) && src.mesh >= 0 && src.mesh < meshCount) node.mesh = src.mesh;
      else diag.warn(`[gltf] node[${i}] mesh 索引 ${src.mesh} 无效（共 ${meshCount} 个 mesh）→ 忽略`);
    }
    if (src.skin !== undefined) {
      if (Number.isInteger(src.skin) && src.skin >= 0) node.skin = src.skin;
      else diag.warn(`[gltf] node[${i}] skin 索引 ${src.skin} 无效 → 忽略`);
    }

    if (Array.isArray(src.matrix) && src.matrix.length === 16) {
      const m = src.matrix.map((v) => num(v, 0));
      const dec = m4Decompose(m);
      node.base = { translation: dec.translation, rotation: dec.rotation, scale: dec.scale };
      node.hasMatrix = true;
    } else {
      if (Array.isArray(src.translation) && src.translation.length >= 3) {
        node.base.translation = [num(src.translation[0], 0), num(src.translation[1], 0), num(src.translation[2], 0)];
      }
      if (Array.isArray(src.rotation) && src.rotation.length >= 4) {
        const q = [num(src.rotation[0], 0), num(src.rotation[1], 0), num(src.rotation[2], 0), num(src.rotation[3], 1)];
        const len = Math.sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]);
        if (len > 1e-9) node.base.rotation = [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
        else diag.warn(`[gltf] node[${i}] rotation 是零四元数 → 用单位四元数`);
      }
      if (Array.isArray(src.scale) && src.scale.length >= 3) {
        const sx = num(src.scale[0], 1);
        const sy = num(src.scale[1], 1);
        const sz = num(src.scale[2], 1);
        if (sx === 0 || sy === 0 || sz === 0) {
          diag.once(`zero-scale-${i}`, `[gltf] node[${i}] scale 含 0 → 保留（该节点几何会退化成零面积）`);
        }
        node.base.scale = [sx, sy, sz];
      }
    }
    return node;
  });

  // 父级/子级：非法索引、多父级、自引用一律降级为告警（坏数据不能把渲染挂死）
  raw.forEach((src, i) => {
    if (!src || !Array.isArray(src.children)) return;
    for (const c of src.children) {
      if (!Number.isInteger(c) || c < 0 || c >= nodes.length) {
        diag.warn(`[gltf] node[${i}] 的 child 索引 ${c} 无效 → 忽略`);
        continue;
      }
      if (c === i) {
        diag.warn(`[gltf] node[${i}] 自引用 → 忽略`);
        continue;
      }
      if (nodes[c].parent !== null) {
        diag.warn(`[gltf] node[${c}] 有多个父级 → 保留第一个父级`);
        continue;
      }
      nodes[c].parent = i;
      nodes[i].children.push(c);
    }
  });

  return nodes;
}

/**
 * 拓扑序：父先子后。glTF 要求 nodes 是森林，但坏数据可能有环，
 * 这里把环/不可达节点当成根并记一次告警，**绝不递归到栈溢出**。
 */
function buildNodeOrder(nodes, diag) {
  const order = [];
  const seen = new Uint8Array(nodes.length);
  const queue = [];
  for (const node of nodes) if (node.parent === null) queue.push(node.index);

  let head = 0;
  const drain = () => {
    while (head < queue.length) {
      const index = queue[head++];
      if (index < 0 || index >= nodes.length || seen[index]) continue;
      seen[index] = 1;
      order.push(index);
      for (const child of nodes[index].children) {
        if (!seen[child]) queue.push(child);
      }
    }
  };
  drain();

  let broken = 0;
  for (const node of nodes) {
    if (seen[node.index]) continue;
    broken++;
    node.parent = null; // 断环：当成根
    node.orphan = true;
    queue.push(node.index);
  }
  if (broken > 0) {
    diag.count('nodeCycle', broken);
    diag.warn(`[gltf] 节点层级有环/不可达（${broken} 个节点）→ 断环后按根节点处理`);
  }
  drain();

  // 理论上 order 应该覆盖全部；兜底再补一遍，保证 world 数组每一项都被算到
  for (const node of nodes) if (!seen[node.index]) order.push(node.index);
  return order;
}

function normalizeScenes(json, nodes, diag) {
  const rawScenes = Array.isArray(json.scenes)
    ? json.scenes
    : (json.scenes !== undefined ? (diag.warn('[gltf] scenes 不是数组 → 按空处理'), []) : []);
  const scenes = rawScenes.map((s, i) => ({
    index: i,
    name: (s && typeof s.name === 'string' ? s.name : '') || `scene${i}`,
    nodes: Array.isArray(s && s.nodes) ? s.nodes.filter((n) => Number.isInteger(n) && n >= 0 && n < nodes.length) : [],
  }));

  let sceneIndex = null;
  if (scenes.length > 0) {
    if (Number.isInteger(json.scene) && json.scene >= 0 && json.scene < scenes.length) sceneIndex = json.scene;
    else {
      if (json.scene !== undefined) diag.warn(`[gltf] scene 索引 ${json.scene} 无效 → 用 0`);
      sceneIndex = 0;
    }
  }

  // 场景里可达的节点才算「激活」；没有 scenes 时退化为「所有节点」
  const active = new Set();
  if (sceneIndex === null) {
    for (const node of nodes) active.add(node.index);
  } else {
    const stack = scenes[sceneIndex].nodes.slice();
    while (stack.length) {
      const index = stack.pop();
      if (index < 0 || index >= nodes.length || active.has(index)) continue;
      active.add(index);
      for (const child of nodes[index].children) stack.push(child);
    }
    if (active.size === 0) {
      diag.warn('[gltf] 场景里没有节点 → 退化为渲染全部节点');
      for (const node of nodes) active.add(node.index);
    }
  }
  return { scenes, sceneIndex, active };
}

function normalizeMeshes(json, diag) {
  const raw = Array.isArray(json.meshes) ? json.meshes : [];
  if (json.meshes !== undefined && !Array.isArray(json.meshes)) diag.warn('[gltf] meshes 不是数组 → 按空处理');
  return raw.map((m, i) => {
    const src = m && typeof m === 'object' ? m : {};
    const primitives = Array.isArray(src.primitives) ? src.primitives.filter((p) => p && typeof p === 'object') : [];
    if (!Array.isArray(src.primitives)) diag.warn(`[gltf] mesh[${i}] 缺少 primitives 数组`);
    const targetCount = primitives.reduce((max, p) => Math.max(max, Array.isArray(p.targets) ? p.targets.length : 0), 0);
    let names = [];
    if (src.extras && Array.isArray(src.extras.targetNames)) {
      names = src.extras.targetNames.map((n) => String(n));
    } else {
      // 有些导出器把 targetNames 放在 primitive.extras 上
      for (const p of primitives) {
        if (p.extras && Array.isArray(p.extras.targetNames)) {
          names = p.extras.targetNames.map((n) => String(n));
          break;
        }
      }
    }
    while (names.length < targetCount) names.push(`target${names.length}`);
    return {
      index: i,
      name: (typeof src.name === 'string' && src.name.trim()) || `mesh${i}`,
      raw: src,
      primitives,
      targetCount,
      targetNames: names.slice(0, targetCount),
      weights: Array.isArray(src.weights) ? src.weights.map((v) => num(v, 0)) : null,
    };
  });
}

function normalizeMaterials(json, diag) {
  const raw = Array.isArray(json.materials) ? json.materials : [];
  if (json.materials !== undefined && !Array.isArray(json.materials)) diag.warn('[gltf] materials 不是数组 → 按空处理');
  return raw.map((m, i) => {
    const src = m && typeof m === 'object' ? m : {};
    const pbr = src.pbrMetallicRoughness && typeof src.pbrMetallicRoughness === 'object'
      ? src.pbrMetallicRoughness
      : {};
    const baseColor = Array.isArray(pbr.baseColorFactor) && pbr.baseColorFactor.length >= 4
      ? pbr.baseColorFactor.slice(0, 4).map((v) => clamp01(num(v, 1)))
      : [0.82, 0.84, 0.88, 1];
    const alphaMode = src.alphaMode === 'BLEND' || src.alphaMode === 'MASK' ? src.alphaMode : 'OPAQUE';
    const hasTexture = !!(pbr.baseColorTexture || src.normalTexture || src.emissiveTexture || src.occlusionTexture);
    if (hasTexture) diag.count('textureRefs');
    return {
      index: i,
      name: (typeof src.name === 'string' && src.name.trim()) || `material${i}`,
      baseColor,
      alphaMode,
      doubleSided: !!src.doubleSided,
      unlit: !!(src.extensions && src.extensions.KHR_materials_unlit),
      hasTexture,
      metallic: num(pbr.metallicFactor, 1),
      roughness: num(pbr.roughnessFactor, 1),
    };
  });
}

const DEFAULT_MATERIAL = {
  index: -1,
  name: '(default)',
  baseColor: [0.82, 0.84, 0.88, 1],
  alphaMode: 'OPAQUE',
  doubleSided: false,
  unlit: false,
  hasTexture: false,
  metallic: 1,
  roughness: 1,
};

function normalizeSkins(json, doc, diag) {
  const raw = Array.isArray(json.skins) ? json.skins : [];
  if (json.skins !== undefined && !Array.isArray(json.skins)) diag.warn('[gltf] skins 不是数组 → 按空处理');
  return raw.map((s, i) => {
    const src = s && typeof s === 'object' ? s : {};
    const jointsRaw = Array.isArray(src.joints) ? src.joints : [];
    const joints = [];
    for (const j of jointsRaw) {
      if (Number.isInteger(j) && j >= 0 && j < doc.nodes.length) joints.push(j);
      else diag.warn(`[gltf] skin[${i}] 的 joint 索引 ${j} 无效 → 丢弃该 joint`);
    }
    if (joints.length === 0 && jointsRaw.length > 0) diag.warn(`[gltf] skin[${i}] 没有合法 joint`);
    const skin = {
      index: i,
      name: (typeof src.name === 'string' && src.name.trim()) || `skin${i}`,
      joints,
      skeleton: Number.isInteger(src.skeleton) ? src.skeleton : null,
      ibmIndex: Number.isInteger(src.inverseBindMatrices) ? src.inverseBindMatrices : null,
      ibm: null,
    };
    if (skin.ibmIndex !== null) {
      const acc = accessorFloats(doc, skin.ibmIndex);
      if (acc.length < joints.length * 16) {
        throw new Error(`[gltf] skin[${i}] 的 inverseBindMatrices 数量不足：${acc.length} < ${joints.length * 16}`);
      }
      skin.ibm = acc;
    } else {
      diag.warn(`[gltf] skin[${i}] 没有 inverseBindMatrices → 按单位矩阵处理（绑定姿势可能不对）`);
    }
    return skin;
  });
}

function normalizeAnimations(json, diag) {
  const raw = Array.isArray(json.animations) ? json.animations : [];
  if (json.animations !== undefined && !Array.isArray(json.animations)) diag.warn('[gltf] animations 不是数组 → 按空处理');
  return raw.map((a, i) => {
    const src = a && typeof a === 'object' ? a : {};
    const rawChannels = Array.isArray(src.channels) ? src.channels.filter((c) => c && typeof c === 'object') : [];
    const rawSamplers = Array.isArray(src.samplers) ? src.samplers.filter((s) => s && typeof s === 'object') : [];
    if (rawChannels.length === 0) diag.warn(`[gltf] animation[${i}] 没有 channel`);
    return {
      index: i,
      name: (typeof src.name === 'string' && src.name.trim()) || `animation${i}`,
      rawChannels,
      rawSamplers,
      channels: null,
      duration: 0,
      prepared: false,
    };
  });
}

/** 采样一条动画通道（导出给测试/调试；内部每帧调用） */
export function sampleTrack(track, time) {
  const times = track.input;
  const n = times.length;
  const comps = track.components;
  if (!n || !comps) return null;
  const out = new Float32Array(comps);

  if (n === 1 || time <= times[0]) {
    for (let c = 0; c < comps; c++) out[c] = track.output[c];
    return out;
  }
  if (time >= times[n - 1]) {
    const base = (n - 1) * comps;
    for (let c = 0; c < comps; c++) out[c] = track.output[base + c];
    return out;
  }

  // 二分找 i 使 times[i] <= time < times[i+1]
  let lo = 0;
  let hi = n - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= time) lo = mid;
    else hi = mid;
  }
  const i = lo;
  const t0 = times[i];
  const t1 = times[i + 1];
  const base0 = i * comps;
  if (track.interpolation === 'STEP' || !(t1 > t0)) {
    for (let c = 0; c < comps; c++) out[c] = track.output[base0 + c];
    return out;
  }
  const u = (time - t0) / (t1 - t0);
  const base1 = (i + 1) * comps;
  if (track.path === 'rotation') {
    const qa = [track.output[base0], track.output[base0 + 1], track.output[base0 + 2], track.output[base0 + 3]];
    const qb = [track.output[base1], track.output[base1 + 1], track.output[base1 + 2], track.output[base1 + 3]];
    const q = quatSlerp(qa, qb, u);
    for (let c = 0; c < 4; c++) out[c] = q[c];
    return out;
  }
  for (let c = 0; c < comps; c++) out[c] = lerp(track.output[base0 + c], track.output[base1 + c], u);
  return out;
}

/**
 * 把 JSON 里的动画（accessor 引用）预先解析成可直接采样的轨道。
 * 对 CUBICSPLINE 采取「取每段中间值 + 线性」的降级策略（TODO M4：实现 Hermite）。
 */
export function prepareAnimation(doc, animation) {
  const anim = typeof animation === 'number' ? doc.animations[animation] : animation;
  if (!anim) throw new Error(`[gltf] prepareAnimation: 动画不存在（${animation}）`);
  if (anim.prepared) return anim;

  const channels = [];
  let duration = 0;

  for (const ch of anim.rawChannels) {
    const target = ch.target && typeof ch.target === 'object' ? ch.target : {};
    const nodeIndex = Number.isInteger(target.node) ? target.node : -1;
    const path = typeof target.path === 'string' ? target.path : '';
    if (nodeIndex < 0 || nodeIndex >= doc.nodes.length) {
      doc.diag.warn(`[gltf] animation[${anim.index}] 的 channel 目标 node ${target.node} 无效 → 跳过`);
      continue;
    }
    if (!['translation', 'rotation', 'scale', 'weights'].includes(path)) {
      doc.diag.warn(`[gltf] animation[${anim.index}] 的 channel path "${path}" 不支持 → 跳过`);
      continue;
    }
    const sampler = anim.rawSamplers[ch.sampler];
    if (!sampler) {
      doc.diag.warn(`[gltf] animation[${anim.index}] 引用的 sampler #${ch.sampler} 不存在 → 跳过`);
      continue;
    }
    if (!Number.isInteger(sampler.input) || !Number.isInteger(sampler.output)) {
      doc.diag.warn(`[gltf] animation[${anim.index}] 的 sampler 缺少 input/output accessor → 跳过`);
      continue;
    }

    const times = accessorFloats(doc, sampler.input);
    const outAcc = readAccessor(doc, sampler.output);
    const keys = times.length;
    if (keys === 0) {
      doc.diag.warn(`[gltf] animation[${anim.index}] 的通道没有关键帧 → 跳过`);
      continue;
    }

    let interpolation = typeof sampler.interpolation === 'string' ? sampler.interpolation : 'LINEAR';
    let comps = outAcc.components;
    let values;

    if (interpolation === 'CUBICSPLINE') {
      doc.diag.once('cubicspline', '[gltf] CUBICSPLINE 插值暂未实现 → 降级为 LINEAR（TODO）');
      const stride = comps * 3;
      if (outAcc.count < keys * stride) {
        doc.diag.warn(`[gltf] animation[${anim.index}] 的 CUBICSPLINE 输出数量不足 → 跳过`);
        continue;
      }
      values = new Float32Array(keys * comps);
      for (let k = 0; k < keys; k++) {
        for (let c = 0; c < comps; c++) values[k * comps + c] = outAcc.values[k * stride + comps + c];
      }
      interpolation = 'LINEAR';
    } else {
      if (path === 'weights') {
        if (outAcc.count % keys !== 0) {
          doc.diag.warn(`[gltf] animation[${anim.index}] 的 weights 输出数量 ${outAcc.count} 不是关键帧数 ${keys} 的整数倍 → 跳过`);
          continue;
        }
        comps = outAcc.count / keys;
      } else if (outAcc.count < keys) {
        doc.diag.warn(`[gltf] animation[${anim.index}] 的 ${path} 关键帧数量不足（${outAcc.count} < ${keys}）→ 跳过`);
        continue;
      }
      values = new Float32Array(keys * comps);
      for (let k = 0; k < keys * comps; k++) values[k] = outAcc.values[k];
      if (interpolation !== 'STEP') interpolation = 'LINEAR';
    }

    const track = {
      node: nodeIndex,
      path,
      interpolation,
      input: times,
      output: values,
      components: comps,
      keys,
    };
    channels.push(track);
    if (times[keys - 1] > duration) duration = times[keys - 1];
  }

  anim.channels = channels;
  anim.duration = duration;
  anim.prepared = true;
  return anim;
}

// ─────────────────────────────── 文档解析 ───────────────────────────────

/**
 * 解析 `.gltf`（JSON 文本 / 对象 / 字节）或 `.glb`（字节，自动识别 magic），
 * 返回**纯数据模型**（不含 canvas / 渲染状态）。
 *
 * 外部 buffer 通过 `options.buffers` 提供，GLB 的 BIN chunk 或
 * `{ json, bin }` 形态通过 `options.bin` 提供；适配器**不自己 fetch**。
 *
 * @param {object|string|ArrayBuffer|Uint8Array} source
 * @param {{buffers?:object|Map|Uint8Array, bin?:ArrayBuffer|Uint8Array, diag?:Diag}} [options]
 */
export function parseGltf(source, options = {}) {
  if (source == null) throw new Error('[gltf] parseGltf 需要 glTF JSON（对象/文本）或 GLB 字节');
  const diag = options.diag instanceof Diag ? options.diag : new Diag();
  const sourceBytes = toBytes(source);

  let json = null;
  let bin = options.bin ? toBytes(options.bin) : null;
  let format = 'gltf';
  let glb = null;

  if (sourceBytes) {
    if (sourceBytes.length >= 4 && u32(sourceBytes, 0) === GLB_MAGIC) {
      glb = parseGlb(sourceBytes, { diag });
      json = glb.json;
      bin = glb.bin;
      format = 'glb';
    } else {
      json = parseJsonText(decodeUtf8(sourceBytes), 'glTF 文本');
    }
  } else if (typeof source === 'string') {
    json = parseJsonText(source, 'glTF 文本');
  } else if (typeof source === 'object' && !Array.isArray(source)) {
    json = source;
  } else {
    throw new Error('[gltf] source 类型不支持（需要 JSON 对象/文本、ArrayBuffer 或 Uint8Array）');
  }

  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new Error('[gltf] glTF 顶层必须是 JSON 对象');
  }
  const asset = json.asset;
  if (!asset || typeof asset !== 'object' || typeof asset.version !== 'string') {
    throw new Error('[gltf] 缺少 asset.version（不是 glTF 2.0 文档）');
  }
  const major = String(asset.version).split('.')[0];
  if (major !== '2') throw new Error(`[gltf] 只支持 glTF 2.x，实际 asset.version = "${asset.version}"`);

  checkExtensions(json, diag);

  const doc = {
    json,
    format,
    version: asset.version,
    asset,
    generator: typeof asset.generator === 'string' ? asset.generator : '',
    glbLength: glb ? glb.length : null,
    glbChunks: glb ? glb.chunks : null,
    diag,
    buffers: [],
    nodes: [],
    nodeByNorm: new Map(),
    meshes: [],
    materials: [],
    skins: [],
    animations: [],
    _accessorCache: new Map(),
  };
  doc.buffers = resolveBuffers(json, { buffers: options.buffers, bin: bin || options.bin }, diag);
  doc.meshes = normalizeMeshes(json, diag);
  doc.materials = normalizeMaterials(json, diag);
  doc.nodes = normalizeNodes(json, doc.meshes.length, diag);
  for (const node of doc.nodes) doc.nodeByNorm.set(node.norm, node);
  const sceneInfo = normalizeScenes(json, doc.nodes, diag);
  doc.scenes = sceneInfo.scenes;
  doc.sceneIndex = sceneInfo.sceneIndex;
  doc.activeNodes = sceneInfo.active;
  doc.skins = normalizeSkins(json, doc, diag);
  doc.animations = normalizeAnimations(json, diag);
  doc.order = buildNodeOrder(doc.nodes, diag);
  doc.roots = doc.nodes.filter((n) => n.parent === null).map((n) => n.index);
  doc.renderNodes = doc.nodes.filter((n) => n.mesh !== null && doc.activeNodes.has(n.index));
  doc.missingTextures = diag.counts.textureRefs || 0;
  doc.warnings = diag.warnings;

  // 绑定姿势（setAnimation 之前）的世界矩阵：解析阶段先算一次，测试/调试可直接看
  for (const index of doc.order) {
    const node = doc.nodes[index];
    const local = m4Compose(node.base.translation, node.base.rotation, node.base.scale);
    node.world = node.parent === null ? local : m4Multiply(doc.nodes[node.parent].world, local);
  }

  return doc;
}

// ─────────────────────────────── 参数绑定解析 ───────────────────────────────

function mergeBindings(...layers) {
  const out = Object.assign({}, DEFAULT_BINDINGS);
  for (const layer of layers) {
    if (!layer || typeof layer !== 'object') continue;
    for (const key of Object.keys(layer)) {
      if (!['mouthOpen', 'eyeBlink', 'lookX', 'lookY'].includes(key)) continue;
      const base = out[key] || {};
      const next = layer[key] && typeof layer[key] === 'object' ? layer[key] : {};
      out[key] = { ...base, ...next };
    }
  }
  return out;
}

function resolveMeshIndex(doc, spec) {
  if (Number.isInteger(spec.mesh)) {
    return spec.mesh >= 0 && spec.mesh < doc.meshes.length ? spec.mesh : -1;
  }
  if (typeof spec.mesh === 'string') {
    const wanted = normName(spec.mesh);
    const exact = doc.meshes.find((m) => normName(m.name) === wanted);
    if (exact) return exact.index;
    const fuzzy = doc.meshes.find((m) => normName(m.name).includes(wanted));
    return fuzzy ? fuzzy.index : -1;
  }
  return -1;
}

/** 解析 morph 绑定 → [{ meshIndex, targetIndex, name }]；空数组表示「这张模型没有对应 morph」 */
function resolveMorphTargets(doc, spec, defaultNames) {
  const meshIndex = resolveMeshIndex(doc, spec);
  const explicitIndex = Number.isInteger(spec.index) ? spec.index : null;
  const wanted = typeof spec.target === 'string' ? normName(spec.target) : null;
  const names = Array.isArray(spec.names) && spec.names.length ? spec.names : defaultNames;
  const hints = names.map((n) => normName(n)).filter(Boolean);

  const out = [];
  for (const mesh of doc.meshes) {
    if (meshIndex >= 0 && mesh.index !== meshIndex) continue;
    if (explicitIndex !== null && explicitIndex >= mesh.targetCount) continue;
    for (let t = 0; t < mesh.targetCount; t++) {
      const name = mesh.targetNames[t] || `target${t}`;
      if (explicitIndex !== null) {
        // 显式索引优先：不再做名字匹配（卡片点名要哪个 target 就是哪个）
        if (t === explicitIndex) out.push({ meshIndex: mesh.index, targetIndex: t, name });
        continue;
      }
      const norm = normName(name);
      if (wanted !== null) {
        if (norm.includes(wanted)) out.push({ meshIndex: mesh.index, targetIndex: t, name });
      } else if (hints.some((hint) => norm.includes(hint))) {
        out.push({ meshIndex: mesh.index, targetIndex: t, name });
      }
    }
  }
  return out;
}

/** 解析节点旋转绑定 → node（优先皮肤 joint，其次有子节点的，再其次任意） */
function resolveRotationNode(doc, spec, defaultNames) {
  const wanted = typeof spec.bone === 'string' ? spec.bone : (typeof spec.node === 'string' ? spec.node : null);
  const names = Array.isArray(spec.names) && spec.names.length ? spec.names : defaultNames;
  const jointSet = new Set();
  for (const skin of doc.skins) for (const j of skin.joints) jointSet.add(j);

  const pick = (candidates) => {
    if (!candidates.length) return null;
    const joint = candidates.find((n) => jointSet.has(n.index));
    if (joint) return joint;
    const branch = candidates.find((n) => n.children.length > 0);
    return branch || candidates[0];
  };

  if (wanted) {
    const norm = normName(wanted);
    const exact = doc.nodes.find((n) => n.rawName === wanted || n.norm === norm);
    if (exact) return exact;
    const fuzzy = doc.nodes.filter((n) => n.norm.includes(norm));
    const picked = pick(fuzzy);
    if (picked) return picked;
  }
  for (const name of names) {
    const norm = normName(name);
    if (!norm) continue;
    const matches = doc.nodes.filter((n) => n.norm.includes(norm));
    const picked = pick(matches);
    if (picked) return picked;
  }
  return null;
}

function resolveBindings(paramMap, doc) {
  const bindings = [];
  for (const busKey of ['mouthOpen', 'eyeBlink', 'lookX', 'lookY']) {
    const spec = paramMap[busKey];
    if (!spec) continue;
    const kind = spec.kind
      || ((busKey === 'lookX' || busKey === 'lookY') ? 'nodeRotation' : 'morph');
    if (kind === 'none') continue;

    if (kind === 'morph') {
      const targets = resolveMorphTargets(doc, spec, spec.names || []);
      bindings.push({
        busKey,
        kind,
        from: num(spec.from, 0),
        to: num(spec.to, 1),
        targets,
        names: Array.isArray(spec.names) ? spec.names.slice() : [],
        targetName: targets.map((t) => t.name).join(','),
      });
    } else if (kind === 'nodeRotation') {
      const node = resolveRotationNode(doc, spec, spec.names || []);
      bindings.push({
        busKey,
        kind,
        nodeIndex: node ? node.index : -1,
        nodeName: node ? node.name : '',
        axis: spec.axis === 'x' || spec.axis === 'z' ? spec.axis : 'y',
        from: num(spec.from, 0),
        to: num(spec.to, 0),
        targets: node ? [{ nodeIndex: node.index }] : [],
        targetName: node ? node.name : '',
      });
    } else {
      doc.diag.warn(`[gltf] 未知绑定 kind "${kind}"（参数 ${busKey}）→ 忽略`);
    }
  }
  return bindings;
}

function busValue01(busKey, raw) {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  if (busKey === 'lookX' || busKey === 'lookY') return clamp((raw + 1) / 2, 0, 1);
  return clamp(raw, 0, 1);
}

// ─────────────────────────────── 图元准备 ───────────────────────────────

const SUPPORTED_MODES = new Set([4, 5, 6]);

function expandIndices(indices, vertexCount, mode, diag) {
  const src = indices || null;
  const n = src ? src.length : vertexCount;
  const out = [];
  if (mode === 4) {
    const limit = src ? n : n;
    const count = Math.floor(limit / 3) * 3;
    if (count !== limit) diag.count('droppedIndices', limit - count);
    for (let i = 0; i < count; i++) out.push(src ? src[i] : i);
    return Uint32Array.from(out);
  }
  if (mode === 5) {
    if (n < 3) return new Uint32Array(0);
    for (let i = 0; i + 2 < n; i++) {
      const a = src ? src[i] : i;
      const b = src ? src[i + 1] : i + 1;
      const c = src ? src[i + 2] : i + 2;
      if (i % 2 === 0) out.push(a, b, c);
      else out.push(b, a, c); // 保持绕序
    }
    return Uint32Array.from(out);
  }
  // mode 6 = TRIANGLE_FAN
  if (n < 3) return new Uint32Array(0);
  const first = src ? src[0] : 0;
  for (let i = 1; i + 1 < n; i++) {
    out.push(first, src ? src[i] : i, src ? src[i + 1] : i + 1);
  }
  return Uint32Array.from(out);
}

function preparePrimitive(doc, meshIndex, primIndex, prim, diag) {
  const attrs = prim.attributes && typeof prim.attributes === 'object' ? prim.attributes : {};
  if (!Number.isInteger(attrs.POSITION)) {
    throw new Error(`[gltf] mesh[${meshIndex}].primitives[${primIndex}] 缺少 POSITION 属性`);
  }
  const mode = Number.isInteger(prim.mode) ? prim.mode : 4;
  if (!SUPPORTED_MODES.has(mode)) {
    diag.count('unsupportedPrimitiveModes');
    diag.once(`mode-${mode}`, `[gltf] primitive mode=${mode}（点/线）不参与 3D 绘制 → 跳过`);
    return null;
  }

  const vertexCount = readAccessor(doc, attrs.POSITION).count;
  const positions = accessorFloats(doc, attrs.POSITION);
  if (positions.length !== vertexCount * 3) {
    throw new Error(`[gltf] mesh[${meshIndex}].primitives[${primIndex}] POSITION 分量数异常`);
  }

  let normals = null;
  if (Number.isInteger(attrs.NORMAL)) {
    normals = accessorFloats(doc, attrs.NORMAL);
    if (normals.length < vertexCount * 3) {
      diag.warn(`[gltf] mesh[${meshIndex}].primitives[${primIndex}] NORMAL 数量不足 → 用面法线`);
      normals = null;
    }
  }
  let uvs = null;
  if (Number.isInteger(attrs.TEXCOORD_0)) {
    uvs = accessorFloats(doc, attrs.TEXCOORD_0);
    if (uvs.length < vertexCount * 2) {
      diag.warn(`[gltf] mesh[${meshIndex}].primitives[${primIndex}] TEXCOORD_0 数量不足 → 忽略 UV`);
      uvs = null;
    }
  }

  if (attrs.JOINTS_1 !== undefined) diag.once('joints1', '[gltf] 只支持 JOINTS_0/WEIGHTS_0（JOINTS_1+ 跳过）');
  if (attrs.COLOR_0 !== undefined) diag.once('color0', '[gltf] COLOR_0 顶点色暂不支持 → 忽略');

  let joints = null;
  let weights = null;
  if (Number.isInteger(attrs.JOINTS_0) && Number.isInteger(attrs.WEIGHTS_0)) {
    const jAcc = readAccessor(doc, attrs.JOINTS_0);
    if (jAcc.components < 4) diag.warn(`[gltf] JOINTS_0 分量数 ${jAcc.components} < 4（规范要求 VEC4）`);
    const jCount = jAcc.count;
    joints = new Uint16Array(jCount * 4);
    for (let i = 0; i < jCount; i++) {
      for (let c = 0; c < 4; c++) {
        const v = jAcc.values[i * jAcc.components + c];
        joints[i * 4 + c] = Number.isFinite(v) && v > 0 ? Math.min(v, 65535) : 0;
      }
    }
    const wAcc = accessorFloats(doc, attrs.WEIGHTS_0);
    weights = new Float32Array(vertexCount * 4);
    for (let i = 0; i < vertexCount; i++) {
      let sum = 0;
      for (let c = 0; c < 4; c++) {
        const v = wAcc[i * 4 + c];
        weights[i * 4 + c] = Number.isFinite(v) && v > 0 ? v : 0;
        sum += weights[i * 4 + c];
      }
      if (sum > 1e-6) {
        for (let c = 0; c < 4; c++) weights[i * 4 + c] /= sum;
      } else {
        weights[i * 4] = 1;
        diag.count('zeroWeightVertices');
      }
    }
    if (wAcc.length < vertexCount * 4) diag.warn(`[gltf] WEIGHTS_0 数量不足（${wAcc.length} < ${vertexCount * 4}）`);
  } else if (Number.isInteger(attrs.JOINTS_0) || Number.isInteger(attrs.WEIGHTS_0)) {
    diag.once('half-skin-attrs', '[gltf] 只给了 JOINTS_0 或 WEIGHTS_0 之一 → 忽略蒙皮，按刚体渲染');
  }

  const indices = expandIndices(
    Number.isInteger(prim.indices) ? readAccessor(doc, prim.indices).values : null,
    vertexCount,
    mode,
    diag,
  );
  for (let i = 0; i < indices.length; i++) {
    if (indices[i] >= vertexCount) {
      throw new Error(`[gltf] mesh[${meshIndex}].primitives[${primIndex}] 索引 ${indices[i]} 超出顶点数 ${vertexCount}`);
    }
  }

  const morphPositions = [];
  const targets = Array.isArray(prim.targets) ? prim.targets : [];
  for (let t = 0; t < targets.length; t++) {
    const target = targets[t] && typeof targets[t] === 'object' ? targets[t] : {};
    if (target.NORMAL !== undefined || target.TANGENT !== undefined) {
      diag.once('morph-normal', '[gltf] morph 的 NORMAL/TANGENT 位移暂不参与法线 → 只做 POSITION');
    }
    if (!Number.isInteger(target.POSITION)) {
      diag.warn(`[gltf] mesh[${meshIndex}].primitives[${primIndex}].targets[${t}] 没有 POSITION → 该 target 不生效`);
      morphPositions.push(null);
      continue;
    }
    const delta = accessorFloats(doc, target.POSITION);
    if (delta.length < vertexCount * 3) {
      diag.warn(`[gltf] mesh[${meshIndex}].primitives[${primIndex}].targets[${t}] POSITION 数量不足 → 该 target 不生效`);
      morphPositions.push(null);
      continue;
    }
    morphPositions.push(delta);
  }

  const material = Number.isInteger(prim.material) && doc.materials[prim.material]
    ? doc.materials[prim.material]
    : DEFAULT_MATERIAL;
  if (material.hasTexture) diag.count('texturedPrimitives');

  return {
    meshIndex,
    primIndex,
    mode,
    vertexCount,
    positions,
    normals,
    uvs,
    joints,
    weights,
    indices,
    morphPositions,
    material,
  };
}

// ─────────────────────────────── 适配器 ───────────────────────────────

export class GltfAdapter extends RendererAdapter {
  /**
   * @param {{
   *   paramMap?: object,            // 覆盖 DEFAULT_BINDINGS（bundle.params 优先）
   *   projection?: 'perspective'|'orthographic', // 默认弱透视
   *   distance?: number,            // 相机距离 = 包围球半径 × distance（默认 2.4）
   *   fitFraction?: number,         // 取景占比（默认 0.44，即直径约占视口 88%）
   *   background?: string|null,     // 背景色；默认透明
   *   cull?: boolean,               // 背面剔除（默认关闭，画家算法双面填充更稳）
   *   maxTriangles?: number,        // 单帧最多收集的三角形（默认 60000）
   *   animation?: string|null,      // 默认动画名（bundle.animation 优先）
   *   loop?: boolean,               // 默认循环
   *   speed?: number,               // 播放倍速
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

    this.projection = this.options.projection === 'orthographic' ? 'orthographic' : 'perspective';
    this.animationName = null;
    this.animation = null;
    this.animTime = 0;
    this.loop = this.options.loop !== false;
    this.speed = num(this.options.speed, 1) || 1;
    this.animationFinished = false;

    this.bindings = [];
    this.driven = Object.create(null);
    this.missing = { params: [], textures: 0, skins: 0 };
    this.lastParams = Object.create(null);

    this._meshes = [];
    this._morphTargets = [];
    this._bounds = null;
    this._camera = null;
    this._view = m4Identity();

    this._locals = null;
    this._worlds = null;
    this._nodeWeights = null;
    this._nodeSkin = null;
    this._frameReady = false;

    this.stats = {
      frames: 0,
      framesRendered: 0,
      framesSubmitted: 0,
      nodesDrawn: 0,
      primitives: 0,
      skippedPrimitives: 0,
      triangles: 0,
      trianglesTotal: 0,
      trianglesDrawn: 0,
      trianglesSkipped: 0,
      droppedTriangles: 0,
      vertices: 0,
      transparentBatches: 0,  // 本帧半透明 primitive 数（有深度缓冲时排在不透明之后、不写深度）
    };

    // ── GPU 直连（submitMesh）──
    // 每个 (node, primitive) 一块网格：positions 每帧按蒙皮/morph 重算，
    // 索引是加载时展开好的静态三角形列表（不每帧重建 → 渲染器只上传一次）。
    this._bridge = new AdapterBridge('GltfAdapter');
    this._gpuRecords = new Map();   // (nodeIndex*100000+primIndex) → 记录
    this._gpuDrawList = [];
    // 提交顺序池（每帧 length=0 后复用）：不透明在前、半透明在后（见 submitMesh）
    this._gpuOrdered = [];
    this._gpuTransparent = [];
    // 上一帧 sink 是否支持深度（变化 → 逐顶点 z 要重算）
    this._depthMode = null;
    this._gpuNextId = 0;
    this._gpuProjection = { ok: false, depth: 0, vertices: 0, behind: 0 };
    this._meshCmd = {
      id: undefined,
      texture: null,
      positions: null,
      uvs: undefined,
      indices: null,
      vertexCount: 0,
      indexCount: 0,
      opacity: 1,
      blend: BLEND_ID.NORMAL,
      blendMode: 'normal',
      visible: true,
      modelUnits: false,
      uvFlipY: true,
      textureIndex: 0,
      depth: 0,
      // 深度缓冲：`depthTest` → 渲染器开 DEPTH_TEST；`transparent` → 排最后且不写深度；
      // `depth` 保留 CPU 平均深度（历史语义，别混用）。
      depthTest: false,
      transparent: false,
      depths: null,
      nodeIndex: -1,
      nodeName: null,
      primitiveIndex: 0,
      material: null,
    };
    this._frameInfo = {
      name: 'gltf',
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
      modelUnits: false,
      uvFlipY: true,
      ndc: true,
    };
    this._submitStats = {
      framesSubmitted: 0,
      drawn: 0,
      triangles: 0,
      textures: 0,
      skippedUnloaded: 0,
      skippedNoTexture: 0,
      skippedUnsupported: 0,
      skippedBehindCamera: 0,
      blendFallbacks: 0,
      rejected: 0,
      // 本帧是否走 GPU 深度（true = 不透明块不再按平均深度排序）
      depth: false,
      transparent: 0,
    };
    this._clearColorSource = null;
    this._clearColor = null;
  }

  get name() {
    return 'gltf';
  }

  // ───────────────────────── 生命周期 ─────────────────────────

  /** @param {{canvas:any,width:number,height:number,dpr:number}} ctx */
  async init(ctx) {
    if (this.disposed) throw new Error('GltfAdapter.init: 实例已 dispose');
    const info = ctx || {};
    this.canvas = info.canvas || null;
    this.dpr = num(info.dpr, 1) > 0 ? num(info.dpr, 1) : 1;
    this.width = num(info.width, 0) > 0 ? num(info.width, 0) : 0;
    this.height = num(info.height, 0) > 0 ? num(info.height, 0) : 0;

    this.ctx = null;
    if (this.canvas && typeof this.canvas.getContext === 'function') {
      try {
        const got = this.canvas.getContext('2d');
        // 无头环境 / mock canvas 允许没有 2d 上下文：退化为「纯逻辑播放」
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
    this._meshes = [];
    this._morphTargets = [];
    this._locals = null;
    this._worlds = null;
    this._nodeWeights = null;
    this._nodeSkin = null;
    this._bounds = null;
    this._camera = null;
    this._frameReady = false;
    this.driven = Object.create(null);
    this._resetGpuState();
  }

  // ───────────────────────── 加载 ─────────────────────────

  /**
   * 加载 glTF / GLB。**适配器不自己 fetch**（与 spine/inochi 一致：调用方读好再传入）。
   *
   * @param {{
   *   source?: object|string|ArrayBuffer|Uint8Array, // .gltf JSON 文本/对象 或 .glb 字节
   *   gltf?: object|string,                          // source 的别名
   *   glb?: ArrayBuffer|Uint8Array,                  // .glb 字节（别名）
   *   json?: object,                                 // 已解析的 glTF JSON
   *   bytes?: ArrayBuffer|Uint8Array,                 // source 的别名
   *   bin?: ArrayBuffer|Uint8Array,                  // 没有 uri 的 buffer #0（GLB 之外手测用）
   *   buffers?: object|Map|Uint8Array,               // 外部 buffer：{ 'sample.bin': bytes }
   *   params?: object,                                // 覆盖参数绑定
   *   animation?: string|null, loop?: boolean, speed?: number, time?: number,
   *   projection?: 'perspective'|'orthographic',
   * }} bundle
   */
  async load(bundle) {
    if (this.disposed) throw new Error('GltfAdapter.load: 实例已 dispose');
    if (bundle == null) throw new Error('[gltf] load(bundle) 需要 { source } / { gltf } / { glb }');
    if (typeof bundle !== 'object') throw new Error('[gltf] load(bundle) 参数必须是对象');

    const pickSource = () => {
      for (const key of ['source', 'gltf', 'glb', 'json', 'bytes', 'data']) {
        if (bundle[key] !== undefined && bundle[key] !== null) return { key, value: bundle[key] };
      }
      return null;
    };
    const picked = pickSource();
    if (!picked) throw new Error('[gltf] bundle 需要 source / gltf / glb / json / bytes 之一');

    this.error = null;
    this._resetGpuState();
    const diag = new Diag();
    let doc;
    try {
      doc = parseGltf(picked.value, {
        buffers: bundle.buffers,
        bin: bundle.bin,
        diag,
      });
    } catch (err) {
      this.error = err;
      throw err;
    }

    this.model = doc;
    try {
      this._prepareModel();
    } catch (err) {
      this.error = err;
      throw err;
    }
    this._morphTargets = [];
    for (const mesh of doc.meshes) {
      for (let t = 0; t < mesh.targetCount; t++) {
        this._morphTargets.push({ meshIndex: mesh.index, targetIndex: t, name: mesh.targetNames[t] || `target${t}` });
      }
    }

    if (bundle.projection === 'orthographic' || bundle.projection === 'perspective') {
      this.projection = bundle.projection;
    }
    this._frameReady = false;
    this.animTime = 0;
    this.animationFinished = false;

    // 动画：bundle.animation 可以是 null（明确不播）/ 动画名；未指定时自动播第一段
    const wanted = bundle.animation === null
      ? null
      : (typeof bundle.animation === 'string'
        ? bundle.animation
        : (typeof this.options.animation === 'string' ? this.options.animation : undefined));
    this.loop = bundle.loop === undefined ? this.options.loop !== false : bundle.loop !== false;
    this.speed = num(bundle.speed, this.speed) || this.speed;

    if (wanted === null) {
      this.animationName = null;
      this.animation = null;
    } else {
      const byName = typeof wanted === 'string'
        ? doc.animations.find((a) => a.name === wanted) || null
        : null;
      const chosen = byName || doc.animations[0] || null;
      if (wanted !== undefined && !byName && doc.animations.length > 0) {
        diag.warn(`[gltf] 请求的动画 "${wanted}" 不存在 → 回退 "${doc.animations[0].name}"`);
      }
      this.animation = chosen ? prepareAnimation(doc, chosen) : null;
      this.animationName = chosen ? chosen.name : null;
    }
    const startTime = num(bundle.time, 0);
    this.animTime = this.animation && this.animation.duration > 0
      ? ((startTime % this.animation.duration) + this.animation.duration) % this.animation.duration
      : 0;

    // 参数绑定：默认 ← 构造参数 ← 卡片声明
    this.paramMap = mergeBindings(DEFAULT_BINDINGS, this.options.paramMap, bundle.params);
    this.bindings = resolveBindings(this.paramMap, doc);
    this.missing.params = this.bindings.filter((b) => b.targets.length === 0).map((b) => b.busKey);
    this.missing.textures = doc.missingTextures;
    this.missing.skins = doc.renderNodes.filter((n) => n.skin !== null && !doc.skins[n.skin]).length;

    this.lastParams = Object.create(null);
    this._evaluateFrame(this.lastParams);
    this._computeBounds();
    this._computeFit();
    this.loaded = true;
    return this;
  }

  // ───────────────────────── 模型准备 ─────────────────────────

  /** 把 accessor 预解析成绘制用的紧凑数组（加载时一次，渲染时零 accessor 读取） */
  _prepareModel() {
    const doc = this.model;
    const diag = doc.diag;
    let primitives = 0;
    let vertices = 0;
    let triangles = 0;
    // 注意：不 filter 掉 null，保持「原始 primitive 下标」与 prepared 下标一一对应
    this._meshes = doc.meshes.map((mesh) => ({
      index: mesh.index,
      name: mesh.name,
      targetCount: mesh.targetCount,
      targetNames: mesh.targetNames,
      primitives: mesh.primitives.map((prim, pi) => {
        const prepared = preparePrimitive(doc, mesh.index, pi, prim, diag);
        if (!prepared) return null;
        primitives++;
        vertices += prepared.vertexCount;
        triangles += prepared.indices.length / 3;
        return prepared;
      }),
    }));

    // 每个节点挂的 mesh 的目标数 → 用于 weights 数组长度
    for (const node of doc.nodes) {
      node.targetCount = node.mesh !== null && doc.meshes[node.mesh] ? doc.meshes[node.mesh].targetCount : 0;
      node.meshWeights = node.mesh !== null && doc.meshes[node.mesh] ? doc.meshes[node.mesh].weights : null;
    }

    this.stats.primitives = primitives;
    this.stats.vertices = vertices;
    this.stats.trianglesTotal = triangles;
    this.stats.skippedPrimitives = diag.counts.unsupportedPrimitiveModes || 0;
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
    const p = params || {};
    this._evaluateFrame(p);
    for (const key of Object.keys(p)) this.lastParams[key] = p[key];
  }

  _advance(dt) {
    const anim = this.animation;
    if (!anim || !(anim.duration > 0)) {
      if (anim) this.animTime = 0;
      return;
    }
    this.animTime += dt * this.speed;
    if (this.loop) {
      this.animTime = ((this.animTime % anim.duration) + anim.duration) % anim.duration;
      this.animationFinished = false;
    } else if (this.animTime >= anim.duration) {
      this.animTime = anim.duration;
      this.animationFinished = true;
    }
  }

  /** 求值整帧：局部 TRS → 参数驱动 → 世界矩阵 → morph weights → 蒙皮矩阵 */
  _evaluateFrame(params) {
    const doc = this.model;
    if (!doc) return;
    const nodes = doc.nodes;
    const count = nodes.length;

    if (!this._locals || this._locals.length !== count) {
      this._locals = nodes.map(() => ({
        translation: [0, 0, 0],
        rotation: [0, 0, 0, 1],
        scale: [1, 1, 1],
      }));
      this._worlds = nodes.map(() => m4Identity());
      this._nodeWeights = new Array(count).fill(null);
      this._nodeSkin = new Array(count).fill(null);
    }

    // 1) 每帧从基础 TRS 重建（避免上一帧动画残留）
    for (let i = 0; i < count; i++) {
      const base = nodes[i].base;
      const local = this._locals[i];
      local.translation[0] = base.translation[0];
      local.translation[1] = base.translation[1];
      local.translation[2] = base.translation[2];
      local.rotation[0] = base.rotation[0];
      local.rotation[1] = base.rotation[1];
      local.rotation[2] = base.rotation[2];
      local.rotation[3] = base.rotation[3];
      local.scale[0] = base.scale[0];
      local.scale[1] = base.scale[1];
      local.scale[2] = base.scale[2];
    }

    // 2) 动画通道（TRS + weights）
    let animWeights = null;
    const anim = this.animation;
    if (anim && anim.channels) {
      for (const track of anim.channels) {
        const value = sampleTrack(track, this.animTime);
        if (!value) continue;
        const local = this._locals[track.node];
        if (!local) continue;
        if (track.path === 'translation') {
          local.translation[0] = value[0];
          local.translation[1] = value[1];
          local.translation[2] = value[2];
        } else if (track.path === 'rotation') {
          local.rotation[0] = value[0];
          local.rotation[1] = value[1];
          local.rotation[2] = value[2];
          local.rotation[3] = value[3];
        } else if (track.path === 'scale') {
          local.scale[0] = value[0];
          local.scale[1] = value[1];
          local.scale[2] = value[2];
        } else if (track.path === 'weights') {
          if (!animWeights) animWeights = new Map();
          animWeights.set(track.node, value);
        }
      }
    }

    // 3) 参数总线的节点旋转绑定（lookX/lookY）——只读 params，绝不写回
    for (const key of Object.keys(this.driven)) delete this.driven[key];
    for (const binding of this.bindings) {
      if (binding.kind !== 'nodeRotation') continue;
      const value01 = busValue01(binding.busKey, params[binding.busKey]);
      if (value01 === null) continue;
      const local = this._locals[binding.nodeIndex];
      if (!local) continue;
      const degrees = lerp(binding.from, binding.to, value01);
      const radians = (degrees * Math.PI) / 180;
      const axis = binding.axis === 'x'
        ? [1, 0, 0]
        : (binding.axis === 'z' ? [0, 0, 1] : [0, 1, 0]);
      const delta = quatFromAxisAngle(axis, radians);
      local.rotation = quatMultiply(local.rotation, delta);
      this.driven[binding.busKey] = {
        t: value01,
        value: degrees,
        kind: binding.kind,
        axis: binding.axis,
        name: binding.nodeName,
      };
    }

    // 4) 世界矩阵：父先子后（doc.order 已拓扑排序，环已在解析时断开）
    for (const index of doc.order) {
      const node = nodes[index];
      const local = this._locals[index];
      const localMatrix = m4Compose(local.translation, local.rotation, local.scale);
      const parent = node.parent;
      this._worlds[index] = parent === null
        ? localMatrix
        : m4Multiply(this._worlds[parent] || m4Identity(), localMatrix);
    }

    // 5) morph weights：node.weights > mesh.weights > 0，再加动画 weights 通道
    for (let i = 0; i < count; i++) {
      const node = nodes[i];
      if (node.mesh === null || !node.targetCount) {
        this._nodeWeights[i] = null;
        continue;
      }
      const targetCount = node.targetCount;
      const weights = new Float32Array(targetCount);
      const baseWeights = Array.isArray(node.weights) && node.weights.length
        ? node.weights
        : (Array.isArray(node.meshWeights) ? node.meshWeights : null);
      if (baseWeights) {
        for (let t = 0; t < targetCount && t < baseWeights.length; t++) weights[t] = num(baseWeights[t], 0);
      }
      const override = animWeights && animWeights.get(i);
      if (override) {
        for (let t = 0; t < targetCount && t < override.length; t++) weights[t] = override[t];
      }
      this._nodeWeights[i] = weights;
    }

    // 6) 参数总线的 morph 绑定
    for (const binding of this.bindings) {
      if (binding.kind !== 'morph') continue;
      const value01 = busValue01(binding.busKey, params[binding.busKey]);
      if (value01 === null) continue;
      const weight = lerp(binding.from, binding.to, value01);
      let applied = 0;
      for (const target of binding.targets) {
        for (const node of doc.renderNodes) {
          if (node.mesh !== target.meshIndex) continue;
          const weights = this._nodeWeights[node.index];
          if (!weights || target.targetIndex >= weights.length) continue;
          weights[target.targetIndex] = weight;
          applied++;
        }
      }
      this.driven[binding.busKey] = {
        t: value01,
        value: weight,
        kind: binding.kind,
        name: binding.targetName,
        targets: applied,
      };
    }

    // 7) 蒙皮矩阵：skinMatrix[j] = jointWorld × inverseBindMatrix[j]
    //    （对全部带 skin 的节点都算，不只是场景里激活的：调试/测试可以直接查）
    for (const node of doc.nodes) {
      if (node.skin === null) continue;
      const skin = doc.skins[node.skin];
      if (!skin) continue;
      const matrices = new Array(skin.joints.length);
      for (let j = 0; j < skin.joints.length; j++) {
        const jointWorld = this._worlds[skin.joints[j]] || m4Identity();
        let ibm = m4Identity();
        if (skin.ibm) {
          const offset = j * 16;
          ibm = new Float64Array(16);
          for (let k = 0; k < 16; k++) ibm[k] = skin.ibm[offset + k];
        }
        matrices[j] = m4Multiply(jointWorld, ibm);
      }
      this._nodeSkin[node.index] = matrices;
    }

    this._frameReady = true;
  }

  /** 惰性求值：已 load 但还没 update 过时，先按空参数求一帧 */
  _ensureFrame() {
    if (!this._frameReady) this._evaluateFrame(this.lastParams || {});
  }

  // ───────────────────────── 几何查询（测试/调试） ─────────────────────────

  _findNode(indexOrName) {
    if (Number.isInteger(indexOrName)) {
      return this.model && indexOrName >= 0 && indexOrName < this.model.nodes.length
        ? this.model.nodes[indexOrName]
        : null;
    }
    if (typeof indexOrName === 'string' && this.model) {
      const norm = normName(indexOrName);
      return this.model.nodes.find((n) => n.rawName === indexOrName)
        || this.model.nodes.find((n) => n.norm === norm)
        || this.model.nodes.find((n) => n.norm.includes(norm) && norm.length > 0)
        || null;
    }
    return null;
  }

  /** 节点世界矩阵副本（测试/调试用；不存在返回 null） */
  nodeWorldMatrix(indexOrName) {
    const node = this._findNode(indexOrName);
    if (!node) return null;
    this._ensureFrame();
    return this._worlds[node.index] ? Float64Array.from(this._worlds[node.index]) : null;
  }

  /** 节点当前局部 TRS（测试/调试用） */
  nodeLocalTRS(indexOrName) {
    const node = this._findNode(indexOrName);
    if (!node) return null;
    this._ensureFrame();
    const local = this._locals[node.index];
    return {
      translation: local.translation.slice(),
      rotation: local.rotation.slice(),
      scale: local.scale.slice(),
    };
  }

  /** 蒙皮节点各 joint 的蒙皮矩阵副本（测试/调试用） */
  jointMatrices(indexOrName) {
    const node = this._findNode(indexOrName);
    if (!node || node.skin === null) return null;
    this._ensureFrame();
    const matrices = this._nodeSkin[node.index];
    return matrices ? matrices.map((m) => Float64Array.from(m)) : null;
  }

  /** 节点当前 morph weights 副本（顺序 = mesh.extras.targetNames） */
  getMorphWeights(indexOrName) {
    const node = this._findNode(indexOrName);
    if (!node || node.mesh === null) return null;
    this._ensureFrame();
    const weights = this._nodeWeights[node.index];
    return weights ? Float32Array.from(weights) : null;
  }

  /**
   * 计算节点某个 primitive 的**世界坐标顶点**：morph（weights）→ 蒙皮（JOINTS/WEIGHTS/IBM）
   * 或刚体（节点世界矩阵）。这是验证「morph weight 0→1 顶点有可测位移」的公开入口。
   *
   * 注意：**公开 API 每次返回新数组**（调用方可以持有）；每帧热路径（submitMesh /
   * collectTriangles）不要调它，改用 `_computeVertexPositionsInto()` 写进复用缓冲 ——
   * 否则一个 5 万顶点的模型每帧就是 600 KB 的短命数组。
   *
   * @returns {Float32Array} 长度 = vertexCount × 3（节点/primitive 不存在时为空数组）
   */
  computeVertexPositions(indexOrName, primitiveIndex = 0) {
    const empty = new Float32Array(0);
    const node = this._findNode(indexOrName);
    if (!node || node.mesh === null) return empty;
    const mesh = this._meshes[node.mesh];
    if (!mesh) return empty;
    const prim = mesh.primitives[primitiveIndex];
    if (!prim) return empty;
    this._ensureFrame();
    const out = new Float32Array(prim.vertexCount * 3);
    return this._computeVertexPositionsInto(node, primitiveIndex, out) || empty;
  }

  /**
   * `computeVertexPositions` 的零分配版本：把结果写进调用方提供的 `out`（长度必须 = 顶点数×3）。
   * 调用前需保证 `_ensureFrame()` 已经跑过（submitMesh / collectTriangles 都会先调）。
   * @returns {Float32Array|null} out；节点/primitive 不存在或 out 长度不对时 null
   */
  _computeVertexPositionsInto(node, primitiveIndex, out) {
    if (!node || node.mesh === null || !out) return null;
    const mesh = this._meshes[node.mesh];
    if (!mesh) return null;
    const prim = mesh.primitives[primitiveIndex];
    if (!prim) return null;
    const count = prim.vertexCount;
    if (out.length !== count * 3) return null;

    const weights = this._nodeWeights[node.index];
    const morphPositions = prim.morphPositions;
    const skinMatrices = node.skin !== null ? this._nodeSkin[node.index] : null;
    const joints = prim.joints;
    const skinWeights = prim.weights;
    const world = this._worlds[node.index] || m4Identity();
    const base = prim.positions;

    for (let v = 0; v < count; v++) {
      let x = base[v * 3];
      let y = base[v * 3 + 1];
      let z = base[v * 3 + 2];

      if (weights && morphPositions.length) {
        for (let t = 0; t < morphPositions.length; t++) {
          const delta = morphPositions[t];
          const w = weights[t] || 0;
          if (!delta || w === 0) continue;
          x += delta[v * 3] * w;
          y += delta[v * 3 + 1] * w;
          z += delta[v * 3 + 2] * w;
        }
      }

      if (skinMatrices && joints && skinWeights) {
        let ox = 0;
        let oy = 0;
        let oz = 0;
        for (let k = 0; k < 4; k++) {
          const w = skinWeights[v * 4 + k];
          if (!(w > 0)) continue;
          const matrix = skinMatrices[joints[v * 4 + k]];
          if (!matrix) continue;
          ox += w * (matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12]);
          oy += w * (matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13]);
          oz += w * (matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14]);
        }
        out[v * 3] = ox;
        out[v * 3 + 1] = oy;
        out[v * 3 + 2] = oz;
      } else {
        out[v * 3] = world[0] * x + world[4] * y + world[8] * z + world[12];
        out[v * 3 + 1] = world[1] * x + world[5] * y + world[9] * z + world[13];
        out[v * 3 + 2] = world[2] * x + world[6] * y + world[10] * z + world[14];
      }
    }
    return out;
  }

  /** 世界包围盒（load 时按绑定姿势算一次；用于自动取景） */
  _computeBounds() {
    const doc = this.model;
    if (!doc) {
      this._bounds = null;
      return;
    }
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    let seen = 0;
    for (const node of doc.renderNodes) {
      const mesh = this._meshes[node.mesh];
      if (!mesh) continue;
      for (let pi = 0; pi < mesh.primitives.length; pi++) {
        const positions = this.computeVertexPositions(node.index, pi);
        for (let i = 0; i < positions.length; i += 3) {
          const x = positions[i];
          const y = positions[i + 1];
          const z = positions[i + 2];
          if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (z < minZ) minZ = z;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
          if (z > maxZ) maxZ = z;
          seen++;
        }
      }
    }
    if (!seen) {
      this._bounds = { center: [0, 0, 0], radius: 1, min: [-1, -1, -1], max: [1, 1, 1] };
      return;
    }
    const min = [minX, minY, minZ];
    const max = [maxX, maxY, maxZ];
    const center = [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2];
    const radius = Math.max(1e-4, 0.5 * Math.hypot(maxX - minX, maxY - minY, maxZ - minZ));
    this._bounds = { center, radius, min, max };
  }

  /** 自动取景：固定相机看 -Z，弱透视（默认）或正交；取景比例保证模型落在视口内 */
  _computeFit() {
    const bounds = this._bounds;
    if (!bounds || !this.width || !this.height) {
      this._camera = null;
      this._view = m4Identity();
      return;
    }
    const distanceScale = num(this.options.distance, 2.4) > 0.1 ? num(this.options.distance, 2.4) : 2.4;
    const fitFraction = num(this.options.fitFraction, 0.44) > 0.01 ? num(this.options.fitFraction, 0.44) : 0.44;
    const radius = Math.max(1e-4, bounds.radius);
    const dist = radius * distanceScale;
    const minSide = Math.min(this.width, this.height);
    const focal = fitFraction * minSide * (dist / radius);
    const orthoScale = (fitFraction * minSide) / radius;
    this._camera = {
      center: bounds.center.slice(),
      radius,
      dist,
      cx: this.width / 2,
      cy: this.height / 2,
      focal,
      orthoScale,
      near: Math.max(1e-5, radius * 0.01),
    };
    this._view = m4Identity();
  }

  /** 世界坐标 → 屏幕（CSS 像素）；`visible=false` 表示在相机背后/太近 */
  projectPoint(point) {
    const cam = this._camera;
    if (!cam || !point || point.length < 3) return { x: 0, y: 0, depth: 0, visible: false };
    const vx = point[0] - cam.center[0];
    const vy = point[1] - cam.center[1];
    const vz = point[2] - cam.center[2];
    const depth = cam.dist - vz;
    if (!(depth > cam.near) || !Number.isFinite(depth)) {
      return { x: 0, y: 0, depth: Number.isFinite(depth) ? depth : 0, visible: false };
    }
    if (this.projection === 'orthographic') {
      return {
        x: cam.cx + vx * cam.orthoScale,
        y: cam.cy - vy * cam.orthoScale,
        depth,
        visible: true,
      };
    }
    const k = cam.focal / depth;
    const x = cam.cx + vx * k;
    const y = cam.cy - vy * k;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { x: 0, y: 0, depth, visible: false };
    return { x, y, depth, visible: true };
  }

  /**
   * 收集本帧所有可见三角形（画家算法的输入）：
   * 世界顶点 → 投影 → 深度（各顶点平均）→ 按远到近排序 → 纯色 + 法线明暗。
   */
  collectTriangles() {
    if (this.disposed || !this.model || !this.loaded) return [];
    this._ensureFrame();
    const cam = this._camera;
    if (!cam) return [];

    const list = [];
    const maxTriangles = Number.isInteger(this.options.maxTriangles) && this.options.maxTriangles > 0
      ? this.options.maxTriangles
      : 60000;
    let skipped = 0;
    let dropped = 0;
    const nodesDrawn = new Set();

    for (const node of this.model.renderNodes) {
      const mesh = this._meshes[node.mesh];
      if (!mesh) continue;
      for (let pi = 0; pi < mesh.primitives.length; pi++) {
        const prim = mesh.primitives[pi];
        if (!prim) continue;
        // 画家算法也是每帧路径：写进 GPU 记录里的复用 world 缓冲，不每帧 new
        const rec = this._gpuRecord(node, pi, prim);
        if (!rec) continue;
        const positions = this._computeVertexPositionsInto(node, pi, rec.world);
        if (!positions) continue;
        const indices = prim.indices;
        const triangleCount = indices.length / 3;
        for (let t = 0; t < triangleCount; t++) {
          if (list.length >= maxTriangles) {
            dropped += triangleCount - t;
            break;
          }
          const i0 = indices[t * 3];
          const i1 = indices[t * 3 + 1];
          const i2 = indices[t * 3 + 2];
          const ax = positions[i0 * 3], ay = positions[i0 * 3 + 1], az = positions[i0 * 3 + 2];
          const bx = positions[i1 * 3], by = positions[i1 * 3 + 1], bz = positions[i1 * 3 + 2];
          const cx = positions[i2 * 3], cy = positions[i2 * 3 + 1], cz = positions[i2 * 3 + 2];
          if (!Number.isFinite(ax + ay + az + bx + by + bz + cx + cy + cz)) {
            skipped++;
            continue;
          }
          const p0 = this.projectPoint([ax, ay, az]);
          const p1 = this.projectPoint([bx, by, bz]);
          const p2 = this.projectPoint([cx, cy, cz]);
          if (!p0.visible || !p1.visible || !p2.visible) {
            skipped++;
            continue;
          }
          // 屏幕空间有向面积：退化三角形直接跳过（不能给 canvas 画零面积路径）
          const area2 = (p1.x - p0.x) * (p2.y - p0.y) - (p1.y - p0.y) * (p2.x - p0.x);
          if (!Number.isFinite(area2) || Math.abs(area2) < 1e-7) {
            skipped++;
            continue;
          }
          if (this.options.cull && area2 > 0) {
            skipped++;
            continue;
          }

          // 世界空间面法线（双面光照用绝对值）→ 简易 Lambert 明暗
          const ux = bx - ax, uy = by - ay, uz = bz - az;
          const vx = cx - ax, vy = cy - ay, vz = cz - az;
          let nx = uy * vz - uz * vy;
          let ny = uz * vx - ux * vz;
          let nz = ux * vy - uy * vx;
          const nlen = Math.hypot(nx, ny, nz);
          let shade = 1;
          if (nlen > 1e-9) {
            nx /= nlen; ny /= nlen; nz /= nlen;
            const d = Math.abs(nx * LIGHT_DIR[0] + ny * LIGHT_DIR[1] + nz * LIGHT_DIR[2]);
            shade = prim.material.unlit ? 1 : 0.55 + 0.45 * d;
          } else {
            shade = 0.55;
          }
          const color = prim.material.baseColor;
          const alpha = prim.material.alphaMode === 'OPAQUE' ? 1 : clamp01(color[3]);
          if (prim.material.alphaMode === 'MASK' && alpha < 0.5) {
            skipped++;
            continue;
          }
          list.push({
            depth: (p0.depth + p1.depth + p2.depth) / 3,
            x0: p0.x, y0: p0.y,
            x1: p1.x, y1: p1.y,
            x2: p2.x, y2: p2.y,
            color: `rgb(${Math.round(clamp01(color[0] * shade) * 255)},${Math.round(clamp01(color[1] * shade) * 255)},${Math.round(clamp01(color[2] * shade) * 255)})`,
            alpha,
            nodeIndex: node.index,
            material: prim.material.name,
          });
          nodesDrawn.add(node.index);
        }
      }
    }

    // 画家算法：远的先画（depth 越大越远）
    list.sort((a, b) => b.depth - a.depth);
    this.stats.triangles = list.length;
    this.stats.trianglesSkipped = skipped;
    this.stats.droppedTriangles = dropped;
    this.stats.nodesDrawn = nodesDrawn.size;
    return list;
  }

  // ───────────────────────── 渲染 ─────────────────────────

  render() {
    if (this.disposed || !this.model || !this.loaded) return;
    const ctx = this.ctx;
    if (!ctx || typeof ctx.setTransform !== 'function' || typeof ctx.clearRect !== 'function') return;
    if (!this.width || !this.height) return;

    const dpr = this.dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1;
    if (typeof ctx.globalCompositeOperation === 'string') ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, this.width, this.height);
    if (typeof this.options.background === 'string') {
      ctx.fillStyle = this.options.background;
      if (typeof ctx.fillRect === 'function') ctx.fillRect(0, 0, this.width, this.height);
    }

    const triangles = this.collectTriangles();
    let drawn = 0;
    for (const tri of triangles) {
      if (typeof ctx.beginPath !== 'function' || typeof ctx.moveTo !== 'function'
        || typeof ctx.lineTo !== 'function' || typeof ctx.fill !== 'function') {
        break;
      }
      ctx.beginPath();
      ctx.moveTo(tri.x0, tri.y0);
      ctx.lineTo(tri.x1, tri.y1);
      ctx.lineTo(tri.x2, tri.y2);
      if (typeof ctx.closePath === 'function') ctx.closePath();
      ctx.fillStyle = tri.color;
      ctx.globalAlpha = tri.alpha;
      ctx.fill();
      drawn++;
    }

    ctx.globalAlpha = 1;
    if (typeof ctx.globalCompositeOperation === 'string') ctx.globalCompositeOperation = 'source-over';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.stats.trianglesDrawn = drawn;
    this.stats.framesRendered++;
  }

  /**
   * 把本帧的三角形提交给外部渲染器（双模式，识别规则同 live2d.js）。
   *
   * ── A. WebGL 直连 ───────────────────────────────────────────────────────
   * ```js
   * const renderer = createRenderer({ canvas, prefer: 'webgl2' });
   * adapter.update(dt, params);
   * if (renderer) adapter.submitMesh(renderer); else adapter.render(); // 每帧二选一
   * ```
   *   - **一个 (node, primitive) 一块网格**：顶点 = 蒙皮/morph 后的世界坐标经相机投影成
   *     **NDC**；索引 = 加载时展开好的静态三角形列表（渲染器只上传一次）；
   *   - **前后关系由 sink 能力决定**：
   *     · sink 有真深度缓冲（`capabilities.depth`，即宿主用 `createRenderer({depth:true})`）→
   *       不透明块**保持节点顺序**、逐顶点 NDC z 交给 GPU（DEPTH_TEST + LESS），
   *       **不做按平均深度的整体排序**；半透明块（`alphaMode=BLEND`）排最后、`depthMask(false)`、
   *       内部按平均深度远→近；
   *     · sink 没有深度缓冲（通用 sink / mock）→ 旧的 CPU 画家算法（平均深度远→近），行为不变；
   *   - 材质：用 1×1 纯色贴图还原 `baseColorFactor`，透明度走 `mesh.opacity`；
   *     `alphaMode=BLEND` 按普通 alpha 混合；`MASK` 且 alpha<0.5 整块跳过（与 Canvas2D 同口径）；
   *   - **已知缺口**：Canvas2D 的逐三角形 Lambert 明暗、背面剔除、`baseColorTexture`
   *     在 GPU 路径不还原（详见 docs/GPU_BACKENDS.md §5）；整块 primitive 落在相机
   *     背后时整块跳过并计数（2D NDC 没有裁剪，写假坐标会把三角形拉满屏幕）。
   *
   * ── B. 通用 sink ────────────────────────────────────────────────────────
   * `positions` 仍然是 **NDC**（3D 投影是后端内部知识，通用 sink 无法重算），`mesh.ndc = true`；
   * `texture = null`（纯色材质没有图片源），颜色只在直连模式下用 1×1 贴图还原。
   *
   * @param {object|Function} sink 渲染器对象（带 submitMesh）或单个函数
   * @returns {object} 本帧提交统计（`this._submitStats`，复用对象）
   */
  submitMesh(sink) {
    const bridge = this._bridge;
    const mode = bridge.resolve(sink);
    const out = this._submitStats;
    if (this.disposed || !this.model || !this.loaded) return out;
    const cam = this._camera;
    if (!cam || !this.width || !this.height) return out;
    this._ensureFrame();
    const direct = mode === SINK_MODE.DIRECT;
    const stats = this.stats;
    const orthographic = this.projection === 'orthographic';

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
    info.scale = 1;
    info.offsetX = 0;
    info.offsetY = 0;
    info.background = background;
    info.frames = stats.frames;
    info.drawables = this.model.renderNodes.length;
    bridge.begin(info, direct ? this._clearColor : null);

    // ── 1) 逐 primitive：蒙皮/morph 顶点 → NDC（+ 逐顶点 z，深度模式下）──
    // 深度能力探测：只有渲染器真有深度缓冲（`createRenderer({depth:true})`）才走 GPU 前后关系，
    // 否则退回 CPU 画家排序（通用 sink / mock / 2D 上下文）。
    const depthOk = sinkSupportsDepth(bridge.sink);
    if (depthOk !== this._depthMode) this._depthMode = depthOk;
    const drawList = this._gpuDrawList;
    drawList.length = 0;
    const projection = this._gpuProjection;
    let behind = 0;

    for (let n = 0; n < this.model.renderNodes.length; n++) {
      const node = this.model.renderNodes[n];
      const mesh = this._meshes[node.mesh];
      if (!mesh) continue;
      for (let pi = 0; pi < mesh.primitives.length; pi++) {
        const prim = mesh.primitives[pi];
        if (!prim) continue;
        const rec = this._gpuRecord(node, pi, prim);
        if (!rec) continue;
        const world = this._computeVertexPositionsInto(node, pi, rec.world);
        if (!world) {
          rec.visible = false;
          continue;
        }
        project3DToNdc(
          world, rec.positions, cam, orthographic, this.width, this.height, projection,
          depthOk ? rec.depthZ : null,
        );
        if (!projection.ok) {
          // 顶点在相机背后：整块跳过（没有裁剪，不能提交假 NDC）
          rec.visible = false;
          behind++;
          continue;
        }
        rec.depth = projection.depth;
        rec.visible = true;
        drawList.push(rec);
      }
    }

    // ── 2) 提交顺序 ──
    // 有深度缓冲：不透明块**保持节点/primitive 顺序**（不再按平均深度排序 —— 层次错乱的根因），
    //   半透明块排最后、内部按平均深度远→近。
    // 无深度缓冲：旧的画家算法（整体按平均深度远→近）。
    // 半透明判定在**这一帧**算（`alphaMode=BLEND` 或 baseColor.a<1），与后面 cmd.transparent 同一判据。
    const ordered = this._gpuOrdered;
    ordered.length = 0;
    const transparents = this._gpuTransparent;
    transparents.length = 0;
    if (depthOk) {
      for (let i = 0; i < drawList.length; i++) {
        const rec = drawList[i];
        const material = rec.material;
        if (material.alphaMode === 'BLEND' || clamp01(material.baseColor[3]) < 0.999) {
          transparents.push(rec);
        } else {
          ordered.push(rec);
        }
      }
      if (transparents.length > 1) transparents.sort((a, b) => b.depth - a.depth);
      for (let i = 0; i < transparents.length; i++) ordered.push(transparents[i]);
    } else {
      if (drawList.length > 1) drawList.sort((a, b) => b.depth - a.depth);
      for (let i = 0; i < drawList.length; i++) ordered.push(drawList[i]);
    }

    // ── 3) 逐块提交 ──
    const cmd = this._meshCmd;
    let submitted = 0;
    let triangles = 0;
    let transparentDrawn = 0;
    for (let i = 0; i < ordered.length; i++) {
      const rec = ordered[i];
      const material = rec.material;
      const color = material.baseColor;
      let opacity = material.alphaMode === 'OPAQUE' ? 1 : clamp01(color[3]);
      if (material.alphaMode === 'MASK' && opacity < 0.5) {
        // MASK 的 alpha test 在 GPU 路径没有等价实现 → 整块跳过（Canvas2D 也是逐三角形跳过）
        bridge.frame.skippedUnsupported++;
        continue;
      }
      if (!(opacity > 0.002)) continue;

      const texture = bridge.solidTexture(mode, color[0], color[1], color[2]);
      if (direct && !texture) {
        bridge.frame.skippedNoTexture++;
        continue;
      }

      cmd.id = direct ? rec.id : undefined;
      cmd.texture = texture;
      cmd.positions = rec.positions;
      cmd.uvs = rec.uvs;
      cmd.indices = rec.indices;
      cmd.vertexCount = rec.vertexCount;
      cmd.indexCount = rec.indices.length;
      cmd.opacity = opacity;
      cmd.blend = BLEND_ID.NORMAL;
      cmd.blendMode = 'normal';
      cmd.visible = true;
      cmd.modelUnits = false;
      cmd.uvFlipY = true;
      cmd.textureIndex = rec.textureIndex;
      cmd.depth = rec.depth;                // CPU 平均深度（诊断/无深度 sink 的排序依据）
      cmd.depthTest = depthOk;              // → DEPTH_TEST + LESS + depthMask(true)
      // 与第 2 步的排序桶用同一个判据（本帧 alphaMode/baseColor.a）
      cmd.transparent = depthOk
        && (material.alphaMode === 'BLEND' || clamp01(color[3]) < 0.999);
      cmd.depths = depthOk ? rec.depthZ : null;
      cmd.nodeIndex = rec.nodeIndex;
      cmd.nodeName = rec.nodeName;
      cmd.primitiveIndex = rec.primIndex;
      cmd.material = material.name;
      if (bridge.submit(cmd)) {
        submitted++;
        triangles += rec.indices.length / 3;
        if (cmd.transparent) transparentDrawn++;
      }
    }

    stats.triangles = triangles;
    stats.trianglesDrawn = triangles;
    stats.transparentBatches = transparentDrawn;
    stats.framesSubmitted++;

    const f = bridge.frame;
    out.framesSubmitted = stats.framesSubmitted;
    out.drawn = f.meshes;
    out.triangles = f.triangles;
    out.textures = f.textures;
    out.skippedUnloaded = f.skippedUnloaded;
    out.skippedNoTexture = f.skippedNoTexture;
    out.skippedUnsupported = f.skippedUnsupported;
    out.skippedBehindCamera = behind;
    out.blendFallbacks = f.blendFallbacks;
    out.rejected = f.rejected;
    out.depth = depthOk;
    out.transparent = stats.transparentBatches;
    bridge.end(out);
    return out;
  }

  /**
   * 取（必要时创建）某个 primitive 的提交记录：稳定 id + NDC 位置缓冲 + 静态索引。
   * 顶点数/索引数变化（换模型）会重建；动画只改 positions。
   * @returns {object|null} null = 空网格（调用方跳过）
   */
  _gpuRecord(node, primIndex, prim) {
    const key = node.index * 100000 + primIndex;
    const cached = this._gpuRecords.get(key);
    if (cached) return cached;
    const vertexCount = prim.vertexCount;
    if (!(vertexCount >= 3) || !prim.indices || prim.indices.length < 3) return null;

    // WebGL1 兼容：顶点数允许时把 Uint32 索引降成 Uint16（只建一次）
    const indices = prim.indices instanceof Uint16Array
      ? prim.indices
      : (vertexCount <= 65535 ? Uint16Array.from(prim.indices) : prim.indices);

    let uvs;
    if (prim.uvs && prim.uvs.length >= vertexCount * 2) {
      uvs = new Float32Array(vertexCount * 2);
      for (let i = 0; i < vertexCount; i++) {
        const u = prim.uvs[i * 2];
        const v = prim.uvs[i * 2 + 1];
        uvs[i * 2] = Number.isFinite(u) ? u : 0.5;
        // glTF 的 TEXCOORD 原点在图片左上（与 GL 相反）→ 翻成 V-up
        uvs[i * 2 + 1] = Number.isFinite(v) ? 1 - v : 0.5;
      }
    }

    const nextId = this._gpuNextId++;
    const color = prim.material.baseColor;
    const record = {
      id: this._bridge.id * 100000 + nextId,
      index: nextId,
      nodeIndex: node.index,
      nodeName: node.rawName || node.name || null,
      primIndex,
      vertexCount,
      material: prim.material,
      indices,
      uvs,
      positions: new Float32Array(vertexCount * 2),
      // 逐顶点世界坐标复用缓冲（热路径 `_computeVertexPositionsInto` 写这里；
      // 之前每帧每个 primitive 都 new 一个 vertexCount×3 的数组）
      world: new Float32Array(vertexCount * 3),
      // 逐顶点 NDC z（深度缓冲用；只在 sink 有深度缓冲时才填/提交）
      depthZ: new Float32Array(vertexCount),
      // 半透明快照（load 时，仅供诊断）：真正的排序判据在 submitMesh 里按本帧 alphaMode/baseColor.a 重算。
      // MASK 由 submitMesh 整块跳过（GPU 路径没有 alpha test），不参与排序。
      transparent: prim.material.alphaMode === 'BLEND' || clamp01(color[3]) < 0.999,
      // 批处理分组键 = 8bit RGB（同一材质色的 primitive 才是同一个 draw run）
      textureIndex: (Math.round(clamp01(color[0]) * 255) << 16)
        | (Math.round(clamp01(color[1]) * 255) << 8)
        | Math.round(clamp01(color[2]) * 255),
      depth: 0,
      visible: false,
    };
    this._gpuRecords.set(key, record);
    return record;
  }

  /** 换模型时丢掉 GPU 记录 / 纯色贴图缓存 */
  _resetGpuState() {
    this._gpuRecords.clear();
    this._gpuDrawList.length = 0;
    this._gpuNextId = 0;
    this._bridge.reset();
  }

  // ───────────────────────── 动画控制 ─────────────────────────

  /** 切动画；`null` = 停止播放。未知名字不抛错（保持原动画） */
  setAnimation(name, { loop, speed } = {}) {
    if (!this.model) return false;
    if (name === null) {
      this.animation = null;
      this.animationName = null;
      this.animTime = 0;
      this.animationFinished = false;
      this._frameReady = false;
      return true;
    }
    const found = this.model.animations.find((a) => a.name === name);
    if (!found) {
      this.model.diag.warn(`setAnimation("${name}")：动画不存在 → 保持 "${this.animationName || '(无)'}"`);
      return false;
    }
    this.animation = prepareAnimation(this.model, found);
    this.animationName = found.name;
    this.animTime = 0;
    this.animationFinished = false;
    if (loop !== undefined) this.loop = loop !== false;
    if (speed !== undefined) this.speed = num(speed, this.speed) || this.speed;
    this._frameReady = false;
    return true;
  }

  /** 定位到动画时间（秒）；超界按动画时长夹取 */
  seek(seconds) {
    const anim = this.animation;
    if (!anim || !(anim.duration > 0)) {
      this.animTime = 0;
      return 0;
    }
    this.animTime = clamp(num(seconds, 0), 0, anim.duration);
    this.animationFinished = false;
    this._frameReady = false;
    return this.animTime;
  }

  // ───────────────────────── 信息 ─────────────────────────

  getInfo() {
    const doc = this.model;
    const morphWeights = [];
    if (doc && this._nodeWeights) {
      for (const node of doc.renderNodes) {
        const weights = this._nodeWeights[node.index];
        if (weights) morphWeights.push({ node: node.name, weights: Array.from(weights) });
      }
    }
    return {
      name: this.name,
      loaded: this.loaded,
      format: doc ? doc.format : null,
      version: doc ? doc.version : null,
      generator: doc ? doc.generator : '',
      nodes: doc ? doc.nodes.length : 0,
      meshes: doc ? doc.meshes.length : 0,
      primitives: doc ? this.stats.primitives : 0,
      triangles: doc ? Math.floor(this.stats.trianglesTotal || 0) : 0,
      materials: doc ? doc.materials.length : 0,
      skins: doc ? doc.skins.length : 0,
      joints: doc ? doc.skins.reduce((sum, s) => sum + s.joints.length, 0) : 0,
      animations: doc ? doc.animations.map((a) => a.name) : [],
      animation: this.animationName,
      duration: this.animation ? this.animation.duration : 0,
      time: this.animTime,
      loop: this.loop,
      projection: this.projection,
      // 3D 后端：网格 + morph（物理/换贴图没有）
      caps: CAP.MESH | CAP.MORPH,
      support: GLTF_SUPPORT,
      morphTargets: this._morphTargets.map((t) => ({
        mesh: doc && doc.meshes[t.meshIndex] ? doc.meshes[t.meshIndex].name : '',
        meshIndex: t.meshIndex,
        index: t.targetIndex,
        name: t.name,
      })),
      morphWeights,
      bindings: this.bindings.map((b) => ({
        busKey: b.busKey,
        kind: b.kind,
        target: b.kind === 'morph' ? b.targetName : b.nodeName,
      })),
      missing: {
        params: this.missing.params.slice(),
        textures: doc ? doc.missingTextures : 0,
        skins: this.missing.skins,
      },
      driven: { ...this.driven },
      stats: { ...this.stats },
      warnings: doc ? doc.diag.warnings.slice(0, 20) : [],
      warningCount: doc ? doc.diag.total : 0,
      counts: doc ? { ...doc.diag.counts } : {},
      error: this.error,
    };
  }

  /** GPU 直连统计（桥接层 + 提交计数；调试/HUD 用，冷路径） */
  getGpuInfo() {
    return this._bridge.getFrameStats();
  }
}

export default GltfAdapter;
