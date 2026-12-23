/**
 * 确定性助手能力（不需要 LLM 的那一半「助手」）。
 *
 * ── 为什么要分两层 ──
 *   IntentRouter.route() 是**同步**的：它只回答「这句话是什么意图」，回答完就得返回，
 *   没机会去 await 系统调用。而「读电量 / 拉起应用 / 设提醒」全是异步系统 API。
 *
 *   所以分工是：
 *     · IntentRouter.classify()  —— 同步，只做**分类**（返回 Intent.BATTERY 等）
 *     · AssistantExt.tryHandle() —— 异步，真正**执行**，并给出台词
 *   两边共用 IntentRouter.classify()，判断不会打架。
 *
 * ── 调用方（pages/Index.ets）怎么接 ──
 *     const route: RouteResult = IntentRouter.route(clean, wCached);
 *     if (route.intent === Intent.BATTERY || route.intent === Intent.OPEN_APP ||
 *         route.intent === Intent.REMINDER || route.intent === Intent.ALARM) {
 *       const ext: ExtResult = await AssistantExt.tryHandle(clean, this.ctx);
 *       if (ext.handled) {
 *         this.bubbleBi(ext.zh, ext.ja);
 *         await this.speakText(ext.ja);
 *         this.report(ext.ja);
 *         return;
 *       }
 *       // handled=false：其实不归我管，继续往下走 LLM
 *     }
 *
 * ── 三条硬约束 ──
 *  1. **失败必须说出来**：查不到包 / 没权限 / 系统拦了，都给一句明确台词，绝不装作做到了。
 *  2. **ja 台词不出现阿拉伯数字和英文**：端侧 G2P 会把它们整段丢掉（实测「0時11分。」→「。」），
 *     所以数字一律走 jaNum / jaMinutes 转假名。
 *  3. **只用 SDK 里确认存在的 API**：batteryInfo / bundleManager / startAbility /
 *     reminderAgentManager / notificationManager。没验证过的能力宁可不做。
 */

import { common, bundleManager, Want } from '@kit.AbilityKit';
import { BusinessError, batteryInfo } from '@kit.BasicServicesKit';
import { notificationManager } from '@kit.NotificationKit';
import { reminderAgentManager } from '@kit.BackgroundTasksKit';
import { Intent, IntentRouter, jaHour, jaNum } from './IntentRouter';
import { DiagLog } from './DiagLog';
import { rawRingUri } from './RawRing';

/** 能力调用结果 */
export interface ExtResult {
  /** true = 这句话我处理了（调用方不要再进 LLM）；false = 不归我管，交给 LLM */
  handled: boolean;
  /** 日语台词：只有假名和汉字，没有阿拉伯数字、没有英文（G2P 会吞） */
  ja: string;
  /** 中文：给人看/字幕，可以出现数字和英文 */
  zh: string;
}

/** 应用名 -> 候选包名（包名按「先试第一个」的顺序） */
interface AppTarget {
  /** 触发词，命中任意一个就算这个应用 */
  words: string[];
  /** 候选 bundleName。第一个最可能，后面的用于兜底 */
  bundles: string[];
  /** 说日语时用的名字（片假名/假名，不能有英文） */
  labelJa: string;
  /** 说中文时用的名字 */
  labelZh: string;
}

/** 绝对时间（日历型提醒用） */
interface ClockSpec {
  year: number;
  /** 1-12 */
  month: number;
  day: number;
  hour: number;
  minute: number;
}

/* ════════════════════════════ 小工具 ════════════════════════════ */

function pad2(n: number): string {
  return n < 10 ? ('0' + n) : ('' + n);
}

/** 0-100 的日语读法（jaNum 只覆盖到 99，100 要单独给「ひゃく」） */
function ja0to99(n: number): string {
  if (n <= 0) {
    return 'ゼロ';
  }
  if (n >= 100) {
    return 'ひゃく';
  }
  return jaNum(n);
}

/**
 * 分钟的日语读法（いっぷん / ろっぷん / じゅうごふん …）。
 *
 * 单独一份实现（IntentRouter 也有一个 jaMinute）。两者输出一致 ——
 * 曾有一条注释说「IntentRouter 那份在 11~19 分会拼成 いちじゅうごふん」，
 * 2026-12-11 复核确认那是错的（那边有 `if (t === 1) return 'じゅう' + jaMinute(o)`），
 * 已删除该误导说法，避免有人去"修"一个没坏的东西。
 */
