import { fileIo } from '@kit.CoreFileKit';

/**
 * Diary —— 角色卡的每日回顾 / 日记（2026-12-15，AI 助手升级）。
 *
 * 每张卡一份：`<filesDir>/cards/<cardId>/diary.json`，按本地日期 `YYYY-MM-DD` 聚合：
 *   days[]: { date, points[≤3], talkCount, createdAt, updatedAt }
 *
 * 规则（纯本地，无额外模型调用）：
 *   - 每次真实对话完成（用户有输入文本）调 `addTurn`：把用户这句话压成 ≤40 字的要点；
 *     纯寒暄 / 太短 / 无意义 → 用中性占位「随口聊了几句」，保证「当天聊过」有记录；
 *     空文本直接忽略。
 *   - 同一天要点去重；超过 3 条时丢掉最旧的（保留最近 3 条），talkCount 仍统计全天。
 *   - 只保留最近 MAX_DAYS=14 天。
 *   - **没有当天对话就不写文件**：`load/recent` 只读不建文件；`addTurn('')` 不写。
 *
 * 查看：首页「记忆 / 日记」面板显示最近 7 天；清理：随卡片删除 / 清空。
 */

export interface DiaryDay {
  date: string;
  points: string[];
  talkCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface DiaryData {
  version: number;
  cardId: string;
  days: DiaryDay[];
}

interface RawDiaryDay {
  date?: string;
  points?: string[];
  talkCount?: number;
  createdAt?: number;
  updatedAt?: number;
}

interface RawDiaryData {
  version?: number;
  cardId?: string;
  days?: RawDiaryDay[];
}

const GREETING_RE: RegExp = /^(你好|您好|嗨|哈喽|hello|hi|hey|在吗|在不在|早上好|上午好|中午好|下午好|晚上好|早安|晚安|谢谢|多谢|好的|好|嗯|哦|ok|okay|哈哈+|呵呵|测试|test)[呀啊哦呢吧啦！!。.~～\s]*$/i;

export class Diary {
  static readonly VERSION: number = 1;
  static readonly FILE_NAME: string = 'diary.json';
  static readonly MAX_DAYS: number = 14;
  static readonly MAX_POINTS: number = 3;
  static readonly MAX_POINT_CHARS: number = 40;
  static readonly FALLBACK_POINT: string = '随口聊了几句';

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
    const id: string = Diary.sanitizeCardId(cardId);
    if (filesDir.length === 0 || id.length === 0) {
      return '';
    }
    return filesDir + '/cards/' + id + '/' + Diary.FILE_NAME;
  }

