import { webview } from '@kit.ArkWeb';
import { fileIo } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import { resourceManager } from '@kit.LocalizationKit';
import { CardInfo } from './CardManager';
import { Live2DLoader } from './Live2DLoader';
import { PmxLoader, PmxPayload } from './PmxLoader';
import { DevMode } from './DevMode';
import { Live2DCore, CorePick, CORE_SOURCE_RAW, CORE_SOURCE_MODS } from './Live2DCore';
import { InferenceMode } from './InferenceMode';

/** `files/engine.conf` 的形状：只认 `engine` 一个键（不用动态属性/索引签名） */
interface EngineConf {
  engine?: boolean;
}

/** 推给宿主页的参数：全部可选，只覆盖传了的键 */
export interface EngineParams {
  mouthOpen?: number;
  eyeBlink?: number;
  lookX?: number;
  lookY?: number;
  mood?: string;
}

/**
 * 「自研引擎」接入用的 ArkTS 桥。
 *
 * 定位：**只做开关 + 跨进程参数转发 + 把卡片模型转成 data URL**。
 * 真正渲染全部在 `rawfile/web/engine-host.html`（+ 另一代理产出的 `engine.bundle.js`）里，
 * 这个类不碰渲染细节，也不碰旧页面逻辑。
 *
 * 默认路径按 flavor（见 `defaultEnabled()`）：
 *   - local（商店版）：默认启用宿主页（不内置 Core，宿主页才能加载 mods/ 用户 Core 并显示缺失提示）；
 *   - cloud（联网版）：默认旧页面（rawfile 内置 Core），可用 `files/engine.conf` 显式打开宿主页；
 *   - 开关来自 `files/engine.conf`（JSON，如 `{"engine":true}`），显式文件优先；
 *   - 也可以用常量 `DEFAULT_ENABLED` 强制「所有 flavor 默认开」（需重新编译）；
 *   - `enable()/disable()` 只改**本次运行**的内存开关，下一次加载 Web 页才生效。
 *
 * 为什么不在这里读模型文件再自己拼 base64：
 *   `Live2DLoader.buildModelUrl()` 已经是旧的、验证过的端侧内联实现（model3.json 里所有
 *   引用会就地替换成 data URL，12.7 MB 实测可注入）。复用它能保证新旧两条路径看到的
 *   **同一份**数据，也避免出现第二套 base64 代码各修一个 bug。
 *
 * 口型数据源：沿用 `Index.playWithLipSync()` 里已有的音频包络（computeEnvelope 的结果），
 * 这里只负责把整段包络一次性推给宿主页；宿主页按 performance.now() 自推进。
 * 为什么不是每 40ms 推一次：旧路径实测过，播放期间 ArkTS 定时器被 AudioRenderer 饿死，
 * 每帧推送会让嘴全程不动（见 Index.playWithLipSync 的注释）。
 */
export class EngineBridge {
  /** 旧渲染页（官方 Cubism Core + PixiJS）—— cloud flavor 的默认路径 / 宿主页失败回退 */
  static readonly LEGACY_PAGE: string = 'web/index.html';
  /** 新引擎宿主页（自研引擎 + WebGL renderer + Live2DAdapter） */
  static readonly HOST_PAGE: string = 'web/engine-host.html';
  /** 隐蔽参数文件名（沙箱 files/ 下） */
  static readonly CONF_NAME: string = 'engine.conf';
  /**
   * Cubism Core 的查找/加载链统一在 `services/Live2DCore.ets`：
   *   rawfile 内置（cloud flavor）→ mods/ 用户 Core（开发者模式开启）→ 都没有则提示不可用。
   * 宿主页支持 `coreSource = {type:'path'|'text'}`；mods 用户 Core 由 ArkTS 读成文本后
   * 分块注入宿主页（见 `applyCoreToHost`），不再写死 rawfile 路径。
   */

  /**
   * 全局开关常量：默认 false。
   * 想「编一个默认开引擎的包」时改这里，但仍然会被 engine.conf 覆盖（显式文件优先）。
   */
  static readonly DEFAULT_ENABLED: boolean = false;

  private static enabled: boolean = false;
  private static source: string = 'default';
  private static filesDir: string = '';
  private static logSink: ((msg: string) => void) | null = null;

  // ---- 开关 ----

