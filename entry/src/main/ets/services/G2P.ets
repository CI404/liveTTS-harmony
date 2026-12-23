import { resourceManager } from '@kit.LocalizationKit';
import { util } from '@kit.ArkTS';
import { fileIo } from '@kit.CoreFileKit';
import { CardLanguage } from './CardLanguage';

/** 假名表一行（PC 端 pyopenjtalk 抽出） */
interface KanaRow {
  kana: string;
  guess: string;
  phonemes: string[];
}

/** 带声调词典条目（扁平数组格式，ArkTS 好解析） */
interface AccentEntry {
  w: string;
  p: string;
  g: string;
}

interface AccentRoot {
  entries: AccentEntry[];
}

/** 日语全文词典（rawfile/g2p/ja_dict.json）：表層 -> "かな読み,アクセント型" */
interface JaDictRoot {
  v?: number;
  entries?: Record<string, string>;
}

/** 中文词典（rawfile/g2p/zh_dict.json）：词/单字 -> 带调拼音，音节 -> [声母, 韵母] */
interface ZhDictRoot {
  v?: number;
  syllables?: Record<string, string[]>;
  chars?: Record<string, string>;
  words?: Record<string, string>;
}

/** 假名 -> IPA 的一个「拍」块；mora=false 是标点/空白（不参与音高重音计数） */
class KanaChunk {
  ipa: string = '';
  mora: boolean = false;
}

/** G2P 结果 */
export class G2PResult {
  phonemes: string = '';
  ids: number[] = [];
  /** 词典命中率（0-1），用于诊断前端覆盖情况 */
  dictHitRatio: number = 0;
  /** 本次实际走的路由：ja / zh / other */
  lang: string = '';
}

/**
 * 词典来源与 symbols 兼容性统计（只读诊断用，不参与合成）。
 *
 * 为什么要有它：卡片缺字典时是「静默兜底」，不记录来源就没人知道刚才那句
 * 到底是用卡片的词表、内置词表还是只剩硬编码两条念的。
 */
export class G2PStats {
  /** 假名表来源：card / builtin / hardcoded */
  kanaSource: string = 'none';
  /** 声调词典来源：card / builtin / none */
  accentSource: string = 'none';
  kanaEntries: number = 0;
  accentEntries: number = 0;
  /** 表里有、但模型 symbols 里没有的音素（去重；加载时统计，会被跳过而不是报错） */
  unknownPhonemes: number = 0;
  /** 真正合成时因 symbols 缺失被丢掉的音素字符/符号数（运行累计） */
  droppedPhonemes: number = 0;

  // ---- 2026-12-15 方案 C：语言路由 + 全文词典 ----
  /** 实际路由：ja / zh / other（other = 不认识/符号不兼容，优雅降级） */
  lang: string = 'other';
  /** 语音符号表判定的语言：ja / zh / other */
  voiceLang: string = 'other';
  /** 卡片语言（manifest / 缓存推断，ja / zh / 空串） */
  cardLang: string = '';
  /** 日语全文词典：rawfile / none */
  jpDictSource: string = 'none';
  jpDictEntries: number = 0;
  /** 中文词典：rawfile / none；zhWords/zhChars 条目数；zhMode = combined / separate / none */
  zhDictSource: string = 'none';
  zhDictEntries: number = 0;
  zhWords: number = 0;
  zhChars: number = 0;
  zhMode: string = 'none';
  /** 运行时累计：日语全文词典命中词数/覆盖字符数；声调词典命中次数；未收录汉字数 */
  jpDictHits: number = 0;
  jpDictChars: number = 0;
  accentHits: number = 0;
  unknownKanji: number = 0;
  /** 运行时累计：中文词命中/单字命中/未收录汉字/缺符号跳过次数 */
  zhWordHits: number = 0;
  zhCharHits: number = 0;
  zhUnknownHan: number = 0;
  zhMissingSyllables: number = 0;
  zhSkippedChars: number = 0;
  zhMissingSymbols: number = 0;
  /** 无路由时被丢弃的文本字符数（other 降级） */
  unsupportedChars: number = 0;

  /**
   * 诊断日志一行；前三个字段（kana/accent/unknown）与旧格式完全一致（老日志解析器不受影响），
   * 新增字段追加在后面：lang / dict / hits / miss。
   */
  summary(): string {
    const dictInfo: string = this.lang === 'zh'
      ? ('zh:' + this.zhWords + '+' + this.zhChars + '/' + this.zhMode)
      : (this.lang === 'ja' ? ('ja:' + this.jpDictEntries) : 'none');
    return 'g2p: kana=' + this.kanaSource + ' accent=' + this.accentSource +
      ' unknown=' + this.unknownPhonemes +
      ' lang=' + this.lang + ' cardLang=' + (this.cardLang.length > 0 ? this.cardLang : '-') +
      ' dict=' + dictInfo +
      ' hits=' + (this.lang === 'zh' ? (this.zhWordHits + '/' + this.zhCharHits) : (this.accentHits + '/' + this.jpDictHits)) +
      ' miss=' + (this.lang === 'zh' ? (this.zhUnknownHan + '/' + this.zhMissingSymbols) : this.unknownKanji);
  }
}

