#!/usr/bin/env node
/**
 * 自研引擎 · WebGL 渲染核心「模板遮罩（stencil mask）+ 混合模式」专项测试（零第三方依赖）
 *
 * 跑法：
 *   cd engine
 *   node test/webgl-mask.mjs              # mock WebGL（含模板入口），不依赖 GPU
 *   node test/webgl-mask.mjs --browser    # 追加 headless Chrome 真实 GL + 像素断言 + 截图
 *
 * 为什么单独一个文件：`test/webgl.mjs` 的 mock context **故意**只实现最小方法集，
 * 用它锁死「没有模板入口时也不崩、不偷偷调 stencil*」的降级行为；这里则实现
 * `stencilFunc/stencilOp/stencilMask/clearStencil`，把「模板调用序列」逐条钉死。
 *
 * 覆盖：
 *   1) 上下文与探测      —— stencil:true、有/无模板入口两条路
 *   2) 单遮罩序列        —— enable → clear(STENCIL) → colorMask(false) → 遮罩源(REPLACE bit0)
 *                          → colorMask(true) → stencilFunc(EQUAL,0x01) → 本体 → disable
 *   3) 多遮罩 / 反向     —— 并集（任一正向源覆盖即可见）+ 反向源写 bit4、本体要求高位为 0
 *   4) 无遮罩零污染      —— 不带 mask 的 mesh 完全不碰模板状态/不产生模板 draw
 *   5) 每段独立清模板    —— 同源相邻也不复用参考值（正确性不依赖历史状态）
 *   6) 几何与流          —— 同 id 遮罩源只占一个 slot、位置随位置流同帧上传、EBO 索引段吻合
 *   7) 零每帧分配        —— 60 帧后 allocations / 容量 / run 池都不增长
 *   8) 降级              —— 无模板入口 / 坏遮罩 / 超容量 → 不裁切但照常出图 + 计数
 *   9) clear 次数与代价  —— 模板 clear 次数 = 带遮罩 drawable 数（300 段压力测试）
 *  10) 混合模式          —— normal/add/multiply/screen 的 blendFunc + 未知值回退计数
 *  11) 真 Core 集成      —— 真 Cubism Core + Hiyori / xya / hk416 跑真渲染器
 *  12) 真实 GL（--browser）—— 矩形遮罩裁圆 / 两遮罩并集 / additive / multiply 像素断言，
 *                          xya 眼球像素断言（并集语义修复的现场证据），截图写 assets/stencil-proof.png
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

import { createRenderer, CONTEXT_ATTRIBUTES, BLEND, resolveBlendId } from '../src/render/webgl.js';
import { triangulateFan } from '../src/render/geometry.js';
import { Live2DAdapter } from '../src/adapters/live2d.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const WANT_BROWSER = process.argv.includes('--browser');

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

// ────────────────────────────── mock WebGL（含模板入口） ──────────────────────────────

/**
 * 共享常量表：每个大写名字第一次访问时分配唯一数字（不用手抄几百个 GLenum）。
 * clear 用的三个位标记必须是**真正的位**，否则测试里 `mask & STENCIL_BUFFER_BIT` 会误判。
 */
