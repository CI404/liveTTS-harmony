#!/usr/bin/env node
/**
 * 自研引擎 · Live2D **motions + physics + pose** 无头验证。
 *
 * 跑法：
 *   cd engine
 *   node test/motion.mjs
 *
 * 这套测试的立场：
 *   1) **真实文件优先**：hk416 的真实 motion3.json（含贝塞尔段）+ 真实 physics3.json +
 *      真实 model3.json 直接从 `_fixtures/cards\hk416_full.lcard`（ZIP，只读）里读出来，
 *      连 moc3 一起解到临时目录用真 Core 加载，**不是自造数据**；
 *   2) **数值可对照**：四种段类型的取值和「独立实现（解析解 / 高精度二分）」对照；
 *   3) **物理可验证**：阶跃输入下收敛、无 NaN、夹在参数范围内、步长与帧率解耦；
 *   4) **pose 是互斥**：同组里只有一个部件可见，切换时另一个必须是 0，Link 要联动；
 *   5) **适配器集成**：playMotion 后参数与顶点位置真的随时间变、playIdle 没 Idle 组不报错、
 *      setPhysicsEnabled(false) 后物理输出不再更新；
 *   6) 热路径零分配：动起来的时候 `allocStats.hotAllocs` 仍必须是 0。
 *
 * 零第三方依赖（只用 node 内置 zlib 解 ZIP）。任何断言失败 → exit code 1。
 */
