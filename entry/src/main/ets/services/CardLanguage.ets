/**
 * 角色语言判定 + 校验 + LLM 输出槽位守卫（纯函数，无 IO / 无状态）。
 *
 * 为什么单独一个文件：
 *   - CardManager（导入校验 / 读卡缓存）、G2P（路由）、Index（TTS 闸门 / LLM 输出守卫）
 *     三处必须用**同一套判定**；散在三处迟早各写一半。
 *   - 全部是 static 纯函数，Node 版验证脚本直接加载本文件执行（_tools/verify-g2p-dict.mjs）。
 *
 * **2026-12-17 v2.3：判定口径与校验规则对齐 CardStudio 2.3.0（docs/CARDSTUDIO_HANDOFF_2.3.md
 * §2.4 / §2.5，权威实现 cardstudio/core/language.py + core/rules.py）**：
 *   - 语音：symbols 权威；先 zh（拼音声调 symbol `^[A-Za-züÜ]+[1-5]$` 数量 ≥3，或 ≥1 且占
 *     含字母 symbol ≥15%）后 ja（Open JTalk 音素字符 / cl,pau,sil,N,Q,A,E,I,O,U / 假名）；
 *     symbols 缺失/空 → 直接 other（不回落 g2p_type）；非空但认不出才用 g2p_type 兜底
 *     （zh* / pinyin → zh；ja* / kana / jtalk → ja）；与 symbols 冲突时以 symbols 为准。
 *   - 文本：假名 /（假名 + 汉字）≥ 0.15 → ja；< 0.02 且汉字 ≥ 5 → zh；其余 other。
 *   - 校验（仅 v3）：manifest.language ∈ {ja,zh,other}（否则 E8104）；有语音时
 *     manifest.language 与 meta 推出的 voice 冲突 → E8103；voice 与 persona/lines 文本语言
 *     不一致（排除 other 后取值不唯一）→ E8101；meta 读不到 / 符号认不出 → W8102（warning 放行）。
 *     无 voice 的卡不判语言，consistent 恒 true。
 *   - 路由：manifest.language（v3）> 语音语言 > 内容语言（v1/v2 旧卡忽略 manifest.language）。
 *
 * report.json.language 只用于诊断（CardManager 读它写一行 `card lang report: …` diag），
 * 不参与路由/校验。
 */

/** 文本：假名 /（假名 + 汉字）≥ 0.15 → ja */
const KANA_RATIO_JA: number = 0.15;
/** 文本：假名占比 < 0.02 且汉字 ≥ 5 → zh */
const KANA_ZH_MAX: number = 0.02;
const MIN_HAN_ZH: number = 5;
/** 语音：拼音声调 symbol 数量 ≥ 3 → zh */
const TONE_COUNT_MIN: number = 3;
/** 语音：拼音声调 symbol 数量 ≥ 1 且占含字母 symbol ≥ 0.15 → zh */
const TONE_RATIO_MIN: number = 0.15;
/** 拼音声调 symbol：拼音字母（含 ü）+ 声调数字 1–5（与打包器 _TONE_SYMBOL_RE 一致） */
const ZH_TONE_SYMBOL_RE: RegExp = /^[A-Za-z\u00fc\u00dc]+[1-5]$/;
/** 日语 Open JTalk 特有音素字符（出现任一字符即判 ja） */
const JA_UNIQUE_PHONEMES: string = '\u0283\u02a7\u02a6\u026f\u0279\u0259\u0265\u207c\u02b0';
/** 日语 Open JTalk 记号（整 token 匹配） */
const JA_OPENJTALK_TOKENS: string[] = ['cl', 'pau', 'sil', 'N', 'Q', 'A', 'E', 'I', 'O', 'U'];

export class LangCounts {
  kana: number = 0;
  han: number = 0;
  latin: number = 0;
  other: number = 0;
}