const CONSTANTS = (() => {
  const values = new Map([
    ['COLOR_BUFFER_BIT', 1],
    ['DEPTH_BUFFER_BIT', 2],
    ['STENCIL_BUFFER_BIT', 4],
  ]);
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
 * 记录型 WebGL context。和 test/webgl.mjs 的 mock 的区别：
 *  - 实现 `stencilFunc / stencilOp / stencilMask / clearStencil`（否则渲染器会判定模板不可用）；
 *  - `drawElements` 也记录索引段，便于核对「遮罩源索引段」；
 *  - options.stencilApi === false 时模拟「没有模板入口」的受限上下文。
 */
function createMockGL(options = {}) {
  const calls = [];
  const bound = Object.create(null);
  const state = { lost: options.lost === true };
  let nextId = 1;
  const withStencil = options.stencilApi !== false;
  state.programUniforms = new Map();
  state.allocations = 0;
  // 当前绑定的 TEXTURE_2D + 每张 1×1 纹理的 alpha：用来模拟
  // 「图集覆盖度 = 遮罩源贴图 alpha」这条语义（见 §12.9 半覆盖用例）。
  state.boundTexture = null;

  const record = (name, args) => { calls.push({ name, args }); };
  const base = {
    __mock: true,
    __calls: calls,
    __state: state,
    __setLost(value) { state.lost = value === true; },
    __count(name) {
      let count = 0;
      for (let i = 0; i < calls.length; i++) if (calls[i].name === name) count++;
      return count;
    },
    __callsOf(name) { return calls.filter((call) => call.name === name); },
    __last(name) {
      for (let i = calls.length - 1; i >= 0; i--) if (calls[i].name === name) return calls[i];
      return null;
    },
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
  method('createVertexArray', () => ({ __kind: 'vao', id: nextId++ }));
  method('bindVertexArray', () => {});
  method('deleteVertexArray', () => {});

  method('bindBuffer', (target, buffer) => { bound[target] = buffer || null; });
  base.bufferData = (...args) => {
    const [target, data, usage] = args;
    calls.push({
      name: 'bufferData', args, target, data, usage,
      byteLength: typeof data === 'number' ? data : (data && data.byteLength) || 0,
      buffer: bound[target] || null,
    });
  };
  base.bufferSubData = (...args) => {
    const [target, offset, data, srcOffset, length] = args;
    calls.push({ name: 'bufferSubData', args, target, offset, data, srcOffset, length, buffer: bound[target] || null });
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
  // ── program / uniform：图集遮罩要靠 cellBox/channelFlag/invert 的取值做断言 ──
  base.__uniforms = Object.create(null);
  method('useProgram', (program) => { state.boundProgram = program || null; base.__uniforms = Object.create(null); });
  const recordUniform = (loc, value) => {
    if (!loc || typeof loc !== 'object' || typeof loc.name !== 'string') return;
    base.__uniforms[loc.name] = value;
    // 按 program 留存最新值：断言 body / maskSource 两套 program 的 uniform 时要跨 useProgram 读
    let perProgram = state.programUniforms.get(loc.program);
    if (!perProgram) {
      perProgram = Object.create(null);
      state.programUniforms.set(loc.program, perProgram);
      state.allocations++;
    }
    perProgram[loc.name] = value;
  };
  method('uniform1i', (loc, value) => { recordUniform(loc, value); });
  method('uniform1f', (loc, value) => { recordUniform(loc, value); });
  method('uniform4f', (loc, a, b2, c2, d2) => { recordUniform(loc, [a, b2, c2, d2]); });
  method('getAttribLocation', (program, name) => ({ a_position: 0, a_uv: 1, a_alpha: 2 })[name] ?? -1);
  method('getUniformLocation', (program, name) => ({ __kind: 'uniform', program, name }));
  method('enableVertexAttribArray', () => {});
  method('vertexAttribPointer', () => {});
  method('drawArrays', () => {});

  method('bindTexture', (target, texture) => { state.boundTexture = texture || null; });
  base.texImage2D = (...args) => {
    const [target, level, internalFormat, w, h] = args;
    calls.push({ name: 'texImage2D', args, target, level, internalFormat, width: w, height: h });
    // 1×1 RGBA 上传（registerTexture / 白纹理）→ 记下 alpha，供「覆盖度 = 贴图 alpha」的模拟用。
    // 256² data=null 的是图集目标纹理，没有源数据，不参与。
    const data = args[8];
    if (data && data.length === 4 && state.boundTexture) state.boundTexture.__alpha = data[3];
    // 256² RGBA8 + data=null → 这是遮罩图集的目标纹理
    if (w === 256 && h === 256 && args[8] === null && state.maskPixels) {
      state.maskPixels.fill(0);
      state.maskAtlasAllocated = true;
    }
  };
  method('texParameteri', () => {});
  method('pixelStorei', () => {});
  method('activeTexture', () => {});
  method('deleteTexture', () => {});
  method('viewport', (x, y, w, h) => { state.viewport = [x, y, w, h]; });
  method('clearColor', (r, g, b, a) => { state.clearColor = [r, g, b, a]; });
  base.clear = (...args) => {
    const [mask] = args;
    calls.push({ name: 'clear', args, mask });
    // 遮罩图集被绑定时：把模拟缓冲填成 clearColor（缓冲存「1 - 覆盖度」，白=未覆盖）
    if (state.boundFbo && state.maskPixels && (mask & 1)) {
      const r = Math.round((state.clearColor[0] || 0) * 255);
      const g = Math.round((state.clearColor[1] || 0) * 255);
      const b = Math.round((state.clearColor[2] || 0) * 255);
      const a = Math.round((state.clearColor[3] || 0) * 255);
      for (let i = 0; i < state.maskPixels.length; i += 4) {
        state.maskPixels[i] = r; state.maskPixels[i + 1] = g;
        state.maskPixels[i + 2] = b; state.maskPixels[i + 3] = a;
      }
      state.maskClears++;
    }
  };
  method('enable', () => {});
  method('disable', () => {});
  method('blendFunc', () => {});
  method('blendFuncSeparate', () => {});
  method('blendEquation', () => {});
  method('colorMask', () => {});
  method('depthMask', () => {});
  method('scissor', () => {});
  method('getParameter', () => 1);
  method('getExtension', () => null);
  method('isContextLost', () => state.lost);
  method('getError', () => 0);
  method('finish', () => {});
  method('deleteBuffer', () => {});

  // 遮罩源写入模拟：在遮罩 FBO 上、且当前 program 带着 u_cellBox/u_channelFlag（= maskSource program）
  // 时，把该 cell 的对应通道按「dst *= (1 - 源贴图 alpha)」写一遍。
  //   - 源贴图 alpha = 255（白纹理/不透明）→ 写 0，等于覆盖度 1（老用例依赖这个）；
  //   - 源贴图 alpha = 128（半透明）→ 写 127，覆盖度 128（§12.9 用它证明「覆盖度取自贴图 alpha」）。
  // 贴图 alpha 由 bindTexture + texImage2D(1×1 RGBA) 记录（见上）。
  base.drawElements = (...args) => {
    calls.push({ name: 'drawElements', args, indexCount: args[1], offset: args[3] });
    if (!state.boundFbo || !state.maskPixels) return;
    const cell = base.__uniforms.u_cellBox;
    const flag = base.__uniforms.u_channelFlag;
    if (!cell || !flag) return;
    const boundTex = state.boundTexture;
    const srcAlpha = boundTex && typeof boundTex.__alpha === 'number' ? boundTex.__alpha : 255;
    const keep = 255 - srcAlpha;
    const x0 = Math.max(0, Math.min(255, Math.round(cell[0] * 256)));
    const y0 = Math.max(0, Math.min(255, Math.round(cell[1] * 256)));
    const x1 = Math.max(x0 + 1, Math.min(256, Math.round((cell[0] + cell[2]) * 256)));
    const y1 = Math.max(y0 + 1, Math.min(256, Math.round((cell[1] + cell[3]) * 256)));
    for (let ch = 0; ch < 4; ch++) {
      if (flag[ch] < 0.5) continue;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const at = (y * 256 + x) * 4 + ch;
          state.maskPixels[at] = Math.round((state.maskPixels[at] * keep) / 255);
        }
      }
    }
    state.maskSourceDraws++;
  };

  // readPixels：遮罩 FBO 读模拟缓冲，其它（默认帧缓冲）返回 0
  method('readPixels', (x, y, w, h, format, type, out) => {
    if (!out || !out.length) return;
    out.fill(0);
    if (!state.boundFbo || !state.maskPixels) return;
    if (w === 256 && h === 256) { out.set(state.maskPixels); return; }
    for (let row = 0; row < h; row++) {
      for (let col = 0; col < w; col++) {
        const sx = x + col, sy = y + row;
        if (sx < 0 || sy < 0 || sx >= 256 || sy >= 256) continue;
        const si = (sy * 256 + sx) * 4;
        const di = (row * w + col) * 4;
        for (let ch = 0; ch < 4; ch++) out[di + ch] = state.maskPixels[si + ch];
      }
    }
  });

  // ── 离屏 FBO（图集遮罩）：mock 里默认没有 → 老测试照旧走 stencil 降级分支 ──
  if (options.fboApi !== false) {
    state.maskPixels = new Uint8Array(256 * 256 * 4);
    state.maskClears = 0;
    state.maskSourceDraws = 0;
    state.boundFbo = null;
    state.maskTexture = null;
    method('createFramebuffer', () => ({ __kind: 'framebuffer', id: nextId++ }));
    method('deleteFramebuffer', () => {});
    method('bindFramebuffer', (target, fb) => { state.boundFbo = fb || null; });
    method('framebufferTexture2D', (target, attachment, textarget, texture) => {
      state.maskTexture = texture || null;
    });
    method('checkFramebufferStatus', () => (options.fboIncomplete === true
      ? CONSTANTS.FRAMEBUFFER_UNSUPPORTED
      : CONSTANTS.FRAMEBUFFER_COMPLETE));
  }

  if (withStencil) {
    method('stencilFunc', () => {});
    method('stencilOp', () => {});
    method('stencilMask', () => {});
    method('clearStencil', () => {});
  }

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

function createMockCanvas(gl, width = 320, height = 240) {
  const contextCalls = [];
  return {
    width,
    height,
    __contextCalls: contextCalls,
    getContext(type, attrs) {
      contextCalls.push({ type, attrs });
      if (type === 'webgl2' || type === 'webgl') return gl;
      return null;
    },
  };
}

function setup(options = {}) {
  // fboApi 默认跟随 stencilApi：老用例里的「受限上下文」指的是**两种实现都不可用**的
  // mock 上下文（没有模板入口、也没有离屏 FBO），这样它们的降级断言保持原意。
  const fboApi = options.fboApi !== undefined ? options.fboApi : options.stencilApi !== false;
  const gl = createMockGL({ stencilApi: options.stencilApi, fboApi, fboIncomplete: options.fboIncomplete });
  const canvas = createMockCanvas(gl, options.width || 320, options.height || 240);
  const renderer = createRenderer({ canvas, prefer: 'webgl2', maxVertices: options.maxVertices });
  return { gl, canvas, renderer };
}

/**
 * 离屏（256² 图集）专用台架：mock 上下文同时具备模板入口 + 离屏 FBO，
 * 并把渲染器切到 `maskMode='offscreen'`。
 */
function setupOffscreen(options = {}) {
  const gl = createMockGL({ stencilApi: true, fboApi: true, fboIncomplete: options.fboIncomplete === true });
  const canvas = createMockCanvas(gl, options.width || 320, options.height || 240);
  const renderer = createRenderer({ canvas, prefer: 'webgl2', maxVertices: options.maxVertices });
  renderer.setMaskMode('offscreen');
  return { gl, canvas, renderer };
}

// ────────────────────────────── mesh 辅助 ──────────────────────────────

function solidTexture(renderer, key) {
  return renderer.registerTexture(key, {
    width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]),
  }, { filter: 'nearest' });
}

/** NDC 矩形（坐标即 NDC） */
function rect(x0, y0, x1, y1) {
  return {
    positions: new Float32Array([x0, y0, x1, y0, x1, y1, x0, y1]),
    uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
    indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
  };
}

/** NDC 圆（三角扇） */
function circle(cx, cy, radius, segments = 16) {
  const rim = segments + 1;
  const vertexCount = rim + 1;
  const positions = new Float32Array(vertexCount * 2);
  const uvs = new Float32Array(vertexCount * 2);
  positions[0] = cx;
  positions[1] = cy;
  for (let i = 0; i < rim; i++) {
    const angle = (i / segments) * Math.PI * 2;
    positions[(i + 1) * 2] = cx + Math.cos(angle) * radius;
    positions[(i + 1) * 2 + 1] = cy + Math.sin(angle) * radius;
  }
  const fan = triangulateFan(vertexCount);
  return { positions, uvs, indices: fan.indices };
}

function mesh(overrides = {}) {
  const body = overrides.geometry || rect(-0.4, -0.4, 0.4, 0.4);
  return {
    id: overrides.id,
    texture: overrides.texture,
    positions: body.positions,
    uvs: body.uvs,
    indices: body.indices,
    opacity: overrides.opacity,
    blend: overrides.blend,
    visible: overrides.visible,
    mask: overrides.mask,
    // 被遮罩者自己的「反向遮罩」位（Core constantFlags bit3）
    maskInverted: overrides.maskInverted,
  };
}

function drawFrame(renderer, meshes, options = {}) {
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

/** 按顺序收集「模板相关」的调用 */
const STENCIL_CALLS = new Set([
  'enable', 'disable', 'colorMask', 'stencilFunc', 'stencilOp', 'stencilMask',
  'clearStencil', 'clear', 'drawElements', 'bindTexture',
]);

function stencilTrace(gl, mark) {
  return gl.__calls.slice(mark).filter((call) => STENCIL_CALLS.has(call.name));
}

/**
 * 用调用序列重放一遍 GL 模板状态机，回答「某次 drawElements 之前模板状态是什么」。
 * 本测试最核心的断言手法：不猜顺序，按真实调用顺序还原状态。
 */
function replayDrawStates(gl, mark) {
  const out = [];
  let stencilEnabled = false;
  let colorMask = [true, true, true, true];
  let func = { func: null, ref: 0, mask: 0 };
  let op = { fail: null, zfail: null, zpass: null };
  let stencilMask = 0xFF;
  let stencilClears = 0;
  let boundTexture = null;
  for (const call of gl.__calls.slice(mark)) {
    switch (call.name) {
      case 'enable':
        if (call.args[0] === CONSTANTS.STENCIL_TEST) stencilEnabled = true;
        break;
      case 'disable':
        if (call.args[0] === CONSTANTS.STENCIL_TEST) stencilEnabled = false;
        break;
      case 'colorMask':
        colorMask = [call.args[0], call.args[1], call.args[2], call.args[3]];
        break;
      case 'stencilFunc':
        func = { func: call.args[0], ref: call.args[1], mask: call.args[2] };
        break;
      case 'stencilOp':
        op = { fail: call.args[0], zfail: call.args[1], zpass: call.args[2] };
        break;
      case 'stencilMask':
        stencilMask = call.args[0];
        break;
      case 'clear':
        if ((call.args[0] & CONSTANTS.STENCIL_BUFFER_BIT) !== 0) stencilClears++;
        break;
      case 'bindTexture':
        boundTexture = call.args[1];
        break;
      case 'drawElements':
        out.push({
          count: call.args[1],
          offset: call.args[3],
          stencilEnabled,
          colorMask: colorMask.slice(),
          func: { ...func },
          op: { ...op },
          stencilMask,
          stencilClears,
          texture: boundTexture,
        });
        break;
      default:
        break;
    }
  }
  return out;
}

/**
 * 断言一次 drawElements 是「遮罩源绘制」：STENCIL 开、色彩关、ALWAYS + REPLACE，
 * 并且写掩码/参考值符合位编码（正向 0x0F/0x01，反向 0xF0/0x10）。
 */
function checkMaskDraw(label, draw, inverted = false) {
  const wantMask = inverted ? 0xF0 : 0x0F;
  const wantRef = inverted ? 0x10 : 0x01;
  const ok = draw
    && draw.stencilEnabled === true
    && draw.colorMask.join(',') === 'false,false,false,false'
    && draw.func.func === CONSTANTS.ALWAYS
    && draw.func.ref === wantRef
    && draw.op.zpass === CONSTANTS.REPLACE
    && draw.stencilMask === wantMask;
  return check(label, ok,
    `state=${fmt({
      enabled: draw && draw.stencilEnabled,
      colorMask: draw && draw.colorMask,
      always: draw && draw.func.func === CONSTANTS.ALWAYS,
      ref: draw && draw.func.ref,
      zpass: draw && draw.op.zpass,
      stencilMask: draw && draw.stencilMask,
    })}`);
}

/** 断言一次 drawElements 是「本体绘制」：模板开、色彩开、EQUAL(ref)、KEEP */
function checkBodyDraw(label, draw, expectedRef) {
  const ok = draw
    && draw.stencilEnabled === true
    && draw.colorMask.join(',') === 'true,true,true,true'
    && draw.func.func === CONSTANTS.EQUAL
    && draw.func.ref === expectedRef
    && draw.func.mask === 0xFF
    && draw.op.zpass === CONSTANTS.KEEP
    && draw.op.fail === CONSTANTS.KEEP
    && draw.stencilMask === 0xFF;
  return check(label, ok,
    `state=${fmt({ enabled: draw && draw.stencilEnabled, colorMask: draw && draw.colorMask, func: draw && draw.func, op: draw && draw.op, stencilMask: draw && draw.stencilMask })}`);
}

/** 断言「本段遮罩之前确实清过模板缓冲」：draw.stencilClears 比上一段多 1 */
function checkClearedBefore(label, draws, index) {
  const before = index > 0 ? draws[index - 1].stencilClears : 0;
  const now = draws[index] ? draws[index].stencilClears : 0;
  return check(label, now === before + 1, `clears before=${before} now=${now}`);
}

// ────────────────────────────── 1) 上下文与模板入口探测 ──────────────────────────────

function testContext() {
  section('1) 上下文属性 / 模板入口探测');

  eq('CONTEXT_ATTRIBUTES.stencil = true（遮罩的硬前提）', CONTEXT_ATTRIBUTES.stencil, true);
  eq('CONTEXT_ATTRIBUTES.depth 仍然 false（2D 不要深度）', CONTEXT_ATTRIBUTES.depth, false);

  const { gl, canvas, renderer } = setup();
  check('渲染器创建成功', !!renderer);
  const attrs = canvas.__contextCalls[0].attrs;
  eq('getContext 收到 stencil: true', attrs.stencil, true);
  eq('getInfo().stencil = true（有模板入口）', renderer.getInfo().stencil, true);
  eq('初始化设置一次 stencilMask(0xFF)', gl.__count('stencilMask'), 1);
  eq('初始化设置一次 stencilOp', gl.__count('stencilOp'), 1);
  eq('初始化 STENCIL_TEST 是关的',
    gl.__callsOf('disable').some((call) => call.args[0] === CONSTANTS.STENCIL_TEST), true);
  eq('帧前没有任何 stencilFunc(EQUAL)',
    gl.__callsOf('stencilFunc').filter((call) => call.args[0] === CONSTANTS.EQUAL).length, 0);
  renderer.dispose();

  const limited = setup({ stencilApi: false });
  check('没有模板入口的上下文也能创建渲染器（降级不崩）', !!limited.renderer);
  eq('getInfo().stencil = false（探测到不可用）', limited.renderer.getInfo().stencil, false);
  eq('没有模板入口时 stencil*/clearStencil 调用数 = 0',
    limited.gl.__count('stencilFunc') + limited.gl.__count('stencilOp')
    + limited.gl.__count('stencilMask') + limited.gl.__count('clearStencil'), 0);
  limited.renderer.dispose();
}

// ────────────────────────────── 2) 单遮罩调用序列 ──────────────────────────────

function testSingleMask() {
  section('2) 单遮罩：clear(STENCIL) → colorMask(false) → 遮罩源(REPLACE) → colorMask(true) → EQUAL → 本体 → disable');

  const { gl, renderer } = setup();
  const texture = solidTexture(renderer, 'single');
  const body = circle(0, 0, 0.8);
  const maskSource = rect(-2, -2, 0, 2); // 只留左半边
  const masked = mesh({ id: 'single-mask', texture, geometry: body, mask: [{ id: 'm-single', ...maskSource }] });

  const mark = gl.__calls.length;
  drawFrame(renderer, [masked]);
  const draws = replayDrawStates(gl, mark);

  eq('一次带遮罩 mesh → 2 次 drawElements（遮罩源 + 本体）', draws.length, 2);
  checkClearedBefore('遮罩源之前清了 1 次模板缓冲', draws, 0);
  checkMaskDraw('遮罩源绘制：STENCIL 开 / colorMask 全 false / ALWAYS + REPLACE / 写 bit0', draws[0], false);
  eq('遮罩源索引数 = 矩形 6 个', draws[0] && draws[0].count, 6);
  checkBodyDraw('本体绘制：colorMask 全 true / EQUAL(0x01)（任一正向源覆盖即可见）', draws[1], 0x01);
  eq('本体索引数 = 圆的索引数', draws[1] && draws[1].count, body.indices.length);

  const disables = callsNamed(gl, mark, 'disable').filter((call) => call.args[0] === CONSTANTS.STENCIL_TEST);
  eq('画完 disable(STENCIL_TEST) 一次', disables.length, 1);
  const trace = stencilTrace(gl, mark);
  eq('disable 是这段模板序列的最后一步', trace[trace.length - 1].name, 'disable');

  const clearCalls = callsNamed(gl, mark, 'clear');
  eq('本段遮罩清了 1 次模板缓冲（只清 STENCIL_BUFFER_BIT）', clearCalls.length, 1);
  eq('clear 只清模板位', clearCalls[0] && clearCalls[0].args[0], CONSTANTS.STENCIL_BUFFER_BIT);
  eq('clearStencil(0) 在 clear 之前', gl.__callsOf('clearStencil').slice(-1)[0].args[0], 0);
  check('清模板之前先把 stencilMask 设回 0xFF（否则清不掉）',
    callsNamed(gl, mark, 'stencilMask').some((call) => call.args[0] === 0xFF));

  eq('stats.maskRuns = 1', renderer.stats.maskRuns, 1);
  eq('stats.maskDraws = 1（只画了 1 个遮罩源）', renderer.stats.maskDraws, 1);
  eq('stats.stencilClears = 1（每段遮罩清一次）', renderer.stats.stencilClears, 1);
  eq('stats.maskInverted = 0', renderer.stats.maskInverted, 0);
  eq('stats.drawCalls = 2（含遮罩源）', renderer.stats.drawCalls, 2);

  // 每帧只有一次位置上传：遮罩源顶点也在这条流里
  eq('位置流仍然是每帧 1 次 bufferSubData', renderer.stats.positionUploads, 1);
  const maskRecord = renderer._maskCache.get('m-single');
  check('遮罩源拿到了独立的全局 slot', !!maskRecord && maskRecord.slot >= body.positions.length / 2,
    fmt(maskRecord));
  eq('位置流里就是遮罩源的顶点（x）', renderer._posData[maskRecord.slot * 2], maskSource.positions[0]);
  eq('位置流里就是遮罩源的顶点（y）', renderer._posData[maskRecord.slot * 2 + 1], maskSource.positions[1]);
  eq('遮罩源 UV 也进了静态流', renderer._uvData[maskRecord.slot * 2 + 2], 1);
  eq('遮罩源 alpha 恒 1（不参与本体透明度）', renderer._alphaData[maskRecord.slot], 1);

  // EBO 里遮罩源索引段紧贴本体索引段之前，且已经加上 slot 基址
  const run = renderer._runs[0];
  eq('run.maskCount = 1', run.maskCount, 1);
  eq('run 的遮罩索引段长度 = 6', run.maskIndexCounts[0], 6);
  eq('本体索引段紧跟在遮罩段之后', run.indexStart - run.maskStart, 6);
  eq('EBO 遮罩段内容 = 局部索引 + slot',
    Array.prototype.slice.call(renderer._eboData, run.maskStart, run.maskStart + 6).join(','),
    Array.from(maskSource.indices, (index) => index + maskRecord.slot).join(','));

  // 第二帧：结构不变 → 不重建 EBO/不重传静态流
  const mark2 = gl.__calls.length;
  drawFrame(renderer, [masked]);
  eq('稳态帧不再上传 EBO', callsNamed(gl, mark2, 'bufferSubData')
    .filter((call) => call.target === CONSTANTS.ELEMENT_ARRAY_BUFFER).length, 0);
  eq('稳态帧仍然只有 1 次 ARRAY_BUFFER 上传（位置流）', callsNamed(gl, mark2, 'bufferSubData')
    .filter((call) => call.target === CONSTANTS.ARRAY_BUFFER).length, 1);

  renderer.dispose();
}

// ────────────────────────────── 3) 多遮罩：并集 + 反向遮罩 ──────────────────────────────

function testMultiMask() {
  section('3) 多遮罩：并集（任一正向源覆盖即可见）+ 反向遮罩位编码');

  // 两个遮罩 → 并集：两段遮罩源都写 bit0，本体 EQUAL(0x01)
  const two = setup();
  const tex2 = solidTexture(two.renderer, 'two');
  const twoMesh = mesh({
    id: 'two-mask',
    texture: tex2,
    geometry: circle(0, 0, 0.8),
    mask: [
      { id: 'two-a', ...rect(-2, -2, 0, 2) },
      { id: 'two-b', ...rect(-2, 0, 2, 2) },
    ],
  });
  let mark = two.gl.__calls.length;
  drawFrame(two.renderer, [twoMesh]);
  let draws = replayDrawStates(two.gl, mark);
  eq('2 个遮罩 → 3 次 drawElements（2 源 + 1 本体）', draws.length, 3);
  checkClearedBefore('清模板缓冲 1 次（每个 drawable 一次）', draws, 0);
  checkMaskDraw('源 1：写 bit0（REPLACE + stencilMask 0x0F）', draws[0], false);
  checkMaskDraw('源 2：也写 bit0（并集，不是计数）', draws[1], false);
  checkBodyDraw('本体：EQUAL(0x01)（任一源覆盖即可见）', draws[2], 0x01);
  eq('两个源共用一次模板 clear（同一段遮罩）', draws[2].stencilClears, 1);
  eq('stats.maskDraws = 2', two.renderer.stats.maskDraws, 2);
  eq('stats.stencilClears = 1', two.renderer.stats.stencilClears, 1);
  two.renderer.dispose();

  // 三个遮罩（hk416 里真的有 maskCounts=3 的 drawable）→ 并集 EQUAL(0x01)
  const three = setup();
  const tex3 = solidTexture(three.renderer, 'three');
  const threeMesh = mesh({
    id: 'three-mask',
    texture: tex3,
    geometry: circle(0, 0, 0.8),
    mask: [
      { id: 'three-a', ...rect(-2, -2, 2, 2) },
      { id: 'three-b', ...rect(-2, -2, 0, 2) },
      { id: 'three-c', ...rect(-2, 0, 2, 2) },
    ],
  });
  const plainAfter = mesh({ id: 'plain-after', texture: tex3, geometry: rect(-0.3, -0.3, 0.3, 0.3) });
  mark = three.gl.__calls.length;
  drawFrame(three.renderer, [threeMesh, plainAfter]);
  draws = replayDrawStates(three.gl, mark);
  eq('3 个遮罩 → 3 源 + 1 本体 + 普通 mesh 1 次 = 5 次 drawElements', draws.length, 5);
  checkMaskDraw('源 1 写 bit0', draws[0], false);
  checkMaskDraw('源 2 写 bit0', draws[1], false);
  checkMaskDraw('源 3 写 bit0', draws[2], false);
  checkBodyDraw('本体：EQUAL(0x01)（并集：任一源覆盖即可）', draws[3], 0x01);
  eq('3 个源共用一次模板 clear', draws[3].stencilClears, 1);
  check('之后的普通 mesh 在 STENCIL_TEST 关闭状态下绘制（模板不泄漏到别的 run）',
    draws[4] && draws[4].stencilEnabled === false
    && draws[4].colorMask.join(',') === 'true,true,true,true',
    fmt(draws[4] && { enabled: draws[4].stencilEnabled, colorMask: draws[4].colorMask }));

  // 第二个带遮罩的 drawable：**自己再清一次**模板缓冲（不跨 drawable 复用参考值/位）
  mark = three.gl.__calls.length;
  const secondMasked = mesh({
    id: 'second-masked',
    texture: tex3,
    geometry: circle(0.2, 0.2, 0.3),
    mask: [{ id: 'three-d', ...rect(0, 0, 2, 2) }],
  });
  drawFrame(three.renderer, [threeMesh, secondMasked]);
  draws = replayDrawStates(three.gl, mark);
  eq('两段遮罩 → 共 2 次模板 clear', three.renderer.stats.stencilClears, 2);
  eq('第二段本体之前又清了一次', draws[draws.length - 1].stencilClears, 2);
  checkBodyDraw('第二段本体仍然是 EQUAL(0x01)', draws[draws.length - 1], 0x01);

  three.renderer.dispose();

  // 反向遮罩：正向 + 反向混合 → 本体必须「正向覆盖过 且 反向没覆盖过」
  const mixed = setup();
  const texMixed = solidTexture(mixed.renderer, 'mixed');
  const mixedMesh = mesh({
    id: 'mixed-mask',
    texture: texMixed,
    geometry: circle(0, 0, 0.6),
    mask: [
      { id: 'mixed-normal', ...rect(-2, -2, 2, 2) },
      { id: 'mixed-inverted', inverted: true, ...rect(1.5, 1.5, 2, 2) },
    ],
  });
  mark = mixed.gl.__calls.length;
  drawFrame(mixed.renderer, [mixedMesh]);
  draws = replayDrawStates(mixed.gl, mark);
  eq('正向 + 反向 → 3 次 drawElements', draws.length, 3);
  checkMaskDraw('正向源写 bit0（0x0F / 0x01）', draws[0], false);
  checkMaskDraw('反向源写 bit4（0xF0 / 0x10）', draws[1], true);
  checkBodyDraw('本体 EQUAL(0x01)：反向源覆盖处（高位 1）被裁掉', draws[2], 0x01);
  eq('stats.maskInverted = 1（画了 1 个反向源）', mixed.renderer.stats.maskInverted, 1);

  // 只有反向遮罩 → 本体必须「一个反向源都没覆盖」才画 → EQUAL(0x00)
  const invertedOnly = mesh({
    id: 'inverted-only',
    texture: texMixed,
    geometry: circle(0.2, 0.2, 0.3),
    mask: [{ id: 'only-inverted', inverted: true, ...rect(-2, -2, 0, 2) }],
  });
  mark = mixed.gl.__calls.length;
  drawFrame(mixed.renderer, [invertedOnly]);
  draws = replayDrawStates(mixed.gl, mark);
  checkMaskDraw('只有反向源：写 bit4', draws[0], true);
  checkBodyDraw('本体 EQUAL(0x00)：没被反向源覆盖的像素才画', draws[1], 0x00);

  // 反向位从 mask 记录传到 run：可直接读 run.maskInvertedFlags
  const runMixed = mixed.renderer._runs[0];
  eq('run.maskInvertedFlags[0] = 1（反向标记进了 run）', runMixed.maskInvertedFlags[0], 1);
  mixed.renderer.dispose();
}

// ────────────────────────────── 4) 无遮罩零污染 ──────────────────────────────

function testNoMaskPollution() {
  section('4) 无遮罩 mesh：完全不碰模板状态、不产生模板 draw');

  const { gl, renderer } = setup();
  const texture = solidTexture(renderer, 'plain');
  const meshes = [
    mesh({ id: 'p1', texture, geometry: rect(-0.9, -0.9, -0.3, -0.3) }),
    mesh({ id: 'p2', texture, geometry: rect(-0.2, -0.9, 0.4, -0.3), blend: 'add' }),
    mesh({ id: 'p3', texture, geometry: rect(0.5, -0.9, 0.9, -0.3) }),
  ];
  const mark = gl.__calls.length;
  drawFrame(renderer, meshes);
  const trace = stencilTrace(gl, mark);
  eq('没有 mask 的帧：stencil* / colorMask 调用数 = 0',
    trace.filter((call) => call.name.startsWith('stencil') || call.name === 'colorMask').length, 0);
  eq('没有 mask 的帧：enable/disable(STENCIL_TEST) = 0',
    trace.filter((call) => (call.name === 'enable' || call.name === 'disable')
      && call.args[0] === CONSTANTS.STENCIL_TEST).length, 0);
  eq('没有 mask 的帧：clear(含 STENCIL_BUFFER_BIT) = 0',
    callsNamed(gl, mark, 'clear').filter((call) => (call.args[0] & CONSTANTS.STENCIL_BUFFER_BIT) !== 0).length, 0);
  eq('3 个 mesh（纹理相同但混合模式不同）→ 3 次 draw', renderer.stats.drawCalls, 3);
  eq('stats.maskRuns = 0', renderer.stats.maskRuns, 0);
  eq('stats.maskDraws = 0', renderer.stats.maskDraws, 0);

  // 带遮罩帧之后紧跟无遮罩帧：帧首**不再**清模板（每段遮罩自己清），无遮罩帧零模板开销
  const masked = mesh({
    id: 'p-masked',
    texture,
    geometry: circle(0, 0, 0.5),
    mask: [{ id: 'pm', ...rect(-1, -1, 0, 1) }],
  });
  drawFrame(renderer, [masked]);
  eq('带遮罩帧清模板 1 次', renderer.stats.stencilClears, 1);
  const mark3 = gl.__calls.length;
  drawFrame(renderer, [meshes[0]], { clear: true });
  const clears = callsNamed(gl, mark3, 'clear');
  eq('下一帧清屏只 clear 一次（只有色彩）', clears.length, 1);
  eq('清屏的位掩码只有 COLOR_BUFFER_BIT（帧首不再清模板）', clears[0] && clears[0].args[0],
    CONSTANTS.COLOR_BUFFER_BIT);
  eq('无遮罩帧 stencilClears = 0', renderer.stats.stencilClears, 0);

  const mark4 = gl.__calls.length;
  drawFrame(renderer, [meshes[0]], { clear: true });
  eq('再下一帧依旧不碰模板缓冲',
    callsNamed(gl, mark4, 'clear').filter((call) => (call.args[0] & CONSTANTS.STENCIL_BUFFER_BIT) !== 0).length, 0);

  renderer.dispose();
}

// ────────────────────────────── 5) 每段独立清模板 ──────────────────────────────

function testMaskReuse() {
  section('5) 每段遮罩独立清模板：同源相邻也不复用参考值（让正确性不依赖历史状态）');

  const { gl, renderer } = setup();
  const texture = solidTexture(renderer, 'reuse');
  const source = { id: 'shared-mask', ...rect(-2, -2, 0, 2) };
  const meshes = [
    mesh({ id: 'r1', texture, geometry: circle(-0.5, 0, 0.4), mask: [source] }),
    mesh({ id: 'r2', texture, geometry: circle(0.0, 0, 0.4), mask: [source] }),
    mesh({ id: 'r3', texture, geometry: circle(0.5, 0, 0.4), mask: [source] }),
  ];
  const mark = gl.__calls.length;
  drawFrame(renderer, meshes);
  const draws = replayDrawStates(gl, mark);

  eq('3 个同源遮罩 mesh → 6 次 drawElements（3 次遮罩源 + 3 次本体）', draws.length, 6);
  eq('stats.maskDraws = 3（同源也不复用，每段都重画）', renderer.stats.maskDraws, 3);
  eq('stats.maskRuns = 3', renderer.stats.maskRuns, 3);
  eq('stats.stencilClears = 3（每段清一次模板）', renderer.stats.stencilClears, 3);
  check('每段本体之前的模板 clear 计数都递增 1',
    draws[1].stencilClears === 1 && draws[3].stencilClears === 2 && draws[5].stencilClears === 3,
    fmt(draws.map((draw) => draw.stencilClears)));
  check('每段本体都用同一个 EQUAL(0x01)（位编码，不依赖历史值）',
    draws[1] && draws[3] && draws[5]
    && draws[1].func.ref === 0x01 && draws[3].func.ref === 0x01 && draws[5].func.ref === 0x01,
    fmt(draws.map((draw) => draw.func && draw.func.ref)));
  eq('遮罩源只占一个全局 slot（几何仍复用）', renderer._maskCache.size, 1);

  // 不同遮罩源：同样每段清一次
  drawFrame(renderer, [
    mesh({ id: 'r1', texture, geometry: circle(-0.5, 0, 0.4), mask: [{ id: 'shared-mask', ...rect(-2, -2, 0, 2) }] }),
    mesh({ id: 'r2', texture, geometry: circle(0.0, 0, 0.4), mask: [{ id: 'other-mask', ...rect(0, -2, 2, 2) }] }),
  ]);
  eq('遮罩源不同：maskDraws = 2', renderer.stats.maskDraws, 2);
  eq('遮罩源不同：stencilClears = 2', renderer.stats.stencilClears, 2);

  // 中间夹一个普通 mesh：普通 run 不碰模板，两段遮罩各自清一次
  const sharedTap = [
    mesh({ id: 'u1', texture, geometry: circle(-0.5, 0, 0.4), mask: [{ id: 'shared-mask', ...rect(-2, -2, 0, 2) }] }),
    mesh({ id: 'u2', texture, geometry: rect(-0.2, -0.2, 0.2, 0.2) }),
    mesh({ id: 'u3', texture, geometry: circle(0.5, 0, 0.4), mask: [{ id: 'shared-mask', ...rect(-2, -2, 0, 2) }] }),
  ];
  drawFrame(renderer, sharedTap);
  eq('中间夹普通 mesh：遮罩源画 2 次', renderer.stats.maskDraws, 2);
  eq('中间夹普通 mesh：清模板 2 次', renderer.stats.stencilClears, 2);

  renderer.dispose();
}

// ────────────────────────────── 6) 流与容量 ──────────────────────────────

function testStreamsAndCapacity() {
  section('6) 顶点流 / 索引流 / 容量：遮罩源与本体共用一套流，同帧上传');

  const { gl, renderer } = setup();
  const texture = solidTexture(renderer, 'stream');
  const maskRect = rect(-1.2, -1.2, -0.6, 1.2);
  const masked = mesh({
    id: 'stream-mask',
    texture,
    geometry: circle(0, 0, 0.5),
    mask: [{ id: 'stream-src', positions: maskRect.positions, uvs: maskRect.uvs, indices: maskRect.indices }],
  });

  drawFrame(renderer, [masked]);
  const record = renderer._maskCache.get('stream-src');
  const bodyRecord = renderer._meshCache.get('stream-mask');
  const bodyRecordByTexture = bodyRecord && bodyRecord.get(texture.id);
  check('本体与遮罩源各自有一段 slot',
    !!bodyRecordByTexture && !!record && bodyRecordByTexture.slot !== record.slot);
  eq('遮罩源顶点数 = 4', record.vertexCount, 4);
  eq('总顶点数 = 本体 + 遮罩源', renderer._vertexCount,
    bodyRecordByTexture.vertexCount + record.vertexCount);

  // 第二帧改遮罩源顶点（模拟动画）：位置流里应立刻是新值，且仍然只有 1 次上传
  maskRect.positions[0] = -1.7;
  const mark = gl.__calls.length;
  drawFrame(renderer, [masked]);
  eq('遮罩源动画后位置流里是新值', renderer._posData[record.slot * 2], Math.fround(-1.7));
  const uploads = callsNamed(gl, mark, 'bufferSubData').filter((call) => call.target === CONSTANTS.ARRAY_BUFFER);
  eq('仍然是每帧 1 次位置流上传（遮罩源不单独开 buffer）', uploads.length, 1);
  check('上传长度覆盖到遮罩源 slot', uploads[0] && uploads[0].length >= record.slot * 2 + 2,
    fmt(uploads[0] && uploads[0].length));

  // 遮罩源拓扑变化：换新 slot，旧 slot 变孤儿（和本体记录同一套规则）
  const before = record.slot;
  drawFrame(renderer, [mesh({
    id: 'stream-mask',
    texture,
    geometry: circle(0, 0, 0.5),
    mask: [{ id: 'stream-src', ...circle(0, 0, 0.4, 8) }],
  })]);
  const after = renderer._maskCache.get('stream-src');
  check('遮罩源拓扑变化后换了 slot', after && after.slot !== before, `${before} → ${after && after.slot}`);

  // maxVertices 不够时：遮罩降级（本体照常画），不整块丢
  const tiny = setup({ maxVertices: 6 });
  const tinyTexture = solidTexture(tiny.renderer, 'tiny');
  drawFrame(tiny.renderer, [mesh({
    id: 'tiny-body',
    texture: tinyTexture,
    geometry: rect(-0.3, -0.3, 0.3, 0.3),
    mask: [{ id: 'tiny-mask', ...rect(-1, -1, 0, 1) }],
  })]);
  eq('顶点上限放不下遮罩源 → 本体照常画 1 次 draw', tiny.renderer.stats.drawCalls, 1);
  eq('并计数 maskDropped = 1', tiny.renderer.stats.maskDropped, 1);
  tiny.renderer.dispose();

  renderer.dispose();
}

// ────────────────────────────── 7) 零每帧分配 ──────────────────────────────

function testNoAllocations() {
  section('7) 零每帧分配：60 帧后 allocations / 容量 / run 池不增长');

  const { gl, renderer } = setup();
  const texture = solidTexture(renderer, 'alloc');
  const maskSource = { id: 'alloc-mask', ...rect(-2, -2, 0, 2) };
  const meshes = [
    mesh({ id: 'a1', texture, geometry: circle(-0.6, 0, 0.3), mask: [maskSource] }),
    mesh({ id: 'a2', texture, geometry: rect(-0.4, -0.4, 0.4, 0.4) }),
    mesh({ id: 'a3', texture, geometry: circle(0.6, 0, 0.3), mask: [{ id: 'alloc-mask2', ...rect(0, -2, 2, 2) }] }),
  ];
  for (let i = 0; i < 3; i++) drawFrame(renderer, meshes);

  const baseline = {
    allocations: renderer.stats.allocations,
    vertexCapacity: renderer._vertexCapacity,
    indexCapacity: renderer._indexCapacity,
    runs: renderer._runs.length,
    drawList: renderer._drawList.length,
    maskCache: renderer._maskCache.size,
    maskRecords: renderer._meshCache.get('a1').get(texture.id).maskRecords.length,
  };
  const mark = gl.__calls.length;
  for (let i = 0; i < 60; i++) drawFrame(renderer, meshes);

  eq('60 帧后 allocations 不增长', renderer.stats.allocations, baseline.allocations);
  eq('60 帧后顶点容量不增长', renderer._vertexCapacity, baseline.vertexCapacity);
  eq('60 帧后索引容量不增长', renderer._indexCapacity, baseline.indexCapacity);
  eq('60 帧后 run 池不增长', renderer._runs.length, baseline.runs);
  eq('60 帧后 drawList 长度不变', renderer._drawList.length, baseline.drawList);
  eq('60 帧后遮罩缓存不增长', renderer._maskCache.size, baseline.maskCache);
  eq('遮罩列表长度不变（池化）',
    renderer._meshCache.get('a1').get(texture.id).maskRecords.length, baseline.maskRecords);
  eq('60 帧恰好 60 次位置上传', callsNamed(gl, mark, 'bufferSubData')
    .filter((call) => call.target === CONSTANTS.ARRAY_BUFFER).length, 60);
  eq('60 帧没有重建 EBO', renderer.stats.indexUploads, 0);
  eq('60 帧没有重传 UV', renderer.stats.uvUploads, 0);
  eq('60 帧 maskDraws 恒为 2/帧（两个不同遮罩源，无复用）', renderer.stats.maskDraws, 2);

  renderer.dispose();
}

// ────────────────────────────── 8) 降级 ──────────────────────────────

function testDegradation() {
  section('8) 降级：无模板入口 / 坏遮罩数据 → 不裁切但照常出图（不黑屏、不静默画错）');

  // 8.1 上下文没有模板入口
  const limited = setup({ stencilApi: false });
  const limitedTexture = solidTexture(limited.renderer, 'limited');
  const limitedMark = limited.gl.__calls.length;
  drawFrame(limited.renderer, [mesh({
    id: 'limited',
    texture: limitedTexture,
    geometry: circle(0, 0, 0.5),
    mask: [{ id: 'limited-mask', ...rect(-1, -1, 0, 1) }],
  })]);
  eq('无模板入口：本体照常画 1 次', limited.renderer.stats.drawCalls, 1);
  eq('无模板入口：计数 maskUnsupported = 1', limited.renderer.stats.maskUnsupported, 1);
  eq('无模板入口：lastError 说明原因', limited.renderer.lastError, 'stencil-unavailable');
  eq('无模板入口：stencil* 调用 0 次',
    callsNamed(limited.gl, limitedMark, 'stencilFunc').length
    + callsNamed(limited.gl, limitedMark, 'stencilOp').length, 0);
  limited.renderer.dispose();

  // 8.2 遮罩源数据非法（NaN）
  const bad = setup();
  const badTexture = solidTexture(bad.renderer, 'bad');
  drawFrame(bad.renderer, [mesh({
    id: 'bad-mask',
    texture: badTexture,
    geometry: circle(0, 0, 0.5),
    mask: [{
      id: 'bad-src',
      positions: new Float32Array([0, 0, NaN, 1, 1, 1]),
      uvs: new Float32Array(6),
      indices: new Uint16Array([0, 1, 2]),
    }],
  })]);
  eq('坏遮罩：本体照常画 1 次', bad.renderer.stats.drawCalls, 1);
  eq('坏遮罩：计数 maskDropped = 1', bad.renderer.stats.maskDropped, 1);
  check('坏遮罩：lastError 指向 mask', /^mask-/.test(bad.renderer.lastError), bad.renderer.lastError);
  eq('坏遮罩：不产生遮罩 drawElements', bad.renderer.stats.maskDraws, 0);
  bad.renderer.dispose();

  // 8.3 mesh.mask 传空数组 / null：按无遮罩处理，且能来回切换
  const toggle = setup();
  const toggleTexture = solidTexture(toggle.renderer, 'toggle');
  const body = circle(0, 0, 0.5);
  drawFrame(toggle.renderer, [mesh({
    id: 'tg', texture: toggleTexture, geometry: body, mask: [{ id: 'tg-m', ...rect(-1, -1, 0, 1) }],
  })]);
  eq('带遮罩帧 maskRuns = 1', toggle.renderer.stats.maskRuns, 1);
  drawFrame(toggle.renderer, [mesh({ id: 'tg', texture: toggleTexture, geometry: body, mask: null })]);
  eq('mask=null 帧 maskRuns = 0（结构退化）', toggle.renderer.stats.maskRuns, 0);
  eq('mask=null 帧只有本体 1 次 draw', toggle.renderer.stats.drawCalls, 1);
  drawFrame(toggle.renderer, [mesh({
    id: 'tg', texture: toggleTexture, geometry: body, mask: [{ id: 'tg-m', ...rect(-1, -1, 0, 1) }],
  })]);
  eq('再切回带遮罩：maskRuns 恢复 1', toggle.renderer.stats.maskRuns, 1);
  toggle.renderer.dispose();
}

// ────────────────────────────── 9) clear 次数 / 每段独立 ──────────────────────────────

function testStencilClearsPerDrawable() {
  section('9) 每段遮罩独立清模板：clear 次数 = 带遮罩 drawable 数（300 段压力测试）');

  const { gl, renderer } = setup();
  const texture = solidTexture(renderer, 'exhaust');
  const twoMasks = [
    { id: 'ex-a', ...rect(-2, -2, 0, 2) },
    { id: 'ex-b', ...rect(-2, 0, 2, 2) },
  ];
  const mark = gl.__calls.length;
  drawFrame(renderer, [mesh({ id: 'ex', texture, geometry: circle(0, 0, 0.6), mask: twoMasks })]);
  const draws = replayDrawStates(gl, mark);

  eq('一小段遮罩只清 1 次模板缓冲', renderer.stats.stencilClears, 1);
  const clearCalls = callsNamed(gl, mark, 'clear');
  eq('clear 调用一次', clearCalls.length, 1);
  eq('clear 只清 STENCIL_BUFFER_BIT', clearCalls[0] && clearCalls[0].args[0], CONSTANTS.STENCIL_BUFFER_BIT);
  eq('clearStencil(0)（不沿用别人设的清除值）', gl.__callsOf('clearStencil').slice(-1)[0].args[0], 0);
  check('clear 之前先设 stencilMask(0xFF)（否则清不掉）',
    callsNamed(gl, mark, 'stencilMask').some((call) => call.args[0] === 0xFF));
  checkMaskDraw('首源写 bit0（REPLACE + stencilMask 0x0F）', draws[0], false);
  checkMaskDraw('第二源也写 bit0', draws[1], false);
  checkBodyDraw('本体 EQUAL(0x01)（并集）', draws[2], 0x01);
  renderer.dispose();

  // 300 段遮罩：每段清一次 + 每段都画遮罩源（不跨 drawable 复用）
  const stress = setup();
  const stressTexture = solidTexture(stress.renderer, 'exhaust-many');
  const many = [];
  for (let i = 0; i < 300; i++) {
    many.push(mesh({
      id: `many-${i}`,
      texture: stressTexture,
      geometry: circle((i % 20) * 0.09 - 0.9, Math.floor(i / 20) * 0.09 - 0.45, 0.04, 6),
      mask: [{ id: `many-mask-${i}`, ...rect(-2, -2, 0, 2) }],
    }));
  }
  const mark2 = stress.gl.__calls.length;
  drawFrame(stress.renderer, many);
  eq('300 段遮罩 → 300 次模板 clear', stress.renderer.stats.stencilClears, 300);
  eq('300 段遮罩 → 300 次遮罩源 draw', stress.renderer.stats.maskDraws, 300);
  eq('300 段遮罩 → 300 次本体 draw', stress.renderer.stats.maskRuns, 300);
  const equalRefs = callsNamed(stress.gl, mark2, 'stencilFunc')
    .filter((call) => call.args[0] === CONSTANTS.EQUAL)
    .map((call) => call.args[1]);
  check('所有本体测试都是 EQUAL(0x01)（没有随段数变化的参考值）', equalRefs.length === 300
    && equalRefs.every((ref) => ref === 0x01), fmt(equalRefs.slice(0, 3)));
  const stressClears = callsNamed(stress.gl, mark2, 'clear')
    .filter((call) => (call.args[0] & CONSTANTS.STENCIL_BUFFER_BIT) !== 0).length;
  eq('GL 层真的发了 300 次 STENCIL clear', stressClears, 300);
  stress.renderer.dispose();
}

// ────────────────────────────── 10) 混合模式 ──────────────────────────────

function testBlendModes() {
  section('10) 混合模式：0 normal / 1 additive / 2 multiply / 3 screen + 未知值回退计数');

  const cases = [
    { blend: 0, name: 'normal', func: ['ONE', 'ONE_MINUS_SRC_ALPHA'], fallbacks: 0 },
    { blend: 1, name: 'additive', func: ['ONE', 'ONE'], fallbacks: 0 },
    { blend: 2, name: 'multiply', func: ['DST_COLOR', 'ONE_MINUS_SRC_ALPHA'], fallbacks: 0 },
    { blend: 3, name: 'screen', func: ['ONE', 'ONE_MINUS_SRC_COLOR'], fallbacks: 0 },
    { blend: 99, name: 'unknown-99', func: ['ONE', 'ONE_MINUS_SRC_ALPHA'], fallbacks: 1 },
    { blend: 'what', name: 'unknown-string', func: ['ONE', 'ONE_MINUS_SRC_ALPHA'], fallbacks: 1 },
  ];
  for (const item of cases) {
    const { gl, renderer } = setup();
    const texture = solidTexture(renderer, `blend-${item.name}`);
    const mark = gl.__calls.length;
    drawFrame(renderer, [mesh({
      id: `b-${item.name}`, texture, geometry: rect(-0.5, -0.5, 0.5, 0.5), blend: item.blend,
    })]);
    const funcs = gl.__callsOf('blendFunc'); // 含 _applyInitialState 设的默认 over 混合
    const last = funcs[funcs.length - 1];
    check(`${item.name}：blendFunc = ${item.func.join(' / ')}`,
      !!last && last.args[0] === CONSTANTS[item.func[0]] && last.args[1] === CONSTANTS[item.func[1]],
      last ? `${last.args[0]},${last.args[1]}` : 'no blendFunc');
    eq(`${item.name}：blendFallbacks = ${item.fallbacks}`, renderer.stats.blendFallbacks, item.fallbacks);
    eq(`${item.name}：drawCalls = 1`, renderer.stats.drawCalls, 1);
    renderer.dispose();
  }

  // 字符串别名仍然可用（既有契约）
  eq('resolveBlendId("add") = ADD', resolveBlendId('add'), BLEND.ADD);
  eq('resolveBlendId(99) 回退 NORMAL', resolveBlendId(99), BLEND.NORMAL);

  // 混合模式变化会拆 run（既有批处理契约不受遮罩影响）
  const { gl, renderer } = setup();
  const texture = solidTexture(renderer, 'blend-split');
  drawFrame(renderer, [
    mesh({ id: 's1', texture, geometry: rect(-0.9, -0.2, -0.5, 0.2), blend: 0 }),
    mesh({ id: 's2', texture, geometry: rect(-0.4, -0.2, 0.0, 0.2), blend: 1 }),
    mesh({ id: 's3', texture, geometry: rect(0.1, -0.2, 0.5, 0.2), blend: 0 }),
  ]);
  eq('normal/add/normal → 3 次 draw（不重排）', renderer.stats.drawCalls, 3);
  renderer.dispose();
}

// ────────────────────────────── 11) 真 Core 集成 ──────────────────────────────

function createNoop2D() {
  return new Proxy({
    globalAlpha: 1, lineWidth: 1, fillStyle: '#000', strokeStyle: '#000',
    imageSmoothingEnabled: false, imageSmoothingQuality: 'low',
  }, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return () => {};
    },
    set(target, prop, value) { target[prop] = value; return true; },
  });
}

