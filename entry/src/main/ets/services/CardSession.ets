import { common } from '@kit.AbilityKit';
import { CardInfo } from './CardManager';
import { VitsEngine } from './VitsEngine';
import { G2P } from './G2P';

/**
 * CardSession —— 「换角色卡」的唯一入口。
 *
 * 一次切卡要同时改 6 样状态，它们本来散落在 Index / CardManager / PersonaEngine / Web 里：
 *   1. cards/active.txt        —— 下次开机加载哪张卡（持久化）
 *   2. PersonaEngine.system    —— 人格 prompt（内部连带作废 LLM 状态快照 warmDirty）
 *   3. VitsEngine + G2P        —— 声音
 *   4. lines（台词库）          —— 轻点 / 长按的零延迟台词
 *   5. Live2D 覆盖 + viewHint   —— 外观
 *   6. currentCardRoot         —— 当前**真正加载**的模型路径（NPU 重载要用）
 *
 * 2026-11-28 一天里炸掉的 5 个 bug，全都是「某条路径漏改一样」或「两样改的顺序反了」：
 *   ① 人格只写在「无语音卡」分支  → 有语音的卡（星野爱）换完声音还叫「指挥官」；
 *   ② setActiveId 从来没被调用    → 重启永远回到内置卡，把刚切好的卡覆盖回去；
 *   ③ 长按 situation 写死「指揮官」→ 所有卡都自称指挥官；
 *   ④ setSystemPrompt 只改文本不清 KV → 旧人格的对话历史残留，继续叫指挥官；
 *   ⑤ 换完人格又重跑 boot          → 兜底卡覆盖刚切好的卡（显示 416、用星野爱声音）。
 *
 * 所以这个文件的全部价值就在「顺序只有一个地方可违反」：
 *   **持久化 activeId → 人格 → 语音(+台词库) → 外观 → currentCardRoot**
 *
 * 改这个文件前请先接受三条约定：
 *  - **只在这里提交**：本类不碰 webview / resourceManager / PersonaEngine 实例，
 *    全部经 CardSessionDeps 回调落到 Index。它只描述「做什么、按什么顺序、失败了怎么办」。
 *  - **构建与提交分离**：loadVoice 只 new 引擎，commitVoice 才写宿主字段。
 *    这样加载失败时宿主状态一个字节都没动 —— 天然回滚到旧引擎，
 *    不需要「先备份再恢复」（而 VitsHost.engine 被写成 null 会立刻没声音可用）。
 *  - **失败必须降级，且每一处降级都要显式留痕**（ActivateResult + 日志），不许静默：
 *      持久化失败 → 继续切（但 errors/log 里记下「重启会回到上一张卡」）
 *      人格失败   → 继续切（外观/声音仍然对，只是人设还是旧的）
 *      语音失败   → 停在这里：不改外观、不改 root（半套状态比不切更糟，正是 bug ⑤ 的形态）
 *      外观失败   → 挂 pending，等 Web 就绪补切（否则「新声音 + 旧外观」）
 *  - **并发只有一种合法结果**：后一次切卡必须整体覆盖前一次，绝不允许交错。
 */

// ============================================================================
// 台词库类型（lines.json 的结构）
// ============================================================================

/**
 * 定义从 Index.ets 搬到这里：台词库是「一次切卡」的一部分，
 * 类型跟着入口走，避免 Index 和 CardSession 各养一份形状、改一边忘一边。
 */
export interface LineEntry {
  key: string;
  text: string;
  /** 中文翻译 */
  zh: string;
  /** PC 端已算好的音素 id 与时长 */
  ids: number[];
  w_ceil: number[];
}

export interface LineTable {
  lines: LineEntry[];
}

// ============================================================================
// 结果类型
// ============================================================================

/** 单个步骤的结局。用枚举而不是 boolean：「卡里没这一步」和「失败」是两回事。 */
export enum StepState {
  OK = 'ok',
  /** 这张卡本来就没有这一步（例如没带人格文件），保持原样 */
  SKIPPED = 'skipped',
  /** 失败但已降级（例如外观挂起，等 Web 就绪补切） */
  DEGRADED = 'degraded',
  FAILED = 'failed'
}

