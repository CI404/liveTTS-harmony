/**
 * 自然语言提醒 / 闹钟 / 日程（AI 助手升级第二批）—— 纯函数解析 + 系统代理提醒执行。
 *
 * 一句话 → parseReminderText() / NLReminder.parse()：
 *   「明早7点叫我」「每天8点提醒我吃药」「30分钟后提醒我」「下周二下午3点开会」
 *   「明日の朝7時に起こして」「30分後に知らせて」「毎日8時に薬を飲むようリマインドして」
 *   → { action: 'reminder'|'alarm'|'cancel'|'none', at, repeat, title, confirmText, ... }
 *
 * 设计（详见 docs/ASSISTANT_PROACTIVE.md）：
 *   - 解析是**纯函数**（nowMs 显式传入，不读系统/不写文件），Node 闸门
 *     `_tools/verify-assistant-proactive.mjs` 用 `stripTypeScriptTypes + vm` 直接跑本文件的
 *     NL_PURE 区间（不是镜像），断言 ≥20 例中/日时间短语、过去时间→none、取消、歧义→none。
 *   - 执行（NLReminder.handle）复用现有**系统代理提醒**（reminderAgentManager，和
 *     pages/ReminderEdit.ets / AssistantExt 同一套 API 与铃声约定）：相对时间用 Timer 型、
 *     每日/每周/工作日/周末用 Alarm 型（daysOfWeek 1=周一…7=周日）、一次性与每月用 Calendar 型。
 *   - 无可靠时间解析时返回 action='none' 并给 confirmText 追问（不猜、不顺延「今天」已过的时间）。
 *   - 与 IntentRouter 的整合点：Index.chat 在 `IntentRouter.route(clean)` 之前调用
 *     `NLReminder.shouldIntercept(clean)`，命中就 `await NLReminder.handle(clean, this.ctx)`
 *     并显示/朗读 confirmText/confirmJa；「下周二下午3点开会」没有「提醒」关键词，
 *     只有 NLReminder 的「时间 + 事项」规则能识别（IntentRouter.classify 保持不动，继续兜底）。
 *   - 取消只针对本服务创建并记在 files/nl_reminders.json 的记录；不调用 cancelAllReminders，
 *     不碰 ReminderEdit 三个固定槽位（通知 id 1001~1003）。
 *   - 通知 id：Timer=2101 / 重复 Alarm=2102 / Calendar=2103（避开已有 900+、1001~1003、2001~2003）。
 *   - 日志只记 action/schedule/repeat/id/错误码，不记用户事项原文。
 */
import { common } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { fileIo } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { reminderAgentManager } from '@kit.BackgroundTasksKit';
import { notificationManager } from '@kit.NotificationKit';
import { DiagLog } from './DiagLog';


// ===== NL_PURE_BEGIN =====
// 以下是 NLReminder 的**纯函数**部分（不 import、不碰系统 API、不读时钟以外的状态），
// 便于在 Node 里用 `stripTypeScriptTypes + vm` 直接跑真实源码做单测。

export const ACT_REMINDER: string = 'reminder';
export const ACT_ALARM: string = 'alarm';
export const ACT_CANCEL: string = 'cancel';
export const ACT_NONE: string = 'none';

export const REPEAT_NONE: string = 'none';
export const REPEAT_DAILY: string = 'daily';
export const REPEAT_WEEKLY: string = 'weekly';
export const REPEAT_WEEKDAYS: string = 'weekdays';
export const REPEAT_WEEKENDS: string = 'weekends';
export const REPEAT_MONTHLY: string = 'monthly';

/** 相对时间最长支持 7 天（更远请说具体日期） */
export const NL_MAX_RELATIVE_SEC: number = 7 * 86400;

/**
 * 解析结果（parseReminderText / NLReminder.parse 的返回值）。
 * 必需字段按需求：action / at / repeat / title / confirmText；其余是给执行器与测试的补充。
 */
export interface ReminderParseResult {
  /** 'reminder' | 'alarm' | 'cancel' | 'none' */
  action: string;
  /** 首次触发的本地时间戳（ms）；none/cancel 无可靠时间为 null */
  at: number | null;
  /** 'none' | 'daily' | 'weekly' | 'weekdays' | 'weekends' | 'monthly' */
  repeat: string;
  /** 事件内容（如「吃药」「开会」；没说是空串） */
  title: string;
  /** 中文确认/追问句（none 时是要求确认的追问） */
  confirmText: string;
  /** 日语确认/追问句（不含阿拉伯数字，可直接送 TTS） */
  confirmJa: string;
  lang: string;
  /** 本地时刻（重复/日历构造用）；-1 = 无 */
  hour: number;
  minute: number;
  /** 重复提醒的星期列表：1=周一 … 7=周日；不重复为空数组 */
  daysOfWeek: number[];
  /** 每月几号（repeat='monthly' 时 1..31，否则 0） */
  monthDay: number;
  /** >0 表示「N 秒后」型（用代理提醒 Timer 型；at 已算好） */
  relativeSec: number;
  /** 调度形态：'timer' | 'alarm' | 'calendar' | 'none' */
  schedule: string;
  /** 解析/失败原因码：ok:… / none:… / cancel:… */
  reason: string;
  /** 命中的时间短语（诊断/测试用） */
  rawTime: string;
}

interface NlRepeatMatch {
  ok: boolean;
  repeat: string;
  daysOfWeek: number[];
  monthDay: number;
  start: number;
  end: number;
  periodHint: string;
}

interface NlDayMatch {
  ok: boolean;
  offset: number;
  start: number;
  end: number;
  periodHint: string;
}

interface NlWeekdayMatch {
  ok: boolean;
  weekday: number;
  weekMode: string;
  start: number;
  end: number;
}

interface NlClockHit {
  ok: boolean;
  hour: number;
  minute: number;
  start: number;
  end: number;
  raw: string;
  /** 'cjk'（点/時）或 'colon'（HH:MM） */
  style: string;
  /** cjk 型的小时原文（用于判断「一点」歧义） */
  hourToken: string;
}

interface NlTimeMatch {
  ok: boolean;
  /** 是否找到了钟点/相对时间（即使因为已过去/太远而不 ok，也可能为 true） */
  hasClock: boolean;
  at: number;
  hour: number;
  minute: number;
  relativeSec: number;
  repeat: string;
  daysOfWeek: number[];
  weekday: number;
  monthDay: number;
  start: number;
  end: number;
  phraseStart: number;
  phraseEnd: number;
  raw: string;
  rawRepeat: string;
  reason: string;
}

function nlPad2(n: number): string {
  return n < 10 ? ('0' + n) : ('' + n);
}

function nlHasKana(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c: number = s.charCodeAt(i);
    if ((c >= 0x3041 && c <= 0x3096) || (c >= 0x30A1 && c <= 0x30FA)) {
      return true;
    }
  }
  return false;
}