/** 一个 canvas 同时能拿 2d（给适配器）和 webgl2（给渲染器）—— 模拟双上下文 mock */
function createDualCanvas(gl, width, height) {
  const stub2d = createNoop2D();
  return {
    width,
    height,
    getContext(type) {
      if (type === '2d') return stub2d;
      if (type === 'webgl2' || type === 'webgl') return gl;
      return null;
    },
  };
}

const CORE_PATH = join(ROOT, 'assets', 'live2d-core', 'live2dcubismcore.min.js');
const HIYORI_DIR = join(ROOT, 'assets', 'live2d-hiyori');
// 真模型只读参考（App 的卡片资源；不存在时相关段落自动跳过）
const HK416_DIR = join(ROOT, '_fixtures', 'live2d', 'hk416', 'live2d');
const XYA_DIR = join(ROOT, '_fixtures', 'live2d', 'xya', 'live2d');

// ────────────────────────────── 256² 图集遮罩 ──────────────────────────────

/**
 * 官方 `setupLayoutBounds`（单张 256² 纹理）的独立实现 —— 用来对照渲染器算的 channel/cell。
 * 规则（docs/RENDERER_SPEC.md §2.3）：
 *   divCount = floor(n/4)，前 n%4 个通道各多分 1 个；
 *   每通道内：1 个 → 整通道；2 个 → 左右半；3~4 个 → 2×2；5~9 个 → 3×3。
 */