  /**
   * 没有 engine.conf 时的默认值（按 flavor 区分）：
 *   - local（商店版）：**默认开启**新引擎。商店版不内置 Live2D Core，旧页面（index.html）
 *     只会 `<script src="lib/live2dcubismcore.min.js">`，既加载不了 mods/ 里的用户 Core，
 *     也无法给出「Core 未安装」提示；只有引擎宿主页才实现了 Core 查找链和降级占位。
 *     2026-12-17 起 local 还剔除了 `cubism4.min.js`：旧页面的两个运行时脚本都会 404，
 *     所以 local **无条件**走宿主页（即使旧的 engine.conf 里写着 false 也不回退旧页面）。
   *   - cloud（联网版）：默认保持旧页面（rawfile 内置 Core，旧页面即开即用）；可用 `engine.conf`
   *     显式打开宿主页。
   *
   * `DEFAULT_ENABLED = true` 仍作为「所有 flavor 默认开」的兜底常量。
   */
  static defaultEnabled(): boolean {
    if (EngineBridge.DEFAULT_ENABLED) {
      return true;
    }
    return !InferenceMode.isCloudFlavor();
  }

  /**
   * 启动时调一次：读 `files/engine.conf` 决定走哪条路。
   *
   * @param filesDir 应用沙箱 files 目录（common.UIAbilityContext.filesDir）
   * @param logSink  诊断日志出口（Index.logDiag）；可为 null
   * @returns 引擎是否启用
   */
  static init(filesDir: string, logSink: ((msg: string) => void) | null): boolean {
    EngineBridge.filesDir = filesDir;
    EngineBridge.logSink = logSink;
    // 开发者模式（dev_mode.txt）与 Core 查找链一起初始化；读不到 = 关闭（默认）
    DevMode.init(filesDir, (m: string) => {
      EngineBridge.diag(m);
    });
    EngineBridge.seedConf(filesDir);
    // local（商店版）无条件走宿主页：包内已无 live2dcubismcore*.js 与 cubism4.min.js，
    // 旧页面 index.html 的 <script src> 会 404，不能作为回退/可选项。cloud 仍按 engine.conf。
    const on: boolean = InferenceMode.isCloudFlavor()
      ? EngineBridge.readConf(filesDir, EngineBridge.defaultEnabled())
      : true;
    EngineBridge.enabled = on;
    EngineBridge.source = on ? 'conf' : (EngineBridge.DEFAULT_ENABLED ? 'constant' : 'default');
    return EngineBridge.enabled;
  }

  /**
   * 每次启动补一个 `{"engine":false}` 的开关文件（只在缺失时写）。
   *
   * 为什么要 seed：`hdc shell` 在本 App 沙箱里**只能覆盖已存在的文件**，不能新建
   * （owner 是 App uid，shell 上下文被 SELinux 挡住；见 KNOWLEDGE §2.3 与 DebugInbox 的同样做法）。
   * 没有 seed 的话「隐蔽开关」在真机上就没有可用的开启手段。
   * 内容固定为一小段 JSON，方便 `hdc shell "echo ... > .../files/engine.conf"` 直接覆盖。
   */
  private static seedConf(filesDir: string): void {
    if (filesDir.length === 0) {
      return;
    }
    const path: string = filesDir + '/' + EngineBridge.CONF_NAME;
    try {
      if (fileIo.accessSync(path)) {
        return;
      }
      const conf: EngineConf = { engine: EngineBridge.defaultEnabled() };
      const text: string = JSON.stringify(conf) + '\n';
      const f = fileIo.openSync(path,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC);
      try {
        fileIo.writeSync(f.fd, new util.TextEncoder().encodeInto(text).buffer);
      } finally {
        fileIo.closeSync(f);
      }
      EngineBridge.diag('seed ' + EngineBridge.CONF_NAME + ' = ' + text.trim());
    } catch (e) {
      const err = e as BusinessError;
      EngineBridge.diag('seed ' + EngineBridge.CONF_NAME + ' 失败 code=' + err.code);
    }
  }

  /** 引擎是否已启用（true = 加载 engine-host.html） */
  static isEnabled(): boolean {
    return EngineBridge.enabled;
  }

  /** 开关来源：default / constant / conf，写日志用 */
  static enabledSource(): string {
    return EngineBridge.source;
  }

  /** 当次运行内打开（下一次加载 Web 页生效，不落盘） */
  static enable(): void {
    EngineBridge.enabled = true;
    EngineBridge.source = 'runtime';
    EngineBridge.diag('enable()：本次运行改走 engine-host.html');
  }

  /** 当次运行内关闭（回退旧页面时用，不落盘） */
  static disable(): void {
    EngineBridge.enabled = false;
    EngineBridge.source = 'runtime-off';
    EngineBridge.diag('disable()：本次运行回退 index.html');
  }

