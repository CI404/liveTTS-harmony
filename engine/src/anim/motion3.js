/**
 * motion3.json —— 动作曲线的**自研**解析 + 采样。
 *
 * 定位：Live2D 的 `.motion3.json` 是公开的 JSON 动画格式（不是 moc3 那种专有二进制），
 * 所以解析与求值完全由引擎自己做，不依赖官方 Cubism Framework（我们只分发自己的实现，
 * 见 docs/CONTENT-POLICY.md §3：Core 由用户自备，Framework 不随包分发）。
 *
 * 语义参照（**只读官方源码作行为对照，不复制其代码**）：
 *   - `CubismSdkForWeb-5-r.5/Framework/src/motion/cubismmotionjson.ts`（字段名 / Segments 布局）
 *   - `.../motion/cubismmotion.ts`（evaluateCurve / 四种段类型 / 循环 / 淡入淡出）
 *
 * ── Segments 布局（官方格式，必须按这个读）────────────────────────────────
 *   `Segments`: [ x0, y0, <段>… ]，开头两个数字是**第一个点**；
 *   之后每段是 `[type, …]`：
 *     0 Linear         → `[0, x, y]`                （1 个新点）
 *     1 Bezier         → `[1, c1x, c1y, c2x, c2y, x, y]`（3 个新点）
 *     2 Stepped        → `[2, x, y]`
 *     3 InverseStepped → `[3, x, y]`
 *   段的起点永远是上一段的终点，所以 Bezier 的 4 个点是 (p0, c1, c2, p1)，其中 p0 复用上一段终点。
 *
 * ── 四种段的取值语义（对齐 Cubism）──────────────────────────────────────
 *   Linear：按 x 线性插值。
 *   Bezier：x 是时间、y 是参数值；**对 x 反解 t**（Cubism 的 Cardano 解 / 二分），再算 y(t)。
 *           注意：`Meta.AreBeziersRestricted === true` 的 R2 老工程官方会退化成“按 x 比例当 t”，
 *           那是历史兼容路径；本实现**始终**按 x 反解（更正确），差异记录在
 *           docs/MOTION_PHYSICS_POSE.md。
 *   Stepped：整段保持段**起点**值（到下一个点才跳）。
 *   InverseStepped：整段保持段**终点**值（段一开始就跳）。
 *
 * ── 越界语义 ────────────────────────────────────────────────────────────
 *   第一个点之前 → 第一个点的值；最后一个点之后 → 最后一个点的值（`sampleCurve`）。
 *
 * ── 性能纪律（热路径零分配）────────────────────────────────────────────
 *   - 解析只在 load 时做一次：每段曲线编译成 5 个 typed array（times/values/segBase/segType/segEndTime）；
 *   - `sampleCurve` / `sampleAll` / `applyTo` 里**不 new 数组/对象**、不 slice/map/filter、不字符串拼接；
 *   - 二分查找用整数下标，结果写进传进来的 Float32Array / 参数值数组。
 *
 * 这个文件不知道 Core、不知道模型：只做「JSON → 曲线 → 数值」。
 */

/** 段类型（数值必须与 motion3.json 的 Segments[0] 一致） */
export const SEGMENT_LINEAR = 0;
export const SEGMENT_BEZIER = 1;
export const SEGMENT_STEPPED = 2;
export const SEGMENT_INVERSE_STEPPED = 3;

/** 曲线目标类型（对应 JSON 的 `Target`） */
export const TARGET_MODEL = 0;
export const TARGET_PARAMETER = 1;
export const TARGET_PART_OPACITY = 2;

/** 默认淡入淡出（官方 AcubismMotion 的默认 1s；这里不硬用，只作为缺省参考） */
export const DEFAULT_FADE_SECONDS = 1.0;

const TARGET_NAMES = ['Model', 'Parameter', 'PartOpacity'];

function finiteNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** 官方 CubismMath.getEasingSine：0.5 - 0.5cos(πx)，裁剪到 [0,1] */
export function easeSine(x) {
  if (!(x > 0)) return 0;
  if (x >= 1) return 1;
  return 0.5 - 0.5 * Math.cos(x * Math.PI);
}

/** `Target` 字符串 → 数值。未知目标返回 -1（解析时记 warning 并跳过曲线）。 */
export function targetToInt(name) {
  if (name === 'Parameter') return TARGET_PARAMETER;
  if (name === 'PartOpacity') return TARGET_PART_OPACITY;
  if (name === 'Model') return TARGET_MODEL;
  return -1;
}

/** 段类型 → 该段后面跟的“新点数” */
function newPointsFor(type) {
  if (type === SEGMENT_BEZIER) return 3;
  if (type === SEGMENT_LINEAR || type === SEGMENT_STEPPED || type === SEGMENT_INVERSE_STEPPED) return 1;
  return -1;
}

/** 三次贝塞尔 x(t)（t ∈ [0,1]） */
function bezierX(x0, x1, x2, x3, t) {
  const u = 1 - t;
  return u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3;
}

/**
 * 给定时间 `time`，反解三次贝塞尔 `x(t) = time` 的 t。
 * 二分 24 步：精度 ≈ 2^-24 ≈ 6e-8（对 30fps/几秒的动作足够，且**零分配、无随机**）。
 * 控制点 x 即使在异常数据里不单调也只是得到「某个交点」，不会 NaN / 死循环。
 */
function solveBezierT(x0, x1, x2, x3, time) {
  let lo = 0;
  let hi = 1;
  // 端点快速判断（大多数采样落在段内，省两次求值）
  if (time <= x0) return 0;
  if (time >= x3) return 1;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) * 0.5;
    if (bezierX(x0, x1, x2, x3, mid) < time) lo = mid;
    else hi = mid;
  }
  return (lo + hi) * 0.5;
}

/** 三次贝塞尔 y(t) */
function bezierY(y0, y1, y2, y3, t) {
  const u = 1 - t;
  return u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3;
}

/**
 * 一条曲线的编译结果。
 *
 * 字段都是 typed array（load 时一次性建好，之后只读）：
 *   times/values —— 所有点的 x（时间）与 y（值），按下标平铺；
 *   segBase      —— 每段起点在 times/values 里的下标；
 *   segType      —— 每段的类型（0..3）；
 *   segEndTime   —— 每段终点时间（二分查找用，单调不减）。
 */
class MotionCurve {
  constructor(index, target, id) {
    this.index = index;
    this.target = target;
    this.targetName = TARGET_NAMES[target] || '';
    this.id = id;
    this.fadeInTime = -1;   // 曲线级淡入（-1 = 用动作级）
    this.fadeOutTime = -1;
    this.pointCount = 0;
    this.segCount = 0;
    this.times = null;
    this.values = null;
    this.segBase = null;
    this.segType = null;
    this.segEndTime = null;
    this.startTime = 0;
    this.endTime = 0;
  }

  /** 曲线在 t 时刻的原始值（越界取端点值）。零分配。 */
  sample(time) {
    const n = this.segCount;
    if (n === 0) return this.values[0];
    const times = this.times;
    const values = this.values;
    if (!(time > times[0])) return values[0];      // 首点之前（含等于首点）
    // 二分：第一个「终点时间 > time」的段；没有则说明超过末点
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.segEndTime[mid] > time) hi = mid;
      else lo = mid + 1;
    }
    if (!(this.segEndTime[lo] > time)) return values[this.pointCount - 1];
    const base = this.segBase[lo];
    const type = this.segType[lo];
    if (type === SEGMENT_LINEAR) {
      const t0 = times[base];
      const t1 = times[base + 1];
      let t = t1 === t0 ? 0 : (time - t0) / (t1 - t0);
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      return values[base] + (values[base + 1] - values[base]) * t;
    }
    if (type === SEGMENT_STEPPED) return values[base];
    if (type === SEGMENT_INVERSE_STEPPED) return values[base + 1];
    // Bezier
    const t = solveBezierT(times[base], times[base + 1], times[base + 2], times[base + 3], time);
    return bezierY(values[base], values[base + 1], values[base + 2], values[base + 3], t);
  }
}