/**
 * 一次「语音装载」的产物。
 *
 * ⚠️ `ok = false` 时 engine / g2p 一定是 null —— 调用方不需要也不应该去用它们。
 */
export class VoiceLoadResult {
  ok: boolean = false;
  /**
   * true = 这张卡没有自带语音（v1 轻卡），沿用**当前**引擎，只把台词库清空。
   * 这时 engine / g2p 为 null，commitVoice 只做「清台词」这一件事。
   */
  keepCurrent: boolean = false;
  /**
   * true = 卡声明了语音，但模型明显不可用（如 zh_voice_test_v3 的 1024 字节全零占位 .ms）。
   * 2026-12-17 v2.3：不崩、不卡切卡 —— 按「文字卡」提交：engine/g2p 置 null、台词库清空、
   * cardLang 照常生效（zh 卡仍走文本闸门），气泡走文本时长兜底（hidden by=timeout）。
   */
  textOnly: boolean = false;
  engine: VitsEngine | null = null;
  g2p: G2P | null = null;
  /** 台词库；空数组 = 这张卡没有预置台词 */
  lines: LineEntry[] = [];
  speakerId: number = 0;
  /** 真正被加载的 meta.json 路径（加载失败时为空串） */
  metaPath: string = '';
  /** 模型自称的名字（meta.name）。状态条用它，因为卡名和模型名可能不一样 */
  modelName: string = '';
  /** 卡片语言（ja / zh / 空串=不限）—— commitVoice 写到 VitsHost.cardLang，供 TTS 闸门用 */
  cardLang: string = '';
  /** engine.init 返回的性能串，只用于状态条 / 日志 */
  detail: string = '';
  /** ok = false 时给用户看的原因 */
  error: string = '';
}

/**
 * 一次切卡的完整结果。
 *
 * `ok` 的含义刻意收窄成「语音可用」：外观可能还挂着 pending、人格可能失败，
 * 那些都单独成字段 —— 上层要按字段决定提示什么，不能只看 ok。
 */
export class ActivateResult {
  ok: boolean = false;
  /** 被更新的一次切卡顶掉了（一步都没执行，界面不要动） */
  superseded: boolean = false;
  cardId: string = '';
  cardName: string = '';
  /** active.txt 写成功了吗；false = 重启后会回到上一张卡 */
  activeIdSaved: boolean = false;
  persona: StepState = StepState.SKIPPED;
  voice: StepState = StepState.FAILED;
  /** 台词库条数 */
  lines: number = 0;
  appearance: StepState = StepState.SKIPPED;
  /** 外观等 Web 就绪后补切 */
  appearancePending: boolean = false;
  /** currentCardRoot 写了没（轻卡沿用旧引擎时是 false，因为模型没换） */
  rootPersisted: boolean = false;
  modelName: string = '';
  detail: string = '';
  /** 每一步的失败原因（同时也会写进日志） */
  errors: string[] = [];
}

/**
 * 切卡要用到的外部能力，全部由 Index 注入。
 *
 * 为什么是回调而不是把 VitsHost / webview.WebviewController 传进来：
 * 那些对象都绑在 UI 生命周期上（组件销毁即失效），而 CardSession 是纯逻辑。
 * 传进来会让它长出「第二个 Index」的雏形 —— 那正是这次重构要消灭的东西。
 */
export interface CardSessionDeps {
  /** 只构建，不提交（见 VoiceLoadResult 注释）。失败请用 ok/error 返回，不要 throw 成裸异常 */
  loadVoice: (card: CardInfo) => Promise<VoiceLoadResult>;
  /** 提交：engine + g2p + 台词库 + speakerId 必须**一起**换（分两次写会串台，见实现注释） */
  commitVoice: (r: VoiceLoadResult) => void;
  /** 应用人格 prompt（Index 负责顺手写 AppStorage.personaOverride） */
  applyPersona: (text: string) => void;
  /** 应用外观。失败**必须 throw** —— 自己 catch 掉的话，上面就没法降级挂 pending */
  applyLive2d: (card: CardInfo) => Promise<void>;
  /** 写 cards/active.txt。返回 false = 没写成功；不允许用 void 把失败吞掉（bug ② 的形态） */
  saveActiveId: (id: string) => boolean;
  /** 记下当前真正加载的模型路径（Index 写字段 + AppStorage.currentCardRoot） */
  persistRoot: (root: string) => void;
  /** 诊断日志（Index 写 diag.log） */
  log: (msg: string) => void;
}

