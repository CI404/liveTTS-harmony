/**
 * VMD —— MMD 动作文件（`.vmd`）的**自研**解析 + 采样。
 *
 * 定位：VMD 是 MikuMikuDance 的公开交换格式（不是专有容器），因此解析、插值与采样全部由
 * 引擎自己做，零第三方依赖。**这个文件不知道 PMX、不知道渲染器**：只做「字节 → 关键帧 → 数值」。
 * 播放（骨骼名映射、时间轴、驱动 `pmx.setBone`）在 `src/anim/vmd-player.js`；
 * 人读版规范与已知差异见 `docs/VMD_RUNTIME.md`。
 *
 * ── 文件结构（Little-Endian）──────────────────────────────────────────────
 *   Header
 *     30B  signature —— `"Vocaloid Motion Data 0002"`（MMD 多模型版）或
 *                       `"Vocaloid Motion Data file"`（1.30 及更早）
 *     20B  modelName（Shift-JIS；0001 版是 **10B**；0x00 或 0xFD 之后的字节是填充）
 *   u32 boneCount    → 111B/帧：name[15] frame(u32) pos(3f) rot(4f, x,y,z,w) interp[64]
 *   u32 morphCount   → 23B/帧： name[15] frame(u32) weight(f32)
 *   u32 cameraCount  → 61B/帧： frame distance interest(3f) rotate(3f) interp[24] fov(u32) persp(u8)
 *   u32 lightCount   → 28B/帧： frame color(3f) position(3f)
 *   u32 shadowCount  → 9B/帧：  frame type(u8) distance(f32)        （MMD 6.19+）
 *   u32 propertyCount（显示 / IK on-off；MMD 7.40+，可变长）
 *       → 9B/帧 + 21B×IK 数：frame(u32) show(u8) ikCount(u32) [name[20] enable(u8)]…
 *
 * 各段在真实文件里都可能**提前结束**（老版本 MMD 不写后段）：缺段按 0 处理，截断记 warning，
 * **不抛错**——只有「头/第一个计数都读不出来」才抛 `VmdError`。
 *
 * ── 64 字节插值块（**全文件最容易读错的地方**）───────────────────────────────
 * 体素（0..127）归一化后是三次贝塞尔的 4 个控制点里的 2 个：
 *   曲线 = (0,0) → (x1,y1) → (x2,y2) → (127,127)，时间 t∈[0,1] 对 x 反解参数再取 y。
 *
 * **不是**按「X 占 0..3、Y 占 4..7」平铺。真实布局是 4 个 16 字节块，每块**第 0 列**才是该通道
 * 的 4 个参数（其余列是同一组数值的循环平移副本 + 2 个物理开关字节）：
 *
 *     通道 0 / X：b[ 0], b[ 4], b[ 8], b[12]
 *     通道 1 / Y：b[16], b[20], b[24], b[28]
 *     通道 2 / Z：b[32], b[36], b[40], b[44]
 *     通道 3 / 旋转：b[48], b[52], b[56], b[60]
 *
 * 参照：针金「VMDメモ」的分块表、MMD Tools 的 `interp[idx : idx+16 : 4]`、babylon-mmd
 * 对 `phy1/phy2` 的说明（b[2]/b[3] 在 MMD 7.40+ 被物理开关占用，所以不能当 Z/R 的 x1 用）。
 * 本实现统一从**副本的封头位置**读（上面 4 行），老文件/新文件都能读对。
 *
 * 语义要点（与 MMD 对齐）：
 *  - **后一关键帧的插值曲线**决定它和前一关键帧之间的那一段（MMD Tools / mmd-io 口径）；
 *  - 位移 X/Y/Z 各自按自己的曲线 lerp；旋转用同一条权重做 slerp（最短弧，MMD 是 Quaternion+Slerp）；
 *  - 表情（morph）关键帧**没有**插值块，按帧号线性插值（MMD 口径）；
 *  - 首帧之前 / 末帧之后保持端点值（不循环；循环是播放器的事）。
 *
 * ── Shift-JIS ────────────────────────────────────────────────────────────
 * 骨名/表情名/模型名都是 Shift-JIS（PMX 是 UTF-16，所以**必须按名映射**）。
 * 优先 `TextDecoder('shift_jis')`；环境不支持时降级为「ASCII 直通」（高位字节丢弃）并计数
 * `vmd.encoding.fallbackCount`（别名 `vmd.sjisFallback`），**绝不抛错**。
 *
 * ── 性能纪律 ─────────────────────────────────────────────────────────────
 * 解析只在 load 时做一次；每通道曲线在 111B 帧里只抽 16B 存成 `Uint8Array`（43k 帧 ≈ 0.7 MB），
 * 采样函数 `sampleBoneTrack/sampleMorphTrack` 零分配（不建对象、不 slice），
 * 用「轨道起点 + 计数」的扁平数组 + 二分查找。
 */

/** MMD 的固定帧率（VMD 里帧号就是 30fps 下的帧数） */
export const VMD_FPS = 30;

/** 0002 版签名（多模型版，MMD 2.0+） */
export const VMD_SIGNATURE_0002 = 'Vocaloid Motion Data 0002';
/** 0001 版签名（MMD 1.30 及更早；模型名只有 10 字节） */
export const VMD_SIGNATURE_0001 = 'Vocaloid Motion Data file';

