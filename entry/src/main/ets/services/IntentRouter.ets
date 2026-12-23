/**
 * 意图路由：把「用户明显想查什么」从对话里识别出来，直接由代码回答。
 *
 * 为什么需要它：
 *  1.7B 的小模型生成能力有限，但只要不让它"想办法"，只让它"说话"，就很稳。
 *  更重要的是**问时间不需要等 3.7 秒** —— 这类确定性问答应该是 0 延迟。
 *
 * 设计原则：**能力靠代码，人格靠模板**。
 * 命中意图就直接用预置的几种傲娇说法（随机选），不进 LLM。
 */

/** 意图类型 */
export enum Intent {
  TIME = 'time',
  DATE = 'date',
  WEATHER = 'weather',
  // ---- 以下四个是「确定性助手技能」，识别在这里、执行在 AssistantExt ----
  /** 查电量 */
  BATTERY = 'battery',
  /** 打开应用 */
  OPEN_APP = 'open_app',
  /** 设提醒 */
  REMINDER = 'reminder',
  /** 设闹钟 */
  ALARM = 'alarm',
  NONE = 'none',
}

/** 路由结果 */
export interface RouteResult {
  intent: Intent;
  /** 命中意图时的日语台词 */
  ja: string;
  /** 命中意图时的中文翻译 */
  zh: string;
}

const WEEKDAY_JA: string[] = ['日曜日', '月曜日', '火曜日', '水曜日', '木曜日', '金曜日', '土曜日'];
const WEEKDAY_ZH: string[] = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function pad2(n: number): string {
  return n < 10 ? ('0' + n) : ('' + n);
}

/**
 * 数字 → 日语假名。
 *
 * ⚠️ 必须转：端侧 G2P 会**整个丢掉阿拉伯数字**（实测 `0時11分。` -> `.`），
 * 症状是"文字对但话说不全"。所以所有给 TTS 的文本都不能含数字。
 */
export function jaNum(n: number): string {
  const d: string[] = ['ゼロ', 'いち', 'に', 'さん', 'よん', 'ご', 'ろく', 'なな', 'はち', 'きゅう'];
  if (n < 10) {
    return d[n];
  }
  if (n < 20) {
    const o: number = n % 10;
    return 'じゅう' + (o === 0 ? '' : d[o]);
  }
  const t: number = Math.floor(n / 10);
  const o: number = n % 10;
  return d[t] + 'じゅう' + (o === 0 ? '' : d[o]);
}

/** 分钟的特殊读音（いっぷん/ろっぷん/はっぷん 这些不规则） */
export function jaMinute(n: number): string {
  const special: Map<number, string> = new Map<number, string>();
  special.set(1, 'いっぷん');
  special.set(6, 'ろっぷん');
  special.set(8, 'はっぷん');
  special.set(10, 'じゅっぷん');
  const s: string | undefined = special.get(n);
  if (s !== undefined) {
    return s;
  }
  if (n < 10) {
    return jaNum(n) + (n === 3 ? 'ぷん' : 'ふん');
  }
  const t: number = Math.floor(n / 10);
  const o: number = n % 10;
  if (o === 0) {
    return jaNum(t) + 'じゅっぷん';
  }
  // 10-19 的十位读作单独的「じゅう」，不能拼成「いちじゅう」
  if (t === 1) {
    return 'じゅう' + jaMinute(o);
  }
  return jaNum(t) + 'じゅう' + jaMinute(o);
}

/** 小时（4時=よじ、7時=しちじ、9時=くじ） */
export function jaHour(n: number): string {
  if (n === 0) {
    return 'れいじ';
  }
  if (n === 4) {
    return 'よじ';
  }
  if (n === 7) {
    return 'しちじ';
  }
  if (n === 9) {
    return 'くじ';
  }
  return jaNum(n) + 'じ';
}

