/**
 * mmd-expression.js —— MMD / PMX **表情 morph 语义分类器**（跨模型通用，不靠逐模型配名）。
 *
 * MMD 的表情不是一套统一 API：`まばたき` 有的模型是顶点 morph，有的是组 morph（内部引用
 * 多个顶点/材质 morph）；脸红 `照れ` 常是**顶点 morph**（面板 other），而 `照れ消` 是**材质
 * morph**（把腮红材质的 alpha 调回去）；口型是 `あ/い/う/え/お` 五个独立 morph；还有大量
 * 模型自定义的名字（`Eye_Tired`、`ｷﾘｯ`、`ジト目`、`脸红`、`blush`）。
 *
 * 本文件做三件事：
 *  1. **多语言别名表**：blink / wink / mouth(a/i/u/e/o/n) / smile / angry / sad /
 *     surprise / blush / tear / sweat / shadow 共 21 个语义组（日文原名 / 罗马字 / 英文 /
 *     简体中文 / 常见变体）。
 *  2. **启发式**：别名没命中时看 morph 的类型 + 面板 + 名字里的语义 token：
 *     - 顶点 morph + 面板 eye + 含 目/eye/瞬/閉/close → blink 家族
 *     - 材质 morph + 含 照/頬/cheek/red/blush → blush（`照れ消`/` blush off` 记 inverse）
 *     - 材质 morph + 含 影/shadow → shadow
 *     - 组 morph → **递归看子项**（带环保护），子项一致时继承组语义
 *  3. **驱动接口**：`resolveExpressions(model)` 给出 `semantic: { blink: [index...], ... }`
 *     + `detail`（每条命中的分数/档位/inverse）+ `unresolved`（没找到的语义组）。
 *
 * 用法（task-34 待机 / task-35 表情）：
 * ```js
 * const ex = resolveExpressions(adapter.model);
 * const blinkIndex = resolveExpression(adapter.model, 'blink');  // 首选项，-1 = 没有
 * const mouthA = resolveExpression(adapter.model, 'mouth.a');
 * ```
 *
 * 置信度口径与 `mmd-standard.js` 一致：high ≥0.85 / medium ≥0.6 / low <0.6。
 */

import {
  MMD_STANDARD_VERSION,
  normalizeText,
  confidenceTier,
} from './mmd-standard.js';

// ─────────────────────────────── 语义组 ───────────────────────────────

/**
 * 语义组定义。`aliases` 里的字符串会被 NFKC + 小写 + 去分隔符后整名比较；
 * `tokens` 是「名字里出现就算（面板/类型匹配时）」的启发式 token。
 */
