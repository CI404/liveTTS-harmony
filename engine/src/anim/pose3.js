/**
 * pose3.json —— 部件（Part）互斥切换（自研实现）。
 *
 * 用途：模型为了省图集，会把「同一部位的不同姿态」做成多个 Part（典型例子：
 * Hiyori 的 `PartArmA` / `PartArmB` 两种手臂姿势、不同校服版本等）。pose3.json 声明
 * 「这些 Part 是互斥的」：同一组里同一时刻只有一个可见，其余透明度必须压到 0，
 * 否则会出现两条手臂/两套衣服叠在一起。
 *
 * 语义参照（**只读官方源码作行为对照，不复制其代码**）：
 *   `CubismSdkForWeb-5-r.5/Framework/src/effect/cubismpose.ts`
 *   （doFade 的 0.15 背景阈值 / 0.5 折线 / Link 联动 / reset 选第一个）
 *
 * ── 支持两种 Groups 结构 ────────────────────────────────────────────────
 *   A. 官方发布格式（数组的数组）：
 *      `"Groups": [ [ {"Id":"PartArmA","Link":[]}, {"Id":"PartArmB","Link":[]} ], … ]`
 *   B. 对象格式（部分工具/卡片导出）：
 *      `"Groups": [ { "Id":"Arm","Name":"手臂",
 *                     "Parts":[ {"Id":"PartArmA","Link":["Arm:PartArmB"]} ] } ]`
 *      `Link` 里的 `"组名:部件名"` 只取部件名部分（组名不参与互斥判定）。
 *
 * ── 互斥选谁 ────────────────────────────────────────────────────────────
 *   1) 若绑定到了模型参数，且某个 Part 有**同名参数**（Cubism 的约定：PartOpacity 曲线/参数
 *      与 Part 同名），取参数值 > 0.001 的第一个；
 *   2) 否则取当前透明度最大的那个（并列取组内第一个）。
 *   这样 motion 的 `PartOpacity` 曲线就能驱动姿势切换，没曲线时也不会乱跳。
 *
 * ── 性能纪律 ────────────────────────────────────────────────────────────
 *   解析/绑定只在 load；`apply()` 热路径只读写传入的 parts.opacities typed array，
 *   不 new 数组/对象、不 slice/map/filter。
 */

const EPSILON = 0.001;
const POSE_DEFAULT_FADE_SECONDS = 0.5;
const PHI = 0.5;
const BACK_OPACITY_THRESHOLD = 0.15;

function POSE_finiteNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** `"Group:Part"` → `"Part"`；没有冒号就原样返回（官方 Link 存的就是 Part id） */
function linkPartId(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  const i = s.lastIndexOf(':');
  return i >= 0 ? s.slice(i + 1).trim() : s;
}

/** 把两种 Groups 结构摊平成「部件表 + 组区间」 */
function readGroups(rawGroups, warn) {
  const parts = [];
  const groups = [];
  if (!Array.isArray(rawGroups)) {
    if (rawGroups !== undefined) warn('Groups 不是数组，pose 不生效');
    return { parts, groups };
  }
  for (let g = 0; g < rawGroups.length; g++) {
    const rawGroup = rawGroups[g];
    // A：数组即组
    let rawParts = null;
    if (Array.isArray(rawGroup)) {
      rawParts = rawGroup;
    } else if (rawGroup && typeof rawGroup === 'object') {
      // B：对象形态（Parts / Parts 缺失时把自身当单部件组）
      if (Array.isArray(rawGroup.Parts)) rawParts = rawGroup.Parts;
      else if (Array.isArray(rawGroup.Link)) rawParts = [rawGroup];
      else rawParts = [];
    }
    if (!rawParts) {
      warn(`Groups[${g}] 不是数组也不是对象，已跳过`);
      continue;
    }
    const first = parts.length;
    for (let p = 0; p < rawParts.length; p++) {
      const rawPart = rawParts[p];
      const id = rawPart && typeof rawPart === 'object' && typeof rawPart.Id === 'string' ? rawPart.Id : '';
      if (!id) {
        warn(`Groups[${g}][${p}] 缺少 Id，已跳过`);
        continue;
      }
      const links = [];
      if (rawPart && Array.isArray(rawPart.Link)) {
        for (const rawLink of rawPart.Link) {
          const linked = linkPartId(rawLink);
          if (linked) links.push(linked);
        }
      }
      parts.push({ id, linkIds: links, groupIndex: g });
    }
    const count = parts.length - first;
    if (count > 0) groups.push({ first, count });
  }
  return { parts, groups };
}

/**
 * 解析后的 pose 数据。
 */