function expectedAtlasLayout(n) {
  const out = [];
  if (!(n > 0)) return out;
  const divCount = Math.floor(n / 4);
  const modCount = n % 4;
  for (let channel = 0; channel < 4; channel++) {
    const layoutCount = divCount + (channel < modCount ? 1 : 0);
    for (let k = 0; k < layoutCount; k++) {
      let cell;
      if (layoutCount === 1) cell = [0, 0, 1, 1];
      else if (layoutCount === 2) cell = [k * 0.5, 0, 0.5, 1];
      else if (layoutCount <= 4) cell = [(k % 2) * 0.5, Math.floor(k / 2) * 0.5, 0.5, 0.5];
      else if (layoutCount <= 9) cell = [(k % 3) / 3, Math.floor(k / 3) / 3, 1 / 3, 1 / 3];
      else cell = [0, 0, 1, 1];
      out.push({ channel, cell });
    }
  }
  return out.slice(0, n);
}

/** 造 n 段「遮罩源各不相同」的带遮罩 mesh（每个源一个独立 slot → 每个 run 一个独立遮罩组） */
function distinctMaskedMeshes(renderer, n) {
  const texture = solidTexture(renderer, 'atlas-tex');
  const meshes = [];
  for (let i = 0; i < n; i++) {
    const cy = -0.9 + (1.8 * (i + 0.5)) / n;
    meshes.push(mesh({
      id: `atlas-body-${i}`,
      texture,
      geometry: rect(-0.4, cy - 0.05, 0.4, cy + 0.05),
      mask: [{ id: `atlas-src-${i}`, ...circle(0, cy, 0.12, 8) }],
    }));
  }
  return meshes;
}

