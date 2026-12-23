import { fileIo } from '@kit.CoreFileKit';

/**
 * MemoryStore —— 角色卡的「长程记忆」（2026-12-15，AI 助手升级）。
 *
 * 每张卡一份独立文件：`<filesDir>/cards/<cardId>/memory.json`：
 *   - facts[]  ：关于用户的事实（称呼 / 喜欢 / 不喜欢 / 生日 / 重要日子 / 习惯），
 *                每条带 id / kind / text / key（去重键）/ source（rule|llm）/ createdAt / updatedAt
 *   - summary  ：滚动摘要（「最近聊过：…」，最多保留 MAX_TOPICS 个话题）
 *
 * 抽取默认走**纯本地规则**（零延迟、零额外模型调用、离线可用）；`extractWithLlm()`
 * 预留可选 LLM 抽取钩子（调用方传入 invoke 即可，不传就是规则）。规则不会保存
 * 密码/证件/住址等敏感词，也不会存「我爱你」这类无信息量的内容。
 *
 * 注入：`promptBlock()` 生成「关于用户的记忆：」段，硬上限 MAX_PROMPT_CHARS=150 字
 * （保守估算 ≤ MAX_PROMPT_TOKENS=200 token）；**没有事实也没有摘要时返回空串，调用方
 * 拿到空串就不注入**。由 Index 每次对话前刷新，PersonaEngine 把它拼在 user 消息前缀
 * （不放进 system —— system 是 warm 快照的一部分，放进去会让每轮都全量 prefill）。
 *
 * 隐私：只写 App 沙箱，不联网、不上传；用户可在首页「记忆 / 日记」面板逐条删除或清空；
 * 卸载 App / 删除角色卡时随沙箱/卡目录一起消失。详见 docs/ASSISTANT_MEMORY.md。
 *
 * 文件读写全部失败降级（返回空数据 / false），绝不抛异常、绝不阻塞对话。
 */

export interface MemoryFact {
  id: string;
  /** name | like | dislike | birthday | date | habit | other */
  kind: string;
  /** 给模型/界面看的一句事实，例如「用户叫小林」「用户喜欢猫」 */
  text: string;
  /** 去重键：kind + ':' + 归一化 value */
  key: string;
  /** rule | llm */
  source: string;
  createdAt: number;
  updatedAt: number;
}

export interface MemoryData {
  version: number;
  cardId: string;
  facts: MemoryFact[];
  summary: string;
  updatedAt: number;
}

interface RawMemoryFact {
  id?: string;
  kind?: string;
  text?: string;
  key?: string;
  source?: string;
  createdAt?: number;
  updatedAt?: number;
}

interface RawMemoryData {
  version?: number;
  cardId?: string;
  facts?: RawMemoryFact[];
  summary?: string;
  updatedAt?: number;
}

interface LlmFactRaw {
  kind?: string;
  value?: string;
  text?: string;
}

const FACT_KINDS: string[] = ['name', 'like', 'dislike', 'birthday', 'date', 'habit', 'other'];
const GREETING_RE: RegExp = /^(你好|您好|嗨|哈喽|hello|hi|hey|在吗|在不在|早上好|上午好|中午好|下午好|晚上好|早安|晚安|谢谢|多谢|好的|好|嗯|哦|ok|okay|哈哈+|呵呵|测试|test)[呀啊哦呢吧啦！!。.~～\s]*$/i;
const SENSITIVE_RE: RegExp = /(密码|验证码|银行卡|信用卡|身份证|护照号|手机号|电话号|社保|住址|家庭地址|工资|存款|余额|病历)/;
const NOISE_PAYLOAD: string[] = ['你', '妳', '您', '他', '她', '它', '什么', '啥', '这个', '那个', '这样', '那样', '吗', '嘛', '呢', '怎样', '如何', '一下'];

export class MemoryStore {
  static readonly VERSION: number = 1;
  static readonly FILE_NAME: string = 'memory.json';
  /** 最多存多少条事实（超出淘汰最久未更新的） */
  static readonly MAX_FACTS: number = 40;
  /** 单条事实文本最大长度 */
  static readonly MAX_FACT_CHARS: number = 60;
  /** 抽取出的单个值最大长度 */
  static readonly MAX_PAYLOAD_CHARS: number = 24;
  /** 滚动摘要最大长度 */
  static readonly MAX_SUMMARY_CHARS: number = 100;
  /** 滚动摘要里保留的话题数 */
  static readonly MAX_TOPICS: number = 3;
  /** 注入段硬上限（字符数；含标题与换行） */
  static readonly MAX_PROMPT_CHARS: number = 150;
  /** 注入段 token 上限（保守估算，见 estimateTokens） */
  static readonly MAX_PROMPT_TOKENS: number = 200;
  /** 规则抽取处理的单句最大长度（防止超长文本拖慢主线程） */
  static readonly MAX_INPUT_CHARS: number = 400;
  static readonly PROMPT_HEADER: string = '关于用户的记忆：';
  static readonly SUMMARY_PREFIX: string = '最近聊过：';

