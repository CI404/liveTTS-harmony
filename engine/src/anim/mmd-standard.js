/**
 * mmd-standard.js —— MMD / PMX **跨模型通用语义层**（骨架语义字典 + 结构回退 + 尺度归一化）。
 *
 * 为什么需要这一层：MMD 生态里「标准骨名」只是**约定**，不是规范。同一个骨盆可能叫
 * `下半身` / `腰` / `Center2` / `Pelvis` / `hip`；同一块头骨可能叫 `頭` / `Head` / `头`；
 * 有些模型 60 根骨，有些 642 根；有的高 8 个 MMD 单位（Q 版），有的 23 个。
 * 我们的目标是「**任意 PMX 开箱即用、不逐模型调参**」，所以不能给某个模型加别名，
 * 而要有一套覆盖 MMD 標準ボーン名体系的字典 + 多语言别名 + **结构回退**（名字全都不认识时
 * 按层级/几何/镜像推断），并且所有振幅都用「模型高度的百分比」表达。
 *
 * ── 解析优先级（从高到低，`via` 字段记录命中的是哪一档）────────────────────────
 *  1. `canonical`：本地名（PMX 的 `name`）归一化后等于日文标准名（`左腕`/`上半身2`…）
 *  2. `variant`  ：本地名归一化后等于标准变体（`腕.L`、`上半身３`、`首２`…）
 *  3. `alias`    ：本地名等于**多语言别名**（英文 / 简体中文 / 繁体 / 罗马字），
 *                  例如 `L_Arm`、`左臂`、`ude_L`、`UpperBody2`
 *  4. `enfield`  ：PMX 的**通用名**（`nameEn`，官方英文字段）命中英文别名。
 *                  注意：不少模型把这个字段填成了别的骨骼（实测云堇的 `頭` 的通用名是
 *                  `01 Pelvis`），所以它**排在本地名之后**，且只做整名匹配、不做包含匹配。
 *  5. `fuzzy`    ：编辑距离 / 包含关系（阈值保守；`先`/`2`/`D`/`P`/`捩`/`IK` 这类派生后缀
 *                  不许命中基础语义，避免把 `頭先` 当 `頭`、把 `手捩` 当 `手首`）
 *  6. `structure`：**结构回退**。按层级 + 绑定姿势几何 + 左右镜像推断，见 buildStructure()。
 *
 * ── 结构回退用到的信号（全部按骨骼包围盒归一化到 0..1，不写死毫米）───────────────
 *  - 中轴链：`センター → グルーブ → 腰 → 上半身 → 上半身2 → 首 → 頭`（不同模型可缺项）
 *  - 眼睛对：**左右镜像 + 贴近中轴 + 高位置**的一对骨，它们的共同父骨 ≈ 頭
 *  - 手臂：上层、`|x|` 小（≈5~8% 高）但子树能伸到 `|x|` ≈ 20~30% 高的一对骨 ≈ 腕
 *  - 腿：中下层、`|x|` ≈ 4~6% 高、子树一路向下伸到脚底的一对骨 ≈ 足
 *  - 所有阈值都以「骨骼包围盒高度 H」为单位，Q 版（H=7.9）与正常比例（H=21.8）共用一套。
 *
 * ── 尺度归一化（禁止写死绝对长度/角度）────────────────────────────────────────
 *  - `getStandardInfo(model).height`：绑定姿势**网格包围盒**高度（没有网格时退回骨骼包围盒）
 *  - `modelScale = height / MMD_REFERENCE_HEIGHT`（参考高 20 MMD 单位 = 常见人形）
 *  - `unitsPerPercent = height / 100`：把「呼吸 = 0.6% 高度」这类配置换算成 MMD 单位
 *  - `STANDARD_MOTION_DEFAULTS`：唯一一套默认待机/眨眼振幅（百分比 + 角度），
 *    供 `src/anim/idle-pose.js`（task-34）直接使用；**不按模型调**。
 *  - `boneLengths`：每根骨到父骨的距离，用于「旋转中心 / 位移量」归一化。
 *
 * ── 置信度分档（打包器 task-37 的契约）──────────────────────────────────────
 *  - `high`   ≥ 0.85：日文标准名 / 明确别名命中，可直接驱动
 *  - `medium` ≥ 0.60：模糊匹配或结构回退命中，可驱动但建议在 report 里记录
 *  - `low`    < 0.60：弱结构推断，仅作为「有比没有好」的兜底
 *
 * 本文件**零依赖**、不 import pmx.js（避免循环依赖），只吃 `parsePmx()` 的文档对象：
 * `{ bones: [{ index, name, nameEn, parentIndex, position, depth, ... }], positions,
 *    vertexCount, morphs: [...] }`。也可以喂合成对象（测试用）。
 */

// ─────────────────────────────── 常量 ───────────────────────────────

/** 语义字典版本（写进报告/覆盖率文件，便于回溯） */
export const MMD_STANDARD_VERSION = '1.0.0';

/** 参考身高：常见 MMD 人形约 20 MMD 单位（1 unit ≈ 0.08 m → 约 1.6 m） */
export const MMD_REFERENCE_HEIGHT = 20;

/** 关键骨：覆盖率闸门只认这 7 个（センター / 上半身 / 首 / 頭 / 両腕） */
export const KEY_SEMANTICS = Object.freeze([
  'center', 'upperBody', 'neck', 'head', 'arm.L', 'arm.R',
]);

/** 结构回退里当成「派生骨」的后缀：模糊匹配时不许用它们顶替基础语义 */
const DERIVED_WORD_MARKERS = [
  '先', '捩', '親', 'ダミー', 'dummy', 'twist', 'tip', 'end', 'helper', 'cancel', 'キャンセル',
];

const NFKC = (() => {
  try {
    if (typeof ''.normalize === 'function') return (s) => s.normalize('NFKC');
  } catch (_) { /* 老环境没有 NFKC 时退回原样 */ }
  return (s) => s;
})();

/** 全角/大小写/空白/下划线/连字符/点号统一。**不做**左右统一（左右是语义的一部分） */
export function normalizeText(value) {
  if (typeof value !== 'string') return '';
  return NFKC(value)
    .toLowerCase()
    .replace(/[\s\u3000_\-.·・,，、/\\]+/g, '')
    .trim();
}

/**
 * 把「带侧别的名字」拆成 `{ side, core }`。
 *
 * 覆盖的写法（实测 PMX 里都出现过）：
 *  - 日文/中文前缀：`左腕` `右腕`；后缀：`腕左`（少见但存在）
 *  - 英文词：`L_Arm` `Arm_L` `arm.l` `LeftArm` `left arm` `arm left` `right-arm`
 *  - 单字母：`l_arm` `arm_r` `armL` `ArmR`
 *
 * @param {string} rawName 原始骨名
 * @returns {{side:'L'|'R'|null, core:string, coreRaw:string, sideStyle:string}}
 */
export function splitBoneSide(rawName) {
  const raw = typeof rawName === 'string' ? rawName : '';
  if (!raw) return { side: null, core: '', coreRaw: '', sideStyle: '' };
  let s = NFKC(raw).trim();
  let side = null;
  let style = '';

  // 1) 日文/中文 左/右（前缀优先，其次后缀）
  if (/^[左右]/.test(s)) {
    side = s[0] === '左' ? 'L' : 'R';
    s = s.slice(1);
    style = 'cjk-prefix';
  } else if (/[左右]$/.test(s)) {
    side = s[s.length - 1] === '左' ? 'L' : 'R';
    s = s.slice(0, -1);
    style = 'cjk-suffix';
  } else {
    // 2) 英文 left/right（按词元匹配，避免 "left" 被当成单字母 l）
    const token = s.match(/(^|[\s_\-.])(left|right)(?=$|[\s_\-.]|$)/i);
    if (token) {
      side = token[2].toLowerCase() === 'left' ? 'L' : 'R';
      s = `${s.slice(0, token.index)} ${s.slice(token.index + token[0].length)}`;
      style = 'en-token';
    } else if (/^left/i.test(s)) {
      side = 'L';
      s = s.slice(4);
      style = 'en-prefix';
    } else if (/^right/i.test(s)) {
      side = 'R';
      s = s.slice(5);
      style = 'en-prefix';
    } else if (/left$/i.test(s)) {
      side = 'L';
      s = s.slice(0, -4);
      style = 'en-suffix';
    } else if (/right$/i.test(s)) {
      side = 'R';
      s = s.slice(0, -5);
      style = 'en-suffix';
    } else {
      // 3) 单字母 l/r：必须是独立词元，且两侧不是字母
      const single = s.match(/(^|[._\-\s])([lr])$/i) || s.match(/^([lr])([._\-\s])/i);
      if (single) {
        const ch = /^([lr])/i.test(s) ? s[0] : s[s.length - 1];
        side = ch.toLowerCase() === 'l' ? 'L' : 'R';
        s = /^([lr])/i.test(s) ? s.slice(1) : s.slice(0, -1);
        style = 'single-token';
      } else {
        // 4) 驼峰尾巴：ArmL / armR（前一字符必须是小写字母）
        const camel = s.match(/[a-z]([LR])$/);
        if (camel) {
          side = camel[1] === 'L' ? 'L' : 'R';
          s = s.slice(0, -1);
          style = 'camel';
        }
      }
    }
  }
  const coreRaw = s.replace(/^[\s\u3000_\-.]+|[\s\u3000_\-.]+$/g, '');
  return { side, core: normalizeText(coreRaw), coreRaw, sideStyle: style };
}

/** 兼容旧口径：归一化整个名字（不拆侧别） */
export function normalizeBoneName(value) {
  return normalizeText(value);
}

/**
 * 置信度分档（打包器 task-37 契约）：high / medium / low。
 * @param {number} confidence 0..1
 */
export function confidenceTier(confidence) {
  const c = Number.isFinite(confidence) ? confidence : 0;
  if (c >= 0.85) return 'high';
  if (c >= 0.6) return 'medium';
  return 'low';
}

// ─────────────────────────────── 语义字典 ───────────────────────────────

/**
 * 一条语义条目。`side:'both'` 的条目在解析阶段会展开成 `id.L` / `id.R` 两条。
 *
 * @typedef {Object} BoneSemantic
 * @property {string} id          语义 id（不含方向后缀）
 * @property {string} jp          日文标准名（不带左右）
 * @property {string} label       人读标签
 * @property {'center'|'both'} side
 * @property {string} group       core/torso/arm/hand/leg/foot/eye/face/hair/cloth/control
 * @property {string[]} variants  日文变体
 * @property {string[]} en        英文别名
 * @property {string[]} cn        中文别名（简体/繁体都放这里）
 * @property {string[]} romaji    罗马字别名
 * @property {boolean} structural 是否有结构回退规则
 * @property {boolean} key        是否关键骨（覆盖率闸门）
 */

/** @param {string} id @param {string} jp @param {object} [o] @returns {BoneSemantic} */
function sem(id, jp, o = {}) {
  return Object.freeze({
    id,
    jp,
    label: o.label || jp,
    side: o.side || 'center',
    group: o.group || 'core',
    variants: Object.freeze(o.variants || []),
    en: Object.freeze(o.en || []),
    cn: Object.freeze(o.cn || []),
    romaji: Object.freeze(o.romaji || []),
    structural: o.structural === true,
    key: o.key === true,
  });
}

/**
 * MMD 標準ボーン名 / 通用语义字典（73 条基础语义；`side:'both'` 展开后 101 条解析目标）。
 * 手指按「拇指 0/1/2、人指/中指/薬指/小指 1/2/3」建 15 条 ×2 侧，和 MMD 标准一致。
 */