/** 语音符号表形态（diagnostic / source-contract 字段保留；判定用 toneCount / letterish / jaMarkers） */
export class SymbolShape {
  zhToneFinal: number = 0;
  zhFinalOnly: number = 0;
  zhToneDigits: number = 0;
  jaIpa: number = 0;
  jaCore: number = 0;
  /** 形如 a1 / ma1 / de5 / nü3 / v2 的拼音声调 symbol 数 */
  toneCount: number = 0;
  /** 含字母的 symbol 数（toneCount / letterish 即声调占比） */
  letterish: number = 0;
  /** 命中 Open JTalk 记号 / 特有音素字符 / 假名的 symbol 数 */
  jaMarkers: number = 0;
}

/** 一条校验问题（E8101 / E8103 / E8104 error；W8102 warning） */
export class CardLangIssue {
  code: string = '';
  /** 'error' | 'warning' */
  level: string = 'error';
  message: string = '';
}

/** 一张卡的语言判定输入（CardManager 读文件后填；验证脚本可直接造） */
export class CardLangInput {
  /** v3 卡才跑语言校验（E8101/E8103/E8104/W8102）；v1/v2 只推断语言供路由 */
  isV3: boolean = true;
  /** 是否有自带语音（contents.voice.dir / vits.dir 非空） */
  hasVoice: boolean = false;
  /** vits/meta.json 是否读到并解析为对象（W8102 文案用） */
  metaReadable: boolean = false;
  /** manifest.language 原值；null/undefined = 字段缺失（'' 是「写了空串」→ E8104） */
  declaredRaw?: string | null = null;
  symbols: string[] = [];
  g2pType: string = '';
  personaText: string = '';
  linesText: string = '';
}

/** 一张卡的语言评估结果（CardInfo 缓存的就是这些字段） */
export class CardLanguageEval {
  isV3: boolean = true;
  hasVoice: boolean = false;
  metaReadable: boolean = false;
  /** manifest.language 原始值（缺失 = ''） */
  declaredRaw: string = '';
  /** manifest.language 合法值 ja/zh/other；缺失或非法 = '' */
  declared: string = '';
  /** manifest.language 是否合法（缺失视为合法） */
  declaredValid: boolean = true;
  voiceLang: string = 'other';
  personaLang: string = 'other';
  linesLang: string = 'other';
  /** 兼容旧缓存字段：persona + lines 合并文本的语言（仅展示/旧调用；一致性用 personaLang/linesLang） */
  contentLang: string = 'other';
  /** voice/persona/lines 去掉 other 后是否一致（无语音恒 true） */
  consistent: boolean = true;
  /** 最终路由语言：v3 declared（ja/zh/other）> voiceLang（非 other）> contentLang */
  language: string = 'other';
  /** manifest / inferred */
  source: string = 'inferred';
  /** v3 校验错误（E8101 / E8103 / E8104） */
  errors: CardLangIssue[] = [];
  /** v3 校验警告（W8102） */
  warnings: CardLangIssue[] = [];
  /** 兼容旧缓存/日志：errors + warnings 的文案拼接（非空 = 有话说；是否拒绝看 errors） */
  warning: string = '';
}

export class CardLanguage {
  /** 口径版本（写进 card.json 的 langRule；旧缓存 < 2.3 会重算） */
  static readonly RULE_VERSION: string = '2.3';

  /** manifest.language 合法值：精确的 ja / zh / other（不 trim、不认别名；非法 → E8104） */
  static isLanguageValue(raw: string): boolean {
    return typeof raw === 'string' && (raw === 'ja' || raw === 'zh' || raw === 'other');
  }

  /** 把内部传来的语言名归一化成 ja/zh/other/''（'' = 不认识）。注意：manifest.language 校验不走这里 */
  static normalizeLang(raw: string): string {
    const s: string = (raw === undefined || raw === null) ? '' : raw.trim().toLowerCase();
    if (s.length === 0) {
      return '';
    }
    if (s === 'ja' || s === 'jp' || s === 'jpn' || s === 'japanese' || s === 'ja-jp' || s === 'ja_jp') {
      return 'ja';
    }
    if (s === 'zh' || s === 'cn' || s === 'chi' || s === 'zho' || s === 'chinese' ||
      s === 'mandarin' || s === 'zh-cn' || s === 'zh_cn' || s === 'zh-hans' || s === 'zh_hans' ||
      s === 'zh-tw' || s === 'zh_tw') {
      return 'zh';
    }
    if (s === 'other' || s === 'none' || s === 'unknown') {
      return 'other';
    }
    return '';
  }

