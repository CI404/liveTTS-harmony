import { webview } from '@kit.ArkWeb';
import { router } from '@kit.ArkUI';
import { resourceManager } from '@kit.LocalizationKit';
import { promptAction } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';
import { reminderAgentManager } from '@kit.BackgroundTasksKit';
import { notificationManager } from '@kit.NotificationKit';
import { abilityAccessCtrl, common, Permissions } from '@kit.AbilityKit';
import { fileIo, picker, fileUri } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { VitsEngine, SynthResult, ModelMeta } from '../services/VitsEngine';
import { G2P, G2PResult } from '../services/G2P';
import { CardLanguage } from '../services/CardLanguage';
import { CardManager, CardInfo, ResourceDir } from '../services/CardManager';
import { CardSession, CardSessionDeps, VoiceLoadResult, ActivateResult, LineEntry, LineTable, StepState } from '../services/CardSession';
import { PersonaEngine, PersonaReply, IntentGuess } from '../services/PersonaEngine';
import { PersonaBridge } from '../services/PersonaBridge';
import { Live2DLoader } from '../services/Live2DLoader';
import { Live2DLibrary, Live2DSyncResult } from '../services/Live2DLibrary';
import { EngineBridge } from '../services/EngineBridge';
import { InferenceMode } from '../services/InferenceMode';
import { CloudTools, CloudToolChatResult } from '../services/CloudTools';
import { CloudLlmEngine } from '../services/CloudLlmEngine';
import { DevMode } from '../services/DevMode';
import { Live2DCore, CorePick } from '../services/Live2DCore';
import { SpeechInput } from '../services/SpeechInput';
import { IntentRouter, Intent, RouteResult, jaHour, jaMinute, jaNum } from '../services/IntentRouter';
import { AssistantExt, ExtResult } from '../services/AssistantExt';
import { DebugInbox } from '../services/DebugInbox';
import { TtsText } from '../services/TtsText';
import { DiagLog } from '../services/DiagLog';
import { MemoryGuard, MemorySnapshot } from '../services/MemoryGuard';
import { MemoryStore, MemoryData, MemoryFact } from '../services/MemoryStore';
import { CardHistory } from '../services/CardHistory';
import { CardState, CardStateData } from '../services/CardState';
import { Diary, DiaryDay } from '../services/Diary';
import { Proactive, ProactiveUtterance, ProactiveWeatherInfo } from '../services/Proactive';
import { NLReminder, ReminderHandleResult } from '../services/NLReminder';
import * as npuProbe from 'libnpuprobe.so';
import { AppColors } from '../theme/AppTheme';
import { AppPaths } from '../services/AppPaths';
import { PrivacyConsent } from '../services/PrivacyConsent';
import { PrivacyGate } from '../components/PrivacyGate';

// ============================================================================
// 常量
// ============================================================================

/** 轻点时按部位挑台词的候选 key（按优先级） */
const KEYS_HEAD: string[] = ['tap_head', 'hello', 'wait', 'good'];
const KEYS_BODY: string[] = ['tap_body', 'ready', 'thanks', 'bye'];
/**
 * 长按**失败兜底**（LLM 超时/失败/热档拒绝时）走台词库的候选 key（按优先级）。
 *
 * 正常长按仍然走 LLM 生成（产品初衷：贴人设的临场反应）；
 * 台词库只在失败时兜底：`longpress_head/body`（为卡作者预留）
 *       → `tap_head/body`（HK416 这两条正是摸头/摸身的反应）
 *       → 卡内任意台词（pickLine）
 *       → 内置通用短句（卡没有 lines.json，如部分 PMX 卡；见 builtinFallbackLine）。
 */
const KEYS_LONG_HEAD: string[] = ['longpress_head', 'tap_head'];
const KEYS_LONG_BODY: string[] = ['longpress_body', 'tap_body'];

// ---- 气泡/TTS 同步参数（2026-12-14；2026-12-15 语义纠正）----
// 语义铁律：**气泡跟随语音延长，绝不提前结束语音**。
//   - 唯一真相 = VitsEngine.play 的完成事件（onComplete / Promise resolve）；
//     有语音时气泡必须一直显示到语音播完，不允许任何「最大时长 / 兜底超时」提前隐藏气泡，
//     更不允许超时路径去 interrupt/stop/requestStop 截断语音。
//   - 文本长度估算只用于「没有语音可对齐」的兜底：无语音卡 / voice=skipped 且无引擎 /
//     合成失败 / 内容在语音播完后才补上（此时已无语音在播）。
const BUBBLE_FALLBACK_MIN_MS: number = 2000;
const BUBBLE_FALLBACK_CHAR_MS: number = 180;
const BUBBLE_FALLBACK_MAX_MS: number = 20000;
/** 语音播放结束后稍等一点再收气泡（避免尾音刚停就闪没） */
const BUBBLE_AUDIO_END_GRACE_MS: number = 150;

// ---- 2026-12-17 R2 偶发 native 崩溃加固（详见 docs/CRASH_RCA_2026-12-17.md）----
// faultlog 显示崩在 ArkUI 主线程 rerender 的 TextModelNG::SetTextColor（Index.ets:4253 →
// TopBar 的 Text(this.cardName).fontColor(Theme.textMain)），不是 VITS/CEF。
// 触发窗口：从角色卡页 router.back() 时 StageManager::PopPage 先同步 FirePageShow（onPageShow），
// 再 StartTransition 播默认 450ms 的 POP 转场（page_pattern.cpp DEFAULT_ANIMATION_DURATION）。
// 以前 onPageShow 里同步改 cardName/probeText 并立刻起 VITS init（主线程阻塞 ~300ms），
// 被标脏的 Text 要等下一帧 FlushVsync 才 updateFunc，正好落在「两张页面同时在树上」的转场窗口。
// 现在：改状态/切卡的工作推迟到转场结束（450ms）+ 30ms 余量之后，并用 pageShowSeq 代次守卫。
const PAGE_SETTLE_MS: number = 480;
/** 同步关键标记：写 HiLog（同步、崩溃时随 faultlog 的 hilog 尾巴落盘），不写文件、不刷 diag 缓冲 */
const RCA_DOMAIN: number = 0x0001;
const RCA_TAG: string = 'LiveTTS.rca';

/**
 * 注入 Web 页的气泡接管脚本（**不改** engine-host.html / app.js）。
 *
 * 根因：两个 Web 页的 showBubble 都固定 `setTimeout(..., 4200)` 后自动加 `.hidden`，
 * 与语音时长无关 —— 长句/多句连播时气泡先消失、声音还在说。
 *
 * 做法：把 window.vits.say/sayBi/sayAccum 包一层，只在它们调用 showBubble 的同步期间
 * 丢弃那个 4200ms 定时器（其它 setTimeout 完全不受影响），改由 ArkTS 按 TTS 播放结束
 * 事件调用 `window.__bubbleTts.hide()`。页面重载后脚本会由 onPageEnd/onWebReady 与
 * 每次 bubbleBi/bubbleAccum 重新注入（脚本自身幂等）。
 */
const BUBBLE_SYNC_JS: string = `(function () {
  var W = window;
  if (W.__bubbleTts && W.__bubbleTts.installed) { return; }
  var inShow = false;
  var origSetTimeout = W.setTimeout;
  W.setTimeout = function (fn, ms) {
    if (inShow && ms === 4200) { return 0; }
    return origSetTimeout.apply(W, arguments);
  };
  var wrap = function (fn) {
    if (typeof fn !== 'function') { return fn; }
    return function () {
      inShow = true;
      try { return fn.apply(this, arguments); } finally { inShow = false; }
    };
  };
  var v = W.vits;
  if (v) {
    v.say = wrap(v.say);
    v.sayBi = wrap(v.sayBi);
    v.sayAccum = wrap(v.sayAccum);
  }
  W.__bubbleTts = {
    installed: true,
    hide: function () {
      var el = document.getElementById('bubble');
      if (el && el.classList) { el.classList.add('hidden'); }
      var t = document.getElementById('bubble-text');
      if (t) {
        t.removeAttribute('data-main');
        t.textContent = '';
      }
      return true;
    },
    visible: function () {
      var el = document.getElementById('bubble');
      return !!(el && el.classList && !el.classList.contains('hidden'));
    }
  };
})();`;

// 内置卡的语音模型路径不再是 Index 的常量：它跟着切换入口搬进了
// CardSession.BUILTIN_META —— 「哪张卡、用哪个模型」只留一处定义。
// 2026-12-12：内置卡（HK416）已改为导入 `.lcard`，该常量现在就是**空串**
// （空壳占位），见 CardSession.BUILTIN_META 的注释。

/**
 * 视觉设计令牌（本页别名）。
 *
 * 颜色唯一真源在 `theme/AppTheme.ets`：这里只保留 `Theme.xxx` 别名，页面里不再写裸色值。
 * 2026-12-14 华为应用市场色彩验收后清理：原先每个页面各抄一份，改主题必然漏页。
 * btn/radius 是本页自有的布局令牌，仍在本地维护。
 */
class Theme {
  static readonly bg: string = AppColors.bg;
  static readonly panel: string = AppColors.panel;
  static readonly panelSoft: string = AppColors.panelSoft;
  static readonly accent: string = AppColors.accent;
  static readonly accentDeep: string = AppColors.accentDeep;
  static readonly gold: string = AppColors.gold;
  static readonly warn: string = AppColors.warn;
  static readonly danger: string = AppColors.danger;
  static readonly onAccent: string = AppColors.onAccent;
  static readonly textMain: string = AppColors.textMain;
  static readonly textSub: string = AppColors.textSub;
  static readonly textDim: string = AppColors.textDim;
  /** 悬浮在 Live2D 画面上的状态条底（90% 不透明，叠纯白画面也够对比度） */
  static readonly overlay: string = AppColors.overlay;
  /** 圆形按钮直径 */
  static readonly btn: number = 40;
  /** 圆角 */
  static readonly radius: number = 20;
}

// ============================================================================
// 类型
// ============================================================================

// 台词库类型（LineEntry / LineTable）已随切换入口收敛到 services/CardSession.ets。
// 为什么搬：一次切卡会同时换 engine / g2p / lines（同一套声音），
// 类型跟着入口走，免得 Index 和 CardSession 各养一份形状、改一边忘一边。

/**
 * 冷启前「偷看」运行时 card.json 的最小结构（只看 anim.model 有没有值）。
 *
 * 为什么需要：PMX/MMD 卡只有 engine-host.html 能渲染。Web 组件的 src 在**创建后**
 * 再改（@State 变更）在真机上并不可靠（2026-12-12 实测：onPageEnd 都走完了也没加载
 * 新页面，结果就是黑屏）。所以必须在 Web 组件创建之前就知道「这张激活卡要不要 3D 引擎」。
 */
interface CardJsonAnimProbe {
  model?: string;
}
interface CardJsonProbe {
  anim?: CardJsonAnimProbe;
}

// ============================================================================
// VitsHost：业务逻辑（与 UI 解耦，UI 只负责画和转发事件）
// ============================================================================

/**
 * 把「语音合成 + 人格模型 + 语音输入」这些能力包成一个对象，
 * 通过 `javaScriptProxy` 暴露给 Web 层（Live2D 页面调用 onTap/onLongPress）。
 *
 * 所有方法都不碰 UI，只改 `lastInfo` 并回调 `onStatus`，UI 自己决定怎么显示。
 */
class VitsHost {
  controller: webview.WebviewController | null = null;
  engine: VitsEngine | null = null;
  g2p: G2P | null = null;
  /** 当前角色卡语言（ja / zh / 空串=不限）：LLM 输出槽位守卫 + TTS 闸门 + 计数 */
  cardLang: string = '';
  /**
   * 当前角色卡 id（2026-12-15）：记忆 / 状态 / 历史 / 日记全部按它分目录落盘
   * （`<filesDir>/cards/<cardId>/…`）。切卡时由 Index.activateCard 最先更新；
   * 空串 = 还没有卡（此时不读写任何 per-card 数据）。
   */
  cardId: string = '';
  /** 本卡数据（记忆/状态/历史/日记）落盘后回调 Index 刷新首页标签与面板（可为 null） */
  onCardDataChanged: (() => void) | null = null;
  /** 运行时累计：LLM 输出槽位不合规次数（只记原因码与计数，不记原文） */
  langMismatch: number = 0;
  persona: PersonaEngine | null = null;
  /**
   * 云端对话引擎（cloud flavor 专属；本实例在 local flavor 下也只是一个空壳对象，不初始化、不联网）。
   * 仅当 `cloudRouteActive()`（cloud flavor + 联网模式 + CloudLlmEngine.ready()）时才被调用；
   * 失败/超时由引擎自动回落 `persona`（PersonaEngine）。
   */
  cloudLlm: CloudLlmEngine = new CloudLlmEngine();
  speech: SpeechInput = new SpeechInput();
  cards: CardManager | null = null;

  lines: LineEntry[] = [];
  speakerId: number = 0;
  filesDir: string = '';
  ctx: common.Context | null = null;

  /**
   * 是否走新引擎宿主页（engine-host.html）。
   *
   * 为什么 VitsHost 也要一份：口型/情绪的推送在 playWithLipSync（属于 VitsHost），
   * 那里必须知道收件人是 window.vits（旧页面）还是 window.ZiYanHost（新引擎）。
   * 真源在 EngineBridge.isEnabled()，Index 在 aboutToAppear / 回退时同步过来。
   */
  engineOn: boolean = false;

  lastInfo: string = '';
  onStatus: ((s: string) => void) | null = null;

  /** 上一次的输入文本与时间：同一句话 3 秒内重复触发直接忽略（防误触/语音重复识别） */
  private lastInput: string = '';
  private lastInputAt: number = 0;

  /** 有任务在跑（生成或播放），用于防重入 */
  private busy: boolean = false;

  /**
   * 实验开关 A：流式生成（边生成边说）。
   * 默认开。关掉可对比「等全部生成完再说」的旧行为（日志里有 first= 首句延迟）。
   */
  useStreaming: boolean = true;

  /**
   * speakText 的串行链。
   *
   * 为什么必须串行：流式生成会连续触发多次 onSentence（一句一次），
   * 而 VitsEngine 底层是 MindSpore Lite 的 context，**不是线程安全的**。
   * 实测：Qwen3.5 一次吐 56 token 会触发 3~4 句，并发合成直接把 App 弄崩。
   *
   * 用 Promise 链而不是互斥锁：后面的话要排队等前面的播完，而不是被丢弃。
   */
  private speakChain: Promise<void> = Promise.resolve();

  // ---- 气泡/TTS 同步状态（见 docs/BUBBLE_TTS_SYNC.md）----
  /** 语音任务代次：打断/切卡/隐藏页面时 ++，旧任务回调不得再改气泡或继续播音 */
  private speechEpoch: number = 0;
  private bubbleVisible: boolean = false;
  private bubbleToken: number = 0;
  private bubbleShownAt: number = 0;
  private bubbleHideTimer: number = -1;
  /** 已进入 speakText 串行链、尚未结束的语音段数（含排队） */
  private bubblePending: number = 0;
  /** 进行中的流式生成轮数：>0 时不因单句播完而隐藏（多句连播不闪） */
  private bubbleStreamHolds: number = 0;
  private bubbleChars: number = 0;
  private bubbleAccumJa: string = '';
  private bubbleLastHadAudio: boolean = false;
  private bubbleNoAudioContent: boolean = false;
  private pageHidden: boolean = false;

  /** 诊断日志（VitsHost 版）：写文件而不是 probeText；2026-12-14 起异步批量写 */
  logDiag(msg: string): void {
    if (this.ctx === null) {
      return;
    }
    DiagLog.write(this.ctx.filesDir, msg);
  }

  /**
   * 记一次「角色语言 ↔ LLM 输出槽位」不合规（2026-12-15）。
   * 只写原因码 / 角色语言 / 累计次数，**绝不写原文**（日志可能被导出）。
   */
  private noteLangMismatch(where: string, reason: string): void {
    this.langMismatch++;
    this.logDiag('langMismatch: where=' + where + ' lang=' + (this.cardLang.length > 0 ? this.cardLang : '-') +
      ' reason=' + reason + ' count=' + this.langMismatch);
  }

  // ---- 角色卡上下文（2026-12-15）：长程记忆 / 最近对话 / 状态 / 日记 ----

  /** 当前卡的记忆注入段（没有记忆返回空串 → 调用方不注入；硬上限见 MemoryStore） */
  memoryBlockFor(cardId: string): string {
    if (cardId.length === 0 || this.filesDir.length === 0) {
      return '';
    }
    try {
      return MemoryStore.promptBlock(this.filesDir, cardId);
    } catch (e) {
      return '';
    }
  }

  /** 当前卡的最近对话注入段（没有历史返回空串） */
  historyBlockFor(cardId: string): string {
    if (cardId.length === 0 || this.filesDir.length === 0) {
      return '';
    }
    try {
      return CardHistory.promptBlock(this.filesDir, cardId);
    } catch (e) {
      return '';
    }
  }

  /**
   * 把当前卡的记忆 / 最近对话写进本地人格引擎的 user 前缀（不碰 system / warm 快照）。
   * 每次对话前、切卡后、删除记忆后调用，保证下一轮立即用上最新（且只属于本卡的）上下文。
   */
  syncPersonaCardContext(): void {
    const p: PersonaEngine | null = this.persona;
    if (p === null) {
      return;
    }
    p.setCardContext(this.memoryBlockFor(this.cardId), this.historyBlockFor(this.cardId));
  }

  /**
   * 云端 system prompt = 本卡当前人格（人格页覆盖 > 默认）+ 本卡记忆段 + 本卡最近对话。
   * CloudLlmEngine 是只读依赖：只通过它的公开 setSystemPrompt 注入（本函数不改 Cloud 文件）。
   */
  cloudPersonaForCard(): string {
    const ov: string = (AppStorage.get<string>('personaOverride') ?? '') as string;
    let out: string = ov.length > 0 ? ov : PersonaEngine.DEFAULT_PROMPT;
    const mem: string = this.memoryBlockFor(this.cardId);
    const his: string = this.historyBlockFor(this.cardId);
    if (mem.length > 0) {
      out += '\n\n' + mem;
    }
    if (his.length > 0) {
      out += '\n\n' + his;
    }
    return out;
  }

  /**
   * 记忆被删除 / 切卡 / 人格重载后刷新两套 prompt 上下文（下一轮立即生效）。
   * 只读调用 CloudLlmEngine.setSystemPrompt（不初始化、不联网）。
   */
  refreshPromptContext(): void {
    this.syncPersonaCardContext();
    try {
      this.cloudLlm.setSystemPrompt(this.cloudPersonaForCard());
    } catch (e) { /* 云端通道不可用时不影响本地 */ }
  }

  /**
   * 一轮对话完成后异步落盘：本卡最近对话 + 记忆抽取/滚动摘要 + 日记 + 状态（affinity/talkCount）。
   *
   * 为什么 setTimeout(0)：抽取/落盘是同步小文件 I/O（毫秒级），但绝不能在流式/播报的关键路径里做；
   * 让出当前回调后再做，首句与气泡完全不受影响。
   * 为什么显式传 cardId：如果用户在回复途中切了卡，本轮仍写回**发起时的那张卡**，不串到新卡。
   */
  private scheduleRemember(cardId: string, userText: string, replyJa: string, replyZh: string,
    mood: string): void {
    if (cardId.length === 0 || this.filesDir.length === 0) {
      return;
    }
    const fs: string = this.filesDir;
    setTimeout((): void => {
      try {
        const assistant: string = replyZh.length > 0 ? replyZh : replyJa;
        CardHistory.append(fs, cardId, userText, assistant);
        MemoryStore.rememberTurn(fs, cardId, userText);
        Diary.addTurn(fs, cardId, userText);
        CardState.recordTalk(fs, cardId, mood);
        this.logDiag('carddata: saved card=' + cardId + ' talk=' + userText.length + ' chars'
          + ' facts=' + MemoryStore.load(fs, cardId).facts.length);
        // 只有当前展示的还是这张卡时才刷新 UI（旧卡数据写盘但不影响新卡界面）
        if (cardId === this.cardId && this.onCardDataChanged !== null) {
          this.onCardDataChanged();
        }
      } catch (e) { /* 记忆/日记落盘失败不影响对话 */ }
    }, 0);
  }

  /**
   * 本地对话的输出槽位守卫：校验 → 不合规则用纠偏提示重试一次 → 仍不合规用本地模板回复。
   * 只在角色语言为 ja/zh 时生效；other/空串一律放行。
   */
  private async guardAndRepairReply(userText: string, reply: PersonaReply, zhText: string,
    requireRight: boolean, canRetry: boolean): Promise<PersonaReply> {
    const lang: string = this.cardLang;
    const why: string = CardLanguage.guardReply(lang, reply.ja, zhText, requireRight);
    if (why.length === 0) {
      return reply;
    }
    this.noteLangMismatch('llm', why);
    if (canRetry && this.persona !== null && this.persona.isReady()) {
      try {
        const retry: PersonaReply = await this.persona.chat(userText + CardLanguage.retryHint(lang));
        let rz: string = retry.zh;
        if (rz.length === 0) {
          try {
            rz = await this.persona.translate(retry.ja);
          } catch (e) { /* 翻不出来就让守卫按缺右槽处理 */ }
        }
        const why2: string = CardLanguage.guardReply(lang, retry.ja, rz, requireRight);
        if (why2.length === 0) {
          return retry;
        }
        this.noteLangMismatch('llm-retry', why2);
      } catch (e) { /* 重试失败 → 走模板 */ }
    }
    const fb: PersonaReply = {
      ja: CardLanguage.fallbackLeft(lang),
      zh: CardLanguage.fallbackRight(lang)
    };
    return fb;
  }

  /**
   * 实验开关 B：只生成日语 + 独立翻译模型。
   * 默认关。开启后主生成 token 减半（decode 减半），中文靠 translate() 补。
   */
  splitTranslate: boolean = false;

  // ---- Web 层回调 ----

  /** Web（Live2D）真正就绪的回调，由 Index 在 boot 里注册。
   *  为什么用它而不用 onPageEnd：WebviewController 只有在 Web 组件实例化并注入后可用，
   *  而 boot（aboutToAppear）时它还没好 —— 实测 onPageEnd 也靠不住，但 Web 侧主动回调 onReady 是确定会到的。 */
  onWebReady: (() => void) | null = null;

  /** 新引擎宿主页报致命错误时的回调（Index 用它自动回退旧页面）。旧页面不会触发。 */
  onEngineFail: ((reason: string) => void) | null = null;

  onReady(): void {
    this.report('已就绪');
    if (this.onWebReady !== null) {
      this.onWebReady();
    }
  }

  onError(code: string): void {
    // 兜底：老版本 app.js 会用 onError 通道回传成功信号（reload-ok），别当成错误
    if (code === 'reload-ok') {
      return;
    }
    // 新引擎宿主页（engine-host.html）的失败通道：'ENGINE:<stage>:<原因>'。
    // 引擎是可选后端：它挂掉必须自动回退旧页面，而不是让用户对着错误页面。
    // 回退后 pending 外观由 onPageEnd / onWebReady 补（CardSession 独占那份状态）。
    if (code.startsWith('ENGINE:')) {
      if (this.onEngineFail !== null) {
        this.onEngineFail(code);
      }
      return;
    }
    this.report('渲染出错: ' + code);
    if (this.ctx !== null) {
      DiagLog.write(this.ctx.filesDir, 'WEB-ERROR ' + code);
    }
  }

  /**
   * 宿主页的**非致命诊断**通道（`vitsHost.onDiag`，2026-12-13 新增）。
   *
   * 为什么不能复用 onError：onError 是「引擎挂了 → 回退旧页面」的语义，
   * 而 PMX 的贴图报告 / 本帧提交统计是**正常渲染时**也要回读的数据（真机排障唯一可靠通道：
   * `hdc shell cat .../files/diag.log`）。把它塞进 onError 会误触发回退。
   *
   * 前缀固定 `web-diag`，方便 `grep web-diag diag.log` 单独看渲染侧数据。
   */
  onDiag(msg: string): void {
    if (msg.length === 0) {
      return;
    }
    // 宿主页可能一次吐几百字符；截到 900 字，避免一行日志把 diag.log 刷爆
    const line: string = msg.length > 900 ? msg.substring(0, 900) + '…' : msg;
    this.logDiag('web-diag ' + line);
  }

  /** 轻点角色：播一句台词（即时，不走 LLM） */
  onTap(zone: string): void {
    this.speak(zone);
  }

  /** 长按角色：LLM 临场反应（贴人设）；仅 LLM 失败/超时/热档拒绝时兜底台词库 */
  onLongPress(zone: string): void {
    this.speakWithLLM(zone);
  }

  // ---- 语音输入 ----

  /**
   * 申请麦克风权限。
   *
   * `ohos.permission.MICROPHONE` 属于 user_grant —— 光在 module.json5 声明不够，
   * 必须在运行时弹窗让用户点「允许」，否则录音直接失败。
   */
  async ensureMic(): Promise<boolean> {
    if (this.ctx === null) {
      return false;
    }
    try {
      const at = abilityAccessCtrl.createAtManager();
      const perms: Permissions[] = ['ohos.permission.MICROPHONE'];
      const res = await at.requestPermissionsFromUser(this.ctx, perms);
      return res.authResults.length > 0 && res.authResults[0] === 0;
    } catch (e) {
      const err = e as BusinessError;
      this.report('申请麦克风权限失败: ' + err.message);
      return false;
    }
  }

  /** 开始录音识别（再调一次 stopVoice 结束） */
  async startVoice(): Promise<void> {
    // 手动停止路径：开始录音前先停掉正在播的语音并清气泡（否则麦克风会收到角色自己的声音）
    this.interruptSpeech('start-voice');
    try {
      const ok: boolean = await this.ensureMic();
      if (!ok) {
        this.report('需要麦克风权限才能语音输入');
        return;
      }
      if (!this.speech.isReady()) {
        this.report('语音识别初始化中…');
        this.report(await this.speech.init());
      }
      this.report('请说话…（再点一次结束）');
      await this.speech.start((t: string, final: boolean) => {
        if (t.length > 0) {
          this.report('识别中: ' + t);
        }
      });
    } catch (e) {
      const err = e as BusinessError;
      this.report('语音输入失败: ' + err.message);
    }
  }

  /** 结束录音并把识别结果送去对话 */
  async stopVoice(): Promise<void> {
    try {
      const text: string = await this.speech.stop();
      if (text.length === 0) {
        this.report('（没听清）');
        return;
      }
      this.report('听到「' + text + '」');
      await this.chat(text);
    } catch (e) {
      const err = e as BusinessError;
      this.report('识别失败: ' + err.message);
    }
  }

  // ---- 对话 ----