export const MMD_BONE_SEMANTICS = Object.freeze([
  // ── 根 / 中轴 ──
  sem('root', '全ての親', {
    variants: ['すべての親', '全体の親', 'マスター', '全ての親2'],
    en: ['root', 'master', 'all parent', 'parent node', 'global root'],
    cn: ['根骨', '总根', '全部父'],
    group: 'core',
  }),
  sem('center', 'センター', {
    variants: ['センタ-', 'センター1', 'センタ－'],
    en: ['center', 'centre', 'body center'],
    cn: ['中心', '中央', '身体中心'],
    romaji: ['senta', 'sentaa'],
    group: 'core', key: true, structural: true,
  }),
  sem('center2', 'センター2', {
    variants: ['センター２', 'センタ-2'],
    en: ['center2', 'center 2', 'centre2'],
    cn: ['中心2', '中央2'],
    romaji: ['senta2'],
    group: 'core',
  }),
  sem('groove', 'グルーブ', {
    variants: ['グルーヴ', 'グルーブ2'],
    en: ['groove'],
    cn: ['律动'],
    romaji: ['guruubu'],
    group: 'core',
  }),
  sem('waist', '腰', {
    variants: ['腰2', '腰部'],
    en: ['waist'],
    cn: ['腰', '腰部', '骨盆'],
    romaji: ['koshi'],
    group: 'torso',
  }),
  sem('upperBody', '上半身', {
    en: ['upper body', 'upperbody', 'upper torso', 'chest'],
    cn: ['上半身', '上身', '躯干'],
    romaji: ['jouhanshin', 'johanshin'],
    group: 'torso', key: true, structural: true,
  }),
  sem('upperBody2', '上半身2', {
    variants: ['上半身２'],
    en: ['upper body2', 'upperbody2', 'upper body 2', 'chest2'],
    cn: ['上半身2', '胸腔'],
    romaji: ['jouhanshin2'],
    group: 'torso', structural: true,
  }),
  sem('upperBody3', '上半身3', {
    variants: ['上半身３'],
    en: ['upper body3', 'upper body 3'],
    cn: ['上半身3'],
    group: 'torso', structural: true,
  }),
  sem('lowerBody', '下半身', {
    variants: ['下半身2', '下半身２'],
    en: ['lower body', 'lowerbody', 'underbody', 'pelvis'],
    cn: ['下半身', '下身', '胯'],
    romaji: ['kahanshin'],
    group: 'torso', structural: true,
  }),
  sem('neck', '首', {
    variants: ['頸', '頚', 'くび'],
    en: ['neck'],
    cn: ['脖子', '颈部', '颈'],
    romaji: ['kubi'],
    group: 'torso', key: true, structural: true,
  }),
  sem('head', '頭', {
    variants: ['頭部', 'あたま', '頭２', '頭2'],
    en: ['head'],
    cn: ['头', '头部'],
    romaji: ['atama'],
    group: 'torso', key: true, structural: true,
  }),
  // ── 肩 / 臂 ──
  sem('shoulder', '肩', {
    side: 'both',
    en: ['shoulder', 'clavicle'],
    cn: ['肩膀', '肩'],
    romaji: ['kata'],
    group: 'arm',
  }),
  sem('shoulderP', '肩P', {
    side: 'both',
    variants: ['肩Ｐ'],
    en: ['shoulder p', 'shoulderp'],
    cn: ['肩P'],
    group: 'arm',
  }),
  sem('shoulderC', '肩C', {
    side: 'both',
    en: ['shoulder c', 'shoulderc'],
    cn: ['肩C'],
    group: 'arm',
  }),
  sem('arm', '腕', {
    side: 'both',
    variants: ['上腕', '腕2'],
    en: ['arm', 'upper arm', 'upperarm'],
    cn: ['手臂', '胳膊', '臂', '上臂'],
    romaji: ['ude'],
    group: 'arm', key: true, structural: true,
  }),
  sem('armTwist', '腕捩', {
    side: 'both',
    variants: ['腕捩り', '腕捻'],
    en: ['arm twist', 'armtwist'],
    cn: ['手臂扭转'],
    romaji: ['udenejiri'],
    group: 'arm',
  }),
  sem('armTwist1', '腕捩1', {
    side: 'both', variants: ['腕捩１'],
    en: ['arm twist1', 'armtwist1'], cn: ['手臂扭转1'], group: 'arm',
  }),
  sem('armTwist2', '腕捩2', {
    side: 'both', variants: ['腕捩２'],
    en: ['arm twist2', 'armtwist2'], cn: ['手臂扭转2'], group: 'arm',
  }),
  sem('armTwist3', '腕捩3', {
    side: 'both', variants: ['腕捩３'],
    en: ['arm twist3', 'armtwist3'], cn: ['手臂扭转3'], group: 'arm',
  }),
  sem('elbow', 'ひじ', {
    side: 'both',
    variants: ['肘', 'ヒジ', 'ひじ2'],
    en: ['elbow', 'forearm'],
    cn: ['肘', '肘部', '手肘'],
    romaji: ['hiji'],
    group: 'arm', structural: true,
  }),
  sem('wrist', '手首', {
    side: 'both',
    variants: ['手首2', 'リスト'],
    en: ['wrist'],
    cn: ['手腕', '腕关节'],
    romaji: ['tekubi'],
    group: 'arm', structural: true,
  }),
  sem('wristTwist', '手捩', {
    side: 'both',
    variants: ['手捩り'],
    en: ['wrist twist', 'wristtwist'],
    cn: ['手腕扭转'],
    group: 'arm',
  }),
  sem('wristTwist1', '手捩1', {
    side: 'both', variants: ['手捩１'], en: ['wrist twist1'], cn: ['手腕扭转1'], group: 'arm',
  }),
  sem('wristTwist2', '手捩2', {
    side: 'both', variants: ['手捩２'], en: ['wrist twist2'], cn: ['手腕扭转2'], group: 'arm',
  }),
  sem('wristTwist3', '手捩3', {
    side: 'both', variants: ['手捩３'], en: ['wrist twist3'], cn: ['手腕扭转3'], group: 'arm',
  }),
  sem('hand', '手先', {
    side: 'both',
    variants: ['手', '手掌'],
    en: ['hand', 'palm'],
    cn: ['手', '手掌'],
    romaji: ['tesaki'],
    group: 'hand',
  }),
  // ── 手指（MMD 标准：拇指 0/1/2，其余 1/2/3）──
  sem('thumb0', '親指０', {
    side: 'both', variants: ['親指0', '親指０'],
    en: ['thumb0', 'thumb 0', 'thumb root'], cn: ['拇指0', '大拇指0'], group: 'hand',
  }),
  sem('thumb1', '親指１', {
    side: 'both', variants: ['親指1', '親指１'],
    en: ['thumb1', 'thumb 1'], cn: ['拇指1', '大拇指1'], group: 'hand',
  }),
  sem('thumb2', '親指２', {
    side: 'both', variants: ['親指2', '親指２'],
    en: ['thumb2', 'thumb 2'], cn: ['拇指2', '大拇指2'], group: 'hand',
  }),
  sem('index1', '人指１', {
    side: 'both', variants: ['人指1', '人差指１', '人差し指１', '食指1'],
    en: ['index1', 'index 1', 'index finger1'], cn: ['食指1'], group: 'hand',
  }),
  sem('index2', '人指２', {
    side: 'both', variants: ['人指2', '人差指２', '人差し指２', '食指2'],
    en: ['index2', 'index 2'], cn: ['食指2'], group: 'hand',
  }),
  sem('index3', '人指３', {
    side: 'both', variants: ['人指3', '人差指３', '人差し指３', '食指3'],
    en: ['index3', 'index 3'], cn: ['食指3'], group: 'hand',
  }),
  sem('middle1', '中指１', {
    side: 'both', variants: ['中指1'],
    en: ['middle1', 'middle 1'], cn: ['中指1'], group: 'hand',
  }),
  sem('middle2', '中指２', {
    side: 'both', variants: ['中指2'],
    en: ['middle2', 'middle 2'], cn: ['中指2'], group: 'hand',
  }),
  sem('middle3', '中指３', {
    side: 'both', variants: ['中指3'],
    en: ['middle3', 'middle 3'], cn: ['中指3'], group: 'hand',
  }),
  sem('ring1', '薬指１', {
    side: 'both', variants: ['薬指1', '无名指1'],
    en: ['ring1', 'ring 1', 'ring finger1'], cn: ['无名指1'], group: 'hand',
  }),
  sem('ring2', '薬指２', {
    side: 'both', variants: ['薬指2', '无名指2'],
    en: ['ring2', 'ring 2'], cn: ['无名指2'], group: 'hand',
  }),
  sem('ring3', '薬指３', {
    side: 'both', variants: ['薬指3', '无名指3'],
    en: ['ring3', 'ring 3'], cn: ['无名指3'], group: 'hand',
  }),
  sem('pinky1', '小指１', {
    side: 'both', variants: ['小指1'],
    en: ['pinky1', 'pinky 1', 'little finger1'], cn: ['小指1'], group: 'hand',
  }),
  sem('pinky2', '小指２', {
    side: 'both', variants: ['小指2'],
    en: ['pinky2', 'pinky 2'], cn: ['小指2'], group: 'hand',
  }),
  sem('pinky3', '小指３', {
    side: 'both', variants: ['小指3'],
    en: ['pinky3', 'pinky 3'], cn: ['小指3'], group: 'hand',
  }),
  // ── 腿 / 脚 ──
  sem('leg', '足', {
    side: 'both',
    variants: ['もも', '腿', '脚'],
    en: ['leg', 'thigh', 'upper leg'],
    cn: ['腿', '大腿', '腿根'],
    romaji: ['ashi', 'momo'],
    group: 'leg', structural: true,
  }),
  sem('knee', 'ひざ', {
    side: 'both',
    variants: ['膝', 'ヒザ', 'ひざ2'],
    en: ['knee'],
    cn: ['膝盖', '膝'],
    romaji: ['hiza'],
    group: 'leg', structural: true,
  }),
  sem('ankle', '足首', {
    side: 'both',
    variants: ['足くび', 'くるぶし'],
    en: ['ankle'],
    cn: ['脚踝', '踝'],
    romaji: ['ashikubi'],
    group: 'foot', structural: true,
  }),
  sem('toe', 'つま先', {
    side: 'both',
    variants: ['つまさき', '爪先', 'つま先2'],
    en: ['toe', 'tiptoe', 'tip toe'],
    cn: ['脚尖', '脚趾'],
    romaji: ['tsumasaki'],
    group: 'foot',
  }),
  sem('legIK', '足ＩＫ', {
    side: 'both',
    variants: ['足IK'],
    en: ['leg ik', 'legik', 'ik leg'],
    cn: ['腿IK'],
    group: 'control',
  }),
  sem('toeIK', 'つま先ＩＫ', {
    side: 'both',
    variants: ['つま先IK', '爪先ＩＫ', '爪先IK'],
    en: ['toe ik', 'toeik'],
    cn: ['脚尖IK'],
    group: 'control',
  }),
  sem('legIKParent', '足IK親', {
    side: 'both',
    variants: ['足ＩＫ親'],
    en: ['leg ik parent', 'legikp'],
    cn: ['腿IK父'],
    group: 'control',
  }),
  sem('legD', '足D', {
    side: 'both', variants: ['足Ｄ'], en: ['leg d', 'legd'], cn: ['腿D'], group: 'control',
  }),
  sem('kneeD', 'ひざD', {
    side: 'both', variants: ['ひざＤ', '膝D'], en: ['knee d', 'kneed'], cn: ['膝盖D'], group: 'control',
  }),
  sem('ankleD', '足首D', {
    side: 'both', variants: ['足首Ｄ'], en: ['ankle d', 'ankled'], cn: ['脚踝D'], group: 'control',
  }),
  sem('toeEX', '足先EX', {
    side: 'both', variants: ['足先ＥＸ'], en: ['toe ex', 'foot ex'], cn: ['脚趾EX'], group: 'control',
  }),
  // ── 脸 / 表情骨 ──
  sem('eye', '目', {
    side: 'both',
    variants: ['目玉', '眼', 'アイ', '瞳'],
    en: ['eye'],
    cn: ['眼', '眼睛', '眼珠'],
    romaji: ['me'],
    group: 'eye', structural: true,
  }),
  sem('bothEyes', '両目', {
    variants: ['両眼', 'りょうめ', '両目2'],
    en: ['both eyes', 'eyes', 'botheyes'],
    cn: ['双眼', '两眼'],
    romaji: ['ryoume'],
    group: 'eye', structural: true,
  }),
  sem('eyeTarget', '目先', {
    side: 'both',
    en: ['eye target', 'eyetarget', 'gaze target'],
    cn: ['视线目标', '眼先'],
    group: 'eye',
  }),
  sem('mouth', '口', {
    variants: ['くち', 'マウス', '口パク'],
    en: ['mouth', 'lip'],
    cn: ['嘴', '嘴巴', '口'],
    romaji: ['kuchi'],
    group: 'face', structural: true,
  }),
  sem('jaw', 'あご', {
    variants: ['顎', 'アゴ', '顎先', 'あご先'],
    en: ['jaw', 'chin'],
    cn: ['下巴', '颌'],
    romaji: ['ago'],
    group: 'face', structural: true,
  }),
  sem('breast', '胸', {
    side: 'both',
    variants: ['おっぱい', 'バスト'],
    en: ['breast', 'bust'],
    cn: ['胸', '胸部'],
    romaji: ['mune'],
    group: 'torso',
  }),
  sem('breast2', '胸2', {
    side: 'both', variants: ['胸２'], en: ['breast2', 'bust2'], cn: ['胸2'], group: 'torso',
  }),
  sem('breastTip', '胸先', {
    side: 'both', variants: ['胸先2'], en: ['breast tip', 'bust tip'], cn: ['胸尖'], group: 'torso',
  }),
  sem('hips', '尻', {
    side: 'both',
    variants: ['おしり', '臀部'],
    en: ['hip', 'butt', 'buttock'],
    cn: ['臀', '屁股', '臀部'],
    romaji: ['shiri'],
    group: 'torso',
  }),
  // ── 头发 / 衣物 ──
  sem('hair', '髪', {
    variants: ['头发', 'ヘア'],
    en: ['hair'],
    cn: ['头发', '头发'],
    romaji: ['kami'],
    group: 'hair',
  }),
  sem('hairFront', '前髪', {
    variants: ['前发', 'フロントヘア'],
    en: ['front hair', 'bangs', 'fringe'],
    cn: ['刘海', '前发'],
    group: 'hair',
  }),
  sem('hairSide', '横髪', {
    side: 'both',
    variants: ['サイドヘア'],
    en: ['side hair'],
    cn: ['侧发', '鬓发'],
    group: 'hair',
  }),
  sem('hairBack', '後髪', {
    variants: ['後ろ髪', 'バックヘア'],
    en: ['back hair'],
    cn: ['后发'],
    group: 'hair',
  }),
  sem('ahoge', 'アホ毛', {
    variants: ['あほ毛', 'アホげ'],
    en: ['ahoge', 'antenna hair'],
    cn: ['呆毛'],
    group: 'hair',
  }),
  sem('skirt', 'スカート', {
    variants: ['スカート2'],
    en: ['skirt'],
    cn: ['裙子', '裙'],
    romaji: ['sukaato'],
    group: 'cloth',
  }),
  sem('skirtFront', 'スカート前', {
    en: ['front skirt', 'skirt front'],
    cn: ['前裙'],
    group: 'cloth',
  }),
  sem('skirtBack', 'スカート後', {
    en: ['back skirt', 'skirt back'],
    cn: ['后裙'],
    group: 'cloth',
  }),
  // ── 辅助 / 控制 ──
  sem('waistCancel', '腰キャンセル', {
    side: 'both',
    variants: ['腰きゃんせる'],
    en: ['waist cancel', 'waistcancel'],
    cn: ['腰部取消'],
    group: 'control',
  }),
  sem('dummy', 'ダミー', {
    side: 'both',
    variants: ['ダミ'],
    en: ['dummy'],
    cn: ['假骨'],
    group: 'control',
  }),
  sem('viewControl', '操作中心', {
    en: ['view cnt', 'view center', 'operation center', 'view control'],
    cn: ['操作中心'],
    group: 'control',
  }),
]);