  /** 假名（含长音符 / 半角片假名；范围与打包器 _is_kana_char 一致） */
  static isKanaCode(c: number): boolean {
    return (c >= 0x3040 && c <= 0x309F) || (c >= 0x30A0 && c <= 0x30FF) ||
      (c >= 0x31F0 && c <= 0x31FF) || (c >= 0xFF66 && c <= 0xFF9F);
  }

  /** 汉字（CJK 统一表意文字；范围与打包器 _is_kanji_char 一致） */
  static isHanCode(c: number): boolean {
    return (c >= 0x4E00 && c <= 0x9FFF) || (c >= 0x3400 && c <= 0x4DBF) ||
      (c >= 0xF900 && c <= 0xFAFF) || (c >= 0x20000 && c <= 0x2FA1F);
  }

  /** 近似 Python str.isalpha()（用于「含字母 symbol」分母；覆盖拉丁/扩展拉丁/IPA/希腊/西里尔/假名/汉字/谚文） */
  static isLetterCode(c: number): boolean {
    return (c >= 0x41 && c <= 0x5A) || (c >= 0x61 && c <= 0x7A) ||
      c === 0xAA || c === 0xB5 || c === 0xBA ||
      (c >= 0xC0 && c <= 0xD6) || (c >= 0xD8 && c <= 0xF6) || (c >= 0xF8 && c <= 0x2FF) ||
      (c >= 0x370 && c <= 0x3FF) || (c >= 0x400 && c <= 0x52F) ||
      (c >= 0x3040 && c <= 0x30FF) || (c >= 0x3400 && c <= 0x4DBF) ||
      (c >= 0x4E00 && c <= 0x9FFF) || (c >= 0xAC00 && c <= 0xD7AF) ||
      (c >= 0xF900 && c <= 0xFAFF) || (c >= 0x20000 && c <= 0x2FA1F);
  }

  static hasAlpha(s: string): boolean {
    if (s === undefined || s === null) {
      return false;
    }
    let i: number = 0;
    while (i < s.length) {
      const code: number = s.codePointAt(i) ?? 0;
      if (CardLanguage.isLetterCode(code)) {
        return true;
      }
      i += code > 0xFFFF ? 2 : 1;
    }
    return false;
  }

  static count(s: string): LangCounts {
    const c: LangCounts = new LangCounts();
    if (s === undefined || s === null) {
      return c;
    }
    let i: number = 0;
    while (i < s.length) {
      const code: number = s.codePointAt(i) ?? 0;
      if (CardLanguage.isKanaCode(code)) {
        c.kana++;
      } else if (CardLanguage.isHanCode(code)) {
        c.han++;
      } else if ((code >= 0x41 && code <= 0x5A) || (code >= 0x61 && code <= 0x7A)) {
        c.latin++;
      } else if (code > 0x20 && code !== 0x7F) {
        c.other++;
      }
      i += code > 0xFFFF ? 2 : 1;
    }
    return c;
  }

  static hasKana(s: string): boolean {
    return CardLanguage.count(s).kana > 0;
  }

  static hasHan(s: string): boolean {
    return CardLanguage.count(s).han > 0;
  }

  /** 内容语言（打包器 detect_text_language 同口径）：假名占比 ≥15% → ja；<2% 且汉字 ≥5 → zh；其余 other */
  static contentLanguageOf(text: string): string {
    if (text === undefined || text === null || text.trim().length === 0) {
      return 'other';
    }
    const c: LangCounts = CardLanguage.count(text);
    const total: number = c.kana + c.han;
    if (total <= 0) {
      return 'other';
    }
    const ratio: number = c.kana / total;
    if (ratio >= KANA_RATIO_JA) {
      return 'ja';
    }
    if (ratio < KANA_ZH_MAX && c.han >= MIN_HAN_ZH) {
      return 'zh';
    }
    return 'other';
  }

