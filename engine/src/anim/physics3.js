/**
 * physics3.json —— 头发/裙摆/饰带的**摆锤**物理（自研实现）。
 *
 * 这个文件分三层：
 *   1) `parsePhysics3`  解析 JSON（只在 load 时跑一次）；
 *   2) `Physics3`       纯数据 + 描述（不碰 Core）；`bind()` 把参数名解析成下标；
 *   3) 求解器           固定步长积分（默认 1/60s 累加器）+ Cubism 的“当前/上一结果插值”。
 *
 * 语义参照（**只读官方源码作行为对照，不复制其代码**）：
 *   - `CubismSdkForWeb-5-r.5/Framework/src/physics/cubismphysics.ts`（normalizeParameterValue /
 *     updateParticles / getOutputAngle / updateOutputParameterValue / evaluate 与 interpolate）
 *   - `.../physics/cubismphysicsjson.ts`（字段名：Normalization / Vertices / Weight / Scale / Reflect…）
 *
 * ── 数据流（对齐 Cubism 的每帧顺序）────────────────────────────────────
 *   输入参数（motion/总线写过之后的值）→ 归一化 → 合成平移/角度 → 摆锤链 → 每个 Output 取值
 *   → 乘 Scale → 夹到目标参数 min/max → 按 Weight 混进目标参数。
 *
 * ── 与官方实现的已知差异（都在 docs/MOTION_PHYSICS_POSE.md 里写明）─────
 *   1) 向量旋转用**正确**的二维旋转（官方 updateParticles / evaluate 里对 x 原地改写后再算 y，
 *      是个历史 bug；这里不复制，方向结果更自洽）。
 *   2) 固定步长：官方在 physics3.json 没有 `Meta.Fps` 时用「帧 dt」积分；本实现始终用
 *      1/60s 固定步长（与帧率解耦，掉帧时行为一致），有 `Meta.Fps` 时用它的倒数。
 *   3) `Output.Type` 的 X/Y（平移型）官方 Web SDK 因 `translationScale` 从未被赋值而恒为 0；
 *      本实现按 JSON 的 `Scale` 输出（Angle 型与官方一致）。
 *   4) 重力/风：用 physics3.json 的 `Meta.EffectiveForces`（官方 Web SDK 的 output 参考重力
 *      固定 (0,-1)、风固定 0）。Hiyori/hk416 的 EffectiveForces 正好也是 Gravity(0,-1)/Wind(0,0)，
 *      所以这两个夹具与官方逐位等价。
 *
 * ── 性能纪律 ─────────────────────────────────────────────────────────
 *   - 解析只做一次；所有状态在 `bind()` 里一次分配成 typed array；
 *   - `evaluate()` 热路径只做数组下标读写与算术：**不 new、不 slice/map/filter、不字符串拼接**；
 *   - 内部步进次数有上限（防 dt 异常导致死循环/卡顿）。
 */

/** MaxDeltaTime（官方常量）：累计时间超过它就丢掉，避免长时间暂停后“补算爆炸” */
const MAX_DELTA_TIME = 5.0;
/** 单帧最多推进多少个物理步（120 = 2s；超过就丢弃剩余时间，宁可慢动作也不卡死） */
const MAX_STEPS_PER_FRAME = 120;
/** AirResistance（官方常量 5.0） */
const AIR_RESISTANCE = 5.0;
/** MaximumWeight（官方常量 100：Weight/100 参与混算） */
const MAXIMUM_WEIGHT = 100.0;
/** MovementThreshold（官方常量 0.001） */
const MOVEMENT_THRESHOLD = 0.001;
/** 默认固定步长（1/60s） */
export const DEFAULT_PHYSICS_STEP = 1 / 60;

/** 输入/输出类型（数字编码：热路径不比较字符串） */
export const PHYSICS_TYPE_X = 0;
export const PHYSICS_TYPE_Y = 1;
export const PHYSICS_TYPE_ANGLE = 2;