/** id → 语义条目 */
export const BONE_SEMANTIC_BY_ID = Object.freeze(
  new Map(MMD_BONE_SEMANTICS.map((entry) => [entry.id, entry])),
);

/** 字典规模（基础语义条目数，≥60 是硬要求） */
export const BONE_SEMANTIC_COUNT = MMD_BONE_SEMANTICS.length;

/** 展开后的解析目标数（带 `.L` / `.R`） */
export const BONE_TARGET_COUNT = MMD_BONE_SEMANTICS.reduce(
  (sum, entry) => sum + (entry.side === 'both' ? 2 : 1),
  0,
);

/** 所有语义 id（展开侧别之后的稳定列表，也是 resolveAll 的遍历顺序） */
export const ALL_SEMANTIC_IDS = Object.freeze(MMD_BONE_SEMANTICS.flatMap((entry) => {
  if (entry.side !== 'both') return [entry.id];
  return [`${entry.id}.L`, `${entry.id}.R`];
}));

/** `'arm.L'` → `{ baseId:'arm', side:'L' }`；center 语义 side = 'center' */
export function parseSemanticId(id) {
  if (typeof id !== 'string' || !id) return null;
  const dot = id.lastIndexOf('.');
  if (dot > 0) {
    const base = id.slice(0, dot);
    const side = id.slice(dot + 1);
    if ((side === 'L' || side === 'R') && BONE_SEMANTIC_BY_ID.has(base)) {
      return { baseId: base, side, semantic: BONE_SEMANTIC_BY_ID.get(base) };
    }
  }
  const semantic = BONE_SEMANTIC_BY_ID.get(id);
  if (!semantic) return null;
  return { baseId: id, side: semantic.side === 'both' ? 'L' : 'center', semantic };
}

/** 由 baseId + side 造语义 id（side 省略时取字典默认） */
export function semanticId(baseId, side) {
  const semantic = BONE_SEMANTIC_BY_ID.get(baseId);
  if (!semantic) return null;
  if (semantic.side !== 'both') return baseId;
  if (side === 'L' || side === 'R') return `${baseId}.${side}`;
  return `${baseId}.L`;
}

// ─────────────────────────────── 别名展开 ───────────────────────────────

const SIDE_TOKENS = Object.freeze({
  L: Object.freeze({ jp: '左', cn: '左', en: 'l', word: 'left', romaji: 'hidari' }),
  R: Object.freeze({ jp: '右', cn: '右', en: 'r', word: 'right', romaji: 'migi' }),
});

/**
 * 给一条语义（+方向）生成「完整名字形态」表。
 * 每种形态都记录 `via`（命中档）与 `lang`（语言），解析时按优先级打分。
 */
function buildFormsFor(entry, side) {
  const forms = [];
  const seen = new Set();
  const push = (raw, via, lang) => {
    if (typeof raw !== 'string' || !raw) return;
    const norm = normalizeText(raw);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    forms.push({ raw, norm, via, lang });
  };

  if (side === 'center') {
    push(entry.jp, 'canonical', 'jp');
    for (const v of entry.variants) push(v, 'variant', 'jp');
    for (const en of entry.en) push(en, 'alias', 'en');
    for (const cn of entry.cn) push(cn, 'alias', 'cn');
    for (const r of entry.romaji) push(r, 'alias', 'romaji');
    return forms;
  }

  const t = SIDE_TOKENS[side];
  const upper = side;
  const lower = side.toLowerCase();
  // 日文/中文：前缀（MMD 标准）
  push(t.jp + entry.jp, 'canonical', 'jp');
  for (const v of entry.variants) push(t.jp + v, 'variant', 'jp');
  // 日文变体：后缀 .L / _L（非标准但常见的导出器写法）
  push(`${entry.jp}.${upper}`, 'variant', 'jp');
  push(`${entry.jp}_${upper}`, 'variant', 'jp');
  // 英文：各种大小写/分隔符/前后缀/单词
  for (const en of entry.en) {
    const compact = en.replace(/\s+/g, '');
    push(en, 'alias', 'en'); // 无侧别别名（后面由几何补侧别，见 unsided 阶段）
    push(`${en}_${lower}`, 'alias', 'en');
    push(`${en}.${lower}`, 'alias', 'en');
    push(`${lower}_${en}`, 'alias', 'en');
    push(`${lower} ${en}`, 'alias', 'en');
    push(`${en} ${lower}`, 'alias', 'en');
    push(`${t.word} ${en}`, 'alias', 'en');
    push(`${t.word}${compact}`, 'alias', 'en');
    push(`${compact}${t.word}`, 'alias', 'en');
  }
  // 中文：左/右 前缀 + 后缀（`手臂左` 这种导出的也有）
  for (const cn of entry.cn) {
    push(t.cn + cn, 'alias', 'cn');
    push(cn + t.cn, 'alias', 'cn');
  }
  // 罗马字：hidariude / ude_l / ude left
  for (const r of entry.romaji) {
    push(`${t.romaji}${r}`, 'alias', 'romaji');
    push(`${r}_${lower}`, 'alias', 'romaji');
    push(`${r} ${t.word}`, 'alias', 'romaji');
  }
  return forms;
}

/** 所有形态：Map<semanticId, {entry, side, forms}> */
const SEMANTIC_FORMS = new Map();
for (const entry of MMD_BONE_SEMANTICS) {
  if (entry.side === 'both') {
    for (const side of ['L', 'R']) {
      SEMANTIC_FORMS.set(`${entry.id}.${side}`, {
        entry, side, forms: buildFormsFor(entry, side),
      });
    }
  } else {
    SEMANTIC_FORMS.set(entry.id, { entry, side: 'center', forms: buildFormsFor(entry, 'center') });
  }
}

/** 供测试/文档用的字典快照（不暴露内部可变结构） */
export function describeDictionary() {
  return {
    version: MMD_STANDARD_VERSION,
    semantics: BONE_SEMANTIC_COUNT,
    targets: BONE_TARGET_COUNT,
    key: KEY_SEMANTICS.slice(),
    byGroup: MMD_BONE_SEMANTICS.reduce((acc, entry) => {
      acc[entry.group] = (acc[entry.group] || 0) + 1;
      return acc;
    }, Object.create(null)),
  };
}

// ─────────────────────────────── 结构分析 ───────────────────────────────

const STRUCT_EPS = 1e-6;

