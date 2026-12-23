#!/usr/bin/env node
/**
 * 自研引擎 · MMD 通用适配层（mmd-standard.js + mmd-expression.js）无头测试。
 *
 * 跑法：
 *   cd engine
 *   node test/mmd-generic.mjs
 *   $env:ZIYAN_MMD_DIR='F:\不存在'; node test/mmd-generic.mjs   # 夹具缺失路径（第 5/6/7 段跳过）
 *
 * 覆盖：
 *   1) 字典自检 —— 条目数 ≥60、侧别展开、多语言别名、归一化/侧别拆分、置信度分档、别名无碰撞
 *   2) 合成 PMX（本文件内的 PmxWriter，程序化生成，不依赖第三方文件）：
 *      日文标准名 / 英文 / 简体中文 / 罗马字 / 全半角混写 / 只有通用名(nameEn) / 无侧别名字
 *   3) 结构回退 —— 把骨名全部打码后仍能认出 センター/上半身/首/頭/両腕；
 *      30 骨 Q 版比例与 600+ 骨大模型共用同一套阈值
 *   4) 模糊匹配的边界 —— `頭先` 不许冒充 `頭`、`手捩` 不许冒充 `手首`、坏数据不崩
 *   5) 表情语义 —— 顶点/组/材质 morph、组递归、自引用环、多语言、启发式、inverse 标记
 *   6) 真实夹具覆盖率台架 —— 扫 _fixtures/mmd/模型\人物 全部 PMX（只读）：
 *      逐模型统计语义/关键骨/表情命中，落盘 `<local-workdir>/_scratch/mmd-coverage.txt`；
 *      断言 关键骨命中率 ≥90%、blink 命中率 ≥70%、结构回退命中率 ≥90%
 *   7) 端到端 —— HK416 / Noelle / TDA Haku 三个真实模型：用**同一套**归一化参数
 *      驱动待机（呼吸 + 上半身俯仰）+ 眨眼，顶点有位移且无 NaN；复位后回到绑定姿势
 *   8) 接线 —— PmxAdapter.resolveBone/resolveExpressions/getStandardInfo；
 *      buildVmdAliasMap + VmdPlayer 用字典替换内置骨名映射
 *
 * 断言逐条打印；任何一条失败，进程 exit code = 1。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PmxAdapter, parsePmx } from '../src/adapters/pmx.js';
import { VmdPlayer } from '../src/anim/vmd-player.js';
import {
  MMD_STANDARD_VERSION,
  MMD_REFERENCE_HEIGHT,
  KEY_SEMANTICS,
  MMD_BONE_SEMANTICS,
  BONE_SEMANTIC_COUNT,
  BONE_TARGET_COUNT,
  ALL_SEMANTIC_IDS,
  STANDARD_MOTION_DEFAULTS,
  normalizeText,
  normalizeBoneName,
  splitBoneSide,
  parseSemanticId,
  semanticId,
  confidenceTier,
  describeDictionary,
  buildStructure,
  inferBoneByStructure,
  resolveAll,
  resolveBoneInModel,
  getStandardInfo,
  percentOfHeight,
  boneLengthOf,
  buildVmdAliasMap,
  hasUsableStandardRig,
} from '../src/anim/mmd-standard.js';
import {
  EXPRESSION_GROUPS,
  resolveExpressions,
  resolveExpression,
  getExpressionSummary,
  MMD_EMOTIONS,
  MMD_EMOTION_PRESETS,
  normalizeMmdEmotion,
  buildEmotionPlan,
} from '../src/anim/mmd-expression.js';

// ────────────────────────────── 断言小工具（与 test/pmx-skin.mjs 同口径）──────────────────────────────

const results = [];

function fmt(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return String(value);
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function check(label, pass, detail = '') {
  const ok = !!pass;
  results.push({ label, ok });
  console.log(`  ${ok ? '✔' : '✘'} ${label}${ok ? '' : `   ← ${detail}`}`);
  return ok;
}

function eq(label, actual, expected) {
  return check(label, Object.is(actual, expected), `期望 ${fmt(expected)}，实际 ${fmt(actual)}`);
}

function near(label, actual, expected, tolerance = 1e-6) {
  const ok = typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance;
  return check(label, ok, `期望 ${expected} ±${tolerance}，实际 ${fmt(actual)}`);
}

function within(label, actual, low, high) {
  const ok = typeof actual === 'number' && Number.isFinite(actual) && actual >= low && actual <= high;
  return check(label, ok, `期望 [${low}, ${high}]，实际 ${fmt(actual)}`);
}

function section(title) {
  console.log(`\n${title}`);
}

const ENGINE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ────────────────────────────── 合成 PMX 写入器 ──────────────────────────────

class PmxWriter {
  constructor() {
    this.buf = [];
  }

  put(value) {
    this.buf.push(value & 0xff);
    return this;
  }

  u8(v) {
    return this.put(v);
  }

  i8(v) {
    return this.put(v);
  }

  u16(v) {
    this.put(v & 0xff);
    return this.put((v >>> 8) & 0xff);
  }

  i16(v) {
    return this.u16(v & 0xffff);
  }

  u32(v) {
    this.put(v & 0xff);
    this.put((v >>> 8) & 0xff);
    this.put((v >>> 16) & 0xff);
    return this.put((v >>> 24) & 0xff);
  }

  i32(v) {
    return this.u32(v >>> 0);
  }

  f32(v) {
    const scratch = Buffer.alloc(4);
    scratch.writeFloatLE(v, 0);
    for (let i = 0; i < 4; i++) this.buf.push(scratch[i]);
    return this;
  }

  text(value) {
    const bytes = Buffer.from(String(value), 'utf8');
    this.i32(bytes.length);
    for (let i = 0; i < bytes.length; i++) this.buf.push(bytes[i]);
    return this;
  }

  index(value, width, signed) {
    if (width === 1) return signed ? this.i8(value) : this.u8(value);
    if (width === 2) return signed ? this.i16(value) : this.u16(value);
    return signed ? this.i32(value) : this.u32(value);
  }

  bytes() {
    return Uint8Array.from(this.buf);
  }
}

const PANEL = Object.freeze({ hidden: 0, eyebrow: 1, eye: 2, mouth: 3, other: 4 });
const MORPH_TYPE = Object.freeze({ group: 0, vertex: 1, material: 8 });

/**
 * 生成最小可解析的 PMX 2.0。
 * @param {{
 *   name?:string, bones:Array<{name:string,nameEn?:string,pos:number[],parent:number}>,
 *   vertices?:Array<{p:number[], bone?:number}>, faces?:number[],
 *   materials?:number, morphs?:Array<object>,
 * }} spec
 */
function buildSyntheticPmx(spec) {
  const w = new PmxWriter();
  const bones = spec.bones || [];
  const vertices = spec.vertices || [{ p: [0, 0, 0] }, { p: [0, 1, 0] }, { p: [1, 1, 0] }];
  const faces = spec.faces || [0, 1, 2];
  const materialCount = Math.max(1, spec.materials || 1);
  const morphs = spec.morphs || [];

  const vertexWidth = 2;
  const textureWidth = 1;
  const materialWidth = 1;
  const boneWidth = 2;
  const morphWidth = 1;
  const rigidWidth = 1;

  // header：magic / version / headerSize / globals（UTF-8 + 各索引宽度）
  for (const ch of 'PMX ') w.u8(ch.charCodeAt(0));
  w.f32(2.0);
  w.u8(8);
  w.u8(1); // UTF-8
  w.u8(0); // 附加 UV
  w.u8(vertexWidth);
  w.u8(textureWidth);
  w.u8(materialWidth);
  w.u8(boneWidth);
  w.u8(morphWidth);
  w.u8(rigidWidth);

  w.text(spec.name || 'SyntheticGeneric');
  w.text('SyntheticGenericEN');
  w.text('mmd-generic 合成夹具');
  w.text('mmd-generic fixture');

  // 顶点
  w.u32(vertices.length);
  for (const v of vertices) {
    const p = v.p || [0, 0, 0];
    w.f32(p[0]).f32(p[1]).f32(p[2]);
    w.f32(0).f32(1).f32(0);
    w.f32(0).f32(0);
    w.u8(0); // BDEF1
    w.index(v.bone ?? 0, boneWidth, true);
    w.f32(1);
  }
  // 面
  w.u32(faces.length);
  for (const index of faces) w.index(index, vertexWidth, false);
  // 贴图
  w.u32(0);
  // 材质
  w.u32(materialCount);
  for (let m = 0; m < materialCount; m++) {
    w.text(`Mat${m}`).text(`Mat${m}EN`);
    for (const value of [0.8, 0.7, 0.6, 1]) w.f32(value);
    for (const value of [0, 0, 0]) w.f32(value);
    w.f32(0);
    for (const value of [0, 0, 0]) w.f32(value);
    w.u8(0);
    for (const value of [0, 0, 0, 1]) w.f32(value);
    w.f32(1);
    w.index(-1, textureWidth, true);
    w.index(-1, textureWidth, true);
    w.u8(0);
    w.u8(1);
    w.u8(0);
    w.text('');
    w.i32(faces.length);
  }
  // 骨骼
  w.u32(bones.length);
  for (const bone of bones) {
    w.text(bone.name || '').text(bone.nameEn || '');
    const p = bone.pos || [0, 0, 0];
    w.f32(p[0]).f32(p[1]).f32(p[2]);
    w.index(Number.isInteger(bone.parent) ? bone.parent : -1, boneWidth, true);
    w.i32(0);
    w.u16(0x0002);
    w.f32(0).f32(1).f32(0);
  }
  // morph
  w.u32(morphs.length);
  for (const morph of morphs) {
    const type = Number.isInteger(morph.type) ? morph.type : MORPH_TYPE.vertex;
    const entries = morph.entries || [];
    w.text(morph.name || '').text(morph.nameEn || '');
    w.u8(PANEL[morph.panel] !== undefined ? PANEL[morph.panel] : PANEL.other);
    w.u8(type);
    w.u32(entries.length);
    for (const entry of entries) {
      if (type === MORPH_TYPE.vertex) {
        w.index(entry.vertex ?? 0, vertexWidth, false);
        const d = entry.d || [0, 0, 0];
        w.f32(d[0]).f32(d[1]).f32(d[2]);
      } else if (type === MORPH_TYPE.group) {
        w.index(entry.morph ?? 0, morphWidth, true);
        w.f32(entry.weight ?? 1);
      } else if (type === MORPH_TYPE.material) {
        w.index(entry.material ?? 0, materialWidth, true);
        w.u8(entry.mode ?? 0);
        const values = entry.values || [0, 0, 0, 0];
        for (let k = 0; k < 28; k++) w.f32(values[k] !== undefined ? values[k] : 0);
      } else {
        throw new Error(`合成夹具不支持 morph 类型 ${type}`);
      }
    }
  }
  // 显示枠 / 刚体 / 关节
  w.u32(0);
  w.u32(0);
  w.u32(0);
  return w.bytes();
}

