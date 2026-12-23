/**
 * 参数总线：引擎的**唯一真源**。
 *
 * 为什么要有它：口型/眨眼/视线在不同渲染后端里是不同机制
 * （切图 / 骨骼旋转 / morph target），如果每个后端各自去读音频包络，
 * 就会出现「换后端行为不一致」。所以输入端只有一条标准化参数流。
 */

export const PARAM_SCHEMA = {
  mouthOpen: { def: 0, min: 0, max: 1 },
  eyeBlink: { def: 1, min: 0, max: 1 },
  lookX: { def: 0, min: -1, max: 1 },
  lookY: { def: 0, min: -1, max: 1 },
  mood: { def: 'neutral', min: null, max: null },
  time: { def: 0, min: 0, max: Number.MAX_SAFE_INTEGER },
  speaking: { def: false, min: null, max: null },
};

function clamp(v, lo, hi) {
  if (typeof v !== 'number' || Number.isNaN(v)) return 0;
  if (lo !== null && v < lo) return lo;
  if (hi !== null && v > hi) return hi;
  return v;
}

export class ParameterBus {
  constructor(schema = PARAM_SCHEMA) {
    this.schema = schema;
    this.values = Object.create(null);
    this._handlers = Object.create(null);
    /** 快照复用缓冲：每帧冻结同一个对象，避免每帧 new 造成 GC 抖动 */
    this._snapshot = Object.create(null);
    /**
     * 参数名列表（构造时算一次）。
     * `snapshot()` 每帧都被 Engine 调用，之前用 `Object.keys(this.values)` 会**每帧分配一个数组**；
     * 参数表在构造后是固定的，所以这里缓存名字数组，热路径只做下标读、零分配。
     */
    this._keys = [];
    for (const k of Object.keys(schema)) {
      this.values[k] = schema[k].def;
      this._snapshot[k] = schema[k].def;
      this._keys.push(k);
    }
  }

  /** 设置参数（自动 clamp）。未知参数名忽略并计数，便于发现拼写错误。 */
  set(name, value) {
    // PARAM_SCHEMA 是普通对象；直接 this.schema[name] 会让 'constructor' / '__proto__' /
    // 'toString' 等原型键冒充已知参数（返回值非 false、污染 values、unknownCount 不涨）。
    const s = Object.prototype.hasOwnProperty.call(this.schema, name) ? this.schema[name] : undefined;
    if (!s) {
      this._unknown = (this._unknown || 0) + 1;
      this.lastUnknown = name;
      return false;
    }
    const v = (typeof s.def === 'string' || typeof s.def === 'boolean')
      ? value
      : clamp(value, s.min, s.max);
    if (this.values[name] === v) return true;
    this.values[name] = v;
    const hs = this._handlers[name];
    if (hs) for (const cb of hs) { try { cb(v, name); } catch (_) { /* 订阅者异常不影响总线 */ } }
    return true;
  }

  get(name) { return this.values[name]; }

  /** 批量设置：{ mouthOpen: 0.4, mood: 'happy' } */
  setMany(obj) { for (const k of Object.keys(obj)) this.set(k, obj[k]); }

  on(name, cb) {
    (this._handlers[name] || (this._handlers[name] = new Set())).add(cb);
    return () => this.off(name, cb);
  }

  off(name, cb) { const hs = this._handlers[name]; if (hs) hs.delete(cb); }

  /**
   * 返回当前参数快照。
   * 注意：返回的是**复用对象**，调用方只读，不要缓存引用跨帧使用以外的场景。
   * 热路径（每帧）：按构造时缓存的参数名顺序原地写入，**不分配任何新对象/数组**。
   */
  snapshot() {
    const snap = this._snapshot;
    const values = this.values;
    const keys = this._keys;
    for (let i = 0; i < keys.length; i++) snap[keys[i]] = values[keys[i]];
    return snap;
  }

  get unknownCount() { return this._unknown || 0; }

  reset() {
    for (let i = 0; i < this._keys.length; i++) this.set(this._keys[i], this.schema[this._keys[i]].def);
  }
}
