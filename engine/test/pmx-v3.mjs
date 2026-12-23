#!/usr/bin/env node
/**
 * 自研引擎 · PMX v3 烘焙文件（rig / expressions / materials / idle / report）无头测试
 *
 * 跑法：
 *   cd engine
 *   node test/pmx-v3.mjs
 *
 * 数据来源：`_fixtures/cards` 的三张 v3 卡（ZIP，只读；缺卡直接失败，和 motion.mjs 一样）：
 *   pmx_hk416_v3.lcard / pmx_clukay_v3.lcard / pmx_noelle_v3.lcard
 *
 * 覆盖（对应 docs/PACKER_HANDOFF.md §3–§7 与 docs/CARDSTUDIO_HANDOFF_2.1.md §7）：
 *   1) 读取卡内 manifest.contents.anim + 四个烘焙文件 + report.json
 *   2) rig.json → 语义骨：resolveBone()/getStandardInfo() 走烘焙表（与运行时推断逐项一致，
 *      低置信映射不生效；不需要再做运行时结构推断）
 *   3) expressions.json → 语义组 → morph：listExpressions()/setExpression()/resolveExpressions()
 *      以烘焙为准（blink / mouth 的 baked 结果严格多于运行时分类器；clukay 的 mouth 运行时为空）
 *   4) materials.json → 默认**不**自动隐藏（hidePatterns / hiddenByDefault 必须显式
 *      applyBakedMaterialHints() 才生效）；显式模式下 matched 与打包器一致
 *   5) idle.json → 烘焙待机：采样值与关键帧独立对拍（translation / rotation / blink）、循环回绕、
 *      loop=false 播完 0.35s 淡出回绑定姿势、首尾不闭合的 loop=true 自动降级为不循环
 *   6) report.json → 只进诊断（getBakedInfo().report），不参与渲染
 *   7) 无烘焙文件 → 回退现有运行时推断 / 程序化待机（行为不变）
 *
 * 断言逐条打印；任何一条失败，进程 exit code = 1。
 */
import fs from 'node:fs';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { PmxAdapter } from '../src/adapters/pmx.js';
import {
  resolveAll,
  resolveBoneInModel,
  KEY_SEMANTICS,
} from '../src/anim/mmd-standard.js';
import {
  resolveExpressions,
  EXPRESSION_GROUPS,
} from '../src/anim/mmd-expression.js';

// ─────────────────────────────── 断言小工具 ───────────────────────────────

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
  console.log(`  ${ok ? '✔' : '✘'} ${label}${ok ? '' : `    → ${detail}`}`);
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

// ─────────────────────────────── 最小 ZIP 读取器（只读 lcard）───────────────────────────────

function readZipIndex(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  let eocd = -1;
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是 ZIP：找不到 EOCD（end of central directory）');
  const entryCount = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let i = 0; i < entryCount; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error(`中央目录项 ${i} 签名不对`);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    if (compSize === 0xffffffff || uncompSize === 0xffffffff) throw new Error(`ZIP64 条目暂不支持：${i}`);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    entries.set(name, { method, compSize, uncompSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { buf, entries };
}

function readZipEntry(zip, name) {
  const entry = zip.entries.get(name);
  if (!entry) return null;
  const buf = zip.buf;
  if (buf.readUInt32LE(entry.localOffset) !== 0x04034b50) throw new Error(`本地文件头签名不对：${name}`);
  const nameLen = buf.readUInt16LE(entry.localOffset + 26);
  const extraLen = buf.readUInt16LE(entry.localOffset + 28);
  const start = entry.localOffset + 30 + nameLen + extraLen;
  const raw = buf.subarray(start, start + entry.compSize);
  if (entry.method === 0) return Buffer.from(raw);
  if (entry.method === 8) return inflateRawSync(raw);
  throw new Error(`不支持的 ZIP 压缩方法 ${entry.method}：${name}`);
}

// ─────────────────────────────── 测试辅助（角度 / 合成 VMD）───────────────────────────────

function quatAngleDeg(rotArray, index) {
  const w = Math.abs(rotArray[index * 4 + 3]);
  return (2 * Math.acos(Math.min(1, w)) * 180) / Math.PI;
}

const VMD_BONE_FRAME_BYTES = 15 + 4 + 12 + 16 + 64;
function vmdNameField(bytes, width) {
  const out = Buffer.alloc(width, 0);
  Buffer.from(bytes).copy(out, 0, 0, Math.min(width, bytes.length));
  return out;
}

/**
 * 合成最小 VMD：`センター` 位移 0→1.5→0 + `頭` 绕 Z 转 20°（Shift-JIS 名，三张卡通用；
 * VmdPlayer 的映射按 PMX 精确名 / 通用名匹配，故不依赖模型有 ASCII nameEn）。
 */
function buildBakedVmd() {
  const SJIS_CENTER = [0x83, 0x5A, 0x83, 0x93, 0x83, 0x5E, 0x81, 0x5B];
  const SJIS_HEAD = [0x93, 0xAA];
  const parts = [];
  const head = Buffer.alloc(30, 0);
  Buffer.from('Vocaloid Motion Data 0002', 'latin1').copy(head, 0);
  parts.push(head);
  parts.push(vmdNameField([0x69, 0x64, 0x6c, 0x65], 20));
  const frames = [
    { name: SJIS_CENTER, frame: 0, pos: [0, 0, 0] },
    { name: SJIS_CENTER, frame: 30, pos: [0, 1.5, 0] },
    { name: SJIS_CENTER, frame: 60, pos: [0, 0, 0] },
    { name: SJIS_HEAD, frame: 0, rot: [0, 0, 0, 1] },
    { name: SJIS_HEAD, frame: 30, rot: [0, 0, Math.sin(Math.PI / 18), Math.cos(Math.PI / 18)] },
  ];
  const count = Buffer.alloc(4);
  count.writeUInt32LE(frames.length, 0);
  parts.push(count);
  for (const f of frames) {
    const buf = Buffer.alloc(VMD_BONE_FRAME_BYTES);
    vmdNameField(f.name, 15).copy(buf, 0);
    buf.writeUInt32LE(f.frame >>> 0, 15);
    const pos = f.pos || [0, 0, 0];
    for (let k = 0; k < 3; k++) buf.writeFloatLE(pos[k], 19 + k * 4);
    const rot = f.rot || [0, 0, 0, 1];
    for (let k = 0; k < 4; k++) buf.writeFloatLE(rot[k], 31 + k * 4);
    for (let k = 0; k < 64; k++) buf[47 + k] = 20;
    parts.push(buf);
  }
  const morphCount = Buffer.alloc(4);
  morphCount.writeUInt32LE(0, 0);
  parts.push(morphCount);
  for (let i = 0; i < 4; i++) {
    const zero = Buffer.alloc(4);
    zero.writeUInt32LE(0, 0);
    parts.push(zero);
  }
  return Uint8Array.from(Buffer.concat(parts));
}

// ─────────────────────────────── 独立参考实现（对拍用）───────────────────────────────

function refLinear(keys, t, comps) {
  const n = keys.length;
  if (t <= keys[0][0]) return keys[0].slice(1, 1 + comps);
  if (t >= keys[n - 1][0]) return keys[n - 1].slice(1, 1 + comps);
  let i = 0;
  while (i < n - 2 && keys[i + 1][0] <= t) i++;
  const a = keys[i];
  const b = keys[i + 1];
  const u = (t - a[0]) / (b[0] - a[0]);
  const out = [];
  for (let c = 0; c < comps; c++) out.push(a[c + 1] + (b[c + 1] - a[c + 1]) * u);
  return out;
}

function refSlerp(a, b, t) {
  let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const bb = b.slice();
  if (dot < 0) {
    for (let i = 0; i < 4; i++) bb[i] = -bb[i];
    dot = -dot;
  }
  if (dot > 0.9995) {
    const out = [];
    for (let i = 0; i < 4; i++) out.push(a[i] + (bb[i] - a[i]) * t);
    const len = Math.hypot(...out) || 1;
    return out.map((v) => v / len);
  }
  const theta = Math.acos(Math.min(1, dot));
  const sin = Math.sin(theta);
  const wa = Math.sin((1 - t) * theta) / sin;
  const wb = Math.sin(t * theta) / sin;
  const out = [];
  for (let i = 0; i < 4; i++) out.push(a[i] * wa + bb[i] * wb);
  const len = Math.hypot(...out) || 1;
  return out.map((v) => v / len);
}

function refQuat(keys, t) {
  const n = keys.length;
  if (t <= keys[0][0]) return keys[0].slice(1, 5);
  if (t >= keys[n - 1][0]) return keys[n - 1].slice(1, 5);
  let i = 0;
  while (i < n - 2 && keys[i + 1][0] <= t) i++;
  const a = keys[i];
  const b = keys[i + 1];
  const u = (t - a[0]) / (b[0] - a[0]);
  return refSlerp(a.slice(1, 5), b.slice(1, 5), u);
}

function maxAbsRoundTrip(arr) {
  let m = 0;
  for (let i = 0; i < arr.length; i++) if (Number.isFinite(arr[i])) m = Math.max(m, Math.abs(arr[i]));
  return m;
}

// ─────────────────────────────── 三张 v3 卡 ───────────────────────────────

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CARD_DIR = process.env.LIVETTS_CARDS || path.join(ROOT, '_fixtures', 'cards');
const CARD_NAMES = ['pmx_hk416_v3', 'pmx_clukay_v3', 'pmx_noelle_v3'];
const TOL = 1e-4;

const cards = [];
for (const name of CARD_NAMES) {
  const file = path.join(CARD_DIR, `${name}.lcard`);
  if (!fs.existsSync(file)) {
    console.error(`\n✘ 找不到 v3 卡夹具：${file}`);
    process.exit(1);
  }
  const zip = readZipIndex(fs.readFileSync(file));
  const readJson = (entry) => {
    const buf = readZipEntry(zip, entry);
    if (!buf) throw new Error(`${name}: 卡内缺少 ${entry}`);
    return JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, ''));
  };
  const manifest = readJson('manifest.json');
  const anim = manifest.contents.anim;
  const card = {
    name,
    zip,
    manifest,
    anim,
    pmx: readZipEntry(zip, anim.model),
    rig: readJson(anim.rig),
    expressions: readJson(anim.expressions),
    materials: readJson(anim.materials),
    idle: readJson(anim.idleBaked),
    report: readJson('report.json'),
  };
  cards.push(card);
}