  /**
   * 文字对话：先意图路由（零延迟），再人格模型。
   *
   * 分三层，从快到慢：
   *  1. 意图路由：时间/日期/天气 -> 代码直接答（不耗 LLM）
   *  2. 人格模型：自由对话 -> LLM 生成台词
   *  3. 降级：LLM 不可用 -> 照念原句
   */
  async chat(userText: string): Promise<void> {
    if (this.busy) {
      this.report('上一条还在处理…');
      return;
    }
    const clean: string = TtsText.normalize(userText);
    if (clean.length === 0) {
      this.report('请输入内容');
      return;
    }
    // 同一句话 3 秒内重复触发（误点/语音识别重复）直接忽略，避免"复读"
    const nowMs: number = Date.now();
    if (clean === this.lastInput && (nowMs - this.lastInputAt) < 3000) {
      return;
    }
    this.lastInput = clean;
    this.lastInputAt = nowMs;
    // 本轮对话归属的角色卡（2026-12-15）：回复生成/播报途中若切卡，抽取/历史/日记/状态
    // 仍写回发起时的卡（不串到新卡）；提示词本身在发起时已按当时的卡注入。
    const convCardId: string = this.cardId;
    // 云端对话是否接管本次 LLM 调用（cloud flavor + 联网模式 + 云端引擎就绪；见 cloudRouteActive）。
    // 本地模式 / 商店版 / 云端未配置好时恒 false，下面全部走原有本地链路。
    const cloudActive: boolean = this.cloudRouteActive();

    // 第一层：意图路由
    //
    // 天气已从本版**彻底移除**（上架版为纯单机：无 INTERNET、无定位权限）。
    // 所以问天气时不再有「现场查一次」这条路 —— IntentRouter 会直接回
    // 「看不见外面」。这比留着一条永远失败的查询链路诚实，也不会让用户干等。
    // 联网版专属（cloud flavor + 联网模式 + 用户已开启）：联网智能工具先于意图路由。
    // 商店版（local flavor）不会进入：外层 InferenceMode.isCloudFlavor() 先短路；
    // CloudTools 内部对 requires()/开关/每次 HTTP 请求还有二次门控。
    // 工具命中时直接用本地气泡 + TTS 给出结果（当前尚未接云端 LLM，见 docs/CLOUD_TOOLS.md）。
    // 云端 LLM 就绪时不在 Index 预拦截工具查询：由 CloudLlmEngine 调 CloudTools.prepareLlmContext
    // 把工具结果注入 prompt，让云端模型基于真实数据回答（见 docs/CLOUD_LLM.md）；否则保持本地脚本化回答。
    if (!cloudActive) {
      if (InferenceMode.isCloudFlavor() && CloudTools.requires() && CloudTools.isEnabled()) {
        const handledByTool: boolean = await this.tryCloudTool(clean);
        if (handledByTool) {
          return;
        }
      }
    }
    // 自然语言提醒 / 闹钟 / 取消（2026-12-15，AI 助手升级）：先于 IntentRouter.route。
    // shouldIntercept 覆盖「提醒/闹钟/取消」关键词与「时间+事项」命令（如「下周二下午3点开会」）；
    // 无可靠时间时返回 handled=false + 追问文案，这里同样气泡 + 朗读并结束本轮（不落回闲聊）。
    if (NLReminder.shouldIntercept(clean)) {
      if (this.ctx !== null) {
        this.busy = true;
        try {
          const nr: ReminderHandleResult = await NLReminder.handle(clean, this.ctx as common.UIAbilityContext);
          this.logDiag('nlreminder: action=' + nr.action + ' handled=' + String(nr.handled) + ' ok='
            + String(nr.ok) + ' reason=' + nr.reason);
          this.bubbleBi(nr.confirmText, nr.confirmJa);
          await this.speakText(nr.confirmJa);
          this.report(nr.confirmText);
          return;
        } catch (e) {
          const err = e as BusinessError;
          this.report('提醒助手出错：' + err.message);
        } finally {
          this.busy = false;
        }
      }
    }
    const route: RouteResult = IntentRouter.route(clean);

    // 第三层：确定性助手技能（电量 / 打开应用 / 提醒 / 闹钟）
    // route() 只给占位台词，真正的执行在这里（全是异步系统调用）。
    if (route.intent === Intent.BATTERY || route.intent === Intent.OPEN_APP ||
        route.intent === Intent.REMINDER || route.intent === Intent.ALARM) {
      this.logDiag('assistant route: intent=' + route.intent + ' text=' + clean + ' ja=' + route.ja);
      if (this.ctx !== null) {
        this.busy = true;
        try {
          const ext: ExtResult = await AssistantExt.tryHandle(clean, this.ctx as common.UIAbilityContext);
          this.logDiag('assistant result: handled=' + String(ext.handled) + ' ja=' + ext.ja);
          if (ext.handled) {
            this.bubbleBi(ext.zh, ext.ja);
            await this.speakText(ext.ja);
            this.report(ext.ja);
            return;
          }
          // handled=false：其实不归它管（例如「打开心结」），落到下面的 LLM
        } catch (e) {
          const err = e as BusinessError;
          this.report('助手技能出错：' + err.message);
        } finally {
          this.busy = false;
        }
      }
    }
    // ⚠️ 默认关闭：实测在本机调用 PersonaEngine.classifyIntent() 时，
    //    generate() 在「warm snapshot 已建立」的上下文里**不会返回**，
    //    而且它把主线程占死 —— 之后连 DebugInbox 的轮询都停了（整个 App 冻结）。
    //    已经加了 6s 超时 + 熔断，但第一次调用就足以冻住，所以只能先关掉。
    //    要重新启用，需要先把分类放到**独立上下文**里跑（另建 ctxId 或用线程池），
    //    然后把这个常量改 true 并在真机上确认「连发三句不同说法都不冻」。
    const LLM_INTENT_ENABLED: boolean = false;
    // 第三层半：正则没命中时，让本地模型救一次
    //
    // 为什么：IntentRouter 是关键词正则，只能穷举说法，而且 ASR 会吃词
    // （实测「帮我定一个明天9点的闹铃」→「定一个明天九点的」，闹铃没了）。
    // 这里的门控条件**只用来决定「值不值得花这次推理」**（decode ~250ms/token，
    // 一次分类约 4~5 秒）；真正的意图判定交给模型，不靠这几个字下结论。
    // 日常闲聊没有时间线索，不会走到这里。
    this.logDiag('gate: intent=' + route.intent + ' persona=' + String(this.persona !== null)
      + ' ready=' + String(this.persona !== null && this.persona.isReady())
      + ' len=' + clean.length + ' text=' + clean);
    this.logDiag('gate2: isNone=' + String(route.intent === Intent.NONE)
      + ' NONEvalue=' + Intent.NONE + ' routeValue=' + route.intent
      + ' regex=' + String(/([0-9〇零一二三四五六七八九十]+\s*[点时點時分])|明天|明早|今早|今晚|后天|叫我|提醒/.test(clean)));
    if (LLM_INTENT_ENABLED && route.intent === Intent.NONE
      && this.persona !== null && this.persona.isReady()
      && clean.length >= 3 && clean.length <= 48
      && /([0-9〇零一二三四五六七八九十]+\s*[点时點時分])|明天|明早|今早|今晚|后天|叫我|提醒/.test(clean)) {
      let guess: IntentGuess = { intent: 'chat', when: '', what: '' };
      const clsT0: number = Date.now();
      try {
        this.report('想一下…');
        guess = await this.persona.classifyIntent(clean);
      } catch (e) {
        // 分类失败就按闲聊走，不能因为助手能力坏了连聊天都没了
      }
      // 无条件记一条：分类器说 chat 也要能看到，否则「为什么没设上」无从判断。
      // 带上耗时与熔断状态 —— 卡死时这条日志会告诉你「超时了，已熔断」。
      this.logDiag('llm-intent raw: intent=' + guess.intent + ' when=' + guess.when
        + ' what=' + guess.what + ' ms=' + (Date.now() - clsT0)
        + ' broken=' + String(PersonaEngine.classifyBroken)
        + ' skip=' + PersonaEngine.lastSkip);
      if ((guess.intent === 'alarm' || guess.intent === 'reminder') && guess.when.length > 0) {
        // 模型只负责「这是不是设闹钟 + 几点」，执行一律交给确定性代码
        const cmd: string = guess.intent === 'alarm'
          ? ('定一个' + guess.when + '的闹钟')
          : ('提醒我' + guess.when + (guess.what.length > 0 ? ' ' + guess.what : ''));
        this.logDiag('llm-intent: ' + guess.intent + ' when=' + guess.when + ' cmd=' + cmd);
        if (this.ctx !== null) {
          this.busy = true;
          try {
            const ext: ExtResult = await AssistantExt.tryHandle(cmd, this.ctx as common.UIAbilityContext);
            if (ext.handled) {
              this.bubbleBi(ext.zh, ext.ja);
              await this.speakText(ext.ja);
              this.report(ext.ja);
              return;
            }
          } catch (e) {
            const err = e as BusinessError;
            this.report('助手技能出错：' + err.message);
          } finally {
            this.busy = false;
          }
        }
      }
    }

    if (route.intent !== Intent.NONE) {
      // 云端 LLM 就绪时，天气问题交给云端（开启联网智能时 CloudTools 结果会注入 prompt），
      // 不再用本地「看不见外面」的占位回答；其它确定性路由（时间/日期/提醒等）仍在本地直答。
      if (!(cloudActive && route.intent === Intent.WEATHER)) {
        this.busy = true;
        try {
          this.bubbleBi(route.zh, route.ja);
          await this.speakText(route.ja);
          this.report(route.ja);
        } catch (e) {
          const err = e as BusinessError;
          this.report('出错：' + err.message);
        } finally {
          this.busy = false;
        }
        return;
      }
    }

    // 云端对话（cloud flavor + 联网模式 + 云端引擎就绪）：
    // 流式首句即 TTS；失败/超时由 CloudLlmEngine 自动回落本地 PersonaEngine（或给出可读错误）。
    // 放在本地人格就绪判断之前：云端不依赖本地 LLM 加载，也不占本地内存。
    if (cloudActive) {
      await this.chatCloud(clean);
      return;
    }

    // 第二层：人格模型
    if (this.persona === null || !this.persona.isReady()) {
      this.report('（人格模型未加载，改为照念这句话）');
      await this.say(clean);
      return;
    }
    this.busy = true;
    const t0: number = Date.now();
    try {
      this.updatePersonaContext();
      this.report('思考中…');
      const reply: PersonaReply = await this.persona.chat(clean);
      const genMs: number = Date.now() - t0;
      if (reply.ja.length === 0) {
        this.report('（她好像没想出该说什么）');
        return;
      }
      // 主回复没给翻译就单独补一次（1.7B 经常只吐日语、不给中文）
      let zhText: string = reply.zh;
      if (zhText.length === 0) {
        try {
          zhText = await this.persona.translate(reply.ja);
        } catch (e) { /* 翻不出来就只显示日语 */ }
      }
      // 角色语言守卫（2026-12-15）：左槽/右槽不对 → 重试一次 → 本地模板；不合规内容不送 TTS
      let finalReply: PersonaReply = reply;
      if (this.cardLang === 'ja' || this.cardLang === 'zh') {
        finalReply = await this.guardAndRepairReply(clean, reply, zhText, true, true);
        zhText = finalReply.zh;
      }
      this.logChat(`in="${clean}" ja="${finalReply.ja}" zh="${zhText}" gen=${genMs}ms ${this.persona.lastPerf}`);
      this.bubbleBi(zhText, finalReply.ja);
      await this.speakText(finalReply.ja);
      this.report(finalReply.ja);
      // 对话完成后异步抽事实/摘要/日记/关系状态（不阻塞回复与已排队的 TTS）
      this.scheduleRemember(convCardId, clean, finalReply.ja, zhText, VitsHost.moodOf(finalReply.ja));
    } catch (e) {
      const err = e as BusinessError;
      this.report('生成失败：' + err.message);
    } finally {
      this.busy = false;
    }
  }

  /**
   * 联网智能工具（cloud flavor 专属）：命中就本地回答（气泡 + TTS），不进 LLM。
   * 返回 true = 已处理（包括「找不到城市/网络失败」这类明确失败说明，避免落到 LLM 编造）；
   * 返回 false = 不归工具管，继续原本的意图路由 / 人格模型流程。
   */
  private async tryCloudTool(clean: string): Promise<boolean> {
    this.busy = true;
    try {
      this.report('联网查询中…');
      const result: CloudToolChatResult | null = await CloudTools.handleChat(clean);
      if (result === null) {
        this.report('');
        return false;
      }
      this.logChat(`cloudtool=${result.tool} source=${result.sourceKind} provider=${result.providerId} `
        + `ok=${String(result.ok)} ms=${result.latencyMs} err=${result.error}`);
      this.logDiag(`cloudtool=${result.tool} source=${result.sourceKind} provider=${result.providerId} `
        + `ok=${String(result.ok)} ms=${result.latencyMs} err=${result.error}`);
      this.bubbleBi(result.zh, result.ja);
      await this.speakText(result.ja);
      this.report(result.ja);
      return true;
    } catch (e) {
      const err = e as BusinessError;
      this.report('联网智能出错：' + err.message);
      return false;
    } finally {
      this.busy = false;
    }
  }

  /**
   * 云端对话路由门控（唯一判断点）：cloud flavor + 联网模式 + CloudLlmEngine.ready()
   * （ready 内含 cloud flavor / 联网模式 / 已同意隐私 / 已保存 Key / Base URL+Model 有效）。
   * local flavor 下 `isCloudFlavor()` 先短路，CloudLlmEngine 不会被触碰。
   */
  private cloudRouteActive(): boolean {
    return InferenceMode.isCloudFlavor() && InferenceMode.current() === InferenceMode.CLOUD
      && CloudLlmEngine.ready();
  }

  /** 云端的 system 人设：与本地同为「人格页覆盖 > 默认 HK416 提示词」 */
  private applyCloudPersona(): void {
    // 2026-12-15：云端也按 cardId 隔离上下文 —— 人格后追加本卡「关于用户的记忆」+「最近对话」段；
    // 没有记忆/历史时不追加（cloudPersonaForCard 内部判空）。CloudLlmEngine 只读调用 setSystemPrompt。
    this.cloudLlm.setSystemPrompt(this.cloudPersonaForCard());
  }

  /**
   * 云端对话（cloud flavor + 联网模式 + 云端引擎就绪）：
   *  - 流式：onSentence 首句到达即 bubbleAccum + speakText；onDone 用 bubbleBi 显示完整中日；
   *  - 工具结果：CloudLlmEngine 内部调 CloudTools.prepareLlmContext 注入（Index 不再预拦截）；
   *  - 回落：引擎在 HTTP/网络/超时/空回复失败时自动回落 this.persona（PersonaEngine），
   *    onFallback 提示「云端失败，已切本地」，后续回调照常走气泡 + TTS；
   *  - 云端不占本地内存：不要求 this.persona 就绪（只有回落时才需要）。
   */
  private async chatCloud(clean: string): Promise<void> {
    // 本轮归属的卡（chat 分支进入前没有其它 await，所以这里 == 发起时的 currentCardId；
    // 回复途中切卡时仍写回本卡，不污染新卡的数据文件）
    const convCardId: string = this.cardId;
    this.busy = true;
    const t0: number = Date.now();
    let errMsg: string = '';
    let gotDone: boolean = false;
    let firstTextAt: number = 0;
    let fellBack: boolean = false;
    /** 本轮被语言守卫放行、已送 TTS 的句子数（0 = 整轮没有合规句子 → 模板兜底） */
    let validSentences: number = 0;
    // 云端失败会回落本地 PersonaEngine：先把本卡人格 / 记忆 / 历史同步给本地引擎，回落也不串卡
    this.applyPersonaOverrideOnly();
    this.syncPersonaCardContext();
    this.applyCloudPersona();
    this.cloudLlm.context = this.buildContextLine();
    CloudLlmEngine.setFallbackPersona(this.persona);
    // 流式期间保持气泡（onSentence 逐句累积、onDone 补全双语），播完最后一句后才收
    this.bubbleStreamBegin();
    try {
      this.report('思考中…');
      this.logDiag('cloudllm: chat start');
      await this.cloudLlm.chatStream(clean, {
        onSentence: (ja: string): void => {
          if (firstTextAt === 0) {
            firstTextAt = Date.now() - t0;
            this.report(`云端首句 ${(firstTextAt / 1000).toFixed(1)}s`);
          }
          this.bubbleAccum(ja);
          if (CardLanguage.guardLeft(this.cardLang, ja).length === 0) {
            validSentences++;
          }
          // 首句即 TTS（复用串行 speakChain；单句失败不影响后续句子）
          this.speakText(ja).catch((e2: Error) => { /* 单句失败不影响后续 */ });
        },
        onDone: (reply: PersonaReply): void => {
          gotDone = true;
          const doneWhy: string = CardLanguage.guardReply(this.cardLang, reply.ja, reply.zh, false);
          if (doneWhy.length > 0) {
            this.noteLangMismatch('cloud-done', doneWhy);
          }
          if (validSentences === 0 && (this.cardLang === 'ja' || this.cardLang === 'zh')) {
            const fbJa: string = CardLanguage.fallbackLeft(this.cardLang);
            const fbZh: string = CardLanguage.fallbackRight(this.cardLang);
            this.bubbleBi(fbZh, fbJa);
            this.report(fbJa);
            this.speakText(fbJa).catch((e2: Error) => { /* 单句失败不影响后续 */ });
          } else {
            this.bubbleBi(reply.zh, reply.ja);
            this.report(reply.ja);
          }
          this.logChat(`cloudllm: done ja=${reply.ja.length} zh=${reply.zh.length} ` +
            `ms=${Date.now() - t0} fallback=${String(fellBack)} ${this.cloudLlm.lastPerf}`);
          // 对话完成（云端成功或已回落本地）→ 异步抽事实/摘要/日记/关系状态
          this.scheduleRemember(convCardId, clean, reply.ja, reply.zh, VitsHost.moodOf(reply.ja));
        },
        onError: (msg: string): void => {
          errMsg = msg;
          this.logDiag('cloudllm FAILED: ' + msg);
          this.report('云端对话失败：' + msg);
        },
        onFallback: (notice: string): void => {
          fellBack = true;
          this.logDiag('cloudllm: fallback notice=' + notice);
          this.report(notice);
          promptAction.showToast({ message: notice, duration: 2500 });
        }
      });
      if (!gotDone) {
        const reason: string = errMsg.length > 0 ? errMsg : 'empty-reply';
        this.logChat(`cloudllm: fail ms=${Date.now() - t0} err=${reason}`);
        this.report(errMsg.length > 0 ? ('云端对话失败：' + errMsg) : '（云端没有返回内容）');
      }
    } catch (e) {
      const err = e as BusinessError;
      const msg: string = (err !== null && err !== undefined && err.message) ? err.message : String(e);
      this.logDiag('cloudllm exception: ' + msg);
      this.report('云端对话出错：' + msg);
    } finally {
      this.bubbleStreamEnd();
      this.busy = false;
    }
  }

  /**
   * 长按失败兜底：从台词库/内置通用短句挑一句立即合成播放。
   *
   * 只在 LLM 失败/超时/热档拒绝时调用（正常长按走 speakWithLLM 的 LLM 生成，
   * 不再用台词库替代 LLM）；调用方必须已占用 this.busy，本方法不检查防重入。
   * t0 传长按起点：fallback 的 first/total 是用户真实等待（含前面的 LLM 等待）。
   *
   * 挑句顺序：longpress_head/body → tap_head/body → 卡内任意台词 → 无台词库时内置通用短句。
   */
  private async speakLineNow(zone: string, source: string, t0: number): Promise<void> {
    const cardEntry: LineEntry | null = this.pickFallbackLine(zone);
    let entry: LineEntry;
    let builtin: boolean = false;
    if (cardEntry === null) {
      entry = this.builtinFallbackLine(zone);
      builtin = true;
    } else {
      entry = cardEntry;
    }
    const text: string = entry.text;
    const zh: string = entry.zh;
    // 气泡先出（和 LLM 路径一致显示中日对照；无中文只显示日语）
    this.bubbleBi(zh.length > 0 ? zh : text, zh.length > 0 ? text : '');
    if (builtin) {
      this.report('LLM 失败，使用内置通用短句');
    }
    let firstMs: number = 0;
    let synthMs: number = 0;
    let t2dMs: number = 0;
    let m2wMs: number = 0;
    let durS: number = 0;
    try {
      // onSynthDone：合成完成；onAudioStart：AudioRenderer 即将写入 = 真实「开口」时刻
      await this.speakText(text, (t2d: number, m2w: number, dur: number) => {
        synthMs = Date.now() - t0;
        t2dMs = t2d;
        m2wMs = m2w;
        durS = dur;
      }, () => {
        firstMs = Date.now() - t0;
      });
    } finally {
      const totalMs: number = Date.now() - t0;
      const src: string = builtin ? (source + ':builtin') : (source + ':card');
      // LINE 行（fallback）口径：
      //   first = 长按回调 → AudioRenderer 开始写入（真实开口，含 LLM 失败等待）
      //   synth = 长按回调 → 合成完成（t2d+m2w+落盘）
      //   total = 长按回调 → 播放结束（含音频时长）
      this.logChat(`longpress=${zone} LINE key=${entry.key} source=${src} ja="${text}" ` +
        `zh="${zh}" first=${firstMs}ms synth=${synthMs}ms total=${totalMs}ms ` +
        `t2d=${t2dMs}ms m2w=${m2wMs}ms dur=${durS.toFixed(2)}s`);
      this.logDiag(`longpress=${zone} LINE key=${entry.key} source=${src} first=${firstMs}ms synth=${synthMs}ms ` +
        `total=${totalMs}ms t2d=${t2dMs}ms m2w=${m2wMs}ms dur=${durS.toFixed(2)}s`);
      this.report(text);
    }
  }

  /**
   * 长按角色：让 LLM 对「被摸头/被摸身」做临场反应（贴人设；产品初衷）。
   *
   * 2026-12-14 延迟优化（在 LLM 路径内做，不改成纯台词库）：
   *  1. 专用短 prompt（PersonaEngine.buildLongPressPrompt）：与 warm 前缀逐字节一致，
   *     warm snapshot 复用保持（reused≈99）；增量只留情境 + ChatML 收尾 + 空 think 块，
   *     去掉 Qwen3.5 不认的 /no_think（省 ~2~3 token prefill）；
   *  2. maxTokens 限到 LONGPRESS_MAX_TOKENS=20（HOT(3) 档的 24 上限仍生效）；
   *  3. 流式首句：onSentence 第一句到达立即 speakText（TTS 与后续 decode 并行）；
   *  4. 不跑 classifyIntent / translate 等额外模型调用（失败也不再补翻译）；
   *  5. LLM 失败/超时(>18s)/热档拒绝/人格未加载 → 台词库/内置短句兜底并记 diag。
   *
   * 日志（chat.log）：
   *   longpress=<zone> LLM ja="..." zh="..." first=<首句文本到>ms
   *     sentence1=<首句开口/可听>ms gen=<生成完>ms total=<播放完>ms <lastPerf>
   * 对比口径：旧 STREAM 的 first 也是首句文本到；真实开口 = first + TTS，
   * 新日志新增 sentence1（AudioRenderer 写入）把 TTS 时间显式计入。
   */
  async speakWithLLM(zone: string): Promise<void> {
    if (this.busy) {
      this.report('上一条还在处理…');
      return;
    }
    if (this.engine === null || !this.engine.isReady()) {
      this.report(this.bootErrorText());
      return;
    }
    const t0: number = Date.now();
    // 云端对话就绪时，长按也走云端流式（与 chat 同一套门控；失败由 CloudLlmEngine 回落本地
    // PersonaEngine，仍无首句才用台词库/内置短句兜底）。云端不要求本地人格先就绪。
    if (this.cloudRouteActive()) {
      await this.speakWithCloudLLM(zone, t0);
      return;
    }
    if (this.persona === null || !this.persona.isReady()) {
      // LLM 不可用 → 失败兜底（仍要立即有反应，不让用户干等）
      this.logDiag(`longpress=${zone} LLM fallback reason=persona-not-ready`);
      this.logErr(`longpress=${zone} LLM fallback reason=persona-not-ready`);
      this.busy = true;
      try {
        await this.speakLineNow(zone, 'fallback:persona-not-ready', t0);
      } finally {
        this.busy = false;
      }
      return;
    }

    // ⚠ 不能写死「指揮官」：那是 HK416 的专属称呼，星野爱等卡片的人格里根本没这个词。
    // 写死会让模型被 situation 带着叫「指挥官」，看起来像人格没生效。
    // （2026-11-28 实测：promptTokens 97→143 已证明人格换了，输出仍叫指挥官，就是这行的锅）
    // 改成中性表述：只说「被摸头 / 被戳肩」，不指定是谁做的。
    const situation: string =
      zone === 'head' ? '（頭を撫でられた）' : '（肩をつつかれた）';
    this.busy = true;

    // ---- 流式路径（默认开启）----
    if (this.useStreaming) {
      this.bubbleStreamBegin();
      try {
        this.applyPersonaOverrideOnly();
        this.report('思考中…');
        this.logDiag('stream start mode=longpress persona=ok ready=true');
        let firstTextAt: number = 0;   // 首句文本到（onSentence 首次回调）
        let sentence1At: number = 0;   // 首句可听开口（AudioRenderer 首次写入）
        let genMs: number = 0;         // 生成结束
        let donePerf: string = '';
        let doneJa: string = '';
        let doneZh: string = '';
        let errMsg: string = '';
        let ignored: boolean = false;  // 超时后忽略迟到的回调
        let validSentences: number = 0;  // 被语言守卫放行的句子数（0 = 模板兜底）
        const persona: PersonaEngine = this.persona;
        const streamPromise: Promise<void> = persona.chatStream(situation, {
          onSentence: (ja: string) => {
            if (ignored) {
              return;
            }
            // 每凑出一句就立刻合成播放，不等全部生成完（首句即 TTS）
            if (firstTextAt === 0) {
              firstTextAt = Date.now() - t0;
              this.report(`首句 ${(firstTextAt / 1000).toFixed(1)}s`);
            }
            this.bubbleAccum(ja);
            if (CardLanguage.guardLeft(this.cardLang, ja).length === 0) {
              validSentences++;
            }
            const markFirstAudio: boolean = sentence1At === 0;
            this.speakText(ja, (_t2d: number, _m2w: number, _dur: number) => {
            }, () => {
              if (markFirstAudio && sentence1At === 0) {
                sentence1At = Date.now() - t0;
              }
            }).catch((e2: Error) => { /* 单句失败不影响后续 */ });
          },
          onDone: (reply: PersonaReply) => {
            if (ignored) {
              return;
            }
            doneJa = reply.ja;
            doneZh = reply.zh;
            genMs = Date.now() - t0;
            donePerf = persona.lastPerf;
            this.logDiag('longpress LLM done gen=' + genMs + 'ms ' + donePerf);
            // 同一轮里可能已经在 onSentence 播过了，这里只负责显示；
            // 不再在长按后补 translate（额外一次模型调用会拖慢/占住引擎）
            const doneWhy: string = CardLanguage.guardReply(this.cardLang, reply.ja, reply.zh, false);
            if (doneWhy.length > 0) {
              this.noteLangMismatch('longpress-done', doneWhy);
            }
            if (validSentences === 0 && (this.cardLang === 'ja' || this.cardLang === 'zh')) {
              const fbJa: string = CardLanguage.fallbackLeft(this.cardLang);
              const fbZh: string = CardLanguage.fallbackRight(this.cardLang);
              this.bubbleBi(fbZh, fbJa);
              this.report(fbJa);
              this.speakText(fbJa).catch((e2: Error) => { /* 单句失败不影响后续 */ });
            } else {
              this.bubbleBi(reply.zh, reply.ja);
              this.report(reply.ja);
            }
          },
          onError: (msg: string) => {
            if (ignored) {
              return;
            }
            errMsg = msg;
            // 必须落盘：probeText 会被后续流程覆盖，只在界面上看不出原因
            this.logDiag('chatStream FAILED: ' + msg);
            this.report('流式生成失败: ' + msg);
          },
        }, true, PersonaEngine.LONGPRESS_MAX_TOKENS);
        let timer: number = -1;
        try {
          await Promise.race([
            streamPromise,
            new Promise<void>((_: (v: void) => void, reject: (e: Error) => void) => {
              timer = setTimeout(() => {
                ignored = true;
                try {
                  persona.requestStop();
                } catch (e2) { /* 忽略 */ }
                reject(new Error('LLM 超时（>18s）'));
              }, 18000);
            }),
          ]);
        } catch (e) {
          const err = e as BusinessError;
          errMsg = (err !== null && err !== undefined && err.message) ? err.message : String(e);
          ignored = true;
          this.logDiag('longpress LLM aborted: ' + errMsg);
        } finally {
          if (timer >= 0) {
            clearTimeout(timer);
          }
        }
        if (firstTextAt === 0) {
          // 整轮没有任何句子吐出来 → 失败兜底：台词库/内置短句，并记 diag
          const reason: string = errMsg.length > 0 ? errMsg : 'empty-reply';
          this.logDiag(`longpress=${zone} LLM fallback reason=${reason}`);
          this.logErr(`longpress=${zone} LLM fallback reason=${reason}`);
          await this.speakLineNow(zone, 'fallback:' + reason, t0);
        } else {
          // 等已排队的句子播放完：total 才是「整段结束」；sentence1 已记首句开口
          try {
            await this.speakChain;
          } catch (e3) { /* 忽略 */ }
          const totalMs: number = Date.now() - t0;
          if (errMsg.length > 0) {
            this.logDiag(`longpress=${zone} LLM partial first=${firstTextAt}ms sentence1=${sentence1At}ms err=${errMsg}`);
          } else {
            this.logChat(`longpress=${zone} LLM ja="${doneJa}" zh="${doneZh}" first=${firstTextAt}ms ` +
              `sentence1=${sentence1At}ms gen=${genMs}ms total=${totalMs}ms ${donePerf}`);
          }
        }
      } finally {
        this.bubbleStreamEnd();
        this.busy = false;
      }
      return;
    }

    // ---- 非流式（实验对照，useStreaming=false）----
    try {
      this.applyPersonaOverrideOnly();
      this.report('思考中…');
      const reply: PersonaReply = await Promise.race([
        // 实验开关：splitTranslate=true 时主生成只要日语（token 减半）
        this.persona.chat(situation, this.splitTranslate),
        new Promise<PersonaReply>((_, reject: (e: Error) => void) => {
          setTimeout(() => {
            try {
              this.persona?.requestStop();
            } catch (e2) { /* 忽略 */ }
            reject(new Error('生成超时（>18s）'));
          }, 18000);
        }),
      ]);
      const genMs: number = Date.now() - t0;
      if (reply.ja.length > 0) {
        let llmReply: PersonaReply = reply;
        if (this.cardLang === 'ja' || this.cardLang === 'zh') {
          llmReply = await this.guardAndRepairReply(situation, reply, reply.zh, false, true);
        }
        this.logChat(`longpress=${zone} LLM mode=${this.splitTranslate ? 'jaOnly' : 'bi'} ja="${llmReply.ja}" ` +
          `zh="${llmReply.zh.length > 0 ? 'ok' : 'miss'}" gen=${genMs}ms ${this.persona.lastPerf}`);
        this.bubbleBi(llmReply.zh, llmReply.ja);
        await this.speakText(llmReply.ja, (_t2d: number, _m2w: number, _dur: number) => {
        }, () => {
        });
        this.report(llmReply.ja);
      } else {
        const reason: string = 'empty-reply';
        this.logDiag(`longpress=${zone} LLM fallback reason=${reason}`);
        await this.speakLineNow(zone, 'fallback:' + reason, t0);
      }
    } catch (e) {
      const err = e as BusinessError;
      const msg: string = (err !== null && err !== undefined && err.message) ? err.message : String(e);
      // 先记日志再降级 —— 否则错误会被兜底台词覆盖
      this.logErr(`longpress=${zone} LLM ERROR=${msg}`);
      this.logDiag(`longpress=${zone} LLM fallback reason=${msg}`);
      this.report('LLM 失败: ' + msg);
      // ⚠ busy 仍为 true，不能调 speak()（它会因 busy 直接返回）——走内部兜底
      await this.speakLineNow(zone, 'fallback:error', t0);
    } finally {
      this.busy = false;
    }
  }