// ────────────────────────────── 合成骨架（人体比例模板）──────────────────────────────

/** 骨骼模板：位置按 MMD 人形比例（高 ≈ 17 个单位），父索引按模板顺序解析 */
const SKELETON_TEMPLATE = [
  { key: 'root', pos: [0, 0, 0], parent: -1 },
  { key: 'center', pos: [0, 8.2, 0], parent: 'root' },
  { key: 'groove', pos: [0, 8.2, 0], parent: 'center' },
  { key: 'waist', pos: [0, 10.2, 0], parent: 'groove' },
  { key: 'lowerBody', pos: [0, 10.7, 0], parent: 'waist' },
  { key: 'upperBody', pos: [0, 10.8, 0], parent: 'waist' },
  { key: 'upperBody2', pos: [0, 13.2, 0], parent: 'upperBody' },
  { key: 'neck', pos: [0, 15.2, 0], parent: 'upperBody2' },
  { key: 'head', pos: [0, 16.2, 0], parent: 'neck' },
  { key: 'eyeL', pos: [0.45, 16.9, -0.6], parent: 'head' },
  { key: 'eyeR', pos: [-0.45, 16.9, -0.6], parent: 'head' },
  { key: 'shoulderL', pos: [0.75, 15.1, -0.1], parent: 'upperBody2' },
  { key: 'shoulderR', pos: [-0.75, 15.1, -0.1], parent: 'upperBody2' },
  { key: 'armL', pos: [1.2, 15.1, 0], parent: 'shoulderL' },
  { key: 'armR', pos: [-1.2, 15.1, 0], parent: 'shoulderR' },
  { key: 'elbowL', pos: [2.7, 13.6, 0], parent: 'armL' },
  { key: 'elbowR', pos: [-2.7, 13.6, 0], parent: 'armR' },
  { key: 'wristL', pos: [4.1, 12.2, 0], parent: 'elbowL' },
  { key: 'wristR', pos: [-4.1, 12.2, 0], parent: 'elbowR' },
  { key: 'handL', pos: [4.5, 11.8, 0], parent: 'wristL' },
  { key: 'handR', pos: [-4.5, 11.8, 0], parent: 'wristR' },
  { key: 'legL', pos: [0.9, 10.5, 0], parent: 'lowerBody' },
  { key: 'legR', pos: [-0.9, 10.5, 0], parent: 'lowerBody' },
  { key: 'kneeL', pos: [0.9, 6.3, 0], parent: 'legL' },
  { key: 'kneeR', pos: [-0.9, 6.3, 0], parent: 'legR' },
  { key: 'ankleL', pos: [0.9, 1.7, 0], parent: 'kneeL' },
  { key: 'ankleR', pos: [-0.9, 1.7, 0], parent: 'kneeR' },
  { key: 'toeL', pos: [0.9, 0.7, -1.5], parent: 'ankleL' },
  { key: 'toeR', pos: [-0.9, 0.7, -1.5], parent: 'ankleR' },
  { key: 'mouth', pos: [0, 15.7, -0.9], parent: 'head' },
  { key: 'jaw', pos: [0, 15.3, -0.8], parent: 'head' },
];

/** 日文标准名（MMD 標準ボーン名） */
const JP_NAMES = {
  root: '全ての親', center: 'センター', groove: 'グルーブ', waist: '腰',
  lowerBody: '下半身', upperBody: '上半身', upperBody2: '上半身2', neck: '首', head: '頭',
  eyeL: '左目', eyeR: '右目', shoulderL: '左肩', shoulderR: '右肩',
  armL: '左腕', armR: '右腕', elbowL: '左ひじ', elbowR: '右ひじ',
  wristL: '左手首', wristR: '右手首', handL: '左手先', handR: '右手先',
  legL: '左足', legR: '右足', kneeL: '左ひざ', kneeR: '右ひざ',
  ankleL: '左足首', ankleR: '右足首', toeL: '左つま先', toeR: '右つま先',
  mouth: '口', jaw: 'あご',
};

/** 英文名 */
const EN_NAMES = {
  root: 'Root', center: 'Center', groove: 'Groove', waist: 'Waist',
  lowerBody: 'LowerBody', upperBody: 'UpperBody', upperBody2: 'UpperBody2', neck: 'Neck', head: 'Head',
  eyeL: 'Eye_L', eyeR: 'Eye_R', shoulderL: 'Shoulder_L', shoulderR: 'Shoulder_R',
  armL: 'Arm_L', armR: 'Arm_R', elbowL: 'Elbow_L', elbowR: 'Elbow_R',
  wristL: 'Wrist_L', wristR: 'Wrist_R', handL: 'Hand_L', handR: 'Hand_R',
  legL: 'Leg_L', legR: 'Leg_R', kneeL: 'Knee_L', kneeR: 'Knee_R',
  ankleL: 'Ankle_L', ankleR: 'Ankle_R', toeL: 'Toe_L', toeR: 'Toe_R',
  mouth: 'Mouth', jaw: 'Jaw',
};

/** 简体中文名 */
const CN_NAMES = {
  root: '根骨', center: '中心', groove: '律动', waist: '腰',
  lowerBody: '下半身', upperBody: '上半身', upperBody2: '胸腔', neck: '脖子', head: '头部',
  eyeL: '左眼', eyeR: '右眼', shoulderL: '左肩', shoulderR: '右肩',
  armL: '左臂', armR: '右臂', elbowL: '左肘', elbowR: '右肘',
  wristL: '左手腕', wristR: '右手腕', handL: '左手掌', handR: '右手掌',
  legL: '左腿', legR: '右腿', kneeL: '左膝盖', kneeR: '右膝盖',
  ankleL: '左脚踝', ankleR: '右脚踝', toeL: '左脚尖', toeR: '右脚尖',
  mouth: '嘴', jaw: '下巴',
};

/** 罗马字名 */
const ROMAJI_NAMES = {
  root: 'subeteoyakata', center: 'sentaa', groove: 'guruubu', waist: 'koshi',
  lowerBody: 'kahanshin', upperBody: 'jouhanshin', upperBody2: 'jouhanshin2', neck: 'kubi', head: 'atama',
  eyeL: 'hidarime', eyeR: 'migime', shoulderL: 'hidarikata', shoulderR: 'migikata',
  armL: 'hidariude', armR: 'migiude', elbowL: 'hidarihiji', elbowR: 'migihiji',
  wristL: 'hidaritekubi', wristR: 'migitekubi', handL: 'hidaritesaki', handR: 'migitesaki',
  legL: 'hidariashi', legR: 'migiashi', kneeL: 'hidarihiza', kneeR: 'migihiza',
  ankleL: 'hidariashikubi', ankleR: 'migiashikubi', toeL: 'hidaritsumasaki', toeR: 'migitsumasaki',
  mouth: 'kuchi', jaw: 'ago',
};

/**
 * 用名字表生成合成模型。
 * @param {Record<string,string>} names key → 骨名
 * @param {{ nameEn?: Record<string,string>|false, gibberish?: boolean }} [options]
 */
function buildSkeletonModel(names, options = {}) {
  const bones = [];
  const keyToIndex = new Map();
  for (let i = 0; i < SKELETON_TEMPLATE.length; i++) {
    const t = SKELETON_TEMPLATE[i];
    keyToIndex.set(t.key, i);
  }
  for (let i = 0; i < SKELETON_TEMPLATE.length; i++) {
    const t = SKELETON_TEMPLATE[i];
    const name = options.gibberish ? `bone_${String(i).padStart(2, '0')}` : (names[t.key] || t.key);
    const nameEn = options.nameEn === false ? ''
      : (options.nameEn ? (options.nameEn[t.key] || '') : '');
    bones.push({ name, nameEn, pos: t.pos, parent: t.parent === -1 ? -1 : keyToIndex.get(t.parent) });
  }
  return buildSyntheticPmx({ bones, name: 'SyntheticSkeleton' });
}

/** 常用顶点（让网格包围盒覆盖整个人形，振幅归一化才有意义） */
const SKELETON_VERTICES = [
  { p: [0, 17.6, 0], bone: 0 }, { p: [0, 0.2, 0], bone: 0 }, { p: [4.5, 11.8, 0], bone: 0 },
  { p: [-4.5, 11.8, 0], bone: 0 }, { p: [0, 9, 0], bone: 0 }, { p: [0, 16, 0], bone: 0 },
  { p: [0.5, 16.8, -0.6], bone: 0 }, { p: [-0.5, 16.8, -0.6], bone: 0 },
];
const SKELETON_FACES = [0, 1, 2, 2, 3, 4, 4, 5, 6, 6, 7, 0];

function buildSkeletonPmxFromNames(names, options) {
  const bones = [];
  const keyToIndex = new Map();
  for (let i = 0; i < SKELETON_TEMPLATE.length; i++) keyToIndex.set(SKELETON_TEMPLATE[i].key, i);
  for (let i = 0; i < SKELETON_TEMPLATE.length; i++) {
    const t = SKELETON_TEMPLATE[i];
    bones.push({
      name: names[t.key] || t.key,
      nameEn: options && options.nameEn ? (options.nameEn[t.key] || '') : '',
      pos: t.pos,
      parent: t.parent === -1 ? -1 : keyToIndex.get(t.parent),
    });
  }
  return buildSyntheticPmx({
    bones,
    vertices: SKELETON_VERTICES,
    faces: SKELETON_FACES,
    name: 'SyntheticSkeleton',
  });
}

function buildGibberishModel() {
  return buildSkeletonModel({}, { gibberish: true });
}

function parseSynthetic(bytes) {
  return parsePmx(bytes, { label: 'synthetic' });
}

// ────────────────────────────── 1. 字典自检 ──────────────────────────────