// ══════════════════════════════════════════════════════════════════════════════
section('1. v3 卡结构与 manifest');
// ══════════════════════════════════════════════════════════════════════════════

for (const card of cards) {
  const a = card.anim;
  eq(`${card.name}: manifest version=3`, card.manifest.version, 3);
  eq(`${card.name}: anim.type=pmx`, a.type, 'pmx');
  const fields = ['model', 'rig', 'expressions', 'materials', 'idleBaked'];
  const missing = fields.filter((f) => typeof a[f] !== 'string' || !a[f] || !card.zip.entries.has(a[f]));
  check(`${card.name}: anim 的 model/rig/expressions/materials/idleBaked 都在卡里`, missing.length === 0,
    'missing=' + missing.join(','));
  check(`${card.name}: report.json 在卡里且含 counts/coverage/textures/sdef/warnings`,
    !!card.report.counts && !!card.report.coverage && !!card.report.textures
    && typeof card.report.sdef === 'boolean' && Array.isArray(card.report.warnings),
    'keys=' + Object.keys(card.report).join(','));
  check(`${card.name}: 四个烘焙文件 version=1`,
    card.rig.version === 1 && card.expressions.version === 1
    && card.materials.version === 1 && card.idle.version === 1,
    `rig=${card.rig.version} expr=${card.expressions.version} mat=${card.materials.version} idle=${card.idle.version}`);
}

// ══════════════════════════════════════════════════════════════════════════════
section('2. rig.json → 语义骨（resolveBone / getStandardInfo 走烘焙表）');
// ══════════════════════════════════════════════════════════════════════════════

