#!/usr/bin/env node
/**
 * 自研引擎 · WebGL2 渲染核心无头测试（零第三方依赖）
 *
 * 跑法：
 *   cd engine
 *   node test/webgl.mjs              # mock WebGL context，不依赖 GPU
 *   node test/webgl.mjs --browser    # 追加 headless Chrome 真实 GL 渲染 + 截图
 *
 * 覆盖：
 *   1) geometry       —— 校验 / 三角化 / NDC / 包围盒剔除
 *   2) 降级矩阵       —— 无 WebGL / getContext 抛错 / shader 失败 → createRenderer 返回 null 不抛错
 *   3) 初始化状态     —— 上下文属性、mediump、预乘 alpha、单 VAO、单 program、无脏调用
 *   4) 纹理           —— 只 texImage2D 一次、参数、重复注册复用、错误输入不抛错
 *   5) 批处理         —— 同纹理合并、混合模式分组、剔除、134 drawable/3366 三角形模拟
 *   6) 上传节奏       —— 静态流只传一次；动态位置每帧恰好一次 bufferSubData
 *   7) 无每帧分配     —— 60 帧后 allocations / 容量 / drawList 不增长
 *   8) 生命周期       —— context lost / 隐藏 / resize / dispose
 *   9) 真实 GL（--browser）—— headless Chrome + CDP 截图 assets/webgl-proof.png，并解码 PNG 验像素
 *
 * 任何断言失败 → exit code 1。
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync, writeFileSync, existsSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { spawn } from 'node:child_process';

import {
  NDC_VIEW,
  bounds2D,
  cullMesh,
  intersectsViewport,
  isFloat32Array,
  isIndexArray,
  makeQuad,
  makeTriangle,
  transformPoints,
  transformToNDC,
  triangulate,
  triangulateFan,
  triangulatePolygon,
  triangulateStrip,
  triangleArea,
  triangleCountOf,
  validateMeshInput,
  vertexCountOf,
} from '../src/render/geometry.js';
import {
  BLEND,
  CONTEXT_ATTRIBUTES,
  createRenderer,
  resolveBlendId,
} from '../src/render/webgl.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const WANT_BROWSER = process.argv.includes('--browser');
const BROWSER_ONLY = process.argv.includes('--browser-only');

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

function section(title) {
  console.log(`\n${title}`);
}

// ────────────────────────────── mock WebGL ──────────────────────────────

/** 共享的 GL 常量表：每个大写名字第一次访问时分配一个唯一数字 */
const CONSTANTS = (() => {
  const values = new Map();
  let next = 0x1000;
  return new Proxy({}, {
    get(target, prop) {
      if (typeof prop !== 'string') return undefined;
      if (!values.has(prop)) values.set(prop, next++);
      return values.get(prop);
    },
  });
})();

/**
 * 记录型 WebGL context：
 *  - 所有方法调用都进 calls（含参数，便于断言上传节奏/内容）；
 *  - 常量用 Proxy 惰性生成，不需要手抄几百个 GLenum；
 *  - getError/finish/readPixels 只记录、永不"真的"影响流程，测试会断言它们调用次数为 0。
 */
function createMockGL(kind = 'webgl2', options = {}) {
  const calls = [];
  const bound = Object.create(null);
  const state = { lost: options.lost === true };
  let nextId = 1;

  const base = {
    __mock: true,
    __kind: kind,
    __calls: calls,
    __state: state,
    __setLost(value) { state.lost = value === true; },
    __reset() { calls.length = 0; },
    __count(name) {
      let count = 0;
      for (let i = 0; i < calls.length; i++) if (calls[i].name === name) count++;
      return count;
    },
    __callsOf(name) {
      return calls.filter((call) => call.name === name);
    },
    __last(name) {
      for (let i = calls.length - 1; i >= 0; i--) if (calls[i].name === name) return calls[i];
      return null;
    },
  };

  const record = (name, args) => {
    calls.push({ name, args });
  };
  const method = (name, impl) => {
    base[name] = (...args) => {
      record(name, args);
      return impl ? impl(...args) : undefined;
    };
  };

  method('createBuffer', () => ({ __kind: 'buffer', id: nextId++ }));
  method('createTexture', () => ({ __kind: 'texture', id: nextId++ }));
  method('createShader', (type) => ({ __kind: 'shader', id: nextId++, type }));
  method('createProgram', () => ({ __kind: 'program', id: nextId++ }));
  if (kind === 'webgl2') method('createVertexArray', () => ({ __kind: 'vao', id: nextId++ }));

  method('bindBuffer', (target, buffer) => { bound[target] = buffer || null; });
  base.bufferData = (...args) => {
    const [target, data, usage] = args;
    calls.push({
      name: 'bufferData',
      args,
      target,
      data,
      usage,
      byteLength: typeof data === 'number' ? data : (data && data.byteLength) || 0,
      buffer: bound[target] || null,
    });
  };
  base.bufferSubData = (...args) => {
    const [target, offset, data, srcOffset, length] = args;
    calls.push({
      name: 'bufferSubData',
      args,
      target,
      offset,
      data,
      srcOffset,
      length,
      buffer: bound[target] || null,
    });
  };
  method('bindVertexArray', () => {});
  method('deleteVertexArray', () => {});

  method('createShader', (type) => ({ __kind: 'shader', id: nextId++, type }));
  method('shaderSource', (shader, source) => { shader.source = source; });
  method('compileShader', () => {});
  method('getShaderParameter', (shader, pname) => {
    if (pname === CONSTANTS.COMPILE_STATUS) return options.shaderCompile !== false;
    return true;
  });
  method('getShaderInfoLog', () => options.shaderInfoLog || '');
  method('deleteShader', () => {});
  method('attachShader', () => {});
  method('detachShader', () => {});
  method('linkProgram', () => {});
  method('getProgramParameter', (program, pname) => {
    if (pname === CONSTANTS.LINK_STATUS) return options.linkOk !== false;
    return 1;
  });
  method('getProgramInfoLog', () => options.programInfoLog || '');
  method('deleteProgram', () => {});
  method('useProgram', () => {});
  method('uniform1i', () => {});
  method('getAttribLocation', (program, name) => {
    const locations = Object.assign({ a_position: 0, a_uv: 1, a_alpha: 2 }, options.attribLocations || {});
    return Object.prototype.hasOwnProperty.call(locations, name) ? locations[name] : -1;
  });
  method('getUniformLocation', () => ({ __kind: 'uniform' }));
  method('enableVertexAttribArray', () => {});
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
  // 3D 描边/深度专项用：默认 mock 刻意缺少这两个入口（老断言依赖“受限上下文”降级）。
  if (options.depthApi === true) {
    method('depthFunc', () => {});
    method('clearDepth', () => {});
  }
  if (options.cullApi === true) method('cullFace', () => {});
  method('scissor', () => {});
  method('getParameter', () => 1);
  method('getExtension', (name) => {
    const extensions = options.extensions || null;
    return extensions ? extensions[name] || null : null;
  });
  method('isContextLost', () => state.lost);
  method('getError', () => 0);
  method('finish', () => {});
  method('readPixels', () => {});

  method('deleteBuffer', () => {});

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

function createMockCanvas(contexts, width = 300, height = 150) {
  const calls = [];
  const canvas = {
    width,
    height,
    __contextCalls: calls,
    getContext(type, attrs) {
      calls.push({ type, attrs });
      const value = contexts[type];
      if (value === 'throw') throw new Error('mock getContext 故意抛错');
      return value || null;
    },
  };
  return canvas;
}

function setup(options = {}) {
  const kind = options.kind || 'webgl2';
  const gl = createMockGL(kind, options.gl || {});
  const contexts = {
    webgl2: kind === 'webgl2' ? gl : null,
    webgl: kind === 'webgl1' ? gl : null,
  };
  const canvas = createMockCanvas(contexts, options.width || 300, options.height || 150);
  const renderer = createRenderer({
    canvas,
    prefer: options.prefer,
    maxVertices: options.maxVertices,
    hidden: options.hidden,
  });
  return { gl, canvas, renderer };
}

// ────────────────────────────── mesh / 纹理辅助 ──────────────────────────────

function registerSolidTexture(renderer, key = 't0', width = 2, height = 2, filter) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 255; data[i + 1] = 255; data[i + 2] = 255; data[i + 3] = 255;
  }
  return renderer.registerTexture(key, { width, height, data }, filter ? { filter } : undefined);
}

function triMesh(overrides = {}) {
  const positions = overrides.positions || new Float32Array([-0.4, -0.3, 0.4, -0.3, 0, 0.4]);
  const uvs = overrides.uvs || new Float32Array([0, 0, 1, 0, 0.5, 1]);
  const indices = overrides.indices || new Uint16Array([0, 1, 2]);
  return {
    id: overrides.id,
    texture: overrides.texture,
    positions,
    uvs,
    indices,
    opacity: overrides.opacity,
    blend: overrides.blend,
    visible: overrides.visible,
  };
}

function quadMesh(overrides = {}) {
  const quad = makeQuad(overrides.x === undefined ? -0.2 : overrides.x, overrides.y === undefined ? -0.2 : overrides.y, 0.4, 0.4);
  return {
    id: overrides.id,
    texture: overrides.texture,
    positions: quad.positions,
    uvs: quad.uvs,
    indices: quad.indices,
    opacity: overrides.opacity,
    blend: overrides.blend,
    visible: overrides.visible,
  };
}

function frame(renderer, meshes = [], options = {}) {
  renderer.beginFrame({ clear: false, ...options });
  for (let i = 0; i < meshes.length; i++) renderer.submitMesh(meshes[i]);
  return renderer.endFrame();
}

function callsSince(gl, mark) {
  return gl.__calls.slice(mark);
}

function callsNamed(gl, mark, name) {
  return callsSince(gl, mark).filter((call) => call.name === name);
}

function uploadsSince(gl, mark) {
  return callsNamed(gl, mark, 'bufferSubData');
}

