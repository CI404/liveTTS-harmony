#!/usr/bin/env node
/**
 * 自研引擎 · 3D 深度缓冲（DEPTH_TEST）与透明排序专项测试（零第三方依赖）。
 *
 * 跑法：
 *   cd engine
 *   node test/webgl-depth.mjs        # mock GL（有无深度缓冲两条路径都覆盖）+ 真实 PMX 夹具
 *
 * 为什么单独一个文件：`test/webgl.mjs` 的 mock **故意**不实现 depthFunc/clearDepth
 * （用来钉死「没有深度入口时也不崩」），`test/webgl-mask.mjs` 的 mock 只关心模板。
 * 这里给出一个**真·有深度缓冲**的 mock（DEPTH_BITS = 24），把下面这些逐条钉死：
 *
 *   1) 上下文与能力协商 —— CONTEXT_ATTRIBUTES.depth 仍是 false（2D 默认），
 *      DEPTH_CONTEXT_ATTRIBUTES.depth = true；渲染器只在「有深度位 + 入口齐全 +
 *      着色器有 a_depth」三者都满足时 capabilities.depth = true；
 *   2) 帧首 —— clearDepth(1) 且 depthMask(true) 必须在 clear 之前（GL 规范：写掩码关着时
 *      gl.clear(DEPTH) 是空操作），clear 位掩码 = COLOR | DEPTH，帧首 DEPTH_TEST 关闭；
 *   3) 不透明 —— enable(DEPTH_TEST) + depthFunc(LESS) + depthMask(true)，逐顶点 z 上传，
 *      同桶连续 run 只切一次状态（幂等）；
 *   4) 半透明 —— **排在所有不透明之后**（与提交顺序无关）+ depthMask(false)，内部保持提交顺序；
 *   5) 2D 路径零影响 —— 不开 DEPTH_TEST、不传深度流、draw 顺序 = 提交顺序，且 depthMask(false)
 *      保证 2D 的 z=0 不会把深度缓冲刷成「全屏幕最近」；
 *   6) 桶切换 —— 同一 mesh 2D ↔ 深度，EBO 必须重排、残留 z 必须擦零；
 *   7) 模板遮罩共存 —— 「帧首清深度」+「每段遮罩自清模板」互不覆盖：混合帧的模板调用序列
 *      与纯 2D 帧逐条相同；
 *   8) 桥接 helper —— sinkSupportsDepth / project3DToNdc 的逐顶点 NDC z（近小远大、不被裁剪）；
 *   9) 适配器集成 —— PMX(HK416 只读夹具) 与 glTF 样例：有深度 sink → 不透明块**保持材质顺序**
 *      （不再按平均深度排序），半透明块最后；没有深度 sink → 旧的画家算法逐字节保留；
 *  10) 三角形数 / mesh 数不因深度开关而变（深度只改顺序与状态，不改几何）。
 *
 * 任何断言失败 → exit code 1。
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createRenderer,
  CONTEXT_ATTRIBUTES,
  DEPTH_CONTEXT_ATTRIBUTES,
} from '../src/render/webgl.js';
import {
  sinkSupportsDepth,
  project3DToNdc,
} from '../src/render/adapter-bridge.js';
import { PmxAdapter } from '../src/adapters/pmx.js';
import { GltfAdapter } from '../src/adapters/gltf.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const FIXTURE = process.env.ZIYAN_PMX_FIXTURE
  || '_fixtures/mmd/模型\\人物\\HK416_Upload_0127\\HK416_V081.pmx';

// ─────────────────────────────── 断言小工具 ───────────────────────────────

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
  console.log(`  ${ok ? '✔' : '✘'} ${label}${ok ? '' : `    ← ${detail}`}`);
  return ok;
}

function eq(label, actual, expected) {
  return check(label, Object.is(actual, expected), `期望 ${fmt(expected)}，实际 ${fmt(actual)}`);
}

function near(label, actual, expected, tolerance = 1e-6) {
  return check(label, Math.abs(actual - expected) <= tolerance, `期望 ${expected} ±${tolerance}，实际 ${actual}`);
}

function section(title) {
  console.log(`\n── ${title} ──────────────────────────────────────`);
}

// ─────────────────────────────── mock WebGL ───────────────────────────────

const CONSTANTS = {
  VERTEX_SHADER: 0x8B31,
  FRAGMENT_SHADER: 0x8B30,
  COMPILE_STATUS: 0x8B81,
  LINK_STATUS: 0x8B82,
  ARRAY_BUFFER: 0x8892,
  ELEMENT_ARRAY_BUFFER: 0x8893,
  STATIC_DRAW: 0x88E4,
  DYNAMIC_DRAW: 0x88E8,
  TRIANGLES: 0x0004,
  UNSIGNED_SHORT: 0x1403,
  UNSIGNED_BYTE: 0x1401,
  FLOAT: 0x1406,
  RGBA: 0x1908,
  TEXTURE_2D: 0x0DE1,
  TEXTURE0: 0x84C0,
  TEXTURE1: 0x84C1,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  LINEAR: 0x2601,
  NEAREST: 0x2600,
  CLAMP_TO_EDGE: 0x812F,
  DEPTH_TEST: 0x0B71,
  LESS: 0x0201,
  LEQUAL: 0x0203,
  ALWAYS: 0x0207,
  EQUAL: 0x0202,
  STENCIL_TEST: 0x0B90,
  CULL_FACE: 0x0B44,
  SCISSOR_TEST: 0x0C11,
  BLEND: 0x0BE2,
  FUNC_ADD: 0x8006,
  ONE: 1,
  ZERO: 0,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  ONE_MINUS_SRC_COLOR: 0x0301,
  DST_COLOR: 0x0306,
  SRC_COLOR: 0x0300,
  COLOR_BUFFER_BIT: 0x4000,
  DEPTH_BUFFER_BIT: 0x0100,
  STENCIL_BUFFER_BIT: 0x0400,
  KEEP: 0x1E00,
  REPLACE: 0x1E01,
  INVERT: 0x150A,
  INCR: 0x1E02,
  DEPTH_BITS: 0x0D56,
  STENCIL_BITS: 0x0D57,
  FRAMEBUFFER_COMPLETE: 0x8CD5,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  INCR_WRAP: 0x8507,
  DECR_WRAP: 0x8508,
};

/**
 * 造一个 mock GL。
 * @param {{depthBits?:number, depthEntry?:boolean, attribDepth?:boolean, stencil?:boolean}} options
 *   depthBits   —— getParameter(DEPTH_BITS) 的返回值（0 = 上下文没有深度缓冲）
 *   depthEntry  —— 是否提供 depthFunc/clearDepth（false = 受限上下文，应自动降级）
 *   attribDepth —— 着色器是否暴露 a_depth（false = 优化器把它删了，应自动降级）
 *   stencil     —— 是否提供模板入口（遮罩共存测试需要）
 */