  // ------------------------------------------------------------------
  // 路径 / 文件
  // ------------------------------------------------------------------

  /** 卡片 id 只允许作为单级目录名（防止路径穿越；CardManager 的 id 正常不含分隔符） */
  static sanitizeCardId(raw: string): string {
    if (raw === null || raw === undefined) {
      return '';
    }
    const id: string = raw.trim();
    if (id.length === 0 || id.length > 80) {
      return '';
    }
    if (id.indexOf('/') >= 0 || id.indexOf('\\') >= 0 || id.indexOf('..') >= 0) {
      return '';
    }
    if (id === '.') {
      return '';
    }
    return id;
  }

  /** memory.json 的绝对路径；filesDir / cardId 非法时返回空串 */
  static pathOf(filesDir: string, cardId: string): string {
    const id: string = MemoryStore.sanitizeCardId(cardId);
    if (filesDir.length === 0 || id.length === 0) {
      return '';
    }
    return filesDir + '/cards/' + id + '/' + MemoryStore.FILE_NAME;
  }

  static empty(cardId: string): MemoryData {
    const id: string = MemoryStore.sanitizeCardId(cardId);
    return {
      version: MemoryStore.VERSION,
      cardId: id,
      facts: [],
      summary: '',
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

  /** 先写临时文件再 rename（失败时退回 unlink+rename）；失败返回 false，不抛异常 */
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
        } catch (eDir) { /* 已存在 / 竞态 */ }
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
        // 个别机型 rename 覆盖已存在文件会失败：先 unlink 再 rename
        try {
          fileIo.unlinkSync(path);
        } catch (eUnlink) { /* 旧文件不存在 */ }
        fileIo.renameSync(tmp, path);
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  /** 把任意文本夹到 [0, max] 字符（超长加省略号，省略号计入上限） */
  static clampText(raw: string, max: number): string {
    if (raw === null || raw === undefined) {
      return '';
    }
    const s: string = raw.trim();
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

  // ------------------------------------------------------------------
  // 读 / 写
  // ------------------------------------------------------------------

  static load(filesDir: string, cardId: string): MemoryData {
    const id: string = MemoryStore.sanitizeCardId(cardId);
    if (id.length === 0) {
      return MemoryStore.empty(cardId);
    }
    const path: string = MemoryStore.pathOf(filesDir, id);
    const txt: string = MemoryStore.readText(path);
    if (txt.length === 0) {
      return MemoryStore.empty(id);
    }
    try {
      const raw: RawMemoryData = JSON.parse(txt.replace(/^\uFEFF/, '')) as RawMemoryData;
      const out: MemoryData = MemoryStore.empty(id);
      if (raw.facts !== undefined && raw.facts !== null && Array.isArray(raw.facts)) {
        for (let i = 0; i < raw.facts.length && out.facts.length < MemoryStore.MAX_FACTS; i++) {
          const f: MemoryFact | null = MemoryStore.factFromRaw(raw.facts[i]);
          if (f !== null) {
            out.facts.push(f);
          }
        }
      }
      if (raw.summary !== undefined && raw.summary !== null && typeof raw.summary === 'string') {
        out.summary = MemoryStore.clampText(raw.summary, MemoryStore.MAX_SUMMARY_CHARS);
      }
      if (raw.updatedAt !== undefined && raw.updatedAt !== null && typeof raw.updatedAt === 'number'
        && Number.isFinite(raw.updatedAt)) {
        out.updatedAt = raw.updatedAt;
      }
      return out;
    } catch (e) {
      // 文件损坏：按空记忆处理（下次写入会覆盖成合法 JSON）
      return MemoryStore.empty(id);
    }
  }

  private static factFromRaw(raw: RawMemoryFact): MemoryFact | null {
    if (raw === null || raw === undefined) {
      return null;
    }
    const text: string = (typeof raw.text === 'string') ? MemoryStore.clampText(raw.text, MemoryStore.MAX_FACT_CHARS) : '';
    if (text.length === 0) {
      return null;
    }
    const kind: string = (typeof raw.kind === 'string' && FACT_KINDS.indexOf(raw.kind) >= 0) ? raw.kind : 'other';
    const key: string = (typeof raw.key === 'string' && raw.key.length > 0) ? raw.key : (kind + ':' + text);
    const id: string = (typeof raw.id === 'string' && raw.id.length > 0)
      ? raw.id : ('f_' + MemoryStore.hashKey(key));
    const createdAt: number = (typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)) ? raw.createdAt : 0;
    const updatedAt: number = (typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt))
      ? raw.updatedAt : createdAt;
    return {
      id: id,
      kind: kind,
      text: text,
      key: key,
      source: (typeof raw.source === 'string' && raw.source.length > 0) ? raw.source : 'rule',
      createdAt: createdAt,
      updatedAt: updatedAt
    };
  }