function jaMinutes(n: number): string {
  if (n <= 0) {
    return 'ゼロふん';
  }
  if (n >= 60) {
    const h: number = Math.floor(n / 60);
    const r: number = n % 60;
    return jaNum(h) + 'じかん' + (r === 0 ? '' : jaMinutes(r));
  }
  const ones: string[] = ['', 'いっぷん', 'にふん', 'さんぷん', 'よんぷん', 'ごふん',
    'ろっぷん', 'ななふん', 'はっぷん', 'きゅうふん', 'じゅっぷん'];
  if (n <= 10) {
    return ones[n];
  }
  const t: number = Math.floor(n / 10);
  const o: number = n % 10;
  const tensJa: string = t === 1 ? 'じゅう' : jaNum(t) + 'じゅう';
  return o === 0 ? (tensJa + 'ぷん') : (tensJa + ones[o]);
}

/** 「N秒後 / N分後 / N時間後」的日语（后面还要接「に」） */
function jaLater(seconds: number): string {
  if (seconds < 60) {
    return ja0to99(Math.max(1, Math.round(seconds))) + 'びょうご';
  }
  const minutes: number = Math.round(seconds / 60);
  if (minutes < 60) {
    return jaMinutes(minutes) + 'ご';
  }
  const h: number = Math.floor(minutes / 60);
  const r: number = minutes % 60;
  const head: string = jaNum(h) + 'じかん';
  return r === 0 ? (head + 'ご') : (head + jaMinutes(r) + 'ご');
}

/** 中文数字（含阿拉伯）-> 数字；认不出来返回 -1 */
function cnDigitValue(ch: string): number {
  if (ch === '〇') {
    return 0;
  }
  if (ch === '零') {
    return 0;
  }
  if (ch === '一') {
    return 1;
  }
  if (ch === '二') {
    return 2;
  }
  if (ch === '两') {
    return 2;
  }
  if (ch === '三') {
    return 3;
  }
  if (ch === '四') {
    return 4;
  }
  if (ch === '五') {
    return 5;
  }
  if (ch === '六') {
    return 6;
  }
  if (ch === '七') {
    return 7;
  }
  if (ch === '八') {
    return 8;
  }
  if (ch === '九') {
    return 9;
  }
  return -1;
}

function toNumber(s: string): number {
  const t: string = s.trim();
  if (t.length === 0) {
    return -1;
  }
  if (/^[0-9]+$/.test(t)) {
    return Number(t);
  }
  // 支持「十 / 十五 / 二十五 / 一百二十」这种
  let total: number = 0;
  let pending: number = -1;
  for (let i = 0; i < t.length; i++) {
    const ch: string = t.charAt(i);
    if (ch === '十') {
      total += (pending < 0 ? 1 : pending) * 10;
      pending = -1;
      continue;
    }
    if (ch === '百') {
      total += (pending < 0 ? 1 : pending) * 100;
      pending = -1;
      continue;
    }
    const d: number = cnDigitValue(ch);
    if (d < 0) {
      return -1;
    }
    pending = d;
  }
  if (pending >= 0) {
    total += pending;
  }
  return total;
}

function ok(ja: string, zh: string): ExtResult {
  return { handled: true, ja: ja, zh: zh };
}

function pass(): ExtResult {
  return { handled: false, ja: '', zh: '' };
}

/* ════════════════════════════ 主体 ════════════════════════════ */

export class AssistantExt {
  /** 最后一次诊断信息（出问题时可从 Index 的 diag 日志里捞出来） */
  static lastTrace: string = '';