function PHYS_num(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function typeToInt(name) {
  if (name === 'X') return PHYSICS_TYPE_X;
  if (name === 'Y') return PHYSICS_TYPE_Y;
  if (name === 'Angle') return PHYSICS_TYPE_ANGLE;
  return -1;
}

function readNormalization(raw, warn, label) {
  const src = raw && typeof raw === 'object' ? raw : null;
  if (!src) {
    warn(`${label} 缺少 Normalization，按 0/0/0 处理`);
    return { minimum: 0, default: 0, maximum: 0 };
  }
  return {
    minimum: PHYS_num(src.Minimum, 0),
    default: PHYS_num(src.Default, 0),
    maximum: PHYS_num(src.Maximum, 0),
  };
}

/**
 * 解析后的 physics3 数据（不可变；绑定/求解在 `Physics3.bind()` 返回的求解器里）。
 */
export class Physics3 {
  constructor() {
    this.version = 3;
    this.settingCount = 0;
    this.inputCount = 0;
    this.outputCount = 0;
    this.vertexCount = 0;
    this.fps = 0;                 // 0 = 用固定 1/60
    this.gravityX = 0;
    this.gravityY = -1;
    this.windX = 0;
    this.windY = 0;
    this.dictionary = [];         // [{id, name}] 冷路径
    this.settings = [];           // [{id, normalizationPosition, normalizationAngle, inputStart/count, outputStart/count, particleStart/count}]
    this.inputs = [];             // [{sourceId, weight, type, reflect, settingIndex}]
    this.outputs = [];            // [{destinationId, vertexIndex, scale, weight, type, reflect, settingIndex}]
    this.particles = [];          // [{x, y, mobility, delay, acceleration, radius, settingIndex}]
    this.warnings = [];
    this.source = '';
  }

  /** 把参数名解析成下标，并分配求解器状态。**只在 load 时调用。**
   * @param {{parameterIds: string[], values: Float32Array|Float64Array,
   *          minimumValues: Float32Array|Float64Array, maximumValues: Float32Array|Float64Array}} binding
   * @returns {Physics3Solver}
   */
  bind(binding) {
    const ids = binding && binding.parameterIds;
    if (!ids || typeof ids.length !== 'number') {
      throw new Error('Physics3.bind: 需要 parameterIds 数组');
    }
    const indexById = binding.parameterIndexById || null;
    const find = (id) => {
      if (indexById && typeof indexById.get === 'function') {
        const i = indexById.get(id);
        return i === undefined ? -1 : i;
      }
      for (let i = 0; i < ids.length; i++) if (ids[i] === id) return i;
      return -1;
    };
    return new Physics3Solver(this, binding, find);
  }

  /** 结构快照（测试/stats；冷路径） */
  describe() {
    const inputTypes = [0, 0, 0];
    const outputTypes = [0, 0, 0];
    let reflected = 0;
    for (const i of this.inputs) { if (i.type >= 0) inputTypes[i.type]++; if (i.reflect) reflected++; }
    for (const o of this.outputs) { if (o.type >= 0) outputTypes[o.type]++; if (o.reflect) reflected++; }
    return {
      settingCount: this.settingCount,
      inputCount: this.inputCount,
      outputCount: this.outputCount,
      vertexCount: this.vertexCount,
      fps: this.fps,
      stepSeconds: this.fps > 0 ? 1 / this.fps : DEFAULT_PHYSICS_STEP,
      gravity: { x: this.gravityX, y: this.gravityY },
      wind: { x: this.windX, y: this.windY },
      inputTypes: { x: inputTypes[0], y: inputTypes[1], angle: inputTypes[2] },
      outputTypes: { x: outputTypes[0], y: outputTypes[1], angle: outputTypes[2] },
      reflected,
      settingIds: this.settings.map((s) => s.id),
      warnings: this.warnings.slice(),
    };
  }
}

/**
 * 解析 physics3.json（对象或 JSON 字符串）。只在 load 时调用。
 * @param {object|string} input
 * @param {{source?:string}} [options]
 * @returns {Physics3}
 */
export function parsePhysics3(input, options = {}) {
  let json = input;
  if (typeof json === 'string') {
    try {
      json = JSON.parse(json);
    } catch (err) {
      throw new Error(`physics3.json 不是合法 JSON：${err && err.message ? err.message : err}`);
    }
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new Error('physics3.json 的根必须是对象');
  }
  const meta = json.Meta && typeof json.Meta === 'object' ? json.Meta : {};
  const rawSettings = json.PhysicsSettings;
  if (!Array.isArray(rawSettings)) throw new Error('physics3.json 缺少 PhysicsSettings 数组');

  const physics = new Physics3();
  physics.version = PHYS_num(json.Version, 3);
  physics.source = typeof options.source === 'string' ? options.source : '';
  const warn = (msg) => { if (physics.warnings.length < 80) physics.warnings.push(msg); };

  const forces = meta.EffectiveForces && typeof meta.EffectiveForces === 'object' ? meta.EffectiveForces : null;
  if (forces) {
    const g = forces.Gravity && typeof forces.Gravity === 'object' ? forces.Gravity : {};
    const w = forces.Wind && typeof forces.Wind === 'object' ? forces.Wind : {};
    physics.gravityX = PHYS_num(g.X, 0);
    physics.gravityY = PHYS_num(g.Y, -1);
    physics.windX = PHYS_num(w.X, 0);
    physics.windY = PHYS_num(w.Y, 0);
  } else {
    warn('Meta.EffectiveForces 缺失，gravity=(0,-1) / wind=(0,0) 兜底');
  }
  physics.fps = PHYS_num(meta.Fps, 0);
  if (physics.fps < 0) physics.fps = 0;
  const dict = Array.isArray(meta.PhysicsDictionary) ? meta.PhysicsDictionary : null;
  if (dict) {
    for (const item of dict) {
      if (!item || typeof item !== 'object') continue;
      physics.dictionary.push({ id: typeof item.Id === 'string' ? item.Id : '', name: typeof item.Name === 'string' ? item.Name : '' });
    }
  }

  let inputStart = 0;
  let outputStart = 0;
  let particleStart = 0;

  for (let si = 0; si < rawSettings.length; si++) {
    const raw = rawSettings[si];
    if (!raw || typeof raw !== 'object') throw new Error(`PhysicsSettings[${si}] 不是对象`);
    const setting = {
      id: typeof raw.Id === 'string' ? raw.Id : `PhysicsSetting${si + 1}`,
      normalizationPosition: readNormalization(raw.Normalization && raw.Normalization.Position, warn, `${si}.Normalization.Position`),
      normalizationAngle: readNormalization(raw.Normalization && raw.Normalization.Angle, warn, `${si}.Normalization.Angle`),
      inputStart,
      inputCount: 0,
      outputStart,
      outputCount: 0,
      particleStart,
      particleCount: 0,
    };

    const rawInputs = Array.isArray(raw.Input) ? raw.Input : [];
    for (const ri of rawInputs) {
      if (!ri || typeof ri !== 'object') { warn(`${setting.id} 有非法 Input 项，已跳过`); continue; }
      const src = ri.Source && typeof ri.Source === 'object' ? ri.Source : {};
      const type = typeToInt(ri.Type);
      if (type < 0) { warn(`${setting.id} 的 Input 类型 ${JSON.stringify(ri.Type)} 未知，已跳过`); continue; }
      const sourceId = typeof src.Id === 'string' ? src.Id : '';
      if (!sourceId) { warn(`${setting.id} 有 Input 缺少 Source.Id，已跳过`); continue; }
      physics.inputs.push({
        sourceId,
        weight: PHYS_num(ri.Weight, 100),
        type,
        reflect: ri.Reflect === true,
        // Input 的 Scale 官方 Web SDK 不读；这里保留字段以便将来按模型缩放（当前恒 1）
        scale: PHYS_num(ri.Scale, 1),
        settingIndex: si,
      });
      setting.inputCount++;
    }

    const rawOutputs = Array.isArray(raw.Output) ? raw.Output : [];
    for (const ro of rawOutputs) {
      if (!ro || typeof ro !== 'object') { warn(`${setting.id} 有非法 Output 项，已跳过`); continue; }
      const dest = ro.Destination && typeof ro.Destination === 'object' ? ro.Destination : {};
      const type = typeToInt(ro.Type);
      if (type < 0) { warn(`${setting.id} 的 Output 类型 ${JSON.stringify(ro.Type)} 未知，已跳过`); continue; }
      const destinationId = typeof dest.Id === 'string' ? dest.Id : '';
      if (!destinationId) { warn(`${setting.id} 有 Output 缺少 Destination.Id，已跳过`); continue; }
      const vertexIndex = Number.isInteger(ro.VertexIndex) ? ro.VertexIndex : PHYS_num(ro.VertexIndex, -1);
      physics.outputs.push({
        destinationId,
        vertexIndex,
        scale: PHYS_num(ro.Scale, 0),
        weight: PHYS_num(ro.Weight, 100),
        type,
        reflect: ro.Reflect === true,
        settingIndex: si,
      });
      setting.outputCount++;
    }

    const rawVertices = Array.isArray(raw.Vertices) ? raw.Vertices : [];
    for (const rv of rawVertices) {
      if (!rv || typeof rv !== 'object') { warn(`${setting.id} 有非法 Vertex 项，已跳过`); continue; }
      const pos = rv.Position && typeof rv.Position === 'object' ? rv.Position : {};
      physics.particles.push({
        x: PHYS_num(pos.X, 0),
        y: PHYS_num(pos.Y, 0),
        mobility: PHYS_num(rv.Mobility, 1),
        delay: PHYS_num(rv.Delay, 1),
        acceleration: PHYS_num(rv.Acceleration, 1),
        radius: PHYS_num(rv.Radius, 0),
        settingIndex: si,
      });
      setting.particleCount++;
    }

    inputStart += setting.inputCount;
    outputStart += setting.outputCount;
    particleStart += setting.particleCount;
    physics.settings.push(setting);
  }

  physics.settingCount = physics.settings.length;
  physics.inputCount = physics.inputs.length;
  physics.outputCount = physics.outputs.length;
  physics.vertexCount = physics.particles.length;
  // Meta 里的计数只做交叉校验（真实文件里也会有偏差），不覆盖实际数组长度
  if (Number.isInteger(meta.PhysicsSettingCount) && meta.PhysicsSettingCount !== physics.settingCount) {
    warn(`Meta.PhysicsSettingCount=${meta.PhysicsSettingCount} 与实际 ${physics.settingCount} 不一致（以实际为准）`);
  }
  if (Number.isInteger(meta.VertexCount) && meta.VertexCount !== physics.vertexCount) {
    warn(`Meta.VertexCount=${meta.VertexCount} 与实际 ${physics.vertexCount} 不一致（以实际为准）`);
  }
  return physics;
}

/**
 * 摆锤求解器：绑定到一组参数数组（Core 的 `model.parameters.*`），每帧原地更新参数值。
 *
 * 状态（bind 时一次分配）：
 *   `_paramCache`       —— 本帧物理视图的参数缓存（输入读它、输出写它；最后插值回真实参数）
 *   `_paramInputCache`  —— 上一次物理步开始时的输入值（官方用来在步与步之间线性插值）
 *   `_cur`/`_prev`      —— 每个 setting 的当前/上一摆锤输出值（Float64Array）
 *   `_px/_py/...`       —— 每个质点的位置/速度/重力/力（全局平铺，按 setting.particleStart 索引）
 */
export class Physics3Solver {
  constructor(physics, binding, find) {
    this.physics = physics;
    this.values = binding.values;
    this.minimumValues = binding.minimumValues;
    this.maximumValues = binding.maximumValues;
    this.parameterIds = binding.parameterIds;
    this.enabled = true;
    this.stepSeconds = physics.fps > 0 ? 1 / physics.fps : DEFAULT_PHYSICS_STEP;
    this.remainTime = 0;
    this.steps = 0;            // 累计物理步数（测试/统计）
    this.maxDelta = 0;         // 最近一帧输出参数的最大变化量（脏帧判定用）
    this.missingInputs = 0;
    this.missingOutputs = 0;
    this._find = find;

    const parameterCount = this.values ? this.values.length : 0;
    this.parameterCount = parameterCount;
    this._paramCache = new Float64Array(parameterCount);
    this._paramInputCache = new Float64Array(parameterCount);
    this._inputCachePrimed = false;

    const settingCount = physics.settingCount;
    const settings = physics.settings;
    const inputCount = physics.inputCount;
    const outputCount = physics.outputCount;
    const particleCount = physics.vertexCount;

    // 输入：源参数下标（解析一次；-1 表示模型里没有这个参数 → 跳过并计数）
    this._inputIndex = new Int32Array(inputCount).fill(-1);
    this._inputType = new Uint8Array(inputCount);
    this._inputWeight = new Float64Array(inputCount);
    this._inputReflect = new Uint8Array(inputCount);
    for (let i = 0; i < inputCount; i++) {
      const input = physics.inputs[i];
      const idx = find(input.sourceId);
      this._inputIndex[i] = idx;
      if (idx < 0 || idx >= parameterCount) { this.missingInputs++; continue; }
      this._inputType[i] = input.type;
      this._inputWeight[i] = input.weight / MAXIMUM_WEIGHT;
      this._inputReflect[i] = input.reflect ? 1 : 0;
    }

    // 输出：目标参数下标 + 每个 setting 的当前/上一输出
    this._outputIndex = new Int32Array(outputCount).fill(-1);
    this._outputVertex = new Int32Array(outputCount);
    this._outputType = new Uint8Array(outputCount);
    this._outputScale = new Float64Array(outputCount);
    this._outputWeight = new Float64Array(outputCount);
    this._outputReflect = new Uint8Array(outputCount);
    this._cur = [];
    this._prev = [];
    for (let si = 0; si < settingCount; si++) {
      const setting = settings[si];
      this._cur.push(new Float64Array(setting.outputCount));
      this._prev.push(new Float64Array(setting.outputCount));
      for (let k = 0; k < setting.outputCount; k++) {
        const oi = setting.outputStart + k;
        const output = physics.outputs[oi];
        const idx = find(output.destinationId);
        this._outputIndex[oi] = idx;
        if (idx < 0 || idx >= parameterCount) { this.missingOutputs++; }
        this._outputVertex[oi] = output.vertexIndex;
        this._outputType[oi] = output.type;
        this._outputScale[oi] = output.scale;
        this._outputWeight[oi] = output.weight / MAXIMUM_WEIGHT;
        this._outputReflect[oi] = output.reflect ? 1 : 0;
      }
    }

    // 质点状态（全局平铺）
    this._particleCount = particleCount;
    this._px = new Float64Array(particleCount);
    this._py = new Float64Array(particleCount);
    this._lastPx = new Float64Array(particleCount);
    this._lastPy = new Float64Array(particleCount);
    this._vx = new Float64Array(particleCount);
    this._vy = new Float64Array(particleCount);
    this._lastGx = new Float64Array(particleCount);
    this._lastGy = new Float64Array(particleCount);
    this._fx = new Float64Array(particleCount);
    this._fy = new Float64Array(particleCount);
    // thresholdValue 每个 setting 一个（MovementThreshold × normalizationPosition.maximum）
    this._threshold = new Float64Array(settingCount);
    for (let si = 0; si < settingCount; si++) {
      this._threshold[si] = MOVEMENT_THRESHOLD * settings[si].normalizationPosition.maximum;
    }
    this.reset();
  }

  /** 回到初始姿态（load / 重新绑定 / 测试用）。零分配。 */
  reset() {
    const settings = this.physics.settings;
    const particles = this.physics.particles;
    for (let si = 0; si < settings.length; si++) {
      const setting = settings[si];
      const base = setting.particleStart;
      if (setting.particleCount <= 0) continue;
      // 根质点：官方 initialize() 只清速度/力/上一重力，位置每步由 totalTranslation 覆盖
      this._px[base] = 0;
      this._py[base] = 0;
      this._lastPx[base] = 0;
      this._lastPy[base] = 0;
      this._vx[base] = 0;
      this._vy[base] = 0;
      this._fx[base] = 0;
      this._fy[base] = 0;
      this._lastGx[base] = 0;
      this._lastGy[base] = 1;   // 官方：(0,-1) 再取反 → (0,1)
      let prevY = 0;
      for (let k = 1; k < setting.particleCount; k++) {
        const p = base + k;
        // 官方 initialPosition：前一个初始位置 + (0, radius)
        prevY += particles[p].radius;
        this._px[p] = 0;
        this._py[p] = prevY;
        this._lastPx[p] = 0;
        this._lastPy[p] = prevY;
        this._vx[p] = 0;
        this._vy[p] = 0;
        this._fx[p] = 0;
        this._fy[p] = 0;
        this._lastGx[p] = 0;
        this._lastGy[p] = 1;
      }
    }
    this.remainTime = 0;
    this.steps = 0;
    this.maxDelta = 0;
    this._inputCachePrimed = false;
    return this;
  }

  /** 开关（adapter 的 setPhysicsEnabled 用它；关掉时不推进、不动参数） */
  setEnabled(enabled) {
    this.enabled = enabled !== false;
    if (!this.enabled) this.remainTime = 0;
    return this.enabled;
  }

  /**
   * 输出取值（对齐官方 getOutputTranslationX/Y / getOutputAngle）。
   * @returns {number} 归一化前的原始输出值（未乘 Scale）
   */
  _outputValue(oi, settingIndex) {
    const setting = this.physics.settings[settingIndex];
    const particleIndex = this._outputVertex[oi];
    if (!(particleIndex >= 1 && particleIndex < setting.particleCount)) return 0;
    const p = setting.particleStart + particleIndex;
    const prev = p - 1;
    const tx = this._px[p] - this._px[prev];
    const ty = this._py[p] - this._py[prev];
    const type = this._outputType[oi];
    const reflect = this._outputReflect[oi] === 1;
    let value;
    if (type === PHYSICS_TYPE_X) {
      value = reflect ? -tx : tx;
    } else if (type === PHYSICS_TYPE_Y) {
      value = reflect ? -ty : ty;
    } else {
      // Angle：与「上一段方向」的夹角（官方 getOutputAngle）
      let fromX;
      let fromY;
      if (particleIndex >= 2) {
        const pp = prev - 1;
        fromX = this._px[prev] - this._px[pp];
        fromY = this._py[prev] - this._py[pp];
      } else {
        // 官方用 options.gravity（默认 (0,-1)）取反 → (0,1)；这里用 JSON 的 EffectiveForces 重力
        fromX = -this.physics.gravityX;
        fromY = -this.physics.gravityY;
      }
      value = directionToRadian(fromX, fromY, tx, ty);
      if (reflect) value = -value;
    }
    return value;
  }

  /**
   * 把输出写回参数缓存（对齐官方 updateOutputParameterValue：先乘 Scale、夹 min/max、再按 Weight 混）。
   * @returns {number} 该参数的变化量（用于脏帧判定）
   */
  _writeOutput(oi, settingIndex) {
    const idx = this._outputIndex[oi];
    if (idx < 0 || idx >= this.parameterCount) return 0;
    const setting = this.physics.settings[settingIndex];
    const cur = this._cur[settingIndex][oi - setting.outputStart];
    let value = cur * this._outputScale[oi];
    const lo = this.minimumValues[idx];
    const hi = this.maximumValues[idx];
    if (value < lo) value = lo;
    else if (value > hi) value = hi;
    const weight = this._outputWeight[oi];
    const before = this._paramCache[idx];
    if (weight >= 1) this._paramCache[idx] = value;
    else this._paramCache[idx] = before * (1 - weight) + value * weight;
    const delta = this._paramCache[idx] - before;
    return delta < 0 ? -delta : delta;
  }

  /**
   * 每帧调用：推进固定步长积分，把结果插值写进真实参数值数组。
   *
   * @param {number} deltaTimeSeconds 帧间隔（秒）
   * @returns {number} 本帧输出参数的最大变化量（0 = 物理没动；adapter 用它决定脏帧）
   */
  evaluate(deltaTimeSeconds) {
    this.maxDelta = 0;
    if (!this.enabled) return 0;
    const dt = PHYS_num(deltaTimeSeconds, 0);
    if (!(dt > 0)) return 0;
    const values = this.values;
    const cache = this._paramCache;
    const parameterCount = this.parameterCount;
    // 同步一次缓存（把参数总线/motion 写过的值当作本帧物理输入）
    for (let i = 0; i < parameterCount; i++) cache[i] = values[i];
    // 第一次 evaluate：输入缓存对齐当前值（官方在 evaluate 里做同样的初始化），
    // 否则第一步会从 bind 时的旧值渐变过来，导致「帧率不同结果不同」。
    if (!this._inputCachePrimed) {
      for (let i = 0; i < parameterCount; i++) this._paramInputCache[i] = cache[i];
      this._inputCachePrimed = true;
    }

    this.remainTime += dt;
    if (this.remainTime > MAX_DELTA_TIME) this.remainTime = 0;
    const step = this.stepSeconds;
    let steps = 0;
    while (this.remainTime >= step && steps < MAX_STEPS_PER_FRAME) {
      // ① 上一结果 = 当前结果
      const settings = this.physics.settings;
      for (let si = 0; si < settings.length; si++) {
        const setting = settings[si];
        const cur = this._cur[si];
        const prev = this._prev[si];
        for (let k = 0; k < setting.outputCount; k++) prev[k] = cur[k];
      }
      // ② 输入在步内线性插值（官方：inputWeight = step / remainTime）
      const inputWeight = this.remainTime > 0 ? step / this.remainTime : 1;
      for (let i = 0; i < parameterCount; i++) {
        const blended = this._paramInputCache[i] * (1 - inputWeight) + cache[i] * inputWeight;
        cache[i] = blended;
        this._paramInputCache[i] = blended;
      }
      // ③ 每个 setting 求解
      for (let si = 0; si < settings.length; si++) {
        const setting = settings[si];
        let translationX = 0;
        let translationY = 0;
        let totalAngle = 0;
        for (let k = 0; k < setting.inputCount; k++) {
          const ii = setting.inputStart + k;
          const idx = this._inputIndex[ii];
          if (idx < 0 || idx >= parameterCount) continue;
          const type = this._inputType[ii];
          const norm = type === PHYSICS_TYPE_ANGLE
            ? normalizeParameterValue(cache[idx], this.minimumValues[idx], this.maximumValues[idx],
              setting.normalizationAngle.minimum, setting.normalizationAngle.maximum, setting.normalizationAngle.default,
              this._inputReflect[ii] === 1)
            : normalizeParameterValue(cache[idx], this.minimumValues[idx], this.maximumValues[idx],
              setting.normalizationPosition.minimum, setting.normalizationPosition.maximum, setting.normalizationPosition.default,
              this._inputReflect[ii] === 1);
          const weighted = norm * this._inputWeight[ii];
          if (type === PHYSICS_TYPE_X) translationX += weighted;
          else if (type === PHYSICS_TYPE_Y) translationY += weighted;
          else totalAngle += weighted;
        }
        // 平移按总角度旋转（正确旋转，见文件头差异 1）
        const rad = -totalAngle * Math.PI / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        const rx = translationX * cos - translationY * sin;
        const ry = translationX * sin + translationY * cos;
        translationX = rx;
        translationY = ry;
        // ④ 摆锤链
        this._updateParticles(si, translationX, translationY, totalAngle, step);
        // ⑤ 输出
        const cur = this._cur[si];
        for (let k = 0; k < setting.outputCount; k++) {
          const oi = setting.outputStart + k;
          cur[k] = this._outputValue(oi, si);
          const delta = this._writeOutput(oi, si);
          if (delta > this.maxDelta) this.maxDelta = delta;
        }
      }
      this.remainTime -= step;
      steps++;
      this.steps++;
    }
    if (steps >= MAX_STEPS_PER_FRAME) this.remainTime = 0;

    // ⑥ 帧内插值（官方 interpolate：alpha = remainTime / step）
    const alpha = step > 0 ? this.remainTime / step : 0;
    const a = alpha < 0 ? 0 : alpha > 1 ? 1 : alpha;
    const settings = this.physics.settings;
    for (let si = 0; si < settings.length; si++) {
      const setting = settings[si];
      const cur = this._cur[si];
      const prev = this._prev[si];
      for (let k = 0; k < setting.outputCount; k++) {
        const oi = setting.outputStart + k;
        const idx = this._outputIndex[oi];
        if (idx < 0 || idx >= parameterCount) continue;
        const blended = prev[k] * (1 - a) + cur[k] * a;
        let value = blended * this._outputScale[oi];
        const lo = this.minimumValues[idx];
        const hi = this.maximumValues[idx];
        if (value < lo) value = lo;
        else if (value > hi) value = hi;
        const weight = this._outputWeight[oi];
        const before = values[idx];
        const next = weight >= 1 ? value : before * (1 - weight) + value * weight;
        const delta = next - before;
        if (delta > this.maxDelta || -delta > this.maxDelta) {
          this.maxDelta = delta < 0 ? -delta : delta;
        }
        values[idx] = next;
      }
    }
    return this.maxDelta;
  }

  /** 一个 setting 的质点链更新（对齐官方 updateParticles；旋转用正确公式）。零分配。 */
  _updateParticles(settingIndex, totalTranslationX, totalTranslationY, totalAngle, dt) {
    const setting = this.physics.settings[settingIndex];
    const particles = this.physics.particles;
    const count = setting.particleCount;
    const base = setting.particleStart;
    if (count <= 0) return;
    this._px[base] = totalTranslationX;
    this._py[base] = totalTranslationY;
    // 当前重力方向（角度制 → 方向向量）
    const rad = totalAngle * Math.PI / 180;
    const gx = Math.sin(rad);
    const gy = Math.cos(rad);
    const threshold = this._threshold[settingIndex];
    for (let k = 1; k < count; k++) {
      const p = base + k;
      const parent = p - 1;
      const particle = particles[p];
      // force = gravity * acceleration + wind
      this._fx[p] = gx * particle.acceleration + this.physics.windX;
      this._fy[p] = gy * particle.acceleration + this.physics.windY;
      this._lastPx[p] = this._px[p];
      this._lastPy[p] = this._py[p];
      const delay = particle.delay * dt * 30;
      // 上一段方向
      let dirX = this._px[p] - this._px[parent];
      let dirY = this._py[p] - this._py[parent];
      // 相对重力变化的方向微调（官方用 lastGravity 与当前重力夹角 / 空气阻力）
      const gravityRadian = directionToRadian(this._lastGx[p], this._lastGy[p], gx, gy) / AIR_RESISTANCE;
      const gc = Math.cos(gravityRadian);
      const gs = Math.sin(gravityRadian);
      const rdx = gc * dirX - gs * dirY;
      const rdy = gs * dirX + gc * dirY;
      dirX = rdx;
      dirY = rdy;
      let px = this._px[parent] + dirX;
      let py = this._py[parent] + dirY;
      // 惯性 + 力
      px += this._vx[p] * delay + this._fx[p] * delay * delay;
      py += this._vy[p] * delay + this._fy[p] * delay * delay;
      // 约束到 radius
      let ndx = px - this._px[parent];
      let ndy = py - this._py[parent];
      const len = Math.sqrt(ndx * ndx + ndy * ndy);
      if (len > 1e-12) {
        ndx /= len;
        ndy /= len;
      } else {
        // 退化：沿上一方向
        ndx = dirX;
        ndy = dirY;
      }
      px = this._px[parent] + ndx * particle.radius;
      py = this._py[parent] + ndy * particle.radius;
      if (Math.abs(px) < threshold) px = 0;
      this._px[p] = px;
      this._py[p] = py;
      if (delay !== 0) {
        this._vx[p] = ((px - this._lastPx[p]) / delay) * particle.mobility;
        this._vy[p] = ((py - this._lastPy[p]) / delay) * particle.mobility;
      }
      this._fx[p] = 0;
      this._fy[p] = 0;
      this._lastGx[p] = gx;
      this._lastGy[p] = gy;
    }
  }

  /** 某个目标参数当前输出值（测试用；冷路径） */
  getOutputValue(parameterId) {
    const idx = this._find(parameterId);
    if (idx < 0 || idx >= this.parameterCount) return undefined;
    return this.values[idx];
  }
}

/**
 * 两方向向量的有符号夹角（弧度），对齐官方 CubismMath.directionToRadian。
 * 注意入参是分量的形式（热路径不构造 Vector2 对象）。
 */
export function directionToRadian(fromX, fromY, toX, toY) {
  const q1 = Math.atan2(toY, toX);
  const q2 = Math.atan2(fromY, fromX);
  let ret = q1 - q2;
  const tau = Math.PI * 2;
  while (ret < -Math.PI) ret += tau;
  while (ret > Math.PI) ret -= tau;
  return ret;
}

/**
 * 参数值 → 归一化值（对齐官方 normalizeParameterValue）。
 * 注意官方用「参数范围中点」而不是 parameterDefault 作为基准，这里照做。
 */
export function normalizeParameterValue(value, parameterMinimum, parameterMaximum, normalizedMinimum, normalizedMaximum, normalizedDefault, isInverted) {
  let v = PHYS_num(value, 0);
  const maxValue = parameterMaximum > parameterMinimum ? parameterMaximum : parameterMinimum;
  if (v > maxValue) v = maxValue;
  const minValue = parameterMaximum > parameterMinimum ? parameterMinimum : parameterMaximum;
  if (v < minValue) v = minValue;
  const minNorm = normalizedMinimum < normalizedMaximum ? normalizedMinimum : normalizedMaximum;
  const maxNorm = normalizedMinimum < normalizedMaximum ? normalizedMaximum : normalizedMinimum;
  const middleNorm = normalizedDefault;
  const middleValue = minValue + (maxValue - minValue) / 2;
  const paramValue = v - middleValue;
  let result = middleNorm;
  if (paramValue > 0) {
    const nLength = maxNorm - middleNorm;
    const pLength = maxValue - middleValue;
    if (pLength !== 0) result = paramValue * (nLength / pLength) + middleNorm;
  } else if (paramValue < 0) {
    const nLength = minNorm - middleNorm;
    const pLength = minValue - middleValue;
    if (pLength !== 0) result = paramValue * (nLength / pLength) + middleNorm;
  }
  return isInverted ? result : result * -1;
}