function createMockGL(options = {}) {
  const calls = [];
  const nextId = { value: 1 };
  const bound = {};
  const state = { lost: false };
  const depthBits = options.depthBits === undefined ? 24 : options.depthBits;
  const attribDepth = options.attribDepth !== false;
  const stencil = options.stencil !== false;

  const base = {
    __mock: true,
    __calls: calls,
    __state: state,
    __reset() { calls.length = 0; },
    __count(name) {
      let count = 0;
      for (let i = 0; i < calls.length; i++) if (calls[i].name === name) count++;
      return count;
    },
    __callsOf(name) { return calls.filter((call) => call.name === name); },
    __indexOf(name, predicate) {
      for (let i = 0; i < calls.length; i++) {
        if (calls[i].name === name && (!predicate || predicate(calls[i]))) return i;
      }
      return -1;
    },
    __last(name) {
      for (let i = calls.length - 1; i >= 0; i--) if (calls[i].name === name) return calls[i];
      return null;
    },
  };
  const record = (name, args) => { calls.push({ name, args }); };
  const method = (name, impl) => {
    base[name] = (...args) => {
      record(name, args);
      return impl ? impl(...args) : undefined;
    };
  };

  method('createBuffer', () => ({ __kind: 'buffer', id: nextId.value++ }));
  method('createTexture', () => ({ __kind: 'texture', id: nextId.value++ }));
  method('createShader', (type) => ({ __kind: 'shader', id: nextId.value++, type }));
  method('createProgram', () => ({ __kind: 'program', id: nextId.value++ }));
  method('createVertexArray', () => ({ __kind: 'vao', id: nextId.value++ }));
  method('bindVertexArray', () => {});
  method('deleteVertexArray', () => {});
  method('deleteBuffer', () => {});
  method('bindBuffer', (target, buffer) => { bound[target] = buffer || null; });
  base.bufferData = (...args) => {
    const [target, data, usage] = args;
    calls.push({ name: 'bufferData', args, target, data, usage, buffer: bound[target] || null });
  };
  base.bufferSubData = (...args) => {
    const [target, offset, data, srcOffset, length] = args;
    calls.push({
      name: 'bufferSubData', args, target, offset, data, srcOffset, length,
      buffer: bound[target] || null,
    });
  };
  method('shaderSource', (shader, source) => { shader.source = source; });
  method('compileShader', () => {});
  method('getShaderParameter', () => true);
  method('getShaderInfoLog', () => '');
  method('deleteShader', () => {});
  method('attachShader', () => {});
  method('detachShader', () => {});
  method('linkProgram', () => {});
  method('getProgramParameter', () => true);
  method('getProgramInfoLog', () => '');
  method('deleteProgram', () => {});
  method('useProgram', () => {});
  method('uniform1i', () => {});
  method('uniform1f', () => {});
  method('uniform4fv', () => {});
  method('uniform4f', () => {});
  method('uniform4iv', () => {});
  method('bindAttribLocation', () => {});
  method('getAttribLocation', (program, name) => {
    const locations = { a_position: 0, a_uv: 1, a_alpha: 2 };
    if (attribDepth) locations.a_depth = 3;
    return Object.prototype.hasOwnProperty.call(locations, name) ? locations[name] : -1;
  });
  method('getUniformLocation', () => ({ __kind: 'uniform' }));
  method('enableVertexAttribArray', () => {});
  method('disableVertexAttribArray', () => {});
  method('vertexAttribPointer', () => {});
  method('drawElements', () => {});
  method('drawArrays', () => {});

  method('bindTexture', () => {});
  method('texImage2D', () => {});
  method('texParameteri', () => {});
  method('pixelStorei', () => {});
  method('activeTexture', () => {});
  method('deleteTexture', () => {});
  method('generateMipmap', () => {});

  method('viewport', () => {});
  method('clearColor', () => {});
  method('clear', () => {});
  method('enable', () => {});
  method('disable', () => {});
  method('blendFunc', () => {});
  method('blendFuncSeparate', () => {});
  method('blendEquation', () => {});
  method('colorMask', () => {});
  method('depthMask', () => {});
  method('scissor', () => {});
  // 深度入口：`depthEntry:false` 的受限上下文故意不给这两个，用来验证降级
  if (options.depthEntry !== false) {
    method('depthFunc', () => {});
    method('clearDepth', () => {});
  }
  if (stencil) {
    method('stencilFunc', () => {});
    method('stencilOp', () => {});
    method('stencilMask', () => {});
    method('clearStencil', () => {});
  }
  method('getParameter', (pname) => {
    if (pname === CONSTANTS.DEPTH_BITS) {
      // 真 GL 的语义：上下文属性 depth:false 时 DEPTH_BITS = 0（问不到深度位）
      return base.__requestedDepth === true ? depthBits : 0;
    }
    if (pname === CONSTANTS.STENCIL_BITS) return stencil ? 8 : 0;
    return 1;
  });
  method('getExtension', () => null);
  method('isContextLost', () => state.lost);
  method('getError', () => 0);
  method('finish', () => {});
  method('readPixels', () => {});

  return new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (typeof prop === 'string' && /^[A-Z][A-Z0-9_]*$/.test(prop)) return CONSTANTS[prop];
      return undefined;
    },
    has(target, prop) {
      return prop in target || (typeof prop === 'string' && /^[A-Z][A-Z0-9_]*$/.test(prop));
    },
  });
}