  static save(filesDir: string, cardId: string, data: MemoryData): boolean {
    const path: string = MemoryStore.pathOf(filesDir, cardId);
    if (path.length === 0) {
      return false;
    }
    const dataOut: MemoryData = {
      version: MemoryStore.VERSION,
      cardId: MemoryStore.sanitizeCardId(cardId),
      facts: data.facts,
      summary: MemoryStore.clampText(data.summary, MemoryStore.MAX_SUMMARY_CHARS),
      updatedAt: data.updatedAt
    };
    try {
      return MemoryStore.writeText(path, JSON.stringify(dataOut, null, 2) + '\n');
    } catch (e) {
      return false;
    }
  }

  // ------------------------------------------------------------------
  // 规则抽取
  // ------------------------------------------------------------------

  private static cleanInput(text: string): string {
    if (text === null || text === undefined) {
      return '';
    }
    let s: string = text.replace(/[\u3000]/g, ' ').trim();
    if (s.length > MemoryStore.MAX_INPUT_CHARS) {
      s = s.substring(0, MemoryStore.MAX_INPUT_CHARS);
    }
    return s;
  }

  private static hashKey(s: string): string {
    let h: number = 7;
    for (let i = 0; i < s.length; i++) {
      h = (h * 31 + s.charCodeAt(i)) % 2147483647;
    }
    return h.toString(36);
  }

  private static isNoisePayload(payload: string): boolean {
    if (payload.length === 0) {
      return true;
    }
    if (NOISE_PAYLOAD.indexOf(payload) >= 0) {
      return true;
    }
    if (/什么|啥|吗$|呢$|^(你|您|他|她|它|不|没|别)/.test(payload)) {
      return true;
    }
    return false;
  }

  /** 清洗抽出来的值：去首尾标点/助词、压缩空白；返回空串表示不可用 */
  private static cleanPayload(raw: string, maxChars: number = 0): string {
    let s: string = raw.trim();
    s = s.replace(/^[的地得\s:：]+/, '');
    s = s.replace(/\s+/g, ' ');
    s = s.replace(/[了啊呀吧呢啦嘛哈哟喔哦~～]+$/, '');
    s = s.replace(/[，,、。.!！?？;；:：]+$/, '');
    s = s.trim();
    const cap: number = maxChars > 0 ? maxChars : MemoryStore.MAX_PAYLOAD_CHARS;
    if (s.length > cap) {
      s = s.substring(0, cap).trim();
    }
    if (MemoryStore.isNoisePayload(s)) {
      return '';
    }
    return s;
  }

  private static cleanName(raw: string): string {
    let s: string = raw.trim();
    // 名字后面常紧跟别的分句（「我叫小明今年二十岁」）：在常见后续词前截断
    s = s.replace(/(今年|现在|住在|来自|喜欢|爱吃|爱喝|的|是|已经|刚|在读).*$/, '').trim();
    s = s.replace(/[了啊呀吧呢啦嘛哈哟喔哦~～]+$/, '').trim();
    if (s.length === 0 || s.length > 12) {
      return '';
    }
    if (NOISE_PAYLOAD.indexOf(s) >= 0 || /什么|啥|吗|呢/.test(s)) {
      return '';
    }
    return s;
  }