  /**
   * 长按云端分支（cloud flavor + 联网模式 + 云端就绪）：与本地流式路径同一套日志/
   * 首句 TTS/18s 超时/无首句兜底台词库；区别是请求走 CloudLlmEngine（失败自动回落本地
   * PersonaEngine，onFallback 提示「云端失败，已切本地」）。
   */
  private async speakWithCloudLLM(zone: string, t0: number): Promise<void> {
    this.busy = true;
    this.bubbleStreamBegin();
    try {
      const situation: string =
        zone === 'head' ? '（頭を撫でられた）' : '（肩をつつかれた）';
      this.applyCloudPersona();
      this.cloudLlm.context = '';
      CloudLlmEngine.setFallbackPersona(this.persona);
      this.report('思考中…');
      this.logDiag('stream start mode=longpress persona=cloud ready=true');
      let firstTextAt: number = 0;   // 首句文本到（onSentence 首次回调）
      let sentence1At: number = 0;   // 首句可听开口（AudioRenderer 首次写入）
      let genMs: number = 0;         // 生成结束
      let donePerf: string = '';
      let doneJa: string = '';
      let doneZh: string = '';
      let errMsg: string = '';
      let ignored: boolean = false;  // 超时后忽略迟到的回调
      let fellBack: boolean = false;
      let validSentences: number = 0;  // 被语言守卫放行的句子数（0 = 模板兜底）
      const cloud: CloudLlmEngine = this.cloudLlm;
      const streamPromise: Promise<void> = cloud.chatStream(situation, {
        onSentence: (ja: string) => {
          if (ignored) {
            return;
          }
          // 每凑出一句就立刻合成播放，不等全部生成完（首句即 TTS）
          if (firstTextAt === 0) {
            firstTextAt = Date.now() - t0;
            this.report(`首句 ${(firstTextAt / 1000).toFixed(1)}s`);
          }
          this.bubbleAccum(ja);
          if (CardLanguage.guardLeft(this.cardLang, ja).length === 0) {
            validSentences++;
          }
          const markFirstAudio: boolean = sentence1At === 0;
          this.speakText(ja, (_t2d: number, _m2w: number, _dur: number) => {
          }, () => {
            if (markFirstAudio && sentence1At === 0) {
              sentence1At = Date.now() - t0;
            }
          }).catch((e2: Error) => { /* 单句失败不影响后续 */ });
        },
        onDone: (reply: PersonaReply) => {
          if (ignored) {
            return;
          }
          doneJa = reply.ja;
          doneZh = reply.zh;
          genMs = Date.now() - t0;
          donePerf = cloud.lastPerf;
          this.logDiag('longpress LLM cloud done gen=' + genMs + 'ms ' + donePerf);
          const doneWhy: string = CardLanguage.guardReply(this.cardLang, reply.ja, reply.zh, false);
          if (doneWhy.length > 0) {
            this.noteLangMismatch('cloud-longpress-done', doneWhy);
          }
          if (validSentences === 0 && (this.cardLang === 'ja' || this.cardLang === 'zh')) {
            const fbJa: string = CardLanguage.fallbackLeft(this.cardLang);
            const fbZh: string = CardLanguage.fallbackRight(this.cardLang);
            this.bubbleBi(fbZh, fbJa);
            this.report(fbJa);
            this.speakText(fbJa).catch((e2: Error) => { /* 单句失败不影响后续 */ });
          } else {
            this.bubbleBi(reply.zh, reply.ja);
            this.report(reply.ja);
          }
        },
        onError: (msg: string) => {
          if (ignored) {
            return;
          }
          errMsg = msg;
          this.logDiag('cloudllm chatStream FAILED: ' + msg);
          this.report('流式生成失败: ' + msg);
        },
        onFallback: (notice: string) => {
          if (ignored) {
            return;
          }
          fellBack = true;
          this.logDiag('cloudllm: fallback notice=' + notice);
          this.report(notice);
          promptAction.showToast({ message: notice, duration: 2500 });
        }
      }, true, PersonaEngine.LONGPRESS_MAX_TOKENS);
      let timer: number = -1;
      try {
        await Promise.race([
          streamPromise,
          new Promise<void>((_: (v: void) => void, reject: (e: Error) => void) => {
            timer = setTimeout(() => {
              ignored = true;
              try {
                cloud.requestStop();
              } catch (e2) { /* 忽略 */ }
              try {
                this.persona?.requestStop();
              } catch (e3) { /* 忽略 */ }
              reject(new Error('LLM 超时（>18s）'));
            }, 18000);
          }),
        ]);
      } catch (e) {
        const err = e as BusinessError;
        errMsg = (err !== null && err !== undefined && err.message) ? err.message : String(e);
        ignored = true;
        this.logDiag('longpress LLM aborted: ' + errMsg);
      } finally {
        if (timer >= 0) {
          clearTimeout(timer);
        }
      }
      if (firstTextAt === 0) {
        // 整轮没有任何句子吐出来 → 失败兜底：台词库/内置短句，并记 diag
        const reason: string = errMsg.length > 0 ? errMsg : 'empty-reply';
        this.logDiag(`longpress=${zone} LLM fallback reason=${reason}`);
        this.logErr(`longpress=${zone} LLM fallback reason=${reason}`);
        await this.speakLineNow(zone, 'fallback:' + reason, t0);
      } else {
        // 等已排队的句子播放完：total 才是「整段结束」；sentence1 已记首句开口
        try {
          await this.speakChain;
        } catch (e3) { /* 忽略 */ }
        const totalMs: number = Date.now() - t0;
        if (errMsg.length > 0) {
          this.logDiag(`longpress=${zone} LLM partial first=${firstTextAt}ms sentence1=${sentence1At}ms err=${errMsg}`);
        } else {
          this.logChat(`longpress=${zone} LLM cloud ja="${doneJa}" zh="${doneZh}" first=${firstTextAt}ms ` +
            `sentence1=${sentence1At}ms gen=${genMs}ms total=${totalMs}ms fallback=${String(fellBack)} ${donePerf}`);
        }
      }
    } finally {
      this.bubbleStreamEnd();
      this.busy = false;
    }
  }

  /** 让角色照念一段文本（不做人格改写） */
  async say(text: string): Promise<void> {
    if (this.busy) {
      this.report('上一条还在处理…');
      return;
    }
    if (this.engine === null || !this.engine.isReady()) {
      this.report(this.bootErrorText());
      return;
    }
    const clean: string = TtsText.normalize(text);
    if (clean.length === 0) {
      this.report('请输入内容');
      return;
    }
    this.busy = true;
    try {
      await this.speakText(clean);
    } finally {
      this.busy = false;
    }
  }

  /**
   * 轻点角色：播一句预置台词（即时，不走 LLM）。
   *
   * 为什么轻点不接 LLM：轻点是最容易误触的手势，
   * 而 LLM 一条要 3~5 秒 —— 误触的代价应该只是一句台词。
   */
  async speak(zone: string): Promise<void> {
    if (this.busy) {
      this.report('上一条还在处理…');
      return;
    }
    if (this.engine === null || !this.engine.isReady()) {
      this.report(this.bootErrorText());
      return;
    }
    const entry: LineEntry | null = this.pickLine(zone);
    if (entry === null) {
      this.report('台词库为空');
      return;
    }
    const text: string = entry.text;
    this.busy = true;
    // 台词库自带中文翻译，和 LLM 分支一样显示中日对照
    this.bubbleBi(entry.zh.length > 0 ? entry.zh : text, entry.zh.length > 0 ? text : '');
    try {
      await this.speakText(text);
      this.report(text);
    } finally {
      this.busy = false;
    }
  }

  // ---- 语音合成与播放 ----

  /**
   * 文本 -> 语音（含分段、合成、播放、口型、情绪）。
   *
   * 可选回调（仅长按延迟日志用，其他调用方不传）：
   *  - onSynthDone(t2d, m2w, dur)：合成完成、播放前
   *  - onAudioStart()：AudioRenderer 即将开始写入（真实开口时间点）
   */
  async speakText(clean: string, onSynthDone?: (t2dMs: number, m2wMs: number, durS: number) => void,
    onAudioStart?: () => void): Promise<void> {
    if (this.engine === null || this.g2p === null) {
      this.report('引擎未就绪');
      return;
    }
    // 角色语言 TTS 闸门（2026-12-15）：不论本地/云端/流式/台词库，所有合成入口都过这一关。
    // 日语卡左槽必须含假名（纯中文/纯汉字拒绝）；中文卡左槽必须中文且无假名。
    // 拒绝只计数 + diag（原因码，不记原文），绝不把不合规文本交给 VITS G2P。
    const langWhy: string = CardLanguage.guardLeft(this.cardLang, clean);
    if (langWhy.length > 0) {
      this.noteLangMismatch('tts', langWhy);
      return;
    }
    if (this.pageHidden) {
      return;
    }
    const myEpoch: number = this.speechEpoch;
    // 串行化：把这次调用接到链尾，等前面的说完再开始。
    // 并发合成会把 MindSpore Lite 的 context 弄崩（实测过）。
    const prev: Promise<void> = this.speakChain;
    let release: () => void = () => {};
    this.speakChain = new Promise<void>((r: () => void) => { release = r; });
    // 进入语音队列就占位：气泡不会在「下一句已排队、上一句刚播完」的间隙闪掉
    this.bubbleSpeakEnter();
    let hadAudio: boolean = false;
    try {
      await prev;
      if (myEpoch === this.speechEpoch) {
        // ★ 首次朗读前先播一句 AI 语音提示（50111-10 §7(3) 音频标识；1.0 商店版恢复）。
        //   放在串行链**内部**：它自己也要合成/播放，和后面的正文抢 context 会崩；
        //   而且必须「播完再播正文」。提示没成功播出时不写「已播过」，下次重试。
        await this.playAiVoiceNoticeOnce(myEpoch);
      }
      if (myEpoch === this.speechEpoch) {
        hadAudio = await this.speakTextInner(clean, onSynthDone, onAudioStart, myEpoch);
      }
    } finally {
      release();
      // 气泡隐藏的唯一语音事件入口：这里返回 = VitsEngine.play 的完成回调已到
      // （AudioRenderer 写完并等播完；失败/无语音时 hadAudio=false 走文本长度兜底）
      this.bubbleSpeakExit(hadAudio, myEpoch);
    }
  }

  /**
   * 首次朗读前播一次「以下内容由人工智能生成」（轻量版音频标识，1.0 实现恢复）。
   *
   * ## 只播一次
   *
   * 标记文件 `files/ai_voice_notice.txt`（内容 '1'）。**真的播完才写标记**（2.0 的
   * speakTextInner 返回 boolean 表示是否真的出过声）：中途被杀 / 合成失败 / 被打断
   * 都不写，下次朗读会再试一次 —— 「漏播」比「重复播」严重。
   *
   * ## 可关闭
   *
   * 角色卡 → 高级设置 →「首次播放 AI 语音提示」开关（写 `ai_voice_notice_enabled.txt`，
   * 文件不存在 = 开）。关掉后连「已播过」标记都不写，用户再打开开关仍会播一次。
   *
   * ## 覆盖 2.0 新增的朗读路径
   *
   * 主动问候（sayProactive）、云端流式回复（speakText 逐句）、长按/轻点台词、文字/语音对话
   * 全部走 speakText —— 所以「第一次出声」之前一定会先说这句提示。
   *
   * ## 为什么屏幕上是中文、播出来（日语卡）是假名
   *
   * 本机日语 VITS 的 G2P 对未收录汉字是**直接跳过**的，中文原句送进去音素为 0、一声不出
   * （详见 services/PrivacyConsent.ets 的 AI_VOICE_SPOKEN 注释）。所以日语卡用同义假名句，
   * 屏幕/Toast 同步显示中文原句；2.0 的中文卡（cardLang==='zh'）用中文原句直接读
   * （PrivacyConsent.voiceSpokenFor）。
   */
  private async playAiVoiceNoticeOnce(epoch: number): Promise<void> {
    const dir: string = this.filesDir;
    if (dir.length === 0) {
      return;
    }
    if (PrivacyConsent.voiceNoticeDone(dir)) {
      return;
    }
    if (!PrivacyConsent.isVoiceNoticeEnabled(dir)) {
      return;
    }
    this.report(PrivacyConsent.AI_VOICE_TEXT);
    promptAction.showToast({ message: PrivacyConsent.AI_VOICE_TEXT, duration: 2600 });
    this.logDiag('voice-notice: 首次播放 AI 语音提示 lang=' + (this.cardLang.length > 0 ? this.cardLang : 'ja'));
    const spoken: string = PrivacyConsent.voiceSpokenFor(this.cardLang);
    const ok: boolean = await this.speakTextInner(spoken, undefined, undefined, epoch);
    if (ok) {
      PrivacyConsent.markVoiceNoticeDone(dir);
      this.logDiag('voice-notice: 已播放并写标记 ai_voice_notice.txt');
    } else {
      // 合成/播放失败、被用户打断或页面隐藏：不写「已播过」，下次朗读会再试（宁可重复，不可漏播）
      this.logDiag('voice-notice: 未成功播出，不写标记（下次重试）');
    }
  }

  /** 真正的合成+播放逻辑（只能由 speakText 串行调用） */
  private async speakTextInner(clean: string, onSynthDone?: (t2dMs: number, m2wMs: number, durS: number) => void,
    onAudioStart?: () => void, epoch: number = 0): Promise<boolean> {
    // 用局部引用避开 ArkTS 的 null 推断（它看不到外层做过的检查）
    const eng = this.engine;
    const g2p = this.g2p;
    if (eng === null || g2p === null) {
      return false;
    }
    let stage: string = 'g2p';
    try {
      const segs: string[] = TtsText.split(clean);
      const chunks: Float32Array[] = [];
      let totalT2d: number = 0;
      let totalM2w: number = 0;
      for (let i = 0; i < segs.length; i++) {
        if (epoch !== this.speechEpoch || this.pageHidden) {
          return false;
        }
        const gr: G2PResult = g2p.textToIds(segs[i]);
        if (gr.ids.length === 0) {
          continue;
        }
        stage = 'synth';
        this.report(`合成 ${i + 1}/${segs.length}…`);
        // 超时兜底：正常单句合成 ~0.9s，8s 是 8 倍余量。
        // 为什么要超时：异常音素序列（例如中文泄漏进 G2P）
        // 会让 MindSpore Lite 的 resize/推理卡死（实测过），
        // 这里主动放弃，不让整个 speakChain 被一个坏句子堵死。
        const r: SynthResult = await Promise.race([
          eng.synth(gr.ids, null, this.speakerId, 1.0, 0.667, null),
          new Promise<SynthResult>((_: (v: SynthResult) => void, rej: (e: Error) => void) => {
            setTimeout(() => {
              rej(new Error('synth timeout'));
            }, 8000);
          })
        ]);
        chunks.push(r.audio);
        totalT2d += r.t2dMs;
        totalM2w += r.m2wMs;
      }
      if (chunks.length === 0) {
        this.report('G2P 无有效音素（可能是汉字未收录）');
        return false;
      }
      const meta: ModelMeta | null = eng.getMeta();
      const sr: number = meta === null ? 22050 : meta.sample_rate;
      let pcm: Float32Array = chunks.length === 1
        ? chunks[0]
        : TtsText.concatWithGap(chunks, sr, TtsText.GAP_MS);
      pcm = TtsText.normalizePeak(pcm, 0.95);
      const dur: number = pcm.length / sr;
      this.report(`合成完 ${dur.toFixed(2)}s t2d=${totalT2d}ms m2w=${totalM2w}ms`);
      const npuOn: boolean = (AppStorage.get<boolean>('useNpu') ?? false) as boolean;
      this.logDiag(`synth-done dur=${dur.toFixed(2)}s t2d=${totalT2d}ms m2w=${totalM2w}ms backend=${npuOn ? 'npu' : 'cpu'}`);
      if (this.filesDir.length > 0) {
        try {
          eng.writeWav(pcm, this.filesDir + '/last.wav');
        } catch (e) { /* 忽略 */ }
      }
      // 合成完成、播放前：给调用方一个「即将开口」的时间点（长按延迟日志用）。
      if (onSynthDone !== undefined) {
        onSynthDone(totalT2d, totalM2w, dur);
      }
      if (epoch !== this.speechEpoch || this.pageHidden) {
        return false;
      }
      stage = 'play';
      let audioStarted: boolean = false;
      let interruptedByStop: boolean = false;
      const startCb = (): void => {
        audioStarted = true;
        if (onAudioStart !== undefined) {
          onAudioStart();
        }
      };
      const completeCb = (interrupted: boolean): void => {
        interruptedByStop = interrupted;
      };
      // 2026-12-15：情绪持续化 —— 和传给 Live2D 的是同一个 mood 参数，写进本卡 state.json
      // （空 cardId 不写；observeMood 只在情绪变化/首次时落盘，不增加每句的磁盘写）。
      if (this.cardId.length > 0 && this.filesDir.length > 0) {
        CardState.observeMood(this.filesDir, this.cardId, VitsHost.moodOf(clean));
        if (this.onCardDataChanged !== null) {
          try {
            this.onCardDataChanged();
          } catch (eCb) { /* UI 刷新失败不影响播放 */ }
        }
      }
      await this.playWithLipSync(pcm, sr, VitsHost.moodOf(clean), startCb, completeCb);
      return audioStarted && !interruptedByStop;
    } catch (e) {
      const err = e as BusinessError;
      const msg: string = (err !== null && err !== undefined && err.message) ? err.message : String(e);
      this.report(`✗${stage}: ${msg}`);
      return false;
    }
  }

  /** 播放 + 口型同步 + 情绪表情 */
  private async playWithLipSync(pcm: Float32Array, sr: number, mood: string,
    onAudioStart?: () => void, onComplete?: (interrupted: boolean) => void): Promise<void> {
    if (this.engine === null) {
      return;
    }
    const env: number[] = this.computeEnvelope(pcm, sr);
    const ctrl: webview.WebviewController | null = this.controller;
    if (ctrl !== null) {
      if (this.engineOn) {
        // 新引擎：情绪走 EngineBridge（宿主页转成参数总线里的 mood，几秒后自动回 neutral）
        EngineBridge.setMood(ctrl, mood);
      } else {
        try {
          ctrl.runJavaScript(`window.vits && window.vits.setMood('${mood}')`);
        } catch (e) { /* 忽略 */ }
      }
    }

    // ★ 口型改成「一次性把包络推给网页，由网页按时间自推进」。
    //
    // 原做法是 setInterval 每 40ms 调一次 runJavaScript(setMouth)。实测不灵：
    // AudioRenderer 的播放调用占着主线程，播放的那两三秒里 ArkTS 定时器被饿死，
    // 桥接调用基本不触发 → mouthLevel 一直是 0 → 嘴全程闭着
    //（用「强制 0.85」验证过：参数写入是有效的，问题只在值没送进来）。
    // 现在每帧由网页自己按 performance.now() 取幅度，和播放完全解耦，
    // 顺带把「每秒 25 次跨进程调用」也省掉了。
    //
    // 新引擎复用**同一份包络**（computeEnvelope 的结果），只是收件人换成
    // window.ZiYanHost；两条路的推法一致，所以口型观感可以对得上。
    if (ctrl !== null) {
      const scaled: number[] = [];
      for (let i = 0; i < env.length; i++) {
        scaled.push(Math.round(env[i] * 0.85 * 100) / 100);
      }
      if (this.engineOn) {
        EngineBridge.pushLipSync(ctrl, scaled, 20);
      } else {
        try {
          ctrl.runJavaScript(
            `window.vits && window.vits.startLipSync(${JSON.stringify(scaled)}, 20)`);
        } catch (e) { /* 忽略 */ }
      }
    }

    try {
      await this.engine.play(pcm, onAudioStart, onComplete);
    } finally {
      if (ctrl !== null) {
        if (this.engineOn) {
          EngineBridge.stopLipSync(ctrl);
        } else {
          try {
            ctrl.runJavaScript("window.vits && window.vits.stopLipSync()");
          } catch (e) { /* 忽略 */ }
        }
      }
    }
  }

  /** 算音频包络（每 20ms 一个 0..1 的幅度），用于口型 */
  private computeEnvelope(pcm: Float32Array, sr: number): number[] {
    const hop: number = Math.max(1, Math.floor(sr * 0.02));
    const n: number = Math.floor(pcm.length / hop);
    const env: number[] = [];
    let max: number = 1e-6;
    for (let i = 0; i < n; i++) {
      let sum: number = 0;
      const base: number = i * hop;
      for (let j = 0; j < hop; j++) {
        const v: number = pcm[base + j];
        sum += v * v;
      }
      const r: number = Math.sqrt(sum / hop);
      env.push(r);
      if (r > max) {
        max = r;
      }
    }
    for (let k = 0; k < env.length; k++) {
      env[k] = env[k] / max;
    }
    return env;
  }

  /** 从台词里猜情绪，驱动 Live2D 的眉毛/嘴型 */
  private static moodOf(text: string): string {
    if (/ふん|なによ|ばか|うるさい|遅い/.test(text)) {
      return 'angry';
    }
    if (/えっ|なっ|てれ|はずかし|…！/.test(text)) {
      return 'shy';
    }
    if (/ありがとう|うれしい|よかった|やった/.test(text)) {
      return 'happy';
    }
    if (/ごめん|すまない|残念|つらい/.test(text)) {
      return 'sad';
    }
    return 'neutral';
  }

  // ---- 状态注入 ----

  /**
   * 每轮对话前更新注入给 LLM 的情境（时间 + 天气）。
   *
   * ⚠️ 一律用假名：端侧 G2P 会丢掉阿拉伯数字（「0時11分」会整个消失）。
   */
  /**
   * 只应用 personaOverride，不注入时间/天气。
   *
   * 为什么要拆开：长按（摸头/戳肩）场景的 user 消息是固定的
   * 「（指揮官が頭を抚でた）」，时间/天气情境对它没意义。
   * 但每多 1 token 都是 prefill 时间（~27ms/token），省掉情境注入就是省掉 ~8 token / 0.2s。
   * 聊天（chat）场景还是走 updatePersonaContext（带时间/天气）。
   */
  private applyPersonaOverrideOnly(): void {
    if (this.persona === null) {
      return;
    }
    const ov: string = (AppStorage.get<string>('personaOverride') ?? '') as string;
    if (ov.length > 0) {
      this.persona.setSystemPrompt(ov);
    }
  }

  /**
   * 每轮对话的情境行（时间 + 如实声明看不见天气；一律假名/日语，端侧 G2P 不吞数字）。
   * 本地 PersonaEngine 与云端 CloudLlmEngine 共用，避免两条链路上下文口径漂移。
   */
  private buildContextLine(): string {
    const now: Date = new Date();
    const hh: number = now.getHours();
    const mm: number = now.getMinutes();
    const part: string = hh < 6 ? '深夜' : (hh < 12 ? '午前' : (hh < 18 ? '午後' : '夜'));
    let ctx: string = `今は${part}の${jaHour(hh)}${jaMinute(mm)}。`;

    // 天气已彻底移除（纯单机）。但要**如实告诉模型「看不见外面」**，
    // 否则用户说一句「今天好热」，模型会自己编一个天气接下去。
    ctx += '外の天気は見えない。';
    return ctx;
  }

  private updatePersonaContext(): void {
    if (this.persona === null) {
      return;
    }
    // 用户在「人格设置」里改过就立刻生效
    const ov: string = (AppStorage.get<string>('personaOverride') ?? '') as string;
    if (ov.length > 0) {
      this.persona.setSystemPrompt(ov);
    }
    // 本卡的长程记忆 + 最近对话（没有就是空串，不注入）；按 cardId 读，切卡/删除后下一轮即生效
    this.syncPersonaCardContext();
    this.persona.context = this.buildContextLine();
  }


  /** 城市 -> 经纬度（够用就行，不引地图 SDK） */
  static cityCoord(city: string): number[] {
    const table: Map<string, number[]> = new Map<string, number[]>();
    table.set('北京', [39.90, 116.40]);
    table.set('上海', [31.23, 121.47]);
    table.set('广州', [23.13, 113.26]);
    table.set('深圳', [22.54, 114.06]);
    table.set('成都', [30.57, 104.07]);
    table.set('杭州', [30.27, 120.16]);
    table.set('武汉', [30.59, 114.31]);
    table.set('西安', [34.34, 108.94]);
    table.set('南京', [32.06, 118.80]);
    table.set('重庆', [29.56, 106.55]);
    table.set('东京', [35.68, 139.69]);
    const c: number[] | undefined = table.get(city);
    return c !== undefined ? c : [39.90, 116.40];
  }

  // ---- 工具 ----

  /** 按触摸部位挑一句台词 */
  private pickLine(zone: string): LineEntry | null {
    if (this.lines.length === 0) {
      return null;
    }
    const keys: string[] = zone === 'head' ? KEYS_HEAD : KEYS_BODY;
    const cand: LineEntry[] = [];
    for (let i = 0; i < keys.length; i++) {
      for (let j = 0; j < this.lines.length; j++) {
        if (this.lines[j].key === keys[i]) {
          cand.push(this.lines[j]);
          break;
        }
      }
    }
    if (cand.length === 0) {
      return this.lines[0];
    }
    return cand[Math.floor(Math.random() * cand.length) % cand.length];
  }

  /**
   * 长按失败兜底挑台词：
   *   longpress_head/body → tap_head/body → 卡内任意台词。
   * 返回 null 只代表这张卡没有台词库（如 PMX 轻卡），由调用方用内置短句兜底。
   */
  private pickFallbackLine(zone: string): LineEntry | null {
    if (this.lines.length === 0) {
      return null;
    }
    const keys: string[] = zone === 'head' ? KEYS_LONG_HEAD : KEYS_LONG_BODY;
    const cand: LineEntry[] = [];
    for (let i = 0; i < keys.length; i++) {
      for (let j = 0; j < this.lines.length; j++) {
        if (this.lines[j].key === keys[i]) {
          cand.push(this.lines[j]);
          break;
        }
      }
    }
    if (cand.length > 0) {
      return cand[Math.floor(Math.random() * cand.length) % cand.length];
    }
    return this.pickLine(zone);
  }

  /**
   * 卡没有台词库时的内置通用兜底句（仅 LLM 失败时使用）。
   *
   * 为什么要有：PMX/轻卡可以只带外观/语音不带 lines.json（真机 pmx_clukay
   * diag 就是 `lines=0`）。LLM 失败时若再没有台词库就会完全无声，所以用中性、
   * 不绑定具体角色的日语短句兜底。正常长按仍走 LLM，卡自带台词库时不会走到这里。
   */
  private builtinFallbackLine(zone: string): LineEntry {
    const head: boolean = zone === 'head';
    return {
      key: head ? 'builtin_longpress_head' : 'builtin_longpress_body',
      text: head ? 'な、なに…？' : 'くすぐったい…',
      zh: head ? '什、什么…？' : '好痒…',
      ids: [],
      w_ceil: []
    };
  }

  private report(s: string): void {
    this.lastInfo = s;
    if (this.onStatus !== null) {
      this.onStatus(s);
    }
  }

  /**
   * 「没有声音可用」时给用户的一句话。
   *
   * 空壳状态（一张卡都没导入）是最常见的原因，这时说「引擎未就绪」会让人以为 App 坏了。
   * 判断依据：`active.txt` 为空、**或者指向的卡已经不在磁盘上**（升级/删卡后常见的残留）。
   * `getActiveId()` 只读几十字节，`find()` 会扫一遍 cards/ —— 但这条路只在「没有引擎又被点了」
   * 的时候才走，代价可以忽略。
   *
   * 注意本方法在 VitsHost 里（不是 Index）：VitsHost 没有 hasCard 这种 UI 状态，
   * 只能读卡片管理器。写错层会在编译期直接报错（Property 'hasCard' does not exist）。
   */
  private bootErrorText(): string {
    const mgr: CardManager | null = this.cards;
    if (mgr !== null) {
      try {
        const id: string = mgr.getActiveId();
        if (id.length === 0 || mgr.find(id) === null) {
          return '还没有角色卡 · 点左上角导入 .lcard';
        }
      } catch (e) { /* 读不到就当「有卡」，不要为了文案再抛一次 */ }
    }
    return '引擎未就绪';
  }

  // ---- 气泡生命周期（跟随 TTS 播放结束，2026-12-14；2026-12-15 纠正语义）----
  //
  // 旧行为：Web 页 showBubble 固定 setTimeout(4200) 自动隐藏，和语音时长无关；
  // 气泡先消失、语音还在说（长句 / 多句连播必现；engine-host.html 与 app.js 各一份）。
  // 不改 Web 文件：注入 BUBBLE_SYNC_JS 吞掉 4200ms 自动隐藏，改由这里的
  // 「语音播放结束 / 无语音文本兜底 / 用户打断」事件调用 __bubbleTts.hide()。
  // **有语音时唯一隐藏时机 = 语音播放结束（audio-end）**；任何 timeout 只可能出现在
  // 没有语音 pending/hold 的无语音兜底场景，并且只调用 hideBubble()，绝不停止语音。

  /** 在 Web 页安装气泡接管脚本（幂等；Web 重载后需重装） */
  installBubbleSync(): void {
    this.runBubbleJs(BUBBLE_SYNC_JS);
  }

  private runBubbleJs(js: string): void {
    const ctrl: webview.WebviewController | null = this.controller;
    if (ctrl === null) {
      return;
    }
    try {
      ctrl.runJavaScript(js);
    } catch (e) { /* 忽略：Web 未就绪 / 页面已销毁 */ }
  }

  /** 去空白后的字符数：兜底时长按「字数 × 字速」估，不用固定毫秒 */
  private static bubbleCharCount(zh: string, ja: string): number {
    const s: string = zh + ja;
    let n: number = 0;
    for (let i = 0; i < s.length; i++) {
      const ch: string = s.charAt(i);
      if (ch !== ' ' && ch !== '　' && ch !== '\n' && ch !== '\r' && ch !== '\t') {
        n++;
      }
    }
    return n;
  }

  /** 纯语音时长估算（无上限）：仅作无语音兜底的阅读时长估算 */
  private bubbleEstSpeechMs(chars: number): number {
    return Math.max(BUBBLE_FALLBACK_MIN_MS, chars * BUBBLE_FALLBACK_CHAR_MS);
  }

  /** 无语音兜底（有上限）：voice=failed/skipped、语音失败、无引擎时按文本长度显示 */
  private bubbleFallbackMs(chars: number): number {
    return Math.min(BUBBLE_FALLBACK_MAX_MS, this.bubbleEstSpeechMs(chars));
  }

  private clearBubbleHideTimer(): void {
    if (this.bubbleHideTimer !== -1) {
      clearTimeout(this.bubbleHideTimer);
      this.bubbleHideTimer = -1;
    }
  }

  private scheduleBubbleHide(delayMs: number, reason: string): void {
    this.clearBubbleHideTimer();
    const token: number = this.bubbleToken;
    this.bubbleHideTimer = setTimeout(() => {
      this.bubbleHideTimer = -1;
      if (token !== this.bubbleToken || !this.bubbleVisible) {
        return;
      }
      // 有语音在途（含排队/合成中）或流式还在生成：绝对不隐藏、不停止语音；
      // 之后的 audio-end / streamEnd 事件会重新按正确时机收气泡。
      if (this.bubblePending > 0 || this.bubbleStreamHolds > 0) {
        return;
      }
      this.hideBubble(reason);
    }, delayMs);
  }

  private scheduleBubbleFallback(): void {
    if (!this.bubbleVisible || this.bubblePending > 0 || this.bubbleStreamHolds > 0) {
      return;
    }
    this.scheduleBubbleHide(this.bubbleFallbackMs(this.bubbleChars), 'timeout');
  }

  /**
   * 立即隐藏并落一条取证日志：bubble show tts=<ms> hidden by=<audio-end|interrupt|timeout>。
   * 只改气泡显示与诊断，**绝不**调用 interruptSpeech / engine.interrupt / requestStop。
   */
  private hideBubble(reason: string): void {
    const wasVisible: boolean = this.bubbleVisible;
    const shownMs: number = wasVisible ? Math.max(0, Date.now() - this.bubbleShownAt) : 0;
    this.bubbleToken++;
    this.bubbleVisible = false;
    this.bubbleAccumJa = '';
    this.bubbleChars = 0;
    this.bubbleNoAudioContent = false;
    this.bubbleLastHadAudio = false;
    this.clearBubbleHideTimer();
    this.runBubbleJs(BUBBLE_SYNC_JS + '\nwindow.__bubbleTts && window.__bubbleTts.hide();');
    if (wasVisible) {
      this.logDiag(`bubble show tts=${shownMs} hidden by=${reason}`);
    }
  }

  /** 气泡显示/更新：所有气泡入口都走这里（状态与时序在 ArkTS；Web 仍用原 sayBi/sayAccum 渲染） */
  private bubbleRender(zh: string, ja: string, accum: boolean, sayCall: string): void {
    if (this.pageHidden) {
      return;
    }
    const now: number = Date.now();
    if (!this.bubbleVisible) {
      this.bubbleVisible = true;
      this.bubbleToken++;
      this.bubbleShownAt = now;
      this.bubbleAccumJa = '';
      this.bubbleLastHadAudio = false;
      this.bubbleNoAudioContent = false;
    }
    if (accum) {
      this.bubbleAccumJa = this.bubbleAccumJa.length > 0 ? (this.bubbleAccumJa + '　' + ja) : ja;
      this.bubbleChars = VitsHost.bubbleCharCount('', this.bubbleAccumJa);
    } else {
      this.bubbleAccumJa = ja;
      this.bubbleChars = VitsHost.bubbleCharCount(zh, ja);
    }
    // 当前内容出现时有没有排队/在播的语音：
    //  - 有 → 等这段语音播完（audio-end）再隐藏；
    //  - 没有 → 按文本长度兜底（timeout）。
    this.bubbleNoAudioContent = (this.bubblePending === 0);
    this.clearBubbleHideTimer();
    // 只有此刻没有任何在途/排队的语音（无语音卡、voice=skipped 无引擎等）才排文本兜底；
    // 有语音时等 speakText 的 pending 与完成事件。这里没有最大时长定时器。
    if (this.bubblePending === 0 && this.bubbleStreamHolds === 0) {
      this.scheduleBubbleFallback();
    }
    this.runBubbleJs(BUBBLE_SYNC_JS + '\n' + sayCall);
  }

