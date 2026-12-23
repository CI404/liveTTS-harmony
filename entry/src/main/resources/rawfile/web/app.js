/*
 * liveTTS 渲染层：加载 Live2D 模型，处理触摸/缩放/拖动，向 ArkTS 上报事件。
 *
 * 与 ArkTS 的约定：
 *   网页 → ArkTS：vitsHost.onReady() / vitsHost.onTap(zone) / vitsHost.onModelState（实际注入的方法见 Index.ets 的 vitsHost 定义）(name)
 *   ArkTS → 网页：window.vits.motion(name) / window.vits.say(text) / window.vits.setScale(n)
 *
 * 手势：
 *   单指拖动 = 平移角色
 *   双指捏合 = 缩放（同时跟随手指中心平移）
 *   单击     = 命中检测 + 动作 + 上报 onTap
 *   window 尺寸变化 / 旋转 = 自动重新适配
 */
(function () {
  'use strict';

  var PIXI = window.PIXI;
  var app, model, bubbleTimer = null;
  var wrap = document.getElementById('bubble');
  var wrapText = document.getElementById('bubble-text');
  var loading = document.getElementById('loading');

  // 自动适配得到的基准变换
  var base = { scale: 1, x: 0, y: 0 };
  // 用户手势叠加的变换
  var view = { scale: 1, offX: 0, offY: 0 };
  var MIN_SCALE = 0.4;
  var MAX_SCALE = 4.0;

  /*
   * 取景提示（由角色卡声明这张卡的模型是「半身像」还是「全身立绘」）：
   *   'bust'（默认）—— 半身取景：半身像 canvas 按高度填满屏幕；
   *                    全身立绘（canvas 高/宽 ≥ FULLBODY_ASPECT）放大后只取画布上部。
   *   'full'        —— 整幅立绘完整可见：纵向居中 + 四周留边 + 宽高取较小缩放。
   *
   * ArkTS 侧通过 window.vits.reloadModel(dataUrl, 'full') 注入；不传则回落到 'bust'。
   * 也可以直接改 window.LIVE2D_VIEW_HINT（真机 devtools 里调参用）。
   */
  var VIEW_HINT_BUST = 'bust';
  var VIEW_HINT_FULL = 'full';

  // 取景参数：真机效果要微调时只动这几个数
  var FULL_PAD = 0.92;          // full：模型占视口的比例（四周留边的量）
  var FULLBODY_ASPECT = 1.65;   // canvas 高/宽 ≥ 此值 → 判定为「全身立绘」
  var BUST_CROP_H = 0.55;       // 全身立绘按半身取景时，可见画布高度占比（越小越特写；0.45 头肩特写 / 0.70 偏松）
  var BUST_CROP_TOP = 0.02;     // 画布顶部距屏幕顶部保留的间距（占视口高度）

  /** 归一化取景提示：只认 bust / full，其它（含 undefined）一律当 bust */
  function normalizeHint(h) {
    return h === VIEW_HINT_FULL ? VIEW_HINT_FULL : VIEW_HINT_BUST;
  }

  function setViewHint(h) {
    window.LIVE2D_VIEW_HINT = normalizeHint(h);
    return window.LIVE2D_VIEW_HINT;
  }

  function viewHint() {
    return normalizeHint(window.LIVE2D_VIEW_HINT);
  }

  // 开机把全局量归一到合法值（默认 'bust' = 改动前的行为）
  setViewHint(window.LIVE2D_VIEW_HINT);

  function host(name) {
    var args = Array.prototype.slice.call(arguments, 1);
    try {
      if (window.vitsHost && typeof window.vitsHost[name] === 'function') {
        window.vitsHost[name].apply(window.vitsHost, args);
      }
    } catch (e) { /* 忽略桥接失败 */ }
  }

  // 气泡：主行（中文翻译）+ 副行（日语原文，小字）
  function showBubble(text, sub) {
    if (!text && !sub) { return; }
    if (sub) {
      wrapText.innerHTML = '';
      var main = document.createElement('div');
      main.className = 'bubble-main';
      main.textContent = text;
      var minor = document.createElement('div');
      minor.className = 'bubble-sub';
      minor.textContent = sub;
      wrapText.appendChild(main);
      wrapText.appendChild(minor);
    } else {
      wrapText.textContent = text;
    }
    // AI 生成内容标识（上架合规，2026-12-17 从 1.0 商店版恢复）。
    //
    // 依据《人工智能生成合成内容标识办法》：AI 生成内容需做**显式标识**，
    // 端侧生成同样适用。2026-11-29 曾按要求移除，上架版必须存在。
    // 改动位置仅此一处：台词气泡内追加一行「AI 生成」小字（内联样式，不依赖 style.css）。
    // 所有气泡入口（本地 LLM / 主动问候 / 记忆 / 云端回复 / 流式累积 sayAccum）最终都走 showBubble，
    // 所以都会带上这行标识。
    var aiTag = document.createElement('div');
    aiTag.className = 'bubble-ai';
    aiTag.textContent = 'AI 生成';
    aiTag.style.cssText =
      'margin-top:4px;font-size:10px;line-height:1.2;opacity:.45;letter-spacing:.5px;';
    wrapText.appendChild(aiTag);
    wrap.classList.remove('hidden');
    if (bubbleTimer) { clearTimeout(bubbleTimer); }
    bubbleTimer = setTimeout(function () { wrap.classList.add('hidden'); }, 4200);
  }

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  function viewport() {
    var w = window.innerWidth || document.documentElement.clientWidth || 360;
    var h = window.innerHeight || document.documentElement.clientHeight || 640;
    return { w: w, h: h };
  }

  // 依据视口尺寸算基准变换（anchor 固定为底部中心，见 applyTransform）
  //   'full' → 整幅可见：纵向居中、四周留边、宽高取较小缩放
  //   'bust' → 半身取景，分两种模型：
  //       · 半身像 canvas（高/宽 < FULLBODY_ASPECT）：原逻辑，按高度适配、底边贴屏幕底
  //         → 半身像 canvas 走这条，计算结果与改动前逐字一致
  //       · 全身立绘 canvas（高/宽 ≥ FULLBODY_ASPECT）：放大后只取画布上部，
  //         否则整幅塞进屏幕 = 「全身缩成一小团」（全身立绘的 canvas 是 1 : 1.82）
  // 用 internalModel 的 canvas 尺寸做基准（Live2D 头发常绘制超出 canvas）
  function computeBase() {
    var vp = viewport();
    var cw = 0, ch = 0;
    try { cw = model.internalModel.width; ch = model.internalModel.height; } catch (e) { cw = 0; ch = 0; }
    if (!cw || !ch) {
      var b = model.getLocalBounds();
      cw = b.width; ch = b.height;
    }

    // ---- 'full'：全身完整可见 ----
    if (viewHint() === VIEW_HINT_FULL) {
      base.scale = Math.min((vp.h * FULL_PAD) / ch, (vp.w * FULL_PAD) / cw);
      base.x = vp.w / 2;
      // anchor 在底部：把锚点下移半个画布高，画布才纵向居中
      base.y = vp.h / 2 + (ch * base.scale) / 2;
      return;
    }

    // ---- 'bust' + 全身立绘：放大并锚到画布上部（半身特写）----
    if (cw > 0 && ch > 0 && (ch / cw) >= FULLBODY_ASPECT) {
      base.scale = (vp.h * (1 - BUST_CROP_TOP)) / (BUST_CROP_H * ch);
      base.x = vp.w / 2;
      // 画布顶边落在屏幕顶部附近；画布底部被推到屏幕外，下半身自然裁掉
      base.y = vp.h * BUST_CROP_TOP + ch * base.scale;
      return;
    }

    // ---- 'bust' + 半身像：以下 3 行为改动前的原逻辑，一字未改 ----
    base.scale = Math.min((vp.h * 0.94) / ch, (vp.w * 0.94) / cw);
    base.x = vp.w / 2;
    base.y = vp.h;
  }

  function applyTransform() {
    if (!model) { return; }
    var s = base.scale * view.scale;
    model.scale.set(s);
    model.anchor.set(0.5, 1);
    model.position.set(base.x + view.offX, base.y + view.offY);
  }

  // 记录上一次生效的视口，用于识别「键盘弹出/收起」这类窄幅高度变化
  var lastVp = { w: 0, h: 0 };

  // 布局：只在「真正改变布局」的时候重排
  //   - 宽度变化（横竖屏、分屏、窗口拉伸）→ 重排
  //   - 高度变大（键盘收起、进入全屏）→ 重排
  //   - 高度大幅缩小（>25%，比如分屏）→ 重排
  //   - 其它小幅高度变化（软键盘顶起）→ **忽略**，否则画布被压缩后角色会显得突然变大
  function layout() {
    if (!model) { return; }
    var vp = viewport();
    if (lastVp.w === 0) {
      lastVp.w = vp.w; lastVp.h = vp.h;
      computeBase();
      applyTransform();
      return;
    }
    var widthChanged = Math.abs(vp.w - lastVp.w) > 2;
    var heightGrew = vp.h > lastVp.h + 2;
    var bigShrink = vp.h < lastVp.h * 0.75;
    if (!widthChanged && !heightGrew && !bigShrink) {
      return;   // 键盘弹出这一类，保持现状
    }
    lastVp.w = vp.w; lastVp.h = vp.h;
    if (app) {
      app.renderer.resize(vp.w, vp.h);
    }
    computeBase();
    applyTransform();
  }

  function zoneOf(localY) {
    if (!model) { return 'body'; }
    var ch = 1;
    try { ch = model.internalModel.height; } catch (e) { ch = 0; }
    if (!ch) {
      var b = model.getLocalBounds();
      ch = b.height;
    }
    // 模型坐标系里 y=0 在顶部、y=ch 在底部
    return (ch > 0 && localY < ch * 0.40) ? 'head' : 'body';
  }

  /*
   * 模型是「data: URL 里套 data: URL」：
   *   window.LIVE2D_MODEL_URL = data:application/json;base64,...   ← 整份 model3.json
   * 里面 Moc / Textures / Motions 也全部是 data: URL，所以整个加载过程不发任何网络请求。
   */
  function patchUrlResolve() {
    if (!PIXI || !PIXI.utils || !PIXI.utils.url) { return; }
    var DATA_LIKE = /^(data:|blob:|https?:|file:|content:)/i;
    try {
      Object.defineProperty(PIXI.utils.url, 'resolve', {
        configurable: true,
        value: function (b, p) {
          if (!p) { return b || ''; }
          if (DATA_LIKE.test(p)) { return p; }
          try { return new URL(p, b).href; } catch (e) { return p; }
        }
      });
    } catch (e) { /* 覆盖失败也无所谓 */ }
  }

  function modelUri() {
    // 优先用运行时覆盖（卡片切换时由 ArkTS 注入），否则用 model_data.js 里的内置模型。
    // 这样「换角色」不需要重新打包 App —— 内置模型只是开机默认值。
    //
    // 上架版**不再内置任何角色模型**（避免第三方 IP 与包体膨胀）：
    // 此时 window.LIVE2D_MODEL_URL 为空，返回空串由调用方跳过渲染，
    // 等 ArkTS 导入角色卡后再通过 reloadModel() 注入。
    // 早期这里直接 throw，会让"没有内置模型"变成启动崩溃。
    var url = window.LIVE2D_MODEL_URL_OVERRIDE || window.LIVE2D_MODEL_URL;
    if (!url) { return ''; }
    return url;
  }

  /**
   * 运行时换模型（角色卡切换用）。
   *
   * 不刷新页面 —— 销毁旧模型、用新 URL 重建，保留已有的手势/口型/情绪钩子。
   * @param {string} dataUrl 完整 model3.json 的 data: URL（由 ArkTS 的 Live2DLoader 生成）
   * @param {string} [hint] 取景提示 'bust' | 'full'（角色卡声明），缺省 = 'bust'
   */
  /**
   * 模型装载代次。
   *
   * 为什么需要：模型加载是**异步**的，而加载入口有两个（首次开机 / 切卡）。
   * 两次加载交叉时，先发起的那个可能**后完成**，它把自己 addChild 上去，
   * 新模型再 addChild 一次 → **两个模型叠在一起**（实测：两张卡的表象同时在屏上）。
   *
   * 解法：每次装载领一个递增的代次号，加载完成时对比：**不是最新代次就直接丢弃**，
   * 根本不让它碰舞台。这样无论多少次并发加载，舞台上永远只有最后一次的模型。
   */
  var modelGen = 0;

  /**
   * 唯一的模型装载入口（首次开机与切卡都走这里）。
   * @param {string} url  模型入口（data URL 或路径）
   * @param {function} onLoaded 成功回调（提供给首次开机装手势/监听器）
   */
  function loadModelInto(url, onLoaded) {
    var myGen = ++modelGen;
    return PIXI.live2d.Live2DModel.from(url, { autoInteract: false }).then(function (m) {
      if (myGen !== modelGen) {
        // 过期加载：丢弃，不碰舞台
        try { m.destroy({ children: true }); } catch (e) { /* 忽略 */ }
        return null;
      }
      // 只有最新代次才替换旧模型
      if (model && model !== m) {
        try { app.stage.removeChild(model); } catch (e) { /* 忽略 */ }
        try { model.destroy({ children: true }); } catch (e) { /* 忽略 */ }
      }
      model = m;
      // ★ 口型/表情必须在 `beforeModelUpdate` 里写，不能在 PIXI ticker 里写。
      //
      // 库内部的每帧顺序（从 cubism4.min.js 挖出来的）：
      //   afterMotionUpdate -> saveParameters()
      //   physics.evaluate() / pose.updateParameters()
      //   emit("beforeModelUpdate")   ← 只有这里写入才不会被覆盖
      //   coreModel.update()          ← 真正把参数应用到网格
      //   coreModel.loadParameters()  ← 还会恢复一遍保存值
      //
      // ticker 回调跑在模型自身 update **之前**，写进去的 mouthLevel 立刻被
      // motionManager.update()（待机动作含嘴部曲线）覆盖成 0 —— 这就是「嘴永远不动」的原因。
      // 事件是 **internalModel** 发出的：库内部就是 `this.emit("beforeModelUpdate")`，
      // 那个 this 是 InternalModel（持有 coreModel / physics / pose），不是 Live2DModel。
      // 挂错对象时不会报错，只是永远不触发 —— 实测左眼强制闭合都无效，才算定位到这里。
      try {
        if (m.internalModel && typeof m.internalModel.on === 'function') {
          m.internalModel.on('beforeModelUpdate', function () {
            applyMouth();
            applyMood();
          });
        }
      } catch (e) { /* 老版本库没有这个事件时忽略 */ }
      app.stage.addChild(model);
      if (onLoaded) {
        onLoaded(m);
      }
      return m;
    });
  }

  function reloadModel(dataUrl, hint) {
    if (!dataUrl) { return false; }
    window.LIVE2D_MODEL_URL_OVERRIDE = dataUrl;
    // 必须在 computeBase() 之前生效（下面是异步的，但设置本身是同步的）
    setViewHint(hint);
    // ★ 2026-11-29 修复「切角色后大脑袋」：
    //   computeBase() 只算「模型自身的基准图尺」，而 applyTransform() 会把
    //   用户手势的累积变换（view.scale / offX / offY）叠上去。
    //   全身立绘的卡（hint=full，base.scale 小），若用户捏合放大过，
    //   切到半身像的卡（hint=bust，base.scale 已经很大）再乘上那个放大倍数
    //   → 脑袋爆表。每个模型都应该从「原始取景」开始，所以切模型时归一。
    view.scale = 1;
    view.offX = 0;
    view.offY = 0;
    try {
      if (model) {
        try { app.stage.removeChild(model); } catch (e) { /* 忽略 */ }
        try { model.destroy({ children: true }); } catch (e) { /* 忽略 */ }
        model = null;
      }
      loading.textContent = '切换角色中… (' + Math.round(dataUrl.length / 1048576) + ' MB)';
      loadModelInto(dataUrl, null).then(function (m) {
        if (m === null) {
          return true;   // 过期加载，已被丢弃，不要再动舞台/取景
        }
        // ⚠️ 不能调 layout()：它有「视口没变就 return」的早退逻辑，
        // 换模型时视口没变 → 直接跳过 computeBase/applyTransform → 新模型没有位置 → 黑屏。
        // 这里必须无条件重算基准变换。
        computeBase();
        applyTransform();
        try { model.motion('Idle'); } catch (e) { /* 无 Idle 时忽略 */ }
        loading.classList.add('hidden');
        // 注意：换模型成功**不能**走 host('onError')，否则 UI 会显示「渲染出错」。
        // 这里只打一条 console 日志，成功不需要打扰用户。
        try { console.log('[vits] reload-ok'); } catch (e) { /* 忽略 */ }
        return true;
      }).catch(function (err) {
        var msg = (err && err.message) ? err.message : String(err);
        loading.textContent = '换模型失败: ' + msg;
        loading.classList.remove('hidden');
        // 关键：把 Web 层的失败回传给 ArkTS，否则只能看到黑屏
        host('onError', 'reload-fail: ' + msg);
        return false;
      });
      return true;
    } catch (e) {
      return false;
    }
  }

  function hasWebGL() {
    try {
      var c = document.createElement('canvas');
      return !!(c.getContext('webgl') || c.getContext('experimental-webgl') || c.getContext('webgl2'));
    } catch (e) { return false; }
  }

  // ---------------- 手势 ----------------
  function installGestures(canvas) {
    var pointers = new Map();
    var drag = { active: false, moved: false, sx: 0, sy: 0, offX: 0, offY: 0 };
    var pinch = { active: false, dist0: 1, scale0: 1, cx: 0, cy: 0, offX: 0, offY: 0 };

    function pts() {
      var arr = [];
      pointers.forEach(function (v) { arr.push(v); });
      return arr;
    }
    function dist(a, b) {
      var dx = a.x - b.x, dy = a.y - b.y;
      return Math.sqrt(dx * dx + dy * dy) || 1;
    }

    // 长按判定：轻点=即时台词库，长按=LLM 对话。
    // 这样误触的代价很小（只是说一句预置台词），而进 LLM 需要明确意图。
    var LONG_PRESS_MS = 450;
    var longPressTimer = null;
    var longPressed = false;

    function clearLongPress() {
      if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
    }

    canvas.addEventListener('pointerdown', function (e) {
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 1) {
        drag.active = true;
        drag.moved = false;
        drag.sx = e.clientX; drag.sy = e.clientY;
        drag.offX = view.offX; drag.offY = view.offY;

        longPressed = false;
        clearLongPress();
        var px = e.clientX, py = e.clientY;
        longPressTimer = setTimeout(function () {
          longPressTimer = null;
          if (!drag.moved && !pinch.active) {
            longPressed = true;
            longPressAt(px, py);        // 长按 -> LLM 对话
          }
        }, LONG_PRESS_MS);
      } else if (pointers.size === 2) {
        drag.active = false;
        clearLongPress();
        var p = pts();
        pinch.active = true;
        pinch.dist0 = dist(p[0], p[1]);
        pinch.scale0 = view.scale;
        pinch.cx = (p[0].x + p[1].x) / 2;
        pinch.cy = (p[0].y + p[1].y) / 2;
        pinch.offX = view.offX; pinch.offY = view.offY;
      }
    });

    canvas.addEventListener('pointermove', function (e) {
      if (!pointers.has(e.pointerId)) { return; }
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (pinch.active && pointers.size >= 2) {
        var p = pts();
        var d = dist(p[0], p[1]);
        var cx = (p[0].x + p[1].x) / 2;
        var cy = (p[0].y + p[1].y) / 2;
        view.scale = clamp(pinch.scale0 * (d / pinch.dist0), MIN_SCALE, MAX_SCALE);
        view.offX = pinch.offX + (cx - pinch.cx);
        view.offY = pinch.offY + (cy - pinch.cy);
        applyTransform();
        return;
      }

      if (drag.active && pointers.size === 1) {
        var dx = e.clientX - drag.sx;
        var dy = e.clientY - drag.sy;
        // 阈值从 6px 提到 10px：手指微抖不该被当成"点了"
        if (!drag.moved && (Math.abs(dx) > 10 || Math.abs(dy) > 10)) {
          drag.moved = true;
          clearLongPress();          // 一旦开始拖，取消长按
        }
        if (drag.moved) {
          view.offX = drag.offX + dx;
          view.offY = drag.offY + dy;
          applyTransform();
        }
      }
    });

    function endPointer(e) {
      var wasSingle = pointers.size === 1;
      pointers.delete(e.pointerId);
      clearLongPress();

      // 轻点（没移动、也没触发长按）才走台词库
      if (wasSingle && drag.active && !drag.moved && !pinch.active && !longPressed) {
        tapAt(e.clientX, e.clientY);
      }
      longPressed = false;
      if (pointers.size < 2) { pinch.active = false; }
      if (pointers.size === 0) { drag.active = false; drag.moved = false; }
      else if (pointers.size === 1) {
        // 双指变单指，接续拖动
        var p = pts()[0];
        drag.active = true; drag.moved = true;
        drag.sx = p.x; drag.sy = p.y;
        drag.offX = view.offX; drag.offY = view.offY;
      }
    }
    canvas.addEventListener('pointerup', endPointer);
    canvas.addEventListener('pointercancel', endPointer);

    // 桌面调试用：滚轮缩放
    canvas.addEventListener('wheel', function (e) {
      e.preventDefault();
      view.scale = clamp(view.scale * (e.deltaY < 0 ? 1.08 : 0.93), MIN_SCALE, MAX_SCALE);
      applyTransform();
    }, { passive: false });
  }

  /**
   * 轻点：只播一句预置台词（即时反馈，不走 LLM）。
   * 误触的代价因此只是一句台词，不会被拖进 3~5 秒的生成。
   */
  function tapAt(clientX, clientY) {
    if (!model) { return; }
    var canvas = app.view;
    var rect = canvas.getBoundingClientRect();
    var x = clientX - rect.left;
    var y = clientY - rect.top;
    var hit = null;
    try { hit = model.hitTest(x, y); } catch (e) { hit = null; }
    // 这个模型的 model3.json 没有定义 HitAreas，hitTest 可能恒为 null，
    // 这里用包围盒兜底：点中角色范围也算点中。
    if (hit === null) {
      var inside = false;
      try { inside = model.getBounds().contains(x, y); } catch (e) { inside = false; }
      if (!inside) { return; }
    }
    var local = model.toLocal(new PIXI.Point(x, y));
    var zone = zoneOf(local.y);
    try { model.motion('Tap' + (zone === 'head' ? 'Head' : 'Body')); } catch (e) { /* 忽略 */ }
    host('onTap', zone);
  }

  /**
   * 长按：进 LLM 对话（3~5 秒）。用明确的按压意图换取"她会认真回应"。
   * 视觉上先给个轻反馈，让用户知道长按被识别了。
   */
  function longPressAt(clientX, clientY) {
    if (!model) { return; }
    var canvas = app.view;
    var rect = canvas.getBoundingClientRect();
    var x = clientX - rect.left;
    var y = clientY - rect.top;
    var local = { x: x, y: y };
    try {
      var pt = model.toModelPosition({ x: x, y: y });
      if (pt) { local = pt; }
    } catch (e) { /* 用屏幕坐标兜底 */ }
    var zone = zoneOf(local.y);
    try { model.motion('Tap' + (zone === 'head' ? 'Head' : 'Body')); } catch (e) { /* 忽略 */ }
    showBubble('嗯…？', '');
    host('onLongPress', zone);
  }

  async function boot() {
    if (!window.PIXI || !PIXI.live2d) {
      loading.textContent = 'PIXI 未加载（脚本路径错误）';
      host('onError', 'pixi-missing');
      return;
    }
    if (!hasWebGL()) {
      loading.textContent = 'WebGL 不可用，当前设备无法渲染 Live2D';
      host('onError', 'no-webgl');
      return;
    }

    var vp = viewport();
    app = new PIXI.Application({
      view: document.getElementById('stage'),
      width: vp.w,
      height: vp.h,
      backgroundAlpha: 0,
      antialias: true,
      autoDensity: true,
      resolution: window.devicePixelRatio || 2,
      autoStart: true
    });
    app.view.style.touchAction = 'none';

    // 口型/表情**不放 ticker**：见 loadModelInto 里 beforeModelUpdate 的注释。

    // ★ 手势必须在这里装，不能放模型加载回调里：
    // 模型加载有代次保护，首次加载可能因为切卡抢占而被丢弃
    // （myGen !== modelGen），那时 onLoaded 不执行 → 手势从未装上 → 点击/长按全部失效。
    // 手势只依赖 canvas（app.view），和模型无关，放这里本就更合理。
    installGestures(app.view);

    patchUrlResolve();

    var uri;
    try {
      uri = modelUri();
    } catch (e) {
      loading.textContent = e.message;
      host('onError', 'model-missing');
      return;
    }
    // 上架版不内置角色模型：uri 为空时不要报错、不要卡在 loading，
    // 保持空白画布等 ArkTS 导入角色卡后调用 reloadModel() 注入。
    // 提示文案**不在这里写**：ArkTS 的状态条已经在说「还没有角色 · 点左上角导入角色卡」，
    // 两处都写会出现措辞不一致的两行字（踩过）。这里只清空 loading 文案。
    if (!uri) {
      loading.textContent = '';
      return;
    }
    loading.textContent = '加载模型中… (' + Math.round(uri.length / 1048576) + ' MB)';

    loadModelInto(uri, function (m) {
      layout();

      try { model.motion('Idle'); } catch (e) { /* 无 Idle 时忽略 */ }

      // installGestures 已移到 PIXI 初始化后（见下方）。

      // 视口变化（旋转/分屏/窗口尺寸）自适应
      window.addEventListener('resize', layout);
      window.addEventListener('orientationchange', function () {
        setTimeout(layout, 120);
      });
      if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', layout);
      }
      if (window.ResizeObserver) {
        try { new ResizeObserver(function () { layout(); }).observe(document.documentElement); } catch (e) { /* 忽略 */ }
      }
      setInterval(layout, 1500);   // ArkWeb 里 resize 事件偶发不触发，兜底轮询

      loading.classList.add('hidden');
      host('onReady');
    }).catch(function (err) {
      loading.textContent = '模型加载失败：' + (err && err.message ? err.message : err);
    });
  }

  // ---- 口型同步 ----
  // ArkTS 侧按音频包络算好 0..1 的开口度，定期推过来；这里每帧写进 Live2D 参数。
  // 用 beforeModelUpdate 钩子，保证在物理/动作计算之后覆盖，否则会被 motion 盖掉。
  var mouthLevel = 0;
  var mouthParamId = 'ParamMouthOpenY';

  /**
   * 口型「包络自推进」状态。
   *
   * 为什么不用宿主每 40ms 调 setMouth：AudioRenderer 的播放调用跑在 **主线程** 上，
   * 播的这两三秒里 ArkTS 的 setInterval 会被饿死，桥接调用几乎不触发 ——
   * 结果就是「嘴一直闭着」。改成：**一次性**把整段包络推过来，
   * 网页侧每帧按 elapsed 自己取当前幅度，和音频播放互不依赖。
   */
  var lipEnv = null;      // number[] 或 null
  var lipStepMs = 20;     // 每格对应的毫秒
  var lipStart = 0;       // performance.now() 起算点

  function mouthFromEnv() {
    if (!lipEnv || lipEnv.length === 0 || lipStart <= 0) {
      return mouthLevel;
    }
    var idx = Math.floor((performance.now() - lipStart) / lipStepMs);
    if (idx < 0) { idx = 0; }
    if (idx >= lipEnv.length) {
      return 0;
    }
    return lipEnv[idx];
  }

  function applyMouth() {
    if (!model || !model.internalModel) { return; }
    var cm = model.internalModel.coreModel;
    if (!cm || typeof cm.setParameterValueById !== 'function') { return; }
    try {
      cm.setParameterValueById(mouthParamId, mouthFromEnv());
    } catch (e) { /* 模型无此参数时忽略 */ }
  }

  /**
   * 设置表情/情绪。用眉毛与嘴型参数组合，模型没有 expressions 文件，
   * 所以只能直接驱动参数（参数名来自 moc3 内部表）。
   */
  var MOODS = {
    angry:   { 'ParamBrowRAngle': -0.6, 'ParamBrowLAngle': -0.6, 'ParamBrowRForm': -0.5, 'ParamBrowLForm': -0.5, 'ParamMouthForm': -0.4 },
    shy:     { 'ParamBrowRAngle': 0.5,  'ParamBrowLAngle': 0.5,  'ParamBrowRY': 0.4, 'ParamBrowLY': 0.4, 'ParamMouthForm': 0.3, 'ParamEyeLOpen': 0.6, 'ParamEyeROpen': 0.6 },
    happy:   { 'ParamBrowRAngle': 0.3,  'ParamBrowLAngle': 0.3,  'ParamMouthForm': 0.8, 'ParamEyeLOpen': 0.7, 'ParamEyeROpen': 0.7 },
    sad:     { 'ParamBrowRAngle': 0.7,  'ParamBrowLAngle': 0.7,  'ParamMouthForm': -0.6, 'ParamEyeLOpen': 0.5, 'ParamEyeROpen': 0.5 },
    neutral: {}
  };
  var moodParams = {};
  var moodFrames = 0;

  function applyMood() {
    if (!model || !model.internalModel) { return; }
    var cm = model.internalModel.coreModel;
    if (!cm || typeof cm.setParameterValueById !== 'function') { return; }
    var keys = Object.keys(moodParams);
    if (keys.length === 0) { return; }
    for (var i = 0; i < keys.length; i++) {
      try {
        cm.setParameterValueById(keys[i], moodParams[keys[i]]);
      } catch (e) { /* 忽略 */ }
    }
    // 表情衰减：几秒后回到自然状态，避免一直僵着
    if (--moodFrames <= 0) {
      moodParams = {};
    }
  }

  window.vits = {
    motion: function (name) {
      if (!model) { return; }
      try { model.motion(name); } catch (e) { /* 忽略 */ }
    },
    say: function (text) { showBubble(text); },
    /** 双语气泡：主行中文，副行日语 */
    reloadModel: reloadModel,
    sayBi: function (zh, ja) { showBubble(ja && !zh ? ja : (zh || ja), zh ? ja : ""); },
  // 流式生成的日语逐句累积显示（不覆盖，句子间用空格分隔）
  sayAccum: function (ja) {
    var cur = '';
    if (wrapText && wrapText.firstChild && wrapText.firstChild.className === 'bubble-main') {
      // 双语状态下不累积（已是最终版）
      return;
    }
    cur = wrapText ? wrapText.textContent : '';
    showBubble(cur ? (cur + '　' + ja) : ja, '');
  },
    /** 口型：0..1 */
    /**
     * 开始口型：env 是 0..1 的幅度数组，stepMs 是每格毫秒（ArkTS 侧用 20ms）。
     * 传字符串而不是数组，避免 runJavaScript 的序列化歧义。
     */
    startLipSync: function (envJson, stepMs) {
      try {
        var arr = typeof envJson === 'string' ? JSON.parse(envJson) : envJson;
        if (!arr || !arr.length) { return; }
        lipEnv = arr;
        lipStepMs = (typeof stepMs === 'number' && stepMs > 0) ? stepMs : 20;
        lipStart = performance.now();
      } catch (e) { /* 解析失败就不做口型 */ }
    },
    stopLipSync: function () {
      lipEnv = null;
      lipStart = 0;
      mouthLevel = 0;
    },
    setMouth: function (v) {
      mouthLevel = Math.max(0, Math.min(1, typeof v === 'number' ? v : 0));
    },
    /** 情绪：angry / shy / happy / sad / neutral */
    setMood: function (name) {
      var p = MOODS[name];
      if (!p) { return; }
      moodParams = p;
      moodFrames = 180;   // 约 3 秒
    },
    /** 动作组：TapHead / TapBody / Idle */
    playMotion: function (group, index) {
      if (!model) { return; }
      try { model.motion(group, typeof index === 'number' ? index : 0); } catch (e) { /* 忽略 */ }
    },
    setScale: function (n) {
      view.scale = clamp(typeof n === 'number' ? n : 1, MIN_SCALE, MAX_SCALE);
      applyTransform();
    },
    // 恢复默认视图
    reset: function () { view.scale = 1; view.offX = 0; view.offY = 0; applyTransform(); }
  };

  boot();
})();
