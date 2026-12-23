/**
 * 主动关怀（AI 助手升级第二批）—— 时间/天气感知主动问候 + 随机小事件。
 *
 * 纯 PC 可单测：上半部分 PP_PURE 区间是纯函数（时段/安静时段/去重/状态合并/事件概率与事件池/模板/LLM 格式校验），
 * `_tools/verify-assistant-proactive.mjs` 用 `stripTypeScriptTypes + vm` 直接跑本文件真实源码做行为断言。
 *
 * 对外 API（Index 接入，1~4 行；本服务**不自己播音**，只返回 {textJa,textZh,text,reason,source,...}）：
 *   Proactive.init(filesDir)                                  // aboutToAppear（1 行）
 *   Proactive.setWeatherFetcher(fetcher)                      // cloud flavor 可选注入（见 docs）
 *   Proactive.setLlmGenerator(generator)                      // cloud flavor 可选注入（见 docs）
 *   Proactive.onColdStart(lang) / Proactive.onForeground(lang) // 冷启 / Index.onPageShow
 *   Proactive.startForegroundTimer(() => this.cardLang, (u) => this.showProactive(u))  // onPageShow
 *   Proactive.stopForegroundTimer()                           // Index.onPageHide / aboutToDisappear
 *
 * 规则摘要（详见 docs/ASSISTANT_PROACTIVE.md）：
 *   - 时段：早 05:00–10:59 / 午 11:00–16:59 / 晚 17:00–22:59 / 深夜 23:00–04:59；
 *     同一时段每天最多 1 次（去重 key = 'YYYY-MM-DD|slot'，写 files/proactive.json）。
 *   - 安静时段默认 23:30–07:30（[start,end) 半开区间，可跨午夜）；安静时段内不问候、不随机事件。
 *   - 随机事件：默认低频率（180 分钟冷却、每次 tick 20% 机会、每天最多 2 次，可切中/高），
 *     从事件池取（雨/雪/晴有对应天气事件），排除最近用过的，写 files/proactive.json 去重。
 *   - 天气感知：仅当上层注入 weatherFetcher（cloud flavor 的 Index 用 CloudTools 注入）；
 *     超时（默认 1200ms）/失败/未知天气 → 退回纯时间模板，不阻塞。
 *   - LLM 生成：仅当上层注入 llmGenerator 且配置 llmEnabled；超时（默认 2500ms）/失败/格式不合规
 *     → 退回模板，不阻塞。提示词只带时段与天气类别，不带对话原文/城市名。
 *   - 本文件不 import CloudTools / CloudLlmEngine（cloud 专属能力全部由 Index 注入；商店版零联网路径）。
 */
import { BusinessError } from '@kit.BasicServicesKit';
import { fileIo } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { DiagLog } from './DiagLog';


// ===== PP_PURE_BEGIN =====
// 主动关怀（Proactive）的纯函数部分：时段/安静时段/去重/随机事件/模板/解析。
// 不 import、不读 IO、不读时钟（nowMs 显式传入）—— 闸门直接提取本区间做行为测试。

export const SLOT_MORNING: string = 'morning';
export const SLOT_NOON: string = 'noon';
export const SLOT_EVENING: string = 'evening';
export const SLOT_DEEP_NIGHT: string = 'deep_night';
export const SLOT_EVENT: string = 'event';

export const WEATHER_UNKNOWN: string = 'unknown';
export const WEATHER_RAIN: string = 'rain';
export const WEATHER_SNOW: string = 'snow';
export const WEATHER_SUNNY: string = 'sunny';
export const WEATHER_CLOUDY: string = 'cloudy';

export const TRIGGER_COLD_START: string = 'cold_start';
export const TRIGGER_FOREGROUND: string = 'foreground';
export const TRIGGER_TIMER: string = 'timer';

export const FREQ_LOW: string = 'low';
export const FREQ_MEDIUM: string = 'medium';
export const FREQ_HIGH: string = 'high';

export const SOURCE_TEMPLATE: string = 'template';
export const SOURCE_WEATHER_TEMPLATE: string = 'weather_template';
export const SOURCE_LLM: string = 'llm';
export const SOURCE_EVENT_POOL: string = 'event_pool';

/** 主动关怀配置（持久化在 files/proactive.json 的 config 字段） */
export interface ProactiveConfig {
  greetingEnabled: boolean;
  /** 安静时段起点（HH:MM，含）；默认 23:30 */
  quietStart: string;
  /** 安静时段终点（HH:MM，不含）；默认 7:30。start === end 视为未启用安静时段 */
  quietEnd: string;
  eventEnabled: boolean;
  /** 两次随机事件的最小间隔（分钟） */
  eventIntervalMin: number;
  /** 间隔满足后，每次 tick 触发随机事件的概率（0~1） */
  eventChance: number;
  /** 设置页显示用档位：low / medium / high */
  eventFrequency: string;
  /** 每天随机事件上限 */
  eventMaxPerDay: number;
  /** 天气感知（仅当上层注入 weatherFetcher 才生效；cloud flavor 才注入） */
  weatherEnabled: boolean;
  /** 是否允许用上层注入的 LLM 生成问候（失败/超时自动回落模板） */
  llmEnabled: boolean;
  weatherTimeoutMs: number;
  llmTimeoutMs: number;
}

/** 去重/节流状态（持久化在 files/proactive.json 的 state 字段） */
export interface ProactiveState {
  /** 'YYYY-MM-DD|slot' -> 已问候的时间戳（ms）；同一时段每天最多 1 次 */
  greeted: Record<string, number>;
  /** 上次随机事件时间（ms）；0 = 尚未建立基线 */
  lastEventAt: number;
  /** 随机事件计数所属日期（YYYY-MM-DD） */
  eventDay: string;
  /** 当天已触发随机事件次数 */
  eventCount: number;
  /** 最近触发过的事件 id（避免连续重复；最多保留 5 个） */
  recentEvents: string[];
}

export interface RawProactiveConfig {
  greetingEnabled?: boolean;
  quietStart?: string;
  quietEnd?: string;
  eventEnabled?: boolean;
  eventIntervalMin?: number;
  eventChance?: number;
  eventFrequency?: string;
  eventMaxPerDay?: number;
  weatherEnabled?: boolean;
  llmEnabled?: boolean;
  weatherTimeoutMs?: number;
  llmTimeoutMs?: number;
}

export interface RawProactiveState {
  greeted?: Record<string, number>;
  lastEventAt?: number;
  eventDay?: string;
  eventCount?: number;
  recentEvents?: string[];
}

/** 模板句：ja 供日语角色卡 TTS；zh 供中文卡 TTS 与气泡主行 */
export interface ProactiveLine {
  ja: string;
  zh: string;
}

