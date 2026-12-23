#!/usr/bin/env node
/**
 * 自研引擎 · GPU 适配器直连测试（image / spine / inochi / gltf + adapter-bridge）
 *
 * 跑法：
 *   cd engine
 *   "C:\Program Files\Huawei\DevEco Studio\tools\node\node.exe" test/gpu-adapters.mjs
 *
 * 覆盖：
 *   1) adapter-bridge —— 双模式识别 / NDC 变换 / 纹理缓存 / 纯色贴图 / CSS 颜色 / 3D 投影
 *   2) mock 渲染器契约 —— 直连模式收到的 mesh 必须是 NDC + 纹理记录 + 稳定 id + 合法混合
 *   3) ImageAdapter —— 分层每层一个四边形、序列帧 UV、fit 映射、旋转、未加载/缺图降级、通用 sink
 *   4) SpineAdapter —— region 四边形、UV（含 rotate 区域）、mesh 附件跳过计数、通用 sink
 *   5) InochiAdapter —— Part 网格、UV 翻转、z 序、缺图/坏索引降级、通用 sink
 *   6) GltfAdapter  —— 逐 primitive 提交、CPU 画家算法排序、纯色材质贴图、MASK 跳过、相机背后降级
 *   7) 跨后端一致性 —— sink 识别、换渲染器重注册、二选一（render/submit 分开计数）、无 renderer 回退
 *
 * 全部断言逐条打印；任何一条失败，进程 exit code = 1。
 * 零第三方依赖；直连模式的渲染器用 mock（真正的 GL 由 test/webgl*.mjs 覆盖）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ImageAdapter } from '../src/adapters/image.js';
import { SpineAdapter } from '../src/adapters/spine.js';
import { InochiAdapter } from '../src/adapters/inochi.js';
import { GltfAdapter } from '../src/adapters/gltf.js';
import {
  AdapterBridge,
  SINK_MODE,
  BLEND_ID,
  blendIdFromOp,
  blendIdFromName,
  sinkModeOf,
  assertSink,
  imageSizeOf,
  isImageReady,
  matrixToNdc,
  deviceMatrixToNdc,
  transformPoints2D,
  project3DToNdc,
  parseCssColor,
} from '../src/render/adapter-bridge.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// ────────────────────────────── 断言小工具 ──────────────────────────────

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
  const ok = typeof actual === 'number' && actual >= low && actual <= high;
  return check(label, ok, `期望 [${low}, ${high}]，实际 ${fmt(actual)}`);
}

function section(title) {
  console.log(`\n${title}`);
}

function throwsLike(label, fn, fragment) {
  try {
    fn();
    return check(label, false, '期望抛错，实际没有抛');
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    return check(label, message.includes(fragment), `错误信息 ${fmt(message)} 未包含 ${fmt(fragment)}`);
  }
}

// ────────────────────────────── mock 2D canvas ──────────────────────────────

function createMockContext() {
  const ctx = {};
  const calls = Object.create(null);
  const events = [];
  const bad = [];
  const METHODS = [
    'setTransform', 'clearRect', 'fillRect', 'drawImage', 'save', 'restore',
    'translate', 'rotate', 'scale', 'beginPath', 'moveTo', 'lineTo', 'closePath',
    'fill', 'clip', 'transform',
  ];
  for (const name of METHODS) {
    ctx[name] = (...args) => {
      calls[name] = (calls[name] || 0) + 1;
      events.push({ name, args });
      const from = name === 'drawImage' ? 1 : 0;
      for (let i = from; i < args.length; i++) {
        if (typeof args[i] !== 'number' || !Number.isFinite(args[i])) {
          bad.push({ method: name, args: args.slice() });
          break;
        }
      }
    };
  }
  Object.defineProperties(ctx, {
    calls: { get: () => calls },
    events: { get: () => events },
    bad: { get: () => bad },
  });
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#000';
  ctx.globalCompositeOperation = 'source-over';
  ctx.imageSmoothingEnabled = true;
  return ctx;
}

function createMockCanvas(width = 400, height = 400, dpr = 1) {
  const ctx = createMockContext();
  return {
    width: Math.max(1, Math.round(width * dpr)),
    height: Math.max(1, Math.round(height * dpr)),
    ctx,
    getContext(type) {
      return type === '2d' ? ctx : null;
    },
  };
}

// ────────────────────────────── mock 直连渲染器 ──────────────────────────────

/**
 * 按 `docs/WEBGL_RENDERER.md` §6.3 的契约校验 mesh：NDC / Float32Array / 纹理记录 /
 * 稳定 id / 0..3 混合编号。记录每次 begin/submit/end 与 registerTexture。
 */
function createMockRenderer() {
  const state = {
    beginFrames: 0,
    endFrames: 0,
    resizeCalls: [],
    clearColors: [],
    registrations: [],
    frames: [],
    meshes: [],
    violations: [],
    ids: new Map(),
  };
  let current = null;

  const fail = (reason) => {
    state.violations.push(reason);
  };

  const renderer = {
    registerTexture(key, source, options) {
      if (!source) return null;
      const width = Number(source.naturalWidth || source.width || 0);
      const height = Number(source.naturalHeight || source.height || 0);
      if (!(width > 0) || !(height > 0)) return null;
      if (source.data && source.data.length !== width * height * 4) return null;
      const record = {
        id: state.registrations.length + 1,
        key,
        width,
        height,
        renderer,
        source,
        options,
      };
      state.registrations.push(record);
      return record;
    },
    resize(width, height, dpr) {
      state.resizeCalls.push([width, height, dpr]);
    },
    beginFrame(options) {
      state.beginFrames++;
      state.clearColors.push(options && options.clearColor ? Array.from(options.clearColor) : null);
      current = { meshes: [], ids: [] };
      state.frames.push(current);
    },
    submitMesh(mesh) {
      if (!current) {
        fail('submitMesh-outside-beginFrame');
        return false;
      }
      if (!mesh || typeof mesh !== 'object') {
        fail('mesh-not-object');
        return false;
      }
      const positions = mesh.positions;
      if (!(positions instanceof Float32Array)) fail('positions-not-float32');
      if (!positions || !(positions.length >= 6) || (positions.length & 1) !== 0) fail('positions-length');
      if (positions) {
        for (let i = 0; i < positions.length; i++) {
          if (!Number.isFinite(positions[i])) { fail('positions-not-finite'); break; }
        }
      }
      if (mesh.uvs !== undefined && mesh.uvs !== null) {
        if (!(mesh.uvs instanceof Float32Array)) fail('uvs-not-float32');
        else if (mesh.uvs.length !== positions.length) fail('uvs-length-mismatch');
        else {
          for (let i = 0; i < mesh.uvs.length; i++) {
            if (!Number.isFinite(mesh.uvs[i])) { fail('uvs-not-finite'); break; }
          }
        }
      }
      if (!(mesh.indices instanceof Uint16Array
        || mesh.indices instanceof Uint32Array
        || mesh.indices instanceof Uint8Array)) {
        fail('indices-not-typed-array');
      } else {
        if (mesh.indices.length % 3 !== 0) fail('indices-length-invalid');
        const vertexCount = positions ? (positions.length >>> 1) : 0;
        for (let i = 0; i < mesh.indices.length; i++) {
          if (mesh.indices[i] >= vertexCount) { fail('index-out-of-range'); break; }
        }
      }
      if (typeof mesh.opacity !== 'number' || !(mesh.opacity > 0) || mesh.opacity > 1) fail('opacity-out-of-range');
      if (mesh.blend !== 0 && mesh.blend !== 1 && mesh.blend !== 2 && mesh.blend !== 3) fail('blend-not-number');
      if (mesh.texture !== undefined && mesh.texture !== null) {
        if (!mesh.texture || mesh.texture.renderer !== renderer) fail('texture-not-record');
      }
      if (mesh.id !== undefined && mesh.id !== null) {
        const vertexCount = positions ? (positions.length >>> 1) : 0;
        const indexCount = mesh.indices ? mesh.indices.length : 0;
        const prev = state.ids.get(mesh.id);
        if (prev && (prev.vertexCount !== vertexCount || prev.indexCount !== indexCount)) {
          fail(`id-topology-changed:${mesh.id}`);
        }
        state.ids.set(mesh.id, { vertexCount, indexCount });
        current.ids.push(mesh.id);
      }
      const snapshot = {
        id: mesh.id,
        texture: mesh.texture,
        positions: positions ? Float32Array.from(positions) : null,
        uvs: mesh.uvs ? Float32Array.from(mesh.uvs) : null,
        indices: mesh.indices,
        vertexCount: positions ? (positions.length >>> 1) : 0,
        indexCount: mesh.indices ? mesh.indices.length : 0,
        opacity: mesh.opacity,
        blend: mesh.blend,
        visible: mesh.visible,
        modelUnits: mesh.modelUnits,
        uvFlipY: mesh.uvFlipY,
        material: mesh.material,
        nodeName: mesh.nodeName,
        primitiveIndex: mesh.primitiveIndex,
        slotIndex: mesh.slotIndex,
        slotName: mesh.slotName,
        depth: mesh.depth,
        layerIndex: mesh.layerIndex,
        layerName: mesh.layerName,
        drawableIndex: mesh.drawableIndex,
        textureIndex: mesh.textureIndex,
      };
      state.meshes.push(snapshot);
      current.meshes.push(snapshot);
      return true;
    },
    endFrame() {
      if (!current) fail('endFrame-without-beginFrame');
      current = null;
      state.endFrames++;
    },
  };

  return {
    renderer,
    state,
    reset() {
      state.beginFrames = 0;
      state.endFrames = 0;
      state.resizeCalls.length = 0;
      state.clearColors.length = 0;
      state.registrations.length = 0;
      state.frames.length = 0;
      state.meshes.length = 0;
    },
    lastFrame() {
      return state.frames.length ? state.frames[state.frames.length - 1] : null;
    },
  };
}

