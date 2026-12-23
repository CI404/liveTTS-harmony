#!/usr/bin/env node
/**
 * 自研引擎 · Live2D 适配器 CPU 侧基准（真 Cubism Core + 真 Hiyori，零第三方依赖）
 *
 * 跑法：
 *   cd engine
 *   node test/bench-live2d.mjs
 *
 * ⚠️ **诚实的边界**：
 *   这个脚本跑在 node 里，没有 vsync、没有宿主 Canvas2D、没有 GPU，**测不出真实帧率**。
 *   它测的是**适配器 CPU 侧的每帧阶段成本**与**分配/泄漏行为**：
 *     coreUpdateMs —— _applyParameters() + model.update()（Cubism Core JS/WASM，我们的成本）
 *     readVertsMs  —— 刷新 vertexPositions/opacities + 包围盒/剔除 + 排序复用检查
 *     submitMs     —— Canvas2D 逐三角形 drawImage 的**JS 调用开销**（mock 宿主，不含真实光栅化）
 *     totalMs      —— 整帧 CPU（coreUpdateMs + 本帧 render 墙钟）
 *   真实 fps / GPU 成本必须在浏览器（test/live2d.html + chrome --headless 截图/计时）或
 *   麒麟手机上确认。见 docs/PERF_KIRIN.md §2。
 *
 * 输出：3 轮 × 600 帧的各阶段 均值/P50/P95/最大值；submitMesh 路径（面向 WebGL 渲染器）
 *       单独的 300 帧；零分配计数；强制 GC 后的堆稳定性（泄漏检查）。
 * 断言失败 → exit code 1。
 */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import v8 from 'node:v8';
import vm from 'node:vm';

import { Live2DAdapter } from '../src/adapters/live2d.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CORE_PATH = join(ROOT, 'assets', 'live2d-core', 'live2dcubismcore.min.js');
const MODEL_DIR = join(ROOT, 'assets', 'live2d-hiyori');
const MODEL3_PATH = join(MODEL_DIR, 'Hiyori.model3.json');

const ROUNDS = 3;
const FRAMES_PER_ROUND = 600;
const SUBMIT_FRAMES = 300;

const results = [];
function check(label, pass, detail = '') {
  const ok = !!pass;
  results.push({ label, ok });
  console.log(`  ${ok ? '✔' : '✘'} ${label}${ok ? '' : `   ← ${detail}`}`);
  return ok;
}
function fmt(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(4) : String(value);
}

// ── mock canvas（零分配，只计数：bench 的 JS 侧开销贴近真实调用次数）──
function createMockCanvas() {
  const counts = { calls: 0, drawImage: 0 };
  const ctx = {
    globalAlpha: 1, fillStyle: '#000', strokeStyle: '#000', lineWidth: 1,
    imageSmoothingEnabled: false, imageSmoothingQuality: 'low',
  };
  for (const n of [
    'setTransform', 'translate', 'rotate', 'scale', 'clearRect', 'fillRect',
    'moveTo', 'lineTo', 'quadraticCurveTo', 'bezierCurveTo', 'arc', 'ellipse',
    'transform', 'save', 'restore', 'beginPath', 'closePath', 'fill', 'stroke', 'clip',
  ]) ctx[n] = () => { counts.calls++; };
  ctx.drawImage = () => { counts.calls++; counts.drawImage++; };
  return { width: 600, height: 800, ctx, counts, getContext: (type) => (type === '2d' ? ctx : null) };
}

function createMockImages(count = 2) {
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = { width: 2048, height: 2048, naturalWidth: 2048, naturalHeight: 2048, src: `mock-${i}.png`, mock: true };
  }
  return out;
}

// ── 统计工具（bench 自身允许分配；这里不是热路径）──
function stageStats(values) {
  const n = values.length;
  if (n === 0) return { n: 0, mean: 0, p50: 0, p95: 0, max: 0, min: 0 };
  const copy = new Float64Array(values);
  copy.sort();
  let sum = 0;
  for (let i = 0; i < n; i++) sum += copy[i];
  return {
    n,
    mean: sum / n,
    p50: copy[Math.min(n - 1, Math.floor(n * 0.5))],
    p95: copy[Math.min(n - 1, Math.floor(n * 0.95))],
    max: copy[n - 1],
    min: copy[0],
  };
}