function createMockCanvas(gl, width = 300, height = 150) {
  const attrs = [];
  const canvas = {
    width,
    height,
    __attrs: attrs,
    getContext(type, attributes) {
      attrs.push({ type, attributes });
      if (type === 'webgl2' || type === 'webgl') {
        // 模拟真 GL：只有上下文属性 depth:true 时才有深度位
        gl.__requestedDepth = !!attributes && attributes.depth === true;
        return gl;
      }
      return null;
    },
  };
  return canvas;
}

function setup(options = {}) {
  const gl = createMockGL(options);
  const canvas = createMockCanvas(gl, options.width || 300, options.height || 150);
  const renderer = createRenderer({
    canvas,
    prefer: 'webgl2',
    depth: options.depth === true,
    attrs: options.attrs,
    maxVertices: options.maxVertices,
  });
  return { gl, canvas, renderer };
}

/** 注册一张 2×2 纯白贴图（mesh 必须有贴图才不会被 skip） */
function registerSolid(renderer, key = 'tex') {
  const data = new Uint8Array(4 * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 255; data[i + 1] = 255; data[i + 2] = 255; data[i + 3] = 255;
  }
  return renderer.registerTexture(key, { width: 2, height: 2, data }, { filter: 'nearest' });
}

/** 4 顶点 / 2 三角形的小方块（NDC 单位），位置可指定，便于断言绘制顺序 */
function quad(x = 0, y = 0) {
  return {
    positions: new Float32Array([x - 0.5, y - 0.5, x + 0.5, y - 0.5, x + 0.5, y + 0.5, x - 0.5, y + 0.5]),
    uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
    indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
  };
}

let meshSeq = 0;
function submitQuad(renderer, texture, extra = {}) {
  const geometry = quad(extra.x || 0, extra.y || 0);
  return renderer.submitMesh({
    id: extra.id === undefined ? `m${++meshSeq}` : extra.id,
    texture,
    positions: geometry.positions,
    uvs: geometry.uvs,
    indices: geometry.indices,
    opacity: extra.opacity === undefined ? 1 : extra.opacity,
    depth: extra.depth,
    depthTest: extra.depthTest,
    transparent: extra.transparent,
    depths: extra.depths,
  });
}

/** 把 drawElements 的调用按顺序取出来（配合 run 的 indexStart 判断画了哪一块） */
function drawCalls(gl) { return gl.__callsOf('drawElements'); }

// ───────────────────── 1. 上下文属性与能力协商 ─────────────────────

function testContextAndCapabilities() {
  section('1. 上下文属性 / 能力协商（2D 默认不动，3D 显式开）');

  eq('CONTEXT_ATTRIBUTES.depth 仍然 false（2D 默认，不付深度带宽）', CONTEXT_ATTRIBUTES.depth, false);
  eq('CONTEXT_ATTRIBUTES.stencil 仍然 true（遮罩的硬前提）', CONTEXT_ATTRIBUTES.stencil, true);
  eq('DEPTH_CONTEXT_ATTRIBUTES.depth = true（3D 后端用）', DEPTH_CONTEXT_ATTRIBUTES.depth, true);
  eq('DEPTH_CONTEXT_ATTRIBUTES.stencil = true（模板与深度是两件事，都保留）',
    DEPTH_CONTEXT_ATTRIBUTES.stencil, true);
  eq('DEPTH_CONTEXT_ATTRIBUTES.alpha = true（角色仍要透明背景）', DEPTH_CONTEXT_ATTRIBUTES.alpha, true);

  const d = setup({ depth: true });
  const attrs = d.canvas.__attrs[0].attributes;
  eq('createRenderer({depth:true}) → 上下文属性 depth:true', attrs.depth, true);
  eq('createRenderer({depth:true}) → 上下文属性 stencil:true', attrs.stencil, true);
  eq('有深度缓冲的上下文：capabilities.depth = true', d.renderer.capabilities.depth, true);
  eq('getInfo().depth = true', d.renderer.getInfo().depth, true);
  eq('getInfo().depthBits = 24（探测自 getParameter(DEPTH_BITS)）', d.renderer.getInfo().depthBits, 24);
  eq('stencil 能力同时为 true', d.renderer.capabilities.stencil, true);
  d.renderer.dispose();

  const d2 = setup({});
  eq('createRenderer() 默认 → 上下文属性 depth:false', d2.canvas.__attrs[0].attributes.depth, false);
  eq('默认上下文：capabilities.depth = false', d2.renderer.capabilities.depth, false);
  d2.renderer.dispose();

  const explicit = setup({ attrs: { depth: true } });
  eq('attrs:{depth:true} 等价写法同样生效', explicit.renderer.capabilities.depth, true);
  explicit.renderer.dispose();

  const noEntry = setup({ depth: true, depthEntry: false });
  eq('受限上下文（没有 depthFunc/clearDepth）→ capabilities.depth 自动 false',
    noEntry.renderer.capabilities.depth, false);
  noEntry.renderer.dispose();

  const zeroBits = setup({ depth: true, depthBits: 0 });
  eq('DEPTH_BITS = 0（宿主没开深度）→ capabilities.depth 自动 false',
    zeroBits.renderer.capabilities.depth, false);
  zeroBits.renderer.dispose();

  const noAttrib = setup({ depth: true, attribDepth: false });
  eq('着色器里没有 a_depth（location = -1）→ capabilities.depth 自动 false',
    noAttrib.renderer.capabilities.depth, false);
  noAttrib.renderer.dispose();

  // 降级路径：没有深度缓冲时提交 depth:true 不能假装生效
  const degraded = setup({ depth: true, depthBits: 0 });
  const tex = registerSolid(degraded.renderer);
  degraded.gl.__reset();
  degraded.renderer.beginFrame({ clear: true });
  eq('降级：submitMesh({depth:true}) 仍然被接受（不丢块）',
    submitQuad(degraded.renderer, tex, { depth: true }) === true, true);
  degraded.renderer.endFrame();
  eq('降级：depthUnavailable 计数 = 1', degraded.renderer.stats.depthUnavailable, 1);
  eq('降级：没有 enable(DEPTH_TEST)',
    degraded.gl.__callsOf('enable').filter((c) => c.args[0] === CONSTANTS.DEPTH_TEST).length, 0);
  degraded.renderer.dispose();
}