/**
 * 解析一段 `Segments` 成 typed array。解析失败抛带可读信息的 Error（load 侧捕获后计入 stats）。
 * @param {MotionCurve} curve
 * @param {any[]} segments
 * @param {(msg:string)=>void} warn
 */
function compileSegments(curve, segments, warn) {
  if (!Array.isArray(segments) || segments.length < 2) {
    throw new Error(`曲线 ${curve.id || '(无 id)'} 的 Segments 至少要有首点 [x,y]`);
  }
  const x0 = segments[0];
  const y0 = segments[1];
  if (typeof x0 !== 'number' || !Number.isFinite(x0) || typeof y0 !== 'number' || !Number.isFinite(y0)) {
    throw new Error(`曲线 ${curve.id || '(无 id)'} 的首点不是有限数字`);
  }
  // 先按「点数」估算容量（Bezier 每段 3 点，其余 1 点），一次分配，避免 push 扩容
  let maxPoints = 1;
  let maxSegs = 0;
  for (let sp = 2; sp < segments.length;) {
    const type = segments[sp];
    const add = newPointsFor(type);
    if (add < 0) {
      throw new Error(`曲线 ${curve.id || '(无 id)'} 有未知段类型 ${String(type)}（只支持 0..3）`);
    }
    maxPoints += add;
    maxSegs += 1;
    sp += add === 3 ? 7 : 3;
  }
  const times = new Float64Array(maxPoints);
  const values = new Float64Array(maxPoints);
  const segBase = new Int32Array(maxSegs);
  const segType = new Uint8Array(maxSegs);
  const segEndTime = new Float64Array(maxSegs);
  times[0] = x0;
  values[0] = y0;
  let pointCount = 1;
  let segCount = 0;
  let prevTime = x0;

  for (let sp = 2; sp < segments.length;) {
    const type = segments[sp];
    const add = newPointsFor(type);
    const need = add === 3 ? 7 : 3;
    if (sp + need > segments.length) {
      throw new Error(`曲线 ${curve.id || '(无 id)'} 的 Segments 在段 ${segCount} 处被截断（需要 ${need} 个数字）`);
    }
    for (let k = 0; k < add; k++) {
      const tv = segments[sp + 1 + k * 2];
      const vv = segments[sp + 2 + k * 2];
      if (typeof tv !== 'number' || !Number.isFinite(tv) || typeof vv !== 'number' || !Number.isFinite(vv)) {
        throw new Error(`曲线 ${curve.id || '(无 id)'} 段 ${segCount} 的第 ${k + 1} 个点不是有限数字`);
      }
      times[pointCount] = tv;
      values[pointCount] = vv;
      pointCount++;
    }
    const endTime = times[pointCount - 1];
    if (endTime < prevTime - 1e-9) {
      warn(`曲线 ${curve.id || '(无 id)'} 的时间回退（${prevTime} → ${endTime}），采样结果可能不符合预期`);
    }
    prevTime = endTime;
    segBase[segCount] = pointCount - 1 - add; // 段的第一个点（上一段终点）
    segType[segCount] = type;
    segEndTime[segCount] = endTime;
    segCount++;
    sp += need;
  }

  curve.pointCount = pointCount;
  curve.segCount = segCount;
  curve.times = times;
  curve.values = values;
  curve.segBase = segBase;
  curve.segType = segType;
  curve.segEndTime = segEndTime;
  curve.startTime = times[0];
  curve.endTime = segCount > 0 ? segEndTime[segCount - 1] : times[0];
}

/**
 * 解析后的动作（不可变数据，绑定索引在 adapter 侧另外做）。
 */