const EXPRESSION_DEFS = [
  {
    id: 'blink',
    label: '眨眼',
    aliases: {
      jp: ['まばたき', '瞬き', 'まばたき2', 'まばたき２', '目閉じ', '目閉', '瞬目', '閉眼', '目つぶり'],
      en: ['blink', 'eyeclose', 'eye close', 'closeeyes', 'close eyes', 'eyeshut', 'eye shut', 'eye'],
      cn: ['眨眼', '闭眼', '瞬目', '闭眼睛', '眨眼睛'],
      romaji: ['mabataki', 'matataki'],
    },
    tokens: ['まばたき', '瞬き', 'blink', 'eyeclose', 'closeeye', '閉じ', '閉眼'],
    panels: ['eye'],
  },
  {
    id: 'blink.L',
    label: '左眼眨眼',
    aliases: {
      jp: ['まばたき左', '左目閉じ', '左目閉', '左瞬き', '左ウインク'],
      en: ['blink l', 'blink_l', 'blinkl', 'left blink', 'eyeclose l'],
      cn: ['左眨眼', '左闭眼'],
    },
    tokens: ['左目閉', 'まばたき左', 'blinkleft', 'blinkl'],
    panels: ['eye'],
  },
  {
    id: 'blink.R',
    label: '右眼眨眼',
    aliases: {
      jp: ['まばたき右', '右目閉じ', '右目閉', '右瞬き', '右ウインク'],
      en: ['blink r', 'blink_r', 'blinkr', 'right blink', 'eyeclose r'],
      cn: ['右眨眼', '右闭眼'],
    },
    tokens: ['右目閉', 'まばたき右', 'blinkright', 'blinkr'],
    panels: ['eye'],
  },
  {
    id: 'wink',
    label: '单眼眨（眨眼/抛媚眼）',
    aliases: {
      jp: ['ウィンク', 'ウインク', 'ウィンク2', 'ウィンク２', 'ウインク2'],
      en: ['wink', 'one eye close', 'oneeyeclose'],
      cn: ['单眼眨', '抛媚眼', '眨单眼'],
      romaji: ['uinku'],
    },
    tokens: ['ウィンク', 'ウインク', 'wink'],
    panels: ['eye'],
  },
  {
    id: 'wink.L',
    label: '左眼眨',
    aliases: {
      jp: ['ウィンク左', '左ウィンク', 'ウィンク２左', 'ウィンク2左'],
      en: ['wink l', 'wink_l', 'left wink'],
      cn: ['左单眼', '左眨眼'],
    },
    tokens: ['ウィンク左', 'leftwink'],
    panels: ['eye'],
  },
  {
    id: 'wink.R',
    label: '右眼眨',
    aliases: {
      jp: ['ウィンク右', '右ウィンク', 'ウィンク２右', 'ウィンク2右', 'ｳｨﾝｸ２右', 'ｳｨﾝｸ右'],
      en: ['wink r', 'wink_r', 'right wink'],
      cn: ['右单眼', '右眨眼'],
    },
    tokens: ['ウィンク右', 'rightwink'],
    panels: ['eye'],
  },
  {
    id: 'mouth',
    label: '口型（通用）',
    aliases: {
      jp: ['口パク', '口', 'くち', 'リップ', 'あいうえお', 'マウス'],
      en: ['mouth', 'lip', 'lipsync', 'lip sync', 'lips', 'mouth open'],
      cn: ['口型', '嘴巴', '张嘴', '口部'],
      romaji: ['kuchi'],
    },
    tokens: ['口パク', '口', 'mouth', 'lip'],
    panels: ['mouth'],
  },
  {
    id: 'mouth.a',
    label: '口型 あ/A',
    aliases: {
      jp: ['あ', 'あ2', 'あ２', 'あー', 'ああ', 'あ口'],
      en: ['a', 'aa', 'mouth a'],
      cn: ['啊', '张嘴'],
    },
    tokens: [], panels: ['mouth'],
  },
  {
    id: 'mouth.i',
    label: '口型 い/I',
    aliases: {
      jp: ['い', 'い1', 'い１', 'い2', 'い２', 'いー'],
      en: ['i', 'ii', 'mouth i'],
      cn: ['衣', '咧嘴'],
    },
    tokens: [], panels: ['mouth'],
  },
  {
    id: 'mouth.u',
    label: '口型 う/U',
    aliases: {
      jp: ['う', 'う2', 'う２', 'うー'],
      en: ['u', 'uu', 'mouth u'],
      cn: ['呜'],
    },
    tokens: [], panels: ['mouth'],
  },
  {
    id: 'mouth.e',
    label: '口型 え/E',
    aliases: {
      jp: ['え', 'え2', 'え２', 'えー'],
      en: ['e', 'ee', 'mouth e'],
      cn: ['诶'],
    },
    tokens: [], panels: ['mouth'],
  },
  {
    id: 'mouth.o',
    label: '口型 お/O',
    aliases: {
      jp: ['お', 'お2', 'お２', 'おー', 'おお'],
      en: ['o', 'oo', 'mouth o'],
      cn: ['哦'],
    },
    tokens: [], panels: ['mouth'],
  },
  {
    id: 'mouth.n',
    label: '口型 ん/N',
    aliases: {
      jp: ['ん', 'ん2', 'ん２'],
      en: ['n', 'nn', 'mouth n'],
      cn: ['嗯'],
    },
    tokens: [], panels: ['mouth'],
  },
  {
    id: 'smile',
    label: '笑',
    aliases: {
      jp: ['笑い', '笑い2', '笑い２', '笑顔', '笑顔2', 'にこり', 'にっこり', 'にやり', 'にやり2', 'にやり２',
        'スマイル', '笑', '微笑', '微笑み', '喜び', 'にこ', 'はぁと', 'はーと'],
      en: ['smile', 'grin', 'happy', 'joy', 'laugh'],
      cn: ['微笑', '笑', '笑容', '开心', '高兴'],
      romaji: ['warai', 'egao'],
    },
    tokens: ['笑', 'にこ', 'にや', 'smile', 'grin'],
    panels: ['eye', 'mouth', 'eyebrow', 'other'],
  },
  {
    id: 'angry',
    label: '怒',
    aliases: {
      jp: ['怒り', '怒り2', '怒り２', '怒り目', '怒る', 'おこ', 'ぷんぷん', 'ジト目', 'じと目', '睨み', 'キリッ', 'ｷﾘｯ'],
      en: ['angry', 'anger', 'mad', 'annoyed', 'glare'],
      cn: ['生气', '愤怒', '怒', '瞪眼'],
      romaji: ['ikari'],
    },
    tokens: ['怒', '睨', 'ジト', 'じと', 'キリ', 'ｷﾘ', 'angry', 'glare'],
    panels: ['eye', 'eyebrow', 'mouth', 'other'],
  },
  {
    id: 'sad',
    label: '悲',
    aliases: {
      jp: ['悲しむ', '悲しい', '悲しみ', '泣き', '泣き目', '困る', '困り', '困る2', '困る２', 'がーん', 'しょぼ', 'しょぼん', 'なごみ'],
      en: ['sad', 'sorrow', 'cry', 'crying', 'unhappy'],
      cn: ['悲伤', '难过', '哭', '委屈', '伤心'],
      romaji: ['kanashii'],
    },
    tokens: ['悲', '泣', '困', 'がーん', 'しょぼ', 'sad', 'sorrow'],
    panels: ['eye', 'eyebrow', 'mouth', 'other'],
  },
  {
    id: 'surprise',
    label: '惊',
    aliases: {
      jp: ['びっくり', 'びっくり2', 'びっくり２', '驚き', '驚', 'おどろき', 'びっくり目'],
      en: ['surprise', 'surprised', 'shock', 'shocked'],
      cn: ['惊讶', '吃惊', '震惊'],
      romaji: ['bikkuri'],
    },
    tokens: ['びっくり', '驚', 'surprise', 'shock'],
    panels: ['eye', 'eyebrow', 'mouth', 'other'],
  },
  {
    id: 'blush',
    label: '脸红/害羞',
    aliases: {
      jp: ['照れ', '照れ2', '照れ２', '照れ頬', '頬染め', '赤面', '照', '恥ずかしい', 'むねきゅん'],
      en: ['blush', 'cheek', 'cheeks', 'redden', 'embarrassed', 'shy'],
      cn: ['脸红', '红晕', '害羞', '羞红'],
      romaji: ['tere'],
    },
    tokens: ['照', '頬', '赤面', 'blush', 'cheek', 'redden'],
    panels: ['other', 'eye'],
    materialHeuristic: true,
  },
  {
    id: 'tear',
    label: '泪',
    aliases: {
      jp: ['涙', '涙2', '涙２', '涙目', '涙ぐみ', '泣き目', '涙腺'],
      en: ['tear', 'tears', 'teary', 'crying eye'],
      cn: ['眼泪', '泪', '泪目', '泪水'],
      romaji: ['namida'],
    },
    tokens: ['涙', '泪', 'tear'],
    panels: ['other', 'eye'],
  },
  {
    id: 'sweat',
    label: '汗',
    aliases: {
      jp: ['汗', '汗2', '汗２', '冷汗', '汗だく', '汗ばむ'],
      en: ['sweat', 'sweating', 'sweatdrop'],
      cn: ['汗', '冷汗', '出汗'],
      romaji: ['ase'],
    },
    tokens: ['汗', 'sweat'],
    panels: ['other', 'eye'],
  },
  {
    id: 'shadow',
    label: '阴影/黑化',
    aliases: {
      jp: ['影', '影2', '影２', '陰影', '髪影', '影化', '影消', '黒化', '黒影'],
      en: ['shadow', 'shade', 'darkness', 'dark', 'blackout'],
      cn: ['阴影', '影', '黑化', '暗影'],
      romaji: ['kage'],
    },
    tokens: ['影', 'shadow', 'shade', '黒化', 'dark'],
    panels: ['other'],
    materialHeuristic: true,
  },
];