  /** 把开关写进 `files/engine.conf`（下次启动生效；供文档/调试用） */
  static persist(on: boolean): boolean {
    if (EngineBridge.filesDir.length === 0) {
      return false;
    }
    const path: string = EngineBridge.filesDir + '/' + EngineBridge.CONF_NAME;
    try {
      if (!on && fileIo.accessSync(path)) {
        fileIo.unlinkSync(path);
        EngineBridge.diag('persist(false)：已删除 ' + EngineBridge.CONF_NAME);
        return true;
      }
      const conf: EngineConf = { engine: on };
      const text: string = JSON.stringify(conf) + '\n';
      const f = fileIo.openSync(path,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC);
      try {
        fileIo.writeSync(f.fd, new util.TextEncoder().encodeInto(text).buffer);
      } finally {
        fileIo.closeSync(f);
      }
      EngineBridge.diag('persist(' + on + ')：已写 ' + EngineBridge.CONF_NAME);
      return true;
    } catch (e) {
      const err = e as BusinessError;
      EngineBridge.diag('persist 失败 code=' + err.code + ' msg=' + err.message);
      return false;
    }
  }

  /**
   * 读 `files/engine.conf`。
   *
   * 任何异常（文件不存在 / JSON 坏了 / 读失败）一律当 false：
   * 装配默认必须是「旧体验」，不能让一个坏配置文件把渲染弄没。
   */
  private static readConf(filesDir: string, fallback: boolean): boolean {
    if (filesDir.length === 0) {
      return fallback;
    }
    const path: string = filesDir + '/' + EngineBridge.CONF_NAME;
    try {
      if (!fileIo.accessSync(path)) {
        return fallback;
      }
      const st = fileIo.statSync(path);
      if (st.size <= 0) {
        return fallback;
      }
      const buf = new ArrayBuffer(st.size);
      const f = fileIo.openSync(path, fileIo.OpenMode.READ_ONLY);
      try {
        fileIo.readSync(f.fd, buf);
      } finally {
        fileIo.closeSync(f);
      }
      const text: string = util.TextDecoder.create('utf-8')
        .decodeToString(new Uint8Array(buf)).trim();
      if (text.length === 0) {
        return fallback;
      }
      const conf: EngineConf = JSON.parse(text) as EngineConf;
      return conf.engine === true;
    } catch (e) {
      const err = e as BusinessError;
      // 写不了日志时不影响返回值（logSink 内部自己兜底）；坏文件按 flavor 默认值处理
      EngineBridge.diag('engine.conf 解析/读取失败，按默认值 ' + fallback + ' 处理 code=' + err.code);
      return fallback;
    }
  }

  // ---- 模型注入 ----

  /**
   * 卡片 → model3.json 的 data URL（所有引用已内联）。
   *
   * 沙箱卡：modelDir = `<rootPrefix>/<入口目录>`；内置卡：modelDir 是 rawfile 相对路径。
   * 与旧的 applyLive2dNow 完全一致（同一个 Live2DLoader），所以两条路径看到的资源一样。
   */
  static buildModelUrl(card: CardInfo, rm: resourceManager.ResourceManager | null): string {
    const entry: string = card.live2d;
    if (entry.length === 0 || entry === 'builtin') {
      throw new Error('这张卡没有可注入的 Live2D 入口（' + (entry.length === 0 ? '空' : entry) + '）');
    }
    const lastSlash: number = entry.lastIndexOf('/');
    const dir: string = lastSlash >= 0 ? entry.substring(0, lastSlash) : '';
    const file: string = lastSlash >= 0 ? entry.substring(lastSlash + 1) : entry;
    const modelDir: string = card.builtin ? dir : (card.rootPrefix + dir);
    return Live2DLoader.buildModelUrl(modelDir, file, rm);
  }