export class Motion3 {
  constructor(meta = {}) {
    this.version = 3;
    this.duration = 0;
    this.loop = false;
    this.fps = 30;
    this.declaredCurveCount = 0;
    this.curveCount = 0;
    this.fadeInTime = -1;
    this.fadeOutTime = -1;
    this.areBeziersRestricted = false;
    this.userDataCount = 0;
    this.userData = null;          // [{time, value}] 冷路径数据，热路径不读
    this.userDataSize = 0;
    this.source = '';
    this.warnings = [];
    this.curves = [];              // MotionCurve[]
    /** 曲线 id → 曲线下标（同名曲线取第一个；冷路径用） */
    this.curveIndexById = Object.create(null);
    // 绑定结果（由 bind() 生成；热路径只读）
    this._paramIdx = null;         // Int32Array(curveCount)：曲线 → 模型参数下标（-1 = 不应用）
    this._curveIsPartOpacity = null; // Uint8Array(curveCount)
    this._boundCurves = 0;
    this._modelCurves = 0;
    this._partCurves = 0;
    if (meta && typeof meta === 'object') {
      this.duration = finiteNumber(meta.Duration, 0);
    }
  }

  /** 总时长（秒）。0 表示没有可用时长（视为单帧）。 */
  get length() { return this.duration; }

  /**
   * 绑定到模型的参数表：为每条曲线解析出「写哪个参数」。
   *
   * 官方语义：`Parameter` 曲线写同名参数；`PartOpacity` 曲线也**按同名参数**写
   * （CubismMotion.doUpdateParameters 里 PartOpacity 段就是 getParameterIndex(id)），
   * 再由 Pose 根据这个参数决定部件互斥；`Model` 曲线（EyeBlink/LipSync/Opacity）
   * 是模型级信号，本实现不驱动 Core 的自动眨眼/口型（引擎的口型/眨眼来自参数总线，
   * 由 Model 曲线驱动会打架），只记录不应用。
   *
   * @param {(id:string, targetName:string)=>number|undefined} indexOf 传 id 返回参数下标；找不到返回 undefined/-1
   * @returns {{bound:number, modelCurves:number, missing:number}}
   */
  bind(indexOf) {
    const n = this.curveCount;
    const idx = new Int32Array(n).fill(-1);
    const isPart = new Uint8Array(n);
    let bound = 0;
    let modelCurves = 0;
    let missing = 0;
    for (let i = 0; i < n; i++) {
      const curve = this.curves[i];
      if (curve.target === TARGET_MODEL) {
        modelCurves++;
        continue;
      }
      const p = typeof indexOf === 'function' ? indexOf(curve.id, curve.targetName) : undefined;
      if (typeof p !== 'number' || !(p >= 0)) {
        missing++;
        continue;
      }
      idx[i] = p | 0;
      if (curve.target === TARGET_PART_OPACITY) isPart[i] = 1;
      bound++;
    }
    this._paramIdx = idx;
    this._curveIsPartOpacity = isPart;
    this._boundCurves = bound;
    this._modelCurves = modelCurves;
    this._partCurves = 0;
    for (let i = 0; i < n; i++) if (isPart[i]) this._partCurves++;
    return { bound, modelCurves, missing };
  }

  /** 绑定结果（测试/统计用，冷路径） */
  get bindings() {
    return {
      bound: this._boundCurves,
      modelCurves: this._modelCurves,
      partCurves: this._partCurves,
      total: this.curveCount,
    };
  }

  /** 第 `index` 条曲线在 `time` 的值。越界取端点值。零分配。 */
  sampleCurve(index, time) {
    const curve = this.curves[index];
    if (!curve) return 0;
    return curve.sample(finiteNumber(time, 0));
  }

  /** 按 id 采样（冷路径；同名取第一个）。找不到返回 undefined。 */
  sampleCurveById(id, time) {
    const i = this.curveIndexById[id];
    if (i === undefined) return undefined;
    return this.curves[i].sample(finiteNumber(time, 0));
  }