/**
 * 通用 G2P：文本 -> phoneme 串 / token 串 -> token ids。
 *
 * 语言路由（方案 C，2026-12-15）：
 *   由卡片语言（优先）+ vits/meta.json 的 symbols 形态 + g2p_type 决定，**不按每句文本猜**：
 *     ja  : 日语 kana-IPA 符号表（HK416 68 符号 / xya 52 符号）-> 日文路径
 *           卡内 accent_dict（整词 IPA+↑↓，最高优先）-> 内置 accent_dict -> 全文 ja_dict
 *           （表層 -> かな読み + アクセント型 -> kana 表 -> 音素）-> 假名规则兜底
 *     zh  : 中文拼音型 VITS 符号表（vits_chinese 风格：声母 + 韵母+声调 / 或韵母+声调数字）
 *           -> zh_dict（最长匹配词 -> 单字 -> 拼音）-> 按卡内 symbols 决定合并/分开输出
 *     other: 无法识别 / 符号不兼容 -> 不输出 token（统计 unsupportedChars，不崩）
 *
 * 日语字典兜底（loadWithFallback 语义保持）：卡片自己的 kana_phoneme/accent_dict 优先，
 * 缺失/解析失败/有效条目 < 20 时回落 rawfile/g2p/ 的内置表；再不行硬编码 は/へ。
 * 中文只有内置 zh_dict（没有卡片级词表协议）。
 *
 * symbols 兼容性：模型没有的音素/token 逐个跳过并计数（stats.droppedPhonemes /
 * stats.zhMissingSymbols），绝不让整句因为一个符号缺失就失败。
 */
export class G2P {
  private symbols: string[] = [];
  private sym2id: Map<string, number> = new Map<string, number>();
  private addBlank: boolean = true;

  private kanaMap: Map<string, string[]> = new Map<string, string[]>();
  private accent: Map<string, string> = new Map<string, string>();
  private accentKeys: string[] = [];
  private maxKeyLen: number = 1;

  /** 日语全文词典：表層 -> "reading,accent"；按首字记录最长 key 长度，避免每个位置全表扫 */
  private jpDict: Map<string, string> = new Map<string, string>();
  private jpMaxByFirst: Map<string, number> = new Map<string, number>();

  /** 中文词典 */
  private zhWords: Map<string, string> = new Map<string, string>();
  private zhMaxByFirst: Map<string, number> = new Map<string, number>();
  private zhChars: Map<string, string> = new Map<string, string>();
  private zhSyllables: Map<string, string[]> = new Map<string, string[]>();
  private zhMissing: Set<string> = new Set<string>();
  /** combined = 韵母+声调 合并成一个符号（ang1）；separate = 韵母、声调数字分开 */
  private zhMode: string = 'none';

  /** 路由：ja / zh / other */
  private route: string = 'other';
  private hasUp: boolean = false;
  private hasDown: boolean = false;

  private loaded: boolean = false;

  /** 最近一次加载的来源 / symbols 兼容统计（Index 把它写进 diag.log） */
  stats: G2PStats = new G2PStats();

  /** 内置兜底字典：随包分发的 rawfile 相对路径 */
  private static readonly BUILTIN_KANA: string = 'g2p/kana_phoneme.json';
  private static readonly BUILTIN_ACCENT: string = 'g2p/accent_dict.json';
  private static readonly BUILTIN_JA_DICT: string = 'g2p/ja_dict.json';
  private static readonly BUILTIN_ZH_DICT: string = 'g2p/zh_dict.json';
  /** 有效条目少于这个数就认为「卡片的字典不可用」，回落内置 */
  private static readonly MIN_ENTRIES: number = 20;