/** 全角数字/冒号/空格归一化（只在解析内部用，不改用户原文落盘） */
function nlNormalize(raw: string): string {
  let out: string = '';
  const s: string = raw === undefined || raw === null ? '' : raw;
  for (let i = 0; i < s.length; i++) {
    const ch: string = s.charAt(i);
    const code: number = s.charCodeAt(i);
    if (code >= 0xFF10 && code <= 0xFF19) {
      out += String.fromCharCode(code - 0xFF10 + 0x30);
    } else if (ch === '：') {
      out += ':';
    } else if (ch === '　') {
      out += ' ';
    } else {
      out += ch;
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

/** 中文/日文数字（含阿拉伯）→ 数字；认不出返回 -1。支持 0-999（十/百） */
export function nlToNumber(s: string): number {
  const t: string = s.trim();
  if (t.length === 0) {
    return -1;
  }
  if (/^[0-9]+$/.test(t)) {
    return parseInt(t, 10);
  }
  let total: number = 0;
  let pending: number = -1;
  for (let i = 0; i < t.length; i++) {
    const ch: string = t.charAt(i);
    let d: number = -1;
    if (ch === '〇' || ch === '零') {
      d = 0;
    } else if (ch === '一') {
      d = 1;
    } else if (ch === '二' || ch === '两') {
      d = 2;
    } else if (ch === '三') {
      d = 3;
    } else if (ch === '四') {
      d = 4;
    } else if (ch === '五') {
      d = 5;
    } else if (ch === '六') {
      d = 6;
    } else if (ch === '七') {
      d = 7;
    } else if (ch === '八') {
      d = 8;
    } else if (ch === '九') {
      d = 9;
    }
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

// ---------------- 星期/日期小工具 ----------------

/** 1=周一 … 7=周日（reminderAgentManager.daysOfWeek 约定）→ JS getDay() 的 0=周日 … 6=周六 */
function nlAgentToJs(agentDay: number): number {
  return agentDay === 7 ? 0 : agentDay;
}

function nlJsToAgent(jsDay: number): number {
  return jsDay === 0 ? 7 : jsDay;
}

function nlWeekdayZh(jsDay: number): string {
  const names: string[] = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const d: number = ((jsDay % 7) + 7) % 7;
  return names[d];
}

function nlWeekdayKanji(jsDay: number): string {
  const names: string[] = ['日', '月', '火', '水', '木', '金', '土'];
  return names[((jsDay % 7) + 7) % 7];
}

function nlWeekdayKana(jsDay: number): string {
  const names: string[] = ['にち', 'げつ', 'か', 'すい', 'もく', 'きん', 'ど'];
  return names[((jsDay % 7) + 7) % 7];
}

function nlStartOfDay(ms: number): number {
  const d: Date = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function nlDayDiff(targetMs: number, nowMs: number): number {
  return Math.round((nlStartOfDay(targetMs) - nlStartOfDay(nowMs)) / 86400000);
}

function nlWeekdayCharToJs(ch: string): number {
  if (ch === '日' || ch === '天' || ch === '7' || ch === '0') {
    return 0;
  }
  if (ch === '一' || ch === '1') {
    return 1;
  }
  if (ch === '二' || ch === '2') {
    return 2;
  }
  if (ch === '三' || ch === '3') {
    return 3;
  }
  if (ch === '四' || ch === '4') {
    return 4;
  }
  if (ch === '五' || ch === '5') {
    return 5;
  }
  if (ch === '六' || ch === '6') {
    return 6;
  }
  return -1;
}

function nlJaKanjiWeekdayToJs(ch: string): number {
  if (ch === '日') {
    return 0;
  }
  if (ch === '月') {
    return 1;
  }
  if (ch === '火') {
    return 2;
  }
  if (ch === '水') {
    return 3;
  }
  if (ch === '木') {
    return 4;
  }
  if (ch === '金') {
    return 5;
  }
  if (ch === '土') {
    return 6;
  }
  return -1;
}

// ---------------- 重复 / 星期 / 日期词 ----------------

function nlNoRepeat(): NlRepeatMatch {
  return { ok: false, repeat: REPEAT_NONE, daysOfWeek: [], monthDay: 0, start: -1, end: -1, periodHint: '' };
}

function nlMatchRepeat(t: string): NlRepeatMatch {
  let m: RegExpExecArray | null = null;

  // 中文「每周一 / 每周一三五」
  m = /每(?:个)?(?:周|星期|礼拜)([一二三四五六日天1-7]{1,7})/.exec(t);
  if (m !== null) {
    const days: number[] = [];
    for (let i = 0; i < m[1].length; i++) {
      const js: number = nlWeekdayCharToJs(m[1].charAt(i));
      if (js >= 0) {
        const agent: number = nlJsToAgent(js);
        if (days.indexOf(agent) < 0) {
          days.push(agent);
        }
      }
    }
    if (days.length > 0) {
      days.sort((a: number, b: number): number => a - b);
      return {
        ok: true, repeat: REPEAT_WEEKLY, daysOfWeek: days, monthDay: 0,
        start: m.index, end: m.index + m[0].length, periodHint: ''
      };
    }
  }

  // 日文「毎週月曜日 / 毎週平日」
  if (/毎週平日|毎平日/.test(t)) {
    m = /毎週平日|毎平日/.exec(t);
    if (m !== null) {
      return {
        ok: true, repeat: REPEAT_WEEKDAYS, daysOfWeek: [1, 2, 3, 4, 5], monthDay: 0,
        start: m.index, end: m.index + m[0].length, periodHint: ''
      };
    }
  }
  m = /毎週\s*(月|火|水|木|金|土|日)曜日?/.exec(t);
  if (m !== null) {
    const js: number = nlJaKanjiWeekdayToJs(m[1]);
    if (js >= 0) {
      return {
        ok: true, repeat: REPEAT_WEEKLY, daysOfWeek: [nlJsToAgent(js)], monthDay: 0,
        start: m.index, end: m.index + m[0].length, periodHint: ''
      };
    }
  }
  m = /毎週末/.exec(t);
  if (m !== null) {
    return {
      ok: true, repeat: REPEAT_WEEKENDS, daysOfWeek: [6, 7], monthDay: 0,
      start: m.index, end: m.index + m[0].length, periodHint: ''
    };
  }

  // 中文工作日 / 周末
  m = /每(?:个)?工作日|工作日/.exec(t);
  if (m !== null) {
    return {
      ok: true, repeat: REPEAT_WEEKDAYS, daysOfWeek: [1, 2, 3, 4, 5], monthDay: 0,
      start: m.index, end: m.index + m[0].length, periodHint: ''
    };
  }
  m = /每(?:个)?周末/.exec(t);
  if (m !== null) {
    return {
      ok: true, repeat: REPEAT_WEEKENDS, daysOfWeek: [6, 7], monthDay: 0,
      start: m.index, end: m.index + m[0].length, periodHint: ''
    };
  }

  // 每月 N 号 / 毎月 N 日
  m = /每(?:个)?月\s*([0-9]{1,2}|[〇零一二两三四五六七八九十]{1,3})\s*[号日]/.exec(t);
  if (m !== null) {
    const day: number = nlToNumber(m[1]);
    if (day >= 1 && day <= 31) {
      return {
        ok: true, repeat: REPEAT_MONTHLY, daysOfWeek: [], monthDay: day,
        start: m.index, end: m.index + m[0].length, periodHint: ''
      };
    }
  }
  m = /毎月\s*([0-9]{1,2}|[一二三四五六七八九十]{1,3})\s*日/.exec(t);
  if (m !== null) {
    const day: number = nlToNumber(m[1]);
    if (day >= 1 && day <= 31) {
      return {
        ok: true, repeat: REPEAT_MONTHLY, daysOfWeek: [], monthDay: day,
        start: m.index, end: m.index + m[0].length, periodHint: ''
      };
    }
  }

  // 每天 / 每日 / 天天 / 每早 / 每晚 / 毎日 / 毎朝 / 毎晩 / 毎夕
  m = /每(?:一)?天|每日|天天|每早|每晨|每晚/.exec(t);
  if (m !== null) {
    let hint: string = '';
    if (m[0] === '每早' || m[0] === '每晨') {
      hint = '早上';
    } else if (m[0] === '每晚') {
      hint = '晚上';
    }
    return {
      ok: true, repeat: REPEAT_DAILY, daysOfWeek: [1, 2, 3, 4, 5, 6, 7], monthDay: 0,
      start: m.index, end: m.index + m[0].length, periodHint: hint
    };
  }
  m = /毎日|毎朝|毎晩|毎夕/.exec(t);
  if (m !== null) {
    let hint: string = '';
    if (m[0] === '毎朝') {
      hint = '早上';
    } else if (m[0] === '毎晩') {
      hint = '晚上';
    } else if (m[0] === '毎夕') {
      hint = '傍晚';
    }
    return {
      ok: true, repeat: REPEAT_DAILY, daysOfWeek: [1, 2, 3, 4, 5, 6, 7], monthDay: 0,
      start: m.index, end: m.index + m[0].length, periodHint: hint
    };
  }
  return nlNoRepeat();
}

function nlMatchWeekday(t: string): NlWeekdayMatch {
  const none: NlWeekdayMatch = { ok: false, weekday: -1, weekMode: '', start: -1, end: -1 };
  // 中文：下周二 / 这周五 / 本周日 / 周二
  let m: RegExpExecArray | null = /(下|这|本|上)?(?:个)?(?:周|星期|礼拜)([一二三四五六日天1-7])/.exec(t);
  if (m !== null) {
    const js: number = nlWeekdayCharToJs(m[2]);
    if (js >= 0) {
      let mode: string = '';
      if (m[1] === '下') {
        mode = 'next';
      } else if (m[1] === '这' || m[1] === '本') {
        mode = 'this';
      } else if (m[1] === '上') {
        mode = 'last';
      }
      return { ok: true, weekday: js, weekMode: mode, start: m.index, end: m.index + m[0].length };
    }
  }
  // 日文：来週の火曜日 / 今週の金曜日 / 先週の月曜日 / 火曜日
  m = /(来週|今週|先週)?\s*(?:の)?\s*(月|火|水|木|金|土|日)曜日?/.exec(t);
  if (m !== null) {
    const js: number = nlJaKanjiWeekdayToJs(m[2]);
    if (js >= 0) {
      let mode: string = '';
      if (m[1] === '来週') {
        mode = 'next';
      } else if (m[1] === '今週') {
        mode = 'this';
      } else if (m[1] === '先週') {
        mode = 'last';
      }
      return { ok: true, weekday: js, weekMode: mode, start: m.index, end: m.index + m[0].length };
    }
  }
  return none;
}

function nlMatchDay(t: string): NlDayMatch {
  const none: NlDayMatch = { ok: false, offset: -1, start: -1, end: -1, periodHint: '' };
  const tokens: string[] = ['大后天', '大後天', '明後日', '后天', '後天', 'あさって', '明早', '明晨', '明晚',
    '明天', '明日', 'あした', 'あす', '今天', '今日', 'きょう', '今早', '今晨', '今晚', '今夜', '今朝'];
  const offsets: number[] = [3, 3, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0];
  const hints: string[] = ['', '', '', '', '', '', '早上', '早上', '晚上',
    '', '', '', '', '', '', '', '早上', '早上', '晚上', '晚上', '早上'];
  let best: NlDayMatch = { ok: false, offset: -1, start: -1, end: -1, periodHint: '' };
  for (let i = 0; i < tokens.length; i++) {
    const idx: number = t.indexOf(tokens[i]);
    if (idx < 0) {
      continue;
    }
    const end: number = idx + tokens[i].length;
    if (!best.ok || idx < best.start || (idx === best.start && end > best.end)) {
      best = { ok: true, offset: offsets[i], start: idx, end: end, periodHint: hints[i] };
    }
  }
  return best.ok ? best : none;
}

// ---------------- 钟点 ----------------

function nlMatchClock(t: string): NlClockHit {
  const none: NlClockHit = { ok: false, hour: -1, minute: -1, start: -1, end: -1, raw: '', style: '', hourToken: '' };
  const colonRe: RegExp = /([0-9]{1,2})\s*:\s*([0-9]{2})/;
  const cjkRe: RegExp = /([0-9]{1,2}|[〇零一二两三四五六七八九十]{1,3})\s*[点时點時]\s*(半|一刻|三刻|整|钟)?/;
  const cm: RegExpExecArray | null = colonRe.exec(t);
  const jm: RegExpExecArray | null = cjkRe.exec(t);
  let useColon: boolean = false;
  if (cm !== null && jm !== null) {
    useColon = cm.index <= jm.index;
  } else if (cm !== null) {
    useColon = true;
  } else if (jm === null) {
    return none;
  }
  if (useColon && cm !== null) {
    const hour: number = parseInt(cm[1], 10);
    const minute: number = parseInt(cm[2], 10);
    if (hour < 0 || hour > 24 || minute < 0 || minute > 59) {
      return none;
    }
    return {
      ok: true, hour: hour === 24 ? 0 : hour, minute: minute,
      start: cm.index, end: cm.index + cm[0].length, raw: cm[0], style: 'colon', hourToken: cm[1]
    };
  }
  if (jm === null) {
    return none;
  }
  let hour: number = nlToNumber(jm[1]);
  if (hour < 0 || hour > 24) {
    return none;
  }
  if (hour === 24) {
    hour = 0;
  }
  let minute: number = 0;
  let end: number = jm.index + jm[0].length;
  const mod: string = jm[2] === undefined ? '' : jm[2];
  if (mod === '半') {
    minute = 30;
  } else if (mod === '一刻') {
    minute = 15;
  } else if (mod === '三刻') {
    minute = 45;
  } else if (mod === '整' || mod === '钟') {
    minute = 0;
  } else {
    const rest: string = t.substring(end);
    const mm: RegExpExecArray | null = /^([0-9]{1,2}|[〇零一二三四五六七八九十]{1,3})\s*分/.exec(rest);
    if (mm !== null) {
      minute = nlToNumber(mm[1]);
      end += mm[0].length;
    }
  }
  if (minute < 0 || minute > 59) {
    return none;
  }
  return {
    ok: true, hour: hour, minute: minute, start: jm.index, end: end,
    raw: t.substring(jm.index, end), style: 'cjk', hourToken: jm[1]
  };
}

/** 找钟点前最近的时段词（「下午」「朝」「午後」…）；找不到返回空串 */
function nlFindPeriod(t: string, clockStart: number): string {
  const tokens: string[] = ['凌晨', '清晨', '早上', '早晨', '上午', '中午', '午后', '下午', '傍晚',
    '晚上', '夜里', '夜晚', '晚间', '深夜', '半夜', '今早', '今晨', '今晚', '今夜', '明早', '明晨',
    '明晚', '明朝', '毎朝', '毎晩', '毎夕', '每早', '每晚', '朝', '昼', '夕方', '夜', '晩', '午前', '午後'];
  let best: string = '';
  let bestEnd: number = -1;
  for (let i = 0; i < tokens.length; i++) {
    const tok: string = tokens[i];
    const idx: number = t.lastIndexOf(tok, clockStart - 1);
    if (idx < 0) {
      continue;
    }
    const end: number = idx + tok.length;
    if (end > clockStart) {
      continue;
    }
    if (clockStart - end > 12) {
      continue;
    }
    if (end > bestEnd || (end === bestEnd && tok.length > best.length)) {
      best = tok;
      bestEnd = end;
    }
  }
  return best;
}

function nlPeriodKind(period: string): string {
  if (period === '') {
    return '';
  }
  if (/凌晨|清晨|早上|早晨|上午|今早|今晨|明早|明晨|毎朝|每早|朝|明朝/.test(period)) {
    return 'morning';
  }
  if (/中午|昼/.test(period)) {
    return 'noon';
  }
  if (/午后|下午|午後|傍晚|夕方/.test(period)) {
    return 'afternoon';
  }
  if (/深夜|半夜/.test(period)) {
    return 'deep';
  }
  if (/晚上|夜里|夜晚|晚间|今晚|今夜|明晚|毎晩|每晚|夜|晩/.test(period)) {
    return 'evening';
  }
  return '';
}

// ---------------- 时间解析主函数 ----------------

function nlNoneTimeMatch(reason: string, hasClock: boolean, raw: string): NlTimeMatch {
  return {
    ok: false, hasClock: hasClock, at: 0, hour: -1, minute: -1, relativeSec: 0,
    repeat: REPEAT_NONE, daysOfWeek: [], weekday: -1, monthDay: 0,
    start: -1, end: -1, phraseStart: -1, phraseEnd: -1, raw: raw, rawRepeat: '', reason: reason
  };
}

/**
 * 从一句话里解析时间（相对 / 钟点 / 星期 / 重复）。`nowMs` 显式传入，便于单测。
 */
export function nlMatchTime(t: string, nowMs: number): NlTimeMatch {
  const now: Date = new Date(nowMs);

  // ---- 1) 相对时间：「30分钟后」「半小时后」「2時間後」 ----
  const relRe: RegExp = /(半|[0-9]+|[〇零一二两三四五六七八九十百]+)\s*(?:个)?\s*(秒钟|秒|分钟|分|个小时|小时|钟头|時間|时间|日|天)\s*(?:之后|以后|过后|以後|之後|後|后|ご|以内|内)/;
  const rm: RegExpExecArray | null = relRe.exec(t);
  if (rm !== null) {
    const unit: string = rm[2];
    let unitSec: number = 60;
    if (unit === '秒钟' || unit === '秒') {
      unitSec = 1;
    } else if (unit === '个小时' || unit === '小时' || unit === '钟头' || unit === '時間' || unit === '时间') {
      unitSec = 3600;
    } else if (unit === '日' || unit === '天') {
      unitSec = 86400;
    }
    let sec: number = 0;
    if (rm[1] === '半') {
      sec = unitSec / 2;
    } else {
      const n: number = nlToNumber(rm[1]);
      if (n > 0) {
        sec = n * unitSec;
      }
    }
    const spanStart: number = rm.index;
    const spanEnd: number = rm.index + rm[0].length;
    if (sec <= 0) {
      return nlNoneTimeMatch('none:invalid-time', true, rm[0]);
    }
    if (sec > NL_MAX_RELATIVE_SEC) {
      const far: NlTimeMatch = nlNoneTimeMatch('none:too-far', true, rm[0]);
      far.start = spanStart;
      far.end = spanEnd;
      far.phraseStart = spanStart;
      far.phraseEnd = spanEnd;
      return far;
    }
    const atMs: number = nowMs + Math.round(sec) * 1000;
    const atDate: Date = new Date(atMs);
    return {
      ok: true, hasClock: true, at: atMs, hour: atDate.getHours(), minute: atDate.getMinutes(),
      relativeSec: Math.round(sec), repeat: REPEAT_NONE, daysOfWeek: [], weekday: -1, monthDay: 0,
      start: spanStart, end: spanEnd, phraseStart: spanStart, phraseEnd: spanEnd,
      raw: rm[0], rawRepeat: '', reason: 'ok:relative'
    };
  }

  // ---- 2) 重复 / 星期 / 日 / 钟点 ----
  const rep: NlRepeatMatch = nlMatchRepeat(t);
  const wd: NlWeekdayMatch = rep.repeat === REPEAT_WEEKLY ? { ok: false, weekday: -1, weekMode: '', start: -1, end: -1 } : nlMatchWeekday(t);
  const day: NlDayMatch = nlMatchDay(t);
  const clock: NlClockHit = nlMatchClock(t);
  if (!clock.ok) {
    return nlNoneTimeMatch('none:no-time', false, '');
  }
  const period: string = nlFindPeriod(t, clock.start);
  let hour: number = clock.hour;
  let minute: number = clock.minute;

  // 「快一点 / 早一点」里的「一点」不是 1 点：中文小时字面为「一」时，要求前面有日期/时段/重复词
  if (clock.style === 'cjk' && clock.hourToken === '一' && period === '' && !day.ok && !wd.ok && !rep.ok) {
    // 把这一处「一点」当作量词，继续在原文里找下一个钟点（简单起见直接按无时间处理）
    return nlNoneTimeMatch('none:ambiguous-clock', false, clock.raw);
  }

  const kind: string = nlPeriodKind(period);
  let rollMidnight: boolean = false;
  if (kind === 'morning') {
    if (hour === 12) {
      hour = 0;
    }
  } else if (kind === 'noon') {
    if (hour >= 1 && hour <= 3) {
      hour += 12;
    }
  } else if (kind === 'afternoon') {
    if (hour === 12) {
      hour = 12;
    } else if (hour < 12) {
      hour += 12;
    }
  } else if (kind === 'evening') {
    if (hour === 12) {
      hour = 0;
      rollMidnight = true;
    } else if (hour >= 6 && hour < 12) {
      hour += 12;
    }
  } else if (kind === 'deep') {
    if (hour === 12) {
      hour = 0;
    }
  }
  if (hour < 0 || hour > 23) {
    return nlNoneTimeMatch('none:invalid-time', true, clock.raw);
  }

  // 短语起点：重复词 / 星期词 / 日期词 / 时段词 / 钟点，取最早出现的那个
  let phraseStart: number = clock.start;
  if (period !== '') {
    const pIdx: number = t.lastIndexOf(period, clock.start - 1);
    if (pIdx >= 0 && pIdx < phraseStart) {
      phraseStart = pIdx;
    }
  }
  if (day.ok && day.start >= 0 && day.start < phraseStart) {
    phraseStart = day.start;
  }
  if (wd.ok && wd.start >= 0 && wd.start < phraseStart) {
    phraseStart = wd.start;
  }
  let rawRepeat: string = '';
  if (rep.ok) {
    rawRepeat = t.substring(rep.start, rep.end);
    if (rep.start >= 0 && rep.start < phraseStart) {
      phraseStart = rep.start;
    }
  }
  const phraseEnd: number = clock.end;
  const rawTime: string = t.substring(phraseStart, phraseEnd);

  // ---- 3) 计算首次触发时间 ----
  const baseY: number = now.getFullYear();
  const baseM: number = now.getMonth();
  const baseD: number = now.getDate();
  const todayJs: number = now.getDay();
  let at: number = 0;
  let reason: string = 'ok:clock';
  let daysOfWeek: number[] = [];
  let explicitWeekday: number = -1;
  let scheduleRepeat: string = rep.repeat;

  if (rep.ok && rep.repeat === REPEAT_WEEKLY) {
    daysOfWeek = rep.daysOfWeek.slice();
    // 以「周一为一周开始」算 0..6
    const todayIdx: number = (todayJs + 6) % 7;
    for (let add = 0; add < 21; add++) {
      const c: number = new Date(baseY, baseM, baseD + add, hour, minute, 0, 0).getTime();
      if (c <= nowMs) {
        continue;
      }
      const jsd: number = new Date(c).getDay();
      if (daysOfWeek.indexOf(nlJsToAgent(jsd)) >= 0) {
        at = c;
        break;
      }
    }
    reason = 'ok:weekly';
  } else if (rep.ok && (rep.repeat === REPEAT_DAILY || rep.repeat === REPEAT_WEEKDAYS || rep.repeat === REPEAT_WEEKENDS)) {
    daysOfWeek = rep.daysOfWeek.slice();
    for (let add = 0; add < 8; add++) {
      const c: number = new Date(baseY, baseM, baseD + add, hour, minute, 0, 0).getTime();
      if (c <= nowMs) {
        continue;
      }
      const jsd: number = new Date(c).getDay();
      if (daysOfWeek.indexOf(nlJsToAgent(jsd)) >= 0) {
        at = c;
        break;
      }
    }
    reason = rep.repeat === REPEAT_DAILY ? 'ok:daily' : (rep.repeat === REPEAT_WEEKDAYS ? 'ok:weekdays' : 'ok:weekends');
  } else if (rep.ok && rep.repeat === REPEAT_MONTHLY) {
    const mday: number = rep.monthDay;
    for (let addM = 0; addM < 13; addM++) {
      const y: number = baseY + Math.floor((baseM + addM) / 12);
      const mo: number = (baseM + addM) % 12;
      const probe: Date = new Date(y, mo, mday, hour, minute, 0, 0);
      if (probe.getMonth() !== mo || probe.getDate() !== mday) {
        continue;
      }
      if (probe.getTime() > nowMs) {
        at = probe.getTime();
        break;
      }
    }
    reason = 'ok:monthly';
  } else if (wd.ok) {
    explicitWeekday = wd.weekday;
    daysOfWeek = [nlJsToAgent(wd.weekday)];
    const todayIdx: number = (todayJs + 6) % 7;
    const targetIdx: number = (wd.weekday + 6) % 7;
    let delta: number = (targetIdx - todayIdx + 7) % 7;
    if (wd.weekMode === 'next') {
      // 以周一为一周开始：下周 X = 到本周日的剩余天数 + X 在本周的序号（如周二说「下周一」= 6 天后）
      delta = 7 - todayIdx + targetIdx;
    }
    let c: number = new Date(baseY, baseM, baseD + delta, hour, minute, 0, 0).getTime();
    if (wd.weekMode === 'last') {
      at = 0;
      reason = 'none:past';
    } else if (wd.weekMode === 'this') {
      if (c <= nowMs) {
        reason = 'none:past';
      } else {
        at = c;
        reason = 'ok:weekday-this';
      }
    } else {
      if (c <= nowMs) {
        c += 7 * 86400000;
      }
      at = c;
      reason = 'ok:weekday';
    }
    scheduleRepeat = REPEAT_NONE;
  } else {
    // 一次性（或重复的「日期」部分不参与）
    let offset: number = 0;
    let explicit: boolean = false;
    if (day.ok) {
      offset = day.offset;
      explicit = true;
    }
    if (rollMidnight && !rep.ok) {
      offset += 1;
      explicit = true;
    }
    let c: number = new Date(baseY, baseM, baseD + offset, hour, minute, 0, 0).getTime();
    if (explicit) {
      if (c <= nowMs) {
        at = 0;
        reason = 'none:past';
      } else {
        at = c;
        reason = 'ok:clock';
      }
    } else {
      if (c <= nowMs) {
        c = new Date(baseY, baseM, baseD + 1, hour, minute, 0, 0).getTime();
      }
      at = c;
      reason = 'ok:clock';
    }
  }

  return {
    ok: at > 0, hasClock: true, at: at, hour: hour, minute: minute, relativeSec: 0,
    repeat: scheduleRepeat, daysOfWeek: daysOfWeek, weekday: explicitWeekday, monthDay: rep.monthDay,
    start: clock.start, end: clock.end, phraseStart: phraseStart, phraseEnd: phraseEnd,
    raw: rawTime, rawRepeat: rawRepeat, reason: reason
  };
}

// ---------------- 文本清理 / 标题提取 ----------------

function nlTrimEdges(s: string): string {
  let out: string = s.replace(/\s+/g, ' ').trim();
  let guard: number = 0;
  while (guard < 12 && out.length > 0) {
    guard++;
    const before: string = out;
    out = out.replace(/^[，,。、.！!？?～~：:;；\s]+/, '');
    out = out.replace(/[，,。、.！!？?～~：:;；\s]+$/, '');
    out = out.replace(/^(?:に|は|が|を|で|の|は|も|と|的|请|幫我|帮我|麻烦)\s*/, '');
    out = out.replace(/\s*(?:吧|哦|啊|呀|的|好吗|可以吗|谢谢|一下|ね|よ|の|ください|下さい|お願いします|お願い|おねがい)$/, '');
    if (out === before) {
      break;
    }
  }
  if (out.length > 60) {
    out = out.substring(0, 60).trim();
  }
  return out;
}

/** 去掉触发词/客套词后剩下的标题 */
function nlExtractTitle(rest: string, lang: string): string {
  let out: string = ' ' + rest + ' ';
  const removeAny: string[] = [
    '提醒我一下', '提醒一下我', '提醒一下', '提醒下我', '提醒我', '提醒', '记得要', '记得', '别忘了', '别忘记',
    '不要忘了', '不要忘记', '叫我起床', '叫我起来', '叫醒我', '喊我起床', '叫我', '叫醒', '闹钟', '闹铃',
    'リマインドして', 'リマインド', '思い出させて', '知らせて', 'しらせて', '教えて', 'おしえて', '忘れないで',
    '起こして', 'おこして', '目覚まし', 'アラーム', '起床', 'セットして', '設定して', 'かけて', 'をかけて'
  ];
  for (let i = 0; i < removeAny.length; i++) {
    out = out.split(removeAny[i]).join(' ');
  }
  out = nlTrimEdges(out);
  // 日文句尾的「よう」（「〜するようリマインドして」→「〜する」）
  out = out.replace(/\s*よう$/, '').trim();
  out = nlTrimEdges(out);
  return out;
}

/** 去掉时间短语后的剩余文本是不是一个「可以当提醒事项」的陈述（而不是提问/闲聊） */
function nlIsCommandTitle(title: string): boolean {
  if (title.length === 0) {
    return false;
  }
  if (/[?？]/.test(title)) {
    return false;
  }
  if (/(吗|呢|几点|什么时候|什么|怎么|为什么|哪天|几号|星期几|周几|会不会|是不是|有没有|能不能|可不可以|要不要)\s*$/.test(title)) {
    return false;
  }
  if (/几点|什么时候|为什么|会不会|是不是|有没有|能不能|可不可以|怎么|什么|哪天|几号|星期几|周几/.test(title)) {
    return false;
  }
  if (/天气|气温|温度|下雨|下雪|下冰雹|天気|気温|雨|雪|降水/.test(title)) {
    return false;
  }
  if (/^(你|我|他|她|它|咱|我们|你们|他们|可能|大概|也许|应该|估计|或许|有空|没事|在吗|今度|あとで)/.test(title)) {
    return false;
  }
  if (/(ですか|ますか|でしょうか|ませんか|かな|の？)\s*$/.test(title)) {
    return false;
  }
  if (title.length > 40) {
    return false;
  }
  return true;
}

function nlAlarmKeyword(t: string): boolean {
  return /闹钟|闹铃|叫我起床|叫我起来|叫醒我|叫醒|喊我起床|叫我|起床|アラーム|目覚まし|めざまし|起こして|おこして/.test(t);
}

function nlStrongRemindKeyword(t: string): boolean {
  return /提醒|リマインド|知らせて|しらせて|教えて|おしえて|思い出させて|忘れないで/.test(t);
}

function nlWeakRemindKeyword(t: string): boolean {
  return /记得要|记得|别忘了|别忘记|不要忘了|不要忘记/.test(t);
}

function nlCancelIntent(t: string): boolean {
  const verb: boolean = /取消|撤销|撤掉|删掉|删除|不要了|不用提醒|别再提醒|停止提醒|关闭提醒/.test(t)
    || /キャンセル|取り消|とりけし|消して|けして|止めて|やめて|とめて/.test(t);
  const obj: boolean = /提醒|闹钟|闹铃|日程|通知|预约|アラーム|リマインド|目覚まし|予定|通知|リマインダー/.test(t);
  return verb && obj;
}

export function nlLooksLikeReminderCommand(text: string, nowMs: number = Date.now()): boolean {
  const t: string = nlNormalize(text);
  if (t.length === 0) {
    return false;
  }
  if (nlCancelIntent(t)) {
    return true;
  }
  if (nlAlarmKeyword(t) || nlStrongRemindKeyword(t)) {
    return true;
  }
  const p: ReminderParseResult = nlParseInternal(t, nowMs);
  if (p.action === ACT_REMINDER || p.action === ACT_ALARM) {
    return true;
  }
  if (nlWeakRemindKeyword(t) && p.action === ACT_NONE && p.reason === 'none:no-time') {
    return true;
  }
  return false;
}

// ---------------- 确认文案（中文 + 日语假名，日语不含阿拉伯数字） ----------------

function nlJaNum(n: number): string {
  const d: string[] = ['ゼロ', 'いち', 'に', 'さん', 'よん', 'ご', 'ろく', 'なな', 'はち', 'きゅう'];
  if (n <= 0) {
    return 'ゼロ';
  }
  if (n < 10) {
    return d[n];
  }
  if (n < 100) {
    const t: number = Math.floor(n / 10);
    const o: number = n % 10;
    const tens: string = t === 1 ? 'じゅう' : d[t] + 'じゅう';
    return o === 0 ? tens : tens + d[o];
  }
  return 'ひゃく';
}

function nlJaHourWord(n: number): string {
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
  return nlJaNum(n) + 'じ';
}

function nlJaMinuteWord(n: number): string {
  const ones: string[] = ['', 'いっぷん', 'にふん', 'さんぷん', 'よんぷん', 'ごふん',
    'ろっぷん', 'ななふん', 'はっぷん', 'きゅうふん', 'じゅっぷん'];
  if (n <= 0) {
    return '';
  }
  if (n <= 10) {
    return ones[n];
  }
  const t: number = Math.floor(n / 10);
  const o: number = n % 10;
  const tens: string = t === 1 ? 'じゅう' : nlJaNum(t) + 'じゅう';
  return o === 0 ? (tens + 'ぷん') : (tens + ones[o]);
}

function nlJaClockWord(hour: number, minute: number): string {
  if (minute === 30) {
    return nlJaHourWord(hour) + 'はん';
  }
  return nlJaHourWord(hour) + nlJaMinuteWord(minute);
}

function nlJaLaterWord(sec: number): string {
  if (sec < 60) {
    return nlJaNum(sec) + 'びょう';
  }
  const minutes: number = Math.round(sec / 60);
  if (minutes < 60) {
    return nlJaMinuteWord(minutes) + 'ご';
  }
  if (minutes % 60 === 0 && minutes < 60 * 24) {
    return nlJaNum(minutes / 60) + 'じかんご';
  }
  const h: number = Math.floor(minutes / 60);
  const r: number = minutes % 60;
  if (r === 0) {
    return nlJaNum(h) + 'じかんご';
  }
  return nlJaNum(h) + 'じかん' + nlJaMinuteWord(r) + 'ご';
}

function nlDayLabelZh(at: number, nowMs: number): string {
  const diff: number = nlDayDiff(at, nowMs);
  if (diff === 0) {
    return '今天';
  }
  if (diff === 1) {
    return '明天';
  }
  if (diff === 2) {
    return '后天';
  }
  const d: Date = new Date(at);
  return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + nlWeekdayZh(d.getDay());
}

function nlJaDayLabel(at: number, nowMs: number): string {
  const diff: number = nlDayDiff(at, nowMs);
  if (diff === 0) {
    return 'きょう';
  }
  if (diff === 1) {
    return 'あした';
  }
  if (diff === 2) {
    return 'あさって';
  }
  const d: Date = new Date(at);
  return nlJaNum(d.getMonth() + 1) + 'がつ' + nlJaNum(d.getDate()) + 'にち';
}

function nlRepeatJaPrefix(p: ReminderParseResult): string {
  if (p.repeat === REPEAT_DAILY) {
    return 'まいにち ';
  }
  if (p.repeat === REPEAT_WEEKDAYS) {
    return 'へいじつ ';
  }
  if (p.repeat === REPEAT_WEEKENDS) {
    return 'しゅうまつ ';
  }
  if (p.repeat === REPEAT_WEEKLY) {
    const names: string[] = [];
    for (let i = 0; i < p.daysOfWeek.length; i++) {
      names.push(nlWeekdayKana(nlAgentToJs(p.daysOfWeek[i])));
    }
    return 'まいしゅう ' + names.join('と') + 'ようび ';
  }
  if (p.repeat === REPEAT_MONTHLY) {
    return 'まいつき ' + nlJaNum(p.monthDay) + 'にち ';
  }
  return '';
}

function nlBuildConfirm(p: ReminderParseResult, nowMs: number): void {
  const isAlarm: boolean = p.action === ACT_ALARM;
  const verbJa: string = isAlarm ? 'おこすね' : 'おしらせするね';
  const titlePart: string = p.title.length > 0 ? '「' + p.title + '」' : '';
  const titleJaPart: string = p.title.length > 0 ? '「' + p.title + '」' : '';
  let whenZh: string = '';
  let whenJa: string = '';

  if (p.schedule === 'timer') {
    const sec: number = p.relativeSec;
    let later: string = '';
    if (sec < 60) {
      later = sec + ' 秒';
    } else if (sec < 3600) {
      later = Math.round(sec / 60) + ' 分钟';
    } else if (sec < 86400) {
      const mins: number = Math.round(sec / 60);
      const h: number = Math.floor(mins / 60);
      const m: number = mins % 60;
      later = m === 0 ? (h + ' 小时') : (h + ' 小时 ' + m + ' 分钟');
    } else {
      later = Math.round(sec / 86400) + ' 天';
    }
    whenZh = later + '后（' + nlPad2(p.hour) + ':' + nlPad2(p.minute) + '）';
    whenJa = nlJaLaterWord(sec) + 'に';
  } else {
    const clockZh: string = nlPad2(p.hour) + ':' + nlPad2(p.minute);
    const clockJa: string = nlJaClockWord(p.hour, p.minute);
    if (p.repeat === REPEAT_NONE) {
      const at: number = p.at === null ? nowMs : p.at;
      whenZh = nlDayLabelZh(at, nowMs) + ' ' + clockZh;
      whenJa = nlJaDayLabel(at, nowMs) + 'の' + clockJa + 'に';
    } else {
      let prefixZh: string = '';
      if (p.repeat === REPEAT_DAILY) {
        prefixZh = '每天 ';
      } else if (p.repeat === REPEAT_WEEKDAYS) {
        prefixZh = '每个工作日 ';
      } else if (p.repeat === REPEAT_WEEKENDS) {
        prefixZh = '每个周末 ';
      } else if (p.repeat === REPEAT_WEEKLY) {
        const names: string[] = [];
        for (let i = 0; i < p.daysOfWeek.length; i++) {
          names.push(nlWeekdayZh(nlAgentToJs(p.daysOfWeek[i])));
        }
        prefixZh = '每' + names.join('、') + ' ';
      } else if (p.repeat === REPEAT_MONTHLY) {
        prefixZh = '每月 ' + p.monthDay + ' 号 ';
      }
      whenZh = prefixZh + clockZh;
      whenJa = nlRepeatJaPrefix(p) + clockJa + 'に';
    }
  }

  if (isAlarm) {
    if (p.title.length > 0) {
      p.confirmText = '好，' + whenZh + '叫你，别忘了' + titlePart + '。';
      p.confirmJa = whenJa + '、' + verbJa + '。' + titleJaPart + 'もわすれないでね。';
    } else {
      p.confirmText = '好，' + whenZh + '叫你起床。';
      p.confirmJa = whenJa + '、' + verbJa + '。';
    }
  } else {
    p.confirmText = '好，' + whenZh + '提醒你' + titlePart + '。';
    p.confirmJa = whenJa + '、' + verbJa + '。' + (p.title.length > 0 ? 'ないようは' + titleJaPart + 'だよ。' : '');
  }
}

function nlBuildNone(p: ReminderParseResult, reason: string, rawTime: string): ReminderParseResult {
  p.action = ACT_NONE;
  p.at = null;
  p.repeat = REPEAT_NONE;
  p.relativeSec = 0;
  p.schedule = 'none';
  p.reason = reason;
  p.rawTime = rawTime;
  p.daysOfWeek = [];
  p.monthDay = 0;
  p.hour = -1;
  p.minute = -1;
  const titlePart: string = p.title.length > 0 ? '「' + p.title + '」' : '';
  if (reason === 'none:no-time') {
    if (p.title.length > 0) {
      p.confirmText = '什么时候提醒你' + titlePart + '？请说一个明确的时间，比如「明早7点」或「30分钟后」。';
    } else {
      p.confirmText = '你想什么时候被提醒？请说一个明确的时间，比如「明早7点叫我」或「30分钟后提醒我」。';
    }
  } else if (reason === 'none:past') {
    p.confirmText = '那个时间已经过了' + (p.title.length > 0 ? '，要改成别的时间提醒你' + titlePart + '吗？' : '，请说一个还没到的时间。')
      + '比如「明早7点叫我」或「30分钟后提醒我」。';
  } else if (reason === 'none:too-far') {
    p.confirmText = '超过 7 天的提醒我还记不住，请说一个近一点的时间，比如「下周二下午3点」。';
  } else if (reason === 'none:not-command') {
    p.confirmText = '这句话看起来不是在设置提醒。要设置提醒，可以这样说：「明早7点叫我」或「30分钟后提醒我」。';
  } else if (reason === 'none:no-content') {
    p.confirmText = '要提醒你什么事？可以这样说：「提醒我吃药」或「下周二下午3点开会」。';
  } else {
    p.confirmText = '这个时间我没听清。请说一个明确的时间，比如「明早7点叫我」「每天8点提醒我吃药」。';
  }
  p.confirmJa = 'いつおしらせすればいい？じかんをいってね。';
  p.lang = nlHasKana(p.title) ? 'ja' : p.lang;
  return p;
}

// ---------------- 取消 ----------------

function nlParseCancel(t: string, lang: string, nowMs: number): ReminderParseResult {
  const tm: NlTimeMatch = nlMatchTime(t, nowMs);
  let work: string = t;
  if (tm.hasClock && tm.phraseStart >= 0 && tm.phraseEnd > tm.phraseStart) {
    work = work.substring(0, tm.phraseStart) + ' ' + work.substring(tm.phraseEnd);
  }
  // 没有钟点时，日期/星期词也一起从标题里去掉
  work = work.replace(/(下|这|本|上)?(?:个)?(?:周|星期|礼拜)[一二三四五六日天1-7]/g, ' ');
  work = work.replace(/(来週|今週|先週|週末)?\s*(?:の)?\s*(月|火|水|木|金|土|日)曜日?/g, ' ');
  const dayTokens: string[] = ['大后天', '大後天', '明後日', '后天', '後天', 'あさって', '明早', '明晨', '明晚',
    '明天', '明日', 'あした', 'あす', '今天', '今日', 'きょう', '今早', '今晨', '今晚', '今夜', '今朝'];
  for (let i = 0; i < dayTokens.length; i++) {
    work = work.split(dayTokens[i]).join(' ');
  }
  const tokens: string[] = ['取消','撤销','撤掉','删掉','删除','不要了','不用提醒','别再提醒','停止提醒','关闭提醒',
    'キャンセルして','キャンセル','取り消して','取り消し','とりけし','消して','けして','止めて','やめて','とめて',
    '提醒','闹钟','闹铃','日程','通知','预约','アラーム','リマインド','目覚まし','予定','リマインダー',
    '我的','所有的','所有','全部','一下','吧','哦','请','帮我','麻烦','を','の','て','ください','下さい','お願い','おねがい','啊','呀'];
  for (let i = 0; i < tokens.length; i++) {
    work = work.split(tokens[i]).join(' ');
  }
  let title: string = nlTrimEdges(work);
  if (title.length > 60) {
    title = title.substring(0, 60).trim();
  }
  const p: ReminderParseResult = {
    action: ACT_CANCEL, at: tm.ok ? tm.at : null, repeat: tm.ok ? tm.repeat : REPEAT_NONE, title: title,
    confirmText: '', confirmJa: 'どのリマインドをけすの？', lang: lang, hour: tm.hour, minute: tm.minute,
    daysOfWeek: [], monthDay: 0, relativeSec: 0, schedule: 'none', reason: 'cancel:ok', rawTime: tm.raw
  };
  if (tm.ok && tm.repeat !== REPEAT_NONE) {
    p.daysOfWeek = tm.daysOfWeek.slice();
    p.monthDay = tm.monthDay;
  }
  let where: string = '';
  if (tm.ok && tm.relativeSec > 0) {
    where = '那个 ' + (tm.relativeSec < 3600 ? Math.round(tm.relativeSec / 60) + ' 分钟后' : Math.round(tm.relativeSec / 3600) + ' 小时后') + '的';
  } else if (tm.hasClock && tm.hour >= 0) {
    let prefix: string = '';
    if (tm.ok && tm.at > 0) {
      prefix = nlDayLabelZh(tm.at, nowMs) + ' ';
    } else if (tm.repeat === REPEAT_DAILY) {
      prefix = '每天 ';
    } else if (tm.repeat === REPEAT_WEEKLY) {
      prefix = '每周 ';
    }
    where = prefix + nlPad2(tm.hour) + ':' + nlPad2(tm.minute) + ' 的';
  }
  if (title.length > 0) {
    p.confirmText = '要取消「' + title + '」' + (where.length > 0 ? '（' + where + '）' : '') + '的提醒吗？';
  } else if (where.length > 0) {
    p.confirmText = '要取消 ' + where + '提醒吗？';
  } else {
    p.confirmText = '要取消所有用对话设置的提醒和闹钟吗？';
  }
  return p;
}

// ---------------- 主解析 ----------------

function nlParseInternal(t: string, nowMs: number): ReminderParseResult {
  const lang: string = nlHasKana(t) ? 'ja' : 'zh';
  const base: ReminderParseResult = {
    action: ACT_NONE, at: null, repeat: REPEAT_NONE, title: '', confirmText: '', confirmJa: '', lang: lang,
    hour: -1, minute: -1, daysOfWeek: [], monthDay: 0, relativeSec: 0, schedule: 'none', reason: 'none:no-time', rawTime: ''
  };
  if (t.length === 0) {
    return nlBuildNone(base, 'none:no-time', '');
  }

  if (nlCancelIntent(t)) {
    return nlParseCancel(t, lang, nowMs);
  }

  const tm: NlTimeMatch = nlMatchTime(t, nowMs);
  const hasAlarmKw: boolean = nlAlarmKeyword(t);
  const hasStrongRemindKw: boolean = nlStrongRemindKeyword(t);
  const hasWeakRemindKw: boolean = nlWeakRemindKeyword(t);

  // 时间短语删掉后剩下的文本 → 标题
  let rest: string = t;
  if (tm.hasClock && tm.phraseStart >= 0 && tm.phraseEnd > tm.phraseStart) {
    rest = t.substring(0, tm.phraseStart) + ' ' + t.substring(tm.phraseEnd);
  }
  const title: string = nlExtractTitle(rest, lang);
  base.title = title;

  // 没有任何「提醒/闹钟」词，也没有可当事项的标题 → 不是提醒命令
  if (!hasAlarmKw && !hasStrongRemindKw && !hasWeakRemindKw) {
    if (!tm.hasClock) {
      base.title = '';
      return nlBuildNone(base, 'none:no-time', '');
    }
    if (/[?？]\s*$/.test(t)) {
      return nlBuildNone(base, 'none:not-command', tm.raw);
    }
    if (title.length === 0) {
      return nlBuildNone(base, tm.ok ? 'none:no-content' : tm.reason, tm.raw);
    }
    if (!nlIsCommandTitle(title)) {
      return nlBuildNone(base, 'none:not-command', tm.raw);
    }
  }

  // 有提醒/闹钟词，但时间没解析出来或不可靠 → none 并要求确认
  if (!tm.ok) {
    const why: string = tm.hasClock ? tm.reason : 'none:no-time';
    return nlBuildNone(base, why, tm.raw);
  }

  // 「没时间，只有闹钟词」→ none
  const action: string = hasAlarmKw ? ACT_ALARM : ACT_REMINDER;
  let schedule: string = 'calendar';
  if (tm.relativeSec > 0) {
    schedule = 'timer';
  } else if (tm.repeat === REPEAT_DAILY || tm.repeat === REPEAT_WEEKLY || tm.repeat === REPEAT_WEEKDAYS || tm.repeat === REPEAT_WEEKENDS) {
    schedule = 'alarm';
  } else if (tm.repeat === REPEAT_MONTHLY) {
    schedule = 'calendar';
  } else {
    schedule = 'calendar';
  }
  const p: ReminderParseResult = {
    action: action, at: tm.at, repeat: tm.repeat, title: title, confirmText: '', confirmJa: '', lang: lang,
    hour: tm.hour, minute: tm.minute, daysOfWeek: tm.daysOfWeek.slice(), monthDay: tm.monthDay,
    relativeSec: tm.relativeSec, schedule: schedule, reason: tm.reason, rawTime: tm.raw
  };
  nlBuildConfirm(p, nowMs);
  return p;
}

/** 纯函数入口：解析一句话 → {action, at, repeat, title, confirmText, ...} */
export function parseReminderText(input: string, nowMs: number = Date.now()): ReminderParseResult {
  return nlParseInternal(nlNormalize(input === undefined || input === null ? '' : input), nowMs);
}

/** 时区/本地日期辅助（测试与文档用）：本地时间 yyyy-mm-dd hh:mm */
export function nlLocalText(ms: number): string {
  const d: Date = new Date(ms);
  return d.getFullYear() + '-' + nlPad2(d.getMonth() + 1) + '-' + nlPad2(d.getDate()) + ' '
    + nlPad2(d.getHours()) + ':' + nlPad2(d.getMinutes());
}
// ===== NL_PURE_END =====


/**
 * 一条由「自然语言提醒」创建的代理提醒记录（files/nl_reminders.json）。
 *
 * 为什么要自己记一份：reminderAgentManager 只有「按 reminderId 取消」，
 * 没有「按标题/时间查」。用户说「取消吃药提醒」「取消明天7点的闹钟」时，
 * 只能靠我们创建时留下的这份索引去匹配 reminderId。**只索引本服务创建的提醒**，
 * 绝不碰 ReminderEdit 的三个固定槽位（通知 id 1001~1003）和 AssistantExt 的旧记录。
 */
export interface NlReminderRecord {
  id: number;
  action: string;
  title: string;
  at: number;
  repeat: string;
  hour: number;
  minute: number;
  daysOfWeek: number[];
  createdAt: number;
}

interface NlReminderFile {
  version?: number;
  records?: NlReminderRecord[];
}

/** NLReminder.handle() 的返回值：既有给气泡/朗读的文案，也有如实的执行结果 */
export interface ReminderHandleResult {
  /** true = 认出了提醒/闹钟/取消指令并已尝试处理（成败看 ok/error）；false = 没解析出可靠时间/不是提醒，confirmText 是追问 */
  handled: boolean;
  ok: boolean;
  action: string;
  at: number | null;
  repeat: string;
  title: string;
  /** 系统返回的 reminderId（失败 / 取消为 -1） */
  reminderId: number;
  /** 本次取消成功的条数 */
  cancelled: number;
  /** 中文：成功确认 / 失败原因 / 追问 */
  confirmText: string;
  /** 日语：成功或失败的台词（不含阿拉伯数字，可直接送 TTS） */
  confirmJa: string;
  /** 失败原因（ok=false 且 handled=true 时非空） */
  error: string;
  reason: string;
}

/** 读整个文本文件（UTF-8），失败直接抛给调用方降级 */
function nlReadTextFile(path: string): string {
  const st = fileIo.statSync(path);
  const buf = new ArrayBuffer(st.size);
  const f = fileIo.openSync(path, fileIo.OpenMode.READ_ONLY);
  try {
    fileIo.readSync(f.fd, buf);
  } finally {
    fileIo.closeSync(f);
  }
  return util.TextDecoder.create('utf-8').decodeToString(new Uint8Array(buf));
}

/** 把 BusinessError 码翻译成人话（与 ReminderEdit.describeError 同一套口径） */
function nlDescribeError(code: number, msg: string): string {
  if (code === 201) {
    return '系统未授予代理提醒权限（201），提醒暂时无法生效。';
  }
  if (code === 1700001) {
    return '系统通知未开启（1700001），提醒不会被弹出来。';
  }
  if (code === 1700002) {
    return '提醒注册被系统拒绝（1700002）。可能是已有提醒占满配额，或「代理提醒」能力尚未授予；'
      + '可到「提醒设置」里清理旧提醒后再试。';
  }
  if (code === 1700003) {
    return '系统里找不到这条提醒（1700003），可能已经被清理或响过了。';
  }
  if (code === 1700004) {
    return '包名 / Ability 名不存在（1700004），wantAgent 指向写错了。';
  }
  if (code === 401) {
    return '提醒参数不合法（401），时间或字段超出范围。';
  }
  return '代理提醒调用失败（code=' + code + '）：' + msg;
}

/**
 * 自然语言提醒/闹钟/日程服务（纯函数解析在文件上半部分；本类负责系统调用与持久化）。
 *
 * 接入（Index.chat，由 Index owner 落代码；本文件不碰 Index）：
 *   1) 在 `IntentRouter.route(clean)` 之前：
 *        if (NLReminder.shouldIntercept(clean)) {
 *          const nr: ReminderHandleResult = await NLReminder.handle(clean, this.ctx);
 *          this.bubbleBi(nr.confirmText, nr.confirmJa);
 *          await this.speakText(nr.confirmJa);
 *          this.report(nr.confirmText);
 *          return;
 *        }
 *   2) `IntentRouter.classify` 里的 REMINDER/ALARM 仍保留（做兜底命中）；若 NLReminder 已接管，
 *      Index 不会再走到 AssistantExt.handleReminder。日程例「下周二下午3点开会」不含提醒词，
 *      由 shouldIntercept() 的「时间+事项」规则识别 —— 这是必须放在 route 之前的原因。
 *
 * 三条硬规矩（沿用 ReminderEdit 的教训）：
 *   1. 失败必须说出来：publishReminder / cancelReminder 失败返回 ok=false + 人话 error，绝不假成功；
 *   2. 不改别人：取消只针对本服务创建的记录；不调用 cancelAllReminders（会误删固定槽位）；
 *   3. 无可靠时间返回 none 并要求确认：不把「今天早上7点（已过）」蒙混成明天。
 */
export class NLReminder {
  static readonly FILE_NAME: string = 'nl_reminders.json';
  private static filesDir: string = '';
  private static records: NlReminderRecord[] = [];
  private static loaded: boolean = false;

  /** 初始化（读 files/nl_reminders.json；Index.aboutToAppear 或页面 aboutToAppear 调用一次） */
  static init(filesDir: string): void {
    if (filesDir.length === 0) {
      return;
    }
    NLReminder.filesDir = filesDir;
    NLReminder.load();
    NLReminder.loaded = true;
  }

  private static ensureLoaded(): void {
    if (!NLReminder.loaded && NLReminder.filesDir.length > 0) {
      NLReminder.load();
      NLReminder.loaded = true;
    }
  }

  private static load(): void {
    NLReminder.records = [];
    const path: string = NLReminder.filesDir + '/' + NLReminder.FILE_NAME;
    let exists: boolean = false;
    try {
      exists = fileIo.accessSync(path);
    } catch (e) {
      exists = false;
    }
    if (!exists) {
      return;
    }
    try {
      const txt: string = nlReadTextFile(path);
      const raw: NlReminderFile = JSON.parse(txt) as NlReminderFile;
      if (raw === null || raw === undefined || raw.records === undefined || raw.records === null) {
        return;
      }
      const src: NlReminderRecord[] = raw.records;
      for (let i = 0; i < src.length; i++) {
        const r: NlReminderRecord = src[i];
        if (r === null || r === undefined) {
          continue;
        }
        const id: number = typeof r.id === 'number' ? r.id : -1;
        if (id < 0) {
          continue;
        }
        const days: number[] = [];
        if (r.daysOfWeek !== undefined && r.daysOfWeek !== null) {
          for (let k = 0; k < r.daysOfWeek.length; k++) {
            const d: number = r.daysOfWeek[k];
            if (typeof d === 'number' && d >= 1 && d <= 7) {
              days.push(d);
            }
          }
        }
        const rec: NlReminderRecord = {
          id: id,
          action: typeof r.action === 'string' ? r.action : ACT_REMINDER,
          title: typeof r.title === 'string' ? r.title : '',
          at: typeof r.at === 'number' ? r.at : 0,
          repeat: typeof r.repeat === 'string' ? r.repeat : REPEAT_NONE,
          hour: typeof r.hour === 'number' ? r.hour : -1,
          minute: typeof r.minute === 'number' ? r.minute : -1,
          daysOfWeek: days,
          createdAt: typeof r.createdAt === 'number' ? r.createdAt : 0
        };
        NLReminder.records.push(rec);
      }
    } catch (e) {
      // 文件坏了不影响使用（顶多丢掉「取消」索引）；不崩、不覆盖用户文件，下次成功创建时重写
      NLReminder.records = [];
    }
  }

  /** 写 files/nl_reminders.json。返回 '' = 成功；否则是人话错误 */
  private static persist(): string {
    if (NLReminder.filesDir.length === 0) {
      return '';
    }
    const payload: NlReminderFile = { version: 1, records: NLReminder.records };
    const json: string = JSON.stringify(payload);
    try {
      const f = fileIo.openSync(NLReminder.filesDir + '/' + NLReminder.FILE_NAME,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
      try {
        fileIo.writeSync(f.fd, json);
      } finally {
        fileIo.closeSync(f);
      }
      return '';
    } catch (e) {
      const err = e as BusinessError;
      return '写 nl_reminders.json 失败：' + err.message;
    }
  }

  /** 纯函数解析入口（不碰系统 API）：{ action, at, repeat, title, confirmText, confirmJa, ... } */
  static parse(text: string, nowMs: number = Date.now()): ReminderParseResult {
    return parseReminderText(text, nowMs);
  }

  /** 这句话是否该由 NLReminder 接管（提醒/闹钟/取消关键词，或「时间 + 事项」命令） */
  static shouldIntercept(text: string, nowMs: number = Date.now()): boolean {
    return nlLooksLikeReminderCommand(text, nowMs);
  }

  /** 当前索引里的提醒（诊断/测试用；返回副本） */
  static listRecords(): NlReminderRecord[] {
    NLReminder.ensureLoaded();
    return NLReminder.records.slice();
  }

  /**
   * 处理一句话：解析 → 创建（reminder/alarm）/ 取消（cancel）/ 追问（none）。
   * 永不抛异常：任何系统错误都折算成 ok=false + 人话 error/confirmText。
   */
  static async handle(text: string, ctx: common.UIAbilityContext, nowMs: number = Date.now()): Promise<ReminderHandleResult> {
    const p: ReminderParseResult = parseReminderText(text, nowMs);
    if (p.action === ACT_NONE) {
      return {
        handled: false, ok: false, action: ACT_NONE, at: null, repeat: REPEAT_NONE, title: p.title,
        reminderId: -1, cancelled: 0, confirmText: p.confirmText, confirmJa: p.confirmJa,
        error: '', reason: p.reason
      };
    }
    try {
      if (ctx !== null && ctx !== undefined && NLReminder.filesDir.length === 0) {
        NLReminder.init(ctx.filesDir);
      }
    } catch (e) {
      /* 拿不到 filesDir 时照常尝试系统调用；只是取消索引不可用 */
    }
    if (p.action === ACT_CANCEL) {
      return await NLReminder.cancelParsed(p);
    }
    return await NLReminder.createParsed(p, ctx);
  }

  /** 按解析结果创建代理提醒（reminder / alarm） */
  private static async createParsed(p: ReminderParseResult, ctx: common.UIAbilityContext): Promise<ReminderHandleResult> {
    const out: ReminderHandleResult = {
      handled: true, ok: false, action: p.action, at: p.at, repeat: p.repeat, title: p.title,
      reminderId: -1, cancelled: 0, confirmText: p.confirmText, confirmJa: p.confirmJa,
      error: '', reason: p.reason
    };
    const ready: boolean = await NLReminder.ensureNotification(ctx);
    if (!ready) {
      out.error = '通知未开启';
      out.confirmText = '通知没开，提醒发不出去。请到系统设置里打开本应用的通知后再试。';
      out.confirmJa = 'つうちがきえてるから、いまはしらせられないわ。';
      out.reason = 'fail:notification';
      return out;
    }
    try {
      const req: reminderAgentManager.ReminderRequest = NLReminder.buildRequest(p);
      const id: number = await reminderAgentManager.publishReminder(req);
      const rec: NlReminderRecord = {
        id: id, action: p.action, title: p.title, at: p.at === null ? 0 : p.at, repeat: p.repeat,
        hour: p.hour, minute: p.minute, daysOfWeek: p.daysOfWeek.slice(), createdAt: Date.now()
      };
      NLReminder.ensureLoaded();
      NLReminder.records.push(rec);
      const saveErr: string = NLReminder.persist();
      out.ok = true;
      out.reminderId = id;
      out.reason = 'published';
      if (saveErr.length > 0) {
        // 提醒已经注册成功；索引写失败只影响「语音取消」，如实告知但不谎报失败
        out.confirmText = p.confirmText + '（' + saveErr + '，之后可能无法用语音取消）';
      }
      DiagLog.write(NLReminder.filesDir, '[nlreminder] published action=' + p.action + ' schedule=' + p.schedule
        + ' repeat=' + p.repeat + ' id=' + id);
      return out;
    } catch (e) {
      const err = e as BusinessError;
      const code: number = err.code === undefined ? 0 : err.code;
      const msg: string = err.message === undefined ? String(e) : err.message;
      out.error = nlDescribeError(code, msg);
      out.confirmText = '没能设上提醒：' + out.error;
      out.confirmJa = 'ごめん、せっていできなかったわ。';
      out.reason = 'fail:publish';
      DiagLog.write(NLReminder.filesDir, '[nlreminder] publish failed code=' + code);
      return out;
    }
  }

  /** 按解析结果取消（只取消本服务创建、记在 nl_reminders.json 里的提醒） */
  private static async cancelParsed(p: ReminderParseResult): Promise<ReminderHandleResult> {
    NLReminder.ensureLoaded();
    const out: ReminderHandleResult = {
      handled: true, ok: false, action: ACT_CANCEL, at: null, repeat: REPEAT_NONE, title: p.title,
      reminderId: -1, cancelled: 0, confirmText: p.confirmText, confirmJa: p.confirmJa,
      error: '', reason: 'cancel:not-found'
    };
    const all: NlReminderRecord[] = NLReminder.records.slice();
    const targets: NlReminderRecord[] = [];
    for (let i = 0; i < all.length; i++) {
      const rec: NlReminderRecord = all[i];
      let hit: boolean = false;
      if (p.title.length > 0) {
        hit = (rec.title.length > 0) &&
          (rec.title.indexOf(p.title) >= 0 || p.title.indexOf(rec.title) >= 0);
      } else if (p.hour >= 0) {
        hit = rec.hour === p.hour && rec.minute === p.minute;
      } else {
        hit = true;
      }
      if (hit) {
        targets.push(rec);
      }
    }
    if (targets.length === 0) {
      out.ok = false;
      out.reason = 'cancel:not-found';
      out.error = '没有找到匹配的提醒';
      if (p.title.length > 0) {
        out.confirmText = '没有找到和「' + p.title + '」有关的提醒。'
          + '我只管用对话设的提醒；固定槽位请到「提醒设置」里改。';
      } else if (p.hour >= 0) {
        out.confirmText = '没有找到 ' + nlPad2(p.hour) + ':' + nlPad2(p.minute) + ' 用对话设的提醒。';
      } else {
        out.confirmText = '现在没有用对话设的提醒可以取消。';
      }
      out.confirmJa = 'みつからなかったよ。';
      return out;
    }
    let cancelled: number = 0;
    let failed: number = 0;
    let lastErr: string = '';
    const remain: NlReminderRecord[] = [];
    for (let i = 0; i < all.length; i++) {
      const rec: NlReminderRecord = all[i];
      if (targets.indexOf(rec) < 0) {
        remain.push(rec);
        continue;
      }
      try {
        await reminderAgentManager.cancelReminder(rec.id);
        cancelled++;
      } catch (e) {
        const err = e as BusinessError;
        if (err.code === 1700003) {
          // 已经不在了（响过/被系统清理）：终态就是「没有它」，按已取消处理
          cancelled++;
        } else {
          failed++;
          lastErr = nlDescribeError(err.code, err.message);
          remain.push(rec);
        }
      }
    }
    NLReminder.records = remain;
    const saveErr: string = NLReminder.persist();
    out.cancelled = cancelled;
    out.ok = failed === 0;
    out.reason = failed === 0 ? 'cancelled' : 'cancel:partial';
    if (failed === 0) {
      out.confirmText = '已取消 ' + cancelled + ' 条提醒。';
      out.confirmJa = 'けしたよ。';
    } else {
      out.error = lastErr;
      out.confirmText = '已取消 ' + cancelled + ' 条，另有 ' + failed + ' 条取消失败：' + lastErr;
      out.confirmJa = 'いくつかは、けせなかったわ。';
    }
    if (saveErr.length > 0) {
      out.confirmText += '（' + saveErr + '）';
    }
    DiagLog.write(NLReminder.filesDir, '[nlreminder] cancel cancelled=' + cancelled + ' failed=' + failed);
    return out;
  }

  /** 从解析结果构造系统代理提醒请求（Timer / Alarm（重复）/ Calendar（一次性或每月）） */
  private static buildRequest(p: ReminderParseResult): reminderAgentManager.ReminderRequest {
    const isAlarm: boolean = p.action === ACT_ALARM;
    const displayTitle: string = p.title.length > 0 ? p.title : (isAlarm ? '起床' : '到时间了');
    const notifTitle: string = isAlarm ? 'LiveTTS · 闹钟' : 'LiveTTS · 提醒';
    if (p.relativeSec > 0) {
      const timer: reminderAgentManager.ReminderRequestTimer = {
        reminderType: reminderAgentManager.ReminderType.REMINDER_TYPE_TIMER,
        triggerTimeInSeconds: p.relativeSec,
        title: notifTitle,
        content: displayTitle,
        // 2101~2103 避开固定槽位 1001~1003 与 AssistantExt 的 2001~2003
        notificationId: 2101,
        slotType: notificationManager.SlotType.SOCIAL_COMMUNICATION,
        ringDuration: 3,
        ringChannel: reminderAgentManager.RingChannel.RING_CHANNEL_ALARM,
        customRingUri: 'ring_custom.wav'
      };
      return timer;
    }
    const repeatAlarm: boolean = p.repeat === REPEAT_DAILY || p.repeat === REPEAT_WEEKLY
      || p.repeat === REPEAT_WEEKDAYS || p.repeat === REPEAT_WEEKENDS;
    if (repeatAlarm) {
      let days: number[] = p.daysOfWeek.slice();
      if (days.length === 0) {
        days = [1, 2, 3, 4, 5, 6, 7];
      }
      const alarm: reminderAgentManager.ReminderRequestAlarm = {
        reminderType: reminderAgentManager.ReminderType.REMINDER_TYPE_ALARM,
        hour: p.hour,
        minute: p.minute,
        daysOfWeek: days,
        title: notifTitle,
        content: displayTitle,
        notificationId: 2102,
        slotType: notificationManager.SlotType.SOCIAL_COMMUNICATION,
        ringDuration: 3,
        ringChannel: reminderAgentManager.RingChannel.RING_CHANNEL_ALARM,
        customRingUri: 'ring_custom.wav'
      };
      return alarm;
    }
    const at: number = p.at === null ? Date.now() + 60000 : p.at;
    const d: Date = new Date(at);
    const cal: reminderAgentManager.ReminderRequestCalendar = {
      reminderType: reminderAgentManager.ReminderType.REMINDER_TYPE_CALENDAR,
      dateTime: {
        year: d.getFullYear(),
        month: d.getMonth() + 1,
        day: d.getDate(),
        hour: d.getHours(),
        minute: d.getMinutes(),
        second: 0
      },
      title: notifTitle,
      content: displayTitle,
      notificationId: 2103,
      slotType: notificationManager.SlotType.SOCIAL_COMMUNICATION,
      ringDuration: 3,
      ringChannel: reminderAgentManager.RingChannel.RING_CHANNEL_ALARM,
      customRingUri: 'ring_custom.wav'
    };
    if (p.repeat === REPEAT_MONTHLY) {
      const months: number[] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
      const days: number[] = [p.monthDay];
      cal.repeatMonths = months;
      cal.repeatDays = days;
    }
    return cal;
  }

  /** 通知是否可用（没开时尝试拉起授权；失败返回 false，由调用方如实报错） */
  private static async ensureNotification(ctx: common.UIAbilityContext): Promise<boolean> {
    try {
      const on: boolean = await notificationManager.isNotificationEnabled();
      if (on) {
        return true;
      }
      if (ctx !== null && ctx !== undefined) {
        await notificationManager.requestEnableNotification(ctx);
      }
      return await notificationManager.isNotificationEnabled();
    } catch (e) {
      return false;
    }
  }
}