// ────────────────────────────── 1) geometry ──────────────────────────────

function testGeometry() {
  section('1) geometry.js —— 校验 / 三角化 / NDC / 剔除');

  const positions = new Float32Array([0, 0, 1, 0, 0, 1]);
  const uvs = new Float32Array([0, 0, 1, 0, 0, 1]);
  const indices = new Uint16Array([0, 1, 2]);
  const valid = validateMeshInput({ positions, uvs, indices });
  check('合法 mesh 通过校验', valid.ok === true, valid.reason);
  eq('合法 mesh 顶点数 = 3', valid.vertexCount, 3);
  eq('合法 mesh 索引数 = 3', valid.indexCount, 3);
  eq('合法 mesh 三角形数 = 1', valid.triangles, 1);
  eq('校验失败索引初始值 -1', valid.badIndex, -1);

  check('null 输入被拒绝', validateMeshInput(null).ok === false);
  eq('null 输入原因', validateMeshInput(null).reason, 'mesh-not-object');
  eq('缺少 positions 原因', validateMeshInput({}).reason, 'positions-not-float32');
  eq('Float64Array 位置被拒绝', validateMeshInput({ positions: new Float64Array(6) }).reason, 'positions-not-float32');
  eq('奇数长度位置被拒绝', validateMeshInput({ positions: new Float32Array(7) }).reason, 'positions-length-invalid');
  eq('过短位置被拒绝', validateMeshInput({ positions: new Float32Array(4) }).reason, 'positions-length-invalid');
  const badPositions = new Float32Array([0, 0, NaN, 1, 2, 3]);
  const badPosResult = validateMeshInput({ positions: badPositions });
  eq('NaN 位置被拒绝', badPosResult.reason, 'positions-not-finite');
  eq('NaN 位置记录坏下标', badPosResult.badIndex, 2);
  eq('UV 类型错误被拒绝', validateMeshInput({ positions, uvs: [0, 0] }).reason, 'uvs-not-float32');
  eq('UV 长度不匹配被拒绝', validateMeshInput({ positions, uvs: new Float32Array(4) }).reason, 'uvs-length-mismatch');
  eq('UV 含 NaN 被拒绝', validateMeshInput({ positions, uvs: new Float32Array([0, 0, 1, NaN, 0, 1]) }).reason, 'uvs-not-finite');
  eq('索引类型错误被拒绝', validateMeshInput({ positions, indices: [0, 1, 2] }).reason, 'indices-not-typed-array');
  eq('索引长度非 3 倍数被拒绝', validateMeshInput({ positions, indices: new Uint16Array([0, 1, 2, 0]) }).reason, 'indices-length-invalid');
  const outOfRange = validateMeshInput({ positions, indices: new Uint16Array([0, 1, 3]) });
  eq('索引越界被拒绝', outOfRange.reason, 'index-out-of-range');
  eq('索引越界记录坏下标', outOfRange.badIndex, 2);
  check('isFloat32Array 只认 Float32Array', isFloat32Array(new Float32Array(2)) && !isFloat32Array(new Float64Array(2)));
  check('isIndexArray 认 Uint16/Uint32/Uint8', isIndexArray(new Uint16Array(1)) && isIndexArray(new Uint32Array(1)) && isIndexArray(new Uint8Array(1)));
  eq('vertexCountOf', vertexCountOf(positions), 3);
  eq('triangleCountOf 数字输入', triangleCountOf(9), 3);
  eq('triangleCountOf 索引输入', triangleCountOf(indices), 1);

  const fan = triangulateFan(4);
  eq('扇形三角化 4 顶点 → 2 三角形', fan.triangles, 2);
  eq('扇形三角化索引数', fan.indices.length, 6);
  eq('扇形三角化首三角形', fan.indices[0] + ',' + fan.indices[1] + ',' + fan.indices[2], '0,1,2');
  eq('扇形三角化尾三角形', fan.indices[3] + ',' + fan.indices[4] + ',' + fan.indices[5], '0,2,3');
  const strip = triangulateStrip(4);
  eq('三角带 4 顶点 → 2 三角形', strip.triangles, 2);
  eq('三角带奇数三角形换绕序', strip.indices[3] + ',' + strip.indices[4] + ',' + strip.indices[5], '2,1,3');

  const square = [-1, -1, 1, -1, 1, 1, -1, 1];
  const squareIndices = triangulatePolygon(square);
  eq('正方形耳切 → 6 个索引', squareIndices.length, 6);
  near('正方形三角面积 = 4', triangleArea(new Float32Array(square), squareIndices), 4, 1e-6);
  const lShape = [0, 0, 3, 0, 3, 1, 1, 1, 1, 3, 0, 3];
  const lIndices = triangulatePolygon(lShape);
  eq('L 形多边形耳切 → 4 三角形', lIndices.length / 3, 4);
  near('L 形三角面积 = 5', triangleArea(new Float32Array(lShape), lIndices), 5, 1e-6);
  const duplicated = [0, 0, 1, 0, 1, 1, 1, 1, 0, 1];
  eq('重复相邻点被去重后正常三角化', triangulatePolygon(duplicated).length, 6);
  eq('零面积多边形返回空索引', triangulatePolygon([0, 0, 1, 1, 2, 2]).length, 0);
  check('2 个点多边形返回空', triangulatePolygon([0, 0, 1, 1]).length === 0 && triangulatePolygon(null).length === 0);
  const passThrough = triangulate(positions, indices);
  eq('已有索引的三角化原样返回', passThrough.indices.length, 3);
  eq('无索引时默认扇形三角化', triangulate(new Float32Array(8)).indices.length, 6);
  eq('非法位置的三角化返回空', triangulate(new Float32Array(2)).indices.length, 0);

  const pixel = new Float32Array([0, 0, 100, 50, 50, 25, -50, 75]);
  const ndc = transformToNDC(pixel, 100, 50);
  near('像素 (0,0) → NDC (-1,1)', ndc[0], -1, 1e-6);
  near('像素 (0,0) y → NDC 1', ndc[1], 1, 1e-6);
  near('像素 (100,50) → NDC (1,-1)', ndc[2], 1, 1e-6);
  near('像素底边 y → NDC -1', ndc[3], -1, 1e-6);
  near('像素中心 → NDC 0', ndc[4], 0, 1e-6);
  near('像素中心 y → NDC 0', ndc[5], 0, 1e-6);
  eq('非法宽高返回 null', transformToNDC(pixel, 0, 50), null);
  eq('输出数组长度不符返回 null', transformToNDC(pixel, 100, 50, new Float32Array(2)), null);

  const affine = transformPoints(new Float32Array([1, 2, 0, 0]), [2, 0, 0, 2, 10, 20]);
  near('6 元组仿射 x', affine[0], 12, 1e-6);
  near('6 元组仿射 y', affine[1], 24, 1e-6);
  const mat3 = transformPoints(new Float32Array([3, 4]), [1, 0, 0, 0, 1, 0, 0, 0, 1]);
  near('9 元组 mat3 x', mat3[0], 3, 1e-6);
  near('9 元组 mat3 y', mat3[1], 4, 1e-6);
  eq('非法矩阵返回 null', transformPoints(new Float32Array(2), [1, 2, 3]), null);

  const bounds = bounds2D(new Float32Array([-1, -0.5, 0.5, 1, 0, 0]));
  check('包围盒有效', bounds.valid === true);
  eq('包围盒 minX', bounds.minX, -1);
  eq('包围盒 maxY', bounds.maxY, 1);
  eq('NaN 输入包围盒无效', bounds2D(new Float32Array([0, 0, NaN, 1])).valid, false);
  check('视口内相交', intersectsViewport(bounds, NDC_VIEW) === true);
  check('完全在视口右侧被剔除', !intersectsViewport({ minX: 1.1, minY: -1, maxX: 2, maxY: 1, valid: true }, NDC_VIEW));
  check('贴边仍算可见', intersectsViewport({ minX: 1, minY: -1, maxX: 2, maxY: 1, valid: true }, NDC_VIEW) === true);
  check('cullMesh 视口内返回 true', cullMesh(new Float32Array([-0.2, -0.2, 0.2, -0.2, 0, 0.2])) === true);
  check('cullMesh 视口外返回 false', cullMesh(new Float32Array([5, 5, 6, 5, 5.5, 6])) === false);

  const quad = makeQuad(10, 20, 30, 40);
  eq('makeQuad 顶点数', quad.vertexCount, 4);
  eq('makeQuad 索引数', quad.indices.length, 6);
  eq('makeQuad UV 右下角', quad.uvs[4] + ',' + quad.uvs[5], '1,1');
  const triangle = makeTriangle(0, 0, 1, 0, 0, 1, 0.25, 0.5);
  near('makeTriangle 固定 uv', triangle.uvs[2], 0.25, 1e-6);
  near('单三角形面积', triangleArea(triangle.positions, triangle.indices), 0.5, 1e-6);
}

// ────────────────────────────── 2) 降级矩阵 ──────────────────────────────