  static empty(cardId: string): DiaryData {
    return {
      version: Diary.VERSION,
      cardId: Diary.sanitizeCardId(cardId),
      days: []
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

  /** 本地日期键 YYYY-MM-DD */
  static dateKey(ts: number): string {
    const d: Date = new Date(ts);
    return d.getFullYear() + '-' + Diary.pad2(d.getMonth() + 1) + '-' + Diary.pad2(d.getDate());
  }

  static clampText(raw: string, max: number): string {
    if (raw === null || raw === undefined) {
      return '';
    }
    const s: string = raw.replace(/\s+/g, ' ').trim();
    if (max <= 0) {
      return '';
    }
    if (s.length <= max) {
      return s;
    }
    if (max === 1) {
      return '…';
    }
    return s.substring(0, max - 1) + '…';
  }

  static load(filesDir: string, cardId: string): DiaryData {
    const id: string = Diary.sanitizeCardId(cardId);
    if (id.length === 0) {
      return Diary.empty(cardId);
    }
    const txt: string = Diary.readText(Diary.pathOf(filesDir, id));
    if (txt.length === 0) {
      return Diary.empty(id);
    }
    try {
      const raw: RawDiaryData = JSON.parse(txt.replace(/^\uFEFF/, '')) as RawDiaryData;
      const out: DiaryData = Diary.empty(id);
      if (raw.days !== undefined && raw.days !== null && Array.isArray(raw.days)) {
        for (let i = 0; i < raw.days.length; i++) {
          const rd: RawDiaryDay = raw.days[i];
          if (rd === null || rd === undefined || typeof rd.date !== 'string'
            || !/^\d{4}-\d{2}-\d{2}$/.test(rd.date)) {
            continue;
          }
          const points: string[] = [];
          if (rd.points !== undefined && rd.points !== null && Array.isArray(rd.points)) {
            for (let j = 0; j < rd.points.length && points.length < Diary.MAX_POINTS; j++) {
              if (typeof rd.points[j] !== 'string') {
                continue;
              }
              const p: string = Diary.clampText(rd.points[j], Diary.MAX_POINT_CHARS);
              if (p.length > 0 && points.indexOf(p) < 0) {
                points.push(p);
              }
            }
          }
          let exists: boolean = false;
          for (let j = 0; j < out.days.length; j++) {
            if (out.days[j].date === rd.date) {
              exists = true;
              break;
            }
          }
          if (exists) {
            continue;
          }
          out.days.push({
            date: rd.date,
            points: points,
            talkCount: (typeof rd.talkCount === 'number' && Number.isFinite(rd.talkCount) && rd.talkCount > 0)
              ? Math.floor(rd.talkCount) : 0,
            createdAt: (typeof rd.createdAt === 'number' && Number.isFinite(rd.createdAt)) ? rd.createdAt : 0,
            updatedAt: (typeof rd.updatedAt === 'number' && Number.isFinite(rd.updatedAt)) ? rd.updatedAt : 0
          });
        }
      }
      out.days.sort((a: DiaryDay, b: DiaryDay): number => a.date < b.date ? -1 : (a.date > b.date ? 1 : 0));
      while (out.days.length > Diary.MAX_DAYS) {
        out.days.shift();
      }
      return out;
    } catch (e) {
      return Diary.empty(id);
    }
  }

  static save(filesDir: string, cardId: string, data: DiaryData): boolean {
    const path: string = Diary.pathOf(filesDir, cardId);
    if (path.length === 0) {
      return false;
    }
    const out: DiaryData = {
      version: Diary.VERSION,
      cardId: Diary.sanitizeCardId(cardId),
      days: data.days
    };
    try {
      return Diary.writeText(path, JSON.stringify(out, null, 2) + '\n');
    } catch (e) {
      return false;
    }
  }

  /** 用户一句话 → 日记要点（去掉首尾语气/标点；纯寒暄或过短返回空串） */
  static pointOf(userText: string): string {
    if (userText === null || userText === undefined) {
      return '';
    }
    let s: string = userText.replace(/[\u3000]/g, ' ').replace(/\s+/g, ' ').trim();
    s = s.replace(/^(那个|嗯+|啊+|哦+|诶+|哎+|唉+|喂)[，,、\s]*/i, '').trim();
    if (s.length < 2 || GREETING_RE.test(s)) {
      return '';
    }
    s = s.replace(/[。.!！?？~～，,、；;]+$/, '').trim();
    if (s.length < 2) {
      return '';
    }
    if (s.length > Diary.MAX_POINT_CHARS) {
      s = s.substring(0, Diary.MAX_POINT_CHARS - 1) + '…';
    }
    return s;
  }

  /**
   * 追加一轮对话到当天日记。空文本不写文件；没有可记要点时用中性占位。
   * 同一天超过 3 条要点丢最旧的；超过 14 天丢最旧的一天。
   */
  static addTurn(filesDir: string, cardId: string, userText: string, now: number = 0): DiaryData {
    const t: number = now > 0 ? now : Date.now();
    const id: string = Diary.sanitizeCardId(cardId);
    const data: DiaryData = Diary.load(filesDir, id);
    if (id.length === 0 || userText === null || userText === undefined || userText.trim().length === 0) {
      return data;
    }
    const date: string = Diary.dateKey(t);
    const point: string = Diary.pointOf(userText);
    const usePoint: string = point.length > 0 ? point : Diary.FALLBACK_POINT;
    let day: DiaryDay | null = null;
    for (let i = 0; i < data.days.length; i++) {
      if (data.days[i].date === date) {
        day = data.days[i];
        break;
      }
    }
    if (day === null) {
      day = {
        date: date,
        points: [],
        talkCount: 0,
        createdAt: t,
        updatedAt: t
      };
      data.days.push(day);
    }
    day.talkCount += 1;
    if (day.points.indexOf(usePoint) < 0) {
      if (day.points.length >= Diary.MAX_POINTS) {
        day.points.shift();
      }
      day.points.push(usePoint);
    }
    day.updatedAt = t;
    data.days.sort((a: DiaryDay, b: DiaryDay): number => a.date < b.date ? -1 : (a.date > b.date ? 1 : 0));
    while (data.days.length > Diary.MAX_DAYS) {
      data.days.shift();
    }
    Diary.save(filesDir, id, data);
    return data;
  }

  /** 最近 n 天日记（新的在前）；只读，不创建文件 */
  static recent(filesDir: string, cardId: string, n: number = 7): DiaryDay[] {
    const data: DiaryData = Diary.load(filesDir, cardId);
    const out: DiaryDay[] = [];
    const limit: number = n > 0 ? n : 7;
    for (let i = data.days.length - 1; i >= 0 && out.length < limit; i--) {
      out.push(data.days[i]);
    }
    return out;
  }

  static clear(filesDir: string, cardId: string): void {
    const path: string = Diary.pathOf(filesDir, cardId);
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