for (const card of cards) {
  const adapter = new PmxAdapter({});
  await adapter.load({
    source: card.pmx,
    baked: {
      rig: card.rig,
      expressions: card.expressions,
      materials: card.materials,
      idle: card.idle,
      report: card.report,
    },
  });
  const rig = card.rig;
  const model = adapter.model;
  const runtime = resolveAll(model);
  const resolvedIds = [];
  const lowOrNegative = [];
  for (const id of Object.keys(rig.bones)) {
    const index = rig.bones[id];
    const conf = (rig.confidence && rig.confidence[id]) || 'high';
    if (index >= 0 && conf !== 'low') resolvedIds.push(id);
    else lowOrNegative.push(id);
  }
  let matched = 0;
  const mismatched = [];
  for (const id of resolvedIds) {
    const hit = adapter.resolveBone(id);
    if (hit && hit.index === rig.bones[id] && hit.via === 'baked-rig') matched++;
    else mismatched.push(id);
  }
  check(`${card.name}: resolveBone 对 ${resolvedIds.length} 条烘焙语义全部命中（via=baked-rig）`,
    matched === resolvedIds.length, `mismatch=${mismatched.slice(0, 6).join(',')}`);
  const badNeg = [];
  for (const id of lowOrNegative) {
    if (adapter.resolveBone(id) !== null) badNeg.push(id);
  }
  check(`${card.name}: 低置信 / -1 映射运行时不生效（${lowOrNegative.length} 条）`, badNeg.length === 0,
    'leaked=' + badNeg.join(','));
  // 与运行时推断逐项一致（烘焙是运行时的子集：低置信项被拿掉）
  let runtimeSame = 0;
  const runtimeDiff = [];
  for (const id of resolvedIds) {
    const r = runtime.map[id];
    if (r && r.index === rig.bones[id]) runtimeSame++;
    else runtimeDiff.push(id + ':' + (r ? r.index : '-1') + '/' + rig.bones[id]);
  }
  check(`${card.name}: 烘焙语义骨与运行时推断结果一致（${resolvedIds.length}/${resolvedIds.length}）`,
    runtimeSame === resolvedIds.length, 'diff=' + runtimeDiff.slice(0, 6).join(','));
  check(`${card.name}: 运行时推断解出的语义数 ≥ 烘焙（低置信项被烘焙排除）`,
    runtime.stats.resolved >= resolvedIds.length,
    `runtime=${runtime.stats.resolved} baked=${resolvedIds.length}`);
  // 别名（日文）→ 仍走烘焙表
  const headId = 'head';
  const aliasHead = adapter.resolveBone('頭');
  check(`${card.name}: 别名 '頭' 解析到烘焙 head（${rig.bones[headId]}）`,
    aliasHead !== null && aliasHead.index === rig.bones[headId] && aliasHead.via === 'baked-rig');
  const std = adapter.getStandardInfo();
  eq(`${card.name}: getStandardInfo().source = baked-rig`, std.source, 'baked-rig');
  near(`${card.name}: 高度取 rig.modelHeight`, std.height, rig.modelHeight, 1e-3);
  eq(`${card.name}: 关键骨 6/6`, std.coverage.keyHits, KEY_SEMANTICS.length);
  check(`${card.name}: keyBones 与 rig.bones 对齐`,
    KEY_SEMANTICS.every((id) => {
      const k = std.keyBones[id];
      return k && k.index === rig.bones[id];
    }),
    'keyBones=' + JSON.stringify(Object.fromEntries(KEY_SEMANTICS.map((id) => [id, std.keyBones[id] && std.keyBones[id].index]))));
  const amps = rig.normalizedAmplitudes || {};
  if (Number.isFinite(amps.breath)) {
    near(`${card.name}: normalizedAmplitudes.breath → defaults.breathing.centerLiftPercent`,
      std.defaults.breathing.centerLiftPercent, amps.breath * 100, 1e-9);
  }
  const baked = adapter.getBakedInfo();
  check(`${card.name}: getBakedInfo().rig.present + resolved 计数`,
    baked.rig.present === true && baked.rig.resolved === resolvedIds.length
    && baked.rig.total === Object.keys(rig.bones).length,
    `resolved=${baked.rig.resolved}/${baked.rig.total}`);

  // ── 3. expressions.json ──
  const expr = card.expressions;
  const list = adapter.listExpressions();
  let groupOk = 0;
  const groupBad = [];
  for (const g of Object.keys(expr.groups)) {
    const got = list.filter((e) => e.group === g).map((e) => e.index);
    if (JSON.stringify(got) === JSON.stringify(expr.groups[g])) groupOk++;
    else groupBad.push(g + ':' + JSON.stringify(got));
  }
  check(`${card.name}: listExpressions 每个烘焙语义组与 expressions.json 完全一致（${Object.keys(expr.groups).length} 组）`,
    groupOk === Object.keys(expr.groups).length, groupBad.slice(0, 4).join(' '));
  const rtExpr = resolveExpressions(model);
  let supersetOk = true;
  const supersetBad = [];
  for (const g of Object.keys(expr.groups)) {
    const bakedIdx = expr.groups[g];
    const runtimeIdx = rtExpr.semantic[g] || [];
    for (const idx of runtimeIdx) {
      if (!bakedIdx.includes(idx)) {
        supersetOk = false;
        supersetBad.push(g + ':' + idx);
      }
    }
  }
  check(`${card.name}: 烘焙表情组 ⊇ 运行时分类结果（blink/mouth 等）`, supersetOk,
    'runtime-only=' + supersetBad.slice(0, 6).join(','));
  check(`${card.name}: 烘焙 blink / mouth 都比运行时多（打包器补齐了运行时漏掉的 morph）`,
    expr.groups.blink.length > (rtExpr.semantic.blink || []).length
    && expr.groups.mouth.length > (rtExpr.semantic.mouth || []).length,
    `blink ${expr.groups.blink.length}/${(rtExpr.semantic.blink || []).length} mouth ${expr.groups.mouth.length}/${(rtExpr.semantic.mouth || []).length}`);
  const blinkFirst = expr.groups.blink[0];
  const resolveBlink = adapter.resolveExpressionName('blink');
  check(`${card.name}: resolveExpressionName('blink') → 烘焙首选 morph ${blinkFirst}`,
    resolveBlink !== null && resolveBlink.index === blinkFirst && resolveBlink.group === 'blink');
  const summary = adapter.getExpressionSummary();
  let summaryOk = true;
  for (const g of Object.keys(expr.groups)) {
    if (!expr.groups[g].length) continue;
    const first = summary.groups[g];
    const wantTier = (expr.confidence && expr.confidence[g]) || 'high';
    if (!first || first.index !== expr.groups[g][0] || first.tier !== wantTier) summaryOk = false;
  }
  check(`${card.name}: getExpressionSummary 首选项与 tier 对齐 expressions.json`, summaryOk);
  const setBlink = adapter.setExpression('blink', 1);
  const wBlink = adapter.morphState.weights[blinkFirst];
  check(`${card.name}: setExpression('blink') 权重写入 baked 首选 morph`,
    setBlink === true && Math.abs(wBlink - 1) < 1e-6, `set=${setBlink} weight=${wBlink}`);
  const mouthFirst = expr.groups.mouth[0];
  const setMouth = adapter.setExpression('mouth', 0.4);
  check(`${card.name}: setExpression('mouth') 生效（运行时推断${(rtExpr.semantic.mouth || []).length === 0 ? '为空' : '偏少'}，烘焙补齐）`,
    setMouth === true && Math.abs(adapter.morphState.weights[mouthFirst] - 0.4) < 1e-6,
    `set=${setMouth} weight=${adapter.morphState.weights[mouthFirst]}`);
  const resetOk = adapter.resetExpression('mouth') && adapter.resetExpression('blink');
  check(`${card.name}: resetExpression 清掉烘焙设置的权重`,
    resetOk && adapter.morphState.weights[mouthFirst] === 0 && adapter.morphState.weights[blinkFirst] === 0);
  check(`${card.name}: resolveExpressions().semantic.blink 走烘焙结果`,
    JSON.stringify(adapter.resolveExpressions().semantic.blink) === JSON.stringify(expr.groups.blink));
  check(`${card.name}: listExpressions 条数 = 烘焙 9 组内条目 + 运行时兜底组条目（>= 烘焙条目）`,
    list.length >= expr.groups.blink.length + expr.groups.mouth.length
    + expr.groups.blush.length + expr.groups.smile.length + expr.groups.angry.length
    + expr.groups.sad.length + expr.groups.tear.length + expr.groups.sweat.length + expr.groups.shadow.length,
    'list=' + list.length);

  // ── 4. materials.json（默认不自动隐藏；显式模式才生效）──
  const mat = card.materials;
  const before = adapter.getMaterialList();
  check(`${card.name}: load 后默认不自动隐藏（${before.length} 个材质全部 visible）`,
    before.every((m) => m.visible === true) && before.length === mat.items.length,
    `visible=${before.filter((m) => m.visible).length}/${before.length} items=${mat.items.length}`);
  const bm = adapter.getBakedInfo().materials;
  check(`${card.name}: getBakedInfo().materials 与 materials.json 对齐（items/hidePatterns/matchedHidden）`,
    bm.present && bm.items === mat.items.length
    && JSON.stringify(bm.hidePatterns) === JSON.stringify(mat.hidePatterns)
    && bm.matchedHidden === mat.matchedHidden,
    `items=${bm.items} patterns=${JSON.stringify(bm.hidePatterns)} applied=${JSON.stringify(bm.applied)}`);
  const noop = adapter.applyBakedMaterialHints({});
  check(`${card.name}: applyBakedMaterialHints({}) 不改变任何材质`,
    noop.applied === true && noop.hidePatterns === null && noop.hiddenByDefault.length === 0
    && adapter.getMaterialList().every((m) => m.visible === true));
  if (mat.hidePatterns.length > 0) {
    const res = adapter.applyBakedMaterialHints({ hidePatterns: true });
    const after = adapter.getMaterialList();
    check(`${card.name}: 显式 hidePatterns 生效且 matched = 打包器 matchedHidden (${mat.matchedHidden})`,
      res.hidePatterns !== null && res.hidePatterns.matched === mat.matchedHidden
      && after.filter((m) => m.visible).length === before.length - mat.matchedHidden,
      `matched=${res.hidePatterns && res.hidePatterns.matched} visible=${after.filter((m) => m.visible).length}`);
  } else {
    const res = adapter.applyBakedMaterialHints({ hidePatterns: true });
    check(`${card.name}: hidePatterns 为空时显式应用无副作用`, res.hidePatterns === null
      && adapter.getMaterialList().every((m) => m.visible === true));
  }
  const hbd = mat.items.filter((it) => it.hiddenByDefault === true);
  const hbdRes = adapter.applyBakedMaterialHints({ hiddenByDefault: true });
  const afterHbd = adapter.getMaterialList();
  check(`${card.name}: 显式 hiddenByDefault 生效（${hbd.length} 项）`,
    hbdRes.hiddenByDefault.length === hbd.length
    && hbd.every((it) => !afterHbd[it.index] || afterHbd[it.index].visible === false),
    `want=${hbd.map((it) => it.index).join(',')} got=${hbdRes.hiddenByDefault.join(',')}`);
  const wantTransparent = mat.items.filter((it) => it.transparent === true || it.depthHint === 'transparent').length;
  const depthRes = adapter.applyBakedMaterialHints({ depthHints: true });
  check(`${card.name}: 显式 depthHints 统计 = materials.json 的 transparent 数（${wantTransparent}）`,
    depthRes.depthHints.transparent === wantTransparent
    && adapter.getBakedInfo().materials.depthHintActive === true,
    `got=${JSON.stringify(depthRes.depthHints)}`);

  // ── 5. idle.json ──
  adapter.setIdleEnabled(true);
  let info = adapter.getIdleInfo();
  check(`${card.name}: 烘焙待机启用（source=baked）`, info.available && info.enabled && info.source === 'baked',
    `available=${info.available} enabled=${info.enabled} source=${info.source}`);
  eq(`${card.name}: 烘焙待机 loop=true（首尾闭合）`, info.loop, true);
  eq(`${card.name}: 烘焙待机轨道 6 通道 / 3 骨 / 1 morph`,
    `${info.tracks.bones}/${info.tracks.morphs}/${info.tracks.channels}`, '3/1/6');
  check(`${card.name}: 烘焙待机无未解析轨道`,
    info.unresolved.bones.length === 0 && info.unresolved.morphs.length === 0,
    JSON.stringify(info.unresolved));
  // ── 2026-12-17：烘焙 idle 与 IdlePose 共存（restPose/poke/动作池由程序化 overlay 提供）──
  check(`${card.name}: 烘焙待机下 IdlePose 仍创建并处于 overlay（poseSource=baked+procedural）`,
    !!adapter.idle && adapter.idle.overlayMode === true && info.poseSource === 'baked+procedural'
    && !!info.overlay && info.overlay.overlayMode === true && info.overlay.enabled === true,
    `idle=${!!adapter.idle} overlay=${adapter.idle && adapter.idle.overlayMode} poseSource=${info.poseSource}`);
  check(`${card.name}: overlay restPose 启用且找到双臂/前臂（自然站姿将生效）`,
    !!info.overlay && info.overlay.restPose && info.overlay.restPose.enabled === true
    && !!info.overlay.restPose.sides.L && !!info.overlay.restPose.sides.R
    && info.overlay.restPose.sides.L.elbowFound === true
    && info.overlay.restPose.sides.L.appliedDownDeg > 0 && info.overlay.restPose.sides.R.appliedDownDeg > 0,
    JSON.stringify(info.overlay && info.overlay.restPose && info.overlay.restPose.sides));
  eq(`${card.name}: overlay 偶发动作池按配置可用（actions.enabled=true）`, info.overlay.actions.enabled, true);
  // 3 帧 @30fps → t = 0.1s；与关键帧独立对拍
  for (let i = 0; i < 3; i++) adapter.updateAnimation(1 / 30);
  const t01 = adapter.getIdleInfo().time;
  near(`${card.name}: 烘焙待机时间推进 0.1s`, t01, 0.1, 1e-4);
  const centerTrack = card.idle.boneTracks.find((tr) => tr.bone === 'center' && tr.channel === 'translation');
  const headTrack = card.idle.boneTracks.find((tr) => tr.bone === 'head' && tr.channel === 'rotation');
  const upperTrack = card.idle.boneTracks.find((tr) => tr.bone === 'upperBody' && tr.channel === 'rotation');
  const centerIdx = rig.bones.center;
  const headIdx = rig.bones.head;
  const upperIdx = rig.bones.upperBody;
  const armLIdx = rig.bones['arm.L'];
  const armRIdx = rig.bones['arm.R'];
  const wantT = refLinear(centerTrack.keys, t01, 3);
  const gotT = Array.from(adapter.skeleton.localTrans.slice(centerIdx * 3, centerIdx * 3 + 3));
  check(`${card.name}: center 平移采样 = 关键帧独立插值`,
    wantT.every((v, i) => Math.abs(v - gotT[i]) <= TOL),
    `want=${fmt(wantT)} got=${fmt(gotT)}`);
  const wantQ = refQuat(headTrack.keys, t01);
  const gotQ = Array.from(adapter.skeleton.localRot.slice(headIdx * 4, headIdx * 4 + 4));
  check(`${card.name}: head 旋转采样 = 关键帧独立 slerp`,
    wantQ.every((v, i) => Math.abs(v - gotQ[i]) <= 5e-4),
    `want=${fmt(wantQ)} got=${fmt(gotQ)}`);
  const wantUpperQ = refQuat(upperTrack.keys, t01);
  const gotUpperQ = Array.from(adapter.skeleton.localRot.slice(upperIdx * 4, upperIdx * 4 + 4));
  check(`${card.name}: upperBody 旋转采样 = 关键帧独立 slerp（overlay 不写呼吸/重心/头微目标）`,
    wantUpperQ.every((v, i) => Math.abs(v - gotUpperQ[i]) <= 5e-4),
    `want=${fmt(wantUpperQ)} got=${fmt(gotUpperQ)}`);
  // 手臂 restPose 生效：绑定姿势是 A/T 姿态（双臂外张），overlay 应把双臂自然下垂且左右镜像
  const poseInfo = adapter.getIdleInfo();
  const restSideL = poseInfo.overlay.restPose.sides.L;
  const restSideR = poseInfo.overlay.restPose.sides.R;
  const armLDeg = quatAngleDeg(adapter.skeleton.localRot, armLIdx);
  const armRDeg = quatAngleDeg(adapter.skeleton.localRot, armRIdx);
  check(`${card.name}: 烘焙待机下手臂 restPose 生效（自然下垂、左右镜像、不再是绑定 A/T 姿态）`,
    restSideL.appliedDownDeg > 0 && restSideR.appliedDownDeg > 0
    && restSideL.downDeg < 0 && restSideR.downDeg > 0
    && armLDeg >= 12 && armRDeg >= 12 && armLDeg <= 45 && armRDeg <= 45
    && Math.abs(armLDeg - armRDeg) < 0.5
    && poseInfo.overlay.stats.restAngleDeg > 20
    && poseInfo.overlay.stats.boneWrites >= 10,
    `armL=${armLDeg.toFixed(3)} armR=${armRDeg.toFixed(3)} restAngle=${poseInfo.overlay.stats.restAngleDeg} sides=${JSON.stringify({ L: { applied: restSideL.appliedDownDeg, down: restSideL.downDeg }, R: { applied: restSideR.appliedDownDeg, down: restSideR.downDeg } })}`);
  // t≈1.2667s：blink 轨道峰值附近（关键帧 1.26 → 1.0）
  for (let i = 0; i < 35; i++) adapter.updateAnimation(1 / 30);
  const tBlink = adapter.getIdleInfo().time;
  const blinkTrack = card.idle.morphTracks.find((tr) => tr.morph === 'blink');
  const wantBlink = refLinear(blinkTrack.keys, tBlink, 1)[0];
  const gotBlink = adapter.morphState.weights[blinkFirst];
  check(`${card.name}: blink morph 轨道采样（t=${tBlink.toFixed(3)}，期望≈${wantBlink.toFixed(3)}）`,
    Math.abs(wantBlink - gotBlink) <= 0.02, `want=${wantBlink} got=${gotBlink}`);
  eq(`${card.name}: overlay 不写 morph 通道（morphWrites=0；blink 由烘焙轨道独占）`,
    adapter.idle.stats.morphWrites, 0);
  // ── 2026-12-17：烘焙 idle 下 poke('head') 必须工作（ok=1）并叠加在烘焙头旋转上 ──
  const pokeOk = adapter.poke('head');
  const pokeInfo0 = adapter.getPokeInfo();
  let pokeHeadPeak = 0;
  let pokeUpperPeak = 0;
  let pokeCenterPeak = 0;
  for (let i = 0; i < 10; i++) {
    adapter.updateAnimation(1 / 30);
    pokeHeadPeak = Math.max(pokeHeadPeak, quatAngleDeg(adapter.skeleton.localRot, headIdx));
    pokeUpperPeak = Math.max(pokeUpperPeak, quatAngleDeg(adapter.skeleton.localRot, upperIdx));
    pokeCenterPeak = Math.max(pokeCenterPeak,
      Math.abs(adapter.skeleton.localTrans[centerIdx * 3]), Math.abs(adapter.skeleton.localTrans[centerIdx * 3 + 1]));
  }
  check(`${card.name}: 烘焙 idle 下 poke('head') 返回 true（ok=1）并登记到 overlay`,
    pokeOk === true && pokeInfo0.enabled === true && pokeInfo0.stats.events === 1 && adapter.stats.pokeEvents === 1
    && adapter.stats.pokeMissed === 0,
    `ok=${pokeOk} enabled=${pokeInfo0.enabled} events=${pokeInfo0.stats.events} adapterEvents=${adapter.stats.pokeEvents} missed=${adapter.stats.pokeMissed}`);
  check(`${card.name}: 烘焙 idle 下 poke 点头生效且受控（head 峰值 > 烘焙最大 2.34° 且 ≤ 16°；upperBody/center 受控）`,
    pokeHeadPeak > 3 && pokeHeadPeak <= 16 && pokeUpperPeak <= 16
    && pokeCenterPeak <= adapter.idle.height * 0.012 + 0.08 + 1e-3,
    `headPeak=${pokeHeadPeak.toFixed(3)} upperPeak=${pokeUpperPeak.toFixed(3)} centerPeak=${pokeCenterPeak.toFixed(4)}`);
  // 继续跑过 4s：循环回绕、无 NaN
  let maxLoopHead = 0;
  let maxLoopUpper = 0;
  let maxLoopCenter = 0;
  let loopNan = false;
  for (let i = 0; i < 100; i++) {
    adapter.updateAnimation(1 / 30);
    maxLoopHead = Math.max(maxLoopHead, quatAngleDeg(adapter.skeleton.localRot, headIdx));
    maxLoopUpper = Math.max(maxLoopUpper, quatAngleDeg(adapter.skeleton.localRot, upperIdx));
    maxLoopCenter = Math.max(maxLoopCenter,
      Math.abs(adapter.skeleton.localTrans[centerIdx * 3]), Math.abs(adapter.skeleton.localTrans[centerIdx * 3 + 1]));
    if (!Number.isFinite(maxLoopHead + maxLoopUpper + maxLoopCenter)) loopNan = true;
  }
  info = adapter.getIdleInfo();
  check(`${card.name}: 烘焙待机循环回绕 ≥1 次且仍在播`,
    adapter.stats.bakedIdleLoops >= 1 && info.mode === 'play' && info.enabled === true,
    `loops=${adapter.stats.bakedIdleLoops} mode=${info.mode}`);
  check(`${card.name}: 循环 5s 后骨骼/权重无 NaN`,
    Number.isFinite(maxAbsRoundTrip(adapter.skeleton.localRot))
    && Number.isFinite(maxAbsRoundTrip(adapter.skeleton.localTrans))
    && Array.from(adapter.skeleton.localRot).every((v) => Number.isFinite(v))
    && Array.from(adapter.morphState.weights).every((v) => Number.isFinite(v)) && loopNan === false);
  let bakedMaxTrans = 0;
  for (const tr of card.idle.boneTracks) {
    if (tr.channel !== 'translation') continue;
    for (const kk of tr.keys) {
      for (let cc = 1; cc <= 3; cc++) bakedMaxTrans = Math.max(bakedMaxTrans, Math.abs(kk[cc]));
    }
  }
  check(`${card.name}: 烘焙+overlay 头/身角度与位移受控（peak head/upper ≤ 16°；overlay 动态角 ≤ 12°；center ≤ 烘焙峰值+1.2% 高）`,
    maxLoopHead <= 16 && maxLoopUpper <= 16
    && info.overlay.stats.maxAngleDeg <= 12 + 1e-6
    && maxLoopCenter <= bakedMaxTrans + adapter.idle.height * 0.012 + 1e-3,
    `headPeak=${maxLoopHead.toFixed(3)} upperPeak=${maxLoopUpper.toFixed(3)} overlayMaxAngle=${info.overlay.stats.maxAngleDeg} centerPeak=${maxLoopCenter.toFixed(4)} limit=${(bakedMaxTrans + adapter.idle.height * 0.012).toFixed(4)}`);
  // ── 2026-12-17：VMD 让位（烘焙 idle 与 overlay 一起暂停/交还；stopVmd 后自动恢复）──
  const vmdBytes = buildBakedVmd();
  const vmdP = adapter.playVmd(vmdBytes, { warn: false, autoPlay: false });
  vmdP.play({ loop: false });
  adapter.updateAnimation(1 / 30);
  adapter.updateAnimation(1 / 30);
  const vmdCenterY = adapter.skeleton.localTrans[centerIdx * 3 + 1];
  const vmdHeadDeg = quatAngleDeg(adapter.skeleton.localRot, headIdx);
  const vmdArmDeg = quatAngleDeg(adapter.skeleton.localRot, armLIdx);
  check(`${card.name}: VMD 让位：烘焙 idle + IdlePose overlay 都暂停/交还骨骼，VMD 决定 center/head`,
    vmdP.boneStats.matched === 2 && vmdP.boneStats.tracks === 2
    && adapter.idlePausedByVmd === true && adapter._bakedIdle.enabled === false && adapter.idle.enabled === false
    && Math.abs(vmdCenterY - 0.1) < 2e-3 && Math.abs(vmdHeadDeg - 1.334) < 0.05
    && vmdArmDeg < 0.01,
    `matched=${vmdP.boneStats.matched}/${vmdP.boneStats.tracks} paused=${adapter.idlePausedByVmd} centerY=${vmdCenterY} head=${vmdHeadDeg} arm=${vmdArmDeg}`);
  adapter.stopVmd();
  adapter.updateAnimation(1 / 30);
  adapter.updateAnimation(1 / 30);
  const vmdResumeArm = quatAngleDeg(adapter.skeleton.localRot, armLIdx);
  const vmdResumeCenterY = adapter.skeleton.localTrans[centerIdx * 3 + 1];
  check(`${card.name}: stopVmd 后烘焙 idle 与 overlay 自动恢复（手臂站姿回来、烘焙时间从 0 重排）`,
    adapter.idlePausedByVmd === false && adapter._bakedIdle.enabled === true && adapter.idle.enabled === true
    && vmdResumeArm > 8 && Math.abs(vmdResumeArm - armLDeg) < 0.5
    && Math.abs(vmdResumeCenterY) < 0.2 && adapter.getIdleInfo().time < 0.2,
    `paused=${adapter.idlePausedByVmd} arm=${vmdResumeArm} rest=${armLDeg} centerY=${vmdResumeCenterY} t=${adapter.getIdleInfo().time}`);
  // 关闭待机 → 交还绑定姿势
  adapter.setIdleEnabled(false);
  const afterOffT = Array.from(adapter.skeleton.localTrans.slice(centerIdx * 3, centerIdx * 3 + 3));
  check(`${card.name}: setIdleEnabled(false) 交还绑定姿势（平移归零 / 权重归零）`,
    afterOffT.every((v) => Math.abs(v) < 1e-7) && adapter.morphState.weights[blinkFirst] === 0
    && adapter.stats.bakedIdleReleases >= 1,
    `trans=${fmt(afterOffT)} blinkW=${adapter.morphState.weights[blinkFirst]} releases=${adapter.stats.bakedIdleReleases}`);
  const offHeadDeg = quatAngleDeg(adapter.skeleton.localRot, headIdx);
  const offUpperDeg = quatAngleDeg(adapter.skeleton.localRot, upperIdx);
  const offArmLDeg = quatAngleDeg(adapter.skeleton.localRot, armLIdx);
  const offArmRDeg = quatAngleDeg(adapter.skeleton.localRot, armRIdx);
  check(`${card.name}: setIdleEnabled(false) 同时交还烘焙通道与站姿/触碰骨（head/upperBody/双臂/center 旋转 = 0）`,
    offHeadDeg < 1e-6 && offUpperDeg < 1e-6 && offArmLDeg < 1e-6 && offArmRDeg < 1e-6
    && Math.abs(adapter.skeleton.localRot[centerIdx * 4 + 3] - 1) < 1e-6,
    `head=${offHeadDeg} upper=${offUpperDeg} armL=${offArmLDeg} armR=${offArmRDeg}`);
  // report 只进诊断
  const rep = adapter.getBakedInfo().report;
  check(`${card.name}: report.json 进诊断（counts/coverage/sdef/textures.bytesDecoded/warnings）`,
    rep.present && rep.counts.vertices === card.report.counts.vertices
    && rep.coverage.keyBones === card.report.coverage.keyBones
    && rep.sdef === card.report.sdef
    && rep.textures.bytesDecoded === card.report.textures.bytesDecoded
    && rep.warningCount === card.report.warnings.length,
    `counts=${rep.counts && rep.counts.vertices} sdef=${rep.sdef} warnings=${rep.warningCount}`);
  check(`${card.name}: 烘焙 idle 标记进 stats 且数据不被自动隐藏改动`,
    adapter.stats.bakedRig === true && adapter.stats.bakedExpressions === true
    && adapter.stats.bakedMaterials === true && adapter.stats.bakedIdle === true
    && adapter.stats.bakedReport === true);
  await adapter.dispose();

  // ── 6. loop=false / 首尾不闭合 / 字符串形式的 baked ──
  const noLoopIdle = JSON.parse(JSON.stringify(card.idle));
  noLoopIdle.loop = false;
  noLoopIdle.firstFrameClosesLoop = false;
  const a2 = new PmxAdapter({});
  await a2.load({ source: card.pmx, baked: { rig: card.rig, expressions: card.expressions, materials: card.materials, idle: noLoopIdle } });
  a2.setIdleEnabled(true);
  for (let i = 0; i < 121; i++) a2.updateAnimation(1 / 30);
  const midInfo = a2.getIdleInfo();
  const midMode = midInfo.mode;
  for (let i = 0; i < 20; i++) a2.updateAnimation(1 / 30);
  const endInfo = a2.getIdleInfo();
  const endT = Array.from(a2.skeleton.localTrans.slice(centerIdx * 3, centerIdx * 3 + 3));
  const endRot = Array.from(a2.skeleton.localRot.slice(headIdx * 4, headIdx * 4 + 4));
  check(`${card.name}: loop=false → 播到末尾进入淡出，0.35s 后停住（mode=done，不重播）`,
    midMode === 'fade' && endInfo.mode === 'done' && endInfo.enabled === true
    && a2.stats.bakedIdleFades >= 1 && a2.stats.bakedIdleLoops === 0,
    `mid=${midMode} end=${endInfo.mode} fades=${a2.stats.bakedIdleFades} loops=${a2.stats.bakedIdleLoops}`);
  check(`${card.name}: 淡出结束回到绑定姿势（center 平移 0 / head 旋转单位四元数）`,
    endT.every((v) => Math.abs(v) < 1e-6)
    && Math.abs(endRot[0]) < 1e-6 && Math.abs(endRot[1]) < 1e-6 && Math.abs(endRot[2]) < 1e-6
    && Math.abs(Math.abs(endRot[3]) - 1) < 1e-6,
    `trans=${fmt(endT)} rot=${fmt(endRot)}`);
  // 宿主每帧再 setIdleEnabled(true) 也不应重播
  a2.setIdleEnabled(true);
  a2.updateAnimation(1 / 30);
  check(`${card.name}: 淡出后重复 setIdleEnabled(true) 不重新起舞`, a2.getIdleInfo().mode === 'done');
  await a2.dispose();

  // 首尾不闭合的 loop=true → 自动降级为不循环
  const badSeamIdle = JSON.parse(JSON.stringify(card.idle));
  const bt = badSeamIdle.boneTracks.find((tr) => tr.bone === 'center' && tr.channel === 'translation');
  bt.keys[bt.keys.length - 1][1] = 0.5;
  const a3 = new PmxAdapter({});
  await a3.load({ source: card.pmx, baked: { rig: card.rig, expressions: card.expressions, idle: badSeamIdle } });
  const seamInfo = a3.getIdleInfo();
  check(`${card.name}: loop=true 但首尾差 0.5 → 降级为不循环（safety policy）`,
    seamInfo.requestedLoop === true && seamInfo.loop === false && seamInfo.seamMaxDiff >= 0.49
    && a3.model.warnings.some((w) => w.includes('baked idle 首尾差')),
    `loop=${seamInfo.loop} seam=${seamInfo.seamMaxDiff}`);
  await a3.dispose();

  // 烘焙 JSON 以字符串传入（App 侧 PmxLoader 就是读文本注入）
  const a4 = new PmxAdapter({});
  await a4.load({
    source: card.pmx,
    baked: {
      rig: JSON.stringify(card.rig),
      expressions: JSON.stringify(card.expressions),
      materials: JSON.stringify(card.materials),
      idle: JSON.stringify(card.idle),
      report: JSON.stringify(card.report),
    },
  });
  const sInfo = a4.getBakedInfo();
  check(`${card.name}: baked 的 JSON 字符串形式同样生效（rig/expressions/materials/idle/report）`,
    sInfo.rig.present && sInfo.expressions.present && sInfo.materials.present
    && sInfo.idle.present && sInfo.report.present);
  await a4.dispose();

  // 2026-12-15 审查：idle.json 没有 blink morph 轨道（合法）时，参数总线 eyeBlink 仍必须能驱动
  // decisions 语义组 blink（PACKER_HANDOFF §13：烘焙待机「仍吃参数总线 eyeBlink / mouthOpen」）。
  const noBlinkTrackIdle = JSON.parse(JSON.stringify(card.idle));
  noBlinkTrackIdle.morphTracks = [];
  const a5 = new PmxAdapter({});
  await a5.load({ source: card.pmx, baked: { rig: card.rig, expressions: card.expressions, idle: noBlinkTrackIdle } });
  a5.setIdleEnabled(true);
  for (let i = 0; i < 4; i++) a5.update(16, { eyeBlink: 1, mouthOpen: 0 });
  eq(`${card.name}: 无 blink 轨道 + eyeBlink=1（睁眼）→ blink 权重 0`, a5.morphState.weights[blinkFirst], 0);
  a5.update(16, { eyeBlink: 0, mouthOpen: 0 });
  check(`${card.name}: 无 blink 轨道 + eyeBlink=0（闭眼）→ blink morph 仍被参数总线驱动`,
    a5.morphState.weights[blinkFirst] > 0.5, `weight=${a5.morphState.weights[blinkFirst]}`);
  await a5.dispose();
}