import { readFile, writeFile, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { inflateRawSync } from 'node:zlib';

import {
  parseMotion3, describeMotion3, easeSine,
  SEGMENT_LINEAR, SEGMENT_BEZIER, SEGMENT_STEPPED, SEGMENT_INVERSE_STEPPED,
  TARGET_MODEL, TARGET_PARAMETER, TARGET_PART_OPACITY,
} from '../src/anim/motion3.js';
import {
  parsePhysics3, normalizeParameterValue, directionToRadian,
  DEFAULT_PHYSICS_STEP, PHYSICS_TYPE_X, PHYSICS_TYPE_Y, PHYSICS_TYPE_ANGLE,
} from '../src/anim/physics3.js';
import { parsePose3, describePose3 } from '../src/anim/pose3.js';
import { Live2DAdapter, normalizeMotionRefs } from '../src/adapters/live2d.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CORE_PATH = join(ROOT, 'assets', 'live2d-core', 'live2dcubismcore.min.js');
const HIYORI_DIR = join(ROOT, 'assets', 'live2d-hiyori');
const HIYORI_MODEL3 = join(HIYORI_DIR, 'Hiyori.model3.json');
const CARD_DIR = process.env.LIVETTS_CARDS || join(ROOT, '_fixtures', 'cards');
const LCARD = join(CARD_DIR, 'hk416_full.lcard');
const LCARD_FALLBACK = join(CARD_DIR, 'hk416.lcard.zip');

// ────────────────────────────── 断言小工具 ──────────────────────────────

const results = [];

function fmt(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return String(value);
  if (value === undefined) return 'undefined';
  try { return JSON.stringify(value); } catch { return String(value); }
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

// ────────────────────────────── 夹具：mock canvas / 图片 ──────────────────────────────

function createMockCanvas(width = 600, height = 800) {
  return {
    width,
    height,
    getContext() { return null; } // allowNo2d：只要 Core 求值，不需要 Canvas2D
  };
}

function createMockImages(count = 1, size = 2048) {
  return Array.from({ length: count }, (_, i) => ({
    width: size,
    height: size,
    naturalWidth: size,
    naturalHeight: size,
    src: `mock-texture-${i}.png`,
    mock: true,
  }));
}

async function bootAdapter({ model3Path, baseDir, images, bundle = {} } = {}) {
  const adapter = new Live2DAdapter({ live2d: { enabled: true } });
  await adapter.init({ canvas: createMockCanvas(), width: 600, height: 800, dpr: 1, allowNo2d: true });
  await adapter.load({
    corePath: CORE_PATH,
    model3Path,
    baseDir,
    images,
    ...bundle,
  });
  return adapter;
}

// ────────────────────────────── 最小 ZIP 读取器（只读 lcard） ──────────────────────────────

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

function findHk416Prefix(zip) {
  if (zip.entries.has('live2d/hk416.model3.json')) return 'live2d/';
  for (const name of zip.entries.keys()) {
    if (/hk416\.model3\.json$/.test(name)) return name.slice(0, name.length - 'hk416.model3.json'.length);
  }
  return null;
}

// ────────────────────────────── 1. motion3 解析与四种段类型 ──────────────────────────────

/** 合成 motion3：覆盖 Linear / Bezier（等距 x + 非均匀 x）/ Stepped / InverseStepped / 单点 / PartOpacity / Model */
function buildSyntheticMotion() {
  return {
    Version: 3,
    Meta: {
      Duration: 3,
      Fps: 30,
      Loop: true,
      FadeInTime: 0.25,
      FadeOutTime: 0.5,
      CurveCount: 8,
      TotalSegmentCount: 10,
      TotalPointCount: 13,
      UserDataCount: 2,
      TotalUserDataSize: 18,
      AreBeziersRestricted: false,
      UserData: [
        { Time: 0.5, Value: 'half' },
        { Time: 2, Value: 'two' },
      ],
    },
    Curves: [
      // 0) 两段线性：(0,0)→(1,10)→(2,5)
      { Target: 'Parameter', Id: 'LinearA', Segments: [0, 0, SEGMENT_LINEAR, 1, 10, SEGMENT_LINEAR, 2, 5] },
      // 1) 等距 x 的贝塞尔：x 控制点 0,1/3,2/3,1 → x(t)=t（有解析解可对照）
      { Target: 'Parameter', Id: 'BezierEven', Segments: [0, 0, SEGMENT_BEZIER, 1 / 3, 0, 2 / 3, 3, 1, 1] },
      // 2) 非均匀 x 的贝塞尔：只能靠 x→t 反解（测试里用独立高精度二分对照）
      { Target: 'Parameter', Id: 'BezierSkew', Segments: [0, 0, SEGMENT_BEZIER, 0.1, 0.5, 0.6, 0.9, 1, 1] },
      // 3) 两段 Stepped：(0,0)→(1,5)→(2,9)
      { Target: 'Parameter', Id: 'StepD', Segments: [0, 0, SEGMENT_STEPPED, 1, 5, SEGMENT_STEPPED, 2, 9] },
      // 4) 两段 InverseStepped：(0,0)→(1,5)→(2,9)
      { Target: 'Parameter', Id: 'InvStepE', Segments: [0, 0, SEGMENT_INVERSE_STEPPED, 1, 5, SEGMENT_INVERSE_STEPPED, 2, 9] },
      // 5) 只有一个点（没有段）：整条曲线是常量
      { Target: 'Parameter', Id: 'SingleF', Segments: [0, 7] },
      // 6) PartOpacity：官方语义是写同名参数、由 Pose 用来选部件
      { Target: 'PartOpacity', Id: 'PartG', Segments: [0, 0, SEGMENT_LINEAR, 1, 1] },
      // 7) Model 曲线（EyeBlink）：解析出来但不应用（口型/眨眼由参数总线负责）
      { Target: 'Model', Id: 'EyeBlink', Segments: [0, 1, SEGMENT_LINEAR, 1, 0] },
    ],
  };
}

/** 独立的贝塞尔参考实现：200 次二分反解 x(t)，用来验证引擎里的 24 步二分 */
function referenceBezierY(x0, x1, x2, x3, y0, y1, y2, y3, time) {
  const bx = (t) => {
    const u = 1 - t;
    return u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3;
  };
  if (time <= x0) return y0;
  if (time >= x3) return y3;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (bx(mid) < time) lo = mid;
    else hi = mid;
  }
  const t = (lo + hi) / 2;
  const u = 1 - t;
  return u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3;
}

function testMotionParsing() {
  section('1. motion3 解析：Meta / Curves / 四种段类型 / 边界 / 越界语义');
  const json = buildSyntheticMotion();
  const motion = parseMotion3(json, { source: 'synthetic.motion3.json' });

  eq('Version = 3', motion.version, 3);
  eq('Meta.Duration = 3', motion.duration, 3);
  eq('Meta.Loop = true', motion.loop, true);
  eq('Meta.Fps = 30', motion.fps, 30);
  eq('Meta.FadeInTime 被读到（0.25）', motion.fadeInTime, 0.25);
  eq('Meta.FadeOutTime 被读到（0.5）', motion.fadeOutTime, 0.5);
  eq('Meta.AreBeziersRestricted = false', motion.areBeziersRestricted, false);
  eq('曲线数 = 8（以 Curves 实际长度为准）', motion.curveCount, 8);
  eq('declaredCurveCount = 8', motion.declaredCurveCount, 8);
  eq('UserDataCount = 2', motion.userDataCount, 2);
  eq('UserData[0].Value = "half"', motion.userData[0].value, 'half');
  eq('UserData[1].Time = 2', motion.userData[1].time, 2);

  const curve = (i) => motion.curves[i];
  eq('第 0 条曲线 target = Parameter', curve(0).target, TARGET_PARAMETER);
  eq('第 6 条曲线 target = PartOpacity', curve(6).target, TARGET_PART_OPACITY);
  eq('第 6 条曲线 targetName = PartOpacity', curve(6).targetName, 'PartOpacity');
  eq('第 7 条曲线 target = Model', curve(7).target, TARGET_MODEL);
  eq('第 0 条曲线 id = LinearA', curve(0).id, 'LinearA');
  eq('第 0 条曲线 2 段', curve(0).segCount, 2);
  eq('第 1 条曲线 1 段', curve(1).segCount, 1);
  eq('第 5 条曲线 0 段（单点）', curve(5).segCount, 0);

  const d = describeMotion3(motion);
  eq('段类型直方图 linear = 4', d.segmentTypes.linear, 4);
  eq('段类型直方图 bezier = 2', d.segmentTypes.bezier, 2);
  eq('段类型直方图 stepped = 2', d.segmentTypes.stepped, 2);
  eq('段类型直方图 inverseStepped = 2', d.segmentTypes.inverseStepped, 2);
  eq('段类型总数 = 10', d.segmentTypes.linear + d.segmentTypes.bezier + d.segmentTypes.stepped + d.segmentTypes.inverseStepped, 10);
  eq('解析没有 warning', motion.warnings.length, 0);

  // ── Linear ──
  near('Linear 曲线 t=0 → 0', motion.sampleCurve(0, 0), 0);
  near('Linear 曲线 t=0.5 → 5（段内线性）', motion.sampleCurve(0, 0.5), 5);
  near('Linear 曲线 t=1 → 10（段终点）', motion.sampleCurve(0, 1), 10);
  near('Linear 曲线 t=1.5 → 7.5（第二段中点）', motion.sampleCurve(0, 1.5), 7.5);
  near('Linear 曲线 t=2 → 5（末点）', motion.sampleCurve(0, 2), 5);
  near('Linear 曲线 t=99 → 5（末点之后保持末值）', motion.sampleCurve(0, 99), 5);
  near('Linear 曲线 t=-5 → 0（首点之前保持首值）', motion.sampleCurve(0, -5), 0);

  // ── Bezier（等距 x：x(t)=t，有解析解）──
  // y(t) = 3t²(1-t)·3 + t³ = 9t²(1-t) + t³
  const analyticY = (t) => 9 * t * t * (1 - t) + t * t * t;
  for (const t of [0.25, 0.5, 0.75]) {
    near(`Bezier(等距 x) t=${t} 与解析解一致`, motion.sampleCurve(1, t), analyticY(t), 1e-6);
  }
  near('Bezier t=0 → 起点值', motion.sampleCurve(1, 0), 0);
  near('Bezier t=1 → 终点值', motion.sampleCurve(1, 1), 1);
  near('Bezier t=2 → 末点值（越界保持）', motion.sampleCurve(1, 2), 1);

  // ── Bezier（非均匀 x：与独立 200 步二分对照）──
  for (const t of [0.05, 0.2, 0.4, 0.6, 0.8, 0.95]) {
    const ref = referenceBezierY(0, 0.1, 0.6, 1, 0, 0.5, 0.9, 1, t);
    near(`Bezier(非均匀 x) t=${t} 与独立二分参考一致`, motion.sampleCurve(2, t), ref, 1e-5);
  }

  // ── Stepped / InverseStepped ──
  near('Stepped t=0.5 → 段起点值 0（整段保持起点）', motion.sampleCurve(3, 0.5), 0);
  near('Stepped t=0.999 → 仍是 0', motion.sampleCurve(3, 0.999), 0);
  near('Stepped t=1 → 跳到 5（进入第二段）', motion.sampleCurve(3, 1), 5);
  near('Stepped t=1.5 → 5', motion.sampleCurve(3, 1.5), 5);
  near('Stepped t=2 → 末点值 9', motion.sampleCurve(3, 2), 9);
  near('Stepped t=50 → 末点值 9', motion.sampleCurve(3, 50), 9);
  near('InverseStepped t=0.5 → 段终点值 5（一开始就跳）', motion.sampleCurve(4, 0.5), 5);
  near('InverseStepped t=0 → 起点值 0（t=0 不在段内）', motion.sampleCurve(4, 0), 0);
  near('InverseStepped t=1 → 第二段终点值 9', motion.sampleCurve(4, 1), 9);
  near('InverseStepped t=1.5 → 9', motion.sampleCurve(4, 1.5), 9);
  near('InverseStepped t=99 → 末点值 9', motion.sampleCurve(4, 99), 9);

  // ── 单点曲线 ──
  near('单点曲线 t=0 → 7', motion.sampleCurve(5, 0), 7);
  near('单点曲线 t=42 → 7（常量）', motion.sampleCurve(5, 42), 7);

  // ── sampleAll / sampleCurveById ──
  const out = new Float32Array(motion.curveCount);
  eq('sampleAll 返回曲线数 8', motion.sampleAll(1.5, out), 8);
  let sampleAllMismatch = 0;
  for (let i = 0; i < motion.curveCount; i++) {
    if (Math.abs(out[i] - motion.sampleCurve(i, 1.5)) > 1e-12) sampleAllMismatch++;
  }
  eq('sampleAll 每条曲线与 sampleCurve 一致（0 处不匹配）', sampleAllMismatch, 0);
  near('sampleCurveById("LinearA", 1.5) = 7.5', motion.sampleCurveById('LinearA', 1.5), 7.5);
  eq('sampleCurveById 未知 id → undefined', motion.sampleCurveById('NoSuchCurve', 0), undefined);

  // ── 解析错误路径（都要抛可读错误，不能静默产生 NaN）──
  const throwsWith = (label, fn, pattern) => {
    let err = null;
    try { fn(); } catch (e) { err = e; }
    check(label, err instanceof Error && (!pattern || pattern.test(err.message)),
      err ? err.message : '没有抛错');
  };
  throwsWith('非 JSON 字符串抛错', () => parseMotion3('not json'), /合法 JSON/);
  throwsWith('缺 Meta 抛错', () => parseMotion3({ Version: 3, Curves: [] }), /Meta/);
  throwsWith('Curves 不是数组抛错', () => parseMotion3({ Meta: {}, Curves: {} }), /Curves/);
  throwsWith('未知段类型抛错', () => parseMotion3({
    Meta: { Duration: 1 }, Curves: [{ Target: 'Parameter', Id: 'X', Segments: [0, 0, 9, 1, 1] }],
  }), /未知段类型/);
  throwsWith('Bezier 段被截断抛错', () => parseMotion3({
    Meta: { Duration: 1 }, Curves: [{ Target: 'Parameter', Id: 'X', Segments: [0, 0, 1, 0.2, 0.2, 0.5] }],
  }), /截断/);
  throwsWith('首点不是数字抛错', () => parseMotion3({
    Meta: { Duration: 1 }, Curves: [{ Target: 'Parameter', Id: 'X', Segments: [null, 0] }],
  }), /首点/);

  // CurveCount 不一致 → warning（真实文件 hk416_m01 就是 31 vs 30）
  const mismatch = parseMotion3({
    Meta: { Duration: 1, CurveCount: 5 },
    Curves: [{ Target: 'Parameter', Id: 'X', Segments: [0, 0, 0, 1, 1] }],
  });
  check('CurveCount 与实际不一致时记 warning', mismatch.warnings.some((w) => w.includes('不一致')),
    fmt(mismatch.warnings));
  eq('CurveCount 不一致时曲线数以实际为准', mismatch.curveCount, 1);

  // Duration 缺失 → 用最长曲线末点兜底
  const noDuration = parseMotion3({
    Meta: {},
    Curves: [{ Target: 'Parameter', Id: 'X', Segments: [0, 0, 0, 1.5, 1] }],
  });
  near('Duration 缺失时用最长曲线末点兜底（1.5s）', noDuration.duration, 1.5, 1e-9);
  check('Duration 兜底记 warning', noDuration.warnings.some((w) => w.includes('兜底')), fmt(noDuration.warnings));

  const empty = parseMotion3({ Meta: { Duration: 2 } });
  eq('没有 Curves 时曲线数 = 0', empty.curveCount, 0);
  eq('没有 Curves 时 Duration 仍然可读', empty.duration, 2);
}

// ────────────────────────────── 2. 权重合成 / 淡入淡出 / 绑定 ──────────────────────────────

function testMotionBlending() {
  section('2. 动作权重合成：默认值*(1-w) + 动作值*w、PartOpacity 硬切、Model 曲线不应用');

  const json = {
    Meta: { Duration: 1, Loop: false },
    Curves: [
      { Target: 'Parameter', Id: 'PA', Segments: [0, 0, SEGMENT_LINEAR, 1, 4] },
      { Target: 'Parameter', Id: 'PB', Segments: [0, 0, SEGMENT_LINEAR, 1, 8] },
      { Target: 'PartOpacity', Id: 'PC', Segments: [0, 0, SEGMENT_LINEAR, 1, 0.25] },
      { Target: 'Model', Id: 'EyeBlink', Segments: [0, 1, SEGMENT_LINEAR, 1, 0] },
    ],
  };
  const motion = parseMotion3(json);
  const indexById = { PA: 0, PB: 1, PC: 2, EyeBlink: 3 };
  const bindings = motion.bind((id) => indexById[id]);
  eq('绑定：成功 3 条（PA/PB/PC）', bindings.bound, 3);
  eq('绑定：Model 曲线 1 条（不应用）', bindings.modelCurves, 1);
  eq('绑定：missing 0', bindings.missing, 0);
  eq('曲线里 PartOpacity 曲线数 = 1', motion.bindings.partCurves, 1);

  const values = new Float32Array([0, 0, 0, 0]);
  eq('weight=0.5 时写入 3 条曲线', motion.applyTo(values, 1, 0.5), 3);
  near('PA: 0*(1-0.5) + 4*0.5 = 2', values[0], 2);
  near('PB: 0*(1-0.5) + 8*0.5 = 4', values[1], 4);
  near('PC（PartOpacity）不受权重影响，直接写 0.25', values[2], 0.25);
  near('Model 曲线（EyeBlink）没有被写', values[3], 0);

  // base 非 0：验证是「当前值」参与混合（等价于参数默认值写进 base 的情况）
  values[0] = 10;
  motion.applyTo(values, 1, 0.25);
  near('base=10、w=0.25 → 10*0.75 + 4*0.25 = 8.5', values[0], 8.5);

  eq('weight=0 → 一条都不写（返回 0）', motion.applyTo(values, 1, 0), 0);
  near('weight=0 时值保持不变', values[1], 5);
  eq('weight 超过 1 被钳到 1', motion.applyTo(values, 1, 5) > 0, true);
  near('weight>1 时等于 w=1：PA = 4', values[0], 4);

  // easeSine（官方 getEasingSine）
  near('easeSine(0) = 0', easeSine(0), 0);
  near('easeSine(0.5) = 0.5', easeSine(0.5), 0.5, 1e-12);
  near('easeSine(1) = 1', easeSine(1), 1);
  near('easeSine(0.25) = 0.5-0.5cos(π/4)', easeSine(0.25), 0.5 - 0.5 * Math.cos(Math.PI / 4), 1e-12);
  near('easeSine(-1) 被钳到 0', easeSine(-1), 0);
  near('easeSine(2) 被钳到 1', easeSine(2), 1);
  let monotonic = true;
  for (let i = 1; i <= 20; i++) if (easeSine(i / 20) < easeSine((i - 1) / 20) - 1e-12) monotonic = false;
  check('easeSine 在 [0,1] 上单调不减', monotonic);

  // normalizeMotionRefs：三种 model3 写法
  const official = normalizeMotionRefs({ Idle: [{ File: 'motions/a.motion3.json', FadeInTime: 0.5, FadeOutTime: 0.4 }] });
  eq('model3 官方写法：1 个组', official.length, 1);
  eq('model3 官方写法：组名 Idle', official[0].name, 'Idle');
  eq('model3 官方写法：FadeInTime 读到', official[0].entries[0].fadeIn, 0.5);
  eq('model3 官方写法：FadeOutTime 读到', official[0].entries[0].fadeOut, 0.4);
  const inline = normalizeMotionRefs({ Idle: ['motions/x.json'] });
  eq('model3 内联字符串数组：文件名被归一化', inline[0].entries[0].file, 'motions/x.json');
  const single = normalizeMotionRefs({ Idle: { File: 'motions/y.json' } });
  eq('model3 单对象写法：归一化成 1 条', single[0].entries.length, 1);
  const asArray = normalizeMotionRefs([{ File: 'motions/z.json' }]);
  eq('Motions 本身是数组：当成 Idle 组', asArray[0].name, 'Idle');
  const multi = normalizeMotionRefs({ Idle: [{ File: 'a.json' }], TapBody: [{ File: 'b.json' }, 'c.json'] });
  eq('多组顺序保留', multi.map((g) => g.name).join(','), 'Idle,TapBody');
  eq('多组条目数正确', multi[0].entries.length + multi[1].entries.length, 3);
  eq('没有 File 的引用被跳过', normalizeMotionRefs({ Idle: [{ FadeInTime: 1 }] }).length, 0);
  eq('Motions=null 返回空数组', normalizeMotionRefs(null).length, 0);
}

// ────────────────────────────── 3. 真实 hk416 motion3.json（来自 lcard ZIP） ──────────────────────────────

/** hk416 的真实动作文件清单（文件名 → 期望的曲线数/时长；来自文件本身，不是猜的） */
const HK416_MOTIONS = [
  { file: 'hk416.json', curves: 33, duration: 4.17, bezier: 85, linear: 33 },
  { file: 'hk416_m01.motion3.json', curves: 30, duration: 4.7, bezier: 93, linear: 30 },
  { file: 'hk416_m02.motion3.json', curves: 33, duration: 5.93, bezier: 157, linear: 33 },
  { file: 'hk416_m03.motion3.json', curves: 33, duration: 4.2, bezier: 136, linear: 33 },
  { file: 'hk416_m04.motion3.json', curves: 31, duration: 4.43, bezier: 75, linear: 31 },
  { file: 'hk416_m05.motion3.json', curves: 32, duration: 8.57, bezier: 186, linear: 32 },
  { file: 'hk416_m06.motion3.json', curves: 35, duration: 5.37, bezier: 227, linear: 35 },
  { file: 'hk416_m07.motion3.json', curves: 32, duration: 1.9, bezier: 89, linear: 32 },
  { file: 'hk416_m08.motion3.json', curves: 35, duration: 2.1, bezier: 98, linear: 35 },
  { file: 'hk416_m09.motion3.json', curves: 33, duration: 1.6, bezier: 117, linear: 33 },
  { file: 'hk416_talking.motion3.json', curves: 30, duration: 3.167, bezier: 90, linear: 17 },
];

function testRealHk416Motions(hk416) {
  section('3. 真实 hk416 motion3（lcard ZIP）：曲线数 / 参数名 / 贝塞尔数值可对照');
  const { zip, prefix } = hk416;

  const motionEntries = [...zip.entries.keys()].filter((name) => name.startsWith(`${prefix}motions/`) && name.endsWith('.json'));
  eq('ZIP 里有 11 个真实动作文件', motionEntries.length, 11);

  const parsed = [];
  for (const file of HK416_MOTIONS) {
    const text = readZipEntry(zip, `${prefix}motions/${file.file}`);
    check(`读到真实文件 ${file.file}`, !!text, 'ZIP 里没有该条目');
    const motion = parseMotion3(text.toString('utf8'), { source: file.file });
    parsed.push(motion);
    const d = describeMotion3(motion);
    eq(`${file.file}: 曲线数 = ${file.curves}`, d.curveCount, file.curves);
    near(`${file.file}: Duration = ${file.duration}`, d.duration, file.duration, 1e-9);
    eq(`${file.file}: 贝塞尔段 = ${file.bezier}`, d.segmentTypes.bezier, file.bezier);
    eq(`${file.file}: 线性段 = ${file.linear}`, d.segmentTypes.linear, file.linear);
    eq(`${file.file}: 没有 Stepped/InverseStepped 段（真实文件确实没有）`,
      d.segmentTypes.stepped + d.segmentTypes.inverseStepped, 0);
  }

  // Idle 动作用的是 motions/hk416.json（没有 .motion3 后缀）——按内容判断，不看扩展名
  const idle = parsed[0];
  eq('motions/hk416.json 是动作本体（33 条曲线）而不是组清单', idle.curveCount, 33);
  eq('Meta.Loop = true（Idle 是循环动作）', idle.loop, true);
  check('曲线 id 里有 ParamAngleX', idle.curveIndexById.ParamAngleX !== undefined);
  check('曲线 id 里有 ParamEyeLOpen', idle.curveIndexById.ParamEyeLOpen !== undefined);
  check('曲线 id 里有 PartOpacity 目标（PartArmA）',
    idle.curves.some((c) => c.id === 'PartArmA' && c.target === TARGET_PART_OPACITY));
  check('曲线 id 里有 PartOpacity 目标（PartArmB）',
    idle.curves.some((c) => c.id === 'PartArmB' && c.target === TARGET_PART_OPACITY));

  // talking 动作用 Model 目标（EyeBlink）——真实文件里确实存在
  const talking = parsed[parsed.length - 1];
  check('hk416_talking 里有 Model/EyeBlink 曲线',
    talking.curves.some((c) => c.target === TARGET_MODEL && c.id === 'EyeBlink'));
  eq('hk416_talking 的 Model 曲线数 = 1', talking.curves.filter((c) => c.target === TARGET_MODEL).length, 1);

  // 真实贝塞尔段：与独立高精度二分逐点对照
  const angleX = idle.curves.find((c) => c.id === 'ParamAngleX');
  check('ParamAngleX 曲线存在', !!angleX);
  let firstBezier = -1;
  for (let s = 0; s < angleX.segCount; s++) {
    if (angleX.segType[s] === SEGMENT_BEZIER) { firstBezier = s; break; }
  }
  check('ParamAngleX 曲线里真的有贝塞尔段', firstBezier >= 0, `segTypes=${Array.from(angleX.segType).join(',')}`);
  if (firstBezier >= 0) {
    const base = angleX.segBase[firstBezier];
    const x0 = angleX.times[base];
    const x1 = angleX.times[base + 1];
    const x2 = angleX.times[base + 2];
    const x3 = angleX.times[base + 3];
    const y0 = angleX.values[base];
    const y1 = angleX.values[base + 1];
    const y2 = angleX.values[base + 2];
    const y3 = angleX.values[base + 3];
    let maxError = 0;
    for (let k = 1; k <= 8; k++) {
      const t = x0 + (x3 - x0) * (k / 9);
      const expected = referenceBezierY(x0, x1, x2, x3, y0, y1, y2, y3, t);
      const actual = idle.sampleCurveById('ParamAngleX', t);
      maxError = Math.max(maxError, Math.abs(actual - expected));
    }
    check(`真实贝塞尔段 8 个采样点与独立二分参考一致（最大误差 ${maxError.toExponential(2)}）`,
      maxError < 1e-5, `maxError=${maxError}`);
  }

  // 越界语义在真实曲线上也成立
  const firstCurve = idle.curves[0];
  near('真实曲线：t=0 取首点值', idle.sampleCurve(0, 0), firstCurve.values[0], 1e-12);
  near('真实曲线：t=-10 取首点值', idle.sampleCurve(0, -10), firstCurve.values[0], 1e-12);
  near('真实曲线：t=很久之后取末点值', idle.sampleCurve(0, 1e6), firstCurve.values[firstCurve.pointCount - 1], 1e-12);

  // 全曲线 × 多个时间点：值必须有限（真实数据里出现过 -8 到 8 的大位移）
  const sampleOut = new Float32Array(idle.curveCount);
  let nanCount = 0;
  let minValue = Infinity;
  let maxValue = -Infinity;
  for (const t of [0, 1, 2, 3, 4.17]) {
    idle.sampleAll(t, sampleOut);
    for (let i = 0; i < sampleOut.length; i++) {
      const v = sampleOut[i];
      if (!Number.isFinite(v)) nanCount++;
      if (v < minValue) minValue = v;
      if (v > maxValue) maxValue = v;
    }
  }
  eq('真实动作 5 个时间点 × 33 条曲线没有 NaN', nanCount, 0);
  check('真实动作采样值在合理范围（-100..100）', minValue > -100 && maxValue < 100, `[${minValue}, ${maxValue}]`);

  // 真实 model3.json 的 Motions 结构
  const model3 = JSON.parse(readZipEntry(zip, `${prefix}hk416.model3.json`).toString('utf8'));
  const groups = normalizeMotionRefs(model3.FileReferences.Motions);
  eq('真实 model3.json：3 个动作组', groups.length, 3);
  eq('真实 model3.json：组名顺序 Idle,TapHead,TapBody', groups.map((g) => g.name).join(','), 'Idle,TapHead,TapBody');
  eq('真实 model3.json：Idle 组 1 个动作', groups[0].entries.length, 1);
  eq('真实 model3.json：TapHead 组 3 个动作', groups[1].entries.length, 3);
  eq('真实 model3.json：TapBody 组 3 个动作', groups[2].entries.length, 3);
  eq('真实 model3.json：Idle 组引用 motions/hk416.json', groups[0].entries[0].file, 'motions/hk416.json');
  eq('真实 model3.json：Idle 的 FadeInTime = 0.6', groups[0].entries[0].fadeIn, 0.6);
}

// ────────────────────────────── 4. physics3：合成数据（收敛 / 钳制 / 步长） ──────────────────────────────

/** 合成 physics3：1 个 setting、3 个质点、2 个输入（Angle + X）、2 个输出（Angle + X） */
function buildSyntheticPhysics({ reflect = false, inputReflect = false } = {}) {
  return {
    Version: 3,
    Meta: {
      PhysicsSettingCount: 1,
      TotalInputCount: 2,
      TotalOutputCount: 2,
      VertexCount: 3,
      EffectiveForces: { Gravity: { X: 0, Y: -1 }, Wind: { X: 0, Y: 0 } },
      PhysicsDictionary: [{ Id: 'PhysicsSetting1', Name: '测试摆锤' }],
    },
    PhysicsSettings: [
      {
        Id: 'PhysicsSetting1',
        Input: [
          {
            Source: { Target: 'Parameter', Id: 'ParamAngleZ' },
            Weight: 100,
            Type: 'Angle',
            Reflect: inputReflect,
          },
          {
            Source: { Target: 'Parameter', Id: 'ParamAngleX' },
            Weight: 100,
            Type: 'X',
            Reflect: inputReflect,
          },
        ],
        Output: [
          {
            Destination: { Target: 'Parameter', Id: 'OutAngle' },
            VertexIndex: 2,
            Scale: 1,
            Weight: 100,
            Type: 'Angle',
            Reflect: reflect,
          },
          {
            Destination: { Target: 'Parameter', Id: 'OutX' },
            VertexIndex: 2,
            Scale: 1,
            Weight: 100,
            Type: 'X',
            Reflect: reflect,
          },
        ],
        Vertices: [
          { Position: { X: 0, Y: 0 }, Mobility: 1, Delay: 1, Acceleration: 1, Radius: 0 },
          { Position: { X: 0, Y: 10 }, Mobility: 0.9, Delay: 0.8, Acceleration: 1.5, Radius: 10 },
          { Position: { X: 0, Y: 20 }, Mobility: 0.9, Delay: 0.8, Acceleration: 1.5, Radius: 10 },
        ],
        Normalization: {
          Position: { Minimum: -10, Default: 0, Maximum: 10 },
          Angle: { Minimum: -30, Default: 0, Maximum: 30 },
        },
      },
    ],
  };
}

function bindSyntheticPhysics(json) {
  const physics = parsePhysics3(json);
  const values = new Float32Array(4); // ParamAngleZ / ParamAngleX / OutAngle / OutX
  const minimums = new Float32Array([-30, -30, -10, -10]);
  const maximums = new Float32Array([30, 30, 10, 10]);
  const solver = physics.bind({
    parameterIds: ['ParamAngleZ', 'ParamAngleX', 'OutAngle', 'OutX'],
    values,
    minimumValues: minimums,
    maximumValues: maximums,
  });
  return { physics, solver, values };
}

/** 跑 steps 步固定步长，收集 [OutAngle, OutX] 序列 */
function runSynthetic(json, setup, steps = 240, step = DEFAULT_PHYSICS_STEP) {
  const bound = bindSyntheticPhysics(json);
  setup(bound.values);
  const series = [];
  let nan = 0;
  for (let i = 0; i < steps; i++) {
    bound.solver.evaluate(step);
    const a = bound.values[2];
    const x = bound.values[3];
    if (!Number.isFinite(a) || !Number.isFinite(x)) nan++;
    series.push([a, x]);
  }
  return { ...bound, series, nan };
}

function testSyntheticPhysics() {
  section('4. physics3 合成：解析 / 阶跃响应 / 阻尼收敛 / 无 NaN / min-max 钳制 / 固定步长');

  const json = buildSyntheticPhysics();
  const physics = parsePhysics3(json);
  eq('physics3 解析：setting 数 = 1', physics.settingCount, 1);
  eq('physics3 解析：input 数 = 2', physics.inputCount, 2);
  eq('physics3 解析：output 数 = 2', physics.outputCount, 2);
  eq('physics3 解析：vertex 数 = 3', physics.vertexCount, 3);
  eq('physics3 解析：gravity = (0,-1)', `${physics.gravityX},${physics.gravityY}`, '0,-1');
  eq('physics3 解析：wind = (0,0)', `${physics.windX},${physics.windY}`, '0,0');
  eq('physics3 解析：没有 Meta.Fps → fps = 0', physics.fps, 0);
  eq('input[0] 类型是 Angle', physics.inputs[0].type, PHYSICS_TYPE_ANGLE);
  eq('input[1] 类型是 X', physics.inputs[1].type, PHYSICS_TYPE_X);
  eq('output[0] 类型是 Angle', physics.outputs[0].type, PHYSICS_TYPE_ANGLE);
  eq('output[1] 类型是 X', physics.outputs[1].type, PHYSICS_TYPE_X);
  eq('input 的 Weight 被读到', physics.inputs[0].weight, 100);
  eq('output 的 Scale 被读到', physics.outputs[0].scale, 1);
  eq('output 的 VertexIndex 被读到', physics.outputs[0].vertexIndex, 2);
  eq('Normalization.Position.Maximum 被读到', physics.settings[0].normalizationPosition.maximum, 10);
  eq('Normalization.Angle.Maximum 被读到', physics.settings[0].normalizationAngle.maximum, 30);
  eq('物理字典被读到', physics.dictionary[0].name, '测试摆锤');
  const described = physics.describe();
  eq('describe()：固定步长 = 1/60', described.stepSeconds, DEFAULT_PHYSICS_STEP);
  eq('describe()：输入类型统计 X=1 / Angle=1', `${described.inputTypes.x}/${described.inputTypes.angle}`, '1/1');
  eq('describe()：输出类型统计 X=1 / Angle=1', `${described.outputTypes.x}/${described.outputTypes.angle}`, '1/1');
  eq('describe()：没有 warning', described.warnings.length, 0);

  // ── 初始化 / 推进门槛 ──
  const init = bindSyntheticPhysics(json);
  eq('bind 后 missingInputs = 0', init.solver.missingInputs, 0);
  eq('bind 后 missingOutputs = 0', init.solver.missingOutputs, 0);
  eq('初始输出为 0', `${init.values[2]},${init.values[3]}`, '0,0');
  eq('dt=0 不推进（返回 0）', init.solver.evaluate(0), 0);
  eq('dt 为负不推进', init.solver.evaluate(-1), 0);
  init.solver.evaluate(0.001); // 小于 1/60 步长：只累计时间，不产生物理步
  eq('dt 很小（小于步长）时不产生物理步', init.solver.steps, 0);
  eq('dt 很小时输出仍为 0', init.values[3], 0);

  // ── 场景 A：Angle 型输入（转头）阶跃 → 摆锤摆动后稳定在偏离竖直的方位（X 型输出非 0）──
  // 稳态时链条与重力方向对齐：totalAngle=30° → X 型输出 ≈ -radius×sin(30°) = -5
  const runA = runSynthetic(json, (values) => { values[0] = 30; }); // ParamAngleZ = 30
  eq('240 步里输出没有 NaN/Infinity', runA.nan, 0);
  near('240 步后物理步数 = 240', runA.solver.steps, 240);
  const outX = runA.values[3];
  check('Angle 型输入阶跃后位置型输出稳定在非零（|OutX| > 0.5）', Math.abs(outX) > 0.5, `OutX=${outX}`);
  within('OutX 在参数 min/max 内（[-10,10]）', outX, -10, 10);
  check('OutX 的符号稳定（阶跃方向决定偏移方向）', outX < 0, `OutX=${outX}`);
  within('Angle 型输出始终在参数 min/max 内', runA.values[2], -10, 10);

  // 阻尼收敛：早期包络 ≳ 晚期包络（不发散），最后 20 步几乎不变
  const earlyMax = Math.max(...runA.series.slice(0, 120).map((s) => Math.abs(s[1])));
  const lateMax = Math.max(...runA.series.slice(120).map((s) => Math.abs(s[1])));
  check('不发散：后 120 步的幅值不超过前 120 步（×1.05 容差）', lateMax <= earlyMax * 1.05,
    `early=${earlyMax} late=${lateMax}`);
  const settledDelta = Math.abs(runA.series[239][1] - runA.series[219][1]);
  check('已收敛：最后 20 步 OutX 变化量 < 1e-3', settledDelta < 1e-3, `Δ=${settledDelta}`);
  const anglePeak = Math.max(...runA.series.map((s) => Math.abs(s[0])));
  check('Angle 型输出在阶跃后确实摆动过（峰值 > 0.05）', anglePeak > 0.05, `peak=${anglePeak}`);
  check('Angle 型输出衰减到静（末值 |·| < 1e-3）', Math.abs(runA.series[239][0]) < 1e-3,
    `final=${runA.series[239][0]}`);
  const angleLateMax = Math.max(...runA.series.slice(160).map((s) => Math.abs(s[0])));
  const angleEarlyMax = Math.max(...runA.series.slice(0, 80).map((s) => Math.abs(s[0])));
  check('Angle 型输出的振荡包络在衰减', angleLateMax <= angleEarlyMax, `early=${angleEarlyMax} late=${angleLateMax}`);

  // ── 输入取反 → 输出取反（符号响应正确）──
  const runNeg = runSynthetic(json, (values) => { values[0] = -30; });
  check('Angle 输入取反 → OutX 也取反', Math.sign(runNeg.values[3]) === -Math.sign(outX),
    `${runNeg.values[3]} vs ${outX}`);
  near('Angle 输入取反 → |OutX| 基本相同', Math.abs(runNeg.values[3]), Math.abs(outX), 1e-3);

  // ── 场景 B：X 型输入（平移）→ 只会产生瞬态摆动，稳态回到竖直（OutX ↔ 0）──
  const runTranslate = runSynthetic(json, (values) => { values[1] = 30; });
  const translatePeak = Math.max(...runTranslate.series.map((s) => Math.abs(s[1])));
  check('X 型输入阶跃后出现瞬态摆动（峰值 > 0.5）', translatePeak > 0.5, `peak=${translatePeak}`);
  check('X 型输入的稳态回到竖直（末值 |OutX| < 1e-3）', Math.abs(runTranslate.values[3]) < 1e-3,
    `final=${runTranslate.values[3]}`);
  eq('X 型输入场景同样没有 NaN', runTranslate.nan, 0);

  // ── Output.Reflect：输出取反 ──
  const runReflect = runSynthetic(buildSyntheticPhysics({ reflect: true }), (values) => { values[0] = 30; });
  near('Output.Reflect = true 时 OutX 与不反时相反', runReflect.values[3], -outX, 1e-4);
  near('Output.Reflect = true 时 OutAngle 与不反时相反',
    runReflect.series[239][0], -runA.series[239][0], 1e-6);

  // ── Input.Reflect：输入取反（等价于给输入乘 -1）──
  const runInputReflect = runSynthetic(buildSyntheticPhysics({ inputReflect: true }), (values) => { values[0] = 30; });
  near('Input.Reflect = true 时 OutX 与不反时相反', runInputReflect.values[3], -outX, 1e-4);

  // ── 固定步长：与帧率解耦（同样模拟时间 → 同样结果）──
  const fast = runSynthetic(json, (values) => { values[0] = 20; }, 60, 1 / 60);
  const slow = runSynthetic(json, (values) => { values[0] = 20; }, 30, 1 / 30);
  near('1/60 步 60 帧 与 1/30 步 30 帧（同为 1s）OutX 一致', slow.values[3], fast.values[3], 1e-6);
  eq('1/60 路径物理步数 = 60', fast.solver.steps, 60);
  eq('1/30 路径物理步数 = 60（每帧 2 步）', slow.solver.steps, 60);

  // ── 关闭 / 重置 ──
  const off = bindSyntheticPhysics(json);
  off.values[0] = 30;
  eq('setEnabled(false) 返回 false', off.solver.setEnabled(false), false);
  for (let i = 0; i < 30; i++) off.solver.evaluate(DEFAULT_PHYSICS_STEP);
  eq('setEnabled(false) 后 evaluate 返回 0', off.solver.evaluate(DEFAULT_PHYSICS_STEP), 0);
  eq('setEnabled(false) 后输出参数不动', `${off.values[2]},${off.values[3]}`, '0,0');
  eq('setEnabled(false) 后物理步数不增长', off.solver.steps, 0);
  off.solver.setEnabled(true);
  for (let i = 0; i < 60; i++) off.solver.evaluate(DEFAULT_PHYSICS_STEP);
  check('重新启用后输出重新开始变化', Math.abs(off.values[3]) > 1e-6, `OutX=${off.values[3]}`);
  off.solver.reset();
  eq('reset() 后物理步数归零', off.solver.steps, 0);
  eq('reset() 后 remainTime = 0', off.solver.remainTime, 0);

  // ── 归一化 / 角度函数（官方语义的边界）──
  near('normalize(值=参数范围中点) = 归一化中点', normalizeParameterValue(0, -30, 30, -10, 10, 0, false), 0);
  near('normalize(最大值) = -归一化最大值（官方取反语义）',
    normalizeParameterValue(30, -30, 30, -10, 10, 0, false), -10, 1e-9);
  near('normalize(最小值) = -归一化最小值',
    normalizeParameterValue(-30, -30, 30, -10, 10, 0, false), 10, 1e-9);
  near('normalize(Reflect=true) 不取反', normalizeParameterValue(30, -30, 30, -10, 10, 0, true), 10, 1e-9);
  near('normalize 超出范围被钳制', normalizeParameterValue(999, -30, 30, -10, 10, 0, false), -10, 1e-9);
  near('directionToRadian(同向) = 0', directionToRadian(0, 1, 0, 1), 0);
  near('directionToRadian(正交) = -π/2（atan2 顺序决定符号）',
    directionToRadian(0, 1, 1, 0), -Math.PI / 2, 1e-12);
  near('directionToRadian(反向) = ±π（被折到 -π..π）', Math.abs(directionToRadian(0, 1, 0, -1)), Math.PI, 1e-12);
  eq('PHYSICS_TYPE_Y 存在（位置型输出也支持）', PHYSICS_TYPE_Y, 1);
}

// ────────────────────────────── 5. 真实 hk416 physics3 ──────────────────────────────

function testRealHk416Physics(hk416) {
  section('5. 真实 hk416 physics3（lcard ZIP）：11 组 / 28 输入 / 138 输出 / 68 质点');
  const { zip, prefix } = hk416;
  const text = readZipEntry(zip, `${prefix}hk416.physics3.json`).toString('utf8');
  const physics = parsePhysics3(text, { source: 'hk416.physics3.json' });
  const d = physics.describe();

  eq('真实 physics3：setting 数 = 11', d.settingCount, 11);
  eq('真实 physics3：input 数 = 28', d.inputCount, 28);
  eq('真实 physics3：output 数 = 138', d.outputCount, 138);
  eq('真实 physics3：vertex 数 = 68', d.vertexCount, 68);
  eq('真实 physics3：fps 字段缺失 → 用 1/60 固定步长', d.stepSeconds, DEFAULT_PHYSICS_STEP);
  eq('真实 physics3：gravity = (0,-1)', `${d.gravity.x},${d.gravity.y}`, '0,-1');
  eq('真实 physics3：wind = (0,0)', `${d.wind.x},${d.wind.y}`, '0,0');
  eq('真实 physics3：输入类型 X = 19', d.inputTypes.x, 19);
  eq('真实 physics3：输入类型 Angle = 9', d.inputTypes.angle, 9);
  eq('真实 physics3：输出全部是 Angle 型（138）', d.outputTypes.angle, 138);
  eq('真实 physics3：没有任何 X/Y 位置型输出', d.outputTypes.x + d.outputTypes.y, 0);
  eq('真实 physics3：Reflect 总数 = 13', d.reflected, 13);
  eq('真实 physics3：setting id 是 PhysicsSetting1..11',
    `${d.settingIds[0]},${d.settingIds[10]}`, 'PhysicsSetting1,PhysicsSetting11');
  eq('真实 physics3：物理字典 11 条', physics.dictionary.length, 11);
  check('真实 physics3：字典名字非空（fhair/shairs…）',
    physics.dictionary.every((x) => x.name.length > 0), JSON.stringify(physics.dictionary.slice(0, 3)));
  eq('真实 physics3：最后一个 setting 有 4 个质点', physics.settings[10].particleCount, 4);
  eq('真实 physics3：每个 setting 至少有 1 个输出',
    physics.settings.every((s) => s.outputCount >= 1), true);
  const inputIds = [...new Set(physics.inputs.map((i) => i.sourceId))].sort();
  eq('真实 physics3：输入参数来自头部/身体角度',
    inputIds.join(','), 'ParamAngleX,ParamAngleY,ParamAngleZ,ParamBodyAngleX,ParamBodyAngleZ');
  eq('真实 physics3：输出目标参数里包含 ParamHairFront',
    physics.outputs.some((o) => o.destinationId === 'ParamHairFront'), true);
  eq('真实 physics3：解析没有 warning', physics.warnings.length, 0);

  // 用「自造的参数表」驱动真实物理（不需要 Core）：验证真实数据也能稳定求解
  const ids = ['ParamAngleX', 'ParamAngleY', 'ParamAngleZ', 'ParamBodyAngleX', 'ParamBodyAngleZ'];
  const outputIds = [...new Set(physics.outputs.map((o) => o.destinationId))];
  const allIds = ids.concat(outputIds.filter((id) => !ids.includes(id)));
  const values = new Float32Array(allIds.length);
  const minimums = new Float32Array(allIds.length).fill(-30);
  const maximums = new Float32Array(allIds.length).fill(30);
  const solver = physics.bind({
    parameterIds: allIds,
    values,
    minimumValues: minimums,
    maximumValues: maximums,
  });
  eq('真实物理绑定自造参数表：missingInputs = 0', solver.missingInputs, 0);
  eq('真实物理绑定自造参数表：missingOutputs = 0', solver.missingOutputs, 0);
  values[0] = 30;  // ParamAngleX 打满
  values[1] = 10;  // ParamAngleY
  values[2] = 15;  // ParamAngleZ
  let nan = 0;
  for (let i = 0; i < 180; i++) {
    solver.evaluate(DEFAULT_PHYSICS_STEP);
    for (let k = 5; k < values.length; k++) if (!Number.isFinite(values[k])) nan++;
  }
  eq('真实物理 180 步：138 个输出没有 NaN', nan, 0);
  let outOfRange = 0;
  for (let k = 5; k < values.length; k++) {
    if (values[k] < -30 - 1e-4 || values[k] > 30 + 1e-4) outOfRange++;
  }
  eq('真实物理 180 步：所有输出都在 [min,max] 内', outOfRange, 0);
  let moved = 0;
  for (let k = 5; k < values.length; k++) if (Math.abs(values[k]) > 1e-6) moved++;
  check(`真实物理：有输出真的动了（${moved}/${values.length - 5}）`, moved > 0);
  eq('真实物理：物理步数 = 180', solver.steps, 180);
}

// ────────────────────────────── 6. pose3 ──────────────────────────────

function testPose() {
  section('6. pose3：官方数组格式 / 对象格式 / 互斥切换 / Link 联动 / 缺部件计数');

  // 官方格式（Hiyori 的真实 pose3.json）
  const hiyoriPose = parsePose3(readFileSyncUtf8(join(HIYORI_DIR, 'Hiyori.pose3.json')), { source: 'Hiyori.pose3.json' });
  const hd = describePose3(hiyoriPose);
  eq('Hiyori pose3：FadeInTime = 0.5', hd.fadeInTime, 0.5);
  eq('Hiyori pose3：1 个互斥组', hd.groupCount, 1);
  eq('Hiyori pose3：组内 2 个部件', hd.groups[0].count, 2);
  eq('Hiyori pose3：部件是 PartArmA / PartArmB', hd.groups[0].parts.map((p) => p.id).join(','), 'PartArmA,PartArmB');

  const opacities = new Float32Array([1, 1]); // 两个部件初始都可见（“叠两条手臂”的坏状态）
  const fakeParts = ['PartArmA', 'PartArmB'];
  const bind = hiyoriPose.bind({ partIds: fakeParts, parameterIds: [], parameterValues: new Float32Array(0) });
  eq('Hiyori pose 绑定：2 个部件都找到', bind.bound, 2);
  eq('Hiyori pose 绑定：missing = 0', bind.missing, 0);
  const changed = hiyoriPose.apply(opacities, 0);
  eq('硬切后 PartArmA = 1', opacities[0], 1);
  eq('硬切后 PartArmB = 0（互斥：未选中的必须置 0）', opacities[1], 0);
  check('apply 返回改动条目数（>0）', changed > 0, changed);

  // 手动把 B 抬起来 → 下一帧互斥切到 B，A 归 0
  opacities[1] = 1;
  opacities[0] = 1;
  hiyoriPose.apply(opacities, 0);
  eq('切换：仍是最大透明度的第一个（PartArmA）可见', opacities[0], 1);
  eq('切换：PartArmB 再次被压回 0', opacities[1], 0);

  // reset 语义：每组第一个可见
  opacities[0] = 0.3;
  opacities[1] = 0.3;
  hiyoriPose.reset(opacities);
  eq('reset()：第一个部件 = 1', opacities[0], 1);
  eq('reset()：其余部件 = 0', opacities[1], 0);

  // 对象格式 + Link 联动 + "Group:Part" 写法
  const objectPose = parsePose3({
    Version: 3,
    FadeInTime: 0.5,
    Groups: [{
      Id: 'ArmStyle',
      Name: '手臂样式',
      Parts: [
        { Id: 'P1', Link: ['ArmStyle:P1Back'] },
        { Id: 'P2', Link: [] },
      ],
    }],
  });
  const od = describePose3(objectPose);
  eq('对象格式：1 个组', od.groupCount, 1);
  eq('对象格式：Link 里的 "Group:Part" 被归一化成部件名', od.groups[0].parts[0].links.join(','), 'P1Back');
  const parts3 = ['P1', 'P2', 'P1Back'];
  const ops3 = new Float32Array([1, 0, 1]);
  objectPose.bind({ partIds: parts3, parameterIds: [], parameterValues: new Float32Array(0) });
  objectPose.apply(ops3, 0);
  eq('对象格式：P1 可见 = 1', ops3[0], 1);
  eq('对象格式：P2 不可见 = 0', ops3[1], 0);
  eq('Link 联动：P1Back 跟随 P1 = 1', ops3[2], 1);
  ops3[2] = 0;
  ops3[0] = 0;
  ops3[1] = 1;
  objectPose.apply(ops3, 0);
  eq('Link 联动：切到 P2 后 P1 = 0', ops3[0], 0);
  eq('Link 联动：切到 P2 后 P1Back 也归 0', ops3[2], 0);

  // FadeInTime 淡出（dt>0）：可见部件从当前透明度爬升，另一侧按折线压到 a1
  const fadePose = parsePose3({
    Version: 3,
    FadeInTime: 0.5,
    Groups: [[{ Id: 'Q1', Link: [] }, { Id: 'Q2', Link: [] }]],
  });
  const fadeOps = new Float32Array([0, 0]);
  fadePose.bind({ partIds: ['Q1', 'Q2'], parameterIds: [], parameterValues: new Float32Array(0) });
  fadePose.apply(fadeOps, 0.25);
  near('淡入第一步：Q1 从 0 → 0.5（dt/fadeTime）', fadeOps[0], 0.5, 1e-9);
  fadePose.apply(fadeOps, 0.25);
  near('淡入第二步：Q1 → 1', fadeOps[0], 1, 1e-9);
  near('淡入过程里 Q2 被压到 0', fadeOps[1], 0, 1e-9);

  // 缺部件：绑定后 missing 计数，不抛错
  const missingPose = parsePose3({
    Version: 3,
    Groups: [[{ Id: 'NotInModel', Link: [] }], [{ Id: 'P1', Link: [] }]],
  });
  const missingBind = missingPose.bind({ partIds: ['P1'], parameterIds: [], parameterValues: new Float32Array(0) });
  eq('缺部件：bound = 1', missingBind.bound, 1);
  eq('缺部件：missing = 1', missingBind.missing, 1);
  const missingOps = new Float32Array([1]);
  let missingThrew = false;
  try { missingPose.apply(missingOps, 0); } catch { missingThrew = true; }
  eq('apply 遇到模型里没有的 Part 不抛错', missingThrew, false);

  // 参数驱动选择（motion 的 PartOpacity 曲线写同名参数）
  const paramPose = parsePose3({ Version: 3, Groups: [[{ Id: 'R1', Link: [] }, { Id: 'R2', Link: [] }]] });
  const paramValues = new Float32Array([0, 1]);
  paramPose.bind({
    partIds: ['R1', 'R2'],
    parameterIds: ['R1', 'R2'],
    parameterValues: paramValues,
  });
  const paramOps = new Float32Array([1, 0]);
  paramPose.apply(paramOps, 0);
  eq('参数 R2 = 1 → 选中 R2（参数优先于当前透明度）', paramOps[1], 1);
  eq('参数选中 R2 后 R1 = 0', paramOps[0], 0);
  paramValues[0] = 1;
  paramValues[1] = 0;
  paramPose.apply(paramOps, 0);
  eq('参数切回 R1 → R1 = 1', paramOps[0], 1);
  eq('参数切回 R1 → R2 = 0', paramOps[1], 0);

  // 坏数据：Groups 不是数组 → warning，不抛错
  const badPose = parsePose3({ Version: 3, Groups: 123 });
  eq('Groups 不是数组：组数 = 0', badPose.groups.length, 0);
  check('Groups 不是数组：记 warning', badPose.warnings.some((w) => w.includes('Groups')), fmt(badPose.warnings));
  let badThrew = false;
  try { parsePose3('{bad json'); } catch { badThrew = true; }
  eq('pose3 非法 JSON 抛可读错误', badThrew, true);
}

function readFileSyncUtf8(path) {
  // 冷路径同步读取（测试自身用；被测代码不受影响）
  return readFileSync(path, 'utf8');
}

// ────────────────────────────── 7. 适配器集成：Hiyori（物理 + pose，无动作文件） ──────────────────────────────

async function testHiyoriIntegration() {
  section('7. 适配器集成（Hiyori）：physics/pose 自动加载，缺动作文件静默跳过');
  const adapter = await bootAdapter({
    model3Path: HIYORI_MODEL3,
    baseDir: HIYORI_DIR,
    images: createMockImages(2),
  });

  eq('Hiyori：physics3 自动加载', adapter.animStats.physicsLoaded, true);
  eq('Hiyori：physics 组数 = 11', adapter.animStats.physicsSettings, 11);
  eq('Hiyori：physics 输入/输出 = 34/35',
    `${adapter.animStats.physicsInputs}/${adapter.animStats.physicsOutputs}`, '34/35');
  eq('Hiyori：physics 质点数 = 58', adapter.animStats.physicsVertices, 58);
  eq('Hiyori：physics 绑定没有缺参数', adapter.animStats.physicsMissingParams, 0);
  eq('Hiyori：pose3 自动加载', adapter.animStats.poseLoaded, true);
  eq('Hiyori：pose 1 组 2 部件', `${adapter.animStats.poseGroups}/${adapter.animStats.poseParts}`, '1/2');
  eq('Hiyori：动作文件全部缺失（夹具里没有 motions 目录）', adapter.animStats.motionFailed, 10);
  eq('Hiyori：没有可用的动作组', adapter.animStats.motionGroups, 0);
  check('Hiyori：动作缺失只留一条 warning（可读、不崩）',
    adapter.warnings.some((w) => w.includes('Motions') && w.includes('加载失败')), fmt(adapter.warnings));
  eq('Hiyori：playIdle() 没有 Idle 组 → false（不抛错）', adapter.playIdle(), false);
  eq('Hiyori：playMotion 未知组 → false', adapter.playMotion('NoSuchGroup'), false);
  eq('Hiyori：playMotion 已知组但没文件 → false', adapter.playMotion('Idle', 0), false);
  const state = adapter.motionState();
  eq('Hiyori：motionState().active = false', state.active, false);
  eq('Hiyori：motionState().group 为空', state.group, '');

  // pose 已生效：PartArmB 透明度被压成 0（否则会“叠两条手臂”）
  const armA = adapter.partIndex.get('PartArmA');
  const armB = adapter.partIndex.get('PartArmB');
  check('Hiyori：模型里有 PartArmA/PartArmB 两个部件', armA !== undefined && armB !== undefined);
  near('Hiyori：pose 生效后 PartArmA = 1', adapter.model.parts.opacities[armA], 1, 1e-6);
  near('Hiyori：pose 生效后 PartArmB = 0', adapter.model.parts.opacities[armB], 0, 1e-6);

  // 物理真的在动：lookX 打满 → 头发参数变化；关掉后冻结
  const p = { mouthOpen: 0.2, eyeBlink: 1, lookX: 0, lookY: 0, mood: 'neutral', speaking: false, time: 0 };

  // 参数计划把「口型/眨眼/视线」识别成输入通道（动作后会再覆盖一次）；没有动作时不应该触发
  check('Hiyori：参数计划识别出输入通道（口型/眨眼/视线 ≥ 8 条）',
    adapter._paramPlan.inputChannelCount >= 8, `channels=${adapter._paramPlan.inputChannelCount}`);
  for (let i = 0; i < 10; i++) adapter.update(16, p);
  eq('Hiyori：没有动作时不触发输入覆盖（_overrideChanged = 0）', adapter._overrideChanged, 0);
  const hiyoriAngleRange = adapter.getParameterRange('ParamAngleX');
  const hiyoriAngleExpected = hiyoriAngleRange.default
    + (hiyoriAngleRange.max - hiyoriAngleRange.min) / 2;
  p.lookX = 1;
  for (let i = 0; i < 40; i++) adapter.update(16, p);
  near('Hiyori：无动作时 ParamAngleX 仍由 lookX 驱动（映射目标）',
    adapter.getParameterValue('ParamAngleX'), hiyoriAngleExpected, 0.05);
  p.lookX = 0;
  for (let i = 0; i < 40; i++) adapter.update(16, p);

  for (let i = 0; i < 30; i++) adapter.update(16, p);
  const hairAtRest = adapter.getParameterValue('ParamHairFront');
  const stepsAtRest = adapter.physics3.steps;
  check('Hiyori：30 帧后物理推进过（steps > 0）', stepsAtRest > 0, `steps=${stepsAtRest}`);
  p.lookX = 1;
  for (let i = 0; i < 20; i++) adapter.update(16, p);
  const hairMoved = adapter.getParameterValue('ParamHairFront');
  check('Hiyori：lookX 打满后头发参数发生变化',
    Math.abs(hairMoved - hairAtRest) > 1e-3, `${hairAtRest} → ${hairMoved}`);
  check('Hiyori：物理在收敛中时不会被判成 idle 帧', adapter._physicsDelta > 1e-6 || Math.abs(hairMoved - hairAtRest) > 1e-3,
    `delta=${adapter._physicsDelta}`);

  adapter.setPhysicsEnabled(false);
  eq('Hiyori：setPhysicsEnabled(false) 返回 false', adapter.physicsEnabled, false);
  eq('Hiyori：setPhysicsEnabled(false) 同步到 solver', adapter.physics3.enabled, false);
  const frozen = adapter.getParameterValue('ParamHairFront');
  for (let i = 0; i < 20; i++) { p.lookX = Math.sin(i); adapter.update(16, p); }
  near('Hiyori：关掉物理后头发参数不再更新', adapter.getParameterValue('ParamHairFront'), frozen, 0);
  eq('Hiyori：关掉物理后 physicsDelta = 0', adapter._physicsDelta, 0);
  adapter.setPhysicsEnabled(true);
  eq('Hiyori：重新打开物理', adapter.physicsEnabled, true);
  for (let i = 0; i < 20; i++) { p.lookX = Math.cos(i); adapter.update(16, p); }
  check('Hiyori：重新打开后物理继续更新', Math.abs(adapter.getParameterValue('ParamHairFront') - frozen) > 1e-6,
    `frozen=${frozen}`);

  // pose 开关
  adapter.model.parts.opacities[armB] = 0.7;
  adapter.setPoseEnabled(false);
  adapter.update(16, p);
  near('Hiyori：setPoseEnabled(false) 后不再改写 parts.opacities', adapter.model.parts.opacities[armB], 0.7, 1e-6);
  adapter.setPoseEnabled(true);
  adapter.update(16, p);
  near('Hiyori：重新打开 pose 后 PartArmB 又被压回 0', adapter.model.parts.opacities[armB], 0, 1e-6);

  // getStats / getAnimInfo 形状
  const stats = adapter.getStats();
  check('getStats().motion 存在', !!stats.motion);
  check('getStats().physics.loaded = true', stats.physics.loaded === true);
  check('getStats().pose.loaded = true', stats.pose.loaded === true);
  check('getStats().animProfile 字段可读', Number.isFinite(stats.animProfile.motionMs)
    && Number.isFinite(stats.animProfile.physicsMs) && Number.isFinite(stats.animProfile.poseMs),
    fmt(stats.animProfile));
  const info = adapter.getAnimInfo();
  eq('getAnimInfo().enabled.motion = false（Hiyori 没动作）', info.enabled.motion, false);
  eq('getAnimInfo().enabled.physics = true', info.enabled.physics, true);
  eq('getAnimInfo().enabled.pose = true', info.enabled.pose, true);
  eq('getAnimInfo().physics.settings = 11', info.physics.settings, 11);

  await adapter.dispose();
  eq('Hiyori：dispose 后 motionGroups 清空', adapter.motionGroupNames.length, 0);
  eq('Hiyori：dispose 后 physics3 = null', adapter.physics3, null);
  eq('Hiyori：dispose 后 pose3 = null', adapter.pose3, null);
}

// ────────────────────────────── 8. 适配器集成：真实 hk416（motions + physics） ──────────────────────────────

async function testHk416Integration(hk416) {
  section('8. 适配器集成（真实 hk416 模型）：playMotion/playIdle/stopMotion/循环/物理联动');
  const { zip, prefix } = hk416;
  const tmpDir = await mkdtemp(join(tmpdir(), 'ziyan-motion-'));

  try {
    // 只解 moc3 + json（贴图用 mock 注入，省 5MB 磁盘和 PNG 解码）
    let extracted = 0;
    for (const [name, entry] of zip.entries) {
      if (!name.startsWith(prefix)) continue;
      if (name.endsWith('.png')) continue;
      const data = readZipEntry(zip, name);
      if (!data) continue;
      const dst = join(tmpDir, name);
      await mkdir(dirname(dst), { recursive: true });
      await writeFile(dst, data);
      extracted++;
    }
    check('从 lcard 解出 moc3 + 动画 JSON（>10 个文件）', extracted > 10, `extracted=${extracted}`);

    const adapter = await bootAdapter({
      model3Path: join(tmpDir, prefix, 'hk416.model3.json'),
      images: createMockImages(1, 4096),
    });

    eq('hk416：模型加载成功', adapter.loaded, true);
    eq('hk416：drawable 数 = 223', adapter.drawableCount, 223);
    eq('hk416：参数数 = 169', adapter.parameterCount, 169);
    eq('hk416：部件数 = 31', adapter.partCount, 31);
    eq('hk416：动作组 3 个', adapter.animStats.motionGroups, 3);
    eq('hk416：动作组名 Idle/TapHead/TapBody', adapter.motionGroupNames.join(','), 'Idle,TapHead,TapBody');
    eq('hk416：7 个动作文件全部加载成功', adapter.animStats.motionLoaded, 7);
    eq('hk416：0 个动作文件失败', adapter.animStats.motionFailed, 0);
    eq('hk416：动作曲线总数 = 227', adapter.animStats.motionCurves, 227);
    eq('hk416：绑定到模型参数的曲线 = 132', adapter.animStats.motionCurvesBound, 132);
    eq('hk416：Model 曲线 0 条（引用文件里没有 EyeBlink 动作）', adapter.animStats.motionModelCurves, 0);
    eq('hk416：physics3 加载成功', adapter.animStats.physicsLoaded, true);
    eq('hk416：physics 11 组', adapter.animStats.physicsSettings, 11);
    eq('hk416：physics 输入/输出 = 28/138',
      `${adapter.animStats.physicsInputs}/${adapter.animStats.physicsOutputs}`, '28/138');
    eq('hk416：没有 Pose 引用（pose 静默跳过）', adapter.animStats.poseLoaded, false);
    eq('hk416：poseErrors = 0（没引用不算错误）', adapter.animStats.poseErrors, 0);

    const p = { mouthOpen: 0.2, eyeBlink: 1, lookX: 0, lookY: 0, mood: 'neutral', speaking: false, time: 0 };

    // ── playIdle ──
    eq('hk416：playIdle() 成功（有 Idle 组）', adapter.playIdle(), true);
    const idleState = adapter.motionState();
    eq('hk416：playIdle 后 group = Idle', idleState.group, 'Idle');
    eq('hk416：Idle 动作来源 motions/hk416.json', idleState.source, 'motions/hk416.json');
    eq('hk416：Idle 时长 4.17s', idleState.duration, 4.17);
    eq('hk416：Idle 循环播放（Meta.Loop）', idleState.loop, true);
    near('hk416：Idle 的 FadeInTime 来自 model3（0.6）', idleState.fadeIn, 0.6, 1e-12);
    eq('hk416：Idle 绑定曲线 19 条', idleState.curves.bound, 19);
    eq('hk416：Idle 曲线总共 33 条', idleState.curves.total, 33);

    // ── 动作让参数随时间变化 + 顶点可测差异 ──
    const angles = [];
    const verticesBefore = adapter.snapshotVertices();
    for (let i = 0; i < 150; i++) { // 2.4s：覆盖 ParamAngleX 曲线 -8..8 的摆动区
      adapter.update(16, p);
      angles.push(adapter.getParameterValue('ParamAngleX'));
    }
    const angleRange = Math.max(...angles) - Math.min(...angles);
    check('playIdle 后 ParamAngleX 随时间变化（range > 1.0）', angleRange > 1.0, `range=${angleRange}`);
    const diff = adapter.diffVertices(verticesBefore);
    check('playIdle 后顶点位置有可测差异（>100 个顶点分量变化）', diff.changedVertices > 100,
      `changed=${diff.changedVertices}`);
    check('顶点变化幅度可测量（maxDelta > 1e-3 模型单位）', diff.maxDelta > 1e-3,
      `maxDelta=${diff.maxDelta}`);
    check('顶点变化涉及多个 drawable（>10）', diff.changedDrawables.length > 10,
      `drawables=${diff.changedDrawables.length}`);
    const weightAfterFade = adapter.motionState().weight;
    near('淡入完成后权重 = 1', weightAfterFade, 1, 1e-6);
    within('Idle 播放时间在 [0, duration] 内', adapter.motionState().time, 0, 4.17 + 1e-9);
    const progress = adapter.motionState().progress;
    within('motionState().progress ∈ [0,1]', progress, 0, 1);

    // ── 口型必须赢过动作（真机 bug 回归）──────────────────────────────────
    // hk416 的 Idle 动作自带 ParamMouthOpenY 0..1 的曲线；如果动作最后写参数，口型就没了。
    // 正确语义：动作先写，口型（lip sync）后写 → 最终值等于总线映射值，而不是动作曲线值。
    const idleMotion = adapter.motionGroups.Idle[0].motion;
    const mouthDiffFromMotion = [];
    for (const target of [0, 0.25, 0.5, 0.75, 1]) {
      p.mouthOpen = target;
      for (let i = 0; i < 40; i++) adapter.update(16, p);
      const finalValue = adapter.getParameterValue('ParamMouthOpenY');
      near(`动作播放中 mouthOpen=${target} → ParamMouthOpenY ≈ ${target}`, finalValue, target, 0.02);
      const motionSample = idleMotion.sampleCurveById('ParamMouthOpenY', adapter.motionState().time);
      mouthDiffFromMotion.push(Math.abs(finalValue - motionSample));
    }
    check('最终口型不是动作曲线的值（5 个采样点里至少 3 个明显不同）',
      mouthDiffFromMotion.filter((d) => d > 0.1).length >= 3,
      `diffs=${mouthDiffFromMotion.map((d) => d.toFixed(3)).join(',')}`);
    check('动作播放中确有「动作后输入覆盖」发生（overrideChanged > 0）', adapter._overrideChanged > 0,
      `overrideChanged=${adapter._overrideChanged}`);
    eq('动作播放中 motionState 仍报告 active', adapter.motionState().active, true);

    // 张嘴必须让网格动（口型在动作中是活的，不是只写参数）
    p.mouthOpen = 0;
    for (let i = 0; i < 30; i++) adapter.update(16, p);
    const mouthClosedVertices = adapter.snapshotVertices();
    p.mouthOpen = 1;
    for (let i = 0; i < 30; i++) adapter.update(16, p);
    const mouthDiff = adapter.diffVertices(mouthClosedVertices);
    check('动作播放中张嘴让顶点位置变化（>20 个顶点分量）', mouthDiff.changedVertices > 20,
      `changed=${mouthDiff.changedVertices}`);
    check('动作播放中张嘴的最大位移可测量（>1e-4）', mouthDiff.maxDelta > 1e-4,
      `maxDelta=${mouthDiff.maxDelta}`);

    // ── 眨眼也必须赢过动作（动作里有 ParamEyeLOpen 0..1 曲线）──
    p.eyeBlink = 0;
    for (let i = 0; i < 40; i++) adapter.update(16, p);
    near('动作播放中 eyeBlink=0 → ParamEyeLOpen ≈ 0（眨眼赢过动作）',
      adapter.getParameterValue('ParamEyeLOpen'), 0, 0.02);
    p.eyeBlink = 1;
    for (let i = 0; i < 40; i++) adapter.update(16, p);
    near('动作播放中 eyeBlink=1 → ParamEyeLOpen ≈ 1',
      adapter.getParameterValue('ParamEyeLOpen'), 1, 0.02);
    p.mouthOpen = 0.2;

    // ── 覆盖只针对口型/眨眼/视线：动作驱动的其它参数不受影响 ──
    const browValues = [];
    for (let i = 0; i < 150; i++) {
      adapter.update(16, p);
      browValues.push(adapter.getParameterValue('ParamBrowLAngle'));
    }
    const browRange = Math.max(...browValues) - Math.min(...browValues);
    check('动作仍在驱动眉毛（ParamBrowLAngle range > 0.5，不被输入覆盖洗掉）',
      browRange > 0.5, `range=${browRange}`);

    // ── 视线：动作之后按活动度覆盖（用户主动看某处时赢过动作）──
    p.lookX = 1;
    p.lookY = 0;
    for (let i = 0; i < 60; i++) adapter.update(16, p);
    near('动作播放中 lookX=1 → ParamAngleX = 映射目标 30（视线赢过动作）',
      adapter.getParameterValue('ParamAngleX'), 30, 0.05);
    near('动作播放中 lookX=1 → ParamEyeBallX = 1',
      adapter.getParameterValue('ParamEyeBallX'), 1, 0.01);
    near('动作播放中 lookX=1 → ParamBodyAngleX = 5（scale 0.5）',
      adapter.getParameterValue('ParamBodyAngleX'), 5, 0.02);
    // 视线回到中性 → 动作重新接管头部（look=0 时不能把动作的头部动画压平）
    p.lookX = 0;
    const angleBack = [];
    for (let i = 0; i < 150; i++) {
      adapter.update(16, p);
      angleBack.push(adapter.getParameterValue('ParamAngleX'));
    }
    const angleBackRange = Math.max(...angleBack) - Math.min(...angleBack);
    check('视线回到中性后动作重新接管头部角度（range > 1.0）', angleBackRange > 1.0,
      `range=${angleBackRange}`);

    // ── 物理读到动作后的值：动作带动角度 → 头发物理跟着动 ──
    const hairValues = [];
    for (let i = 0; i < 40; i++) {
      p.lookX = Math.sin(i * 0.2);
      adapter.update(16, p);
      hairValues.push(adapter.getParameterValue('ParamHairFront'));
    }
    const hairRange = Math.max(...hairValues) - Math.min(...hairValues);
    check('动作/视线驱动角度后，头发物理参数跟着变化（range > 1e-3）', hairRange > 1e-3,
      `range=${hairRange}`);
    eq('物理步数随时间增长（> 0）', adapter.physics3.steps > 0, true);

    // ── 循环回绕：4.17s 的动作播 5.5s 之后 time 必须回到 [0, 4.17] ──
    for (let i = 0; i < 120; i++) adapter.update(16, p); // 再 1.92s，累计明显超过一个循环
    const looped = adapter.motionState();
    within('循环回绕：time ∈ [0, 4.17]', looped.time, 0, 4.17 + 1e-9);
    eq('循环回绕：active 仍为 true', looped.active, true);
    within('循环回绕：progress ∈ [0,1]', looped.progress, 0, 1);

    // ── TapHead 组：下标取模 / 优先级 ──
    eq('playMotion(TapHead, 1) 成功', adapter.playMotion('TapHead', 1), true);
    eq('playMotion 后 index = 1', adapter.motionState().index, 1);
    eq('playMotion 后 source = hk416_m02', adapter.motionState().source, 'motions/hk416_m02.motion3.json');
    eq('TapHead 时长 = 5.93', adapter.motionState().duration, 5.93);
    adapter.playMotion('TapBody', 0, { priority: 10 });
    eq('高优先级可以顶掉低优先级', adapter.motionState().group, 'TapBody');
    eq('低优先级请求被拒绝', adapter.playMotion('TapHead', 0, { priority: 0 }), false);
    eq('被拒绝后仍是 TapBody', adapter.motionState().group, 'TapBody');
    adapter.playMotion('TapHead', 9, { priority: 20 });
    eq('index 越界自动取模（9 % 3 = 0）', adapter.motionState().index, 0);
    adapter.playMotion('TapHead', -1, { priority: 20 });
    eq('负 index 从末尾取（-1 → 2）', adapter.motionState().index, 2);

    // ── stopMotion 淡出 → 最终停 ──
    adapter.playMotion('TapHead', 0, { fadeIn: 0, fadeOut: 0.4, priority: 20 });
    adapter.update(16, p);
    near('fadeIn=0 时第一帧权重 = 1', adapter.motionState().weight, 1, 1e-9);
    eq('stopMotion(0.4) 返回 true', adapter.stopMotion(0.4), true);
    eq('停止后 motionState().stopping = true', adapter.motionState().stopping, true);
    adapter.update(16, p);
    const w1 = adapter.motionState().weight;
    check('淡出第一帧权重下降（< 1 且 > 0）', w1 > 0 && w1 < 1, `w=${w1}`);
    for (let i = 0; i < 30; i++) adapter.update(16, p);
    eq('淡出结束后 active = false', adapter.motionState().active, false);
    eq('淡出结束后 weight = 0', adapter.motionState().weight, 0);
    eq('淡出结束后 stopping = false', adapter.motionState().stopping, false);

    // ── 非循环动作**自然到末点**：0.35s 淡出，不能一帧跳回绑定姿势 ──
    // 回归用户 2026-12-12 反馈「动作播完啪一下抽回初始帧」：以前到末点直接
    // `active=false; weight=0`，下一帧动作驱动的角度全部回到 base（真机单帧 6~11°）。
    p.lookX = 0;
    p.lookY = 0;
    adapter.setAutoIdle(false);
    eq('setAutoIdle(false) 后 idle armed=false', adapter.idleState().armed, false);
    const tapFrames = Math.round(4.7 * 62.5); // 4.7s / 16ms
    adapter.playMotion('TapHead', 0, { fadeIn: 0, fadeOut: 0.35, loop: false, priority: 30 });
    for (let i = 0; i < tapFrames - 2; i++) adapter.update(16, p);
    eq('到末点前 motion 仍 active', adapter.motionState().active, true);
    const angleZAtEnd = adapter.getParameterValue('ParamAngleZ');
    check('末点姿势有明显角度（ParamAngleZ < -10°）', angleZAtEnd < -10, `AngleZ=${angleZAtEnd}`);
    // 走到末点那一帧：应当进入 stopping（淡出），而不是立刻 active=false
    let toEnd = 0;
    while (adapter.motionState().active && !adapter.motionState().stopping && toEnd < 10) {
      adapter.update(16, p);
      toEnd++;
    }
    eq('到末点进入 stopping（不是硬停）', adapter.motionState().stopping, true);
    let prevZ = adapter.getParameterValue('ParamAngleZ');
    let prevBX = adapter.getParameterValue('ParamBodyAngleX');
    let maxStepDeg = 0;
    let fadeFrames = 0;
    while (adapter.motionState().active && fadeFrames < 60) {
      adapter.update(16, p);
      const az = adapter.getParameterValue('ParamAngleZ');
      const bx = adapter.getParameterValue('ParamBodyAngleX');
      const step = Math.max(Math.abs(az - prevZ), Math.abs(bx - prevBX));
      if (step > maxStepDeg) maxStepDeg = step;
      prevZ = az;
      prevBX = bx;
      fadeFrames++;
    }
    check('淡出在 ~0.35s（18~26 帧）内结束', fadeFrames >= 18 && fadeFrames <= 26, `frames=${fadeFrames}`);
    check('淡出期间相邻帧角度最大跳变 < 5°（用户验收阈值）', maxStepDeg < 5, `maxStep=${maxStepDeg.toFixed(3)}°`);
    eq('淡出结束后 motion 停用', adapter.motionState().active, false);
    near('淡出结束后 ParamAngleZ 回到绑定姿势（0°）', adapter.getParameterValue('ParamAngleZ'), 0, 0.01);
    near('淡出结束后 ParamBodyAngleX 回到绑定姿势（0°）', adapter.getParameterValue('ParamBodyAngleX'), 0, 0.01);

    // ── 待机层：Idle 不可循环时拒绝（不能把「动作结束抽回」变成「待机每 4s 抽回」）──
    adapter.setAutoIdle(true);
    eq('setAutoIdle(true) 后 idle armed=true', adapter.idleState().armed, true);
    eq('hk416 的 Idle 首尾差 30° → 判定不可循环', adapter.idleState().loopSafe, false);
    adapter.playMotion('TapHead', 0, { fadeIn: 0, fadeOut: 0.35, loop: false, priority: 30 });
    for (let i = 0; i < tapFrames + 40; i++) adapter.update(16, p);
    eq('不可循环的 Idle 不会被启用（收尾停在绑定姿势）', adapter.idleState().active, false);
    near('拒绝 Idle 后 ParamAngleZ 仍是绑定姿势', adapter.getParameterValue('ParamAngleZ'), 0, 0.01);

    // 强制打开（排障开关）：淡入 Idle，时间轴在动作播放期间也继续走
    adapter.setAutoIdle(true, { loopSafeOnly: false });
    adapter.playMotion('TapHead', 0, { fadeIn: 0, fadeOut: 0.35, loop: false, priority: 30 });
    for (let i = 0; i < tapFrames + 60; i++) adapter.update(16, p);
    const idle1 = adapter.idleState();
    eq('强制打开后待机层启动', idle1.active, true);
    check('待机层权重已到 1', idle1.weight > 0.99, `w=${idle1.weight}`);
    const idleT1 = idle1.time;
    for (let i = 0; i < 30; i++) adapter.update(16, p);
    const idleT2 = adapter.idleState().time;
    check('待机时间轴在推进（+0.48s，不回第 0 帧）', Math.abs(idleT2 - idleT1 - 0.48) < 0.02,
      `${idleT1.toFixed(3)} -> ${idleT2.toFixed(3)}`);
    adapter.playMotion('TapBody', 0, { fadeIn: 0, fadeOut: 0.35, loop: false, priority: 30 });
    for (let i = 0; i < 30; i++) adapter.update(16, p);
    const idleT3 = adapter.idleState().time;
    check('一次性动作播放期间待机时间轴继续走（+0.48s）', Math.abs(idleT3 - idleT2 - 0.48) < 0.02,
      `${idleT2.toFixed(3)} -> ${idleT3.toFixed(3)}`);
    adapter.setAutoIdle(false);
    for (let i = 0; i < 30; i++) adapter.update(16, p);
    eq('关掉待机层后 active=false', adapter.idleState().active, false);
    // 收尾：本块的 TapBody 是一次性高优先级动作，别把后面的用例带偏（playIdle 会被优先级挡住）
    adapter.stopMotion(0);
    adapter.update(16, p);

    // ── setPhysicsEnabled(false) 后物理输出不再更新 ──
    adapter.playIdle();
    for (let i = 0; i < 40; i++) { p.lookX = Math.sin(i * 0.3); adapter.update(16, p); }
    const hairBeforeOff = adapter.getParameterValue('ParamHairFront');
    const stepsBeforeOff = adapter.physics3.steps;
    adapter.setPhysicsEnabled(false);
    for (let i = 0; i < 30; i++) { p.lookX = Math.sin(i * 0.7); adapter.update(16, p); }
    near('关掉物理后 ParamHairFront 完全冻结', adapter.getParameterValue('ParamHairFront'), hairBeforeOff, 0);
    eq('关掉物理后物理步数不增长', adapter.physics3.steps, stepsBeforeOff);
    eq('关掉物理后 physicsDelta = 0', adapter._physicsDelta, 0);
    adapter.setPhysicsEnabled(true);
    for (let i = 0; i < 30; i++) { p.lookX = Math.cos(i * 0.5); adapter.update(16, p); }
    check('重新打开物理后头发参数恢复更新',
      Math.abs(adapter.getParameterValue('ParamHairFront') - hairBeforeOff) > 1e-6,
      `before=${hairBeforeOff}`);

    // ── 状态/统计形状 ──
    const stats = adapter.getStats();
    eq('getStats().motion.groups = 3', stats.motion.groups, 3);
    eq('getStats().motion.filesLoaded = 7', stats.motion.filesLoaded, 7);
    eq('getStats().physics.loaded = true', stats.physics.loaded, true);
    eq('getStats().physics.settings = 11', stats.physics.settings, 11);
    eq('getStats().motion 的当前状态可读', typeof stats.motion.current.active, 'boolean');
    const info = adapter.getAnimInfo();
    eq('getAnimInfo().groupSizes 里 TapHead = 3',
      info.groupSizes.find((g) => g.name === 'TapHead').count, 3);
    check('getAnimInfo().physics.lastMaxDelta 是有限数',
      Number.isFinite(info.physics.lastMaxDelta), fmt(info.physics.lastMaxDelta));

    // ── 热路径零分配（动作 + 物理在跑的时候）──
    const probe = { sort: 0, slice: 0, map: 0, filter: 0, every: 0, keys: 0, newFloat32: 0 };
    const orig = {
      sort: Array.prototype.sort, slice: Array.prototype.slice, map: Array.prototype.map,
      filter: Array.prototype.filter, every: Array.prototype.every, keys: Object.keys,
      Float32Array: globalThis.Float32Array,
    };
    Array.prototype.sort = function pSort(...a) { probe.sort++; return orig.sort.apply(this, a); };
    Array.prototype.slice = function pSlice(...a) { probe.slice++; return orig.slice.apply(this, a); };
    Array.prototype.map = function pMap(...a) { probe.map++; return orig.map.apply(this, a); };
    Array.prototype.filter = function pFilter(...a) { probe.filter++; return orig.filter.apply(this, a); };
    Array.prototype.every = function pEvery(...a) { probe.every++; return orig.every.apply(this, a); };
    Object.keys = function pKeys(...a) { probe.keys++; return orig.keys.apply(Object, a); };
    globalThis.Float32Array = new Proxy(orig.Float32Array, {
      construct(target, args) { probe.newFloat32++; return new target(...args); },
    });
    const hotFrames = 30;
    try {
      for (let i = 0; i < hotFrames; i++) {
        p.mouthOpen = 0.5 + 0.5 * Math.sin(i * 0.4);
        p.lookX = Math.sin(i * 0.23);
        adapter.update(16, p);
      }
    } finally {
      Array.prototype.sort = orig.sort;
      Array.prototype.slice = orig.slice;
      Array.prototype.map = orig.map;
      Array.prototype.filter = orig.filter;
      Array.prototype.every = orig.every;
      Object.keys = orig.keys;
      globalThis.Float32Array = orig.Float32Array;
    }
    eq('动作+物理 30 帧：没有 Object.keys', probe.keys, 0);
    eq('动作+物理 30 帧：没有 Array.prototype.slice', probe.slice, 0);
    eq('动作+物理 30 帧：没有 Array.prototype.map', probe.map, 0);
    eq('动作+物理 30 帧：没有 Array.prototype.filter', probe.filter, 0);
    eq('动作+物理 30 帧：没有 Array.prototype.sort', probe.sort, 0);
    eq('动作+物理 30 帧：没有 Array.prototype.every', probe.every, 0);
    eq('动作+物理 30 帧：没有 new Float32Array', probe.newFloat32, 0);
    eq('动作+物理 30 帧：allocStats.hotAllocs = 0', adapter.allocStats.hotAllocs, 0);
    eq('动作+物理 30 帧：staticCacheBuilds 仍为 1', adapter.allocStats.staticCacheBuilds, 1);

    // ── 每帧动画耗时（motion + 输入覆盖 + physics + pose，不含 Core）──
    adapter.resetProfile();
    let motionSum = 0;
    let overrideSum = 0;
    let physicsSum = 0;
    let poseSum = 0;
    const measureFrames = 120;
    for (let i = 0; i < measureFrames; i++) {
      p.lookX = Math.sin(i * 0.15);
      adapter.update(16, p);
      motionSum += adapter._animProfile.motionMs;
      overrideSum += adapter._animProfile.overrideMs;
      physicsSum += adapter._animProfile.physicsMs;
      poseSum += adapter._animProfile.poseMs;
    }
    const motionAvg = motionSum / measureFrames;
    const overrideAvg = overrideSum / measureFrames;
    const physicsAvg = physicsSum / measureFrames;
    const poseAvg = poseSum / measureFrames;
    const animAvg = motionAvg + overrideAvg + physicsAvg + poseAvg;
    console.log(`      每帧动画耗时（hk416，33~35 条曲线 + 11 组物理）：`
      + `motion ${motionAvg.toFixed(4)} ms / override ${overrideAvg.toFixed(4)} ms /`
      + ` physics ${physicsAvg.toFixed(4)} ms / pose ${poseAvg.toFixed(4)} ms`
      + ` → 合计 ${animAvg.toFixed(4)} ms/帧`);
    check('每帧动画耗时可接受（合计 < 2ms）', animAvg < 2, `animAvg=${animAvg}`);
    check('motion 阶段耗时 ≥ 0 且有限', Number.isFinite(motionAvg) && motionAvg >= 0, motionAvg);
    check('输入覆盖阶段耗时 ≥ 0 且有限', Number.isFinite(overrideAvg) && overrideAvg >= 0, overrideAvg);
    check('physics 阶段耗时 ≥ 0 且有限', Number.isFinite(physicsAvg) && physicsAvg >= 0, physicsAvg);
    check('pose 阶段耗时 ≥ 0 且有限', Number.isFinite(poseAvg) && poseAvg >= 0, poseAvg);
    check('动作曲线每帧真的被应用（applied > 0）',
      adapter._animProfile.motionCurvesApplied > 0, adapter._animProfile.motionCurvesApplied);

    await adapter.dispose();
    eq('hk416：dispose 后 physics3 = null', adapter.physics3, null);
    eq('hk416：dispose 后 playMotion 返回 false', adapter.playMotion('Idle', 0), false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

// ────────────────────────────── 9. 程序化待机（live2d-idle.js）适配器集成 ──────────────────────────────

/**
 * 这一节只做「适配器集成」的回归（模块级 150+ 断言在 test/live2d-idle.mjs）：
 * 默认关不改变旧行为、load({ idle }) 打开后参数真的动、口型不被写、外部 eyeBlink 协调、
 * 指针跟随、显式动作让位与恢复、blend 缩放、关闭回基准、热路径零分配。
 */
async function testProceduralIdle() {
  section('9. 程序化待机（live2d-idle.js）：默认关 / 打开 / eyeBlink 协调 / 动作让位 / 零分配');
  const params = { mouthOpen: 0, eyeBlink: 1, lookX: 0, lookY: 0, mood: 'neutral', speaking: false };

  // 默认关：不改变旧行为
  const off = await bootAdapter({ model3Path: HIYORI_MODEL3, baseDir: HIYORI_DIR, images: createMockImages(2) });
  eq('待机默认关：getIdleInfo().enabled = false', off.getIdleInfo().enabled, false);
  eq('待机默认关：getIdleInfo().loaded = true', off.getIdleInfo().loaded, true);
  let offAngleMax = 0;
  for (let i = 0; i < 120; i++) {
    off.update(16, params);
    offAngleMax = Math.max(offAngleMax, Math.abs(off.getParameterValue('ParamAngleX')));
  }
  check('待机默认关：ParamAngleX 保持基准（|x| < 0.01）', offAngleMax < 0.01, fmt(offAngleMax));
  eq('待机默认关：模块不被调用（stats.updates = 0）', off.getIdleInfo().stats.updates, 0);
  await off.dispose();

  // 打开：load({ idle: { enabled: true } })
  const on = await bootAdapter({
    model3Path: HIYORI_MODEL3, baseDir: HIYORI_DIR, images: createMockImages(2),
    bundle: { idle: { enabled: true, seed: 0x2f6e2b1 } },
  });
  eq('load({ idle }) 打开程序化待机', on.getIdleInfo().configured.enabled, true);
  eq('Hiyori 语义解析 20/22', on.getIdleInfo().paramInfo.resolvedCount, 20);
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, minB = Infinity, maxB = -Infinity;
  let minEye = 1, maxEye = 0, finite = true, mouthOk = true;
  for (let i = 0; i < 60 * 15; i++) {
    on.update(16, { ...params, mouthOpen: 0.6, speaking: i % 120 >= 60 });
    const x = on.getParameterValue('ParamAngleX');
    const z = on.getParameterValue('ParamAngleZ');
    const b = on.getParameterValue('ParamBodyAngleX');
    const breath = on.getParameterValue('ParamBreath');
    const eye = on.getParameterValue('ParamEyeLOpen');
    if (![x, z, b, breath, eye].every(Number.isFinite)) finite = false;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
    if (b < minB) minB = b;
    if (b > maxB) maxB = b;
    if (eye < minEye) minEye = eye;
    if (eye > maxEye) maxEye = eye;
    if (i > 90 && Math.abs(on.getParameterValue('ParamMouthOpenY') - 0.6) > 0.03) mouthOk = false;
  }
  check('打开后 15s：所有采样参数有限', finite);
  check('打开后 ParamAngleX 摆动（range > 0.8°）', maxX - minX > 0.8, fmt(maxX - minX));
  check('打开后 ParamAngleZ 歪头（range > 0.8°）', maxZ - minZ > 0.8, fmt(maxZ - minZ));
  check('打开后 ParamBodyAngleX 摆动（range > 0.4°）', maxB - minB > 0.4, fmt(maxB - minB));
  check('打开后 ParamEyeLOpen 眨眼（min < 0.5 / max > 0.9）', minEye < 0.5 && maxEye > 0.9, `${minEye}..${maxEye}`);
  check('打开后 ParamMouthOpenY 仍由总线驱动（≈0.6，待机不写口型）', mouthOk,
    fmt(on.getParameterValue('ParamMouthOpenY')));
  let vertexNan = 0;
  for (const arr of on.model.drawables.vertexPositions) {
    for (let k = 0; k < arr.length; k++) if (!Number.isFinite(arr[k])) vertexNan++;
  }
  eq('打开后 15s：drawable 顶点无 NaN', vertexNan, 0);
  const idleInfo = on.getIdleInfo();
  check('打开后待机写参数（writes > 0）', idleInfo.stats.writes > 0, fmt(idleInfo.stats.writes));
  check('打开后头部事件/歪头/眨眼都发生过',
    idleInfo.stats.targetCount > 0 && idleInfo.stats.tiltCount > 0 && idleInfo.stats.blinkEpisodes > 0,
    `target=${idleInfo.stats.targetCount} tilt=${idleInfo.stats.tiltCount} blink=${idleInfo.stats.blinkEpisodes}`);

  // 外部 eyeBlink（宿主自动眨眼）协调
  const episodesBefore = on.getIdleInfo().stats.blinkEpisodes;
  let externalEyeOk = true;
  for (let i = 0; i < 60 * 8; i++) {
    const blink = (i % 120) < 10 ? 0.25 : 1;
    on.update(16, { ...params, mouthOpen: 0.6, eyeBlink: blink });
    if (blink < 1) {
      const eye = on.getParameterValue('ParamEyeLOpen');
      if (eye > 0.55 + 1e-4) externalEyeOk = false;
      if (i % 120 >= 8 && (eye > 0.26 || eye < 0.24)) externalEyeOk = false;
    }
  }
  const afterExternal = on.getIdleInfo();
  check('外部 eyeBlink 被检测到（externalBlinkHolds >= 1）', afterExternal.stats.externalBlinkHolds >= 1,
    fmt(afterExternal.stats.externalBlinkHolds));
  eq('外部 eyeBlink 期间待机不叠加自己的眨眼（episodes 不增）', afterExternal.stats.blinkEpisodes, episodesBefore);
  check('外部 eyeBlink=0.25 时 ParamEyeLOpen 不被抬开/叠闭', externalEyeOk, fmt(on.getParameterValue('ParamEyeLOpen')));

  // 指针跟随与回中
  on.setIdlePointer(0.8, 0.5);
  for (let i = 0; i < 120; i++) on.update(16, params);
  check('setIdlePointer：ParamEyeBallX > 0.2', on.getParameterValue('ParamEyeBallX') > 0.2,
    fmt(on.getParameterValue('ParamEyeBallX')));
  check('setIdlePointer：ParamEyeBallY < -0.1', on.getParameterValue('ParamEyeBallY') < -0.1,
    fmt(on.getParameterValue('ParamEyeBallY')));
  on.clearIdlePointer();
  for (let i = 0; i < 60 * 5; i++) on.update(16, params);
  check('松开指针后 ParamEyeBallX 回中（|x| < 0.05）', Math.abs(on.getParameterValue('ParamEyeBallX')) < 0.05,
    fmt(on.getParameterValue('ParamEyeBallX')));

  // 显式动作让位与恢复（Hiyori 仓库资产不含 motion3 文件：这里直接注入显式动作权重；
  // 真 motion3 的让位回归见 test/live2d-idle.mjs 的 hk416 TapHead 用例）
  on._motion.active = true;
  on._motion.weight = 1;
  for (let i = 0; i < 45; i++) on.update(16, params);
  check('显式动作权重满时待机让位（gain < 0.1）', on.getIdleInfo().gain < 0.1, fmt(on.getIdleInfo().gain));
  on._motion.active = false;
  on._motion.weight = 0;
  for (let i = 0; i < 60 * 2; i++) on.update(16, params);
  check('显式动作结束后待机恢复（gain > 0.9 / active = true）',
    on.getIdleInfo().gain > 0.9 && on.getIdleInfo().active === true, fmt(on.getIdleInfo().gain));

  // blend 缩放
  on.setIdleBlend(0.5);
  for (let i = 0; i < 90; i++) on.update(16, params);
  near('setIdleBlend(0.5) 后 gain ≈ 0.5', on.getIdleInfo().gain, 0.5, 0.02);
  eq('setIdleBlend(2) clamp 到 1', on.setIdleBlend(2), 1);
  for (let i = 0; i < 90; i++) on.update(16, params);

  // 热路径零分配（待机 + 指针 + 说话一起跑）
  for (let i = 0; i < 120; i++) on.update(16, params);
  const probe = { sort: 0, slice: 0, map: 0, filter: 0, every: 0, keys: 0, newFloat32: 0 };
  const orig = {
    sort: Array.prototype.sort, slice: Array.prototype.slice, map: Array.prototype.map,
    filter: Array.prototype.filter, every: Array.prototype.every, keys: Object.keys,
    Float32Array: globalThis.Float32Array,
  };
  Array.prototype.sort = function pSort(...a) { probe.sort++; return orig.sort.apply(this, a); };
  Array.prototype.slice = function pSlice(...a) { probe.slice++; return orig.slice.apply(this, a); };
  Array.prototype.map = function pMap(...a) { probe.map++; return orig.map.apply(this, a); };
  Array.prototype.filter = function pFilter(...a) { probe.filter++; return orig.filter.apply(this, a); };
  Array.prototype.every = function pEvery(...a) { probe.every++; return orig.every.apply(this, a); };
  Object.keys = function pKeys(...a) { probe.keys++; return orig.keys.apply(Object, a); };
  globalThis.Float32Array = new Proxy(orig.Float32Array, {
    construct(target, args) { probe.newFloat32++; return new target(...args); },
  });
  let idleMsSum = 0;
  try {
    for (let i = 0; i < 30; i++) {
      on.setIdlePointer(Math.sin(i * 0.2), Math.cos(i * 0.2));
      on.update(16, { ...params, speaking: i % 10 >= 5 });
      idleMsSum += on._animProfile.idleMs;
    }
  } finally {
    Array.prototype.sort = orig.sort; Array.prototype.slice = orig.slice; Array.prototype.map = orig.map;
    Array.prototype.filter = orig.filter; Array.prototype.every = orig.every;
    Object.keys = orig.keys; globalThis.Float32Array = orig.Float32Array;
  }
  eq('待机+指针+说话 30 帧：没有 sort/slice/map/filter/every/Object.keys/new Float32Array',
    probe.sort + probe.slice + probe.map + probe.filter + probe.every + probe.keys + probe.newFloat32, 0);
  eq('待机+指针+说话 30 帧：allocStats.hotAllocs = 0', on.allocStats.hotAllocs, 0);
  eq('待机+指针+说话 30 帧：staticCacheBuilds 仍为 1', on.allocStats.staticCacheBuilds, 1);
  const idleAvgUs = (idleMsSum / 30) * 1000;
  check('待机阶段每帧耗时 < 200µs', Number.isFinite(idleAvgUs) && idleAvgUs < 200, `${idleAvgUs.toFixed(2)}µs`);
  console.log(`      程序化待机阶段：${idleAvgUs.toFixed(2)} µs/帧（Hiyori）`);
  eq('getStats().idle.version 可读', on.getStats().idle.version, '1.0.0');
  check('getAnimInfo().lastFrame.idleMs 有限', Number.isFinite(on.getAnimInfo().lastFrame.idleMs));

  // 关闭回基准（呼吸回到旧正弦映射）
  on.setIdleEnabled(false);
  for (let i = 0; i < 60 * 4; i++) on.update(16, params);
  near('关闭后 gain = 0', on.getIdleInfo().gain, 0, 1e-6);
  near('关闭后 ParamAngleX 回基准 0', on.getParameterValue('ParamAngleX'), 0, 1e-4);
  let breathMin = 1, breathMax = 0;
  for (let i = 0; i < 60 * 4; i++) {
    on.update(16, params);
    const v = on.getParameterValue('ParamBreath');
    if (v < breathMin) breathMin = v;
    if (v > breathMax) breathMax = v;
  }
  check('关闭后 ParamBreath 回到 time→ParamBreath 正弦（range > 0.3）', breathMax - breathMin > 0.3, fmt(breathMax - breathMin));
  await on.dispose();
}

// ────────────────────────────── main ──────────────────────────────

async function main() {
  const started = Date.now();
  console.log('自研引擎 · Live2D motions + physics + pose 无头验证');
  console.log(`  node ${process.version} · 零第三方依赖 · 真 Cubism Core + 真实 hk416 资产`);
  console.log(`  Core : ${CORE_PATH}`);
  console.log(`  Hiyori: ${HIYORI_MODEL3}`);

  await readFile(CORE_PATH);
  await readFile(join(HIYORI_DIR, 'Hiyori.moc3'));

  // hk416 真实资产：优先 lcard，其次旧 zip；都没有就明确失败（这套测试的价值就在“真文件”）
  let cardPath = LCARD;
  if (!existsSync(cardPath)) cardPath = LCARD_FALLBACK;
  if (!existsSync(cardPath)) {
    console.error(`\n✘ 找不到 hk416 卡片夹具：${LCARD}（也没有 ${LCARD_FALLBACK}）`);
    console.error('  这套测试要求用真实 motion3/physics3 验收，不会用自造数据冒充。');
    process.exitCode = 1;
    return;
  }
  const cardStat = await stat(cardPath);
  console.log(`  Card : ${cardPath} (${(cardStat.size / 1024 / 1024).toFixed(1)} MB)`);
  const zip = readZipIndex(await readFile(cardPath));
  const prefix = findHk416Prefix(zip);
  if (!prefix) {
    console.error('✘ 卡片里找不到 hk416.model3.json，无法跑真实资产断言');
    process.exitCode = 1;
    return;
  }
  const hk416 = { zip, prefix };
  console.log(`  ZIP  : ${zip.entries.size} 个条目，hk416 前缀 "${prefix}"`);

  testMotionParsing();
  testMotionBlending();
  testRealHk416Motions(hk416);
  testSyntheticPhysics();
  testRealHk416Physics(hk416);
  testPose();
  await testHiyoriIntegration();
  await testHk416Integration(hk416);
  await testProceduralIdle();

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const elapsed = Date.now() - started;
  console.log('\n──────────────────────────────────────────────');
  console.log(`结果：${passed} 通过 / ${failed} 失败（共 ${results.length} 条断言，耗时 ${elapsed} ms）`);
  if (failed === 0) {
    console.log('全绿：四种段类型 + 真 hk416 motion3/physics3 + pose 互斥 + 适配器集成 + 零分配 ✔');
  } else {
    console.log('存在失败断言：');
    for (const r of results.filter((item) => !item.ok)) console.log(`  - ${r.label}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('\n测试进程异常退出：');
  console.error(err);
  process.exitCode = 1;
});