  /** 语音符号表形态统计（与打包器 _language_from_symbols 对齐） */
  static shapeOf(symbols: string[]): SymbolShape {
    const sh: SymbolShape = new SymbolShape();
    if (symbols === undefined || symbols === null || !Array.isArray(symbols)) {
      return sh;
    }
    for (let i = 0; i < symbols.length; i++) {
      const item: string = symbols[i];
      if (typeof item !== 'string') {
        continue;
      }
      const t: string = item.trim();
      if (ZH_TONE_SYMBOL_RE.test(t)) {
        sh.toneCount++;
      }
      if (CardLanguage.hasAlpha(item)) {
        sh.letterish++;
      }
      // 旧的诊断字段（保留给既有日志/源码契约；不参与新判定）
      if (t === '1' || t === '2' || t === '3' || t === '4' || t === '5') {
        sh.zhToneDigits++;
      }
      if (t === 'ʃ' || t === 'ʧ' || t === 'ʦ' || t === 'ɯ' || t === 'ɹ' || t === 'ə' ||
        t === 'ɥ' || t === '⁼' || t === 'ʰ') {
        sh.jaIpa++;
      }
      if (t === 'a' || t === 'i' || t === 'u' || t === 'e' || t === 'o' || t === 'N' || t === 'Q' ||
        t === 'k' || t === 's' || t === 't' || t === 'n' || t === 'h' || t === 'm' || t === 'r' ||
        t === 'w' || t === 'j') {
        sh.jaCore++;
      }
      // 日语记号：整 token 命中 Open JTalk 记号，或含特有音素字符，或含假名
      let ja: boolean = false;
      for (let k = 0; k < JA_OPENJTALK_TOKENS.length; k++) {
        if (item === JA_OPENJTALK_TOKENS[k]) {
          ja = true;
          break;
        }
      }
      if (!ja) {
        let p: number = 0;
        while (p < item.length) {
          const code: number = item.codePointAt(p) ?? 0;
          const ch: string = String.fromCodePoint(code);
          if (JA_UNIQUE_PHONEMES.indexOf(ch) >= 0 || CardLanguage.isKanaCode(code)) {
            ja = true;
            break;
          }
          p += code > 0xFFFF ? 2 : 1;
        }
      }
      if (ja) {
        sh.jaMarkers++;
      }
    }
    sh.zhToneFinal = sh.toneCount;
    return sh;
  }

  /** 中文拼音型符号表？（先 zh 条件：声调 symbol ≥3，或 ≥1 且占含字母 symbol ≥15%） */
  static hasPinyinSymbols(symbols: string[]): boolean {
    const sh: SymbolShape = CardLanguage.shapeOf(symbols);
    if (sh.toneCount >= TONE_COUNT_MIN) {
      return true;
    }
    return sh.toneCount >= 1 && sh.letterish > 0 && (sh.toneCount / sh.letterish) >= TONE_RATIO_MIN;
  }

  /** 日语 Open JTalk 型符号表？（特有音素字符 / Open JTalk 记号 / 假名任一出现） */
  static hasKanaIpaSymbols(symbols: string[]): boolean {
    return CardLanguage.shapeOf(symbols).jaMarkers > 0;
  }

  /** 非空 symbols 的判定：命中 zh 条件 → zh；命中 ja 记号 → ja；都认不出 → ''（交给 g2p_type 兜底） */
  static languageFromSymbols(symbols: string[]): string {
    const sh: SymbolShape = CardLanguage.shapeOf(symbols);
    if (sh.toneCount >= TONE_COUNT_MIN ||
      (sh.toneCount >= 1 && sh.letterish > 0 && (sh.toneCount / sh.letterish) >= TONE_RATIO_MIN)) {
      return 'zh';
    }
    if (sh.jaMarkers > 0) {
      return 'ja';
    }
    return '';
  }