function finite(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/**
 * 绑定姿势结构分析（**唯一**的重活，之后所有结构规则共享）。
 *
 * 坐标系固定按 PMX：Y 向上、+X 是模型左侧（実測 19 个模型全部如此，用于左右对称配对）。
 * 归一套：
 *  - 骨骼包围盒：`yMin/yMax/heightBone`，骨骼坐标归一化 `nx = x / H`、`ny = (y - yMin) / H`
 *  - 网格包围盒：`height`（用于振幅归一化，含头发/帽子）`meshHeight`
 *  - 子树统计：`descCount`、`subtreeMaxY`、`subtreeMinY`、`subtreeMaxAbsX`
 *  - 左右镜像对：`pairs[]`（|x|、y、z 互相共轭，容差 1.5% 高）
 *
 * @param {object} model parsePmx() 文档（或结构相同的合成对象）
 */
export function buildStructure(model) {
  const bones = Array.isArray(model && model.bones) ? model.bones : [];
  const n = bones.length;
  const parent = new Int32Array(n);
  const children = Array.from({ length: n }, () => []);
  const px = new Float64Array(n);
  const py = new Float64Array(n);
  const pz = new Float64Array(n);
  const nx = new Float64Array(n);
  const ny = new Float64Array(n);
  const nz = new Float64Array(n);
  const depth = new Int32Array(n);

  for (let i = 0; i < n; i++) {
    const bone = bones[i] || {};
    const p = bone.position && bone.position.length >= 3 ? bone.position : [0, 0, 0];
    px[i] = finite(p[0]);
    py[i] = finite(p[1]);
    pz[i] = finite(p[2]);
    let pa = Number.isInteger(bone.parentIndex) ? bone.parentIndex : -1;
    if (pa >= n || pa < -1) pa = -1;
    parent[i] = pa;
    if (pa >= 0) children[pa].push(i);
  }
  // 深度：坏文件可能有环，带环保护（最多 n 步）
  for (let i = 0; i < n; i++) {
    let d = 0;
    let cur = parent[i];
    let guard = 0;
    while (cur >= 0 && guard++ < n) {
      d++;
      cur = parent[cur];
    }
    depth[i] = d;
  }

  // 骨骼包围盒
  let bxMin = Infinity; let bxMax = -Infinity;
  let byMin = Infinity; let byMax = -Infinity;
  let bzMin = Infinity; let bzMax = -Infinity;
  for (let i = 0; i < n; i++) {
    if (px[i] < bxMin) bxMin = px[i];
    if (px[i] > bxMax) bxMax = px[i];
    if (py[i] < byMin) byMin = py[i];
    if (py[i] > byMax) byMax = py[i];
    if (pz[i] < bzMin) bzMin = pz[i];
    if (pz[i] > bzMax) bzMax = pz[i];
  }
  if (!(bxMax > bxMin)) { bxMin = -1; bxMax = 1; }
  if (!(byMax > byMin)) { byMin = 0; byMax = MMD_REFERENCE_HEIGHT; }
  if (!(bzMax > bzMin)) { bzMin = -1; bzMax = 1; }
  const heightBone = byMax - byMin;
  const cx = (bxMin + bxMax) / 2;

  for (let i = 0; i < n; i++) {
    nx[i] = (px[i] - cx) / heightBone;
    ny[i] = (py[i] - byMin) / heightBone;
    nz[i] = pz[i] / heightBone;
  }

  // 网格包围盒（振幅归一化的基准；没有网格时退回骨骼包围盒）。
  // 只统计**被面引用**的顶点：不少模型把废弃顶点丢在很远的地方（实测 TDA Haku 有
  // 多余顶点会把高度抬高一倍），不排掉会让「0.2% 高度」的振幅直接翻倍。
  let meshMinY = byMin; let meshMaxY = byMax;
  let meshMinX = bxMin; let meshMaxX = bxMax;
  let meshMinZ = bzMin; let meshMaxZ = bzMax;
  let meshCount = 0;
  const positions = model && model.positions;
  const vertexCount = Number.isInteger(model && model.vertexCount) ? model.vertexCount : 0;
  if (positions && positions.length >= 3 && vertexCount > 0) {
    const vc = Math.min(vertexCount, Math.floor(positions.length / 3));
    const faces = model.faces;
    let used = null;
    if (faces && faces.length >= 3) {
      used = new Uint8Array(vc);
      for (let f = 0; f < faces.length; f++) {
        const index = faces[f];
        if (index >= 0 && index < vc) used[index] = 1;
      }
    }
    let x0 = Infinity; let x1 = -Infinity;
    let y0 = Infinity; let y1 = -Infinity;
    let z0 = Infinity; let z1 = -Infinity;
    for (let v = 0; v < vc; v++) {
      if (used && !used[v]) continue;
      const x = positions[v * 3];
      const y = positions[v * 3 + 1];
      const z = positions[v * 3 + 2];
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      meshCount++;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (z < z0) z0 = z;
      if (z > z1) z1 = z;
    }
    if (meshCount > 0 && y1 > y0) {
      meshMinY = y0; meshMaxY = y1;
      meshMinX = x0; meshMaxX = x1;
      meshMinZ = z0; meshMaxZ = z1;
    }
  }
  const heightMesh = meshMaxY - meshMinY;
  const height = heightBone > STRUCT_EPS ? heightBone : MMD_REFERENCE_HEIGHT;
  const meshHeight = heightMesh > STRUCT_EPS ? heightMesh : height;

  // 子树统计（按深度从深到浅累积，保证子先于父）
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => depth[b] - depth[a]);
  const descCount = new Int32Array(n);
  const subMaxY = new Float64Array(n);
  const subMinY = new Float64Array(n);
  const subMaxAbsX = new Float64Array(n);
  const childCount = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    subMaxY[i] = ny[i];
    subMinY[i] = ny[i];
    subMaxAbsX[i] = Math.abs(nx[i]);
    childCount[i] = children[i].length;
  }
  for (const i of order) {
    const p = parent[i];
    if (p < 0) continue;
    descCount[p] += descCount[i] + 1;
    if (subMaxY[i] > subMaxY[p]) subMaxY[p] = subMaxY[i];
    if (subMinY[i] < subMinY[p]) subMinY[p] = subMinY[i];
    if (subMaxAbsX[i] > subMaxAbsX[p]) subMaxAbsX[p] = subMaxAbsX[i];
  }

  // 左右镜像对（+X = 左）。容差按高度百分比：1.5%。
  // 位置相同时（左肩C/左腕、腰キャンセル/足 这类同点骨）用**子树签名**（孩子数/子孙数/深度）
  // 打破平手——否则右臂会被错配成右肩C。
  const tol = 0.015;
  const pairOf = new Int32Array(n).fill(-1);
  const pairs = [];
  for (let i = 0; i < n; i++) {
    if (nx[i] <= 0.004) continue;
    let best = -1;
    let bestErr = Infinity;
    for (let j = 0; j < n; j++) {
      if (nx[j] >= -0.004) continue;
      const ex = Math.abs(nx[i] + nx[j]);
      if (ex > tol) continue;
      const ey = Math.abs(ny[i] - ny[j]);
      if (ey > tol) continue;
      const ez = Math.abs(nz[i] - nz[j]);
      if (ez > tol) continue;
      const signature = Math.abs(childCount[i] - childCount[j]) * 0.04
        + Math.abs(descCount[i] - descCount[j]) * 0.0008
        + Math.abs(depth[i] - depth[j]) * 0.01;
      const err = ex + ey + ez + signature;
      if (err < bestErr) { bestErr = err; best = j; }
    }
    if (best >= 0) {
      pairOf[i] = best;
      pairOf[best] = i;
      pairs.push({
        L: i,
        R: best,
        nx: (nx[i] + Math.abs(nx[best])) / 2,
        ny: (ny[i] + ny[best]) / 2,
        nz: (nz[i] + nz[best]) / 2,
        parentL: parent[i],
        parentR: parent[best],
        childCount: childCount[i] + childCount[best],
      });
    }
  }

  // 最高骨（用于找中轴链末端）
  let topBone = -1;
  let topY = -Infinity;
  for (let i = 0; i < n; i++) {
    if (ny[i] > topY) { topY = ny[i]; topBone = i; }
  }

  return {
    model,
    bones,
    count: n,
    parent,
    children,
    depth,
    childCount,
    descCount,
    subMaxY,
    subMinY,
    subMaxAbsX,
    px, py, pz,
    nx, ny, nz,
    pairOf,
    pairs,
    topBone,
    heightBone,
    heightMesh,
    height,
    meshHeight,
    boneBounds: { minX: bxMin, maxX: bxMax, minY: byMin, maxY: byMax, minZ: bzMin, maxZ: bzMax },
    meshBounds: { minX: meshMinX, maxX: meshMaxX, minY: meshMinY, maxY: meshMaxY, minZ: meshMinZ, maxZ: meshMaxZ, count: meshCount },
    // 结构回退的中间结果缓存（避免同一模型重复推断）
    inferred: Object.create(null),
  };
}

/**
 * 判断一个骨名是否是「派生骨」（模糊匹配时不许顶替基础语义）。
 * 名字要先 NFKC：`頭Ｄ` / `上半身２` 都会被归一化。
 *
 * 关键是**别误伤英文单词**：`Head` 以 d 结尾但不是派生骨，所以单字母后缀
 * （D/P/C/2..6/EX/IK）必须紧跟中日文字符或分隔符才算派生。
 */
function isDerivedName(rawName) {
  if (typeof rawName !== 'string' || !rawName) return false;
  const s = NFKC(rawName).toLowerCase().replace(/[\s_\-.]/g, '');
  if (!s) return false;
  for (const marker of DERIVED_WORD_MARKERS) {
    if (s.endsWith(normalizeText(marker))) return true;
  }
  // 单字母/双字母/数字后缀：前面必须是中日文字符或分隔符
  return /(?:[^\x00-\x7f]|[._\-\s])(?:d|p|c|ex|ik|2|3|4|5|6)$/.test(NFKC(rawName).toLowerCase());
}

/** 由索引取骨名的归一化核心（去掉左右） */
function coreOfBone(structure, index) {
  const bone = structure.bones[index] || {};
  return splitBoneSide(bone.name || '').core;
}

function isNearAxis(structure, index, limit = 0.04) {
  return Math.abs(structure.nx[index]) <= limit;
}

/** 沿父链从 from 到 to（不含 to），返回数组 [from, ..., childOfTo] */
function ancestorPath(structure, from, to, limit = 64) {
  const out = [];
  let cur = from;
  let guard = 0;
  while (cur >= 0 && cur !== to && guard++ < limit) {
    out.push(cur);
    cur = structure.parent[cur];
  }
  if (cur !== to) return out;
  return out;
}

/** 从 root 往下沿「最可能是躯干」的孩子走：每次选子树最高、偏离中轴最小的子骨 */
function spineToTop(structure) {
  const n = structure.count;
  const roots = [];
  for (let i = 0; i < n; i++) if (structure.parent[i] < 0) roots.push(i);
  if (!roots.length) return [];
  // 起点：根骨里「子树覆盖最广」（含最高骨）的那根
  let start = roots[0];
  let bestSpan = -1;
  for (const r of roots) {
    const span = structure.descCount[r];
    if (span > bestSpan) { bestSpan = span; start = r; }
  }
  const chain = [start];
  let cur = start;
  for (let guard = 0; guard < 24; guard++) {
    let next = -1;
    let best = -Infinity;
    for (const child of structure.children[cur]) {
      const score = structure.subMaxY[child] * 4 - Math.abs(structure.nx[child]) * 2
        - structure.depth[child] * 0.001;
      if (score > best) { best = score; next = child; }
    }
    if (next < 0) break;
    // 只在「继续向更高处」时走；横向分支（手臂）的对应得分会低很多
    if (structure.subMaxY[next] < structure.ny[cur] - 0.02) break;
    chain.push(next);
    cur = next;
    if (structure.ny[cur] > 0.97) break;
  }
  return chain;
}

// ─────────────────────────── 结构回退规则 ───────────────────────────

/**
 * 找「眼睛对」：左右镜像、贴近中轴、位于头部高度、父骨明显偏中轴。
 * @returns {{left:number,right:number,parent:number,confidence:number,rule:string}|null}
 */