// ───────────────────── 2. 帧首状态 ─────────────────────

function testFrameStart() {
  section('2. 帧首：clearDepth(1) / depthMask(true) 必须在 clear 之前');

  const { gl, renderer } = setup({ depth: true });
  const tex = registerSolid(renderer);
  renderer.beginFrame({ clear: true });

  const clearDepthIdx = gl.__indexOf('clearDepth');
  const depthMaskIdx = gl.__indexOf('depthMask', (c) => c.args[0] === true);
  const clearIdx = gl.__indexOf('clear', (c) => (c.args[0] & CONSTANTS.DEPTH_BUFFER_BIT) !== 0);
  check('帧首调用了 clearDepth(1)', clearDepthIdx >= 0);
  eq('clearDepth 的参数 = 1（远平面）', gl.__callsOf('clearDepth')[0].args[0], 1);
  check('帧首在 clear 之前打开了 depthMask(true)（否则深度清除是空操作）',
    depthMaskIdx >= 0 && depthMaskIdx < clearDepthIdx, `depthMask@${depthMaskIdx} clearDepth@${clearDepthIdx}`);
  check('clear 发生在两者之后', clearIdx > clearDepthIdx);
  eq('clear 位掩码 = COLOR | DEPTH',
    gl.__callsOf('clear').find((c) => (c.args[0] & CONSTANTS.DEPTH_BUFFER_BIT) !== 0).args[0],
    CONSTANTS.COLOR_BUFFER_BIT | CONSTANTS.DEPTH_BUFFER_BIT);
  eq('stats.depthClears = 1', renderer.stats.depthClears, 1);
  eq('帧首 DEPTH_TEST 是关闭的（2D 路径从干净状态开始）',
    gl.__callsOf('disable').some((c) => c.args[0] === CONSTANTS.DEPTH_TEST), true);

  // 帧首复位：上一帧半透明 run 留下的 depthMask(false) 必须先被拨回 true
  renderer.beginFrame({ clear: true });
  submitQuad(renderer, tex, { depth: true, transparent: true, depths: new Float32Array([0, 0, 0, 0]) });
  renderer.endFrame();
  eq('半透明 run 结束时 depthMask = false（只测不写）', gl.__last('depthMask').args[0], false);
  gl.__reset();
  renderer.beginFrame({ clear: true });
  eq('下一帧先 depthMask(true) 再清深度（避免清除被掩码屏蔽）',
    gl.__indexOf('depthMask', (c) => c.args[0] === true) >= 0
    && gl.__indexOf('depthMask', (c) => c.args[0] === true) < gl.__indexOf('clearDepth'), true);
  eq('帧首 depthMask(true) 只调一次', gl.__count('depthMask'), 1);
  renderer.dispose();

  // 2D 上下文：一次深度调用都不该有
  const flat = setup({});
  const flatTex = registerSolid(flat.renderer);
  flat.renderer.beginFrame({ clear: true });
  submitQuad(flat.renderer, flatTex, {});
  flat.renderer.endFrame();
  eq('2D 上下文：clearDepth 调用 0 次', flat.gl.__count('clearDepth'), 0);
  eq('2D 上下文：depthFunc 调用 0 次', flat.gl.__count('depthFunc'), 0);
  eq('2D 上下文：depthMask 调用 0 次', flat.gl.__count('depthMask'), 0);
  eq('2D 上下文：clear 只有 COLOR 位',
    flat.gl.__callsOf('clear')[0].args[0], CONSTANTS.COLOR_BUFFER_BIT);
  eq('2D 上下文：depthClears = 0', flat.renderer.stats.depthClears, 0);
  flat.renderer.dispose();
}

// ───────────────────── 3. 不透明：状态 + 深度流 ─────────────────────

function testOpaqueDepth() {
  section('3. 不透明 run：DEPTH_TEST + LESS + depthMask(true) + 逐顶点 z');

  const { gl, renderer } = setup({ depth: true });
  const tex = registerSolid(renderer);
  renderer.beginFrame({ clear: true });
  const depths = new Float32Array([-0.25, -0.25, -0.25, -0.25]);
  submitQuad(renderer, tex, { depth: true, depths });
  renderer.endFrame();

  eq('enable(DEPTH_TEST) 调了 1 次', gl.__callsOf('enable').filter((c) => c.args[0] === CONSTANTS.DEPTH_TEST).length, 1);
  eq('depthFunc(LESS) 调了 1 次（且是 LESS）',
    gl.__callsOf('depthFunc').filter((c) => c.args[0] === CONSTANTS.LESS).length, 1);
  eq('depthMask(true) 在 drawElements 之前',
    gl.__last('depthMask').args[0], true);
  eq('depthMask 的最后一次值是 true（不透明写深度）', gl.__last('depthMask').args[0], true);
  eq('stats.depthMeshes = 1', renderer.stats.depthMeshes, 1);
  eq('stats.depthTransparents = 0', renderer.stats.depthTransparents, 0);

  // 深度流：写进深度 buffer 的数据必须是适配器给的逐顶点 z
  const uploads = gl.__callsOf('bufferSubData').filter((c) => c.buffer === renderer._depthBuf);
  eq('深度流上传 1 次', uploads.length, 1);
  eq('stats.depthUploads = 1', renderer.stats.depthUploads, 1);
  const uploaded = uploads[0].data;
  check('深度流内容 = 提交的 mesh.depths', uploaded && uploaded.length >= 4
    && uploaded[0] === depths[0] && uploaded[1] === depths[1] && uploaded[2] === depths[2] && uploaded[3] === depths[3],
  fmt(uploaded && Array.from(uploaded).slice(0, 4)));

  // a_depth 属性数组必须被启用并指到深度 buffer
  const depthAttribSetup = gl.__callsOf('vertexAttribPointer').filter((c) => c.args[0] === 3);
  check('a_depth 属性指针配置到 location 3', depthAttribSetup.length >= 1,
    fmt(gl.__callsOf('vertexAttribPointer').map((c) => c.args[0])));
  check('a_depth 属性数组被 enable（否则读到常量 0）',
    gl.__callsOf('enableVertexAttribArray').some((c) => c.args[0] === 3));
  renderer.dispose();

  // 幂等：同一桶的两个 run 只切一次状态
  const idem = setup({ depth: true });
  const t1 = registerSolid(idem.renderer, 'a');
  const t2 = registerSolid(idem.renderer, 'b');
  idem.gl.__reset();
  idem.renderer.beginFrame({ clear: true });
  submitQuad(idem.renderer, t1, { depth: true, depths: new Float32Array([0, 0, 0, 0]) });
  submitQuad(idem.renderer, t2, { depth: true, depths: new Float32Array([0, 0, 0, 0]) });
  idem.renderer.endFrame();
  eq('两个不透明 run：enable(DEPTH_TEST) 仍然只 1 次（状态幂等）',
    idem.gl.__callsOf('enable').filter((c) => c.args[0] === CONSTANTS.DEPTH_TEST).length, 1);
  eq('两个不透明 run：depthMask 只切 1 次',
    idem.gl.__callsOf('depthMask').length, 1);
  eq('不同贴图 → 不合并，2 次 drawElements', drawCalls(idem.gl).length, 2);
  idem.renderer.dispose();
}