/** 通用 sink：只有 submitMesh（可选 beginFrame/endFrame） */
function createGenericSink() {
  const state = { meshes: [], begins: [], ends: [] };
  const sink = {
    beginFrame(info) {
      const copy = {};
      for (const key of Object.keys(info || {})) copy[key] = info[key];
      state.begins.push(copy);
    },
    submitMesh(mesh) {
      state.meshes.push({
        id: mesh.id,
        texture: mesh.texture,
        positions: Float32Array.from(mesh.positions),
        uvs: mesh.uvs ? Float32Array.from(mesh.uvs) : null,
        indices: mesh.indices,
        opacity: mesh.opacity,
        blend: mesh.blend,
        modelUnits: mesh.modelUnits,
        uvFlipY: mesh.uvFlipY,
        layerIndex: mesh.layerIndex,
        layerName: mesh.layerName,
        slotIndex: mesh.slotIndex,
        drawableIndex: mesh.drawableIndex,
        primitiveIndex: mesh.primitiveIndex,
        textureIndex: mesh.textureIndex,
        material: mesh.material,
      });
    },
    endFrame(stats) {
      state.ends.push(stats);
    },
  };
  return { sink, state };
}

function allFinite(array) {
  for (let i = 0; i < array.length; i++) if (!Number.isFinite(array[i])) return false;
  return true;
}

function ndcWithin(mesh, limit = 1.000001) {
  const p = mesh.positions;
  for (let i = 0; i < p.length; i++) {
    if (!(p[i] >= -limit && p[i] <= limit)) return false;
  }
  return true;
}

function bboxOf(positions) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < positions.length; i += 2) {
    const x = positions[i];
    const y = positions[i + 1];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
}

// ────────────────────────────── 1. adapter-bridge ──────────────────────────────

function testBridge() {
  section('1. adapter-bridge：双模式识别 / NDC 变换 / 纹理缓存 / 颜色');

  eq('SINK_MODE.DIRECT = "direct"', SINK_MODE.DIRECT, 'direct');
  eq('SINK_MODE.GENERIC = "generic"', SINK_MODE.GENERIC, 'generic');
  eq('BLEND_ID.NORMAL = 0', BLEND_ID.NORMAL, 0);
  eq('BLEND_ID.ADD = 1', BLEND_ID.ADD, 1);
  eq('BLEND_ID.MULTIPLY = 2', BLEND_ID.MULTIPLY, 2);
  eq('BLEND_ID.SCREEN = 3', BLEND_ID.SCREEN, 3);

  // 模式识别：指纹 = submitMesh + registerTexture + beginFrame
  const direct = { submitMesh() {}, registerTexture() {}, beginFrame() {}, endFrame() {} };
  eq('三个方法齐全 → direct', sinkModeOf(direct), SINK_MODE.DIRECT);
  eq('只有 submitMesh → generic', sinkModeOf({ submitMesh() {} }), SINK_MODE.GENERIC);
  eq('函数 sink → generic', sinkModeOf(() => {}), SINK_MODE.GENERIC);
  eq('null → null', sinkModeOf(null), null);
  eq('{} → null', sinkModeOf({}), null);
  eq('submitMesh 非函数 → null', sinkModeOf({ submitMesh: 1, registerTexture() {}, beginFrame() {} }), null);
  throwsLike('assertSink(null) 抛可读错误', () => assertSink('FooAdapter', null), 'FooAdapter.submitMesh');
  throwsLike('assertSink({}) 抛可读错误', () => assertSink('BarAdapter', {}), 'submitMesh()');
  eq('assertSink(direct) 返回 direct', assertSink('X', direct), SINK_MODE.DIRECT);

  // NDC 变换：CSS 400x400 的 (50,50)-(150,150) → NDC (-0.75,0.75)-(-0.25,0.25)
  const ndc = matrixToNdc([1, 0, 0, 1, 0, 0], 400, 400);
  eq('matrixToNdc 单位矩阵 → 6 元组', ndc.length, 6);
  near('matrixToNdc e = -1', ndc[4], -1, 1e-12);
  near('matrixToNdc f = 1', ndc[5], 1, 1e-12);
  near('matrixToNdc a = 2/w', ndc[0], 0.005, 1e-12);
  near('matrixToNdc d = -2/h（y 翻转）', ndc[3], -0.005, 1e-12);
  const moved = matrixToNdc([1, 0, 0, 1, 50, 50], 400, 400);
  near('translate(50,50) → nx=-0.75', moved[4], -0.75, 1e-12);
  near('translate(50,50) → ny=0.75', moved[5], 0.75, 1e-12);
  eq('matrixToNdc 非法尺寸返回 null', matrixToNdc([1, 0, 0, 1, 0, 0], 0, 400), null);
  eq('matrixToNdc 非有限矩阵返回 null', matrixToNdc([NaN, 0, 0, 1, 0, 0], 400, 400), null);
  const out6 = new Float64Array(6);
  check('matrixToNdc 支持 out 复用（同引用返回）',
    matrixToNdc([1, 0, 0, 1, 0, 0], 400, 400, out6) === out6);
  const dev = deviceMatrixToNdc([2, 0, 0, 2, 0, 0], 400, 400, 2);
  near('deviceMatrixToNdc(dpr=2) 等价于 CSS 单位矩阵 a', dev[0], 2 / 400, 1e-12);

  // 二维点变换
  const src = new Float32Array([0, 0, 10, 0]);
  const dst = new Float32Array(4);
  transformPoints2D(src, [2, 0, 0, 3, 5, 7], dst);
  near('transformPoints2D x1 = 5', dst[0], 5, 1e-12);
  near('transformPoints2D y1 = 7', dst[1], 7, 1e-12);
  near('transformPoints2D x2 = 25', dst[2], 25, 1e-12);
  near('transformPoints2D y2 = 7', dst[3], 7, 1e-12);

  // 混合映射
  eq('blendIdFromOp(source-over) = 0', blendIdFromOp('source-over'), 0);
  eq('blendIdFromOp(lighter) = 1', blendIdFromOp('lighter'), 1);
  eq('blendIdFromOp(multiply) = 2', blendIdFromOp('multiply'), 2);
  eq('blendIdFromOp(screen) = 3', blendIdFromOp('screen'), 3);
  eq('blendIdFromOp(overlay) = -1', blendIdFromOp('overlay'), -1);
  eq('blendIdFromName(additive) = 1', blendIdFromName('additive'), 1);
  eq('blendIdFromName(glow) = 1', blendIdFromName('glow'), 1);
  eq('blendIdFromName(normal) = 0', blendIdFromName('normal'), 0);
  eq('blendIdFromName(unknown) = -1', blendIdFromName('wobble'), -1);
  // 原型链穿透（回归）：对象字面量查表会把 'constructor'/'__proto__'/'toString' 命到
  // Object.prototype 上，返回函数/对象/包装函数 → 适配器写进 cmd.blend 后渲染器拿到非数字。
  eq('blendIdFromOp(constructor) 不命中 Object.prototype = -1', blendIdFromOp('constructor'), -1);
  eq('blendIdFromOp(__proto__) = -1', blendIdFromOp('__proto__'), -1);
  eq('blendIdFromOp(toString) = -1', blendIdFromOp('toString'), -1);
  eq('blendIdFromOp(hasOwnProperty) = -1', blendIdFromOp('hasOwnProperty'), -1);
  eq('blendIdFromName(constructor) = -1', blendIdFromName('constructor'), -1);
  eq('blendIdFromName(__proto__) = -1', blendIdFromName('__proto__'), -1);
  eq('blendIdFromName(valueOf) = -1', blendIdFromName('valueOf'), -1);
  eq('blendIdFromName(大写原型键 CONSTRUCTOR) = -1', blendIdFromName('CONSTRUCTOR'), -1);

  // 图片尺寸 / 就绪判断
  const img = { width: 64, height: 32 };
  eq('imageSizeOf(width/height)', imageSizeOf(img).width, 64);
  eq('isImageReady 正常图 = true', isImageReady(img), true);
  eq('isImageReady 未解码 = false', isImageReady({ width: 0, height: 0 }), false);
  eq('isImageReady(null) = false', isImageReady(null), false);
  eq('imageSizeOf(naturalWidth 优先)', imageSizeOf({ naturalWidth: 12, width: 1, naturalHeight: 8, height: 1 }).height, 8);

  // CSS 颜色
  const c1 = parseCssColor('#102030');
  near('#102030 r', c1[0], 16 / 255, 1e-12);
  near('#102030 g', c1[1], 32 / 255, 1e-12);
  near('#102030 b', c1[2], 48 / 255, 1e-12);
  eq('#102030 a = 1', c1[3], 1);
  const c2 = parseCssColor('#abc');
  near('#abc r（短写）', c2[0], 0xaa / 255, 1e-12);
  const c3 = parseCssColor('rgba(0,128,255,0.5)');
  near('rgba() g', c3[1], 128 / 255, 1e-12);
  near('rgba() a', c3[3], 0.5, 1e-12);
  eq('parseCssColor(bogus) = null', parseCssColor('transparent-ish'), null);
  eq('parseCssColor(null) = null', parseCssColor(null), null);

  // 3D → NDC（gltf 用）
  const camera = {
    center: [0, 0, 0],
    dist: 10,
    cx: 200,
    cy: 200,
    focal: 400,
    orthoScale: 100,
    near: 0.01,
  };
  const world = new Float32Array([0, 0, 0, 1, 0, 0]);
  const out2 = new Float32Array(4);
  const res = { ok: false, depth: 0, vertices: 0, behind: 0 };
  project3DToNdc(world, out2, camera, false, 400, 400, res);
  eq('project3DToNdc ok = true', res.ok, true);
  eq('project3DToNdc vertices = 2', res.vertices, 2);
  near('中心点 → NDC (0,0)', out2[0], 0, 1e-12);
  near('中心点 → ny = 0', out2[1], 0, 1e-12);
  near('世界 +x=1 → nx = focal/(dist*w/2) ', out2[2], (400 / 10) / 200, 1e-6);
  near('平均深度 = 10', res.depth, 10, 1e-12);
  const behindCam = { center: [0, 0, -9.999], dist: 0.0001, cx: 200, cy: 200, focal: 400, orthoScale: 100, near: 0.01 };
  project3DToNdc(world, out2, behindCam, false, 400, 400, res);
  eq('顶点在相机背后 → ok=false', res.ok, false);
  eq('顶点在相机背后 → behind 计数', res.behind, 2);
  project3DToNdc(world, out2, camera, true, 400, 400, res);
  near('正交投影 +x=1 → nx = orthoScale/200', out2[2], 100 / 200, 1e-12);

  // 纹理缓存 / 纯色贴图
  const { renderer, state } = createMockRenderer();
  const bridge = new AdapterBridge('BridgeTest');
  eq('bridge.resolve(direct mode)', bridge.resolve(renderer), SINK_MODE.DIRECT);
  bridge.begin({ width: 100, height: 100, dpr: 1 }, null);
  const t1 = bridge.texture(SINK_MODE.DIRECT, img);
  const t2 = bridge.texture(SINK_MODE.DIRECT, img);
  eq('同一张图只 registerTexture 一次', state.registrations.length, 1);
  check('第二次返回同一个纹理记录', t1 === t2);
  check('纹理记录来自这个渲染器', t1.renderer === renderer);
  eq('bridge.frame.textures = 1', bridge.frame.textures, 1);
  const solid1 = bridge.solidTexture(SINK_MODE.DIRECT, 1, 0, 0.5);
  const solid2 = bridge.solidTexture(SINK_MODE.DIRECT, 1, 0, 0.5);
  eq('纯色贴图按颜色缓存（只注册一次）', state.registrations.length, 2);
  check('同色纯色贴图返回同一记录', solid1 === solid2);
  eq('纯色贴图是 1×1', `${solid1.width}x${solid1.height}`, '1x1');
  eq('纯色贴图 raw 数据长度 = 4', solid1.source.data.length, 4);
  const unready = bridge.texture(SINK_MODE.DIRECT, { width: 0, height: 0 });
  eq('未解码图片 → null', unready, null);
  eq('未解码图片计入 skippedUnloaded', bridge.frame.skippedUnloaded, 1);
  eq('通用模式下 texture 原样返回图片', bridge.texture(SINK_MODE.GENERIC, img) === img, true);
  eq('通用模式下 solidTexture = null（无颜色通道）', bridge.solidTexture(SINK_MODE.GENERIC, 1, 0, 0), null);
  bridge.end({});

  // 换渲染器 → 必须重新注册（旧记录对新渲染器无效）
  const second = createMockRenderer();
  bridge.resolve(second.renderer);
  bridge.begin({ width: 100, height: 100, dpr: 1 }, null);
  bridge.texture(SINK_MODE.DIRECT, img);
  eq('换渲染器后重新注册贴图', second.state.registrations.length, 1);
  bridge.end({});

  const stats = bridge.getFrameStats();
  eq('getFrameStats.name', stats.name, 'BridgeTest');
  eq('getFrameStats.mode', stats.mode, SINK_MODE.DIRECT);
  check('getFrameStats.registrations ≥ 3', stats.registrations >= 3, String(stats.registrations));
}