  /**
   * 让宿主页加载一张卡的外观。
   *
   * 两条后端：
   *   - Live2D 卡：内联成 model3.json data URL → `ZiYanHost.loadLive2D`
   *   - PMX/MMD 卡：PMX+贴图+VMD 分块注入 → `ZiYanHost.loadModel({type:'pmx'})`
   *
   * Live2D Core 选择（`Live2DCore.pick`）：rawfile 内置（cloud）→ mods/（开发者模式）→
   * 都没有 → 宿主页显示明确占位提示并返回 `'core-missing'`（**不 throw、不回退旧页面**，
   * 3D / 语音照常）。Core 可用时先把 Core 来源交给宿主页（rawfile 传路径、mods 传文本），
   * 再内联模型并调用 loadLive2D。
   *
   * ⚠️ 页面还没就绪时**必须 throw**：CardSession 会挂 pending，等 onPageEnd/onWebReady
   * 再补一次外观。若这里静默返回，卡就永远停在上一张的模型上（旧路径踩过这个坑）。
   *
   * @returns 'ok' = 已开始加载模型；'core-missing' = 没有可用 Core（已显示占位提示）
   */
  static async loadCard(ctrl: webview.WebviewController, card: CardInfo,
    rm: resourceManager.ResourceManager | null): Promise<string> {
    if (card.isPmx()) {
      // PMX 卡：live2d 字段本来就是空串，入口换成 anim.model
      await EngineBridge.loadPmxCard(ctrl, card);
      return 'ok';
    }
    const pick: CorePick = EngineBridge.corePick(rm);
    if (!pick.available()) {
      // 没有 Core：只显示明确提示，不加载模型、不触发 onError（避免回退到同样没有 Core 的旧页面）
      await EngineBridge.showLive2DNotice(ctrl, Live2DCore.missingMessage());
      EngineBridge.diag('loadCard id=' + card.id + ' core=missing → 已显示占位提示（不加载 Live2D 模型）');
      return 'core-missing';
    }
    let coreText: string = '';
    if (pick.source === CORE_SOURCE_MODS) {
      coreText = Live2DCore.readModsText(pick);
      if (coreText.length === 0) {
        const msg: string = 'Live2D Core 读取失败：请检查 ' + pick.detail()
          + '（文件应可读且为 live2dcubismcore.r5.min.js）';
        await EngineBridge.showLive2DNotice(ctrl, msg);
        EngineBridge.diag('loadCard id=' + card.id + ' core=mods 读取失败 ref=' + pick.ref);
        return 'core-missing';
      }
    }
    // 先注入 Core 来源（页面没就绪时这里就 throw，避免白做一次 10MB 模型内联）
    await EngineBridge.applyCoreToHost(ctrl, pick, coreText);
    const url: string = EngineBridge.buildModelUrl(card, rm);
    const hint: string = card.viewHint.length > 0 ? card.viewHint : 'auto';
    const js: string = '(function(){'
      + 'var h=window.ZiYanHost;'
      + 'if(!h||!h.ready){return "not-ready";}'
      + 'h.loadLive2D({model3Path:' + JSON.stringify(url) + ',viewHint:' + JSON.stringify(hint)
      + '});'
      + 'return "ok";'
      + '})()';
    let res: string = '';
    try {
      res = await ctrl.runJavaScript(js);
    } catch (e) {
      const err = e as BusinessError;
      throw new Error('注入引擎宿主页失败: ' + err.message);
    }
    // ArkWeb 对字符串结果的回传可能是 "ok"，也可能带引号；两种都算成功
    if (res !== 'ok' && res !== '"ok"') {
      throw new Error('引擎宿主页未就绪（' + res + '）');
    }
    EngineBridge.diag('loadCard id=' + card.id + ' url长度=' + url.length + ' hint=' + hint
      + ' core=' + pick.source + ':' + pick.file);
    return 'ok';
  }

  // ---- PMX / MMD（2026-12-12）----

  /** ArkTS → 宿主页的分块大小：1MB 的 base64 片段，单条 runJavaScript 不会太长 */
  private static readonly PMX_CHUNK: number = 1024 * 1024;