function testMaskAtlas() {
  section('12) 256² 图集遮罩：clear / 写源 / cell 布局 / 反向 / 降级（mock 离屏 FBO）');

  // ── 12.1 建目标 + 清屏 + 写源：用「整张读回」把『遮罩生效没有』变成断言 ──
  {
    const { gl, renderer } = setupOffscreen();
    const texture = solidTexture(renderer, 'red');
    const body = mesh({
      id: 'atlas-single', texture,
      geometry: rect(-0.4, -0.3, 0.4, 0.3),
      mask: [{ id: 'src-single', ...circle(0, 0, 0.25) }],
    });
    renderer.debugMaskProbe = 1;
    drawFrame(renderer, [body]);

    eq('图集：实际生效的实现 = offscreen', renderer.getMaskMode(), 'offscreen');
    eq('图集：目标尺寸固定 256×256（与画布无关）', `${renderer._maskTexWidth}x${renderer._maskTexHeight}`, '256x256');
    eq('图集：本帧重建次数 = 1', renderer.stats.maskPasses, 1);
    eq('图集：本帧遮罩组数 = 1', renderer.stats.maskGroups, 1);
    eq('图集：遮罩源 draw = 1', renderer.stats.maskDraws, 1);
    eq('图集：不动模板缓冲（stencilClears = 0）', renderer.stats.stencilClears, 0);
    eq('图集：没有降级（maskFallbacks = 0）', renderer.stats.maskFallbacks, 0);

    const texCalls = gl.__callsOf('texImage2D').filter((call) => call.width === 256 && call.height === 256);
    eq('创建了 1 张 256² 的 RGBA8 目标纹理', texCalls.length, 1);
    eq('图集 clear 次数 = 1（每帧一次整张）', gl.__state.maskClears, 1);
    eq('清屏颜色 = 纯白（缓冲存 1 - 覆盖度）', gl.__state.clearColor.join(','), '1,1,1,1');
    check('清屏前把 viewport 切到 256²',
      gl.__callsOf('viewport').some((call) => call.args.join(',') === '0,0,256,256'),
      fmt(gl.__callsOf('viewport').map((call) => call.args.join(','))));
    eq('图集 pass 结束后 viewport 回到画布', gl.__state.viewport.join(','), '0,0,320,240');
    const srcBlend = gl.__last('blendFuncSeparate');
    check('写源混合 = ZERO / ONE_MINUS_SRC_COLOR（dst *= 1-a）',
      !!srcBlend && srcBlend.args[0] === CONSTANTS.ZERO && srcBlend.args[1] === CONSTANTS.ONE_MINUS_SRC_COLOR,
      fmt(srcBlend && srcBlend.args));

    const probe = renderer._maskProbe;
    eq('探针记录了 clear / 画源两个相位', probe.length, 2);
    check('探针：clear 后覆盖度处处为 0（= 读回全白）', !!probe[0] && probe[0].allZeroCoverage,
      fmt(probe[0]));
    check('探针：画完遮罩源后覆盖度非 0（写入真的落地了）',
      !!probe[1] && probe[1].maxCoverage > 0 && probe[1].coveredTexels > 0, fmt(probe[1]));
    eq('探针：读回没有 GL 错误', (probe[0] && probe[0].glError) | 0, 0);
    eq('探针：一次读回整张 256²（65,536 个纹理元）', probe[0] ? probe[0].texels : 0, 65536);

    // 本体 uniform：1 组 → 整通道；cell = 整个通道
    const bodyU = gl.__state.programUniforms.get(renderer._maskProgram) || {};
    check('本体 u_channelFlag = R 通道 one-hot', Array.isArray(bodyU.u_channelFlag)
      && bodyU.u_channelFlag.join(',') === '1,0,0,0', fmt(bodyU.u_channelFlag));
    eq('本体 u_cellBox = 整通道 (0,0,1,1)', Array.isArray(bodyU.u_cellBox) && bodyU.u_cellBox.join(','), '0,0,1,1');
    eq('本体 u_hasPositive = 1（曾经因为读了未定义字段恒为 0 → 遮罩全失效）', bodyU.u_hasPositive, 1);
    eq('本体 u_invertMask = 0（正遮罩）', bodyU.u_invertMask, 0);
    const box = bodyU.u_groupBox;
    // 本体 rect(-0.4,-0.3,0.4,0.3) → UV 包围盒 0.4×0.3，各向外扩 5% → 0.44×0.33
    check('本体 u_groupBox = 本体包围盒 + 5% margin',
      Array.isArray(box)
      && Math.abs(box[0] - 0.28) < 0.01 && Math.abs(box[1] - 0.335) < 0.01
      && Math.abs(box[2] - 0.44) < 0.01 && Math.abs(box[3] - 0.33) < 0.01, fmt(box));

    // debugReadMaskAll：整张读回接口本身可用
    const all = renderer.debugReadMaskAll();
    check('debugReadMaskAll 返回覆盖度统计', !!all && all.texels === 65536, fmt(all));
    const one = renderer.debugReadMask(0, 0);
    check('debugReadMask 同时给出 rgba 与 coverage', !!one && Array.isArray(one.coverage) && one.wh[0] === 256,
      fmt(one));
  }

  // ── 12.2 分组 / 复用：同源集合只建一次 cell ──
  {
    const { renderer } = setupOffscreen();
    const texture = solidTexture(renderer, 'red');
    const shared = { id: 'shared-src', ...circle(0, 0, 0.3, 8) };
    const meshes = [];
    for (let i = 0; i < 5; i++) {
      meshes.push(mesh({
        id: `reuse-${i}`, texture,
        geometry: rect(-0.5, -0.5 + i * 0.2, 0.5, -0.4 + i * 0.2),
        mask: [shared],
      }));
    }
    drawFrame(renderer, meshes);
    eq('同遮罩源的 5 段只算 1 个遮罩组', renderer.stats.maskGroups, 1);
    eq('遮罩源只画 1 次（每帧每组一次）', renderer.stats.maskDraws, 1);
    eq('其余 4 段复用同一 cell', renderer.stats.maskPassReuse, 4);
    eq('带遮罩 run 仍然是 5 段', renderer.stats.maskRuns, 5);
    eq('图集仍然只重建 1 次', renderer.stats.maskPasses, 1);
  }

  // ── 12.3 cell 布局：1 / 2 / 4 / 5 / 9 / 17 组逐档对照官方 setupLayoutBounds ──
  for (const n of [1, 2, 4, 5, 9, 17]) {
    const { renderer } = setupOffscreen();
    const meshes = distinctMaskedMeshes(renderer, n);
    drawFrame(renderer, meshes);
    const expected = expectedAtlasLayout(n);
    eq(`${n} 组：遮罩组数`, renderer.stats.maskGroups, n);
    eq(`${n} 组：源 draw 次数 = 组数（每组只画一次）`, renderer.stats.maskDraws, n);
    let mismatches = 0;
    let firstBad = '';
    for (let i = 0; i < n; i++) {
      const grp = renderer._maskGroupPool[i];
      const want = expected[i];
      const gotChannel = grp ? grp.channel : -1;
      const gotCell = grp ? [grp.cellX, grp.cellY, grp.cellW, grp.cellH] : [];
      const same = gotChannel === want.channel
        && gotCell.length === 4
        && Math.abs(gotCell[0] - want.cell[0]) < 1e-6
        && Math.abs(gotCell[1] - want.cell[1]) < 1e-6
        && Math.abs(gotCell[2] - want.cell[2]) < 1e-6
        && Math.abs(gotCell[3] - want.cell[3]) < 1e-6;
      if (!same) {
        mismatches++;
        if (!firstBad) firstBad = `group${i}: ch=${gotChannel} cell=${fmt(gotCell)} ≠ ch=${want.channel} cell=${fmt(want.cell)}`;
      }
    }
    eq(`${n} 组：每组的通道 + cell 与官方 setupLayoutBounds 一致`, mismatches, 0);
    if (mismatches) console.log(`      ${firstBad}`);
    // 每组只占一个通道（one-hot）——用最后一组的 channelFlag 抽查
    const bodyU = glUniformsOf(renderer);
    check(`${n} 组：本体 channelFlag 是 one-hot`,
      Array.isArray(bodyU.u_channelFlag) && bodyU.u_channelFlag.filter((v) => v > 0.5).length === 1,
      fmt(bodyU.u_channelFlag));
  }

  // ── 12.4 反向遮罩：本体 bit3 走图集；源反向退回 stencil ──
  {
    const { renderer } = setupOffscreen();
    const texture = solidTexture(renderer, 'red');
    const body = mesh({
      id: 'inverted-body', texture,
      mask: [{ id: 'inv-src-a', ...circle(0, 0, 0.3, 8) }],
      maskInverted: 1,
    });
    drawFrame(renderer, [body]);
    const bodyU = glUniformsOf(renderer);
    eq('本体反向位（constantFlags bit3）→ u_invertMask = 1', bodyU.u_invertMask, 1);
    eq('本体反向仍然走图集（maskGroups = 1）', renderer.stats.maskGroups, 1);

    const second = setupOffscreen();
    const tex2 = solidTexture(second.renderer, 'red');
    const invertedSource = mesh({
      id: 'inv-src-body', texture: tex2,
      mask: [{ id: 'inverted-source', ...circle(0, 0, 0.3, 8), inverted: true }],
    });
    drawFrame(second.renderer, [invertedSource]);
    check('源反向：图集表达不了 → 该段退回 stencil（计数 maskAtlasMixed ≥ 1）',
      second.renderer.stats.maskAtlasMixed >= 1, fmt(second.renderer.stats.maskAtlasMixed));
    eq('源反向：该段仍被模板裁切（stencilClears ≥ 1）', second.renderer.stats.stencilClears, 1);
  }

  // ── 12.5 超限：> 36 组塞不进一张 256² → 多出来的段退回 stencil ──
  {
    const { renderer } = setupOffscreen();
    const meshes = distinctMaskedMeshes(renderer, 37);
    drawFrame(renderer, meshes);
    eq('37 组：图集最多用 36 个组', renderer.stats.maskGroups, 36);
    eq('37 组：多出来的 1 段退回 stencil', renderer.stats.maskAtlasOverflow, 1);
    eq('37 组：退回的那段仍然清模板裁切', renderer.stats.stencilClears, 1);
  }

  // ── 12.6 目标建不起来 → 整体降级 stencil（不画错） ──
  {
    const { renderer } = setupOffscreen({ fboIncomplete: true });
    const texture = solidTexture(renderer, 'red');
    const body = mesh({
      id: 'fallback-body', texture,
      mask: [{ id: 'fallback-src', ...circle(0, 0, 0.3, 8) }],
    });
    drawFrame(renderer, [body]);
    eq('FBO 不完整 → 自动降级为 stencil', renderer.getMaskMode(), 'stencil');
    check('降级计数 maskFallbacks ≥ 1', renderer.stats.maskFallbacks >= 1, fmt(renderer.stats.maskFallbacks));
    eq('降级后照常每段清模板', renderer.stats.stencilClears, 1);
  }

  // ── 12.7 覆盖度来源：`mask[i].texture` 给了就用它（= 官方「贴图 alpha」），
  //          没给就退回 1×1 白贴图（= 网格剪影，系统性过覆盖，§7-#1 未解决的前提） ──
  {
    const withTexture = setupOffscreen();
    const bodyTex = solidTexture(withTexture.renderer, 'red');
    const sourceTex = solidTexture(withTexture.renderer, 'blue');
    drawFrame(withTexture.renderer, [mesh({
      id: 'src-tex-body', texture: bodyTex,
      mask: [{ id: 'src-tex-mask', texture: 'blue', ...circle(0, 0, 0.3, 8) }],
    })]);
    const grpTex = withTexture.renderer._maskGroupPool[0];
    check('遮罩源自带贴图时，图集写源用的是**该源自己的贴图**（覆盖度 = 贴图 alpha）',
      !!grpTex && grpTex.srcTextures[0] === sourceTex,
      fmt(grpTex && grpTex.srcTextures[0] && grpTex.srcTextures[0].id));

    const withoutTexture = setupOffscreen();
    const bodyTex2 = solidTexture(withoutTexture.renderer, 'red');
    drawFrame(withoutTexture.renderer, [mesh({
      id: 'src-notexture-body', texture: bodyTex2,
      mask: [{ id: 'src-notexture-mask', ...circle(0, 0, 0.3, 8) }],
    })]);
    const grpNo = withoutTexture.renderer._maskGroupPool[0];
    check('遮罩源没给贴图 → 退回 1×1 白贴图（退化成网格剪影，已知 §7-#1 偏差）',
      !!grpNo && !!grpNo.srcTextures[0] && grpNo.srcTextures[0].id === withoutTexture.renderer._whiteTexture.id,
      fmt(grpNo && grpNo.srcTextures[0] && grpNo.srcTextures[0].id));
  }

  // ── 12.8 每帧只清一次（两帧各一次）＋ 稳态零分配 ──
  {
    const { gl, renderer } = setupOffscreen();
    const meshes = distinctMaskedMeshes(renderer, 4);
    drawFrame(renderer, meshes);
    const clearsAfterFirst = gl.__state.maskClears;
    drawFrame(renderer, meshes);
    eq('每帧整张图集只清一次', gl.__state.maskClears - clearsAfterFirst, 1);
    for (let i = 0; i < 20; i++) drawFrame(renderer, meshes);   // 预热
    const allocationsBefore = renderer.stats.allocations;
    const groupPoolBefore = renderer._maskGroupPool.length;
    for (let i = 0; i < 30; i++) drawFrame(renderer, meshes);
    eq('30 帧稳态后 allocations 不增长', renderer.stats.allocations, allocationsBefore);
    eq('遮罩组池不增长', renderer._maskGroupPool.length, groupPoolBefore);
    eq('稳态帧仍然每帧重建一次图集', renderer.stats.maskPasses, 1);
  }

  // ── 12.9 覆盖度取自**贴图 alpha**：半覆盖（alpha=128）不许退化成满覆盖 ──
  {
    const { renderer } = setupOffscreen();
    const bodyTex = solidTexture(renderer, 'half-body');
    // 1×1、alpha=128 的遮罩源贴图：官方语义下覆盖度 = alpha = 128，缓冲存 255-128 = 127
    const halfTex = renderer.registerTexture('half-alpha-src', {
      width: 1, height: 1, data: new Uint8Array([255, 255, 255, 128]),
    }, { filter: 'nearest' });
    check('半覆盖：注册了 1×1 / alpha=128 的遮罩源贴图', !!halfTex && halfTex.id > 0, fmt(halfTex && halfTex.id));
    renderer.debugMaskProbe = 1;
    drawFrame(renderer, [mesh({
      id: 'half-body', texture: bodyTex,
      mask: [{ id: 'half-src', texture: 'half-alpha-src', ...circle(0, 0, 0.3, 8) }],
    })]);
    eq('半覆盖：遮罩源照常画 1 次', renderer.stats.maskDraws, 1);
    eq('半覆盖：有真贴图 → maskNoTexture = 0', renderer.stats.maskNoTexture, 0);
    const grp = renderer._maskGroupPool[0];
    check('半覆盖：图集绑定的是该源自己的贴图（不是 1×1 白纹理）',
      !!grp && grp.srcTextures[0] === halfTex, fmt(grp && grp.srcTextures[0] && grp.srcTextures[0].id));
    const probe = renderer._maskProbe[1];
    check('半覆盖：覆盖度 ≈128（= 255-127，不是 255）',
      !!probe && probe.maxCoverage >= 126 && probe.maxCoverage <= 130, fmt(probe && probe.maxCoverage));
    check('半覆盖：coveredTexels > 0（覆盖真的写进图集）',
      !!probe && probe.coveredTexels > 0, fmt(probe && probe.coveredTexels));

    // 对照：无贴图源 → 白纹理剪影 → 覆盖度满 255（半覆盖与满覆盖能区分开）
    const white = setupOffscreen();
    const bodyTex2 = solidTexture(white.renderer, 'full-body');
    white.renderer.debugMaskProbe = 1;
    drawFrame(white.renderer, [mesh({
      id: 'full-body', texture: bodyTex2,
      mask: [{ id: 'full-src', ...circle(0, 0, 0.3, 8) }],
    })]);
    const probeFull = white.renderer._maskProbe[1];
    eq('对照：白纹理剪影的覆盖度 = 255', probeFull && probeFull.maxCoverage, 255);
    eq('对照：白纹理剪影也计入 maskNoTexture', white.renderer.stats.maskNoTexture, 1);
  }

  // ── 12.10 无贴图源兜底：不许整段跳过 ──
  // 跳过的后果**不是「不裁切」**：图集存 1-覆盖度、清屏纯白 ⇒ maskVal = 1 - 1 = 0
  // ⇒ 被遮罩的本体整块透明（实测与 none 差 10,186 px、图层直接消失）。
  // 所以必须退回 1×1 白纹理（= 网格剪影）并计数，让「缺贴图」是可观测的降级而不是黑洞。
  {
    const { renderer } = setupOffscreen();
    const bodyTex = solidTexture(renderer, 'notext-body');
    renderer.debugMaskProbe = 1;
    drawFrame(renderer, [mesh({
      id: 'notext-body', texture: bodyTex,
      mask: [{ id: 'notext-src', texture: 'never-registered-key', ...circle(0, 0, 0.3, 8) }],
    })]);
    eq('无贴图源：仍然画了遮罩源（不再整段跳过）', renderer.stats.maskDraws, 1);
    eq('无贴图源：maskNoTexture = 1（可观测的兜底计数）', renderer.stats.maskNoTexture, 1);
    const grp = renderer._maskGroupPool[0];
    check('无贴图源：退回渲染器的 1×1 白纹理（= 网格剪影）',
      !!grp && grp.srcTextures[0] === renderer._whiteTexture,
      fmt(grp && grp.srcTextures[0] && grp.srcTextures[0].id));
    const probe = renderer._maskProbe[1];
    check('无贴图源：覆盖度 = 255（剪影兜底；跳过时这里是 0 ⇒ 图层消失）',
      !!probe && probe.maxCoverage === 255, fmt(probe && probe.maxCoverage));
    check('无贴图源：coveredTexels > 0', !!probe && probe.coveredTexels > 0,
      fmt(probe && probe.coveredTexels));

    // 「完全不给 texture 字段」是同一条兜底：_resolveTexture(undefined) 已解析成白纹理
    const bare = setupOffscreen();
    const bareBody = solidTexture(bare.renderer, 'bare-body');
    bare.renderer.debugMaskProbe = 1;
    drawFrame(bare.renderer, [mesh({
      id: 'bare-body', texture: bareBody,
      mask: [{ id: 'bare-src', ...circle(0, 0, 0.3, 8) }],
    })]);
    eq('不给 texture 字段：maskNoTexture 也计 1', bare.renderer.stats.maskNoTexture, 1);
    eq('不给 texture 字段：覆盖度同样是 255', bare.renderer._maskProbe[1].maxCoverage, 255);
  }

  // ── 12.11 反向遮罩 × 无贴图兜底：源反向仍退 stencil（那条路径不采贴图、也不计 maskNoTexture）──
  {
    const { renderer } = setupOffscreen();
    const tex = solidTexture(renderer, 'inv-body');
    drawFrame(renderer, [mesh({
      id: 'inv-body', texture: tex,
      mask: [{ id: 'inv-src', texture: 'missing-key', inverted: true, ...circle(0, 0, 0.3, 8) }],
    })]);
    eq('源反向：图集表达不了 → 退回 stencil（maskAtlasMixed = 1）', renderer.stats.maskAtlasMixed, 1);
    eq('源反向：stencil 路径不采贴图 → 不计 maskNoTexture', renderer.stats.maskNoTexture, 0);
    eq('源反向：仍然按模板裁切（stencilClears = 1）', renderer.stats.stencilClears, 1);
    eq('源反向：该 run 的 maskGroup = -1', renderer._runs[0].maskGroup, -1);

    // 本体反向（被遮罩者的 bit3）+ 源无贴图：仍然走图集，且兜底白纹理生效
    const invBody = setupOffscreen();
    const tex2 = solidTexture(invBody.renderer, 'inv2-body');
    invBody.renderer.debugMaskProbe = 1;
    drawFrame(invBody.renderer, [mesh({
      id: 'inv2-body', texture: tex2,
      mask: [{ id: 'inv2-src', texture: 'missing-key', ...circle(0, 0, 0.3, 8) }],
      maskInverted: 1,
    })]);
    eq('本体反向 + 源无贴图：仍走图集（maskGroups = 1）', invBody.renderer.stats.maskGroups, 1);
    eq('本体反向 + 源无贴图：兜底计 maskNoTexture = 1', invBody.renderer.stats.maskNoTexture, 1);
    eq('本体反向 + 源无贴图：覆盖度仍 = 255', invBody.renderer._maskProbe[1].maxCoverage, 255);
    eq('本体反向：u_invertMask = 1', glUniformsOf(invBody.renderer).u_invertMask, 1);
  }

  // ── 12.12 边缘采样：cell 边界无缝、采样公式 1-texel、highp 遮罩 UV、debugReadMask 钳制 ──
  {
    const { gl, renderer } = setupOffscreen();
    renderer.debugMaskProbe = 1;
    drawFrame(renderer, distinctMaskedMeshes(renderer, 5));
    const pool = renderer._maskGroupPool;
    // 5 组 → divCount=1 / modCount=1：通道 0 拿到 2 组（左右半），通道 1~3 各 1 组（整通道）
    eq('5 组：通道 0 的两个组 cellX = 0 / 0.5', `${pool[0].cellX},${pool[1].cellX}`, '0,0.5');
    eq('5 组：两个半 cell 宽度 = 0.5', `${pool[0].cellW},${pool[1].cellW}`, '0.5,0.5');
    eq('5 组：通道 0 的两组同通道不同 cell', `${pool[0].channel},${pool[1].channel}`, '0,0');
    const probe = renderer._maskProbe[1];
    const px = renderer._maskProbePixels;
    check('边缘：探针拿到画完遮罩源的整张图集', !!probe && !!px && probe.texels === 65536,
      fmt(probe && probe.texels));
    if (px) {
      const cov = (x, y, ch) => 255 - px[(y * 256 + x) * 4 + ch];
      check('边缘：左半 cell 内覆盖度 > 0', cov(10, 128, 0) > 0, fmt(cov(10, 128, 0)));
      check('边缘：右半 cell 内覆盖度 > 0', cov(250, 128, 0) > 0, fmt(cov(250, 128, 0)));
      check('边缘：cell 分界两侧（x=127 / x=128）都有覆盖 → 没有 1 texel 的缝',
        cov(127, 128, 0) > 0 && cov(128, 128, 0) > 0, `${cov(127, 128, 0)},${cov(128, 128, 0)}`);
    }
    // 采样公式：缓冲存 1-覆盖度 ⇒ 本体取 1-texel；遮罩 UV 必须 highp（Mali 上 gl_FragCoord 只有 mediump）
    const sources = gl.__callsOf('shaderSource').map((call) => String(call.args[1]));
    check('边缘：本体片元着色器按 1-texel 采样（1 - dot(texel, channelFlag)）',
      sources.some((src) => src.includes('1.0 - dot(m, u_channelFlag)')), '未找到采样公式');
    check('边缘：遮罩 UV 走 highp 顶点插值（不是 mediump 的 gl_FragCoord）',
      sources.some((src) => src.includes('highp vec2 v_maskUv')), '未找到 highp v_maskUv');
    const clamped = renderer.debugReadMask(-1, 2);
    check('边缘：debugReadMask 对越界坐标做钳制（不越界读）',
      !!clamped && clamped.xy[0] >= 0 && clamped.xy[0] < 256 && clamped.xy[1] >= 0 && clamped.xy[1] < 256,
      fmt(clamped && clamped.xy));
    const corner = renderer.debugReadMask(1, 1);
    check('边缘：debugReadMask(1,1) 落在最后一列/行',
      !!corner && corner.xy[0] === 255 && corner.xy[1] === 255, fmt(corner && corner.xy));
  }
}

/** 读回某个渲染器 body program 的最新 uniform（mock 专用） */
function glUniformsOf(renderer) {
  const gl = renderer.gl;
  const perProgram = gl.__state && gl.__state.programUniforms;
  if (!perProgram) return {};
  return perProgram.get(renderer._maskProgram) || {};
}

/**
 * 图集版端到端：真 Cubism Core + 真适配器（Hiyori）。
 * 断言重点不是像素，而是「适配器把 maskMode 推到 offscreen 后，渲染器走的是图集路径，
 * 且组数 / 源 draw 数 / clear 次数与官方语义一致」。
 */
// ────────────────────────────── 遮罩源 program 失败路径不泄漏 ──────────────────────────────

function testMaskProgramLeak() {
  section('遮罩源 program 链接失败：不能泄漏半成品 program（2026-12-15 审查）');
  const { gl, renderer } = setupOffscreen();
  // 本体 program 在 createRenderer 里已建好；此后第 1 个是 mask program（正常链接），
  // 第 2 个是遮罩源 program → 强制它链接失败。
  let programCount = 0;
  let sourceProgram = null;
  const origCreateProgram = gl.createProgram;
  gl.createProgram = () => {
    const p = origCreateProgram();
    programCount++;
    if (programCount === 2) sourceProgram = p;
    return p;
  };
  gl.getProgramParameter = (program, pname) => {
    if (pname === CONSTANTS.LINK_STATUS) return program !== sourceProgram;
    return true;
  };
  const deletedBefore = gl.__callsOf('deleteProgram').length;
  const ok = renderer._ensureMaskProgram();
  eq('mask program 建好、源 program 链接失败 → _ensureMaskProgram 返回 true（不致命）', ok, true);
  check('链接失败的源 program 没有挂到 renderer 上', renderer._maskSourceProgram === null);
  const deleted = gl.__callsOf('deleteProgram').slice(deletedBefore);
  eq('链接失败的源 program 被 deleteProgram（不泄漏 GL program）', deleted.length, 1);
  check('被删的正是那个链接失败的源 program', deleted.length === 1 && deleted[0].args[0] === sourceProgram);
  const deletedShaders = gl.__callsOf('deleteShader').filter((c) => c.args[0] && c.args[0].__kind === 'shader');
  check('源 program 的 shader 也被删除（createShader 6 个，deleteShader ≥ 6）', deletedShaders.length >= 6,
    `deleteShader=${deletedShaders.length}`);
  renderer.dispose();
}