// ============================================================================
// CardSession
// ============================================================================

export class CardSession {
  /**
   * **空壳占位**：一张卡都没有时，`currentCardRoot` / `VoiceLoadResult.metaPath` 的取值。
   *
   * 2026-12-12 之前这里是 `'models/hk416/meta.json'`（内置 HK416 的 VITS 模型）。
   * 内置资产已整体移除，所以它现在**必须是空串**：
   *  - 空串 = 「没有模型可加载」，Index 的 `currentCardRoot.length > 0` 守卫会让
   *    `reloadWithBackend()`（NPU 切换）直接不触发，不会去读一个不存在的文件；
   *  - CardSession 第 5 步只在 `metaPath.length > 0` 时才写 `currentCardRoot`，
   *    所以空壳状态永远不会把「一个没被加载的路径」写进运行时状态。
   *
   * 名字保留不改：它是「哪张卡、用哪个模型」的唯一常量定义点，
   * 改名要同步改 Index 与文档，收益为零。
   */
  static readonly BUILTIN_META: string = '';

  // ---- 并发控制 ----

  /**
   * 串行闸门：同一时刻只允许一次 activate 真正执行。
   *
   * 为什么需要：切卡 = 「重建 2~3 秒的引擎（await）+ 异步注入外观」。
   * 两次并发会让 A 的引擎配上 B 的外观/台词，这就是 bug ⑤ 的同型错误，
   * 只是这次不是 boot 覆盖，而是两个切卡互相覆盖。
   */
  private static chain: Promise<void> = Promise.resolve();
  /** 发出过的请求数（每次 activate +1） */
  private static seq: number = 0;
  /** 最新一次请求的代次：过闸门前比对，过时的请求一步都不做 */
  private static latestRequested: number = 0;

  /**
   * Web 未就绪时挂起的外观卡。
   *
   * 为什么放在这里而不是 Index 的字段：挂起点只有一个（第 4 步），
   * 消费点有两个（onWebReady / onPageEnd）。状态留在 Index 时两个消费点
   * 都得自己判空、自己清、自己防重复 —— 实测「pending 被误清」就是这么来的。
   */
  private static pendingAppearance: CardInfo | null = null;

  // ---- 工具 ----

  /**
   * 卡片 -> meta.json 路径。
   *
   * 必须把三种写法归一到同一种，否则「按路径找卡」的老逻辑会因为
   * `live2d/x` 和 `live2d/x/meta.json` 不相等而永远匹配不上（KNOWLEDGE §10.1）。
   *
   * 2026-12-12：内置语音模型已移除，所以「这张卡没有自带语音」时返回**空串**
   * （= 没有模型），而不是回落到某个内置路径。
   */
  static metaPathOf(card: CardInfo | null): string {
    if (card === null) {
      return CardSession.BUILTIN_META;
    }
    const dir: string = card.vitsDir;
    // 空串 = 这张卡没自带语音；'builtin' = 老卡的「用内置语音」写法（已废弃，归一化成空串）
    // 两种情况都没有模型可加载 → 返回空壳占位，调用方据此「沿用当前引擎、不写 currentCardRoot」
    if (dir.length === 0 || dir === 'builtin') {
      return CardSession.BUILTIN_META;
    }
    // 有的卡把 vitsDir 直接写成 .../meta.json，别再拼一次
    return dir.endsWith('.json') ? dir : (dir + '/meta.json');
  }

  /**
   * 把 catch 到的东西变成一句能写进日志的话。
   *
   * 单独抽出来的原因：ArkTS 里 catch 变量的静态类型不可靠（各处都写 `e as BusinessError`），
   * 失败文案必须统一，否则同一类错误在日志里会出现好几种措辞，事后没法 grep。
   */
  static errText(e: Error): string {
    const m: string = (e === null || e === undefined) ? '' : e.message;
    return (m !== undefined && m !== null && m.length > 0) ? m : String(e);
  }