function testDegradation() {
  section('2) 降级矩阵 —— 没有 WebGL 时必须返回 null 且不抛错');

  eq('createRenderer() 无参数返回 null', createRenderer(), null);
  eq('canvas 没有 getContext 返回 null', createRenderer({ canvas: {} }), null);

  let threw = false;
  let renderer = null;
  try {
    renderer = createRenderer({ canvas: createMockCanvas({ webgl2: null, webgl: null }) });
  } catch {
    threw = true;
  }
  check('getContext 都返回 null 时不抛错', threw === false);
  eq('getContext 都返回 null 时渲染器为 null', renderer, null);

  const throwingCanvas = {
    width: 300,
    height: 150,
    getContext() { throw new Error('boom'); },
  };
  threw = false;
  try {
    renderer = createRenderer({ canvas: throwingCanvas });
  } catch {
    threw = true;
  }
  check('getContext 抛错时不向上抛', threw === false);
  eq('getContext 抛错时返回 null', renderer, null);

  const webgl1 = setup({ kind: 'webgl1' });
  check('只有 webgl1 时降级成功', !!webgl1.renderer);
  eq('只有 webgl1 时 kind = webgl1', webgl1.renderer && webgl1.renderer.kind, 'webgl1');
  eq('webgl1 降级先尝试 webgl2', webgl1.canvas.__contextCalls[0].type, 'webgl2');
  eq('webgl1 降级第二次尝试 webgl', webgl1.canvas.__contextCalls[1].type, 'webgl');

  // webgl1 回退路径也要能真的画（GLSL1 / 无 VAO / 整数组重载）
  const webgl1Texture = registerSolidTexture(webgl1.renderer, 'webgl1-tex');
  const webgl1Mark = webgl1.gl.__calls.length;
  frame(webgl1.renderer, [triMesh({ id: 'webgl1-mesh', texture: webgl1Texture })]);
  eq('webgl1 回退仍能绘制', callsNamed(webgl1.gl, webgl1Mark, 'drawElements').length, 1);
  check('webgl1 没有 VAO 仍在工作', webgl1.gl.__count('createVertexArray') === 0);
  const webgl1Uploads = callsNamed(webgl1.gl, webgl1Mark, 'bufferSubData');
  check('webgl1 位置上传走整数组重载（无 srcOffset）',
    webgl1Uploads.some((call) => call.data === webgl1.renderer._posData && call.args.length === 3));
  const webgl1Sources = webgl1.gl.__callsOf('shaderSource').map((call) => call.args[1]);
  const webgl1Fragment = webgl1Sources.find((source) => source.includes('texture2D')) || '';
  check('webgl1 使用 GLSL1（texture2D，无 #version）',
    webgl1Fragment.includes('texture2D') && !webgl1Fragment.includes('#version'));
  webgl1.renderer.dispose();
  eq('webgl1 dispose 不删除 VAO', webgl1.gl.__count('deleteVertexArray'), 0);

  const prefer1 = setup({ kind: 'webgl1', prefer: 'webgl1' });
  eq('prefer=webgl1 时只请求 webgl', prefer1.canvas.__contextCalls.length, 1);
  eq('prefer=webgl1 的上下文类型', prefer1.canvas.__contextCalls[0].type, 'webgl');

  const shaderFail = setup({ gl: { shaderCompile: false } });
  eq('shader 编译失败 → null', shaderFail.renderer, null);
  const linkFail = setup({ gl: { linkOk: false } });
  eq('program link 失败 → null', linkFail.renderer, null);
  const attribFail = setup({ gl: { attribLocations: { a_uv: -1 } } });
  eq('属性缺失 → null', attribFail.renderer, null);

  const normal = setup();
  const attrs = normal.canvas.__contextCalls[0].attrs;
  check('上下文属性 premultipliedAlpha = true', attrs && attrs.premultipliedAlpha === true, fmt(attrs && attrs.premultipliedAlpha));
  check('上下文属性 antialias = false', attrs && attrs.antialias === false, fmt(attrs && attrs.antialias));
  check('上下文属性 preserveDrawingBuffer = false', attrs && attrs.preserveDrawingBuffer === false, fmt(attrs && attrs.preserveDrawingBuffer));
  check('上下文属性 alpha = true', attrs && attrs.alpha === true, fmt(attrs && attrs.alpha));
  check('上下文属性 depth = false', attrs && attrs.depth === false, fmt(attrs && attrs.depth));
  eq('默认请求 webgl2', normal.canvas.__contextCalls[0].type, 'webgl2');
  eq('默认 kind = webgl2', normal.renderer && normal.renderer.kind, 'webgl2');
  eq('CONTEXT_ATTRIBUTES 与实现一致', CONTEXT_ATTRIBUTES.premultipliedAlpha, true);

  const info = normal.renderer.getInfo();
  eq('getInfo backend', info.backend, 'webgl');
  eq('getInfo 初始纹理数', info.textures, 0);
  eq('getInfo 初始顶点数', info.vertices, 0);

  normal.renderer.dispose();
  let doubleDisposeThrew = false;
  try { normal.renderer.dispose(); } catch { doubleDisposeThrew = true; }
  check('重复 dispose 不抛错', doubleDisposeThrew === false);
  eq('dispose 后 getInfo().disposed', normal.renderer.getInfo().disposed, true);
  eq('dispose 后 resize 返回 false', normal.renderer.resize(100, 100, 1), false);
  eq('dispose 后 submitMesh 返回 false', normal.renderer.submitMesh(triMesh()), false);
}

// ────────────────────────────── 3) 初始化状态 ──────────────────────────────

function testInitState() {
  section('3) 初始化状态 —— program / VAO / 混合 / pixelStore / 无脏调用');

  const { gl, renderer } = setup();
  check('渲染器创建成功', !!renderer);
  eq('useProgram 调用一次', gl.__count('useProgram'), 1);
  const uniform = gl.__last('uniform1i');
  check('sampler uniform 绑定 0 号纹理单元', !!uniform && uniform.args[1] === 0);
  eq('创建 4 个 buffer', gl.__count('createBuffer'), 4);
  eq('只创建 1 个 VAO', gl.__count('createVertexArray'), 1);
  eq('只创建 1 个 program', gl.__count('createProgram'), 1);
  eq('link 后 shader 已释放', gl.__count('deleteShader'), 2);

  const enableCalls = gl.__callsOf('enable');
  check('启用 BLEND', enableCalls.some((call) => call.args[0] === gl.BLEND));
  const disableCalls = gl.__callsOf('disable');
  check('关闭 DEPTH_TEST', disableCalls.some((call) => call.args[0] === gl.DEPTH_TEST));
  check('关闭 CULL_FACE', disableCalls.some((call) => call.args[0] === gl.CULL_FACE));
  check('关闭 STENCIL_TEST', disableCalls.some((call) => call.args[0] === gl.STENCIL_TEST));

  const blendEquation = gl.__last('blendEquation');
  check('混合方程 = FUNC_ADD', !!blendEquation && blendEquation.args[0] === gl.FUNC_ADD);
  const blendFunc = gl.__last('blendFunc');
  check('预乘 over 混合 ONE / ONE_MINUS_SRC_ALPHA',
    !!blendFunc && blendFunc.args[0] === gl.ONE && blendFunc.args[1] === gl.ONE_MINUS_SRC_ALPHA);

  const pixelStores = gl.__callsOf('pixelStorei');
  check('上传翻 Y（UNPACK_FLIP_Y_WEBGL=true）',
    pixelStores.some((call) => call.args[0] === gl.UNPACK_FLIP_Y_WEBGL && call.args[1] === true));
  check('上传预乘 alpha（UNPACK_PREMULTIPLY_ALPHA_WEBGL=true）',
    pixelStores.some((call) => call.args[0] === gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL && call.args[1] === true));

  const activeTexture = gl.__last('activeTexture');
  check('激活 TEXTURE0', !!activeTexture && activeTexture.args[0] === gl.TEXTURE0);

  const sources = gl.__callsOf('shaderSource').map((call) => call.args[1]);
  const vertexSource = sources.find((source) => source.includes('a_position')) || '';
  const fragmentSource = sources.find((source) => source.includes('u_texture')) || '';
  check('WebGL2 顶点着色器带 #version 300 es', vertexSource.includes('#version 300 es'));
  check('顶点着色器声明 a_position/a_uv/a_alpha',
    vertexSource.includes('a_position') && vertexSource.includes('a_uv') && vertexSource.includes('a_alpha'));
  check('fragment 使用 mediump（Mali 优化）', fragmentSource.includes('precision mediump float'));
  check('fragment 使用 texture()（WebGL2）', fragmentSource.includes('texture('));
  check('fragment 不使用 discard（保护 TBDR）', !fragmentSource.includes('discard'));
  check('fragment 输出预乘 alpha', fragmentSource.includes('texel.rgb * v_alpha') && fragmentSource.includes('texel.a * v_alpha'));

  eq('顶点属性指针配置 3 次', gl.__count('vertexAttribPointer'), 3);
  eq('enableVertexAttribArray 3 次', gl.__count('enableVertexAttribArray'), 3);
  const bufferData = gl.__callsOf('bufferData');
  eq('初始化上传 4 个 buffer 存储', bufferData.length, 4);
  check('位置流使用 DYNAMIC_DRAW', bufferData.some((call) => call.usage === gl.DYNAMIC_DRAW));
  check('索引流使用 STATIC_DRAW', bufferData.some((call) => call.usage === gl.STATIC_DRAW));
  const viewport = gl.__last('viewport');
  check('初始化设置 viewport', !!viewport && viewport.args[2] === 300 && viewport.args[3] === 150);

  const initTex = gl.__callsOf('texImage2D');
  eq('初始化只上传 1x1 白贴图', initTex.length, 1);
  eq('白贴图是 1x1', initTex[0] && initTex[0].args[3] + 'x' + initTex[0].args[4], '1x1');

  eq('热路径禁用 getError', gl.__count('getError'), 0);
  eq('热路径禁用 finish', gl.__count('finish'), 0);
  eq('热路径禁用 readPixels', gl.__count('readPixels'), 0);

  near('初始 frameCostMs = 0', renderer.stats.frameCostMs, 0, 1e-9);
  eq('初始 frames = 0', renderer.stats.frames, 0);
  eq('初始 drawCalls = 0', renderer.stats.drawCalls, 0);
}

// ────────────────────────────── 4) 纹理 ──────────────────────────────