function testDictionary() {
  section('1. 语义字典自检');
  const d = describeDictionary();
  eq('字典版本为字符串', typeof d.version === 'string' && d.version.length > 0, true);
  eq('字典版本 = mmd-standard 常量', d.version, MMD_STANDARD_VERSION);
  check('基础语义条目 ≥ 60（硬要求）', BONE_SEMANTIC_COUNT >= 60, `实际 ${BONE_SEMANTIC_COUNT}`);
  eq('describeDictionary().semantics = 条目数', d.semantics, BONE_SEMANTIC_COUNT);
  check('侧别展开后的解析目标 > 100', BONE_TARGET_COUNT > 100, `实际 ${BONE_TARGET_COUNT}`);
  eq('ALL_SEMANTIC_IDS 长度 = 展开目标数', ALL_SEMANTIC_IDS.length, BONE_TARGET_COUNT);
  eq('关键骨 = 6 条（センター/上半身/首/頭/両腕）', KEY_SEMANTICS.length, 6);
  eq('关键骨包含 center', KEY_SEMANTICS.includes('center'), true);
  eq('关键骨包含 upperBody', KEY_SEMANTICS.includes('upperBody'), true);
  eq('关键骨包含 neck', KEY_SEMANTICS.includes('neck'), true);
  eq('关键骨包含 head', KEY_SEMANTICS.includes('head'), true);
  eq('关键骨包含 arm.L', KEY_SEMANTICS.includes('arm.L'), true);
  eq('关键骨包含 arm.R', KEY_SEMANTICS.includes('arm.R'), true);

  // 每条语义的结构完整
  let structureIssues = 0;
  let emptyJp = 0;
  let badSide = 0;
  let badGroup = 0;
  const allowedGroups = new Set(['core', 'torso', 'arm', 'hand', 'leg', 'foot', 'eye', 'face', 'hair', 'cloth', 'control']);
  const ids = new Set();
  let dupIds = 0;
  for (const entry of MMD_BONE_SEMANTICS) {
    if (!entry.id || ids.has(entry.id)) dupIds++;
    ids.add(entry.id);
    if (!entry.jp) emptyJp++;
    if (entry.side !== 'center' && entry.side !== 'both') badSide++;
    if (!allowedGroups.has(entry.group)) badGroup++;
    const aliasCount = entry.variants.length + entry.en.length + entry.cn.length + entry.romaji.length;
    if (aliasCount < 2) structureIssues++;
  }
  eq('语义 id 无重复', dupIds, 0);
  eq('每条语义都有日文标准名', emptyJp, 0);
  eq('侧别只能是 center/both', badSide, 0);
  eq('分组都在允许集合内', badGroup, 0);
  eq('每条语义至少 2 个别名', structureIssues, 0);
  const withMultiLang = MMD_BONE_SEMANTICS.filter((e) => e.en.length > 0 && e.cn.length > 0).length;
  check('同时有英文+中文别名的语义 ≥ 30', withMultiLang >= 30, `实际 ${withMultiLang}`);
  const withRomaji = MMD_BONE_SEMANTICS.filter((e) => e.romaji.length > 0).length;
  check('带罗马字的语义 ≥ 10', withRomaji >= 10, `实际 ${withRomaji}`);

  // 别名不跨语义碰撞（否则「hip」会同时喂给下半身和臀）
  const aliasOwner = new Map();
  let collisions = 0;
  for (const entry of MMD_BONE_SEMANTICS) {
    for (const alias of [entry.jp, ...entry.variants, ...entry.en, ...entry.cn, ...entry.romaji]) {
      const norm = normalizeText(alias);
      if (!norm) continue;
      const owner = aliasOwner.get(norm);
      if (owner && owner !== entry.id) {
        collisions++;
        if (collisions <= 5) console.log(`    冲突别名 ${norm}: ${owner} / ${entry.id}`);
      }
      aliasOwner.set(norm, entry.id);
    }
  }
  eq('别名表无跨语义碰撞', collisions, 0);

  // 归一化 / 侧别
  eq('normalizeText 全角+大小写+分隔符', normalizeText('　Ｌ＿ＡＲＭ－０１ '), 'larm01');
  eq('normalizeBoneName 与 normalizeText 同口径', normalizeBoneName('Left_Arm'), normalizeText('Left_Arm'));
  const s1 = splitBoneSide('左腕');
  eq('splitBoneSide 左腕 side', s1.side, 'L');
  eq('splitBoneSide 左腕 core', s1.core, '腕');
  const s2 = splitBoneSide('腕.L');
  eq('splitBoneSide 腕.L side', s2.side, 'L');
  eq('splitBoneSide 腕.L core', s2.core, '腕');
  const s3 = splitBoneSide('L_Arm');
  eq('splitBoneSide L_Arm side', s3.side, 'L');
  eq('splitBoneSide L_Arm core', s3.core, 'arm');
  const s4 = splitBoneSide('RightElbow');
  eq('splitBoneSide RightElbow side', s4.side, 'R');
  eq('splitBoneSide RightElbow core', s4.core, 'elbow');
  const s5 = splitBoneSide('arm_left');
  eq('splitBoneSide arm_left side', s5.side, 'L');
  eq('splitBoneSide arm_left core', s5.core, 'arm');
  const s6 = splitBoneSide('肘部');
  eq('splitBoneSide 无侧别', s6.side, null);
  eq('splitBoneSide 空串不崩', splitBoneSide('').side, null);
  const s7 = splitBoneSide('頭');
  eq('splitBoneSide 頭 不误判（头不是单字母）', s7.side, null);
  eq('splitBoneSide 頭 core 保留', s7.core, '頭');
  eq('normalizeBoneName(non-string) = 空串', normalizeBoneName(123), '');

  // 侧别 id
  eq('semanticId(arm,L)', semanticId('arm', 'L'), 'arm.L');
  eq('semanticId(arm,R)', semanticId('arm', 'R'), 'arm.R');
  eq('semanticId(center) 无方向', semanticId('center'), 'center');
  const parsed = parseSemanticId('arm.R');
  eq('parseSemanticId 拆 baseId', parsed && parsed.baseId, 'arm');
  eq('parseSemanticId 拆 side', parsed && parsed.side, 'R');
  eq('parseSemanticId 未知 id → null', parseSemanticId('nope.L'), null);

  // 置信度分档
  eq('confidenceTier(1)=high', confidenceTier(1), 'high');
  eq('confidenceTier(0.85)=high', confidenceTier(0.85), 'high');
  eq('confidenceTier(0.84)=medium', confidenceTier(0.84), 'medium');
  eq('confidenceTier(0.6)=medium', confidenceTier(0.6), 'medium');
  eq('confidenceTier(0.59)=low', confidenceTier(0.59), 'low');
  eq('confidenceTier(NaN)=low', confidenceTier(NaN), 'low');

  // 归一化参数：一律「高度百分比」/角度，不写死毫米
  eq('参考身高 20 MMD 单位', MMD_REFERENCE_HEIGHT, 20);
  within('呼吸振幅是高度百分比（0 < x < 2%）', STANDARD_MOTION_DEFAULTS.breathing.centerLiftPercent, 0.001, 2);
  within('重心摆振幅是高度百分比', STANDARD_MOTION_DEFAULTS.sway.centerShiftPercent, 0.001, 2);
  check('默认参数里没有绝对长度字段', !Object.values(STANDARD_MOTION_DEFAULTS.breathing).some((v) => typeof v === 'number' && v > 10), true);
}

// ────────────────────────────── 2. 多语言名字解析 ──────────────────────────────

