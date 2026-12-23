import { fileIo } from '@kit.CoreFileKit';

/**
 * CardHistory —— 按角色卡隔离的最近对话历史（2026-12-15，AI 助手升级）。
 *
 * 每张卡一份：`<filesDir>/cards/<cardId>/history.json`，存最近 MAX_TURNS 轮
 * `{ user, assistant, at }`。切换角色卡时 Index 用当前 cardId 重新读取并刷新
 * PersonaEngine / CloudLlmEngine 的上下文，**上一张卡的 history 不会进入下一张卡的 prompt**。
 *
 * 注入：`promptBlock()` 只取最近 PROMPT_TURNS 轮、每侧截到 PROMPT_TURN_CHARS 字，
 * 整段 ≤ MAX_PROMPT_CHARS 字（默认 90）—— 历史只用于「接得上话」，不塞长上下文
 * （端侧 prefill 与 prompt 长度成正比，长历史会直接拖慢首句）。
 * 没有历史时返回空串，调用方不注入。
 *
 * 隐私：只写沙箱，不联网；用户清空记忆或删除卡片后随目录消失。
 */

export interface ChatTurn {
  user: string;
  assistant: string;
  at: number;
}

export interface CardHistoryData {
  version: number;
  cardId: string;
  turns: ChatTurn[];
  updatedAt: number;
}

interface RawChatTurn {
  user?: string;
  assistant?: string;
  at?: number;
}

interface RawCardHistoryData {
  version?: number;
  cardId?: string;
  turns?: RawChatTurn[];
  updatedAt?: number;
}

export class CardHistory {
  static readonly VERSION: number = 1;
  static readonly FILE_NAME: string = 'history.json';
  /** 磁盘上保留的最近对话轮数 */
  static readonly MAX_TURNS: number = 20;
  /** 单轮每侧最大字符数（落盘时裁剪） */
  static readonly MAX_TURN_CHARS: number = 120;
  /** 注入 prompt 时取最近几轮 */
  static readonly PROMPT_TURNS: number = 2;
  /** 注入 prompt 时每侧最大字符数 */
  static readonly PROMPT_TURN_CHARS: number = 16;
  /** 注入段字符数上限（含标题与换行） */
  static readonly MAX_PROMPT_CHARS: number = 90;
  static readonly PROMPT_HEADER: string = '最近的对话（仅作参考）：';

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
    const id: string = CardHistory.sanitizeCardId(cardId);
    if (filesDir.length === 0 || id.length === 0) {
      return '';
    }
    return filesDir + '/cards/' + id + '/' + CardHistory.FILE_NAME;
  }

  static empty(cardId: string): CardHistoryData {
    return {
      version: CardHistory.VERSION,
      cardId: CardHistory.sanitizeCardId(cardId),
      turns: [],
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

  static load(filesDir: string, cardId: string): CardHistoryData {
    const id: string = CardHistory.sanitizeCardId(cardId);
    if (id.length === 0) {
      return CardHistory.empty(cardId);
    }
    const txt: string = CardHistory.readText(CardHistory.pathOf(filesDir, id));
    if (txt.length === 0) {
      return CardHistory.empty(id);
    }
    try {
      const raw: RawCardHistoryData = JSON.parse(txt.replace(/^\uFEFF/, '')) as RawCardHistoryData;
      const out: CardHistoryData = CardHistory.empty(id);
      if (raw.turns !== undefined && raw.turns !== null && Array.isArray(raw.turns)) {
        for (let i = 0; i < raw.turns.length; i++) {
          const t: RawChatTurn = raw.turns[i];
          if (t === null || t === undefined || typeof t.user !== 'string' || t.user.trim().length === 0) {
            continue;
          }
          out.turns.push({
            user: CardHistory.clampText(t.user, CardHistory.MAX_TURN_CHARS),
            assistant: (typeof t.assistant === 'string')
              ? CardHistory.clampText(t.assistant, CardHistory.MAX_TURN_CHARS) : '',
            at: (typeof t.at === 'number' && Number.isFinite(t.at)) ? t.at : 0
          });
        }
        while (out.turns.length > CardHistory.MAX_TURNS) {
          out.turns.shift();
        }
      }
      if (typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)) {
        out.updatedAt = raw.updatedAt;
      }
      return out;
    } catch (e) {
      return CardHistory.empty(id);
    }
  }

  static save(filesDir: string, cardId: string, data: CardHistoryData): boolean {
    const path: string = CardHistory.pathOf(filesDir, cardId);
    if (path.length === 0) {
      return false;
    }
    const out: CardHistoryData = {
      version: CardHistory.VERSION,
      cardId: CardHistory.sanitizeCardId(cardId),
      turns: data.turns,
      updatedAt: data.updatedAt
    };
    try {
      return CardHistory.writeText(path, JSON.stringify(out, null, 2) + '\n');
    } catch (e) {
      return false;
    }
  }

  /** 追加一轮对话（user 为空则忽略）；只保留最近 MAX_TURNS 轮 */
  static append(filesDir: string, cardId: string, userText: string, assistantText: string,
    now: number = 0): CardHistoryData {
    const t: number = now > 0 ? now : Date.now();
    const data: CardHistoryData = CardHistory.load(filesDir, cardId);
    const u: string = CardHistory.clampText(userText, CardHistory.MAX_TURN_CHARS);
    if (u.length === 0) {
      return data;
    }
    data.turns.push({
      user: u,
      assistant: CardHistory.clampText(assistantText, CardHistory.MAX_TURN_CHARS),
      at: t
    });
    while (data.turns.length > CardHistory.MAX_TURNS) {
      data.turns.shift();
    }
    data.updatedAt = t;
    CardHistory.save(filesDir, cardId, data);
    return data;
  }

  /** 由历史数据生成短注入段；没有历史返回空串 */
  static promptBlockOf(data: CardHistoryData): string {
    if (data === null || data === undefined || data.turns === null || data.turns.length === 0) {
      return '';
    }
    const header: string = CardHistory.PROMPT_HEADER;
    const start: number = Math.max(0, data.turns.length - CardHistory.PROMPT_TURNS);
    // 从最近一轮往前加（最新优先），最后按时间正序输出
    const picked: string[] = [];
    let used: number = header.length;
    for (let i = data.turns.length - 1; i >= start; i--) {
      const turn: ChatTurn = data.turns[i];
      const u: string = CardHistory.clampText(turn.user, CardHistory.PROMPT_TURN_CHARS);
      if (u.length === 0) {
        continue;
      }
      const a: string = CardHistory.clampText(turn.assistant, CardHistory.PROMPT_TURN_CHARS);
      const line: string = '用户：' + u + (a.length > 0 ? (' → 她：' + a) : '');
      if (used + 1 + line.length > CardHistory.MAX_PROMPT_CHARS) {
        break;
      }
      picked.push(line);
      used += 1 + line.length;
    }
    if (picked.length === 0) {
      return '';
    }
    picked.reverse();
    return header + '\n' + picked.join('\n');
  }

  static promptBlock(filesDir: string, cardId: string): string {
    return CardHistory.promptBlockOf(CardHistory.load(filesDir, cardId));
  }

  /** 用户清空记忆时一并清空最近对话（避免历史里还留着已删信息） */
  static clear(filesDir: string, cardId: string): void {
    const path: string = CardHistory.pathOf(filesDir, cardId);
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