export interface ProactiveWeatherInfo {
  /** rain / snow / sunny / cloudy / unknown */
  kind: string;
}

export interface ProactiveEventDef {
  id: string;
  ja: string;
  zh: string;
  /** 仅在匹配的天气下才出现；'' = 任意天气 */
  weather?: string;
}

/** 服务对外输出（上层用它显示气泡 + 朗读；本服务从不自己播音） */
export interface ProactiveUtterance {
  /** 'greeting' | 'event' */
  kind: string;
  /** 'morning' | 'noon' | 'evening' | 'deep_night' | 'event' */
  slot: string;
  /** 日语台词（可送 ja 卡 TTS） */
  textJa: string;
  /** 中文台词（可送 zh 卡 TTS / 气泡中文行） */
  textZh: string;
  /** 按角色语言选出的主台词：ja 卡 = textJa，zh 卡 = textZh */
  text: string;
  /** 'ja' | 'zh' */
  lang: string;
  /** 触发原因：'cold_start:morning' / 'foreground:noon' / 'timer:evening' / 'event:water' */
  reason: string;
  /** 'template' | 'weather_template' | 'llm' | 'event_pool' */
  source: string;
  /** rain / snow / sunny / cloudy / unknown */
  weather: string;
  at: number;
  /** 随机事件 id；问候为空串 */
  eventId: string;
}

function ppPad2(n: number): string {
  return n < 10 ? ('0' + n) : ('' + n);
}

function ppHasKana(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c: number = s.charCodeAt(i);
    if ((c >= 0x3041 && c <= 0x3096) || (c >= 0x30A1 && c <= 0x30FA)) {
      return true;
    }
  }
  return false;
}

/** 角色语言归一：只区分 ja / zh（other → zh） */
export function proactiveNormalizeLang(lang: string): string {
  return lang === 'ja' ? 'ja' : 'zh';
}

export function proactiveDefaultConfig(): ProactiveConfig {
  return {
    greetingEnabled: true,
    quietStart: '23:30',
    quietEnd: '7:30',
    eventEnabled: true,
    eventIntervalMin: 180,
    eventChance: 0.2,
    eventFrequency: FREQ_LOW,
    eventMaxPerDay: 2,
    weatherEnabled: true,
    llmEnabled: true,
    weatherTimeoutMs: 1200,
    llmTimeoutMs: 2500
  };
}

export function proactiveDefaultState(): ProactiveState {
  return { greeted: {}, lastEventAt: 0, eventDay: '', eventCount: 0, recentEvents: [] };
}

/** 'HH:MM' / 'H:MM' → 两位补零 'HH:MM'；非法返回 '' */
export function proactiveNormalizeHHMM(raw: string): string {
  if (raw === undefined || raw === null) {
    return '';
  }
  const m: RegExpExecArray | null = /^([0-9]{1,2}):([0-9]{2})$/.exec(raw.trim());
  if (m === null) {
    return '';
  }
  const h: number = parseInt(m[1], 10);
  const mi: number = parseInt(m[2], 10);
  if (h < 0 || h > 23 || mi < 0 || mi > 59) {
    return '';
  }
  return ppPad2(h) + ':' + ppPad2(mi);
}

/** 用户改安静时段：返回 '' = 成功；否则错误文案（start === end 视为无效：安静时段必须跨一段明确时间） */
export function proactiveValidateQuiet(startRaw: string, endRaw: string): string {
  const s: string = proactiveNormalizeHHMM(startRaw);
  const e: string = proactiveNormalizeHHMM(endRaw);
  if (s.length === 0 || e.length === 0) {
    return '时间格式应为 HH:MM（例如 23:30 / 07:30）';
  }
  if (s === e) {
    return '安静时段的开始和结束不能相同';
  }
  return '';
}

/** 某时刻的本地分钟数 0..1439 */
export function proactiveMinuteOfDay(ms: number): number {
  const d: Date = new Date(ms);
  return d.getHours() * 60 + d.getMinutes();
}

/** 时段：早 05:00–10:59 / 午 11:00–16:59 / 晚 17:00–22:59 / 深夜 23:00–04:59 */
export function proactiveSlotOfHour(hour: number): string {
  if (hour >= 5 && hour < 11) {
    return SLOT_MORNING;
  }
  if (hour >= 11 && hour < 17) {
    return SLOT_NOON;
  }
  if (hour >= 17 && hour < 23) {
    return SLOT_EVENING;
  }
  return SLOT_DEEP_NIGHT;
}

export function proactiveSlotOfMs(ms: number): string {
  return proactiveSlotOfHour(new Date(ms).getHours());
}

export function proactiveSlotLabelZh(slot: string): string {
  if (slot === SLOT_MORNING) {
    return '早上';
  }
  if (slot === SLOT_NOON) {
    return '中午';
  }
  if (slot === SLOT_EVENING) {
    return '晚上';
  }
  if (slot === SLOT_DEEP_NIGHT) {
    return '深夜';
  }
  return '现在';
}

/** 安静时段：[start, end) 半开区间，支持跨午夜（23:30–07:30）。 */
export function proactiveIsQuiet(minuteOfDay: number, startRaw: string, endRaw: string): boolean {
  const sStr: string = proactiveNormalizeHHMM(startRaw);
  const eStr: string = proactiveNormalizeHHMM(endRaw);
  if (sStr.length === 0 || eStr.length === 0) {
    return false;
  }
  const s: number = parseInt(sStr.substring(0, 2), 10) * 60 + parseInt(sStr.substring(3, 5), 10);
  const e: number = parseInt(eStr.substring(0, 2), 10) * 60 + parseInt(eStr.substring(3, 5), 10);
  if (s === e) {
    return false;
  }
  const m: number = ((minuteOfDay % 1440) + 1440) % 1440;
  if (s < e) {
    return m >= s && m < e;
  }
  return m >= s || m < e;
}

/** 本地日期 key：YYYY-MM-DD */
export function proactiveDateKey(ms: number): string {
  const d: Date = new Date(ms);
  return d.getFullYear() + '-' + ppPad2(d.getMonth() + 1) + '-' + ppPad2(d.getDate());
}

/** 去重 key：'YYYY-MM-DD|slot'（同一时段每天最多 1 次） */
export function proactiveGreetingKey(ms: number, slot: string): string {
  return proactiveDateKey(ms) + '|' + slot;
}

export function proactiveAlreadyGreeted(state: ProactiveState, ms: number, slot: string): boolean {
  const key: string = proactiveGreetingKey(ms, slot);
  return state.greeted[key] !== undefined;
}