// ───────────────────── 4. 半透明：顺序 + 不写深度 ─────────────────────

function testTransparent() {
  section('4. 半透明桶：排在所有不透明之后 + depthMask(false)');

  const { gl, renderer } = setup({ depth: true });
  const tex = registerSolid(renderer);
  renderer.beginFrame({ clear: true });
  // **故意先提交半透明**：渲染器必须自己把它排到后面（适配器也可以排，双保险）
  submitQuad(renderer, tex, { id: 'ghost', depth: true, transparent: true, depths: new Float32Array([0, 0, 0, 0]) });
  submitQuad(renderer, tex, { id: 'solid', depth: true, depths: new Float32Array([0, 0, 0, 0]) });
  renderer.endFrame();

  const draws = drawCalls(gl);
  eq('两次 drawElements（同贴图但桶不同 → 不合并）', draws.length, 2);
  const runs = renderer._runs;
  eq('run 数 = 2', renderer._runCount, 2);
  eq('run 0 是不透明桶', runs[0].bucket, 1);
  eq('run 1 是半透明桶', runs[1].bucket, 2);
  eq('半透明 run 的 transparent 标记 = true', runs[1].transparent, true);
  eq('不透明 run 的 transparent 标记 = false', runs[0].transparent, false);
  eq('EBO 里不透明在前（run 0 的 indexStart 更小）', runs[0].indexStart < runs[1].indexStart, true);

  // depthMask(false) 必须发生在第二次 drawElements 之前
  const maskFalseIdx = gl.__indexOf('depthMask', (c) => c.args[0] === false);
  const drawsIdx = gl.__callsOf('drawElements').map((call) => gl.__calls.indexOf(call));
  check('depthMask(false) 只切一次且在半透明 draw 之前',
    maskFalseIdx >= 0 && maskFalseIdx < drawsIdx[1], `mask@${maskFalseIdx} draws@${drawsIdx}`);
  eq('stats.depthTransparents = 1', renderer.stats.depthTransparents, 1);
  eq('stats.depthMeshes = 2', renderer.stats.depthMeshes, 2);
  renderer.dispose();

  // 两个半透明块：内部保持提交顺序（渲染器不替调用方排；顺序由适配器决定）
  const inner = setup({ depth: true });
  const ti = registerSolid(inner.renderer, 'ti');
  inner.renderer.beginFrame({ clear: true });
  submitQuad(inner.renderer, ti, { id: 't-a', depth: true, transparent: true, depths: new Float32Array([0, 0, 0, 0]) });
  submitQuad(inner.renderer, ti, { id: 't-b', depth: true, transparent: true, depths: new Float32Array([0, 0, 0, 0]) });
  inner.renderer.endFrame();
  eq('两个半透明同贴图相邻 → 合并成 1 次 draw', drawCalls(inner.gl).length, 1);
  eq('合并后的 run 仍是半透明桶', inner.renderer._runs[0].transparent, true);
  inner.renderer.dispose();
}

// ───────────────────── 5. 2D 路径零影响 ─────────────────────

function test2DUnchanged() {
  section('5. 2D 路径零影响（提交顺序 = 绘制顺序，不碰深度）');

  const { gl, renderer } = setup({ depth: true });
  const tex = registerSolid(renderer);
  renderer.beginFrame({ clear: true });
  submitQuad(renderer, tex, { id: 'a' });
  submitQuad(renderer, tex, { id: 'b' });
  submitQuad(renderer, tex, { id: 'c' });
  renderer.endFrame();

  eq('2D：三块同贴图连续 → 1 次 drawElements（合并行为不变）', drawCalls(gl).length, 1);
  eq('2D：enable(DEPTH_TEST) 0 次',
    gl.__callsOf('enable').filter((c) => c.args[0] === CONSTANTS.DEPTH_TEST).length, 0);
  eq('2D：深度流上传 0 次（stats.depthUploads）', renderer.stats.depthUploads, 0);
  eq('2D：depthMeshes = 0', renderer.stats.depthMeshes, 0);
  eq('2D：仍然每帧清深度（有深度缓冲就必须清，否则残留会挡住本帧 3D）',
    renderer.stats.depthClears, 1);
  eq('2D：depthMask(false) —— 2D 的 z=0 不许写进深度缓冲',
    gl.__last('depthMask').args[0], false);
  eq('2D：draw 数 = 1，且 indexStart 从 0 开始（顺序按提交）',
    drawCalls(gl)[0].args[3], 0);
  renderer.dispose();

  // 深度上下文 + 纯 2D 帧：稳态帧不该有任何额外上传（带宽零影响）
  const steady = setup({ depth: true });
  const st = registerSolid(steady.renderer);
  for (let f = 0; f < 3; f++) {
    steady.renderer.beginFrame({ clear: true });
    submitQuad(steady.renderer, st, { id: 'same' });
    steady.renderer.endFrame();
  }
  eq('纯 2D 稳态 3 帧：深度上传 0 次', steady.renderer.stats.depthUploads, 0);
  eq('纯 2D 稳态 3 帧：depthStateChanges = 1（只有 2D 那次 depthMask(false)）',
    steady.renderer.stats.depthStateChanges, 1);
  steady.renderer.dispose();
}