/** 语义组 id 列表（稳定顺序，也是 resolveExpressions().semantic 的键顺序） */
export const EXPRESSION_GROUPS = Object.freeze(EXPRESSION_DEFS.map((d) => d.id));

/** 驱动主线常用的「必须有」组（覆盖率报告用；不强制全部存在） */
export const REQUIRED_EXPRESSIONS = Object.freeze(['blink', 'mouth', 'blush']);

const DEF_BY_ID = new Map(EXPRESSION_DEFS.map((d) => [d.id, d]));
const ALIAS_INDEX = (() => {
  const map = new Map(); // normalized alias → [{group, score, lang}]
  for (const def of EXPRESSION_DEFS) {
    const add = (list, score, lang) => {
      for (const raw of list || []) {
        const norm = normalizeText(raw);
        if (!norm) continue;
        let bucket = map.get(norm);
        if (!bucket) { bucket = []; map.set(norm, bucket); }
        bucket.push({ group: def.id, score, lang });
      }
    };
    add(def.aliases.jp, 1.0, 'jp');
    add(def.aliases.romaji, 0.9, 'romaji');
    add(def.aliases.en, 0.88, 'en');
    add(def.aliases.cn, 0.86, 'cn');
  }
  return map;
})();

// 「消掉/关闭」类 morph：本身是反向的（把脸红/阴影还原），记录 inverse 供上层决定符号
const INVERSE_TOKENS = ['消', 'off', 'オフ', '透過', 'dismiss', 'hide', '隠'];
//  eyebrow 面板单独统计（MMD 的眉表情很多，但不是所有模型都有对应语义组）
const MOUTH_PANEL = 'mouth';
const EYE_PANEL = 'eye';

// ───────────────────────────── 分类核心 ─────────────────────────────

function morphType(morph) {
  return (morph && (morph.typeName || '')) || '';
}