/** 只保留最近 keepDays 天（含今天）的问候记录，避免文件无限增长 */
export function proactivePruneGreeted(state: ProactiveState, nowMs: number, keepDays: number): void {
  const days: number = keepDays < 1 ? 1 : keepDays;
  const cutoff: string = proactiveDateKey(nowMs - (days - 1) * 86400000);
  const keys: string[] = Object.keys(state.greeted);
  const kept: Record<string, number> = {};
  for (let i = 0; i < keys.length; i++) {
    const k: string = keys[i];
    if (k.length >= 10 && k.substring(0, 10) >= cutoff) {
      kept[k] = state.greeted[k];
    }
  }
  state.greeted = kept;
}

/** 标记某时段今天已问候（同时清理过期记录） */
export function proactiveMarkGreeted(state: ProactiveState, ms: number, slot: string): void {
  state.greeted[proactiveGreetingKey(ms, slot)] = ms;
  proactivePruneGreeted(state, ms, 8);
}

export function proactiveClearDayGreetings(state: ProactiveState, ms: number): void {
  const day: string = proactiveDateKey(ms) + '|';
  const keys: string[] = Object.keys(state.greeted);
  const kept: Record<string, number> = {};
  for (let i = 0; i < keys.length; i++) {
    const k: string = keys[i];
    if (k.indexOf(day) !== 0) {
      kept[k] = state.greeted[k];
    }
  }
  state.greeted = kept;
}

// ---------------- 随机事件档位 / 节流 ----------------

/** 把档位预设写到 cfg（low=低频率：180 分钟冷却 + 20% 机会 + 每天最多 2 次） */
export function proactiveApplyFrequency(cfg: ProactiveConfig, levelRaw: string): boolean {
  const level: string = levelRaw === undefined || levelRaw === null ? '' : levelRaw.trim().toLowerCase();
  if (level === FREQ_LOW) {
    cfg.eventFrequency = FREQ_LOW;
    cfg.eventIntervalMin = 180;
    cfg.eventChance = 0.2;
    cfg.eventMaxPerDay = 2;
    return true;
  }
  if (level === FREQ_MEDIUM) {
    cfg.eventFrequency = FREQ_MEDIUM;
    cfg.eventIntervalMin = 90;
    cfg.eventChance = 0.3;
    cfg.eventMaxPerDay = 3;
    return true;
  }
  if (level === FREQ_HIGH) {
    cfg.eventFrequency = FREQ_HIGH;
    cfg.eventIntervalMin = 30;
    cfg.eventChance = 0.5;
    cfg.eventMaxPerDay = 4;
    return true;
  }
  return false;
}

export function proactiveFrequencyLabel(level: string): string {
  if (level === FREQ_MEDIUM) {
    return '中：至少间隔 90 分钟，约 30% 机会，每天最多 3 次';
  }
  if (level === FREQ_HIGH) {
    return '高：至少间隔 30 分钟，约 50% 机会，每天最多 4 次';
  }
  return '低（默认）：至少间隔 180 分钟，约 20% 机会，每天最多 2 次';
}

/** 冷却是否已过（lastEventAt<=0 表示尚无基线 → false，由服务首次调用时写入基线） */
export function proactiveEventCooldownOk(state: ProactiveState, cfg: ProactiveConfig, nowMs: number): boolean {
  if (state.lastEventAt <= 0) {
    return false;
  }
  return nowMs - state.lastEventAt >= cfg.eventIntervalMin * 60000;
}

/** 当日是否已达随机事件上限（跨天按 0 计） */
export function proactiveEventCapReached(state: ProactiveState, cfg: ProactiveConfig, nowMs: number): boolean {
  const today: string = proactiveDateKey(nowMs);
  if (state.eventDay !== today) {
    return false;
  }
  return state.eventCount >= cfg.eventMaxPerDay;
}

/** 本 tick 是否触发随机事件：开关 → 每日上限 → 冷却 → 概率（rngValue 由调用方注入） */
export function proactiveRollEvent(cfg: ProactiveConfig, state: ProactiveState, nowMs: number, rngValue: number): boolean {
  if (!cfg.eventEnabled) {
    return false;
  }
  if (proactiveEventCapReached(state, cfg, nowMs)) {
    return false;
  }
  if (!proactiveEventCooldownOk(state, cfg, nowMs)) {
    return false;
  }
  if (rngValue < 0 || rngValue >= 1) {
    return false;
  }
  return rngValue < cfg.eventChance;
}

/** 记一次随机事件（服务在真正产出 utterance 前调用） */
export function proactiveConsumeEvent(state: ProactiveState, nowMs: number, eventId: string): void {
  const today: string = proactiveDateKey(nowMs);
  if (state.eventDay !== today) {
    state.eventDay = today;
    state.eventCount = 1;
  } else {
    state.eventCount += 1;
  }
  state.lastEventAt = nowMs;
  state.recentEvents.push(eventId);
  while (state.recentEvents.length > 5) {
    state.recentEvents.shift();
  }
}

// ---------------- 模板句（ja + zh） ----------------

export const PP_GREETINGS: Record<string, ProactiveLine[]> = {
  'morning': [
    { ja: 'おはよう。今日もいい一日にしようね。', zh: '早上好，今天也一起加油吧。' },
    { ja: 'おはよう。ちゃんと眠れた？', zh: '早上好，睡得好吗？' },
    { ja: 'おはよう。朝ごはん、抜かないでね。', zh: '早上好，别不吃早饭哦。' }
  ],
  'noon': [
    { ja: 'お昼だね。少し休んで、ちゃんとごはん食べた？', zh: '中午啦，休息一下，好好吃饭了吗？' },
    { ja: 'こんにちは。午後も無理しすぎないでね。', zh: '下午好，下午也别太勉强自己哦。' },
    { ja: 'お昼の時間だよ。ちょっと一息つこうか。', zh: '到午休时间啦，稍微歇一会儿吧。' }
  ],
  'evening': [
    { ja: 'おつかれさま。今日も一日、よくがんばったね。', zh: '辛苦啦，今天也努力了一整天呢。' },
    { ja: 'こんばんは。今日はどんな一日だった？', zh: '晚上好，今天过得怎么样？' },
    { ja: '夕方だね。そろそろ一息ついてもいいんじゃない？', zh: '到傍晚了，差不多可以歇一歇了吧？' }
  ],
  'deep_night': [
    { ja: 'こんばんは。まだ起きてるの？早く休んでね。', zh: '晚上好，还没睡吗？早点休息哦。' },
    { ja: '夜更かしはダメだよ。ちゃんと休もうね。', zh: '别熬夜啦，好好休息吧。' },
    { ja: '静かな夜だね。おやすみ、また明日。', zh: '安静的夜晚呢，晚安，明天见。' }
  ]
};