function testNameResolution() {
  section('2. 多语言骨名解析（合成 PMX）');

  const cases = [
    { label: '日文标准名', names: JP_NAMES },
    { label: '英文名', names: EN_NAMES },
    { label: '简体中文名', names: CN_NAMES },
    { label: '罗马字名', names: ROMAJI_NAMES },
    {
      label: '全半角/大小写混写',
      names: {
        root: '全ての親', center: 'ｾﾝﾀｰ', groove: 'ＧＲＯＯＶＥ', waist: '腰',
        lowerBody: '下半身', upperBody: '上半身', upperBody2: '上半身２', neck: '首', head: '頭',
        eyeL: '左目', eyeR: '右目', shoulderL: 'LeftShoulder', shoulderR: 'right shoulder',
        armL: 'Arm.L', armR: 'arm_R', elbowL: 'ＬＥＦＴ＿ＥＬＢＯＷ', elbowR: 'Right-Elbow',
        wristL: 'Wrist_L', wristR: 'right_wrist', handL: '左手先', handR: '右手先',
        legL: '左脚', legR: '右脚', kneeL: '左膝', kneeR: '右脚踝'.replace('脚踝', '膝'),
        ankleL: '左脚踝', ankleR: '右足首', toeL: '左脚尖', toeR: '右つま先',
        mouth: '口', jaw: 'あご',
      },
    },
  ];

  for (const item of cases) {
    const doc = parseSynthetic(buildSkeletonPmxFromNames(item.names));
    const all = resolveAll(doc);
    eq(`${item.label}：关键骨 6/6`, all.stats.keyHits, 6);
    eq(`${item.label}：センター命中`, Boolean(all.map.center), true);
    eq(`${item.label}：上半身命中`, Boolean(all.map.upperBody), true);
    eq(`${item.label}：首命中`, Boolean(all.map.neck), true);
    eq(`${item.label}：頭命中`, Boolean(all.map.head), true);
    eq(`${item.label}：左腕命中`, Boolean(all.map['arm.L']), true);
    eq(`${item.label}：右腕命中`, Boolean(all.map['arm.R']), true);
    eq(`${item.label}：左腕/右腕不是同一根`, all.map['arm.L'] && all.map['arm.R'] && all.map['arm.L'].index !== all.map['arm.R'].index, true);
    eq(`${item.label}：センター via 不是结构回退`, all.map.center.via !== 'structure', true);
    eq(`${item.label}：手腕命中`, Boolean(all.map['wrist.L'] && all.map['wrist.R']), true);
  }

  // 只有通用名（nameEn）的模型
  const enOnlyNames = {};
  for (const key of Object.keys(JP_NAMES)) enOnlyNames[key] = `bone_${key}`;
  const enOnlyDoc = parseSynthetic(buildSkeletonPmxFromNames(enOnlyNames, { nameEn: EN_NAMES }));
  const enOnly = resolveAll(enOnlyDoc);
  eq('nameEn 专用：关键骨 6/6', enOnly.stats.keyHits, 6);
  eq('nameEn 专用：center 走 enfield', enOnly.map.center && enOnly.map.center.via, 'enfield');
  eq('nameEn 专用：head 走 enfield', enOnly.map.head && enOnly.map.head.via, 'enfield');
  eq('nameEn 专用：arm.L 走 enfield', enOnly.map['arm.L'] && enOnly.map['arm.L'].via, 'enfield');

  // 无侧别名字 + 几何补侧别
  const unsidedDoc = parseSynthetic(buildSkeletonPmxFromNames({
    ...JP_NAMES, armL: '腕', armR: '腕2', wristL: '手首', wristR: '手首2', legL: '足', legR: '足2',
  }));
  const unsided = resolveAll(unsidedDoc);
  eq('无侧别名字：左腕命中', Boolean(unsided.map['arm.L']), true);
  eq('无侧别名字：右手首命中', Boolean(unsided.map['wrist.R']), true);
  eq('无侧别名字：臂侧别按几何补（via=geometry-side）', unsided.map['arm.L'] && unsided.map['arm.L'].via, 'geometry-side');
  eq('无侧别名字：左手腕索引是 +X 那根', unsided.map['wrist.L'].index, 17);
  eq('无侧别名字：右手腕索引是 -X 那根', unsided.map['wrist.R'].index, 18);

  // 派生骨守卫：頭先 / 手捩 / 上半身2 不许顶替基础语义
  const derivedDoc = parseSynthetic(buildSkeletonPmxFromNames({
    head: '頭先', wristL: '手捩', wristR: '手捩2', upperBody: '上半身2', upperBody2: '上半身3',
  }));
  const derived = resolveAll(derivedDoc, { structural: false, fuzzy: true });
  eq('派生骨守卫：head 不解析到 頭先', Boolean(derived.map.head), false);
  eq('派生骨守卫：wrist 不解析到 手捩', Boolean(derived.map['wrist.L']), false);
  eq('派生骨守卫：手捩 命中 wristTwist', Boolean(derived.map['wristTwist.L']), true);
  eq('派生骨守卫：上半身2 命中 upperBody2', derived.map.upperBody2 && derived.map.upperBody2.index, 5);
  eq('派生骨守卫：上半身3 命中 upperBody3', derived.map.upperBody3 && derived.map.upperBody3.index, 6);
  eq('派生骨守卫：没有上半身时 upperBody 不抢 上半身2', Boolean(derived.map.upperBody), false);
  // 结构回退仍然应该把这个「名字奇怪的模型」的 頭 找出来（那是真头骨）
  const derivedStruct = resolveAll(derivedDoc);
  eq('派生骨守卫：结构回退仍能认出真头骨', derivedStruct.map.head && derivedStruct.map.head.index, 8);

  // 歧义：标准骨优先于同名前缀的派生物
  const bothDoc = parseSynthetic(buildSkeletonPmxFromNames({
    ...JP_NAMES, head: '頭', upperBody: '上半身',
  }));
  const both = resolveAll(bothDoc);
  eq('同名竞争：head 选 頭', both.map.head.index, 8);
  eq('同名竞争：upperBody 选 上半身', both.map.upperBody.index, 5);

  // 空模型 / 坏数据不崩
  const emptyDoc = parseSynthetic(buildSyntheticPmx({ bones: [], vertices: [], faces: [] }));
  const emptyAll = resolveAll(emptyDoc);
  eq('空模型：不崩且全部未解析', emptyAll.stats.resolved, 0);
  eq('空模型：关键骨 0/6', emptyAll.stats.keyHits, 0);
  eq('空模型：unresolved 覆盖全部目标', emptyAll.unresolved.length, BONE_TARGET_COUNT);
  const emptyInfo = getStandardInfo(emptyDoc);
  eq('空模型：高度退回参考值', emptyInfo.height, MMD_REFERENCE_HEIGHT);
  eq('空模型：modelScale=1', emptyInfo.modelScale, 1);

  const nanDoc = parseSynthetic(buildSyntheticPmx({
    bones: [
      { name: 'センター', pos: [NaN, NaN, NaN], parent: -1 },
      { name: '上半身', pos: [0, Number.POSITIVE_INFINITY, 0], parent: 0 },
    ],
  }));
  const nanAll = resolveAll(nanDoc);
  eq('NaN 骨骼：不抛异常', typeof nanAll.stats.keyRate === 'number', true);
  eq('NaN 骨骼：rate 是有限数', Number.isFinite(nanAll.stats.keyRate), true);
  const nanInfo = getStandardInfo(nanDoc);
  eq('NaN 骨骼：归一化高度有限', Number.isFinite(nanInfo.height), true);

  // 缓存与辅助 API
  eq('resolveAll 重复调用返回同一对象（缓存）', resolveAll(bothDoc), resolveAll(bothDoc));
  const info = getStandardInfo(bothDoc);
  eq('getStandardInfo 重复调用返回同一对象（缓存）', getStandardInfo(bothDoc), info);
  eq('getStandardInfo.keyBones.center 有索引', Number.isInteger(info.keyBones.center.index), true);
  eq('getStandardInfo.coverage.keyHits', info.coverage.keyHits, 6);
  within('getStandardInfo.modelScale = height/20', info.modelScale, info.height / MMD_REFERENCE_HEIGHT - 1e-9, info.height / MMD_REFERENCE_HEIGHT + 1e-9);
  near('percentOfHeight(info, 1) = 高度 1%', percentOfHeight(info, 1), info.height / 100, 1e-9);
  check('boneLengths 长度 = 骨骼数', info.boneLengths.length === info.boneCount, true);
  check('boneLengthOf(center) ≥ 0', boneLengthOf(info, 'center') >= 0, true);
  eq('hasUsableStandardRig(标准模型)', hasUsableStandardRig(bothDoc), true);
  eq('hasUsableStandardRig(空模型)', hasUsableStandardRig(emptyDoc), false);
  eq('resolveBoneInModel(center)', resolveBoneInModel(bothDoc, 'center').index, 1);
  eq('resolveBoneInModel(数字索引) via=index', resolveBoneInModel(bothDoc, 8).via, 'index');
  eq('resolveBoneInModel(日文名 頭)', resolveBoneInModel(bothDoc, '頭').index, 8);
  eq('resolveBoneInModel(实际骨名)', resolveBoneInModel(bothDoc, '左腕').index, 13);
  eq('resolveBoneInModel(不存在) → null', resolveBoneInModel(bothDoc, '不存在骨'), null);
}

// ────────────────────────────── 3. 结构回退 ──────────────────────────────

function testStructuralFallback() {
  section('3. 结构回退（骨名全打码）');
  const doc = parseSynthetic(buildGibberishModel());
  const all = resolveAll(doc, { fuzzy: false });
  eq('打码模型：关键骨 6/6', all.stats.keyHits, 6);
  eq('打码模型：center via=structure', all.map.center && all.map.center.via, 'structure');
  eq('打码模型：head 由眼睛对父骨推出', all.map.head && all.map.head.rule, 'eye-pair-parent');
  eq('打码模型：neck 是 head 的父骨', all.map.neck && all.map.neck.index, doc.bones[all.map.head.index].parentIndex);
  eq('打码模型：arm.L 在 +X 侧', all.map['arm.L'].index > 0 && doc.bones[all.map['arm.L'].index].position[0] > 0, true);
  eq('打码模型：arm.R 在 -X 侧', doc.bones[all.map['arm.R'].index].position[0] < 0, true);
  eq('打码模型：arm.L/R 不是同一根', all.map['arm.L'].index !== all.map['arm.R'].index, true);
  eq('打码模型：肘在腕之前（比例链）', all.map['elbow.L'] && all.map['wrist.L'] && doc.bones[all.map['elbow.L'].index].position[1] > doc.bones[all.map['wrist.L'].index].position[1], true);
  eq('打码模型：knee 在 leg 下方', doc.bones[all.map['knee.L'].index].position[1] < doc.bones[all.map['leg.L'].index].position[1], true);
  eq('打码模型：ankle 在 knee 下方', doc.bones[all.map['ankle.L'].index].position[1] < doc.bones[all.map['knee.L'].index].position[1], true);
  eq('打码模型：lowerBody 是两腿共同祖先', all.map.lowerBody && all.map.lowerBody.index, 4);
  eq('打码模型：eye.L 在 +X 侧', doc.bones[all.map['eye.L'].index].position[0] > 0, true);
  within('打码模型：结构置信度在 medium 档', all.map.center.confidence, 0.5, 0.85);
  eq('打码模型：upperBody 在 center 与 head 之间', all.map.upperBody.index !== all.map.center.index && all.map.upperBody.index !== all.map.head.index, true);

  // Q 版比例（整体压扁）也要能认出关键骨
  const qDocBones = SKELETON_TEMPLATE.map((t, i) => ({
    name: `b${i}`,
    pos: [t.pos[0] * 0.55, t.pos[1] * 0.45, t.pos[2] * 0.55],
    parent: t.parent === -1 ? -1 : SKELETON_TEMPLATE.findIndex((x) => x.key === t.parent),
  }));
  const qDoc = parseSynthetic(buildSyntheticPmx({ bones: qDocBones, vertices: SKELETON_VERTICES, faces: SKELETON_FACES }));
  const qAll = resolveAll(qDoc);
  eq('Q 版比例：关键骨 6/6', qAll.stats.keyHits, 6);

  // 只有 8 根骨的极简人形（黑化/简化模型）也能认出中心与头
  const minimal = parseSynthetic(buildSyntheticPmx({
    bones: [
      { name: 'b0', pos: [0, 0, 0], parent: -1 },
      { name: 'b1', pos: [0, 8, 0], parent: 0 },
      { name: 'b2', pos: [0, 12, 0], parent: 1 },
      { name: 'b3', pos: [0, 15, 0], parent: 2 },
      { name: 'b4', pos: [0.4, 16.5, -0.5], parent: 3 },
      { name: 'b5', pos: [-0.4, 16.5, -0.5], parent: 3 },
      { name: 'b6', pos: [2, 13, 0], parent: 2 },
      { name: 'b7', pos: [-2, 13, 0], parent: 2 },
    ],
    vertices: [{ p: [0, 17, 0] }, { p: [0, 0, 0] }, { p: [2, 13, 0] }],
    faces: [0, 1, 2],
  }));
  const minimalAll = resolveAll(minimal);
  eq('极简 8 骨：center 命中', Boolean(minimalAll.map.center), true);
  eq('极简 8 骨：head 命中', Boolean(minimalAll.map.head), true);
  eq('极简 8 骨：关键骨 ≥5', minimalAll.stats.keyHits >= 5, true);

  // 少于 8 骨（道具/武器）不做结构推断
  const prop = parseSynthetic(buildSyntheticPmx({
    bones: [{ name: 'b0', pos: [0, 0, 0], parent: -1 }, { name: 'b1', pos: [0, 1, 0], parent: 0 }],
  }));
  const propAll = resolveAll(prop);
  eq('道具/2 骨：不做结构推断（关键骨 0）', propAll.stats.keyHits, 0);
  eq('道具/2 骨：head 未被瞎猜', Boolean(propAll.map.head), false);

  // inferBoneByStructure 直接调用
  const st = buildStructure(doc);
  const direct = inferBoneByStructure(st, 'head');
  check('inferBoneByStructure(head) 有结果', direct && Number.isInteger(direct.index), true);
  eq('buildStructure 骨骼数', st.count, SKELETON_TEMPLATE.length);
  eq('buildStructure 左右对数量 >= 10', st.pairs.length >= 10, true);
  eq('buildStructure 高度 > 0', st.heightBone > 0, true);
  eq('buildStructure 无 NaN 归一化坐标', Array.from(st.ny).every(Number.isFinite), true);
}

// ────────────────────────────── 4. 表情语义 ──────────────────────────────