function morphPanel(morph) {
  return (morph && (morph.panelName || '')) || '';
}

function hasInverseToken(norm) {
  for (const token of INVERSE_TOKENS) if (norm.includes(normalizeText(token))) return true;
  return false;
}

/** 名字别名整名匹配（返回最高分命中） */
function matchAlias(normName) {
  if (!normName) return null;
  const bucket = ALIAS_INDEX.get(normName);
  if (!bucket || !bucket.length) return null;
  let best = null;
  for (const hit of bucket) if (!best || hit.score > best.score) best = hit;
  return best;
}

/**
 * 分类单个 morph（带记忆化）。
 *
 * @param {object} model
 * @param {number} index
 * @param {object} state `{ cache, visiting, morphs }`
 * @returns {{groups:Array<{group:string,score:number,via:string,inverse?:boolean}>,
 *   primary:string|null, unclassified:boolean}}
 */
function classifyMorph(model, index, state) {
  const cached = state.cache[index];
  if (cached) return cached;
  const morph = state.morphs[index];
  if (!morph) {
    const empty = { groups: [], primary: null, unclassified: true };
    state.cache[index] = empty;
    return empty;
  }
  if (state.visiting[index]) {
    // 组 morph 自引用/环：直接返回空，不让递归爆栈
    return { groups: [], primary: null, unclassified: true, cycle: true };
  }
  state.visiting[index] = true;

  const type = morphType(morph);
  const panel = morphPanel(morph);
  const name = typeof morph.name === 'string' ? morph.name : '';
  const nameEn = typeof morph.nameEn === 'string' ? morph.nameEn : '';
  const norm = normalizeText(name);
  const normEn = normalizeText(nameEn);
  const inverse = hasInverseToken(norm) || hasInverseToken(normEn);
  const groups = [];
  const push = (group, score, via) => {
    if (!groups.some((g) => g.group === group)) groups.push({ group, score, via, inverse });
  };

  // 1) 名字别名（先本地名，再通用名）
  const alias = matchAlias(norm) || matchAlias(normEn);
  if (alias) push(alias.group, alias.score, alias.lang === 'en' ? 'en-alias' : 'alias');

  // 2) 组 morph：递归子项（子项结果一致时继承）
  if (type === 'group' && morph.data && morph.data.indices) {
    const childGroups = new Map();
    const childIndices = morph.data.indices;
    const weights = morph.data.weights;
    for (let k = 0; k < childIndices.length; k++) {
      const child = childIndices[k];
      const weight = weights ? weights[k] : 1;
      if (!Number.isFinite(weight) || weight <= 0) continue;
      const sub = classifyMorph(model, child, state);
      for (const g of sub.groups) {
        const prev = childGroups.get(g.group);
        if (!prev || g.score > prev.score) childGroups.set(g.group, { ...g, score: g.score * 0.95 });
      }
    }
    // 子项语义：每个组都带上（组 morph 往往就是「把几个子项绑一起」）
    for (const [group, hit] of childGroups) push(group, hit.score, 'group-child');
  }

  // 3) 启发式（面板 + 类型 + token）
  const tokens = [norm, normEn];
  const hasToken = (list) => tokens.some((t) => t && list.some((tok) => t.includes(normalizeText(tok))));
  const anyToken = (def) => hasToken(def.tokens || []);

  if (!alias) {
    if (type === 'material') {
      // 材质 morph：脸红/阴影最常见（照れ消 / 髪影消 / 全黒モード …）
      if (hasToken(['照', '頬', '赤', 'cheek', 'blush', '脸红', '红晕'])) push('blush', 0.82, 'material-heuristic');
      if (hasToken(['影', 'shadow', 'black', '黒', '黑化', 'dark', '暗'])) push('shadow', 0.8, 'material-heuristic');
      if (hasToken(['透過', '透明', '透明化', 'alpha'])) push('shadow', 0.6, 'material-heuristic');
    } else if (panel === EYE_PANEL) {
      if (hasToken(['閉', 'close', 'blink', '瞬', 'まばたき'])) push('blink', 0.85, 'eye-heuristic');
      else if (hasToken(['ウィンク', 'wink'])) push('wink', 0.85, 'eye-heuristic');
      else if (hasToken(['怒', '睨', 'じと', 'ジト', 'キリ', 'ｷﾘ'])) push('angry', 0.7, 'eye-heuristic');
      else if (hasToken(['悲', '泣', '困'])) push('sad', 0.7, 'eye-heuristic');
      else if (hasToken(['びっくり', '驚'])) push('surprise', 0.7, 'eye-heuristic');
      else if (hasToken(['笑', 'にこ', 'にや'])) push('smile', 0.68, 'eye-heuristic');
      else if (hasToken(['涙', '泪'])) push('tear', 0.68, 'eye-heuristic');
      else if (hasToken(['目', 'eye', '瞳'])) {
        // 纯「眼睛」类 morph（じと目/星目/カメラ目…）：归 eyeOther，不做语义驱动
        push('eyeOther', 0.4, 'eye-heuristic');
      }
    } else if (panel === MOUTH_PANEL) {
      if (hasToken(['口角下', 'への字'])) push('sad', 0.62, 'mouth-heuristic');
      else if (hasToken(['口角上', 'にや', 'にこ', '笑'])) push('smile', 0.62, 'mouth-heuristic');
      if (!groups.length && hasToken(['口', 'mouth'])) push('mouth', 0.6, 'mouth-heuristic');
    } else if (panel === 'other' || panel === 'eyebrow') {
      if (hasToken(['照', '頬', '赤面', 'blush', 'cheek'])) push('blush', 0.8, 'other-heuristic');
      else if (hasToken(['涙', '泪', 'tear'])) push('tear', 0.8, 'other-heuristic');
      else if (hasToken(['汗', 'sweat'])) push('sweat', 0.8, 'other-heuristic');
      else if (hasToken(['影', 'shadow', '黒化'])) push('shadow', 0.78, 'other-heuristic');
      else if (hasToken(['がーん', 'しょぼ', '悲', '泣'])) push('sad', 0.8, 'other-heuristic');
    }
  }

  // 4) 口型元音：即使别名没写全，也按「面板 mouth + 名字 = 元音(+数字)」识别
  if (panel === MOUTH_PANEL) {
    const vowelMatch = norm.match(/^([あいうえおん])(?:[0-9０-９]*)$/u)
      || normEn.match(/^([aiueon])(?:[0-9]*)$/u);
    if (vowelMatch) {
      const table = { あ: 'a', い: 'i', う: 'u', え: 'e', お: 'o', ん: 'n', a: 'a', i: 'i', u: 'u', e: 'e', o: 'o', n: 'n' };
      push(`mouth.${table[vowelMatch[1]]}`, 0.95, 'vowel');
    }
  }

  // 去掉 eyeOther 以外的重复，按分数降序
  groups.sort((a, b) => b.score - a.score);
  const primary = groups.length ? groups[0].group : null;
  const result = { groups, primary, unclassified: groups.length === 0 };
  state.cache[index] = result;
  state.visiting[index] = false;
  return result;
}