function testTextures() {
  section('4) 纹理 —— 只上传一次 / 参数 / 错误输入');

  const { gl, renderer } = setup();
  const texture = registerSolidTexture(renderer, 'hero', 2, 4);
  check('registerTexture 返回记录', !!texture);
  eq('纹理宽', texture.width, 2);
  eq('纹理高', texture.height, 4);
  eq('纹理字节数 = w*h*4', texture.bytes, 32);
  eq('textureUploads = 1', renderer.stats.textureUploads, 1);
  eq('textureBytes = 32', renderer.stats.textureBytes, 32);
  eq('textureCount = 1', renderer.stats.textureCount, 1);
  const userUpload = gl.__callsOf('texImage2D')[1];
  eq('裸 RGBA 上传走 9 参数 texImage2D', userUpload && userUpload.args.length, 9);
  eq('texImage2D 宽', userUpload.args[3], 2);
  eq('texImage2D 高', userUpload.args[4], 4);
  eq('texImage2D 数据长度', userUpload.args[8].length, 32);

  const params = gl.__callsOf('texParameteri').slice(-4);
  check('MIN_FILTER = LINEAR（默认）', params.some((call) => call.args[1] === gl.TEXTURE_MIN_FILTER && call.args[2] === gl.LINEAR));
  check('MAG_FILTER = LINEAR（默认）', params.some((call) => call.args[1] === gl.TEXTURE_MAG_FILTER && call.args[2] === gl.LINEAR));
  check('WRAP_S = CLAMP_TO_EDGE', params.some((call) => call.args[1] === gl.TEXTURE_WRAP_S && call.args[2] === gl.CLAMP_TO_EDGE));
  check('WRAP_T = CLAMP_TO_EDGE', params.some((call) => call.args[1] === gl.TEXTURE_WRAP_T && call.args[2] === gl.CLAMP_TO_EDGE));

  const nearest = registerSolidTexture(renderer, 'pixel', 2, 2, 'nearest');
  const nearestParams = gl.__callsOf('texParameteri').slice(-4);
  check('filter=nearest 生效', nearestParams.some((call) => call.args[1] === gl.TEXTURE_MIN_FILTER && call.args[2] === gl.NEAREST));
  eq('两张纹理 textureCount = 2', renderer.stats.textureCount, 2);
  eq('两张纹理 textureBytes = 32 + 16', renderer.stats.textureBytes, 48);

  const duplicate = renderer.registerTexture('hero', { width: 8, height: 8, data: new Uint8Array(256) });
  check('同 key 重复注册返回同一个记录', duplicate === texture);
  eq('同 key 重复注册不重复上传', renderer.stats.textureUploads, 2);
  eq('同 key 重复注册不增加字节', renderer.stats.textureBytes, 48);
  eq('合法纹理 filter 记录', nearest.key, 'pixel');

  eq('非法 source 返回 null', renderer.registerTexture('bad', null), null);
  eq('宽高为 0 返回 null', renderer.registerTexture('bad2', { width: 0, height: 2, data: new Uint8Array(8) }), null);
  eq('裸数据长度不符返回 null', renderer.registerTexture('bad3', { width: 2, height: 2, data: new Uint8Array(3) }), null);
  eq('DOM 图片源返回纹理记录', !!renderer.registerTexture('dom', { width: 4, height: 2 }), true);
  const domUpload = gl.__callsOf('texImage2D').slice(-1)[0];
  eq('DOM 图片上传走 6 参数 texImage2D', domUpload.args.length, 6);

  // 无纹理 mesh 使用 1x1 白贴图兜底
  const mark = gl.__calls.length;
  frame(renderer, [triMesh({ id: 'no-texture' })]);
  const draws = callsNamed(gl, mark, 'drawElements');
  eq('无纹理 mesh 仍能绘制（白贴图兜底）', draws.length, 1);
  const bindTexture = callsNamed(gl, mark, 'bindTexture').slice(-1)[0];
  check('无纹理时绑定内部白贴图', !!bindTexture && bindTexture.args[1] !== null);

  // 未知纹理 key 不能崩：跳过并计数
  const markMissing = gl.__calls.length;
  frame(renderer, [triMesh({ id: 'missing', texture: 'no-such-key' })]);
  eq('未知纹理跳过绘制', callsNamed(gl, markMissing, 'drawElements').length, 0);
  eq('未知纹理计入 missingTexture', renderer.stats.missingTexture, 1);

  // 多帧不会重复上传
  const uploadsBefore = gl.__count('texImage2D');
  for (let i = 0; i < 10; i++) frame(renderer, [triMesh({ id: 'no-texture' })]);
  eq('连续 10 帧纹理上传次数不变', gl.__count('texImage2D'), uploadsBefore);
}

// ────────────────────────────── 5) 批处理 ──────────────────────────────

function makeFanMesh(triangles, centerX, centerY, radius, texture, id) {
  const vertexCount = triangles + 2;
  const positions = new Float32Array(vertexCount * 2);
  positions[0] = centerX;
  positions[1] = centerY;
  for (let i = 1; i < vertexCount; i++) {
    const angle = ((i - 1) / (vertexCount - 1)) * Math.PI * 2;
    positions[i * 2] = centerX + Math.cos(angle) * radius;
    positions[i * 2 + 1] = centerY + Math.sin(angle) * radius;
  }
  const uvs = new Float32Array(vertexCount * 2);
  for (let i = 0; i < vertexCount; i++) {
    uvs[i * 2] = 0.5;
    uvs[i * 2 + 1] = 0.5;
  }
  const fan = triangulateFan(vertexCount);
  return { id, texture, positions, uvs, indices: fan.indices };
}