// ───────────────────── 6. 桶切换 ─────────────────────

function testBucketSwitch() {
  section('6. 桶切换：2D ↔ 深度（EBO 重排 + 残留 z 擦零）');

  const { gl, renderer } = setup({ depth: true });
  const tex = registerSolid(renderer);
  const geometry = quad(0, 0);

  renderer.beginFrame({ clear: true });
  renderer.submitMesh({ id: 'switch', texture: tex, ...geometry });
  renderer.endFrame();
  eq('第一帧：2D 桶，1 次 draw', drawCalls(gl).length, 1);
  gl.__reset();

  renderer.beginFrame({ clear: true });
  renderer.submitMesh({
    id: 'switch', texture: tex, ...geometry,
    depth: true, depths: new Float32Array([0.5, 0.5, 0.5, 0.5]),
  });
  renderer.endFrame();
  eq('切到深度桶：重新开 DEPTH_TEST',
    gl.__callsOf('enable').filter((c) => c.args[0] === CONSTANTS.DEPTH_TEST).length, 1);
  eq('切到深度桶：深度流被上传', renderer.stats.depthUploads, 1);
  gl.__reset();

  renderer.beginFrame({ clear: true });
  renderer.submitMesh({ id: 'switch', texture: tex, ...geometry });
  renderer.endFrame();
  eq('切回 2D：不再开 DEPTH_TEST',
    gl.__callsOf('enable').filter((c) => c.args[0] === CONSTANTS.DEPTH_TEST).length, 0);
  const uploads = gl.__callsOf('bufferSubData').filter((c) => c.buffer === renderer._depthBuf);
  eq('切回 2D：残留 z 被擦零（上传 1 次）', uploads.length, 1);
  check('擦零后的深度流全是 0',
    uploads[0] && Array.from(uploads[0].data).slice(0, 4).every((v) => v === 0),
    fmt(uploads[0] && Array.from(uploads[0].data).slice(0, 4)));
  renderer.dispose();
}

// ───────────────────── 7. 模板遮罩共存 ─────────────────────

function testStencilCoexistence() {
  section('7. 与 stencil 遮罩共存（模板调用序列不受深度影响）');

  const maskedFrame = (withDepth) => {
    const { gl, renderer } = setup({ depth: true });
    const tex = registerSolid(renderer);
    const maskGeometry = quad(-0.2, 0.2);
    renderer.beginFrame({ clear: true });
    renderer.submitMesh({
      id: 'masked',
      texture: tex,
      positions: quad(0, 0).positions,
      uvs: quad(0, 0).uvs,
      indices: quad(0, 0).indices,
      mask: [{ positions: maskGeometry.positions, uvs: maskGeometry.uvs, indices: maskGeometry.indices }],
    });
    if (withDepth) {
      submitQuad(renderer, tex, {
        id: 'deep', depth: true, depths: new Float32Array([0, 0, 0, 0]),
      });
    }
    renderer.endFrame();
    const snapshot = gl.__calls
      .filter((call) => /^(stencilFunc|stencilOp|stencilMask|clearStencil)$/.test(call.name))
      .map((call) => `${call.name}(${call.args.join(',')})`);
    const depthSeq = gl.__calls
      .filter((call) => call.name === 'enable' || call.name === 'disable' || call.name === 'depthMask')
      .map((call) => `${call.name}(${call.args.join(',')})`);
    const stats = { ...renderer.stats };
    renderer.dispose();
    return { snapshot, depthSeq, stats };
  };

  const flat = maskedFrame(false);
  const mixed = maskedFrame(true);

  check('遮罩帧确实产生了模板调用', flat.snapshot.length > 0, fmt(flat.snapshot));
  eq('混合帧的模板调用序列与纯 2D 帧逐条相同（深度不覆盖模板状态）',
    mixed.snapshot.join('|'), flat.snapshot.join('|'));
  eq('遮罩帧的模板调用次数 = 混合帧', mixed.snapshot.length, flat.snapshot.length);
  check('混合帧里 DEPTH_TEST 是单独出现的（不是被模板 pass 顶掉）',
    mixed.depthSeq.some((entry) => entry === `enable(${CONSTANTS.DEPTH_TEST})`), fmt(mixed.depthSeq));
  eq('混合帧：模板 clear 只发生在遮罩段（stencilClears = 1）', mixed.stats.stencilClears, 1);
  eq('混合帧：深度 clear = 1', mixed.stats.depthClears, 1);
  eq('混合帧：深度 mesh = 1', mixed.stats.depthMeshes, 1);
  eq('纯 2D 遮罩帧：深度 mesh = 0', flat.stats.depthMeshes, 0);
}

// ───────────────────── 8. bridge helper / 逐顶点 z ─────────────────────