// ────────────────────────────── 2. ImageAdapter ──────────────────────────────

const IMG_A = { width: 100, height: 100, src: 'a.png' };
const IMG_B = { width: 80, height: 40, src: 'b.png' };
const IMG_SHEET = { width: 480, height: 120, src: 'sheet.png' };

function imageLoader(map) {
  return async function load(src) {
    const entry = map[src];
    if (!entry) throw new Error(`fake loader: 没有登记 ${src}`);
    return entry;
  };
}

async function mountImage(bundle, { width = 400, height = 400, dpr = 1, map = {} } = {}) {
  const canvas = createMockCanvas(width, height, dpr);
  const adapter = new ImageAdapter({ loader: imageLoader(map) });
  await adapter.init({ canvas, width, height, dpr });
  await adapter.load(bundle);
  return { adapter, canvas };
}

const LAYER_BUNDLE = {
  type: 'layers',
  canvas: { w: 200, h: 200 },
  fit: 'none',
  background: '#102030',
  layers: [
    { src: 'a.png', x: 50, y: 50, w: 100, h: 100, z: 0 },
    { src: 'b.png', x: 10, y: 10, w: 20, h: 20, z: 1, opacity: 0.5 },
  ],
  mouthFrames: ['a.png'], // 与 base 层共享同一张图 → 贴图只注册一次
};