/** 头 30 字节；0001 的模型名 10 字节，0002 是 20 字节 */
export const VMD_HEADER_BYTES = 30;
/** 骨骼帧固定字节数 */
export const VMD_BONE_FRAME_BYTES = 15 + 4 + 12 + 16 + 64; // 111
/** 表情帧固定字节数 */
export const VMD_MORPH_FRAME_BYTES = 15 + 4 + 4; // 23
/** 镜头帧固定字节数 */
export const VMD_CAMERA_FRAME_BYTES = 4 + 4 + 12 + 12 + 24 + 4 + 1; // 61
/** 照明帧固定字节数 */
export const VMD_LIGHT_FRAME_BYTES = 4 + 12 + 12; // 28
/** 自影帧固定字节数 */
export const VMD_SELF_SHADOW_FRAME_BYTES = 4 + 1 + 4; // 9

/** 骨骼帧里 64 字节插值块的通道数（X / Y / Z / Rotation） */
export const VMD_INTERP_CHANNELS = 4;
/** 每通道控制点个数（x1,y1,x2,y2） */
export const VMD_INTERP_POINTS = 4;
/** 每个关键帧只保留 4 通道 × 4 控制点 = 16 字节（从 64B 里抽） */
export const VMD_INTERP_KEY_BYTES = VMD_INTERP_CHANNELS * VMD_INTERP_POINTS; // 16

/** 控制点坐标的满量程（0..127） */
export const VMD_INTERP_SCALE = 127;

/** 名字字段的终止/填充字节：0x00 = 常规终止，0xFD = MMD 常见填充 */
const NAME_PAD_0XFD = 0xfd;

/** 结构/头不合法时抛这个（调用方捕获后按降级处理，别让坏文件炸渲染循环） */
export class VmdError extends Error {
  constructor(message) {
    super(message);
    this.name = 'VmdError';
  }
}

// ─────────────────────────────── 基础工具 ───────────────────────────────