function inferEyePair(structure) {
  if (structure.inferred.eyePair !== undefined) return structure.inferred.eyePair;
  let best = null;
  for (const pair of structure.pairs) {
    // Q 版模型头很大：眼睛可以到 12% 高、58% 高的位置，所以阈值放宽。
    if (pair.nx < 0.006 || pair.nx > 0.13) continue;
    if (pair.ny < 0.5) continue;
    const pl = structure.parent[pair.L];
    const pr = structure.parent[pair.R];
    if (pl !== pr || pl < 0) continue;
    if (Math.abs(structure.nx[pl]) > 0.06) continue;
    // 打分（多个弱信号合成，避免被「孩子很多的骨盆/裙骨」骗走）：
    //   高位 + 靠近中轴 + 面朝前(z 负) + 父骨深(靠近脸) + 父骨孩子多 + 本对骨少分支
    const score = (pair.ny - 0.5) * 2
      - pair.nx * 2
      - Math.min(4, pair.childCount) * 0.1
      + Math.min(12, structure.depth[pl]) * 0.08
      + Math.min(10, structure.childCount[pl]) * 0.03
      + (pair.nz < -0.008 ? 0.45 : 0);
    if (!best || score > best.score) {
      best = { left: pair.L, right: pair.R, parent: pl, score };
    }
  }
  if (!best) { structure.inferred.eyePair = null; return null; }
  const confidence = clamp01(0.55 + best.score * 0.2);
  const out = {
    left: best.left, right: best.right, parent: best.parent,
    confidence: Math.min(0.8, confidence), rule: 'mirror-face-pair',
  };
  structure.inferred.eyePair = out;
  return out;
}

/** 找頭：眼睛对的父骨；没有眼睛对时取中轴链最高处有孩子的骨 */
function inferHead(structure) {
  if (structure.inferred.head !== undefined) return structure.inferred.head;
  const eyePair = inferEyePair(structure);
  if (eyePair && eyePair.parent >= 0) {
    const out = { index: eyePair.parent, confidence: 0.72, rule: 'eye-pair-parent' };
    structure.inferred.head = out;
    return out;
  }
  // 中轴链：取最高、有孩子、且子树含大量对称对的骨
  const spine = spineToTop(structure);
  let best = -1;
  let bestScore = -Infinity;
  for (const index of spine) {
    if (structure.ny[index] < 0.7) continue;
    if (structure.childCount[index] < 1) continue;
    let pairChildren = 0;
    for (const child of structure.children[index]) if (structure.pairOf[child] >= 0) pairChildren++;
    const score = structure.ny[index] * 2 + pairChildren * 0.1 + structure.childCount[index] * 0.02;
    if (score > bestScore) { bestScore = score; best = index; }
  }
  if (best < 0) {
    // 最后兜底：全模型最高、有孩子的中轴骨
    let fallback = -1;
    for (let i = 0; i < structure.count; i++) {
      if (!isNearAxis(structure, i, 0.08)) continue;
      if (structure.childCount[i] < 1) continue;
      if (fallback < 0 || structure.ny[i] > structure.ny[fallback]) fallback = i;
    }
    best = fallback;
  }
  if (best < 0) { structure.inferred.head = null; return null; }
  const out = { index: best, confidence: 0.5, rule: 'spine-top-with-children' };
  structure.inferred.head = out;
  return out;
}

/** 找センター：中轴、腰高、子树同时盖住上半身与腿（跨过上下两段）的最小深度骨 */
function inferCenter(structure) {
  if (structure.inferred.center !== undefined) return structure.inferred.center;
  let best = -1;
  let bestScore = -Infinity;
  for (let i = 0; i < structure.count; i++) {
    if (Math.abs(structure.nx[i]) > 0.03) continue;
    if (Math.abs(structure.nz[i]) > 0.12) continue;
    const y = structure.ny[i];
    if (y < 0.08 || y > 0.7) continue;
    // 子树必须向上（胸/头）和向下（腿/脚）都伸出去
    if (structure.subMaxY[i] < y + 0.15) continue;
    if (structure.subMinY[i] > y - 0.1) continue;
    const span = structure.subMaxY[i] - structure.subMinY[i];
    const score = (1 - structure.depth[i] * 0.08) + span * 0.5
      - Math.abs(y - 0.42) * 0.4;
    if (score > bestScore) { bestScore = score; best = i; }
  }
  if (best < 0) {
    // 兜底：只有上半身链、腿不在子树里的简化模型（或腿挂在别的根下）。
    // 取「中轴、腰高、子孙最多」的最小深度骨，置信度降到 low。
    let fallbackScore = -Infinity;
    for (let i = 0; i < structure.count; i++) {
      if (Math.abs(structure.nx[i]) > 0.04) continue;
      if (structure.descCount[i] < 2) continue;
      const y = structure.ny[i];
      if (y < 0.1 || y > 0.72) continue;
      const score = Math.min(1, structure.descCount[i] / 8) * 0.6
        - structure.depth[i] * 0.05
        - Math.abs(y - 0.45) * 0.4;
      if (score > fallbackScore) { fallbackScore = score; best = i; }
    }
    if (best >= 0) {
      const out = { index: best, confidence: 0.42, rule: 'axis-subtree-root' };
      structure.inferred.center = out;
      return out;
    }
  }
  if (best < 0) { structure.inferred.center = null; return null; }
  const out = { index: best, confidence: clamp01(0.5 + bestScore * 0.12), rule: 'axis-branch-root' };
  structure.inferred.center = out;
  return out;
}

/** 中轴链（センター → … → 頭）：从 head 沿父链回 center */
function torsoPath(structure, centerIndex, headIndex) {
  if (centerIndex < 0 || headIndex < 0) return [];
  const path = ancestorPath(structure, headIndex, centerIndex);
  path.push(centerIndex);
  path.reverse();
  return path;
}

/** 找首：頭的父骨（中轴、位于胸与頭之间） */
function inferNeck(structure) {
  if (structure.inferred.neck !== undefined) return structure.inferred.neck;
  const head = inferHead(structure);
  if (!head) { structure.inferred.neck = null; return null; }
  const parent = structure.parent[head.index];
  if (parent >= 0 && isNearAxis(structure, parent, 0.06)
      && structure.ny[parent] > structure.ny[head.index] - 0.2) {
    const out = { index: parent, confidence: 0.68, rule: 'head-parent' };
    structure.inferred.neck = out;
    return out;
  }
  const center = inferCenter(structure);
  const path = torsoPath(structure, center ? center.index : -1, head.index);
  const candidates = path.filter((i) => i !== head.index
    && structure.ny[i] > (center ? structure.ny[center.index] + 0.15 : 0.5));
  if (!candidates.length) { structure.inferred.neck = null; return null; }
  candidates.sort((a, b) => structure.ny[b] - structure.ny[a]);
  const out = { index: candidates[0], confidence: 0.5, rule: 'path-below-head' };
  structure.inferred.neck = out;
  return out;
}

/** 沿 center→head 找最接近目标比例的骨（用于上半身/上半身2/3） */
function pickByRatio(structure, centerIndex, headIndex, target, exclude = []) {
  if (centerIndex < 0 || headIndex < 0) return null;
  const path = torsoPath(structure, centerIndex, headIndex);
  if (path.length < 3) return null;
  const y0 = structure.ny[centerIndex];
  const y1 = structure.ny[headIndex];
  if (!(y1 > y0 + 0.05)) return null;
  let best = -1;
  let bestErr = Infinity;
  for (const index of path) {
    if (index === centerIndex || index === headIndex) continue;
    if (exclude.includes(index)) continue;
    const ratio = (structure.ny[index] - y0) / (y1 - y0);
    const err = Math.abs(ratio - target);
    if (err < bestErr) { bestErr = err; best = index; }
  }
  if (best < 0) return null;
  return { index: best, err: bestErr };
}

function inferUpperBody(structure) {
  if (structure.inferred.upperBody !== undefined) return structure.inferred.upperBody;
  const center = inferCenter(structure);
  const head = inferHead(structure);
  const picked = pickByRatio(structure, center ? center.index : -1, head ? head.index : -1, 0.42);
  if (!picked) { structure.inferred.upperBody = null; return null; }
  const out = { index: picked.index, confidence: picked.err < 0.12 ? 0.65 : 0.5, rule: 'torso-ratio-0.42' };
  structure.inferred.upperBody = out;
  return out;
}

function inferUpperBody2(structure) {
  if (structure.inferred.upperBody2 !== undefined) return structure.inferred.upperBody2;
  const center = inferCenter(structure);
  const head = inferHead(structure);
  const upper = inferUpperBody(structure);
  if (!center || !head || !upper) { structure.inferred.upperBody2 = null; return null; }
  const picked = pickByRatio(structure, upper.index, head.index, 0.45, [upper.index]);
  if (!picked) { structure.inferred.upperBody2 = null; return null; }
  const out = { index: picked.index, confidence: 0.55, rule: 'torso-ratio-chest' };
  structure.inferred.upperBody2 = out;
  return out;
}

function inferUpperBody3(structure) {
  if (structure.inferred.upperBody3 !== undefined) return structure.inferred.upperBody3;
  const upper = inferUpperBody(structure);
  const upper2 = inferUpperBody2(structure);
  if (!upper || !upper2) { structure.inferred.upperBody3 = null; return null; }
  const parentOfUpper2 = structure.parent[upper2.index];
  if (parentOfUpper2 === upper.index) { structure.inferred.upperBody3 = null; return null; }
  // 上半身3 一般在 上半身 与 上半身2 之间
  let cur = structure.parent[upper2.index];
  let guard = 0;
  while (cur >= 0 && cur !== upper.index && guard++ < 8) {
    if (structure.childCount[cur] >= 1) {
      const out = { index: cur, confidence: 0.5, rule: 'between-upperbody' };
      structure.inferred.upperBody3 = out;
      return out;
    }
    cur = structure.parent[cur];
  }
  structure.inferred.upperBody3 = null;
  return null;
}

/**
 * 找一条手臂：用「上层 + 子树能伸到很外侧」的镜像对定位腕，再沿父链回退到ひじ/腕。
 * 三种语义一起推断（腕/ひじ/手首），返回 `{arm, elbow, wrist, ...}`。
 */
function inferArmChain(structure, side) {
  const key = side === 'L' ? 'armChainL' : 'armChainR';
  if (structure.inferred[key] !== undefined) return structure.inferred[key];
  const center = inferCenter(structure);
  const head = inferHead(structure);
  const y0 = center ? structure.ny[center.index] : 0.42;
  const y1 = head ? structure.ny[head.index] : 0.85;
  const span = Math.max(0.1, y1 - y0);
  const ratioOf = (index) => (structure.ny[index] - y0) / span;

  // 1) 先找「腕」：上层、|x| 小、子树外侧伸展大（左右对称对，按 side 取对应那一半）
  let armPair = null;
  let armScore = Infinity;
  for (const pair of structure.pairs) {
    if (pair.nx < 0.025 || pair.nx > 0.12) continue;
    const ratio = ratioOf(pair.L);
    if (ratio < 0.55 || ratio > 1.05) continue;
    if (structure.subMaxAbsX[pair.L] < 0.15) continue; // 整条手臂必须伸出去
    if (pair.childCount < 1) continue;
    const score = Math.abs(pair.nx - 0.065) * 2 + Math.abs(ratio - 0.82);
    if (score < armScore) { armScore = score; armPair = pair; }
  }
  if (!armPair) {
    // 兜底：取上层最外侧、子树最长的骨
    for (const pair of structure.pairs) {
      const ratio = ratioOf(pair.L);
      if (ratio < 0.5 || ratio > 1.1) continue;
      if (structure.subMaxAbsX[pair.L] < 0.12) continue;
      const score = Math.abs(ratio - 0.8) + Math.abs(pair.nx - 0.06);
      if (score < armScore) { armScore = score; armPair = pair; }
    }
  }
  if (!armPair) { structure.inferred[key] = null; return null; }
  const arm = side === 'L' ? armPair.L : armPair.R;

  // 2) 从腕沿子树找 ひじ / 手首：按 |x| 递增 + 比例下降
  const chain = [];
  {
    let cur = arm;
    const guard = [];
    while (cur >= 0 && guard.length < 12) {
      guard.push(cur);
      let next = -1;
      let best = -Infinity;
      for (const child of structure.children[cur]) {
        const gap = Math.hypot(
          structure.px[child] - structure.px[cur],
          structure.py[child] - structure.py[cur],
          structure.pz[child] - structure.pz[cur],
        ) / structure.heightBone;
        if (gap < 0.02) continue; // 同点辅助骨（腕捩/肩C 这类）不参与主链
        const score = structure.subMaxAbsX[child] * 2 + (structure.ny[arm] - structure.ny[child]);
        if (score > best) { best = score; next = child; }
      }
      if (next < 0) break;
      // 只在继续向外/向下延伸时前进
      if (structure.subMaxAbsX[next] < structure.subMaxAbsX[cur] * 0.9) break;
      cur = next;
    }
    chain.push(...guard);
  }
  let elbow = -1;
  let wrist = -1;
  let elbowErr = Infinity;
  let wristErr = Infinity;
  for (const index of chain) {
    if (index === arm) continue;
    const nx = Math.abs(structure.nx[index]);
    const ratio = ratioOf(index);
    const eErr = Math.abs(nx - 0.16) * 2 + Math.abs(ratio - 0.68);
    if (eErr < elbowErr) { elbowErr = eErr; elbow = index; }
    const wErr = Math.abs(nx - 0.24) * 2 + Math.abs(ratio - 0.5);
    if (wErr < wristErr) { wristErr = wErr; wrist = index; }
  }
  // 手首必须在 ひじ 之后
  if (elbow >= 0 && wrist >= 0) {
    const orderInChain = (i) => chain.indexOf(i);
    if (orderInChain(wrist) < orderInChain(elbow)) wrist = -1;
  }
  const out = {
    arm,
    elbow: elbow >= 0 ? elbow : -1,
    wrist: wrist >= 0 ? wrist : -1,
    confidence: clamp01(0.62 - armScore * 0.1),
    rule: 'mirror-arm-chain',
  };
  structure.inferred[key] = out;
  return out;
}

