/**
 * StaticAdapter —— 零外部资源、纯程序化 Canvas2D 后端。
 *
 * 定位：引擎的第一块「能跑起来」的画布后端，用来验证
 *   参数总线 → 适配器 → 画面 这条链路在无头环境（node）和浏览器里都成立。
 *
 * 重要语义（读内核时容易踩的坑）：
 *   总线参数名叫 `eyeBlink`，但引擎每帧给它的值是「**睁眼程度**」：
 *   1 = 完全睁开，0 = 闭合；自动眨眼时它从 1 下探到 0 再回到 1。
 *   所以本适配器里 `eyeBlink → pose.eyeOpen`，不要再取反一次。
 *
 * 约束：
 *   - 不依赖 DOM：构造函数零副作用；init 只接受 mock canvas；
 *   - 不依赖外部图片/字体：角色全部用路径 + 纯色/渐变画出来；
 *   - update(dt, params) 只读 params，绝不写回总线；
 *   - Canvas2D 调用都用特性探测做兜底，mock context 缺方法也不会静默炸掉整条链路。
 */
import { RendererAdapter, CAP } from '../core/adapter.js';

const TAU = Math.PI * 2;
const DESIGN_W = 400;
const DESIGN_H = 500;

/** 情绪 → 眉眼/嘴形的映射表（测试也直接用它做断言基准） */
export const MOOD_STYLE = {
  neutral: { browLift: 0, browAngle: 0, smile: 6, mouthWidth: 26, blush: 0.18, eyeOpenScale: 1.0 },
  happy: { browLift: 4, browAngle: -0.18, smile: 13, mouthWidth: 32, blush: 0.34, eyeOpenScale: 0.92 },
  angry: { browLift: -5, browAngle: 0.62, smile: -7, mouthWidth: 24, blush: 0.1, eyeOpenScale: 1.04 },
  sad: { browLift: -3, browAngle: -0.4, smile: -5, mouthWidth: 20, blush: 0.12, eyeOpenScale: 0.88 },
};

const PALETTE = {
  skin: '#ffd9c2',
  skinShade: '#f1b49d',
  skinLine: '#c8836f',
  hair: '#41538f',
  hairDark: '#2c3a68',
  hairLight: '#7f97d6',
  hairLine: '#1b2138',
  eyeWhite: '#fdfbff',
  iris: '#f0b54b',
  irisDeep: 'rgba(150, 84, 18, 0.5)',
  pupil: '#2a1c22',
  lash: '#2b2942',
  mouthInside: '#7a2c40',
  mouthLine: '#a75460',
  teeth: '#fff6f0',
  tongue: '#e07d90',
  blush: 'rgb(255, 132, 148)',
  hoodie: '#d96b58',
  hoodieDark: '#a9483b',
  hoodieLight: '#f0907e',
  clip: '#ffd36e',
  outline: '#1c2238',
};

/**
 * 分层顺序。head=true 的层跟随头部微动（呼吸/说话/视线倾斜）。
 * 顺序即绘制顺序：background → back hair → neck → body → face …
 */
const LAYERS = [
  { name: 'backdrop', head: false },
  { name: 'hairBack', head: true },
  { name: 'neck', head: false },
  { name: 'body', head: false },
  { name: 'ears', head: true },
  { name: 'head', head: true },
  { name: 'blush', head: true },
  { name: 'hairFront', head: true },
  { name: 'brows', head: true },
  { name: 'eyes', head: true },
  { name: 'nose', head: true },
  { name: 'mouth', head: true },
  { name: 'ahoge', head: true },
];