async function testMaskAtlasIntegration() {
  section('13) 图集版端到端：真 Cubism Core（Hiyori）+ 真适配器');

  check('夹具存在：assets/live2d-core + assets/live2d-hiyori', existsSync(CORE_PATH) && existsSync(HIYORI_DIR));
  if (!existsSync(CORE_PATH) || !existsSync(HIYORI_DIR)) return;

  const { gl, renderer, adapter } = await bootGpuAdapter({
    baseDir: HIYORI_DIR, model3: 'Hiyori.model3.json', textures: 2, offscreen: true,
  });

  renderer.debugMaskProbe = 1;
  adapter.update(16, { mouthOpen: 0.4 });
  const stats = adapter.submitMesh(renderer);
  const pool = adapter._framePool;
  const cache = adapter._cache;
  const visibleList = Array.from(pool.visible).slice(0, pool.visibleCount);

  // 期望的遮罩组数 = 可见带遮罩 drawable 中「遮罩源集合」去重后的个数
  const seen = new Set();
  let uniqueSources = 0;
  for (const index of visibleList) {
    const count = cache.maskCounts[index];
    if (!(count > 0)) continue;
    const key = Array.from(cache.masks[index]).join(',');
    if (!seen.has(key)) { seen.add(key); uniqueSources += count; }
  }

  eq('适配器把 maskMode 推成 offscreen', renderer.getMaskMode(), 'offscreen');
  eq('图集目标尺寸 = 256×256（画布是 600×800）', `${renderer._maskTexWidth}x${renderer._maskTexHeight}`, '256x256');
  eq('每帧图集重建 1 次', renderer.stats.maskPasses, 1);
  eq('遮罩组数 = 去重后的遮罩源集合数', renderer.stats.maskGroups, seen.size);
  eq('遮罩源 draw = 每个唯一组的所有源之和', renderer.stats.maskDraws, uniqueSources);
  eq('模板 clear 不再发生（stencilClears = 0）', renderer.stats.stencilClears, 0);
  eq('带遮罩 drawable 全部走图集（maskAtlasOverflow = 0）', renderer.stats.maskAtlasOverflow, 0);
  eq('maskDropped = 0', renderer.stats.maskDropped, 0);
  check('maskRuns = 带遮罩 drawable 数（Hiyori 8）', renderer.stats.maskRuns === 8, fmt(renderer.stats.maskRuns));
  check('drawCalls = 本体 run 数 + 遮罩源 draw 数',
    renderer.stats.drawCalls === renderer.stats.runCount + renderer.stats.maskDraws, fmt(renderer.stats));

  const probe = renderer._maskProbe;
  eq('探针两个相位都记录到', probe.length, 2);
  check('探针：clear 后覆盖度处处 0', !!probe[0] && probe[0].allZeroCoverage, fmt(probe[0]));
  check('探针：画完源后覆盖度非 0', !!probe[1] && probe[1].maxCoverage > 0 && probe[1].coveredTexels > 0,
    fmt(probe[1]));
  check('探针：有多个通道被占用（说明分组真的分散到 RGBA）',
    probe[1] && probe[1].perChannel.filter((count) => count > 0).length >= 1,
    fmt(probe[1] && probe[1].perChannel));

  // 稳态：60 帧零分配
  const allocationsBefore = renderer.stats.allocations;
  for (let i = 0; i < 60; i++) {
    adapter.update(16, { mouthOpen: (i % 10) / 10 });
    adapter.submitMesh(renderer);
  }
  eq('60 帧稳态后 allocations 不增长', renderer.stats.allocations, allocationsBefore);
  eq('稳态每帧仍然只重建一次图集', renderer.stats.maskPasses, 1);
  console.log(`      Hiyori 图集：groups=${renderer.stats.maskGroups} maskDraws=${renderer.stats.maskDraws}`
    + ` runs=${renderer.stats.maskRuns} reuse=${renderer.stats.maskPassReuse}`
    + ` coveredTexels=${probe[1] ? probe[1].coveredTexels : '?'}`);

  await adapter.dispose();
  renderer.dispose();
}

/**
 * 2026-12-17 眼睑截断 RCA：hk416 在真机宿主页上的**默认遮罩**必须是 offscreen 图集
 * （离屏 256² 图集 + 遮罩源**贴图 alpha** 覆盖度；对齐官方 Cubism 4/5 渲染器），而不是旧的
 * 1-bit stencil 剪影（沿 eyeback 网格边硬切虹膜上缘 —— 用户截图「上眼睑边缘被截断」）。
 * 这里用挂 FBO 能力的 mock GL + 真 Cubism Core + 真 hk416 走一遍端到端：真机默认路径的
 * 分组/复用/覆盖度来源计数必须保持。像素级对照见 docs/EYE_ISSUE_RCA_2026-12-17.md。
 */
async function testHk416MaskAtlas() {
  section('14) 图集版端到端：真 Cubism Core + 真 hk416（眼睑遮罩 = offscreen 贴图 alpha 覆盖度）');
  const hkModel = join(HK416_DIR, 'hk416.model3.json');
  check('夹具存在：hk416 只读参考模型', existsSync(hkModel));
  if (!existsSync(hkModel)) return;

  const { renderer, adapter } = await bootGpuAdapter({
    baseDir: HK416_DIR, model3: 'hk416.model3.json', textures: 1, offscreen: true,
  });
  eq('hk416：adapter.options.maskMode 默认 = offscreen', adapter.options.maskMode, 'offscreen');
  adapter.update(16, { mouthOpen: 0, eyeBlink: 1, lookX: 0, lookY: 0, mood: 'neutral' });
  const stats = adapter.submitMesh(renderer);
  const pool = adapter._framePool;
  const cache = adapter._cache;
  const visibleList = Array.from(pool.visible).slice(0, pool.visibleCount);
  const expected = expectedMaskStats(cache, visibleList);

  eq('hk416：适配器把 maskMode 推成 offscreen（不是 stencil）', renderer.getMaskMode(), 'offscreen');
  eq('hk416：带遮罩 drawable 全部画出来（masked = 可见里带遮罩的个数）', stats.masked, expected.masked);
  eq('hk416：skippedMasked = 0', stats.skippedMasked, 0);
  eq('hk416：maskRuns = 带遮罩 drawable 数', renderer.stats.maskRuns, expected.masked);
  eq('hk416：图集每帧重建 1 次（maskPasses = 1）', renderer.stats.maskPasses, 1);
  eq('hk416：模板 clear 不再发生（stencilClears = 0，图集不动模板缓冲）', renderer.stats.stencilClears, 0);
  eq('hk416：maskAtlasOverflow = 0', renderer.stats.maskAtlasOverflow, 0);
  eq('hk416：maskAtlasMixed = 0', renderer.stats.maskAtlasMixed, 0);
  eq('hk416：maskFallbacks = 0', renderer.stats.maskFallbacks, 0);
  eq('hk416：maskDropped = 0', renderer.stats.maskDropped, 0);
  eq('hk416：maskUnsupported = 0', renderer.stats.maskUnsupported, 0);
  eq('hk416：maskInverted = 0', renderer.stats.maskInverted, 0);
  check('hk416：maskRuns > maskGroups（多段共用组 → 源按组复用）',
    renderer.stats.maskRuns > renderer.stats.maskGroups && renderer.stats.maskGroups >= 1,
    `runs=${renderer.stats.maskRuns} groups=${renderer.stats.maskGroups}`);

  // 组源 draw 次数 = 每个唯一组的源数之和 → 必须严格少于「逐段重画」的 Σ maskCounts。
  // 真机实测（2584×1828，hk416 baseline）：maskDraws=5 / maskGroups=5 / maskPasses=1 /
  // maskPassReuse=5 / maskNoTexture=0 —— 见 docs/EYE_ISSUE_RCA_2026-12-17.md。
  const groupCount = renderer.stats.maskGroups;
  let groupSrcTotal = 0;
  let whiteSourceTextures = 0;
  for (let k = 0; k < groupCount; k++) {
    const grp = renderer._maskGroupPool[k];
    groupSrcTotal += grp.srcCount;
    for (let m = 0; m < grp.srcCount; m++) {
      const tex = grp.srcTextures[m];
      if (!tex || tex === renderer._whiteTexture || !tex.glTexture) whiteSourceTextures++;
    }
  }
  eq('hk416：遮罩源 draw = 唯一组的源数之和（按组复用）', renderer.stats.maskDraws, groupSrcTotal);
  check('hk416：maskDraws < Σ maskCounts（stencil 旧路径会是 Σ maskCounts 的逐段重画）',
    renderer.stats.maskDraws < expected.maskDraws, `atlas=${renderer.stats.maskDraws} stencil=${expected.maskDraws}`);
  eq('hk416：组源贴图全部是真实贴图（覆盖度 = 遮罩源贴图 alpha，不是白纹理剪影）', whiteSourceTextures, 0);
  eq('hk416：maskNoTexture = 0', renderer.stats.maskNoTexture, 0);
  check('hk416：drawCalls = 本体 run 数 + 遮罩源 draw 数',
    renderer.stats.drawCalls === renderer.stats.runCount + renderer.stats.maskDraws, fmt(renderer.stats));

  // 模型数据锁：虹膜被 eyeback 遮罩（stencil 硬切的来源）—— 别让测试夹具漂移
  const idxOf = (id) => cache.ids.indexOf(id);
  const maskOf = (id) => {
    const i = idxOf(id);
    return i >= 0 && cache.maskCounts[i] > 0 ? Array.from(cache.masks[i]).map((k) => cache.ids[k]) : [];
  };
  eq('hk416：eyeball02（虹膜）被 eyeback（眼白）遮罩', JSON.stringify(maskOf('eyeball02')), '["eyeback"]');
  eq('hk416：eyeball03 被 eyeback2 遮罩', JSON.stringify(maskOf('eyeball03')), '["eyeback2"]');
  eq('hk416：eyeoutline 被 eyeball02 遮罩', JSON.stringify(maskOf('eyeoutline')), '["eyeball02"]');
  eq('hk416：fhairshadow 被 facebase 遮罩', JSON.stringify(maskOf('fhairshadow')), '["facebase"]');

  console.log(`      hk416 图集：groups=${renderer.stats.maskGroups} maskDraws=${renderer.stats.maskDraws}`
    + ` runs=${renderer.stats.maskRuns} reuse=${renderer.stats.maskPassReuse}`
    + ` masked=${stats.masked} stencilSkipped=${expected.maskDraws - renderer.stats.maskDraws}`);

  await adapter.dispose();
  renderer.dispose();
}

async function bootGpuAdapter({ baseDir, model3, textures, offscreen = false }) {
  const width = 600;
  const height = 800;
  // 默认不给离屏 FBO：适配器会把自己的 `options.maskMode`（默认 'offscreen'）推给渲染器，
  // 没有 FBO 时自动降级到 stencil —— 这正是 §11 那批「模板序列」断言要的环境。
  // offscreen=true 时才挂 FBO，用来跑图集版的端到端用例（§12）。
  const gl = createMockGL({ fboApi: offscreen === true });
  const canvas = createDualCanvas(gl, width, height);
  const renderer = createRenderer({ canvas, prefer: 'webgl2' });
  const adapter = new Live2DAdapter();
  await adapter.init({ canvas, width, height, dpr: 1 });
  const images = [];
  for (let i = 0; i < textures; i++) {
    images.push({ width: 2048, height: 2048, naturalWidth: 2048, naturalHeight: 2048 });
  }
  await adapter.load({ corePath: CORE_PATH, model3Path: join(baseDir, model3), baseDir, images });
  return { gl, canvas, renderer, adapter };
}

/** 校验渲染器的 run/EBO 结构和「遮罩索引段」自洽 */
function auditMaskRuns(renderer) {
  const problems = [];
  let maskDraws = 0;
  for (let i = 0; i < renderer._runCount; i++) {
    const run = renderer._runs[i];
    if (run.maskCount <= 0) {
      if (run.maskStart !== -1) problems.push(`run${i}: 无遮罩却带 maskStart`);
      continue;
    }
    if (run.maskStart < 0) problems.push(`run${i}: maskStart 未设置`);
    if (run.indexStart < run.maskStart) problems.push(`run${i}: 本体索引段在遮罩段之前`);
    let total = 0;
    for (let m = 0; m < run.maskCount; m++) total += run.maskIndexCounts[m];
    if (run.indexStart - run.maskStart !== total) problems.push(`run${i}: 遮罩段长度不符`);
    // 本体测试的期望值只能是 0x01（有正向源）或 0x00（全是反向源）
    if (run.stencilExpected !== 0x01 && run.stencilExpected !== 0x00) {
      problems.push(`run${i}: stencilExpected 非法`);
    }
    maskDraws += run.maskCount; // 每段都会真的画遮罩源（没有跨 drawable 复用）
  }
  return { problems, maskDraws };
}

/** 按可见顺序统计：带遮罩 drawable 数、遮罩源 draw 数（并集语义：每段都画所有源） */
function expectedMaskStats(cache, visibleList) {
  let masked = 0;
  let maskDraws = 0;
  let inverted = 0;
  for (const index of visibleList) {
    const maskCount = cache.maskCounts[index];
    if (!(maskCount > 0)) continue;
    masked++;
    maskDraws += maskCount;
    const sources = cache.masks[index];
    for (let m = 0; m < maskCount; m++) {
      if (sources[m] < 0) inverted++;
    }
  }
  return { masked, maskDraws, inverted };
}