  /**
   * 应用清单。
   *
   * ⚠️ 包名是「按已知命名规则写的候选」，**没有在真机上逐个验证**。
   * 所以这里的实现是：先查主 Ability（bundleManager），查不到再用 EntryAbility 兜底；
   * 全都失败就老实说「没打开」，绝不假装成功。
   * 想加应用就往这里加：words 是触发词，bundles 是候选包名。
   */
  private static readonly APPS: AppTarget[] = [
    { words: ['微信'], bundles: ['com.tencent.wechat', 'com.tencent.mm'], labelJa: 'ウィーチャット', labelZh: '微信' },
    { words: ['相机', 'カメラ', '摄像头'], bundles: ['com.huawei.hmos.camera'], labelJa: 'カメラ', labelZh: '相机' },
    { words: ['相册', '图库', '照片', 'フォト'], bundles: ['com.huawei.hmos.photos'], labelJa: 'フォト', labelZh: '图库' },
    { words: ['设置', '設定'], bundles: ['com.huawei.hmos.settings'], labelJa: 'せってい', labelZh: '设置' },
    { words: ['时钟', '時計'], bundles: ['com.huawei.hmos.clock'], labelJa: 'とけい', labelZh: '时钟' },
    { words: ['日历', 'カレンダー'], bundles: ['com.huawei.hmos.calendar'], labelJa: 'カレンダー', labelZh: '日历' },
    { words: ['计算器', '電卓'], bundles: ['com.huawei.hmos.calculator'], labelJa: 'でんたく', labelZh: '计算器' },
    { words: ['浏览器', 'ブラウザ'], bundles: ['com.huawei.hmos.browser'], labelJa: 'ブラウザ', labelZh: '浏览器' },
    { words: ['音乐', '音楽'], bundles: ['com.huawei.hmos.music'], labelJa: 'おんがく', labelZh: '音乐' },
    { words: ['备忘录', 'メモ'], bundles: ['com.huawei.hmos.notepad'], labelJa: 'メモ', labelZh: '备忘录' },
  ];

  /** 前台时提醒触发的回调（Index 可注册，让她顺便「说」出来）；不注册也能出通知 */
  private static localFireHandler: ((ja: string) => void) | null = null;

  /** 本地通知 id 递增值（本地兜底提醒用） */
  private static localSeq: number = 900;

  /** 最多接受多久之后的提醒（秒）：再长就用日历型，不用内存定时器 */
  private static readonly MAX_TIMER_SEC: number = 7 * 24 * 3600;

  static setLocalFireHandler(fn: ((ja: string) => void) | null): void {
    AssistantExt.localFireHandler = fn;
  }

  /** 日志路径（由 Index 在 boot 时注入）。
   * console.info 进 hilog，而我们取不到 hilog；想知道闹钟执行到哪一步，只能写文件。 */
  private static logPath: string = '';

  static setLogPath(p: string): void {
    AssistantExt.logPath = p;
  }

  private static trace(msg: string): void {
    AssistantExt.lastTrace = msg;
    console.info('[ext] ' + msg);
    if (AssistantExt.logPath.length === 0) {
      return;
    }
    // 2026-12-14：改为异步入队（DiagLog），不再在 UI 线程同步写 diag.log。
    const slash: number = AssistantExt.logPath.lastIndexOf('/');
    const dir: string = slash > 0 ? AssistantExt.logPath.substring(0, slash) : '';
    DiagLog.write(dir, '[ext] ' + msg);
  }

  /**
   * 尝试处理一句话。
   *
   * @param text 用户输入（已 normalize）
   * @param ctx  UIAbilityContext（启动应用、申请通知权限都要）
   * @returns handled=false 表示不归我管，调用方继续走 LLM
   */
  static async tryHandle(text: string, ctx: common.UIAbilityContext): Promise<ExtResult> {
    const t: string = text.trim();
    if (t.length === 0) {
      return pass();
    }
    const kind: Intent = IntentRouter.classify(t);
    AssistantExt.trace('tryHandle kind=' + kind + ' text=' + t);
    if (kind === Intent.BATTERY) {
      return AssistantExt.handleBattery();
    }
    if (kind === Intent.OPEN_APP) {
      return await AssistantExt.handleOpenApp(t, ctx);
    }
    if (kind === Intent.ALARM) {
      return await AssistantExt.handleReminder(t, ctx, true);
    }
    if (kind === Intent.REMINDER) {
      return await AssistantExt.handleReminder(t, ctx, false);
    }
    return pass();
  }

  /* ─────────────────────────── 电量 ─────────────────────────── */

  private static handleBattery(): ExtResult {
    try {
      const soc: number = Math.round(batteryInfo.batterySOC);
      const st: batteryInfo.BatteryChargeState = batteryInfo.chargingStatus;
      const charging: boolean = st === batteryInfo.BatteryChargeState.ENABLE
        || st === batteryInfo.BatteryChargeState.FULL;
      let ja: string = `バッテリーは${ja0to99(soc)}パーセントよ。`;
      let zh: string = `电量 ${soc}%。`;
      if (charging) {
        ja += 'いま、じゅうでんちゅうね。';
        zh += '正在充电。';
      }
      if (soc <= 20 && !charging) {
        ja += 'そろそろ、じゅうでんしたほうがいいわよ。';
        zh += '该充电了。';
      }
      AssistantExt.trace('battery soc=' + soc + ' charging=' + charging);
      return ok(ja, zh);
    } catch (e) {
      const err = e as BusinessError;
      AssistantExt.trace('battery fail code=' + err.code + ' msg=' + err.message);
      return ok('バッテリーのようす、わからなかったわ。', '没能读到电量（系统没给数据）。');
    }
  }