  /**
   * 让宿主页加载一张 PMX/MMD 卡。
   *
   * 数据流（和 Live2D 的「一次性 data URL」不同，PMX 要大得多）：
   *   1) PmxLoader 在端侧把 .pmx / 贴图 / .vmd 全部转成 base64 / data URL；
   *   2) 先调一次 **init** 脚本，建立 `window.__ZIYAN_PMX_DATA` 与分块拼接函数；
   *   3) 按 1MB 分块把每份数据 push 进去（顺序拼接，和一次注入等价）；
   *   4) 最后调 `ZiYanHost.loadModel({type:'pmx', baseDir, viewHint, modelName})`，
   *      宿主页从 `__ZIYAN_PMX_DATA` 解 base64 / 解贴图 / 建 PmxAdapter。
   *
   * 为什么分块：实测 Live2D 单条 10.5MB 能过，但 PMX 卡可能是 30MB+（PMX 本体 + 十几张
   * 4096 贴图），单条字符串既慢又容易撞到 ArkWeb 的长度/超时限制。分块让每一条都可重试，
   * 失败点也能定位到具体是 PMX 本体还是第几张图。
   *
   * 失败语义与 loadCard 一致：not-ready → throw（CardSession 挂 pending 等 Web 就绪）；
   * 页面内解码/解析失败 → 宿主页 fatal('load-pmx') → vitsHost.onError('ENGINE:...') → 回退旧页面。
   */
  static async loadPmxCard(ctrl: webview.WebviewController, card: CardInfo): Promise<void> {
    const payload: PmxPayload = PmxLoader.build(card);
    const paths: string[] = [];
    for (let i = 0; i < payload.textures.length; i++) {
      paths.push(payload.textures[i].rel);
    }
    // v3 烘焙文件（rig/expressions/materials/idle/report 的 JSON 文本）随数据槽一起注入；
    // 宿主页解析后传给 PmxAdapter.load(bundle.baked)；空串 = 这张卡没有烘焙数据（引擎回退运行时推断）。
    const initJs: string = '(function(){'
      + 'if(!window.ZiYanHost||!window.ZiYanHost.ready){return "not-ready";}'
      + 'window.__ZIYAN_PMX_DATA={pmx:"",motion:"",idle:"",baseDir:'
      + JSON.stringify(payload.baseDir) + ',tex:[],baked:{rig:'
      + JSON.stringify(payload.bakedRig)
      + ',expressions:' + JSON.stringify(payload.bakedExpressions)
      + ',materials:' + JSON.stringify(payload.bakedMaterials)
      + ',idle:' + JSON.stringify(payload.bakedIdle)
      + ',report:' + JSON.stringify(payload.bakedReport) + '}};'
      + 'window.__ZIYAN_PMX_PATHS=' + JSON.stringify(paths) + ';'
      + 'window.__ZIYAN_PMX_PUSH=function(part,idx,chunk){var d=window.__ZIYAN_PMX_DATA;'
      + 'if(part===0){d.pmx+=chunk;}else if(part===1){d.motion+=chunk;}else if(part===2){d.idle+=chunk;}'
      + 'else{while(d.tex.length<=idx){d.tex.push("");}d.tex[idx]+=chunk;}};'
      + 'return "ok";'
      + '})()';
    const initRes: string = await EngineBridge.runJs(ctrl, initJs, 'PMX 初始化数据槽');
    if (initRes !== 'ok' && initRes !== '"ok"') {
      throw new Error('引擎宿主页未就绪（' + initRes + '）');
    }

    await EngineBridge.pushChunks(ctrl, 0, 0, payload.pmxB64);
    if (payload.motionB64.length > 0) {
      await EngineBridge.pushChunks(ctrl, 1, 0, payload.motionB64);
    }
    if (payload.idleB64.length > 0) {
      await EngineBridge.pushChunks(ctrl, 2, 0, payload.idleB64);
    }
    for (let i = 0; i < payload.textures.length; i++) {
      await EngineBridge.pushChunks(ctrl, 3, i, payload.textures[i].dataUrl);
    }

    const hint: string = card.viewHint.length > 0 ? card.viewHint : 'auto';
    const loadJs: string = '(function(){'
      + 'var h=window.ZiYanHost;if(!h||!h.ready){return "not-ready";}'
      + 'h.loadModel({type:"pmx",baseDir:' + JSON.stringify(payload.baseDir)
      + ',viewHint:' + JSON.stringify(hint)
      + ',modelName:' + JSON.stringify(card.name)
      + ',textures:' + JSON.stringify(paths)
      + ',expressionsMap:' + JSON.stringify(payload.expressionsMap)
      + ',hide:' + JSON.stringify(payload.hide) + '});'
      + 'return "ok";'
      + '})()';
    const res: string = await EngineBridge.runJs(ctrl, loadJs, 'PMX loadModel');
    if (res !== 'ok' && res !== '"ok"') {
      throw new Error('引擎宿主页未就绪（' + res + '）');
    }
    EngineBridge.diag('loadPmxCard id=' + card.id + ' ' + payload.summary() + ' hint=' + hint);
  }

  /** 一条数据按 1MB 分块注入（part: 0=pmx 1=motion 2=idle 3=贴图，idx 是贴图下标） */
  private static async pushChunks(ctrl: webview.WebviewController, part: number, idx: number,
    data: string): Promise<void> {
    let off: number = 0;
    while (off < data.length) {
      const end: number = Math.min(data.length, off + EngineBridge.PMX_CHUNK);
      const chunk: string = data.substring(off, end);
      const js: string = 'window.__ZIYAN_PMX_PUSH(' + part + ',' + idx + ','
        + JSON.stringify(chunk) + ')';
      await EngineBridge.runJs(ctrl, js, 'PMX 分块');
      off = end;
    }
  }