  /** 从一段话里抽日期表达式（归一成「5月1日」「2001年5月1日」）；没有返回空串 */
  static extractDateToken(text: string): string {
    const m1: RegExpExecArray | null =
      /([0-9]{1,4})\s*[年\/.\-]\s*([0-9]{1,2})\s*[月\/.\-]\s*([0-9]{1,2})\s*[日号]?/.exec(text);
    if (m1 !== null) {
      const y: number = parseInt(m1[1], 10);
      const m: number = parseInt(m1[2], 10);
      const d: number = parseInt(m1[3], 10);
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
        if (m1[1].length >= 3 || m1[0].indexOf('年') >= 0) {
          return y + '年' + m + '月' + d + '日';
        }
        // 5-1-1 这种无「年」的歧义写法不当生日
        return '';
      }
    }
    const m2: RegExpExecArray | null =
      /([0-9一二三四五六七八九十]{1,3})\s*月\s*([0-9一二三四五六七八九十]{1,3})\s*[日号]?/.exec(text);
    if (m2 !== null) {
      return m2[1] + '月' + m2[2] + '日';
    }
    return '';
  }

  private static pushFact(out: MemoryFact[], kind: string, payload: string, text: string,
    source: string, now: number): void {
    const p: string = payload.trim();
    if (p.length === 0) {
      return;
    }
    let body: string = MemoryStore.clampText(text, MemoryStore.MAX_FACT_CHARS);
    if (body.length === 0 || SENSITIVE_RE.test(body) || SENSITIVE_RE.test(p)) {
      return;
    }
    const key: string = kind + ':' + p.toLowerCase();
    for (let i = 0; i < out.length; i++) {
      if (out[i].key === key) {
        return;
      }
    }
    const fact: MemoryFact = {
      id: 'f_' + MemoryStore.hashKey(key),
      kind: kind,
      text: body,
      key: key,
      source: source,
      createdAt: now,
      updatedAt: now
    };
    out.push(fact);
  }

  private static addAllMatches(re: RegExp, sentence: string, out: MemoryFact[], kind: string,
    builder: (payload: string) => string, source: string, now: number): void {
    re.lastIndex = 0;
    let m: RegExpExecArray | null = re.exec(sentence);
    let guard: number = 0;
    while (m !== null && guard < 8) {
      guard++;
      const raw: string = (m.length > 1 && m[1] !== undefined) ? m[1] : '';
      const payload: string = MemoryStore.cleanPayload(raw);
      if (payload.length > 0) {
        let text: string = builder(payload);
        if (text.indexOf('用户') !== 0) {
          text = '用户' + text;
        }
        MemoryStore.pushFact(out, kind, payload, text, source, now);
      }
      if (m.index === re.lastIndex) {
        re.lastIndex++;
      }
      m = re.exec(sentence);
    }
  }

  private static extractSentence(sentence: string, out: MemoryFact[], source: string, now: number): void {
    if (sentence.trim().length === 0) {
      return;
    }
    // 1) 称呼：我叫X / 我的名字是X / 你可以叫我X / my name is X / call me X
    const nameM: RegExpExecArray | null = /我(?:叫|的名字(?:是|叫)?)\s*([\u4e00-\u9fa5A-Za-z·]{1,14})/.exec(sentence);
    if (nameM !== null) {
      const name: string = MemoryStore.cleanName(nameM[1]);
      if (name.length > 0) {
        MemoryStore.pushFact(out, 'name', name, '用户叫' + name, source, now);
      }
    }
    const callM: RegExpExecArray | null =
      /你(?:可以|以后|就|直接|平时|一直)?(?:就|直接)?叫我\s*([\u4e00-\u9fa5A-Za-z·]{1,14})/.exec(sentence);
    if (callM !== null) {
      const name: string = MemoryStore.cleanName(callM[1]);
      if (name.length > 0) {
        MemoryStore.pushFact(out, 'name', name, '用户叫' + name, source, now);
      }
    }
    const enNameM: RegExpExecArray | null = /(?:my name is|call me)\s+([A-Za-z][A-Za-z .'\-]{0,20})/i.exec(sentence);
    if (enNameM !== null) {
      const name: string = MemoryStore.cleanName(enNameM[1]);
      if (name.length > 0) {
        MemoryStore.pushFact(out, 'name', name, '用户叫' + name, source, now);
      }
    }

    // 2) 生日（必须在通用「重要日子」之前，避免同句抽两遍）
    if (sentence.indexOf('生日') >= 0) {
      const date: string = MemoryStore.extractDateToken(sentence);
      if (date.length > 0) {
        MemoryStore.pushFact(out, 'birthday', date, '用户生日是' + date, source, now);
      }
    }

    // 3) 不喜欢（先于「喜欢」跑；正则本身不会把「不喜欢」当喜欢）
    MemoryStore.addAllMatches(
      /我(?:也|很|最|特别|比较|真的|一直|挺|超级)?(?:不喜欢|讨厌|不爱吃|不爱喝|不爱看|不爱听|不爱玩|受不了)(?:吃|喝|看|听|玩|去|做)?\s*([^，。！？,!?；;:：\n]{1,24})/g,
      sentence, out, 'dislike', (p: string): string => '不喜欢' + p, source, now);
    // 英文不喜欢
    MemoryStore.addAllMatches(
      /\bi\s+(?:really\s+)?(?:don't|do not)\s+(?:like|love)\s+([^.,!?;:\n]{1,30})/gi,
      sentence, out, 'dislike', (p: string): string => '不喜欢' + p, source, now);

    // 4) 喜欢：我喜欢(吃/喝/看/听/玩/去/做)X / 我爱吃X
    MemoryStore.addAllMatches(
      /我(?:也|还|又|很|最|超|超级|特别|比较|非常|真的|一直|挺|更|平时|平时也)?喜欢(?:吃|喝|看|听|玩|去|做|用)?\s*([^，。！？,!?；;:：\n]{1,24})/g,
      sentence, out, 'like', (p: string): string => '喜欢' + p, source, now);
    MemoryStore.addAllMatches(
      /我(?:也|还|又|很|最|超|超级|特别|比较|更)?爱(?:吃|喝|看|听|玩|去|做)\s*([^，。！？,!?；;:：\n]{1,24})/g,
      sentence, out, 'like', (p: string): string => '喜欢' + p, source, now);
    MemoryStore.addAllMatches(
      /\bi\s+(?:really\s+|also\s+)?(?:like|love)\s+([^.,!?;:\n]{1,30})/gi,
      sentence, out, 'like', (p: string): string => '喜欢' + p, source, now);

    // 5) 重要日子：我的(纪念日|考试|面试|…)是<日期/相对时间>
    const impRe: RegExp =
      /我(?:的)?(结婚纪念日|纪念日|考试|面试|体检|答辩|出差|旅行|搬家|毕业|报到|入职|开学)(?:是|在|为|：|:)?\s*([^，。！？,!?；;\n]{2,24})/g;
    impRe.lastIndex = 0;
    let im: RegExpExecArray | null = impRe.exec(sentence);
    let guard: number = 0;
    while (im !== null && guard < 4) {
      guard++;
      const label: string = im[1];
      const rawVal: string = im[2].trim();
      let val: string = MemoryStore.extractDateToken(rawVal);
      if (val.length === 0) {
        const rel: RegExpExecArray | null =
          /(下周[一二三四五六日天]|这周[一二三四五六日天]|周[一二三四五六日天]|明天|后天|今晚|下个月|月底|月初)/.exec(rawVal);
        if (rel !== null) {
          val = rel[1];
        }
      }
      if (val.length > 0) {
        MemoryStore.pushFact(out, 'date', label + ':' + val, '用户的' + label + '是' + val, source, now);
      }
      if (im.index === impRe.lastIndex) {
        impRe.lastIndex++;
      }
      im = impRe.exec(sentence);
    }

    // 6) 习惯 / 偏好：我习惯早睡 / 我经常熬夜 / 我偏爱猫
    MemoryStore.addAllMatches(
      /我((?:通常|一般|习惯|经常|总是|偏爱|偏好|平时)[^，。！？,!?；;:：\n]{1,20})/g,
      sentence, out, 'habit', (p: string): string => p, source, now);
  }

  /**
   * 规则抽取候选事实（纯函数，不读写文件）。
   * @param text 用户说的话（只看用户输入；模型回复不参与，避免把幻觉存成事实）
   * @param source 'rule'（默认）；LLM 路径用 parseLlmCandidates
   * @param now 时间戳（测试可注入；<=0 用 Date.now()）
   */
  static extractCandidates(text: string, source: string = 'rule', now: number = 0): MemoryFact[] {
    const t: number = now > 0 ? now : Date.now();
    const input: string = MemoryStore.cleanInput(text);
    const out: MemoryFact[] = [];
    if (input.length === 0) {
      return out;
    }
    const sentences: string[] = input.split(/[。！？!?\n；;]+/);
    for (let i = 0; i < sentences.length; i++) {
      MemoryStore.extractSentence(sentences[i], out, source, t);
    }
    return out;
  }

  // ------------------------------------------------------------------
  // 合并 / 淘汰 / 滚动摘要
  // ------------------------------------------------------------------

  /**
   * 把候选事实并进已有事实：同 key 更新（保留 createdAt / id，刷新 updatedAt，移到末尾）；
   * 超出 MAX_FACTS 时淘汰 updatedAt 最早的一条。纯函数。
   */
  static mergeFacts(existing: MemoryFact[], candidates: MemoryFact[], now: number): MemoryFact[] {
    const out: MemoryFact[] = [];
    for (let i = 0; i < existing.length; i++) {
      const f: MemoryFact = existing[i];
      if (f === null || f === undefined || f.text.length === 0) {
        continue;
      }
      out.push({
        id: f.id,
        kind: f.kind,
        text: MemoryStore.clampText(f.text, MemoryStore.MAX_FACT_CHARS),
        key: f.key.length > 0 ? f.key : (f.kind + ':' + f.text),
        source: f.source,
        createdAt: f.createdAt,
        updatedAt: f.updatedAt
      });
    }
    for (let c = 0; c < candidates.length; c++) {
      const cand: MemoryFact = candidates[c];
      if (cand === null || cand === undefined) {
        continue;
      }
      const text: string = MemoryStore.clampText(cand.text, MemoryStore.MAX_FACT_CHARS);
      if (text.length === 0 || SENSITIVE_RE.test(text)) {
        continue;
      }
      const key: string = cand.key.length > 0 ? cand.key : (cand.kind + ':' + text);
      let idx: number = -1;
      for (let j = 0; j < out.length; j++) {
        if (out[j].key === key) {
          idx = j;
          break;
        }
      }
      if (idx >= 0) {
        const prev: MemoryFact = out[idx];
        out.splice(idx, 1);
        out.push({
          id: prev.id,
          kind: prev.kind,
          text: text,
          key: key,
          source: cand.source.length > 0 ? cand.source : prev.source,
          createdAt: prev.createdAt > 0 ? prev.createdAt : now,
          updatedAt: now
        });
      } else {
        out.push({
          id: (cand.id.length > 0) ? cand.id : ('f_' + MemoryStore.hashKey(key)),
          kind: cand.kind.length > 0 ? cand.kind : 'other',
          text: text,
          key: key,
          source: cand.source.length > 0 ? cand.source : 'rule',
          createdAt: cand.createdAt > 0 ? cand.createdAt : now,
          updatedAt: now
        });
      }
    }
    // 超上限：淘汰最久没更新的（updatedAt 最小；并列淘汰靠前的）
    while (out.length > MemoryStore.MAX_FACTS) {
      let oldest: number = 0;
      for (let k = 1; k < out.length; k++) {
        if (out[k].updatedAt < out[oldest].updatedAt) {
          oldest = k;
        }
      }
      out.splice(oldest, 1);
    }
    return out;
  }

  /** 一句话 → 摘要话题片段（寒暄 / 太短 / 疑问口头语返回空串） */
  static topicOf(text: string): string {
    let s: string = MemoryStore.cleanInput(text);
    if (s.length === 0) {
      return '';
    }
    s = s.replace(/\s+/g, ' ').trim();
    if (s.length < 2 || GREETING_RE.test(s)) {
      return '';
    }
    s = s.replace(/[。！？!?，,；;~～\s]+$/, '');
    if (s.length > 18) {
      s = s.substring(0, 17) + '…';
    }
    return s;
  }

  /** 滚动摘要：在旧摘要的「最近聊过：A；B；C」后追加新话题，只保留最近 MAX_TOPICS 个 */
  static nextSummary(prev: string, userText: string): string {
    const prevClean: string = MemoryStore.clampText(prev, MemoryStore.MAX_SUMMARY_CHARS);
    const topic: string = MemoryStore.topicOf(userText);
    if (topic.length === 0) {
      return prevClean;
    }
    const prefix: string = MemoryStore.SUMMARY_PREFIX;
    let body: string = prevClean;
    if (body.indexOf(prefix) === 0) {
      body = body.substring(prefix.length);
    }
    const old: string[] = body.length > 0 ? body.split('；') : [];
    const topics: string[] = [];
    for (let i = 0; i < old.length; i++) {
      const t: string = old[i].trim();
      if (t.length > 0 && t !== topic && topics.indexOf(t) < 0) {
        topics.push(t);
      }
    }
    topics.push(topic);
    while (topics.length > MemoryStore.MAX_TOPICS) {
      topics.shift();
    }
    let res: string = prefix + topics.join('；');
    while (res.length > MemoryStore.MAX_SUMMARY_CHARS && topics.length > 1) {
      topics.shift();
      res = prefix + topics.join('；');
    }
    if (res.length > MemoryStore.MAX_SUMMARY_CHARS) {
      res = res.substring(0, MemoryStore.MAX_SUMMARY_CHARS - 1) + '…';
    }
    return res;
  }

  // ------------------------------------------------------------------
  // 对外：对话后调用（同步、只读写本卡小文件；Index 用 setTimeout 异步触发）
  // ------------------------------------------------------------------

  /** 把一批候选并入本卡记忆并落盘；没有候选时不写文件、原样返回 */
  static applyCandidates(filesDir: string, cardId: string, candidates: MemoryFact[],
    now: number = 0): MemoryData {
    const t: number = now > 0 ? now : Date.now();
    const data: MemoryData = MemoryStore.load(filesDir, cardId);
    if (candidates === null || candidates === undefined || candidates.length === 0) {
      return data;
    }
    data.facts = MemoryStore.mergeFacts(data.facts, candidates, t);
    data.updatedAt = t;
    MemoryStore.save(filesDir, cardId, data);
    return data;
  }

  /**
   * 一轮对话结束后的记忆更新：规则抽取事实 + 追加滚动摘要。
   * 没有抽到事实且话题不变（例如「你好」「谢谢」）时**不写文件**。
   */
  static rememberTurn(filesDir: string, cardId: string, userText: string, now: number = 0): MemoryData {
    const t: number = now > 0 ? now : Date.now();
    const data: MemoryData = MemoryStore.load(filesDir, cardId);
    const candidates: MemoryFact[] = MemoryStore.extractCandidates(userText, 'rule', t);
    const next: string = MemoryStore.nextSummary(data.summary, userText);
    if (candidates.length === 0 && next === data.summary) {
      return data;
    }
    if (candidates.length > 0) {
      data.facts = MemoryStore.mergeFacts(data.facts, candidates, t);
    }
    data.summary = next;
    data.updatedAt = t;
    MemoryStore.save(filesDir, cardId, data);
    return data;
  }

  /** 用户删除某一条事实（按 id）；找不到时不写文件 */
  static removeFact(filesDir: string, cardId: string, factId: string, now: number = 0): MemoryData {
    const data: MemoryData = MemoryStore.load(filesDir, cardId);
    const kept: MemoryFact[] = [];
    for (let i = 0; i < data.facts.length; i++) {
      if (data.facts[i].id !== factId) {
        kept.push(data.facts[i]);
      }
    }
    if (kept.length === data.facts.length) {
      return data;
    }
    data.facts = kept;
    data.updatedAt = now > 0 ? now : Date.now();
    MemoryStore.save(filesDir, cardId, data);
    return data;
  }

  /** 用户「清空记忆」：删除 memory.json（事实 + 摘要一起没）；返回空数据 */
  static clear(filesDir: string, cardId: string): MemoryData {
    const path: string = MemoryStore.pathOf(filesDir, cardId);
    if (path.length > 0) {
      try {
        if (fileIo.accessSync(path)) {
          fileIo.unlinkSync(path);
        }
      } catch (e) { /* 删不掉也不抛 */ }
    }
    return MemoryStore.empty(cardId);
  }

  // ------------------------------------------------------------------
  // 注入
  // ------------------------------------------------------------------

  /**
   * 保守 token 估算：CJK/假名/全角标点等非 ASCII 非空白字符 1 个算 1 token；
   * 连续 ASCII 字母数字算 1 token；其余 ASCII 标点各算 1。估算值 >= 真实 Qwen tokenizer 的常见中文字符数，
   * 且 promptBlock 还有 150 字的硬上限，所以「≤200 token」是双重保险。
   */
  static estimateTokens(text: string): number {
    let tokens: number = 0;
    let inWord: boolean = false;
    for (let i = 0; i < text.length; i++) {
      const ch: string = text.charAt(i);
      const code: number = text.charCodeAt(i);
      const isAsciiWord: boolean = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
      if (isAsciiWord) {
        if (!inWord) {
          tokens++;
          inWord = true;
        }
        continue;
      }
      inWord = false;
      if (ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r') {
        continue;
      }
      tokens++;
    }
    return tokens;
  }

  /**
   * 由记忆数据生成注入段；空记忆（无事实且无摘要）返回空串（调用方此时不注入）。
   * 段内保持 ≤ MAX_PROMPT_CHARS 字符（最新的事实优先，摘要放最后且仅在放得下时加入）。
   */
  static promptBlockOf(data: MemoryData): string {
    if (data === null || data === undefined) {
      return '';
    }
    const facts: MemoryFact[] = data.facts.slice();
    facts.sort((a: MemoryFact, b: MemoryFact): number => {
      if (b.updatedAt !== a.updatedAt) {
        return b.updatedAt - a.updatedAt;
      }
      return b.createdAt - a.createdAt;
    });
    const lines: string[] = [];
    for (let i = 0; i < facts.length && lines.length < 6; i++) {
      const text: string = MemoryStore.clampText(facts[i].text, MemoryStore.MAX_FACT_CHARS);
      if (text.length > 0) {
        lines.push('- ' + text);
      }
    }
    const sum: string = MemoryStore.clampText(data.summary, MemoryStore.MAX_SUMMARY_CHARS);
    if (sum.length > 0) {
      lines.push('- ' + sum);
    }
    if (lines.length === 0) {
      return '';
    }
    const header: string = MemoryStore.PROMPT_HEADER;
    let out: string = header;
    for (let i = 0; i < lines.length; i++) {
      const cand: string = out + '\n' + lines[i];
      if (cand.length <= MemoryStore.MAX_PROMPT_CHARS) {
        out = cand;
      }
    }
    // 兜底：单行都放不下（例如极长摘要）时不注入空标题
    return out === header ? '' : out;
  }

  /** 从磁盘读本卡记忆并生成注入段；没有记忆 / 读失败返回空串 */
  static promptBlock(filesDir: string, cardId: string): string {
    return MemoryStore.promptBlockOf(MemoryStore.load(filesDir, cardId));
  }

  // ------------------------------------------------------------------
  // 可选 LLM 抽取钩子（默认不启用；调用方传入 invoke 才会被调用）
  // ------------------------------------------------------------------

  /** 给 LLM 的抽取提示词（一行 JSON 数组；无事实时 []） */
  static llmPrompt(userText: string): string {
    return '你是记忆抽取器。从用户这句话里抽取值得长期记住的、关于用户本人的事实。\n'
      + '只输出一个 JSON 数组，每项 {"kind":"...","value":"..."}，没有就输出 []。\n'
      + 'kind 只能是 name（称呼）/ like（喜欢）/ dislike（不喜欢）/ birthday（生日）/ date（重要日子）/ habit（习惯偏好）。\n'
      + '不要抽取密码、验证码、证件、银行卡、手机号、住址、工资等敏感信息；不要编造。\n'
      + '用户：' + MemoryStore.clampText(userText, MemoryStore.MAX_INPUT_CHARS);
  }

  private static normalizeLlmKind(kind: string): string {
    if (kind === 'preference' || kind === 'prefer') {
      return 'like';
    }
    if (kind === 'name' || kind === 'like' || kind === 'dislike' || kind === 'birthday' || kind === 'date' || kind === 'habit') {
      return kind;
    }
    return '';
  }

  private static factFromLlm(kindRaw: string, valueRaw: string, now: number): MemoryFact | null {
    const kind: string = MemoryStore.normalizeLlmKind(kindRaw);
    if (kind.length === 0) {
      return null;
    }
    let value: string = (valueRaw !== null && valueRaw !== undefined) ? valueRaw.trim() : '';
    if (value.indexOf('用户') === 0) {
      // 模型可能直接给了完整句子：去掉前缀后再按 kind 归一
      value = value.replace(/^用户(叫|喜欢|不喜欢|生日是|习惯|经常|总是|通常|一般|偏爱|偏好|平时)?/, '').trim();
    }
    value = MemoryStore.cleanPayload(value);
    if (value.length === 0) {
      return null;
    }
    let text: string = '';
    if (kind === 'name') {
      text = '用户叫' + value;
    } else if (kind === 'like') {
      text = '用户喜欢' + value;
    } else if (kind === 'dislike') {
      text = '用户不喜欢' + value;
    } else if (kind === 'birthday') {
      text = '用户生日是' + value;
    } else if (kind === 'date') {
      text = '用户提到：' + value;
    } else if (kind === 'habit') {
      text = /^(习惯|经常|总是|通常|一般|偏爱|偏好|平时)/.test(value) ? ('用户' + value) : ('用户习惯：' + value);
    }
    if (text.length === 0 || SENSITIVE_RE.test(text)) {
      return null;
    }
    const key: string = kind + ':' + value.toLowerCase();
    return {
      id: 'f_' + MemoryStore.hashKey(key),
      kind: kind,
      text: MemoryStore.clampText(text, MemoryStore.MAX_FACT_CHARS),
      key: key,
      source: 'llm',
      createdAt: now,
      updatedAt: now
    };
  }

  /**
   * 解析 LLM 返回的 JSON 数组 `[{"kind":"like","value":"猫"}]`；解析失败再按行 `kind:value` 兜底。
   * 输出仍会做敏感词/噪声过滤与长度上限。
   */
  static parseLlmCandidates(raw: string, now: number = 0): MemoryFact[] {
    const t: number = now > 0 ? now : Date.now();
    const out: MemoryFact[] = [];
    if (raw === null || raw === undefined) {
      return out;
    }
    const text: string = raw.replace(/```(?:json)?/gi, '').replace(/```/g, '').trim();
    if (text.length === 0) {
      return out;
    }
    const left: number = text.indexOf('[');
    const right: number = text.lastIndexOf(']');
    if (left >= 0 && right > left) {
      try {
        const arr: LlmFactRaw[] = JSON.parse(text.substring(left, right + 1)) as LlmFactRaw[];
        if (Array.isArray(arr)) {
          for (let i = 0; i < arr.length && i < 12; i++) {
            const item: LlmFactRaw = arr[i];
            if (item === null || item === undefined) {
              continue;
            }
            const kind: string = (typeof item.kind === 'string') ? item.kind.trim().toLowerCase() : '';
            let val: string = '';
            if (typeof item.value === 'string') {
              val = item.value;
            } else if (typeof item.text === 'string') {
              val = item.text;
            }
            const f: MemoryFact | null = MemoryStore.factFromLlm(kind, val, t);
            if (f !== null) {
              MemoryStore.pushParsed(out, f);
            }
          }
          if (out.length > 0) {
            return out;
          }
        }
      } catch (e) { /* 落到行解析兜底 */ }
    }
    const lines: string[] = text.split(/\r?\n/);
    for (let i = 0; i < lines.length && i < 12; i++) {
      const line: string = lines[i].replace(/^[\s\-*]+/, '').trim();
      const colon: number = line.indexOf(':');
      const colon2: number = colon >= 0 ? colon : line.indexOf('：');
      if (colon2 <= 0) {
        continue;
      }
      const kindRaw: string = line.substring(0, colon2).trim();
      const valRaw: string = line.substring(colon2 + 1).trim();
      const f: MemoryFact | null = MemoryStore.factFromLlm(kindRaw, valRaw, t);
      if (f !== null) {
        MemoryStore.pushParsed(out, f);
      }
    }
    return out;
  }

  private static pushParsed(out: MemoryFact[], f: MemoryFact): void {
    for (let i = 0; i < out.length; i++) {
      if (out[i].key === f.key) {
        return;
      }
    }
    out.push(f);
  }

  /**
   * 可选 LLM 抽取：规则结果 + （若提供 invoke）LLM 结果，按 key 去重（规则优先）。
   * 失败 / 超时 / 返回空都由调用方或这里兜住，**绝不因 LLM 失败丢掉规则结果**。
   * 默认链路不传 invoke（Index 走纯规则，0 额外模型调用）。
   */
  static async extractWithLlm(text: string, invoke: ((prompt: string) => Promise<string>) | null,
    now: number = 0): Promise<MemoryFact[]> {
    const t: number = now > 0 ? now : Date.now();
    const out: MemoryFact[] = MemoryStore.extractCandidates(text, 'rule', t);
    if (invoke === null || invoke === undefined) {
      return out;
    }
    try {
      const raw: string = await invoke(MemoryStore.llmPrompt(text));
      const extra: MemoryFact[] = MemoryStore.parseLlmCandidates(raw, t);
      for (let i = 0; i < extra.length; i++) {
        MemoryStore.pushParsed(out, extra[i]);
      }
    } catch (e) {
      // LLM 可选：失败就只用规则结果
    }
    return out;
  }
}