// ══════════════════════════════════════════════════════════════════════════════
section('3. 无烘焙文件 → 回退运行时推断 / 程序化待机（行为不变）');
// ══════════════════════════════════════════════════════════════════════════════

for (const card of cards) {
  const adapter = new PmxAdapter({});
  await adapter.load({ source: card.pmx });
  const model = adapter.model;
  check(`${card.name}: 无 baked → getBakedInfo().present=false`,
    adapter.getBakedInfo().present === false);
  const rtHead = resolveBoneInModel(model, 'head');
  const headHit = adapter.resolveBone('head');
  check(`${card.name}: 无 baked → resolveBone 走运行时推断（head=${rtHead.index}）`,
    headHit !== null && headHit.index === rtHead.index && headHit.via !== 'baked-rig');
  check(`${card.name}: 无 baked → getStandardInfo 不是 baked-rig`,
    adapter.getStandardInfo().source !== 'baked-rig');
  const rtExpr = resolveExpressions(model);
  const list = adapter.listExpressions();
  check(`${card.name}: 无 baked → 表情表与运行时分类器一致（blink 条数 ${(rtExpr.semantic.blink || []).length}）`,
    JSON.stringify(list.filter((e) => e.group === 'blink').map((e) => e.index))
    === JSON.stringify(rtExpr.semantic.blink || []));
  const idle0 = adapter.getIdleInfo();
  check(`${card.name}: 无 baked → 待机未启用时 source=none`, idle0.available === false && idle0.source === 'none');
  adapter.setIdleEnabled(true);
  for (let i = 0; i < 5; i++) adapter.updateAnimation(1 / 30);
  const idle1 = adapter.getIdleInfo();
  check(`${card.name}: 无 baked → 程序化 IdlePose 接管（source=procedural，stats.idleFrames>0）`,
    idle1.available === true && idle1.source === 'procedural'
    && adapter.stats.idleFrames > 0 && adapter.stats.bakedIdle === false,
    `source=${idle1.source} frames=${adapter.stats.idleFrames}`);
  check(`${card.name}: 无 baked → 烘焙待机标志全 false`,
    adapter.stats.bakedRig === false && adapter.stats.bakedExpressions === false
    && adapter.stats.bakedMaterials === false && adapter.stats.bakedIdle === false
    && adapter.stats.bakedReport === false);
  await adapter.dispose();
}