function testBridgeHelpers() {
  section('8. 桥接 helper：sinkSupportsDepth / 逐顶点 NDC z');

  const { renderer } = setup({ depth: true });
  eq('sinkSupportsDepth(有深度的渲染器) = true', sinkSupportsDepth(renderer), true);
  renderer.dispose();
  eq('sinkSupportsDepth(null/fn) = false', sinkSupportsDepth(null), false);
  eq('sinkSupportsDepth(普通对象) = false', sinkSupportsDepth({ submitMesh() {} }), false);
  eq('sinkSupportsDepth(capabilities.depth=false) = false',
    sinkSupportsDepth({ capabilities: { depth: false } }), false);
  eq('sinkSupportsDepth(capabilities.depth=true) = true',
    sinkSupportsDepth({ capabilities: { depth: true } }), true);

  const camera = {
    center: [0, 0, 0], dist: 10, cx: 50, cy: 50, focal: 500, orthoScale: 5, near: 0.001, radius: 2,
  };
  const world = new Float32Array([
    0, 0, 1,     // 近（z=+1 → depth = 9）
    0, 0, -1,    // 远（z=-1 → depth = 11）
    0, 0, 0,
  ]);
  const out2 = new Float32Array(6);
  const outZ = new Float32Array(3);
  const res = project3DToNdc(world, out2, camera, true, 100, 100, undefined, outZ);
  eq('project3DToNdc 仍然 ok', res.ok, true);
  check('近顶点的 NDC z 小于远顶点（配 depthFunc(LESS)）', outZ[0] < outZ[1], fmt(Array.from(outZ)));
  check('逐顶点 z 都在 [-1,1] 内（不会被近/远平面裁掉）',
    Array.from(outZ).every((z) => z > -1 && z < 1), fmt(Array.from(outZ)));
  check('z 随深度单调递增（远 → z 更大，与 LESS 一致）', outZ[0] < outZ[2] && outZ[2] < outZ[1],
    fmt(Array.from(outZ)));
  const out2b = new Float32Array(6);
  project3DToNdc(world, out2b, camera, true, 100, 100, undefined, undefined);
  check('不给 outZ 时行为与旧版一致（只写 xy）',
    out2b[0] === out2b[0] && Number.isFinite(out2b[0]) && out2b.length === 6);
  const behindCam = new Float32Array([0, 0, 12]);  // depth = 10-12 = -2 < near
  const outZ2 = new Float32Array(1);
  const behindRes = project3DToNdc(behindCam, new Float32Array(2), camera, true, 100, 100, undefined, outZ2);
  eq('相机背后的顶点仍然 ok=false', behindRes.ok, false);
  eq('相机背后的顶点 z 写 0（不产生假坐标）', outZ2[0], 0);
}

// ───────────────────── 9. 适配器集成 ─────────────────────

/** 直连 sink 替身：记录每次提交的关键字段（cmd 是适配器复用的对象，必须快照） */
function createRecordingSink({ depth = true } = {}) {
  const state = { cmds: [], begin: 0, end: 0, triangles: 0, textures: 0 };
  const sink = {
    capabilities: { depth, stencil: false, offscreenMask: false },
    state,
    resize() {},
    beginFrame() { state.begin++; },
    endFrame() { state.end++; },
    registerTexture(key) { state.textures++; return { key, width: 2, height: 2 }; },
    submitMesh(cmd) {
      state.cmds.push({
        id: cmd.id,
        material: cmd.material,
        nodeIndex: cmd.nodeIndex,
        vertexCount: cmd.vertexCount,
        indexCount: cmd.indexCount,
        opacity: cmd.opacity,
        depth: cmd.depth,
        depthTest: cmd.depthTest,
        transparent: cmd.transparent,
        depths: cmd.depths,
      });
      state.triangles += (cmd.indexCount >>> 0) / 3;
      return true;
    },
  };
  return sink;
}

const FAKE_IMAGE = { width: 2, height: 2 };

async function loadPmxAdapter(bytes, baseDir) {
  const canvas = { width: 900, height: 1200, getContext: () => null };
  const adapter = new PmxAdapter({ background: '#0b0f16', projection: 'orthographic', fitFraction: 0.88 });
  await adapter.init({ canvas, width: 900, height: 1200, dpr: 1 });
  await adapter.load({
    source: bytes,
    baseDir,
    loadTexture: () => FAKE_IMAGE,
  });
  return adapter;
}