  /**
   * 等待引擎宿主页真正就绪（`window.ZiYanHost.ready === true`）。
   *
   * 为什么需要（真机 bug 2026-12-12）：冷启时 ArkTS 的 WebviewController 不是一开始就绑定
   * 到 Web 组件上的（init() 之前调用 runJavaScript 会报 "must be associated with a Web
   * component"），而宿主页本身也要加载 1~2 秒。以前 PMX 路径「失败就 throw 等 pending 补切」，
   * 但 pending 补切可能撞在页面切换中间（返回 "not-ready"），再也没人重试 → 黑屏。
   * 现在改成在端侧主动轮询到 ready 再注入，外观步骤一次成功（ActivateResult.appearance=ok）。
   *
   * 每次探测都有 1.2s 超时（页面切换期间 runJavaScript 可能既不 resolve 也不 reject），
   * 轮询间隔 200ms，总超时由调用方给。
   */
  static async waitHostReady(ctrl: webview.WebviewController, timeoutMs: number): Promise<void> {
    const budget: number = timeoutMs > 0 ? timeoutMs : 8000;
    const deadline: number = Date.now() + budget;
    let lastError: string = '';
    while (Date.now() < deadline) {
      try {
        const res: string = await EngineBridge.jsWithTimeout(ctrl,
          '!!(window.ZiYanHost&&window.ZiYanHost.ready)', '探测宿主页', 1200);
        if (res === 'true' || res === '"true"') {
          return;
        }
      } catch (e) {
        const err = e as BusinessError;
        lastError = err.message;
      }
      await new Promise<void>((resolve: () => void) => {
        setTimeout(resolve, 200);
      });
    }
    throw new Error('等待 engine-host.html 就绪超时（' + budget + 'ms）'
      + (lastError.length > 0 ? '：' + lastError : ''));
  }