async function testImageAdapter() {
  section('2. ImageAdapter.submitMesh：分层四边形 / 序列帧 / 降级');

  const { adapter } = await mountImage(LAYER_BUNDLE, { map: { 'a.png': IMG_A, 'b.png': IMG_B } });
  adapter.update(0, {});
  const mock = createMockRenderer();
  const stats = adapter.submitMesh(mock.renderer);
  const frame = mock.lastFrame();

  eq('beginFrame 调用 1 次', mock.state.beginFrames, 1);
  eq('endFrame 调用 1 次', mock.state.endFrames, 1);
  eq('首次提交 → resize 转发一次', mock.state.resizeCalls.length, 1);
  eq('resize 尺寸 = CSS 宽', mock.state.resizeCalls[0][0], 400);
  eq('resize dpr = 1', mock.state.resizeCalls[0][2], 1);
  eq('背景色解析进 clearColor.r', Math.round(mock.state.clearColors[0][0] * 255), 16);
  eq('背景色解析进 clearColor.g', Math.round(mock.state.clearColors[0][1] * 255), 32);
  near('背景色 alpha = 1', mock.state.clearColors[0][3], 1, 1e-9);

  eq('2 基础层 + 1 口型层 = 3 个 mesh', frame.meshes.length, 3);
  eq('每层 2 个三角形 → 6 个三角形', frame.meshes.length * 2, 6);
  eq('submit 统计 drawn = 3', stats.drawn, 3);
  eq('submit 统计 triangles = 6', stats.triangles, 6);
  eq('3 个 mesh 的 id 互不相同', new Set(frame.ids).size, 3);
  eq('贴图只注册 2 次（a 被 base+口型共用）', mock.state.registrations.length, 2);
  eq('renderer 没收到非法 mesh', mock.state.violations.length, 0);

  // 几何：层 0 = (50,50)-(150,150) → NDC (-0.75,0.75)-(-0.25,0.25)
  const base = frame.meshes[0];
  eq('层 0 顶点数 = 4', base.vertexCount, 4);
  eq('层 0 索引数 = 6', base.indexCount, 6);
  eq('层 0 索引是 Uint16Array', base.indices instanceof Uint16Array, true);
  near('左上角 nx = -0.75', base.positions[0], -0.75, 1e-6);
  near('左上角 ny = 0.75', base.positions[1], 0.75, 1e-6);
  near('右上角 nx = -0.25', base.positions[2], -0.25, 1e-6);
  near('右下角 ny = 0.25', base.positions[5], 0.25, 1e-6);
  near('UV 左上 u = 0', base.uvs[0], 0, 1e-9);
  near('UV 左上 v = 1（V-up）', base.uvs[1], 1, 1e-9);
  near('UV 右下 v = 0', base.uvs[5], 0, 1e-9);
  check('positions 是 Float32Array', base.positions instanceof Float32Array);
  eq('直连 mesh 标记 modelUnits=false', base.modelUnits, false);
  eq('直连 mesh 标记 uvFlipY=true', base.uvFlipY, true);
  eq('直连 mesh blend = normal(0)', base.blend, 0);
  eq('层 1 的 opacity = 0.5（layer.opacity）', frame.meshes.filter((m) => m.opacity === 0.5).length, 1);
  eq('纹理记录来自渲染器', base.texture.renderer, mock.renderer);
  eq('bbox 在 NDC 内', ndcWithin(base), true);

  // 第二帧：贴图不重注册、id 不变、位置可更新
  mock.reset();
  adapter.update(16, { lookX: 1, lookY: 1 });
  adapter.submitMesh(mock.renderer);
  eq('第二帧不再 registerTexture', mock.state.registrations.length, 0);
  eq('第二帧 resize 不重复调用', mock.state.resizeCalls.length, 0);
  eq('第二帧 id 集合不变（渲染器可复用静态拓扑）',
    JSON.stringify(mock.state.meshes.map((m) => m.id)), JSON.stringify(frame.meshes.map((m) => m.id)));
  eq('第二帧仍无契约违规', mock.state.violations.length, 0);

  // 未加载完成的图片：跳过 + 计数，不抛错
  const brokenLayer = adapter.layers[1];
  const savedImage = brokenLayer.image;
  brokenLayer.image = { width: 0, height: 0, src: 'pending.png' };
  mock.reset();
  const brokenStats = adapter.submitMesh(mock.renderer);
  eq('未解码图层被跳过（少 1 个 mesh）', mock.lastFrame().meshes.length, 2);
  eq('未解码计数 = 1', brokenStats.skippedUnloaded, 1);
  eq('跳过未解码图层后仍然 endFrame', mock.state.endFrames, 1);
  brokenLayer.image = savedImage;

  // 缺图对象（null）：同样跳过 + 计数
  brokenLayer.image = null;
  mock.reset();
  const nullStats = adapter.submitMesh(mock.renderer);
  eq('image=null 也跳过', mock.lastFrame().meshes.length, 2);
  eq('image=null 计入 skippedUnloaded', nullStats.skippedUnloaded, 1);
  brokenLayer.image = savedImage;

  // 序列帧：单四边形 + UV 落在当前帧
  const sheetBundle = {
    type: 'spritesheet',
    sheet: 'sheet.png',
    frameW: 120,
    frameH: 120,
    frames: 4,
    fit: 'none',
    startFrame: 1,
  };
  const sheetMock = createMockRenderer();
  const { adapter: sheet } = await mountImage(sheetBundle, { map: { 'sheet.png': IMG_SHEET } });
  sheet.update(0, {});
  const sheetStats = sheet.submitMesh(sheetMock.renderer);
  const sheetMesh = sheetMock.lastFrame().meshes[0];
  eq('序列帧 = 1 个四边形', sheetMock.lastFrame().meshes.length, 1);
  eq('序列帧 = 2 个三角形', sheetStats.triangles, 2);
  near('startFrame=1 → u0 = 120/480 = 0.25', sheetMesh.uvs[0], 0.25, 1e-6);
  near('startFrame=1 → u1 = 240/480 = 0.5', sheetMesh.uvs[2], 0.5, 1e-6);
  near('序列帧 vTop = 1（页面顶边）', sheetMesh.uvs[1], 1, 1e-6);
  near('序列帧 vBottom = 0（120/120 满高）', sheetMesh.uvs[5], 0, 1e-6);
  eq('序列帧设计尺寸=一帧', `${sheet.design.w}x${sheet.design.h}`, '120x120');
  eq('序列帧 NDC 在视口内', ndcWithin(sheetMesh), true);

  // 显式 frames 且每帧尺寸不同：UV 不同 → 必须用不同的 id（渲染器把同 id 的 UV 视为不可变）
  const explicitBundle = {
    type: 'spritesheet',
    sheet: 'sheet.png',
    frameW: 120,
    frameH: 120,
    frames: [{ x: 0, y: 0, w: 120, h: 120 }, { x: 120, y: 0, w: 240, h: 120 }],
    fit: 'none',
    autoplay: false,
    startFrame: 0,
  };
  const explicit = await mountImage(explicitBundle, { map: { 'sheet.png': IMG_SHEET } });
  explicit.adapter.update(0, {});
  const explicitMock = createMockRenderer();
  explicit.adapter.submitMesh(explicitMock.renderer);
  const frame0 = explicitMock.lastFrame().meshes[0];
  explicit.adapter.seek(1);
  explicit.adapter.update(0, {});
  explicitMock.reset();
  explicit.adapter.submitMesh(explicitMock.renderer);
  const frame1 = explicitMock.lastFrame().meshes[0];
  check('显式 frames：不同帧尺寸得到不同 id', frame0.id !== frame1.id);
  near('显式 frames 帧 0 u1 = 120/480', frame0.uvs[2], 120 / 480, 1e-6);
  near('显式 frames 帧 1 u1 = 360/480', frame1.uvs[2], 360 / 480, 1e-6);
  near('显式 frames 帧 1 四边形更宽（CSS 240 → NDC 1.2）', frame1.positions[2] - frame1.positions[0], 2 * 240 / 400, 1e-6);

  // fit:contain 映射（400x300 视口，设计 200x200 → scale 1.5，ox 50）
  const containBundle = {
    type: 'layers',
    canvas: { w: 200, h: 200 },
    fit: 'contain',
    layers: [{ src: 'a.png', x: 50, y: 50, w: 100, h: 100 }],
  };
  const contain = await mountImage(containBundle, {
    width: 400, height: 300, map: { 'a.png': IMG_A },
  });
  contain.adapter.update(0, {});
  const containMock = createMockRenderer();
  contain.adapter.submitMesh(containMock.renderer);
  const containMesh = containMock.lastFrame().meshes[0];
  // CSS: x = 50 + 50*1.5 = 125 → nx = 2*125/400 - 1 = -0.375
  near('contain 左边界 nx = -0.375', containMesh.positions[0], -0.375, 1e-6);
  // CSS: y = 0 + 50*1.5 = 75 → ny = 1 - 2*75/300 = 0.5
  near('contain 上边界 ny = 0.5', containMesh.positions[1], 0.5, 1e-6);
  // 宽 100*1.5 = 150 CSS → nx = 2*275/400-1 = 0.375
  near('contain 右边界 nx = 0.375', containMesh.positions[2], 0.375, 1e-6);

  // rotation：90° 后包围盒长宽互换
  const rotatedBundle = {
    type: 'layers',
    canvas: { w: 200, h: 200 },
    fit: 'none',
    layers: [{ src: 'a.png', x: 100, y: 100, w: 100, h: 50, anchor: 'center', rotation: 90 }],
  };
  const rotated = await mountImage(rotatedBundle, { map: { 'a.png': IMG_A } });
  rotated.adapter.update(0, {});
  const rotatedMock = createMockRenderer();
  rotated.adapter.submitMesh(rotatedMock.renderer);
  const rotMesh = rotatedMock.lastFrame().meshes[0];
  const box = bboxOf(rotMesh.positions);
  // 绕中心 (100,100) 转 90°：w/h 互换 → CSS 宽 50、高 100 → NDC 宽 0.25、高 0.5
  near('旋转 90° 后 NDC 宽度 = 50/400*2', box.maxX - box.minX, 0.25, 1e-6);
  near('旋转 90° 后 NDC 高度 = 100/400*2', box.maxY - box.minY, 0.5, 1e-6);

  // 通用 sink：positions 是设计坐标（y 向下），texture 是图片对象
  const generic = createGenericSink();
  adapter.update(0, {});
  const genericStats = adapter.submitMesh(generic.sink);
  eq('通用 sink 收到 3 个 mesh', generic.state.meshes.length, 3);
  eq('通用 sink beginFrame 收到视口宽', generic.state.begins[0].width, 400);
  eq('通用 sink 帧信息 yDown = true', generic.state.begins[0].yDown, true);
  near('通用 sink sx = 1（fit:none）', generic.state.begins[0].sx, 1, 1e-9);
  eq('通用 sink texture 是原始图片对象', generic.state.meshes[0].texture, IMG_A);
  eq('通用 sink mesh.modelUnits = true', generic.state.meshes[0].modelUnits, true);
  near('通用 sink 位置 = 设计坐标 x=50', generic.state.meshes[0].positions[0], 50, 1e-9);
  near('通用 sink 位置 = 设计坐标 y=50（y 向下）', generic.state.meshes[0].positions[1], 50, 1e-9);
  eq('通用 sink 没有 id（渲染器自建身份）', generic.state.meshes[0].id, undefined);
  eq('通用 sink 模式不注册纹理', adapter.getGpuInfo().registrations >= 2, true);
  eq('通用 sink endFrame 收到统计', generic.state.ends.length, 1);
  eq('通用 sink 统计 drawn = 3', genericStats.drawn, 3);

  // 只有 submitMesh（没有 beginFrame/endFrame）的对象也算通用 sink
  const bare = { meshes: [], submitMesh(mesh) { this.meshes.push(mesh); } };
  adapter.submitMesh(bare);
  eq('裸 sink（只有 submitMesh）也能提交', bare.meshes.length, 3);

  // 单函数 sink
  const fnMeshes = [];
  adapter.submitMesh((mesh) => fnMeshes.push(mesh));
  eq('函数 sink 收到 3 个 mesh', fnMeshes.length, 3);

  // 非法 sink：明确抛错（不静默）
  throwsLike('submitMesh(null) 抛可读错误', () => adapter.submitMesh(null), 'ImageAdapter.submitMesh');
  throwsLike('submitMesh({}) 抛可读错误', () => adapter.submitMesh({}), 'submitMesh()');

  // 无 renderer：render() 回退不抛错
  const beforeRendered = adapter.framesRendered;
  let threw = null;
  try {
    adapter.render();
  } catch (err) {
    threw = err;
  }
  eq('没有 renderer 时 render() 不抛错', threw, null);
  eq('render() 计数前进（与 framesSubmitted 分开）', adapter.framesRendered, beforeRendered + 1);
  check('render() 确实画了 drawImage', (adapter.canvas.ctx.calls.drawImage || 0) > 0);
  check('render() 没有把 NaN 传给 canvas', adapter.canvas.ctx.bad.length === 0, fmt(adapter.canvas.ctx.bad));
  eq('二选一：submit 计数单独累计', adapter.framesSubmitted > 0, true);
  eq('getInfo 带 framesSubmitted', adapter.getInfo().framesSubmitted, adapter.framesSubmitted);
  check('getGpuInfo 返回 mode', adapter.getGpuInfo().mode === 'generic' || adapter.getGpuInfo().mode === 'direct');
}