// ══════════════════════════════════════════════════════════════════════════════
section('3b. 同一模型两张 HK416 全尺寸卡等价性：旧 hk416pmx.lcard（运行时推断）vs pmx_hk416_v3.lcard（烘焙）');
// ══════════════════════════════════════════════════════════════════════════════
{
  const legacyFile = path.join(CARD_DIR, 'hk416pmx.lcard');
  const v3hk = cards.find((c) => c.name === 'pmx_hk416_v3');
  check('旧 HK416 全尺寸卡 hk416pmx.lcard 存在', fs.existsSync(legacyFile), legacyFile);
  if (fs.existsSync(legacyFile) && v3hk) {
    const oldZip = readZipIndex(fs.readFileSync(legacyFile));
    const oldManifest = JSON.parse(readZipEntry(oldZip, 'manifest.json').toString('utf8').replace(/^\uFEFF/, ''));
    const oldAnim = oldManifest.contents.anim;
    const oldPmx = readZipEntry(oldZip, oldAnim.model);
    check('旧卡与 v3 卡内的 PMX 字节完全相同（同一模型，差异只在加载路径/烘焙数据）',
      Buffer.compare(oldPmx, v3hk.pmx) === 0, `old=${oldPmx.length} v3=${v3hk.pmx.length}`);
    const legacyExprMap = oldAnim.expressionsMap && typeof oldAnim.expressionsMap === 'object'
      ? oldAnim.expressionsMap : undefined;
    const oldA = new PmxAdapter({ background: null });
    await oldA.load({ source: oldPmx, ...(legacyExprMap ? { expressions: legacyExprMap } : {}) });
    const v3A = new PmxAdapter({ background: null });
    await v3A.load({
      source: v3hk.pmx,
      baked: {
        rig: v3hk.rig, expressions: v3hk.expressions, materials: v3hk.materials,
        idle: v3hk.idle, report: v3hk.report,
      },
    });
    const LEGACY_QUIET = {
      seed: 20261217,
      breathing: { centerLiftPercent: 0, chestLiftPercent: 0, headBobPercent: 0, chestPitchDeg: 0, shoulderLiftDeg: 0 },
      sway: { centerShiftPercent: 0, centerRollDeg: 0, chestRollDeg: 0, shoulderRollDeg: 0, armRollDeg: 0, upperCounterShiftRatio: 0 },
      head: { yawDeg: 0, pitchDeg: 0, rollDeg: 0 },
      headTarget: { enabled: false },
      tilt: { rollDeg: 0, minPeriodSec: 1e9, maxPeriodSec: 1e9 + 1 },
      arm: { swingDeg: 0, elbowBreathDeg: 0 },
      blink: { minPeriodSec: 1e9, maxPeriodSec: 1e9 + 1 },
      look: { enabled: false },
      actions: { enabled: false },
    };
    oldA.setIdleEnabled(true, LEGACY_QUIET);
    v3A.setIdleEnabled(true, { seed: 20261217 });
    oldA.updateAnimation(0); oldA.update(0, {});
    v3A.updateAnimation(0); v3A.update(0, {});
    const oldI = oldA.getIdleInfo();
    const v3I = v3A.getIdleInfo();
    check('旧卡走程序化 source=procedural；v3 卡走 baked+procedural overlay',
      oldI.source === 'procedural' && oldI.restPose.enabled === true
      && v3I.source === 'baked' && v3I.poseSource === 'baked+procedural'
      && v3I.overlay.overlayMode === true,
      `old=${oldI.source}/${oldI.poseSource || '-'} v3=${v3I.source}/${v3I.poseSource}`);
    check('两张卡的 restPose 语义骨/符号/绑定已下沉角/实际下旋角逐项一致（L/R）',
      JSON.stringify(oldI.restPose.sides) === JSON.stringify(v3I.overlay.restPose.sides)
      && oldI.restPose.sides.L.bindDownDeg === 36.4
      && oldI.restPose.sides.L.appliedDownDeg > 20 && oldI.restPose.sides.R.appliedDownDeg > 20,
      `old=${JSON.stringify(oldI.restPose.sides)} v3=${JSON.stringify(v3I.overlay.restPose.sides)}`);
    const armIds = ['shoulder.L', 'shoulder.R', 'arm.L', 'arm.R', 'elbow.L', 'elbow.R'];
    let maxQuatDiff = 0;
    let maxArmAngleDeg = 0;
    for (const id of armIds) {
      const oi = oldA.resolveBone(id);
      const vi = v3A.resolveBone(id);
      if (!oi || !vi) { maxQuatDiff = Infinity; continue; }
      for (let k = 0; k < 4; k++) {
        maxQuatDiff = Math.max(maxQuatDiff, Math.abs(oldA.skeleton.localRot[oi.index * 4 + k] - v3A.skeleton.localRot[vi.index * 4 + k]));
      }
      if (id === 'arm.L' || id === 'arm.R') maxArmAngleDeg = Math.max(maxArmAngleDeg, quatAngleDeg(v3A.skeleton.localRot, vi.index));
    }
    check('同一模型 t=0 自然站姿：旧卡与 v3 卡的肩/上臂/肘局部四元数逐项一致（差 ≤ 1e-6）',
      maxQuatDiff <= 1e-6 && maxArmAngleDeg > 20,
      `maxDiff=${maxQuatDiff} armAngle=${maxArmAngleDeg.toFixed(3)}`);
    const oldEmo = oldA.listEmotions();
    const v3Emo = v3A.listEmotions();
    const emoDigest = (list) => JSON.stringify(list.map((e) => ({
      name: e.name, available: e.available, morphs: e.morphs.map((m) => [m.index, m.group, m.weight]),
    })));
    const emoDiff = [];
    for (let i = 0; i < oldEmo.length; i++) {
      if (emoDigest([oldEmo[i]]) !== emoDigest([v3Emo[i]])) emoDiff.push(oldEmo[i].name);
    }
    check('9 个语义情绪在两卡上的多 morph 组合（索引/组/权重）完全一致',
      oldEmo.length === 9 && emoDiff.length === 0,
      `diff=${emoDiff.join(',')} old=${emoDigest(oldEmo).slice(0, 160)}`);
    check('HK416 双卡：smile=眼笑+口角+眉+腮红，surprised=双目睁大+张嘴，angry/sad 含眉/眼',
      oldEmo.find((e) => e.name === 'smile').morphs.length >= 4
      && oldEmo.find((e) => e.name === 'surprised').morphs.length >= 3
      && oldEmo.find((e) => e.name === 'angry').morphs.some((m) => m.group === 'angry')
      && oldEmo.find((e) => e.name === 'sad').morphs.length >= 3,
      fmt(oldEmo.map((e) => [e.name, e.morphs.map((m) => m.morphName)])));
    // 同一情绪在两张卡上：平滑淡入曲线 + 终态权重一致
    const okOld = oldA.setEmotion('smile', 1, { holdSec: 0.35, smoothSec: 0.1 });
    const okV3 = v3A.setEmotion('smile', 1, { holdSec: 0.35, smoothSec: 0.1 });
    for (let i = 0; i < 9; i++) {
      oldA.updateAnimation(1 / 30); oldA.update(1000 / 30, {});
      v3A.updateAnimation(1 / 30); v3A.update(1000 / 30, {});
    }
    const wOld = oldA.getEmotionInfo();
    const wV3 = v3A.getEmotionInfo();
    let maxMorphDiff = 0;
    for (const m of v3Emo.find((e) => e.name === 'smile').morphs) {
      maxMorphDiff = Math.max(maxMorphDiff, Math.abs(
        (oldA.morphState.weights[m.index] || 0) - (v3A.morphState.weights[m.index] || 0)));
    }
    check('两卡 setEmotion("smile") 均被接受；0.3s 后状态权重与所有 smile morph 权重一致（差 ≤ 1e-6）',
      okOld && okV3 && Math.abs(wOld.weight - wV3.weight) <= 1e-6 && maxMorphDiff <= 1e-6
      && wV3.weight > 0.9 && maxMorphDiff <= 1e-6,
      `w=${wOld.weight}/${wV3.weight} morphDiff=${maxMorphDiff}`);
    // 保持到期后两卡都平滑衰减回 neutral，morph 清零
    for (let i = 0; i < 42; i++) {
      oldA.updateAnimation(1 / 30); oldA.update(1000 / 30, {});
      v3A.updateAnimation(1 / 30); v3A.update(1000 / 30, {});
    }
    const dOld = oldA.getEmotionInfo();
    const dV3 = v3A.getEmotionInfo();
    let residual = 0;
    for (const m of v3Emo.find((e) => e.name === 'smile').morphs) {
      residual = Math.max(residual, Math.abs(v3A.morphState.weights[m.index] || 0));
    }
    check('两卡情绪保持 0.35s 到期后都平滑衰减（1.7s 后权重 < 0.02、current=neutral、morph 残留 < 0.02）',
      dOld.weight < 0.02 && dV3.weight < 0.02 && dV3.current === 'neutral' && residual < 0.02
      && Math.abs(dOld.weight - dV3.weight) < 1e-6,
      `old=${dOld.weight} v3=${dV3.weight} current=${dV3.current} residual=${residual} decays=${dV3.stats.decays}`);
    await oldA.dispose();
    await v3A.dispose();

    // overlay 动作：同一个 wave 作用在旧卡（程序化）与 v3 卡（烘焙+overlay），输出通道与手臂姿势应一致
    const oldC = new PmxAdapter({ background: null });
    await oldC.load({ source: oldPmx });
    oldC.setIdleEnabled(true, { ...LEGACY_QUIET, actions: { enabled: true } });
    const v3C = new PmxAdapter({ background: null });
    await v3C.load({ source: v3hk.pmx, baked: { rig: v3hk.rig, expressions: v3hk.expressions, idle: v3hk.idle } });
    v3C.setIdleEnabled(true, { seed: 20261217 });
    const tOld = oldC.idle.triggerAction('wave');
    const tV3 = v3C.idle.triggerAction('wave');
    oldC.idle._actionDir = 1;
    v3C.idle._actionDir = 1;
    for (let i = 0; i < 39; i++) {
      oldC.updateAnimation(1 / 30); oldC.update(1000 / 30, {});
      v3C.updateAnimation(1 / 30); v3C.update(1000 / 30, {});
    }
    const ao = oldC.idle._actionOut; const av = v3C.idle._actionOut;
    const outKeys = ['yaw', 'pitch', 'roll', 'bodyYaw', 'bodyPitch', 'bodyRoll', 'centerLift', 'centerShift',
      'centerRoll', 'shoulderLift', 'armRaiseL', 'armRaiseR', 'armFwdL', 'armFwdR', 'elbowL', 'elbowR'];
    const outDiff = Math.max(...outKeys.map((k) => Math.abs(ao[k] - av[k])));
    const armLi = v3C.resolveBone('arm.L').index;
    const armRi = v3C.resolveBone('arm.R').index;
    const oldRi = oldC.resolveBone('arm.R').index;
    const armRDeg = quatAngleDeg(v3C.skeleton.localRot, armRi);
    const armLDeg = quatAngleDeg(v3C.skeleton.localRot, armLi);
    let poseDiff = 0;
    for (let k = 0; k < 4; k++) poseDiff = Math.max(poseDiff, Math.abs(
      oldC.skeleton.localRot[oldRi * 4 + k] - v3C.skeleton.localRot[armRi * 4 + k]));
    const v3WaveInfo = v3C.getIdleInfo();
    check('overlay 动作：同一 wave 在旧卡程序化与 v3 烘焙+overlay 上输出通道逐项一致（差 ≤ 1e-6），右臂向外抬起 > 3°、左臂保持站姿角度',
      tOld && tV3 && outDiff <= 1e-6 && armLDeg > 25 && armLDeg - armRDeg > 3
      && poseDiff <= 1e-5 && v3WaveInfo.overlay.stats.maxAngleDeg <= 12 + 1e-6,
      `outDiff=${outDiff} armR=${armRDeg.toFixed(2)} armL=${armLDeg.toFixed(2)} poseDiff=${poseDiff} maxAngle=${v3WaveInfo.overlay.stats.maxAngleDeg}`);
    await oldC.dispose();
    await v3C.dispose();
  }
}