/** 找一条腿：中下层、|x| 小、子树伸到脚底的镜像对；再沿子链取ひざ/足首/つま先 */
function inferLegChain(structure, side) {
  const key = side === 'L' ? 'legChainL' : 'legChainR';
  if (structure.inferred[key] !== undefined) return structure.inferred[key];
  const center = inferCenter(structure);
  const y0 = center ? structure.ny[center.index] : 0.42;
  // 腿根（足）的位置相对中轴很稳定：大约在 センター 上方 10% 高（Q 版/正常比例都成立）。
  // 关键是用「深度小 + 靠近目标」压过 ひざ（ひざ 更深、位置更低）。
  const legTarget = clamp01(y0 + 0.1);

  let legPair = null;
  let legScore = Infinity;
  for (const pair of structure.pairs) {
    if (pair.nx < 0.012 || pair.nx > 0.14) continue;
    if (pair.ny < 0.25 || pair.ny > 0.78) continue;
    if (structure.subMinY[pair.L] > 0.2) continue; // 必须伸到脚
    if (pair.childCount < 1) continue;
    const depthPenalty = Math.min(6, structure.depth[pair.L]) * 0.015;
    const score = Math.abs(pair.nx - 0.045) * 1.5
      + Math.abs(pair.ny - legTarget) * 0.6
      + depthPenalty;
    if (score < legScore) { legScore = score; legPair = pair; }
  }
  if (!legPair) {
    for (const pair of structure.pairs) {
      if (structure.subMinY[pair.L] > 0.2) continue;
      if (pair.nx < 0.01 || pair.nx > 0.2) continue;
      const score = Math.abs(pair.nx - 0.05) + Math.abs(pair.ny - legTarget) * 0.6;
      if (score < legScore) { legScore = score; legPair = pair; }
    }
  }
  if (!legPair) { structure.inferred[key] = null; return null; }
  const leg = side === 'L' ? legPair.L : legPair.R;

  // 向下的主链：每次取子树最低、偏离中轴最小的孩子；跳过同点辅助骨（足D/腰キャンセル）
  // 但允许「穿过」同点骨（腰キャンセル → 足），否则腿链会在第一层就断掉。
  const chain = [leg];
  let cur = leg;
  for (let guard = 0; guard < 10; guard++) {
    let next = -1;
    let best = -Infinity;
    let passThrough = -1;
    let passDepth = -1;
    for (const child of structure.children[cur]) {
      const gap = Math.hypot(
        structure.px[child] - structure.px[cur],
        structure.py[child] - structure.py[cur],
        structure.pz[child] - structure.pz[cur],
      ) / structure.heightBone;
      if (gap < 0.02) {
        if (structure.descCount[child] > passDepth) {
          passDepth = structure.descCount[child];
          passThrough = child;
        }
        continue;
      }
      // 主链要求明显向下（≥3% 高），排除贴身辅助骨
      if (structure.ny[child] > structure.ny[cur] - 0.03) continue;
      const score = -structure.subMinY[child] * 2 - Math.abs(structure.nx[child]) * 0.5;
      if (score > best) { best = score; next = child; }
    }
    if (next < 0) {
      if (passThrough < 0) break;
      cur = passThrough; // 穿过同点骨，不写进语义链
      continue;
    }
    if (structure.subMinY[next] > structure.ny[cur] - 0.02) break;
    chain.push(next);
    cur = next;
  }
  const knee = chain.length > 1 ? chain[1] : -1;
  const ankle = chain.length > 2 ? chain[2] : -1;
  const toe = chain.length > 3 ? chain[3] : -1;
  const out = {
    leg,
    knee,
    ankle,
    toe,
    confidence: clamp01(0.66 - legScore * 0.1),
    rule: 'mirror-leg-chain',
  };
  structure.inferred[key] = out;
  return out;
}

/** 下半身：两条腿链的共同祖先里、最靠近 腰 的那个（即腿链的分叉点） */
function inferLowerBody(structure) {
  if (structure.inferred.lowerBody !== undefined) return structure.inferred.lowerBody;
  const left = inferLegChain(structure, 'L');
  const right = inferLegChain(structure, 'R');
  if (!left || !right) { structure.inferred.lowerBody = null; return null; }
  const ancestors = new Set();
  let cur = left.leg;
  let guard = 0;
  while (cur >= 0 && guard++ < 32) { ancestors.add(cur); cur = structure.parent[cur]; }
  cur = right.leg;
  guard = 0;
  let common = -1;
  while (cur >= 0 && guard++ < 32) {
    if (ancestors.has(cur)) { common = cur; break; }
    cur = structure.parent[cur];
  }
  if (common < 0) { structure.inferred.lowerBody = null; return null; }
  // 共同祖先就是 下半身（腿链分叉点）；腰キャンセル 这类辅助骨在两条腿之间各一根，
  // 不会成为共同祖先，所以这里不需要再往下找。
  const out = { index: common, confidence: 0.58, rule: 'leg-branch-parent' };
  structure.inferred.lowerBody = out;
  return out;
}

/** 嘴巴/下巴：頭的子骨、贴近中轴、位置低于眼睛 */
function inferMouthJaw(structure, which) {
  const key = which === 'jaw' ? 'jaw' : 'mouth';
  if (structure.inferred[key] !== undefined) return structure.inferred[key];
  const head = inferHead(structure);
  if (!head) { structure.inferred[key] = null; return null; }
  const candidates = [];
  for (const child of structure.children[head.index]) {
    if (Math.abs(structure.nx[child]) > 0.035) continue;
    if (structure.ny[child] > structure.ny[head.index]) continue;
    candidates.push(child);
  }
  if (!candidates.length) { structure.inferred[key] = null; return null; }
  candidates.sort((a, b) => structure.ny[a] - structure.ny[b]);
  // 下巴取最低的；嘴巴取比 下巴高一点、但仍在頭下方的
  const index = which === 'jaw' ? candidates[0] : candidates[candidates.length - 1];
  const out = { index, confidence: 0.4, rule: 'head-child-low' };
  structure.inferred[key] = out;
  return out;
}

/** 両目：如果没有单独左右目，找頭下面近似中轴的「眼骨」；否则用眼睛对的中点骨 */
function inferBothEyes(structure) {
  if (structure.inferred.bothEyes !== undefined) return structure.inferred.bothEyes;
  const head = inferHead(structure);
  if (!head) { structure.inferred.bothEyes = null; return null; }
  let best = -1;
  let bestScore = -Infinity;
  for (const child of structure.children[head.index]) {
    if (Math.abs(structure.nx[child]) > 0.03) continue;
    if (structure.ny[child] < 0.75) continue;
    const score = structure.childCount[child] * 0.2 + structure.ny[child];
    if (score > bestScore) { bestScore = score; best = child; }
  }
  const out = best >= 0 ? { index: best, confidence: 0.5, rule: 'head-central-face' } : null;
  structure.inferred.bothEyes = out;
  return out;
}

/** 眼睛（单侧）：优先眼睛对，其次 両目 的左右不可能（单骨），返回空 */
function inferSingleEye(structure, side) {
  const pair = inferEyePair(structure);
  if (!pair) return null;
  return {
    index: side === 'L' ? pair.left : pair.right,
    confidence: Math.max(0.4, pair.confidence - 0.05),
    rule: 'mirror-face-pair',
  };
}

/**
 * 结构回退总入口：给定语义 id，按规则推断骨索引。
 * 没有对应规则 / 推不出来 → null。
 *
 * @param {object} structure buildStructure() 结果
 * @param {string} id 语义 id（可带 `.L`/`.R`）
 * @returns {{index:number, confidence:number, rule:string}|null}
 */
export function inferBoneByStructure(structure, id) {
  if (!structure || structure.count <= 0) return null;
  const parsed = parseSemanticId(id);
  if (!parsed) return null;
  const baseId = parsed.baseId;
  const side = parsed.side;

  const sameSideIndex = (index) => {
    if (!Number.isInteger(index) || index < 0) return -1;
    if (side === 'center') return index;
    const x = structure.nx[index];
    if (side === 'L' && x > 0.002) return index;
    if (side === 'R' && x < -0.002) return index;
    return -1;
  };
  const finish = (candidate) => {
    if (!candidate) return null;
    const index = sameSideIndex(candidate.index);
    if (index < 0) return null;
    return { index, confidence: candidate.confidence, rule: candidate.rule };
  };

  switch (baseId) {
    case 'center': return side === 'center' ? inferCenter(structure) : null;
    case 'upperBody': return side === 'center' ? inferUpperBody(structure) : null;
    case 'upperBody2': return side === 'center' ? inferUpperBody2(structure) : null;
    case 'upperBody3': return side === 'center' ? inferUpperBody3(structure) : null;
    case 'neck': return side === 'center' ? inferNeck(structure) : null;
    case 'head': return side === 'center' ? inferHead(structure) : null;
    case 'eye': return finish(inferSingleEye(structure, side));
    case 'bothEyes': return side === 'center' ? inferBothEyes(structure) : null;
    case 'mouth': return side === 'center' ? inferMouthJaw(structure, 'mouth') : null;
    case 'jaw': return side === 'center' ? inferMouthJaw(structure, 'jaw') : null;
    case 'arm': {
      const chain = inferArmChain(structure, side);
      return chain ? { index: chain.arm, confidence: chain.confidence, rule: chain.rule } : null;
    }
    case 'elbow': {
      const chain = inferArmChain(structure, side);
      return chain && chain.elbow >= 0 ? { index: chain.elbow, confidence: chain.confidence * 0.9, rule: chain.rule } : null;
    }
    case 'wrist': {
      const chain = inferArmChain(structure, side);
      return chain && chain.wrist >= 0 ? { index: chain.wrist, confidence: chain.confidence * 0.85, rule: chain.rule } : null;
    }
    case 'leg': {
      const chain = inferLegChain(structure, side);
      return chain ? { index: chain.leg, confidence: chain.confidence, rule: chain.rule } : null;
    }
    case 'knee': {
      const chain = inferLegChain(structure, side);
      return chain && chain.knee >= 0 ? { index: chain.knee, confidence: chain.confidence * 0.9, rule: chain.rule } : null;
    }
    case 'ankle': {
      const chain = inferLegChain(structure, side);
      return chain && chain.ankle >= 0 ? { index: chain.ankle, confidence: chain.confidence * 0.85, rule: chain.rule } : null;
    }
    case 'toe': {
      const chain = inferLegChain(structure, side);
      return chain && chain.toe >= 0 ? { index: chain.toe, confidence: chain.confidence * 0.8, rule: chain.rule } : null;
    }
    case 'lowerBody': {
      if (side !== 'center') return null;
      const lb = inferLowerBody(structure);
      return lb ? { index: lb.index, confidence: lb.confidence, rule: lb.rule } : null;
    }
    default:
      return null;
  }
}