function clamp01(v) {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function finite(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function positive(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback;
}

function defaultDpr() {
  return typeof globalThis.devicePixelRatio === 'number' && globalThis.devicePixelRatio > 0
    ? globalThis.devicePixelRatio
    : 1;
}

/** 创建渐变；任何环境不支持（mock ctx / 老浏览器）都返回 null，让调用方用纯色兜底 */
function makeGradient(ctx, kind, coords, stops) {
  if (!ctx) return null;
  const fn = kind === 'radial' ? ctx.createRadialGradient : ctx.createLinearGradient;
  if (typeof fn !== 'function') return null;
  try {
    const grad = fn.apply(ctx, coords);
    if (!grad || typeof grad.addColorStop !== 'function') return null;
    for (const [offset, color] of stops) grad.addColorStop(offset, color);
    return grad;
  } catch {
    return null;
  }
}

/** 二次曲线杏仁眼轮廓（ry 已按睁眼程度缩放） */
function eyePath(ctx, cx, cy, rx, ry) {
  ctx.beginPath();
  ctx.moveTo(cx - rx, cy);
  ctx.quadraticCurveTo(cx - rx * 0.55, cy - ry * 1.05, cx, cy - ry * 0.94);
  ctx.quadraticCurveTo(cx + rx * 0.55, cy - ry * 1.05, cx + rx, cy);
  ctx.quadraticCurveTo(cx + rx * 0.52, cy + ry * 0.9, cx, cy + ry * 0.9);
  ctx.quadraticCurveTo(cx - rx * 0.52, cy + ry * 0.9, cx - rx, cy);
  ctx.closePath();
}

export class StaticAdapter extends RendererAdapter {
  constructor() {
    super();
    this.canvas = null;
    this.ctx = null;
    this.width = DESIGN_W;
    this.height = DESIGN_H;
    this.dpr = 1;

    this.loaded = false;
    this.disposed = false;
    this.bundle = null;

    this.time = 0;
    this.frames = 0;
    this.framesRendered = 0;
    this.layers = LAYERS;

    /** 平滑后的显示状态（参数总线是目标值，这里是跟随值） */
    this.pose = {
      mouthOpen: 0,
      eyeOpen: 1,
      lookX: 0,
      lookY: 0,
      activity: 0,
      speaking: false,
      mood: 'neutral',
    };

    /** 上一帧收到的只读参数副本（调试/测试用；复用对象避免每帧 GC） */
    this.lastParams = Object.create(null);
    this._grad = Object.create(null);
    this._lastEyeOpen = 1;
  }

  get name() {
    return 'static';
  }

  /**
   * @param {{canvas:any,width?:number,height?:number,dpr?:number}} ctx
   * width/height 是**逻辑（CSS）像素**；适配器负责把 canvas 后备像素设为 width×dpr。
   */
  async init({ canvas, width, height, dpr } = {}) {
    if (this.disposed) throw new Error('StaticAdapter.init: 实例已 dispose');
    if (!canvas || typeof canvas.getContext !== 'function') {
      throw new Error('StaticAdapter.init: 需要带 getContext 的 canvas（无头测试请传 mock canvas）');
    }
    let ctx = null;
    try {
      ctx = canvas.getContext('2d');
    } catch (err) {
      throw new Error(`StaticAdapter.init: getContext('2d') 抛错: ${err && err.message ? err.message : err}`);
    }
    if (!ctx) throw new Error("StaticAdapter.init: canvas 没有 2d 上下文");

    this.canvas = canvas;
    this.ctx = ctx;
    this.dpr = positive(dpr, defaultDpr());

    const fallbackW = positive(canvas.width, 0) ? canvas.width / this.dpr : DESIGN_W;
    const fallbackH = positive(canvas.height, 0) ? canvas.height / this.dpr : DESIGN_H;
    this._applySize(positive(width, fallbackW), positive(height, fallbackH));
    this._buildGradients();
    return this;
  }

  /** 资源准备：本后端不加载任何外部文件；但保留契约语义，后续可接 bundle.palette 等 */
  async load(bundle) {
    if (this.disposed) throw new Error('StaticAdapter.load: 实例已 dispose');
    if (!this.ctx) throw new Error('StaticAdapter.load: 必须先 init()');
    this.bundle = bundle ?? null;
    this.loaded = true;
    return this;
  }

  /** 每帧：只读 params，推进平滑状态。dt 单位 ms。 */
  update(dtMs, params) {
    if (this.disposed) return;
    const dt = Math.min(100, Math.max(0, finite(dtMs, 0)));
    this.time += dt / 1000;
    this.frames++;

    const p = params || {};
    const target = {
      mouthOpen: clamp01(finite(p.mouthOpen, 0)),
      // eyeBlink 语义 = 睁眼程度（1 睁 / 0 闭）
      eyeOpen: clamp01(finite(p.eyeBlink, 1)),
      lookX: Math.max(-1, Math.min(1, finite(p.lookX, 0))),
      lookY: Math.max(-1, Math.min(1, finite(p.lookY, 0))),
      speaking: p.speaking === true,
      mood: typeof p.mood === 'string' ? p.mood : 'neutral',
    };

    // 指数平滑：不同参数的跟随速度不同，口型稍慢、视线稍快
    const follow = (tau) => 1 - Math.exp(-dt / tau);
    const pose = this.pose;
    pose.mouthOpen += (target.mouthOpen - pose.mouthOpen) * follow(35);
    pose.eyeOpen += (target.eyeOpen - pose.eyeOpen) * follow(18);
    pose.lookX += (target.lookX - pose.lookX) * follow(60);
    pose.lookY += (target.lookY - pose.lookY) * follow(60);
    pose.activity += ((target.speaking ? 1 : 0) - pose.activity) * follow(120);
    pose.speaking = target.speaking;
    pose.mood = MOOD_STYLE[target.mood] ? target.mood : 'neutral';

    // 参数副本（只读；复用同一个对象，避免每帧分配）
    const lp = this.lastParams;
    for (const key of Object.keys(p)) lp[key] = p[key];

    this._lastEyeOpen = pose.eyeOpen;
  }

  /** 每帧：按层绘制。没有 canvas / 未 load / 已释放时安全 no-op。 */
  render() {
    const ctx = this.ctx;
    if (!ctx || !this.loaded || this.disposed) return;
    if (typeof ctx.setTransform !== 'function' || typeof ctx.clearRect !== 'function') return;

    const w = this.width;
    const h = this.height;
    const dpr = this.dpr;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    // 先铺满底色（避免非 4:5 视口出现透明边）
    ctx.fillStyle = '#0a0d18';
    ctx.fillRect(0, 0, w, h);

    // 设计坐标 400×500 → 等比居中适配
    const scale = Math.min(w / DESIGN_W, h / DESIGN_H);
    const offsetX = (w - DESIGN_W * scale) / 2;
    const offsetY = (h - DESIGN_H * scale) / 2;
    ctx.translate(offsetX, offsetY);
    ctx.scale(scale, scale);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    let inHead = false;
    for (const layer of this.layers) {
      const draw = this['_layer_' + layer.name];
      if (typeof draw !== 'function') throw new Error(`StaticAdapter: 缺少图层方法 _layer_${layer.name}`);
      if (layer.head && !inHead) {
        this._pushHeadTransform(ctx);
        inHead = true;
      } else if (!layer.head && inHead) {
        ctx.restore();
        inHead = false;
      }
      draw.call(this, ctx);
    }
    if (inHead) ctx.restore();

    this.framesRendered++;
  }

  resize(width, height, dpr) {
    if (this.disposed) return;
    const nextDpr = positive(dpr, this.dpr);
    const nextW = positive(width, this.width);
    const nextH = positive(height, this.height);
    this.dpr = nextDpr;
    this._applySize(nextW, nextH);
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.loaded = false;
    this.ctx = null;
    this.canvas = null;
    this.bundle = null;
  }

  getInfo() {
    return { name: 'static', loaded: this.loaded, caps: CAP.TEXTURE_SWAP };
  }

  /** 当前嘴形几何（渲染与测试共用同一套计算，避免「测试和画面不一致」） */
  mouthGeometry() {
    const style = this.moodStyle();
    const open = clamp01(this.pose.mouthOpen);
    return {
      width: style.mouthWidth * (1 + open * 0.12),
      open: 3 + open * 22,
      smile: style.smile,
      mood: this.pose.mood,
    };
  }

  /** 当前眉毛几何 */
  browGeometry() {
    const style = this.moodStyle();
    return { lift: style.browLift, angle: style.browAngle, mood: this.pose.mood };
  }

  moodStyle() {
    return MOOD_STYLE[this.pose.mood] || MOOD_STYLE.neutral;
  }

  // ───────────────────────── 内部：尺寸 / 头部变换 ─────────────────────────

  _applySize(width, height) {
    this.width = width;
    this.height = height;
    if (this.canvas && typeof this.canvas === 'object') {
      try {
        this.canvas.width = Math.max(1, Math.round(width * this.dpr));
        this.canvas.height = Math.max(1, Math.round(height * this.dpr));
      } catch {
        /* mock canvas 只读 width 时忽略 */
      }
    }
  }

  _buildGradients() {
    const ctx = this.ctx;
    this._grad = {
      bg: makeGradient(ctx, 'linear', [0, 0, 0, DESIGN_H], [
        [0, '#202a4d'],
        [0.55, '#131a30'],
        [1, '#090c16'],
      ]),
      glow: makeGradient(ctx, 'radial', [200, 185, 10, 200, 200, 235], [
        [0, 'rgba(126, 154, 255, 0.30)'],
        [0.55, 'rgba(100, 124, 224, 0.12)'],
        [1, 'rgba(100, 124, 224, 0)'],
      ]),
    };
  }

  /** 头部整体微动：呼吸 + 说话更活跃 + 视线带来的轻微倾斜 */
  _pushHeadTransform(ctx) {
    const p = this.pose;
    const bob = Math.sin(this.time * 1.7) * 1.4 * (1 + p.activity * 1.6)
      + Math.sin(this.time * 11.3) * 0.5 * p.activity;
    const tilt = p.lookX * 0.03 + Math.sin(this.time * 0.9) * 0.004;
    const cx = 200 + p.lookX * 2.4;
    const cy = 205 + bob;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(tilt);
    ctx.translate(-cx, -cy);
  }

  // ───────────────────────────── 图层 ─────────────────────────────

  _layer_backdrop(ctx) {
    ctx.fillStyle = this._grad.bg || '#0d1220';
    ctx.fillRect(0, 0, DESIGN_W, DESIGN_H);
    if (this._grad.glow) {
      ctx.fillStyle = this._grad.glow;
      ctx.fillRect(0, 0, DESIGN_W, DESIGN_H);
    }

    // 地面阴影
    ctx.fillStyle = 'rgba(3, 5, 12, 0.5)';
    ctx.beginPath();
    ctx.ellipse(200, 474, 152, 20, 0, 0, TAU);
    ctx.fill();

    // 缓慢闪烁的小光点
    for (let i = 0; i < 6; i++) {
      const x = 42 + i * 63;
      const y = 56 + ((i * 83 + 20) % 250);
      const alpha = 0.09 + 0.09 * Math.sin(this.time * 1.6 + i * 1.7);
      ctx.fillStyle = `rgba(198, 218, 255, ${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(x, y, 1.5 + (i % 3) * 0.7, 0, TAU);
      ctx.fill();
    }
  }

  _layer_hairBack(ctx) {
    ctx.beginPath();
    ctx.moveTo(96, 300);
    ctx.bezierCurveTo(78, 190, 118, 86, 200, 86);
    ctx.bezierCurveTo(282, 86, 322, 190, 304, 300);
    ctx.bezierCurveTo(300, 336, 292, 360, 288, 384);
    ctx.bezierCurveTo(258, 366, 250, 330, 248, 292);
    ctx.lineTo(152, 292);
    ctx.bezierCurveTo(150, 330, 142, 366, 112, 384);
    ctx.bezierCurveTo(108, 360, 100, 336, 96, 300);
    ctx.closePath();
    ctx.fillStyle = PALETTE.hairDark;
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = PALETTE.outline;
    ctx.stroke();
  }

  _layer_neck(ctx) {
    ctx.beginPath();
    ctx.moveTo(182, 286);
    ctx.lineTo(218, 286);
    ctx.bezierCurveTo(220, 318, 222, 344, 226, 368);
    ctx.lineTo(174, 368);
    ctx.bezierCurveTo(178, 344, 182, 318, 182, 286);
    ctx.closePath();
    ctx.fillStyle = PALETTE.skin;
    ctx.fill();

    // 下巴投在脖子上的阴影
    ctx.fillStyle = 'rgba(176, 104, 92, 0.28)';
    ctx.beginPath();
    ctx.ellipse(200, 298, 33, 15, 0, 0, Math.PI);
    ctx.fill();
  }

  _layer_body(ctx) {
    const breathe = Math.sin(this.time * 1.7) * 0.9;
    ctx.save();
    ctx.translate(0, breathe);

    // 兜帽/肩膀的底色
    ctx.fillStyle = PALETTE.hoodieDark;
    ctx.beginPath();
    ctx.moveTo(48, 500);
    ctx.bezierCurveTo(58, 408, 118, 350, 200, 344);
    ctx.bezierCurveTo(282, 350, 342, 408, 352, 500);
    ctx.closePath();
    ctx.fill();

    // 衣服主体
    ctx.fillStyle = PALETTE.hoodie;
    ctx.beginPath();
    ctx.moveTo(34, 500);
    ctx.bezierCurveTo(42, 428, 104, 368, 158, 356);
    ctx.lineTo(242, 356);
    ctx.bezierCurveTo(296, 368, 358, 428, 366, 500);
    ctx.closePath();
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = PALETTE.outline;
    ctx.stroke();

    // 领口
    ctx.fillStyle = PALETTE.hoodieDark;
    ctx.beginPath();
    ctx.ellipse(200, 364, 54, 20, 0, 0, TAU);
    ctx.fill();

    // 肩部高光
    ctx.strokeStyle = 'rgba(255, 210, 196, 0.35)';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(92, 442);
    ctx.quadraticCurveTo(120, 400, 160, 376);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(308, 442);
    ctx.quadraticCurveTo(280, 400, 240, 376);
    ctx.stroke();

    // 拉链
    ctx.strokeStyle = 'rgba(70, 30, 26, 0.4)';
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.moveTo(200, 378);
    ctx.quadraticCurveTo(206, 440, 204, 500);
    ctx.stroke();

    ctx.restore();
  }

  _layer_ears(ctx) {
    for (const side of [-1, 1]) {
      const x = 200 + side * 94;
      ctx.save();
      ctx.translate(x, 222);
      ctx.rotate(side * 0.12);
      ctx.fillStyle = PALETTE.skin;
      ctx.beginPath();
      ctx.ellipse(0, 0, 17, 25, 0, 0, TAU);
      ctx.fill();
      ctx.lineWidth = 2.2;
      ctx.strokeStyle = PALETTE.skinLine;
      ctx.stroke();
      ctx.fillStyle = PALETTE.skinShade;
      ctx.beginPath();
      ctx.ellipse(side * 3, 1, 8, 14, 0, 0, TAU);
      ctx.fill();
      ctx.restore();
    }
  }

  _layer_head(ctx) {
    // 脸型
    ctx.beginPath();
    ctx.moveTo(108, 192);
    ctx.bezierCurveTo(108, 118, 148, 100, 200, 100);
    ctx.bezierCurveTo(252, 100, 292, 118, 292, 192);
    ctx.bezierCurveTo(292, 258, 252, 312, 200, 312);
    ctx.bezierCurveTo(148, 312, 108, 258, 108, 192);
    ctx.closePath();
    ctx.fillStyle = PALETTE.skin;
    ctx.fill();
    ctx.lineWidth = 2.4;
    ctx.strokeStyle = PALETTE.skinLine;
    ctx.stroke();

    // 刘海投影
    ctx.fillStyle = 'rgba(188, 120, 108, 0.16)';
    ctx.beginPath();
    ctx.moveTo(114, 196);
    ctx.bezierCurveTo(140, 158, 260, 158, 286, 196);
    ctx.bezierCurveTo(258, 176, 142, 176, 114, 196);
    ctx.closePath();
    ctx.fill();

    // 下巴高光
    ctx.strokeStyle = 'rgba(255, 245, 235, 0.5)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(186, 298);
    ctx.quadraticCurveTo(200, 305, 214, 298);
    ctx.stroke();
  }

  _layer_blush(ctx) {
    const style = this.moodStyle();
    const alpha = clamp01(style.blush + this.pose.activity * 0.08);
    for (const side of [-1, 1]) {
      const x = 200 + side * 62;
      const y = 272;
      ctx.fillStyle = `rgba(255, 128, 144, ${(alpha * 0.55).toFixed(3)})`;
      ctx.beginPath();
      ctx.ellipse(x, y, 21, 10, side * 0.08, 0, TAU);
      ctx.fill();

      ctx.strokeStyle = `rgba(255, 214, 220, ${(alpha * 0.9).toFixed(3)})`;
      ctx.lineWidth = 1.4;
      for (let i = 0; i < 3; i++) {
        const dx = x - 8 + i * 7;
        ctx.beginPath();
        ctx.moveTo(dx, y + 3);
        ctx.lineTo(dx + 4, y - 4);
        ctx.stroke();
      }
    }
  }

  _layer_hairFront(ctx) {
    // 刘海主体（上宽下尖的锯齿发梢）
    ctx.beginPath();
    ctx.moveTo(102, 244);
    ctx.bezierCurveTo(88, 150, 128, 92, 200, 90);
    ctx.bezierCurveTo(272, 92, 312, 150, 298, 244);
    ctx.bezierCurveTo(290, 216, 282, 194, 274, 178);
    ctx.lineTo(258, 216);
    ctx.bezierCurveTo(248, 192, 240, 172, 232, 152);
    ctx.lineTo(214, 204);
    ctx.bezierCurveTo(208, 182, 202, 162, 196, 148);
    ctx.lineTo(180, 205);
    ctx.bezierCurveTo(172, 184, 164, 168, 156, 154);
    ctx.lineTo(140, 208);
    ctx.bezierCurveTo(134, 192, 128, 178, 122, 166);
    ctx.lineTo(108, 222);
    ctx.closePath();
    ctx.fillStyle = PALETTE.hair;
    ctx.fill();
    ctx.lineWidth = 2.4;
    ctx.strokeStyle = PALETTE.outline;
    ctx.stroke();

    // 发丝高光
    ctx.beginPath();
    ctx.moveTo(126, 152);
    ctx.bezierCurveTo(150, 112, 250, 108, 276, 150);
    ctx.strokeStyle = 'rgba(160, 188, 255, 0.55)';
    ctx.lineWidth = 5;
    ctx.stroke();

    // 两侧鬓发（框住脸）
    for (const side of [-1, 1]) {
      const mx = (x) => 200 + (x - 200) * side;
      ctx.beginPath();
      ctx.moveTo(mx(108), 206);
      ctx.bezierCurveTo(mx(100), 248, mx(96), 292, mx(104), 324);
      ctx.bezierCurveTo(mx(114), 306, mx(123), 286, mx(128), 262);
      ctx.bezierCurveTo(mx(130), 240, mx(126), 220, mx(124), 202);
      ctx.closePath();
      ctx.fillStyle = PALETTE.hair;
      ctx.fill();
      ctx.lineWidth = 2.2;
      ctx.strokeStyle = PALETTE.outline;
      ctx.stroke();
    }

    // 发饰（星星）
    ctx.save();
    ctx.translate(268, 150);
    ctx.rotate(0.32);
    ctx.beginPath();
    ctx.moveTo(0, -12);
    ctx.quadraticCurveTo(3, -3, 12, 0);
    ctx.quadraticCurveTo(3, 3, 0, 12);
    ctx.quadraticCurveTo(-3, 3, -12, 0);
    ctx.quadraticCurveTo(-3, -3, 0, -12);
    ctx.closePath();
    ctx.fillStyle = PALETTE.clip;
    ctx.fill();
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = 'rgba(96, 64, 22, 0.55)';
    ctx.stroke();
    ctx.restore();
  }

  _layer_brows(ctx) {
    const style = this.moodStyle();
    const wobble = Math.sin(this.time * 8.5) * 1.1 * this.pose.activity;
    const lift = style.browLift + wobble;

    ctx.strokeStyle = PALETTE.hairLine;
    ctx.lineWidth = 5;
    ctx.lineCap = 'round';
    for (const side of [-1, 1]) {
      const xOut = 200 + side * 68;
      const xIn = 200 + side * 26;
      const yOut = 204 - lift - style.browAngle * 6;
      const yIn = 204 - lift + style.browAngle * 14;
      ctx.beginPath();
      ctx.moveTo(xOut, yOut);
      ctx.quadraticCurveTo(200 + side * 46, (yOut + yIn) / 2 - 6, xIn, yIn);
      ctx.stroke();
    }
  }

  _layer_eyes(ctx) {
    const style = this.moodStyle();
    const openness = clamp01(this.pose.eyeOpen * style.eyeOpenScale);
    const lookX = this.pose.lookX * 9;
    const lookY = this.pose.lookY * 7;
    this._drawEye(ctx, 158, 240, 28, openness, lookX, lookY, false);
    this._drawEye(ctx, 242, 240, 28, openness, lookX, lookY, true);
  }

  _drawEye(ctx, cx, cy, rx, openness, lookX, lookY, isRight) {
    const outer = isRight ? 1 : -1;

    if (openness < 0.08) {
      // 闭眼：一条向下的弧线 + 眼角睫毛
      ctx.strokeStyle = PALETTE.lash;
      ctx.lineWidth = 4.2;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(cx - rx, cy + 1);
      ctx.quadraticCurveTo(cx, cy + 9, cx + rx, cy + 1);
      ctx.stroke();

      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.moveTo(cx + outer * (rx - 2), cy + 2);
      ctx.lineTo(cx + outer * (rx + 7), cy - 2);
      ctx.stroke();
      return;
    }

    const ry = Math.max(2.2, 21 * openness);
    const irisX = cx + lookX;
    const irisY = cy + lookY + 1;

    // 眼白 + 眼内裁剪
    ctx.save();
    eyePath(ctx, cx, cy, rx, ry);
    ctx.fillStyle = PALETTE.eyeWhite;
    ctx.fill();
    ctx.clip();

    // 虹膜
    ctx.fillStyle = PALETTE.iris;
    ctx.beginPath();
    ctx.arc(irisX, irisY, 15, 0, TAU);
    ctx.fill();

    // 虹膜上半加深
    ctx.fillStyle = PALETTE.irisDeep;
    ctx.beginPath();
    ctx.arc(irisX, irisY - 5.5, 14.2, Math.PI, TAU);
    ctx.fill();

    // 瞳孔
    ctx.fillStyle = PALETTE.pupil;
    ctx.beginPath();
    ctx.ellipse(irisX, irisY + 0.5, 6, 7.2, 0, 0, TAU);
    ctx.fill();

    // 高光
    ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
    ctx.beginPath();
    ctx.arc(irisX - 5.5, irisY - 5.5, 4.2, 0, TAU);
    ctx.fill();
    ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.beginPath();
    ctx.arc(irisX + 4.6, irisY + 4, 2.1, 0, TAU);
    ctx.fill();

    // 虹膜下缘反光
    ctx.strokeStyle = 'rgba(255, 235, 190, 0.7)';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.arc(irisX, irisY, 11.5, Math.PI * 0.18, Math.PI * 0.82);
    ctx.stroke();
    ctx.restore();

    // 上眼睑（比眼白略高的粗线，眼型的关键）
    ctx.strokeStyle = PALETTE.lash;
    ctx.lineWidth = 4.4;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(cx - rx, cy + 0.5);
    ctx.quadraticCurveTo(cx - rx * 0.52, cy - ry * 1.02, cx, cy - ry * 0.94);
    ctx.quadraticCurveTo(cx + rx * 0.52, cy - ry * 1.02, cx + rx, cy + 0.5);
    ctx.stroke();

    // 外眼角睫毛
    ctx.lineWidth = 2.8;
    ctx.beginPath();
    ctx.moveTo(cx + outer * (rx - 1), cy + 1);
    ctx.lineTo(cx + outer * (rx + 8), cy - 5);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx + outer * (rx - 4), cy + 4);
    ctx.lineTo(cx + outer * (rx + 5), cy + 3);
    ctx.stroke();

    // 下眼睑淡线
    ctx.strokeStyle = 'rgba(84, 62, 82, 0.42)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(cx - rx * 0.6, cy + ry * 0.82);
    ctx.quadraticCurveTo(cx, cy + ry * 0.98, cx + rx * 0.6, cy + ry * 0.82);
    ctx.stroke();
  }

  _layer_nose(ctx) {
    ctx.strokeStyle = 'rgba(176, 108, 96, 0.8)';
    ctx.lineWidth = 2.4;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(193, 266);
    ctx.quadraticCurveTo(200, 274, 207, 265);
    ctx.stroke();
  }

  _mouthPath(ctx, cx, cy, width, openHeight, smile) {
    // 上唇：受情绪影响（smile>0 嘴角上翘）
    ctx.beginPath();
    ctx.moveTo(cx - width / 2, cy - smile * 0.28);
    ctx.quadraticCurveTo(cx, cy - 2 - smile * 0.22, cx + width / 2, cy - smile * 0.28);
    // 下唇：随 mouthOpen 拉开
    ctx.bezierCurveTo(
      cx + width * 0.46, cy + openHeight * 0.55,
      cx + width * 0.22, cy + openHeight,
      cx, cy + openHeight,
    );
    ctx.bezierCurveTo(
      cx - width * 0.22, cy + openHeight,
      cx - width * 0.46, cy + openHeight * 0.55,
      cx - width / 2, cy - smile * 0.28,
    );
    ctx.closePath();
  }

  _layer_mouth(ctx) {
    const style = this.moodStyle();
    const geom = this.mouthGeometry();
    const cx = 200;
    const cy = 286;
    const open = geom.open; // 3 + mouthOpen*22

    if (this.pose.mouthOpen < 0.04) {
      // 闭口：一条嘴角上扬/下垂的弧线
      ctx.strokeStyle = PALETTE.mouthLine;
      ctx.lineWidth = 2.8;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(cx - geom.width / 2, cy - style.smile * 0.3);
      ctx.quadraticCurveTo(cx, cy + style.smile * 0.45, cx + geom.width / 2, cy - style.smile * 0.3);
      ctx.stroke();

      ctx.strokeStyle = 'rgba(196, 126, 116, 0.4)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(cx - geom.width * 0.22, cy + 4);
      ctx.quadraticCurveTo(cx, cy + 7, cx + geom.width * 0.22, cy + 4);
      ctx.stroke();
      return;
    }

    // 张口：口腔 + 舌头 + 牙齿，整体裁剪在嘴形内
    this._mouthPath(ctx, cx, cy, geom.width, open, style.smile);
    ctx.save();
    ctx.clip();
    ctx.fillStyle = PALETTE.mouthInside;
    ctx.fill();

    // 牙齿
    ctx.fillStyle = PALETTE.teeth;
    ctx.fillRect(cx - geom.width * 0.32, cy - 2, geom.width * 0.64, Math.max(2, open * 0.18));

    // 舌头
    ctx.fillStyle = PALETTE.tongue;
    ctx.beginPath();
    ctx.ellipse(cx, cy + open * 0.8, geom.width * 0.27, open * 0.26, 0, 0, TAU);
    ctx.fill();
    ctx.restore();

    // 嘴形描边
    this._mouthPath(ctx, cx, cy, geom.width, open, style.smile);
    ctx.strokeStyle = PALETTE.mouthLine;
    ctx.lineWidth = 2.2;
    ctx.stroke();

    // 下唇下方的小阴影
    ctx.strokeStyle = 'rgba(196, 126, 116, 0.4)';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(cx - geom.width * 0.2, cy + open + 4);
    ctx.quadraticCurveTo(cx, cy + open + 6, cx + geom.width * 0.2, cy + open + 4);
    ctx.stroke();
  }

  _layer_ahoge(ctx) {
    const strokeAhoge = () => {
      ctx.beginPath();
      ctx.moveTo(204, 100);
      ctx.bezierCurveTo(206, 68, 228, 50, 250, 60);
      ctx.bezierCurveTo(236, 56, 222, 72, 220, 94);
    };
    ctx.lineCap = 'round';
    ctx.strokeStyle = PALETTE.outline;
    ctx.lineWidth = 8;
    strokeAhoge();
    ctx.stroke();
    ctx.strokeStyle = PALETTE.hair;
    ctx.lineWidth = 5;
    strokeAhoge();
    ctx.stroke();
  }
}

export { LAYERS as STATIC_LAYERS, DESIGN_W, DESIGN_H };