// ────────────────────────────── 3. SpineAdapter ──────────────────────────────

const SPINE_ATLAS = [
  'page.png',
  'size: 64, 64',
  'format: RGBA8888',
  'filter: Linear, Linear',
  'repeat: none',
  'arm',
  '  xy: 0, 0',
  '  size: 12, 40',
  '  orig: 12, 40',
  '  offset: 0, 0',
  'eye',
  '  xy: 16, 0',
  '  size: 8, 6',
  '  orig: 8, 6',
  '  offset: 0, 0',
].join('\n');

const SPINE_SKELETON = {
  skeleton: { spine: '4.2.22', width: 100, height: 100 },
  bones: [
    { name: 'root' },
    { name: 'arm', parent: 'root', x: 10, y: 20 },
  ],
  slots: [
    { name: 'arm', bone: 'arm', attachment: 'arm' },
    { name: 'eye', bone: 'root', attachment: 'eye', color: 'ffffff80' },
    { name: 'mesh-part', bone: 'root', attachment: 'mesh-part' },
  ],
  skins: [{
    name: 'default',
    attachments: {
      arm: { arm: { width: 12, height: 40 } },
      eye: { eye: { width: 8, height: 6 } },
      'mesh-part': {
        'mesh-part': {
          type: 'mesh', uvs: [0, 0, 1, 1, 0, 1], triangles: [0, 1, 2], vertices: [0, 0, 10, 0, 0, 10],
        },
      },
    },
  }],
  animations: {},
};

async function mountSpine({ skeleton = SPINE_SKELETON, atlas = SPINE_ATLAS, textures = null } = {}) {
  const canvas = createMockCanvas(400, 400);
  const adapter = new SpineAdapter();
  await adapter.init({ canvas, width: 400, height: 400, dpr: 1 });
  await adapter.load({
    skeleton,
    atlas,
    textures: textures || { 'page.png': { width: 64, height: 64 } },
  });
  return { adapter, canvas };
}

async function testSpineAdapter() {
  section('3. SpineAdapter.submitMesh：region 四边形 / UV / mesh 附件跳过');

  const { adapter } = await mountSpine();
  adapter.update(0, {});
  const mock = createMockRenderer();
  const stats = adapter.submitMesh(mock.renderer);
  const frame = mock.lastFrame();

  eq('beginFrame/endFrame 各 1 次', `${mock.state.beginFrames}/${mock.state.endFrames}`, '1/1');
  eq('2 个 region 附件 → 2 个 mesh', frame.meshes.length, 2);
  eq('mesh 附件被跳过并计数', stats.skippedUnsupported, 1);
  eq('mesh 附件进 stats.unsupportedAttachments', adapter.stats.unsupportedAttachments, 1);
  eq('每个 region 2 个三角形 → 4', stats.triangles, 4);
  eq('1 张图集页 → 只注册 1 次', mock.state.registrations.length, 1);
  eq('无契约违规', mock.state.violations.length, 0);
  eq('id 互不相同', new Set(frame.ids).size, 2);
  eq('region 顶点有限', allFinite(frame.meshes[0].positions) && allFinite(frame.meshes[1].positions), true);
  eq('落在骨架画布内的 arm 在 NDC 内', ndcWithin(frame.meshes[0]), true);

  // arm 区域 UV：region(0,0,12,40) / page(64,64) → u∈[0,0.1875]，v∈[1,0.375]
  const armMesh = frame.meshes[0];
  eq('slot 顺序按 slots 声明（第一个是 arm）', armMesh.slotIndex, 0);
  eq('attachment 名带过来', armMesh.slotName, 'arm');
  near('arm u0 = 0', armMesh.uvs[0], 0, 1e-6);
  near('arm u1 = 12/64', armMesh.uvs[2], 12 / 64, 1e-6);
  near('arm vTop = 1（V-up 翻转后）', armMesh.uvs[1], 1, 1e-6);
  near('arm vBottom = 1 - 40/64', armMesh.uvs[5], 1 - 40 / 64, 1e-6);
  eq('arm 的 opacity = 1', armMesh.opacity, 1);
  eq('eye 的 opacity = 0x80/255', Math.round(frame.meshes[1].opacity * 255), 0x80);
  eq('edge blend = normal', armMesh.blend, 0);

  // 世界坐标（通用 sink 模式）：arm 右上角 = (4,40)+(?) 手工算：
  // quad.left=-6, dy=-(-20+40)=-20 → 左上(-6,-20) → FLIP_Y → (-6,20) → bone(10,20) → (4,40)
  const generic = createGenericSink();
  adapter.update(0, {});
  adapter.submitMesh(generic.sink);
  eq('通用 sink 收到 2 个 mesh', generic.state.meshes.length, 2);
  eq('通用 sink yDown = false（世界坐标 y 向上）', generic.state.begins[0].yDown, false);
  near('通用模式 arm 左上角世界 x = 4（骨架 x=10 + 局部 -6）', generic.state.meshes[0].positions[0], 4, 1e-6);
  near('通用模式 arm 左上角世界 y = 40（骨架 y=20 + 局部 20）', generic.state.meshes[0].positions[1], 40, 1e-6);
  near('通用模式 scale = fit.scale', generic.state.begins[0].scale, adapter._fit.scale, 1e-9);
  near('通用模式 offsetY = fit.oy', generic.state.begins[0].offsetY, adapter._fit.oy, 1e-9);
  eq('通用模式 texture 是原始图片对象', generic.state.meshes[0].texture, adapter.model.textures.get('page.png'));

  // 骨骼旋转后位置改变（同一 id 只改 positions）
  mock.reset();
  adapter.model.bones[1].pose.rotation = 90;
  adapter.model.bones[1].world = [0, 1, -1, 0, 10, 20];
  adapter.submitMesh(mock.renderer);
  const rotated = mock.lastFrame().meshes[0];
  check('旋转后同一 id 仍只有 4 个顶点', rotated.vertexCount === 4 && rotated.indexCount === 6);
  check('旋转后位置与原来不同',
    Math.abs(rotated.positions[0] - armMesh.positions[0]) > 1e-6
    || Math.abs(rotated.positions[1] - armMesh.positions[1]) > 1e-6);
  eq('旋转后仍无契约违规', mock.state.violations.length, 0);
  adapter.model.bones[1].pose.rotation = 0;

  // 混合模式映射：additive → 1
  const blendSkeleton = JSON.parse(JSON.stringify(SPINE_SKELETON));
  blendSkeleton.slots[0].blend = 'additive';
  const blend = await mountSpine({ skeleton: blendSkeleton });
  blend.adapter.update(0, {});
  const blendMock = createMockRenderer();
  blend.adapter.submitMesh(blendMock.renderer);
  eq('slot blend=additive → mesh.blend=1', blendMock.lastFrame().meshes[0].blend, 1);

  // 缺贴图页：跳过 + 计数
  const missing = await mountSpine({ textures: {} });
  missing.adapter.update(0, {});
  const missingMock = createMockRenderer();
  const missingStats = missing.adapter.submitMesh(missingMock.renderer);
  eq('缺页 → 一个 mesh 都不提交', missingMock.lastFrame().meshes.length, 0);
  eq('缺页计入 skippedNoTexture', missingStats.skippedNoTexture, 2);
  eq('缺页计入 stats.missingTextures', missing.adapter.stats.missingTextures, 2);
  eq('缺页时不注册任何贴图', missingMock.state.registrations.length, 0);

  // rotate:true 的 atlas 区域：打包宽高互换，UV 覆盖 region.h × region.w
  const rotatedAtlas = [
    'page.png',
    'size: 64, 64',
    'rot',
    '  xy: 32, 0',
    '  size: 8, 12',
    '  orig: 12, 8',
    '  offset: 0, 0',
    '  rotate: true',
  ].join('\n');
  const rotatedSkeleton = {
    skeleton: { spine: '4.2.22', width: 100, height: 100 },
    bones: [{ name: 'root' }],
    slots: [{ name: 'rot', bone: 'root', attachment: 'rot' }],
    skins: [{ name: 'default', attachments: { rot: { rot: { width: 12, height: 8 } } } }],
    animations: {},
  };
  const rot = await mountSpine({ skeleton: rotatedSkeleton, atlas: rotatedAtlas });
  rot.adapter.update(0, {});
  const rotMock = createMockRenderer();
  rot.adapter.submitMesh(rotMock.renderer);
  const rotMesh = rotMock.lastFrame().meshes[0];
  near('rotate 区域 u1 = (32 + region.h=12)/64', rotMesh.uvs[2], (32 + 12) / 64, 1e-6);
  near('rotate 区域 vBottom = 1 - (0 + region.w=8)/64', rotMesh.uvs[5], 1 - 8 / 64, 1e-6);
  eq('rotate 区域仍是 4 顶点', rotMesh.vertexCount, 4);
  eq('rotate 区域顶点有限', allFinite(rotMesh.positions), true);

  // 无 renderer 回退：render() 不抛错且真的调用了 drawImage
  const before = adapter.stats.framesRendered;
  let threw = null;
  try {
    adapter.render();
  } catch (err) {
    threw = err;
  }
  eq('spine 无 renderer 时 render() 不抛错', threw, null);
  eq('spine render() 计数前进', adapter.stats.framesRendered, before + 1);
  check('spine render() 画了 drawImage', (adapter.canvas.ctx.calls.drawImage || 0) > 0);
  check('spine render() 没有 NaN 参数', adapter.canvas.ctx.bad.length === 0, fmt(adapter.canvas.ctx.bad));
}

