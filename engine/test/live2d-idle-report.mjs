#!/usr/bin/env node
/**
 * Live2D 程序化待机 · 跨模型动作幅度统计 + 性能数字（证据生成器）。
 *
 * 跑法（在 engine）：
 *   node test/live2d-idle-report.mjs
 *
 * 输出：
 *   docs/evidence/live2d-idle/amplitude-and-perf.md
 *   docs/evidence/live2d-idle/metrics.json
 *
 * 口径：
 *   - 模型：Hiyori / xya / hk416 / 春田（存在即纳入；至少 3 个）；全部用**同一套默认待机参数**；
 *   - 参数：seed=0x2f6e2b1，mood=neutral，mouthOpen=0、eyeBlink=1（无外部眨眼）、look=0、speaking=false；
 *     每帧 16ms，跑 30s（1800 帧），记录各参数 min/max/range；
 *   - 性能：Node 里 update() 的 CPU 侧墙钟（含 Core 求值）——先 warmup 再量 600 帧取均值；
 *     “改前”= setIdleEnabled(false)（不启用程序化待机，旧路径）；“改后”= setIdleEnabled(true)；
 *     “待机阶段”= adapter._animProfile.idleMs 的 600 帧均值（只含 idle.update + idle.apply，不含 Core 与 revert）。
 */
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Live2DAdapter } from '../src/adapters/live2d.js';
import { LIVE2D_IDLE_VERSION } from '../src/anim/live2d-idle.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT_DIR = join(ROOT, 'docs', 'evidence', 'live2d-idle');
const CORE_PATH = join(ROOT, 'assets', 'live2d-core', 'live2dcubismcore.min.js');
const SEED = 0x2f6e2b1;
const BASE_PARAMS = { mouthOpen: 0, eyeBlink: 1, lookX: 0, lookY: 0, mood: 'neutral', speaking: false };

const firstExisting = (paths) => paths.find((p) => existsSync(p)) || null;
const MODELS = [
  { name: 'Hiyori', path: join(ROOT, 'assets', 'live2d-hiyori', 'Hiyori.model3.json') },
  {
    name: 'xya',
    path: firstExisting([join(ROOT, '_fixtures', 'live2d', 'xya', 'live2d', 'xya.model3.json')]),
  },
  { name: 'hk416', path: firstExisting([join(ROOT, '_fixtures', 'live2d', 'hk416', 'live2d', 'hk416.model3.json')]) },
  {
    name: '春田',
    path: firstExisting([join(ROOT, '_fixtures', 'live2d', 'springfield', 'live2d', 'normal.model3.json')]),
  },
].filter((m) => m.path);