  /* ───────────────────────── 打开应用 ───────────────────────── */

  private static matchApp(text: string): AppTarget | null {
    for (let i = 0; i < AssistantExt.APPS.length; i++) {
      const item: AppTarget = AssistantExt.APPS[i];
      for (let k = 0; k < item.words.length; k++) {
        if (text.indexOf(item.words[k]) >= 0) {
          return item;
        }
      }
    }
    return null;
  }

  private static async handleOpenApp(text: string, ctx: common.UIAbilityContext): Promise<ExtResult> {
    const target: AppTarget | null = AssistantExt.matchApp(text);
    if (target === null) {
      // 认不出是哪个应用：**不猜**，也不让 LLM 替我们假装打开过
      return ok('そのアプリは、まだおぼえてないわ。', '这个应用我还不认识（不在我的应用清单里）。');
    }
    let lastCode: number = 0;
    for (let i = 0; i < target.bundles.length; i++) {
      const bundle: string = target.bundles[i];
      const names: string[] = await AssistantExt.abilityCandidates(bundle);
      for (let k = 0; k < names.length; k++) {
        try {
          const want: Want = { bundleName: bundle, abilityName: names[k] };
          await ctx.startAbility(want);
          AssistantExt.trace('open ok ' + bundle + '/' + names[k]);
          return ok(`ほら、${target.labelJa}をあけてあげたわよ。`, `帮你打开${target.labelZh}了。`);
        } catch (e) {
          const err = e as BusinessError;
          lastCode = err.code;
          AssistantExt.trace('open fail ' + bundle + '/' + names[k] + ' code=' + err.code);
          // 16000001 Ability 不存在 / 16000019 没匹配到 / 16000002 类型不对
          // —— 这三种说明「这个名字不对」，换下一个候选还有救
          if (err.code === 16000001 || err.code === 16000019 || err.code === 16000002) {
            continue;
          }
          break;   // 权限、管控、内部错误：换包名也没用，别死磕
        }
      }
    }
    return ok(AssistantExt.openFailJa(lastCode),
      `没能打开${target.labelZh}（系统返回 ${lastCode === 0 ? '未知' : lastCode}）。`);
  }

  /**
   * 拿「启动这个应用该用哪个 Ability」。
   *
   * 先问系统要 bundleInfo.hapModulesInfo[].mainElementName（需要 module.json5 里声明
   * `ohos.permission.GET_BUNDLE_INFO`；没声明会抛 201，这里安静降级）。
   * 拿不到就用 EntryAbility 兜底 —— 华为系应用主 Ability 大多叫这个。
   */
  private static async abilityCandidates(bundle: string): Promise<string[]> {
    const out: string[] = [];
    try {
      const flags: number = bundleManager.BundleFlag.GET_BUNDLE_INFO_WITH_HAP_MODULE
        | bundleManager.BundleFlag.GET_BUNDLE_INFO_WITH_ABILITY;
      const info = await bundleManager.getBundleInfo(bundle, flags);
      const mods = info.hapModulesInfo;
      for (let i = 0; i < mods.length; i++) {
        if (mods[i].type === bundleManager.ModuleType.ENTRY) {
          const main: string = mods[i].mainElementName;
          if (main.length > 0) {
            out.push(main);
          }
          break;
        }
      }
    } catch (e) {
      const err = e as BusinessError;
      // 201 = 没有 GET_BUNDLE_INFO 权限；17700001 = 这个包没装
      AssistantExt.trace('getBundleInfo fail ' + bundle + ' code=' + err.code);
    }
    out.push('EntryAbility');
    return out;
  }

  private static openFailJa(code: number): string {
    if (code === 201) {
      return 'けんげんがなくて、あけられなかったわ。';
    }
    if (code === 16000004) {
      return 'そのアプリは、そとからあけられないみたい。';
    }
    if (code === 16000018 || code === 16000019) {
      return 'システムにとめられちゃったわ。';
    }
    return 'ごめん、あけられなかったわ。';
  }

  /* ──────────────────── 提醒 / 闹钟 ──────────────────── */