function num(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** 把 ArrayBuffer / Uint8Array / number[] 统一成 Uint8Array（null = 不支持的类型） */
function toBytes(source) {
  if (source instanceof Uint8Array) return source;
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  if (ArrayBuffer.isView(source)) return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  if (Array.isArray(source)) return Uint8Array.from(source);
  return null;
}

/** 名字字段的终止位置：遇 0x00 或 0xFD 停（hariganep「VMDメモ」：填充 0xFD 很常见） */
function nameEnd(bytes, start, maxBytes) {
  const limit = start + maxBytes;
  let end = start;
  while (end < limit && bytes[end] !== 0 && bytes[end] !== NAME_PAD_0XFD) end++;
  return end;
}

/**
 * Shift-JIS 名字解码器。
 *
 * @param {{enabled?:boolean}} [options] enabled=false 时强制走降级路径（测试用）
 * @returns {{kind:'shift_jis'|'ascii', fallbackCount:number, decode:(bytes:Uint8Array,start:number,end:number)=>string}}
 */
export function createShiftJisDecoder(options = {}) {
  const enabled = options.enabled !== false;
  let decoder = null;
  if (enabled && typeof TextDecoder === 'function') {
    try {
      const probe = new TextDecoder('shift_jis', { fatal: false, ignoreBOM: true });
      // 探针「センター」（0x83 0x5E / 0x83 0x93 / 0x83 0x5F / 0x81 0x5B）
      const decoded = probe.decode(Uint8Array.of(0x83, 0x5e, 0x83, 0x93, 0x83, 0x5f, 0x81, 0x5b));
      if (typeof decoded === 'string' && decoded.length > 0 && decoded.indexOf('\uFFFD') < 0) decoder = probe;
    } catch (_) {
      decoder = null;
    }
  }
  return {
    kind: decoder ? 'shift_jis' : 'ascii',
    fallbackCount: 0,
    decode(bytes, start, end) {
      if (end <= start) return '';
      if (decoder) {
        try {
          return decoder.decode(bytes.subarray(start, end));
        } catch (_) {
          /* 单个名字解不出来就降级，不能让整份动作失败 */
        }
      }
      this.fallbackCount++;
      // 降级：ASCII 直通；Shift-JIS 双字节（前导 0x81-0x9F / 0xE0-0xFC）整段跳过，
      // 半角片假名（0xA1-0xDF）与非法字节各跳 1 字节。名字会残缺，但计数可见、不抛错。
      let out = '';
      let i = start;
      while (i < end) {
        const b = bytes[i];
        if (b < 0x80) {
          out += String.fromCharCode(b);
          i++;
        } else if ((b >= 0x81 && b <= 0x9f) || (b >= 0xe0 && b <= 0xfc)) {
          i += 2;
        } else {
          i++;
        }
      }
      return out;
    },
  };
}

/**
 * 名字 → 轨道号 的哈希表（解析期用；43k 帧的名字不必逐条解码）。
 * 命中时按字节逐位比较，避免哈希碰撞；只对**新名字**做一次 SJIS 解码。
 */
function createNameTable(nameBytes, decoder) {
  const hashes = new Map(); // hash → number[]（碰撞桶）
  const raws = [];
  const lens = [];
  const names = [];
  return {
    count: 0,
    names,
    indexOf(src, off) {
      let h = 0x811c9dc5;
      let len = 0;
      for (let i = 0; i < nameBytes; i++) {
        const b = src[off + i];
        if (b === 0 || b === NAME_PAD_0XFD) break;
        h = Math.imul(h ^ b, 0x01000193) >>> 0;
        len++;
      }
      h = (h ^ Math.imul(len + 1, 0x9e3779b1)) >>> 0;
      const bucket = hashes.get(h);
      if (bucket !== undefined) {
        for (let k = 0; k < bucket.length; k++) {
          const t = bucket[k];
          if (lens[t] !== len) continue;
          const raw = raws[t];
          let same = true;
          for (let i = 0; i < len; i++) {
            if (raw[i] !== src[off + i]) {
              same = false;
              break;
            }
          }
          if (same) return t;
        }
      }
      const track = this.count++;
      const raw = new Uint8Array(nameBytes);
      for (let i = 0; i < nameBytes; i++) raw[i] = src[off + i];
      raws.push(raw);
      lens.push(len);
      names.push(decoder.decode(raw, 0, len));
      if (bucket === undefined) hashes.set(h, [track]);
      else bucket.push(track);
      return track;
    },
  };
}

// ─────────────────────────────── 解析 ───────────────────────────────

function emptyBoneData() {
  return {
    count: 0,
    names: [],
    nameToIndex: new Map(),
    starts: new Int32Array(0),
    counts: new Int32Array(0),
    keyCount: 0,
    frames: new Int32Array(0),
    positions: new Float32Array(0),
    rotations: new Float32Array(0),
    interp: new Uint8Array(0),
    physics: new Uint8Array(0),
    physicsOnFrames: 0,
    physicsOffFrames: 0,
    otherPhysicsFrames: 0,
    duplicateFrames: 0,
    maxFrame: 0,
  };
}

function emptyMorphData() {
  return {
    count: 0,
    names: [],
    nameToIndex: new Map(),
    starts: new Int32Array(0),
    counts: new Int32Array(0),
    keyCount: 0,
    frames: new Int32Array(0),
    weights: new Float32Array(0),
    duplicateFrames: 0,
    maxFrame: 0,
  };
}

/** 解析状态：统一处理越界 / 截断 / warning，避免每段重复写检查 */
function createState(bytes) {
  return {
    bytes,
    view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    len: bytes.byteLength,
    off: 0,
    warnings: [],
    truncated: false,
    stopped: false,
    warn(message) {
      if (this.warnings.length < 60) this.warnings.push(message);
    },
  };
}

/**
 * 读一个段计数。段缺失（老文件没有这一段）返回 -1；已终止返回 -1。
 */
function readCount(state, label) {
  if (state.stopped) return -1;
  if (state.off + 4 > state.len) {
    state.warn(`${label}段缺失：文件在偏移 ${state.off} 处结束（老版本 MMD 不写这一段）`);
    return -1;
  }
  const count = state.view.getUint32(state.off, true);
  state.off += 4;
  return count;
}

/**
 * 把声明帧数裁到「文件里真放得下」的数量。裁了就算截断，之后不再解析后续段。
 */
function clampFrames(state, declared, stride, label) {
  const fit = Math.floor((state.len - state.off) / stride);
  if (declared > fit) {
    state.warn(`${label}声明 ${declared} 帧，但文件只剩 ${fit} 帧的字节（截断），按 ${fit} 帧解析`);
    state.truncated = true;
    return fit;
  }
  return declared;
}

/** 轨道内按帧号排序 + 重复帧去重（同一帧出现多次时**保留最后一条**，与 MMD 行为一致） */
function buildOrder(trackOf, frameOf, trackCount, keyCount) {
  const counts = new Int32Array(trackCount);
  for (let k = 0; k < keyCount; k++) counts[trackOf[k]]++;
  const starts = new Int32Array(trackCount + 1);
  for (let t = 0; t < trackCount; t++) starts[t + 1] = starts[t] + counts[t];
  const fill = starts.slice(0, trackCount);
  const order = new Int32Array(keyCount);
  for (let k = 0; k < keyCount; k++) {
    const t = trackOf[k];
    order[fill[t]++] = k;
  }
  const kept = new Int32Array(keyCount);
  const keptStarts = new Int32Array(trackCount);
  const keptCounts = new Int32Array(trackCount);
  let w = 0;
  let duplicates = 0;
  for (let t = 0; t < trackCount; t++) {
    const s = starts[t];
    const e = starts[t + 1];
    if (e - s > 1) order.subarray(s, e).sort((a, b) => (frameOf[a] - frameOf[b]) || (a - b));
    keptStarts[t] = w;
    let hasPrev = false;
    let prev = 0;
    for (let i = s; i < e; i++) {
      const k = order[i];
      const f = frameOf[k];
      if (hasPrev && f === prev) {
        kept[w - 1] = k; // 同帧：后写的覆盖前一条
        duplicates++;
        continue;
      }
      kept[w++] = k;
      prev = f;
      hasPrev = true;
    }
    keptCounts[t] = w - keptStarts[t];
  }
  return { kept, keptStarts, keptCounts, keyCount: w, duplicates };
}

function parseBones(state, decoder) {
  const label = '骨骼关键帧';
  const declared = readCount(state, label);
  if (declared <= 0) return { data: emptyBoneData(), declared: Math.max(0, declared) };
  const count = clampFrames(state, declared, VMD_BONE_FRAME_BYTES, label);
  if (count <= 0) {
    state.stopped = true;
    return { data: emptyBoneData(), declared };
  }
  const { bytes, view } = state;
  const base = state.off;
  const table = createNameTable(15, decoder);
  const trackOf = new Int32Array(count);
  const frameOf = new Int32Array(count);
  let maxFrame = 0;
  for (let k = 0; k < count; k++) {
    const p = base + k * VMD_BONE_FRAME_BYTES;
    trackOf[k] = table.indexOf(bytes, p);
    const frame = view.getUint32(p + 15, true);
    frameOf[k] = frame;
    if (frame > maxFrame) maxFrame = frame;
  }
  const built = buildOrder(trackOf, frameOf, table.count, count);
  const n = built.keyCount;
  const data = emptyBoneData();
  data.count = table.count;
  data.names = table.names;
  data.starts = built.keptStarts;
  data.counts = built.keptCounts;
  data.keyCount = n;
  data.frames = new Int32Array(n);
  data.positions = new Float32Array(n * 3);
  data.rotations = new Float32Array(n * 4);
  data.interp = new Uint8Array(n * VMD_INTERP_KEY_BYTES);
  data.physics = new Uint8Array(n);
  data.duplicateFrames = built.duplicates;
  data.maxFrame = maxFrame;
  for (let i = 0; i < table.count; i++) data.nameToIndex.set(table.names[i], i);
  const bytesForKeys = bytes;
  for (let out = 0; out < n; out++) {
    const k = built.kept[out];
    const p = base + k * VMD_BONE_FRAME_BYTES;
    data.frames[out] = frameOf[k];
    data.positions[out * 3] = view.getFloat32(p + 19, true);
    data.positions[out * 3 + 1] = view.getFloat32(p + 23, true);
    data.positions[out * 3 + 2] = view.getFloat32(p + 27, true);
    data.rotations[out * 4] = view.getFloat32(p + 31, true);
    data.rotations[out * 4 + 1] = view.getFloat32(p + 35, true);
    data.rotations[out * 4 + 2] = view.getFloat32(p + 39, true);
    data.rotations[out * 4 + 3] = view.getFloat32(p + 43, true);
    // 64B 插值块 → 16B：通道 c 的 4 个控制点 = b[16c], b[16c+4], b[16c+8], b[16c+12]
    const ip = p + 47;
    const dst = out * VMD_INTERP_KEY_BYTES;
    for (let c = 0; c < VMD_INTERP_CHANNELS; c++) {
      const src = ip + c * 16;
      data.interp[dst + c * 4] = bytesForKeys[src];
      data.interp[dst + c * 4 + 1] = bytesForKeys[src + 4];
      data.interp[dst + c * 4 + 2] = bytesForKeys[src + 8];
      data.interp[dst + c * 4 + 3] = bytesForKeys[src + 12];
    }
    // 物理开关（MMD 7.40+）：0x00,0x00 = 物理开；0x63,0x0F = 物理关（babylon-mmd 口径）
    const phy1 = bytesForKeys[ip + 2];
    const phy2 = bytesForKeys[ip + 3];
    if (phy1 === 0x00 && phy2 === 0x00) {
      data.physics[out] = 1;
      data.physicsOnFrames++;
    } else if (phy1 === 0x63 && phy2 === 0x0f) {
      data.physics[out] = 2;
      data.physicsOffFrames++;
    } else {
      data.physics[out] = 3;
      data.otherPhysicsFrames++;
    }
  }
  state.off = base + count * VMD_BONE_FRAME_BYTES;
  if (count < declared) state.stopped = true;
  return { data, declared };
}

function parseMorphs(state, decoder) {
  const label = '表情关键帧';
  const declared = readCount(state, label);
  if (declared <= 0) return { data: emptyMorphData(), declared: Math.max(0, declared) };
  const count = clampFrames(state, declared, VMD_MORPH_FRAME_BYTES, label);
  if (count <= 0) {
    state.stopped = true;
    return { data: emptyMorphData(), declared };
  }
  const { bytes, view } = state;
  const base = state.off;
  const table = createNameTable(15, decoder);
  const trackOf = new Int32Array(count);
  const frameOf = new Int32Array(count);
  let maxFrame = 0;
  for (let k = 0; k < count; k++) {
    const p = base + k * VMD_MORPH_FRAME_BYTES;
    trackOf[k] = table.indexOf(bytes, p);
    const frame = view.getUint32(p + 15, true);
    frameOf[k] = frame;
    if (frame > maxFrame) maxFrame = frame;
  }
  const built = buildOrder(trackOf, frameOf, table.count, count);
  const n = built.keyCount;
  const data = emptyMorphData();
  data.count = table.count;
  data.names = table.names;
  data.starts = built.keptStarts;
  data.counts = built.keptCounts;
  data.keyCount = n;
  data.frames = new Int32Array(n);
  data.weights = new Float32Array(n);
  data.duplicateFrames = built.duplicates;
  data.maxFrame = maxFrame;
  for (let i = 0; i < table.count; i++) data.nameToIndex.set(table.names[i], i);
  for (let out = 0; out < n; out++) {
    const k = built.kept[out];
    const p = base + k * VMD_MORPH_FRAME_BYTES;
    data.frames[out] = frameOf[k];
    data.weights[out] = view.getFloat32(p + 19, true);
  }
  state.off = base + count * VMD_MORPH_FRAME_BYTES;
  if (count < declared) state.stopped = true;
  return { data, declared };
}

function parseCameras(state) {
  const label = '镜头关键帧';
  const declared = readCount(state, label);
  const empty = {
    count: 0,
    frames: new Int32Array(0),
    distance: new Float32Array(0),
    interest: new Float32Array(0),
    rotate: new Float32Array(0),
    interp: new Uint8Array(0),
    fov: new Uint32Array(0),
    perspective: new Uint8Array(0),
  };
  if (declared <= 0) return { data: empty, declared: Math.max(0, declared) };
  const count = clampFrames(state, declared, VMD_CAMERA_FRAME_BYTES, label);
  if (count <= 0) {
    state.stopped = true;
    return { data: empty, declared };
  }
  const { view } = state;
  const base = state.off;
  const data = {
    count,
    frames: new Int32Array(count),
    distance: new Float32Array(count),
    interest: new Float32Array(count * 3),
    rotate: new Float32Array(count * 3),
    interp: new Uint8Array(count * 24),
    fov: new Uint32Array(count),
    perspective: new Uint8Array(count),
  };
  for (let i = 0; i < count; i++) {
    const p = base + i * VMD_CAMERA_FRAME_BYTES;
    data.frames[i] = view.getUint32(p, true);
    data.distance[i] = view.getFloat32(p + 4, true);
    for (let c = 0; c < 3; c++) data.interest[i * 3 + c] = view.getFloat32(p + 8 + c * 4, true);
    for (let c = 0; c < 3; c++) data.rotate[i * 3 + c] = view.getFloat32(p + 20 + c * 4, true);
    for (let c = 0; c < 24; c++) data.interp[i * 24 + c] = state.bytes[p + 32 + c];
    data.fov[i] = view.getUint32(p + 56, true);
    data.perspective[i] = state.bytes[p + 60];
  }
  state.off = base + count * VMD_CAMERA_FRAME_BYTES;
  if (count < declared) state.stopped = true;
  return { data, declared };
}

function parseLights(state) {
  const label = '照明关键帧';
  const declared = readCount(state, label);
  const empty = { count: 0, frames: new Int32Array(0), color: new Float32Array(0), position: new Float32Array(0) };
  if (declared <= 0) return { data: empty, declared: Math.max(0, declared) };
  const count = clampFrames(state, declared, VMD_LIGHT_FRAME_BYTES, label);
  if (count <= 0) {
    state.stopped = true;
    return { data: empty, declared };
  }
  const { view } = state;
  const base = state.off;
  const data = {
    count,
    frames: new Int32Array(count),
    color: new Float32Array(count * 3),
    position: new Float32Array(count * 3),
  };
  for (let i = 0; i < count; i++) {
    const p = base + i * VMD_LIGHT_FRAME_BYTES;
    data.frames[i] = view.getUint32(p, true);
    for (let c = 0; c < 3; c++) data.color[i * 3 + c] = view.getFloat32(p + 4 + c * 4, true);
    for (let c = 0; c < 3; c++) data.position[i * 3 + c] = view.getFloat32(p + 16 + c * 4, true);
  }
  state.off = base + count * VMD_LIGHT_FRAME_BYTES;
  if (count < declared) state.stopped = true;
  return { data, declared };
}

function parseSelfShadows(state) {
  const label = '自影关键帧';
  const declared = readCount(state, label);
  const empty = { count: 0, frames: new Int32Array(0), mode: new Uint8Array(0), distance: new Float32Array(0) };
  if (declared <= 0) return { data: empty, declared: Math.max(0, declared) };
  const count = clampFrames(state, declared, VMD_SELF_SHADOW_FRAME_BYTES, label);
  if (count <= 0) {
    state.stopped = true;
    return { data: empty, declared };
  }
  const { view } = state;
  const base = state.off;
  const data = {
    count,
    frames: new Int32Array(count),
    mode: new Uint8Array(count),
    distance: new Float32Array(count),
  };
  for (let i = 0; i < count; i++) {
    const p = base + i * VMD_SELF_SHADOW_FRAME_BYTES;
    data.frames[i] = view.getUint32(p, true);
    data.mode[i] = state.bytes[p + 4];
    data.distance[i] = view.getFloat32(p + 5, true);
  }
  state.off = base + count * VMD_SELF_SHADOW_FRAME_BYTES;
  if (count < declared) state.stopped = true;
  return { data, declared };
}

/** 显示 / IK on-off 帧是可变长（帧头 9B + 21B×IK 数），单独走一遍 */
function parseProperties(state, decoder) {
  const label = '显示/IK 关键帧';
  const declared = readCount(state, label);
  const empty = { count: 0, frames: new Int32Array(0), visible: new Uint8Array(0), ikStates: [], ikEntryCount: 0 };
  if (declared <= 0) return { data: empty, declared: Math.max(0, declared) };
  const { bytes, view } = state;
  const base = state.off;
  const frames = [];
  const visible = [];
  const ikStates = [];
  let ikEntryCount = 0;
  let off = base;
  let parsed = 0;
  for (let i = 0; i < declared; i++) {
    if (off + 9 > state.len) {
      state.warn(`${label}在第 ${i} 帧处被截断`);
      state.truncated = true;
      break;
    }
    const frame = view.getUint32(off, true);
    const show = bytes[off + 4] !== 0;
    const ikCount = view.getUint32(off + 5, true);
    off += 9;
    if (off + ikCount * 21 > state.len) {
      state.warn(`${label}帧 ${frame} 的 IK 列表（${ikCount} 条）被截断`);
      state.truncated = true;
      break;
    }
    const list = [];
    for (let k = 0; k < ikCount; k++) {
      const end = nameEnd(bytes, off, 20);
      list.push({ name: decoder.decode(bytes, off, end), enabled: bytes[off + 20] !== 0 });
      off += 21;
    }
    frames.push(frame);
    visible.push(show ? 1 : 0);
    ikStates.push(list);
    ikEntryCount += ikCount;
    parsed++;
  }
  state.off = off;
  if (parsed < declared) state.stopped = true;
  const data = {
    count: parsed,
    frames: Int32Array.from(frames),
    visible: Uint8Array.from(visible),
    ikStates,
    ikEntryCount,
  };
  return { data, declared };
}

/**
 * 解析 VMD。**只在 load 时调用**。
 *
 * @param {ArrayBuffer|Uint8Array|ArrayBufferView|number[]} source VMD 文件字节
 * @param {{shiftJis?:boolean, source?:string}} [options]
 *   `shiftJis:false` 强制走 ASCII 降级（测试/极端环境用）。
 * @returns {object} VMD 数据（结构见 docs/VMD_RUNTIME.md；字段只读，热路径用 sample*）
 * @throws {VmdError} 头不合法 / 连第一个计数都读不出来
 */
export function parseVmd(source, options = {}) {
  const bytes = toBytes(source);
  if (!bytes) throw new VmdError('parseVmd 需要 ArrayBuffer / Uint8Array / ArrayBufferView / number[]');
  if (bytes.byteLength < VMD_HEADER_BYTES + 10) {
    throw new VmdError(`VMD 太短：${bytes.byteLength} 字节（头就 30 字节 + 模型名 10/20 字节）`);
  }
  let sigEnd = 0;
  while (sigEnd < VMD_HEADER_BYTES && bytes[sigEnd] !== 0) sigEnd++;
  let signature = '';
  for (let i = 0; i < sigEnd; i++) signature += String.fromCharCode(bytes[i]);
  let version;
  let modelNameBytes;
  if (signature.startsWith(VMD_SIGNATURE_0002)) {
    version = '0002';
    modelNameBytes = 20;
  } else if (signature.startsWith(VMD_SIGNATURE_0001)) {
    version = '0001';
    modelNameBytes = 10;
  } else {
    throw new VmdError(`VMD 头不匹配：实际前 30 字节是 ${JSON.stringify(signature.slice(0, 30))}（应以 "${VMD_SIGNATURE_0002}" 或 "${VMD_SIGNATURE_0001}" 开头）`);
  }
  if (VMD_HEADER_BYTES + modelNameBytes > bytes.byteLength) {
    throw new VmdError(`VMD 太短：${bytes.byteLength} 字节，放不下 ${modelNameBytes} 字节模型名`);
  }

  const state = createState(bytes);
  const decoder = createShiftJisDecoder({ enabled: options.shiftJis !== false });
  state.off = VMD_HEADER_BYTES;
  const modelName = decoder.decode(bytes, state.off, nameEnd(bytes, state.off, modelNameBytes));
  state.off += modelNameBytes;

  const bone = parseBones(state, decoder);
  const morph = parseMorphs(state, decoder);
  const camera = parseCameras(state);
  const light = parseLights(state);
  const shadow = parseSelfShadows(state);
  const property = parseProperties(state, decoder);

  const maxFrame = Math.max(
    bone.data.maxFrame,
    morph.data.maxFrame,
    camera.data.count > 0 ? camera.data.frames[camera.data.count - 1] : 0,
    light.data.count > 0 ? light.data.frames[light.data.count - 1] : 0,
    shadow.data.count > 0 ? shadow.data.frames[shadow.data.count - 1] : 0,
    property.data.count > 0 ? property.data.frames[property.data.count - 1] : 0,
  );

  const vmd = {
    version,
    signature,
    modelName,
    fps: VMD_FPS,
    source: typeof options.source === 'string' ? options.source : '',
    byteLength: bytes.byteLength,
    duration: maxFrame / VMD_FPS,
    maxFrame,
    declared: {
      bones: bone.declared,
      morphs: morph.declared,
      cameras: camera.declared,
      lights: light.declared,
      selfShadows: shadow.declared,
      properties: property.declared,
    },
    boneFrameCount: bone.data.keyCount,
    morphFrameCount: morph.data.keyCount,
    cameraFrameCount: camera.data.count,
    lightFrameCount: light.data.count,
    selfShadowFrameCount: shadow.data.count,
    propertyFrameCount: property.data.count,
    ikEntryCount: property.data.ikEntryCount,
    duplicateBoneFrames: bone.data.duplicateFrames,
    duplicateMorphFrames: morph.data.duplicateFrames,
    bones: bone.data,
    morphs: morph.data,
    cameras: camera.data,
    lights: light.data,
    selfShadows: shadow.data,
    properties: property.data,
    encoding: {
      shiftJis: decoder.kind === 'shift_jis',
      fallbackCount: decoder.fallbackCount,
      kind: decoder.kind,
    },
    truncated: state.truncated,
    stopped: state.stopped,
    trailingBytes: Math.max(0, state.len - state.off),
    warnings: state.warnings.slice(),
  };
  // 任务/文档里提到的别名，方便断言与环境探测
  vmd.sjisFallback = decoder.fallbackCount;
  return vmd;
}

// ─────────────────────────────── 插值 ───────────────────────────────

/** 三次贝塞尔：p0..p3 是 4 个控制点，t ∈ [0,1] */
function cubicBezier(p0, p1, p2, p3, t) {
  const u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
}

/**
 * 给定时长比例 `t`，反解三次贝塞尔 x(u) = t 的参数 u。
 *
 * 24 步二分（精度 ≈ 2^-24）：零分配、无随机、不会死循环；控制点顺序异常（x1 > x2）
 * 时只是得到「某个交点」，不会 NaN。MMD 自己的曲线编辑器约束 x1 ≤ x2，正常文件都单调。
 */
function solveBezierT(x1, x2, t) {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) * 0.5;
    if (cubicBezier(0, x1, x2, 1, mid) < t) lo = mid;
    else hi = mid;
  }
  return (lo + hi) * 0.5;
}