// ───────────────────────────── 对外 API ─────────────────────────────

const MODEL_CACHE = new WeakMap();

/**
 * 解析模型全部 morph → 语义组。
 *
 * @param {object} model parsePmx() 文档
 * @param {{ includeEyeOther?: boolean }} [options]
 * @returns {{
 *   version:string,
 *   semantic: Record<string, number[]>,
 *   detail: Record<string, Array<{index:number,name:string,nameEn:string,type:string,
 *     panel:string,score:number,via:string,inverse:boolean}>>,
 *   unresolved: string[],
 *   perMorph: Array<{index:number,name:string,nameEn:string,type:string,panel:string,
 *     groups:Array<{group:string,score:number,via:string,inverse:boolean}>}>,
 *   stats: object,
 * }}
 */
export function resolveExpressions(model, options = {}) {
  const includeEyeOther = options.includeEyeOther === true;
  const cacheSlot = includeEyeOther ? 'withEyeOther' : 'base';
  const cachedModel = MODEL_CACHE.get(model);
  if (cachedModel && cachedModel[cacheSlot]) return cachedModel[cacheSlot];
  const morphs = Array.isArray(model && model.morphs) ? model.morphs : [];
  const state = { cache: new Array(morphs.length), visiting: new Array(morphs.length).fill(false), morphs };

  const semantic = Object.create(null);
  const detail = Object.create(null);
  for (const id of EXPRESSION_GROUPS) {
    semantic[id] = [];
    detail[id] = [];
  }
  // 「眼睛杂项」不是驱动语义，但保留一个桶供 includeEyeOther / 调试查看
  semantic.eyeOther = [];
  detail.eyeOther = [];
  const perMorph = [];
  let classified = 0;
  const byType = Object.create(null);

  for (let i = 0; i < morphs.length; i++) {
    const morph = morphs[i] || {};
    const result = classifyMorph(model, i, state);
    const groups = includeEyeOther
      ? result.groups
      : result.groups.filter((g) => g.group !== 'eyeOther');
    if (groups.length) classified++;
    perMorph.push({
      index: i,
      name: typeof morph.name === 'string' ? morph.name : '',
      nameEn: typeof morph.nameEn === 'string' ? morph.nameEn : '',
      type: morphType(morph),
      panel: morphPanel(morph),
      groups,
    });
    const type = morphType(morph) || 'unknown';
    byType[type] = (byType[type] || 0) + 1;
    for (const hit of groups) {
      if (hit.group === 'eyeOther' && !includeEyeOther) continue;
      const bucket = semantic[hit.group];
      if (!bucket) continue;
      bucket.push(i);
      detail[hit.group].push({
        index: i,
        name: typeof morph.name === 'string' ? morph.name : '',
        nameEn: typeof morph.nameEn === 'string' ? morph.nameEn : '',
        type,
        panel: morphPanel(morph),
        score: hit.score,
        via: hit.via,
        inverse: hit.inverse === true,
        tier: confidenceTier(hit.score),
      });
    }
  }
  // 同一组内按分数降序（主 morph 在最前，驱动时取 [0]）
  for (const id of EXPRESSION_GROUPS) {
    const pairs = detail[id].map((entry, pos) => ({ entry, pos }));
    pairs.sort((a, b) => b.entry.score - a.entry.score || a.pos - b.pos);
    detail[id] = pairs.map((p) => p.entry);
    semantic[id] = detail[id].map((entry) => entry.index);
  }

  const unresolved = EXPRESSION_GROUPS.filter((id) => semantic[id].length === 0);
  const stats = {
    version: MMD_STANDARD_VERSION,
    morphs: morphs.length,
    classified,
    unclassified: morphs.length - classified,
    byType,
    groupsFound: EXPRESSION_GROUPS.filter((id) => semantic[id].length > 0),
    groupsMissing: unresolved.slice(),
    counts: EXPRESSION_GROUPS.reduce((acc, id) => {
      acc[id] = semantic[id].length;
      return acc;
    }, Object.create(null)),
    hasBlink: semantic.blink.length > 0 || semantic.wink.length > 0,
    hasMouth: semantic.mouth.length > 0 || semantic['mouth.a'].length > 0,
    hasBlush: semantic.blush.length > 0,
  };

  const out = {
    version: MMD_STANDARD_VERSION,
    semantic,
    detail,
    unresolved,
    perMorph,
    stats,
  };
  if (!cachedModel) MODEL_CACHE.set(model, Object.create(null));
  MODEL_CACHE.get(model)[cacheSlot] = out;
  return out;
}