export const PP_WEATHER_ADDONS: Record<string, ProactiveLine> = {
  'rain': { ja: '外は雨みたい。傘、忘れないでね。', zh: '外面好像在下雨，别忘了带伞。' },
  'snow': { ja: '雪が降ってるみたい。あたたかくしてね。', zh: '好像在下雪，注意保暖哦。' },
  'sunny': { ja: '今日はいいお天気みたいだね。', zh: '今天天气好像不错呢。' },
  'cloudy': { ja: '空はちょっと曇ってるみたい。', zh: '外面好像有点阴天。' }
};

export const PP_EVENTS: ProactiveEventDef[] = [
  { id: 'water', ja: '突然だけど、ちゃんとお水飲んでる？', zh: '突然想问你…今天有没有好好喝水？' },
  { id: 'stretch', ja: 'ねえ、ちょっと肩を回してみない？', zh: '要不要稍微活动一下肩膀？' },
  { id: 'eyes', ja: '画面、見すぎてない？ちょっと目を休めようね。', zh: '盯屏幕太久了吧？让眼睛休息一下嘛。' },
  { id: 'sweet', ja: '何か甘いもの、食べたくなっちゃった。', zh: '突然有点想吃甜的了…' },
  { id: 'music', ja: 'ねえ、今どんな音楽が好きなの？', zh: '突然想问你，最近喜欢听什么歌？' },
  { id: 'miss', ja: 'ふと、あなたのことを考えてた。', zh: '突然想起你了…' },
  { id: 'breathe', ja: '一緒に、ひとつ深呼吸しよっか。', zh: '一起深呼吸一下吧。' },
  { id: 'sky_color', ja: '今の空、どんな色？', zh: '现在的天空是什么颜色的？' },
  { id: 'rain_window', ja: '窓の外、雨みたいだね。', zh: '窗外好像下雨了？', weather: 'rain' },
  { id: 'snow_window', ja: '外、雪みたいだよ。', zh: '外面好像下雪了？', weather: 'snow' },
  { id: 'sunny_sky', ja: '今日はお日さまが出てるみたい。', zh: '外面好像出太阳了，心情也会变好吧？', weather: 'sunny' }
];

export function proactiveGreetingTemplates(slot: string): ProactiveLine[] {
  const lines: ProactiveLine[] | undefined = PP_GREETINGS[slot];
  return lines === undefined ? PP_GREETINGS[SLOT_MORNING] : lines;
}

/** 给模板挑一句（rngValue 由调用方注入 0..1） */
export function proactivePickLine(lines: ProactiveLine[], rngValue: number): ProactiveLine {
  let idx: number = Math.floor(rngValue * lines.length);
  if (idx < 0 || idx !== idx) {
    idx = 0;
  }
  if (idx >= lines.length) {
    idx = lines.length - 1;
  }
  return lines[idx];
}

export function proactiveWeatherAddon(kind: string): ProactiveLine | null {
  const line: ProactiveLine | undefined = PP_WEATHER_ADDONS[kind];
  return line === undefined ? null : line;
}

export function proactiveEventById(id: string): ProactiveEventDef | null {
  for (let i = 0; i < PP_EVENTS.length; i++) {
    if (PP_EVENTS[i].id === id) {
      return PP_EVENTS[i];
    }
  }
  return null;
}

/** 从天气文案（CloudTools 的中文结果等）归类；认不出 → unknown */
export function proactiveWeatherKindFromText(text: string): string {
  const s: string = (text === undefined || text === null) ? '' : text.toLowerCase();
  if (s.length === 0) {
    return WEATHER_UNKNOWN;
  }
  if (/雪|snow/.test(s)) {
    return WEATHER_SNOW;
  }
  if (/雨|雷|rain|shower|drizzle/.test(s)) {
    return WEATHER_RAIN;
  }
  if (/晴|clear|sunny/.test(s)) {
    return WEATHER_SUNNY;
  }
  if (/云|雲|阴|陰|昙|くもり|曇|cloud|overcast/.test(s)) {
    return WEATHER_CLOUDY;
  }
  return WEATHER_UNKNOWN;
}

/** 按天气与最近触发记录挑一个事件 id（先排除最近用过的；全是最近的就放开） */
export function proactivePickEvent(weatherKind: string, recentEvents: string[], rngValue: number): string {
  const usable: ProactiveEventDef[] = [];
  for (let i = 0; i < PP_EVENTS.length; i++) {
    const def: ProactiveEventDef = PP_EVENTS[i];
    const w: string = def.weather === undefined ? '' : def.weather;
    if (w.length > 0 && w !== weatherKind) {
      continue;
    }
    usable.push(def);
  }
  const fresh: ProactiveEventDef[] = [];
  for (let i = 0; i < usable.length; i++) {
    if (recentEvents.indexOf(usable[i].id) < 0) {
      fresh.push(usable[i]);
    }
  }
  const pool: ProactiveEventDef[] = fresh.length > 0 ? fresh : usable;
  if (pool.length === 0) {
    return '';
  }
  let idx: number = Math.floor(rngValue * pool.length);
  if (idx < 0 || idx !== idx) {
    idx = 0;
  }
  if (idx >= pool.length) {
    idx = pool.length - 1;
  }
  return pool[idx].id;
}

/** 解析 LLM 返回的「日本語|||中文」；不合规返回 null（→ 调用方回落模板） */
export function proactiveParseBiLine(raw: string): ProactiveLine | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  const text: string = raw.trim();
  if (text.length === 0) {
    return null;
  }
  const parts: string[] = text.split('|||');
  if (parts.length < 2) {
    return null;
  }
  const ja: string = parts[0].trim();
  const zh: string = parts[1].trim();
  if (ja.length === 0 || zh.length === 0) {
    return null;
  }
  if (ja.length > 100 || zh.length > 140) {
    return null;
  }
  if (/[\r\n]/.test(ja) || /[\r\n]/.test(zh)) {
    return null;
  }
  if (!ppHasKana(ja)) {
    return null;
  }
  // 端侧 G2P 会吞掉阿拉伯数字：LLM 的日语台词带数字直接判不合规，回落模板
  if (/[0-9０-９]/.test(ja)) {
    return null;
  }
  return { ja: ja, zh: zh };
}