function makeExpressionDoc() {
  const morphs = [
    { name: 'まばたき', type: 1, panel: 'eye', entries: [{ vertex: 6, d: [0, -0.2, 0] }] },
    { name: 'まばたき', nameEn: 'blink', type: 0, panel: 'eye', entries: [{ morph: 0, weight: 1 }] },
    { name: 'ウィンク右', type: 1, panel: 'eye', entries: [{ vertex: 7, d: [0, -0.2, 0] }] },
    { name: 'あ', type: 1, panel: 'mouth', entries: [{ vertex: 5, d: [0, -0.1, 0] }] },
    { name: 'い', type: 1, panel: 'mouth', entries: [{ vertex: 5, d: [0, -0.05, 0] }] },
    { name: 'う', type: 1, panel: 'mouth', entries: [{ vertex: 5, d: [0, -0.08, 0] }] },
    { name: 'え', type: 1, panel: 'mouth', entries: [{ vertex: 5, d: [0, -0.06, 0] }] },
    { name: 'お', type: 1, panel: 'mouth', entries: [{ vertex: 5, d: [0, -0.12, 0] }] },
    { name: '照れ', type: 1, panel: 'other', entries: [{ vertex: 4, d: [0.02, 0, 0] }] },
    { name: '照れ消', type: 8, panel: 'other', entries: [{ material: 0, mode: 0, values: [1, 1, 1, 1] }] },
    { name: '髪影消', type: 8, panel: 'other', entries: [{ material: 0, mode: 0, values: [0, 0, 0, 0.5] }] },
    { name: '笑い', type: 1, panel: 'eye', entries: [{ vertex: 6, d: [0, 0.05, 0] }] },
    { name: '怒り', type: 1, panel: 'eye', entries: [{ vertex: 6, d: [0, -0.03, 0] }] },
    { name: '悲しむ', type: 1, panel: 'eye', entries: [{ vertex: 6, d: [0, -0.02, 0] }] },
    { name: 'びっくり', type: 1, panel: 'eye', entries: [{ vertex: 6, d: [0, 0.08, 0] }] },
    { name: '涙', type: 1, panel: 'other', entries: [{ vertex: 7, d: [0, 0, 0.1] }] },
    { name: '汗', type: 1, panel: 'other', entries: [{ vertex: 6, d: [0.1, 0, 0] }] },
    { name: 'blink', nameEn: 'Blink', type: 1, panel: 'eye', entries: [{ vertex: 6, d: [0, -0.1, 0] }] },
    { name: 'Smile', type: 1, panel: 'eye', entries: [{ vertex: 6, d: [0, 0.04, 0] }] },
    { name: '眨眼', type: 1, panel: 'eye', entries: [{ vertex: 6, d: [0, -0.09, 0] }] },
    { name: '脸红', type: 1, panel: 'other', entries: [{ vertex: 4, d: [0.01, 0, 0] }] },
    { name: 'eye', type: 1, panel: 'eye', entries: [{ vertex: 6, d: [0, -0.07, 0] }] },
    { name: 'ジト目', type: 1, panel: 'eye', entries: [{ vertex: 6, d: [0, -0.01, 0] }] },
    { name: 'Eye_Tired', type: 1, panel: 'eye', entries: [{ vertex: 6, d: [0, -0.015, 0] }] },
    { name: '表情1', type: 0, panel: 'other', entries: [{ morph: 0, weight: 1 }] },
    { name: 'cycle', type: 0, panel: 'other', entries: [{ morph: 25, weight: 1 }] },
    { name: 'あ２', type: 1, panel: 'mouth', entries: [{ vertex: 5, d: [0, -0.09, 0] }] },
    { name: 'ｳｨﾝｸ２右', type: 1, panel: 'eye', entries: [{ vertex: 7, d: [0, -0.15, 0] }] },
    { name: '全黒モード', type: 8, panel: 'other', entries: [{ material: 0, mode: 0, values: [0, 0, 0, 1] }] },
    { name: 'blush off', type: 8, panel: 'other', entries: [{ material: 0, mode: 0, values: [1, 1, 1, 1] }] },
    { name: 'a', type: 1, panel: 'mouth', entries: [{ vertex: 5, d: [0, -0.03, 0] }] },
    { name: 'eyeclose', type: 1, panel: 'eye', entries: [{ vertex: 6, d: [0, -0.11, 0] }] },
    { name: '口パク', type: 1, panel: 'mouth', entries: [{ vertex: 5, d: [0, -0.04, 0] }] },
  ];
  const bones = SKELETON_TEMPLATE.map((t, i) => ({
    name: JP_NAMES[t.key] || t.key,
    pos: t.pos,
    parent: t.parent === -1 ? -1 : SKELETON_TEMPLATE.findIndex((x) => x.key === t.parent),
  }));
  return parseSynthetic(buildSyntheticPmx({
    bones, vertices: SKELETON_VERTICES, faces: SKELETON_FACES, morphs,
  }));
}

function testExpressions() {
  section('4. 表情 morph 语义分类');
  const doc = makeExpressionDoc();
  const ex = resolveExpressions(doc);
  eq('表情组数量 = 21', EXPRESSION_GROUPS.length, 21);
  eq('blink 命中（まばたき 顶点 + 组 + 英文 + 中文 + eyeclose）≥ 5', ex.semantic.blink.length >= 5, true);
  eq('blink[0] 是 まばたき 或 blink', /まばたき|blink/i.test(ex.detail.blink[0].name), true);
  eq('wink.R 命中 ウィンク右 与半角 ｳｨﾝｸ２右', ex.semantic['wink.R'].length, 2);
  eq('mouth.a 命中 あ / あ２ / a', ex.semantic['mouth.a'].length >= 3, true);
  eq('mouth.i 命中 い', ex.semantic['mouth.i'].length, 1);
  eq('mouth.o 命中 お', ex.semantic['mouth.o'].length, 1);
  eq('mouth 通用口型命中 口パク', ex.detail.mouth.some((e) => e.name === '口パク'), true);
  eq('blush 命中 照れ / 照れ消 / 脸红 / blush off ≥4', ex.semantic.blush.length >= 4, true);
  eq('blush 的 照れ 是顶点 morph', ex.detail.blush.some((e) => e.name === '照れ' && e.type === 'vertex'), true);
  eq('blush 的 照れ消 是材质 morph 且 inverse=true', ex.detail.blush.some((e) => e.name === '照れ消' && e.type === 'material' && e.inverse), true);
  eq('tear 命中 涙', ex.semantic.tear.some((i) => doc.morphs[i].name === '涙'), true);
  eq('sweat 命中 汗', ex.semantic.sweat.some((i) => doc.morphs[i].name === '汗'), true);
  eq('shadow 命中 髪影消 与 全黒モード', ex.semantic.shadow.length >= 2, true);
  eq('smile 命中 笑い / Smile ≥2', ex.semantic.smile.length >= 2, true);
  eq('angry 命中 怒り 与 ジト目', ex.semantic.angry.length >= 2, true);
  eq('sad 命中 悲しむ', ex.semantic.sad.length >= 1, true);
  eq('surprise 命中 びっくり', ex.semantic.surprise.length >= 1, true);
  eq('组 morph 表情1 递归继承子项 blink', ex.semantic.blink.some((i) => doc.morphs[i].name === '表情1'), true);
  eq('组 morph 组项本身也命中原名（まばたき group）', ex.semantic.blink.some((i) => doc.morphs[i].typeName === 'group' && doc.morphs[i].name === 'まばたき'), true);
  eq('自引用组 morph 不爆栈（cycle 未分类）', ex.perMorph[doc.morphs.findIndex((m) => m.name === 'cycle')].groups.length, 0);
  eq('Eye_Tired 未进语义组（脏数据不误判）', ex.perMorph[doc.morphs.findIndex((m) => m.name === 'Eye_Tired')].groups.length, 0);
  eq('ジト目 归 angry（eye 面板启发式）', ex.perMorph[doc.morphs.findIndex((m) => m.name === 'ジト目')].groups[0].group, 'angry');
  eq('eye 精确别名 → blink', ex.semantic.blink.some((i) => doc.morphs[i].name === 'eye'), true);
  eq('resolveExpression(blink) 返回索引', Number.isInteger(resolveExpression(doc, 'blink')), true);
  eq('resolveExpression(不存在的组) = -1', resolveExpression(doc, 'none'), -1);
  eq('resolveExpression(mouth.a) = あ 的索引', resolveExpression(doc, 'mouth.a'), 3);
  eq('resolveExpressions 缓存（同一对象）', resolveExpressions(doc), ex);
  eq('所有 semantic 索引都在范围内', Object.values(ex.semantic).flat().every((i) => i >= 0 && i < doc.morphs.length), true);
  eq('所有 detail score ∈ (0,1]', Object.values(ex.detail).flat().every((e) => e.score > 0 && e.score <= 1), true);
  eq('detail tier 与 score 一致（blink 全 high）', ex.detail.blink.every((e) => e.tier === 'high' || e.score < 0.85), true);

  const summary = getExpressionSummary(doc);
  eq('摘要 hasBlink', summary.hasBlink, true);
  eq('摘要 hasMouth', summary.hasMouth, true);
  eq('摘要 hasBlush', summary.hasBlush, true);
  eq('摘要 blink.index = resolveExpression(blink)', summary.groups.blink.index, resolveExpression(doc, 'blink'));
  check('摘要 missing 是数组', Array.isArray(summary.missing), true);

  // includeEyeOther：纯眼睛 morph 归 eyeOther
  const withEyeOther = resolveExpressions(doc, { includeEyeOther: true });
  eq('includeEyeOther=true 时 Eye_Tired 归 eyeOther', withEyeOther.semantic.eyeOther.length >= 1, true);

  // 空 morph 列表
  const emptyDoc = parseSynthetic(buildSyntheticPmx({ bones: [{ name: 'Root', pos: [0, 0, 0], parent: -1 }] }));
  const emptyEx = resolveExpressions(emptyDoc);
  eq('空模型：blink 为空', emptyEx.semantic.blink.length, 0);
  eq('空模型：unresolved 覆盖全部组', emptyEx.unresolved.length, EXPRESSION_GROUPS.length);
  eq('空模型：不会崩', emptyEx.stats.morphs, 0);

  // ── 语义情绪 → 多 morph 组合（PMX setEmotion 的通用计划层，2026-12-17）──
  eq('MMD_EMOTIONS 9 个规范名', MMD_EMOTIONS.join(','),
    'neutral,happy,angry,sad,surprised,blush,tear,blink,smile');
  eq('MMD_EMOTION_PRESETS 覆盖全部规范名', Object.keys(MMD_EMOTION_PRESETS).sort().join(','), MMD_EMOTIONS.slice().sort().join(','));
  eq('情绪别名：shy → blush / joy → happy / 笑顔 → happy / 惊讶 → surprised',
    [normalizeMmdEmotion('shy'), normalizeMmdEmotion('joy'), normalizeMmdEmotion('笑顔'), normalizeMmdEmotion('惊讶')].join(','),
    'blush,happy,happy,surprised');
  eq('情绪别名：unknown → null', normalizeMmdEmotion('no_such_emotion_xyz'), null);
  const emptyPlans = MMD_EMOTIONS.map((name) => buildEmotionPlan(emptyEx, name));
  check('空模型：neutral 可用、其余 8 个情绪全部 available=false 且 entries 为空（无 morph 优雅降级）',
    emptyPlans[0] && emptyPlans[0].available === true && emptyPlans[0].entries.length === 0
    && emptyPlans.slice(1).every((p) => p && p.available === false && p.entries.length === 0),
    fmt(emptyPlans.map((p) => [p && p.name, p && p.available])));
  check('合成表情模型：plan 内 morph 索引唯一、权重 ∈ (0,1]、组顺序稳定',
    MMD_EMOTIONS.every((name) => {
      const plan = buildEmotionPlan(ex, name);
      if (!plan) return false;
      const idx = plan.entries.map((e) => e.index);
      return new Set(idx).size === idx.length && plan.entries.every((e) => e.weight > 0 && e.weight <= 1 && e.index >= 0 && e.index < doc.morphs.length);
    }), '');

  // 多面板选择：同面板只取最高分，L/R 单侧成对补齐，组 morph 不再拉同名 L/R 子项
  const fake = {
    detail: {
      smile: [
        { index: 1, name: '笑い', nameEn: '', panel: 'eye', score: 1, inverse: false, type: 'group' },
        { index: 2, name: '微笑', nameEn: 'BISYOU', panel: 'mouth', score: 1, inverse: false, type: 'vertex' },
        { index: 3, name: 'にやり', nameEn: 'NIYARI', panel: 'mouth', score: 1, inverse: false, type: 'vertex' },
        { index: 4, name: 'にこり', nameEn: '', panel: 'eyebrow', score: 1, inverse: false, type: 'group' },
      ],
      blush: [
        { index: 5, name: '照れ', nameEn: 'blush', panel: 'other', score: 0.9, inverse: false, type: 'vertex' },
        { index: 6, name: '照れ消', nameEn: 'blush_off', panel: 'other', score: 0.8, inverse: true, type: 'material' },
      ],
      surprise: [
        { index: 7, name: 'びっくりL', nameEn: 'Face_BikuL_lip', panel: 'eye', score: 0.7, inverse: false, type: 'vertex' },
        { index: 8, name: 'びっくりR', nameEn: 'Face_BikuR_lip', panel: 'eye', score: 0.7, inverse: false, type: 'vertex' },
      ],
      'mouth.a': [{ index: 9, name: 'あ', nameEn: 'mouth_a', panel: 'mouth', score: 1, inverse: false, type: 'vertex' }],
      angry: [
        { index: 10, name: '睨み', nameEn: '', panel: 'eye', score: 1, inverse: false, type: 'group' },
        { index: 11, name: '睨みL', nameEn: 'Face_OkoL_lip', panel: 'eye', score: 0.7, inverse: false, type: 'vertex' },
        { index: 12, name: '睨みR', nameEn: 'Face_OkoR_lip', panel: 'eye', score: 0.7, inverse: false, type: 'vertex' },
        { index: 13, name: '怒り', nameEn: '', panel: 'eyebrow', score: 1, inverse: false, type: 'group' },
      ],
    },
  };
  const smilePlan = buildEmotionPlan(fake, 'smile');
  check('smile 组合：eye 笑い + mouth 首项微笑（不吃にやり）+ eyebrow にこり + 腮红照れ 0.32（不吃 inverse）',
    smilePlan.available && smilePlan.entries.map((e) => e.index).join(',') === '1,2,4,5'
    && Math.abs(smilePlan.entries.find((e) => e.index === 5).weight - 0.32) < 1e-9,
    fmt(smilePlan.entries));
  const surprisePlan = buildEmotionPlan(fake, 'surprise');
  check('surprised 组合：びっくり L/R 单侧 morph 自动成对 + 张嘴 mouth.a 0.72',
    surprisePlan.available && surprisePlan.entries.map((e) => e.index).join(',') === '7,8,9'
    && Math.abs(surprisePlan.entries.find((e) => e.index === 9).weight - 0.72) < 1e-9,
    fmt(surprisePlan.entries));
  const angryPlan = buildEmotionPlan(fake, 'angry');
  check('angry 组合：组 morph 睨み 已覆盖左右时，不再拉入睨みL/睨みR 子项；保留 eyebrow 怒り',
    angryPlan.available && angryPlan.entries.map((e) => e.index).join(',') === '10,13',
    fmt(angryPlan.entries));
  check('主语义组缺失时不用腮红/张嘴等辅组冒充：只有 blush 的模型 setEmotion("smile") 计划不可用',
    buildEmotionPlan({ detail: { blush: fake.detail.blush } }, 'smile').available === false
    && buildEmotionPlan({ detail: { smile: fake.detail.smile } }, 'smile').available === true, '');
}