  /** speakText 进入串行链：占用一段语音，取消已在倒计时的兜底隐藏 */
  private bubbleSpeakEnter(): void {
    this.bubblePending++;
    this.bubbleNoAudioContent = false;
    this.clearBubbleHideTimer();
  }

  /**
   * speakText 结束（合成+播放真正完成，或失败/被取消）。
   * @param hadAudio 本次是否真的把音频送进 AudioRenderer（false = 合成失败/无语音/被取消）
   * @param epoch 进入 speakText 时的 speechEpoch；被打断后的旧任务不得再动新气泡
   */
  private bubbleSpeakExit(hadAudio: boolean, epoch: number): void {
    // 被打断的旧任务（epoch 已过期）不再触碰新气泡，也不参与新 epoch 的 pending 计数
    if (epoch !== this.speechEpoch) {
      return;
    }
    if (this.bubblePending > 0) {
      this.bubblePending--;
    }
    if (this.bubblePending > 0 || !this.bubbleVisible) {
      return;
    }
    if (this.bubbleStreamHolds > 0) {
      this.bubbleLastHadAudio = hadAudio;
      return;
    }
    if (hadAudio) {
      this.bubbleLastHadAudio = true;
      if (this.bubbleNoAudioContent) {
        this.scheduleBubbleFallback();
      } else {
        this.scheduleBubbleHide(BUBBLE_AUDIO_END_GRACE_MS, 'audio-end');
      }
    } else {
      this.bubbleLastHadAudio = false;
      this.scheduleBubbleFallback();
    }
  }

  /** 流式生成开始：期间不因单句播完而隐藏气泡（上句播完→下句开始不闪） */
  private bubbleStreamBegin(): void {
    this.bubbleStreamHolds++;
    // 上一轮留下的气泡（无语音在途、仅兜底展示中）先收掉：
    // 新一轮的首句 bubbleAccum 必须从空内容开始，不能把新句累加到上一轮台词后面。
    if (this.bubbleVisible && this.bubblePending === 0) {
      this.hideBubble('interrupt');
    }
    this.clearBubbleHideTimer();
  }

  /** 流式生成结束（正常/失败/超时都调用）：按「有无语音、内容是否后补」决定隐藏方式 */
  private bubbleStreamEnd(): void {
    if (this.bubbleStreamHolds > 0) {
      this.bubbleStreamHolds--;
    }
    if (this.bubbleStreamHolds > 0 || !this.bubbleVisible || this.bubblePending > 0) {
      return;
    }
    if (this.bubbleNoAudioContent || !this.bubbleLastHadAudio) {
      this.scheduleBubbleFallback();
    } else {
      this.scheduleBubbleHide(BUBBLE_AUDIO_END_GRACE_MS, 'audio-end');
    }
  }

  /** 页面隐藏/回到后台：停止播放并清气泡（Index.onPageHide 调用） */
  onPageHidden(): void {
    this.pageHidden = true;
    this.interruptSpeech('page-hide');
  }

  /** 页面重新可见：恢复气泡/播放（Index.onPageShow 调用） */
  onPageShown(): void {
    this.pageHidden = false;
    this.installBubbleSync();
  }

  /**
   * 主动关怀（Proactive）是否安全播报：页面可见、没有用户对话在跑、气泡/语音队列空闲。
   * public：Index 的 LLM 生成注入（aboutToAppear 里的闭包）需要用它做门控。
   */
  isProactiveIdle(): boolean {
    return !this.pageHidden && !this.busy && !this.bubbleVisible && this.bubblePending <= 0
      && this.bubbleStreamHolds <= 0;
  }

  /**
   * 主动关怀台词：不打断正在进行的对话 / 录音 / 已隐藏页面。返回宿主是否已展示/播放。
   * 服务只负责产出 {textJa,textZh,text}；气泡 + 朗读 + 状态条都在这里做（不自己生成）。
   */
  async sayProactive(u: ProactiveUtterance): Promise<boolean> {
    if (!this.isProactiveIdle()) {
      return false;
    }
    this.bubbleBi(u.textZh, u.textJa);
    await this.speakText(u.text);
    this.report(u.text);
    this.logDiag('proactive: shown kind=' + u.kind + ' slot=' + u.slot + ' source=' + u.source
      + ' reason=' + u.reason);
    return true;
  }

  /**
   * 打断当前语音（切卡/切页面/回退/手动停止的统一入口）：
   *  ① speechEpoch++：排队中的旧句不再播放、旧回调不再动气泡；
   *  ② AudioRenderer 立即停写 + flush；③ LLM/云端请求停止（避免隐藏后又冒出新气泡）；
   *  ④ 立即隐藏气泡（diag: hidden by=interrupt）。
   *
   * ⚠️ 只允许用户真实动作 / 页面生命周期调用（切卡、切页/后台、录音、页面销毁、切后端）；
   *    **严禁**从气泡超时 / 文本兜底 / 流式结束等路径调用，否则会变成「气泡时长截断语音」。
   */
  interruptSpeech(reason: string): void {
    const hadActivity: boolean = this.busy || this.bubbleVisible || this.bubblePending > 0
      || this.bubbleStreamHolds > 0;
    if (!hadActivity) {
      // 没有语音/气泡/生成在途：不碰引擎、不请求停止（空闲时的生命周期回调是 no-op）
      return;
    }
    this.speechEpoch++;
    // 旧 epoch 的排队语音全部作废：pending 归零，避免旧任务的 finally 干扰新一轮气泡
    this.bubblePending = 0;
    try {
      if (this.persona !== null) {
        this.persona.requestStop();
      }
    } catch (e) { /* 忽略 */ }
    try {
      this.cloudLlm.requestStop();
    } catch (e) { /* 忽略 */ }
    const eng: VitsEngine | null = this.engine;
    if (eng !== null) {
      try {
        eng.interrupt();
      } catch (e) { /* 忽略 */ }
    }
    const ctrl: webview.WebviewController | null = this.controller;
    if (ctrl !== null) {
      if (this.engineOn) {
        EngineBridge.stopLipSync(ctrl);
      } else {
        try {
          ctrl.runJavaScript("window.vits && window.vits.stopLipSync()");
        } catch (e) { /* 忽略 */ }
      }
    }
    this.hideBubble('interrupt');
    this.logDiag('speech interrupt reason=' + reason);
  }

  /** 气泡：只显示日语 */
  private bubble(text: string): void {
    this.bubbleBi('', text);
  }

  /** 气泡：流式日语逐句累积显示（只显示不覆盖） */
  private bubbleAccum(ja: string): void {
    if (this.controller === null) {
      return;
    }
    const esc = (str: string): string => str.split('\\').join('\\\\').split('"').join('\\"');
    this.bubbleRender('', ja, true, `window.vits && window.vits.sayAccum("${esc(ja)}")`);
  }

  /** 气泡：主行中文 + 副行日语 */
  private bubbleBi(zh: string, ja: string): void {
    if (this.controller === null) {
      return;
    }
    const esc = (s: string): string => s.split('\\').join('\\\\').split('"').join('\\"');
    this.bubbleRender(zh, ja, false, `window.vits && window.vits.sayBi("${esc(zh)}","${esc(ja)}")`);
  }

  /** 追加一行对话日志（脱离界面也能确认端到端是否跑通） */
  private logChat(line: string): void {
    if (this.filesDir.length === 0) {
      return;
    }
    try {
      const lg = fileIo.openSync(this.filesDir + '/chat.log',
        fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.APPEND);
      const s: string = `${new Date().toISOString()} ${line}\n`;
      fileIo.writeSync(lg.fd, new util.TextEncoder().encodeInto(s).buffer);
      fileIo.closeSync(lg);
    } catch (e) { /* 日志失败不影响主流程 */ }
  }

  private logErr(line: string): void {
    if (this.filesDir.length === 0) {
      return;
    }
    try {
      const lg = fileIo.openSync(this.filesDir + '/llm_err.log',
        fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.APPEND);
      const s: string = `${new Date().toISOString()} ${line}\n`;
      fileIo.writeSync(lg.fd, new util.TextEncoder().encodeInto(s).buffer);
      fileIo.closeSync(lg);
    } catch (e) { /* 忽略 */ }
  }
}

// ============================================================================
// Index：首页 UI
// ============================================================================

@Entry
@Component
struct Index {
  // ---- 状态 ----
  private controller: webview.WebviewController = new webview.WebviewController();
  /**
   * Web 到底加载哪一页：默认旧页面（index.html = Cubism Core + PixiJS）。
   * 新引擎（engine-host.html）只在 EngineBridge.isEnabled() 为 true 时才选；
   * 运行时任何一步失败 → 这个 @State 改回旧页面，Web 组件会跟着重载（= 自动回退）。
   * 为什么用 @State 而不是 if/else 两份 Web：两份会把 javaScriptProxy/回调/尺寸那 30 行
   * 各抄一遍，以后改一处漏一处（旧代码已经踩过「分叉两份各修一个 bug」的坑）。
   */
  @State webPage: string = EngineBridge.LEGACY_PAGE;
  /**
   * 隐私政策是否已经同意（启动闸门，2026-12-17 从 1.0 商店版恢复）。
   *
   * false 时：startAfterConsent()/boot() **不执行**，build() 最上层铺 PrivacyGate 全屏覆盖。
   * 这样「读沙箱 / 恢复目录授权 / 注册代理提醒 / 申请麦克风」都发生在同意之后，
   * 满足 AGC「首次启动、在收集/使用权限前须明示同意」的要求。
   * 已同意（文件存在且版本匹配）的用户直接进正常流程，看不到这一层。
   */
  @State privacyAgreed: boolean = false;
  /** 同意后的启动流程只允许跑一次：正常启动跑一次，或在隐私弹窗点同意后补跑一次 */
  private bootStarted: boolean = false;
  /** 本次运行是否走新引擎（EngineBridge 的镜像，省得每帧问一遍） */
  private engineOn: boolean = false;
  /**
   * PMX 外观正在加载中（防重入）。
   *
   * 为什么需要：冷启时 CardSession 的外观步骤会「等宿主页就绪再注入」，
   * 而 onWebReady/onPageEnd 的 pending 补切可能在同一时刻也触发一次 ——
   * 没有这个闸门会重复注入两遍 5MB 数据（慢，且第二遍可能顶掉第一遍）。
   */
  private pmxLoadInFlight: boolean = false;
  private host: VitsHost = new VitsHost();
  private engine: VitsEngine | null = null;
  private g2p: G2P | null = null;
  /** 当前角色卡语言（ja / zh / 空串=不限）；reloadWithBackend 重载 G2P 时沿用 */
  private cardLang: string = '';
  private rm: resourceManager.ResourceManager | null = null;
  private ctx: common.UIAbilityContext | null = null;

  @State probeText: string = '正在启动…';
  /** 顶部胶囊显示的角色名：启动/切卡成功后从当前卡读出来缓存。
   *  不要直接在 build() 里调 cards.find() —— 它会扫目录，每帧扫太慢。
   *
   *  上架版**不内置任何角色**，所以这里不能再写死 'HK416'（那是已移除的内置卡名）。
   *  没有激活卡时显示「未载入角色」，点进去就是角色卡页面去导入 —— 这才是真实状态。 */
  @State cardName: string = '未载入角色';
  /** 是否已有激活的角色卡。没有卡时收起「对话」按钮 —— 没角色可聊，点了只会让人困惑。 */
  @State hasCard: boolean = false;
  @State cardMsg: string = '';
  @State showInput: boolean = false;
  /** 输入框占位提示：不写死角色名（内置卡已移除），由当前卡名动态决定 */
  @State draft: string = '';
  @State listening: boolean = false;
  /** 是否显示状态条（短暂显示后淡出，避免长期占屏） */
  @State showStatus: boolean = true;
  // ---- 角色状态 / 长程记忆 / 日记（2026-12-15；全部按当前卡读取，切卡/对话后刷新）----
  @State stateMoodLabel: string = '平静';
  @State stateRelationLabel: string = '初识';
  @State stateAffinity: number = 0;
  @State stateTalkCount: number = 0;
  @State showMemoryPanel: boolean = false;
  @State memoryFacts: MemoryFact[] = [];
  @State memorySummary: string = '';
  @State diaryDays: DiaryDay[] = [];

  /** 当前真正加载的语音模型（meta.json 路径）。语义是「现在跑的是哪个模型」，
   *  reloadWithBackend（NPU 切换）直接拿它重载，所以只能由 CardSession 第 5 步写。
   *
   *  初值 = CardSession.BUILTIN_META = **空串**（空壳占位）：一张卡都没有时，
   *  onPageShow 里 `currentCardRoot.length > 0` 的守卫会拦住 NPU 重载，
   *  绝不会去读 `models/hk416/meta.json`（内置模型已从包里删除）。 */
  private currentCardRoot: string = CardSession.BUILTIN_META;
  private useNpu: boolean = false;
  private lastNpu: boolean = false;
  /** 状态自动隐藏的定时器 */
  private statusTimer: number = -1;
  /** 【临时实验】监听 Cards 页发来的「选目录后 mkdir」触发信号 */
  private timerId: number = -1;
  /**
   * 2026-12-17（cloud 独立包名修复）：首次回首页的「Download 目录保障」流程是否已在本页实例启动过
   * （防重入）；是否已经弹过授权说明（同进程内不重复弹）。
   */
  private downloadDirFlowStarted: boolean = false;
  private downloadDirPromptShown: boolean = false;
  /**
   * 2026-12-17 崩溃加固（docs/CRASH_RCA_2026-12-17.md）：
   * 页面可见代次（onPageShow / onPageHide / aboutToDisappear 各 ++）、是否可见、
   * 「转场结束后」任务的定时器句柄。过期回调靠 seq + pageVisible 双重守卫丢弃。
   */
  private pageShowSeq: number = 0;
  private pageVisible: boolean = false;
  private pageSettledTimer: number = -1;

  // ---- 生命周期 ----

  /**
   * 同步关键标记 → HiLog（RCA_TAG）。
   *
   * 为什么不用 logDiag：DiagLog 是异步批量写盘，崩溃时还没落盘的尾巴会丢
   * （R2 20:17:50 那次 diag 就断在 `syncPublicCards: copied 2…`）；HiLog 是同步的，
   * 而且 HiviewDFX 的 cppcrash 日志会附上崩溃前最后一段 hilog（本次故障正是靠它还原了
   * 49.878 CEF → 49.912/50.033 MS_LITE → 50.159 stat -2 → 50.177 SIGSEGV 的先后顺序）。
   * 只在生命周期/切卡关键点各打一行，不写文件、不刷缓冲，正常使用没有额外 I/O。
   */
  private rcaSync(msg: string): void {
    hilog.info(RCA_DOMAIN, RCA_TAG, '%{public}s', msg);
  }

  aboutToAppear(): void {
    // ★ 必须先注册 controller（不涉及权限/读写盘）：Web 加载完成会回调 vitsHost.onReady()。
    this.host.controller = this.controller;
    // ★ 隐私闸门（上架硬门槛，2026-12-17 从 1.0 商店版恢复）：必须在**使用/申请任何权限之前**拿到同意。
    //   未同意时这一行之后什么都不做 —— EngineBridge.init / InferenceMode / Proactive / NLReminder /
    //   CloudTools / CloudLlmEngine / boot() 都会读沙箱文件或触碰系统能力，全部推迟到同意之后。
    //   同意后由 PrivacyGate 的 onAgree 回调补调 startAfterConsent()（见 onPrivacyAgree）。
    this.privacyAgreed = PrivacyConsent.isAgreed(this.filesDirOrEmpty());
    if (this.privacyAgreed) {
      this.startAfterConsent(false);
    }
  }

  /**
   * 沙箱 filesDir。
   *
   * 为什么不用 this.ctx：startAfterConsent() 之前 ctx 还是 null，而隐私闸门恰恰要在那之前判断。
   * 拿不到 Context 时返回空串 —— PrivacyConsent.isAgreed('') 返回 false（fail-closed），
   * 也就是「读不到就再问一次」，不会静默放行。
   */
  private filesDirOrEmpty(): string {
    try {
      const c = getContext(this) as common.UIAbilityContext;
      if (c === null || c === undefined) {
        return '';
      }
      return c.filesDir;
    } catch (e) {
      return '';
    }
  }

  /**
   * 隐私弹窗：用户点了「同意并继续」。
   *
   * 先落盘再放行。写盘失败也放行本次使用：写不进去还继续拦着，用户就永久进不去应用了；
   * 代价只是下次冷启动会再问一次（isAgreed 读不到同样返回 false）。
   */
  private onPrivacyAgree(): void {
    const dir: string = this.filesDirOrEmpty();
    const ok: boolean = PrivacyConsent.agree(dir);
    console.info('[privacy] agreed version=' + PrivacyConsent.POLICY_VERSION
      + ' persisted=' + (ok ? 'ok' : 'FAILED'));
    this.privacyAgreed = true;
    this.startAfterConsent(true);
  }

  /** 隐私弹窗：用户点了「暂不同意」→ 退出应用，不进入主界面 */
  private onPrivacyExit(): void {
    try {
      const c = getContext(this) as common.UIAbilityContext;
      c.terminateSelf();
    } catch (e) {
      const err = e as BusinessError;
      console.error('[privacy] terminateSelf failed: ' + err.message);
    }
  }

  /**
   * 同意隐私政策（或已同意的正常启动）之后才执行的启动流程。
   * 主体就是原来的 aboutToAppear（整体搬到这里，语义一行未改），外层多了一道隐私闸门。
   *
   * @param fromGate true = 刚刚在 PrivacyGate 点了同意；Web 可能在闸门期间就已经加载完成
   *                 （onWebReady / onPageEnd 已被未同意守卫挡掉），boot 结束后要主动补一次
   *                 气泡接管脚本 + pending 外观，否则用户要杀进程重启才看得到外观。
   */
  private startAfterConsent(fromGate: boolean): void {
    if (this.bootStarted) {
      return;
    }
    this.bootStarted = true;
    // ★ 新引擎开关必须在这里读（build() 之前）：Web 的 src 由它决定，晚一步就来不及。
    //   读的是 sandbox 的 files/engine.conf：没有该文件 → false → 走旧 index.html，
    //   所以「装上就是旧体验」这件事不依赖任何界面状态。
    try {
      const ctx0: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
      this.ctx = ctx0;
      this.engineOn = EngineBridge.init(ctx0.filesDir, (m: string) => {
        this.logDiag(m);
      });
      if (this.engineOn) {
        this.webPage = EngineBridge.HOST_PAGE;
      }
      // ★ PMX/MMD 卡：必须在 **Web 组件创建之前**决定用 engine-host.html。
      //
      // 为什么不能等切卡时再改 webPage：真机实测（2026-12-12）engine.conf=false 冷启、
      // 激活卡是 PMX 时，运行期把 @State webPage 从 legacy 改成 host **不会**加载新页面
      // （onPageEnd 走完也只有旧页面），结果是一整块黑屏。所以冷启时先偷看 active.txt +
      // card.json：只要激活卡是 PMX，就直接用宿主页，并把 engine.conf 持久化成 true
      // （PMX 无法在旧页面渲染，这个用户从今往后都必须走新引擎）。
      if (!this.engineOn && this.activeCardIsPmx(ctx0.filesDir)) {
        EngineBridge.enable();
        const saved: boolean = EngineBridge.persist(true);
        this.engineOn = true;
        this.webPage = EngineBridge.HOST_PAGE;
        this.logDiag('engine: 激活卡是 PMX → 冷启直接用 engine-host.html（engine.conf 持久化='
          + (saved ? 'ok' : 'FAILED') + '）');
      }
    } catch (e) {
      // 开关读不到就按默认走，绝不因为开关本身让 App 起不来。
      // local（商店版）包内已无 Core / cubism4.min.js → 只能走宿主页（旧页面脚本 404）。
      this.engineOn = !InferenceMode.isCloudFlavor();
      this.webPage = this.engineOn ? EngineBridge.HOST_PAGE : EngineBridge.LEGACY_PAGE;
    }
    // 推理方式（本地 / 联网）：读 files/inference_mode.txt（默认 local；local flavor 强制 local）。
    // 独立 try/catch：读不到模式不能影响上面的引擎开关；boot() 里据此决定是否弹模式选择页。
    try {
      const ctxMode: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
      InferenceMode.init(ctxMode.filesDir, (m: string) => {
        this.logDiag(m);
      });
      // AI 助手·主动关怀 / 自然语言提醒（2026-12-15）：读 files/proactive.json + files/nl_reminders.json
      Proactive.init(ctxMode.filesDir);
      NLReminder.init(ctxMode.filesDir);
      // 联网智能（cloud flavor 专属）：读 files/cloud_tools.json。
      // local flavor 不进入此分支（isCloudFlavor() 为 false，CloudTools 也不会被触碰）。
      if (InferenceMode.isCloudFlavor()) {
        CloudTools.init(ctxMode.filesDir, (m: string) => {
          this.logDiag(m);
        });
        // 云端对话（OpenAI 兼容 API）：读 files/llm_cloud.json + 安全存储里的 API Key。
        // 同样只在 cloud flavor 内初始化；local 包不读配置、不碰安全存储、不发请求。
        CloudLlmEngine.init(ctxMode, (m: string) => {
          this.logDiag(m);
        }).catch((e: Error) => {
          this.logDiag('cloudllm init failed: ' + e.message);
        });
        // 主动关怀的天气注入（cloud only）：未开联网工具/未同意隐私/失败时 executeToolCall 返回 null
        // → Proactive 退回纯时间模板；1.2s 超时由 Proactive 自己兜底。
        Proactive.setWeatherFetcher((): Promise<ProactiveWeatherInfo | null> => {
          return CloudTools.executeToolCall('weather', '')
            .then((r: CloudToolChatResult | null): ProactiveWeatherInfo | null => {
              return r === null ? null : Proactive.weatherFromSummary(r.ok, r.zh.length > 0 ? r.zh : r.summary);
            })
            .catch((e: Error): ProactiveWeatherInfo | null => null);
        });
        // 主动关怀的 LLM 生成（cloud only，可选）：只在用户没有对话/录音/气泡在途时走云端；
        // 未就绪/失败返回 null（Proactive 2.5s 超时后回落模板），不抢用户对话的流。
        Proactive.setLlmGenerator((prompt: string): Promise<string | null> => {
          if (!CloudLlmEngine.ready() || this.listening || !this.host.isProactiveIdle()) {
            return Promise.resolve(null);
          }
          return this.host.cloudLlm.chat(prompt, false)
            .then((reply: PersonaReply): string | null => {
              return (reply.ja.length > 0 && reply.zh.length > 0) ? (reply.ja + '|||' + reply.zh) : null;
            })
            .catch((e: Error): string | null => null);
        });
      }
    } catch (e) {
      InferenceMode.init('', null);
    }
    // VitsHost 的口型/情绪推送要知道收件人是谁（window.vits / window.ZiYanHost）
    this.host.engineOn = this.engineOn;
    // 新引擎报错 → 回退旧页面的唯一入口（见 VitsHost.onError 的 ENGINE: 分支）
    this.host.onEngineFail = (reason: string): void => {
      this.fallbackToLegacy(reason);
    };
    // ★ 必须在这里注册（不能放 boot 里）：Web 加载完成会立刻回调 vitsHost.onReady()，
    //   而 boot() 里有多个 await，注册晚一步就永远收不到（实测 onWebReady 只有放在最前面才触发）。
    this.host.onWebReady = (): void => {
      // Web 就绪：先装气泡接管脚本（吞掉 Web 里的 4.2s 自动隐藏，改由 TTS 结束事件隐藏）
      this.host.installBubbleSync();
      // Web 就绪后补切 boot 阶段没能应用的外观。
      // pending 由 CardSession 独占持有：挂起点只有一处（第 4 步），
      // 这里只负责「取走 + 应用 + 失败挂回」，不再自己维护一份 pending 字段
      // （以前 Index 里那份会被误清，实测踩过）。
      this.retryPendingAppearance('onWebReady').catch((e: Error) => {
        this.logDiag('onWebReady: retry pending appearance failed ' + e.message);
      });
    };
    this.host.controller = this.controller;
    this.host.onStatus = (s: string) => {
      this.probeText = s;
      this.flashStatus();
    };
    // 本卡记忆/状态/历史/日记在对话后异步落盘时（VitsHost.scheduleRemember），回调刷新首页标签与面板
    this.host.onCardDataChanged = (): void => {
      this.refreshCardViews();
    };
    this.boot().then((): void => {
      if (!fromGate || !this.privacyAgreed) {
        return;
      }
      // 闸门期间 Web 已就绪的兜底：补装气泡接管脚本（气泡内 AI 标识依赖它）并补切外观。
      this.host.installBubbleSync();
      this.retryPendingAppearance('afterConsent').catch((e: Error) => {
        this.logDiag('afterConsent: retry pending appearance failed ' + e.message);
      });
    }).catch((e: Error) => {
      this.logDiag('boot failed: ' + e.message);
    });
  }

  /**
   * 主动关怀触发（2026-12-15）：冷启 / 回前台各一次（Proactive 内部按「日期|时段」去重 +
   * 安静时段/开关判定）。没有激活卡（cardLang 空）时不触发；失败只记 diag，不影响正常功能。
   */
  private proactiveGreet(trigger: string): void {
    if (this.cardLang.length === 0) {
      return;
    }
    const lang: string = this.cardLang;
    const p: Promise<ProactiveUtterance | null> = trigger === 'cold_start'
      ? Proactive.onColdStart(lang) : Proactive.onForeground(lang);
    p.then((u: ProactiveUtterance | null): void => {
      if (u !== null) {
        this.host.sayProactive(u).catch((e: Error): void => {
          this.logDiag('proactive: ' + e.message);
        });
      }
    }).catch((e: Error): void => {
      this.logDiag('proactive: ' + e.message);
    });
  }

  /**
   * 页面可见：只做「不碰 UI 树」的轻量同步（播放门控、前台定时器、诊断），
   * 其余（记忆面板、NPU/人格模型重载、pendingCardId 切卡）推迟到转场结束之后（onPageSettled）。
   *
   * 2026-12-17 R2 偶发 native 崩溃（docs/CRASH_RCA_2026-12-17.md）：
   * 从角色卡页 router.back() 回来时，StageManager::PopPage 先同步 FirePageShow（→ 本回调），
   * 再 StartTransition 播默认 450ms 的 POP 转场（期间退场页 + 入场页同时在 stage 树上）。
   * 以前这里同步改 cardName/probeText 并立刻起 CardSession.activate（→ VITS MS_LITE init 阻塞
   * 主线程 ~300ms）：被标脏的 TopBar Text 要等下一帧 FlushVsync 才 updateFunc，正好落在转场窗口；
   * faultlog 显示崩在 ArkUI 的 TextModelNG::SetTextColor（Index.ets:4253，即
   * Text(this.cardName).fontColor(Theme.textMain)）。现在把改状态/重活挪到转场结束之后，
   * 并用 pageShowSeq 代次守卫过期回调；onPageHide/aboutToDisappear 取消定时器但不清
   * pendingCardId（保留给下一次 onPageShow / onPageSettled 消费）。
   */
  onPageShow(): void {
    // 未同意隐私政策时页面回调一律不做事：此刻 boot() 还没跑，ctx / host.filesDir 都是空，
    // 任何文件或权限操作都不该发生（本页此时被 PrivacyGate 全屏盖住，用户也点不到东西）。
    // 从隐私弹窗点《隐私政策》进 Legal 再返回时也会走到这里：同样直接返回，闸门保持不变。
    if (!this.privacyAgreed) {
      return;
    }
    this.pageShowSeq++;
    const seq: number = this.pageShowSeq;
    this.pageVisible = true;
    // 页面重新可见：恢复气泡/播放门控（后台期间被抑制的旧回调不会再冒泡）
    this.host.onPageShown();
    // 主动关怀：回前台问候 + 前台定时器（60s；离开页面/后台时在 onPageHide 停掉）
    this.proactiveGreet('foreground');
    Proactive.startForegroundTimer((): string => this.cardLang, (u: ProactiveUtterance): void => {
      this.host.sayProactive(u).then((shown: boolean): void => {
        if (!shown) {
          this.logDiag('proactive: skipped (busy/hidden)');
        }
      }).catch((e: Error): void => {
        this.logDiag('proactive: ' + e.message);
      });
    });
    // 诊断：确认页面显示回调真的被调用了（卡片切换依赖它）
    const pendingNow: string = (AppStorage.get<string>('pendingCardId') ?? '') as string;
    this.logDiag('onPageShow pending=' + pendingNow + ' seq=' + seq);
    this.rcaSync('pageShow seq=' + seq + ' pending=' + pendingNow);
    // 改 @State / 起 VITS / 切卡 一律延到转场结束（PAGE_SETTLE_MS）之后
    this.schedulePageSettled(seq);
  }

  /**
   * 排一次「转场结束后」的工作（PAGE_SETTLE_MS）。同一次显示只保留最新一个定时器；
   * 过期（页面又 hide 过 / 又 show 过）的定时器即使触发也会被 seq + pageVisible 守卫丢弃。
   */
  private schedulePageSettled(seq: number): void {
    if (this.pageSettledTimer !== -1) {
      clearTimeout(this.pageSettledTimer);
      this.pageSettledTimer = -1;
    }
    this.pageSettledTimer = setTimeout(() => {
      this.pageSettledTimer = -1;
      if (seq !== this.pageShowSeq || !this.pageVisible) {
        this.logDiag('onPageSettled: 丢弃过期回调 seq=' + seq + ' cur=' + this.pageShowSeq
          + ' visible=' + this.pageVisible);
        this.rcaSync('settled.stale seq=' + seq + ' cur=' + this.pageShowSeq);
        return;
      }
      this.onPageSettled(seq);
    }, PAGE_SETTLE_MS);
  }