export class IntentRouter {
  /**
   * 路由。命中就返回现成台词（0 延迟），没命中返回 NONE 交给 LLM。
   *
   * @param text 用户输入
     */
  static route(text: string): RouteResult {
    const t: string = text.trim();
    if (t.length === 0) {
      return { intent: Intent.NONE, ja: '', zh: '' };
    }
    const now: Date = new Date();
    const hh: number = now.getHours();
    const mm: number = now.getMinutes();
    console.info(`[intent] input="${t}" len=${t.length}`);

    // ---- 时间 ----
    // 正则要松：用户会说「现在的时间怎么样」「几点了」「今何時」等各种变体，
    // 一旦漏掉就会落到 LLM —— 而 LLM **并不知道真实时间**，只能瞎编。
    if (/几点|几时|什么时[间候]|时[间刻].*(样|多少|几)|现在.*时[间刻]|当[前刻].*时[间刻]|時[刻間]|何時|なんじ|いまなんじ/.test(t)) {
      const partJa: string = hh < 6 ? '深夜' : (hh < 12 ? '午前' : (hh < 18 ? '午後' : '夜'));
      const partZh: string = hh < 6 ? '凌晨' : (hh < 12 ? '上午' : (hh < 18 ? '下午' : '晚上'));
      // ⚠️ 一律用假名：端侧 G2P 会丢掉阿拉伯数字（实测「0時11分。」-> 只剩「。」），
      // 症状就是"文字对但话说不全"。
      const hhJa: string = jaHour(hh);
      const mmJa: string = jaMinute(mm);
      const variants: string[][] = [
        [`今は${partJa}の${hhJa}${mmJa}よ。`, `现在是${partZh}${hh}点${pad2(mm)}分。`],
        [`今は${hhJa}${mmJa}よ。そんなこと聞いてどうするの？`, `现在是${hh}点${pad2(mm)}分。问这个干嘛？`],
        [`今${hhJa}${mmJa}。時間くらい自分で見なさいよ。`, `现在${hh}点${pad2(mm)}分。时间自己看啊。`],
      ];
      const v: string[] = variants[Math.floor(Math.random() * variants.length) % variants.length];
      console.info('[intent] -> TIME');
      return { intent: Intent.TIME, ja: v[0], zh: v[1] };
    }

    // ---- 日期 / 星期 ----
    if (/几号|什么日期|星期几|周几|今日は何日|何曜日|日期/.test(t)) {
      const wd: number = now.getDay();
      const dateJa: string = `${jaNum(now.getMonth() + 1)}がつ${jaNum(now.getDate())}にち、${WEEKDAY_JA[wd]}`;
      const dateZh: string = `${now.getMonth() + 1}月${now.getDate()}日，${WEEKDAY_ZH[wd]}`;
      const variants: string[][] = [
        [`今日は${dateJa}よ。`, `今天是${dateZh}。`],
        [`${dateJa}。忘れたの？`, `${dateZh}。忘了？`],
      ];
      const v: string[] = variants[Math.floor(Math.random() * variants.length) % variants.length];
      return { intent: Intent.DATE, ja: v[0], zh: v[1] };
    }

    // ---- 天气 ----
    // 同样要松：漏一个词就会落到 LLM，而 LLM 只会编天气。
    if (/天气|天気|气温|氣溫|下雨|下雪|冷不冷|热不热|多少度|何度|雨(吗|が|は)|雪(吗|が|は)/.test(t)) {
      // 本版为纯单机（无 INTERNET、无定位权限），天气能力已整体移除。
      // 必须**明确说看不见**：不能落回「正在查」（假承诺），
      // 也不能交给 LLM（模型只会编一个温度出来）。
      return {
        intent: Intent.WEATHER,
        ja: '外の様子は見えないのよ。窓の外、自分で見てきなさい。',
        zh: '我看不见外面呢。你自己去窗边看一眼吧。',
      };
    }

    // ---- 确定性助手技能（电量 / 打开应用 / 提醒 / 闹钟）----
    // 优先级**故意放在最后**：不能抢 TIME/DATE/WEATHER 的既有说法。
    //
    // 这里只做**分类**。这些能力的执行（读电量、startAbility、publishReminder）都是
    // 异步系统调用，route() 是同步的、没法 await，所以只返回一句「稍等」的占位台词。
    // 调用方（Index.ets）拿到 intent 后应去 await AssistantExt.tryHandle(text, ctx)，
    // 用它的结果替换这句占位。
    const skill: Intent = IntentRouter.classify(t);
    if (skill !== Intent.NONE) {
      return {
        intent: skill,
        ja: 'ちょっとまってね。',
        zh: '稍等。',
      };
    }

    return { intent: Intent.NONE, ja: '', zh: '' };
  }