  /**
   * 带超时的 runJavaScript。
   *
   * 真机上「页面正在切换 / controller 未绑定」时，runJavaScript 可能**永远不回调**
   * （既不 resolve 也不 reject），直接 await 会把上层的重试逻辑挂死（pending 被取走、
   * 又没人补回 → 黑屏）。给它一个上限，失败按错误处理，上层还能再试。
   */
  private static jsWithTimeout(ctrl: webview.WebviewController, code: string,
    stage: string, timeoutMs: number): Promise<string> {
    return new Promise<string>((resolve: (v: string) => void, reject: (e: Error) => void) => {
      let settled: boolean = false;
      const timer: number = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        reject(new Error(stage + ' 超时（' + timeoutMs + 'ms）'));
      }, timeoutMs);
      ctrl.runJavaScript(code).then((r: string) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(r);
      }).catch((e: BusinessError) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        reject(new Error(stage + ' 注入失败: ' + e.message));
      });
    });
  }

  /** runJavaScript 的 await 包装：失败统一转成可读错误（带上阶段名），并带超时 */
  private static async runJs(ctrl: webview.WebviewController, code: string, stage: string): Promise<string> {
    return await EngineBridge.jsWithTimeout(ctrl, code, stage, 5000);
  }

  // ---- Live2D Core 查找 / 注入（最终口径 v2） ----

  /** Core 文本注入分块大小（与 PMX 一致取 1MB；230KB 的 Core 通常一条就够） */
  private static readonly CORE_JS_CHUNK: number = 1024 * 1024;

  /**
   * 解析当前应使用的 Live2D Core。
   *
   * 查找顺序与门控在 `Live2DCore.pick`（唯一真源）：
   *   rawfile 内置（仅 cloud flavor）→ mods/（仅开发者模式开启）→ 都没有。
   */
  static corePick(rm: resourceManager.ResourceManager | null): CorePick {
    return Live2DCore.pick(rm, EngineBridge.filesDir, DevMode.isOn());
  }

  /**
   * 把选中的 Core 交给宿主页。
   *
   *   - rawfile 内置：传 `{type:'path', path:'./lib/live2dcubismcore.r5.min.js'}`，宿主页自己
   *     `<script>` 加载（云版/开源版路径，不经过 ArkTS 读文件）；
   *   - mods 用户 Core：ArkTS 读出文本（~230KB）→ 按 1MB 分块推进
   *     `window.__ZIYAN_CORE_PARTS` → 宿主页 `setCoreSource({type:'text', ...})`。
   *     浏览器页无法直接 fetch 沙箱/公共目录文件，所以必须走文本注入。
   *
   * 失败语义：页面未就绪 → throw（CardSession 挂 pending 等 Web 就绪重试）。
   */
  private static async applyCoreToHost(ctrl: webview.WebviewController, pick: CorePick,
    coreText: string): Promise<void> {
    if (pick.source === CORE_SOURCE_RAW) {
      const js: string = '(function(){'
        + 'var h=window.ZiYanHost;if(!h||!h.ready){return "not-ready";}'
        + 'if(typeof h.setCoreSource!=="function"){return "no-api";}'
        + 'var ok=h.setCoreSource({type:"path",path:' + JSON.stringify(pick.url) + '});'
        + 'return ok?"ok":"bad";'
        + '})()';
      const res: string = await EngineBridge.runJs(ctrl, js, 'Live2D Core 路径');
      if (res !== 'ok' && res !== '"ok"') {
        throw new Error('引擎宿主页未就绪或 Core 路径设置失败（' + res + '）');
      }
      EngineBridge.diag('core: rawfile ' + pick.file + ' → ' + pick.url);
      return;
    }
    if (pick.source !== CORE_SOURCE_MODS || coreText.length === 0) {
      throw new Error('Live2D Core 来源无效（' + pick.source + '）');
    }
    // 1) 初始化分块槽（与 PMX 的 __ZIYAN_PMX_DATA 同一套「init + 分块 push + 收尾」思路）
    const initJs: string = '(function(){'
      + 'if(!window.ZiYanHost||!window.ZiYanHost.ready){return "not-ready";}'
      + 'window.__ZIYAN_CORE_PARTS=[];'
      + 'window.__ZIYAN_CORE_PUSH=function(c){window.__ZIYAN_CORE_PARTS.push(c);};'
      + 'return "ok";'
      + '})()';
    const initRes: string = await EngineBridge.runJs(ctrl, initJs, 'Live2D Core 初始化数据槽');
    if (initRes !== 'ok' && initRes !== '"ok"') {
      throw new Error('引擎宿主页未就绪（' + initRes + '）');
    }
    // 2) 按 1MB 分块推文本（JSON.stringify 负责转义，单条字符串不会过长）
    let off: number = 0;
    while (off < coreText.length) {
      const end: number = Math.min(coreText.length, off + EngineBridge.CORE_JS_CHUNK);
      const chunk: string = coreText.substring(off, end);
      const pushRes: string = await EngineBridge.runJs(ctrl,
        'window.__ZIYAN_CORE_PUSH(' + JSON.stringify(chunk) + ')', 'Live2D Core 分块');
      if (pushRes !== 'ok' && pushRes !== '"ok"') {
        throw new Error('Live2D Core 分块注入失败（' + pushRes + '）');
      }
      off = end;
    }
    // 3) 收尾：合并文本并设为宿主页当前 Core 来源（不再经过 ArkTS 序列化整段文本）
    const finalJs: string = '(function(){'
      + 'var h=window.ZiYanHost;if(!h||!h.ready){return "not-ready";}'
      + 'if(typeof h.setCoreSource!=="function"){return "no-api";}'
      + 'var parts=window.__ZIYAN_CORE_PARTS||[];var t=parts.join("");'
      + 'window.__ZIYAN_CORE_PARTS=null;window.__ZIYAN_CORE_PUSH=null;'
      + 'var ok=h.setCoreSource({type:"text",text:t,label:' + JSON.stringify(pick.file) + '});'
      + 'return ok?"ok":"bad";'
      + '})()';
    const finalRes: string = await EngineBridge.runJs(ctrl, finalJs, 'Live2D Core 注入');
    if (finalRes !== 'ok' && finalRes !== '"ok"') {
      throw new Error('引擎宿主页未就绪或 Core 注入失败（' + finalRes + '）');
    }
    EngineBridge.diag('core: mods ' + pick.file + ' 注入 ' + coreText.length + ' 字符（1MB 分块）');
  }

  /**
   * 让宿主页显示 Live2D 不可用占位（Core 缺失/读取失败）。
   *
   * 只走宿主页 `showLive2DNotice`（非致命，不触发 onError/回退），3D 与语音仍可用；
   * 页面未就绪时 throw，等 Web 就绪后由 pending 外观补切重新显示。
   */
  private static async showLive2DNotice(ctrl: webview.WebviewController, message: string): Promise<void> {
    const js: string = '(function(){'
      + 'var h=window.ZiYanHost;if(!h||!h.ready){return "not-ready";}'
      + 'if(typeof h.showLive2DNotice!=="function"){return "no-api";}'
      + 'h.showLive2DNotice(' + JSON.stringify(message) + ');'
      + 'return "ok";'
      + '})()';
    const res: string = await EngineBridge.runJs(ctrl, js, 'Live2D 占位提示');
    if (res !== 'ok' && res !== '"ok"') {
      throw new Error('引擎宿主页未就绪（' + res + '）');
    }
    EngineBridge.diag('live2d unavailable notice: ' + message);
  }

  // ---- 每帧/每句参数 ----

  /** 推送部分参数（只覆盖传了的键，其余保持宿主页当前值） */
  static setParams(ctrl: webview.WebviewController, p: EngineParams): void {
    if (!EngineBridge.enabled) {
      return;
    }
    const parts: string[] = [];
    if (p.mouthOpen !== undefined) {
      parts.push('"mouthOpen":' + EngineBridge.num(p.mouthOpen));
    }
    if (p.eyeBlink !== undefined) {
      parts.push('"eyeBlink":' + EngineBridge.num(p.eyeBlink));
    }
    if (p.lookX !== undefined) {
      parts.push('"lookX":' + EngineBridge.num(p.lookX));
    }
    if (p.lookY !== undefined) {
      parts.push('"lookY":' + EngineBridge.num(p.lookY));
    }
    if (p.mood !== undefined) {
      parts.push('"mood":' + JSON.stringify(p.mood));
    }
    if (parts.length === 0) {
      return;
    }
    EngineBridge.js(ctrl, 'window.ZiYanHost&&window.ZiYanHost.setParams({'
      + parts.join(',') + '});');
  }

  /** 情绪（angry / shy / happy / sad / neutral），与旧路径的 moodOf 同一套取值 */
  static setMood(ctrl: webview.WebviewController, mood: string): void {
    if (!EngineBridge.enabled) {
      return;
    }
    const p: EngineParams = { mood: mood };
    EngineBridge.setParams(ctrl, p);
  }

  /**
   * 一次性推整段口型包络（每格 0..1），由宿主页按 performance.now() 自推进。
   * 数据源就是 `Index.computeEnvelope()` 的结果，不另造一套。
   */
  static pushLipSync(ctrl: webview.WebviewController, env: number[], stepMs: number): void {
    if (!EngineBridge.enabled || env.length === 0) {
      return;
    }
    const step: number = stepMs > 0 ? stepMs : 20;
    EngineBridge.js(ctrl, 'window.ZiYanHost&&window.ZiYanHost.startLipSync('
      + JSON.stringify(env) + ',' + step + ');');
  }

  static stopLipSync(ctrl: webview.WebviewController): void {
    if (!EngineBridge.enabled) {
      return;
    }
    EngineBridge.js(ctrl, 'window.ZiYanHost&&window.ZiYanHost.stopLipSync();');
  }

  /** 尺寸变化（宿主页自己也会监听 window.resize，这里给 ArkTS 主动纠正的机会） */
  static resize(ctrl: webview.WebviewController, w: number, h: number, dpr: number): void {
    if (!EngineBridge.enabled || w <= 0 || h <= 0) {
      return;
    }
    const d: number = dpr > 0 ? dpr : 1;
    EngineBridge.js(ctrl, 'window.ZiYanHost&&window.ZiYanHost.resize('
      + Math.round(w) + ',' + Math.round(h) + ',' + EngineBridge.num(d) + ');');
  }

  /** 当前渲染统计（宿主页内部记账，ArkTS 只做转发/日志用） */
  static stats(ctrl: webview.WebviewController): void {
    if (!EngineBridge.enabled) {
      return;
    }
    EngineBridge.js(ctrl, 'window.ZiYanHost&&window.ZiYanHost.stats();');
  }

  // ---- 内部 ----

  /** 执行一段注入脚本；失败只写日志，不打断调用方（渲染失败最终由页面回 onError 上报） */
  private static js(ctrl: webview.WebviewController, code: string): void {
    try {
      ctrl.runJavaScript(code).then((_: string) => {
        return;
      }).catch((e: BusinessError) => {
        EngineBridge.diag('runJavaScript 失败: ' + e.message);
      });
    } catch (e) {
      const err = e as BusinessError;
      EngineBridge.diag('runJavaScript 抛错: ' + err.message);
    }
  }

  /** 数字转字符串：最多 3 位小数，避免把 0.30000000000000004 这种推给网页 */
  private static num(v: number): string {
    if (!Number.isFinite(v)) {
      return '0';
    }
    return (Math.round(v * 1000) / 1000).toString();
  }

  private static diag(msg: string): void {
    if (EngineBridge.logSink !== null) {
      EngineBridge.logSink('engine: ' + msg);
    }
  }
}