  /**
   * onPageShow 的「重活」部分：转场结束、页面树稳定后才执行（以前是 onPageShow 里直接同步跑）。
   * 内容与原 onPageShow 的后半段一一对应：openMemoryPanel / NPU 重载 / 人格 override /
   * pendingPersonaModel / pendingCardId → activateCard。
   */
  private onPageSettled(seq: number): void {
    this.rcaSync('settled seq=' + seq);
    // 从「角色卡」页的「记忆与日记」入口返回：打开首页记忆面板（标记用后即清，不重复触发）
    if (AppStorage.get<boolean>('openMemoryPanel') === true) {
      AppStorage.setOrCreate('openMemoryPanel', false);
      this.openMemoryPanel();
    }
    // NPU 开关变了：用同一张卡重新加载
    const npuNow: boolean = (AppStorage.get<boolean>('useNpu') ?? false) as boolean;
    if (npuNow !== this.lastNpu && this.currentCardRoot.length > 0) {
      this.lastNpu = npuNow;
      this.useNpu = npuNow;
      this.reloadWithBackend();
      return;
    }
    // 从人格页返回：把 override 应用上。
    // 这条不属于「切卡」—— 是用户手改人格，不能并进 CardSession（否则会把用户手写的内容
    // 当成卡的人格再写一遍，语义就乱了）。
    const ov: string = (AppStorage.get<string>('personaOverride') ?? '') as string;
    if (ov.length > 0 && this.host.persona !== null) {
      this.host.persona.setSystemPrompt(ov);
    }

    // ★ 人格页选了新的人格模型（Active.txt 已由 PersonaEdit 写好）→ 重载 LLM。
    //
    // 为什么要这一步：`loadPersona()` 只在 boot 和导入模型后调，
    // 人格页只写了 active.txt，不重载就要重启 App 才生效。
    //
    // 顺序很关键：先清标记再加载（加载要 10-15 秒，不清的话期间任何一次
    // onPageShow 都会再触发一遍重载）。
    const pendingModel: string = (AppStorage.get<string>('pendingPersonaModel') ?? '') as string;
    if (pendingModel.length > 0) {
      AppStorage.setOrCreate('pendingPersonaModel', '');
      this.logDiag('onPageSettled: persona model changed -> ' + pendingModel + ', reloading LLM');
      this.probeText = '正在切换人格模型（' + pendingModel + '，需 10~15 秒）…';
      this.loadPersona();
    }
    // 选了新卡就热切换。
    // ⚠️ key 必须和 Cards.ets 写入的一致（pendingCardId）——
    // 之前一边写 pendingCardId、一边读 pendingCardRoot，导致切换永远不触发。
    const pendingId: string = (AppStorage.get<string>('pendingCardId') ?? '') as string;
    if (pendingId.length === 0) {
      return;
    }
    // 先清标记再切：切卡是异步的（要等 2~3 秒加载引擎），
    // 不清的话期间任何一次 onPageShow 都会把同一次切换再触发一遍。
    AppStorage.setOrCreate('pendingCardId', '');
    const mgr: CardManager | null = this.host.cards;
    const card: CardInfo | null = mgr === null ? null : mgr.find(pendingId);
    this.logDiag('switch want=' + pendingId + ' hit=' + (card === null ? 'no' : 'yes'));
    this.rcaSync('switch.consume want=' + pendingId + ' hit=' + (card === null ? '0' : '1') + ' seq=' + seq);
    if (card === null) {
      this.logDiag('switch: card not found');
      this.probeText = `切换失败：找不到卡「${pendingId}」`;
      this.flashStatus();
      return;
    }
    // ★ 唯一的切卡入口：语音 / 外观 / 人格 / 台词库 / 持久化全在 CardSession.activate 里，
    //   这里只调一次 —— 以前这段是「有语音分支 + 无语音分支」两份代码，两份各漏一样东西
    //   （人格、setActiveId 都漏过），这才是今天 5 个 bug 的共同成因。
    // 不 await：onPageSettled 是同步回调，等它会把 UI 卡住；结果由 activateCard 自己更新状态条。
    this.activateCard(card, true).catch((e: Error) => {
      this.logDiag('activateCard failed: ' + e.message);
    });
  }

  /**
   * 页面被隐藏（路由切走 / 应用进入后台）：立刻停播 + 清气泡。
   * 旧行为：Web 气泡 4.2s 自动消失，但 AudioRenderer 还在播；切走/后台会残留声音。
   */
  onPageHide(): void {
    // 未同意时什么都不做（没有在途任务，也不写 diag）；避免从隐私弹窗进 Legal 页时提前写盘。
    if (!this.privacyAgreed) {
      return;
    }
    // 作废在途的「转场结束后」任务（pageShowSeq++ 让已排队的回调也失效）；
    // 不清 pendingCardId：页面再次显示时 onPageShow 会重新排期并消费。
    this.pageVisible = false;
    this.pageShowSeq++;
    if (this.pageSettledTimer !== -1) {
      clearTimeout(this.pageSettledTimer);
      this.pageSettledTimer = -1;
    }
    this.logDiag('onPageHide: stop speech & hide bubble');
    this.rcaSync('pageHide seq=' + this.pageShowSeq);
    this.host.onPageHidden();
    Proactive.stopForegroundTimer();
  }

  /** 页面销毁：停播 + 清气泡 + 释放常驻 AudioRenderer */
  aboutToDisappear(): void {
    this.pageVisible = false;
    this.pageShowSeq++;
    if (this.pageSettledTimer !== -1) {
      clearTimeout(this.pageSettledTimer);
      this.pageSettledTimer = -1;
    }
    Proactive.stopForegroundTimer();
    this.host.interruptSpeech('page-destroy');
    const eng: VitsEngine | null = this.host.engine;
    if (eng !== null) {
      eng.releaseAudio().catch((e: Error) => { /* 释放失败忽略 */ });
    }
  }

  /**
   * 把人格 prompt 应用到 LLM（CardSessionDeps.applyPersona 的实现）。
   *
   * 2026-11-28 修复留下的行为：以前这段只写在「无语音轻卡」分支里，走 switchCard 的卡
   * （星野爱）persona 整个被跳过 → 外观/声音都对，说话还是 HK416。
   * 现在调用方只剩一个（CardSession 第 2 步），不会再出现「某条分支忘了调」。
   *
   * 为什么先写 AppStorage 再 setSystemPrompt：
   *  - loadPersona() 读的是 AppStorage.personaOverride：启动阶段人格模型还没加载完时，
   *    setSystemPrompt 无处可施，只能靠 AppStorage 在加载时生效；
   *  - 两处顺序反了会出现「本次生效、重启后又变回旧人格」。
   */
  private applyPersonaText(text: string): void {
    AppStorage.setOrCreate('personaOverride', text);
    const p: PersonaEngine | null = this.host.persona;
    if (p === null) {
      this.logDiag('applyPersona: 人格模型未加载，已写入 AppStorage（loadPersona 时生效）');
      return;
    }
    // setSystemPrompt 现在只置 warmDirty/warmupDone（不再在 UI 线程同步清 KV，
    // 避免等 warmup/generate 的 c->mtx 最长十几秒）。下一轮 chat 会先重建快照；
    // 万一有生成抢在重建前，C++ Generate 校验前缀不匹配会回退全量 prefill。
    // 计时写 diag：改后应稳定 <1ms（改前若正好在 warmup/生成中，会阻塞到那段结束）。
    const tSet: number = Date.now();
    p.setSystemPrompt(text);
    this.logDiag('applyPersona: setSystemPrompt ' + text.length + ' 字 ms=' + (Date.now() - tSet));
  }

  /** 返回键：输入框开着就只是收起，不退出 App */
  onBackPress(): boolean {
    if (this.showInput) {
      this.showInput = false;
      return true;
    }
    return false;
  }

  // ---- 启动与加载 ----

  /** 状态条显示 3 秒后自动淡出（避免一直挡着角色） */
  private flashStatus(): void {
    if (this.statusTimer !== -1) {
      clearTimeout(this.statusTimer);
    }
    this.showStatus = true;
    this.statusTimer = setTimeout(() => {
      this.showStatus = false;
      this.statusTimer = -1;
    }, 4000);
  }

  /**
   * 启动时处理「公共资源目录」（Download/com.livetts.app）。
   *
   * 三件事，全部后台做、绝不 await（模型加载都还没开始，卡在这儿会让开机更慢）：
   *  1. 激活持久化授权 —— 不激活的话，重启后哪怕 root_dir.txt 还在，URI 也不可用；
   *  2. 跑一次能力探针写 diag.log —— 手机上到底 A（枚举）还是 B（index.json）生效，
   *     只能靠 `hdc shell cat files/diag.log` 看真机结果，不能靠猜；
   *  3. 后台同步公共目录里的 .lcard（只补新增/变化的）。
   *
   * 为什么全部 try/catch 住：这是「可选增强」功能，任何一步失败都不该影响
   * 语音/人格/外观这些主流程（旧卡旧模型必须照常能用）。
   */
  private activateRootDir(mgr: CardManager): void {
    const ctx: common.UIAbilityContext | null = this.ctx;
    if (ctx === null) {
      return;
    }
    const uri: string = mgr.getRootUri();
    if (uri.length === 0) {
      return;
    }
    const filesDir: string = ctx.filesDir;
    this.logDiag('rootDir: uri=' + uri);
    ResourceDir.activate(uri).then((permErr: string) => {
      this.logDiag('rootDir: activatePermission '
        + (permErr.length === 0 ? 'ok' : 'skip (' + permErr + ')'));
      // 2026-12-17（cloud 独立包名修复）：DOWNLOAD 专属目录（picker.save(DOWNLOAD) 分配的
      // Download/<bundleName>）本来就不需要持久授权，checkPersistentPermission 对它必然报
      // 「未持久化（需要重新选择目录）」。以前在这里直接 return → 每次开机都停在
      // 「activatePermission fail」，ensureLayout / 探针 / 自动同步全都不执行
      // （KNOWLEDGE §11.5 旧缺口；store 的 diag 也一直是这行）。
      // 现在把「激活持久授权」当 best-effort：失败只记日志，继续做布局自愈 + 同步公共目录卡。
      // 目录真不可读时 syncPublicCards 会自行失败降级，不会影响语音/人格/外观主流程。
      // 资源目录布局自愈：cards / live2d / models / mods + README.txt（缺失自动补建；Core 只放 mods/）
      const layoutErr: string = ResourceDir.ensureLayout(uri);
      if (layoutErr.length > 0) {
        this.logDiag('rootDir layout: ' + layoutErr);
      }
      this.logDiag('rootDir probe:\n' + ResourceDir.probe(uri));
      // 进度只写日志：开机阶段没有专门 UI，但 `hdc shell cat diag.log` 要能看到走到哪了
      mgr.syncPublicCards((s: string) => {
        this.logDiag('rootDir sync: ' + s);
      }, null).then((msg: string) => {
        this.logDiag('rootDir sync done: ' + msg);
        // 卡 v3：同步完卡片后刷新 Live2D 库 / 合并 bindings.json / 自动匹配（不抛）
        try {
          const lr: Live2DSyncResult = Live2DLibrary.sync(filesDir, mgr);
          this.logDiag('rootDir live2d: ' + lr.note);
        } catch (e2) {
          this.logDiag('rootDir live2d failed: ' + (e2 as Error).message);
        }
        // 新导入的卡下次进「角色卡」页就能看到；这里不主动切卡（boot 正在加载当前卡）
      }).catch((e: Error) => {
        this.logDiag('rootDir sync failed: ' + e.message);
      });
    }).catch((e: Error) => {
      this.logDiag('rootDir activate exception: ' + e.message);
    });
  }

  /**
   * 【关键实验】完整走一遍：选 Download 目录 → persistPermission 授权 → mkdir
   *
   * 为什么之前失败：我们直接 `fileIo.mkdir(getUserDownloadDir()+'/LiveTTS')`，
   * 没有任何授权动作 → 13900001。
   * 而「旧柚」那类 App 能建目录，很可能是因为它们**先让用户选了目录并持久授权**，
   * 授权后系统会把 URI 映射成真实路径，那时按路径 mkdir 就能成功。
   *
   * 试验两条：
   *   A) mkdir(uri + '/LiveTTS')            —— URI 直接拼
   *   B) mkdir(FileUri(uri).path + '/LiveTTS') —— 先转真实路径再拼
   */
  /**
   * 【官方正确方案】用 `DocumentViewPicker.save()` + `DocumentPickerMode.DOWNLOAD`
   * 获取「应用在 Download 公共目录下的**专属子目录**」，之后就能当普通目录用。
   *
   * 为什么之前失败：我们用的是 `select()` + `DocumentSelectMode.FOLDER`（让用户选任意目录），
   * 那种方式得到的授权受限（persistPermission 报 13900001，mkdir 报 13900002）。
   * 而 `save()` + `DOWNLOAD` 模式是系统直接分配一个归属于本应用的子目录，**完全可读写**。
   *
   * 官方说明：DOWNLOAD 模式下 newFileNames / defaultFilePathUri / fileSuffixChoices 均不生效，
   * save() 返回的是**目录 URI** 而非文件 URI。
   */
  /**
   * 资源目录自动恢复：
   *   - 读 filesDir/download_dir.txt，有且目录仍存在 → 直接用（**不弹窗**）
   *   - 否则 → 调 probeDownloadModeDir() 让用户授权一次
   *
   * 为什么只能弹一次以后不弹：
   * `picker.save({pickerMode: DOWNLOAD})` 返回的是**固定的**应用专属目录，
   * 只要记住路径，之后直接 `fileIo` 读写即可，不需要再授权。
   */
  tryRestoreOrRequestDownloadDir(): void {
    const pathFile: string = this.host.filesDir + '/download_dir.txt';
    try {
      if (fileIo.accessSync(pathFile)) {
        const st = fileIo.statSync(pathFile);
        if (st.size > 0) {
          const buf = new ArrayBuffer(st.size);
          const f = fileIo.openSync(pathFile, fileIo.OpenMode.READ_ONLY);
          try {
            fileIo.readSync(f.fd, buf);
          } finally {
            fileIo.closeSync(f);
          }
          const dir: string = util.TextDecoder.create('utf-8')
            .decodeToString(new Uint8Array(buf)).trim();
          if (dir.length > 0 && fileIo.accessSync(dir)) {
            this.logDiag('resourceDir: restored from download_dir.txt -> ' + dir);
            const layoutErr: string = ResourceDir.ensureLayout(dir);
            if (layoutErr.length > 0) {
              this.logDiag('resourceDir: layout -> ' + layoutErr);
            }
            return;   // 已有可用路径，不弹窗
          }
          this.logDiag('resourceDir: saved path missing -> ' + dir);
        }
      }
    } catch (e) {
      const err = e as BusinessError;
      this.logDiag('resourceDir: read download_dir.txt failed code=' + err.code);
    }
    // 首次或路径失效：弹窗授权一次
    this.logDiag('resourceDir: no saved path, requesting once');
    this.probeDownloadModeDir();
  }

  /**
   * 启动时的**静默**恢复：只读已有的 download_dir.txt，**绝不弹窗**。
   *
   * 为什么与「请求版」分开：启动阶段弹系统目录授权会盖住首次引导页（实测发生）。
   * 2026-12-17 起「什么时候请求授权」不再交给用户去猜：真正的首次授权流程在
   * `ensureDownloadDirOnFirstHome()`（已完成引导 + 模式选择回到首页时触发）。
   * 本方法只负责找回已有路径，返回 true 表示恢复成功（并把根 URI 接进 CardManager + 补同步一次卡）。
   */
  restoreDownloadDirQuietly(): boolean {
    const pathFile: string = this.host.filesDir + '/download_dir.txt';
    if (pathFile.length === 0) {
      return false;
    }
    try {
      if (!fileIo.accessSync(pathFile)) {
        this.logDiag('resourceDir: 无已保存目录（静默模式，不弹窗）');
        return false;
      }
      const st = fileIo.statSync(pathFile);
      if (st.size <= 0) {
        return false;
      }
      const buf = new ArrayBuffer(st.size);
      const f = fileIo.openSync(pathFile, fileIo.OpenMode.READ_ONLY);
      try {
        fileIo.readSync(f.fd, buf);
      } finally {
        fileIo.closeSync(f);
      }
      const dir: string = util.TextDecoder.create('utf-8')
        .decodeToString(new Uint8Array(buf)).trim();
      if (dir.length === 0 || !fileIo.accessSync(dir)) {
        this.logDiag('resourceDir: 记录已失效，等用户从模型页重新授权 -> ' + dir);
        return false;
      }
      this.logDiag('resourceDir: restored (quiet) -> ' + dir);
      const layoutErr: string = ResourceDir.ensureLayout(dir);
      if (layoutErr.length > 0) {
        this.logDiag('resourceDir: layout -> ' + layoutErr);
      }
      const rootUri: string = fileUri.getUriFromPath(dir);
      const mgr: CardManager | null = this.host.cards;
      if (mgr !== null) {
        mgr.setRootUri(rootUri);
        // 静默恢复后补一次同步：即使 root_dir.txt 没写成功（旧的半套记录）也能导入新卡
        mgr.syncPublicCards((s: string) => {
          this.logDiag('syncCards: ' + s);
        }, null).then((r: string) => {
          this.logDiag('syncCards done: ' + r);
        }).catch((e: Error) => {
          this.logDiag('syncCards failed: ' + e.message);
        });
      }
      return true;
    } catch (e) {
      const err = e as BusinessError;
      this.logDiag('resourceDir: quiet restore failed code=' + err.code);
      return false;
    }
  }

  /**
   * 首次真正回到首页后的「Download 目录保障」入口（2026-12-17 修复，2026-12-19 统一包名后沿用）。
   *
   * 背景：boot 以前只静默恢复、从不请求（tryRestoreOrRequestDownloadDir 没有调用方），
   * 新装/清数据后的沙箱没有 download_dir.txt / root_dir.txt，系统不会自动分配
   * Download/com.livetts.app，用户没法把角色卡放进 cards/ 同步导入。
   *
   * 只在「隐私已同意 + 已看过引导 + 已选过模式」后停在首页时调用（boot 末尾判断）：
   *   1. 已有 root_dir.txt / 有效 download_dir.txt → 静默恢复 + ensureLayout，不弹窗；
   *   2. 试一次直接创建 AppPaths.defaultRootPath()（无 READ_WRITE_DOWNLOAD_DIRECTORY 权限时
   *      真机会失败，结果写 diag），成功则静默完成布局/落盘/同步；
   *   3. 失败且从未提示过 → 弹 AlertDialog 说明 → 用户点「去授权」才拉系统 DOWNLOAD picker
   *      （probeDownloadModeDir）；点「暂不」或系统 picker 取消 → 落盘提示标记，后续启动
   *      不再自动弹（可在角色卡页「重新获取目录」手动重试）。
   *
   * 2026-12-19：两 flavor 同包名 com.livetts.app、同签名、同沙箱、同公共目录，
   * 旧云端独立包名/独占目录/FOLDER 迁移流程全部作废，与商店版走同一条 DOWNLOAD picker 路径。
   */
  private scheduleDownloadDirSetup(): void {
    if (this.downloadDirFlowStarted) {
      return;
    }
    this.downloadDirFlowStarted = true;
    // 等首页转场/首帧稳定后再做，避免在 Onboarding/OnboardingMode 还盖着时弹对话框
    setTimeout(() => {
      this.ensureDownloadDirOnFirstHome().catch((e: Error) => {
        this.logDiag('resourceDir: first-home setup failed: ' + e.message);
      });
    }, 900);
  }