/**
 * VMD 单通道插值曲线求值（控制点已归一化到 0..1）。
 *
 * 曲线 = (0,0) → (x1,y1) → (x2,y2) → (1,1)；返回在 `t` 处的**值比例**。
 * 控制点全落在对角线上（x1==y1 && x2==y2，MMD 默认的 20/20/107/107 就是）时直接返回 t，
 * 与数值反解结果一致但更快。
 *
 * @param {number} x1
 * @param {number} y1
 * @param {number} x2
 * @param {number} y2
 * @param {number} t 0..1（越界自动夹到端点）
 * @returns {number} 0..1
 */
export function evalBezierCurve(x1, y1, x2, y2, t) {
  if (!(t > 0)) return 0;
  if (t >= 1) return 1;
  if (x1 === y1 && x2 === y2) return t;
  const u = solveBezierT(x1, x2, t);
  return cubicBezier(0, y1, y2, 1, u);
}

/** 控制点字节 → 0..1（越界字节按 0..127 夹住：0xFD 之类垃圾值不能把曲线拉爆） */
function normCp(byte) {
  const v = byte / VMD_INTERP_SCALE;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * 采样某个关键帧的某个通道：`interp` 是 16B/帧的扁平数组，`keyOffset = key * 16`。
 * 通道 0/1/2 = 位移 X/Y/Z，3 = 旋转。**零分配**。
 *
 * @param {Uint8Array} interp
 * @param {number} keyOffset
 * @param {number} channel 0..3
 * @param {number} t 0..1
 * @returns {number} 0..1
 */
export function sampleInterp(interp, keyOffset, channel, t) {
  const b = keyOffset + channel * 4;
  return evalBezierCurve(normCp(interp[b]), normCp(interp[b + 1]), normCp(interp[b + 2]), normCp(interp[b + 3]), t);
}

// ─────────────────────────────── 采样 ───────────────────────────────

function setQuat(out, x, y, z, w) {
  // V8 的 Math.hypot(4 参) 会分配实参数组（每骨每帧一次 → 每秒上万次短命数组）；sqrt 版零分配。
  const len = Math.sqrt(x * x + y * y + z * z + w * w);
  if (!(len > 1e-12) || !Number.isFinite(len)) {
    out[0] = 0;
    out[1] = 0;
    out[2] = 0;
    out[3] = 1;
    return;
  }
  out[0] = x / len;
  out[1] = y / len;
  out[2] = z / len;
  out[3] = w / len;
}

/** 四元数球面插值（最短弧；dot 很接近 1 时退化为 nlerp），写进 out[0..3]。零分配。 */
function slerpInto(out, ax, ay, az, aw, bx, by, bz, bw, w) {
  let dot = ax * bx + ay * by + az * bz + aw * bw;
  if (dot < 0) {
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
    dot = -dot;
  }
  let s0;
  let s1;
  if (dot > 0.9995) {
    s0 = 1 - w;
    s1 = w;
  } else {
    const theta = Math.acos(dot > 1 ? 1 : dot);
    const sinTheta = Math.sin(theta);
    if (!(Math.abs(sinTheta) > 1e-9)) {
      s0 = 1 - w;
      s1 = w;
    } else {
      s0 = Math.sin((1 - w) * theta) / sinTheta;
      s1 = Math.sin(w * theta) / sinTheta;
    }
  }
  setQuat(out, ax * s0 + bx * s1, ay * s0 + by * s1, az * s0 + bz * s1, aw * s0 + bw * s1);
}

/**
 * 采样一条骨骼轨道在 `frame`（可以是小数）处的姿势。
 *
 * 端点策略：首帧之前 = 首帧值；末帧之后 = 末帧值。段内：
 *  - 位移每轴用**后一关键帧**的该轴曲线；
 *  - 旋转用后一关键帧的旋转曲线做 slerp（最短弧）。
 * **零分配**：只写 `outRotation[0..3]` / `outTranslation[0..3]`。
 *
 * @param {object} vmd parseVmd 结果
 * @param {number} trackIndex 轨道号（`vmd.bones.nameToIndex`）
 * @param {number} frame 帧号（30fps 时间轴，可带小数）
 * @param {Float32Array|number[]} outRotation 输出四元数 [x,y,z,w]
 * @param {Float32Array|number[]|null} [outTranslation] 输出位移 [x,y,z]（可为 null）
 * @returns {boolean} 轨道存在且采到值
 */
export function sampleBoneTrack(vmd, trackIndex, frame, outRotation, outTranslation) {
  const bones = vmd && vmd.bones;
  if (!bones || !outRotation) return false;
  const t = trackIndex | 0;
  if (t < 0 || t >= bones.count) return false;
  const start = bones.starts[t];
  const count = bones.counts[t];
  if (count <= 0) return false;
  const frames = bones.frames;
  const last = start + count - 1;
  const pos = bones.positions;
  const rot = bones.rotations;

  if (!(frame > frames[start])) {
    const i4 = start * 4;
    const i3 = start * 3;
    setQuat(outRotation, rot[i4], rot[i4 + 1], rot[i4 + 2], rot[i4 + 3]);
    if (outTranslation) {
      outTranslation[0] = pos[i3];
      outTranslation[1] = pos[i3 + 1];
      outTranslation[2] = pos[i3 + 2];
    }
    return true;
  }
  if (frame >= frames[last]) {
    const i4 = last * 4;
    const i3 = last * 3;
    setQuat(outRotation, rot[i4], rot[i4 + 1], rot[i4 + 2], rot[i4 + 3]);
    if (outTranslation) {
      outTranslation[0] = pos[i3];
      outTranslation[1] = pos[i3 + 1];
      outTranslation[2] = pos[i3 + 2];
    }
    return true;
  }

  let lo = start;
  let hi = last - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (frames[mid] <= frame) lo = mid;
    else hi = mid - 1;
  }
  const k0 = lo;
  const k1 = lo + 1;
  const span = frames[k1] - frames[k0];
  const local = span > 0 ? (frame - frames[k0]) / span : 1;
  const interp = bones.interp;
  const keyOffset = k1 * VMD_INTERP_KEY_BYTES;
  const i0 = k0 * 4;
  const j0 = k0 * 3;
  const i1 = k1 * 4;
  const j1 = k1 * 3;
  if (outTranslation) {
    const wx = sampleInterp(interp, keyOffset, 0, local);
    const wy = sampleInterp(interp, keyOffset, 1, local);
    const wz = sampleInterp(interp, keyOffset, 2, local);
    outTranslation[0] = pos[j0] + (pos[j1] - pos[j0]) * wx;
    outTranslation[1] = pos[j0 + 1] + (pos[j1 + 1] - pos[j0 + 1]) * wy;
    outTranslation[2] = pos[j0 + 2] + (pos[j1 + 2] - pos[j0 + 2]) * wz;
  }
  const wr = sampleInterp(interp, keyOffset, 3, local);
  slerpInto(
    outRotation,
    rot[i0], rot[i0 + 1], rot[i0 + 2], rot[i0 + 3],
    rot[i1], rot[i1 + 1], rot[i1 + 2], rot[i1 + 3],
    wr,
  );
  return true;
}