// ────────────────────────────── 5. 真实夹具覆盖率台架 ──────────────────────────────

function walkPmx(dir, acc) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return acc;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkPmx(full, acc);
    else if (/\.pmx$/i.test(entry.name)) acc.push(full);
  }
  return acc;
}

function pad(value, width) {
  const text = String(value);
  let visual = 0;
  for (const ch of text) visual += /[\u1100-\uffff]/.test(ch) ? 2 : 1;
  return text + ' '.repeat(Math.max(1, width - visual));
}

function runCoverage(root, records) {
  const lines = [];
  const push = (line = '') => lines.push(line);
  push('MMD 通用适配层 · 覆盖率台架（mmd-standard v' + MMD_STANDARD_VERSION + '）');
  push('扫描根目录：' + root + (process.env.ZIYAN_MMD_DIR ? '（ZIYAN_MMD_DIR 覆盖）' : ''));
  push('生成时间：' + new Date().toISOString());
  push('');

  const characters = records.filter((r) => r.parsed && r.bones >= 20);
  const props = records.filter((r) => r.parsed && r.bones < 20);
  const errors = records.filter((r) => !r.parsed);
  push(`文件：${records.length}，解析成功 ${records.length - errors.length}，解析失败 ${errors.length}，`
    + `角色模型（≥20 骨）${characters.length}，道具/非角色 ${props.length}`);
  push('');
  const header = pad('模型', 42) + pad('骨', 5) + pad('morph', 6) + pad('语义解析', 12)
    + pad('关键骨', 8) + pad('结构回退', 10) + pad('blink', 6) + pad('mouth', 6) + pad('blush', 6);
  push(header);
  push('─'.repeat(header.length));
  for (const rec of records) {
    let line = pad(rec.file, 42);
    if (!rec.parsed) {
      line += pad('—', 5) + pad('—', 6) + pad('解析失败', 12) + pad('—', 8) + pad('—', 10) + pad('—', 6) + pad('—', 6) + '—';
      push(line);
      continue;
    }
    line += pad(rec.bones, 5) + pad(rec.morphs, 6)
      + pad(`${rec.resolved}/${rec.targets}`, 12)
      + pad(`${rec.keyHits}/${rec.keyTotal}`, 8)
      + pad(`${rec.structuralKeyHits}/${rec.keyTotal}`, 10)
      + pad(rec.blink ? 'Y' : '-', 6)
      + pad(rec.mouth ? 'Y' : '-', 6)
      + pad(rec.blush ? 'Y' : '-', 6);
    push(line);
  }
  push('');
  push('汇总（只统计角色模型）：');
  if (characters.length) {
    const keyHit = characters.reduce((s, r) => s + r.keyHits, 0);
    const keyTotal = characters.reduce((s, r) => s + r.keyTotal, 0);
    const blink = characters.filter((r) => r.blink).length;
    const mouth = characters.filter((r) => r.mouth).length;
    const blush = characters.filter((r) => r.blush).length;
    const strKey = characters.reduce((s, r) => s + r.structuralKeyHits, 0);
    const semantics = characters.reduce((s, r) => s + r.resolved, 0);
    const targets = characters.reduce((s, r) => s + r.targets, 0);
    push(`  关键骨命中率      ${keyHit}/${keyTotal} = ${(keyHit / keyTotal * 100).toFixed(2)}%（闸门 ≥90%）`);
    push(`  结构回退命中率    ${strKey}/${keyTotal} = ${(strKey / keyTotal * 100).toFixed(2)}%（闸门 ≥90%，骨名全部打码）`);
    push(`  blink 命中率      ${blink}/${characters.length} = ${(blink / characters.length * 100).toFixed(2)}%（闸门 ≥70%）`);
    push(`  mouth 命中率      ${mouth}/${characters.length} = ${(mouth / characters.length * 100).toFixed(2)}%（参考）`);
    push(`  blush 命中率      ${blush}/${characters.length} = ${(blush / characters.length * 100).toFixed(2)}%（参考）`);
    push(`  语义解析覆盖率    ${semantics}/${targets} = ${(semantics / targets * 100).toFixed(2)}%（含缺骨语义，仅供参考）`);
  } else {
    push('  （没有角色模型）');
  }
  if (errors.length) {
    push('');
    push('解析失败（夹具本身损坏，非适配层问题）：');
    for (const rec of errors) push(`  - ${rec.file}：${rec.error}`);
  }
  if (props.length) {
    push('');
    push('道具/非角色（<20 骨，不参与关键骨闸门）：' + props.map((r) => `${r.file}(${r.bones} 骨)`).join('、'));
  }
  const coveragePath = path.join(ENGINE_ROOT, '_scratch', 'mmd-coverage.txt');
  try {
    fs.mkdirSync(path.dirname(coveragePath), { recursive: true });
    fs.writeFileSync(coveragePath, lines.join('\n') + '\n', 'utf8');
    push('');
    push('已落盘：' + coveragePath);
  } catch (err) {
    push('');
    push('落盘失败：' + (err && err.message ? err.message : err));
  }
  return { text: lines.join('\n'), path: coveragePath };
}