  /**
   * 确定性助手技能的**分类器**（只识别，不执行）。
   *
   * 为什么单独抽出来：
   *  1. route() 是同步的，执行要 await 系统 API，所以「判断」和「干活」必须分开；
   *  2. AssistantExt.tryHandle() 也调用这个方法 —— 一处判断，两边不会打架。
   *
   * 正则一律往窄了写：**宁可漏判落到 LLM，也不要误判**。
   * 比如「打开」这个词太宽（打开心结、打开话匣子），所以「打开应用」还额外要求
   * 整句是「（帮我）打开 + 名字」的短命令句。
   */
  static classify(text: string): Intent {
    const t: string = text.trim();
    if (t.length === 0) {
      return Intent.NONE;
    }

    // ---- 电量：只认这几个明确说法 ----
    if (/电量|電量|电池|電池|バッテリー|多少电|几格电|还有多少电/.test(t)) {
      return Intent.BATTERY;
    }

    // ---- 打开应用：必须是「（帮我）打开/启动 + 名字」的短命令句 ----
    // 不列应用名的白名单在这里，由 AssistantExt 判断「这个名字我认不认识」；
    // 这样加应用只改一个地方。
    if (/^(帮我|给我|你|麻烦|请)?\s*(打开|开启|启动|起動|开一下)\s*\S{1,10}$/.test(t)) {
      return Intent.OPEN_APP;
    }

    // ---- 闹钟：词最明确，放在提醒前面先抢 ----
    if (/闹钟|闹铃|アラーム|目覚まし|めざまし|叫我起床|叫我起来/.test(t)) {
      return Intent.ALARM;
    }
    // 语音识别经常把「闹钟 / 闹铃」这两个词吃掉：
    //   实测「帮我定一个明天9点的闹铃」→ ASR 只给了「定一个明天九点的」，
    //   没有关键词 → 掉进 LLM 变成闲聊（用户反馈「结果直接回话了」）。
    // 所以补一条：**动词 + 点钟** 也算闹钟。
    // 必须要求出现「N点/N时」——只靠「明天」会把「订明天机票」误判成闹钟。
    if (/[定订設置设置安排设]/.test(t)
        && /[0-9〇零一二三四五六七八九十]+\s*[点时點時]/.test(t)) {
      return Intent.ALARM;
    }

    // 「明天早上八点叫我」这种：单独一个「叫我」太宽（"你叫我什么"），
    // 必须同时出现一个明确时间，才算"叫醒我"
    if (/叫我|起こして|おこして/.test(t) && IntentRouter.hasTimeWord(t)) {
      return Intent.ALARM;
    }

    // ---- 提醒：必须有「提醒/别忘/知らせて」这类明确词 ----
    if (/提醒|别忘了|知らせて|しらせて|リマインド/.test(t)) {
      return Intent.REMINDER;
    }

    return Intent.NONE;
  }

  /** 一句话里有没有明确的时间量词（给 classify 做窄判定用） */
  private static hasTimeWord(t: string): boolean {
    if (/半\s*(小时|小時|時間|时间)/.test(t)) {
      return true;
    }
    return /[0-9〇零一二三四五六七八九十]\s*[点时點時]/.test(t)
      || /[0-9〇零一二三四五六七八九十]\s*(秒钟|秒鐘|秒|分钟|分鐘|分|小时|小時|时间|時間)/.test(t);
  }
}