/**
 * 采样一条表情（morph）轨道在 `frame` 处的权重。表情帧没有贝塞尔块，按帧号线性插值；
 * 首尾之外保持端点值。**零分配**。
 *
 * @returns {number} 权重（轨道不存在返回 NaN）
 */
export function sampleMorphTrack(vmd, trackIndex, frame) {
  const morphs = vmd && vmd.morphs;
  if (!morphs) return NaN;
  const t = trackIndex | 0;
  if (t < 0 || t >= morphs.count) return NaN;
  const start = morphs.starts[t];
  const count = morphs.counts[t];
  if (count <= 0) return NaN;
  const frames = morphs.frames;
  const weights = morphs.weights;
  const last = start + count - 1;
  if (!(frame > frames[start])) return weights[start];
  if (frame >= frames[last]) return weights[last];
  let lo = start;
  let hi = last - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (frames[mid] <= frame) lo = mid;
    else hi = mid - 1;
  }
  const k0 = lo;
  const k1 = lo + 1;
  const span = frames[k1] - frames[k0];
  const local = span > 0 ? (frame - frames[k0]) / span : 1;
  return weights[k0] + (weights[k1] - weights[k0]) * local;
}

/** 轨道号：名字（精确）或整数下标；找不到返回 -1 */
export function getBoneTrackIndex(vmd, nameOrIndex) {
  const bones = vmd && vmd.bones;
  if (!bones) return -1;
  if (Number.isInteger(nameOrIndex)) return nameOrIndex >= 0 && nameOrIndex < bones.count ? nameOrIndex : -1;
  if (typeof nameOrIndex !== 'string') return -1;
  const hit = bones.nameToIndex.get(nameOrIndex);
  return hit === undefined ? -1 : hit;
}