  private static async handleReminder(text: string, ctx: common.UIAbilityContext,
    isAlarm: boolean): Promise<ExtResult> {
    const content: string = AssistantExt.extractContent(text);
    const relRaw: number = AssistantExt.parseRelativeSeconds(text);
    if (relRaw < 0) {
      // 超过一周的相对时间：代理提醒和内存定时器都不适合，老实说做不到
      return ok('いちしゅうかんより、さきのことは、まだおぼえられないわ。',
        '超过一周的提醒我记不住，说个近一点的时间吧。');
    }
    const relSec: number = relRaw;
    const spec: ClockSpec | null = relSec > 0 ? null : AssistantExt.parseClock(text);

    if (relSec <= 0 && spec === null) {
      // 听懂了是提醒，但没说时间 —— 老实问一句，别瞎猜
      if (isAlarm) {
        return ok('なんじのアラームにするの？', '你想定几点的闹钟？');
      }
      return ok('いつしらせるの？じかんをおしえて。', '什么时候提醒你？说个时间吧。');
    }

    const notifyReady: boolean = await AssistantExt.ensureNotification(ctx);

    // 铃声：本版（上架版，2026-12-17 恢复 1.0 做法）不内置角色，rawfile 里已没有 ring_custom.wav。
    // 与 ReminderEdit 同一策略：文件真实存在才用角色语音，否则 undefined = 系统默认提示音。
    const ringUri: string | undefined = rawRingUri(ctx.resourceManager, 'ring_custom.wav');

    // 首选：代理提醒（App 被冻结/退出后由系统接管，能真正响）
    if (notifyReady) {
      try {
        await reminderAgentManager.publishReminder(
          AssistantExt.buildAgentRequest(relSec, spec, isAlarm, content, ringUri));
        AssistantExt.trace('agent reminder ok rel=' + relSec + ' spec=' + (spec === null ? 'none' : 'clock'));
        return AssistantExt.reminderDone(relSec, spec, content, isAlarm, false);
      } catch (e) {
        const err = e as BusinessError;
        // 201 = 没 ohos.permission.PUBLISH_AGENT_REMINDER；1700001 = 通知没开；1700002 = 条数超限
        AssistantExt.trace('publishReminder fail code=' + err.code + ' msg=' + err.message);

        // 1700002（提醒条数超限）很常见：反复测试会攒很多残留条目，
        // 而系统有上限。先取消全部旧提醒再重试一次——这比直接退到内存定时器强得多
        //（内存定时器关掉 App 就不响了，用户在系统闹钟里找不到任何东西）。
        if (err.code === 1700002) {
          try {
            await reminderAgentManager.cancelAllReminders();
            AssistantExt.trace('cancelAllReminders ok, retrying publish');
            await reminderAgentManager.publishReminder(
              AssistantExt.buildAgentRequest(relSec, spec, isAlarm, content, ringUri));
            AssistantExt.trace('agent reminder ok after cleanup rel=' + relSec);
            return AssistantExt.reminderDone(relSec, spec, content, isAlarm, false);
          } catch (e2) {
            const err2 = e2 as BusinessError;
            AssistantExt.trace('retry after cleanup failed code=' + err2.code + ' msg=' + err2.message);
          }
        }
      }
    }

    // 兜底：内存定时器 + 本地通知（只在 App 进程活着时有效）
    if (!AssistantExt.scheduleLocalFire(relSec, spec, isAlarm, content)) {
      return ok('ごめん、いまは、うまくせっていできないわ。', '抱歉，这次没能设置成功。');
    }
    if (!notifyReady) {
      // 通知没开：只有在调用方注册了前台回调时，她才能在到点时"说"出来
      if (AssistantExt.localFireHandler === null) {
        return ok('つうちがきえてるから、いまは、しらせられないわ。',
          '通知被关掉了，提醒发不出来（去系统设置里把通知打开吧）。');
      }
      return ok('つうちがきえてるから、アプリをひらいているあいだだけね。',
        '通知被关掉了，所以只在 App 打开时有效。');
    }
    return AssistantExt.reminderDone(relSec, spec, content, isAlarm, true);
  }