// ────────────────────────────── 4. InochiAdapter ──────────────────────────────

function makeInochiJson() {
  return {
    meta: { version: '0.8.6' },
    nodes: {
      type: 'Puppet',
      name: 'root',
      transform: { trans: [0, 0, 0], rot: [0, 0, 0], scale: [1, 1] },
      children: [
        {
          type: 'Part',
          name: 'back',
          zsort: 0,
          opacity: 1,
          textures: [1],
          blend_mode: 'normal',
          transform: { trans: [0, 0, 0], rot: [0, 0, 0], scale: [1, 1] },
          mesh: {
            verts: [-50, -50, 50, -50, 50, 50, -50, 50],
            uvs: [0, 0, 1, 0, 1, 1, 0, 1],
            indices: [0, 1, 2, 0, 2, 3],
            origin: [0, 0],
          },
        },
        {
          type: 'Part',
          name: 'front',
          zsort: 1,
          opacity: 0.5,
          textures: [0],
          blend_mode: 'add',
          transform: { trans: [10, 0, 0], rot: [0, 0, 0], scale: [1, 1] },
          mesh: {
            verts: [-20, -20, 20, -20, 20, 20],
            uvs: [0.25, 0.25, 0.75, 0.25, 0.5, 0.75],
            indices: [0, 1, 2],
            origin: [0, 0],
          },
        },
      ],
    },
  };
}

async function mountInochi(json = makeInochiJson()) {
  const canvas = createMockCanvas(200, 200);
  const adapter = new InochiAdapter();
  await adapter.init({ canvas, width: 200, height: 200, dpr: 1 });
  await adapter.load({ json });
  // node 环境没有图片解码能力：注入假图（与 spine 测试同口径）
  adapter.model.textures.push(
    { id: 0, image: { width: 64, height: 64 }, width: 64, height: 64 },
    { id: 1, image: { width: 32, height: 32 }, width: 32, height: 32 },
  );
  return { adapter, canvas };
}

async function testInochiAdapter() {
  section('4. InochiAdapter.submitMesh：Part 网格 / UV 翻转 / z 序 / 降级');

  const { adapter } = await mountInochi();
  adapter.update(0, {});
  const mock = createMockRenderer();
  const stats = adapter.submitMesh(mock.renderer);
  const frame = mock.lastFrame();

  eq('2 个 Part → 2 个 mesh', frame.meshes.length, 2);
  eq('三角形总数 = 2 + 1 = 3', stats.triangles, 3);
  eq('z 序（worldZ 升序）：back 先画', frame.meshes[0].nodeName, 'back');
  eq('z 序：front 后画', frame.meshes[1].nodeName, 'front');
  eq('2 张纹理 → 注册 2 次', mock.state.registrations.length, 2);
  eq('无契约违规', mock.state.violations.length, 0);
  eq('id 互不相同', new Set(frame.ids).size, 2);
  eq('顶点都在 NDC 内', ndcWithin(frame.meshes[0]) && ndcWithin(frame.meshes[1]), true);
  eq('索引已降成 Uint16Array（WebGL1 友好）', frame.meshes[0].indices instanceof Uint16Array, true);
  eq('back 顶点数 = 4', frame.meshes[0].vertexCount, 4);
  eq('back 索引数 = 6', frame.meshes[0].indexCount, 6);
  eq('front 顶点数 = 3', frame.meshes[1].vertexCount, 3);

  // 几何：200x200 视口、bounds ±50 → scale 1.9、offset 100
  near('back 左上角 nx = -0.95（100 + 1.9*-50 = 5 → 2*5/200-1）', frame.meshes[0].positions[0], -0.95, 1e-6);
  near('back 左上角 ny = 0.95', frame.meshes[0].positions[1], 0.95, 1e-6);
  near('front 左上角 nx = -0.19（world x=-10）', frame.meshes[1].positions[0], -0.19, 1e-6);
  near('front 左上角 ny = 0.38（world y=-20）', frame.meshes[1].positions[1], 0.38, 1e-6);

  // UV 翻成 GL 习惯（V-up）：inochi (0,0)→(0,1)
  near('back UV u0 = 0', frame.meshes[0].uvs[0], 0, 1e-6);
  near('back UV v0 = 1（翻转后）', frame.meshes[0].uvs[1], 1, 1e-6);
  near('back UV v2 = 0', frame.meshes[0].uvs[5], 0, 1e-6);
  near('front UV u = 0.25', frame.meshes[1].uvs[0], 0.25, 1e-6);
  near('front UV v = 1 - 0.25 = 0.75', frame.meshes[1].uvs[1], 0.75, 1e-6);

  eq('front opacity = 0.5（node.opacity）', frame.meshes[1].opacity, 0.5);
  eq('front blend=add → 1', frame.meshes[1].blend, 1);
  eq('back blend=normal → 0', frame.meshes[0].blend, 0);

  // 2026-12-15 审查：inochi 的 BLEND_MAP 是普通对象字面量，归一小写后的原型键名会命中
  // Object.prototype（'constructor' → Object 函数、'__proto__' → Object.prototype）。
  for (const protoBlend of ['constructor', '__proto__', 'valueof', 'hasownproperty']) {
    const unsupportedBefore = adapter.stats.unsupportedBlend;
    eq(`_blendOp("${protoBlend}") 不命中原型链 → null`, adapter._blendOp(protoBlend), null);
    eq(`_blendOp("${protoBlend}") 计入 unsupportedBlend`, adapter.stats.unsupportedBlend, unsupportedBefore + 1);
  }
  eq('textureIndex 按图片分配（不同图片不同组）',
    frame.meshes[0].textureIndex !== frame.meshes[1].textureIndex, true);

  // 第二帧：顶点随变形更新，但不重注册贴图
  mock.reset();
  adapter.model.parts[1].transform.trans[0] = 30; // 等价于「参数驱动的位移」
  adapter.update(16, {});
  adapter.submitMesh(mock.renderer);
  eq('第二帧不重复注册贴图', mock.state.registrations.length, 0);
  check('第二帧顶点位置变化',
    Math.abs(mock.lastFrame().meshes[1].positions[0] - frame.meshes[1].positions[0]) > 1e-6);
  eq('第二帧 id 不变', JSON.stringify(mock.lastFrame().meshes.map((m) => m.id)),
    JSON.stringify(frame.meshes.map((m) => m.id)));

  // 缺贴图：跳过 + 计数
  adapter.model.parts[1].textures[0] = 99;
  mock.reset();
  const missingStats = adapter.submitMesh(mock.renderer);
  eq('缺贴图 Part 被跳过', mock.lastFrame().meshes.length, 1);
  eq('缺贴图计入 skippedNoTexture', missingStats.skippedNoTexture, 1);
  adapter.model.parts[1].textures[0] = 0;

  // 坏索引：整块跳过（不把错索引交给 GPU）
  const badJson = makeInochiJson();
  badJson.nodes.children[0].mesh.indices = [0, 1, 9];
  const bad = await mountInochi(badJson);
  bad.adapter.update(0, {});
  const badMock = createMockRenderer();
  const badStats = bad.adapter.submitMesh(badMock.renderer);
  eq('坏索引 Part 被跳过', badMock.lastFrame().meshes.length, 1);
  eq('坏索引计入 skippedUnsupported', badStats.skippedUnsupported, 1);

  // 通用 sink：模型坐标 y 向上（y 取反）
  const generic = createGenericSink();
  adapter.update(0, {});
  adapter.submitMesh(generic.sink);
  eq('通用 sink 收到 2 个 mesh', generic.state.meshes.length, 2);
  eq('通用 sink yDown = false', generic.state.begins[0].yDown, false);
  near('通用模式 y 取反：(-50,-50) → (-50,50)', generic.state.meshes[0].positions[1], 50, 1e-6);
  near('通用模式 scale = fit.scale', generic.state.begins[0].scale, adapter._fit.scale, 1e-9);
  eq('通用模式 texture 是图片对象', generic.state.meshes[0].texture, adapter.model.textures[1].image);

  // 无 renderer 回退：render() 不抛错
  const before = adapter.stats.frames;
  let threw = null;
  try {
    adapter.render();
  } catch (err) {
    threw = err;
  }
  eq('inochi 无 renderer 时 render() 不抛错', threw, null);
  eq('inochi render() 在无 DOM 时不崩', adapter.stats.frames, before);
  check('inochi render() 没有 NaN 参数', adapter.canvas.ctx.bad.length === 0, fmt(adapter.canvas.ctx.bad));
}