/**
 * 取某个语义组的**首选 morph 索引**（驱动用；没有 → -1）。
 * @param {object} model
 * @param {string} group 语义组 id（`blink` / `mouth.a` / `blush` …）
 */
export function resolveExpression(model, group) {
  if (typeof group !== 'string') return -1;
  const all = resolveExpressions(model);
  const list = all.semantic[group];
  return Array.isArray(list) && list.length ? list[0] : -1;
}

/**
 * 表情摘要（给 UI/卡片/report 用）：每个语义组是否有、首选项的名字。
 * @param {object} model
 */
export function getExpressionSummary(model) {
  const all = resolveExpressions(model);
  const groups = Object.create(null);
  for (const id of EXPRESSION_GROUPS) {
    const first = all.detail[id][0];
    groups[id] = first ? {
      index: first.index,
      name: first.name,
      type: first.type,
      score: first.score,
      tier: first.tier,
      inverse: first.inverse,
      count: all.detail[id].length,
    } : null;
  }
  return {
    version: all.version,
    morphs: all.stats.morphs,
    groups,
    missing: all.unresolved.slice(),
    hasBlink: all.stats.hasBlink,
    hasMouth: all.stats.hasMouth,
    hasBlush: all.stats.hasBlush,
  };
}

// ─────────────────────── 语义情绪 → 多 morph 组合（PMX setEmotion，2026-12-17）───────────────────────
//
// Live2D 侧有 `setEmotion(name, weight, {holdSec, smoothSec})`；PMX 的 morph 体系没有统一的
// 表情参数，所以这里把「语义情绪」映射成**多个 morph 的组合**（口角 + 眼睛笑 + 眉毛 + 腮红…），
// 再交给 `PmxAdapter.setEmotion()` 做权重平滑/保持/衰减。
//
// 设计约束（通用，不按模型名写死）：
//  - 每组只从 `resolveExpressions(model).detail[group]` 里选**每个面板（eye/mouth/eyebrow/other）
//    的首选项**，避免把「にやり / にこ / 微笑」等同一面板的多种笑法一起拉满；
//  - 单侧 L/R 成对 morph（如 びっくりL + びっくりR）会自动成对选中；
//  - 组缺了/低置信/空模型 → 该组优雅跳过，剩下的组照常生效；全部组都没有 → available:false；
//  - `neutral` 永远可用（空组合）。

/** PMX 语义情绪规范名（与 Live2D 对齐；顺序固定） */
export const MMD_EMOTIONS = Object.freeze([
  'neutral', 'happy', 'angry', 'sad', 'surprised', 'blush', 'tear', 'blink', 'smile',
]);