// ─────────────────────────────── 名字索引 / 匹配 ───────────────────────────────

/** 建模型骨骼名索引（本地名 + 通用名，精确 + 归一化） */
function buildBoneNameIndex(structure) {
  const exact = new Map();
  const norm = new Map();
  const exactEn = new Map();
  const normEn = new Map();
  const push = (map, key, index) => {
    if (!key) return;
    let list = map.get(key);
    if (!list) { list = []; map.set(key, list); }
    list.push(index);
  };
  for (let i = 0; i < structure.count; i++) {
    const bone = structure.bones[i] || {};
    if (typeof bone.name === 'string' && bone.name) {
      push(exact, bone.name, i);
      push(norm, normalizeText(bone.name), i);
    }
    if (typeof bone.nameEn === 'string' && bone.nameEn) {
      push(exactEn, bone.nameEn, i);
      push(normEn, normalizeText(bone.nameEn), i);
    }
  }
  return { exact, norm, exactEn, normEn };
}

/** 名字查索引：精确 → 归一化；返回索引数组 */
function lookupIndex(index, form, useEn) {
  const found = new Set();
  const add = (map, key) => {
    const list = map.get(key);
    if (list) for (const i of list) found.add(i);
  };
  if (useEn) {
    add(index.exactEn, form.raw);
    add(index.exactEn, form.raw.toLowerCase());
    add(index.normEn, form.norm);
  } else {
    add(index.exact, form.raw);
    add(index.norm, form.norm);
  }
  return found;
}

/** 名字命中打分：raw 精确 > 归一化 > 别名 > 通用名 */
function scoreHit(structure, forms, formList, indexHit, side) {
  const formOrder = new Map(formList.map((f, i) => [f.norm, i]));
  const form = formList.find((f) => formOrder.has(f.norm)) || formList[0];
  let best = null;
  for (const index of indexHit) {
    const bone = structure.bones[index] || {};
    const split = splitBoneSide(bone.name || '');
    if (side !== 'center' && split.side && split.side !== side) continue;
    if (side !== 'center' && !split.side) {
      // 无侧别名字：用几何位置补侧别（+X = 左）
      if (side === 'L' && structure.nx[index] < -0.004) continue;
      if (side === 'R' && structure.nx[index] > 0.004) continue;
    }
    let score = 0;
    let via = form.via;
    if (bonesNameEquals(bone.name, form.raw) || bonesNameEquals(bone.nameEn, form.raw)) {
      score = via === 'canonical' ? 1.0 : 0.95;
      via = via === 'canonical' ? 'canonical' : via;
    } else if (normalizeText(bone.name) === form.norm) {
      score = via === 'canonical' ? 0.97 : 0.93;
    } else if (normalizeText(bone.nameEn) === form.norm) {
      score = 0.86;
      via = 'enfield';
    } else {
      score = 0.8;
    }
    // 派生骨（先/2/D…）在「同名基础语义」竞争时略降权，避免抢标准骨
    if (isDerivedName(bone.name)) score -= 0.04;
    if (!best || score > best.score) best = { index, score, via };
  }
  return best;
}

function bonesNameEquals(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a === b;
}

/** 编辑距离（Unicode 码点；名字都很短，O(n²) 足够） */
function levenshtein(a, b) {
  if (a === b) return 0;
  const s = Array.from(a);
  const t = Array.from(b);
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  let prev = new Array(t.length + 1);
  let cur = new Array(t.length + 1);
  for (let j = 0; j <= t.length; j++) prev[j] = j;
  for (let i = 1; i <= s.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    const swap = prev;
    prev = cur;
    cur = swap;
  }
  return prev[t.length];
}

/**
 * 模糊匹配：只在名字解析不到时兜底，阈值保守。
 *  - 包含关系：核心名长度比 ≤ 1.5（`上半身` 命中 `上半身用`，但 `頭` 不会命中 `頭先`）
 *  - 编辑距离：长度 ≥4 时允许 1 个字符差，≥7 允许 2
 *  - 派生后缀（先/2/D/P/捩/IK/親）直接拒绝，除非别名本身也带
 */
function fuzzyMatch(structure, entry, side, index, claimed) {
  let best = null;
  const aliases = [];
  for (const a of [entry.jp, ...entry.variants, ...entry.en, ...entry.cn, ...entry.romaji]) {
    const core = normalizeText(a);
    if (core.length >= 2) aliases.push(core);
  }
  if (!aliases.length) return null;
  for (let i = 0; i < structure.count; i++) {
    if (claimed.has(i)) continue;
    const bone = structure.bones[i] || {};
    const split = splitBoneSide(bone.name || '');
    const enCore = normalizeText(bone.nameEn || '');
    if (side !== 'center') {
      if (split.side && split.side !== side) continue;
      if (!split.side) {
        if (side === 'L' && structure.nx[i] < -0.004) continue;
        if (side === 'R' && structure.nx[i] > 0.004) continue;
      }
    }
    if (isDerivedName(bone.name) || isDerivedName(bone.nameEn)) continue;
    const candidates = [split.core, enCore].filter(Boolean);
    for (const core of candidates) {
      if (!core || core.length < 2) continue;
      for (const rawAlias of aliases) {
        const alias = normalizeText(rawAlias);
        if (!alias || isDerivedName(rawAlias)) continue;
        let score = 0;
        if (core === alias) score = 0.99;
        else if (core.length >= alias.length && core.includes(alias)
          && core.length / alias.length <= 1.5) score = 0.72;
        else if (alias.length > core.length && alias.includes(core)
          && alias.length / core.length <= 1.3 && core.length >= 3) score = 0.65;
        else {
          const dist = levenshtein(core, alias);
          const maxLen = Math.max(core.length, alias.length);
          const allowed = maxLen >= 7 ? 2 : maxLen >= 4 ? 1 : 0;
          if (dist <= allowed && dist > 0) score = 0.6 + (allowed - dist) * 0.05;
        }
        if (score > (best ? best.score : 0)) {
          best = { index: i, score: Math.min(0.78, score), via: core === split.core ? 'fuzzy' : 'fuzzy-en' };
        }
      }
    }
  }
  return best;
}

// ─────────────────────────────── 解析主流程 ───────────────────────────────

const MODEL_CACHE = new WeakMap();
const STANDARD_INFO_CACHE = new WeakMap();

/**
 * 解析整个模型 → 语义映射表。
 *
 * @param {object} model parsePmx() 文档
 * @param {{ structural?: boolean, fuzzy?: boolean }} [options]
 *   - `structural`：名字解析不到时是否启用结构回退（默认 true）
 *   - `fuzzy`：是否启用模糊匹配（默认 true）
 * @returns {{
 *   version: string,
 *   map: Record<string, {id:string, baseId:string, side:string, index:number, name:string,
 *     nameEn:string, confidence:number, tier:string, via:string, rule?:string}>,
 *   unresolved: string[],
 *   constraints: string[],
 *   structure: object,
 *   stats: {targets:number, resolved:number, unresolved:number, byVia:object,
 *     keyHits:number, keyTotal:number, keyRate:number, keyMissing:string[]},
 * }}
 */
export function resolveAll(model, options = {}) {
  const useStructural = options.structural !== false;
  const useFuzzy = options.fuzzy !== false;
  const cacheKey = `${useStructural ? 1 : 0}${useFuzzy ? 1 : 0}`;
  const cached = MODEL_CACHE.get(model);
  if (cached && cached[cacheKey]) return cached[cacheKey];

  const structure = buildStructure(model);
  const index = buildBoneNameIndex(structure);
  const map = Object.create(null);
  const unresolved = [];
  const claimed = new Set();
  const byVia = Object.create(null);

  const record = (id, baseId, side, indexEntry, entryMeta) => {
    if (!indexEntry || indexEntry.index < 0 || indexEntry.index >= structure.count) return false;
    const bone = structure.bones[indexEntry.index] || {};
    const confidence = clamp01(indexEntry.score ?? indexEntry.confidence ?? 0);
    map[id] = {
      id,
      baseId,
      side,
      index: indexEntry.index,
      name: typeof bone.name === 'string' ? bone.name : '',
      nameEn: typeof bone.nameEn === 'string' ? bone.nameEn : '',
      confidence,
      tier: confidenceTier(confidence),
      via: indexEntry.via || 'structure',
      rule: indexEntry.rule || '',
    };
    claimed.add(indexEntry.index);
    byVia[map[id].via] = (byVia[map[id].via] || 0) + 1;
    return true;
  };

  // ── 第一轮：名字（精确/归一化/别名/通用名）──
  for (const id of ALL_SEMANTIC_IDS) {
    const spec = SEMANTIC_FORMS.get(id);
    if (!spec) continue;
    const { entry, side, forms } = spec;
    let best = null;
    for (const form of forms) {
      for (const hit of lookupIndex(index, form, false)) {
        const scored = scoreHit(structure, forms, [form], [hit], side);
        if (scored && (!best || scored.score > best.score)) best = scored;
      }
    }
    // 通用名（英文）单独一轮：优先级低于本地名
    if (!best || best.score < 0.9) {
      for (const form of forms) {
        for (const hit of lookupIndex(index, form, true)) {
          const bone = structure.bones[hit] || {};
          const split = splitBoneSide(bone.name || '');
          if (side !== 'center' && split.side && split.side !== side) continue;
          if (side !== 'center' && !split.side) {
            if (side === 'L' && structure.nx[hit] < -0.004) continue;
            if (side === 'R' && structure.nx[hit] > 0.004) continue;
          }
          // 通用名是整名匹配（「01 Pelvis」这种脏数据不会命中 head），不需要派生骨守卫
          const enScore = 0.86;
          if (!best || enScore > best.score) best = { index: hit, score: enScore, via: 'enfield' };
        }
      }
    }
    if (best && best.score >= 0.8) {
      record(id, entry.id, side, best);
    } else {
      unresolved.push(id);
    }
  }

  // ── 第二轮：模糊匹配（保守）──
  if (useFuzzy) {
    for (const id of unresolved.slice()) {
      const spec = SEMANTIC_FORMS.get(id);
      if (!spec) continue;
      const { entry, side } = spec;
      const fuzzy = fuzzyMatch(structure, entry, side, index, claimed);
      if (fuzzy) {
        record(id, entry.id, side, fuzzy);
        unresolved.splice(unresolved.indexOf(id), 1);
      }
    }
  }

  // ── 第三轮：无侧别名字 + 几何补侧别 ──
  // 有些模型只有一根「腕」「手首」「足」（没写左右）。名字是单侧的语义，但几何位置
  // 只有一边，于是用「+X = 左」这条 PMX 约定补出方向。实测 19 个夹具全部满足这条约定。
  for (const id of unresolved.slice()) {
    const spec = SEMANTIC_FORMS.get(id);
    if (!spec || spec.side === 'center') continue;
    const { entry, side } = spec;
    const cores = new Set();
    for (const raw of [entry.jp, ...entry.variants, ...entry.en, ...entry.cn, ...entry.romaji]) {
      const core = normalizeText(raw);
      if (core) cores.add(core);
    }
    let best = -1;
    for (let i = 0; i < structure.count; i++) {
      if (claimed.has(i)) continue;
      const bone = structure.bones[i] || {};
      const split = splitBoneSide(bone.name || '');
      if (split.side) continue; // 只处理「没写左右」的名字
      if (!cores.has(split.core)) continue;
      const x = structure.nx[i];
      if (side === 'L' && x <= 0.004) continue;
      if (side === 'R' && x >= -0.004) continue;
      if (best < 0 || i < best) best = i;
    }
    if (best >= 0) {
      record(id, entry.id, side, { index: best, score: 0.78, via: 'geometry-side' });
      unresolved.splice(unresolved.indexOf(id), 1);
    }
  }

  // ── 第四轮：结构回退 ──
  // 少于 8 根骨的模型（武器/道具/单骨挂件）没有可用的人体结构，直接跳过结构推断。
  if (useStructural && structure.count >= 8) {
    // 顺序：先在名字阶段全解析，再按依赖顺序回退
    const structuralOrder = [
      'center', 'eye.L', 'eye.R', 'bothEyes', 'head', 'neck',
      'upperBody', 'upperBody2', 'upperBody3', 'lowerBody',
      'arm.L', 'arm.R', 'elbow.L', 'elbow.R', 'wrist.L', 'wrist.R',
      'leg.L', 'leg.R', 'knee.L', 'knee.R', 'ankle.L', 'ankle.R',
      'toe.L', 'toe.R', 'mouth', 'jaw',
    ];
    for (const id of structuralOrder) {
      if (map[id]) continue;
      if (!unresolved.includes(id)) continue;
      const spec = SEMANTIC_FORMS.get(id);
      if (!spec || !spec.entry.structural) continue;
      // eye 允许没有 structural 标记也走（bothEyes 有标记）
      const inferred = inferBoneByStructure(structure, id);
      if (inferred) {
        record(id, spec.entry.id, spec.side, {
          index: inferred.index,
          confidence: inferred.confidence,
          via: 'structure',
          rule: inferred.rule,
        });
        unresolved.splice(unresolved.indexOf(id), 1);
      }
    }
  }

  // ── 覆盖率统计 ──
  let keyHits = 0;
  const keyMissing = [];
  for (const id of KEY_SEMANTICS) {
    if (map[id]) keyHits++;
    else keyMissing.push(id);
  }
  const targets = ALL_SEMANTIC_IDS.length;
  const resolved = targets - unresolved.length;
  const stats = {
    targets,
    resolved,
    unresolved: unresolved.length,
    rate: targets > 0 ? resolved / targets : 0,
    byVia,
    keyHits,
    keyTotal: KEY_SEMANTICS.length,
    keyRate: keyHits / KEY_SEMANTICS.length,
    keyMissing,
    bonesArranged: claimed.size,
  };

  const result = {
    version: MMD_STANDARD_VERSION,
    map,
    bones: map,
    unresolved,
    stats,
    structure,
  };
  if (!cached) MODEL_CACHE.set(model, Object.create(null));
  MODEL_CACHE.get(model)[cacheKey] = result;
  return result;
}

