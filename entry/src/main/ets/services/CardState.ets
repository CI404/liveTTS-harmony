import { fileIo } from '@kit.CoreFileKit';

/**
 * CardState —— 角色卡的状态 / 心情持续化（2026-12-15，AI 助手升级）。
 *
 * 每张卡一份：`<filesDir>/cards/<cardId>/state.json`：
 *   - mood          最近一次台词情绪（来源 = 现有 VitsHost.moodOf 检测的 mood 参数，
 *                   值域 neutral / happy / shy / angry / sad；同时驱动 Live2D 表情）
 *   - affinity      关系值 0..100（每次对话 +1；每天首次对话 +2；
 *                   连续 3 天 +1、连续 7 天再 +1；未对话**不扣分**）
 *   - lastTalkAt    最近一次对话完成时间（ms）
 *   - talkCount     累计对话轮数
 *   - firstTalkAt / lastTalkDate / streakDays（用于「认识天数」与连续天数加成）
 *
 * 冷启：Index.boot 在激活卡确定后 `load()` 恢复；切卡：`activateCard` 一开始就按新 cardId
 * 重新 load，旧卡的 state 不会带进新卡。首页小标签展示「她最近：心情 · 关系 数值」。
 *
 * 隐私：只写沙箱、不联网；随卡目录删除。
 */

export interface CardStateData {
  version: number;
  cardId: string;
  mood: string;
  affinity: number;
  lastTalkAt: number;
  talkCount: number;
  firstTalkAt: number;
  lastTalkDate: string;
  streakDays: number;
  updatedAt: number;
}

interface RawCardState {
  version?: number;
  cardId?: string;
  mood?: string;
  affinity?: number;
  lastTalkAt?: number;
  talkCount?: number;
  firstTalkAt?: number;
  lastTalkDate?: string;
  streakDays?: number;
  updatedAt?: number;
}

export class CardState {
  static readonly VERSION: number = 1;
  static readonly FILE_NAME: string = 'state.json';
  static readonly MOOD_NEUTRAL: string = 'neutral';
  static readonly MOODS: string[] = ['neutral', 'happy', 'shy', 'angry', 'sad'];
  static readonly AFFINITY_MIN: number = 0;
  static readonly AFFINITY_MAX: number = 100;

  static sanitizeCardId(raw: string): string {
    if (raw === null || raw === undefined) {
      return '';
    }
    const id: string = raw.trim();
    if (id.length === 0 || id.length > 80) {
      return '';
    }
    if (id.indexOf('/') >= 0 || id.indexOf('\\') >= 0 || id.indexOf('..') >= 0 || id === '.') {
      return '';
    }
    return id;
  }

  static pathOf(filesDir: string, cardId: string): string {
    const id: string = CardState.sanitizeCardId(cardId);
    if (filesDir.length === 0 || id.length === 0) {
      return '';
    }
    return filesDir + '/cards/' + id + '/' + CardState.FILE_NAME;
  }

  static empty(cardId: string): CardStateData {
    return {
      version: CardState.VERSION,
      cardId: CardState.sanitizeCardId(cardId),
      mood: CardState.MOOD_NEUTRAL,
      affinity: 0,
      lastTalkAt: 0,
      talkCount: 0,
      firstTalkAt: 0,
      lastTalkDate: '',
      streakDays: 0,
      updatedAt: 0
    };
  }

  private static readText(path: string): string {
    try {
      if (path.length === 0 || !fileIo.accessSync(path)) {
        return '';
      }
      return fileIo.readTextSync(path);
    } catch (e) {
      return '';
    }
  }