/** 情绪别名（归一化后：去空白/下划线/连字符/点、小写；日英中常见写法） */
const MMD_EMOTION_ALIAS_ROWS = Object.freeze({
  neutral: ['neutral', 'normal', 'default', 'none', 'base', 'calm', 'relaxed', '平静', '普通', '通常', '中性', 'ニュートラル', 'デフォルト'],
  happy: ['happy', 'joy', 'joyful', 'fun', 'cheerful', 'glad', 'delight', 'delighted', '开心', '高兴', '快乐', '嬉しい', '楽しい', '笑顔', '喜び', 'よろこび'],
  angry: ['angry', 'anger', 'mad', 'furious', 'fury', 'rage', '生气', '愤怒', '怒り', '怒る'],
  sad: ['sad', 'sadness', 'sorrow', 'unhappy', 'blue', 'cry', '难过', '伤心', '悲伤', '悲しい', '悲しみ'],
  surprised: ['surprised', 'surprise', 'shocked', 'shock', 'astonished', 'amazed', '惊讶', '吃惊', '驚き', '驚く', 'びっくり'],
  blush: ['blush', 'shy', 'embarrassed', 'embarrassment', 'bashful', 'flustered', '害羞', '脸红', '照れ', '恥ずかしい', '赤面'],
  tear: ['tear', 'tears', 'crying', 'weep', 'weeping', '流泪', '眼泪', '涙', '泣き', '泣く'],
  blink: ['blink', 'wink', 'closed', 'closeeyes', 'closedeyes', '眨眼', 'まばたき', 'ウィンク', '瞬き'],
  smile: ['smile', 'smiling', 'grin', 'grinning', '微笑', '微笑み', '笑み', 'ほほえみ'],
});

function normalizeEmotionKey(value) {
  return String(value == null ? '' : value).trim().toLowerCase().replace(/[\s_\-\.]+/g, '');
}

const MMD_EMOTION_ALIAS_MAP = (() => {
  const map = Object.create(null);
  for (const canonical of Object.keys(MMD_EMOTION_ALIAS_ROWS)) {
    for (const alias of MMD_EMOTION_ALIAS_ROWS[canonical]) {
      const key = normalizeEmotionKey(alias);
      if (key && map[key] === undefined) map[key] = canonical;
    }
  }
  return map;
})();

/**
 * 情绪名归一化：规范名 / 别名 → `MMD_EMOTIONS` 之一；未知/非字符串 → null。
 * 例：`Shy` → blush、`joy` → happy、`笑顔` → happy、`surprised` → surprised。
 */
export function normalizeMmdEmotion(name) {
  if (typeof name !== 'string') return null;
  const key = normalizeEmotionKey(name);
  if (!key) return null;
  const hit = MMD_EMOTION_ALIAS_MAP[key];
  return hit === undefined ? null : hit;
}

/**
 * 情绪 → 语义组组合（权重 0..1；按数组顺序，同一 morph 索引去重取较大权重）。
 * `surprised` 额外叠 `mouth.a`（张嘴）；`happy` 额外叠一点张嘴 + 腮红；`tear` 叠一点 `sad`。
 * 若模型缺某个组（如没有 surprise 眼睛），该组自动跳过。
 */
export const MMD_EMOTION_PRESETS = Object.freeze({
  neutral: Object.freeze([]),
  happy: Object.freeze([
    Object.freeze({ group: 'smile', weight: 1.0 }),
    Object.freeze({ group: 'blush', weight: 0.38 }),
    Object.freeze({ group: 'mouth.a', weight: 0.28 }),
  ]),
  smile: Object.freeze([
    Object.freeze({ group: 'smile', weight: 1.0 }),
    Object.freeze({ group: 'blush', weight: 0.32 }),
  ]),
  angry: Object.freeze([
    Object.freeze({ group: 'angry', weight: 1.0 }),
  ]),
  sad: Object.freeze([
    Object.freeze({ group: 'sad', weight: 1.0 }),
  ]),
  surprised: Object.freeze([
    Object.freeze({ group: 'surprise', weight: 1.0 }),
    Object.freeze({ group: 'mouth.a', weight: 0.72 }),
  ]),
  blush: Object.freeze([
    Object.freeze({ group: 'blush', weight: 1.0 }),
    Object.freeze({ group: 'smile', weight: 0.35 }),
  ]),
  tear: Object.freeze([
    Object.freeze({ group: 'tear', weight: 0.95 }),
    Object.freeze({ group: 'sad', weight: 0.65 }),
  ]),
  blink: Object.freeze([
    Object.freeze({ group: 'blink', weight: 1.0 }),
  ]),
});

/**
 * 单侧 morph 的镜像 key：名字或英文名（去掉 `_lip` 后缀）以 L/R 结尾才算「单侧」。
 * 组 morph（如 `睨み` / `涙2`）本身已覆盖左右两侧 → 返回空串，不再拉入同名的 L/R 子项。
 */