/** LLM 提示词（只带时段与天气类别，不带用户对话/城市名/隐私） */
export function proactiveBuildPrompt(slot: string, weatherKind: string): string {
  let weatherZh: string = '未知（不要编造天气）';
  if (weatherKind === WEATHER_RAIN) {
    weatherZh = '下雨';
  } else if (weatherKind === WEATHER_SNOW) {
    weatherZh = '下雪';
  } else if (weatherKind === WEATHER_SUNNY) {
    weatherZh = '晴';
  } else if (weatherKind === WEATHER_CLOUDY) {
    weatherZh = '多云/阴';
  }
  return '你是角色本人。现在是' + proactiveSlotLabelZh(slot) + '，天气：' + weatherZh + '。'
    + '请主动对用户说一句简短、自然、符合角色语气的关心话。'
    + '只输出一行，格式必须是：日语台词|||简体中文翻译。'
    + '不要引号、不要解释；日语必须含假名，不要出现阿拉伯数字或英文。';
}

// ---------------- 状态/配置容错合并 ----------------

export function proactiveMergeConfig(raw: RawProactiveConfig | null): ProactiveConfig {
  const cfg: ProactiveConfig = proactiveDefaultConfig();
  if (raw === null || raw === undefined) {
    return cfg;
  }
  if (typeof raw.greetingEnabled === 'boolean') {
    cfg.greetingEnabled = raw.greetingEnabled;
  }
  if (typeof raw.quietStart === 'string') {
    const s: string = proactiveNormalizeHHMM(raw.quietStart);
    if (s.length > 0) {
      cfg.quietStart = s;
    }
  }
  if (typeof raw.quietEnd === 'string') {
    const e: string = proactiveNormalizeHHMM(raw.quietEnd);
    if (e.length > 0) {
      cfg.quietEnd = e;
    }
  }
  if (cfg.quietStart === cfg.quietEnd) {
    cfg.quietStart = '23:30';
    cfg.quietEnd = '7:30';
  }
  if (typeof raw.eventEnabled === 'boolean') {
    cfg.eventEnabled = raw.eventEnabled;
  }
  if (typeof raw.eventIntervalMin === 'number' && raw.eventIntervalMin >= 5 && raw.eventIntervalMin <= 1440) {
    cfg.eventIntervalMin = Math.round(raw.eventIntervalMin);
  }
  if (typeof raw.eventChance === 'number' && raw.eventChance >= 0 && raw.eventChance <= 1) {
    cfg.eventChance = raw.eventChance;
  }
  if (typeof raw.eventFrequency === 'string'
    && (raw.eventFrequency === FREQ_LOW || raw.eventFrequency === FREQ_MEDIUM || raw.eventFrequency === FREQ_HIGH)) {
    cfg.eventFrequency = raw.eventFrequency;
  }
  if (typeof raw.eventMaxPerDay === 'number' && raw.eventMaxPerDay >= 1 && raw.eventMaxPerDay <= 20) {
    cfg.eventMaxPerDay = Math.round(raw.eventMaxPerDay);
  }
  if (typeof raw.weatherEnabled === 'boolean') {
    cfg.weatherEnabled = raw.weatherEnabled;
  }
  if (typeof raw.llmEnabled === 'boolean') {
    cfg.llmEnabled = raw.llmEnabled;
  }
  if (typeof raw.weatherTimeoutMs === 'number' && raw.weatherTimeoutMs >= 100 && raw.weatherTimeoutMs <= 10000) {
    cfg.weatherTimeoutMs = Math.round(raw.weatherTimeoutMs);
  }
  if (typeof raw.llmTimeoutMs === 'number' && raw.llmTimeoutMs >= 200 && raw.llmTimeoutMs <= 15000) {
    cfg.llmTimeoutMs = Math.round(raw.llmTimeoutMs);
  }
  return cfg;
}

export function proactiveMergeState(raw: RawProactiveState | null): ProactiveState {
  const st: ProactiveState = proactiveDefaultState();
  if (raw === null || raw === undefined) {
    return st;
  }
  if (raw.greeted !== undefined && raw.greeted !== null && typeof raw.greeted === 'object') {
    const keys: string[] = Object.keys(raw.greeted);
    let kept: number = 0;
    for (let i = 0; i < keys.length && kept < 128; i++) {
      const k: string = keys[i];
      const v: number = raw.greeted[k];
      if (k.length >= 10 && typeof v === 'number' && v > 0) {
        st.greeted[k] = v;
        kept++;
      }
    }
  }
  if (typeof raw.lastEventAt === 'number' && raw.lastEventAt >= 0) {
    st.lastEventAt = raw.lastEventAt;
  }
  if (typeof raw.eventDay === 'string') {
    st.eventDay = raw.eventDay;
  }
  if (typeof raw.eventCount === 'number' && raw.eventCount >= 0) {
    st.eventCount = Math.floor(raw.eventCount);
  }
  if (raw.recentEvents !== undefined && raw.recentEvents !== null) {
    for (let i = 0; i < raw.recentEvents.length && i < 8; i++) {
      if (typeof raw.recentEvents[i] === 'string') {
        st.recentEvents.push(raw.recentEvents[i]);
      }
    }
    while (st.recentEvents.length > 5) {
      st.recentEvents.shift();
    }
  }
  return st;
}

/**
 * 给测试/诊断用的纯决策模拟：在给定状态上判断此刻是否应该问候。
 * 返回 '' = 可以问候（或需要发给上层）；否则返回跳过原因：
 * 'disabled' | 'busy' | 'quiet' | 'already_greeted'。
 */
export function proactiveGreetingSkipReason(cfg: ProactiveConfig, state: ProactiveState, nowMs: number, busy: boolean): string {
  if (!cfg.greetingEnabled) {
    return 'disabled';
  }
  if (busy) {
    return 'busy';
  }
  const slot: string = proactiveSlotOfMs(nowMs);
  if (proactiveIsQuiet(proactiveMinuteOfDay(nowMs), cfg.quietStart, cfg.quietEnd)) {
    return 'quiet';
  }
  if (proactiveAlreadyGreeted(state, nowMs, slot)) {
    return 'already_greeted';
  }
  return '';
}
// ===== PP_PURE_END =====


/** 天气注入：由 Index 在 cloud flavor 下用 CloudTools.executeToolCall('weather', …) 的结果接上 */
export type ProactiveWeatherFetcher = () => Promise<ProactiveWeatherInfo | null>;
/** LLM 生成注入：返回「日本語|||中文」一行；由 Index 在 cloud flavor 下接 CloudLlmEngine（可选） */
export type ProactiveLlmGenerator = (prompt: string) => Promise<string | null>;
export type ProactiveLangProvider = () => string;
export type ProactiveSink = (u: ProactiveUtterance) => void;

interface ProactiveFile {
  version: number;
  config: ProactiveConfig;
  state: ProactiveState;
}

interface RawProactiveFile {
  version?: number;
  config?: RawProactiveConfig;
  state?: RawProactiveState;
}