  private static writeText(path: string, text: string): boolean {
    if (path.length === 0) {
      return false;
    }
    try {
      const slash: number = path.lastIndexOf('/');
      if (slash > 0) {
        const dir: string = path.substring(0, slash);
        try {
          if (!fileIo.accessSync(dir)) {
            fileIo.mkdirSync(dir, true);
          }
        } catch (eDir) { /* 已存在 */ }
      }
      const tmp: string = path + '.tmp';
      const f = fileIo.openSync(tmp,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
      try {
        fileIo.writeSync(f.fd, text);
      } finally {
        fileIo.closeSync(f);
      }
      try {
        fileIo.renameSync(tmp, path);
      } catch (eRename) {
        try {
          fileIo.unlinkSync(path);
        } catch (eUnlink) { /* 不存在 */ }
        fileIo.renameSync(tmp, path);
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  private static pad2(n: number): string {
    return n < 10 ? ('0' + n) : ('' + n);
  }

  /** 本地日期键 YYYY-MM-DD（按设备本地时区，和用户感知的「今天」一致） */
  static dateKey(ts: number): string {
    const d: Date = new Date(ts);
    return d.getFullYear() + '-' + CardState.pad2(d.getMonth() + 1) + '-' + CardState.pad2(d.getDate());
  }

  private static dayNumber(date: string): number {
    const parts: string[] = date.split('-');
    if (parts.length !== 3) {
      return -1;
    }
    const y: number = parseInt(parts[0], 10);
    const m: number = parseInt(parts[1], 10);
    const d: number = parseInt(parts[2], 10);
    if (Number.isNaN(y) || Number.isNaN(m) || Number.isNaN(d) || m < 1 || m > 12 || d < 1 || d > 31) {
      return -1;
    }
    return Math.floor(Date.UTC(y, m - 1, d) / 86400000);
  }

  /** to - from 的自然日差；日期非法返回 0 */
  static dayDiff(from: string, to: string): number {
    const a: number = CardState.dayNumber(from);
    const b: number = CardState.dayNumber(to);
    if (a < 0 || b < 0) {
      return 0;
    }
    return b - a;
  }

  static load(filesDir: string, cardId: string): CardStateData {
    const id: string = CardState.sanitizeCardId(cardId);
    if (id.length === 0) {
      return CardState.empty(cardId);
    }
    const txt: string = CardState.readText(CardState.pathOf(filesDir, id));
    if (txt.length === 0) {
      return CardState.empty(id);
    }
    try {
      const raw: RawCardState = JSON.parse(txt.replace(/^\uFEFF/, '')) as RawCardState;
      const out: CardStateData = CardState.empty(id);
      if (typeof raw.mood === 'string' && CardState.MOODS.indexOf(raw.mood) >= 0) {
        out.mood = raw.mood;
      }
      if (typeof raw.affinity === 'number' && Number.isFinite(raw.affinity)) {
        out.affinity = Math.max(CardState.AFFINITY_MIN, Math.min(CardState.AFFINITY_MAX, Math.round(raw.affinity)));
      }
      if (typeof raw.lastTalkAt === 'number' && Number.isFinite(raw.lastTalkAt) && raw.lastTalkAt > 0) {
        out.lastTalkAt = raw.lastTalkAt;
      }
      if (typeof raw.talkCount === 'number' && Number.isFinite(raw.talkCount) && raw.talkCount > 0) {
        out.talkCount = Math.floor(raw.talkCount);
      }
      if (typeof raw.firstTalkAt === 'number' && Number.isFinite(raw.firstTalkAt) && raw.firstTalkAt > 0) {
        out.firstTalkAt = raw.firstTalkAt;
      }
      if (typeof raw.lastTalkDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.lastTalkDate)) {
        out.lastTalkDate = raw.lastTalkDate;
      } else if (out.lastTalkAt > 0) {
        out.lastTalkDate = CardState.dateKey(out.lastTalkAt);
      }
      if (typeof raw.streakDays === 'number' && Number.isFinite(raw.streakDays) && raw.streakDays > 0) {
        out.streakDays = Math.floor(raw.streakDays);
      }
      if (typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0) {
        out.updatedAt = raw.updatedAt;
      }
      return out;
    } catch (e) {
      return CardState.empty(id);
    }
  }

  static save(filesDir: string, cardId: string, data: CardStateData): boolean {
    const path: string = CardState.pathOf(filesDir, cardId);
    if (path.length === 0) {
      return false;
    }
    const out: CardStateData = {
      version: CardState.VERSION,
      cardId: CardState.sanitizeCardId(cardId),
      mood: CardState.MOODS.indexOf(data.mood) >= 0 ? data.mood : CardState.MOOD_NEUTRAL,
      affinity: Math.max(CardState.AFFINITY_MIN, Math.min(CardState.AFFINITY_MAX, Math.round(data.affinity))),
      lastTalkAt: data.lastTalkAt,
      talkCount: data.talkCount,
      firstTalkAt: data.firstTalkAt,
      lastTalkDate: data.lastTalkDate,
      streakDays: data.streakDays,
      updatedAt: data.updatedAt
    };
    try {
      return CardState.writeText(path, JSON.stringify(out, null, 2) + '\n');
    } catch (e) {
      return false;
    }
  }

  /**
   * 记录一次完成的对话：talkCount+1、更新 lastTalkAt、按规则增加 affinity。
   * mood 可选（来自 VitsHost.moodOf 的回复情绪；空串/非法值保持原心情）。
   */
  static recordTalk(filesDir: string, cardId: string, mood: string = '', now: number = 0): CardStateData {
    const t: number = now > 0 ? now : Date.now();
    const id: string = CardState.sanitizeCardId(cardId);
    if (id.length === 0) {
      return CardState.empty(cardId);
    }
    const state: CardStateData = CardState.load(filesDir, id);
    const today: string = CardState.dateKey(t);
    let delta: number = 1;
    if (state.lastTalkDate.length === 0) {
      state.streakDays = 1;
      delta = 2;
    } else if (state.lastTalkDate === today) {
      delta = 1;
      if (state.streakDays < 1) {
        state.streakDays = 1;
      }
    } else {
      const gap: number = CardState.dayDiff(state.lastTalkDate, today);
      state.streakDays = gap === 1 ? (state.streakDays + 1) : 1;
      // 新的一天：+2；连续 3 天再 +1；连续 7 天再 +1
      delta = 2 + (state.streakDays >= 3 ? 1 : 0) + (state.streakDays >= 7 ? 1 : 0);
    }
    state.talkCount += 1;
    if (state.firstTalkAt <= 0) {
      state.firstTalkAt = t;
    }
    state.lastTalkAt = t;
    state.lastTalkDate = today;
    state.affinity = Math.max(CardState.AFFINITY_MIN,
      Math.min(CardState.AFFINITY_MAX, state.affinity + delta));
    if (mood.length > 0 && CardState.MOODS.indexOf(mood) >= 0) {
      state.mood = mood;
    }
    state.updatedAt = t;
    CardState.save(filesDir, id, state);
    return state;
  }

  /**
   * 记录一次台词情绪（来源 = 现有 VitsHost.moodOf 的 mood 参数）。
   * 只在值变化或还没落过盘时写文件，避免每句台词都做一次无谓的 I/O。
   */
  static observeMood(filesDir: string, cardId: string, mood: string, now: number = 0): CardStateData {
    const t: number = now > 0 ? now : Date.now();
    const id: string = CardState.sanitizeCardId(cardId);
    if (id.length === 0 || mood.length === 0 || CardState.MOODS.indexOf(mood) < 0) {
      return CardState.load(filesDir, id);
    }
    const state: CardStateData = CardState.load(filesDir, id);
    if (state.updatedAt > 0 && state.mood === mood) {
      return state;
    }
    state.mood = mood;
    state.updatedAt = t;
    CardState.save(filesDir, id, state);
    return state;
  }

  static moodLabel(mood: string): string {
    if (mood === 'happy') {
      return '开心';
    }
    if (mood === 'shy') {
      return '害羞';
    }
    if (mood === 'angry') {
      return '有点生气';
    }
    if (mood === 'sad') {
      return '有点低落';
    }
    return '平静';
  }

  static affinityLabel(affinity: number): string {
    if (affinity >= 80) {
      return '挚友';
    }
    if (affinity >= 55) {
      return '信赖';
    }
    if (affinity >= 30) {
      return '亲近';
    }
    if (affinity >= 10) {
      return '熟悉';
    }
    return '初识';
  }

  /** 首页小标签：例如「她最近：开心 · 亲近 34」 */
  static badgeText(state: CardStateData): string {
    const s: CardStateData = state;
    return '她最近：' + CardState.moodLabel(s.mood) + ' · '
      + CardState.affinityLabel(s.affinity) + ' ' + s.affinity;
  }

  /** 认识天数（按自然日；没有对话记录返回 0） */
  static daysKnown(state: CardStateData, now: number = 0): number {
    if (state.firstTalkAt <= 0) {
      return 0;
    }
    const t: number = now > 0 ? now : Date.now();
    const diff: number = CardState.dayDiff(CardState.dateKey(state.firstTalkAt), CardState.dateKey(t));
    return diff >= 0 ? diff + 1 : 1;
  }

  static clear(filesDir: string, cardId: string): void {
    const path: string = CardState.pathOf(filesDir, cardId);
    if (path.length === 0) {
      return;
    }
    try {
      if (fileIo.accessSync(path)) {
        fileIo.unlinkSync(path);
      }
    } catch (e) { /* 删不掉也不抛 */ }
  }
}