function testBatching() {
  section('5) 批处理 —— 同纹理合并 / 混合分组 / 剔除 / 134 drawable 模拟');

  const { gl, renderer } = setup();
  const t1 = registerSolidTexture(renderer, 't1');
  const t2 = registerSolidTexture(renderer, 't2');
  const t3 = registerSolidTexture(renderer, 't3');

  let mark = gl.__calls.length;
  frame(renderer, [
    triMesh({ id: 'a', texture: t1, positions: new Float32Array([-0.9, -0.9, -0.4, -0.9, -0.65, -0.4]) }),
    triMesh({ id: 'b', texture: t2, positions: new Float32Array([-0.2, -0.9, 0.3, -0.9, 0.05, -0.4]) }),
    triMesh({ id: 'c', texture: t3, positions: new Float32Array([0.5, -0.9, 0.9, -0.9, 0.7, -0.4]) }),
  ]);
  eq('3 个不同纹理 → 3 次 draw', callsNamed(gl, mark, 'drawElements').length, 3);
  eq('stats.drawCalls = 3', renderer.stats.drawCalls, 3);
  eq('3 个 mesh → 3 三角形', renderer.stats.triangles, 3);
  eq('runCount = 3', renderer.stats.runCount, 3);
  const textureBinds = callsNamed(gl, mark, 'bindTexture').filter((call) => call.args[1] !== null);
  eq('每个 run 绑定一次纹理', textureBinds.length, 3);

  mark = gl.__calls.length;
  const sameTexture = [];
  for (let i = 0; i < 5; i++) {
    sameTexture.push(triMesh({
      id: `same-${i}`,
      texture: t1,
      positions: new Float32Array([-0.8 + i * 0.3, 0, -0.65 + i * 0.3, 0, -0.72 + i * 0.3, 0.2]),
    }));
  }
  frame(renderer, sameTexture);
  const mergedDraws = callsNamed(gl, mark, 'drawElements');
  eq('同纹理 5 个 mesh → 1 次 draw', mergedDraws.length, 1);
  eq('合并后一次画 15 个索引', mergedDraws[0] && mergedDraws[0].args[1], 15);
  eq('同纹理 5 个 mesh 的三角形统计 = 5', renderer.stats.triangles, 5);
  eq('合并后 runCount = 1', renderer.stats.runCount, 1);

  mark = gl.__calls.length;
  frame(renderer, [
    triMesh({ id: 'p', texture: t1, opacity: 1 }),
    triMesh({ id: 'q', texture: t1, opacity: 0.5 }),
  ]);
  eq('同纹理不同 opacity 仍是 1 次 draw（alpha 走顶点流）', callsNamed(gl, mark, 'drawElements').length, 1);
  const alphaUploads = callsNamed(gl, mark, 'bufferSubData');
  check('不同 opacity 触发 alpha 上传', alphaUploads.length >= 1);

  mark = gl.__calls.length;
  frame(renderer, [
    triMesh({ id: 'n1', texture: t1, blend: 'normal' }),
    triMesh({ id: 'n2', texture: t1, blend: 'add' }),
    triMesh({ id: 'n3', texture: t1, blend: 'normal' }),
  ]);
  eq('混合模式切换拆批：3 次 draw', callsNamed(gl, mark, 'drawElements').length, 3);

  mark = gl.__calls.length;
  frame(renderer, [
    triMesh({ id: 'm1', texture: t1 }),
    triMesh({ id: 'm2', texture: t2 }),
    triMesh({ id: 'm3', texture: t1 }),
  ]);
  eq('纹理交错 A,B,A → 不重排，3 次 draw', callsNamed(gl, mark, 'drawElements').length, 3);

  mark = gl.__calls.length;
  frame(renderer, []);
  eq('空帧 0 次 draw', callsNamed(gl, mark, 'drawElements').length, 0);
  eq('空帧 drawCalls = 0', renderer.stats.drawCalls, 0);
  eq('空帧 triangles = 0', renderer.stats.triangles, 0);

  mark = gl.__calls.length;
  frame(renderer, [
    triMesh({ id: 'inside', texture: t1 }),
    triMesh({ id: 'outside', texture: t1, positions: new Float32Array([5, 5, 6, 5, 5.5, 6]) }),
  ]);
  eq('视口外 mesh 不产生 draw', callsNamed(gl, mark, 'drawElements').length, 1);
  eq('剔除计数 = 1', renderer.stats.culled, 1);
  eq('被剔除的 mesh 不计三角形', renderer.stats.triangles, 1);

  mark = gl.__calls.length;
  frame(renderer, [
    triMesh({ id: 'outside-only', texture: t1, positions: new Float32Array([-9, -9, -8, -9, -8.5, -8]) }),
  ]);
  eq('全部剔除时 0 次 draw', callsNamed(gl, mark, 'drawElements').length, 0);
  eq('全部剔除时 0 次位置上传', callsNamed(gl, mark, 'bufferSubData').length, 0);

  mark = gl.__calls.length;
  frame(renderer, [triMesh({ id: 'hidden', texture: t1, visible: false })]);
  eq('visible=false 不绘制', callsNamed(gl, mark, 'drawElements').length, 0);
  eq('visible=false 计数 skippedHidden', renderer.stats.skippedHidden, 1);

  mark = gl.__calls.length;
  frame(renderer, [triMesh({ id: 'faded', texture: t1, opacity: 0.001 })]);
  eq('opacity≈0 不绘制', callsNamed(gl, mark, 'drawElements').length, 0);
  eq('opacity≈0 计数 skippedTransparent', renderer.stats.skippedTransparent, 1);

  mark = gl.__calls.length;
  frame(renderer, [triMesh({ id: 'bad', texture: t1, positions: new Float32Array([0, 0, NaN, 1, 2, 3]) })]);
  eq('NaN mesh 不绘制', callsNamed(gl, mark, 'drawElements').length, 0);
  eq('NaN mesh 计数 rejected', renderer.stats.rejected, 1);

  const tiny = setup({ maxVertices: 4 });
  const tinyTexture = registerSolidTexture(tiny.renderer, 'tiny');
  frame(tiny.renderer, [quadMesh({ id: 'tiny-1', texture: tinyTexture })]);
  eq('maxVertices=4 时 quad 可绘制', tiny.renderer.stats.drawCalls, 1);
  frame(tiny.renderer, [quadMesh({ id: 'tiny-2', texture: tinyTexture })]);
  eq('超过 maxVertices 的 mesh 被丢弃', tiny.renderer.stats.drawCalls, 0);
  eq('超过 maxVertices 计数 dropped', tiny.renderer.stats.dropped, 1);
  tiny.renderer.dispose();

  // 134 drawable / 3366 三角形：按 3 个纹理分成连续段 → 3 次 draw
  const stress = setup();
  const st1 = registerSolidTexture(stress.renderer, 's1');
  const st2 = registerSolidTexture(stress.renderer, 's2');
  const st3 = registerSolidTexture(stress.renderer, 's3');
  const meshes = [];
  for (let i = 0; i < 134; i++) {
    const triangles = i === 133 ? 41 : 25; // 133*25 + 41 = 3366
    const texture = i < 45 ? st1 : i < 90 ? st2 : st3;
    meshes.push(makeFanMesh(triangles, 0, 0, 0.05, texture, `live2d-${i}`));
  }
  const stressMark = stress.gl.__calls.length;
  frame(stress.renderer, meshes);
  eq('134 drawable 模拟的三角形总数 = 3366', stress.renderer.stats.triangles, 3366);
  eq('134 drawable 合并为 3 次 draw（按纹理连续段）', stress.renderer.stats.drawCalls, 3);
  eq('134 drawable 的 drawElements 次数', callsNamed(stress.gl, stressMark, 'drawElements').length, 3);
  check('drawCalls 远小于 drawable 数', stress.renderer.stats.drawCalls < 134 / 10,
    `drawCalls=${stress.renderer.stats.drawCalls}`);
  eq('134 drawable 的 mesh 计数', stress.renderer.stats.meshes, 134);
  stress.renderer.dispose();

  // 极端网格：5000 个三角形共享 3 个顶点（索引数 15000 远超初始索引容量）
  const denseIndices = new Uint16Array(15000);
  for (let i = 0; i < denseIndices.length; i++) denseIndices[i] = i % 3;
  const denseMark = gl.__calls.length;
  frame(renderer, [{
    id: 'dense-index',
    texture: t1,
    positions: new Float32Array([-0.2, -0.2, 0.2, -0.2, 0, 0.2]),
    uvs: new Float32Array([0, 0, 1, 0, 0.5, 1]),
    indices: denseIndices,
  }]);
  eq('高密度索引网格仍能绘制', renderer.stats.drawCalls, 1);
  eq('高密度索引网格的三角形数 = 5000', renderer.stats.triangles, 5000);
  check('索引容量按实际索引数扩容', renderer._indexCapacity >= 15000,
    `capacity=${renderer._indexCapacity}`);
  eq('高密度索引网格的 drawElements 次数', callsNamed(gl, denseMark, 'drawElements').length, 1);

  // 混合模式别名
  eq('blend="add" → ADD', resolveBlendId('add'), BLEND.ADD);
  eq('blend="lighter" → ADD', resolveBlendId('lighter'), BLEND.ADD);
  eq('blend="multiply" → MULTIPLY', resolveBlendId('multiply'), BLEND.MULTIPLY);
  eq('blend="screen" → SCREEN', resolveBlendId('screen'), BLEND.SCREEN);
  eq('blend=0 → NORMAL', resolveBlendId(0), BLEND.NORMAL);
  eq('blend=99 回退 NORMAL', resolveBlendId(99), BLEND.NORMAL);
  eq('blend 未知字符串回退 NORMAL', resolveBlendId('what'), BLEND.NORMAL);

  // 2026-12-15 审查：BLEND_ALIASES 是普通对象字面量，'constructor'/'__proto__' 会命中原型链，
  // resolveBlendId 返回函数/对象而不是 0，submitMesh 也不再计 blendFallbacks。
  for (const protoKey of ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty']) {
    eq(`blend="${protoKey}" 是未知值 → NORMAL`, resolveBlendId(protoKey), BLEND.NORMAL);
  }
  const protoBlendMark = gl.__calls.length;
  frame(renderer, [triMesh({ id: 'proto-blend', texture: t1, blend: 'constructor' })]);
  eq('submitMesh(blend="constructor") 计入 blendFallbacks', renderer.stats.blendFallbacks, 1);
  const protoRecord = renderer._meshCache.get('proto-blend').get(t1.id);
  eq('记录里的 blendId 被归一到 NORMAL（不是函数/对象）', protoRecord && protoRecord.blendId, BLEND.NORMAL);
  eq('proto blend 仍按 normal 画（drawElements 1 次）',
    callsNamed(gl, protoBlendMark, 'drawElements').length, 1);

  renderer.dispose();
}

// ────────────────────────────── 5.5) 3D 描边/深度：每帧统计复位 ──────────────────────────────

function testEdgeAndFrameStats() {
  section('5.5) 3D 描边/深度每帧统计 —— beginFrame 必须清零（2026-12-15 审查）');

  // 有 cullFace + 深度缓冲入口的上下文（attribLocations 给出 a_depth 位置）
  const cullCtx = setup({ gl: { cullApi: true, depthApi: true, attribLocations: { a_depth: 3 } } });
  const gl = cullCtx.gl;
  const renderer = cullCtx.renderer;
  check('能力协商：depth=true 且 cull=true', renderer.capabilities.depth === true && renderer.capabilities.cull === true);
  const texture = registerSolidTexture(renderer, 'edge');
  const positions = new Float32Array([-0.4, -0.3, 0.4, -0.3, 0, 0.4]);
  const uvs = new Float32Array([0, 0, 1, 0, 0.5, 1]);
  const indices = new Uint16Array([0, 1, 2]);
  const depths = new Float32Array([0.1, 0.2, 0.3]);
  const mesh = (id, extra = {}) => ({
    id, texture, positions, uvs, indices, opacity: 1, ...extra,
  });

  frame(renderer, [mesh('plain-3d')]);
  eq('普通 3D 帧：cullMeshes = 0', renderer.stats.cullMeshes, 0);
  eq('普通 3D 帧：lequalMeshes = 0', renderer.stats.lequalMeshes, 0);
  eq('普通 3D 帧：cullUnavailable = 0', renderer.stats.cullUnavailable, 0);

  frame(renderer, [mesh('edge-shell', { depth: true, depths, cull: 'front', depthFunc: 'lequal' })]);
  eq('描边帧：cullMeshes = 1', renderer.stats.cullMeshes, 1);
  eq('描边帧：lequalMeshes = 1', renderer.stats.lequalMeshes, 1);
  check('描边帧：cullStateChanges > 0（enable + 帧末复位）', renderer.stats.cullStateChanges > 0,
    `实际 ${renderer.stats.cullStateChanges}`);
  eq('描边帧：depthFuncChanges = 1（LESS → LEQUAL）', renderer.stats.depthFuncChanges, 1);
  eq('描边帧：cullMeshes 只统计本帧（没有累计上一帧）', renderer.stats.cullMeshes, 1);

  // 下一帧没有任何描边/LEQUAL mesh：这些「本帧」统计必须回到 0
  frame(renderer, [mesh('plain-next', { depth: true, depths })]);
  eq('下一普通帧：cullMeshes 清零', renderer.stats.cullMeshes, 0);
  eq('下一普通帧：lequalMeshes 清零', renderer.stats.lequalMeshes, 0);
  eq('下一普通帧：cullStateChanges 清零', renderer.stats.cullStateChanges, 0);
  eq('下一普通帧：depthFuncChanges = 1（LEQUAL→LESS 切回，只记本帧不累计）', renderer.stats.depthFuncChanges, 1);
  // 第三帧：无任何 mesh，仍必须是 0
  frame(renderer, []);
  eq('空帧：cullMeshes = 0', renderer.stats.cullMeshes, 0);
  eq('空帧：lequalMeshes = 0', renderer.stats.lequalMeshes, 0);
  eq('空帧：cullStateChanges = 0', renderer.stats.cullStateChanges, 0);
  eq('空帧：depthFuncChanges = 0', renderer.stats.depthFuncChanges, 0);
  renderer.dispose();

  // 没有 cullFace 的受限上下文：cullUnavailable 也必须是每帧计数
  const flat = setup();
  const texture2 = registerSolidTexture(flat.renderer, 'flat');
  const culled = {
    id: 'cull-unavailable', texture: texture2, positions, uvs, indices, opacity: 1, cull: 'front',
  };
  frame(flat.renderer, [culled]);
  eq('受限上下文首帧：cullUnavailable = 1', flat.renderer.stats.cullUnavailable, 1);
  frame(flat.renderer, [culled]);
  eq('受限上下文第二帧：cullUnavailable 仍为 1（不是累计 2）', flat.renderer.stats.cullUnavailable, 1);
  frame(flat.renderer, []);
  eq('受限上下文空帧：cullUnavailable = 0', flat.renderer.stats.cullUnavailable, 0);
  flat.renderer.dispose();
}