/**
 * 解析单条语义（带缓存）。`key` 可以是：
 *  - 语义 id：`'center'` / `'arm.L'` / `'頭'`（也接受日文标准名反查）
 *  - 数字索引：原样返回骨骼信息
 * @returns {object|null}
 */
export function resolveBoneInModel(model, key) {
  if (!model) return null;
  const all = resolveAll(model);
  if (Number.isInteger(key)) {
    if (key < 0 || key >= all.structure.count) return null;
    const bone = all.structure.bones[key] || {};
    return {
      id: null, baseId: null, side: 'center', index: key,
      name: bone.name || '', nameEn: bone.nameEn || '',
      confidence: 1, tier: 'high', via: 'index', rule: '',
    };
  }
  if (typeof key !== 'string' || !key) return null;
  if (all.map[key]) return all.map[key];
  // 用日文标准名/别名反查语义（例如 resolveBoneInModel(model, '頭')）
  const normalized = normalizeText(key);
  for (const id of ALL_SEMANTIC_IDS) {
    const spec = SEMANTIC_FORMS.get(id);
    if (!spec) continue;
    for (const form of spec.forms) {
      // 只返回**已解析**的语义；没解析到就继续，最后再按模型实际骨名兜底
      if (form.norm === normalized && all.map[id]) return all.map[id];
    }
  }
  // 模型里的实际骨名（本地名/通用名）
  const structure = all.structure;
  for (let i = 0; i < structure.count; i++) {
    const bone = structure.bones[i] || {};
    if (bone.name === key || bone.nameEn === key) {
      return {
        id: null, baseId: null, side: 'center', index: i,
        name: bone.name || '', nameEn: bone.nameEn || '',
        confidence: 1, tier: 'high', via: 'name', rule: '',
      };
    }
  }
  return null;
}

/**
 * 规范名别名：`resolveBone(model, key)`（与 `resolveBoneInModel` 等价）。
 * 任务契约里的 `resolveBone(model, semanticName)` 就是它。
 */
export const resolveBone = resolveBoneInModel;

// ─────────────────────────── 归一化 / 驱动参数 ───────────────────────────

/**
 * 唯一一套待机/表情默认振幅（**不按模型调**）。
 *
 * 位移量都是「模型高度的百分比」（0.006 = 0.6%）；角度是绝对值（角度与尺度无关）；
 * 时间常量是秒。`src/anim/idle-pose.js`（task-34）直接吃这些值。
 */
export const STANDARD_MOTION_DEFAULTS = Object.freeze({
  /** 呼吸：胸腔/上半身微起伏 + 头轻点 */
  breathing: Object.freeze({
    centerLiftPercent: 0.20,   // センター 上下 0.20% 高
    chestLiftPercent: 0.35,    // 上半身 上下 0.35% 高
    headBobPercent: 0.10,
    chestPitchDeg: 0.6,
    periodSec: 3.6,
  }),
  /** 重心左右摆 */
  sway: Object.freeze({
    centerShiftPercent: 0.35,  // センター 左右 0.35% 高
    centerRollDeg: 0.9,
    periodSec: 6.2,
  }),
  /** 头微动 / 歪头 */
  headMotion: Object.freeze({
    yawDeg: 4.0,
    pitchDeg: 2.5,
    rollDeg: 2.5,
    periodSec: 5.0,
  }),
  /** 眨眼 */
  blink: Object.freeze({
    periodMinSec: 2.5,
    periodMaxSec: 5.5,
    closeSec: 0.12,
    holdSec: 0.02,
    doubleBlinkChance: 0.12,
  }),
  /** 口型：mouthOpen 0..1 映射到元音 morph 的权重包络 */
  mouth: Object.freeze({
    openGain: 1.0,
    smoothing: 0.35,
  }),
});

/**
 * 模型尺度信息（归一化驱动的唯一入口）。
 *
 * @param {object} model parsePmx() 文档
 * @returns {{
 *   version:string, height:number, meshHeight:number, boneHeight:number,
 *   modelScale:number, unitsPerPercent:number, unitHeight:number,
 *   bounds:{min:number[],max:number[],size:number[],center:number[]},
 *   boneBounds:object, meshBounds:object,
 *   boneLengths: Float32Array, boneCount:number,
 *   defaults:object, keyBones:object, coverage:object,
 * }}
 */
export function getStandardInfo(model) {
  const cachedInfo = STANDARD_INFO_CACHE.get(model);
  if (cachedInfo) return cachedInfo;
  const all = resolveAll(model);
  const structure = all.structure;
  const height = structure.meshHeight;
  const boneLengths = new Float32Array(structure.count);
  for (let i = 0; i < structure.count; i++) {
    const p = structure.parent[i];
    if (p < 0) { boneLengths[i] = 0; continue; }
    boneLengths[i] = Math.hypot(
      structure.px[i] - structure.px[p],
      structure.py[i] - structure.py[p],
      structure.pz[i] - structure.pz[p],
    );
  }
  const mb = structure.meshBounds;
  const bb = structure.boneBounds;
  const keyBones = Object.create(null);
  for (const id of KEY_SEMANTICS) {
    const entry = all.map[id];
    keyBones[id] = entry ? {
      index: entry.index, name: entry.name, confidence: entry.confidence,
      tier: entry.tier, via: entry.via,
    } : null;
  }
  const info = {
    version: MMD_STANDARD_VERSION,
    height,
    meshHeight: structure.meshHeight,
    boneHeight: structure.heightBone,
    modelScale: height / MMD_REFERENCE_HEIGHT,
    unitsPerPercent: height / 100,
    unitHeight: MMD_REFERENCE_HEIGHT,
    bounds: {
      min: [mb.minX, mb.minY, mb.minZ],
      max: [mb.maxX, mb.maxY, mb.maxZ],
      size: [mb.maxX - mb.minX, mb.maxY - mb.minY, mb.maxZ - mb.minZ],
      center: [(mb.minX + mb.maxX) / 2, (mb.minY + mb.maxY) / 2, (mb.minZ + mb.maxZ) / 2],
    },
    boneBounds: bb,
    meshBounds: mb,
    boneLengths,
    boneCount: structure.count,
    defaults: STANDARD_MOTION_DEFAULTS,
    keyBones,
    coverage: {
      keyHits: all.stats.keyHits,
      keyTotal: all.stats.keyTotal,
      keyRate: all.stats.keyRate,
      keyMissing: all.stats.keyMissing.slice(),
      semanticsResolved: all.stats.resolved,
      semanticsTargets: all.stats.targets,
      semanticsRate: all.stats.rate,
      byVia: { ...all.stats.byVia },
    },
  };
  STANDARD_INFO_CACHE.set(model, info);
  return info;
}

/** 「高度百分比」→ MMD 单位（位移振幅统一走这个函数） */
export function percentOfHeight(info, percent) {
  const p = Number.isFinite(percent) ? percent : 0;
  const height = info && Number.isFinite(info.height) ? info.height : MMD_REFERENCE_HEIGHT;
  return (height * p) / 100;
}

/** 按语义 id 取骨长（归一化旋转中心用）；没有 → 0 */
export function boneLengthOf(info, id) {
  if (!info || !info.keyBones) return 0;
  const entry = info.keyBones[id];
  if (!entry || !info.boneLengths || !Number.isFinite(entry.index)) return 0;
  const value = info.boneLengths[entry.index];
  return Number.isFinite(value) ? value : 0;
}

/**
 * 生成「VMD 标准骨名 → 本模型骨索引」别名表（可**直接替换 vmd-player.js 的内置映射**）。
 *
 * vmd-player 的 `boneAlias` 语义就是 `VMD 骨名 → PMX 骨名 / 索引`；这里把所有标准日文骨名
 * （包括模型自己用英文/中文命名时）都映射到已解析的索引，于是同一份 VMD 能驱动任意模型。
 *
 * @param {object} model
 * @returns {Map<string, number>}
 */
export function buildVmdAliasMap(model) {
  const all = resolveAll(model);
  const out = new Map();
  for (const id of ALL_SEMANTIC_IDS) {
    const resolved = all.map[id];
    if (!resolved) continue;
    const spec = SEMANTIC_FORMS.get(id);
    if (!spec) continue;
    for (const form of spec.forms) {
      // 只导出「日文标准写法」（VMD 里就是这些名字），不导出英文/中文，避免误覆盖
      if (form.lang !== 'jp') continue;
      if (!out.has(form.raw)) out.set(form.raw, resolved.index);
      if (!out.has(form.norm)) out.set(form.norm, resolved.index);
    }
  }
  return out;
}

/**
 * 便捷查询：这个模型的「语义骨表」是否够用来做待机动作（关键骨至少命中 5/7）。
 * @param {object} model
 */
export function hasUsableStandardRig(model) {
  const all = resolveAll(model);
  return all.stats.keyHits >= 5;
}