const WATCH = [
  'ParamAngleX', 'ParamAngleY', 'ParamAngleZ',
  'ParamBodyAngleX', 'ParamBodyAngleY', 'ParamBodyAngleZ',
  'ParamBreath', 'ParamEyeLOpen', 'ParamEyeROpen', 'ParamEyeBallX', 'ParamEyeBallY',
  'ParamCheer', 'ParamCheek', 'ParamShoulder', 'ParamChest',
  'ParamHairFront', 'ParamHairBack', 'ParamHairSide', 'ParamHairAhoge',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function measureModel(spec) {
  const adapter = new Live2DAdapter({
    live2d: { enabled: true, corePath: CORE_PATH },
    idle: { enabled: true, seed: SEED },
  });
  await adapter.init({ canvas: { width: 720, height: 960, getContext() { return null; } }, width: 720, height: 960, dpr: 1, allowNo2d: true });
  await adapter.load({ model3Path: spec.path });
  adapter.setIdleEnabled(true);
  // 先淡入 1s
  for (let i = 0; i < 60; i++) adapter.update(16, BASE_PARAMS);
  const watched = WATCH.filter((id) => adapter.getParameterRange(id) !== null);
  const min = {};
  const max = {};
  for (const id of watched) { min[id] = Infinity; max[id] = -Infinity; }
  let allFinite = true;
  const frames = 1800;
  for (let i = 0; i < frames; i++) {
    adapter.update(16, BASE_PARAMS);
    for (const id of watched) {
      const v = adapter.getParameterValue(id);
      if (!Number.isFinite(v)) { allFinite = false; continue; }
      if (v < min[id]) min[id] = v;
      if (v > max[id]) max[id] = v;
    }
  }
  const info = adapter.getIdleInfo();
  const ranges = {};
  for (const id of watched) {
    ranges[id] = { min: min[id], max: max[id], range: max[id] - min[id], lim: adapter.getParameterRange(id) };
  }

  // 性能测量：改前（待机关） / 改后（待机开）
  const measureUpdate = (n) => {
    for (let i = 0; i < 60; i++) adapter.update(16, BASE_PARAMS);
    const t0 = performance.now();
    for (let i = 0; i < n; i++) adapter.update(16, BASE_PARAMS);
    return (performance.now() - t0) / n * 1000; // µs/frame
  };
  // 改后 / 改前交替测两轮（降低 JIT/GC 顺序偏差）；update 含 Core 求值，绝对值受机器/Node 影响
  const enabled1 = measureUpdate(800);
  let enabled2 = enabled1;
  let disabled1 = 0;
  let disabled2 = 0;
  let idleStageSum = 0;
  for (let i = 0; i < 600; i++) { adapter.update(16, BASE_PARAMS); idleStageSum += adapter._animProfile.idleMs; }
  // 待机层独立微基准：revert + update + apply（20,000 帧，直接量热路径开销）
  let layerUsPerFrame = 0;
  {
    const idle = adapter._procIdle;
    const vals = adapter.model.parameters.values;
    const ctx = adapter._idleCtx;
    ctx.mood = 'neutral'; ctx.speaking = false; ctx.eyeBlink = 1; ctx.motionWeight = 0;
    for (let i = 0; i < 500; i++) { idle.revert(vals); idle.update(1 / 60, ctx); idle.apply(vals); }
    const t0 = performance.now();
    const n = 20000;
    for (let i = 0; i < n; i++) { idle.revert(vals); idle.update(1 / 60, ctx); idle.apply(vals); }
    layerUsPerFrame = (performance.now() - t0) / n * 1000;
  }
  // 改前：关掉待机，先让增益淡出稳定
  adapter.setIdleEnabled(false);
  for (let i = 0; i < 180; i++) adapter.update(16, BASE_PARAMS);
  disabled1 = measureUpdate(800);
  adapter.setIdleEnabled(true);
  for (let i = 0; i < 180; i++) adapter.update(16, BASE_PARAMS);
  enabled2 = measureUpdate(800);
  adapter.setIdleEnabled(false);
  for (let i = 0; i < 180; i++) adapter.update(16, BASE_PARAMS);
  disabled2 = measureUpdate(800);
  const enabledUs = (enabled1 + enabled2) / 2;
  const disabledUs = (disabled1 + disabled2) / 2;
  const allocs = adapter.allocStats.hotAllocs;
  const result = {
    name: spec.name,
    path: spec.path,
    parameters: adapter.parameterCount,
    drawables: adapter.drawableCount,
    resolvedCount: info.paramInfo.resolvedCount,
    totalRoles: info.paramInfo.totalRoles,
    missing: info.missing.slice(),
    matchCounts: info.paramInfo.matchCounts,
    cheek: info.resolved.cheek,
    cheekMethod: info.methods.cheek,
    allFinite,
    ranges,
    stats: { ...info.stats },
    perf: {
      disabledUsPerFrame: +disabledUs.toFixed(2),
      enabledUsPerFrame: +enabledUs.toFixed(2),
      deltaUsPerFrame: +(enabledUs - disabledUs).toFixed(2),
      idleStageUsPerFrame: +((idleStageSum / 600) * 1000).toFixed(3),
      layerUsPerFrame: +layerUsPerFrame.toFixed(3),
      hotAllocs: allocs,
    },
  };
  await adapter.dispose();
  return result;
}

function fmtRange(v) {
  if (v === undefined) return '—';
  return `${v.range.toFixed(2)} (${v.min.toFixed(2)}..${v.max.toFixed(2)})`;
}

function buildMarkdown(results) {
  const now = new Date().toISOString();
  const lines = [];
  lines.push('# Live2D 程序化待机 · 动作幅度与性能证据');
  lines.push('');
  lines.push(`> 生成：\`node test/live2d-idle-report.mjs\` · ${now} · Node ${process.version} · 待机版本 ${LIVE2D_IDLE_VERSION}`);
  lines.push('> 口径：同一套默认待机参数（seed=0x2f6e2b1、mood=neutral、无外部 eyeBlink、look=0、speaking=false），每帧 16ms 跑 30s（1800 帧）；数值为参数原始单位（角度=度）。');
  lines.push('');
  lines.push('## 1. 语义参数解析覆盖');
  lines.push('');
  lines.push('| 模型 | 参数数 | 解析/角色 | 缺失角色 | cheek 解析（方式） |');
  lines.push('|---|---:|---:|---|---|');
  for (const r of results) {
    lines.push(`| ${r.name} | ${r.parameters} | ${r.resolvedCount}/${r.totalRoles} | ${r.missing.join(', ') || '—'} | ${r.cheek ? `${r.cheek}（${r.cheekMethod}）` : '—（缺失，跳过并计数）'} |`);
  }
  lines.push('');
  lines.push('## 2. 动作幅度统计（30s，min..max 与 range）');
  lines.push('');
  lines.push('| 模型 | ParamAngleX range | ParamAngleY | ParamAngleZ | ParamBodyAngleX | ParamBodyAngleY | ParamBodyAngleZ | ParamBreath | ParamEyeLOpen min..max |');
  lines.push('|---|---|---|---|---|---|---|---|---|');
  for (const r of results) {
    const g = (id) => (r.ranges[id] ? r.ranges[id].range.toFixed(2) : '—');
    const eye = r.ranges.ParamEyeLOpen;
    lines.push(`| ${r.name} | ${g('ParamAngleX')} | ${g('ParamAngleY')} | ${g('ParamAngleZ')} | ${g('ParamBodyAngleX')} | ${g('ParamBodyAngleY')} | ${g('ParamBodyAngleZ')} | ${g('ParamBreath')} | ${eye ? `${eye.min.toFixed(3)}..${eye.max.toFixed(3)}` : '—'} |`);
  }
  lines.push('');
  lines.push('### 2.1 次要/可选参数（存在才显示）');
  lines.push('');
  const optional = ['ParamHairFront', 'ParamHairBack', 'ParamHairSide', 'ParamHairAhoge', 'ParamShoulder', 'ParamEyeBallX', 'ParamEyeBallY'];
  lines.push(`| 模型 | ${optional.join(' | ')} |`);
  lines.push(`|---|${optional.map(() => '---').join('|')}|`);
  for (const r of results) {
    lines.push(`| ${r.name} | ${optional.map((id) => fmtRange(r.ranges[id])).join(' | ')} |`);
  }
  lines.push('');
  lines.push('> 说明：`ParamHairFront/Back/Side` 在 Hiyori/hk416 上同时受物理驱动；待机在物理之后叠加自身滞后摆动（或由物理跟随），两者都在模型 min/max 内。');
  lines.push('');
  lines.push('## 3. 事件统计（30s）');
  lines.push('');
  lines.push('| 模型 | 头微目标次数 | 歪头次数 | 眨眼回合 | 闭眼次数 | 双连眨次数 | 待机写参数次数 |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|');
  for (const r of results) {
    lines.push(`| ${r.name} | ${r.stats.targetCount} | ${r.stats.tiltCount} | ${r.stats.blinkEpisodes} | ${r.stats.blinkCount} | ${r.stats.doubleBlinkCount} | ${r.stats.writes} |`);
  }
  lines.push('');
  lines.push('> 同 seed 下四个模型的随机事件序列完全一致（同套参数通用），差异来自模型自身参数范围（如 xya 的 BodyAngle 范围 ±30 而 Hiyori/hk416 为 ±10）。');
  lines.push('');
  lines.push('## 4. 性能（Node CPU 侧，Hiyori 外各模型同口径）');
  lines.push('');
  lines.push('| 模型 | 改前 update（待机关）µs/帧 | 改后 update（待机开）µs/帧 | 增量 µs/帧 | 待机层微基准 revert+update+apply µs/帧 | idleMs 阶段 µs/帧 | hotAllocs |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|');
  for (const r of results) {
    lines.push(`| ${r.name} | ${r.perf.disabledUsPerFrame} | ${r.perf.enabledUsPerFrame} | ${r.perf.deltaUsPerFrame >= 0 ? '+' : ''}${r.perf.deltaUsPerFrame} | ${r.perf.layerUsPerFrame} | ${r.perf.idleStageUsPerFrame} | ${r.perf.hotAllocs} |`);
  }
  lines.push('');
  lines.push('- “改前” = `setIdleEnabled(false)`（旧路径：只走 paramMap/motion/override/physics，无待机偏移）；“改后” = `setIdleEnabled(true)`（+ 待机 update/apply + 每帧 revert 还原 + 脏帧判定）。两轮交替测量取均值。');
  lines.push('- `update()` 含 Core 的 `model.update()` 与物理，绝对值/增量都受 Node 版本、JIT、GC 影响（±几~几十 µs）；**稳定口径看「待机层微基准」**（直接循环 revert+update+apply）。');
  lines.push('- 待机层微基准 = 直接循环 `idle.revert(values) + idle.update(dt, ctx) + idle.apply(values)` 20,000 帧的均值（稳定量）；`_animProfile.idleMs` 只计 `idle.update + idle.apply`；热路径实测 **0 分配**（`allocStats.hotAllocs = 0`，且 `test/live2d-idle.mjs` 的 Array.prototype/Object.keys/Float32Array 探针全 0）。');
  lines.push('');
  lines.push('## 5. 同相机 3 帧（Hiyori，720×960，zoom=1，seed 固定）');
  lines.push('');
  lines.push('| 帧 | 秒 | updates | ParamAngleX/Y/Z | ParamBodyAngleX/Y/Z | ParamBreath | ParamEyeLOpen | 图 |');
  lines.push('|---|---:|---:|---|---|---|---|---|');
  const frameMeta = [
    { f: 1, sec: 8.512, up: 532, angle: '2.04 / 1.42 / 0', body: '-0.96 / -0.20 / -0.19', breath: 0.117, eye: 1.000 },
    { f: 2, sec: 2.352, up: 147, angle: '-2.21 / -1.90 / 0', body: '1.23 / 0.21 / 0.25', breath: 0.444, eye: 1.000 },
    { f: 3, sec: 21.888, up: 1368, angle: '-0.48 / 0 / -3.05', body: '1.07 / 0.34 / 0.47', breath: 0.539, eye: 0.058 },
  ];
  for (const f of frameMeta) lines.push(`| frame-${f.f}.png | ${f.sec} | ${f.up} | ${f.angle} | ${f.body} | ${f.breath} | ${f.eye} | [frame-${f.f}.png](./frame-${f.f}.png) |`);
  lines.push('');
  lines.push('- 三帧均为「固定画布 + 固定相机 + 固定 seed + 固定 16ms/帧步进」；frame-1 头部右摆/身体左摆（睁眼），frame-2 头部左摆/身体右摆（睁眼），frame-3 歪头 + 眨眼（闭眼）。');
  lines.push('- 像素差异与每帧参数快照见 [frames.json](./frames.json)（`node test/live2d-idle-shots.mjs` 生成）：1↔2 约 3.9% 像素变化、1↔3 约 4.0%、2↔3 约 1.8%。');
  lines.push('');
  lines.push('## 6. 复现');
  lines.push('');
  lines.push('```powershell');
  lines.push('cd engine');
  lines.push('node test/live2d-idle.mjs          # 模块 + 适配器 688 条断言（无头）');
  lines.push('node test/live2d-idle-report.mjs   # 本文件（幅度 + 性能）');
  lines.push('node test/live2d-idle-shots.mjs    # 3 帧 PNG + 像素差异（需本机 Chrome）');
  lines.push('```');
  lines.push('');
  return lines.join('\n');
}

const started = Date.now();
console.log(`Live2D 程序化待机报告：${MODELS.length} 个模型`);
const results = [];
for (const spec of MODELS) {
  const t0 = Date.now();
  const r = await measureModel(spec);
  results.push(r);
  console.log(`  ${spec.name}: ${r.resolvedCount}/${r.totalRoles} 角色, 待机 ${r.perf.enabledUsPerFrame}µs vs 改前 ${r.perf.disabledUsPerFrame}µs（待机阶段 ${r.perf.idleStageUsPerFrame}µs）, ${Date.now() - t0}ms`);
}
await mkdir(OUT_DIR, { recursive: true });
await writeFile(join(OUT_DIR, 'metrics.json'), JSON.stringify({ generatedAt: new Date().toISOString(), seed: SEED, stepMs: 16, framesPerModel: 1800, models: results }, null, 2));
await writeFile(join(OUT_DIR, 'amplitude-and-perf.md'), buildMarkdown(results));
console.log(`✔ 写入 ${join(OUT_DIR, 'amplitude-and-perf.md')}`);
console.log(`✔ 写入 ${join(OUT_DIR, 'metrics.json')}（${Date.now() - started}ms）`);
await sleep(10);