// ══════════════════════════════════════════════════════════════════════════════
section('4. 源码契约：烘焙 idle + IdlePose overlay 接线 / 热路径零分配');
// ══════════════════════════════════════════════════════════════════════════════
{
  const idleSrc = fs.readFileSync(new URL('../src/anim/idle-pose.js', import.meta.url), 'utf8');
  const pmxSrc = fs.readFileSync(new URL('../src/adapters/pmx.js', import.meta.url), 'utf8');
  const oStart = idleSrc.indexOf('  _updateOverlay(dt) {');
  const oMark = idleSrc.indexOf('热路径：推进一帧并把结果写进适配器', oStart);
  const oEnd = oMark > 0 ? idleSrc.lastIndexOf('/**', oMark) : -1;
  const oBody = oStart >= 0 && oEnd > oStart ? idleSrc.slice(oStart, oEnd) : '';
  check('源码定位 _updateOverlay() 成功', oBody.length > 1000, `len=${oBody.length}`);
  const oHits = [/return\s*\{/, /=\s*\{/, /=\s*\[/, /\bnew\s+/, /=>/, /`/]
    .filter((re) => re.test(oBody)).map((re) => re.source);
  eq('_updateOverlay() 热路径无对象/数组字面量/闭包/模板字符串', oHits.length, 0);
  check('idle-pose.js: overlay 只对烘焙骨走 addBonePose 增量，其余骨绝对写；release 在 overlay 不清 morph',
    /this\._overlayAdditive\.has\(index\)/.test(idleSrc)
    && /typeof target\.addBonePose === 'function'/.test(idleSrc)
    && /options\.morphs !== false && this\.overlayMode !== true/.test(idleSrc));
  check('pmx.js: 烘焙分支创建 IdlePose overlay（setOverlayMode(true, p.boneIndices)）并实现零分配 addBonePose',
    /setOverlayMode\(true, p\.boneIndices\)/.test(pmxSrc)
    && /addBonePose\(index, qx, qy, qz, qw, tx = 0, ty = 0, tz = 0\)/.test(pmxSrc)
    && /this\._bakedIdle\) \{[\s\S]*?new IdlePose\(this/.test(pmxSrc));
}

// ─────────────────────────────── 结果 ───────────────────────────────

const passed = results.filter((r) => r.ok).length;
const failed = results.filter((r) => !r.ok);
console.log(`\n──────────────────────────────────────────────`);
console.log(`结果：${passed} 通过 / ${failed.length} 失败（共 ${results.length} 条断言）`);
if (failed.length > 0) {
  for (const f of failed) console.log('  - ' + f.label);
  process.exit(1);
}
console.log('全绿：rig 烘焙语义骨 → expressions 语义组 → materials 显式提示 → idle 关键帧待机 → report 诊断 → 无烘焙回退 ✔');
process.exit(0);