// ────────────────────────────── 5. GltfAdapter ──────────────────────────────

const SAMPLE_GLTF_TEXT = fs.readFileSync(path.join(ROOT, 'assets', 'gltf-sample', 'sample.gltf'), 'utf8');

function packFloat(values) {
  const array = new Float32Array(values);
  return Buffer.from(array.buffer, array.byteOffset, array.byteLength);
}

/** 造一个「两个 primitive / 不同 z」的最小 glTF（深度排序用；内嵌 data URI） */
function makeTwoPrimitiveGltf() {
  const near = packFloat([-0.2, -0.2, 0.6, 0.2, -0.2, 0.6, 0, 0.4, 0.6]);   // z=+0.6（靠近相机）
  const far = packFloat([-0.2, -0.2, -0.6, 0.2, -0.2, -0.6, 0, 0.4, -0.6]); // z=-0.6（远离相机）
  const bin = Buffer.concat([near, far]);
  const b64 = bin.toString('base64');
  return JSON.stringify({
    asset: { version: '2.0', generator: 'gpu-adapters-test' },
    buffers: [{ byteLength: bin.length, uri: `data:application/octet-stream;base64,${b64}` }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: near.length },
      { buffer: 0, byteOffset: near.length, byteLength: far.length },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3' },
    ],
    meshes: [{
      name: 'Pair',
      primitives: [
        { attributes: { POSITION: 0 }, mode: 4 },
        { attributes: { POSITION: 1 }, mode: 4 },
      ],
    }],
    nodes: [{ name: 'PairNode', mesh: 0 }],
    scenes: [{ nodes: [0] }],
  });
}

/** 单 primitive + 指定材质（MASK/BLEND 降级用） */
function makeMaterialGltf(material) {
  const bin = packFloat([-0.5, -0.5, 0, 0.5, -0.5, 0, 0, 0.5, 0]);
  return JSON.stringify({
    asset: { version: '2.0' },
    buffers: [{ byteLength: bin.length, uri: `data:application/octet-stream;base64,${bin.toString('base64')}` }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: bin.length }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
    materials: [material],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0, mode: 4 }] }],
    nodes: [{ name: 'Tri', mesh: 0 }],
    scenes: [{ nodes: [0] }],
  });
}

async function mountGltf(source, options = {}) {
  const canvas = createMockCanvas(400, 500);
  const adapter = new GltfAdapter(options);
  await adapter.init({ canvas, width: 400, height: 500, dpr: 1 });
  await adapter.load({ source, animation: null });
  adapter.update(0, {});
  return { adapter, canvas };
}

async function testGltfAdapter() {
  section('5. GltfAdapter.submitMesh：逐 primitive / CPU 画家算法 / 纯色材质');

  const { adapter } = await mountGltf(SAMPLE_GLTF_TEXT);
  const mock = createMockRenderer();
  const stats = adapter.submitMesh(mock.renderer);
  const frame = mock.lastFrame();

  eq('sample：1 个 primitive → 1 个 mesh', frame.meshes.length, 1);
  eq('sample：1 个材质 → 1 张 1×1 纯色贴图', mock.state.registrations.length, 1);
  eq('纯色贴图是 1×1', `${mock.state.registrations[0].width}x${mock.state.registrations[0].height}`, '1x1');
  eq('贴图用 nearest 过滤（纯色不需要线性插值）', mock.state.registrations[0].options.filter, 'nearest');
  eq('无契约违规', mock.state.violations.length, 0);
  eq('顶点在 NDC 内', ndcWithin(frame.meshes[0]), true);
  eq('索引是三角形列表（3 的倍数）', frame.meshes[0].indices.length % 3, 0);
  eq('三角形数 = indexCount/3', stats.triangles, frame.meshes[0].indices.length / 3);
  eq('直连标记 modelUnits=false', frame.meshes[0].modelUnits, false);
  eq('材质名带过来', frame.meshes[0].material, 'Skin');
  check('带节点名', typeof frame.meshes[0].nodeName === 'string' && frame.meshes[0].nodeName.length > 0);
  near('opacity = 1（OPAQUE）', frame.meshes[0].opacity, 1, 1e-9);

  // 第二帧：不重注册贴图、id 稳定
  mock.reset();
  adapter.update(16, { mouthOpen: 0.5 });
  adapter.submitMesh(mock.renderer);
  eq('第二帧不重复注册纯色贴图', mock.state.registrations.length, 0);
  eq('第二帧 id 不变', mock.lastFrame().meshes[0].id, frame.meshes[0].id);
  eq('第二帧无契约违规', mock.state.violations.length, 0);

  // 两个 primitive / 不同深度：提交顺序必须「远 → 近」
  const pair = await mountGltf(makeTwoPrimitiveGltf());
  const pairMock = createMockRenderer();
  const pairStats = pair.adapter.submitMesh(pairMock.renderer);
  const pairMeshes = pairMock.lastFrame().meshes;
  eq('2 个 primitive → 2 个 mesh', pairMeshes.length, 2);
  eq('画家算法：远（z=-0.6）先提交', pairMeshes[0].primitiveIndex, 1);
  eq('画家算法：近（z=+0.6）后提交', pairMeshes[1].primitiveIndex, 0);
  check('提交顺序的深度单调递减', pairMeshes[0].depth >= pairMeshes[1].depth,
    `${pairMeshes[0].depth} vs ${pairMeshes[1].depth}`);
  eq('同材质两个 primitive 只注册 1 张纯色贴图', pairMock.state.registrations.length, 1);
  eq('两个 primitive 的 id 不同', pairMeshes[0].id !== pairMeshes[1].id, true);
  eq('顶点都在 NDC 内', ndcWithin(pairMeshes[0]) && ndcWithin(pairMeshes[1]), true);
  eq('三角形总数 = 1 + 1', pairStats.triangles, 2);

  // MASK 且 alpha < 0.5：整块跳过（与 Canvas2D 同口径）
  const mask = await mountGltf(makeMaterialGltf({
    name: 'MaskMat',
    alphaMode: 'MASK',
    pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 0.2] },
  }));
  const maskMock = createMockRenderer();
  const maskStats = mask.adapter.submitMesh(maskMock.renderer);
  eq('MASK 且 alpha<0.5 → 不提交', maskMock.lastFrame().meshes.length, 0);
  eq('MASK 跳过计入 skippedUnsupported', maskStats.skippedUnsupported, 1);

  // BLEND：透传 opacity
  const blendDoc = await mountGltf(makeMaterialGltf({
    name: 'BlendMat',
    alphaMode: 'BLEND',
    pbrMetallicRoughness: { baseColorFactor: [0, 0, 1, 0.5] },
  }));
  const blendMock = createMockRenderer();
  blendDoc.adapter.submitMesh(blendMock.renderer);
  near('BLEND 材质 → opacity = 0.5', blendMock.lastFrame().meshes[0].opacity, 0.5, 1e-6);
  eq('BLEND 材质仍然提交 1 块', blendMock.lastFrame().meshes.length, 1);

  // 相机背后：整块跳过 + 计数（不提交假 NDC）
  mock.reset();
  const cam = adapter._camera;
  const savedCenter = cam.center.slice();
  cam.center[2] = -1000; // 把模型推到相机背后
  const behindStats = adapter.submitMesh(mock.renderer);
  eq('相机背后 → 0 块提交', mock.lastFrame().meshes.length, 0);
  eq('相机背后计入 skippedBehindCamera', behindStats.skippedBehindCamera, 1);
  eq('相机背后仍然 begin/endFrame', `${mock.state.beginFrames}/${mock.state.endFrames}`, '1/1');
  cam.center[2] = savedCenter[2];

  // 没有相机：安全 no-op（不 beginFrame）
  const savedCamera = adapter._camera;
  adapter._camera = null;
  mock.reset();
  let threw = null;
  try {
    adapter.submitMesh(mock.renderer);
  } catch (err) {
    threw = err;
  }
  eq('无相机时 submitMesh 不抛错', threw, null);
  eq('无相机时不开帧', mock.state.beginFrames, 0);
  adapter._camera = savedCamera;

  // 通用 sink：positions 仍是 NDC，texture=null（纯色没有图片源）
  const generic = createGenericSink();
  adapter.submitMesh(generic.sink);
  eq('通用 sink 收到 mesh', generic.state.meshes.length >= 1, true);
  eq('通用 sink texture = null', generic.state.meshes[0].texture, null);
  eq('通用 sink modelUnits = false（NDC）', generic.state.meshes[0].modelUnits, false);
  eq('通用 sink 帧信息 ndc = true', generic.state.begins[0].ndc, true);
  eq('通用 sink 位置在 NDC 内', ndcWithin(generic.state.meshes[0]), true);

  // 无 renderer 回退：render() 不抛错、确实画了三角形
  const before = adapter.stats.framesRendered;
  let renderThrew = null;
  try {
    adapter.render();
  } catch (err) {
    renderThrew = err;
  }
  eq('gltf 无 renderer 时 render() 不抛错', renderThrew, null);
  eq('gltf render() 计数前进', adapter.stats.framesRendered, before + 1);
  check('gltf render() 画了三角形（fill）', (adapter.canvas.ctx.calls.fill || 0) > 0);
  check('gltf render() 没有 NaN 参数', adapter.canvas.ctx.bad.length === 0, fmt(adapter.canvas.ctx.bad));
}