  constructor(symbols: string[], addBlank: boolean) {
    this.symbols = symbols;
    this.addBlank = addBlank;
    for (let i = 0; i < symbols.length; i++) {
      this.sym2id.set(symbols[i], i);
    }
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  /** 当前路由（ja / zh / other）——诊断 / 测试用 */
  getLanguage(): string {
    return this.route;
  }

  /** 读文本：绝对路径走沙箱文件（用户导入的卡），否则走 rawfile（内置卡） */
  static readText(rm: resourceManager.ResourceManager, path: string): string {
    if (path.length > 0 && path.charAt(0) === '/') {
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
    const u8: Uint8Array = rm.getRawFileContentSync(path);
    return util.TextDecoder.create('utf-8').decodeToString(u8);
  }

  /**
   * 带兜底的加载：卡片 → 内置 → 硬编码。
   *
   * 参数都按「meta 里的相对路径」传（如 "tts/kana_phoneme.json"），
   * 与 cardPrefix（meta.json 所在目录）拼成完整路径；绝对路径则原样使用。
   *
   * metaG2pType / cardLang 是 2026-12-15 追加的可选参数（老调用不传也能跑）：
   *   - metaG2pType: meta.g2p_type（如 ja-kana-dict / zh-pinyin / espeak），用于符号相同时的消歧；
   *   - cardLang: 卡片的角色语言（ja / zh）；G2P 路由以它为准，未传时按符号表推断。
   */
  loadWithFallback(rm: resourceManager.ResourceManager, cardPrefix: string,
    metaKanaPath: string, metaAccentPath: string,
    metaG2pType: string = '', cardLang: string = ''): void {
    this.kanaMap.clear();
    this.accent.clear();
    this.accentKeys = [];
    this.maxKeyLen = 1;
    this.jpDict.clear();
    this.jpMaxByFirst.clear();
    this.zhWords.clear();
    this.zhMaxByFirst.clear();
    this.zhChars.clear();
    this.zhSyllables.clear();
    this.zhMissing.clear();
    this.zhMode = 'none';
    this.hasUp = false;
    this.hasDown = false;
    this.stats = new G2PStats();

    // ---- 0) 语言路由（按卡片语言 + 符号表形态，一次决定） ----
    const voiceLang: string = CardLanguage.detectVoiceLanguage(this.symbols,
      metaG2pType === undefined || metaG2pType === null ? '' : metaG2pType);
    const normCardLang: string = CardLanguage.normalizeLang(cardLang);
    const declaredCard: string = (normCardLang === 'ja' || normCardLang === 'zh') ? normCardLang : '';
    let route: string = CardLanguage.routeFor(declaredCard, voiceLang, this.symbols);
    this.stats.voiceLang = voiceLang;
    this.stats.cardLang = declaredCard;
    this.stats.lang = route;

    if (route === 'ja') {
      // ---- 1) 假名表：卡片 → 内置 → 硬编码 ----
      const cardKanaTxt: string | null = G2P.tryReadText(rm, G2P.joinPath(cardPrefix, metaKanaPath));
      const cardKanaRows: KanaRow[] | null = cardKanaTxt === null ? null : G2P.parseKanaRows(cardKanaTxt);
      if (cardKanaRows !== null) {
        const n: number = this.fillKanaMap(cardKanaRows);
        if (n >= G2P.MIN_ENTRIES) {
          this.stats.kanaSource = 'card';
          this.stats.kanaEntries = n;
        } else {
          this.kanaMap.clear();
        }
      }
      if (this.stats.kanaSource === 'none') {
        const builtinTxt: string | null = G2P.tryReadText(rm, G2P.BUILTIN_KANA);
        const builtinRows: KanaRow[] | null = builtinTxt === null ? null : G2P.parseKanaRows(builtinTxt);
        if (builtinRows !== null) {
          const n: number = this.fillKanaMap(builtinRows);
          if (n >= G2P.MIN_ENTRIES) {
            this.stats.kanaSource = 'builtin';
            this.stats.kanaEntries = n;
          } else {
            this.kanaMap.clear();
          }
        }
      }
      this.normalizeKana();
      if (this.stats.kanaSource === 'none') {
        // 最后的硬编码：只有 は / へ 两条（= 加内置字典之前的老行为）
        this.stats.kanaSource = 'hardcoded';
        this.stats.kanaEntries = this.kanaMap.size;
      }

      // ---- 2) 声调词典：卡片 → 内置 → 没有（只剩无声调规则） ----
      let accentN: number = this.tryLoadAccent(G2P.tryReadText(rm, G2P.joinPath(cardPrefix, metaAccentPath)));
      if (accentN >= G2P.MIN_ENTRIES) {
        this.stats.accentSource = 'card';
        this.stats.accentEntries = accentN;
      } else {
        accentN = this.tryLoadAccent(G2P.tryReadText(rm, G2P.BUILTIN_ACCENT));
        if (accentN >= G2P.MIN_ENTRIES) {
          this.stats.accentSource = 'builtin';
          this.stats.accentEntries = accentN;
        } else {
          this.stats.accentSource = 'none';
          this.stats.accentEntries = 0;
        }
      }

      // ---- 3) 日语全文词典（rawfile/g2p/ja_dict.json；缺失/坏了不影响旧兜底） ----
      const jaN: number = this.tryLoadJpDict(rm);
      if (jaN > 0) {
        this.stats.jpDictSource = 'rawfile';
        this.stats.jpDictEntries = jaN;
      }
      this.hasUp = this.sym2id.get('↑') !== undefined;
      this.hasDown = this.sym2id.get('↓') !== undefined;

      // ---- 4) symbols 兼容性统计（缺失的音素在 textToIds 里跳过，不会打断整句）----
      this.stats.unknownPhonemes = this.countUnknownPhonemes();
    } else if (route === 'zh') {
      // ---- 中文：加载内置 zh_dict，确认符号表支持哪种声调形态 ----
      const zhN: number = this.tryLoadZhDict(rm);
      if (zhN > 0) {
        this.stats.zhDictSource = 'rawfile';
        this.stats.zhDictEntries = zhN;
        this.stats.zhWords = this.zhWords.size;
        this.stats.zhChars = this.zhChars.size;
        this.zhMode = this.detectZhMode();
        this.stats.zhMode = this.zhMode;
      }
      if (this.zhMode === 'none' || zhN === 0) {
        // 拼音符号不完整 / 词典没加载到 → 不硬读，降级 other（统计 + 调用方日志）
        route = 'other';
        this.stats.lang = 'other';
      } else {
        this.collectZhMissing();
        this.stats.zhMissingSymbols = this.zhMissing.size;
        this.stats.unknownPhonemes = this.zhMissing.size;
      }
    }
    this.route = route;
    this.loaded = true;
  }

  /**
   * 兼容旧签名：路径已经带卡片前缀（绝对路径）或本身就是 rawfile 相对路径。
   * 新代码请用 loadWithFallback（它能区分卡片与内置兜底）。
   */
  load(rm: resourceManager.ResourceManager, kanaTablePath: string, accentDictPath: string): void {
    this.loadWithFallback(rm, '', kanaTablePath, accentDictPath);
  }

  /** 拼路径：meta 里的 kana_table / accent_dict 相对 meta.json 所在目录 */
  private static joinPath(prefix: string, p: string): string {
    if (!p || p.length === 0) {
      return '';
    }
    if (p.charAt(0) === '/') {
      return p;
    }
    if (prefix.length === 0 || prefix.charAt(prefix.length - 1) === '/') {
      return prefix + p;
    }
    return prefix + '/' + p;
  }

  /** 读文件；缺失 / 权限 / 是目录等任何异常都当成「没有」，交给下一级兜底 */
  private static tryReadText(rm: resourceManager.ResourceManager, path: string): string | null {
    if (path.length === 0) {
      return null;
    }
    try {
      return G2P.readText(rm, path);
    } catch (e) {
      return null;
    }
  }

  /** 解析假名表；不是数组 / 条目太少都返回 null（= 不可用） */
  private static parseKanaRows(txt: string): KanaRow[] | null {
    try {
      const rows: KanaRow[] = JSON.parse(txt) as KanaRow[];
      if (rows === null || rows === undefined || !Array.isArray(rows) || rows.length < G2P.MIN_ENTRIES) {
        return null;
      }
      return rows;
    } catch (e) {
      return null;
    }
  }

  /** 把行填进 kanaMap（跳过结构不对的行），返回实际收下的条目数 */
  private fillKanaMap(rows: KanaRow[]): number {
    let n = 0;
    for (let i = 0; i < rows.length; i++) {
      const r: KanaRow = rows[i];
      if (r === null || r === undefined || !r.kana || r.kana.length === 0) {
        continue;
      }
      if (r.phonemes === undefined || r.phonemes === null || !Array.isArray(r.phonemes)) {
        continue;
      }
      this.kanaMap.set(r.kana, r.phonemes);
      n++;
    }
    return n;
  }

  /** 规则表的后处理（与卡片时代行为一致，任何来源都要过一遍） */
  private normalizeKana(): void {
    // 单独喂「は」给 pyopenjtalk 会被当助词读 wa；未命中词典的孤立「は」本来就是助词
    this.kanaMap.set('は', ['w', 'a']);
    this.kanaMap.set('へ', ['e']);
    // 「ー」不能按符号查表，要走长音规则
    this.kanaMap.delete('ー');
  }

  /** 读声调词典；不可用（解析失败 / 条目 < 20 / 无 entries）清空并返回 0 */
  private tryLoadAccent(txt: string | null): number {
    if (txt === null) {
      return 0;
    }
    let n = 0;
    try {
      n = this.loadAccentJson(txt);
    } catch (e) {
      n = 0;
    }
    if (n < G2P.MIN_ENTRIES) {
      this.accent.clear();
      this.accentKeys = [];
      this.maxKeyLen = 1;
      return 0;
    }
    return n;
  }

  /** 载入日语全文词典；解析失败/条目太少 → 清空返回 0（不影响旧路径） */
  private tryLoadJpDict(rm: resourceManager.ResourceManager): number {
    const txt: string | null = G2P.tryReadText(rm, G2P.BUILTIN_JA_DICT);
    if (txt === null) {
      return 0;
    }
    try {
      const root: JaDictRoot = JSON.parse(txt) as JaDictRoot;
      if (root === null || root === undefined || root.entries === undefined || root.entries === null) {
        return 0;
      }
      const entries: Record<string, string> = root.entries;
      const keys: string[] = Object.keys(entries);
      for (let i = 0; i < keys.length; i++) {
        const k: string = keys[i];
        const v: string = entries[k];
        if (k.length === 0 || v === undefined || v === null || v.length === 0) {
          continue;
        }
        this.jpDict.set(k, v);
        const first: string = k.charAt(0);
        const old: number | undefined = this.jpMaxByFirst.get(first);
        if (old === undefined || k.length > old) {
          this.jpMaxByFirst.set(first, k.length);
        }
      }
      if (this.jpDict.size < G2P.MIN_ENTRIES) {
        this.jpDict.clear();
        this.jpMaxByFirst.clear();
        return 0;
      }
      return this.jpDict.size;
    } catch (e) {
      this.jpDict.clear();
      this.jpMaxByFirst.clear();
      return 0;
    }
  }

  /** 载入中文词典；解析失败 → 清空返回 0 */
  private tryLoadZhDict(rm: resourceManager.ResourceManager): number {
    const txt: string | null = G2P.tryReadText(rm, G2P.BUILTIN_ZH_DICT);
    if (txt === null) {
      return 0;
    }
    try {
      const root: ZhDictRoot = JSON.parse(txt) as ZhDictRoot;
      if (root === null || root === undefined || root.words === undefined || root.words === null ||
        root.chars === undefined || root.chars === null || root.syllables === undefined ||
        root.syllables === null) {
        return 0;
      }
      const syllables: Record<string, string[]> = root.syllables;
      const sylKeys: string[] = Object.keys(syllables);
      for (let i = 0; i < sylKeys.length; i++) {
        const pair: string[] = syllables[sylKeys[i]];
        if (pair !== undefined && pair !== null && pair.length >= 2) {
          this.zhSyllables.set(sylKeys[i], pair);
        }
      }
      const chars: Record<string, string> = root.chars;
      const charKeys: string[] = Object.keys(chars);
      for (let i = 0; i < charKeys.length; i++) {
        const v: string = chars[charKeys[i]];
        if (v !== undefined && v !== null && v.length > 0) {
          this.zhChars.set(charKeys[i], v);
        }
      }
      const words: Record<string, string> = root.words;
      const wordKeys: string[] = Object.keys(words);
      for (let i = 0; i < wordKeys.length; i++) {
        const k: string = wordKeys[i];
        const v: string = words[k];
        if (k.length === 0 || v === undefined || v === null || v.length === 0) {
          continue;
        }
        this.zhWords.set(k, v);
        const first: string = k.charAt(0);
        const old: number | undefined = this.zhMaxByFirst.get(first);
        if (old === undefined || k.length > old) {
          this.zhMaxByFirst.set(first, k.length);
        }
      }
      if (this.zhWords.size < G2P.MIN_ENTRIES || this.zhSyllables.size < 50) {
        this.zhWords.clear();
        this.zhChars.clear();
        this.zhSyllables.clear();
        this.zhMaxByFirst.clear();
        return 0;
      }
      return this.zhWords.size + this.zhChars.size;
    } catch (e) {
      this.zhWords.clear();
      this.zhChars.clear();
      this.zhSyllables.clear();
      this.zhMaxByFirst.clear();
      return 0;
    }
  }

  /** 中文符号表形态：combined（韵母+声调 合并）/ separate（韵母 + 声调数字）/ none */
  private detectZhMode(): string {
    let combinedHits: number = 0;
    let finalHits: number = 0;
    let digitHits: number = 0;
    for (let t = 1; t <= 5; t++) {
      if (this.sym2id.get(t.toString()) !== undefined) {
        digitHits++;
      }
    }
    const finals: string[] = [];
    this.zhSyllables.forEach((pair: string[]) => {
      if (finals.indexOf(pair[1]) < 0) {
        finals.push(pair[1]);
      }
    });
    for (let i = 0; i < finals.length; i++) {
      const fin: string = finals[i];
      if (this.sym2id.get(fin) !== undefined) {
        finalHits++;
      }
      for (let t = 1; t <= 5; t++) {
        if (this.sym2id.get(fin + t.toString()) !== undefined) {
          combinedHits++;
        }
      }
    }
    if (combinedHits >= 20) {
      return 'combined';
    }
    if (digitHits >= 4 && finalHits >= 15) {
      return 'separate';
    }
    return 'none';
  }

  /** 韵母别名：不同中文 VITS 表的韵母记法略有差异（ui/uei、un/uen、iu/iou、v/ü…） */
  private zhFinalAliases(fin: string): string[] {
    if (fin === 'uei') {
      return ['uei', 'ui'];
    }
    if (fin === 'uen') {
      return ['uen', 'un'];
    }
    if (fin === 'iou') {
      return ['iou', 'iu'];
    }
    if (fin === 'ii') {
      return ['ii', 'i'];
    }
    if (fin === 'iii') {
      return ['iii', 'i'];
    }
    if (fin === 'v') {
      return ['v', 'ü'];
    }
    if (fin === 've') {
      return ['ve', 'üe', 'ue'];
    }
    if (fin === 'van') {
      return ['van', 'üan', 'uan'];
    }
    if (fin === 'vn') {
      return ['vn', 'ün', 'un'];
    }
    return [fin];
  }

  /** 在 symbols 里找一个可用的韵母+声调（合并）token；找不到返回 '' */
  private zhFindToneFinal(fin: string, tone: number): string {
    const cands: string[] = this.zhFinalAliases(fin);
    const ts: string = tone.toString();
    for (let i = 0; i < cands.length; i++) {
      if (this.sym2id.get(cands[i] + ts) !== undefined) {
        return cands[i] + ts;
      }
    }
    if (tone === 5) {
      for (let i = 0; i < cands.length; i++) {
        if (this.sym2id.get(cands[i]) !== undefined) {
          return cands[i];
        }
      }
    }
    return '';
  }

  /** 在 symbols 里找一个可用的无调韵母 token；找不到返回 '' */
  private zhFindFinal(fin: string): string {
    const cands: string[] = this.zhFinalAliases(fin);
    for (let i = 0; i < cands.length; i++) {
      if (this.sym2id.get(cands[i]) !== undefined) {
        return cands[i];
      }
    }
    return '';
  }

  /** 加载时统计：词典会用到的符号里，卡内 symbols 没有的有哪些（去重） */
  private collectZhMissing(): void {
    this.zhSyllables.forEach((pair: string[]) => {
      const ini: string = pair[0];
      const fin: string = pair[1];
      if (this.sym2id.get(ini) === undefined) {
        this.zhMissing.add(ini);
      }
      for (let t = 1; t <= 5; t++) {
        if (this.zhMode === 'combined') {
          if (this.zhFindToneFinal(fin, t).length === 0) {
            this.zhMissing.add(fin + t.toString());
          }
        } else if (this.zhMode === 'separate') {
          if (this.zhFindFinal(fin).length === 0) {
            this.zhMissing.add(fin);
          }
          if (this.sym2id.get(t.toString()) === undefined) {
            this.zhMissing.add(t.toString());
          }
        }
      }
    });
  }

  private addZhMissing(token: string): void {
    if (!this.zhMissing.has(token)) {
      this.zhMissing.add(token);
      this.stats.zhMissingSymbols = this.zhMissing.size;
      this.stats.unknownPhonemes = this.zhMissing.size;
    }
    this.stats.droppedPhonemes++;
  }

  /**
   * 统计「表里有、模型 symbols 里没有」的音素字符（去重）。
   * 只为诊断：合成时这些字符会被跳过并累加 stats.droppedPhonemes。
   */
  private countUnknownPhonemes(): number {
    const unknown: Set<string> = new Set<string>();
    this.kanaMap.forEach((ph: string[]) => {
      const ipa: string = G2P.phonemesToIpa(ph);
      for (let j = 0; j < ipa.length; j++) {
        if (this.sym2id.get(ipa.charAt(j)) === undefined) {
          unknown.add(ipa.charAt(j));
        }
      }
    });
    this.accent.forEach((p: string) => {
      for (let i = 0; i < p.length; i++) {
        if (this.sym2id.get(p.charAt(i)) === undefined) {
          unknown.add(p.charAt(i));
        }
      }
    });
    return unknown.size;
  }

  /** 解析声调词典，返回有效条目数（结构不对的条目跳过，不整体失败） */
  private loadAccentJson(txt: string): number {
    // 结构（扁平数组）：{ "entries": [ {"w": 词, "p": 带声调音素串, "g": "kanji"|"kana"} ] }
    this.accent.clear();
    const root: AccentRoot = JSON.parse(txt) as AccentRoot;
    if (root === null || root === undefined || root.entries === undefined || root.entries === null ||
      !Array.isArray(root.entries)) {
      return 0;
    }
    for (let i = 0; i < root.entries.length; i++) {
      const e: AccentEntry = root.entries[i];
      if (e === null || e === undefined || !e.w || e.p === undefined || e.p === null) {
        continue;
      }
      this.accent.set(e.w, e.p);
    }
    this.accentKeys = Array.from(this.accent.keys());
    this.accentKeys.sort((a: string, b: string) => b.length - a.length);
    for (let i = 0; i < this.accentKeys.length; i++) {
      if (this.accentKeys[i].length > this.maxKeyLen) {
        this.maxKeyLen = this.accentKeys[i].length;
      }
    }
    return this.accent.size;
  }

  /** 片假名 -> 平假名 */
  private static kataToHira(s: string): string {
    let out = '';
    for (let i = 0; i < s.length; i++) {
      const c: number = s.charCodeAt(i);
      if (c >= 0x30A1 && c <= 0x30F6) {
        out += String.fromCharCode(c - 0x60);
      } else {
        out += s.charAt(i);
      }
    }
    return out;
  }

  private static isKanji(ch: string): boolean {
    const c: number = ch.charCodeAt(0);
    return c >= 0x4E00 && c <= 0x9FFF;
  }

  private static isHanChar(ch: string): boolean {
    const c: number = ch.charCodeAt(0);
    return (c >= 0x4E00 && c <= 0x9FFF) || (c >= 0x3400 && c <= 0x4DBF);
  }

  private static isVowelSymbol(p: string): boolean {
    return p === 'a' || p === 'i' || p === 'u' || p === 'e' || p === 'o';
  }

  /** IPA 串里最后一个元音（长音 ー 复制它；没有返回 ''） */
  private static lastVowelOf(ipa: string): string {
    for (let i = ipa.length - 1; i >= 0; i--) {
      const c: string = ipa.charAt(i);
      if (c === 'a' || c === 'i' || c === 'u' || c === 'e' || c === 'o' || c === 'ɯ') {
        return c;
      }
    }
    return '';
  }

  /** 单个音素名 -> IPA 串（与旧实现逐字符一致） */
  private static phonemeToIpa(p: string): string {
    let s = p;
    s = s.split('ch').join('ʧ');
    s = s.split('sh').join('ʃ');
    s = s.split('cl').join('Q');
    s = s.split('ts').join('ʦ');
    s = s.split('u').join('ɯ');
    return s;
  }

  /** 音素列表 -> 最终 IPA 串（复刻 zh_ja_mixture_cleaners 的日语替换） */
  private static phonemesToIpa(phs: string[]): string {
    let s = '';
    for (let i = 0; i < phs.length; i++) {
      s += phs[i];
    }
    return G2P.phonemeToIpa(s);
  }

  /**
   * 假名串 -> 拍块列表（含 IPA 与 mora 标记）。
   * 与旧 kanaToPhonemes 完全同一套规则（促音/拨音/长音/标点/2 字拗音优先）。
   */
  private kanaChunks(text: string): KanaChunk[] {
    const hira: string = G2P.kataToHira(text);
    const out: KanaChunk[] = [];
    let lastSeg = '';
    let lastVowel = '';
    let lastTail = '';
    let i = 0;
    while (i < hira.length) {
      let matched = false;
      for (let ln = 2; ln >= 1; ln--) {
        if (i + ln > hira.length) {
          continue;
        }
        const seg: string = hira.substring(i, i + ln);
        const ph: string[] | undefined = this.kanaMap.get(seg);
        if (ph === undefined) {
          continue;
        }
        let ipa = '';
        // 长音：「お段+う」「え段+い」（片假名侧由 kataToHira 折成平假名；ー 单独处理）
        if (seg === 'う' && out.length > 0 && lastSeg.length > 0 && lastTail === 'o' &&
          'おこごそぞとのほぼぽもよろょ'.indexOf(lastSeg.charAt(lastSeg.length - 1)) >= 0) {
          ipa = 'o';
        } else if (seg === 'い' && out.length > 0 && lastSeg.length > 0 && lastTail === 'e' &&
          'えけげせぜてでねへべぺめれ'.indexOf(lastSeg.charAt(lastSeg.length - 1)) >= 0) {
          ipa = 'e';
        } else {
          ipa = G2P.phonemesToIpa(ph);
        }
        if (ipa.length > 0) {
          const chunk: KanaChunk = new KanaChunk();
          chunk.ipa = ipa;
          chunk.mora = true;
          out.push(chunk);
        }
        if (ipa.length > 0) {
          lastTail = ipa.charAt(ipa.length - 1);
          const lv: string = G2P.lastVowelOf(ipa);
          if (lv.length > 0) {
            lastVowel = lv;
          }
        }
        lastSeg = seg;
        i += ln;
        matched = true;
        break;
      }
      if (matched) {
        continue;
      }
      const ch: string = hira.charAt(i);
      let ipa = '';
      if (ch === 'っ') {
        ipa = 'Q';
      } else if (ch === 'ん') {
        ipa = 'N';
      } else if (ch === 'ー') {
        // 复制前面最后一个元音（与旧实现从 out 末尾回扫等价）
        ipa = lastVowel;
      } else if (ch === '、') {
        ipa = ',';
      } else if (ch === '。') {
        ipa = '.';
      } else if (ch === '！') {
        ipa = '!';
      } else if (ch === '？') {
        ipa = '?';
      } else if ('-,.!?…~ '.indexOf(ch) >= 0) {
        ipa = ch;
      }
      if (ipa.length > 0) {
        const chunk: KanaChunk = new KanaChunk();
        chunk.ipa = ipa;
        chunk.mora = '、。！？-,.!?…~ '.indexOf(ch) < 0;
        out.push(chunk);
      }
      const v: string = G2P.lastVowelOf(ipa);
      if (v.length > 0) {
        lastVowel = v;
      }
      if (ipa.length > 0) {
        lastTail = ipa.charAt(ipa.length - 1);
      }
      lastSeg = ch;
      i++;
    }
    return out;
  }

  /** 假名串 -> IPA 音素串（无声调，规则路径；旧 kanaToPhonemes 的对外等价物） */
  private kanaToPhonemes(text: string): string {
    const chunks: KanaChunk[] = this.kanaChunks(text);
    let out = '';
    for (let i = 0; i < chunks.length; i++) {
      out += chunks[i].ipa;
    }
    return out;
  }

  /**
   * かな読み + アクセント型 -> IPA 串 + ↑↓（词级音高重音）。
   * 规则（与现有 accent_dict 的 ↑↓ 位置逐词核对过）：
   *   acc = 0（平板）      : 第 2 拍前 ↑（≥2 拍）
   *   acc = 1（頭高）      : 第 1 拍后 ↓（有后续拍时）
   *   acc >= 2（中高/尾高）: 第 2 拍前 ↑；第 acc 拍后 ↓（仅当 acc < 总拍数）
   *   acc < 0（未知）     : 不加标记；卡内 symbols 没有 ↑/↓ 时也不加（不制造丢音）
   * 局限：不模拟跨词アクセント句连接（連濁/强调制）；卡片 accent_dict 仍整词优先、最准。
   */
  private kanaAccentToPhonemes(reading: string, accent: number): string {
    const chunks: KanaChunk[] = this.kanaChunks(reading);
    let moras = 0;
    for (let i = 0; i < chunks.length; i++) {
      if (chunks[i].mora) {
        moras++;
      }
    }
    let out = '';
    let idx = 0;
    for (let i = 0; i < chunks.length; i++) {
      out += chunks[i].ipa;
      if (!chunks[i].mora) {
        continue;
      }
      idx++;
      if (accent >= 0 && this.hasUp && idx === 1 && accent !== 1 && moras >= 2) {
        out += '↑';
      }
      if (accent >= 1 && this.hasDown && idx === accent && accent < moras) {
        out += '↓';
      }
    }
    return out;
  }

  /** 假名/汉字文本 -> IPA（旧路径：accent_dict 优先，其次全文词典，最后假名规则） */
  private jaToPhonemes(text: string): string {
    let out = '';
    let buf = '';
    let accChars = 0;
    let dictChars = 0;

    const flush = (): void => {
      if (buf.length > 0) {
        out += this.kanaToPhonemes(buf);
        buf = '';
      }
    };

    let i = 0;
    while (i < text.length) {
      // 1) 卡片/内置声调词典（整词 IPA+↑↓）——最高优先
      let hit: string | null = null;
      let hitN: number = 0;
      const maxLn: number = Math.min(this.maxKeyLen, text.length - i);
      for (let ln = maxLn; ln >= 1; ln--) {
        const seg: string = text.substring(i, i + ln);
        const v: string | undefined = this.accent.get(seg);
        if (v !== undefined) {
          hit = v;
          hitN = ln;
          break;
        }
      }
      if (hit !== null) {
        flush();
        out += hit;
        this.stats.accentHits++;
        accChars += hitN;
        i += hitN;
        continue;
      }
      // 2) 全文词典（表層 -> かな読み + アクセント型 -> kana 表 -> 音素）
      let jpVal: string | undefined = undefined;
      let jpN: number = 0;
      const ml0: number | undefined = this.jpMaxByFirst.get(text.charAt(i));
      const ml: number = Math.min(ml0 === undefined ? 0 : ml0, text.length - i);
      for (let ln = ml; ln >= 1; ln--) {
        const seg: string = text.substring(i, i + ln);
        const v: string | undefined = this.jpDict.get(seg);
        if (v !== undefined) {
          jpVal = v;
          jpN = ln;
          break;
        }
      }
      if (jpVal !== undefined) {
        const comma: number = jpVal.lastIndexOf(',');
        const reading: string = comma > 0 ? jpVal.substring(0, comma) : jpVal;
        let accent: number = -1;
        if (comma > 0) {
          const n: number = Number(jpVal.substring(comma + 1));
          if (!Number.isNaN(n)) {
            accent = n;
          }
        }
        flush();
        out += this.kanaAccentToPhonemes(reading, accent);
        this.stats.jpDictHits++;
        dictChars += jpN;
        this.stats.jpDictChars += jpN;
        i += jpN;
        continue;
      }
      // 3) 旧兜底：汉字跳过（未收录）；假名/符号进缓冲走规则
      const ch: string = text.charAt(i);
      if (G2P.isKanji(ch)) {
        flush();
        this.stats.unknownKanji++;
        i += 1;
        continue;
      }
      buf += ch;
      i += 1;
    }
    flush();
    this.pendingHitChars = accChars + dictChars;
    return out;
  }

  private pendingHitChars: number = 0;

  /** 中文：带调拼音（如 chong2）-> 卡内 symbols 的声母/韵母/声调 token */
  private emitZhSyllable(syl: string, tokens: string[]): void {
    let s: string = syl;
    let tone: number = 5;
    const last: string = s.length > 0 ? s.charAt(s.length - 1) : '';
    if (last >= '0' && last <= '9') {
      tone = Number.parseInt(last, 10);
      s = s.substring(0, s.length - 1);
    }
    s = s.replace(/ü/g, 'v');
    if (tone < 1 || tone > 5) {
      tone = 5;
    }
    const pair: string[] | undefined = this.zhSyllables.get(s);
    if (pair === undefined) {
      this.stats.zhMissingSyllables++;
      return;
    }
    const ini: string = pair[0];
    const fin: string = pair[1];
    const iniId: number | undefined = this.sym2id.get(ini);
    if (iniId !== undefined) {
      tokens.push(ini);
    } else {
      this.addZhMissing(ini);
    }
    if (this.zhMode === 'combined') {
      const tok: string = this.zhFindToneFinal(fin, tone);
      if (tok.length > 0) {
        tokens.push(tok);
      } else {
        this.addZhMissing(fin + tone.toString());
      }
    } else if (this.zhMode === 'separate') {
      const f: string = this.zhFindFinal(fin);
      if (f.length > 0) {
        tokens.push(f);
      } else {
        this.addZhMissing(fin);
      }
      const ts: string = tone.toString();
      if (this.sym2id.get(ts) !== undefined) {
        tokens.push(ts);
      } else {
        this.addZhMissing(ts);
      }
    }
  }

  /** 中文文本 -> token 串（最长匹配：词 -> 单字 -> 拼音音节；数字按单字读；标点转 sp/符号） */
  private zhToTokens(text: string): string[] {
    const tokens: string[] = [];
    let i = 0;
    while (i < text.length) {
      const ch: string = text.charAt(i);
      if (G2P.isHanChar(ch)) {
        // 1) 最长词匹配
        let hit: string | null = null;
        let hitN: number = 0;
        const ml0: number | undefined = this.zhMaxByFirst.get(ch);
        const ml: number = Math.min(ml0 === undefined ? 0 : ml0, text.length - i);
        for (let ln = ml; ln >= 2; ln--) {
          const seg: string = text.substring(i, i + ln);
          const v: string | undefined = this.zhWords.get(seg);
          if (v !== undefined) {
            hit = v;
            hitN = ln;
            break;
          }
        }
        if (hit !== null) {
          const parts: string[] = hit.split(' ');
          for (let k = 0; k < parts.length; k++) {
            if (parts[k].length > 0) {
              this.emitZhSyllable(parts[k], tokens);
            }
          }
          this.stats.zhWordHits++;
          i += hitN;
          continue;
        }
        // 2) 单字表
        const py: string | undefined = this.zhChars.get(ch);
        if (py !== undefined) {
          this.emitZhSyllable(py, tokens);
          this.stats.zhCharHits++;
          i += 1;
          continue;
        }
        this.stats.zhUnknownHan++;
        i += 1;
        continue;
      }
      // 3) 数字：逐字按中文数字读（不做「十二」「二十」等数词合成，文档注明）
      const digitPy: string | undefined = G2P.zhDigitReading(ch);
      if (digitPy !== undefined) {
        this.emitZhSyllable(digitPy, tokens);
        i += 1;
        continue;
      }
      // 4) 标点：卡内有对应标点符号就发，没有就发 sp（vits_chinese 的停顿符号），再没有就跳过
      const mapped: string = G2P.zhPunctMap(ch);
      if (mapped.length > 0) {
        if (this.sym2id.get(mapped) !== undefined) {
          tokens.push(mapped);
        } else if (this.sym2id.get('sp') !== undefined) {
          tokens.push('sp');
        }
        i += 1;
        continue;
      }
      // 5) 空白 / 拉丁字母 / 其它（假名、emoji...）：不属于中文路径 → 跳过并计数
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '　') {
        i += 1;
        continue;
      }
      this.stats.zhSkippedChars++;
      i += 1;
    }
    return tokens;
  }

  private static zhDigitReading(ch: string): string | undefined {
    switch (ch) {
      case '0': return 'ling2';
      case '1': return 'yi1';
      case '2': return 'er4';
      case '3': return 'san1';
      case '4': return 'si4';
      case '5': return 'wu3';
      case '6': return 'liu4';
      case '7': return 'qi1';
      case '8': return 'ba1';
      case '9': return 'jiu3';
      default: return undefined;
    }
  }

  private static zhPunctMap(ch: string): string {
    if (ch === '，' || ch === '、' || ch === '；' || ch === '：' || ch === ',') {
      return ',';
    }
    if (ch === '。' || ch === '.') {
      return '.';
    }
    if (ch === '！' || ch === '!') {
      return '!';
    }
    if (ch === '？' || ch === '?') {
      return '?';
    }
    if (ch === '—' || ch === '–' || ch === '－' || ch === '-') {
      return '-';
    }
    if (ch === '…') {
      return '…';
    }
    return '';
  }

  /** 文本 -> phoneme 串（ja: IPA 字符流；zh: 空格分隔的符号 token 串；other: 空串） */
  toPhonemes(text: string): string {
    this.pendingHitChars = 0;
    if (this.route === 'ja') {
      return this.jaToPhonemes(text);
    }
    if (this.route === 'zh') {
      return this.zhToTokens(text).join(' ');
    }
    return '';
  }

  /** 文本 -> token ids（按路由：ja 按字符查 symbols；zh 按 token 查 symbols；other 返回空） */
  textToIds(text: string): G2PResult {
    const res = new G2PResult();
    res.lang = this.route;
    let raw: number[] = [];
    if (this.route === 'other' || this.route.length === 0) {
      this.stats.unsupportedChars += text.length;
      return res;
    }
    if (this.route === 'zh') {
      const tokens: string[] = this.zhToTokens(text);
      res.phonemes = tokens.join(' ');
      for (let i = 0; i < tokens.length; i++) {
        const id: number | undefined = this.sym2id.get(tokens[i]);
        if (id !== undefined) {
          raw.push(id);
        } else {
          this.stats.droppedPhonemes++;
        }
      }
    } else {
      const ipa: string = this.toPhonemes(text);
      res.phonemes = ipa;
      for (let i = 0; i < ipa.length; i++) {
        const c: string = ipa.charAt(i);
        const id: number | undefined = this.sym2id.get(c);
        if (id !== undefined) {
          raw.push(id);
        } else {
          // 模型没有这个音素（symbols 不兼容）：跳过并计数，不能让整句失败
          this.stats.droppedPhonemes++;
        }
      }
      res.dictHitRatio = text.length > 0
        ? Math.min(1, this.pendingHitChars / text.length)
        : 0;
    }
    if (raw.length === 0) {
      return res;
    }
    if (this.addBlank) {
      const ids: number[] = [];
      for (let i = 0; i < raw.length; i++) {
        ids.push(0);
        ids.push(raw[i]);
      }
      ids.push(0);
      res.ids = ids;
    } else {
      res.ids = raw;
    }
    return res;
  }
}