// ────────────────────────────── 6) 上传节奏 ──────────────────────────────

function testUploads() {
  section('6) 上传节奏 —— 静态一次 / 动态位置每帧一次');

  const { gl, renderer } = setup();
  const texture = registerSolidTexture(renderer, 't');
  const mesh = triMesh({ id: 'upload', texture, opacity: 0.5 });
  const currentMesh = () => triMesh({
    id: 'upload',
    texture,
    positions: mesh.positions,
    uvs: mesh.uvs,
    indices: mesh.indices,
    opacity: 0.5,
  });

  let mark = gl.__calls.length;
  frame(renderer, [mesh]);
  let uploads = uploadsSince(gl, mark);
  const eboUpload = uploads.find((call) => call.target === gl.ELEMENT_ARRAY_BUFFER);
  check('首帧上传静态索引流', !!eboUpload);
  eq('EBO 中索引数 = 3', eboUpload && eboUpload.length, 3);
  eq('EBO 首三角形 = 0,1,2', eboUpload && [eboUpload.data[0], eboUpload.data[1], eboUpload.data[2]].join(','), '0,1,2');

  const arrayUploads = uploads.filter((call) => call.target === gl.ARRAY_BUFFER);
  eq('首帧 ARRAY_BUFFER 上传 3 次（UV / 位置 / alpha）', arrayUploads.length, 3);
  const uvUpload = arrayUploads.find((call) => call.data === renderer._uvData);
  check('首帧 UV 已上传', !!uvUpload);
  check('首帧位置已上传', arrayUploads.some((call) => call.data === renderer._posData));
  check('首帧 alpha 已上传', arrayUploads.some((call) => call.data === renderer._alphaData));
  const positionUpload = arrayUploads.find((call) => call.data === renderer._posData);
  eq('WebGL2 位置上传带 srcOffset/length（避免每帧切 subarray）', positionUpload.args.length, 5);
  eq('位置上传长度 = 顶点数 × 2', positionUpload.length, 6);
  eq('位置内容第 0 个 x', positionUpload.data[positionUpload.srcOffset], mesh.positions[0]);
  eq('位置内容第 0 个 y', positionUpload.data[positionUpload.srcOffset + 1], mesh.positions[1]);
  const alphaUpload = arrayUploads.find((call) => call.data === renderer._alphaData);
  near('alpha 内容 = 量化后的 0.5', alphaUpload.data[alphaUpload.srcOffset], 128 / 255, 1e-6);
  check('UV 上传偏移为 0', !!uvUpload || arrayUploads.some((call) => call.data === renderer._uvData && call.offset === 0));

  eq('首帧 positionUploads = 1', renderer.stats.positionUploads, 1);
  eq('首帧 alphaUploads = 1', renderer.stats.alphaUploads, 1);
  eq('首帧 staticUploads = 2（UV+索引）', renderer.stats.staticUploads, 2);
  eq('首帧 uvUploads = 1', renderer.stats.uvUploads, 1);
  eq('首帧 indexUploads = 1', renderer.stats.indexUploads, 1);
  eq('首帧 bufferUploads = 4', renderer.stats.bufferUploads, 4);

  mark = gl.__calls.length;
  frame(renderer, [currentMesh()]);
  uploads = uploadsSince(gl, mark);
  eq('第二帧只上传位置 1 次', uploads.length, 1);
  eq('第二帧位置上传计数 = 1', renderer.stats.positionUploads, 1);
  eq('第二帧不再上传静态流', renderer.stats.staticUploads, 0);
  eq('第二帧不再上传 alpha', renderer.stats.alphaUploads, 0);
  eq('第二帧 bufferUploads = 1', renderer.stats.bufferUploads, 1);

  mark = gl.__calls.length;
  const startFrames = renderer.stats.frames;
  for (let i = 0; i < 60; i++) frame(renderer, [currentMesh()]);
  uploads = uploadsSince(gl, mark);
  eq('60 帧恰好 60 次 bufferSubData', uploads.length, 60);
  eq('stats.positionUploads 是每帧计数（最后一帧 = 1）', renderer.stats.positionUploads, 1);
  eq('60 帧静态上传 = 0', renderer.stats.staticUploads, 0);
  eq('60 帧 alpha 上传 = 0', renderer.stats.alphaUploads, 0);
  eq('60 帧后 frames 增加 60', renderer.stats.frames - startFrames, 60);

  // opacity 变化：只重传 alpha，不重传静态流
  mark = gl.__calls.length;
  frame(renderer, [triMesh({ id: 'upload', texture, positions: mesh.positions, uvs: mesh.uvs, indices: mesh.indices, opacity: 1 })]);
  uploads = uploadsSince(gl, mark);
  eq('opacity 变化帧上传 2 次（位置+alpha）', uploads.length, 2);
  eq('opacity 变化触发 alphaUploads = 1', renderer.stats.alphaUploads, 1);
  eq('opacity 变化不触发静态上传', renderer.stats.staticUploads, 0);
  const updatedAlpha = uploads.find((call) => call.data === renderer._alphaData);
  eq('opacity=1 的 alpha 内容', updatedAlpha.data[updatedAlpha.srcOffset], 1);

  mark = gl.__calls.length;
  frame(renderer, [triMesh({ id: 'upload', texture, positions: mesh.positions, uvs: mesh.uvs, indices: mesh.indices, opacity: 1 })]);
  eq('相同 opacity 不再上传 alpha', uploadsSince(gl, mark).length, 1);

  // 新增 mesh：静态流增量上传一次
  mark = gl.__calls.length;
  frame(renderer, [
    triMesh({ id: 'upload', texture, positions: mesh.positions, uvs: mesh.uvs, indices: mesh.indices, opacity: 1 }),
    triMesh({ id: 'extra', texture, positions: new Float32Array([0.3, 0.3, 0.6, 0.3, 0.45, 0.6]) }),
  ]);
  uploads = uploadsSince(gl, mark);
  check('新增 mesh 触发静态流增量上传', renderer.stats.staticUploads >= 2);
  check('新增 mesh 触发 EBO 重建', renderer.stats.indexUploads >= 1);
  check('新增 mesh 只上传一次位置流', renderer.stats.positionUploads === 1);
  check('新增 mesh 的增量 UV 上传一次', renderer.stats.uvUploads === 1);

  // resize：只在 resize 时 viewport，不每帧
  const viewportBefore = gl.__count('viewport');
  renderer.resize(401, 301, 1.5);
  eq('resize 后备宽 = round(401*1.5)', renderer.canvas.width, 602);
  eq('resize 后备高 = round(301*1.5)', renderer.canvas.height, 452);
  eq('resize 触发一次 viewport', gl.__count('viewport') - viewportBefore, 1);
  const viewport = gl.__last('viewport');
  eq('viewport 使用后备尺寸', viewport.args[2] + 'x' + viewport.args[3], '602x452');
  renderer.resize(401, 301, 1.5);
  eq('尺寸未变时不重复设置 canvas.width 以外的东西', gl.__count('viewport') - viewportBefore, 2);

  const uploadsBeforeFrames = renderer.stats.positionUploads;
  const steadyMark = gl.__calls.length;
  for (let i = 0; i < 5; i++) frame(renderer, [currentMesh()]);
  eq('viewport 不会每帧调用', gl.__count('viewport'), viewportBefore + 2);
  const steadyPositionUploads = callsNamed(gl, steadyMark, 'bufferSubData')
    .filter((call) => call.data === renderer._posData).length;
  eq('稳态帧每帧仍有位置上传', steadyPositionUploads, 5);
  eq('稳态帧位置上传计数（每帧）', renderer.stats.positionUploads, uploadsBeforeFrames);

  eq('全程没有 getError', gl.__count('getError'), 0);
  eq('全程没有 finish', gl.__count('finish'), 0);
  eq('全程没有 readPixels', gl.__count('readPixels'), 0);

  renderer.dispose();
}

// ────────────────────────────── 7) 无每帧分配 ──────────────────────────────

function testNoAllocations() {
  section('7) 无每帧分配 —— 60 帧后 allocations / 容量 / drawList 不增长');

  const { gl, renderer } = setup();
  const texture = registerSolidTexture(renderer, 'alloc');
  const meshes = [];
  for (let i = 0; i < 10; i++) {
    meshes.push(triMesh({
      id: `alloc-${i}`,
      texture,
      positions: new Float32Array([-0.9 + i * 0.18, 0, -0.8 + i * 0.18, 0, -0.85 + i * 0.18, 0.2]),
    }));
  }
  // 预热：让所有 mesh 记录、run 对象、容量都稳定
  for (let i = 0; i < 3; i++) frame(renderer, meshes);
  const baselineAllocations = renderer.stats.allocations;
  const baselineVertexCapacity = renderer._vertexCapacity;
  const baselineIndexCapacity = renderer._indexCapacity;
  const baselineDrawList = renderer._drawList.length;
  const baselinePrevDrawList = renderer._prevDrawList.length;
  const baselineRuns = renderer._runs.length;
  const baselineFrames = renderer.stats.frames;

  const mark = gl.__calls.length;
  for (let i = 0; i < 60; i++) frame(renderer, meshes);
  eq('60 帧后 allocations 不增长', renderer.stats.allocations, baselineAllocations);
  eq('60 帧后顶点容量不增长', renderer._vertexCapacity, baselineVertexCapacity);
  eq('60 帧后索引容量不增长', renderer._indexCapacity, baselineIndexCapacity);
  eq('60 帧后 drawList 长度不变', renderer._drawList.length, baselineDrawList);
  eq('60 帧后 prevDrawList 长度不变', renderer._prevDrawList.length, baselinePrevDrawList);
  eq('60 帧后 run 池不增长', renderer._runs.length, baselineRuns);
  eq('60 帧后 frames = baseline + 60', renderer.stats.frames, baselineFrames + 60);
  eq('60 帧仍为每帧 1 次位置上传', callsNamed(gl, mark, 'bufferSubData').length, 60);
  eq('60 帧 drawCalls 仍为 1（同纹理）', renderer.stats.drawCalls, 1);
  eq('稳态帧 runCount 仍为 1', renderer.stats.runCount, 1);
  eq('60 帧未创建新索引数组', renderer.stats.indexUploads, 0);
  eq('60 帧未上传 UV', renderer.stats.uvUploads, 0);

  renderer.dispose();
}