function sideMirrorKey(entry) {
  const raw = normalizeText(entry && entry.name);
  const en = normalizeText(entry && entry.nameEn).replace(/lip$/, '');
  if (/[lr]$/.test(en)) return `en:${en.slice(0, -1)}`;
  if (/[lr]$/.test(raw)) return `raw:${raw.slice(0, -1)}`;
  return '';
}

function isMirrorOf(entry, picked) {
  const a = sideMirrorKey(entry);
  if (!a) return false;
  for (const other of picked) {
    if (sideMirrorKey(other) === a) return true;
  }
  return false;
}

/**
 * 从一个语义组的候选清单里挑出「每个面板首选项 + 左右镜像对」，最多 4 条。
 * 这样 `smile` 会拿到「眼睛笑 + 口角笑 + 眉毛笑」，`sad` 会拿到「眼睛 + 眉毛 + 左右口角下撇」，
 * 而不会把同一面板的多个备选笑法/哭法一起叠上去。
 */
function pickEmotionGroupEntries(detail, maxEntries = 4) {
  const picked = [];
  const panels = new Set();
  if (!Array.isArray(detail)) return picked;
  for (const entry of detail) {
    if (!entry || !Number.isInteger(entry.index) || entry.inverse === true) continue;
    if (picked.some((p) => p.index === entry.index)) continue;
    const panel = entry.panel || '';
    const take = !panels.has(panel) || isMirrorOf(entry, picked);
    if (!take) continue;
    picked.push(entry);
    panels.add(panel);
    if (picked.length >= maxEntries) break;
  }
  return picked;
}

/**
 * 构建某情绪在本模型上的 morph 组合计划（纯函数、冷路径）。
 *
 * @param {object} expressions `resolveExpressions(model)` 的返回值（也接受合并视图 `_exprAll()`）
 * @param {string} name 情绪名/别名
 * @returns {{name:string, available:boolean, entries:Array<{index:number,group:string,weight:number,
 *   panel:string,morphName:string,nameEn:string,score:number}>, groups:Array<{group:string,
 *   weight:number,requested:number,selected:number}>, missingGroups:string[]}|null}
 *   null = 未知情绪名；`neutral` 返回 available:true、entries:[]。
 */
export function buildEmotionPlan(expressions, name, options = {}) {
  const canonical = normalizeMmdEmotion(name);
  if (!canonical) return null;
  if (canonical === 'neutral') {
    return { name: canonical, available: true, entries: [], groups: [], missingGroups: [] };
  }
  const detailMap = (expressions && expressions.detail) || {};
  const specs = MMD_EMOTION_PRESETS[canonical] || [];
  const maxPerGroup = Math.max(1, Math.min(6, Number.isFinite(options.maxPerGroup) ? options.maxPerGroup : 4));
  const byIndex = new Map();
  const groups = [];
  const missingGroups = [];
  for (const spec of specs) {
    const detail = detailMap[spec.group] || [];
    const picked = pickEmotionGroupEntries(detail, maxPerGroup);
    if (!picked.length) {
      missingGroups.push(spec.group);
      continue;
    }
    groups.push({ group: spec.group, weight: spec.weight, requested: detail.length, selected: picked.length });
    for (const entry of picked) {
      const weight = Math.max(0, Math.min(1, spec.weight * (options.weight === undefined ? 1 : options.weight)));
      const prev = byIndex.get(entry.index);
      if (prev) {
        if (weight > prev.weight) {
          prev.weight = weight;
          prev.groups.push(spec.group);
        }
      } else {
        byIndex.set(entry.index, {
          index: entry.index,
          group: spec.group,
          groups: [spec.group],
          weight,
          panel: entry.panel || '',
          morphName: entry.name || '',
          nameEn: entry.nameEn || '',
          score: Number.isFinite(entry.score) ? entry.score : 0,
        });
      }
    }
  }
  const entries = Array.from(byIndex.values()).sort((a, b) => a.index - b.index);
  // 主语义组（preset 第一项）必须命中；不能只有腮红/张嘴等辅组却声称「笑」可用
  const primaryGroup = specs.length > 0 ? specs[0].group : null;
  const hasPrimary = !primaryGroup || groups.some((g) => g.group === primaryGroup);
  return {
    name: canonical,
    available: hasPrimary && entries.length > 0,
    entries,
    groups,
    missingGroups,
  };
}

/** 某情绪在当前表达式表上的可用性摘要（冷路径；UI/诊断用） */
export function getEmotionPlanSummary(expressions, name, options = {}) {
  const plan = buildEmotionPlan(expressions, name, options);
  if (!plan) return null;
  return {
    name: plan.name,
    available: plan.available,
    groups: plan.groups,
    missingGroups: plan.missingGroups,
    entries: plan.entries.map((e) => ({
      index: e.index, group: e.group, weight: e.weight, panel: e.panel,
      morphName: e.morphName, nameEn: e.nameEn,
    })),
  };
}