function testRealFixtures() {
  section('5. 真实夹具覆盖率台架');
  const root = process.env.ZIYAN_MMD_DIR || '_fixtures/mmd/模型\\人物';
  const files = walkPmx(root, []);
  if (!files.length) {
    console.log(`  [跳过] 夹具目录不存在或没有 PMX：${root}（第 5/6 段整套跳过）`);
    check('夹具缺失：路径检查生效（跳过而不失败）', true);
    return { skipped: true, files: 0, characters: 0 };
  }
  check(`夹具目录里找到 PMX（≥15 个）：${files.length}`, files.length >= 15, `实际 ${files.length}`);

  const records = [];
  for (const file of files) {
    const rec = { file: path.relative(root, file), parsed: false };
    try {
      const bytes = fs.readFileSync(file);
      const doc = parsePmx(bytes, { label: file });
      const all = resolveAll(doc);
      const ex = resolveExpressions(doc);
      const stripped = {
        ...doc,
        bones: doc.bones.map((b, i) => ({ ...b, name: `bone_${i}`, nameEn: '' })),
      };
      const structural = resolveAll(stripped, { fuzzy: false });
      rec.parsed = true;
      rec.bones = doc.bones.length;
      rec.morphs = doc.morphs.length;
      rec.targets = all.stats.targets;
      rec.resolved = all.stats.resolved;
      rec.keyHits = all.stats.keyHits;
      rec.keyTotal = all.stats.keyTotal;
      rec.structuralKeyHits = structural.stats.keyHits;
      rec.blink = ex.semantic.blink.length > 0 || ex.semantic.wink.length > 0;
      rec.mouth = ex.semantic.mouth.length > 0 || ex.semantic['mouth.a'].length > 0;
      rec.blush = ex.semantic.blush.length > 0;
      rec.emotionPlans = Object.fromEntries(MMD_EMOTIONS.map((name) => [name, buildEmotionPlan(ex, name)]));
      rec.doc = doc;
      rec.all = all;
      rec.ex = ex;
      rec.structural = structural;
      rec.info = getStandardInfo(doc);
    } catch (err) {
      rec.error = err && err.message ? err.message : String(err);
    }
    records.push(rec);
  }

  const parsed = records.filter((r) => r.parsed);
  check('解析成功的 PMX ≥ 18 个', parsed.length >= 18, `实际 ${parsed.length}`);
  const parseErrors = records.filter((r) => !r.parsed);
  check('解析失败 ≤ 3 个（损坏夹具如实记录）', parseErrors.length <= 3, `实际 ${parseErrors.length}：${parseErrors.map((r) => r.file).join('、')}`);

  const characters = parsed.filter((r) => r.bones >= 20);
  check('角色模型（≥20 骨）≥ 15 个', characters.length >= 15, `实际 ${characters.length}`);
  const props = parsed.filter((r) => r.bones < 20);
  check('道具/非角色模型被单独统计', props.length >= 1, `实际 ${props.length}`);

  // 每个角色模型逐项断言
  let keyHitSum = 0;
  let keyTotalSum = 0;
  let structuralSum = 0;
  let blinkHits = 0;
  let mouthHits = 0;
  let blushHits = 0;
  for (const rec of characters) {
    keyHitSum += rec.keyHits;
    keyTotalSum += rec.keyTotal;
    structuralSum += rec.structuralKeyHits;
    if (rec.blink) blinkHits++;
    if (rec.mouth) mouthHits++;
    if (rec.blush) blushHits++;
    eq(`${rec.file}：关键骨 ≥5/6`, rec.keyHits >= 5, true);
    eq(`${rec.file}：blink 命中`, rec.blink, true);
    eq(`${rec.file}：mouth 命中`, rec.mouth, true);
    eq(`${rec.file}：结构回退关键骨 ≥5/6`, rec.structuralKeyHits >= 5, true);
    eq(`${rec.file}：语义索引无越界`, Object.values(rec.all.map).every((e) => e.index >= 0 && e.index < rec.bones), true);
    eq(`${rec.file}：归一化高度有限`, Number.isFinite(rec.info.height) && rec.info.height > 0, true);
    eq(`${rec.file}：骨长表无 NaN`, Array.from(rec.info.boneLengths).every(Number.isFinite), true);
    eq(`${rec.file}：blink 组名可读（非空索引）`, rec.ex.detail.blink.length > 0, true);
    eq(`${rec.file}：情绪计划覆盖 9 个规范名`, Object.keys(rec.emotionPlans).length, 9);
    eq(`${rec.file}：blink 情绪计划可用 ⇔ 该模型 blink 语义组非空`, rec.emotionPlans.blink.available, rec.ex.semantic.blink.length > 0);
    eq(`${rec.file}：情绪计划 entries 索引有效（无 morph 时不生成条目）`,
      Object.values(rec.emotionPlans).every((p) => p && p.entries.every((e) => e.index >= 0 && e.index < rec.morphs)), true);
  }
  check('关键骨总命中率 ≥90%（硬闸门）', keyHitSum / keyTotalSum >= 0.9, `${keyHitSum}/${keyTotalSum} = ${(keyHitSum / keyTotalSum * 100).toFixed(2)}%`);
  check('结构回退关键骨命中率 ≥90%（硬闸门）', structuralSum / keyTotalSum >= 0.9, `${structuralSum}/${keyTotalSum} = ${(structuralSum / keyTotalSum * 100).toFixed(2)}%`);
  check('blink 命中率 ≥70%（硬闸门）', blinkHits / characters.length >= 0.7, `${blinkHits}/${characters.length} = ${(blinkHits / characters.length * 100).toFixed(2)}%`);
  check('mouth 命中率 ≥70%（参考）', mouthHits / characters.length >= 0.7, `${mouthHits}/${characters.length}`);
  check('blush 命中率 ≥50%（参考）', blushHits / characters.length >= 0.5, `${blushHits}/${characters.length}`);
  eq('关键骨总数 = 角色模型数 × 6', keyTotalSum, characters.length * KEY_SEMANTICS.length);
  eq('结构回退也跑过全部角色模型', characters.every((r) => r.structural.stats.keyTotal === KEY_SEMANTICS.length), true);

  // 三个代表模型的逐骨断言（真实数据，不依赖结构回退）
  const samples = [
    { match: /HK416/i, label: 'HK416' },
    { match: /Noelle/i, label: 'Noelle' },
    { match: /TDA Snowflake Haku/i, label: 'TDA Haku' },
  ];
  for (const sample of samples) {
    const rec = characters.find((r) => sample.match.test(r.file));
    if (!check(`代表模型存在：${sample.label}`, Boolean(rec), '夹具里没找到')) continue;
    for (const id of KEY_SEMANTICS) {
      const entry = rec.all.map[id];
      eq(`${sample.label}：${id} 命中`, Boolean(entry), true);
      if (entry) eq(`${sample.label}：${id} 走名字解析`, entry.via !== 'structure', true);
    }
  }

  // 落盘覆盖率表
  const coverage = runCoverage(root, records);
  check('覆盖率表已落盘 _scratch/mmd-coverage.txt', fs.existsSync(coverage.path), coverage.path);
  check('覆盖率表包含关键骨命中率', coverage.text.includes('关键骨命中率'), true);
  check('覆盖率表包含结构回退命中率', coverage.text.includes('结构回退命中率'), true);
  check('覆盖率表包含 blink 命中率', coverage.text.includes('blink 命中率'), true);

  console.log('\n  ── 覆盖率摘要（完整表见 _scratch/mmd-coverage.txt）──');
  for (const line of coverage.text.split('\n').filter((l) => l.includes('命中率') || l.startsWith('文件：'))) {
    console.log('  ' + line.trim());
  }

  return { skipped: false, files: files.length, characters: characters.length };
}

// ────────────────────────────── 6. 端到端：同一套归一化参数驱动三个模型 ──────────────────────────────

/** 只做呼吸：センター 上抬 + 上半身俯仰（振幅都按高度百分比/角度） */
function applyBreathing(adapter, info, phase) {
  const defaults = info.defaults;
  const breath = Math.sin(phase * Math.PI * 2 / defaults.breathing.periodSec);
  const centerDy = percentOfHeight(info, defaults.breathing.centerLiftPercent) * breath;
  const bone = (id) => {
    const resolved = adapter.resolveBone(id);
    return resolved ? resolved.index : -1;
  };
  const center = bone('center');
  if (center >= 0) adapter.setBone(center, { translation: [0, centerDy, 0] });
  const upperBody = bone('upperBody');
  if (upperBody >= 0) adapter.setBone(upperBody, { rotation: [defaults.breathing.chestPitchDeg * breath, 0, 0] });
}

/** 用归一化参数摆待机姿势：呼吸（センター 上抬 + 上半身俯仰）+ 重心摆 + 头微动 */
function applyIdle(adapter, info, phase) {
  const defaults = info.defaults;
  const breath = Math.sin(phase * Math.PI * 2 / defaults.breathing.periodSec);
  const sway = Math.sin(phase * Math.PI * 2 / defaults.sway.periodSec);
  const head = Math.sin(phase * Math.PI * 2 / defaults.headMotion.periodSec);
  const centerDy = percentOfHeight(info, defaults.breathing.centerLiftPercent) * breath;
  const centerDx = percentOfHeight(info, defaults.sway.centerShiftPercent) * sway;
  // 语义 id → 骨骼索引（setBone 接受索引；这样同一份驱动代码对任意模型成立）
  const bone = (id) => {
    const resolved = adapter.resolveBone(id);
    return resolved ? resolved.index : -1;
  };
  const center = bone('center');
  if (center >= 0) adapter.setBone(center, { translation: [centerDx, centerDy, 0] });
  const upperBody = bone('upperBody');
  if (upperBody >= 0) adapter.setBone(upperBody, { rotation: [defaults.breathing.chestPitchDeg * breath, 0, 0] });
  const neck = bone('neck');
  if (neck >= 0) adapter.setBone(neck, { rotation: [defaults.headMotion.pitchDeg * head, 0, 0] });
  const headBone = bone('head');
  if (headBone >= 0) {
    adapter.setBone(headBone, {
      rotation: [0, defaults.headMotion.yawDeg * head, defaults.headMotion.rollDeg * sway],
    });
  }
  const armL = bone('arm.L');
  if (armL >= 0) adapter.setBone(armL, { rotation: [0, 0, 1.5 * breath] });
  const armR = bone('arm.R');
  if (armR >= 0) adapter.setBone(armR, { rotation: [0, 0, -1.5 * breath] });
}

function diffStats(a, b) {
  let moved = 0;
  let max = 0;
  let nan = 0;
  for (let i = 0; i < a.length; i++) {
    if (!Number.isFinite(a[i]) || !Number.isFinite(b[i])) { nan++; continue; }
    const d = Math.abs(a[i] - b[i]);
    if (d > 1e-6) moved++;
    if (d > max) max = d;
  }
  return { moved, max, nan };
}