// ────────────────────────────── 6. 跨后端一致性 ──────────────────────────────

async function testCrossAdapter() {
  section('6. 跨后端一致性：sink 识别 / 换渲染器 / 二选一 / 无 renderer 回退');

  // 四个适配器都能识别同一种 direct 指纹
  const { adapter: image } = await mountImage(LAYER_BUNDLE, { map: { 'a.png': IMG_A, 'b.png': IMG_B } });
  const { adapter: spine } = await mountSpine();
  const { adapter: inochi } = await mountInochi();
  const { adapter: gltf } = await mountGltf(SAMPLE_GLTF_TEXT);
  const adapters = [
    ['image', image], ['spine', spine], ['inochi', inochi], ['gltf', gltf],
  ];

  for (const [name, adapter] of adapters) {
    adapter.update(0, {});
    const direct = createMockRenderer();
    const stats = adapter.submitMesh(direct.renderer);
    eq(`${name}: 直连模式 beginFrame=1`, direct.state.beginFrames, 1);
    eq(`${name}: 直连模式 endFrame=1`, direct.state.endFrames, 1);
    check(`${name}: submitMesh 返回帧统计（framesSubmitted ≥ 1）`,
      stats && stats.framesSubmitted >= 1, fmt(stats && stats.framesSubmitted));
    eq(`${name}: 首帧后没有契约违规`, direct.state.violations.length, 0);
    eq(`${name}: getGpuInfo().mode = direct`, adapter.getGpuInfo().mode, 'direct');
    eq(`${name}: getGpuInfo().name 存在`, typeof adapter.getGpuInfo().name, 'string');

    // 通用 sink 是更宽松的形态：同一适配器可切换
    const generic = createGenericSink();
    adapter.submitMesh(generic.sink);
    check(`${name}: 切到通用 sink 也有 mesh`, generic.state.meshes.length >= 1,
      String(generic.state.meshes.length));
    eq(`${name}: 切到通用 sink 后 getGpuInfo().mode = generic`, adapter.getGpuInfo().mode, 'generic');

    // 换新渲染器：贴图必须重新注册（旧记录对新渲染器无效）
    const first = createMockRenderer();
    adapter.submitMesh(first.renderer);
    const firstCount = first.state.registrations.length;
    const second = createMockRenderer();
    adapter.submitMesh(second.renderer);
    check(`${name}: 换渲染器后重新注册贴图`,
      second.state.registrations.length === firstCount,
      `第一次 ${firstCount}，第二次 ${second.state.registrations.length}`);
    eq(`${name}: 换渲染器后也没有契约违规`, second.state.violations.length, 0);

    // 二选一：render() 与 submitMesh() 各自计数、互不影响
    const renderedBefore = adapter.framesRendered !== undefined
      ? adapter.framesRendered
      : (adapter.stats ? adapter.stats.framesRendered : 0);
    let threw = null;
    try {
      adapter.render();
    } catch (err) {
      threw = err;
    }
    eq(`${name}: render() 仍可用（Canvas2D 未破坏）`, threw, null);
    const renderedAfter = adapter.framesRendered !== undefined
      ? adapter.framesRendered
      : (adapter.stats ? adapter.stats.framesRendered : 0);
    eq(`${name}: render() 计数前进 1`, renderedAfter, renderedBefore + 1);
    check(`${name}: Canvas2D 路径没有 NaN 参数`, adapter.canvas.ctx.bad.length === 0, fmt(adapter.canvas.ctx.bad));
    check(`${name}: 贴图注册总数 ≥ 1`, adapter.getGpuInfo().registrations >= 1,
      String(adapter.getGpuInfo().registrations));
  }

  // 四个适配器共享同一个 bridge 类：内部实例必须独立（纹理 key 前缀不同）
  const keys = new Set();
  const prefixes = new Set();
  for (const [name, adapter] of adapters) {
    const r = createMockRenderer();
    adapter.submitMesh(r.renderer);
    for (const record of r.state.registrations) {
      prefixes.add(`${record.key.split('-')[0]}`);
      keys.add(`${name}:${record.key}`);
    }
  }
  eq('四个适配器的纹理 key 前缀 = 各自的类名',
    [...prefixes].sort().join(','), 'GltfAdapter,ImageAdapter,InochiAdapter,SpineAdapter');
  check('纹理 key 形如 <Adapter>-<id>-tex|solid-<n>',
    [...keys].every((k) => /^[a-zA-Z]+:\w+-\d+-(tex|solid)-\d+/.test(k)), fmt([...keys].slice(0, 3)));

  // dispose 后再 submitMesh：安全 no-op（不抛错）
  const fresh = await mountImage(LAYER_BUNDLE, { map: { 'a.png': IMG_A, 'b.png': IMG_B } });
  await fresh.adapter.dispose();
  const afterDispose = createMockRenderer();
  let disposeThrew = null;
  try {
    fresh.adapter.submitMesh(afterDispose.renderer);
  } catch (err) {
    disposeThrew = err;
  }
  eq('dispose 后 submitMesh 不抛错', disposeThrew, null);
  eq('dispose 后 submitMesh 不开帧', afterDispose.state.beginFrames, 0);

  // bridge 是同一份实现：四个适配器都从 adapter-bridge.js 拿到 AdapterBridge
  check('image 用的是 AdapterBridge 实例', image._bridge instanceof AdapterBridge);
  check('spine 用的是 AdapterBridge 实例', spine._bridge instanceof AdapterBridge);
  check('inochi 用的是 AdapterBridge 实例', inochi._bridge instanceof AdapterBridge);
  check('gltf 用的是 AdapterBridge 实例', gltf._bridge instanceof AdapterBridge);
}

// ────────────────────────────── 入口 ──────────────────────────────

async function main() {
  const started = Date.now();
  console.log('自研引擎 · GPU 适配器直连测试（image / spine / inochi / gltf + adapter-bridge）');
  console.log(`  node ${process.version} · 无浏览器 / 无 jsdom / 无第三方依赖`);

  testBridge();
  await testImageAdapter();
  await testSpineAdapter();
  await testInochiAdapter();
  await testGltfAdapter();
  await testCrossAdapter();

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const elapsed = Date.now() - started;
  console.log('\n──────────────────────────────────────────────');
  console.log(`结果：${passed} 通过 / ${failed} 失败（共 ${results.length} 条断言，耗时 ${elapsed} ms）`);
  if (failed === 0) {
    console.log('全绿：四个后端的 GPU 直连（NDC / 纹理注册 / 绘制序 / 降级）在无头环境成立 ✔');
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