// ────────────────────────────── 8) 生命周期 ──────────────────────────────

function testLifecycle() {
  section('8) 生命周期 —— context lost / 隐藏 / resize / dispose');

  const lostSetup = setup();
  const lostTexture = registerSolidTexture(lostSetup.renderer, 'lost');
  frame(lostSetup.renderer, [triMesh({ id: 'lost', texture: lostTexture })]);
  eq('context 正常时能绘制', lostSetup.renderer.stats.drawCalls, 1);
  lostSetup.gl.__setLost(true);
  eq('isContextLost 检测到丢失', lostSetup.renderer.isContextLost(), true);
  const lostMark = lostSetup.gl.__calls.length;
  frame(lostSetup.renderer, [triMesh({ id: 'lost', texture: lostTexture })]);
  eq('context 丢失后不绘制', lostSetup.renderer.stats.drawCalls, 0);
  eq('context 丢失后不上传', callsNamed(lostSetup.gl, lostMark, 'bufferSubData').length, 0);
  lostSetup.renderer.dispose();

  const hiddenSetup = setup();
  const hiddenTexture = registerSolidTexture(hiddenSetup.renderer, 'hidden');
  hiddenSetup.renderer.setVisible(false);
  const hiddenMark = hiddenSetup.gl.__calls.length;
  frame(hiddenSetup.renderer, [triMesh({ id: 'hidden', texture: hiddenTexture })]);
  eq('隐藏时 0 draw', callsNamed(hiddenSetup.gl, hiddenMark, 'drawElements').length, 0);
  eq('隐藏时 0 上传', callsNamed(hiddenSetup.gl, hiddenMark, 'bufferSubData').length, 0);
  eq('隐藏计数 skippedHidden', hiddenSetup.renderer.stats.skippedHidden, 1);
  hiddenSetup.renderer.setVisible(true);
  frame(hiddenSetup.renderer, [triMesh({ id: 'hidden', texture: hiddenTexture })]);
  eq('恢复可见后正常绘制', hiddenSetup.renderer.stats.drawCalls, 1);
  hiddenSetup.renderer.dispose();

  const { gl, renderer } = setup();
  const texture = registerSolidTexture(renderer, 'life');
  frame(renderer, [triMesh({ id: 'life', texture })]);
  check('frameCostMs 是有限数', Number.isFinite(renderer.stats.frameCostMs));
  check('frameCostMs ≥ 0', renderer.stats.frameCostMs >= 0);
  check('avgFrameCostMs 是有限数', Number.isFinite(renderer.stats.avgFrameCostMs));
  eq('frames 累计', renderer.stats.frames, 1);
  const info = renderer.getInfo();
  eq('getInfo kind', info.kind, 'webgl2');
  eq('getInfo 纹理数', info.textures, 1);
  eq('getInfo 顶点数', info.vertices, 3);
  eq('getInfo maxVertices', info.maxVertices, 65535);
  check('getInfo.stats.drawCalls 存在', info.stats.drawCalls === 1);
  eq('resize 非法参数返回 false', renderer.resize(0, 100, 1), false);
  eq('resize NaN 返回 false', renderer.resize(NaN, 100, 1), false);

  renderer.dispose();
  eq('dispose 删除 4 个 buffer', gl.__count('deleteBuffer'), 4);
  eq('dispose 删除白贴图 + 用户贴图', gl.__count('deleteTexture'), 2);
  eq('dispose 删除 program', gl.__count('deleteProgram'), 1);
  eq('dispose 删除 VAO', gl.__count('deleteVertexArray'), 1);
  eq('dispose 后 textureCount = 0', renderer.stats.textureCount, 0);
  eq('dispose 后 getInfo().disposed', renderer.getInfo().disposed, true);
}

// ────────────────────────────── 8.5) 切模型资源释放（切卡黑屏回归） ──────────────────────────────

function testModelSwitchRelease() {
  section('8.5) 切模型资源释放 —— releaseModelResources（切卡黑屏回归）');

  // 大 mesh：单模型 40,000 顶点，两张模型叠加就会越过默认 65,535 预算
  const largeMesh = (id, texture, vertexCount = 40000) => ({
    id,
    texture,
    positions: new Float32Array(vertexCount * 2),
    uvs: new Float32Array(vertexCount * 2),
    indices: new Uint16Array([0, 1, 2]),
    opacity: 1,
    blend: 0,
    visible: true,
  });

  const { gl, renderer } = setup();
  const texA = registerSolidTexture(renderer, 'model-a');
  frame(renderer, [largeMesh('mA', texA)]);
  eq('模型 A 正常绘制', renderer.stats.drawCalls, 1);
  eq('模型 A 占用 40,000 顶点 slot', renderer.getInfo().vertices, 40000);

  // 旧行为（不释放直接换模型 B）：预算被 A 占着 → B 整块被丢弃 = 真机切卡黑屏
  const texB = registerSolidTexture(renderer, 'model-b');
  frame(renderer, [largeMesh('mB', texB)]);
  eq('不释放时模型 B 被丢弃（黑屏复现）', renderer.stats.dropped, 1);
  eq('不释放时模型 B 0 drawCall', renderer.stats.drawCalls, 0);
  eq('不释放时旧贴图持续累加', renderer.getInfo().textures, 2);

  const delMark = gl.__calls.length;
  renderer.releaseModelResources();
  eq('释放时 deleteTexture 两张旧贴图', callsNamed(gl, delMark, 'deleteTexture').length, 2);
  eq('释放后贴图计数归零', renderer.getInfo().textures, 0);
  eq('释放后贴图字节归零', renderer.stats.textureBytes, 0);
  eq('释放后顶点流归零', renderer.getInfo().vertices, 0);
  check('释放后旧贴图记录失效（glTexture/renderer 置空）',
    texA.glTexture === null && texA.renderer === null);

  // 旧模型在 release 之后残留提交：不得重新占回顶点 slot
  frame(renderer, [largeMesh('mA', texA)]);
  eq('旧模型残留提交不占 slot', renderer.getInfo().vertices, 0);
  check('旧模型残留提交按缺贴图计数', renderer.stats.missingTexture >= 1);

  // 释放后新模型 C 可完整绘制
  const texC = registerSolidTexture(renderer, 'model-c');
  frame(renderer, [largeMesh('mC', texC)]);
  eq('释放后模型 C 正常绘制', renderer.stats.drawCalls, 1);
  eq('释放后模型 C 顶点数正确', renderer.getInfo().vertices, 40000);

  // 连续切 3 次（每次释放）→ 每次都能画、顶点流不累积、贴图数不累积
  let allDrawn = true;
  let maxTextures = 0;
  let maxVertices = 0;
  for (let round = 0; round < 3; round++) {
    renderer.releaseModelResources();
    const tex = registerSolidTexture(renderer, `round-${round}`);
    frame(renderer, [largeMesh(`round-${round}`, tex)]);
    if (renderer.stats.drawCalls !== 1) allDrawn = false;
    maxTextures = Math.max(maxTextures, renderer.getInfo().textures);
    maxVertices = Math.max(maxVertices, renderer.getInfo().vertices);
  }
  check('连续切 3 次模型每轮都能绘制', allDrawn);
  eq('连续切 3 次贴图数不累积', maxTextures, 1);
  eq('连续切 3 次顶点流不累积', maxVertices, 40000);
  eq('连续切 3 次 dropped 始终为 0', renderer.stats.dropped, 0);

  renderer.releaseModelResources();
  renderer.releaseModelResources();
  eq('releaseModelResources 幂等', renderer.getInfo().vertices, 0);
  eq('releaseModelResources 可重复调用且贴图数 0', renderer.getInfo().textures, 0);
  renderer.dispose();
}

// ────────────────────────────── 9) 真实 GL：headless Chrome ──────────────────────────────

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function createStaticServer(root) {
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.css': 'text/css; charset=utf-8',
  };
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('method not allowed');
        return;
      }
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      let pathname = decodeURIComponent(url.pathname);
      if (pathname === '/favicon.ico') {
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      if (pathname.endsWith('/')) pathname += 'index.html';
      const filePath = resolve(root, `.${pathname}`);
      const rel = relative(root, filePath);
      if (rel === '..' || rel.startsWith(`..${sep}`) || rel.includes(`..${sep}`)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('forbidden');
        return;
      }
      const body = await readFile(filePath);
      res.writeHead(200, {
        'Content-Type': mime[extname(filePath).toLowerCase()] || 'application/octet-stream',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch (error) {
      console.error(`[serve] ${req.method} ${req.url} → ${error && error.message ? error.message : error}`);
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
    }
  });
  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolvePromise({ server, port: address.port, origin: `http://127.0.0.1:${address.port}` });
    });
  });
}