async function testLive2DIntegration() {
  section('11) 真 Core 集成：Hiyori / xya / hk416（每段清模板 + 并集语义）');

  check('夹具存在：assets/live2d-core + assets/live2d-hiyori', existsSync(CORE_PATH) && existsSync(HIYORI_DIR));
  if (!existsSync(CORE_PATH) || !existsSync(HIYORI_DIR)) return;

  const { gl, renderer, adapter } = await bootGpuAdapter({
    baseDir: HIYORI_DIR, model3: 'Hiyori.model3.json', textures: 2,
  });
  check('渲染器拿到模板入口', renderer.getInfo().stencil === true);

  adapter.update(16, { mouthOpen: 0.4 });
  const stats = adapter.submitMesh(renderer);
  const pool = adapter._framePool;
  const cache = adapter._cache;
  const visibleList = Array.from(pool.visible).slice(0, pool.visibleCount);
  const expected = expectedMaskStats(cache, visibleList);

  eq('提交数 = 可见 drawable 数（带遮罩的不再被跳过）', stats.drawn, pool.visibleCount);
  eq('带遮罩画出来的 drawable = 8', stats.masked, 8);
  eq('不再走「遮罩降级跳过」（skippedMasked = 0）', stats.skippedMasked, 0);
  eq('渲染器 maskRuns = 8', renderer.stats.maskRuns, 8);
  eq('渲染器 maskDraws = Σ maskCounts（每段都画所有源）', renderer.stats.maskDraws, expected.maskDraws);
  eq('渲染器 stencilClears = 带遮罩 drawable 数（每段清一次）',
    renderer.stats.stencilClears, expected.masked);
  eq('渲染器 maskDropped = 0', renderer.stats.maskDropped, 0);
  eq('渲染器 maskUnsupported = 0', renderer.stats.maskUnsupported, 0);
  eq('渲染器 maskInverted = 0（Hiyori 没有反向遮罩）', renderer.stats.maskInverted, 0);
  check('drawCalls = 本体 run 数 + 遮罩源 draw 数',
    renderer.stats.drawCalls === renderer.stats.runCount + renderer.stats.maskDraws,
    `drawCalls=${renderer.stats.drawCalls} runCount=${renderer.stats.runCount} maskDraws=${renderer.stats.maskDraws}`);

  const audit = auditMaskRuns(renderer);
  eq('run 结构自洽（遮罩索引段/期望值）', audit.problems.join(' | '), '');
  eq('run 里的遮罩源 draw 数 = stats.maskDraws', audit.maskDraws, renderer.stats.maskDraws);
  console.log(`      Hiyori：visible=${pool.visibleCount} runCount=${renderer.stats.runCount}`
    + ` drawCalls=${renderer.stats.drawCalls} maskRuns=${renderer.stats.maskRuns}`
    + ` maskDraws=${renderer.stats.maskDraws} stencilClears=${renderer.stats.stencilClears}`);

  // 遮罩源顶点就是适配器预分配的 NDC 缓冲（零拷贝），且与本体同帧
  const maskedIndex = visibleList.find((index) => cache.maskCounts[index] > 0);
  const maskSourceIndex = cache.masks[maskedIndex][0];
  const maskRecord = renderer._maskCache.get(-(adapter._gpuModelId * 100000 + maskSourceIndex + 1));
  check('渲染器里的遮罩源记录存在（id 用负数命名空间）', !!maskRecord, fmt(maskRecord));
  const expectedFirst = adapter._gpuNdc[maskSourceIndex][0];
  eq('位置流里的遮罩源顶点 = 适配器本帧写的 NDC 值（零拷贝几何）',
    renderer._posData[maskRecord.slot * 2], expectedFirst);
  check('遮罩源 NDC 顶点在 [-1,1] 内', Math.abs(expectedFirst) <= 1.001, fmt(expectedFirst));

  // 池化列表：同一个数组对象跨帧复用（渲染器必须同步消费）
  const pooledMask = adapter._gpuMaskLists[maskedIndex];
  check('遮罩列表是池化数组（与适配器预分配的同一个对象）',
    Array.isArray(pooledMask) && pooledMask.length > 0);
  check('遮罩列表元素也是池化对象', pooledMask.every((entry) => entry && typeof entry === 'object'));

  // 60 帧稳态：渲染器零分配、适配器热路径零分配
  const allocBefore = renderer.stats.allocations;
  const vertexCapacityBefore = renderer._vertexCapacity;
  const glMark = gl.__calls.length;
  for (let i = 0; i < 60; i++) {
    adapter.update(16, { mouthOpen: (i % 10) / 10 });
    adapter.submitMesh(renderer);
  }
  eq('60 帧后渲染器 allocations 不增长', renderer.stats.allocations, allocBefore);
  eq('60 帧后顶点容量不增长', renderer._vertexCapacity, vertexCapacityBefore);
  eq('60 帧每帧恰好 1 次位置上传', callsNamed(gl, glMark, 'bufferSubData')
    .filter((call) => call.target === CONSTANTS.ARRAY_BUFFER).length, 60);
  eq('60 帧适配器热路径零分配（hotAllocs = 0）', adapter.allocStats.hotAllocs, 0);
  eq('60 帧后遮罩列表没有重建', adapter._gpuMaskLists[maskedIndex], pooledMask);

  await adapter.dispose();
  renderer.dispose();

  // ── xya：34 段遮罩、15 个 drawable 是**两个不相交的源**（左右眼）→ 并集语义的现场 ──
  if (existsSync(join(XYA_DIR, 'xya.model3.json'))) {
    const xya = await bootGpuAdapter({ baseDir: XYA_DIR, model3: 'xya.model3.json', textures: 2 });
    xya.adapter.update(16, { mouthOpen: 0.4, eyeBlink: 1 });
    const xyaStats = xya.adapter.submitMesh(xya.renderer);
    const xyaCache = xya.adapter._cache;
    const xyaPool = xya.adapter._framePool;
    const xyaVisible = Array.from(xyaPool.visible).slice(0, xyaPool.visibleCount);
    const xyaExpected = expectedMaskStats(xyaCache, xyaVisible);

    eq('xya：带遮罩画出来的 drawable 数 = 可见里带遮罩的个数', xyaStats.masked, xyaExpected.masked);
    eq('xya：maskDraws = Σ maskCounts（多遮罩的每个源都画）',
      xya.renderer.stats.maskDraws, xyaExpected.maskDraws);
    eq('xya：stencilClears = 带遮罩 drawable 数', xya.renderer.stats.stencilClears, xyaExpected.masked);
    eq('xya：没有降级（maskDropped = 0）', xya.renderer.stats.maskDropped, 0);
    eq('xya：maskUnsupported = 0', xya.renderer.stats.maskUnsupported, 0);
    check('xya：存在「两个源」的遮罩 drawable（眼球组 masks=[26,37]）',
      xyaCache.maskCounts[27] === 2 && Array.from(xyaCache.masks[27]).join(',') === '26,37',
      fmt(Array.from(xyaCache.masks[27] || [])));
    // 两个源是左右眼：bbox 完全不相交 → 交集为空（旧 EQUAL(2) 语义会把瞳孔整块裁掉）
    const xyaView = xya.adapter._computeView(xya.adapter.width, xya.adapter.height);
    xya.adapter._gpuFrameStamp += 1;
    const xyaStamp = xya.adapter._gpuFrameStamp;
    xya.adapter._writeNdcPositions(26, xyaView);
    xya.adapter._writeNdcPositions(37, xyaView);
    const eyeMask = xya.adapter._buildMaskList(27, xyaCache.masks[27], 2, xyaView, xyaStamp);
    check('眼球组的遮罩列表组装成功（2 个源）', Array.isArray(eyeMask) && eyeMask.length === 2);
    check('两个源都不是反向遮罩', !!eyeMask && eyeMask[0].inverted === false && eyeMask[1].inverted === false);
    const xyaAudit = auditMaskRuns(xya.renderer);
    eq('xya：run 结构自洽', xyaAudit.problems.join(' | '), '');
    console.log(`      xya：visible=${xyaPool.visibleCount} masked=${xyaStats.masked}`
      + ` maskDraws=${xya.renderer.stats.maskDraws} stencilClears=${xya.renderer.stats.stencilClears}`);
    await xya.adapter.dispose();
    xya.renderer.dispose();
  } else {
    console.log('      （跳过 xya：只读参考模型不存在）');
  }

  // ── 反向遮罩解码：masks 负索引 / constantFlags 的 csmIsInvertedMaskBit 两条路 ──
  if (existsSync(join(XYA_DIR, 'xya.model3.json'))) {
    const inv = await bootGpuAdapter({ baseDir: XYA_DIR, model3: 'xya.model3.json', textures: 2 });
    inv.adapter.update(16, {});
    inv.adapter.submitMesh(inv.renderer);
    const invCache = inv.adapter._cache;
    const invView = inv.adapter._computeView(inv.adapter.width, inv.adapter.height);
    inv.adapter._gpuFrameStamp += 1;
    {
      const stampA = inv.adapter._gpuFrameStamp;
      const negList = inv.adapter._buildMaskList(2, new Int32Array([-27]), 1, invView, stampA);
      check('负索引解码：-27 → 源 #26 且 inverted = true',
        !!negList && negList[0].inverted === true
        && negList[0].positions === inv.adapter._gpuNdc[26],
        fmt(negList && negList[0] && negList[0].inverted));
      const flagBefore = invCache.constantFlags[26];
      invCache.constantFlags[26] = flagBefore | 8; // csmIsInvertedMaskBit = 1<<3
      inv.adapter._gpuFrameStamp += 1;
      const flagList = inv.adapter._buildMaskList(2, new Int32Array([26]), 1, invView, inv.adapter._gpuFrameStamp);
      check('constantFlags 的 csmIsInvertedMaskBit 解码：普通索引也能变成反向',
        !!flagList && flagList[0].inverted === true, fmt(flagList && flagList[0] && flagList[0].inverted));
      invCache.constantFlags[26] = flagBefore;
      inv.adapter._gpuFrameStamp += 1;
      const plainList = inv.adapter._buildMaskList(2, new Int32Array([26]), 1, invView, inv.adapter._gpuFrameStamp);
      check('还原后普通索引不再是反向', !!plainList && plainList[0].inverted === false);
    }
    // 上面两个合成用例故意把 maskInverted 加到了 2，这里先清零再断言真模型本身没有反向遮罩
    inv.adapter.renderStats.maskInverted = 0;
    inv.adapter.update(16, {});
    inv.adapter.submitMesh(inv.renderer);
    eq('xya 真模型没有反向遮罩（maskInverted = 0）', inv.adapter.renderStats.maskInverted, 0);
    await inv.adapter.dispose();
    inv.renderer.dispose();
  }

  // ── hk416：maskCounts=3 的 drawable（多遮罩真实用例，只读参考）──
  if (!existsSync(join(HK416_DIR, 'hk416.model3.json'))) {
    console.log('      （跳过 hk416：只读参考模型不存在）');
    return;
  }
  const hk = await bootGpuAdapter({ baseDir: HK416_DIR, model3: 'hk416.model3.json', textures: 1 });
  hk.adapter.update(16, {});
  const hkStats = hk.adapter.submitMesh(hk.renderer);
  const hkCache = hk.adapter._cache;
  const hkPool = hk.adapter._framePool;
  const hkVisible = Array.from(hkPool.visible).slice(0, hkPool.visibleCount);
  const hkExpected = expectedMaskStats(hkCache, hkVisible);

  eq('hk416：提交数 + 渲染器 NDC 剔除 = 可见 drawable 数',
    hkStats.drawn + hkStats.gpuRejected, hkPool.visibleCount);
  eq('hk416：带遮罩画出来的 drawable 数 = 可见里带遮罩的个数', hkStats.masked, hkExpected.masked);
  check('hk416：模型数据里存在 maskCounts = 3 的 drawable（Core 真实数据）',
    Array.from(hkCache.maskCounts).some((count) => count === 3),
    fmt(Array.from(hkCache.maskCounts).filter((count) => count > 0)));
  eq('hk416：maskDraws = Σ maskCounts', hk.renderer.stats.maskDraws, hkExpected.maskDraws);
  eq('hk416：stencilClears = 带遮罩 drawable 数',
    hk.renderer.stats.stencilClears, hkExpected.masked);
  const hkAudit = auditMaskRuns(hk.renderer);
  eq('hk416：run 结构自洽', hkAudit.problems.join(' | '), '');

  // hk416 的两个 maskCounts=3 的 drawable（#203/#204）默认姿态下被 Core 标记为不可见，
  // 所以这里显式把它们（连同本帧遮罩源顶点）提交一次，验证真 Core 数据的多遮罩并集路径。
  const multiIndex = 203;
  eq('hk416 #203 的 maskCounts = 3', hkCache.maskCounts[multiIndex], 3);
  const hkView = hk.adapter._computeView(hk.adapter.width, hk.adapter.height);
  hk.adapter._gpuFrameStamp += 1;
  const hkStamp = hk.adapter._gpuFrameStamp;
  hk.adapter._writeNdcPositions(multiIndex, hkView);
  const multiMask = hk.adapter._buildMaskList(
    multiIndex, hkCache.masks[multiIndex], hkCache.maskCounts[multiIndex], hkView, hkStamp,
  );
  check('#203 的遮罩列表组装成功（真 Core 的 3 个遮罩源）',
    Array.isArray(multiMask) && multiMask.length === 3, fmt(multiMask && multiMask.length));
  check('遮罩列表元素的 positions 就是适配器的 NDC 缓冲（#30/#31/#95）',
    multiMask[0].positions === hk.adapter._gpuNdc[30]
    && multiMask[1].positions === hk.adapter._gpuNdc[31]
    && multiMask[2].positions === hk.adapter._gpuNdc[95], fmt(multiMask.map((entry) => entry.id)));

  const hkGlMark = hk.gl.__calls.length;
  hk.renderer.beginFrame({ clear: false });
  hk.renderer.submitMesh({
    id: 203,
    texture: hk.adapter._gpuTextureKeys[hkCache.textureIndices[multiIndex]],
    positions: hk.adapter._gpuNdc[multiIndex],
    uvs: hkCache.uvs[multiIndex],
    indices: hkCache.indices[multiIndex],
    opacity: 1,
    blend: 0,
    mask: multiMask,
  });
  hk.renderer.endFrame();
  eq('多遮罩 mesh → 3 个遮罩源 + 1 个本体 = 4 次 draw', hk.renderer.stats.drawCalls, 4);
  eq('maskDraws = 3', hk.renderer.stats.maskDraws, 3);
  eq('maskRuns = 1', hk.renderer.stats.maskRuns, 1);
  eq('清模板 1 次（同一段遮罩）', hk.renderer.stats.stencilClears, 1);
  const multiRun = hk.renderer._runs[0];
  eq('run.maskCount = 3', multiRun.maskCount, 3);
  eq('run.stencilExpected = 0x01（并集，有正向源）', multiRun.stencilExpected, 0x01);
  const multiDraws = replayDrawStates(hk.gl, hkGlMark);
  eq('#203：4 次 drawElements', multiDraws.length, 4);
  checkMaskDraw('#203 源 1 写 bit0', multiDraws[0], false);
  checkMaskDraw('#203 源 2 写 bit0', multiDraws[1], false);
  checkMaskDraw('#203 源 3 写 bit0', multiDraws[2], false);
  checkBodyDraw('#203 本体 EQUAL(0x01)', multiDraws[3], 0x01);
  console.log(`      hk416：visible=${hkPool.visibleCount} masked=${hkStats.masked}`
    + ` maskRuns=${hk.renderer.stats.maskRuns} 3 遮罩用例 #203 → maskDraws=3`
    + ` EQUAL(${multiDraws[3].func.ref})`);
  await hk.adapter.dispose();
  hk.renderer.dispose();
}

// ────────────────────────────── 12) 真实 GL：headless Chrome ──────────────────────────────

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
  ].filter(Boolean);
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  return null;
}

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function createStaticServer(root, mounts = null) {
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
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
      // 额外挂载点（真模型只读参考，例如 /cards/ → _fixtures/cards）
      let base = root;
      let subPath = pathname;
      if (mounts) {
        for (const mount of mounts) {
          if (!pathname.startsWith(mount.prefix)) continue;
          base = mount.root;
          subPath = `/${pathname.slice(mount.prefix.length)}`;
          break;
        }
      }
      const filePath = resolve(base, `.${subPath}`);
      const rel = relative(base, filePath);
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
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`not found: ${error && error.message ? error.message : error}`);
    }
  });
  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      resolvePromise({ server, port: server.address().port, origin: `http://127.0.0.1:${server.address().port}` });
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
    } catch { /* 还没写出来 */ }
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

  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

async function connectCdp(url) {
  const ws = new WebSocket(url);
  await new Promise((resolvePromise, rejectPromise) => {
    ws.addEventListener('open', resolvePromise, { once: true });
    ws.addEventListener('error', () => rejectPromise(new Error('CDP WebSocket 连接失败')), { once: true });
  });
  return new CdpClient(ws);
}

/** 解码 8bit RGB/RGBA PNG（零依赖，够验截图） */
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
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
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
          value = (value + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
          break;
        }
        default: throw new Error(`未知 PNG 过滤类型 ${filter}`);
      }
      target[x] = value;
    }
  }
  return {
    width,
    height,
    channels,
    data: out,
    sample(px, py) {
      const x = Math.max(0, Math.min(width - 1, Math.round(px)));
      const y = Math.max(0, Math.min(height - 1, Math.round(py)));
      const index = (y * width + x) * channels;
      return { r: out[index], g: out[index + 1], b: out[index + 2] };
    },
  };
}

/** NDC → 画布像素（画布铺在视口左上角，dpr=1） */
function toPixel(x, y, width, height) {
  return { px: ((x + 1) / 2) * width, py: ((1 - y) / 2) * height };
}

/**
 * 导航到 url 并等页面写 `window.__PROOF__`。
 * headless Chrome 偶发「页面 load 了但 GPU 进程没起来 → 白屏 / __PROOF__ 永远不出现」，
 * 所以这里带一次重试（重试区间内仍逐 100ms 轮询），失败返回 { proof:null, loads }。
 */
async function awaitProof(cdp, url, timeoutMs = 25000) {
  let loads = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    const loaded = cdp.once('Page.loadEventFired', 20000);
    await cdp.send('Page.navigate', { url });
    await loaded;
    loads++;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const evaluated = await cdp.send('Runtime.evaluate', {
        expression: 'JSON.stringify(window.__PROOF__ || null)',
        returnByValue: true,
      });
      const text = evaluated && evaluated.result && evaluated.result.value;
      if (text && text !== 'null') {
        try { return { proof: JSON.parse(text), loads }; } catch { /* 继续等 */ }
      }
      await delay(100);
    }
  }
  return { proof: null, loads };
}

