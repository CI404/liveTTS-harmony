/**
 * VMD 时间轴播放器 —— 把 `src/anim/vmd.js` 解析出的关键帧**每帧**写进 PMX 适配器。
 *
 * 职责边界：
 *   - 这个文件只管「时间 → 采样 → 写姿势/表情」；不解析文件（`vmd.js`）、不渲染、不改渲染器；
 *   - 与适配器只通过公开 API 交互：`setBone` / `setBonePose`（可选热路径）/ `applyMorph` /
 *     `resetBones` / `clearMorphs`，外加 `skeleton.byName/byNorm`、`morphState.byName/byNorm`
 *     做**骨名映射**。不 import `pmx.js`（避免循环依赖），适配器实例由调用方传入。
 *
 * ── 骨名映射（**这是真实 VMD 能不能用的关键**）────────────────────────────────
 *  VMD 的骨名是 Shift-JIS，PMX 的骨名是 UTF-16；两者都按「MMD 标准骨骼名」写才有可能同名。
 *  策略（从严到宽，**默认不做模糊匹配**，避免把「腕」错配到「左腕」）：
 *    1. `boneAlias` 显式映射（VMD 名 → PMX 名 / 骨骼索引），命中即用；
 *    2. PMX 精确名（含通用名 nameEn）；
 *    3. 归一化名（忽略大小写/空白/下划线/连字符，与 pmx.js 的 normName 同口径）；
 *    4. 只有 `fuzzy:true` 时才退到适配器的 `findBone`（含子串匹配）。
 *  未匹配的骨名**不影响其它骨骼**：不写它，模型那根骨骼保持绑定姿势；计数进 `mappingStats`，
 *  并在 load 时**只告警一次**（`warn:false` 可关）。
 *
 * ── 时间轴 ──────────────────────────────────────────────────────────────────
 *  秒 ↔ 帧：`frame = seconds * 30`（VMD 固定 30fps）。`play({loop, speed})` / `pause()` /
 *  `stop()`（停止 + 复位姿势/morph）/ `seek(sec)` / `update(dt)` / `getState()`。
 *  越界策略：首帧前 = 首帧、末帧后 = 末帧（`vmd.js` 的采样口径）；循环由播放器按 `loop` 处理。
 *
 * ── 零分配（热路径）──────────────────────────────────────────────────────────
 *  `update()` 里不 new 数组/对象、不 slice/闭包：四元数/位移写进构造时分配的 scratch，
 *  姿势对象只建一次复用；每个已映射骨骼调一次 `setBone`（或 `setBonePose` 直写）。
 */

import {
  VMD_FPS,
  VMD_INTERP_KEY_BYTES,
  sampleBoneTrack,
  sampleMorphTrack,
  parseVmd,
  VmdError,
} from './vmd.js';

/** 名字归一化：与 `src/adapters/pmx.js` 的 normName 同口径（忽略大小写/空白/下划线/连字符） */
function normName(value) {
  return typeof value === 'string' ? value.toLowerCase().replace(/[\s_\-.]+/g, '') : '';
}

/** 单调时钟（node/浏览器都有 performance.now；没有就退回 Date.now） */
const nowMs = (() => {
  const perf = typeof performance !== 'undefined' && performance && typeof performance.now === 'function'
    ? performance
    : null;
  return perf ? () => perf.now() : () => Date.now();
})();

/** 判断「已解析的 VMD」而不是原始字节：有 bones/morphs 结构 */
function isParsedVmd(value) {
  return !!(value && typeof value === 'object' && value.bones && value.morphs && value.version);
}