export class Pose3 {
  constructor() {
    this.version = 3;
    this.fadeInTime = POSE_DEFAULT_FADE_SECONDS;
    this.groups = [];             // [{first, count}]
    this.parts = [];              // [{id, linkIds, groupIndex}]
    this.warnings = [];
    this.source = '';
    // 绑定状态（bind 时分配；热路径只读）
    this._partIdx = null;         // Int32Array：pose 部件 → model.parts 下标（-1 缺失）
    this._paramIdx = null;        // Int32Array：pose 部件 → 同名参数下标（-1 没有同名参数）
    this._linkIdx = null;         // Int32Array[]：每个部件的联动部件下标（-1 已剔除）
    this._parameterValues = null; // 参数值数组引用（选谁可见用）
    this._boundParts = 0;
    this._missingParts = 0;
  }

  /**
   * 绑定到模型的部件/参数表。**只在 load 时调用。**
   * @param {{partIds:any[], partIndexById?:Map<string,number>, parameterIds:any[],
   *          parameterIndexById?:Map<string,number>, parameterValues?:Float32Array|Float64Array}} binding
   */
  bind(binding) {
    const partIds = binding && binding.partIds ? binding.partIds : [];
    const parameterIds = binding && binding.parameterIds ? binding.parameterIds : [];
    const findPart = (id) => {
      if (binding.partIndexById && typeof binding.partIndexById.get === 'function') {
        const i = binding.partIndexById.get(id);
        return i === undefined ? -1 : i;
      }
      for (let i = 0; i < partIds.length; i++) if (partIds[i] === id) return i;
      return -1;
    };
    const findParam = (id) => {
      if (binding.parameterIndexById && typeof binding.parameterIndexById.get === 'function') {
        const i = binding.parameterIndexById.get(id);
        return i === undefined ? -1 : i;
      }
      for (let i = 0; i < parameterIds.length; i++) if (parameterIds[i] === id) return i;
      return -1;
    };
    const n = this.parts.length;
    this._partIdx = new Int32Array(n).fill(-1);
    this._paramIdx = new Int32Array(n).fill(-1);
    this._linkIdx = new Array(n);
    this._parameterValues = binding && binding.parameterValues ? binding.parameterValues : null;
    this._boundParts = 0;
    this._missingParts = 0;
    for (let i = 0; i < n; i++) {
      const part = this.parts[i];
      const pi = findPart(part.id);
      this._partIdx[i] = pi;
      if (pi < 0) this._missingParts++;
      else this._boundParts++;
      this._paramIdx[i] = findParam(part.id);
      const links = part.linkIds;
      if (links.length === 0) { this._linkIdx[i] = null; continue; }
      const resolved = new Int32Array(links.length).fill(-1);
      for (let k = 0; k < links.length; k++) resolved[k] = findPart(links[k]);
      this._linkIdx[i] = resolved;
    }
    return { bound: this._boundParts, missing: this._missingParts };
  }

  /** 绑定结果（测试/stats；冷路径） */
  get bindings() {
    return {
      groups: this.groups.length,
      parts: this.parts.length,
      bound: this._boundParts,
      missing: this._missingParts,
      fadeInTime: this.fadeInTime,
    };
  }

  /** 组内可见部件的下标（-1 = 没有可用的部件下标） */
  _visibleIndexOf(groupIndex) {
    const group = this.groups[groupIndex];
    const partIdx = this._partIdx;
    const paramIdx = this._paramIdx;
    const values = this._parameterValues;
    let visible = -1;
    // ① 参数值优先（motion 的 PartOpacity 曲线约定）
    if (values) {
      for (let i = group.first; i < group.first + group.count; i++) {
        const pi = paramIdx[i];
        if (pi >= 0 && pi < values.length && values[pi] > EPSILON) { visible = i; break; }
      }
    }
    if (visible >= 0) return visible;
    // ② 当前透明度最大者
    const opacities = this._opacities;
    let best = -Infinity;
    for (let i = group.first; i < group.first + group.count; i++) {
      const pi = partIdx[i];
      const op = pi >= 0 && opacities ? opacities[pi] : 0;
      if (op > best + 1e-9) { best = op; visible = i; }
    }
    return visible;
  }

  /**
   * 官方 reset 语义：每组第一个部件可见（=1），其余 =0；有同名参数的也把参数写成 1/0。
   * @param {Float32Array|Float64Array} partOpacities 模型 parts.opacities
   * @returns {number} 改动的条目数
   */
  reset(partOpacities) {
    this._opacities = partOpacities || null;
    let changed = 0;
    for (let g = 0; g < this.groups.length; g++) {
      const group = this.groups[g];
      for (let i = group.first; i < group.first + group.count; i++) {
        const pi = this._partIdx ? this._partIdx[i] : -1;
        const value = i === group.first ? 1 : 0;
        if (pi >= 0 && partOpacities && partOpacities[pi] !== value) {
          partOpacities[pi] = value;
          changed++;
        }
        const qi = this._paramIdx ? this._paramIdx[i] : -1;
        if (qi >= 0 && this._parameterValues && this._parameterValues[qi] !== value) {
          this._parameterValues[qi] = value;
          changed++;
        }
      }
    }
    return changed;
  }