  private async ensureDownloadDirOnFirstHome(): Promise<void> {
    if (!this.privacyAgreed || this.ctx === null) {
      return;
    }
    const mgr: CardManager | null = this.host.cards;
    if (mgr === null) {
      return;
    }
    // 1) 已有配置（root_dir.txt 里存过 URI）：静默恢复/补建布局，不弹窗。
    if (mgr.getRootUri().length > 0) {
      this.logDiag('resourceDir: already configured -> ' + mgr.getRootUri());
      this.restoreDownloadDirQuietly();
      return;
    }
    if (this.restoreDownloadDirQuietly()) {
      return;
    }
    // 2) 先试不走授权弹窗的直接创建（环境/权限允许则静默完成）。
    if (await this.tryCreateDownloadDirDirect()) {
      return;
    }
    // 3) 直接创建失败 → 首次自动提示（落盘只提示一次）；用户点「去授权」才打开系统 picker。
    const marker: string = this.host.filesDir + '/download_dir_prompted.txt';
    let prompted: boolean = false;
    try {
      prompted = fileIo.accessSync(marker);
    } catch (e) { /* 读不到按未提示处理 */ }
    if (prompted || this.downloadDirPromptShown) {
      this.logDiag('resourceDir: first-run prompt already shown once; skip auto prompt');
      return;
    }
    this.downloadDirPromptShown = true;
    try {
      const f = fileIo.openSync(marker,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
      try {
        fileIo.writeSync(f.fd, '1');
      } finally {
        fileIo.closeSync(f);
      }
    } catch (e) { /* 标记写失败也不影响本次提示 */ }
    this.logDiag('resourceDir: show first-run auth dialog target=' + AppPaths.downloadFolderLabel());
    const appName: string = 'LiveTTS';
    AlertDialog.show({
      title: '授权 Download 目录',
      message: appName + ' 需要系统在 Download 下分配的专属目录来读写角色卡和模型：\n'
        + AppPaths.downloadFolderLabel() + '\n\n'
        + '授权后会自动创建 cards / live2d / models / mods 子目录和 README.txt。'
        + '以后把角色卡 .lcard 放进 cards/，回「角色卡」页同步即可导入。\n\n'
        + '暂不授权也可以稍后在「角色卡 → 高级设置 → 重新获取目录」重试。',
      autoCancel: false,
      primaryButton: {
        value: '暂不',
        action: () => {
          this.logDiag('resourceDir: user declined first-run auth dialog');
        }
      },
      secondaryButton: {
        value: '去授权',
        action: () => {
          this.logDiag('resourceDir: user accepted -> open DOWNLOAD picker');
          this.probeDownloadModeDir();
        }
      }
    });
  }

  /**
   * 2026-12-17：试「不弹系统选择器」直接创建 Download/<bundleName>（真实设备上大概率失败）。
   *
   * SDK 的 @permission 写明 Environment.getUserDownloadDir() 需要
   * ohos.permission.READ_WRITE_DOWNLOAD_DIRECTORY（本 App 未声明，商店/cloud 权限清单里也没有），
   * 所以先实测并写 diag（resourceDir: direct ...）；成功才静默落盘 + 同步，失败交给上层弹授权。
   */
  private async tryCreateDownloadDirDirect(): Promise<boolean> {
    const mgr: CardManager | null = this.host.cards;
    if (mgr === null || this.ctx === null) {
      return false;
    }
    const envProbe: string = AppPaths.probeEnvDownloadDir();
    const dir: string = AppPaths.defaultRootPath();
    this.logDiag('resourceDir: direct probe env=' + envProbe + ' path=' + (dir.length > 0 ? dir : '(empty)'));
    if (dir.length === 0) {
      this.logDiag('resourceDir: direct create skipped (empty defaultRootPath)');
      return false;
    }
    try {
      if (!fileIo.accessSync(dir)) {
        fileIo.mkdirSync(dir, true);
        this.logDiag('resourceDir: direct mkdir ok -> ' + dir);
      }
    } catch (e) {
      const err = e as BusinessError;
      this.logDiag('resourceDir: direct mkdir failed code=' + err.code + ' msg=' + err.message);
      return false;
    }
    const layoutErr: string = ResourceDir.ensureLayout(dir);
    if (layoutErr.length > 0) {
      this.logDiag('resourceDir: direct layout failed -> ' + layoutErr);
      return false;
    }
    // 验证真的可读可写（README 能读回；只建出空壳不算成功）
    const readme: string = ResourceDir.readTextQuiet(dir + '/' + ResourceDir.README_NAME);
    if (readme.length === 0) {
      this.logDiag('resourceDir: direct verify failed (README unreadable)');
      return false;
    }
    try {
      const f2 = fileIo.openSync(this.host.filesDir + '/download_dir.txt',
        fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
      try {
        fileIo.writeSync(f2.fd, dir);
      } finally {
        fileIo.closeSync(f2);
      }
      this.logDiag('resourceDir: direct saved path to download_dir.txt');
    } catch (e) {
      this.logDiag('resourceDir: direct save download_dir.txt failed');
    }
    const rootUri: string = fileUri.getUriFromPath(dir);
    const ok: boolean = mgr.setRootUri(rootUri);
    this.logDiag('resourceDir: direct create OK dir=' + dir + ' rootUri=' + rootUri
      + ' setRootUri=' + (ok ? 'OK' : 'FAILED'));
    this.logDiag('resourceDir: layout -> ok (cards/live2d/models/mods + README.txt)');
    mgr.syncPublicCards((s2: string) => {
      this.logDiag('syncCards: ' + s2);
    }, null).then((r2: string) => {
      this.logDiag('syncCards done: ' + r2);
    }).catch((e7: Error) => {
      this.logDiag('syncCards failed: ' + e7.message);
    });
    return true;
  }

  async probeDownloadModeDir(): Promise<void> {
    if (this.ctx === null) {
      return;
    }
    try {
      const docPicker = new picker.DocumentViewPicker(this.ctx);
      const saveOpt = new picker.DocumentSaveOptions();
      // ★★ 关键：DOWNLOAD 模式，返回应用专属目录
      saveOpt.pickerMode = picker.DocumentPickerMode.DOWNLOAD;
      const uris: string[] = await docPicker.save(saveOpt);
      if (uris.length === 0) {
        this.logDiag('downloadMode: user cancelled');
        promptAction.showToast({
          message: '未授权 Download 目录：可在「角色卡 → 高级设置 → 重新获取目录」重试',
          duration: 2800
        });
        return;
      }
      const uri: string = uris[0];
      this.logDiag('downloadMode: got uri = ' + uri);
      // 2026-12-17：持久授权对 DOWNLOAD 专属目录不是必需（手机 FOLDER 授权才需要），
      // 但按 Cards.chooseRoot 的既有流程同样尝试一次；失败只记日志，不影响后续读写。
      try {
        const perr: string = await ResourceDir.persist(uri);
        this.logDiag('downloadMode: persistPermission ' + (perr.length === 0 ? 'ok' : 'skip ' + perr));
      } catch (eP) {
        this.logDiag('downloadMode: persistPermission exception');
      }

      // 转成可操作的文件系统路径
      let dirPath: string = '';
      try {
        dirPath = new fileUri.FileUri(uri).path;
        this.logDiag('downloadMode: path = ' + dirPath);
      } catch (e0) {
        const err0 = e0 as BusinessError;
        this.logDiag('downloadMode: FileUri FAILED code=' + err0.code + ' msg=' + err0.message);
        return;
      }

      // 第 1 步：一次性建齐资源目录结构并写 README（v3 / PACKER_HANDOFF §12.7）：
      //   cards/ live2d/ models/ mods/ + README.txt；已存在的不动，缺失的自动补建。
      const layoutErr: string = ResourceDir.ensureLayout(dirPath);
      this.logDiag('downloadMode: layout -> '
        + (layoutErr.length === 0 ? 'ok (cards/live2d/models/mods + README.txt)' : layoutErr));

      // 第 2 步：写一个测试文件验证真的可写
      const testFile: string = dirPath + '/_probe.txt';
      try {
        const f = fileIo.openSync(testFile,
          fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
        try {
          fileIo.writeSync(f.fd, 'hello from LiveTTS');
        } finally {
          fileIo.closeSync(f);
        }
        this.logDiag('downloadMode: write OK -> ' + testFile);
      } catch (e2) {
        const err2 = e2 as BusinessError;
        this.logDiag('downloadMode: write FAILED code=' + err2.code + ' msg=' + err2.message);
      }

      // 第 3 步：读回来
      try {
        const f2 = fileIo.openSync(testFile, fileIo.OpenMode.READ_ONLY);
        try {
          const buf = new ArrayBuffer(64);
          const n: number = fileIo.readSync(f2.fd, buf);
          const txt: string = util.TextDecoder.create('utf-8')
            .decodeToString(new Uint8Array(buf).subarray(0, n));
          this.logDiag('downloadMode: read back = "' + txt + '"');
        } finally {
          fileIo.closeSync(f2);
        }
      } catch (e3) {
        const err3 = e3 as BusinessError;
        this.logDiag('downloadMode: read FAILED code=' + err3.code + ' msg=' + err3.message);
      }

      // 第 4 步：列出目录内容
      try {
        const names: string[] = fileIo.listFileSync(dirPath);
        this.logDiag('downloadMode: listFileSync -> ' + names.length + ' entries: '
          + names.slice(0, 10).join(' | '));
      } catch (e4) {
        const err4 = e4 as BusinessError;
        this.logDiag('downloadMode: listFileSync FAILED code=' + err4.code + ' msg=' + err4.message);
      }

      // 第 5 步：持久化路径，下次直接用
      try {
        const f3 = fileIo.openSync(this.host.filesDir + '/download_dir.txt',
          fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
        try {
          fileIo.writeSync(f3.fd, dirPath);
        } finally {
          fileIo.closeSync(f3);
        }
        this.logDiag('downloadMode: saved path to download_dir.txt');
        // ★ 把路径接进 CardManager（ResourceDir 用的是 URI，需要转一下）
        try {
          const rootUri: string = fileUri.getUriFromPath(dirPath);
          this.logDiag('downloadMode: rootUri = ' + rootUri);
          const mgr: CardManager | null = this.host.cards;
          if (mgr !== null) {
            const ok: boolean = mgr.setRootUri(rootUri);
            this.logDiag('downloadMode: setRootUri -> ' + (ok ? 'OK' : 'FAILED'));
            if (ok) {
              promptAction.showToast({
                message: '已授权 Download 目录：' + AppPaths.downloadFolderLabel(),
                duration: 2400
              });
            }
            // 立刻同步一次卡（不 await，不阻塞启动）
            mgr.syncPublicCards((s2: string) => {
              this.logDiag('syncCards: ' + s2);
            }, () => false).then((r2: string) => {
              this.logDiag('syncCards done: ' + r2);
              try {
                const lr: Live2DSyncResult = Live2DLibrary.sync(this.host.filesDir, mgr);
                this.logDiag('rootDir live2d: ' + lr.note);
              } catch (eL) {
                this.logDiag('rootDir live2d failed: ' + (eL as Error).message);
              }
            }).catch((e7: Error) => {
              this.logDiag('syncCards failed: ' + e7.message);
            });
          }
        } catch (e8) {
          const err8 = e8 as BusinessError;
          this.logDiag('downloadMode: setRootUri FAILED code=' + err8.code + ' msg=' + err8.message);
        }
      } catch (e5) {
        const err5 = e5 as BusinessError;
        this.logDiag('downloadMode: save path FAILED code=' + err5.code);
      }
    } catch (e) {
      const err = e as BusinessError;
      this.logDiag('downloadMode FAILED: code=' + err.code + ' msg=' + err.message);
    }
  }

  async boot(): Promise<void> {
    // NPU 路线结论：ArkTS 接口 + 动态 Shape 是官方明确不支持的组合（加载过、推理报错）。
    // 正路是 C++ OH_AI API + 静态 Shape 化，留作后续专项。暂强制 CPU。
    AppStorage.setOrCreate('useNpu', false);
    this.useNpu = false;

    this.ctx = getContext(this) as common.UIAbilityContext;
    this.rm = this.ctx.resourceManager;
    this.host.filesDir = this.ctx.filesDir;
    // 运行期 bundleName 唯一真源（EntryAbility.onCreate 已调过一次；这里再兜底一次，页面热重载也不丢）
    AppPaths.init(this.ctx);
    this.logDiag('paths: bundle=' + AppPaths.bundleName() + ' download=' + AppPaths.downloadFolderLabel());
    // 后端选择留痕：排查「到底加载了哪一页」只看这一行（source: default/constant/conf/runtime）
    this.logDiag('engine: ' + (this.engineOn ? 'host-page(web/engine-host.html)' : 'legacy(web/index.html)')
      + ' source=' + EngineBridge.enabledSource());

    // 【调试通道】把 sandbox/debug_in.txt 的内容当成用户输入处理（上架前关掉）
    // 用法：hdc shell "echo 九点叫我 > <files>/debug_in.txt"
    // 为什么需要：uitest 模拟「开输入框→打字→点发送」在真机上经常打空，
    // 导致「测了半天其实什么都没发出去」。此通道走的是同一个 chat() 入口。
    DebugInbox.start(this.ctx.filesDir, (t: string) => {
      this.logDiag('debug-in: ' + t);
      // chat() 在 VitsHost 上（文字对话的三层路由都在那儿），不是 Index 的方法
      this.host.chat(t).catch((e: Error) => {
        this.logDiag('debug-in FAILED: ' + e.message);
      });
    });
    // ★ 资源目录（Download 专属子目录）：2026-12-17 起统一在 boot 末尾的
    // 「引导/模式选择完成 → 首次回首页」分支里走 scheduleDownloadDirSetup()。
    //
    // 历史：启动 1.5 秒后无条件请求授权，会把系统「保存到 Download」弹窗盖在首次引导页上
    // （实测），所以上一版改成只静默恢复、不主动弹窗；但新装/清数据后的沙箱没有
    // download_dir.txt，静默恢复永远找不到 → 系统永远不会分配 Download/com.livetts.app。
    // 现在改为：**引导与模式选择都完成后回到首页** 才触发
    // 「先直接创建（实测）→ 失败弹说明 → 用户点去授权 → DOWNLOAD picker」保障流程。
    this.host.ctx = this.ctx;
    // 天气相关初始化已移除（本版无天气）
    AssistantExt.setLogPath(this.ctx.filesDir + '/diag.log');

    // 诊断：本应用在系统里有多少条代理提醒（含语音临时设定的闹钟/提醒）。
    // 语音设定走的是一次性日历提醒，不在 reminders.json 的三个槽位里，
    // 这条日志是「到底订上没有」的最直接证据。
    // 诊断：本 App 现在挂在通知栏里的通知（代理提醒触发后会变成通知卡片）。
    // 用户说「看到三条」时，用这个和 sysReminders 一起对，才知道哪条是哪来的。
    notificationManager.getActiveNotifications((err: BusinessError,
      list: Array<notificationManager.NotificationRequest>) => {
      if (err) {
        this.logDiag('activeNtf FAILED: ' + err.message);
        return;
      }
      this.logDiag('activeNtf: ' + list.length + ' 条');
      for (let i = 0; i < list.length; i++) {
        // content 是联合类型，基础通知才有 title/text
        const c = list[i].content as notificationManager.NotificationBasicContent;
        this.logDiag('  ntf#' + list[i].id + ' title=' + (c.title !== undefined ? c.title : '')
          + ' text=' + (c.text !== undefined ? c.text : ''));
      }
    });

    reminderAgentManager.getAllValidReminders().then((list: Array<reminderAgentManager.ReminderInfo>) => {
      this.logDiag('sysReminders: ' + list.length + ' 条');
      for (let i = 0; i < list.length; i++) {
        const rq = list[i].reminderReq;
        let when: string = '';
        // 日历型（语音设的"明天9点"）才有 dateTime，打出来才能核对到底几点
        try {
          const cal = rq as reminderAgentManager.ReminderRequestCalendar;
          if (cal.dateTime !== undefined && cal.dateTime !== null) {
            const dt = cal.dateTime;
            // dateTime.month 是 1 基（实测 12 月就是 12），不要再 +1
            when = ' at ' + dt.year + '-' + dt.month + '-' + dt.day
              + ' ' + dt.hour + ':' + dt.minute;
          }
        } catch (e) { /* 非日历型正常 */ }
        this.logDiag('  #' + list[i].reminderId + ' title=' + rq.title
          + ' content=' + rq.content + when);
      }
    }).catch((e: Error) => {
      this.logDiag('sysReminders FAILED: ' + e.message);
    });

    // 预创建运行时目录。
    // 为什么要在启动时做：换包名后沙箱是全新的，而 `hdc file send` 只能写进
    // 已存在的目录（它不会自动建目录），`hdc shell mkdir` 又没有 App 沙箱权限。
    // 所以 App 必须自己在启动时把目录建好，否则 2.4 GB 的模型根本推不进来。
    try {
      fileIo.mkdirSync(this.ctx.filesDir + '/persona', true);
      fileIo.mkdirSync(this.ctx.filesDir + '/cards', true);
    } catch (e) { /* 已存在 */ }

    // 卡片管理
    const cards: CardManager = new CardManager(this.ctx);
    this.host.cards = cards;
    // 公共资源目录（Download/com.livetts.app）：激活授权 + 探针 + 后台同步卡（全程不 await）
    this.activateRootDir(cards);
    // 卡 v3：扫描 live2d/ 库、写 models.json、合并 bindings.json、给带 live2dHint 的卡做自动匹配。
    // 同步执行（只读小文件/模型清单，不读大模型），任何失败都不影响开机加载当前卡。
    try {
      const lr: Live2DSyncResult = Live2DLibrary.sync(this.host.filesDir, cards);
      this.logDiag('boot live2d: ' + lr.note);
    } catch (e) {
      this.logDiag('boot live2d failed: ' + (e as Error).message);
    }
    const activeId: string = cards.getActiveId();
    let active: CardInfo | null = activeId.length > 0 ? cards.find(activeId) : null;
    // 没有激活记录、或者记录指向的卡已经不在了（刚导入完就重启 / 从旧版本升级上来 /
    // 手删了卡目录）→ 回落到沙箱里的第一张卡。
    //
    // 为什么要有这一步：以前「没有记录」会被 CardManager 悄悄补成「第一张内置卡」，
    // 内置卡移除后这个兜底没了 —— 不补的话，用户导入一张卡、重启，会看到「未载入角色」
    // 还以为卡丢了。这里补的是**用户自己的卡**，选中后 CardSession 第 1 步会写 active.txt，
    // 下次开机就走正常路径。一张卡都没有时仍然走下面的空壳分支。
    if (active === null) {
      const all: CardInfo[] = cards.listAll();
      if (all.length > 0) {
        active = all[0];
        this.logDiag('boot: 没有可用激活记录（active.txt="' + activeId + '"），回落到第一张卡 '
          + active.id);
      }
    }
    // 顶部胶囊显示当前激活卡的名字（find 只在这里调一次，之后都用 @State 缓存）
    if (active !== null && active.name.length > 0) {
      this.cardName = active.name;
    }

    // 加载激活卡：语音 + 人格 + 外观 + currentCardRoot，统一走 CardSession。
    // ★ 2026-11-28 修复过「启动只加载了 VITS，没切外观也没设人格」→ 显示 HK416 却用星野爱
    //   的声音。当时的补丁是「语音加载完再补三行」，于是 boot 和 onPageShow 各有一套顺序；
    //   现在两处都只调 activateCard，顺序只在 CardSession 里定义。
    if (active !== null) {
      this.logDiag('boot: activate active card ' + active.id);
      await this.activateCard(active, false);
    } else {
      // 空壳分支：**一张卡都没有**就走这里（2026-12-12 起内置 HK416 已删除，
      // 所以全新安装 / 用户删光卡片都会落到这条路上 —— 这是最常见的首次启动路径）。
      // 三条原则：
      //   1. 不加载「内置语音/外观」—— 内置资源已移除，再试只会得到一个错误；
      //      currentCardRoot 保持空串（CardSession.BUILTIN_META），NPU 重载也因此不会触发；
      //   2. 不写 active.txt —— 写一个还不存在的 id 只会让下次 boot 依然空手；
      //   3. 如实告诉用户「还没有角色」，而不是显示一个不存在的角色名。
      this.logDiag('boot: 没有可用卡（本版不内置角色），等待用户导入');
      this.cardName = '未载入角色';
      this.hasCard = false;
      this.host.cardId = '';
      this.refreshCardState();
      this.host.refreshPromptContext();
      this.probeText = '还没有角色 · 点左上角导入角色卡';
      this.cardMsg = '还没有角色 · 点左上角导入角色卡';
    }
    // 主动关怀·冷启（2026-12-15）：激活卡加载完之后触发（Proactive 与回前台共用时段去重）
    this.proactiveGreet('cold_start');
    // 天气预热已移除：本版为纯单机（无 INTERNET 权限、无定位权限），
    // 天气能力不可用，预热只会往状态条写一条"天气未取到"的噪声。

    // 加载人格模型（后台，不阻塞开机）
    this.loadPersona();

    // ---- 首次启动引导（开源全功能版：不内置依赖商店的能力，但需要让新用户看懂） ----
    // 为什么无条件判断「没看过就弹」，而不是只在无卡分支里弹：
    //   ① 内置角色已移除（2026-12-12），全新安装必然是空壳，引导就是唯一的「怎么开始」；
    //   ② 用户可能先从这里点进角色卡页面导入、回来时 cards 已经有卡了 ——
    //      如果引导只挂在「无卡」分支上，这条路就再也看不到引导了；
    //   ③ 看过的人（onboarding_seen.txt 存在）完全不受打扰。
    //
    // ⚠ 必须延到下一帧：boot() 在 aboutToAppear() 里被同步调用，此刻本页还没入栈，
    //   直接 replaceUrl 会被忽略（实测停在首页不动）。
    if (!this.seenOnboarding()) {
      setTimeout(() => {
        router.replaceUrl({ url: 'pages/Onboarding' });
      }, 0);
    } else if (!InferenceMode.hasChosen()) {
      // 首次引导（Onboarding 三屏）之后：本地 / 联网 二选一。
      // 选过之后不再出现（InferenceMode.hasChosen() 以 files/inference_mode.txt 为准，
      // AppStorage.inferenceModeChosen 只是本次运行的兜底，防止写盘失败时来回跳）。
      // 商店版（local flavor）同样会走这一屏，但页面里只渲染本地模式卡（无联网入口）。
      setTimeout(() => {
        router.replaceUrl({ url: 'pages/OnboardingMode' });
      }, 0);
    } else {
      // 2026-12-17：真正回到首页（不是被 replaceUrl 去引导/模式选择）才做 Download 目录保障。
      // 首次自动提示只一次（download_dir_prompted.txt 落盘），不会死循环弹窗。
      this.scheduleDownloadDirSetup();
    }
  }

  /**
   * 是否已经看过首次启动引导。
   *
   * 以 `filesDir/onboarding_seen.txt` 的存在为准（引导页「进入应用」/「跳过」时写入），
   * 这样判断跨进程重启仍然有效。AppStorage 的 `onboardingSeen` 只是**本次运行**的兜底，
   * 专门防「标记文件写失败 → Index 又把人踢回引导」的来回跳。
   *
   * 读盘异常按「没看过」处理：宁可多引导一次，也不要让新用户对着空首页无从下手。
   */
  private seenOnboarding(): boolean {
    if (AppStorage.get<boolean>('onboardingSeen') === true) {
      return true;
    }
    if (this.ctx === null) {
      return false;
    }
    try {
      return fileIo.accessSync(this.ctx.filesDir + '/onboarding_seen.txt');
    } catch (e) {
      return false;
    }
  }

  /**
   * 装载「一套声音」：VitsEngine + G2P + 台词库（CardSessionDeps.loadVoice 的实现）。
   *
   * ⚠️ 这里**只构建、不碰宿主字段**，提交交给 commitVoice。
   * 为什么要拆：构建失败（模型文件坏了 / NPU 不支持 / meta 解析不出来）时宿主状态
   * 一个字节都没动，天然保持旧引擎可用；如果边建边写，失败时就只能靠「先备份再恢复」，
   * 而 VitsHost.engine 一旦被写成 null 就立刻没声音了。
   *
   * 失败用 ok=false + error 返回（不是 throw）：这是**预期内**的失败路径，
   * 由 CardSession 决定降级并把原因写进日志/状态条。
   */
  private async loadVoiceForCard(card: CardInfo | null): Promise<VoiceLoadResult> {
    const out: VoiceLoadResult = new VoiceLoadResult();
    const rm: resourceManager.ResourceManager | null = this.rm;
    const t0: number = Date.now();
    this.rcaSync('voice.begin card=' + (card === null ? '-' : card.id));
    if (rm === null) {
      out.error = '资源管理器未就绪';
      return out;
    }
    // 没有自带语音的卡（v1 轻卡）：沿用**当前**引擎，只清台词库。
    // metaPath 这时是空串（CardSession.BUILTIN_META）—— 表示「没有模型被加载」，
    // 调用方不会拿它写 currentCardRoot（写一个没被加载的路径会让 reloadWithBackend
    // 去加载不存在的文件；内置 HK416 模型已在 2026-12-12 移出安装包）。
    const hasOwnVoice: boolean = card !== null && card.vitsDir.length > 0
      && card.vitsDir !== 'builtin';
    if (!hasOwnVoice) {
      out.ok = true;
      out.keepCurrent = true;
      out.metaPath = CardSession.metaPathOf(null);
      out.modelName = (card === null) ? '未载入角色' : card.name;
      // 2026-12-15：无自带语音的卡也带语言（来自 manifest/内容推断）；声音沿用旧引擎，
      // 若语言与旧引擎不一致，TTS 闸门会拒绝不合规文本（不拿日语 G2P 硬读中文）。
      out.cardLang = (card !== null && (card.language === 'ja' || card.language === 'zh'))
        ? card.language : '';
      this.logDiag('loadVoice: 卡没有自带语音，沿用当前引擎');
      return out;
    }

    const metaPath: string = CardSession.metaPathOf(card);
    const prefix: string = metaPath.substring(0, metaPath.lastIndexOf('/') + 1);
    this.probeText = '加载语音模型…';
    const engine = new VitsEngine();
    try {
      this.rcaSync('voice.init.begin ' + metaPath);
      const info: string = await engine.init(rm, metaPath, 4,
        this.useNpu ? ['npu'] : ['cpu'], (s: string) => {
          this.probeText = 'VITS: ' + s;
          this.logDiag('VITS init: ' + s);
        });
      this.logDiag('loadVoice: engine.init done -> ' + info);
      this.rcaSync('voice.init.done ms=' + (Date.now() - t0) + ' info=' + info);
      const meta: ModelMeta | null = engine.getMeta();
      if (meta === null) {
        throw new Error('meta 解析为空');
      }
      const g2p = new G2P(meta.symbols, meta.add_blank);
      // 卡片字典优先；卡里没带 / 不可用则用随包内置的通用字典（见 docs/G2P_FALLBACK.md）
      // 2026-12-15 方案 C：追加 meta.g2p_type + 卡片语言，G2P 一次决定路由（ja/zh/other）
      const cardLang: string = (card !== null && card.language.length > 0)
        ? card.language
        : CardLanguage.detectVoiceLanguage(meta.symbols, meta.g2p_type);
      g2p.loadWithFallback(rm, prefix, meta.kana_table, meta.accent_dict, meta.g2p_type, cardLang);
      this.logDiag(g2p.stats.summary());
      out.cardLang = (cardLang === 'ja' || cardLang === 'zh') ? cardLang : '';

      let lines: LineEntry[] = [];
      try {
        lines = (JSON.parse(G2P.readText(rm, prefix + 'lines.json')) as LineTable).lines;
      } catch (e) {
        // lines.json 是可选文件：缺了只是没有预置台词，声音照样能用
        lines = [];
      }

      out.ok = true;
      out.engine = engine;
      out.g2p = g2p;
      out.lines = lines;
      out.speakerId = meta.speakers.length > 0 ? meta.speakers[0].id : 0;
      out.metaPath = metaPath;
      out.modelName = meta.name;
      out.detail = info;
      this.logDiag(`loadVoice ok name=${meta.name} lines=${lines.length} spk=${out.speakerId}`);
    } catch (e) {
      // 这个 catch 不是「吞错误」：原因会随 VoiceLoadResult 回到 CardSession，
      // 由它写进 errors / 日志并决定降级（保留旧引擎）。
      const msg: string = CardSession.errText(e as Error);
      this.logDiag('loadVoice FAILED: ' + msg);
      this.rcaSync('voice.init.fail ms=' + (Date.now() - t0) + ' err=' + msg);
      if (msg.indexOf(VitsEngine.UNUSABLE_MODEL_PREFIX) >= 0) {
        // 2026-12-17 v2.3：占位/损坏模型（zh_voice_test_v3 的 1024 字节全零 .ms）不走 native，
        // 按「文字卡」降级而不是让整张卡切不过去：人设/外观/cardLang 照常提交，TTS 置空，
        // 之后 chat 的气泡走文本时长兜底（scheduleBubbleFallback → hidden by=timeout）。
        const badMeta: ModelMeta | null = engine.getMeta();
        let lang: string = (card !== null && (card.language === 'ja' || card.language === 'zh'))
          ? card.language : '';
        if (lang.length === 0 && badMeta !== null) {
          const inferred: string = CardLanguage.detectVoiceLanguage(badMeta.symbols, badMeta.g2p_type);
          lang = (inferred === 'ja' || inferred === 'zh') ? inferred : '';
        }
        out.ok = true;
        out.textOnly = true;
        out.cardLang = lang;
        out.modelName = (badMeta !== null && badMeta.name !== undefined && badMeta.name !== null)
          ? badMeta.name : ((card !== null) ? card.name : '');
        out.detail = '语音不可用（占位/损坏模型），按文字卡降级';
        out.error = msg;
        out.metaPath = '';
        this.logDiag('loadVoice: 语音模型不可用，按文字卡降级 cardLang=' + (lang.length > 0 ? lang : '-'));
      } else {
        out.ok = false;
        out.error = '语音模型加载失败: ' + msg;
      }
    }
    this.rcaSync('voice.done ok=' + (out.ok ? '1' : '0') + ' ms=' + (Date.now() - t0));
    return out;
  }

  /**
   * 提交一套声音（CardSessionDeps.commitVoice 的实现）。
   *
   * 为什么 engine / g2p / lines / speakerId 必须**一起**换：
   * 分两次写的话，中间那一拍（用户在切卡途中点了一下角色）就会用新卡的声音
   * 念上一张卡的台词；轻卡更要清空 lines，否则会继承上一张卡的台词库。
   */
  private commitVoice(r: VoiceLoadResult): void {
    if (r.keepCurrent) {
      // 这张卡没有自带语音：声音不动，但台词必须清空（否则串上一张卡的台词）
      this.host.lines = [];
      this.host.cardLang = r.cardLang;
      this.cardLang = r.cardLang;
      this.logDiag('commitVoice: keepCurrent，清空台词库');
      return;
    }
    if (r.textOnly) {
      // 文字降级卡：卡有语音声明但模型不可用（占位/坏文件）。清空引擎，人设与 cardLang 照常生效；
      // speakText 会在 engine===null 时提前返回（不占 pending），气泡由 bubbleRender 排
      // 文本时长兜底 → hidden by=timeout。不崩、不卡气泡、不占 TTS 串行链。
      this.engine = null;
      this.g2p = null;
      this.host.engine = null;
      this.host.g2p = null;
      this.host.lines = [];
      this.host.speakerId = r.speakerId;
      this.host.cardLang = r.cardLang;
      this.cardLang = r.cardLang;
      this.logDiag('commitVoice: 文字降级（engine/g2p=null，cardLang=' +
        (r.cardLang.length > 0 ? r.cardLang : '-') + '）');
      return;
    }
    const eng: VitsEngine | null = r.engine;
    const gp: G2P | null = r.g2p;
    if (eng === null || gp === null) {
      // 正常不会走到：ok=true 的 VoiceLoadResult 一定两个都给了。
      // 真走到这里说明 deps 的实现坏了，必须让调用方失败而不是静默换半个引擎。
      throw new Error('commitVoice: VoiceLoadResult 缺 engine/g2p');
    }
    this.engine = eng;
    this.g2p = gp;
    this.host.engine = eng;
    this.host.g2p = gp;
    this.host.lines = r.lines;
    this.host.speakerId = r.speakerId;
    this.host.cardLang = r.cardLang;
    this.cardLang = r.cardLang;
    this.logDiag(`commitVoice: engine/g2p/lines(${r.lines.length})/spk(${r.speakerId}) 一起换`);
    // 语音引擎刚就绪 —— 借这个时机处理「合成提醒铃声」的开发钩子（见方法注释）
    this.dumpReminderVoices().catch((e: Error) => {
      this.logDiag('dumpVoices failed: ' + e.message);
    });
  }

  /**
   * 【开发钩子】把提醒铃声要用的语音合成成 wav 落到沙箱，供手工打进 rawfile。
   *
   * 为什么需要这么绕：`reminderAgentManager` 的 `customRingUri` **只支持
   * resources/rawfile 下的预置音频**（官方约束），不能在运行时指向沙箱文件。
   * 所以「角色本人声音当铃声」只能是：**真机合成 -> 拉出 wav -> 打包进 rawfile -> 重装**。
   *
   * 触发方式（不需要改 UI）：
   *   1) hdc 在沙箱 files 目录放一个 `dump_voices.txt`
   *   2) 重启 App（切一次卡让 commitVoice 跑起来即可）
   *   3) 生成 `voice_morning.wav` / `voice_evening.wav` / `voice_custom.wav`
   *   4) 成功后自动删除标记文件，避免每次启动重复合成
   *
   * 注意：文本与 ReminderEdit 的默认台词保持一致，改了那边这里也要跟着改。
   */
  private async dumpReminderVoices(): Promise<void> {
    const eng: VitsEngine | null = this.engine;
    const g2p: G2P | null = this.g2p;
    const dir: string = this.host.filesDir;
    if (eng === null || g2p === null || dir.length === 0) {
      return;
    }
    // 触发通道用 `weather.txt`：天气功能已结案（官方未开放接口），这个文件正好闲置；
    // 而 files/ 是 0770、persona/ 即使 0777 也被 SELinux 拦住「新建」，
    // hdc shell 只能**覆盖已存在的文件** —— 所以必须复用一个已存在的文件当开关。
    // 用法：echo dumpvoices > files/weather.txt  然后重启 App
    const flag: string = dir + '/weather.txt';
    let tag: string = '';
    try {
      const st = fileIo.statSync(flag);
      if (st.size <= 0 || st.size > 32) {
        return;
      }
      const buf = new ArrayBuffer(st.size);
      const f = fileIo.openSync(flag, fileIo.OpenMode.READ_ONLY);
      try {
        fileIo.readSync(f.fd, buf);
      } finally {
        fileIo.closeSync(f);
      }
      tag = util.TextDecoder.create('utf-8')
        .decodeToString(new Uint8Array(buf)).trim().toLowerCase();
    } catch (e) {
      return;
    }
    if (tag !== 'dumpvoices') {
      return;
    }
    const jobs: string[][] = [
      ['voice_morning', 'おはよう。今日も一緒に頑張ろうね。'],
      ['voice_evening', 'おやすみ。ゆっくり休んでね。'],
      ['voice_custom', '時間だよ。ちょっと一息つこうか。'],
    ];
    const meta: ModelMeta | null = eng.getMeta();
    const sr: number = meta === null ? 22050 : meta.sample_rate;
    for (let k = 0; k < jobs.length; k++) {
      const name: string = jobs[k][0];
      const text: string = jobs[k][1];
      try {
        const segs: string[] = TtsText.split(text);
        const chunks: Float32Array[] = [];
        for (let i = 0; i < segs.length; i++) {
          const gr: G2PResult = g2p.textToIds(segs[i]);
          if (gr.ids.length === 0) {
            continue;
          }
          const r: SynthResult = await eng.synth(gr.ids, null, this.host.speakerId, 1.0, 0.667, null);
          chunks.push(r.audio);
        }
        if (chunks.length === 0) {
          this.logDiag('dumpVoices: ' + name + ' 无有效音素，跳过');
          continue;
        }
        let pcm: Float32Array = chunks.length === 1
          ? chunks[0]
          : TtsText.concatWithGap(chunks, sr, TtsText.GAP_MS);
        pcm = TtsText.normalizePeak(pcm, 0.95);
        eng.writeWav(pcm, dir + '/persona/' + name + '.wav');
        this.logDiag('dumpVoices: ' + name + ' ok ' + (pcm.length / sr).toFixed(2) + 's');
      } catch (e) {
        const err = e as BusinessError;
        this.logDiag('dumpVoices: ' + name + ' FAILED ' + err.message);
      }
    }
    try {
      const f = fileIo.openSync(flag,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
      try {
        fileIo.writeSync(f.fd, 'off');
      } finally {
        fileIo.closeSync(f);
      }
    } catch (e) { /* 复位失败也无所谓 */ }
    this.logDiag('dumpVoices: 全部完成，weather.txt 已复位 off');
  }

  /** 加载人格模型（GGUF），失败不影响基础对话 */
  private async loadPersona(): Promise<void> {
    if (this.ctx === null) {
      return;
    }
    // 2026-12-17 用户决定：App 层热/内存门控已撤（交给系统热管理与 LMK/OOM 回收）。
    // 这里只读一次内存/热档写 diag 供观察（summary 带 thermal=），不因 MemAvailable/SwapFree 跳过加载。
    const mem0: MemorySnapshot = MemoryGuard.read();
    const gguf: string = await this.resolvePersonaModel(this.ctx.filesDir);
    if (gguf.length === 0) {
      this.probeText = '（未找到人格模型，语音仍可用）';
      return;
    }
    // ★ 记住旧实例，加载新成功后释放它（2026-11-29 修复 OOM 崩溃）
    //
    // 为什么必须释放：`PersonaEngine.load()` 内部 `initModel` 会在 C++ 侧建一个
    // llama context（模型引用 + KV cache + DeltaNet 递归状态 ≈ 1.3 GB native 内存），
    // 并注册进全局 `g_ctxs` map。`PersonaEngine.free()` 才会 `llamaFree` 把它摘掉。
    //
    // 而这里每次 `loadPersona()` 都是 `new PersonaEngine()`，旧实例被 `this.host.persona = p`
    // 覆盖后**再也没有引用**，但 C++ 的 context 还活着 —— 内存不会自己回来。
    //
    // 实测（hidumper --mem）：native heap 2.67 GB ≈ **2 个** context 同时存在；
    // 加上模型 mmap 1.61 GB + Live2D GL 279 MB，峰值 VmHWM 冲到 5.71 GB 就被系统杀了
    // （hilog: onAbilityDied / terminateReason:2）。
    // ★ 预留大核给 VITS：防 AppFreeze（2026-11-29 crash-hunt 结论）
    //
    // 真相纠正：上一次崩溃是 **AppFreeze / THREAD_BLOCK_6S**，不是 OOM
    // （faultlog 实测崩时系统还剩 3.7 GB：Device Memory Free 3921512 kB）。
    // 主线程卡在 MindSpore 的 `PredictAsyncCallbackComplete` 里做
    // `std::__assoc_sub_state::wait()`，阻塞 10.12 秒 → 系统判定应用假死并杀死。
    //
    // 卡死的诱因之一是 LLM decode 与 VITS predict 抢同一批大核
    // （`threads=auto` 把 9 核全拿走，而 VITS 自己还要 4 线程跑声码器）。
    // PersonaEngine 已支持用 `filesDir/llm_threads.txt` 覆盖线程数，
    // 这里首次启动时写一份默认值（4）。想改回 auto 只需删掉这个文件。
    const threadsFile: string = this.host.filesDir + '/llm_threads.txt';
    try {
      if (!fileIo.accessSync(threadsFile)) {
        const tf = fileIo.openSync(threadsFile,
          fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
        try {
          fileIo.writeSync(tf.fd, '4');
        } finally {
          fileIo.closeSync(tf);
        }
        this.logDiag('loadPersona: seeded llm_threads.txt=4 (reserve cores for VITS)');
      }
    } catch (e0) { /* 写不了就继续用 auto */ }

    // 内存参数（可选，改完重启生效）：ctx / batch / ubatch。
    // 默认 ctx=1024（KV 省 ~17MiB）、batch=128、ubatch=256。
    // 2026-12-14 晚：ubatch=64 实测让 prefill 每轮慢约 1s（用户反馈 + chat.log 对比），
    // 已回退到 256（n_batch=128 时 llama 实际夹到 128，与改动前一致）。
    // 老默认文件（精确等于 ubatch=64）做一次原地迁移；用户手改过的其他内容不动。
    // 删掉这个文件会用 C++ 内置的同一组默认（1024/128/256）。
    const memFile: string = this.host.filesDir + '/llm_mem.txt';
    const MEM_DEFAULT: string = 'ctx=1024,batch=128,ubatch=256';
    const MEM_OLD_DEFAULT: string = 'ctx=1024,batch=128,ubatch=64';
    try {
      let memExists: boolean = fileIo.accessSync(memFile);
      let memTxt: string = '';
      if (memExists) {
        const stM = fileIo.statSync(memFile);
        if (stM.size > 0 && stM.size <= 256) {
          const fM = fileIo.openSync(memFile, fileIo.OpenMode.READ_ONLY);
          try {
            const bM = new ArrayBuffer(stM.size);
            fileIo.readSync(fM.fd, bM);
            memTxt = util.TextDecoder.create('utf-8')
              .decodeToString(new Uint8Array(bM)).trim();
          } finally {
            fileIo.closeSync(fM);
          }
        }
      }
      if (!memExists || memTxt === MEM_OLD_DEFAULT) {
        const mf = fileIo.openSync(memFile,
          fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
        try {
          fileIo.writeSync(mf.fd, MEM_DEFAULT + '\n');
        } finally {
          fileIo.closeSync(mf);
        }
        this.logDiag(memExists
          ? 'loadPersona: migrated llm_mem.txt ' + MEM_OLD_DEFAULT + ' -> ' + MEM_DEFAULT
          : 'loadPersona: seeded llm_mem.txt=' + MEM_DEFAULT);
      }
    } catch (e5) { /* 写不了就用 C++ 默认 */ }

    const oldPersona: PersonaEngine | null = this.host.persona;
    // 换模型（old≠null）时先保留旧实例直到新模型加载成功（失败兜底还能用旧的）；
    // 成功后立即 free 旧 context。2026-12-17 起不再按内存余量决定是否提前释放旧的
    // （原 canOverlapModels 内存门控已撤）。
    const p = new PersonaEngine();
    try {
      const persona: string = (AppStorage.get<string>('personaOverride') ?? '') as string;
      const desc: string = await p.load(gguf, persona.length > 0 ? persona : PersonaEngine.DEFAULT_PROMPT, this.host.filesDir);
      this.host.persona = p;
      // 把引擎引用暴露给二级页面（ReminderEdit 等）——
      // 它们不能自己 new PersonaEngine（会多占 1.3GB），只能通过这个只读桥接用
      PersonaBridge.bind(p);
      // 冷启 / 重载后：把当前卡的记忆与最近对话注入新人格引擎（空串 = 没记忆没历史，不注入）
      this.host.syncPersonaCardContext();
      // 新 context 已就绪才释放旧的（不再看内存余量）
      if (oldPersona !== null && oldPersona !== p) {
        try {
          oldPersona.free();
          this.logDiag('loadPersona: freed previous llama context (released ~1.3 GB)');
        } catch (e2) {
          this.logDiag('loadPersona: free previous context failed: ' + (e2 as Error).message);
        }
      }
      this.probeText = this.probeText + ' | ' + desc;
      this.logDiag('loadPersona: ' + desc + ' | ' + MemoryGuard.summary(mem0));
      // 2026-12-17 起不再有强制关闭速度优先的提示：repack 只按用户的
      // .repack.txt 选择与模型大小默认决定（见 C++ InitModel），与当前内存余量无关。
      // 把当前模型名写进 persona/active.txt：
      // （1）下次启动直接用它，不再依赖「取最大 .gguf」的猜测
      // （用户放多个模型时尤其重要）
      // （２）用户若想手动切换，直接改这个文件即可
      try {
        const slash: number = gguf.lastIndexOf('/');
        const baseName: string = slash >= 0 ? gguf.substring(slash + 1) : gguf;
        // ★ 只在「原本没有有效选择」时回写。
        // 否则会覆盖用户选择：用户在 boot 的 10~15 秒加载窗口内
        // 进人格页选了新模型，而 boot 那次加载完成后回写会把选择抹掉。
        const activePath: string = this.host.filesDir + '/persona/active.txt';
        let activeValid: boolean = false;
        try {
          if (fileIo.accessSync(activePath)) {
            const ast = fileIo.statSync(activePath);
            if (ast.size > 0) {
              const abuf = new ArrayBuffer(ast.size);
              const arf = fileIo.openSync(activePath, fileIo.OpenMode.READ_ONLY);
              try {
                fileIo.readSync(arf.fd, abuf);
              } finally {
                fileIo.closeSync(arf);
              }
              const aName: string = util.TextDecoder.create('utf-8')
                .decodeToString(new Uint8Array(abuf)).trim();
              activeValid = (aName.length > 0)
                && fileIo.accessSync(this.host.filesDir + '/persona/' + aName);
            }
          }
        } catch (e4) { /* 当作无效 */ }
        if (!activeValid) {
          const af = fileIo.openSync(activePath, fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
          try {
            fileIo.writeSync(af.fd, baseName);
          } finally {
            fileIo.closeSync(af);
          }
          this.logDiag('loadPersona: seeded active.txt = ' + baseName);
        } else {
          this.logDiag('loadPersona: kept existing active.txt (user choice)');
        }
      } catch (e3) {
        this.logDiag('loadPersona: write active.txt failed: ' + (e3 as Error).message);
      }
      // ★ 预热快照延后（2026-12-14 卡死排查）：旧的「load 完立刻 prefill + 再 chat 一次」
      // 会和 WebView/GPU 初始化叠在一起，4 线程 × 15~18s 把输入/UI 线程挤到 8s 无响应。
      // 现在 load() 只做 initModel，这里延后 2.5s 再 warmup；内存不够就跳过。
      // 另外删掉了原来的 p.chat('おはよう')：C++ warmup 已经 prefill 同一段前缀，
      // 那次 chat 会额外 decode 最多 30 token（白烧 5~9s CPU），结果「预热完成」也没有人用。
      // 这里刻意清空 context，让预热的前缀和真实对话完全一致（context 是放在 user 里的）。
      p.context = '';
      const warmDelayMs: number = 2500;
      setTimeout(() => {
        if (this.host.persona !== p) {
          return;
        }
        // 2026-12-17 起不再按内存/热档跳过预热：只读快照写 diag 供观察。
        const memW: MemorySnapshot = MemoryGuard.read();
        this.logDiag('loadPersona: warmup start (deferred ' + warmDelayMs + 'ms) | ' + MemoryGuard.summary(memW));
        p.warmup().then((wr: string) => {
          if (this.host.persona !== p) {
            return;
          }
          this.probeText = this.probeText + ' | 预热完成';
          this.logDiag('loadPersona: warmup done | ' + p.getDesc());
        }).catch((e2: Error) => {
          this.logDiag('loadPersona: warmup failed: ' + e2.message);
        });
      }, warmDelayMs);
    } catch (e) {
      const err = e as BusinessError;
      this.probeText = '人格模型加载失败: ' + err.message;
    }
  }

  /**
   * 找要加载的人格模型（含「公共资源目录」这一层）。
   *
   * 为什么必须是 async：公共目录里的 .gguf **不能直接喂给 llama**。
   * `fileUri.FileUri(uri).path` 转出来的是 `/storage/Users/currentUser/...`，
   * 手机上没有这个路径（真机实测 /storage/Users 不存在，真实位置在
   * /storage/media/100/... 且普通 App 无权限按路径读），llama 的 initModel(path)
   * 必然失败。所以先把它复制进 `filesDir/persona/` 再加载：
   *   - 大小相同 → 直接复用（2.4GB 不能每次开机都拷）；
   *   - 先写 `.part` 再 rename → 半截文件永远不会被 llama 打开；
   *   - 复制分块 await + 进度写 probeText，可被「取消复制」打断。
   *
   * 回退链：公共目录（优先）→ 沙箱 persona/（旧行为，已导入的模型照常能用）。
   */
  private async resolvePersonaModel(filesDir: string): Promise<string> {
    const mgr: CardManager | null = this.host.cards;
    const rootUri: string = mgr === null ? '' : mgr.getRootUri();
    if (rootUri.length > 0) {
      // 新的一次复制：先把上次的取消标志清掉，否则上一轮的取消会让这次立刻中止
      AppStorage.setOrCreate('rootCopyCancel', false);
      let lastPct: number = -10;
      try {
        const p: string = await ResourceDir.resolveModel(rootUri, filesDir,
          (s: string) => {
            this.logDiag('rootModel: ' + s);
          },
          (done: number, total: number) => {
            if (total <= 0) {
              return;
            }
            const pct: number = Math.floor(done * 100 / total);
            // 每 5% 刷一次状态条就够了，每块都刷纯属浪费
            if (pct >= lastPct + 5) {
              lastPct = pct;
              this.probeText = `复制人格模型 ${pct}%（首次需要一次，之后复用）`;
            }
          },
          () => (AppStorage.get<boolean>('rootCopyCancel') ?? false) as boolean);
        if (p.length > 0) {
          return p;
        }
      } catch (e) {
        const err = e as BusinessError;
        this.logDiag('rootModel failed: code=' + err.code + ' ' + err.message);
      }
    }
    // 公共目录没配置 / 没有模型 / 复制失败 → 走旧的沙箱扫描
    return this.findPersonaModel(filesDir);
  }

  /**
   * 找人格模型：先看固定名 persona.gguf，否则扫描 persona/ 目录取**最大的** .gguf。
   *
   * 为什么要扫目录：用户换模型时文件名会变（qwen3-4b / qwen3.5-2b / gemma4-e2b …），
   * 写死候选列表的话每换一个就得改代码 + 重新打包。
   * 取「最大的」是因为大模型通常是用户主动放进来的那个（小的是残留）。
   */
  /**
   * 找要加载的人格模型。
   *
   * 优先级（与角色卡的 `cards/active.txt` 机制一致）：
   *   1. **`persona/active.txt`** —— 用户自己选的模型文件名（2026-11-29 新增）
   *   2. `persona/persona.gguf` —— 固定名（旧行为，兼容）
   *   3. 最大的 `.gguf` —— 兜底（用户只放了一个时的情形）
   *
   * 为什么需要用户自选：2B 系列（Qwen3 / Qwen3.5）都做不好「日本語|||中国語」的中文位置
   * （中文会溢出到日语位置，实测 2B 命中 5~6 次/20 次，4B 命中 0 次）。
   * 但 4B 在本机上要关 repack、prefill 慢 4 倍。这个「格式稳 vs 速度快」的权衡
   * 不该由代码替用户做。完整对比见 docs/MODEL_MATRIX.md。
   */
  private findPersonaModel(filesDir: string): string {
    if (filesDir.length === 0) {
      return '';
    }
    // 1) 用户显式选择
    const activeTxt: string = filesDir + '/persona/active.txt';
    try {
      if (fileIo.accessSync(activeTxt)) {
        const st = fileIo.statSync(activeTxt);
        if (st.size > 0) {
          const buf = new ArrayBuffer(st.size);
          const f = fileIo.openSync(activeTxt, fileIo.OpenMode.READ_ONLY);
          try {
            fileIo.readSync(f.fd, buf);
          } finally {
            fileIo.closeSync(f);
          }
          const name: string = util.TextDecoder.create('utf-8')
            .decodeToString(new Uint8Array(buf)).trim();
          if (name.length > 0) {
            const chosen: string = filesDir + '/persona/' + name;
            if (fileIo.accessSync(chosen)) {
              this.logDiag('findPersonaModel: user-chosen ' + name);
              return chosen;
            }
            this.logDiag('findPersonaModel: active.txt -> missing ' + name + ', fallback');
          }
        }
      }
    } catch (e) { /* 读不到就走后面的逻辑 */ }

    // 2) 固定名
    const pref: string = filesDir + '/persona/persona.gguf';
    try {
      if (fileIo.accessSync(pref)) {
        return pref;
      }
    } catch (e) { /* 继续找 */ }

    let best: string = '';
    let bestSize: number = 0;
    try {
      const names: string[] = fileIo.listFileSync(filesDir + '/persona');
      for (let i = 0; i < names.length; i++) {
        const n: string = names[i];
        if (!n.toLowerCase().endsWith('.gguf')) {
          continue;
        }
        const full: string = filesDir + '/persona/' + n;
        try {
          const sz: number = fileIo.statSync(full).size;
          if (sz > bestSize) {
            bestSize = sz;
            best = full;
          }
        } catch (e) { /* 跳过这个 */ }
      }
    } catch (e) { /* 目录不存在 */ }
    return best;
  }

  /** 切换后端（CPU/NPU）重新加载 */
  async reloadWithBackend(): Promise<void> {
    if (this.rm === null) {
      return;
    }
    // 空串 = 现在**没有任何模型被加载**（空壳 / 没有自带语音的卡）。
    // 这时没有任何东西可以「换个后端重载」，直接忽略 —— 否则会去 open 空路径。
    if (this.currentCardRoot.length === 0) {
      this.logDiag('reloadWithBackend: currentCardRoot 为空（没有加载中的模型），跳过');
      return;
    }
    const backendText: string = this.useNpu ? 'NPU' : 'CPU';
    this.probeText = `VITS: 用 ${backendText} 重新加载…`;
    // 换引擎前先停掉旧引擎的播放/排队并清气泡（否则旧 AudioRenderer 会继续出声）
    this.host.interruptSpeech('reload-engine');
    this.host.engine = null;
    // 只有「本来就是 NPU，失败后退回 CPU 重试」才允许再进来一次。
    // ⚠️ 不加这个条件的话，CPU 上也失败时 catch 里会无限递归调自己
    //    （删掉内置模型后 currentCardRoot 可能指向一个不存在的路径，2026-12-12 实测风险点）。
    const wasNpu: boolean = this.useNpu;
    try {
      const metaPath: string = this.currentCardRoot;
      const prefix: string = metaPath.substring(0, metaPath.lastIndexOf('/') + 1);
      const engine = new VitsEngine();
      const info: string = await engine.init(this.rm, metaPath, 4,
        this.useNpu ? ['npu'] : ['cpu'], (s: string) => {
          this.probeText = `VITS(${backendText}): ` + s;
        });
      const meta: ModelMeta | null = engine.getMeta();
      if (meta === null) {
        throw new Error('meta 解析为空');
      }
      const g2p = new G2P(meta.symbols, meta.add_blank);
      g2p.loadWithFallback(this.rm, prefix, meta.kana_table, meta.accent_dict, meta.g2p_type, this.cardLang);
      this.logDiag(g2p.stats.summary());
      this.engine = engine;
      this.g2p = g2p;
      this.host.engine = engine;
      this.host.g2p = g2p;
      this.host.cardLang = this.cardLang;
      this.host.speakerId = meta.speakers.length > 0 ? meta.speakers[0].id : 0;
      this.probeText = `${meta.name} 就绪（${backendText}）| ${info}`;
    } catch (e) {
      const err = e as BusinessError;
      if (wasNpu) {
        this.probeText = `NPU 不可用，已退回 CPU: ${err.message}`;
        this.useNpu = false;
        AppStorage.setOrCreate('useNpu', false);
        this.lastNpu = false;
        this.reloadWithBackend();
        return;
      }
      // CPU 上也失败：不递归、不清 useNpu（本来就关着），把原因留在状态条和日志里。
      this.logDiag('reloadWithBackend 失败（CPU）: ' + err.message);
      this.probeText = `语音模型重新加载失败: ${err.message}`;
      this.flashStatus();
    }
  }

  /** 诊断日志：写文件而不是 probeText（probeText 会被 boot/加载流程覆盖）；2026-12-14 起异步批量写 */
  private logDiag(msg: string): void {
    if (this.ctx === null) {
      return;
    }
    DiagLog.write(this.ctx.filesDir, msg);
  }

  /**
   * 把某张卡的 Live2D 应用上去（端侧内联 -> 注入 Web -> 运行时换模型）。
   *
   * ⚠️ 失败必须 **throw**。旧版本在这里自己 catch 掉，调用方永远拿不到失败信号，
   * 于是 boot 阶段只能「无条件挂 pending」靠猜（而且还在 .then 里清过 pending，实测踩过）。
   * 现在改成真失败才挂 pending：Web 已就绪的切换不会白重载两次模型。
   *
   * 全流程写 diag.log —— runJavaScript 注入失败时 probeText 会被后续流程覆盖，
   * 光看界面看不出是哪一步挂的。
   */
  private async applyLive2dNow(card: CardInfo): Promise<void> {
    this.logDiag(`applyLive2d id=${card.id} live2d=${card.live2d} root=${card.rootPrefix}`);
    this.rcaSync('appearance.begin id=' + card.id + ' pmx=' + (card.isPmx() ? '1' : '0')
      + ' engine=' + (this.engineOn ? '1' : '0'));
    // PMX/MMD 卡（anim.model）走 3D 后端：和 Live2D 是互斥的两条路，入口在 applyPmxAppearance
    if (card.isPmx()) {
      await this.applyPmxAppearance(card);
      this.rcaSync('appearance.pmx.done id=' + card.id);
      return;
    }
    // 卡 v3：没有内嵌外观时，看 index.avatarBinding 是否绑定了用户 Live2D 库里的模型。
    // 有 → 换成「外观专用副本」（rootPrefix 指向资源目录，live2d 入口相对它），走下面同一条加载链路；
    // 没有 / 模型文件不在 → 保持旧行为（沿用当前模型，不崩）。
    let view: CardInfo = card;
    const bound: CardInfo | null = this.boundAppearanceCard(card);
    if (bound !== null) {
      view = bound;
      this.logDiag(`applyLive2d: 使用绑定的 Live2D 模型 ${bound.live2d}（root=${bound.rootPrefix}）`);
    }
    if (this.engineOn) {
      // 新引擎：入口/取景仍然是同一份卡片数据，只是收件人换成 window.ZiYanHost
      await this.applyLive2dViaEngine(view);
      this.rcaSync('appearance.live2d.done id=' + card.id);
      return;
    }
    if (view.live2d.length === 0) {
      // 这张卡没有自带外观 → **沿用当前模型，明确不动**（与下面的新引擎路径同义）。
      //
      // 2026-12-12 之前这里是「恢复内置外观」：清掉 LIVE2D_MODEL_URL_OVERRIDE、再
      // reloadModel(window.LIVE2D_MODEL_URL)，而那个 URL 来自 model_data.js。
      // 内置资产（web/live2d/hk416 + model_data.js）已从包里删除，
      // 旧页面加载时 window.LIVE2D_MODEL_URL 是 undefined（app.js 的 modelUri() 返回空串、
      // 直接跳过渲染），再调 reloadModel 只会拿到空串/抛错，永远显示不出任何东西。
      // 所以「没有自带外观」的正确行为就是保持现状 —— 空壳状态下画布是空的，这是预期。
      this.logDiag('applyLive2d: 该卡没有自带外观，沿用当前模型（内置外观已移除）');
      return;
    }
    // 旧页面（index.html）只会用 rawfile 内置的 Core；商店版/local flavor 不内置 Core，
    // mods/ 用户 Core 也只能由宿主页（文本注入）使用。没有 rawfile Core 时直接提示，
    // 不去调旧页面 reloadModel（否则只会拿到一个无头错误且没有任何 UI 说明）。
    const legacyCore: CorePick = Live2DCore.pick(this.rm, this.host.filesDir, DevMode.isOn());
    if (legacyCore.source !== Live2DCore.SOURCE_RAW) {
      const msg: string = legacyCore.source === Live2DCore.SOURCE_MODS
        ? 'Live2D Core 来自 mods，旧渲染页不支持；请确认已在 engine.conf 启用新引擎并重开 App'
        : Live2DCore.missingMessage();
      this.logDiag('applyLive2d(legacy): ' + msg + '（不加载模型；语音照常）');
      this.probeText = msg;
      this.flashStatus();
      return;
    }

    this.probeText = '加载角色外观…';
    const entry: string = view.live2d;
    // 入口路径形如 live2d/xxx.model3.json —— 拆出目录和文件名
    const lastSlash: number = entry.lastIndexOf('/');
    const dir: string = lastSlash >= 0 ? entry.substring(0, lastSlash) : '';
    const file: string = lastSlash >= 0 ? entry.substring(lastSlash + 1) : entry;
    // 卡内嵌外观：rootPrefix = 卡目录；绑定外观：rootPrefix = 资源根目录（见 boundAppearanceCard）
    const modelDir: string = view.rootPrefix + dir;
    this.logDiag(`buildModelUrl dir=${modelDir} file=${file}`);

    const url: string = Live2DLoader.buildModelUrl(modelDir, file, this.rm);
    this.logDiag(`buildModelUrl ok, url length=${url.length}`);
    const esc: string = url.split('\\').join('\\\\').split('"').join('\\"');
    // 取景提示：v2 卡可在 manifest 里声明 'bust' / 'full'，缺省 'auto'
    // （auto = app.js 按 canvas 宽高比自动判断，等价于之前的行为）
    const hint: string = view.viewHint.length > 0 ? view.viewHint : 'auto';
    this.logDiag('applyLive2d hint=' + hint);
    // 必须 await：注入失败时 runJavaScript 只会 reject，不等就完全不知道
    await this.controller.runJavaScript(
      `window.vits && window.vits.reloadModel("${esc}", "${hint}")`);
    this.logDiag('runJavaScript ok');
    this.probeText = `已切换外观（${Math.round(url.length / 1048576)} MB）`;
  }

  /**
   * 卡 v3：取「已绑定 Live2D 模型」的运行时外观卡（无绑定 / 无内嵌外观才生效）。
   * 只返回外观专用副本，不改 CardSession / 原 CardInfo；任何失败都返回 null（降级为旧行为）。
   */
  private boundAppearanceCard(card: CardInfo): CardInfo | null {
    try {
      const mgr: CardManager | null = this.host.cards;
      if (mgr === null) {
        return null;
      }
      return Live2DLibrary.boundCardFor(this.host.filesDir, mgr, card);
    } catch (e) {
      this.logDiag('applyLive2d: boundCardFor failed ' + (e as Error).message);
      return null;
    }
  }

  /**
   * 新引擎路径的外观切换（EngineBridge.loadCard 的实现在这里收口）。
   *
   * 两种情况（和旧路径完全对齐）：
   *   1. 空 live2d（轻卡 / 空壳）：沿用当前模型，明确不动（和旧路径「不覆盖」同义）。
   *   2. 真模型：EngineBridge 把整张模型内联成 data URL 后注入宿主页。
   *
   * 历史：2026-12-12 之前还有第 0 种 `live2d === 'builtin'`（内置模型），
   * 新引擎 bundle 里没有那份模型，所以当年只能 `fallbackToLegacy('builtin appearance')`。
   * 内置资产与 `'builtin'` 哨兵值一起下线后（读卡时会归一化成空串），这条分支不可能命中，
   * 已删除 —— 少一条「为了不存在的资源把整个渲染退回旧页面」的路径。
   *
   * ⚠️ 这里失败要 throw（loadCard 会 throw），CardSession 会挂 pending 等 Web 就绪重试；
   *    页面内的异步失败则走 vitsHost.onError('ENGINE:...') → 自动回退旧页面。
   */
  private async applyLive2dViaEngine(card: CardInfo): Promise<void> {
    if (card.live2d.length === 0) {
      this.logDiag('engine: 该卡没有自带外观，沿用当前模型');
      return;
    }
    this.probeText = '加载角色外观（新引擎）…';
    this.rcaSync('engine.load.begin id=' + card.id);
    const outcome: string = await EngineBridge.loadCard(this.controller, card, this.rm);
    this.rcaSync('engine.load.done id=' + card.id + ' outcome=' + outcome);
    if (outcome === 'core-missing') {
      // Core 缺失/读取失败：宿主页已显示持久占位（3D / 语音 / 对话照常），这里不 throw，
      // 避免 CardSession 把「没有 Core」当成页面未就绪而反复挂 pending。
      this.logDiag('engine applyLive2d: Live2D Core 不可用 → 宿主页占位（3D/语音照常）');
      this.probeText = Live2DCore.missingMessage();
      this.flashStatus();
      return;
    }
    this.logDiag('engine applyLive2d ok hint=' + card.viewHint);
    this.probeText = '已切换外观（新引擎）';
  }

  /**
   * PMX/MMD 外观（3D 后端）的落地：#4 卡片格式里 `anim: {type:'pmx', model, motion, idle}`。
   *
   * 真机 bug 修复（2026-12-12）——「engine.conf=false 冷启切 PMX → 黑屏」：
   *   旧实现是「本轮打开 engine-host.html + throw，等 pending 补切」。真机上 Web 组件的 src
   *   在创建后改**不会**重新加载（onPageEnd 都走完了也没有新页面），于是宿主页永远不出现、
   *   pending 补切拿到 "not-ready"、画面全黑。
   *   现在分两条路：
   *     - 冷启：`aboutToAppear` 里先偷看 active 卡的 card.json，PMX 卡直接以 engine-host.html
   *       启动，并把 engine.conf 持久化成 true；这里只需要**等宿主页就绪**再注入。
   *     - 运行中从 Live2D 卡切到 PMX 卡（旧页面已经创建）：无法原地换页 → 持久化 engine.conf
   *       + 明确提示「重开 App 生效」，不黑屏（旧画面保持）。
   *
   * 失败语义与 Live2D 一致：这里 throw → pending 重试；页面内失败 → ENGINE: 回退。
   */
  private async applyPmxAppearance(card: CardInfo): Promise<void> {
    if (this.pmxLoadInFlight) {
      this.logDiag('applyPmx: 已有 PMX 加载在途，跳过重复请求 card=' + card.id);
      return;
    }
    if (!this.engineOn) {
      // 运行中才切到 PMX 卡：旧页面已经创建，改 webPage 不会重新加载（真机实测）→
      // 落盘 engine.conf，提示重开；下次启动由 aboutToAppear 的预判直接走宿主页。
      const saved: boolean = EngineBridge.persist(true);
      EngineBridge.enable();
      this.engineOn = true;
      this.host.engineOn = true;
      this.webPage = EngineBridge.HOST_PAGE;
      this.logDiag('applyLive2d: PMX 卡需要新引擎 → 已写 engine.conf（' + (saved ? 'ok' : 'FAILED')
        + '）；旧页面无法原地换页，需重开 App 生效');
      this.probeText = 'PMX 需要 3D 渲染：已开启，重开 App 后生效';
      throw new Error('PMX 需要 3D 渲染引擎：已写入 engine.conf，请重开 App 后生效');
    }
    this.pmxLoadInFlight = true;
    try {
      // 冷启时 Web 组件可能还没绑定（controller 未关联）或页面还在加载：
      // 轮询到宿主页真正 ready 再注入，这样 ActivateResult.appearance 是 OK 而不是 degraded。
      this.probeText = '加载 PMX 外观（等待 3D 宿主页就绪）…';
      this.rcaSync('pmx.waitHostReady.begin id=' + card.id);
      await EngineBridge.waitHostReady(this.controller, 15000);
      this.rcaSync('pmx.loadCard.begin id=' + card.id);
      await EngineBridge.loadCard(this.controller, card, this.rm);
      this.rcaSync('pmx.loadCard.done id=' + card.id);
      this.logDiag('engine applyLive2d ok kind=pmx model=' + card.animModel
        + ' motion=' + card.animMotion + ' idle=' + card.animIdle);
      this.probeText = '已切换外观（PMX 3D）';
    } finally {
      this.pmxLoadInFlight = false;
    }
  }

  /**
   * 冷启预判：当前激活卡是不是 PMX 卡（只看 card.json 的 anim.model）。
   *
   * 只读 `cards/active.txt` + `cards/<id>/card.json` 两个小文件（<1KB），不扫目录，
   * 任何异常都按「不是 PMX」处理 —— 最坏结果只是退回旧行为（切卡时再提示重开）。
   */
  private activeCardIsPmx(filesDir: string): boolean {
    try {
      if (filesDir.length === 0) {
        return false;
      }
      const activePath: string = filesDir + '/cards/active.txt';
      if (!fileIo.accessSync(activePath)) {
        return false;
      }
      const id: string = fileIo.readTextSync(activePath).trim();
      if (id.length === 0 || id.indexOf('/') >= 0 || id.indexOf('..') >= 0) {
        return false;
      }
      const cardPath: string = filesDir + '/cards/' + id + '/card.json';
      if (!fileIo.accessSync(cardPath)) {
        return false;
      }
      const raw: CardJsonProbe = JSON.parse(fileIo.readTextSync(cardPath)) as CardJsonProbe;
      const anim: CardJsonAnimProbe | undefined = raw.anim;
      if (anim === undefined) {
        return false;
      }
      const model: string | undefined = anim.model;
      return model !== undefined && model.length > 0;
    } catch (e) {
      return false;
    }
  }

  /**
   * 新引擎失败 → 立刻换回旧页面（唯一回退入口）。
   *
   * 为什么靠改 @State webPage 而不是 controller.loadUrl：
   * 换 src 是组件级的行为，Web 会自己重载并重新走 onPageEnd/onReady 那条既有链路，
   * pending 外观、诊断日志、状态条全都不用另写一套。
   */
  private fallbackToLegacy(reason: string): void {
    if (!this.engineOn) {
      return;
    }
    // 商店版（local）包内没有 live2dcubismcore* / cubism4.min.js：旧页面 index.html 的脚本引用会 404，
    // 回退过去只会白屏。留在宿主页（它已把 Live2D 不可用做成非致命提示，3D/语音照常），
    // 只把错误写日志 + 状态条。cloud 仍可回退旧页面（包内有完整运行时）。
    if (!InferenceMode.isCloudFlavor()) {
      this.logDiag('engine fatal in local (no legacy fallback, 3D/voice still ok): ' + reason);
      this.probeText = '渲染引擎异常（3D 与语音仍可用）';
      this.flashStatus();
      return;
    }
    // 注意：渲染回退不是用户停播动作，不调用 interruptSpeech（气泡跟随语音，绝不提前截断语音）；
    // Web 重载后 onPageEnd 会重装 BUBBLE_SYNC_JS，旧气泡随旧页面销毁。
    this.engineOn = false;
    this.host.engineOn = false;
    EngineBridge.disable();
    this.logDiag('engine fallback -> legacy: ' + reason);
    this.webPage = EngineBridge.LEGACY_PAGE;
    this.probeText = '新引擎不可用，已回退旧渲染';
    this.flashStatus();
  }

  /**
   * Web 就绪后补切外观（boot / Web 未就绪时挂起的卡）。
   *
   * 为什么 pending 由 CardSession 独占：挂起点只有一个（activate 第 4 步），
   * 消费点有两个（onWebReady / onPageEnd）。状态留在 Index 时两个消费点都要各自判空、
   * 各自清、各自防重入 —— 实测「pending 被误清」正是这么来的。
   *
   * 注意：这里**不能**重跑 activate（那会为了换外观再加载一次 2~3 秒的引擎），只补外观这一步。
   */
  private async retryPendingAppearance(why: string): Promise<void> {
    const card: CardInfo | null = CardSession.takePendingAppearance();
    this.logDiag(why + ': pending appearance = ' + (card === null ? 'null' : card.id));
    if (card === null) {
      return;
    }
    try {
      await this.applyLive2dNow(card);
      this.probeText = `已切换到「${card.name}」`;
      this.flashStatus();
    } catch (e) {
      const msg: string = CardSession.errText(e as Error);
      this.logDiag(why + ': applyLive2d 再次失败: ' + msg);
      // 再挂回去：下一次 Web 就绪（页面重载）还有机会。
      // ⚠️ 失败时绝不能「清掉算了」—— 清掉就再也没有补切的机会，外观会停在上一张卡身上。
      CardSession.markPendingAppearance(card);
      this.probeText = '外观切换失败: ' + msg;
      this.flashStatus();
    }
  }

  /**
   * 把 Index 的能力注入给 CardSession。
   *
   * 为什么用回调而不是把 VitsHost / controller 传进去：这些对象都绑在 UI 生命周期上，
   * 而 CardSession 只该知道「做什么、什么顺序、失败了怎么办」。传对象进去会让它长出
   * 第二个 Index 的雏形 —— 那正是这次重构要消灭的东西。
   */
  private cardDeps(): CardSessionDeps {
    const deps: CardSessionDeps = {
      loadVoice: (c: CardInfo): Promise<VoiceLoadResult> => this.loadVoiceForCard(c),
      commitVoice: (r: VoiceLoadResult): void => { this.commitVoice(r); },
      applyPersona: (text: string): void => { this.applyPersonaText(text); },
      applyLive2d: (c: CardInfo): Promise<void> => this.applyLive2dNow(c),
      saveActiveId: (id: string): boolean => this.saveActiveId(id),
      persistRoot: (root: string): void => { this.persistRoot(root); },
      log: (msg: string): void => { this.logDiag(msg); }
    };
    return deps;
  }

  /**
   * Index 侧唯一的切卡入口：boot 的激活卡、onPageShow 的 pendingCardId 都走这里。
   *
   * 这里只做三件事：拿 ctx、注入 deps、把结果翻译成界面文案。
   * 真正的顺序和降级都在 CardSession.activate 里 —— 别在这里补步骤，
   * 补一次就等于又开了一条「某条路径少做一步」的口子（今天 5 个 bug 的成因）。
   */
  private async activateCard(card: CardInfo, notify: boolean): Promise<void> {
    // 同步关键标记（HiLog）：切卡开始（进 faultlog 的 hilog 尾巴，diag 丢尾也能对齐时序）
    const oldName: string = this.cardName;
    this.rcaSync('activate.begin card=' + card.id + ' notify=' + (notify ? '1' : '0')
      + ' seq=' + this.pageShowSeq + ' oldName=' + oldName);
    // 切卡前打断旧卡：停 AudioRenderer、停止旧 LLM 生成、立即清气泡（不残留）
    this.host.interruptSpeech('switch-card');
    // 2026-12-15：切卡同时切上下文归属 —— 记忆 / 状态 / 历史 / 日记都按 card id 分文件。
    // 先改 host.cardId 并刷新提示词上下文（之后 CardSession 应用新人格时，记忆/历史字段仍属于新卡）。
    // 上一张卡的记忆/历史不会进入新卡 prompt；本轮新卡数据按需从 cards/<新 id>/ 读取。
    this.host.cardId = card.id;
    this.refreshCardState();
    if (this.showMemoryPanel) {
      this.refreshMemoryPanel();
    }
    this.host.refreshPromptContext();
    // 顶部胶囊立刻换成新角色名：语音/外观是异步的（2~3 秒），名字不用等。
    // 注意这与「是否切成功」无关：旧代码同样先改名（失败时胶囊也已经是新卡名）。
    if (card.name.length > 0) {
    // 有卡可激活 = 可以对话；收起/展开「对话」按钮以这个为准
    this.hasCard = true;
      this.cardName = card.name;
      this.rcaSync('cardName.changed from=' + oldName + ' to=' + card.name);
    }
    const ctx: common.UIAbilityContext | null = this.ctx;
    const t0: number = Date.now();
    const res: ActivateResult = await CardSession.activate(ctx, card, this.cardDeps());
    this.applyActivateResult(res, notify);
    this.rcaSync('activate.end card=' + card.id + ' ms=' + (Date.now() - t0)
      + ' superseded=' + (res.superseded ? '1' : '0'));
  }

  /**
   * 把 ActivateResult 翻译成界面状态（状态条 / 提示 / 警告）。
   *
   * 为什么集中在一处：以前 probeText 被 loadVoice / switchCard / applyLive2d / 各处 catch
   * 轮流覆盖，最后留在屏幕上的是哪一句完全看时序；现在一次切卡只写一次结论。
   */
  private applyActivateResult(res: ActivateResult, notify: boolean): void {
    if (res.superseded) {
      // 被更新的一次切卡顶掉：什么都没做，绝不能动状态条（否则会盖掉新请求的进度文案）
      this.logDiag('activate superseded（未改动任何状态）');
      return;
    }
    if (res.voice === StepState.FAILED) {
      const why: string = res.errors.length > 0 ? res.errors[0] : '未知原因';
      this.probeText = `切换失败：${res.cardName}（${why}）`;
      // 保持旧行为：语音起不来时提示用户去导入卡
      this.cardMsg = '请在「角色卡」里导入一张卡';
      this.flashStatus();
      return;
    }
    this.cardMsg = '';
    if (res.appearancePending) {
      this.probeText = `已切换到「${res.cardName}」，外观等 Web 就绪后生效`;
    } else if (res.voice === StepState.DEGRADED) {
      this.probeText = `已切换到「${res.cardName}」（${res.detail.length > 0 ? res.detail : '语音不可用，仅文字'}）`;
    } else if (res.voice === StepState.SKIPPED) {
      this.probeText = `已切换到「${res.cardName}」（这张卡没有自带语音，沿用当前声音）`;
    } else {
      // 卡名和模型名都写：卡名是人设名，meta.name 是语音模型名，排查时最常被搞混
      this.probeText = `已切换到「${res.cardName}」| ${res.detail}`;
    }
    this.flashStatus();
    if (notify) {
      promptAction.showToast({ message: `已切换到 ${res.cardName}`, duration: 1500 });
    }
    if (!res.activeIdSaved) {
      // 不打断用户（切卡本身成功了），但必须留痕：这条日志就是 bug ② 的探测点
      this.logDiag('⚠ activeId 未写入，重启后会回到上一张卡');
    }
    if (res.persona === StepState.FAILED) {
      this.logDiag('⚠ 人格未应用成功，说话可能还是上一个人设');
    }
  }

  /**
   * 写 cards/active.txt（CardSessionDeps.saveActiveId 的实现）。
   *
   * 返回 boolean 而不是 void：CardManager.setActiveId 本来就返回成功与否，
   * 用 void 包一层就把失败吞了 —— 而「以为存了其实没存」正是 bug ② 的形态。
   */
  private saveActiveId(id: string): boolean {
    const mgr: CardManager | null = this.host.cards;
    if (mgr === null) {
      this.logDiag('saveActiveId: CardManager 未就绪');
      return false;
    }
    const ok: boolean = mgr.setActiveId(id);
    this.logDiag('saveActiveId ' + id + ' -> ' + (ok ? 'ok' : 'FAILED'));
    return ok;
  }

  /**
   * 记下「当前真正加载的语音模型」（CardSessionDeps.persistRoot 的实现）。
   *
   * 两个读点：
   *  - this.currentCardRoot → reloadWithBackend（NPU 切换）拿它重载；
   *  - AppStorage.currentCardRoot → Cards 页的 @StorageLink（「使用中」标记）。
   */
  private persistRoot(root: string): void {
    this.currentCardRoot = root;
    AppStorage.setOrCreate('currentCardRoot', root);
    this.logDiag('currentCardRoot = ' + root);
  }

  // ---- 角色状态 / 记忆 / 日记（2026-12-15；按当前卡读取，只读不建文件）----

  /** 读当前卡 state.json → 更新首页小标签 */
  private refreshCardState(): void {
    if (this.host.cardId.length === 0 || this.host.filesDir.length === 0) {
      this.stateMoodLabel = '平静';
      this.stateRelationLabel = '初识';
      this.stateAffinity = 0;
      this.stateTalkCount = 0;
      return;
    }
    const s: CardStateData = CardState.load(this.host.filesDir, this.host.cardId);
    this.stateMoodLabel = CardState.moodLabel(s.mood);
    this.stateRelationLabel = CardState.affinityLabel(s.affinity);
    this.stateAffinity = s.affinity;
    this.stateTalkCount = s.talkCount;
  }

  /** 读当前卡记忆与最近 7 天日记（面板展示用；没有文件即空，不创建文件） */
  private refreshMemoryPanel(): void {
    const fs: string = this.host.filesDir;
    const id: string = this.host.cardId;
    if (id.length === 0 || fs.length === 0) {
      this.memoryFacts = [];
      this.memorySummary = '';
      this.diaryDays = [];
      return;
    }
    const m: MemoryData = MemoryStore.load(fs, id);
    const facts: MemoryFact[] = m.facts.slice();
    facts.sort((a: MemoryFact, b: MemoryFact): number => b.updatedAt - a.updatedAt);
    this.memoryFacts = facts;
    this.memorySummary = m.summary;
    this.diaryDays = Diary.recent(fs, id, 7);
  }

  /** VitsHost 落盘后的回调：刷新标签；面板开着时一起刷新面板 */
  private refreshCardViews(): void {
    this.refreshCardState();
    if (this.showMemoryPanel) {
      this.refreshMemoryPanel();
    }
  }

  private openMemoryPanel(): void {
    this.refreshMemoryPanel();
    this.showMemoryPanel = true;
  }

  private closeMemoryPanel(): void {
    this.showMemoryPanel = false;
  }

  /** 删除一条事实：重写 memory.json + 刷新 prompt 上下文（下一轮不再注入） */
  private deleteMemoryFact(factId: string): void {
    const fs: string = this.host.filesDir;
    const id: string = this.host.cardId;
    if (fs.length === 0 || id.length === 0) {
      return;
    }
    MemoryStore.removeFact(fs, id, factId);
    this.logDiag('memory: deleted fact=' + factId + ' card=' + id);
    this.refreshMemoryPanel();
    this.host.refreshPromptContext();
  }

  /** 清空这张卡的全部记忆（事实 + 摘要 + 最近对话；日记保留） */
  private doClearMemory(): void {
    const fs: string = this.host.filesDir;
    const id: string = this.host.cardId;
    if (fs.length === 0 || id.length === 0) {
      return;
    }
    MemoryStore.clear(fs, id);
    CardHistory.clear(fs, id);
    this.logDiag('memory: cleared card=' + id);
    this.refreshMemoryPanel();
    this.host.refreshPromptContext();
  }

  private confirmClearMemory(): void {
    AlertDialog.show({
      title: '清空全部记忆',
      message: '会删除这张卡记住的全部事实、滚动摘要和最近对话（日记保留）。清空后无法恢复。',
      autoCancel: true,
      primaryButton: {
        value: '取消',
        action: () => {
        }
      },
      secondaryButton: {
        value: '清空',
        action: () => {
          this.doClearMemory();
        }
      }
    });
  }

  // ---- UI ----

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
      // ---- 第 1 层：Live2D（全屏，接收触摸）----
      // ★ 隐私闸门（2026-12-17 恢复）：**未同意前不创建 WebView**。
      //   原来 webPage 在 aboutToAppear 里才由 EngineBridge.init 决定（读 engine.conf）；
      //   有了闸门后如果 Web 在同意前就创建，会先按默认 LEGACY_PAGE 加载、同意后再改
      //   @State webPage 真机不保证重新加载（见 applyPmxAppearance 注释里的实测）。
      //   现在用 if 把 Web 整个延到同意之后：同意 → startAfterConsent 决定 webPage →
      //   这次状态变更一起渲染出正确页面；闸门期间也没有 WebView 在读本地资源。
      if (this.privacyAgreed) {
      // 后端选择只体现在这一行：默认 'web/index.html'（旧体验）；
      // engine.conf 打开时是 'web/engine-host.html'，渲染失败会自动改回旧页面。
      Web({ src: $rawfile(this.webPage), controller: this.controller })
        .javaScriptProxy({
          object: this.host,
          name: 'vitsHost',
          // onDiag：宿主页的非致命渲染诊断（PMX 贴图报告 / 本帧提交统计），写 diag.log。
          // 刻意与 onError 分开：onError 是「引擎挂了 → 回退旧页面」，诊断数据不该触发回退。
          methodList: ['onReady', 'onTap', 'onLongPress', 'onError', 'onDiag'],
          controller: this.controller
        })
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .onPageEnd(() => {
          // 隐私闸门期间 Web 可能已经加载完成：此刻还没同意，不读沙箱 / 不写日志 / 不切外观。
          // 同意后由 startAfterConsent 的 boot().then 兜底补一次（见 onPrivacyAgree / startAfterConsent）。
          if (!this.privacyAgreed) {
            return;
          }
          // Web 加载完成：这时 controller 才真正绑定到 Web 组件，
          // boot 阶段被推迟的外观切换在这里补上。
          // 与 onWebReady 互为兜底：pending 由 CardSession 持有，取走即清空，不会重复切。
          // 页面重载后重装气泡接管脚本（旧页面 DOM 已销毁）；每次 bubbleBi/bubbleAccum 也会幂等补装。
          this.host.installBubbleSync();
          this.retryPendingAppearance('onPageEnd').catch((e: Error) => {
            this.logDiag('onPageEnd: retry pending appearance failed ' + e.message);
          });
        })
        .zoomAccess(false)
        .width('100%')
        .height('100%')
        // 真·全屏（沉浸式）：让 Live2D 画面画到状态栏 / 底部导航条下面。
        // 页面默认只在「安全区」内布局，安全区之外的那两条由窗口背景垫底 ——
        // 之前窗口背景是浅色，那就是用户看到的「上下白条」。
        // 只作用在这个 Web 上：TopBar / StatusBar / InputBar 仍是安全区内的普通子节点，
        // 所以它们的位置完全不用改，也不会被状态栏或底部手势条压住；
        // 折叠屏展开 / 折叠时安全区高度变了也由系统自己算，这里不出现任何写死的像素值。
        // ⚠️ 宽高必须保持百分比（100%），写死 px 会让 expandSafeArea 失效。
        .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
      }

      // ---- 第 2 层：顶部栏（独立，不放在透明层里）----
      this.TopBar()

      // ---- 第 3 层：状态条（纯显示，让触摸穿透）----
      this.StatusBar()

      // ---- 第 4 层：输入栏（独立，底部）----
      if (this.showInput) {
        this.InputBar()
      }

      // ---- 第 5 层：记忆与日记面板（覆盖层；盖住顶部栏与输入栏）----
      if (this.showMemoryPanel) {
        this.MemoryPanel()
      }

      // ---- 第 6 层：AI 生成常驻标识（纯显示；50111-10 §7(6)「界面底部持续显示」）----
      // 放在最后一层普通内容之上：记忆面板打开、输入栏开关时都仍然可见（也不吃触摸）。
      this.AiGeneratedNotice()

      // ---- 第 7 层：隐私同意闸门 ----
      // 未同意时铺满全屏、吃掉所有触摸：下层 WebView / 顶栏 / 输入栏 / 标识都点不到，
      // 也就「不进入主界面」。同意后才走 startAfterConsent()，引导页（Onboarding）在这之后才会被唤起。
      if (!this.privacyAgreed) {
        PrivacyGate({
          onAgree: (): void => {
            this.onPrivacyAgree();
          },
          onExit: (): void => {
            this.onPrivacyExit();
          }
        })
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(Theme.bg)
  }

  /** 顶部：角色名胶囊 + 三个圆形按钮 */
  @Builder
  TopBar() {
    Row() {
      // 角色名（点进角色卡页面）
      // 用 Button 而不是 Row：Row 只靠 padding 撑开时点击区域不可靠，
      // 实测会穿透到下面的 Web 图层。
      Stack() {
        Row() {
          Text(this.cardName)
            .fontSize(15)
            .fontColor(Theme.textMain)
            .fontWeight(FontWeight.Medium)
          Text('›')
            .fontSize(15)
            .fontColor(Theme.textSub)
            .margin({ left: 6 })
        }
      }
      .width(112)
      .height(34)
      .alignContent(Alignment.Center)
      .backgroundColor(Theme.panelSoft)
      .borderRadius(17)
      .onClick(() => {
        router.pushUrl({ url: 'pages/Cards' });
      })

      Blank()

      // ＋ 添加角色卡
      Stack() {
        Text('+')
          .fontSize(24)
          .fontWeight(FontWeight.Medium)
          .fontColor(Theme.accent)
      }
      .width(Theme.btn)
      .height(Theme.btn)
      .alignContent(Alignment.Center)
      .backgroundColor(Theme.panelSoft)
      .borderRadius(Theme.radius)
      .margin({ left: 8 })
      .onClick(() => {
        router.pushUrl({ url: 'pages/Cards' });
      })

      // 模型（导入人格模型）
      Stack() {
        Rect()
          .width(18)
          .height(18)
          .radius(4)
          .fillOpacity(0)
          .stroke(Theme.gold)
          .strokeWidth(1.6)
        Rect()
          .width(7)
          .height(7)
          .radius(1.5)
          .fill(Theme.gold)
      }
      .width(Theme.btn)
      .height(Theme.btn)
      .alignContent(Alignment.Center)
      .backgroundColor(Theme.accentDeep)
      .borderRadius(Theme.radius)
      .margin({ left: 8 })
      .onClick(() => {
        this.importPersonaModel();
      })

      if (this.hasCard) {
        // 对话（开/关输入栏）
        Stack() {
          Column() {
            Rect()
              .width(18)
              .height(13)
              .radius(4)
              .fill(Theme.accent)
            Rect()
              .width(4)
              .height(4)
              .radius(1)
              .fill(Theme.accent)
              .margin({ top: -2, right: 7 })
          }
          .alignItems(HorizontalAlign.End)
        }
      .width(Theme.btn)
        .height(Theme.btn)
        .alignContent(Alignment.Center)
        .backgroundColor(this.showInput ? Theme.accentDeep : Theme.panelSoft)
        .borderRadius(Theme.radius)
        .margin({ left: 8 })
        .onClick(() => {
          this.showInput = !this.showInput;
        })
      }
      }
    .width('100%')
    .padding({ left: 18, right: 18, top: 12 })
  }

  /** 底部状态条：显示最近一次操作结果，4 秒后淡出 */
  @Builder
  StatusBar() {
    if (this.showStatus || this.cardMsg.length > 0) {
      Column() {
        Blank()
        Text(this.cardMsg.length > 0 ? this.cardMsg : this.probeText)
          .fontSize(11)
          .fontColor(this.cardMsg.length > 0 ? Theme.warn : Theme.accent)
          .maxLines(2)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .textAlign(TextAlign.Center)
          .padding({ left: 14, right: 14, top: 6, bottom: 6 })
          .backgroundColor(Theme.overlay)
          .borderRadius(12)
          // 比原来的 96/20 各让出约 20vp：给最底下那行 AI 生成常驻标识让位
          // （输入栏打开时让到输入框上方，关闭时让到屏幕底部）。只动数值，不动层级。
          .margin({ bottom: this.showInput ? 100 : 42 })
      }
      .width('100%')
      .height('100%')
      // 纯显示元素：必须穿透，否则会挡住角色
      .hitTestBehavior(HitTestMode.Transparent)
    }
  }

  /**
   * 界面**常驻**的 AI 生成标识（50111-10 §7(6)；1.0 商店版恢复）。
   *
   * 为什么已有气泡内「AI 生成」还要这一行：气泡会随对话消失，
   * 而 §7(6) 要求「在界面顶部/底部/背景**持续**显示」。这一行挂在 Stack 的
   * 独立图层上，不进聊天流、不跟输入栏开关一起消失，所以任何时刻都在。
   *
   * 三个约束都写在这里，改的时候别破坏：
   *  1. **不遮挡输入**：位置是「距底 74vp（输入栏打开时）/ 10vp（关闭时）」，
   *     输入栏那一行按钮的顶边在距底 64vp，标识落在它上方而不是压在上面；
   *  2. **不抢焦点**：纯 Text + `hitTestBehavior(None→Transparent)`，不参与焦点、不吃触摸，
   *     点它等于点底下的 Live2D（和状态条一样穿透）；
   *  3. **弱化但可辨**：11fp + Theme.textSub（不是主色，不是正文亮色），
   *     铺一层半透明深色底（Theme.overlay），保证压在亮色立绘上也读得清（审核要「清晰可辨」）。
   *
   * 文案来自 PrivacyConsent.aiLabel()：local 为 1.0 原文「AI 生成 · 内容由本机模型输出，仅供参考」，
   * cloud 为「AI 生成 · 内容由人工智能模型生成，仅供参考」——都必须同时含「AI」和「生成」。
   * 2.0 新增的主动问候 / 云端回复走同一个气泡（Web showBubble 追加「AI 生成」）与这一行常驻标识。
   */
  @Builder
  AiGeneratedNotice() {
    Column() {
      Blank()
      Text(PrivacyConsent.aiLabel())
        .fontSize(11)
        .fontColor(Theme.textSub)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .padding({ left: 10, right: 10, top: 3, bottom: 3 })
        // 和状态条同一手法：主色调低透明度的深色垫底（Theme.overlay，不新造颜色）
        .backgroundColor(Theme.overlay)
        .borderRadius(10)
        .margin({ bottom: this.showInput ? 74 : 10 })
    }
    .width('100%')
    .height('100%')
    // 纯显示：不吃触摸 —— 用 Transparent 而不是 None。
    // 实测（HOP-AL10）`HitTestMode.None` 的整层全屏节点会把**后面**的顶栏按钮也挡掉
    // （点角色名胶囊打不开角色卡页），换 Transparent 后点击正常穿透到下层。
    .hitTestBehavior(HitTestMode.Transparent)
  }

  /**
   * 记忆与日记面板（2026-12-15）：当前卡的心情/关系、关于用户的记忆（可逐条删除/清空）、
   * 最近 7 天日记。纯本地数据；没有内容时给出说明而不是空白。
   */
  @Builder
  MemoryPanel() {
    Stack({ alignContent: Alignment.Bottom }) {
      // 遮罩：点击空白处收起
      Column()
        .width('100%')
        .height('100%')
        .onClick(() => {
          this.closeMemoryPanel();
        })

      Column() {
        Row() {
          Text('记忆与日记')
            .fontSize(16)
            .fontWeight(FontWeight.Medium)
            .fontColor(Theme.textMain)
          Blank()
          Text('关闭')
            .fontSize(13)
            .fontColor(Theme.accent)
            .padding({ left: 12, top: 6, bottom: 6 })
            .onClick(() => {
              this.closeMemoryPanel();
            })
        }
        .width('100%')
        .margin({ bottom: 6 })

        Text('她最近：' + this.stateMoodLabel + ' · ' + this.stateRelationLabel + ' ' + this.stateAffinity
          + ' · 聊过 ' + this.stateTalkCount + ' 次')
          .fontSize(12)
          .fontColor(Theme.textSub)
          .width('100%')

        Scroll() {
          Column({ space: 8 }) {
            // ---- 关于用户的记忆 ----
            Row() {
              Text('关于你的记忆')
                .fontSize(13)
                .fontWeight(FontWeight.Medium)
                .fontColor(Theme.textMain)
              Blank()
              if (this.memoryFacts.length > 0 || this.memorySummary.length > 0) {
                Text('清空')
                  .fontSize(12)
                  .fontColor(Theme.danger)
                  .padding({ left: 10, top: 4, bottom: 4 })
                  .onClick(() => {
                    this.confirmClearMemory();
                  })
              }
            }
            .width('100%')
            .margin({ top: 8 })

            if (this.memorySummary.length > 0) {
              Text(this.memorySummary)
                .fontSize(12)
                .fontColor(Theme.textSub)
                .width('100%')
            }
            if (this.memoryFacts.length === 0) {
              Text('还没有记住关于你的事。聊到「我叫…」「我喜欢…」「生日是…」时，她会记下来（只存在本机）。')
                .fontSize(12)
                .fontColor(Theme.textDim)
                .width('100%')
            } else {
              ForEach(this.memoryFacts, (f: MemoryFact) => {
                Row() {
                  Text(f.text)
                    .fontSize(12)
                    .fontColor(Theme.textMain)
                    .layoutWeight(1)
                  Text('删除')
                    .fontSize(12)
                    .fontColor(Theme.danger)
                    .padding({ left: 10, top: 4, bottom: 4 })
                    .onClick(() => {
                      this.deleteMemoryFact(f.id);
                    })
                }
                .width('100%')
                .padding({ left: 10, right: 6, top: 6, bottom: 6 })
                .backgroundColor(Theme.panelSoft)
                .borderRadius(10)
              }, (f: MemoryFact) => f.id)
            }

            // ---- 最近 7 天日记 ----
            Text('最近 7 天')
              .fontSize(13)
              .fontWeight(FontWeight.Medium)
              .fontColor(Theme.textMain)
              .width('100%')
              .margin({ top: 8 })
            if (this.diaryDays.length === 0) {
              Text('还没有日记。每天聊过之后，这里会留下最多 3 条要点。')
                .fontSize(12)
                .fontColor(Theme.textDim)
                .width('100%')
            } else {
              ForEach(this.diaryDays, (d: DiaryDay) => {
                Column() {
                  Row() {
                    Text(d.date)
                      .fontSize(12)
                      .fontColor(Theme.gold)
                    Blank()
                    Text(d.talkCount + ' 轮')
                      .fontSize(11)
                      .fontColor(Theme.textDim)
                  }
                  .width('100%')
                  ForEach(d.points, (p: string, idx: number) => {
                    Text('· ' + p)
                      .fontSize(12)
                      .fontColor(Theme.textMain)
                      .width('100%')
                      .margin({ top: 4 })
                  }, (p: string, idx: number) => d.date + ':' + idx)
                }
                .width('100%')
                .padding({ left: 10, right: 10, top: 8, bottom: 8 })
                .backgroundColor(Theme.panelSoft)
                .borderRadius(10)
                .alignItems(HorizontalAlign.Start)
              }, (d: DiaryDay) => d.date)
            }

            Text('以上内容只保存在本机，不上传；删除角色卡会一并删除。')
              .fontSize(10)
              .fontColor(Theme.textDim)
              .width('100%')
              .margin({ top: 4, bottom: 8 })
          }
          .width('100%')
        }
        .layoutWeight(1)
        .scrollBar(BarState.Off)
        .edgeEffect(EdgeEffect.Spring)
      }
      .width('100%')
      .height('72%')
      .padding({ left: 16, right: 16, top: 14, bottom: 18 })
      .backgroundColor(Theme.panel)
      .borderRadius({ topLeft: 20, topRight: 20 })
    }
    .width('100%')
    .height('100%')
    .backgroundColor(Theme.overlay)
  }

  /** 底部输入栏：麦克风 + 输入框 + 发送 + 关闭 */
  @Builder
  InputBar() {
    Column() {
      Blank()
      Row() {
        // 麦克风
        Stack() {
          Column() {
            Rect()
              .width(9)
              .height(14)
              .radius(4.5)
              .fill(this.listening ? Theme.danger : Theme.accent)
            Row()
              .width(13)
              .height(1.6)
              .backgroundColor(this.listening ? Theme.danger : Theme.accent)
              .margin({ top: 3 })
          }
          .alignItems(HorizontalAlign.Center)
        }
        .width(Theme.btn)
        .height(Theme.btn)
        .alignContent(Alignment.Center)
        .backgroundColor(Theme.panel)
        .borderRadius(Theme.radius)
        .margin({ right: 8 })
        .onClick(() => {
          if (this.listening) {
            this.listening = false;
            this.host.stopVoice();
          } else {
            this.listening = true;
            this.host.startVoice();
          }
        })

        // 输入框
        TextInput({ placeholder: '和她说点什么…', text: this.draft })
          .fontSize(14)
          .fontColor(Theme.textMain)
          .placeholderColor(Theme.textDim)
          .backgroundColor(Theme.panel)
          .height(Theme.btn)
          .borderRadius(Theme.radius)
          .layoutWeight(1)
          .onChange((v: string) => {
            this.draft = v;
          })
          .onSubmit(() => {
            this.host.chat(this.draft);
          })

        // 发送
        Button('发送')
          .fontSize(14)
          .width(68)
          .height(Theme.btn)
          .fontColor(Theme.onAccent)
          .backgroundColor(Theme.accent)
          .borderRadius(Theme.radius)
          .margin({ left: 8 })
          .onClick(() => {
            this.host.chat(this.draft);
          })

        // 关闭
        Stack() {
          Text('×')
            .fontSize(20)
            .fontColor(Theme.textSub)
        }
        .width(Theme.btn)
        .height(Theme.btn)
        .alignContent(Alignment.Center)
        .backgroundColor(Theme.panelSoft)
        .borderRadius(Theme.radius)
        .margin({ left: 8 })
        .onClick(() => {
          this.showInput = false;
        })
      }
      .width('100%')
      .padding({ left: 16, right: 16, bottom: 24 })
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.End)
  }

  // ---- 模型导入 ----

  /** 导入人格模型（GGUF）：分块拷贝，避免一次读 1.3 GB 撑爆内存 */
  async importPersonaModel(): Promise<void> {
    if (this.ctx === null) {
      return;
    }
    try {
      const opts = new picker.DocumentSelectOptions();
      opts.maxSelectNumber = 1;
      const p = new picker.DocumentViewPicker(this.ctx);
      const uris: string[] = await p.select(opts);
      if (uris === undefined || uris.length === 0) {
        return;
      }
      const uri: string = uris[0];
      const dir: string = this.ctx.filesDir + '/persona';
      try {
        if (!fileIo.accessSync(dir)) {
          fileIo.mkdirSync(dir, true);
        }
      } catch (e) { /* 已存在 */ }

      const dst: string = dir + '/persona.gguf';
      // ★ 先写临时文件，校验通过后再原子替换 —— 绝不 TRUNC 正在被 mmap 的目标文件。
      //
      // 为什么（2026-11-29 05:20 的 CppCrash 就是这么来的）：
      // llama.cpp 把 GGUF mmap 进地址空间，推理线程直接读这些映射页。
      // 若此时对**同一个文件**做 TRUNC / 覆盖写，映射页失效，
      // 下一次访问就是 SIGBUS(BUS_OBJERR)（当时栈顶是 ggml_vec_dot_iq3_s_q8_K）。
      // 写临时文件时 mmap 的还是旧 inode；rename 之后旧 inode 只是被 unlink，
      // 已映射的页仍然有效，直到旧 context free() 真正释放。
      const tmp: string = dir + '/persona.gguf.new';
      const src = fileIo.openSync(uri, fileIo.OpenMode.READ_ONLY);
      const out = fileIo.openSync(tmp,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC);
      const CHUNK: number = 4 * 1024 * 1024;
      const buf = new ArrayBuffer(CHUNK);
      let total: number = 0;
      this.probeText = '导入人格模型…';
      try {
        while (true) {
          const n: number = fileIo.readSync(src.fd, buf);
          if (n <= 0) {
            break;
          }
          fileIo.writeSync(out.fd, buf.slice(0, n));
          total += n;
          if (total % (64 * 1024 * 1024) === 0) {
            this.probeText = `导入中… ${Math.round(total / 1024 / 1024)} MB`;
          }
        }
      } finally {
        fileIo.closeSync(src);
        fileIo.closeSync(out);
      }
      const mb: number = Math.round(total / 1024 / 1024);
      this.logDiag('import persona: ' + mb + ' MB');

      // 体积校验：真正可用的人格模型都在 1 GB 以上。
      // 小于 500 MB 的多半是 MTP draft、残档或选错文件。
      // （用户实际碰过：把 93 MB 的 MTP draft 当主模型导入，然后怎么也跑不起来）
      if (mb < 500) {
        this.probeText = `导入的文件只有 ${mb} MB，不像完整模型，已忽略`;
        promptAction.showToast({
          message: `❌ 只有 ${mb} MB，看起来不是完整模型（已忽略）`,
          duration: 4000
        });
        try {
          fileIo.unlinkSync(tmp);
        } catch (e) { /* 删不掉也无所谓 */ }
        return;
      }

      // 校验通过 —— 现在才动正式文件。rename 覆盖是原子的：
      // 旧 inode 上的 mmap 依旧有效，正在跑的推理不会 SIGBUS。
      try {
        fileIo.renameSync(tmp, dst);
      } catch (e) {
        // 个别机型 rename 覆盖已存在文件会失败：先 unlink 再 rename。
        // unlink 对已 mmap 的旧 inode 是安全的（inode 不会立即释放）。
        this.logDiag('import: rename 覆盖失败，退回 unlink+rename');
        try {
          fileIo.unlinkSync(dst);
        } catch (e2) { /* 旧文件不存在 */ }
        fileIo.renameSync(tmp, dst);
      }

      this.probeText = `已导入 ${mb} MB，正在加载…`;
      promptAction.showToast({ message: `已导入 ${mb} MB，正在加载…`, duration: 2500 });

      await this.loadPersona();

      // 加载完再报一次真实结果（不能不管成败都说「已加载」）
      if (this.host.persona !== null && this.host.persona.isReady()) {
        promptAction.showToast({ message: `✓ 模型就绪（${mb} MB）`, duration: 2200 });
      } else {
        promptAction.showToast({
          message: `⚠ 模型加载失败，详见 diag.log`,
          duration: 4000
        });
      }
    } catch (e) {
      const err = e as BusinessError;
      this.probeText = '导入失败: ' + err.message;
    }
  }
}