  /** g2p_type 兜底（仅在 symbols 非空但认不出时用）：zh* / pinyin → zh；ja* / kana / jtalk → ja；其余 other */
  static g2pFallbackLanguage(g2pType: string): string {
    const text: string = (g2pType === undefined || g2pType === null) ? '' : g2pType.trim().toLowerCase();
    if (text.length === 0) {
      return 'other';
    }
    if (text.startsWith('zh') || text.indexOf('pinyin') >= 0) {
      return 'zh';
    }
    if (text.startsWith('ja') || text.indexOf('kana') >= 0 || text.indexOf('jtalk') >= 0 ||
      text.indexOf('open jtalk') >= 0 || text.indexOf('open_jtalk') >= 0 || text.indexOf('open-jtalk') >= 0) {
      return 'ja';
    }
    return 'other';
  }

  /**
   * 语音语言（meta.symbols 权威）：
   *   symbols 缺失 / 非数组 / 空 → 直接 other（不回落 g2p_type）；
   *   非空：先 zh 后 ja；都认不出才用 g2p_type 兜底；与 symbols 冲突时以 symbols 为准。
   */
  static detectVoiceLanguage(symbols: string[], g2pType: string): string {
    if (symbols === undefined || symbols === null || !Array.isArray(symbols) || symbols.length === 0) {
      return 'other';
    }
    const fromSymbols: string = CardLanguage.languageFromSymbols(symbols);
    if (fromSymbols.length > 0) {
      return fromSymbols;
    }
    return CardLanguage.g2pFallbackLanguage(g2pType);
  }

  /**
   * G2P 路由：以卡片语言为准（效率：不按每句文本猜），但必须符号表真能接住才路由。
   *   ja 卡 -> 需要日语 Open JTalk 符号特征；zh 卡 -> 需要拼音声调符号；否则 other（不崩）。
   */
  static routeFor(cardLang: string, voiceLang: string, symbols: string[]): string {
    let prefer: string = 'other';
    if (cardLang === 'ja' || cardLang === 'zh') {
      prefer = cardLang;
    } else if (voiceLang === 'ja' || voiceLang === 'zh') {
      prefer = voiceLang;
    }
    if (prefer === 'zh') {
      return CardLanguage.hasPinyinSymbols(symbols) ? 'zh' : 'other';
    }
    if (prefer === 'ja') {
      // symbols 明显是中文拼音型（含声调 symbol）时绝不走日语 G2P：中文符号表常带 sil 等
      // Open JTalk 记号，若只看「有日文记号」会误路由（打包器判定时也是先 zh 后 ja）。
      if (CardLanguage.hasPinyinSymbols(symbols)) {
        return 'other';
      }
      return CardLanguage.hasKanaIpaSymbols(symbols) ? 'ja' : 'other';
    }
    return 'other';
  }

  /** 一致性（打包器 analyze_card 同口径）：无语音恒 true；否则排除 other/null 后剩下取值全相同才 true */
  static consistentOf(hasVoice: boolean, voiceLang: string, personaLang: string, linesLang: string): boolean {
    if (!hasVoice) {
      return true;
    }
    let seen: string = '';
    const values: string[] = [voiceLang, personaLang, linesLang];
    for (let i = 0; i < values.length; i++) {
      const v: string = values[i];
      if (v === 'ja' || v === 'zh') {
        if (seen.length === 0) {
          seen = v;
        } else if (seen !== v) {
          return false;
        }
      }
    }
    return true;
  }

  private static issue(code: string, level: string, message: string): CardLangIssue {
    const it: CardLangIssue = new CardLangIssue();
    it.code = code;
    it.level = level;
    it.message = message;
    return it;
  }