/** 读文件（UTF-8），失败直接抛给调用方降级 */
function ppReadTextFile(path: string): string {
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

/**
 * 主动关怀服务（AI 助手升级第二批）—— 时间/天气感知问候 + 随机小事件。
 *
 * 触发（由 Index 宿主调用；本服务不自己播音，只返回台词）：
 *   - 冷启：Proactive.onColdStart(lang)（或等价 greet('cold_start', lang)）→ ProactiveUtterance | null
 *   - 回前台：Proactive.onForeground(lang)（Index.onPageShow）
 *   - 定时：Proactive.startForegroundTimer(() => this.cardLang, u => this.showProactive(u))（Index.onPageShow），
 *           Proactive.stopForegroundTimer()（Index.onPageHide / aboutToDisappear）
 *   - 内部 tick(60s)：先尝试问候（跨时段时同一天可再问候一次），否则按概率/间隔试随机事件。
 *
 * 规则（详见 docs/ASSISTANT_PROACTIVE.md）：
 *   - 每时段（早 5–11 / 午 11–17 / 晚 17–23 / 深夜 23–5）每天最多 1 次；key 写 files/proactive.json。
 *   - 安静时段默认 23:30–07:30（[start, end)），可配；安静时段内不问候、不触发随机事件。
 *   - 随机事件：默认低频率（冷却 180 分钟、每次 tick 20% 机会、每天最多 2 次）；写 files/proactive.json 去重。
 *   - 天气：只有上层注入了 weatherFetcher 才会查；超时（默认 1200ms）/失败/关闭天气感知 → 退回纯时间模板。
 *   - LLM：只有上层注入了 llmGenerator 才会调；超时（默认 2500ms）/失败/格式不合规 → 退回模板。
 *     本文件**不 import CloudTools / CloudLlmEngine**（store flavor 无联网代码路径，verify-cloud-tools 只允许
 *     Index / CloudToolsSettings / CloudLlmEngine 引用 CloudTools）。
 *   - 并发：busy 门 + 「先占坑再 await」——冷启/回前台/定时同时触发也只有一次能产出。
 *   - 隐私：日志只记 slot/trigger/source/weather/eventId，不记台词正文；LLM 提示词只带时段与天气类别。
 */
export class Proactive {
  static readonly FILE_NAME: string = 'proactive.json';
  private static filesDir: string = '';
  private static loaded: boolean = false;
  private static config: ProactiveConfig = proactiveDefaultConfig();
  private static state: ProactiveState = proactiveDefaultState();
  private static weatherFetcher: ProactiveWeatherFetcher | null = null;
  private static llmGenerator: ProactiveLlmGenerator | null = null;
  private static rng: () => number = (): number => Math.random();
  private static busy: boolean = false;
  private static timerId: number = -1;
  private static timerTick: (() => void) | null = null;

  /** 初始化（读 files/proactive.json；文件不存在用默认值，坏 JSON 退回默认值不崩） */
  static init(filesDir: string): void {
    if (filesDir.length === 0) {
      return;
    }
    Proactive.filesDir = filesDir;
    Proactive.load();
    Proactive.loaded = true;
  }

  private static ensureLoaded(): void {
    if (!Proactive.loaded && Proactive.filesDir.length > 0) {
      Proactive.load();
      Proactive.loaded = true;
    }
  }

  private static load(): void {
    Proactive.config = proactiveDefaultConfig();
    Proactive.state = proactiveDefaultState();
    const path: string = Proactive.filesDir + '/' + Proactive.FILE_NAME;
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
      const txt: string = ppReadTextFile(path);
      const raw: RawProactiveFile = JSON.parse(txt) as RawProactiveFile;
      if (raw === null || raw === undefined) {
        return;
      }
      const cfgRaw: RawProactiveConfig | undefined = raw.config;
      const stRaw: RawProactiveState | undefined = raw.state;
      Proactive.config = proactiveMergeConfig(cfgRaw === undefined ? null : cfgRaw);
      Proactive.state = proactiveMergeState(stRaw === undefined ? null : stRaw);
    } catch (e) {
      Proactive.config = proactiveDefaultConfig();
      Proactive.state = proactiveDefaultState();
    }
  }

  private static persist(): void {
    if (Proactive.filesDir.length === 0) {
      return;
    }
    const payload: ProactiveFile = { version: 1, config: Proactive.config, state: Proactive.state };
    try {
      const json: string = JSON.stringify(payload);
      const f = fileIo.openSync(Proactive.filesDir + '/' + Proactive.FILE_NAME,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
      try {
        fileIo.writeSync(f.fd, json);
      } finally {
        fileIo.closeSync(f);
      }
    } catch (e) {
      const err = e as BusinessError;
      // 写失败不打断本次问候（内存里的去重仍生效）；留一条诊断但不记台词
      DiagLog.write(Proactive.filesDir, '[proactive] persist failed: ' + err.message);
    }
  }

  // ---- 配置读写（设置页 pages/ProactiveSettings.ets 使用） ----

  static getConfig(): ProactiveConfig {
    Proactive.ensureLoaded();
    const c: ProactiveConfig = Proactive.config;
    return {
      greetingEnabled: c.greetingEnabled, quietStart: c.quietStart, quietEnd: c.quietEnd,
      eventEnabled: c.eventEnabled, eventIntervalMin: c.eventIntervalMin, eventChance: c.eventChance,
      eventFrequency: c.eventFrequency, eventMaxPerDay: c.eventMaxPerDay, weatherEnabled: c.weatherEnabled,
      llmEnabled: c.llmEnabled, weatherTimeoutMs: c.weatherTimeoutMs, llmTimeoutMs: c.llmTimeoutMs
    };
  }

  static setGreetingEnabled(on: boolean): boolean {
    Proactive.ensureLoaded();
    Proactive.config.greetingEnabled = on;
    Proactive.persist();
    return true;
  }

  /** 设置安静时段（HH:MM）。返回 '' = 成功；否则是错误文案（页面原样展示） */
  static setQuietHours(startRaw: string, endRaw: string): string {
    Proactive.ensureLoaded();
    const err: string = proactiveValidateQuiet(startRaw, endRaw);
    if (err.length > 0) {
      return err;
    }
    Proactive.config.quietStart = proactiveNormalizeHHMM(startRaw);
    Proactive.config.quietEnd = proactiveNormalizeHHMM(endRaw);
    Proactive.persist();
    return '';
  }

  static setEventEnabled(on: boolean): boolean {
    Proactive.ensureLoaded();
    Proactive.config.eventEnabled = on;
    Proactive.persist();
    return true;
  }

  /** 随机事件频率档位：low / medium / high；未知档位返回 false 不改配置 */
  static setEventFrequency(level: string): boolean {
    Proactive.ensureLoaded();
    const ok: boolean = proactiveApplyFrequency(Proactive.config, level);
    if (!ok) {
      return false;
    }
    Proactive.persist();
    return true;
  }

  static setWeatherEnabled(on: boolean): boolean {
    Proactive.ensureLoaded();
    Proactive.config.weatherEnabled = on;
    Proactive.persist();
    return true;
  }

  static setLlmEnabled(on: boolean): boolean {
    Proactive.ensureLoaded();
    Proactive.config.llmEnabled = on;
    Proactive.persist();
    return true;
  }

  /** 清掉「今天」的问候去重（方便设置页/调试重试；不影响历史其它日期） */
  static clearTodayGreetings(nowMs: number = Date.now()): void {
    Proactive.ensureLoaded();
    proactiveClearDayGreetings(Proactive.state, nowMs);
    Proactive.persist();
  }

  /** 今天已问候过的时段数（设置页状态展示用） */
  static greetedTodayCount(nowMs: number = Date.now()): number {
    Proactive.ensureLoaded();
    const prefix: string = proactiveDateKey(nowMs) + '|';
    const keys: string[] = Object.keys(Proactive.state.greeted);
    let n: number = 0;
    for (let i = 0; i < keys.length; i++) {
      if (keys[i].indexOf(prefix) === 0) {
        n++;
      }
    }
    return n;
  }

  // ---- 依赖注入（Index 接线；测试可注入 mock） ----

  static setWeatherFetcher(fetcher: ProactiveWeatherFetcher | null): void {
    Proactive.weatherFetcher = fetcher;
  }

  static setLlmGenerator(generator: ProactiveLlmGenerator | null): void {
    Proactive.llmGenerator = generator;
  }

  static setRandom(rng: (() => number) | null): void {
    Proactive.rng = rng === null ? (): number => Math.random() : rng;
  }

  /** 把 CloudTools 的天气结果（ok + 中文文案）转成天气类别；失败/认不出返回 null */
  static weatherFromSummary(ok: boolean, text: string): ProactiveWeatherInfo | null {
    if (!ok) {
      return null;
    }
    const kind: string = proactiveWeatherKindFromText(text);
    if (kind === WEATHER_UNKNOWN) {
      return null;
    }
    return { kind: kind };
  }

  // ---- 主动问候 / 随机事件 ----

  /** 冷启触发（Index 在宿主 Web 就绪后调用一次；与回前台共用去重） */
  static async onColdStart(lang: string, nowMs: number = Date.now()): Promise<ProactiveUtterance | null> {
    return await Proactive.greet(TRIGGER_COLD_START, lang, nowMs);
  }

  /** 回前台触发（Index.onPageShow） */
  static async onForeground(lang: string, nowMs: number = Date.now()): Promise<ProactiveUtterance | null> {
    return await Proactive.greet(TRIGGER_FOREGROUND, lang, nowMs);
  }

  /**
   * 主动问候：开关 → 安静时段 → 当日该时段去重 → 先占坑落盘 → 天气（可选，超时/失败忽略）
   * → LLM（可选，超时/失败/格式不合规回落模板）→ 模板 + 天气附加句。
   * 返回 null = 这次不该说（不打扰）。
   */
  static async greet(trigger: string, lang: string, nowMs: number = Date.now()): Promise<ProactiveUtterance | null> {
    Proactive.ensureLoaded();
    const cfg: ProactiveConfig = Proactive.config;
    const skip: string = proactiveGreetingSkipReason(cfg, Proactive.state, nowMs, Proactive.busy);
    if (skip.length > 0) {
      return null;
    }
    const l: string = proactiveNormalizeLang(lang);
    const slot: string = proactiveSlotOfMs(nowMs);
    Proactive.busy = true;
    try {
      // ★ 先占坑再 await：并发（冷启/回前台/定时撞车）时只有一个调用能走到这里并说出去
      proactiveMarkGreeted(Proactive.state, nowMs, slot);
      Proactive.persist();

      let weatherKind: string = WEATHER_UNKNOWN;
      let weatherKnown: boolean = false;
      if (cfg.weatherEnabled && Proactive.weatherFetcher !== null) {
        const w: ProactiveWeatherInfo | null = await Proactive.fetchWeather(cfg.weatherTimeoutMs);
        if (w !== null && typeof w.kind === 'string' && w.kind.length > 0 && w.kind !== WEATHER_UNKNOWN) {
          weatherKind = w.kind;
          weatherKnown = true;
        }
      }

      let line: ProactiveLine | null = null;
      let source: string = SOURCE_TEMPLATE;
      if (cfg.llmEnabled && Proactive.llmGenerator !== null) {
        line = await Proactive.generateWithLlm(slot, weatherKind, cfg.llmTimeoutMs);
        if (line !== null) {
          source = SOURCE_LLM;
        }
      }
      if (line === null) {
        const base: ProactiveLine = proactivePickLine(proactiveGreetingTemplates(slot), Proactive.rng());
        let finalLine: ProactiveLine = base;
        if (weatherKnown) {
          const addon: ProactiveLine | null = proactiveWeatherAddon(weatherKind);
          if (addon !== null) {
            finalLine = { ja: base.ja + addon.ja, zh: base.zh + addon.zh };
            source = SOURCE_WEATHER_TEMPLATE;
          }
        }
        line = finalLine;
      }
      const textJa: string = line.ja;
      const textZh: string = line.zh;
      const u: ProactiveUtterance = {
        kind: 'greeting', slot: slot, textJa: textJa, textZh: textZh,
        text: l === 'ja' ? textJa : textZh, lang: l, reason: trigger + ':' + slot,
        source: source, weather: weatherKind, at: nowMs, eventId: ''
      };
      DiagLog.write(Proactive.filesDir, '[proactive] greeting slot=' + slot + ' trigger=' + trigger
        + ' source=' + source + ' weather=' + weatherKind);
      return u;
    } catch (e) {
      // 任何异常都不能影响宿主；这一时段已被占坑（宁可不说话也不重复刷屏）
      DiagLog.write(Proactive.filesDir, '[proactive] greet failed');
      return null;
    } finally {
      Proactive.busy = false;
    }
  }

  /**
   * 随机小事件：开关 → 安静时段 → busy → 首次只建基线（不立刻触发）→ 冷却/上限/概率
   * → 天气（可选）→ 事件池挑一条（排除最近用过）→ 写状态 → 返回台词。
   * 返回 null = 这次不触发。
   */
  static async maybeEvent(lang: string, nowMs: number = Date.now()): Promise<ProactiveUtterance | null> {
    Proactive.ensureLoaded();
    const cfg: ProactiveConfig = Proactive.config;
    if (!cfg.eventEnabled) {
      return null;
    }
    if (proactiveIsQuiet(proactiveMinuteOfDay(nowMs), cfg.quietStart, cfg.quietEnd)) {
      return null;
    }
    if (Proactive.busy) {
      return null;
    }
    // 跨天：内存里的计数先归零（文件在真正触发或下次 persist 时更新）
    const today: string = proactiveDateKey(nowMs);
    if (Proactive.state.eventDay !== today) {
      Proactive.state.eventDay = today;
      Proactive.state.eventCount = 0;
    }
    if (Proactive.state.lastEventAt <= 0) {
      // 首次评估：只记录「从现在开始冷却」，不立刻抛事件
      Proactive.state.lastEventAt = nowMs;
      Proactive.persist();
      return null;
    }
    if (!proactiveRollEvent(cfg, Proactive.state, nowMs, Proactive.rng())) {
      return null;
    }
    Proactive.busy = true;
    try {
      let weatherKind: string = WEATHER_UNKNOWN;
      if (cfg.weatherEnabled && Proactive.weatherFetcher !== null) {
        const w: ProactiveWeatherInfo | null = await Proactive.fetchWeather(cfg.weatherTimeoutMs);
        if (w !== null && typeof w.kind === 'string' && w.kind.length > 0) {
          weatherKind = w.kind;
        }
      }
      const id: string = proactivePickEvent(weatherKind, Proactive.state.recentEvents, Proactive.rng());
      if (id.length === 0) {
        return null;
      }
      const def: ProactiveEventDef | null = proactiveEventById(id);
      if (def === null) {
        return null;
      }
      proactiveConsumeEvent(Proactive.state, nowMs, id);
      proactivePruneGreeted(Proactive.state, nowMs, 8);
      Proactive.persist();
      const l: string = proactiveNormalizeLang(lang);
      const u: ProactiveUtterance = {
        kind: 'event', slot: SLOT_EVENT, textJa: def.ja, textZh: def.zh,
        text: l === 'ja' ? def.ja : def.zh, lang: l, reason: 'event:' + id,
        source: SOURCE_EVENT_POOL, weather: weatherKind, at: nowMs, eventId: id
      };
      DiagLog.write(Proactive.filesDir, '[proactive] event id=' + id + ' weather=' + weatherKind);
      return u;
    } catch (e) {
      DiagLog.write(Proactive.filesDir, '[proactive] event failed');
      return null;
    } finally {
      Proactive.busy = false;
    }
  }

  /** 前台定时器 tick：先试问候（跨时段时），没有可说就按概率试随机事件 */
  static async tick(lang: string, nowMs: number = Date.now()): Promise<ProactiveUtterance | null> {
    const g: ProactiveUtterance | null = await Proactive.greet(TRIGGER_TIMER, lang, nowMs);
    if (g !== null) {
      return g;
    }
    return await Proactive.maybeEvent(lang, nowMs);
  }

  /**
   * 启动 App 内前台定时器（默认 60 秒一次；最小 5 秒）。
   * 只应在页面可见时运行：Index.onPageShow 启动、onPageHide / aboutToDisappear 停止。
   * getLang 每次 tick 调用（切卡后角色语言变化能立即生效）；onUtterance 由宿主显示气泡 + 朗读。
   */
  static startForegroundTimer(getLang: ProactiveLangProvider, onUtterance: ProactiveSink,
    intervalMs: number = 60000): void {
    Proactive.stopForegroundTimer();
    const ms: number = intervalMs < 5000 ? 5000 : intervalMs;
    Proactive.timerTick = (): void => {
      let lang: string = 'zh';
      try {
        lang = getLang();
      } catch (e) {
        lang = 'zh';
      }
      Proactive.tick(lang, Date.now()).then((u: ProactiveUtterance | null) => {
        if (u !== null) {
          try {
            onUtterance(u);
          } catch (e) {
            /* 宿主回调异常不影响定时器 */
          }
        }
      }).catch((err: Error) => {
        /* 忽略：下一 tick 继续 */
      });
    };
    Proactive.timerId = setInterval(Proactive.timerTick, ms);
  }

  static stopForegroundTimer(): void {
    if (Proactive.timerId >= 0) {
      clearInterval(Proactive.timerId);
      Proactive.timerId = -1;
    }
    Proactive.timerTick = null;
  }

  static isTimerRunning(): boolean {
    return Proactive.timerId >= 0;
  }

  // ---- 注入依赖的超时保护（永远不阻塞、永远不抛） ----

  private static async safeWeather(fetcher: ProactiveWeatherFetcher): Promise<ProactiveWeatherInfo | null> {
    try {
      const r: ProactiveWeatherInfo | null = await fetcher();
      return r === undefined ? null : r;
    } catch (e) {
      return null;
    }
  }

  private static async fetchWeather(timeoutMs: number): Promise<ProactiveWeatherInfo | null> {
    const fetcher: ProactiveWeatherFetcher | null = Proactive.weatherFetcher;
    if (fetcher === null) {
      return null;
    }
    let timerId: number = -1;
    const timeoutPromise: Promise<ProactiveWeatherInfo | null> = new Promise<ProactiveWeatherInfo | null>(
      (resolve: (v: ProactiveWeatherInfo | null) => void) => {
        timerId = setTimeout((): void => {
          resolve(null);
        }, timeoutMs);
      });
    try {
      const res: ProactiveWeatherInfo | null = await Promise.race([Proactive.safeWeather(fetcher), timeoutPromise]);
      return res;
    } catch (e) {
      return null;
    } finally {
      if (timerId >= 0) {
        clearTimeout(timerId);
      }
    }
  }

  private static async safeGenerate(generator: ProactiveLlmGenerator, prompt: string): Promise<string | null> {
    try {
      const r: string | null = await generator(prompt);
      return r === undefined ? null : r;
    } catch (e) {
      return null;
    }
  }

  private static async generateWithLlm(slot: string, weatherKind: string, timeoutMs: number): Promise<ProactiveLine | null> {
    const generator: ProactiveLlmGenerator | null = Proactive.llmGenerator;
    if (generator === null) {
      return null;
    }
    const prompt: string = proactiveBuildPrompt(slot, weatherKind);
    let timerId: number = -1;
    const timeoutPromise: Promise<string | null> = new Promise<string | null>(
      (resolve: (v: string | null) => void) => {
        timerId = setTimeout((): void => {
          resolve(null);
        }, timeoutMs);
      });
    try {
      const raw: string | null = await Promise.race([Proactive.safeGenerate(generator, prompt), timeoutPromise]);
      if (raw === null) {
        return null;
      }
      return proactiveParseBiLine(raw);
    } catch (e) {
      return null;
    } finally {
      if (timerId >= 0) {
        clearTimeout(timerId);
      }
    }
  }
}