  private static reminderDone(relSec: number, spec: ClockSpec | null, content: string,
    isAlarm: boolean, localOnly: boolean): ExtResult {
    // 诚实说明：localOnly（退到内存定时器）时，**关掉 App 就不会响**。
    // 之前只说「アプリをひらいているあいだだけど」太轻描淡写，用户会以为真设上了。
    //
    // 2026-12-11 更正：这里原来写「根因是 PUBLISH_AGENT_REMINDER 要在 Profile 的
    // acls 里声明、调试 Profile 没有 → 1700002」——**那是错的**。
    // 实测结论：代理提醒是「开放能力 + Profile 的 app-services-capabilities」，
    // 与 acls 无关；重新签发带该能力的 Profile 后 `publishReminder` 已完全正常
    //（详见 KNOWLEDGE.md §13.5）。localOnly 只在系统侧真的不可用时才会命中。
    const prefix: string = localOnly
      ? 'このアプリをとじると、ねえ、とまってしまうわ。'
      : '';
    let baseJa: string = '';
    let whenZh: string = '';
    if (spec === null) {
      baseJa = jaLater(relSec);
      whenZh = AssistantExt.zhLater(relSec);
    } else {
      baseJa = AssistantExt.jaDayWord(spec) + 'の' + AssistantExt.jaClock(spec);
      whenZh = `${spec.month}月${spec.day}日 ${pad2(spec.hour)}:${pad2(spec.minute)}`;
    }
    const ja: string = isAlarm
      ? `${prefix}${baseJa}に、めざましをかけるわね。`
      : `${prefix}${baseJa}に、しらせるわね。`;
    const whatZh: string = content.length > 0 ? `，提醒：${content}` : '';
    let zh: string = isAlarm ? `闹钟已设：${whenZh}` : `提醒已设：${whenZh}${whatZh}`;
    if (localOnly) {
      // 必须说清楚：这不是系统闹钟，关掉 App 就没了
      zh += '（注意：这是 App 内部定时器，关掉 App 就不会响了）';
    }
    return ok(ja, zh);
  }

  private static zhLater(sec: number): string {
    if (sec < 60) {
      return `${sec} 秒后`;
    }
    const m: number = Math.round(sec / 60);
    if (m < 60) {
      return `${m} 分钟后`;
    }
    const h: number = Math.floor(m / 60);
    const r: number = m % 60;
    return r === 0 ? `${h} 小时后` : `${h} 小时 ${r} 分钟后`;
  }

  private static jaClock(spec: ClockSpec): string {
    const h: string = jaHour(spec.hour);
    if (spec.minute === 0) {
      return h;
    }
    // 三十分说「はん」比「さんじゅうぷん」自然
    if (spec.minute === 30) {
      return h + 'はん';
    }
    return h + jaMinutes(spec.minute);
  }

  private static jaDayWord(spec: ClockSpec): string {
    const now: Date = new Date();
    const today: number = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const that: number = new Date(spec.year, spec.month - 1, spec.day).getTime();
    const days: number = Math.round((that - today) / 86400000);
    if (days === 0) {
      return 'きょう';
    }
    if (days === 1) {
      return 'あした';
    }
    if (days === 2) {
      return 'あさって';
    }
    return jaNum(spec.month) + 'がつ' + jaNum(spec.day) + 'にち';
  }

  /**
   * 「10分钟后提醒我喝水」里的「10分钟后」-> 秒。
   * 返回 0 = 没找到时间；返回 -1 = 找到了但超过一周（做不到，调用方要明说）。
   */
  private static parseRelativeSeconds(text: string): number {
    if (/半\s*(小时|小時|時間|时间)/.test(text)) {
      return 1800;
    }
    const re: RegExp = /([0-9]+|[〇零一二三四五六七八九十百两]+)\s*(秒钟|秒鐘|秒|分钟|分鐘|分|时间|時間|小时|小時|天|日)/;
    const m = re.exec(text);
    if (m === null) {
      return 0;
    }
    // 必须带「后/後/以内/ご」，否则「八点十分」会被误当成「十分」
    const after: string = text.substring(m.index + m[0].length);
    if (!/^\s*(后|後|之后|之後|以后|以後|以内|ご)/.test(after)) {
      return 0;
    }
    const n: number = toNumber(m[1]);
    if (n <= 0) {
      return 0;
    }
    const unit: string = m[2];
    let sec: number = n * 60;
    if (unit === '秒钟' || unit === '秒鐘' || unit === '秒') {
      sec = n;
    } else if (unit === '时间' || unit === '時間' || unit === '小时' || unit === '小時') {
      sec = n * 3600;
    } else if (unit === '天' || unit === '日') {
      sec = n * 86400;
    }
    if (sec > AssistantExt.MAX_TIMER_SEC) {
      return -1;
    }
    return sec;
  }