  /**
   * 完整评估（v2.3 对齐版）：语音（symbols 权威）+ persona/lines 各自文本语言 + v3 校验。
   * 所有校验（E8101/E8103/E8104/W8102）只对 isV3；v1/v2 只做推断（errors/warnings 恒空）。
   */
  static evaluateCard(input: CardLangInput): CardLanguageEval {
    const r: CardLanguageEval = new CardLanguageEval();
    r.isV3 = input.isV3;
    r.hasVoice = input.hasVoice;
    r.metaReadable = input.metaReadable;
    const hasDeclared: boolean = input.declaredRaw !== null && input.declaredRaw !== undefined;
    const raw: string = hasDeclared ? String(input.declaredRaw) : '';
    const valid: boolean = !hasDeclared || CardLanguage.isLanguageValue(raw);
    r.declaredRaw = raw;
    r.declaredValid = valid;
    r.declared = (hasDeclared && valid) ? raw : '';
    r.voiceLang = input.hasVoice ? CardLanguage.detectVoiceLanguage(input.symbols, input.g2pType) : 'other';
    r.personaLang = CardLanguage.contentLanguageOf(input.personaText);
    r.linesLang = CardLanguage.contentLanguageOf(input.linesText);
    r.contentLang = CardLanguage.contentLanguageOf(input.personaText + '\n' + input.linesText);
    r.consistent = CardLanguage.consistentOf(input.hasVoice, r.voiceLang, r.personaLang, r.linesLang);

    // 路由语言：v3 声明（ja/zh/other）优先；否则语音语言（非 other）；否则内容语言
    if (input.isV3 && (r.declared === 'ja' || r.declared === 'zh')) {
      r.language = r.declared;
      r.source = 'manifest';
    } else if (input.isV3 && r.declared === 'other') {
      r.language = 'other';
      r.source = 'manifest';
    } else if (r.voiceLang !== 'other') {
      r.language = r.voiceLang;
      r.source = 'inferred';
    } else {
      r.language = r.contentLang;
      r.source = 'inferred';
    }

    // ---- v3 校验（与 CardStudio 2.3.0 §2.4 同口径；顺序 E8101 → E8103 → E8104 → W8102） ----
    if (input.isV3) {
      if (input.hasVoice && !r.consistent) {
        r.errors.push(CardLanguage.issue('E8101', 'error',
          'E8101 角色语言不一致：voice=' + r.voiceLang + ' persona=' + r.personaLang +
          ' lines=' + r.linesLang));
      }
      if (input.hasVoice && r.declared.length > 0 &&
        (r.voiceLang === 'ja' || r.voiceLang === 'zh') && r.declared !== r.voiceLang) {
        r.errors.push(CardLanguage.issue('E8103', 'error',
          'E8103 manifest.language=' + r.declared + ' 与语音语言=' + r.voiceLang +
          ' 冲突（vits/meta.json 推出 voice=' + r.voiceLang + '）'));
      }
      if (hasDeclared && !valid) {
        r.errors.push(CardLanguage.issue('E8104', 'error',
          'E8104 manifest.language 只能是 "ja" / "zh" / "other"（当前=' + raw + '）'));
      }
      if (input.hasVoice && r.voiceLang === 'other') {
        const why: string = input.metaReadable
          ? 'symbols 缺失/不是非空数组或无法识别（g2p_type 兜底也未能判定）'
          : 'vits/meta.json 不存在或不可读';
        r.warnings.push(CardLanguage.issue('W8102', 'warning',
          'W8102 语音语言无法判定（' + why + '），按 other 放行'));
      }
    }
    const parts: string[] = [];
    for (let i = 0; i < r.errors.length; i++) {
      parts.push(r.errors[i].message);
    }
    for (let i = 0; i < r.warnings.length; i++) {
      parts.push(r.warnings[i].message);
    }
    r.warning = parts.join('；');
    return r;
  }

  /**
   * 兼容旧调用（declaredRaw === '' 视为「没写」；空串 present 的 E8104 请用 evaluateCard）。
   */
  static evaluate(declaredRaw: string, symbols: string[], g2pType: string,
    personaText: string, linesText: string): CardLanguageEval {
    const inp: CardLangInput = new CardLangInput();
    inp.isV3 = true;
    const hasVoice: boolean = symbols !== undefined && symbols !== null && Array.isArray(symbols) && symbols.length > 0;
    inp.hasVoice = hasVoice;
    inp.metaReadable = hasVoice;
    inp.declaredRaw = (declaredRaw === undefined || declaredRaw === null || declaredRaw.length === 0)
      ? null : declaredRaw;
    inp.symbols = (symbols === undefined || symbols === null) ? [] : symbols;
    inp.g2pType = (g2pType === undefined || g2pType === null) ? '' : g2pType;
    inp.personaText = (personaText === undefined || personaText === null) ? '' : personaText;
    inp.linesText = (linesText === undefined || linesText === null) ? '' : linesText;
    return CardLanguage.evaluateCard(inp);
  }