async function waitForDevTools(profileDir, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = readFileSync(join(profileDir, 'DevToolsActivePort'), 'utf8').trim();
      const lines = text.split(/\r?\n/);
      if (lines.length >= 1 && lines[0]) return { port: Number(lines[0]), path: lines[1] || '' };
    } catch {
      // 文件还没写出来
    }
    await delay(100);
  }
  throw new Error('等待 Chrome DevToolsActivePort 超时');
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
    this.closed = false;
    ws.addEventListener('message', (event) => {
      let message;
      try { message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data)); } catch { return; }
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(`${message.error.code}: ${message.error.message}`));
        else pending.resolve(message.result);
        return;
      }
      const list = this.handlers.get(message.method);
      if (!list) return;
      for (const handler of list.slice()) handler(message.params, message);
    });
    ws.addEventListener('close', () => {
      this.closed = true;
      for (const pending of this.pending.values()) pending.reject(new Error('CDP 连接已关闭'));
      this.pending.clear();
    });
  }

  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('CDP 连接已关闭'));
    const id = this.nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, handler) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(handler);
  }

  off(method, handler) {
    const list = this.handlers.get(method);
    if (!list) return;
    const index = list.indexOf(handler);
    if (index >= 0) list.splice(index, 1);
  }

  once(method, timeoutMs = 15000) {
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.off(method, handler);
        rejectPromise(new Error(`等待 CDP 事件超时：${method}`));
      }, timeoutMs);
      const handler = (params) => {
        clearTimeout(timer);
        this.off(method, handler);
        resolvePromise(params);
      };
      this.on(method, handler);
    });
  }

  close() {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

async function connectCdp(url) {
  const ws = new WebSocket(url);
  await new Promise((resolvePromise, rejectPromise) => {
    ws.addEventListener('open', resolvePromise, { once: true });
    ws.addEventListener('error', () => rejectPromise(new Error('CDP WebSocket 连接失败')), { once: true });
  });
  return new CdpClient(ws);
}

/** 解码 8bit RGB/RGBA PNG（Chrome 截图用，够用且零依赖） */
function decodePng(buffer) {
  if (buffer.length < 8 || buffer.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG');
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0;
  if (!channels || bitDepth !== 8 || interlace !== 0) throw new Error('不支持的 PNG 格式');
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const rowStart = y * (stride + 1) + 1;
    const row = raw.subarray(rowStart, rowStart + stride);
    const target = out.subarray(y * stride, (y + 1) * stride);
    const previous = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? target[x - channels] : 0;
      const b = previous ? previous[x] : 0;
      const c = previous && x >= channels ? previous[x - channels] : 0;
      let value = row[x];
      switch (filter) {
        case 0: break;
        case 1: value = (value + a) & 255; break;
        case 2: value = (value + b) & 255; break;
        case 3: value = (value + ((a + b) >> 1)) & 255; break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          value = (value + paeth) & 255;
          break;
        }
        default: throw new Error(`未知 PNG 行过滤类型 ${filter}`);
      }
      target[x] = value;
    }
  }
  return {
    width,
    height,
    channels,
    data: out,
    sample(x, y) {
      const px = Math.max(0, Math.min(width - 1, Math.round(x)));
      const py = Math.max(0, Math.min(height - 1, Math.round(y)));
      const index = (py * width + px) * channels;
      const r = out[index];
      const g = channels >= 3 ? out[index + 1] : r;
      const b = channels >= 3 ? out[index + 2] : r;
      const a = channels === 4 ? out[index + 3] : channels === 2 ? out[index + 1] : 255;
      return { r, g, b, a };
    },
  };
}

async function testBrowser() {
  section('9) 真实 GL —— headless Chrome + CDP 截图 → assets/webgl-proof.png');

  const chromePath = findChrome();
  check('找到 Chrome/Edge 可执行文件', !!chromePath, chromePath || '未找到');
  if (!chromePath) return;

  const staticServer = await createStaticServer(ROOT);
  const profileDir = mkdtempSync(join(tmpdir(), 'ziyan-webgl-'));
  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--enable-unsafe-swiftshader',
    '--disable-background-networking',
    '--disable-extensions',
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    '--window-size=760,640',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ];
  const child = spawn(chromePath, args, { stdio: 'ignore', windowsHide: true });
  let cdp = null;
  try {
    const devtools = await waitForDevTools(profileDir, 25000);
    check('DevTools 端口就绪', devtools.port > 0, fmt(devtools));
    const listResponse = await fetch(`http://127.0.0.1:${devtools.port}/json/list`);
    const targets = await listResponse.json();
    const pageTarget = targets.find((target) => target.type === 'page') || targets[0];
    check('找到可调试的页面 target', !!pageTarget && !!pageTarget.webSocketDebuggerUrl);
    if (!pageTarget) throw new Error('没有 page target');
    cdp = await connectCdp(pageTarget.webSocketDebuggerUrl);

    const consoleLines = [];
    const pageErrors = [];
    cdp.on('Runtime.consoleAPICalled', (params) => {
      const text = (params.args || []).map((arg) => (arg.value !== undefined ? arg.value : arg.description || '')).join(' ');
      consoleLines.push(text);
    });
    cdp.on('Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails || {};
      pageErrors.push(`${details.text || 'exception'} ${(details.exception && details.exception.description) || ''}`);
    });

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 760,
      height: 640,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const loaded = cdp.once('Page.loadEventFired', 20000);
    await cdp.send('Page.navigate', { url: `${staticServer.origin}/test/webgl-browser.html` });
    await loaded;
    check('测试页 load 事件到达', true);

    let proof = null;
    for (let i = 0; i < 200; i++) {
      const evaluated = await cdp.send('Runtime.evaluate', {
        expression: 'JSON.stringify(window.__PROOF__ || null)',
        returnByValue: true,
      });
      const text = evaluated && evaluated.result && evaluated.result.value;
      if (text && text !== 'null') {
        proof = JSON.parse(text);
        break;
      }
      await delay(100);
    }
    check('页面暴露 window.__PROOF__', !!proof, pageErrors.join(' | ') || '超时');
    if (proof) {
      eq('页面渲染成功（无降级）', proof.ok, true);
      eq('页面拿到 WebGL2 上下文', proof.kind, 'webgl2');
      eq('页面 drawCalls = 2（红蓝三角形合并 + 绿 quad）', proof.stats.drawCalls, 2);
      eq('页面 triangles = 4', proof.stats.triangles, 4);
      check('页面 frameCostMs 是有限数', Number.isFinite(proof.stats.frameCostMs), fmt(proof.stats.frameCostMs));
      check('页面 frameCostMs ≥ 0', proof.stats.frameCostMs >= 0);
      check('页面打印了 drawCalls/triangles/frameCostMs',
        consoleLines.some((line) => line.includes('drawCalls=') && line.includes('triangles=') && line.includes('frameCostMs=')),
        consoleLines.join(' | '));
      check('页面没有未捕获异常', pageErrors.length === 0, pageErrors.join(' | '));
    }

    const screenshot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    const png = Buffer.from(screenshot.data, 'base64');
    const proofPath = join(ROOT, 'assets', 'webgl-proof.png');
    writeFileSync(proofPath, png);
    check('截图已写入 assets/webgl-proof.png', existsSync(proofPath));
    check('截图体积 > 1 KB（不是空白占位）', png.length > 1024, `${png.length} bytes`);

    const image = decodePng(png);
    eq('截图宽度 = 760（viewport）', image.width, 760);
    eq('截图高度 = 640（viewport）', image.height, 640);
    const red = image.sample(180, 240);
    check('红色三角形中心是红色', red.r > 180 && red.g < 80 && red.b < 80, fmt(red));
    const blue = image.sample(460, 240);
    check('蓝色三角形中心是蓝色', blue.b > 180 && blue.r < 80 && blue.g < 80, fmt(blue));
    const green = image.sample(320, 362);
    check('绿色 quad 中心是绿色', green.g > 150 && green.r < 100 && green.b < 150, fmt(green));
    const background = image.sample(10, 10);
    check('背景是深色清屏色', background.r < 40 && background.g < 40 && background.b < 40, fmt(background));
    check('左上角不是默认白色（证明确实跑了 GL）', !(background.r > 240 && background.g > 240 && background.b > 240), fmt(background));

    console.log(`  截图：${proofPath}（${image.width}×${image.height}，${png.length} bytes）`);
    if (proof) {
      console.log(`  页面 stats：drawCalls=${proof.stats.drawCalls} triangles=${proof.stats.triangles} frameCostMs=${Number(proof.stats.frameCostMs).toFixed(3)}`);
    }
  } catch (error) {
    check('headless Chrome 验证流程完成', false, error && error.message ? error.message : String(error));
  } finally {
    if (cdp) {
      try { await cdp.send('Browser.close'); } catch { /* ignore */ }
      cdp.close();
    }
    await delay(300);
    if (!child.killed) {
      try { child.kill(); } catch { /* ignore */ }
    }
    staticServer.server.close();
    try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* Windows 句柄可能还没释放 */ }
  }
}

// ────────────────────────────── main ──────────────────────────────

async function main() {
  const started = Date.now();
  console.log('自研引擎 · WebGL2 渲染核心无头测试');
  console.log(`  node ${process.version} · mock GL${WANT_BROWSER ? ' + headless Chrome' : ''} · 无第三方依赖`);

  if (!BROWSER_ONLY) {
    testGeometry();
    testDegradation();
    testInitState();
    testTextures();
    testBatching();
    testEdgeAndFrameStats();
    testUploads();
    testNoAllocations();
    testLifecycle();
    testModelSwitchRelease();
  }
  if (WANT_BROWSER) await testBrowser();

  if (!BROWSER_ONLY) {
    check(`断言总数 ≥ 120（实际 ${results.length}）`, results.length >= 120, '覆盖不足');
  }  const finalPassed = results.filter((result) => result.ok).length;
  const finalFailed = results.length - finalPassed;
  const elapsed = Date.now() - started;
  console.log('\n──────────────────────────────────────────────');
  console.log(`结果：${finalPassed} 通过 / ${finalFailed} 失败（共 ${results.length} 条断言，耗时 ${elapsed} ms）`);
  if (finalFailed === 0) {
    console.log(WANT_BROWSER
      ? '全绿：mock GL + 真实 GL（headless Chrome）链路成立 ✔'
      : '全绿：WebGL2 渲染核心在 mock GL 下的批处理/上传/降级成立 ✔');
  } else {
    console.log('存在失败断言，请查看上面 ✘ 行：');
    for (const result of results.filter((item) => !item.ok)) console.log(`  - ${result.label}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('\n测试进程异常退出：');
  console.error(error);
  process.exitCode = 1;
});