function printTable(title, stages) {
  console.log(`\n${title}`);
  console.log('  ┌─────────────────┬────────────┬────────────┬────────────┬────────────┬────────────┐');
  console.log('  │ 阶段            │ 均值 ms    │ P50 ms     │ P95 ms     │ 最大 ms    │ 最小 ms    │');
  console.log('  ├─────────────────┼────────────┼────────────┼────────────┼────────────┼────────────┤');
  for (const [name, s] of stages) {
    console.log(`  │ ${name.padEnd(15)} │ ${fmt(s.mean).padStart(10)} │ ${fmt(s.p50).padStart(10)} │ ${fmt(s.p95).padStart(10)} │ ${fmt(s.max).padStart(10)} │ ${fmt(s.min).padStart(10)} │`);
  }
  console.log('  └─────────────────┴────────────┴────────────┴────────────┴────────────┴────────────┘');
  const avg = stages.find(([n]) => n === 'totalMs');
  if (avg) {
    console.log(`  提示：totalMs 均值 ${fmt(avg[1].mean)} ms → 单帧 CPU 理论上限 ${fmt(1000 / Math.max(avg[1].mean, 1e-9))} fps；`
      + '这是按单帧成本换算的**理论值，不是实测 fps**（真实帧率受 vsync/合成器/GPU/宿主影响）。');
  }
}

function tryEnableGc() {
  try {
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc');
    if (typeof gc === 'function') return gc;
  } catch { /* 忽略：没有 GC 时泄漏检查降级为报告 */ }
  return null;
}

// ────────────────────────────── main ──────────────────────────────