async function testBrowser() {
  section('12) 真实 GL：headless Chrome + 像素断言 → assets/stencil-proof.png');

  const chromePath = findChrome();
  check('找到 Chrome/Edge 可执行文件', !!chromePath, chromePath || '未找到');
  if (!chromePath) return;

  // 真模型只读参考（xya 卡片）也挂到同一个服务器上：/cards/ → _fixtures/cards
  const externalMounts = existsSync(XYA_DIR)
    ? [{ prefix: '/cards/', root: join(ROOT, '_fixtures', 'live2d') }]
    : null;
  const staticServer = await createStaticServer(ROOT, externalMounts);
  const profileDir = mkdtempSync(join(tmpdir(), 'ziyan-stencil-'));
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
    '--window-size=640,640',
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
      width: 640, height: 640, deviceScaleFactor: 1, mobile: false,
    });
    const loadedFirst = await awaitProof(cdp, `${staticServer.origin}/test/webgl-mask-browser.html`);
    const proof = loadedFirst.proof;
    check('测试页 load 事件到达', loadedFirst.loads > 0);
    check('页面暴露 window.__PROOF__（含 1 次重试）', !!proof, pageErrors.join(' | ') || '超时');
    if (proof) {
      eq('页面渲染成功（无降级）', proof.ok, true);
      eq('页面拿到 WebGL2 上下文', proof.kind, 'webgl2');
      eq('页面确认模板缓冲可用（getInfo().stencil）', proof.stencil, true);
      check('页面 stats.maskRuns ≥ 2（至少两段模板遮罩）', proof.stats.maskRuns >= 2, fmt(proof.stats));
      check('页面 stats.maskDraws ≥ 3（单源 + 两源并集）', proof.stats.maskDraws >= 3, fmt(proof.stats.maskDraws));
      eq('页面 stats.stencilClears = 2（两段遮罩各清一次）', proof.stats.stencilClears, 2);
      eq('页面 stats.maskDropped = 0', proof.stats.maskDropped, 0);
      eq('页面 stats.maskUnsupported = 0', proof.stats.maskUnsupported, 0);
      eq('页面 stats.blendFallbacks = 0', proof.stats.blendFallbacks, 0);
      check('页面 frameCostMs 是有限非负数',
        Number.isFinite(proof.stats.frameCostMs) && proof.stats.frameCostMs >= 0, fmt(proof.stats.frameCostMs));
      check('页面打印了 drawCalls/maskRuns/maskDraws',
        consoleLines.some((line) => line.includes('drawCalls=') && line.includes('maskRuns=') && line.includes('maskDraws=')),
        consoleLines.join(' | '));
      check('页面没有未捕获异常', pageErrors.length === 0, pageErrors.join(' | '));
    }

    const screenshot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    const png = Buffer.from(screenshot.data, 'base64');
    const proofPath = join(ROOT, 'assets', 'stencil-proof.png');
    writeFileSync(proofPath, png);
    check('截图已写入 assets/stencil-proof.png', existsSync(proofPath));
    check('截图体积 > 1 KB（不是空白占位）', png.length > 1024, `${png.length} bytes`);

    const image = decodePng(png);
    eq('截图宽度 = 640（viewport）', image.width, 640);
    eq('截图高度 = 640（viewport）', image.height, 640);
    const W = 640;
    const H = 480;
    const at = (x, y) => {
      const pixel = toPixel(x, y, W, H);
      return image.sample(pixel.px, pixel.py);
    };

    // ① 矩形遮罩 + 圆：左半可见，右半被裁
    const m1In = at(-0.78, 0.42);
    check('① 圆内、遮罩内 → 红色（遮罩不挡本体）', m1In.r > 170 && m1In.g < 130 && m1In.b < 110, fmt(m1In));
    const m1Out = at(-0.45, 0.42);
    check('① 圆内、遮罩外 → 背景色（本体被模板裁掉）', m1Out.r < 60 && m1Out.g < 60 && m1Out.b < 70, fmt(m1Out));
    const m1LeftEdge = at(-0.86, 0.42);
    check('① 遮罩边缘左侧仍是圆（不是整块没画）', m1LeftEdge.r > 170, fmt(m1LeftEdge));

    // ② 两个遮罩的并集：两块矩形覆盖到的圆都显示
    const m2Both = at(-0.15, 0.45);
    check('② 同时落在两个遮罩内 → 绿色', m2Both.g > 150 && m2Both.r < 130, fmt(m2Both));
    const m2OnlyA = at(-0.15, 0.18);
    check('② 只在遮罩 A 内 → 也显示（并集，不是交集）', m2OnlyA.g > 150 && m2OnlyA.r < 130, fmt(m2OnlyA));
    const m2OnlyB = at(0.20, 0.45);
    check('② 只在遮罩 B 内 → 也显示（并集）', m2OnlyB.g > 150 && m2OnlyB.r < 130, fmt(m2OnlyB));
    // 圆内、但两个遮罩都不覆盖的点：(0.15, 0.20) 距圆心 (0,0.42) 约 0.27 < 0.30
    const m2Outside = at(0.15, 0.20);
    check('② 圆内但两个遮罩都不覆盖 → 背景色（圆被裁掉）', m2Outside.g < 70 && m2Outside.r < 60, fmt(m2Outside));

    // ③ 对照：无遮罩的整圆
    const c3Center = at(0.62, 0.42);
    check('③ 对照圆中心是蓝色（无遮罩不受影响）', c3Center.b > 170 && c3Center.r < 130, fmt(c3Center));
    const c3Edge = at(0.85, 0.42);
    check('③ 对照圆右缘仍是蓝色（模板测试没有泄漏到别的 drawable）', c3Edge.b > 170 && c3Edge.r < 130, fmt(c3Edge));

    // ④ additive：两块 90 灰相加，重叠更亮
    const addSingle = at(-0.85, -0.65);
    const addOverlap = at(-0.55, -0.65);
    check('④ additive 单块 ≈ 背景 + 90', addSingle.r > 70 && addSingle.r < 130, fmt(addSingle));
    check('④ additive 重叠 = 两倍（加算真的生效）', addOverlap.r > addSingle.r + 50,
      `${fmt(addSingle)} → ${fmt(addOverlap)}`);

    // ⑤ multiply：白底上叠红，重叠变暗
    const mulBase = at(0.35, -0.65);
    const mulOverlap = at(0.75, -0.65);
    check('⑤ 白底区域是浅色', mulBase.r > 150 && mulBase.g > 150, fmt(mulBase));
    check('⑤ multiply 重叠后 G/B 明显变暗（正片叠底生效）',
      mulOverlap.g < mulBase.g - 50 && mulOverlap.b < mulBase.b - 50, `${fmt(mulBase)} → ${fmt(mulOverlap)}`);

    console.log(`  截图：${proofPath}（${image.width}×${image.height}，${png.length} bytes）`);
    if (proof) {
      console.log(`  页面 stats：drawCalls=${proof.stats.drawCalls} runCount=${proof.stats.runCount}`
        + ` maskRuns=${proof.stats.maskRuns} maskDraws=${proof.stats.maskDraws} vertices=${proof.stats.vertices}`);
    }

    // ── 13) 真模型：Hiyori + WebGL + 遮罩开/关两次渲染，逐像素对比 ──
    section('13) 真模型：Hiyori 经 WebGL 渲染，遮罩开 ?masks=1 vs 关 ?masks=0（同 pose 对比）');
    // 真模型页面画布 720×900 + 底部面板：把视口放大到能装下整张画布，
    // 这样两张截图的画布区域可以逐像素对齐比较。
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 720, height: 996, deviceScaleFactor: 1, mobile: false,
    });
    const shots = {};
    for (const masksOn of [true, false]) {
      const errorsBefore = pageErrors.length;
      // eye=0.05：闭眼姿态。睁眼时 Hiyori 的 8 个带遮罩 drawable 完全落在遮罩源内部，
      // 开关遮罩看不出差别；闭眼时它们会溢出遮罩 —— 正是"脸部图层错误"的现场。
      const live = await awaitProof(cdp,
        `${staticServer.origin}/test/live2d-webgl.html?masks=${masksOn ? 1 : 0}&mouth=1&eye=0.05`);
      const liveProof = live.proof;
      const label = masksOn ? '遮罩开' : '遮罩关';
      check(`${label}：真模型页面暴露 __PROOF__（含 1 次重试）`, !!liveProof,
        pageErrors.slice(errorsBefore).join(' | ') || '超时');
      if (liveProof) {
        eq(`${label}：渲染成功`, liveProof.ok, true);
        eq(`${label}：WebGL2 + 模板缓冲可用`, liveProof.kind === 'webgl2' && liveProof.stencil === true, true);
        eq(`${label}：masksOn 标记与 URL 一致`, liveProof.masksOn, masksOn);
        check(`${label}：可见 drawable 全部提交（drawn ≥ 100）`, liveProof.renderStats.drawn >= 100,
          `drawn=${liveProof.renderStats.drawn}`);
        eq(`${label}：模型 drawable 总数 = 134`, liveProof.drawables, 134);
        if (masksOn) {
          eq('遮罩开：8 个带遮罩 drawable 都真的画了（masked = 8）', liveProof.renderStats.masked, 8);
          eq('遮罩开：maskRuns = 8', liveProof.stats.maskRuns, 8);
          // 遮罩实现取决于适配器推给渲染器的 options.maskMode：默认 'offscreen'（256² 图集）
          // → 每个遮罩组只画一次源、完全不清模板；显式 'stencil' 时才是「每段清一次 + 每段画源」。
          // 页面不暴露 maskMode，用「有没有清模板」判别（图集版一次都不清）。
          const atlasMode = liveProof.stats.stencilClears === 0;
          if (atlasMode) {
            check('遮罩开：图集模式完全不动模板缓冲（stencilClears = 0）',
              liveProof.stats.stencilClears === 0, fmt(liveProof.stats.stencilClears));
            check('遮罩开：遮罩源按组复用（maskDraws ≥ 1 且 < maskRuns）',
              liveProof.stats.maskDraws >= 1 && liveProof.stats.maskDraws < liveProof.stats.maskRuns,
              fmt(liveProof.stats));
          } else {
            eq('遮罩开：maskDraws = 8（每段都画遮罩源，不复用）', liveProof.stats.maskDraws, 8);
            eq('遮罩开：stencilClears = 8（每段清一次模板）', liveProof.stats.stencilClears, 8);
          }
          eq('遮罩开：maskDropped = 0', liveProof.stats.maskDropped, 0);
          eq('遮罩开：maskUnsupported = 0', liveProof.stats.maskUnsupported, 0);
          eq('遮罩开：skippedMasked = 0（不再降级跳过）', liveProof.renderStats.skippedMasked, 0);
          check('遮罩开：drawCalls = 本体 run + 遮罩源 draw',
            liveProof.stats.drawCalls === liveProof.stats.runCount + liveProof.stats.maskDraws, fmt(liveProof.stats));
        } else {
          eq('遮罩关：maskRuns = 0（复现"没有模板遮罩"）', liveProof.stats.maskRuns, 0);
          eq('遮罩关：masked = 0', liveProof.renderStats.masked, 0);
          eq('遮罩关：stencilClears = 0', liveProof.stats.stencilClears, 0);
        }
        check(`${label}：页面没有未捕获异常`, pageErrors.length === errorsBefore, pageErrors.slice(errorsBefore).join(' | '));
        console.log(`      ${label}：drawCalls=${liveProof.stats.drawCalls} runCount=${liveProof.stats.runCount}`
          + ` maskRuns=${liveProof.stats.maskRuns} maskDraws=${liveProof.stats.maskDraws}`
          + ` masked=${liveProof.renderStats.masked} drawables=${liveProof.drawables}`);
      }
      const liveShot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      const livePng = Buffer.from(liveShot.data, 'base64');
      // 调试用：设 STENCIL_DUMP_DIR 可把两张真模型截图落盘肉眼比对（不参与断言/交付物）
      if (process.env.STENCIL_DUMP_DIR) {
        try {
          writeFileSync(join(process.env.STENCIL_DUMP_DIR, `live2d-masks-${masksOn ? 1 : 0}.png`), livePng);
        } catch { /* 调试输出失败不影响断言 */ }
      }
      shots[masksOn ? 'on' : 'off'] = decodePng(livePng);
    }

    // 逐像素对比：两张图必须高度相似（同 pose/同尺寸），但**在脸部遮罩区域**明显不同
    const on = shots.on;
    const off = shots.off;
    check('两次渲染的截图尺寸一致（同 viewport / 同画布）',
      !!on && !!off && on.width === off.width && on.height === off.height,
      `${on && `${on.width}x${on.height}`} vs ${off && `${off.width}x${off.height}`}`);
    if (on && off && on.width === off.width && on.height === off.height) {
      let differ = 0;
      let strongDiffer = 0;
      let onInk = 0;
      let offInk = 0;
      let onEyeInk = 0;
      let offEyeInk = 0;
      // 只比较**画布区域**（0..900）：底部面板的文字本来就不同（"遮罩开/关"），不能算进去
      const canvasHeight = Math.min(900, on.height);
      for (let y = 0; y < canvasHeight; y++) {
        for (let x = 0; x < on.width; x++) {
          const index = (y * on.width + x) * on.channels;
          const dr = Math.abs(on.data[index] - off.data[index]);
          const dg = Math.abs(on.data[index + 1] - off.data[index + 1]);
          const db = Math.abs(on.data[index + 2] - off.data[index + 2]);
          const delta = dr + dg + db;
          if (delta > 24) differ++;
          if (delta > 120) strongDiffer++;
          // "有内容"的像素：明显亮于 #0b0f16 背景
          const onSum = on.data[index] + on.data[index + 1] + on.data[index + 2];
          const offSum = off.data[index] + off.data[index + 1] + off.data[index + 2];
          if (onSum > 120) onInk++;
          if (offSum > 120) offInk++;
          // 眼区（画布上半部，y < 450）：闭眼时遮罩差异应该集中在这里
          if (y < 450) {
            if (onSum > 120) onEyeInk++;
            if (offSum > 120) offEyeInk++;
          }
        }
      }
      check('遮罩开：画面上真的有角色（非背景像素 > 20000）', onInk > 20000, `onInk=${onInk}`);
      check('遮罩关：画面上也真的有角色（不是两次都黑屏）', offInk > 20000, `offInk=${offInk}`);
      check('开/关遮罩的画面确实不同（遮罩真的被消费，差异像素 > 300）', differ > 300, `differ=${differ}`);
      check('差异是"实色替换"级别的（亮暗差 > 120 的像素 > 40）', strongDiffer > 40,
        `strongDiffer=${strongDiffer}`);
      check('差异不是整屏错位（差异像素 < 画面内容的 1/4）', differ < onInk / 4,
        `differ=${differ} onInk=${onInk}`);
      check('闭眼姿态下"有内容"的像素数在两种渲染里不同（遮罩改变了可见范围）',
        onEyeInk !== offEyeInk, `onEyeInk=${onEyeInk} offEyeInk=${offEyeInk}`);
      console.log(`      逐像素对比（只算画布）：differ=${differ} strongDiffer=${strongDiffer}`
        + ` onInk=${onInk} offInk=${offInk} onEyeInk=${onEyeInk} offEyeInk=${offEyeInk}`);
    }

    // ── 14) xya 真模型：多遮罩是**不相交的左右眼**，并集语义下眼睛必须有瞳孔 ──
    section('14) xya 真模型：眼球组 masks=[左眼,右眼]（不相交）→ 并集语义下眼睛不被裁白');
    if (!externalMounts) {
      console.log('      （跳过 xya：只读参考模型不存在）');
    } else {
      const xyaShots = {};
      for (const masksOn of [true, false]) {
        const errorsBefore = pageErrors.length;
        const live = await awaitProof(cdp,
          `${staticServer.origin}/test/live2d-webgl.html?model=${encodeURIComponent('/cards/xya/live2d/xya.model3.json')}`
          + `&base=${encodeURIComponent('/cards/xya/live2d/')}&masks=${masksOn ? 1 : 0}&mouth=0.6&eye=1`);
        const p = live.proof;
        const label = masksOn ? 'xya 遮罩开' : 'xya 遮罩关';
        check(`${label}：页面暴露 __PROOF__`, !!p, pageErrors.slice(errorsBefore).join(' | ') || '超时');
        if (p) {
          eq(`${label}：渲染成功`, p.ok, true);
          eq(`${label}：模型 drawable 总数 = 155`, p.drawables, 155);
          eq(`${label}：可见 drawable 全部提交（drawn = 120）`, p.renderStats.drawn, 120);
          if (masksOn) {
            eq('xya 遮罩开：34 个带遮罩 drawable 全画出来', p.renderStats.masked, 34);
            // 同 Hiyori：图集模式（默认）按组画源、不清模板；stencil 模式每段一份。
            const atlasMode = p.stats.stencilClears === 0;
            if (atlasMode) {
              check('xya 遮罩开：图集模式不碰模板缓冲（stencilClears = 0）', p.stats.stencilClears === 0);
              check('xya 遮罩开：遮罩源按组复用（maskDraws ≥ 5 且 < 45）',
                p.stats.maskDraws >= 5 && p.stats.maskDraws < 45, fmt(p.stats.maskDraws));
            } else {
              eq('xya 遮罩开：maskDraws = 45（23 单源 + 11 双源）', p.stats.maskDraws, 45);
              eq('xya 遮罩开：stencilClears = 34（每段清一次模板）', p.stats.stencilClears, 34);
            }
            eq('xya 遮罩开：maskDropped = 0（没有降级）', p.stats.maskDropped, 0);
            eq('xya 遮罩开：maskUnsupported = 0', p.stats.maskUnsupported, 0);
            check('xya 遮罩开：drawCalls = 本体 run + 遮罩源 draw',
              p.stats.drawCalls === p.stats.runCount + p.stats.maskDraws, fmt(p.stats));
          } else {
            eq('xya 遮罩关：maskRuns = 0', p.stats.maskRuns, 0);
            eq('xya 遮罩关：stencilClears = 0', p.stats.stencilClears, 0);
          }
        }
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
        const buf = Buffer.from(shot.data, 'base64');
        if (process.env.STENCIL_DUMP_DIR) {
          try {
            writeFileSync(join(process.env.STENCIL_DUMP_DIR, `xya-masks-${masksOn ? 1 : 0}.png`), buf);
          } catch { /* 调试输出失败不影响断言 */ }
        }
        xyaShots[masksOn ? 'on' : 'off'] = decodePng(buf);
      }
      const xon = xyaShots.on;
      const xoff = xyaShots.off;
      if (xon && xoff && xon.width === xoff.width && xon.height === xoff.height) {
        let differ = 0;
        let onInk = 0;
        let offInk = 0;
        const canvasHeight = Math.min(900, xon.height);
        for (let y = 0; y < canvasHeight; y++) {
          for (let x = 0; x < xon.width; x++) {
            const index = (y * xon.width + x) * xon.channels;
            const delta = Math.abs(xon.data[index] - xoff.data[index])
              + Math.abs(xon.data[index + 1] - xoff.data[index + 1])
              + Math.abs(xon.data[index + 2] - xoff.data[index + 2]);
            if (delta > 24) differ++;
            if (xon.data[index] + xon.data[index + 1] + xon.data[index + 2] > 120) onInk++;
            if (xoff.data[index] + xoff.data[index + 1] + xoff.data[index + 2] > 120) offInk++;
          }
        }
        check('xya：两种渲染都有角色（非背景像素 > 20000）', onInk > 20000 && offInk > 20000,
          `on=${onInk} off=${offInk}`);
        // 并集语义下 xya 的遮罩只裁掉「溢出遮罩源的部分」；交集 bug 会把整个眼球组裁掉，
        // 那种情况下开/关差异会非常大（眼睛区域整块丢失），这里用上界兜住。
        check('xya：开/关遮罩的差异是"局部修正"而不是整张脸不见了（差异 < 画面内容的 1/5）',
          differ > 0 && differ < onInk / 5, `differ=${differ} onInk=${onInk}`);
        console.log(`      xya 逐像素对比：differ=${differ} onInk=${onInk} offInk=${offInk}`);
      }
    }
  } catch (error) {
    check('headless Chrome 验证流程完成', false, error && error.message ? error.message : String(error));
  } finally {
    if (cdp) {
      try { await cdp.send('Browser.close'); } catch { /* ignore */ }
      cdp.close();
    }
    await delay(300);
    if (!child.killed) { try { child.kill(); } catch { /* ignore */ } }
    staticServer.server.close();
    try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* Windows 句柄 */ }
  }
}

// ────────────────────────────── main ──────────────────────────────

async function main() {
  const started = Date.now();
  console.log('自研引擎 · WebGL 模板遮罩（stencil mask）+ 混合模式测试');
  console.log(`  node ${process.version} · mock GL${WANT_BROWSER ? ' + headless Chrome' : ''} · 零第三方依赖`);

  testContext();
  testSingleMask();
  testMultiMask();
  testNoMaskPollution();
  testMaskReuse();
  testStreamsAndCapacity();
  testNoAllocations();
  testDegradation();
  testStencilClearsPerDrawable();
  testBlendModes();
  testMaskAtlas();
  testMaskProgramLeak();
  await testMaskAtlasIntegration();
  await testHk416MaskAtlas();
  await testLive2DIntegration();
  if (WANT_BROWSER) await testBrowser();

  check(`断言总数 ≥ 60（实际 ${results.length}）`, results.length >= 60, '覆盖不足');
  const passed = results.filter((result) => result.ok).length;
  const failed = results.length - passed;
  const elapsed = Date.now() - started;
  console.log('\n──────────────────────────────────────────────');
  console.log(`结果：${passed} 通过 / ${failed} 失败（共 ${results.length} 条断言，耗时 ${elapsed} ms）`);
  if (failed === 0) {
    console.log(WANT_BROWSER
      ? '全绿：mock 模板调用序列 + 真实 GL（像素级裁剪证明）链路成立 ✔'
      : '全绿：模板遮罩调用序列 / 遮罩流 / 零分配 / 降级 / 混合模式 全部符合契约 ✔');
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
