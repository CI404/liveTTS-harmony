/**
 * 引擎装配 + 帧循环 + 帧预算。
 *
 * 为什么帧预算要放在核心而不是各后端：这个引擎最终跑在手机上，
 * Live2D 时代我们吃过「主线程被吃掉、口型停摆」的亏（webview 跨进程调用被饿死）。
 * 预算逻辑统一放在这里，所有后端共享同一套保护。
 */
import { ParameterBus } from './parameter-bus.js';

const DEFAULT_BUDGET_MS = 16.7;
const DEFAULT_FRAME_MS = 16;

/** 单调时钟（node 与浏览器都有 performance.now；都没有时退回 Date.now） */
function clockNow() {
  return (typeof performance !== 'undefined' && performance && typeof performance.now === 'function')
    ? performance.now()
    : Date.now();
}

export class Engine {
  constructor({ adapter, bus = new ParameterBus(), budgetMs = DEFAULT_BUDGET_MS } = {}) {
    if (!adapter) throw new Error('Engine 需要 adapter');
    this.adapter = adapter;
    this.bus = bus;
    this.budgetMs = budgetMs;

    this.running = false;
    this.t = 0;          // 累计秒
    this.frames = 0;
    this.lastNow = 0;
    this.overBudget = 0; // 超预算帧数
    this._raf = null;
    this._blink = { next: 2.5, phase: -1 }; // 自动眨眼状态机
    this._stats = { fps: 0, avgMs: 0, costFps: 0, _acc: 0, _dtAcc: 0, _n: 0 };
  }

  async mount(canvas, { width, height, dpr = 1 } = {}) {
    this.canvas = canvas;
    await this.adapter.init({ canvas, width, height, dpr });
  }

  async loadAsset(bundle) {
    await this.adapter.load(bundle);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.lastNow = 0;
    const loop = (now) => {
      if (!this.running) return;
      this.tick(now);
      this._raf = (typeof requestAnimationFrame === 'function')
        ? requestAnimationFrame(loop)
        : setTimeout(() => loop(Date.now()), 16);
    };
    this._raf = (typeof requestAnimationFrame === 'function')
      ? requestAnimationFrame(loop)
      : setTimeout(() => loop(Date.now()), 16);
  }

  stop() {
    this.running = false;
    if (typeof cancelAnimationFrame === 'function' && typeof this._raf === 'number') {
      cancelAnimationFrame(this._raf);
    }
    this._raf = null;
  }

  /**
   * 推进一帧。**可手动调用**（无头测试就是这么跑的，不需要浏览器）。
   *
   * `nowMs` 是调用方的时间轴（rAF 时间戳 / 测试里的合成时钟），只用来算 dt；
   * 帧成本**必须**自己取单调时钟：手动 tick 时 nowMs 可能是 1000/2000 这种合成值，
   * 拿它当 performance.now 的起点会得到负成本（avgMs 负数、overBudget 失效）。
   *
   * @param {number} nowMs 单调时钟毫秒（非法/缺失时按上一帧 +16ms 兜底，绝不让 dt 变 NaN）
   */
  tick(nowMs) {
    const t0 = clockNow();
    // NaN/undefined 时间戳不能污染 t / 帧率：按「上一帧 + 16ms」兜底
    const stamp = Number.isFinite(nowMs) ? nowMs : this.lastNow + DEFAULT_FRAME_MS;
    let dt = this.lastNow === 0 ? DEFAULT_FRAME_MS : stamp - this.lastNow;
    this.lastNow = stamp;
    // 后台切回时 dt 可能是几秒，必须钳制，否则动画会瞬移
    if (dt < 0) dt = 0;
    if (dt > 100) dt = 100;

    this.t += dt / 1000;
    this.frames++;

    const bus = this.bus;
    bus.set('time', this.t);

    // 自动眨眼：随机 2.5~5.5 s 眨一次，单次 ~120 ms
    const b = this._blink;
    if (b.phase < 0) {
      b.next -= dt / 1000;
      if (b.next <= 0) { b.phase = 0; }
    } else {
      b.phase += dt;
      const half = 60;
      const v = b.phase < half ? 1 - b.phase / half : (b.phase - half) / half;
      bus.set('eyeBlink', Math.max(0, Math.min(1, v)));
      if (b.phase >= half * 2) {
        b.phase = -1;
        bus.set('eyeBlink', 1);
        b.next = 2.5 + Math.random() * 3;
      }
    }

    const params = bus.snapshot();
    this.adapter.update(dt, params);
    this.adapter.render();

    // 帧统计：必须区分「渲染耗时」和「刷新率」两件事。
    // 之前把 fps 算成 1000/单帧渲染耗时，那是"理论最大帧率"，不是实际 rAF 频率 ——
    // 无头环境没有 vsync 时尤其误导。现在：
    //   avgMs   = 单帧渲染耗时（我们的成本，入口到出口的单调时钟差）
    //   fps     = 真实帧率（按 dt 累计算，受 vsync/调度影响）
    //   costFps = 1000/avgMs（理论值，仅用于对比"还有多少余量"）
    const elapsed = clockNow() - t0;
    const cost = elapsed > 0 ? elapsed : 0;
    this._stats._acc += cost;
    this._stats._dtAcc += dt;
    this._stats._n++;
    if (this._stats._n >= 30) {
      this._stats.avgMs = this._stats._acc / this._stats._n;
      const avgDt = this._stats._dtAcc / this._stats._n;
      this._stats.fps = avgDt > 0 ? 1000 / avgDt : 0;
      this._stats.costFps = this._stats.avgMs > 0 ? 1000 / this._stats.avgMs : 0;
      this._stats._acc = 0; this._stats._dtAcc = 0; this._stats._n = 0;
    }
    if (cost > this.budgetMs) this.overBudget++;
    return dt;
  }

  get stats() {
    return {
      frames: this.frames,
      fps: this._stats.fps,          // 真实帧率
      avgMs: this._stats.avgMs,      // 单帧渲染耗时
      costFps: this._stats.costFps,  // 理论最大帧率（1000/avgMs）
      overBudget: this.overBudget,
    };
  }

  async dispose() {
    this.stop();
    await this.adapter.dispose();
  }
}