async function main() {
  const started = Date.now();
  console.log('自研引擎 · Live2D 适配器 CPU 侧基准');
  console.log(`  node ${process.version} · 真 Cubism Core + 真 Hiyori · 零第三方依赖`);
  console.log('  ⚠️ node 无 vsync / 宿主 Canvas2D / GPU：这里输出的是 CPU 阶段耗时与分配行为，不是真实 fps。');

  const adapter = new Live2DAdapter();
  const canvas = createMockCanvas();
  await adapter.init({ canvas, width: 600, height: 800, dpr: 1 });
  await adapter.load({
    corePath: CORE_PATH,
    model3Path: MODEL3_PATH,
    baseDir: MODEL_DIR,
    images: createMockImages(2),
  });
  adapter.configurePerf({ profile: true, cull: true });

  console.log(`\n  模型：${adapter.drawableCount} drawable · ${adapter.parameterCount} 参数 · ${adapter.textures.filter(Boolean).length} 贴图 · dpr=${adapter.dpr}`);
  console.log(`  静态缓存：uv=${adapter.staticCache.cachedArrays.uvs} indices=${adapter.staticCache.cachedArrays.indices}`
    + ` drawOrders=${adapter.staticCache.cachedArrays.drawOrders} maskCounts=${adapter.staticCache.cachedArrays.maskCounts}`
    + ` bbox=${adapter.staticCache.bboxBytes} B`);
  const cacheSnapshot = {
    uvs: adapter._cache.uvs.length,
    indices: adapter._cache.indices.length,
    sequence: adapter._drawSequence.length,
    visiblePool: adapter._framePool.visible.length,
    ringSize: adapter._profileRingSize,
  };

  // 预热：让 JIT 与 Core 进入稳态
  const p = { mouthOpen: 0, eyeBlink: 1, lookX: 0, lookY: 0, mood: 'neutral', speaking: false, time: 0 };
  for (let i = 0; i < 240; i++) {
    p.mouthOpen = 0.5 + 0.5 * Math.sin(i * 0.3);
    p.time = i / 60;
    adapter.update(16, p);
    adapter.render(i * 16);
  }
  adapter.resetProfile();

  // ── 3 轮 × 600 帧：每帧收 4 个阶段值 ──
  const gc = tryEnableGc();
  console.log(`\n  泄漏检查：${gc ? '已启用 --expose-gc 强制回收' : '当前环境拿不到 gc()，只报告堆大小、不做断言'}`);
  const roundSummaries = [];
  const heapAfterGc = [];
  const totalDrawImages = [];
  for (let round = 0; round < ROUNDS; round++) {
    const core = new Float64Array(FRAMES_PER_ROUND);
    const read = new Float64Array(FRAMES_PER_ROUND);
    const submit = new Float64Array(FRAMES_PER_ROUND);
    const total = new Float64Array(FRAMES_PER_ROUND);
    let nan = 0;
    let totalLtCore = 0;
    let totalLtRead = 0;
    let totalLtSubmit = 0;
    let negative = 0;

    const drawBefore = canvas.counts.drawImage;
    adapter.resetProfile(); // 每轮清空环形缓冲，样本数才等于本轮帧数
    const wallStart = performance.now();
    for (let i = 0; i < FRAMES_PER_ROUND; i++) {
      p.mouthOpen = 0.5 + 0.5 * Math.sin(i * 0.31);
      p.lookX = Math.sin(i * 0.11);
      p.lookY = Math.cos(i * 0.07) * 0.5;
      p.eyeBlink = (i % 90) < 6 ? 0.05 : 1;
      p.mood = i < 200 ? 'neutral' : i < 400 ? 'happy' : 'angry';
      p.speaking = (i % 20) < 10;
      p.time = (i + round * FRAMES_PER_ROUND) / 60;
      adapter.update(16, p);
      adapter.render(i * 16 + round * 100000);
      const pr = adapter.profile; // 复用对象，读数字（不要保存引用）
      core[i] = pr.coreUpdateMs;
      read[i] = pr.readVertsMs;
      submit[i] = pr.submitMs;
      total[i] = pr.totalMs;
      if (!Number.isFinite(pr.coreUpdateMs) || !Number.isFinite(pr.readVertsMs)
        || !Number.isFinite(pr.submitMs) || !Number.isFinite(pr.totalMs)) nan++;
      if (pr.coreUpdateMs < 0 || pr.readVertsMs < 0 || pr.submitMs < 0 || pr.totalMs < 0) negative++;
      if (pr.totalMs < pr.coreUpdateMs) totalLtCore++;
      if (pr.totalMs < pr.readVertsMs) totalLtRead++;
      if (pr.totalMs < pr.submitMs) totalLtSubmit++;
    }
    const wallMs = performance.now() - wallStart;
    const drawImages = canvas.counts.drawImage - drawBefore;
    totalDrawImages.push(drawImages);

    const stats = {
      coreUpdateMs: stageStats(core),
      readVertsMs: stageStats(read),
      submitMs: stageStats(submit),
      totalMs: stageStats(total),
    };
    roundSummaries.push({ stats, wallMs, drawImages, nan, negative, totalLtCore, totalLtRead, totalLtSubmit });
    printTable(`第 ${round + 1} 轮（${FRAMES_PER_ROUND} 帧，墙钟 ${wallMs.toFixed(1)} ms，`
      + `drawImage ${drawImages} 次 ≈ ${(drawImages / FRAMES_PER_ROUND).toFixed(1)}/帧）`,
    Object.entries(stats));

    // 每轮断言：数值合法性
    check(`第 ${round + 1} 轮：4 个阶段全部为有限数（无 NaN/Infinity）`, nan === 0, `nan=${nan}`);
    check(`第 ${round + 1} 轮：4 个阶段耗时都非负`, negative === 0, `negative=${negative}`);
    check(`第 ${round + 1} 轮：totalMs ≥ coreUpdateMs（整帧包含 Core 求值）`, totalLtCore === 0, `违规=${totalLtCore}`);
    check(`第 ${round + 1} 轮：totalMs ≥ readVertsMs`, totalLtRead === 0, `违规=${totalLtRead}`);
    check(`第 ${round + 1} 轮：totalMs ≥ submitMs`, totalLtSubmit === 0, `违规=${totalLtSubmit}`);
    check(`第 ${round + 1} 轮：每个样本都触发了 profile 记录`, adapter.profile.frames === FRAMES_PER_ROUND,
      `frames=${adapter.profile.frames}`);
    check(`第 ${round + 1} 轮：一帧真的在画（drawImage > 1000/帧）`, drawImages > 1000, `drawImage=${drawImages}`);

    if (gc) {
      gc();
      heapAfterGc.push(process.memoryUsage().heapUsed);
      console.log(`      第 ${round + 1} 轮强制 GC 后堆：${(heapAfterGc[round] / 1024 / 1024).toFixed(2)} MB`);
    }
  }

  // ── 汇总（3 轮均值）──
  const avgOf = (key) => stageStats(roundSummaries.map((r) => r.stats[key].mean));
  console.log('\n  三轮汇总（各阶段均值再取均值）：');
  const summaryStages = [
    ['coreUpdateMs', avgOf('coreUpdateMs')],
    ['readVertsMs', avgOf('readVertsMs')],
    ['submitMs', avgOf('submitMs')],
    ['totalMs', avgOf('totalMs')],
  ];
  printTable('  汇总', summaryStages);

  // ── submitMesh 路径（面向 WebGL 渲染器：不含真实 GPU，只测适配器侧提交成本）──
  console.log('\n  submitMesh 路径（sink 为 no-op，只测适配器侧组装/提交成本；真实 GPU 成本不在这里）');
  const sink = {
    frames: 0,
    meshes: 0,
    triangles: 0,
    beginFrame() { this.frames++; },
    submitMesh(mesh) {
      // 触碰关键字段，防止 V8 把提交循环优化掉
      this.meshes++;
      this.triangles += (mesh.indexCount / 3) | 0;
      if (mesh.opacity < 0) this.opacity = mesh.opacity;
    },
    endFrame() {},
  };
  adapter.resetProfile();
  const sCore = new Float64Array(SUBMIT_FRAMES);
  const sRead = new Float64Array(SUBMIT_FRAMES);
  const sSubmit = new Float64Array(SUBMIT_FRAMES);
  const sTotal = new Float64Array(SUBMIT_FRAMES);
  let sNan = 0;
  const submitWallStart = performance.now();
  for (let i = 0; i < SUBMIT_FRAMES; i++) {
    p.mouthOpen = 0.5 + 0.5 * Math.sin(i * 0.33);
    p.time = i / 60;
    adapter.update(16, p);
    adapter.submitMesh(sink);
    const pr = adapter.profile;
    sCore[i] = pr.coreUpdateMs;
    sRead[i] = pr.readVertsMs;
    sSubmit[i] = pr.submitMs;
    sTotal[i] = pr.totalMs;
    if (!Number.isFinite(pr.totalMs)) sNan++;
  }
  const submitWallMs = performance.now() - submitWallStart;
  console.log(`  ${SUBMIT_FRAMES} 帧墙钟 ${submitWallMs.toFixed(1)} ms；提交 drawable ${(sink.meshes / SUBMIT_FRAMES).toFixed(1)} 个/帧，`
    + `三角形 ${(sink.triangles / SUBMIT_FRAMES).toFixed(1)} 个/帧，beginFrame ${sink.frames} 次`);
  printTable('  submitMesh 阶段', [
    ['coreUpdateMs', stageStats(sCore)],
    ['readVertsMs', stageStats(sRead)],
    ['submitMs', stageStats(sSubmit)],
    ['totalMs', stageStats(sTotal)],
  ]);
  check('submitMesh：采样值无 NaN', sNan === 0, `nan=${sNan}`);
  check('submitMesh：每帧都提交了 drawable（> 100/帧）', sink.meshes / SUBMIT_FRAMES > 100,
    `${(sink.meshes / SUBMIT_FRAMES).toFixed(1)}/帧`);
  check('submitMesh：每帧三角形数 > 1000', sink.triangles / SUBMIT_FRAMES > 1000,
    `${(sink.triangles / SUBMIT_FRAMES).toFixed(1)}/帧`);
  check('submitMesh：beginFrame 被调用 300 次', sink.frames === SUBMIT_FRAMES, `frames=${sink.frames}`);

  // ── WebGL 渲染器直连模式（src/render/webgl.js 的真实 API 形态，mock 掉 GL）──
  console.log('\n  WebGL 直连模式（registerTexture / beginFrame / submitMesh / endFrame 的 mock，'
    + '测适配器侧 NDC 换算 + 组装成本；真实 GPU 成本不在这里）');
  const gpu = {
    frames: 0,
    meshes: 0,
    triangles: 0,
    registers: 0,
    idle: 0,
    registerTexture(key, source) {
      this.registers++;
      return { id: this.registers, key, renderer: this, glTexture: {}, width: 2048, height: 2048 };
    },
    beginFrame() { this.frames++; },
    submitMesh(mesh) {
      this.meshes++;
      this.triangles += (mesh.indexCount / 3) | 0;
      // 触碰 positions（防止 NDC 换算被优化掉），不保存引用
      if (mesh.positions.length < 0) this.idle++;
      return true;
    },
    endFrame() {},
    resize() {},
  };
  adapter.resetProfile();
  for (let i = 0; i < 5; i++) { adapter.update(16, p); adapter.submitMesh(gpu); } // 直连冷启动（注册贴图/分配 NDC 缓冲）
  adapter.resetProfile();
  const gpuBeginBase = gpu.frames;
  const gCore = new Float64Array(SUBMIT_FRAMES);
  const gRead = new Float64Array(SUBMIT_FRAMES);
  const gSubmit = new Float64Array(SUBMIT_FRAMES);
  const gTotal = new Float64Array(SUBMIT_FRAMES);
  const gpuWallStart = performance.now();
  for (let i = 0; i < SUBMIT_FRAMES; i++) {
    p.mouthOpen = 0.5 + 0.5 * Math.sin(i * 0.29);
    p.time = i / 60;
    adapter.update(16, p);
    adapter.submitMesh(gpu);
    const pr = adapter.profile;
    gCore[i] = pr.coreUpdateMs;
    gRead[i] = pr.readVertsMs;
    gSubmit[i] = pr.submitMs;
    gTotal[i] = pr.totalMs;
  }
  const gpuWallMs = performance.now() - gpuWallStart;
  console.log(`  ${SUBMIT_FRAMES} 帧墙钟 ${gpuWallMs.toFixed(1)} ms；提交 drawable ${(gpu.meshes / SUBMIT_FRAMES).toFixed(1)} 个/帧，`
    + `三角形 ${(gpu.triangles / SUBMIT_FRAMES).toFixed(1)} 个/帧，registerTexture 共 ${gpu.registers} 次（每张图集一次）`);
  printTable('  WebGL 直连阶段', [
    ['coreUpdateMs', stageStats(gCore)],
    ['readVertsMs', stageStats(gRead)],
    ['submitMs', stageStats(gSubmit)],
    ['totalMs', stageStats(gTotal)],
  ]);
  check('WebGL 直连：贴图只注册一次（2 张图集 → registers = 2）', gpu.registers === 2, `registers=${gpu.registers}`);
  check('WebGL 直连：drawable 提交数 > 100/帧', gpu.meshes / SUBMIT_FRAMES > 100,
    `${(gpu.meshes / SUBMIT_FRAMES).toFixed(1)}/帧`);
  check('WebGL 直连：三角形数 > 1000/帧', gpu.triangles / SUBMIT_FRAMES > 1000,
    `${(gpu.triangles / SUBMIT_FRAMES).toFixed(1)}/帧`);
  check('WebGL 直连：beginFrame 每帧一次', gpu.frames - gpuBeginBase === SUBMIT_FRAMES,
    `frames=${gpu.frames - gpuBeginBase}`);

  // ── 零分配 / 结构稳定 / 泄漏 ──
  console.log('\n  分配与泄漏检查：');
  const alloc = adapter.allocStats;
  console.log(`      allocStats：hotAllocs=${alloc.hotAllocs} staticCacheBuilds=${alloc.staticCacheBuilds}`
    + ` sequenceBuilds=${alloc.sequenceBuilds} sequenceReuses=${alloc.sequenceReuses}`
    + ` poolAllocations=${alloc.poolAllocations} skippedDirty=${alloc.skippedDirty} idleThrottled=${alloc.idleThrottled}`);
  check('热路径零分配：allocStats.hotAllocs = 0（2040+ 帧后）', alloc.hotAllocs === 0, `hotAllocs=${alloc.hotAllocs}`);
  check('静态缓存只构建一次（builds = 1）', alloc.staticCacheBuilds === 1, `builds=${alloc.staticCacheBuilds}`);
  // Cubism 的 renderOrders 会在参数状态改变（切情绪/眨眼等）时真的变化，
  // 所以「重建次数」应为「状态切换次数」量级，而不是每帧一次；复用次数应远超重建次数。
  check('绘制序只在 Core 的 renderOrders 真正变化时重建（builds < 60 / 2040 帧）',
    alloc.sequenceBuilds > 0 && alloc.sequenceBuilds < 60, `builds=${alloc.sequenceBuilds}`);
  check('绘制序绝大多数帧走复用（reuses > 1000）', alloc.sequenceReuses > 1000, `reuses=${alloc.sequenceReuses}`);
  check('帧池没有扩容（poolAllocations = 0）', alloc.poolAllocations === 0, `poolAllocations=${alloc.poolAllocations}`);

  const cacheNow = {
    uvs: adapter._cache.uvs.length,
    indices: adapter._cache.indices.length,
    sequence: adapter._drawSequence.length,
    visiblePool: adapter._framePool.visible.length,
    ringSize: adapter._profileRingSize,
  };
  check('多轮后缓存结构不增长（uv/indices/sequence/visiblePool/ringSize 不变）',
    JSON.stringify(cacheNow) === JSON.stringify(cacheSnapshot),
    `${JSON.stringify(cacheSnapshot)} → ${JSON.stringify(cacheNow)}`);

  if (gc && heapAfterGc.length === ROUNDS) {
    const delta = heapAfterGc[ROUNDS - 1] - heapAfterGc[0];
    console.log(`      强制 GC 后堆：第 1 轮 ${(heapAfterGc[0] / 1024 / 1024).toFixed(2)} MB → `
      + `第 ${ROUNDS} 轮 ${(heapAfterGc[ROUNDS - 1] / 1024 / 1024).toFixed(2)} MB（Δ ${(delta / 1024).toFixed(1)} KB）`);
    check('无泄漏：3 轮后保留堆增长 < 4 MB', delta < 4 * 1024 * 1024, `Δ=${(delta / 1024 / 1024).toFixed(2)} MB`);
    check('无泄漏：各轮保留堆没有单调暴涨（轮间差 < 2 MB）',
      Math.abs(heapAfterGc[2] - heapAfterGc[1]) < 2 * 1024 * 1024,
      `${(heapAfterGc[1] / 1024 / 1024).toFixed(2)} → ${(heapAfterGc[2] / 1024 / 1024).toFixed(2)} MB`);
  } else {
    console.log('      （当前环境没有 gc()，跳过保留堆断言；heapUsed 仍可参考）');
  }

  // ── 结论 + 诚实声明 ──
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const t = summaryStages.find(([n]) => n === 'totalMs')[1];
  console.log('\n──────────────────────────────────────────────');
  console.log(`结果：${passed} 通过 / ${failed} 失败（共 ${results.length} 条断言，耗时 ${Date.now() - started} ms）`);
  console.log(`CPU 侧量级：coreUpdate≈${summaryStages[0][1].mean.toFixed(3)} ms/帧，`
    + `readVerts≈${summaryStages[1][1].mean.toFixed(3)} ms/帧，submit≈${summaryStages[2][1].mean.toFixed(3)} ms/帧，`
    + `total≈${t.mean.toFixed(3)} ms/帧。`);
  console.log('⚠️ 再次声明：以上是 node 里的 CPU 侧阶段耗时与分配行为；真实 fps、GPU 成本、');
  console.log('   麒麟 Mali 上的表现必须在浏览器/手机上验证（docs/PERF_KIRIN.md §2 有方法）。');
  if (failed === 0) {
    console.log('全绿：基准跑完，无 NaN、无分配、无泄漏迹象 ✔');
  } else {
    for (const r of results.filter((item) => !item.ok)) console.log(`  - ${r.label}`);
    process.exitCode = 1;
  }

  await adapter.dispose();
}

main().catch((err) => {
  console.error('\n基准进程异常退出：');
  console.error(err);
  process.exitCode = 1;
});