/** 表情轨道号：名字（精确）或整数下标；找不到返回 -1 */
export function getMorphTrackIndex(vmd, nameOrIndex) {
  const morphs = vmd && vmd.morphs;
  if (!morphs) return -1;
  if (Number.isInteger(nameOrIndex)) return nameOrIndex >= 0 && nameOrIndex < morphs.count ? nameOrIndex : -1;
  if (typeof nameOrIndex !== 'string') return -1;
  const hit = morphs.nameToIndex.get(nameOrIndex);
  return hit === undefined ? -1 : hit;
}

/** 动作概览（测试/日志用；冷路径，会分配） */
export function describeVmd(vmd) {
  if (!vmd || typeof vmd !== 'object') return null;
  return {
    version: vmd.version,
    modelName: vmd.modelName,
    duration: vmd.duration,
    maxFrame: vmd.maxFrame,
    boneTracks: vmd.bones.count,
    boneFrames: vmd.boneFrameCount,
    morphTracks: vmd.morphs.count,
    morphFrames: vmd.morphFrameCount,
    cameraFrames: vmd.cameraFrameCount,
    lightFrames: vmd.lightFrameCount,
    selfShadowFrames: vmd.selfShadowFrameCount,
    propertyFrames: vmd.propertyFrameCount,
    ikEntries: vmd.ikEntryCount,
    duplicateBoneFrames: vmd.duplicateBoneFrames,
    duplicateMorphFrames: vmd.duplicateMorphFrames,
    physicsOnFrames: vmd.bones.physicsOnFrames,
    physicsOffFrames: vmd.bones.physicsOffFrames,
    encoding: vmd.encoding,
    truncated: vmd.truncated,
    trailingBytes: vmd.trailingBytes,
    warnings: vmd.warnings.slice(),
  };
}