  /** 把 t 时刻所有曲线的值写进 `out`（长度 >= curveCount）。零分配。 */
  sampleAll(time, out) {
    const t = finiteNumber(time, 0);
    const n = Math.min(this.curveCount, out.length);
    for (let i = 0; i < n; i++) out[i] = this.curves[i].sample(t);
    return n;
  }

  /**
   * 热路径：把 t 时刻的曲线值**混进**模型参数数组。
   *
   *   Parameter 曲线：`v = base * (1 - w) + motionValue * w`
   *     （base 是该参数**当前**值——对齐 Cubism 的 sourceValue；参数总线刚写过的默认值/口型值
   *      就是 base，所以等价于「默认值*(1-w) + 动作值*w」）
   *   PartOpacity 曲线：**不受 w 影响**，直接写采样值（对齐 Cubism，部件切换是硬切）
   *
   * @param {Float32Array|Float64Array} values 模型参数值数组（原地改）
   * @param {number} time 动作时间（秒）
   * @param {number} weight 动作权重 0..1（淡入淡出后）
   * @returns {number} 实际写入的曲线数
   */
  applyTo(values, time, weight) {
    const idx = this._paramIdx;
    if (!idx || !(values && values.length)) return 0;
    const n = this.curveCount;
    const isPart = this._curveIsPartOpacity;
    const len = values.length;
    const t = finiteNumber(time, 0);
    let applied = 0;
    if (!(weight > 0)) return 0;
    const w = weight > 1 ? 1 : weight;
    for (let i = 0; i < n; i++) {
      const p = idx[i];
      if (p < 0 || p >= len) continue;
      const v = this.curves[i].sample(t);
      if (!Number.isFinite(v)) continue;
      if (isPart[i] === 1) {
        values[p] = v < 0 ? 0 : v > 1 ? 1 : v;
      } else {
        const base = values[p];
        values[p] = base + (v - base) * w;
      }
      applied++;
    }
    return applied;
  }
}

/**
 * 解析 motion3.json（对象或 JSON 字符串）。**只在 load 时调用**。
 *
 * @param {object|string} input motion3.json 的内容
 * @param {{source?:string}} [options]
 * @returns {Motion3}
 * @throws {Error} 结构不合法时抛可读错误（adapter 侧捕获并计入 stats，不崩）
 */