  /** 取走待补切的外观卡（取走即清空，避免 onWebReady / onPageEnd 重复切同一个模型） */
  static takePendingAppearance(): CardInfo | null {
    const c: CardInfo | null = CardSession.pendingAppearance;
    CardSession.pendingAppearance = null;
    return c;
  }

  /** 补切又失败时挂回去：下一次 Web 就绪（页面重载）还有机会 */
  static markPendingAppearance(card: CardInfo): void {
    CardSession.pendingAppearance = card;
  }

  /** 记一条失败：既进 errors（给界面）又进日志（给事后归因），绝不静默 */
  private static addError(res: ActivateResult, deps: CardSessionDeps, step: string,
    e: Error): void {
    const msg: string = CardSession.errText(e);
    res.errors.push(step + ': ' + msg);
    deps.log('[card] ✗ ' + step + ': ' + msg);
  }

  // ---- 唯一入口 ----

  /**
   * 切换角色卡：持久化 + 人格 + 语音 + 台词库 + 外观 + currentCardRoot，一次做完。
   *
   * 顺序是硬约束（见文件头注释），别为了方便调整。每一步的失败处理也在下面逐段说明。
   *
   * @param ctx Ability 上下文。允许 null：Index.ctx 本身就是可空字段，
   *            判空收敛在这一处，调用方不必每个入口各写一遍。
   *            （本类自己不读写文件，文件/模型/Web 都由 deps 落地；保留 ctx 是为了
   *             「Ability 已销毁就整体不切」这个前置判断，以及将来把 active.txt / 卡目录
   *             校验从 deps 收进来时不用再改调用方签名。）
   * @param card 目标卡（来自 CardManager.find / listAll）
   * @param deps Index 注入的能力回调
   */
  static async activate(ctx: common.UIAbilityContext | null, card: CardInfo,
    deps: CardSessionDeps): Promise<ActivateResult> {
    const res: ActivateResult = new ActivateResult();
    res.cardId = card.id;
    res.cardName = card.name;

    // 前置守卫：Ability 已销毁时，任何一步（写文件 / 加载模型 / 注入 Web）都只会失败。
    // 切一半比不切更糟（残留半套状态），所以直接短路。
    if (ctx === null) {
      res.errors.push('无 Ability 上下文');
      deps.log('[card] abort: ctx is null, card=' + card.id);
      return res;
    }

    // 代次：这次是第几个请求，并把自己标记成最新
    CardSession.seq += 1;
    const gen: number = CardSession.seq;
    CardSession.latestRequested = gen;

    // 排队：挂到闸门尾部，等前一次切完再动状态
    const prev: Promise<void> = CardSession.chain;
    let release: () => void = () => {};
    CardSession.chain = new Promise<void>((r: () => void) => { release = r; });
    await prev;

    try {
      // 排队期间可能又来了更新的请求：这次已经过时，一步都不做。
      // （用户连点 A→B→C 时，B 没必要再花 3 秒加载一个马上会被覆盖的模型）
      if (gen !== CardSession.latestRequested) {
        res.superseded = true;
        deps.log('[card] gen=' + gen + ' 已被 gen=' + CardSession.latestRequested
          + ' 顶掉，跳过 ' + card.id);
        return res;
      }

      // ===== 从这里开始进入「提交」：不再中途放弃 =====
      // 为什么中途不再看代次：提交到一半被顶掉会留下「新引擎 + 旧外观」的半套状态，
      // 那正是这次重构要消灭的错误态。过时的请求只能在闸门前丢弃。
      deps.log('[card] gen=' + gen + ' BEGIN ' + card.id + '(' + card.name + ') vits="'
        + card.vitsDir + '" live2d="' + card.live2d + '"');

      // ------------------------------------------------------------------
      // 1/5 持久化激活卡 id
      // ------------------------------------------------------------------
      // 为什么必须第一个做：active.txt 是「下次开机加载哪张卡」的唯一依据。
      // bug ② 的形态就是两条切换分支都没调 setActiveId → 重启永远回到内置卡，
      // 把刚切好的外观/声音/人格全部覆盖回去。
      // 为什么失败不中断：卡本身可能已经切好了，因为写 40 字节失败就整卡回滚代价更大；
      // 但失败必须被看见（errors + 日志 + 上层提示），不能像以前那样静默。
      res.activeIdSaved = false;
      try {
        res.activeIdSaved = deps.saveActiveId(card.id);
      } catch (e) {
        CardSession.addError(res, deps, '保存激活卡 id', e as Error);
      }
      if (!res.activeIdSaved) {
        deps.log('[card] 1/5 activeId 未写入: ' + card.id + '（重启后会回到上一张卡）');
      }

      // ------------------------------------------------------------------
      // 2/5 人格
      // ------------------------------------------------------------------
      // 为什么人格排在语音之前、并且与「有没有语音」完全无关：
      // 人格和自带语音是两件独立的事。bug ① 就是人格只写在「无语音卡」分支里，
      // 于是有语音的卡（星野爱）换完外观和声音，说话还是 HK416。
      // 现在无论后面语音成功还是失败，人格都已经按这张卡设好。
      if (card.personaText.length > 0) {
        try {
          deps.applyPersona(card.personaText);
          res.persona = StepState.OK;
          deps.log('[card] 2/5 persona ok ' + card.personaText.length + ' 字');
        } catch (e) {
          // 人格失败不阻断切卡：外观和声音换了仍然能用（只是人设还是旧的），
          // 但必须留痕 —— 否则又是「看起来切了、其实没切」。
          res.persona = StepState.FAILED;
          CardSession.addError(res, deps, '应用人格', e as Error);
        }
      } else {
        // 这张卡没带 persona.txt：**保留当前人格**，不覆盖。
        // ⚠️ 这是有意的现状，不是降级：改成灌 DEFAULT_PROMPT 会把用户在「人格设置」
        //    里手写的内容一起冲掉，而那条路径不属于切卡。已知缺口，见交付说明的风险点。
        res.persona = StepState.SKIPPED;
        deps.log('[card] 2/5 persona skipped：卡里没有人格文件，沿用当前人格');
      }

      // ------------------------------------------------------------------
      // 3/5 语音 + 台词库（同一步提交）
      // ------------------------------------------------------------------
      // 为什么「加载」和「提交」分开：loadVoice 只构建对象、commitVoice 才写宿主字段。
      // 加载失败时宿主状态一字节未动 —— 天然保持旧引擎，不需要「先备份再恢复」。
      // 为什么台词库必须并进这一步：engine/g2p/lines/speakerId 是「一套声音」，
      // 拆成两次写，中间那一拍（用户在切卡途中点了一下角色）就会用新卡的声音念旧卡的台词。
      let vr: VoiceLoadResult | null = null;
      try {
        vr = await deps.loadVoice(card);
      } catch (e) {
        // loadVoice 的实现约定是「用 ok/error 返回失败」；走到这里说明它自己崩了。
        // 既记 errors 也写日志，绝不静默。
        vr = null;
        CardSession.addError(res, deps, '加载语音模型', e as Error);
      }
      if (vr !== null && vr.ok) {
        try {
          deps.commitVoice(vr);
          res.voice = vr.keepCurrent ? StepState.SKIPPED
            : (vr.textOnly ? StepState.DEGRADED : StepState.OK);
          res.lines = vr.lines.length;
          res.modelName = vr.modelName;
          res.detail = vr.detail;
          deps.log('[card] 3/5 voice ' + String(res.voice) + ' model=' + vr.modelName
            + ' lines=' + res.lines + ' spk=' + vr.speakerId);
        } catch (e) {
          // 提交崩了 = 宿主可能只写了一半，只能按失败处理并让上层提示
          res.voice = StepState.FAILED;
          CardSession.addError(res, deps, '应用语音模型', e as Error);
        }
      } else {
        res.voice = StepState.FAILED;
        const why: string = (vr !== null && vr.error.length > 0) ? vr.error : '语音模型加载失败';
        res.errors.push(why);
        deps.log('[card] 3/5 voice FAILED: ' + why);
      }

      if (res.voice === StepState.FAILED) {
        // ⚠️ 语音失败就到此为止：不改外观、不改 currentCardRoot。
        // 继续换外观会造出「显示新卡、用旧声音」—— 正是 bug ⑤ 那种错配，只是这次
        // 是我们自己制造的。旧引擎还在跑，轻点/对话至少还能用；
        // activeId 已经落盘，重启后会自动再试一次（这才是「先持久化」的意义）。
        res.appearance = StepState.SKIPPED;
        res.ok = false;
        deps.log('[card] ABORT：语音失败，保持旧卡的语音 + 外观，外观/root 未动');
        return res;
      }

      // ------------------------------------------------------------------
      // 4/5 外观
      // ------------------------------------------------------------------
      // ★ 语义与真机验证过的行为严格一致：**先无条件挂 pending，只有真正成功才清**。
      //
      // 为什么不是「失败才挂」：boot 阶段 WebviewController 还没绑定 Web 组件，注入失败
      // 不一定表现成 reject（实测踩过：Promise 照常 resolve）——「失败才挂」会漏掉这种情况，
      // 于是 onWebReady 时 pending=null，外观永远停在上一张卡身上
      // （这正是 bug ⑤「显示 416 用星野爱声音」的另一半）。
      //
      // 为什么这次「成功后清」是安全的（旧版在 .then() 里清会误清）：applyLive2dNow 已经
      // 把内部 catch 去掉、失败必须 throw，所以 await 正常返回 == 真的应用成功；
      // 旧版是「内部 catch 吞掉异常 → 失败也 resolve → .then 里的清逻辑误触发」。
      // 清 pending 的位置只有一个：这里 await 成功之后（以及 onWebReady 取走时）。
      CardSession.pendingAppearance = card;
      try {
        await deps.applyLive2d(card);
        res.appearance = StepState.OK;
        CardSession.pendingAppearance = null;
        deps.log('[card] 4/5 appearance ok ' + card.id);
      } catch (e) {
        res.appearance = StepState.DEGRADED;
        res.appearancePending = true;
        // pending 保持挂起，等 onWebReady / onPageEnd 来取（takePendingAppearance 取走即清空）
        CardSession.addError(res, deps, '切换外观（已挂起，等 Web 就绪重试）', e as Error);
      }

      // ------------------------------------------------------------------
      // 5/5 记录当前真正加载的模型路径
      // ------------------------------------------------------------------
      // currentCardRoot 的语义是「现在跑的是哪个模型」，reloadWithBackend（NPU 切换）要用它。
      // 所以只在「语音真的被换掉」时才写：轻卡沿用当前引擎，写任何路径都会让重载
      // 去加载一个此刻根本没被加载的模型。
      if (vr !== null && vr.textOnly) {
        // 文字降级卡：没有可用语音模型 → 清空 currentCardRoot（避免 reloadWithBackend 去加载旧模型）
        res.rootPersisted = false;
        try {
          deps.persistRoot('');
        } catch (e) {
          CardSession.addError(res, deps, '清空 currentCardRoot', e as Error);
        }
        deps.log('[card] 5/5 root 清空（文字降级卡，无可用语音模型）');
      } else if (res.voice === StepState.OK && vr !== null && vr.metaPath.length > 0) {
        res.rootPersisted = true;
        try {
          deps.persistRoot(vr.metaPath);
        } catch (e) {
          res.rootPersisted = false;
          CardSession.addError(res, deps, '记录 currentCardRoot', e as Error);
        }
      } else {
        deps.log('[card] 5/5 root 不变（语音沿用当前引擎，模型没换）');
      }

      res.ok = true;
      deps.log('[card] END ' + card.id + ' voice=' + String(res.voice)
        + ' persona=' + String(res.persona) + ' appearance=' + String(res.appearance)
        + ' root=' + res.rootPersisted);
      return res;
    } finally {
      // 无论成功、失败、被顶掉，都要放闸门 —— 漏掉一次，后面所有切卡都会永久卡住。
      release();
    }
  }
}