async function testEndToEnd() {
  section('6. 端到端：同一套归一化参数驱动 HK416 / Noelle / TDA Haku');
  const root = process.env.ZIYAN_MMD_DIR || '_fixtures/mmd/模型\\人物';
  const samples = [
    { label: 'HK416', file: path.join(root, 'HK416_Upload_0127', 'HK416_V081.pmx') },
    { label: 'Noelle', file: path.join(root, 'Genshin impact Noelle 原神诺艾尔 模型', 'Noelle.pmx') },
    { label: 'TDA Haku', file: path.join(root, 'TDA Snowflake Haku', 'TDA Snowflake Haku.Pmx') },
  ];
  const available = samples.filter((sample) => fs.existsSync(sample.file));
  if (!available.length) {
    console.log('  [跳过] 三个代表模型夹具都不存在（第 6 段整套跳过）');
    check('夹具缺失：端到端路径检查生效（跳过而不失败）', true);
    return;
  }
  let ran = 0;
  for (const sample of samples) {
    if (!fs.existsSync(sample.file)) {
      console.log(`  [跳过] ${sample.label}：夹具不存在 ${sample.file}`);
      continue;
    }
    ran++;
    const bytes = fs.readFileSync(sample.file);
    const adapter = new PmxAdapter();
    await adapter.load({ source: bytes, baseDir: path.dirname(sample.file) });

    // 接线：三个方法都有值
    const info = adapter.getStandardInfo();
    eq(`${sample.label}：getStandardInfo 高度 > 0`, info && info.height > 0, true);
    eq(`${sample.label}：关键骨 6/6`, info.coverage.keyHits, 6);
    eq(`${sample.label}：resolveBone(center) 与字典一致`, adapter.resolveBone('center').index, info.keyBones.center.index);
    eq(`${sample.label}：resolveBone(arm.L) 与字典一致`, adapter.resolveBone('arm.L').index, adapter.resolveBone('左腕').index);
    eq(`${sample.label}：resolveBone(未知) → null`, adapter.resolveBone('没有这个骨'), null);
    const ex = adapter.resolveExpressions();
    eq(`${sample.label}：resolveExpressions 与模块缓存同对象`, ex, resolveExpressions(adapter.model));
    eq(`${sample.label}：blink morph 存在`, ex.semantic.blink.length > 0, true);
    eq(`${sample.label}：眨眼 morph 索引有效`, ex.semantic.blink.every((i) => i >= 0 && i < adapter.morphState.count), true);

    // 归一化振幅：同一套「高度百分比」在三种尺度上给出不同绝对位移，但比例一致
    const lift = percentOfHeight(info, info.defaults.breathing.centerLiftPercent);
    near(`${sample.label}：呼吸振幅 = 高度 × 0.20%`, lift, info.height * 0.002, 1e-12);

    // 待机 + 眨眼：先只呼吸（检查振幅按高度百分比、不会抽搐），再叠加重心/头/手臂
    const bind = adapter.getBindPositions();
    adapter.resetBones();
    adapter.clearMorphs();
    applyBreathing(adapter, info, 0.35);
    adapter.update(16, {});
    const breathPos = adapter.getSkinnedPositions();
    const breathDiff = diffStats(breathPos, bind);
    check(`${sample.label}：呼吸驱动后顶点有位移`, breathDiff.moved > 0, `moved=${breathDiff.moved}`);
    check(`${sample.label}：呼吸驱动后无 NaN/Infinity`, breathDiff.nan === 0, `nan=${breathDiff.nan}`);
    within(`${sample.label}：呼吸位移 ≤ 高度 1%（不抽搐）`, breathDiff.max, 1e-6, info.height * 0.01);

    adapter.resetBones();
    adapter.clearMorphs();
    applyIdle(adapter, info, 0.35);
    adapter.update(16, {});
    const idle = adapter.getSkinnedPositions();
    const idleDiff = diffStats(idle, bind);
    check(`${sample.label}：完整待机驱动后顶点有位移`, idleDiff.moved > 0, `moved=${idleDiff.moved}`);
    check(`${sample.label}：完整待机后无 NaN/Infinity`, idleDiff.nan === 0, `nan=${idleDiff.nan}`);
    within(`${sample.label}：完整待机位移 ≤ 高度 3%（含头发摆动）`, idleDiff.max, 1e-6, info.height * 0.03);

    const blinkIndex = ex.semantic.blink[0];
    adapter.applyMorph(blinkIndex, 1);
    adapter.update(16, {});
    const blink = adapter.getSkinnedPositions();
    const blinkDiff = diffStats(blink, idle);
    check(`${sample.label}：眨眼 morph 引起顶点位移`, blinkDiff.moved > 0, `moved=${blinkDiff.moved}`);
    check(`${sample.label}：眨眼后无 NaN`, blinkDiff.nan === 0, `nan=${blinkDiff.nan}`);

    // 复位
    adapter.resetBones();
    adapter.clearMorphs();
    adapter.update(16, {});
    const reset = adapter.getSkinnedPositions();
    const resetDiff = diffStats(reset, bind);
    within(`${sample.label}：复位后回到绑定姿势`, resetDiff.max, 0, 1e-4);
    eq(`${sample.label}：复位后无 NaN`, resetDiff.nan, 0);
    adapter.dispose();
  }
  check(`端到端至少跑了 1 个真实模型（实际 ${ran}）`, ran >= 1, '一个夹具都没有');
}

// ────────────────────────────── 7. VmdPlayer 用字典替换骨名映射 ──────────────────────────────

/** 少量日文字符的 Shift-JIS 字节（VMD 骨名/表情名是 Shift-JIS） */
const SJIS = {
  左腕: [0x8d, 0xb6, 0x98, 0x72],
  まばたき: [0x82, 0xdc, 0x82, 0xce, 0x82, 0xbd, 0x82, 0xab],
};

function buildMiniVmd(boneName, morphName) {
  const parts = [];
  const header = Buffer.alloc(30, 0);
  Buffer.from('Vocaloid Motion Data 0002', 'latin1').copy(header, 0);
  parts.push(header);
  parts.push(Buffer.alloc(20, 0)); // 模型名
  const u32 = (value) => {
    const buf = Buffer.alloc(4);
    buf.writeUInt32LE(value, 0);
    return buf;
  };
  parts.push(u32(1)); // 骨骼帧
  const bone = Buffer.alloc(111);
  const boneBytes = Buffer.from(SJIS[boneName] || Buffer.from(boneName, 'latin1'));
  boneBytes.copy(bone, 0);
  bone.writeUInt32LE(0, 15);
  bone.writeFloatLE(0, 19);
  bone.writeFloatLE(0, 23);
  bone.writeFloatLE(0, 27);
  bone.writeFloatLE(0, 31);
  bone.writeFloatLE(0, 35);
  bone.writeFloatLE(0, 39);
  bone.writeFloatLE(1, 43);
  for (let k = 0; k < 64; k++) bone[47 + k] = 20;
  parts.push(bone);
  parts.push(u32(1)); // 表情帧
  const morph = Buffer.alloc(23);
  const morphBytes = Buffer.from(SJIS[morphName] || Buffer.from(morphName, 'latin1'));
  morphBytes.copy(morph, 0);
  morph.writeUInt32LE(0, 15);
  morph.writeFloatLE(1, 19);
  parts.push(morph);
  parts.push(u32(0)); // 相机
  parts.push(u32(0)); // 灯光
  parts.push(u32(0)); // 自阴影
  parts.push(u32(0)); // IK
  return Uint8Array.from(Buffer.concat(parts));
}

async function testVmdIntegration() {
  section('7. buildVmdAliasMap + VmdPlayer：字典替换内置骨名映射');
  const doc = parseSynthetic(buildSkeletonPmxFromNames(JP_NAMES));
  const aliasMap = buildVmdAliasMap(doc);
  check('buildVmdAliasMap 返回 Map', aliasMap instanceof Map, true);
  check('别名表规模 > 30', aliasMap.size > 30, `实际 ${aliasMap.size}`);
  eq('别名表：左腕 → 左腕骨索引', aliasMap.get('左腕'), doc.bones.findIndex((b) => b.name === '左腕'));
  eq('别名表：上半身 → 上半身索引', aliasMap.get('上半身'), doc.bones.findIndex((b) => b.name === '上半身'));
  eq('别名表：センター → センター索引', aliasMap.get('センター'), doc.bones.findIndex((b) => b.name === 'センター'));

  // 英文命名的模型：VMD 用日文标准名也能驱动
  const enDoc = parseSynthetic(buildSkeletonPmxFromNames(EN_NAMES));
  const enAlias = buildVmdAliasMap(enDoc);
  const enArm = enDoc.bones.findIndex((b) => b.name === 'Arm_L');
  eq('英文模型：日文 VMD 名 左腕 → LeftArm 索引', enAlias.get('左腕'), enArm);
  eq('英文模型：日文 VMD 名 センター → Center 索引', enAlias.get('センター'), enDoc.bones.findIndex((b) => b.name === 'Center'));

  // 真正喂给 VmdPlayer（模型带一个 まばたき 顶点 morph）
  const vmdBones = SKELETON_TEMPLATE.map((t, i) => ({
    name: JP_NAMES[t.key] || t.key,
    pos: t.pos,
    parent: t.parent === -1 ? -1 : SKELETON_TEMPLATE.findIndex((x) => x.key === t.parent),
  }));
  const vmdPmx = buildSyntheticPmx({
    bones: vmdBones,
    vertices: SKELETON_VERTICES,
    faces: SKELETON_FACES,
    morphs: [{ name: 'まばたき', nameEn: 'blink', type: 1, panel: 'eye', entries: [{ vertex: 6, d: [0, -0.1, 0] }] }],
  });
  const adapter = new PmxAdapter();
  await adapter.load({ source: vmdPmx });
  const player = new VmdPlayer(adapter, { boneAlias: aliasMap, warn: false });
  player.load(buildMiniVmd('左腕', 'まばたき'));
  const armIndex = adapter.resolveBone('arm.L').index;
  eq('VmdPlayer：VMD 左腕 轨道映射到 arm.L 索引', player.boneMap[0], armIndex);
  eq('VmdPlayer：VMD まばたき 轨道映射到 blink morph', player.morphMap[0], adapter.resolveExpressions().semantic.blink[0]);
  eq('VmdPlayer：骨名匹配率 100%', player.boneStats.matchRate, 1);
  eq('VmdPlayer：表情匹配率 100%', player.morphStats.matchRate, 1);
  eq('VmdPlayer：播放不抛错', (() => { try { player.play(); return true; } catch (_) { return false; } })(), true);
  player.stop();
  adapter.dispose();
}

// ────────────────────────────── main ──────────────────────────────

async function main() {
  const started = Date.now();
  console.log('自研引擎 · MMD 通用适配层（MMD 标准骨名语义字典 + 表情分类 + 结构回退 + 归一化）');
  console.log(`  node ${process.version} · 零第三方依赖 · 夹具只读（_fixtures/mmd/模型\\人物，ZIYAN_MMD_DIR 可覆盖）`);
  console.log(`  字典 v${MMD_STANDARD_VERSION}：${BONE_SEMANTIC_COUNT} 条基础语义 / ${BONE_TARGET_COUNT} 个解析目标（含左右展开）`);

  testDictionary();
  testNameResolution();
  testStructuralFallback();
  testExpressions();
  testRealFixtures();
  await testEndToEnd();
  await testVmdIntegration();

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const elapsed = Date.now() - started;
  console.log('\n──────────────────────────────────────────────');
  console.log(`结果：${passed} 通过 / ${failed} 失败（共 ${results.length} 条断言，耗时 ${elapsed} ms）`);
  if (failed === 0) {
    console.log('全绿：任意 PMX 的名字解析 + 结构回退 + 表情语义 + 归一化驱动链路成立 ✔');
  } else {
    console.log('存在失败断言，请查看上面 ✘ 行：');
    for (const r of results.filter((item) => !item.ok)) console.log(`  - ${r.label}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('\n测试进程异常退出：');
  console.error(err);
  process.exitCode = 1;
});