  /** report.json.language 的 diag 行（只用于诊断；不参与路由/校验） */
  static formatReportLanguage(voice: string | null, persona: string, lines: string,
    consistent: boolean): string {
    const v: string = (voice === undefined || voice === null || voice.length === 0) ? 'null' : voice;
    const p: string = (persona === undefined || persona === null || persona.length === 0) ? 'other' : persona;
    const l: string = (lines === undefined || lines === null || lines.length === 0) ? 'other' : lines;
    return 'card lang report: voice=' + v + ' persona=' + p + ' lines=' + l +
      ' consistent=' + (consistent ? 'true' : 'false');
  }

  // ---- 运行时 LLM 输出槽位守卫（ja|||zh） ----

  /** 左槽 / 主回复（TTS 输入）是否符合角色语言。返回 '' = 通过；否则原因码 */
  static guardLeft(lang: string, text: string): string {
    if (lang !== 'ja' && lang !== 'zh') {
      return '';
    }
    const s: string = (text === undefined || text === null) ? '' : text.trim();
    if (s.length === 0) {
      return lang + '-left-empty';
    }
    const c: LangCounts = CardLanguage.count(s);
    if (lang === 'ja') {
      // 必须含假名：纯汉字/中文（中文字人设泄漏）→ 不合规
      return c.kana > 0 ? '' : 'ja-left-no-kana';
    }
    // zh：必须中文（有汉字、不能有假名）
    if (c.kana > 0) {
      return 'zh-left-has-kana';
    }
    return c.han >= 1 ? '' : 'zh-left-no-han';
  }

  /**
   * 整个回复（左槽 + 右槽）是否符合角色语言。
   * @param requireRight true 时右槽不能为空（普通 chat 会先 translate 补右槽）
   */
  static guardReply(lang: string, left: string, right: string, requireRight: boolean): string {
    const a: string = CardLanguage.guardLeft(lang, left);
    if (a.length > 0) {
      return a;
    }
    if (lang !== 'ja' && lang !== 'zh') {
      return '';
    }
    const r: string = (right === undefined || right === null) ? '' : right.trim();
    if (r.length === 0) {
      return requireRight ? lang + '-right-empty' : '';
    }
    const c: LangCounts = CardLanguage.count(r);
    if (lang === 'ja') {
      // 右槽必须中文：有汉字且不能是假名（模型假装翻译）
      if (c.kana > 0) {
        return 'ja-right-has-kana';
      }
      return c.han >= 1 ? '' : 'ja-right-not-zh';
    }
    // zh 卡：右槽若有内容也不能是假名
    if (c.kana > 0) {
      return 'zh-right-has-kana';
    }
    return c.han >= 1 ? '' : 'zh-right-not-zh';
  }

  /** 本地模板回复（LLM 重试后仍不合规 / 没有合规句子时用） */
  static fallbackLeft(lang: string): string {
    if (lang === 'zh') {
      return '抱歉，我现在好像没办法好好回答，请稍后再试。';
    }
    return 'ごめんなさい、今はうまく答えられないみたい。';
  }

  static fallbackRight(lang: string): string {
    if (lang === 'zh') {
      return '抱歉，我现在好像没办法好好回答，请稍后再试。';
    }
    return '抱歉，我现在好像没办法好好回答，请稍后再试。';
  }

  /** 本地重试时追加在用户输入后的纠偏提示（不写进日志原文） */
  static retryHint(lang: string): string {
    if (lang === 'zh') {
      return '\n（请用中文回答，只输出中文台词；不要使用日语假名。）';
    }
    return '\n（请用日语回答，台词必须包含假名；格式：日本語の台詞|||简体中文翻译。）';
  }
}