function isPlainObject(value) {
  return !!(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * VMD 播放器。
 *
 * 用法：
 * ```js
 * const player = new VmdPlayer(pmxAdapter, { boneAlias: { 上半身: '上半身2' } });
 * player.load(vmdBytes);              // 字节或 parseVmd() 的结果都行
 * player.play({ loop: true, speed: 1 });
 * // 渲染循环里：
 * player.update(dtSeconds);
 * adapter.update(dtMs, {});           // 播放器只写姿势，蒙皮重算仍由适配器 update 负责
 * ```
 */
export class VmdPlayer {
  /**
   * @param {object} adapter PmxAdapter（或任何提供同款 API 的适配器替身）
   * @param {{
   *   boneAlias?: object|Map,      // VMD 骨名 → PMX 骨名 / 骨骼索引
   *   morphAlias?: object|Map,     // VMD 表情名 → PMX 表情名 / 表情索引
   *   fuzzy?: boolean,             // 严格匹配失败后是否退到 adapter.findBone（默认 false）
   *   reset?: boolean,             // load 时是否复位骨骼/morph（默认 true）
   *   warn?: boolean,              // 未匹配骨名是否 console.warn 一次（默认 true）
   *   logger?: object,             // 自定义 logger（默认 console）
   *   fastPath?: boolean,          // true 且适配器有 setBonePose 时直写 typed array（默认 false）
   *   morphEpsilon?: number,       // morph 权重变化小于它就跳过 applyMorph（默认 1e-6）
   * }} [options]
   */
  constructor(adapter, options = {}) {
    if (!adapter || typeof adapter.setBone !== 'function' || typeof adapter.applyMorph !== 'function') {
      throw new VmdError('VmdPlayer 需要一个带 setBone()/applyMorph() 的适配器实例（通常是 PmxAdapter）');
    }
    this.adapter = adapter;
    this.options = options || {};
    this.fuzzy = this.options.fuzzy === true;
    this.fastPath = this.options.fastPath === true;
    this.morphEpsilon = Number.isFinite(this.options.morphEpsilon) ? this.options.morphEpsilon : 1e-6;
    this.boneAlias = this.options.boneAlias || null;
    this.morphAlias = this.options.morphAlias || null;
    this.logger = this.options.logger || (typeof console !== 'undefined' ? console : null);

    /** @type {object|null} parseVmd 结果 */
    this.vmd = null;
    /** 播放状态 */
    this.playing = false;
    this.loop = false;
    this.speed = 1;
    this.time = 0; // 秒
    this.duration = 0; // 秒（load 时按 maxFrame/30 算）
    this.maxFrame = 0;
    /** 骨名映射：VMD 轨道号 → PMX 骨骼索引（-1 = 未匹配） */
    this.boneMap = new Int32Array(0);
    /** 表情映射：VMD 轨道号 → PMX morph 索引（-1 = 未匹配） */
    this.morphMap = new Int32Array(0);
    /** 只含已映射轨道的紧凑列表（热路径遍历用，避免每帧判断 -1） */
    this._mappedBoneTracks = new Int32Array(0);
    this._mappedMorphTracks = new Int32Array(0);

    // scratch：构造时分配，热路径只写不建
    this._rotation = new Float32Array(4);
    this._translation = new Float32Array(3);
    this._pose = { rotation: this._rotation, translation: this._translation };
    this._lastMorph = new Float32Array(0);

    this.mappingStats = null;
    this.boneStats = null;
    this.morphStats = null;
    this.warnings = [];
    this._warned = false;
    this.stats = {
      updates: 0,
      seekCount: 0,
      applyMs: 0,
      applyMsTotal: 0,
      applyMsAvg: 0,
      bonesApplied: 0,
      morphsApplied: 0,
      lastFrame: 0,
    };
  }

  // ───────────────────────────── 加载 / 映射 ─────────────────────────────

  /**
   * 装载解析后的 VMD（或原始字节）。会重建骨名映射；默认先把模型复位到绑定姿势。
   *
   * @param {object|ArrayBuffer|Uint8Array} vmd 解析结果或 VMD 字节
   * @param {object} [options] 同构造参数（可覆盖 boneAlias/morphAlias/fuzzy/reset/warn/fastPath）
   * @returns {VmdPlayer}
   */
  load(vmd, options = {}) {
    const opts = isPlainObject(options) ? options : {};
    if (opts.boneAlias !== undefined) this.boneAlias = opts.boneAlias;
    if (opts.morphAlias !== undefined) this.morphAlias = opts.morphAlias;
    if (opts.fuzzy !== undefined) this.fuzzy = opts.fuzzy === true;
    if (opts.fastPath !== undefined) this.fastPath = opts.fastPath === true;
    if (Number.isFinite(opts.morphEpsilon)) this.morphEpsilon = opts.morphEpsilon;
    if (opts.warn === false) this.options.warn = false;

    const parsed = isParsedVmd(vmd) ? vmd : parseVmd(vmd, opts.parse || {});
    const adapter = this.adapter;
    if (!adapter.skeleton || !adapter.skeleton.count) {
      throw new VmdError('VmdPlayer.load: 适配器还没有可用的骨骼（先 await adapter.load(PMX)）');
    }

    this.vmd = parsed;
    this.duration = parsed.duration;
    this.maxFrame = parsed.maxFrame;
    this.time = 0;
    this.playing = false;
    this.warnings = [];
    this._warned = false;

    this._buildBoneMapping(parsed);
    this._buildMorphMapping(parsed);

    const morphCount = adapter.morphState && adapter.morphState.count ? adapter.morphState.count : 0;
    this._lastMorph = new Float32Array(morphCount).fill(NaN);

    if (opts.reset !== false) this.reset();
    this._warnOnce();
    return this;
  }

  /** 重建骨名映射 + 统计（不碰姿势状态；`setBoneAlias` 后可单独调用） */
  _buildBoneMapping(vmd) {
    const adapter = this.adapter;
    const bones = vmd.bones;
    const map = new Int32Array(bones.count).fill(-1);
    const mapped = [];
    let aliasUsed = 0;
    let fuzzyUsed = 0;
    let matched = 0;
    let matchedFrames = 0;
    const unmatchedNames = [];
    for (let t = 0; t < bones.count; t++) {
      const name = bones.names[t];
      let index = -1;
      const alias = this._aliasFor(this.boneAlias, name);
      if (alias !== undefined) {
        index = this._boneIndexOf(alias, true);
        if (index >= 0) aliasUsed++;
      }
      if (index < 0) index = this._boneIndexOf(name, false);
      if (index < 0 && this.fuzzy && typeof adapter.findBone === 'function') {
        const bone = adapter.findBone(name);
        if (bone) {
          index = bone.index;
          fuzzyUsed++;
        }
      }
      if (index >= 0) {
        map[t] = index;
        mapped.push(t);
        matched++;
        matchedFrames += bones.counts[t];
      } else if (unmatchedNames.length < 32) {
        unmatchedNames.push(name);
      }
    }
    this.boneMap = map;
    this._mappedBoneTracks = Int32Array.from(mapped);
    const total = bones.count;
    const totalFrames = bones.keyCount;
    this.boneStats = {
      tracks: total,
      matched,
      unmatched: total - matched,
      matchRate: total > 0 ? matched / total : 0,
      frames: totalFrames,
      matchedFrames,
      frameMatchRate: totalFrames > 0 ? matchedFrames / totalFrames : 0,
      aliasUsed,
      fuzzyUsed,
      unmatchedNames,
    };
    this.mappingStats = { ...this.boneStats };
  }

  /** 重建表情映射 + 统计 */
  _buildMorphMapping(vmd) {
    const adapter = this.adapter;
    const morphs = vmd.morphs;
    const map = new Int32Array(morphs.count).fill(-1);
    const mapped = [];
    const unmatchedNames = [];
    let matched = 0;
    let aliasUsed = 0;
    for (let t = 0; t < morphs.count; t++) {
      const name = morphs.names[t];
      let index = -1;
      const alias = this._aliasFor(this.morphAlias, name);
      if (alias !== undefined) {
        index = this._morphIndexOf(alias, true);
        if (index >= 0) aliasUsed++;
      }
      if (index < 0) index = this._morphIndexOf(name, false);
      if (index >= 0) {
        map[t] = index;
        mapped.push(t);
        matched++;
      } else if (unmatchedNames.length < 32) {
        unmatchedNames.push(name);
      }
    }
    this.morphMap = map;
    this._mappedMorphTracks = Int32Array.from(mapped);
    const total = morphs.count;
    this.morphStats = {
      tracks: total,
      matched,
      unmatched: total - matched,
      matchRate: total > 0 ? matched / total : 0,
      aliasUsed,
      unmatchedNames,
    };
    this.mappingStats = {
      ...this.mappingStats,
      morphTracks: total,
      morphMatched: matched,
      morphUnmatched: total - matched,
      morphMatchRate: total > 0 ? matched / total : 0,
      unmatchedMorphNames: unmatchedNames,
    };
  }

  _aliasFor(aliasTable, name) {
    if (!aliasTable) return undefined;
    if (aliasTable instanceof Map) return aliasTable.get(name);
    if (isPlainObject(aliasTable)) {
      const value = aliasTable[name];
      return value === undefined ? undefined : value;
    }
    return undefined;
  }

  /** VMD 骨名 → PMX 骨骼索引（严格：精确名 → 归一化名）；allowIndex 时接受数字 */
  _boneIndexOf(key, allowIndex) {
    const sk = this.adapter.skeleton;
    if (!sk) return -1;
    if (allowIndex && Number.isInteger(key)) return key >= 0 && key < sk.count ? key : -1;
    if (typeof key !== 'string' || !key) return -1;
    const exact = sk.byName.get(key);
    if (exact !== undefined) return exact;
    const norm = normName(key);
    if (!norm) return -1;
    const hit = sk.byNorm.get(norm);
    return hit === undefined ? -1 : hit;
  }

  /** VMD 表情名 → PMX morph 索引（严格：精确名 → 归一化名） */
  _morphIndexOf(key, allowIndex) {
    const st = this.adapter.morphState;
    if (!st) return -1;
    if (allowIndex && Number.isInteger(key)) return key >= 0 && key < st.count ? key : -1;
    if (typeof key !== 'string' || !key) return -1;
    const exact = st.byName.get(key);
    if (exact !== undefined) return exact;
    const norm = normName(key);
    if (!norm) return -1;
    const hit = st.byNorm.get(norm);
    return hit === undefined ? -1 : hit;
  }

  /** 未匹配骨名的一次性告警（每个 load 只响一次；`warn:false` 可关） */
  _warnOnce() {
    if (this._warned) return;
    this._warned = true;
    const stats = this.boneStats;
    if (!stats || stats.unmatched <= 0) return;
    if (this.options.warn === false) return;
    const sample = stats.unmatchedNames.slice(0, 8).join('、');
    const message = `[vmd-player] 骨骼名映射：匹配 ${stats.matched}/${stats.tracks} 轨道`
      + `（${(stats.matchRate * 100).toFixed(1)}%）；未匹配 ${stats.unmatched} 个（只告警一次）：${sample}`
      + (this.morphStats && this.morphStats.unmatched > 0
        ? `；表情未匹配 ${this.morphStats.unmatched}/${this.morphStats.tracks}` : '');
    this.warnings.push(message);
    const logger = this.logger;
    if (logger && typeof logger.warn === 'function') logger.warn(message);
  }

  // ───────────────────────────── 时间轴 ─────────────────────────────

  /**
   * 开始播放。
   * @param {{loop?:boolean, speed?:number}} [options]
   * @returns {VmdPlayer}
   */
  play(options = {}) {
    if (!this.vmd) throw new VmdError('VmdPlayer.play: 先 load(vmd)');
    const opts = isPlainObject(options) ? options : {};
    if (opts.loop !== undefined) this.loop = opts.loop !== false;
    if (Number.isFinite(opts.speed)) this.speed = opts.speed;
    if (!this.loop && this.time >= this.duration) this.time = 0;
    this.playing = true;
    this._applyAtTime();
    return this;
  }

  /** 暂停（保持当前姿势） */
  pause() {
    this.playing = false;
    return this;
  }

  /** 停止并**复位**：骨骼回绑定姿势、morph 清零、时间回 0 */
  stop() {
    this.playing = false;
    this.time = 0;
    this.reset();
    return this;
  }

  /** 复位骨骼 + morph（播放器自己的状态也清空，避免下一次采样误判「权重没变」） */
  reset() {
    const adapter = this.adapter;
    if (typeof adapter.resetBones === 'function') adapter.resetBones();
    if (typeof adapter.clearMorphs === 'function') adapter.clearMorphs();
    if (this._lastMorph.length) this._lastMorph.fill(NaN);
    return this;
  }

  /**
   * 跳到 `seconds`（秒）。`loop` 时取模，否则夹到 [0, duration]；**立即应用**该时刻的姿势。
   * @returns {VmdPlayer}
   */
  seek(seconds) {
    if (!this.vmd) return this;
    this.time = this._wrapTime(Number.isFinite(seconds) ? seconds : 0);
    this.stats.seekCount++;
    this._applyAtTime();
    return this;
  }

  /** 按帧号 seek（方便对照 MMD 的帧数；30fps） */
  seekFrame(frame) {
    return this.seek((Number.isFinite(frame) ? frame : 0) / VMD_FPS);
  }

  _wrapTime(seconds) {
    const duration = Number.isFinite(this.duration) ? this.duration : 0;
    if (!(duration > 0)) return 0;
    // dt×speed 溢出成 ±Infinity 时，`Infinity % duration` 是 NaN —— 旧实现把这个 NaN
    // 写回 this.time，之后每帧 `NaN += dt` 仍是 NaN，播放器永久卡死在首帧。
    // 循环模式下溢出回绕到 0；非循环留给 update() 的 `>= duration` 分支夹到末帧。
    if (!Number.isFinite(seconds)) {
      if (seconds === Infinity) return this.loop ? 0 : duration;
      return 0;
    }
    if (this.loop) {
      let t = seconds % duration;
      if (t < 0) t += duration;
      return t;
    }
    if (seconds < 0) return 0;
    if (seconds > duration) return duration;
    return seconds;
  }

  /**
   * 推进时间并驱动模型。**热路径零分配**。
   *
   * @param {number} dtSeconds 帧间隔（秒）
   * @returns {boolean} 是否写入了姿势（未播放/未加载返回 false）
   */
  update(dtSeconds) {
    if (!this.vmd || !this.playing) return false;
    const dt = Number.isFinite(dtSeconds) ? dtSeconds : 0;
    this.time += dt * this.speed;
    if (this.loop) {
      this.time = this._wrapTime(this.time);
    } else if (Number.isNaN(this.time)) {
      // 上游直接改过 speed/时间导致 NaN：清零停住，不把 NaN 带进采样与统计
      this.time = 0;
      this.playing = false;
    } else if (this.time >= this.duration) {
      this.time = this.duration;
      this.playing = false;
    } else if (this.time < 0) {
      this.time = 0;
      this.playing = false;
    }
    this._applyAtTime();
    return true;
  }

  /** 把当前时间写进模型（seek/play/update 共用；零分配） */
  _applyAtTime() {
    const vmd = this.vmd;
    const adapter = this.adapter;
    if (!vmd || !adapter) return 0;
    const frame = this.time * VMD_FPS;
    const started = nowMs();
    const rotation = this._rotation;
    const translation = this._translation;
    const pose = this._pose;
    const useFast = this.fastPath && typeof adapter.setBonePose === 'function';
    const boneTracks = this._mappedBoneTracks;
    const boneMap = this.boneMap;
    let bonesApplied = 0;
    for (let i = 0; i < boneTracks.length; i++) {
      const track = boneTracks[i];
      if (!sampleBoneTrack(vmd, track, frame, rotation, translation)) continue;
      const boneIndex = boneMap[track];
      if (useFast) {
        if (adapter.setBonePose(boneIndex,
          rotation[0], rotation[1], rotation[2], rotation[3],
          translation[0], translation[1], translation[2])) bonesApplied++;
      } else if (adapter.setBone(boneIndex, pose)) {
        bonesApplied++;
      }
    }

    let morphsApplied = 0;
    const morphTracks = this._mappedMorphTracks;
    const morphMap = this.morphMap;
    const lastMorph = this._lastMorph;
    for (let i = 0; i < morphTracks.length; i++) {
      const track = morphTracks[i];
      const weight = sampleMorphTrack(vmd, track, frame);
      if (!Number.isFinite(weight)) continue;
      const morphIndex = morphMap[track];
      if (morphIndex < 0 || morphIndex >= lastMorph.length) continue;
      if (Math.abs(weight - lastMorph[morphIndex]) <= this.morphEpsilon) continue;
      if (adapter.applyMorph(morphIndex, weight)) morphsApplied++;
      lastMorph[morphIndex] = weight;
    }

    const elapsed = nowMs() - started;
    const stats = this.stats;
    stats.updates++;
    stats.applyMs = elapsed;
    stats.applyMsTotal += elapsed;
    stats.applyMsAvg = stats.applyMsTotal / stats.updates;
    stats.bonesApplied = bonesApplied;
    stats.morphsApplied = morphsApplied;
    stats.lastFrame = frame;
    return bonesApplied;
  }

  // ───────────────────────────── 查询 ─────────────────────────────

  /** 播放器状态快照（冷路径，会分配） */
  getState() {
    return {
      loaded: !!this.vmd,
      playing: this.playing,
      time: this.time,
      frame: this.time * VMD_FPS,
      duration: Number.isFinite(this.duration) ? this.duration : 0,
      maxFrame: Number.isFinite(this.maxFrame) ? this.maxFrame : 0,
      loop: this.loop,
      speed: this.speed,
      fastPath: this.fastPath,
      boneTracks: this.vmd ? this.vmd.bones.count : 0,
      boneMatched: this.boneStats ? this.boneStats.matched : 0,
      morphTracks: this.vmd ? this.vmd.morphs.count : 0,
      morphMatched: this.morphStats ? this.morphStats.matched : 0,
      mappingStats: this.mappingStats,
      stats: {
        updates: this.stats.updates,
        seekCount: this.stats.seekCount,
        applyMs: this.stats.applyMs,
        applyMsAvg: this.stats.applyMsAvg,
        bonesApplied: this.stats.bonesApplied,
        morphsApplied: this.stats.morphsApplied,
        lastFrame: this.stats.lastFrame,
      },
      warnings: this.warnings.slice(),
    };
  }

  /** 换骨名映射表并立即重建（不重置姿势） */
  setBoneAlias(aliasTable) {
    this.boneAlias = aliasTable || null;
    if (!this.vmd) return this;
    this._buildBoneMapping(this.vmd);
    this._warned = false;
    this._warnOnce();
    return this;
  }

  /** 换表情映射表并立即重建（不重置姿势） */
  setMorphAlias(aliasTable) {
    this.morphAlias = aliasTable || null;
    if (!this.vmd) return this;
    this._buildMorphMapping(this.vmd);
    return this;
  }

  /** 释放引用（不 reset；要复位先 stop()） */
  dispose() {
    this.playing = false;
    this.vmd = null;
    this.boneMap = new Int32Array(0);
    this.morphMap = new Int32Array(0);
    this._mappedBoneTracks = new Int32Array(0);
    this._mappedMorphTracks = new Int32Array(0);
    this._lastMorph = new Float32Array(0);
    this.mappingStats = null;
    this.boneStats = null;
    this.morphStats = null;
  }
}

/** 供测试/文档引用：默认采样时用的关键帧字节跨度（4 通道 × 4 控制点） */
export const VMD_PLAYER_INTERP_KEY_BYTES = VMD_INTERP_KEY_BYTES;

export default VmdPlayer;