  /**
   * 互斥组应用（adapter 每帧在 Core update 之前调用）。
   *
   * @param {Float32Array|Float64Array} partOpacities 模型 `parts.opacities`（原地改）
   * @param {number} [deltaTimeSeconds=0] 0 = 硬切（未选中一律置 0）；>0 = 按 FadeInTime 淡出
   * @returns {number} 本帧改动的条目数（adapter 用它决定是否脏帧）
   */
  apply(partOpacities, deltaTimeSeconds = 0) {
    if (!partOpacities || !this._partIdx) return 0;
    this._opacities = partOpacities;
    const dt = POSE_finiteNumber(deltaTimeSeconds, 0);
    const fade = dt > 0 && this.fadeInTime > 0 ? dt / this.fadeInTime : 0;
    let changed = 0;

    for (let g = 0; g < this.groups.length; g++) {
      const group = this.groups[g];
      const visible = this._visibleIndexOf(g);
      if (visible < 0) continue;
      const visibleIndex = this._partIdx[visible];
      if (visibleIndex < 0) continue;
      let newOpacity;
      if (fade > 0) {
        newOpacity = partOpacities[visibleIndex] + fade;
        if (newOpacity > 1) newOpacity = 1;
      } else {
        newOpacity = 1;
      }
      if (partOpacities[visibleIndex] !== newOpacity) {
        partOpacities[visibleIndex] = newOpacity;
        changed++;
      }
      // 其它部件压到 a1（官方 doFade 的折线 + 背景占比限制）
      let a1 = 0;
      if (fade > 0) {
        if (newOpacity < PHI) a1 = (newOpacity * (PHI - 1)) / PHI + 1;
        else a1 = ((1 - newOpacity) * PHI) / (1 - PHI);
        const backOpacity = (1 - a1) * (1 - newOpacity);
        if (backOpacity > BACK_OPACITY_THRESHOLD && 1 - newOpacity > 1e-9) {
          a1 = 1 - BACK_OPACITY_THRESHOLD / (1 - newOpacity);
        }
      }
      for (let i = group.first; i < group.first + group.count; i++) {
        if (i === visible) continue;
        const pi = this._partIdx[i];
        if (pi < 0) continue;
        const current = partOpacities[pi];
        const next = fade > 0 ? (current > a1 ? a1 : current) : 0;
        if (current !== next) {
          partOpacities[pi] = next;
          changed++;
        }
      }
    }

    // Link 联动：被联动部件的透明度跟主部件走（官方 copyPartOpacities）
    for (let i = 0; i < this.parts.length; i++) {
      const links = this._linkIdx[i];
      if (!links) continue;
      const pi = this._partIdx[i];
      if (pi < 0) continue;
      const opacity = partOpacities[pi];
      for (let k = 0; k < links.length; k++) {
        const li = links[k];
        if (li < 0) continue;
        if (partOpacities[li] !== opacity) {
          partOpacities[li] = opacity;
          changed++;
        }
      }
    }
    return changed;
  }
}

/**
 * 解析 pose3.json（对象或 JSON 字符串）。只在 load 时调用。
 * @param {object|string} input
 * @param {{source?:string}} [options]
 * @returns {Pose3}
 */
export function parsePose3(input, options = {}) {
  let json = input;
  if (typeof json === 'string') {
    try {
      json = JSON.parse(json);
    } catch (err) {
      throw new Error(`pose3.json 不是合法 JSON：${err && err.message ? err.message : err}`);
    }
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new Error('pose3.json 的根必须是对象');
  }
  const pose = new Pose3();
  pose.version = POSE_finiteNumber(json.Version, 3);
  pose.source = typeof options.source === 'string' ? options.source : '';
  const warn = (msg) => { if (pose.warnings.length < 50) pose.warnings.push(msg); };
  const fade = json.FadeInTime;
  if (fade !== undefined && fade !== null) {
    const value = POSE_finiteNumber(fade, POSE_DEFAULT_FADE_SECONDS);
    pose.fadeInTime = value < 0 ? POSE_DEFAULT_FADE_SECONDS : value;
  }
  const { parts, groups } = readGroups(json.Groups, warn);
  pose.parts = parts;
  pose.groups = groups;
  if (parts.length === 0) warn('pose3.json 里没有任何部件，pose 不生效');
  return pose;
}

/** 结构快照（测试/stats；冷路径） */
export function describePose3(pose) {
  if (!pose || typeof pose !== 'object') return null;
  return {
    fadeInTime: pose.fadeInTime,
    groupCount: pose.groups.length,
    partCount: pose.parts.length,
    groups: pose.groups.map((g) => ({
      count: g.count,
      parts: pose.parts.slice(g.first, g.first + g.count).map((p) => ({ id: p.id, links: p.linkIds.slice() })),
    })),
    warnings: pose.warnings.slice(),
  };
}