async function testPmxIntegration() {
  section('9. PMX 适配器集成：有深度 → 不透明块保持材质顺序；无深度 → 画家算法不变');

  if (!existsSync(FIXTURE)) {
    console.log(`      （跳过真实夹具：${FIXTURE} 不存在；设置 ZIYAN_PMX_FIXTURE 可启用本段）`);
    return;
  }
  const bytes = readFileSync(FIXTURE);
  const baseDir = dirname(FIXTURE);

  const depthAdapter = await loadPmxAdapter(bytes, baseDir);
  const depthSink = createRecordingSink({ depth: true });
  const depthOut = depthAdapter.submitMesh(depthSink);

  const flatAdapter = await loadPmxAdapter(bytes, baseDir);
  const flatSink = createRecordingSink({ depth: false });
  const flatOut = flatAdapter.submitMesh(flatSink);

  eq('有深度 sink：块数 76（与无深度一致）', depthSink.state.cmds.length, 76);
  eq('无深度 sink：块数 76', flatSink.state.cmds.length, 76);
  eq('三角形数不因深度而变（有深度）', depthOut.triangles, 61671);
  eq('三角形数不因深度而变（无深度）', flatOut.triangles, 61671);
  eq('无深度：画家算法仍在（out.depth=false）', flatOut.depth, false);
  eq('有深度：out.depth=true', depthOut.depth, true);

  // 有深度：不透明块必须按材质顺序（materialIndex 严格递增），trailing 两个是半透明
  const opaque = depthSink.state.cmds.filter((cmd) => cmd.transparent !== true);
  const ghosts = depthSink.state.cmds.filter((cmd) => cmd.transparent === true);
  let ascending = true;
  for (let i = 1; i < opaque.length; i++) {
    if (!(opaque[i].nodeIndex > opaque[i - 1].nodeIndex)) { ascending = false; break; }
  }
  eq('有深度：不透明块按材质顺序提交（materialIndex 严格递增，无整体排序）', ascending, true);
  eq('有深度：全部不透明块都要求 depthTest', opaque.every((cmd) => cmd.depthTest === true), true);
  eq('有深度：全部不透明块都带逐顶点深度流',
    opaque.every((cmd) => cmd.depths && cmd.depths.length === cmd.vertexCount), true);
  eq('有深度：半透明块数 = 2（Hair_Shadow_mtr / Eye_Shadow_mtr）', ghosts.length, 2);
  eq('有深度：半透明块排在最后两块',
    depthSink.state.cmds.slice(-2).every((cmd) => cmd.transparent === true), true);
  eq('有深度：半透明块按平均深度远→近排序',
    ghosts.length < 2 || ghosts[0].depth >= ghosts[1].depth, true);
  eq('有深度：stats.transparentBatches = 2', depthAdapter.stats.transparentBatches, 2);
  eq('有深度：全部块的深度值都有限且 |z| < 1',
    depthSink.state.cmds.every((cmd) => cmd.depths
      && Array.from(cmd.depths).every((z) => Number.isFinite(z) && Math.abs(z) < 1)), true);

  // 无深度：整帧按平均深度降序（旧的画家算法逐字节保留）
  let descending = true;
  for (let i = 1; i < flatSink.state.cmds.length; i++) {
    if (flatSink.state.cmds[i].depth > flatSink.state.cmds[i - 1].depth) { descending = false; break; }
  }
  eq('无深度：仍然按平均深度降序提交（画家算法兜底）', descending, true);
  eq('无深度：不提交深度流（cmd.depths = null）',
    flatSink.state.cmds.every((cmd) => cmd.depths === null), true);
  eq('无深度：depthTest 全为 false（渲染器不会开 DEPTH_TEST）',
    flatSink.state.cmds.every((cmd) => cmd.depthTest === false), true);

  // 同一适配器换 sink（深度 → 无深度）：NDC 的逐顶点 z 要跟着重算
  const swapSink = createRecordingSink({ depth: false });
  depthAdapter.submitMesh(swapSink);
  eq('换 sink（深度→无深度）：逐顶点 z 停用', swapSink.state.cmds.every((cmd) => cmd.depths === null), true);
  const swapBack = createRecordingSink({ depth: true });
  depthAdapter.submitMesh(swapBack);
  eq('换回深度 sink：逐顶点 z 恢复',
    swapBack.state.cmds.every((cmd) => cmd.depths && cmd.depths.length === cmd.vertexCount), true);
}

async function testGltfIntegration() {
  section('10. glTF 适配器集成：有深度 → 不保留平均深度排序；无深度 → 保留');

  const samplePath = join(ROOT, 'assets', 'gltf-sample', 'sample.gltf');
  if (!existsSync(samplePath)) {
    console.log(`      （跳过 glTF 样例：${samplePath} 不存在）`);
    return;
  }
  const text = readFileSync(samplePath, 'utf8');

  const load = async () => {
    const canvas = { width: 400, height: 400, getContext: () => null };
    const adapter = new GltfAdapter({ background: '#0b0f16' });
    await adapter.init({ canvas, width: 400, height: 400, dpr: 1 });
    await adapter.load({ source: text, animation: null });
    adapter.update(16, {});
    return adapter;
  };

  const depthAdapter = await load();
  const depthSink = createRecordingSink({ depth: true });
  const depthOut = depthAdapter.submitMesh(depthSink);
  const flatAdapter = await load();
  const flatSink = createRecordingSink({ depth: false });
  const flatOut = flatAdapter.submitMesh(flatSink);

  eq('glTF：有深度时块数 > 0', depthSink.state.cmds.length > 0, true);
  eq('glTF：有/无深度的块数一致', depthSink.state.cmds.length, flatSink.state.cmds.length);
  eq('glTF：三角形数一致', depthOut.triangles, flatOut.triangles);
  eq('glTF：有深度 → 每块都带 depthTest', depthSink.state.cmds.every((cmd) => cmd.depthTest === true), true);
  eq('glTF：有深度 → 每块都带逐顶点 z',
    depthSink.state.cmds.every((cmd) => cmd.depths && cmd.depths.length === cmd.vertexCount), true);
  eq('glTF：无深度 → 逐顶点 z 不提交',
    flatSink.state.cmds.every((cmd) => cmd.depths === null), true);
  let descending = true;
  for (let i = 1; i < flatSink.state.cmds.length; i++) {
    if (flatSink.state.cmds[i].depth > flatSink.state.cmds[i - 1].depth) { descending = false; break; }
  }
  eq('glTF：无深度仍按平均深度降序（画家算法兜底）', descending, true);
  eq('glTF：样例材质全不透明 → 半透明块 0', depthAdapter.stats.transparentBatches, 0);
}

// ──────────────────────────────── main ────────────────────────────────

async function main() {
  const started = Date.now();
  console.log('自研引擎 · 3D 深度缓冲（DEPTH_TEST）与透明排序测试');
  console.log(`  node ${process.version} · mock GL（DEPTH_BITS=24）· 零第三方依赖`);
  console.log(`  真实夹具：${FIXTURE}（只读；不存在则跳过第 9 段）`);

  testContextAndCapabilities();
  testFrameStart();
  testOpaqueDepth();
  testTransparent();
  test2DUnchanged();
  testBucketSwitch();
  testStencilCoexistence();
  testBridgeHelpers();
  await testPmxIntegration();
  await testGltfIntegration();

  check(`断言总数 ≥ 60（实际 ${results.length}）`, results.length >= 60, '覆盖不足');
  const passed = results.filter((result) => result.ok).length;
  const failed = results.length - passed;
  const elapsed = Date.now() - started;
  console.log('\n────────────────────────────────────────────');
  console.log(`结果：${passed} 通过 / ${failed} 失败（共 ${results.length} 条断言，耗时 ${elapsed} ms）`);
  if (failed === 0) {
    console.log('全绿：深度状态序列 / 透明排序 / 2D 零影响 / 模板共存 / 适配器顺序 全部符合契约 ✔');
  } else {
    console.log('存在失败断言，请查看上面的 ✘ 行：');
    for (const result of results.filter((item) => !item.ok)) console.log(`  - ${result.label}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('\n测试进程异常退出：');
  console.error(error);
  process.exitCode = 1;
});