  /** 「明天早上8点(半/15分)」-> 绝对时间；没有则 null */
  private static parseClock(text: string): ClockSpec | null {
    const re: RegExp = /([0-9]{1,2}|[〇零一二三四五六七八九十]{1,3})\s*[点时點時]/;
    const m = re.exec(text);
    if (m === null) {
      return null;
    }
    let hour: number = toNumber(m[1]);
    if (hour < 0 || hour > 24) {
      return null;
    }
    if (hour === 24) {
      hour = 0;
    }
    let minute: number = 0;
    const rest: string = text.substring(m.index + m[0].length);
    if (/^\s*半/.test(rest)) {
      minute = 30;
    } else {
      const mm = /^\s*([0-9]{1,2}|[〇零一二三四五六七八九十]{1,3})\s*分/.exec(rest);
      if (mm !== null) {
        const v: number = toNumber(mm[1]);
        if (v >= 0 && v <= 59) {
          minute = v;
        }
      }
    }

    // 上午/下午
    if (/下午|午後|午后|晩|晚上|夜|夕方|ゆうがた/.test(text)) {
      if (hour < 12) {
        hour += 12;
      }
    } else if (/中午|正午/.test(text)) {
      if (hour < 12) {
        hour += 12;
      }
    } else if (/早上|上午|凌晨|朝|午前/.test(text)) {
      if (hour === 12) {
        hour = 0;
      }
    }

    // 哪天
    let dayOffset: number = 0;
    if (/后天|後天|明後日|あさって/.test(text)) {
      dayOffset = 2;
    } else if (/明天|明日|あした|あす/.test(text)) {
      dayOffset = 1;
    }

    const now: Date = new Date();
    const at: Date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset,
      hour, minute, 0, 0);
    // 这个点已经过了（或马上就要过）-> 顺延到明天。
    // 台词里的「きょう/あした」是按最终时间算的，所以不会说错。
    if (at.getTime() <= now.getTime() + 5000) {
      at.setDate(at.getDate() + 1);
    }
    return {
      year: at.getFullYear(),
      month: at.getMonth() + 1,
      day: at.getDate(),
      hour: at.getHours(),
      minute: at.getMinutes(),
    };
  }

  /** 从「提醒我喝水」里抠出「喝水」；抠不到返回空串 */
  private static extractContent(text: string): string {
    const keys: string[] = ['提醒我一下', '提醒一下', '提醒我', '提醒下我', '提醒',
      '别忘了', '叫我', '知らせて', 'しらせて', '起こして', 'おこして', 'リマインド'];
    let end: number = -1;
    for (let i = 0; i < keys.length; i++) {
      const p: number = text.lastIndexOf(keys[i]);
      if (p >= 0) {
        const cand: number = p + keys[i].length;
        if (cand > end) {
          end = cand;
        }
      }
    }
    if (end < 0) {
      return '';
    }
    let out: string = text.substring(end).trim();
    const trimChars: string = '，,。、.！!？?～~ 　';
    while (out.length > 0 && trimChars.indexOf(out.charAt(0)) >= 0) {
      out = out.substring(1);
    }
    while (out.length > 0 && trimChars.indexOf(out.charAt(out.length - 1)) >= 0) {
      out = out.substring(0, out.length - 1);
    }
    // 「提醒我今天下午三点开会」：把开头的日期/时间词剥掉，别把「今天下午三点」当成要做的事
    const lead: RegExp =
      /^(?:\s|今天|明天|后天|今日|明日|明後日|早上|上午|中午|下午|晚上|凌晨|夕方|午後|午前|夜|朝|点半|半|[〇零一二三四五六七八九十0-9]+\s*[点时點時]|[〇零一二三四五六七八九十0-9]+\s*分)/;
    for (let guard = 0; guard < 8; guard++) {
      const lm = lead.exec(out);
      if (lm === null || lm[0].length === 0) {
        break;
      }
      out = out.substring(lm[0].length);
    }
    if (out.length > 60) {
      out = out.substring(0, 60);
    }
    return out;
  }

  /* ──────────────────── 系统调用封装 ──────────────────── */

  private static async ensureNotification(ctx: common.UIAbilityContext): Promise<boolean> {
    try {
      const on: boolean = await notificationManager.isNotificationEnabled();
      if (on) {
        return true;
      }
      await notificationManager.requestEnableNotification(ctx);
      return await notificationManager.isNotificationEnabled();
    } catch (e) {
      const err = e as BusinessError;
      AssistantExt.trace('notification check fail code=' + err.code);
      return false;
    }
  }

  private static buildAgentRequest(relSec: number, spec: ClockSpec | null, isAlarm: boolean,
    content: string, ringUri: string | undefined): reminderAgentManager.ReminderRequest {
    const title: string = isAlarm ? 'アラーム' : 'リマインド';
    const text: string = content.length > 0 ? content : 'じかんよ';
    if (relSec > 0) {
      const timer: reminderAgentManager.ReminderRequestTimer = {
        reminderType: reminderAgentManager.ReminderType.REMINDER_TYPE_TIMER,
        triggerTimeInSeconds: relSec,
        title: title,
        content: text,
        // 2001 起：槽位用的是 1001/1002/1003，撞号会让通知互相覆盖
        notificationId: 2001,
        slotType: notificationManager.SlotType.SOCIAL_COMMUNICATION,
        // 响铃：不设 ringDuration/ringChannel 就只有「系统提示音 1 秒」，听感完全不像闹钟。
        // 铃声：rawfile 里的角色语音若存在就用（customRingUri 只支持 rawfile，见 KNOWLEDGE.md §13.5），
        // 本版已删该 wav（原角色语音）→ ringUri 为 undefined → 系统默认提示音（官方行为）。
        ringDuration: 3,
        ringChannel: reminderAgentManager.RingChannel.RING_CHANNEL_ALARM,
        customRingUri: ringUri,
      };
      return timer;
    }
    if (spec === null) {
      // 理论上到不了这里（relSec<=0 时调用方保证 spec 非空），留个诚实兜底
      const bad: reminderAgentManager.ReminderRequestTimer = {
        reminderType: reminderAgentManager.ReminderType.REMINDER_TYPE_TIMER,
        triggerTimeInSeconds: 60,
        title: title,
        content: text,
        notificationId: 2003,
        slotType: notificationManager.SlotType.SOCIAL_COMMUNICATION,
        ringDuration: 3,
        ringChannel: reminderAgentManager.RingChannel.RING_CHANNEL_ALARM,
        customRingUri: ringUri,
      };
      return bad;
    }
    const clock: ClockSpec = spec;
    const cal: reminderAgentManager.ReminderRequestCalendar = {
      reminderType: reminderAgentManager.ReminderType.REMINDER_TYPE_CALENDAR,
      dateTime: {
        year: clock.year,
        month: clock.month,
        day: clock.day,
        hour: clock.hour,
        minute: clock.minute,
      },
      title: title,
      content: text,
      notificationId: 2002,
      slotType: notificationManager.SlotType.SOCIAL_COMMUNICATION,
        ringDuration: 3,
        ringChannel: reminderAgentManager.RingChannel.RING_CHANNEL_ALARM,
        customRingUri: ringUri,
    };
    return cal;
  }

  /** 内存定时器兜底。返回 false 表示这次定时器都挂不上（时间太近/太远） */
  private static scheduleLocalFire(relSec: number, spec: ClockSpec | null,
    isAlarm: boolean, content: string): boolean {
    let delayMs: number = 0;
    if (relSec > 0) {
      delayMs = relSec * 1000;
    } else if (spec !== null) {
      const at: Date = new Date(spec.year, spec.month - 1, spec.day, spec.hour, spec.minute, 0, 0);
      delayMs = at.getTime() - Date.now();
    } else {
      return false;
    }
    if (delayMs < 1000) {
      return false;
    }
    // setTimeout 的延迟是 32 位有符号毫秒，超过约 24.8 天会溢出成负数
    if (delayMs > 2147480000) {
      return false;
    }
    const alarmTag: boolean = isAlarm;
    const text: string = content;
    setTimeout(() => {
      AssistantExt.fireLocal(alarmTag, text);
    }, delayMs);
    AssistantExt.trace('local timer set delayMs=' + Math.round(delayMs));
    return true;
  }

  private static async fireLocal(isAlarm: boolean, content: string): Promise<void> {
    const text: string = content.length > 0 ? content : 'じかんよ';
    try {
      const req: notificationManager.NotificationRequest = {
        id: AssistantExt.localSeq,
        content: {
          notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
          normal: {
            title: isAlarm ? 'アラーム' : 'リマインド',
            text: text,
          },
        },
      };
      AssistantExt.localSeq = AssistantExt.localSeq + 1;
      await notificationManager.publish(req);
      AssistantExt.trace('local fire published');
    } catch (e) {
      const err = e as BusinessError;
      AssistantExt.trace('local fire fail code=' + err.code);
    }
    const handler: ((ja: string) => void) | null = AssistantExt.localFireHandler;
    if (handler !== null) {
      try {
        handler(text);
      } catch (e) {
        // 回调出错不影响主流程
      }
    }
  }
}