export function parseMotion3(input, options = {}) {
  let json = input;
  if (typeof json === 'string') {
    try {
      json = JSON.parse(json);
    } catch (err) {
      throw new Error(`motion3.json 不是合法 JSON：${err && err.message ? err.message : err}`);
    }
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new Error('motion3.json 的根必须是对象');
  }
  const meta = json.Meta && typeof json.Meta === 'object' ? json.Meta : null;
  if (!meta) throw new Error('motion3.json 缺少 Meta');
  const motion = new Motion3(meta);
  motion.version = finiteNumber(json.Version, 3);
  motion.loop = meta.Loop === true;
  motion.fps = finiteNumber(meta.Fps, 30);
  motion.declaredCurveCount = Number.isInteger(meta.CurveCount) ? meta.CurveCount : 0;
  motion.fadeInTime = Number.isFinite(meta.FadeInTime) ? meta.FadeInTime : -1;
  motion.fadeOutTime = Number.isFinite(meta.FadeOutTime) ? meta.FadeOutTime : -1;
  motion.areBeziersRestricted = meta.AreBeziersRestricted === true;
  motion.userDataSize = finiteNumber(meta.TotalUserDataSize, 0);
  motion.source = typeof options.source === 'string' ? options.source : '';

  const warn = (msg) => {
    if (motion.warnings.length < 50) motion.warnings.push(msg);
  };

  // UserData（官方 Meta.UserData：[{Time, Value}]；UserDataCount 可能不一致）
  const rawUserData = Array.isArray(meta.UserData) ? meta.UserData : null;
  if (rawUserData) {
    const list = [];
    for (let i = 0; i < rawUserData.length; i++) {
      const item = rawUserData[i];
      if (!item || typeof item !== 'object') continue;
      list.push({ time: finiteNumber(item.Time, 0), value: typeof item.Value === 'string' ? item.Value : String(item.Value ?? '') });
    }
    motion.userData = list;
    motion.userDataCount = list.length;
  } else {
    motion.userDataCount = Number.isInteger(meta.UserDataCount) ? meta.UserDataCount : 0;
    if (motion.userDataCount > 0) warn(`声明了 UserDataCount=${motion.userDataCount} 但没有 Meta.UserData 数组，事件触发不可用`);
  }

  const rawCurves = json.Curves;
  if (rawCurves !== undefined && !Array.isArray(rawCurves)) {
    throw new Error('motion3.json 的 Curves 必须是数组');
  }
  const curves = Array.isArray(rawCurves) ? rawCurves : [];
  if (motion.declaredCurveCount > 0 && motion.declaredCurveCount !== curves.length) {
    // 真实文件里确实有对不上的（hk416_m01：声明 31、实际 30）。以实际数组为准，记 warning。
    warn(`Meta.CurveCount=${motion.declaredCurveCount} 与实际曲线数 ${curves.length} 不一致（以实际为准）`);
  }

  for (let i = 0; i < curves.length; i++) {
    const raw = curves[i];
    if (!raw || typeof raw !== 'object') throw new Error(`第 ${i} 条曲线不是对象`);
    const id = typeof raw.Id === 'string' ? raw.Id : '';
    const targetName = typeof raw.Target === 'string' ? raw.Target : '';
    const target = targetToInt(targetName);
    const curve = new MotionCurve(i, target < 0 ? TARGET_PARAMETER : target, id);
    if (target < 0) {
      warn(`第 ${i} 条曲线的 Target 是未知值 ${JSON.stringify(targetName)}，按 Parameter 处理`);
    }
    curve.fadeInTime = Number.isFinite(raw.FadeInTime) ? raw.FadeInTime : -1;
    curve.fadeOutTime = Number.isFinite(raw.FadeOutTime) ? raw.FadeOutTime : -1;
    compileSegments(curve, raw.Segments, warn);
    motion.curves.push(curve);
    if (id && motion.curveIndexById[id] === undefined) motion.curveIndexById[id] = i;
  }
  motion.curveCount = motion.curves.length;

  if (!(motion.duration > 0)) {
    // Duration 缺失/为 0：用最长曲线末点兜底（否则动作会瞬间播完）
    let maxEnd = 0;
    for (let i = 0; i < motion.curveCount; i++) {
      const end = motion.curves[i].endTime;
      if (end > maxEnd) maxEnd = end;
    }
    if (maxEnd > 0) {
      motion.duration = maxEnd;
      warn(`Meta.Duration 缺失/为 0，已用最长曲线末点 ${maxEnd}s 兜底`);
    }
  }
  return motion;
}

/** 动作时长 / 曲线数 / 段类型直方图的快照（测试与 stats 用；冷路径） */
export function describeMotion3(motion) {
  if (!motion || typeof motion !== 'object') return null;
  const hist = [0, 0, 0, 0];
  let segments = 0;
  let points = 0;
  for (let i = 0; i < motion.curveCount; i++) {
    const c = motion.curves[i];
    segments += c.segCount;
    points += c.pointCount;
    for (let s = 0; s < c.segCount; s++) hist[c.segType[s]]++;
  }
  return {
    duration: motion.duration,
    loop: motion.loop,
    fps: motion.fps,
    curveCount: motion.curveCount,
    segmentCount: segments,
    pointCount: points,
    segmentTypes: { linear: hist[0], bezier: hist[1], stepped: hist[2], inverseStepped: hist[3] },
    userDataCount: motion.userDataCount,
    warnings: motion.warnings.slice(),
  };
}
