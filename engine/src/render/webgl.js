/**
 * WebGL2 GPU 渲染核心（零依赖，浏览器 / ArkWeb / node mock 通用）。
 *
 * 目标平台：HarmonyOS ArkWeb + 麒麟（Mali GPU）。
 * 现状对照：Live2D 后端用 Canvas2D「逐三角形 clip + drawImage」上色，
 * 实测 134 drawable / 3366 三角形/帧只有 ~20fps —— 瓶颈不在 GPU，而在 Canvas2D：
 * 每个三角形一次 clip + 一次 drawImage，等于每帧 3366 条光栅化指令 + 大量状态切换。
 *
 * 本模块把整帧变成「少量 drawElements」：
 *   - 同纹理 + 同混合模式的连续 mesh 合并成一次 draw；
 *   - UV/索引只上传一次（静态流），位置每帧只 upload 一次（动态流）；
 *   - 单 VAO、单 program、热路径零新对象分配。
 *
 * 对外契约见 `docs/WEBGL_RENDERER.md`：
 *   createRenderer({canvas, prefer:'webgl2'}) → renderer | null
 *   renderer.resize(cssWidth, cssHeight, dpr)
 *   renderer.registerTexture(key, imageOrRaw, {filter})
 *   renderer.beginFrame({clearColor, clear})
 *   renderer.submitMesh({id, texture, positions, uvs, indices, opacity, blend, visible, mask})
 *   renderer.endFrame()
 *   renderer.stats / renderer.dispose()
 *
 * `submitMesh().mask` 是**可选遮罩**：一个数组，每个元素是「遮罩源本帧的几何」
 * `{id?, texture?, positions, uvs?, indices, inverted?}`。三档实现由 `maskMode` 选择：
 *   - `'stencil'`（**默认**，宿主页 `applyMaskPolicy()` 也钉这个）：1 bit 模板位编码，
 *     每段带遮罩的 drawable 自己清一次模板，多源按**并集**写同一位（`_beginMaskPass`）。
 *   - `'offscreen'`：官方 Cubism `ClippingManager` 的 **256² 图集 cell 语义** —— 每个遮罩组
 *     占一个通道里的一个 cell，覆盖度存「1 - coverage」，采样取 `1 - texel`，
 *     `matrixForMask`（isInside 硬裁）+ `matrixForDraw`（本体采样 cell）。见 `_buildMaskAtlas`。
 *   - `'none'`：完全不裁切（排障对照）。
 * 缺省 `mask` 的 mesh 完全不碰模板/图集状态，行为和引入遮罩前逐字节一致。
 * 实现细节与 A/B 结论见 docs/RENDERER_SPEC.md §2 与附录 C。
 *
 * `submitMesh().depth` 是**可选深度测试**（3D 后端用：PMX / glTF）。语义：
 *   - `depth === true`（**只认布尔 true**）：本 mesh 走 GPU 深度缓冲，
 *     `enable(DEPTH_TEST)` + `depthFunc(LESS)` + `depthMask(true)`，逐顶点深度取
 *     `mesh.depths`（NDC z，长度 = vertexCount）。自适应器不再需要 CPU 画家排序。
 *   - `transparent === true` 且 `depth === true`：半透明桶 —— 深度测试开、`depthMask(false)`，
 *     **排在所有不透明 mesh 之后**（渲染器内部按桶重排 EBO，调用方不必自己排）。
 *   - 其余（缺省）：2D 路径，行为与本字段引入前**逐字节一致** —— 不 enable DEPTH_TEST、
 *     不写深度、不读 `mesh.depths`（Live2D / spine / image / inochi 全在这条路上）。
 *
 * ⚠️ 深度缓冲是**可选上下文属性**：`CONTEXT_ATTRIBUTES.depth = false` 是 2D 默认值（省带宽）；
 *    3D 后端必须用 `createRenderer({ depth: true })`（等价 `attrs: DEPTH_CONTEXT_ATTRIBUTES`）
 *    建上下文，否则 `capabilities.depth === false`，`depth: true` 会被降级成普通绘制并计数
 *    （`stats.depthUnavailable`）——绝不在没有深度缓冲的上下文上开 DEPTH_TEST 假装生效。
 *
 * 坐标：positions 必须是 **NDC**（[-1,1]，y 向上），像素坐标先用 geometry.js 的
 * `transformToNDC()` 转；UV 走 GL 习惯（v=0 底边，上传时 `UNPACK_FLIP_Y_WEBGL` 已翻）。
 *
 * ⚠️ 降级原则：这个文件里**任何初始化失败都不抛给调用方**。createRenderer 返回 null，
 * 调用方（适配器）回落 Canvas2D；单帧里的坏 mesh 只计数 + 跳过，不让整帧黑屏。
 */

import {
  bounds2D,
  intersectsViewport,
  validateMeshInput,
  NDC_VIEW,
} from './geometry.js';
import { frozenLookup, lookupFrozen } from './adapter-bridge.js';

/** WebGL 索引用 Uint16 时最多 65536 个顶点；超过就拒绝（WebGL1 兼容，不依赖 OES 扩展） */
export const MAX_VERTICES = 65535;

/**
 * **32 位索引**下的顶点上限（只在显式要更大预算、且上下文真的支持 `UNSIGNED_INT` 索引时生效）。
 *
 * 为什么需要：顶点流是「全帧所有 mesh 共享的一段连续 slot」，16 位索引把上限钉死在 65535。
 * 现实模型会撞上它 —— 例如 HK416 本体 53,607 顶点；一旦开 PMX 描边（每个描边材质多一块
 * 外扩壳，壳与本体顶点不共享），总量 93,761。没有 32 位索引，描边要么被整块丢弃，要么只能
 * 给一半材质画——两种都是错的。所以这里把上限放开到 262,144（仍远小于 WebGL 的索引范围），
 * 由调用方通过 `createRenderer({ maxVertices })` 显式 opt-in；默认路径完全不变。
 */
export const MAX_VERTICES_UINT = 262144;

const INITIAL_VERTICES = 4096;

const ATTR_POSITION = 'a_position';
const ATTR_UV = 'a_uv';
const ATTR_ALPHA = 'a_alpha';
/** 逐顶点 NDC z（只有 3D 后端会填；2D 路径该属性数组保持关闭 = 常量 0.0） */
const ATTR_DEPTH = 'a_depth';
const UNIFORM_TEXTURE = 'u_texture';
const UNIFORM_MASK = 'u_mask';
const UNIFORM_MASK_HAS_POSITIVE = 'u_hasPositive';
const UNIFORM_MASK_INVERT = 'u_invertMask';
// 256² 图集版遮罩的 per-group uniform（见 maskVertexShaderSource / §2.3）
const UNIFORM_MASK_GROUP_BOX = 'u_groupBox';   // 组包围盒（屏幕 UV 空间，matrixForDraw / matrixForMask 的源域）
const UNIFORM_MASK_CELL_BOX = 'u_cellBox';     // 本组在图集里的 cell（图集 UV 空间）
const UNIFORM_MASK_CHANNEL = 'u_channelFlag';  // 本组占用的通道（one-hot）

/**
 * 官方 `CubismClippingManager::_clippingMaskBufferSize` 默认值（§2.1）：
 * 遮罩缓冲固定 **256×256 RGBA8**，一张纹理的四个通道各装一个「遮罩组」。
 * 注意：它**与画布后备缓冲尺寸无关** —— 这一点是图集版与旧「全屏 FBO」实现的根本区别。
 */
const MASK_ATLAS_SIZE = 256;
/** 官方单张贴图最多 36 个遮罩组（§2.3 maxCount） */
const MASK_ATLAS_MAX_GROUPS = 36;

/**
 * GL 上下文属性 —— 每一项都是针对 Mali/TBDR 和「角色贴图叠加」场景选的：
 *
 * - premultipliedAlpha: true
 *   Canvas 合成层按预乘 alpha 处理；我们输出也预乘（见 fragment shader）。
 *   好处：① 浏览器合成时不需要额外反预乘/重预乘；② Live2D 网格是按整张图集切三角形，
 *   相邻三角形共享贴图边缘，直通 alpha 会在边缘出现暗边（黑边），预乘后线性采样不会。
 * - antialias: false
 *   MSAA 在 TBDR 上意味着每帧多一次 tile resolve + 成倍带宽；2D 角色边缘靠贴图 alpha，
 *   几何边缘几乎不可见。关掉是纯收益（需要抗锯齿时应在贴图上做，而不是 MSAA）。
 * - preserveDrawingBuffer: false
 *   保留 drawingBuffer 会阻止浏览器交换链优化，并要求每帧拷贝；截图由合成器完成即可，
 *   不需要 readPixels（那会强制 flush + 同步，见下）。
 * - alpha: true / depth: false / stencil: true
 *   角色需要透明背景叠在页面/场景上；2D 不需要深度缓冲，省 tile memory 和带宽。
 *   **stencil: true 是遮罩的硬前提**：Live2D 的眼窝/嘴内/腮红/眉毛是「带遮罩的 drawable」，
 *   官方 renderer 用遮罩把本体的覆盖区域裁出来（先写遮罩源覆盖区、再按 EQUAL 画本体）。
 *   代价：每像素多 8 bit 模板（Mali/TBDR 上是 tile memory 里的一块额外存储 + 每段遮罩一次
 *   clear），换来脸部图层正确合成 —— 画错的遮罩是**必然可见**的视觉缺陷，这笔交易值得。
 *   没有遮罩的场景完全不碰模板缓冲（clear 发生在每个带遮罩 drawable 之前，见 _beginMaskPass）。
 * - powerPreference: 'high-performance'
 *   让浏览器在双 GPU 设备上优先选独显；手机上无副作用。
 *
 * ⚠️ `depth: false` 是**2D 默认值**（Live2D/spine/image/inochi 全部走这条）。
 * 3D 后端（PMX / glTF）必须显式要深度缓冲：`createRenderer({ depth: true })`，
 * 等价于 `attrs: DEPTH_CONTEXT_ATTRIBUTES`。理由见本文件顶部 `submitMesh().depth` 段。
 */
export const CONTEXT_ATTRIBUTES = Object.freeze({
  alpha: true,
  antialias: false,
  premultipliedAlpha: true,
  preserveDrawingBuffer: false,
  depth: false,
  stencil: true,
  powerPreference: 'high-performance',
});

/**
 * 3D 后端用的上下文属性：**唯一区别是 depth: true**（stencil 保持不变 —— 两件事）。
 * 语义差别只有一件事：帧首多清一次深度缓冲、`submitMesh({depth:true})` 时真的开 DEPTH_TEST。
 * 2D 后端不要用它：多 8/16/24 bit 深度 = TBDR 上多一块 tile memory + 每帧一次 resolve 带宽，
 * 而 2D 合成**必须**保持提交顺序（画家算法），深度测试对它是纯负担。
 */
export const DEPTH_CONTEXT_ATTRIBUTES = Object.freeze({
  ...CONTEXT_ATTRIBUTES,
  depth: true,
});

/**
 * 热路径纪律：本文件**没有任何一处** gl.finish() / gl.getError() / gl.readPixels()。
 *
 *  - gl.finish()：强制 CPU 等 GPU 整条命令流跑完；ArkWeb 上表现为掉帧，口型/眨眼直接被饿死。
 *  - gl.getError()：规范要求同步/刷新命令流才能返回错误，每帧调用 = 每帧一次管线等待；
 *    错误检查只放在初始化失败路径（shader 编译/link 的 infoLog）。
 *  - gl.readPixels()：触发 flush + tile resolve + 系统内存回读，TBDR 的收益全被吃掉；
 *    像素级验证走 test/webgl-browser.html + headless Chrome 截图（见 docs §7），不在帧里做。
 *
 * 同理，纹理生成/上传只在 registerTexture、静态流只在结构变化时发生，稳态帧只剩
 * 1 次 position bufferSubData + 少量 drawElements。
 */

/** 混合模式编号（内部用数字比较，避免热路径拼字符串） */
export const BLEND = Object.freeze({
  NORMAL: 0,
  ADD: 1,
  MULTIPLY: 2,
  SCREEN: 3,
});

// frozenLookup：null 原型 + 冻结。普通对象字面量会让 'constructor'/'__proto__' 命中原型链
// （resolveBlendId('constructor') 返回 Object 函数、submitMesh 不计 blendFallbacks）。
const BLEND_ALIASES = frozenLookup({
  normal: BLEND.NORMAL,
  'source-over': BLEND.NORMAL,
  sourceover: BLEND.NORMAL,
  alpha: BLEND.NORMAL,
  add: BLEND.ADD,
  additive: BLEND.ADD,
  lighter: BLEND.ADD,
  plus: BLEND.ADD,
  multiply: BLEND.MULTIPLY,
  screen: BLEND.SCREEN,
});

/**
 * 把 live2d/spine 各家的 blend 表示统一成 0..3；未知值回退 normal。
 *
 * 映射（Live2D Cubism Core 的 colorBlendType 就是这个编号；数值依据见 docs §3.6）：
 *   0 = normal   → ONE / ONE_MINUS_SRC_ALPHA（预乘 over）
 *   1 = additive → ONE / ONE（加算）
 *   2 = multiply → DST_COLOR / ONE_MINUS_SRC_ALPHA（正片叠底近似，见 _applyBlend）
 *   3 = screen   → ONE / ONE_MINUS_SRC_COLOR
 *
 * 实测（Core 6.0.1）：Hiyori `drawables.blendModes` 全 0；hk416 223 个 drawable 里
 * 220 个 0 + 3 个 2（正片叠底）。所以 0/2 是模型里真的会出现的取值，1/3 为家族约定保留。
 */
export function resolveBlendId(blend) {
  const id = blendIdOrUnknown(blend);
  return id < 0 ? BLEND.NORMAL : id;
}

/** 内部用：返回 0..3，未知返回 -1（调用方可以据此计数「回退到 normal」） */
function blendIdOrUnknown(blend) {
  if (blend === undefined || blend === null) return BLEND.NORMAL;
  if (typeof blend === 'number') {
    return Number.isInteger(blend) && blend >= 0 && blend <= 3 ? blend : -1;
  }
  if (typeof blend === 'string') {
    return lookupFrozen(BLEND_ALIASES, blend.toLowerCase(), -1);
  }
  return -1;
}

/**
 * 模板遮罩的位编码（**每像素 8 bit 只用 2 个半字节**）：
 *   bit0（低半字节）= 至少一个**正向**遮罩源覆盖过
 *   bit4（高半字节）= 至少一个**反向**遮罩源覆盖过
 * 为什么用「位」而不是 INCR 计数：位写入是**幂等**的（同一个源内部三角形互相重叠也不会把值顶高），
 * 而且天然表达「任一正向源覆盖即可见（并集）」，同时能把反向源表示成单独一位。
 */
const STENCIL_BIT_NORMAL = 0x01;
const STENCIL_BIT_NORMAL_MASK = 0x0F;
const STENCIL_BIT_INVERTED = 0x10;
const STENCIL_BIT_INVERTED_MASK = 0xF0;

/**
 * 深度提交桶（EBO 重建时按桶分两趟发射，**桶 2 永远在所有桶 0/1 之后**）：
 *   0 = 2D：不开 DEPTH_TEST、不写深度（Live2D/spine/image/inochi 全在这），提交顺序 = 绘制顺序；
 *   1 = 3D 不透明：DEPTH_TEST + depthFunc(LESS) + depthMask(true)；
 *   2 = 3D 半透明：DEPTH_TEST + depthMask(false)（只测不写），必须排在不透明之后 ——
 *       alpha 混合不满足交换律，半透明块内部的后→前顺序由适配器（CPU 平均深度）决定。
 * 同桶内相邻的「同纹理 + 同混合 + 同遮罩结构」仍合并成一次 drawElements。
 */
const BUCKET_2D = 0;
const BUCKET_OPAQUE = 1;
const BUCKET_TRANSPARENT = 2;

/**
 * 面剔除模式（`submitMesh({cull})`；默认 0 = 不裁，与引入本特性前逐字节一致）。
 *
 * 为什么 3D 描边需要它：PMX/MMD 的描边 = **法线外扩的壳**（inverted hull），
 * 只画壳的**背面**（`cull: 'front'`）——壳的正面正好被本体挡住，只有轮廓外那圈背面留在画面上。
 * 本文件只提供「一个 draw 的前/背面剔除开关」这一件最小能力：
 *   - 与 2D 完全无关：2D 帧的 `cull` 恒为 0 → `CULL_FACE` 始终 disable（不碰遮罩/混合）；
 *   - 上下文没有 `cullFace`（mock/受限）→ 自动按 0 画并计 `cullUnavailable`，不静默假装。
 */
export const CULL = Object.freeze({
  NONE: 0,
  FRONT: 1,
  BACK: 2,
});

/**
 * 把「调用方想要的遮罩实现」解析成「本上下文真的能做到的实现」。
 * 这是唯一的降级决策点，所有调用方（含测试）都拿到确定结果：
 *   offscreen → offscreen | stencil | none
 *   stencil   → stencil | none
 *   none      → none（显式关掉，不降级到别的实现）
 * 未知取值按 offscreen 处理（跟随官方渲染器）。
 */
export function resolveMaskMode(requested, offscreenOk, stencilOk) {
  if (requested === 'none') return 'none';
  if (requested === 'stencil') return stencilOk ? 'stencil' : 'none';
  if (requested === 'offscreen') {
    if (offscreenOk) return 'offscreen';
    return stencilOk ? 'stencil' : 'none';
  }
  // undefined / 非法值：按默认 offscreen 走
  if (offscreenOk) return 'offscreen';
  return stencilOk ? 'stencil' : 'none';
}

function nowMs() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now();
  return Date.now();
}

// ────────────────────────────── 着色器 ──────────────────────────────
//
// fragment 精度必须是 mediump：
//  - Mali 的 fp32 常常是 2 个 fp16 拼出来（或用更慢的路径），fp16 的吞吐是 fp32 的 2 倍；
//  - 2D 贴图/纯色三角形只到 8bit/通道，10bit 的 mediump 足够，肉眼无差；
//  - vertex 保持默认 highp，因为 tile 坐标/插值对精度更敏感（不同 Mali 代次默认精度不同）。
//
// 另外刻意不用 discard / alpha test：
//  - discard 会让 TBDR 的 hidden-surface removal 失效，还可能打断 transaction elimination；
//  - 透明像素走混合即可，不值得让整个 tile 走慢路径。

function vertexShaderSource(webgl2) {
  if (webgl2) {
    return `#version 300 es
layout(location = 0) in vec2 a_position;
layout(location = 1) in vec2 a_uv;
layout(location = 2) in float a_alpha;
layout(location = 3) in float a_depth;
out vec2 v_uv;
out float v_alpha;
void main() {
  v_uv = a_uv;
  v_alpha = a_alpha;
  // a_depth 是**逐顶点 NDC z**（[-1,1]，近小远大，配 depthFunc(LESS)）。
  // 2D 路径把该属性禁用 → 常量 0.0 → 与历史行为逐字节一致（不会被裁剪）。
  // 3D 路径由适配器按相机投影算出（见 adapter-bridge.js project3DToNdc 的 outZ）。
  gl_Position = vec4(a_position, a_depth, 1.0);
}`;
  }
  return `attribute vec2 a_position;
attribute vec2 a_uv;
attribute float a_alpha;
attribute float a_depth;
varying vec2 v_uv;
varying float v_alpha;
void main() {
  v_uv = a_uv;
  v_alpha = a_alpha;
  gl_Position = vec4(a_position, a_depth, 1.0);
}`;
}

/**
 * UV 的精度必须是 highp —— 这是**真机专有**的一类画面缺陷的根因：
 * 片元着色器的浮点默认精度是 mediump，Mali 上 mediump 是真的 fp16（10 bit 尾数）；
 * UV 落在 0..1 时绝对步长 ≈ 2^-11 ≈ 0.00049，在 2048² 图集上正好 ≈ 1 texel。
 * 于是「贴图采样点被量化到 texel 网格」，细笔画（嘴线、下巴描边、蕾丝边）在缩小
 * 显示时被间歇性采到 → 肉眼看是**虚线/麻点**；桌面 SwiftShader/ANGLE 把 mediump
 * 当 highp 实现，所以本地永远复现不出来（真机才有）。
 * 顶点着色器里 UV 本来就是 highp，这里把片元侧显式对齐即可，颜色继续 mediump（省 Mali 带宽）。
 */
function uvHighpDecl(webgl2) {
  if (webgl2) return 'in highp vec2 v_uv;';   // ES 3.00 片元着色器一定支持 highp
  return `#ifdef GL_FRAGMENT_PRECISION_HIGH
varying highp vec2 v_uv;
#else
varying vec2 v_uv;
#endif`;
}

function fragmentShaderSource(webgl2) {
  if (webgl2) {
    return `#version 300 es
precision mediump float; // Mali: mediump 比 highp 快，2D 贴图足够
uniform sampler2D u_texture;
${uvHighpDecl(true)}
in float v_alpha;
out vec4 outColor;
void main() {
  // 贴图已在 upload 时预乘 alpha（UNPACK_PREMULTIPLY_ALPHA_WEBGL），
  // 顶点 alpha 同时乘 rgb 和 a，保持预乘不变式。
  vec4 texel = texture(u_texture, v_uv);
  outColor = vec4(texel.rgb * v_alpha, texel.a * v_alpha);
}`;
  }
  return `precision mediump float; // Mali: mediump 比 highp 快，2D 贴图足够
uniform sampler2D u_texture;
${uvHighpDecl(false)}
varying float v_alpha;
void main() {
  vec4 texel = texture2D(u_texture, v_uv);
  gl_FragColor = vec4(texel.rgb * v_alpha, texel.a * v_alpha);
}`;
}

/**
 * 带**256² 图集遮罩**的本体着色器（对齐官方 `CubismClippingManager` + masked shader，§2.3/§2.5）。
 *
 * 官方 `cubism4.min.js` 的 mask 版片元着色器逐字是：
 *     vec4 clipMask = (1.0 - texture2D(s_texture1, v_clipPos.xy / v_clipPos.w)) * u_channelFlag;
 *     float maskVal = clipMask.r + clipMask.g + clipMask.b + clipMask.a;
 *     col_formask  = col_formask * maskVal;
 * 顶点侧 `v_clipPos = u_matrixForDraw * a_position`，其中
 *     u_matrixForDraw = (模型坐标 → 本组 cell 在图集里的 UV)
 * 而 cell 的选取来自 `setupLayoutBounds`：一个遮罩组 = **一个通道 + 一个 cell**。
 *
 * 我们的顶点已经是屏幕 NDC（不是模型坐标），所以这里用两次线性变换复刻同一条链：
 *     ndc01  = a_position * 0.5 + 0.5              // 屏幕 UV
 *     t      = (ndc01 - u_groupBox.xy) / u_groupBox.zw   // 组包围盒内 0..1（等效 mvp⁻¹ 分量）
 *     v_maskUv = u_cellBox.xy + t * u_cellBox.zw   // 本组 cell 的图集 UV
 * 这一步就是 `matrixForDraw`：它只依赖「组包围盒」与「cell 矩形」两个矩形，
 * 与官方「先把模型包围盒映射到 layoutBounds」是同一个仿射映射。
 *
 * 为什么单独一套顶点着色器（而不是复用本体那份 + gl_FragCoord）：`gl_FragCoord` 的精度由
 * 规范钉成 mediump，Mali 上是 fp16；用顶点插值出来的 highp 遮罩 UV 没有这个问题。
 */
function maskVertexShaderSource(webgl2) {
  if (webgl2) {
    return `#version 300 es
layout(location = 0) in vec2 a_position;
layout(location = 1) in vec2 a_uv;
layout(location = 2) in float a_alpha;
uniform vec4 u_groupBox;
uniform vec4 u_cellBox;
out vec2 v_uv;
out float v_alpha;
out highp vec2 v_maskUv;
void main() {
  v_uv = a_uv;
  v_alpha = a_alpha;
  vec2 t = (a_position * 0.5 + 0.5 - u_groupBox.xy) / u_groupBox.zw;
  v_maskUv = u_cellBox.xy + t * u_cellBox.zw;
  gl_Position = vec4(a_position, 0.0, 1.0);
}`;
  }
  return `attribute vec2 a_position;
attribute vec2 a_uv;
attribute float a_alpha;
uniform vec4 u_groupBox;
uniform vec4 u_cellBox;
varying vec2 v_uv;
varying float v_alpha;
varying highp vec2 v_maskUv;
void main() {
  v_uv = a_uv;
  v_alpha = a_alpha;
  vec2 t = (a_position * 0.5 + 0.5 - u_groupBox.xy) / u_groupBox.zw;
  v_maskUv = u_cellBox.xy + t * u_cellBox.zw;
  gl_Position = vec4(a_position, 0.0, 1.0);
}`;
}

function maskFragmentShaderSource(webgl2) {
  // 覆盖度约定（对齐官方 §2.1/§2.4）：**缓冲里存的是「1 - 覆盖度」**，清屏纯白 (1,1,1,1)；
  //   同一个 cell 内多个遮罩源连乘：channel = Π(1 - a_k) → 覆盖度 = 1 - Π(1 - a_k)（软并集）；
  //   本体采样：maskVal = (1 - texel.ch) * channelFlag 求和 = 1 - dot(texel, channelFlag)。
  // 官方把「r+g+b+a 相加」写成并集读法，其实是因为四通道里只有一个 flag 为 1（§2.4）；这里
  // 直接点乘 flag，等价且省 3 次加法。
  const decl = webgl2 ? 'in highp vec2 v_maskUv;' : `#ifdef GL_FRAGMENT_PRECISION_HIGH
varying highp vec2 v_maskUv;
#else
varying vec2 v_maskUv;
#endif`;
  const uniformLines = `uniform sampler2D u_texture;
uniform sampler2D u_mask;
uniform float u_hasPositive;
uniform float u_invertMask;
uniform vec4 u_channelFlag;`;
  // u_hasPositive：本组一个正向源都没有时的兜底（官方语义里「反向」是**被遮罩者**的属性，
  // 遮罩源恒按正向写；见 SPEC §2.6）。u_invertMask 同样是本体的属性。
  const maskLines = `vec4 m = texture(u_mask, v_maskUv);
  float maskVal = 1.0 - dot(m, u_channelFlag);
  maskVal = mix(1.0, maskVal, u_hasPositive);
  maskVal = mix(maskVal, 1.0 - maskVal, u_invertMask);`;
  if (webgl2) {
    return `#version 300 es
precision mediump float;
${uniformLines}
${uvHighpDecl(true)}
in float v_alpha;
${decl}
out vec4 outColor;
void main() {
  vec4 texel = texture(u_texture, v_uv);
  ${maskLines}
  outColor = vec4(texel.rgb * v_alpha * maskVal, texel.a * v_alpha * maskVal);
}`;
  }
  return `precision mediump float;
${uniformLines}
${uvHighpDecl(false)}
varying float v_alpha;
${decl}
void main() {
  vec4 texel = texture2D(u_texture, v_uv);
  ${maskLines.replace(/texture\(/g, 'texture2D(')}
  gl_FragColor = vec4(texel.rgb * v_alpha * maskVal, texel.a * v_alpha * maskVal);
}`;
}

/**
 * 遮罩源写入用的顶点着色器（对齐官方 `vertshadersrcsetupmask.vert` 的 `u_clipMatrix`）：
 * 把屏幕 NDC 映射进**本组 cell 的 NDC**，于是 256² 帧缓冲天然把越界部分裁掉：
 *     t        = (ndc01 - u_groupBox.xy) / u_groupBox.zw   // 组包围盒内 0..1
 *     v_cellUv = t                                          // 给片元做 isInside
 *     gl_Position = vec4((u_cellBox.xy + t * u_cellBox.zw) * 2 - 1, 0, 1)
 * 这一步就是 `matrixForMask`：官方是把 `allClippedDrawRect+5%margin` 映射到 `layoutBounds`，
 * 两者是同一个仿射映射（只差一个坐标系原点）。
 */
function maskSourceVertexShaderSource(webgl2) {
  if (webgl2) {
    return `#version 300 es
layout(location = 0) in vec2 a_position;
layout(location = 1) in vec2 a_uv;
uniform vec4 u_groupBox;
uniform vec4 u_cellBox;
out vec2 v_uv;
out highp vec2 v_cellUv;
void main() {
  v_uv = a_uv;
  vec2 t = (a_position * 0.5 + 0.5 - u_groupBox.xy) / u_groupBox.zw;
  v_cellUv = t;
  vec2 atlas = u_cellBox.xy + t * u_cellBox.zw;
  gl_Position = vec4(atlas * 2.0 - 1.0, 0.0, 1.0);
}`;
  }
  return `attribute vec2 a_position;
attribute vec2 a_uv;
uniform vec4 u_groupBox;
uniform vec4 u_cellBox;
varying vec2 v_uv;
varying highp vec2 v_cellUv;
void main() {
  v_uv = a_uv;
  vec2 t = (a_position * 0.5 + 0.5 - u_groupBox.xy) / u_groupBox.zw;
  v_cellUv = t;
  vec2 atlas = u_cellBox.xy + t * u_cellBox.zw;
  gl_Position = vec4(atlas * 2.0 - 1.0, 0.0, 1.0);
}`;
}

/**
 * 遮罩源写入用的片元着色器（逐字对齐官方 `fragshadersrcsetupmask.frag`）：
 *     gl_FragColor = u_channelFlag * texture.a * isInside
 * - **覆盖度 = 遮罩源自己的贴图 alpha**，不乘 drawable opacity（§2.2 铁律 1/2）；
 * - `isInside` = 本片元是否落在本组 cell 内（0/1 硬裁，§2.2 铁律 3）。
 * 写入混合 `blendFuncSeparate(ZERO, ONE_MINUS_SRC_COLOR, ZERO, ONE_MINUS_SRC_ALPHA)`：
 * `dst = dst * (1 - src)`，初值白 1 → 同组多源连乘 Π(1-a_k)，正是官方的软并集。
 *
 * 为什么必须真的采样贴图 alpha：网格三角形覆盖到的「贴图透明」区域在官方语义下
 * **不构成遮罩**。用 1×1 白纹理 = 网格剪影，等于把遮罩放大到整个三角形范围 → 遮罩恒 ⊇ 本体。
 * 2026-12-14 台架实测（`<local-workdir>/_scratch/abrig`）：xya 的 alpha 版比剪影版少覆盖 3,591/50,427 个
 * 图集纹理元（−7.1%，整帧 360 px，max 83）；hk416 Live2D 上整帧 2,763 px（max 188）。
 * ⇒ 白纹理**只作「源没有可用贴图」的兜底**（`stats.maskNoTexture` 计数），绝不作为常规路径。
 */
function maskSourceFragmentShaderSource(webgl2) {
  const decl = webgl2 ? 'in highp vec2 v_cellUv;' : `#ifdef GL_FRAGMENT_PRECISION_HIGH
varying highp vec2 v_cellUv;
#else
varying vec2 v_cellUv;
#endif`;
  const inside = `float inside = step(0.0, v_cellUv.x) * step(v_cellUv.x, 1.0)
             * step(0.0, v_cellUv.y) * step(v_cellUv.y, 1.0);`;
  if (webgl2) {
    return `#version 300 es
precision mediump float;
uniform sampler2D u_texture;
uniform vec4 u_channelFlag;
${uvHighpDecl(true)}
${decl}
out vec4 outColor;
void main() {
  ${inside}
  float a = texture(u_texture, v_uv).a * inside;
  outColor = u_channelFlag * a;
}`;
  }
  return `precision mediump float;
uniform sampler2D u_texture;
uniform vec4 u_channelFlag;
${uvHighpDecl(false)}
${decl}
void main() {
  float inside = step(0.0, v_cellUv.x) * step(v_cellUv.x, 1.0)
               * step(0.0, v_cellUv.y) * step(v_cellUv.y, 1.0);
  float a = texture2D(u_texture, v_uv).a * inside;
  gl_FragColor = u_channelFlag * a;
}`;
}

/**
 * 创建渲染器。失败（无 WebGL / shader 编译失败 / 上下文异常）一律返回 null，不抛错。
 *
 * @param {{
 *   canvas: any,
 *   prefer?: 'webgl2'|'webgl1',
 *   attrs?: object,
 *   depth?: boolean,
 *   maxVertices?: number,
 *   hidden?: boolean,
 * }} options
 *   `depth: true` = 3D 后端要深度缓冲（等价 attrs.depth = true，后者优先被它覆盖）。
 * @returns {WebGLRenderer|null}
 */
export function createRenderer({ canvas, prefer = 'webgl2', attrs = null, depth, maxVertices = MAX_VERTICES, hidden = false } = {}) {
  if (!canvas || typeof canvas.getContext !== 'function') return null;

  const order = prefer === 'webgl1' ? ['webgl'] : ['webgl2', 'webgl'];
  // depth 选项是 attrs.depth 的语法糖；两者都给时以 attrs 为准（调用方可以显式覆盖成 false），
  // 但 `attrs` 里的**其它**键不会因为 depth 选项而被丢掉（曾经的坑：attrs:{} + depth:true 丢深度）。
  const requested = (attrs || depth === true)
    ? { ...(depth === true ? { depth: true } : null), ...(attrs || {}) }
    : null;
  let gl = null;
  let kind = null;
  for (let i = 0; i < order.length; i++) {
    const type = order[i];
    try {
      const contextAttributes = requested ? { ...CONTEXT_ATTRIBUTES, ...requested } : CONTEXT_ATTRIBUTES;
      gl = canvas.getContext(type, contextAttributes);
    } catch {
      gl = null;
    }
    if (gl && typeof gl.createShader === 'function' && typeof gl.drawElements === 'function') {
      kind = type === 'webgl2' ? 'webgl2' : 'webgl1';
      break;
    }
    gl = null;
  }
  if (!gl) return null;

  const renderer = new WebGLRenderer({ canvas, gl, kind, maxVertices, hidden });
  try {
    renderer._init();
    return renderer;
  } catch {
    // 初始化失败：清理半成品资源，交给调用方回落 Canvas2D。
    // 这里**不**调用 gl.getError()/getShaderInfoLog() 之类会同步管线的接口（错误细节在 _init 内部已经抛出）。
    try { renderer.dispose(); } catch { /* 清理失败也不能抛给调用方 */ }
    return null;
  }
}

export class WebGLRenderer {
  constructor({ canvas, gl, kind, maxVertices = MAX_VERTICES, hidden = false }) {
    this.canvas = canvas;
    this.gl = gl;
    this.kind = kind;
    // 请求值先原样收下：真正的上限在 `_init` 里按**索引宽度能力**夹一次
    // （WebGL2 原生支持 32 位索引；WebGL1 需要 OES_element_index_uint；都没有就只能 65535）。
    // 默认仍是 MAX_VERTICES=65535 → 不显式要更大预算的调用方行为逐字节不变。
    const requested = Math.floor(maxVertices) || MAX_VERTICES;
    this.maxVertices = Math.max(3, Math.min(MAX_VERTICES_UINT, requested));
    this._uintIndexApi = false;
    this._useUintIndex = false;
    this.visible = hidden !== true;
    this.disposed = false;
    this.lastError = '';

    this.width = 1;
    this.height = 1;
    this.dpr = 1;

    this.stats = {
      frames: 0,
      drawCalls: 0,
      triangles: 0,
      vertices: 0,
      meshes: 0,
      runCount: 0,
      culled: 0,
      rejected: 0,
      skippedHidden: 0,
      skippedTransparent: 0,
      missingTexture: 0,
      dropped: 0,
      bufferUploads: 0,
      positionUploads: 0,
      alphaUploads: 0,
      staticUploads: 0,
      uvUploads: 0,
      indexUploads: 0,
      textureUploads: 0,
      textureBytes: 0,
      textureCount: 0,
      // 贴图上传失败次数（真机排障用，2026-12-13 新增）：
      // WebGL 的 texImage2D 遇到「超过 MAX_TEXTURE_SIZE / 显存不足」**不抛异常**，
      // 只把错误码塞进 gl.getError()。以前这里不查，于是超限贴图会被当成「上传成功」，
      // 材质采到一张全黑的贴图 —— 表现就是「模型大面积黑/不显示」，而 stats 全都是 0。
      textureUploadErrors: 0,
      // 被跳过的超限贴图明细（最多留 6 条，写日志/UI 用）
      textureOversize: 0,
      frameCostMs: 0,
      avgFrameCostMs: 0,
      allocations: 0,
      // ── 遮罩 / 混合模式相关的每帧计数 ──
      maskRuns: 0,          // 本帧带遮罩的 run 数（每个 = 一次「查组 → 画本体」）
      maskDraws: 0,         // 本帧遮罩源 drawElements 次数（画进模板 / 图集 cell）
      maskUnsupported: 0,   // 两种遮罩实现都不可用而放弃遮罩的 mesh 数
      maskDropped: 0,       // 遮罩源数据非法/超容量而本帧降级为不裁切的 mesh 数
      maskNoTexture: 0,     // 本帧「遮罩源没有可用贴图 → 用 1×1 白纹理画剪影」的源 draw 次数
      maskInverted: 0,      // 本帧画进去的反向遮罩源个数
      stencilClears: 0,     // 本帧模板缓冲 clear 次数（仅 stencil 模式）
      maskPasses: 0,        // 本帧图集重建次数（官方：每帧最多 1 次「清整张 + 画所有源」）
      maskPassReuse: 0,     // 本帧因「遮罩组已建好」而直接复用 cell 的 run 数
      maskBoundsFallback: 0, // 本帧组包围盒退化（顶点 NaN/空组）而用整幅的组数（应为 0）
      maskPassMs: 0,        // 本帧图集重建的 CPU 侧累计耗时（ms）
      maskGroups: 0,        // 本帧唯一遮罩组数（= 占用的通道/cell 数）
      maskAtlasOverflow: 0, // 遮罩组 > 36、塞不进图集而退回 stencil 的 run 数
      maskAtlasMixed: 0,    // 同组正/反向源混用、图集表达不了而退回 stencil 的 run 数
      maskFallbacks: 0,     // offscreen 不可用 → 回退 stencil 的次数（初始化为一次性事件）
      blendFallbacks: 0,    // blend 取值不认识、回退 normal 的 mesh 数
      // ── 深度缓冲相关的每帧计数（3D 后端；2D 帧恒为 0）──
      depthClears: 0,       // 本帧深度缓冲 clear 次数（有深度缓冲的上下文 = 每帧 1）
      depthMeshes: 0,       // 本帧走深度测试的 mesh 数（不透明 + 半透明）
      depthTransparents: 0, // 其中「半透明桶」的 mesh 数（depthMask(false)）
      depthUploads: 0,      // 深度流 bufferSubData 次数（2D 帧 = 0）
      depthStateChanges: 0, // 本帧 enable/disable(DEPTH_TEST)、depthMask 切换次数
      depthUnavailable: 0,  // 上下文没有深度缓冲而 depth:true 被降级的 mesh 数（应为 0）
      depthMissingStream: 0, // depth:true 但没给 mesh.depths（按 z=0 画，计数）
      // ── 3D 描边（PMX edge）用的最小状态（2D 帧恒为 0）──
      depthFuncChanges: 0,  // 本帧 depthFunc(LESS/LEQUAL) 切换次数
      cullStateChanges: 0,  // 本帧 CULL_FACE 开关/cullFace(FRONT/BACK) 切换次数
      cullUnavailable: 0,   // 上下文没有 cullFace 而 cull:'front'|'back' 被降级为不裁的 mesh 数
      cullMeshes: 0,        // 本帧真的带面剔除提交的 mesh 数
      lequalMeshes: 0,      // 本帧真的用 depthFunc(LEQUAL) 提交的 mesh 数
    };

    this._program = null;
    this._shaders = [];
    this._posBuf = null;
    this._uvBuf = null;
    this._alphaBuf = null;
    this._depthBuf = null;
    this._idxBuf = null;
    this._vao = null;
    this._vaoExt = null;
    this._vaoUnavailable = false;
    this._attribs = null;
    this._uniforms = null;

    this._vertexCapacity = 0;
    this._indexCapacity = 0;
    this._vertexCount = 0;
    this._posData = null;
    this._uvData = null;
    this._alphaData = null;
    this._depthData = null;
    this._eboData = null;
    this._eboUsed = 0;
    this._indexType = 0;
    this._indexBytes = 2;

    this._meshCache = new Map();
    this._textures = new Map();
    this._nextTextureId = 1;
    this._whiteTexture = null;

    // ── 深度缓冲状态（3D 后端）──
    // `_depthApi`：上下文真的给了深度缓冲位 + 着色器有 a_depth 属性 + 三个入口齐全。
    // 三者缺一 → false（此时 `submitMesh({depth:true})` 退化为普通绘制并计 depthUnavailable，
    // 绝不在没有深度缓冲的上下文上 enable(DEPTH_TEST) 假装生效）。
    this.depthBits = 0;
    this._depthApi = false;
    // ── 面剔除 + depthFunc 变体（只服务 3D 描边；2D 路径一次都不会碰）──
    // `_cullApi`：上下文提供 cullFace + enable/disable 才算有面剔除能力。
    // `_cullMode` / `_depthFuncMode`：当前 GL 状态缓存（0 = 不裁 / LESS），避免每 run 重复调用。
    this._cullApi = typeof gl.cullFace === 'function'
      && typeof gl.enable === 'function'
      && typeof gl.disable === 'function'
      && Number(gl.CULL_FACE) > 0
      && Number(gl.FRONT) > 0
      && Number(gl.BACK) > 0;
    this._cullMode = 0;
    this._depthFuncMode = 0;
    // 当前 GL 状态（缓存，避免每 run 重复调用；-1 = 未知，下一 run 强制重设）
    this._depthTestOn = false;
    this._depthWrites = true;
    this._depthDirty = false;      // 本帧深度流是否需要重新上传（2D 帧保持 false → 零上传）
    /** 能力协商结果（适配器只读；pmx/gltf 据此决定要不要 CPU 画家排序兜底） */
    this.capabilities = { depth: false, stencil: false, offscreenMask: false, cull: false };

    // ── 遮罩状态 ──
    // 三种实现由 `maskMode` 选择（Live2D 宿主页 / 适配器默认 'offscreen'，见 docs/RENDERER_SPEC.md 附录 C）：
    //   offscreen：官方 256² 图集 cell 语义（§2.1~§2.5）。遮罩组 = 通道 + cell，覆盖度取自
    //              遮罩源**贴图 alpha**，缓冲存 1-覆盖度，采样取 1-texel。边缘有双线性过渡。
    //   stencil  ：1 bit 模板位编码（旧实现，offscreen 不可用时的降级目标，也是本类直接构造的默认）。
    //   none     ：完全不做遮罩（排障用；眼球/嘴内这类 drawable 会溢出色块）。
    // 2026-12-17 真机眼睑截断 RCA（docs/EYE_ISSUE_RCA_2026-12-17.md）：stencil 沿遮罩源网格剪影
    // 硬切 hk416 虹膜上缘（离线对照官方 701 px >24；offscreen 仅 12 px），宿主页 applyMaskPolicy()
    // 与 Live2DAdapter.options 的默认都已改为 'offscreen'。这里保留 'stencil' 作为直连调用者的
    // 起点：真实宿主里 `Live2DAdapter._syncMaskMode()` 在首帧前就会按 adapter.options.maskMode 覆盖它。
    this.maskMode = 'stencil';
    // 注意：`Live2DAdapter._syncMaskMode()` 会用 `adapter.options.maskMode` 覆盖这个默认值；
    // 宿主页 `applyMaskPolicy()` 默认同样是 'offscreen'（如需回退可 ?maskMode=stencil）。
    this._maskModeActive = 'none';      // 本上下文实际生效的实现（探测/降级后）
    // `_stencilApi`：上下文是否提供模板入口。真的 WebGL 一定有，但 mock/受限上下文可能没有，
    // 所以**不是**靠 trust 调 `stencilFunc()`，而是在 _init 里探测（缺了就退化为不裁切 + 计数）。
    this._stencilApi = false;
    // `_offscreenMaskApi`：是否具备离屏 FBO 能力（mock 上下文通常没有 → 自动退回 stencil，
    // 老测试的「模板调用序列」断言因此完全不受影响）。
    this._offscreenMaskApi = false;
    this._maskProgram = null;
    this._maskUniforms = null;
    this._maskProgramActive = false;
    this._maskSourceProgram = null;
    this._maskSourceUniforms = null;
    this._maskFbo = null;
    this._maskTexture = null;
    this._maskTexWidth = 0;
    this._maskTexHeight = 0;
    this._maskTargetFailed = false;
    this._maskFboBound = false;        // 图集 FBO 当前是否绑定（readPixels 后要按它恢复）
    // 图集分组（每帧重建，数组/对象池化）：见 _buildMaskAtlas。
    // 每个 group = { sig,sigLen, channel, cellX,cellY,cellW,cellH, boxX,boxY,boxW,boxH,
    //                runIndex, srcStart, srcCount, srcIndexCounts[], srcTextures[],
    //                invertedOnly, boundsValid }
    this._maskGroupPool = [];
    this._maskGroups = 0;              // 本帧实际使用的 group 数
    this._maskSig = new Int32Array(96);
    this._maskAtlasReady = false;      // 本帧图集是否已重建（每帧一次，见 beginFrame）
    this._maskChannelFlags = [
      new Float32Array([1, 0, 0, 0]),
      new Float32Array([0, 1, 0, 0]),
      new Float32Array([0, 0, 1, 0]),
      new Float32Array([0, 0, 0, 1]),
    ];
    // 遮罩探针（默认关）：打开后每次图集重建都会在「clear 后」「画完所有源后」各读回一次
    // 整张 256²（65,536 纹理元，一次 readPixels），结果记进 `_maskProbe`。
    // 用途：把「遮罩到底有没有生效」从猜测变成断言 —— 见 debugReadMaskAll() 与附录 C.2。
    this.debugMaskProbe = 0;           // >0：再探这么多轮图集重建
    this._maskProbe = [];              // 最近若干条 probe 记录
    this._maskProbePixels = null;      // 整幅读回复用缓冲（256²×4 = 256 KB）
    // 遮罩源几何缓存：key（调用方给的 id 或 indices 引用）→ { slot, vertexCount, indexCount, indices }。
    // 同一个遮罩源被多个 drawable 复用时只占一段全局顶点 slot（hk416：18 次引用 → 9 个源）。
    this._maskCache = new Map();
    this._maskValidation = { ok: false, reason: '', vertexCount: 0, indexCount: 0, triangles: 0, badIndex: -1 };

    this._drawList = [];
    this._prevDrawList = [];
    this._runs = [];
    this._runCount = 0;
    this._runsDirty = false;

    this._validation = { ok: false, reason: '', vertexCount: 0, indexCount: 0, triangles: 0, badIndex: -1 };
    this._bounds = { minX: 0, minY: 0, maxX: 0, maxY: 0, valid: false };
    this._view = NDC_VIEW;

    this._clearColor = new Float32Array([0, 0, 0, 0]);
    this._clearColorDirty = true;
    this._boundTextureId = -1;
    this._boundBlendId = -1;
    // 当前绑定的 program（'main' | 'mask'）：两套 program 共用同一组属性位置与 VAO，
    // 只有遮罩 run 才切到 mask program，切回来时不需要重配顶点指针。
    this._programActive = 'main';

    this._uvDirty = false;
    this._uvDirtyFrom = 0;
    this._uvDirtyTo = 0;
    this._alphaDirty = false;

    this._frameActive = false;
    this._skipFrame = false;
    this._frameStart = 0;
    this._lost = false;
    this._initialized = false;
  }

  // ────────────────────────────── 初始化 ──────────────────────────────

  _init() {
    const gl = this.gl;

    // 设备能力上限（真机排障/降级决策用）：MAX_TEXTURE_SIZE 是硬限制，
    // 4096² 的 MMD 贴图在某些设备/WebView 上就是传不上去（texImage2D 只置错误码不抛）。
    this.maxTextureSize = 0;
    try {
      if (gl.MAX_TEXTURE_SIZE !== undefined && typeof gl.getParameter === 'function') {
        const n = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) | 0;
        // < 256 只可能来自 mock/异常上下文（真机最小也有 1024），按「未知」处理
        this.maxTextureSize = n >= 256 ? n : 0;
      }
    } catch {
      this.maxTextureSize = 0;
    }

    // 模板入口探测：只有在**真的**拿得到这 4 个入口、且上下文真的有模板缓冲位时，
    // 才允许走遮罩路径。这样三种环境都不会崩：
    //   - mock/受限上下文（没有 stencil* 方法）→ 遮罩退化为不裁切 + stats.maskUnsupported；
    //   - 调用方用 attrs 覆盖成 stencil:false（STENCIL_BITS = 0）→ 同样退化，而不是
    //     「EQUAL 恒通过、遮罩静默失效」；
    //   - 真 GL → 正常走模板遮罩。
    this._stencilApi = typeof gl.stencilFunc === 'function'
      && typeof gl.stencilOp === 'function'
      && typeof gl.stencilMask === 'function'
      && typeof gl.clearStencil === 'function';
    if (this._stencilApi) {
      try {
        this._stencilApi = (Number(gl.getParameter(gl.STENCIL_BITS)) | 0) > 0;
      } catch {
        this._stencilApi = false;
      }
    }

    // 离屏遮罩入口探测：FBO + 纹理附件 + 完整性查询，一个都不能少。
    // 缺任何一个（mock/受限上下文）就**静默**退回 stencil —— 这不是错误，是能力协商。
    this._offscreenMaskApi = typeof gl.createFramebuffer === 'function'
      && typeof gl.bindFramebuffer === 'function'
      && typeof gl.framebufferTexture2D === 'function'
      && typeof gl.checkFramebufferStatus === 'function'
      && typeof gl.deleteFramebuffer === 'function'
      && Number(gl.FRAMEBUFFER_COMPLETE) > 0;
    this._maskModeActive = resolveMaskMode(this.maskMode, this._offscreenMaskApi, this._stencilApi);
    if (this.maskMode === 'offscreen' && this._maskModeActive !== 'offscreen') {
      this.stats.maskFallbacks++;
    }

    // ── 深度缓冲入口探测（3D 后端；2D 上下文 depth:false → DEPTH_BITS = 0）──
    // 三个条件全满足才算「有深度」：
    //   1) 上下文真有深度位（getParameter(DEPTH_BITS) > 0）—— attrs.depth=false 时一定是 0；
    //   2) 三个入口都在（enable/disable 之外还要 depthFunc/clearDepth/depthMask；mock 上下文常常没有）；
    //   3) 着色器里拿得到 a_depth（下面 program 建好后补判）。
    // 缺一个就 `_depthApi=false`：`submitMesh({depth:true})` 退化成普通绘制 + 计 depthUnavailable。
    this.depthBits = 0;
    try {
      if (gl.DEPTH_BITS !== undefined) this.depthBits = Number(gl.getParameter(gl.DEPTH_BITS)) | 0;
    } catch {
      this.depthBits = 0;
    }
    const depthEntry = typeof gl.depthFunc === 'function'
      && typeof gl.clearDepth === 'function'
      && typeof gl.depthMask === 'function'
      && typeof gl.enable === 'function'
      && typeof gl.disable === 'function';
    this._depthApi = depthEntry && this.depthBits > 0;
    // ── 32 位索引能力（只在顶点预算 > 65535 时才需要；默认路径完全不用）──
    // WebGL2 是核心特性；WebGL1 要 OES_element_index_uint。拿不到就把预算夹回 65535，
    // 绝不出现「16 位索引写进 >65535 的 slot」这种越界顶点（那会把三角形拉满屏幕）。
    let uintOk = this.kind === 'webgl2';
    if (!uintOk && typeof gl.getExtension === 'function') {
      try {
        uintOk = !!gl.getExtension('OES_element_index_uint');
      } catch {
        uintOk = false;
      }
    }
    this._uintIndexApi = uintOk && Number(gl.UNSIGNED_INT) > 0;
    if (!this._uintIndexApi && this.maxVertices > MAX_VERTICES) this.maxVertices = MAX_VERTICES;
    this._useUintIndex = false;
    this.capabilities.stencil = this._stencilApi;
    this.capabilities.offscreenMask = this._offscreenMaskApi;
    this.capabilities.cull = this._cullApi;
    this.capabilities.depth = false;   // program 建好、确认 a_depth 位置后再定

    this._program = this._createProgram();
    this._attribs = {
      position: gl.getAttribLocation(this._program, ATTR_POSITION),
      uv: gl.getAttribLocation(this._program, ATTR_UV),
      alpha: gl.getAttribLocation(this._program, ATTR_ALPHA),
      depth: gl.getAttribLocation(this._program, ATTR_DEPTH),
    };
    if (this._attribs.position < 0 || this._attribs.uv < 0 || this._attribs.alpha < 0) {
      throw new Error('WebGLRenderer: 着色器属性缺失');
    }
    // 第三步判据：着色器里必须真有 a_depth（优化器把没用到的属性删掉时 location = -1）。
    // 拿不到就整体放弃深度路径 —— 宁可退回画家算法，也不画「所有片元 z=0、只有第一批可见」。
    if (this._depthApi && this._attribs.depth < 0) this._depthApi = false;
    this.capabilities.depth = this._depthApi;
    this._uniforms = { texture: gl.getUniformLocation(this._program, UNIFORM_TEXTURE) };

    gl.useProgram(this._program);
    if (this._uniforms.texture) gl.uniform1i(this._uniforms.texture, 0);
    this._programActive = 'main';

    // 单 VAO：所有 mesh 共用同一组全局静态/动态流，属性指针只配一次。
    // 每帧重建 VAO/重设指针在 Mali 上会带来可观的驱动开销（134 drawable 时尤其明显）。
    this._createBuffers();
    this._createWhiteTexture();
    this._applyInitialState();

    const canvasWidth = Number(this.canvas.width);
    const canvasHeight = Number(this.canvas.height);
    this.width = canvasWidth > 0 ? canvasWidth : 300;
    this.height = canvasHeight > 0 ? canvasHeight : 150;
    this.dpr = 1;
    gl.viewport(0, 0, Math.round(this.width), Math.round(this.height));
    this._indexType = gl.UNSIGNED_SHORT;
    this._indexBytes = 2;
    this._initialized = true;
  }

  _createProgram() {
    const gl = this.gl;
    const webgl2 = this.kind === 'webgl2';
    const vertex = gl.createShader(gl.VERTEX_SHADER);
    const fragment = gl.createShader(gl.FRAGMENT_SHADER);
    if (!vertex || !fragment) throw new Error('WebGLRenderer: createShader 失败');
    this._shaders.push(vertex, fragment);
    gl.shaderSource(vertex, vertexShaderSource(webgl2));
    gl.compileShader(vertex);
    if (!gl.getShaderParameter(vertex, gl.COMPILE_STATUS)) {
      // 只有失败路径读 infoLog：它可能强制驱动同步，不能出现在每帧热路径。
      throw new Error(`WebGLRenderer: vertex shader 编译失败 ${gl.getShaderInfoLog(vertex) || ''}`);
    }
    gl.shaderSource(fragment, fragmentShaderSource(webgl2));
    gl.compileShader(fragment);
    if (!gl.getShaderParameter(fragment, gl.COMPILE_STATUS)) {
      throw new Error(`WebGLRenderer: fragment shader 编译失败 ${gl.getShaderInfoLog(fragment) || ''}`);
    }

    const program = gl.createProgram();
    if (!program) throw new Error('WebGLRenderer: createProgram 失败');
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`WebGLRenderer: program link 失败 ${gl.getProgramInfoLog(program) || ''}`);
    }
    // link 成功后 shader 对象即可释放（驱动分配的编译资源在 link 时已转移）
    gl.detachShader(program, vertex);
    gl.detachShader(program, fragment);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    this._shaders.length = 0;
    return program;
  }

  /**
   * 懒创建「遮罩本体」program。只有真的出现带遮罩的 run、且走 offscreen 时才编译：
   * 无遮罩模型（大量第三方卡）不会为这个 program 付一次编译 + link 的启动代价。
   */
  _ensureMaskProgram() {
    if (this._maskProgram) return true;
    const gl = this.gl;
    const webgl2 = this.kind === 'webgl2';
    let vertex = null;
    let fragment = null;
    let program = null;
    try {
      vertex = gl.createShader(gl.VERTEX_SHADER);
      fragment = gl.createShader(gl.FRAGMENT_SHADER);
      if (!vertex || !fragment) return false;
      gl.shaderSource(vertex, maskVertexShaderSource(webgl2));
      gl.compileShader(vertex);
      if (!gl.getShaderParameter(vertex, gl.COMPILE_STATUS)) {
        this.lastError = 'mask-vertex-shader-failed';
        return false;
      }
      gl.shaderSource(fragment, maskFragmentShaderSource(webgl2));
      gl.compileShader(fragment);
      if (!gl.getShaderParameter(fragment, gl.COMPILE_STATUS)) {
        this.lastError = 'mask-fragment-shader-failed';
        return false;
      }
      program = gl.createProgram();
      if (!program) return false;
      gl.attachShader(program, vertex);
      gl.attachShader(program, fragment);
      // WebGL1 下两个 program 的 attribute location 不保证一致，而 VAO 里的顶点格式是
      // 按位置号固定下来的 —— 显式绑一次，保证两套 program 共用同一份 VAO 配置。
      if (typeof gl.bindAttribLocation === 'function') {
        gl.bindAttribLocation(program, 0, ATTR_POSITION);
        gl.bindAttribLocation(program, 1, ATTR_UV);
        gl.bindAttribLocation(program, 2, ATTR_ALPHA);
      }
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        this.lastError = 'mask-program-link-failed';
        return false;
      }
      gl.detachShader(program, vertex);
      gl.detachShader(program, fragment);
      this._maskProgram = program;
      // link 成功后 shader 对象即可释放（与 _createProgram 同款）：以前只 detach 不 delete，
      // mask program 的两个 shader 会一直留到 dispose（一次性 2 个，但不是零泄漏）。
      try { gl.deleteShader(vertex); } catch { /* ignore */ }
      try { gl.deleteShader(fragment); } catch { /* ignore */ }
      vertex = null;
      fragment = null;
      this._maskUniforms = {
        texture: gl.getUniformLocation(program, UNIFORM_TEXTURE),
        mask: gl.getUniformLocation(program, UNIFORM_MASK),
        hasPositive: gl.getUniformLocation(program, UNIFORM_MASK_HAS_POSITIVE),
        invert: gl.getUniformLocation(program, UNIFORM_MASK_INVERT),
        channel: gl.getUniformLocation(program, UNIFORM_MASK_CHANNEL),
        groupBox: gl.getUniformLocation(program, UNIFORM_MASK_GROUP_BOX),
        cellBox: gl.getUniformLocation(program, UNIFORM_MASK_CELL_BOX),
      };
      // ⚠️ uniform1i 作用于**当前绑定的 program**：必须先 useProgram，否则这些 sampler 会
      // 被写到别的 program 上，本 program 的 sampler 保持默认 0 —— 后果是 u_hasPositive=0
      // 让 maskVal 恒等于 1（看起来「遮罩完全不生效」，极难排查）。踩过一次。
      gl.useProgram(program);
      if (this._maskUniforms.texture) gl.uniform1i(this._maskUniforms.texture, 0);
      if (this._maskUniforms.mask) gl.uniform1i(this._maskUniforms.mask, 1);
      if (this._maskUniforms.hasPositive) gl.uniform1f(this._maskUniforms.hasPositive, 1);
      if (this._maskUniforms.invert) gl.uniform1f(this._maskUniforms.invert, 0);
      this._programActive = 'mask';
      // 遮罩源写入用的 program（覆盖度 = 源贴图 alpha，按通道写进图集 cell，§2.2）
      if (!this._maskSourceProgram) {
        let svs = null;
        let sfs = null;
        let sp = null;
        // try/finally：任何失败路径（shader 编译失败 / program 链接失败 / 只建出一个 shader /
        // 中途抛异常）都必须把已创建的 GL 对象删掉。旧实现里链接失败的 program 既不赋值给
        // this._maskSourceProgram 也不 deleteProgram → 永久泄漏；而 mask program 的 shader
        // 在成功路径上也没有 delete。2026-12-15 审查修复（test/webgl-mask.mjs 有断言）。
        try {
          svs = gl.createShader(gl.VERTEX_SHADER);
          sfs = gl.createShader(gl.FRAGMENT_SHADER);
          if (svs && sfs) {
            gl.shaderSource(svs, maskSourceVertexShaderSource(webgl2));
            gl.compileShader(svs);
            gl.shaderSource(sfs, maskSourceFragmentShaderSource(webgl2));
            gl.compileShader(sfs);
            if (gl.getShaderParameter(svs, gl.COMPILE_STATUS) && gl.getShaderParameter(sfs, gl.COMPILE_STATUS)) {
              sp = gl.createProgram();
              if (sp) {
                gl.attachShader(sp, svs);
                gl.attachShader(sp, sfs);
                if (typeof gl.bindAttribLocation === 'function') {
                  gl.bindAttribLocation(sp, 0, ATTR_POSITION);
                  gl.bindAttribLocation(sp, 1, ATTR_UV);
                  // 源 program 不读 a_alpha（官方的 setup-mask 不用 drawable opacity，§2.2 铁律 2），
                  // 但位置仍要显式绑：VAO 的格式是按位置号固定的。
                  gl.bindAttribLocation(sp, 2, ATTR_ALPHA);
                }
                gl.linkProgram(sp);
                if (gl.getProgramParameter(sp, gl.LINK_STATUS)) {
                  gl.detachShader(sp, svs);
                  gl.detachShader(sp, sfs);
                  this._maskSourceProgram = sp;
                  sp = null; // 所有权已转交：finally 里不能再删它
                  this._maskSourceUniforms = {
                    texture: gl.getUniformLocation(this._maskSourceProgram, UNIFORM_TEXTURE),
                    channel: gl.getUniformLocation(this._maskSourceProgram, UNIFORM_MASK_CHANNEL),
                    groupBox: gl.getUniformLocation(this._maskSourceProgram, UNIFORM_MASK_GROUP_BOX),
                    cellBox: gl.getUniformLocation(this._maskSourceProgram, UNIFORM_MASK_CELL_BOX),
                  };
                  // 同上的坑：sampler uniform 只在**绑定的 program** 上生效
                  gl.useProgram(this._maskSourceProgram);
                  if (this._maskSourceUniforms.texture) gl.uniform1i(this._maskSourceUniforms.texture, 0);
                  gl.useProgram(this._maskProgram);
                }
              }
            }
          }
        } finally {
          try { if (svs) gl.deleteShader(svs); } catch { /* ignore */ }
          try { if (sfs) gl.deleteShader(sfs); } catch { /* ignore */ }
          try { if (sp) gl.deleteProgram(sp); } catch { /* ignore */ }
        }
      }
      return true;
    } catch {
      this.lastError = 'mask-program-exception';
      return false;
    } finally {
      // 编译失败的 shader 一定要删，否则每次尝试都漏两个对象
      if (!this._maskProgram) {
        try { if (vertex) gl.deleteShader(vertex); } catch { /* ignore */ }
        try { if (fragment) gl.deleteShader(fragment); } catch { /* ignore */ }
        try { if (program) gl.deleteProgram(program); } catch { /* ignore */ }
      }
    }
  }

  /**
   * 懒创建遮罩图集：**256×256 RGBA8** 纹理 + FBO（官方 `_clippingMaskBufferSize` 默认值）。
   *
   * 为什么是 256² 而不是画布尺寸（旧实现是全屏 FBO）：
   *   - 这是官方的**真实分辨率**资源。XYA 有 15~20 个遮罩组 → 官方落到「每通道 3~4 个 cell」，
   *     每组的有效分辨率 ≈85×85，远小于屏幕；遮罩边缘天生是「低分辨率 + 双线性放大」的软边。
   *     用全屏 FBO 等于把遮罩精度提高一个数量级，A/B 永远差一截（§7-#3）；
   *   - 每帧只清一次整张 256²（65,536 texel），比按 run 清全屏包围盒便宜得多；
   *   - 与画布尺寸解耦 → 不再占用 2584×1828×4 B ≈ 18.9 MB 的显存。
   *
   * 失败（FBO 不完整 / 纹理分配失败）会置 _maskTargetFailed 并让遮罩降级到 stencil，
   * 而不是静默画出错色块。
   */
  _ensureMaskTarget() {
    const gl = this.gl;
    if (this._maskTargetFailed) return false;
    const size = MASK_ATLAS_SIZE;
    if (this._maskFbo && this._maskTexture && this._maskTexWidth === size && this._maskTexHeight === size) return true;
    try {
      if (!this._maskTexture) this._maskTexture = gl.createTexture();
      if (!this._maskFbo) this._maskFbo = gl.createFramebuffer();
      if (!this._maskTexture || !this._maskFbo) { this._maskTargetFailed = true; return false; }
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this._maskTexture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      // LINEAR 是「遮罩边缘带亚像素过渡」的来源：cell 只有 85²，放大到屏幕必然走双线性。
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this._maskFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this._maskTexture, 0);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.activeTexture(gl.TEXTURE0);
      if (status !== gl.FRAMEBUFFER_COMPLETE) { this._maskTargetFailed = true; return false; }
      this._maskTexWidth = size;
      this._maskTexHeight = size;
      this.stats.allocations += 2;
      return true;
    } catch {
      try { gl.bindFramebuffer(gl.FRAMEBUFFER, null); } catch { /* ignore */ }
      try { gl.activeTexture(gl.TEXTURE0); } catch { /* ignore */ }
      this._maskTargetFailed = true;
      return false;
    }
  }

  /**
   * offscreen 不可用（探测失败 / FBO 建不起来 / program 编不过）时的统一下沉：
   * 把本帧剩余遮罩永久切到 stencil（或 none），只记一次 lastError 供排障。
   */
  _degradeMaskMode(reason) {
    this._maskTargetFailed = true;
    const next = this._stencilApi ? 'stencil' : 'none';
    if (this._maskModeActive !== next) {
      this._maskModeActive = next;
      this.stats.maskFallbacks++;
      if (!this.lastError) this.lastError = 'mask-' + reason;
    }
  }

  _createBuffers() {
    const gl = this.gl;
    this._posBuf = gl.createBuffer();
    this._uvBuf = gl.createBuffer();
    this._alphaBuf = gl.createBuffer();
    // 深度流只在真有深度缓冲的上下文里分配：2D 上下文连这条 buffer 都不存在（零成本）。
    this._depthBuf = this._depthApi ? gl.createBuffer() : null;
    this._idxBuf = gl.createBuffer();
    if (!this._posBuf || !this._uvBuf || !this._alphaBuf || !this._idxBuf) {
      throw new Error('WebGLRenderer: createBuffer 失败');
    }
    if (this._depthApi && !this._depthBuf) this._depthApi = false;
    // 初始容量按 maxVertices 截断：测试/小画布上不需要一上来就分配 4096 个顶点
    const initialVertices = Math.min(INITIAL_VERTICES, this.maxVertices);
    this._ensureCapacity(initialVertices, initialVertices * 3);
  }

  _applyInitialState() {
    const gl = this.gl;
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.SCISSOR_TEST);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    // 预乘 alpha 的标准 over 混合：ONE / 1-SRC_ALPHA。
    // 用 blendFunc 而不是在 shader 里手算：固定功能混合在 Mali 上是免费的，
    // shader 里多一次 dst 采样反而会破坏 tile 内存里的片上读取。
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.colorMask(true, true, true, true);
    gl.activeTexture(gl.TEXTURE0);
    // 上传贴图时翻 Y、预乘 alpha：
    //  - FlipY：Cubism/GL 的 v=0 在底边，而图片第 0 行是顶边；
    //  - Premultiply：PNG 是直通 alpha，预乘后线性采样不会渗出黑边，也省掉 shader 里的乘法。
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    this._boundBlendId = BLEND.NORMAL;
    // 模板写入掩码 / 比较函数只在初始化设一次：遮罩 pass 会改 stencilFunc/stencilOp，
    // 但 stencilMask 我们始终要求 0xFF（否则后续的 clear 会被掩掉，残留值会污染参考值代数）。
    if (this._stencilApi) {
      gl.stencilMask(0xFF);
      gl.stencilFunc(gl.ALWAYS, 0, 0xFF);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
    }
    // 深度：**模板与深度是两件事**，这里只碰深度那部分状态。
    //   - 默认仍然是 disable(DEPTH_TEST)（2D 路径），
    //   - depthFunc(LESS) = 近者胜（配 a_depth 的 NDC z：近小远大），
    //   - depthMask(true) + clearDepth(1)：帧首 clear 必须先把写掩码打开，否则清除被屏蔽。
    if (this._depthApi) {
      gl.depthFunc(gl.LESS);
      gl.depthMask(true);
      gl.clearDepth(1);
      this._depthTestOn = false;
      this._depthWrites = true;
      this._depthFuncMode = 0;      // 0 = LESS（默认；LEQUAL 只由 3D 描边 run 临时切换）
    }
    // 面剔除默认关：2D/普通 3D 帧完全不碰 CULL_FACE（= 引入描边前的行为）。
    this._cullMode = 0;
  }

  _createWhiteTexture() {    const gl = this.gl;
    const texture = gl.createTexture();
    if (!texture) return;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    // 1x1 纯白，作为无贴图 mesh（纯色 UI/占位三角形）的兜底采样源
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this._whiteTexture = {
      id: 0,
      key: '__white__',
      glTexture: texture,
      width: 1,
      height: 1,
      bytes: 0,
      renderer: this,
    };
  }

  _setupVertexArray() {
    const gl = this.gl;
    if (this._vao === null && !this._vaoUnavailable) {
      if (this.kind === 'webgl2' && typeof gl.createVertexArray === 'function') {
        this._vao = gl.createVertexArray();
      } else if (typeof gl.getExtension === 'function') {
        this._vaoExt = gl.getExtension('OES_vertex_array_object');
        if (this._vaoExt && typeof this._vaoExt.createVertexArrayOES === 'function') {
          this._vao = this._vaoExt.createVertexArrayOES();
        }
      }
      if (!this._vao) this._vaoUnavailable = true;
    }
    if (this._vao) this._bindVertexArray(this._vao);

    gl.bindBuffer(gl.ARRAY_BUFFER, this._posBuf);
    gl.enableVertexAttribArray(this._attribs.position);
    gl.vertexAttribPointer(this._attribs.position, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this._uvBuf);
    gl.enableVertexAttribArray(this._attribs.uv);
    gl.vertexAttribPointer(this._attribs.uv, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this._alphaBuf);
    gl.enableVertexAttribArray(this._attribs.alpha);
    gl.vertexAttribPointer(this._attribs.alpha, 1, gl.FLOAT, false, 0, 0);

    // 深度流：**只有有深度缓冲的上下文才配这个属性指针**。
    // 2D 上下文 `a_depth` 保持关闭 → 常量 0.0（着色器里 gl_Position.z = 0），
    // 与历史「gl_Position = vec4(a_position, 0.0, 1.0)」逐字节一致。
    if (this._depthApi && this._attribs.depth >= 0 && this._depthBuf) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this._depthBuf);
      gl.enableVertexAttribArray(this._attribs.depth);
      gl.vertexAttribPointer(this._attribs.depth, 1, gl.FLOAT, false, 0, 0);
    }

    // EBO 绑定属于 VAO 状态；在 VAO 内绑定一次即可
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this._idxBuf);
    if (this._vao) this._bindVertexArray(null);
  }

  _bindVertexArray(vao) {
    const gl = this.gl;
    if (this.kind === 'webgl2' && typeof gl.bindVertexArray === 'function') {
      gl.bindVertexArray(vao);
    } else if (this._vaoExt) {
      this._vaoExt.bindVertexArrayOES(vao);
    }
  }

  /**
   * 扩容并重建全局流。只在「新 mesh / 更多顶点」时发生，稳态帧不调用。
   * 注意：扩容会上传一次完整静态流，但这是结构性变更，不是每帧成本。
   */
  _ensureCapacity(minVertices, minIndices) {
    if (minVertices <= this._vertexCapacity && minIndices <= this._indexCapacity) return false;
    let vertexCapacity = this._vertexCapacity > 0 ? this._vertexCapacity : 32;
    while (vertexCapacity < minVertices) vertexCapacity *= 2;
    vertexCapacity = Math.min(vertexCapacity, this.maxVertices);
    if (vertexCapacity < minVertices) return false;

    let indexCapacity = this._indexCapacity > 0 ? this._indexCapacity : 96;
    while (indexCapacity < minIndices) indexCapacity *= 2;
    while (indexCapacity < vertexCapacity * 3) indexCapacity *= 2;
    // 索引宽度：顶点容量一旦超过 16 位索引能表达的范围，就必须换成 Uint32 EBO。
    const needUint = vertexCapacity > MAX_VERTICES;
    if (needUint && !this._uintIndexApi) return false;

    const oldPosData = this._posData;
    const oldUvData = this._uvData;
    const oldAlphaData = this._alphaData;
    const oldDepthData = this._depthData;
    const oldEboData = this._eboData;
    const usedVertices = Math.min(this._vertexCount, vertexCapacity);
    const usedIndices = Math.min(this._eboUsed, indexCapacity);

    this._posData = new Float32Array(vertexCapacity * 2);
    this._uvData = new Float32Array(vertexCapacity * 2);
    this._alphaData = new Float32Array(vertexCapacity);
    // 深度流：没有深度缓冲的上下文不分配（2D 零成本）；有则清零扩容拷贝
    this._depthData = this._depthApi ? new Float32Array(vertexCapacity) : null;
    if (needUint !== this._useUintIndex) {
      this._useUintIndex = needUint;
      this._indexType = needUint ? this.gl.UNSIGNED_INT : this.gl.UNSIGNED_SHORT;
      this._indexBytes = needUint ? 4 : 2;
    }
    this._eboData = needUint ? new Uint32Array(indexCapacity) : new Uint16Array(indexCapacity);
    if (oldPosData) {
      this._posData.set(oldPosData.subarray(0, usedVertices * 2));
      this._uvData.set(oldUvData.subarray(0, usedVertices * 2));
      this._alphaData.set(oldAlphaData.subarray(0, usedVertices));
      if (this._depthData && oldDepthData) this._depthData.set(oldDepthData.subarray(0, usedVertices));
    }
    if (oldEboData) this._eboData.set(oldEboData.subarray(0, usedIndices));

    this._vertexCapacity = vertexCapacity;
    this._indexCapacity = indexCapacity;
    this.stats.allocations++;

    if (!this._posBuf) return true;
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this._posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this._posData, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this._uvBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this._uvData, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this._alphaBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this._alphaData, gl.DYNAMIC_DRAW);
    if (this._depthBuf && this._depthData) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this._depthBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this._depthData, gl.DYNAMIC_DRAW);
      this._depthDirty = true;
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this._idxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, this._eboData, gl.STATIC_DRAW);
    this._setupVertexArray();
    return true;
  }

  // ────────────────────────────── 纹理 ──────────────────────────────

  /**
   * 上传贴图（整个生命周期只做一次）。
   * @param {string|number} key
   * @param {{width:number,height:number,data?:Uint8Array|Uint8ClampedArray}|any} source
   *        - `{width,height,data}`：裸 RGBA 数据（若 alpha 非 255，调用方需自行预乘）
   *        - 其它：浏览器可上传的图片源（HTMLImageElement / ImageBitmap / canvas）
   * @param {{filter?:'linear'|'nearest'}} [options]
   * @returns {object|null} 纹理记录；失败返回 null（不抛错）
   */
  registerTexture(key, source, options = {}) {
    if (this.disposed || !source) return null;
    let id = key;
    if (id === undefined || id === null) id = `__tex_${this._nextTextureId}`;
    const existing = this._textures.get(id);
    // 贴图不可变：同 key 重复注册直接复用，避免每帧/每次换装重复 texImage2D
    if (existing) return existing;

    const width = Number(source.naturalWidth || source.width || 0);
    const height = Number(source.naturalHeight || source.height || 0);
    if (!(width > 0) || !(height > 0) || !Number.isFinite(width) || !Number.isFinite(height)) return null;

    // 超过设备 MAX_TEXTURE_SIZE 的贴图**必然传不上去**（WebGL 不会抛错，只会置错误码，
    // 结果是材质采到一张全黑贴图 —— 「模型大面积黑」的经典成因）。
    // 这里提前拒绝并记数，让调用方走纯色/降采样兜底，而不是悄悄画黑。
    //
    // 为什么不用 gl.getError() 事后检查：本渲染器的硬契约是「热路径/全程不调 getError」
    // （test/webgl.mjs 有两条断言守着它 —— getError 是同步点，在 Mali/Adreno 上会掉帧）。
    // 尺寸上限这条判断是纯数值比较、零 GL 调用，能覆盖「4096² 贴图在 2048 上限设备上」这一
    // 类确定性失败；显存不足（OUT_OF_MEMORY）属于不可检测的部分，靠调用方降采样规避。
    // 小于 256 的 maxTextureSize 只可能来自 mock/异常上下文，按「未知」处理（不做拦截）。
    if (this.maxTextureSize >= 256
      && (width > this.maxTextureSize || height > this.maxTextureSize)) {
      this.stats.textureOversize++;
      this.stats.textureUploadErrors++;
      return null;
    }

    const gl = this.gl;
    const texture = gl.createTexture();
    if (!texture) return null;
    try {
      gl.bindTexture(gl.TEXTURE_2D, texture);
      const raw = source.data;
      if (raw) {
        const expected = width * height * 4;
        if (!(raw instanceof Uint8Array || raw instanceof Uint8ClampedArray) || raw.length !== expected) {
          gl.deleteTexture(texture);
          return null;
        }
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, raw);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      }
      // 2D 角色贴图：CLAMP + 单级 LINEAR。
      //  - NPOT 贴图在 WebGL1 下本来就不能用 REPEAT/mipmap，统一 CLAMP 最稳；
      //  - 需要像素风时用 nearest（关掉线性过滤，减少采样成本）。
      const filter = options && options.filter === 'nearest' ? gl.NEAREST : gl.LINEAR;
      let minFilter = filter;
      // 缩小过滤（官方 demo：MIN=LINEAR_MIPMAP_LINEAR + generateMipmap，RENDERER_SPEC §7-#5）：
      // 2048² 图集画到 ~300px 宽的头上是 6~10 倍缩小，没有 mipmap 的 LINEAR 是**走样**采样，
      // 细笔画（嘴线、发丝高光、蕾丝边）会被采成断续的虚线/麻点。
      // 只在调用方显式 `mipmap: true` 时开 —— 默认行为（单级 LINEAR）保持不变，
      // 因为有调用方会拿贴图做像素级断言（test/webgl.mjs）且像素画风需要 nearest；
      // 开失败（NPOT/驱动拒绝）就静默退回单级，不抛错。
      if (options && options.mipmap === true && filter === gl.LINEAR && typeof gl.generateMipmap === 'function') {
        const pot = (width & (width - 1)) === 0 && (height & (height - 1)) === 0;
        if (pot || this.kind === 'webgl2') {
          try {
            gl.generateMipmap(gl.TEXTURE_2D);
            const mipMin = gl.LINEAR_MIPMAP_LINEAR;
            if (mipMin) {
              minFilter = mipMin;
              this.stats.mipmapTextures = (this.stats.mipmapTextures || 0) + 1;
            }
          } catch {
            minFilter = filter;
          }
        }
      }
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, minFilter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    } catch {
      try { gl.deleteTexture(texture); } catch { /* ignore */ }
      return null;
    }

    const bytes = width * height * 4;
    const record = {
      id: this._nextTextureId++,
      key: id,
      glTexture: texture,
      width,
      height,
      bytes,
      renderer: this,
    };
    this._textures.set(id, record);
    this.stats.textureUploads++;
    this.stats.textureCount = this._textures.size;
    this.stats.textureBytes += bytes;
    return record;
  }

  _resolveTexture(texture) {
    if (texture === undefined || texture === null) return this._whiteTexture;
    if (typeof texture === 'string' || typeof texture === 'number') {
      return this._textures.get(texture) || null;
    }
    if (typeof texture === 'object' && texture.renderer === this && texture.glTexture) return texture;
    return null;
  }

  // ────────────────────────────── 每帧 ──────────────────────────────

  /**
   * 开始一帧。会清零每帧 stats、清屏、准备提交列表。
   * 传 `{clear:false}` 可以在同一帧里叠加多个渲染器/外部 GL 绘制。
   */
  beginFrame(options) {
    const stats = this.stats;
    stats.drawCalls = 0;
    stats.triangles = 0;
    stats.vertices = 0;
    stats.meshes = 0;
    stats.runCount = 0;
    stats.culled = 0;
    stats.rejected = 0;
    stats.skippedHidden = 0;
    stats.skippedTransparent = 0;
    stats.missingTexture = 0;
    stats.dropped = 0;
    stats.bufferUploads = 0;
    stats.positionUploads = 0;
    stats.alphaUploads = 0;
    stats.staticUploads = 0;
    stats.uvUploads = 0;
    stats.indexUploads = 0;
    stats.maskRuns = 0;
    stats.maskDraws = 0;
    stats.maskUnsupported = 0;
    stats.maskDropped = 0;
    stats.maskNoTexture = 0;
    stats.maskInverted = 0;
    stats.stencilClears = 0;
    stats.maskPasses = 0;
    stats.maskPassReuse = 0;
    stats.maskBoundsFallback = 0;
    stats.maskPassMs = 0;
    stats.maskGroups = 0;
    stats.maskAtlasOverflow = 0;
    stats.maskAtlasMixed = 0;
    // 3D 描边（inverted hull）/ depthFunc 变体的逐帧统计：它们和上面的 mask/depth 计数一样是
    // 「本帧」口径，但以前漏在 beginFrame 里清零 → 一直累加（cullUnavailable 在受限上下文
    // 每帧都会 +1；cullMeshes/lequalMeshes 永远不回落）。2026-12-15 审查修复。
    stats.depthFuncChanges = 0;
    stats.cullStateChanges = 0;
    stats.cullUnavailable = 0;
    stats.cullMeshes = 0;
    stats.lequalMeshes = 0;
    // 深度：逐帧计数清零；`_depthDirty` 只在真有 3D mesh 提交时被置位
    // → 纯 2D 帧连深度流上传都不会发生（本字段引入前是什么样，现在还是什么样）。
    stats.depthClears = 0;
    stats.depthMeshes = 0;
    stats.depthTransparents = 0;
    stats.depthUploads = 0;
    stats.depthStateChanges = 0;
    stats.depthUnavailable = 0;
    stats.depthMissingStream = 0;
    this._depthDirty = false;
    // 图集每帧重建一次（遮罩源顶点每帧都被 Core 改写，跨帧复用会画出上一帧的遮罩形状）
    this._maskAtlasReady = false;
    this._maskGroups = 0;
    stats.blendFallbacks = 0;
    this._drawList.length = 0;
    this._frameStart = nowMs();
    this._frameActive = true;
    this._skipFrame = this.disposed || !this.visible || this.isContextLost();
    if (this._skipFrame) {
      if (!this.visible) stats.skippedHidden++;
      return this;
    }
    const gl = this.gl;
    if (options && options.clearColor) this.setClearColor(options.clearColor);
    if (!options || options.clear !== false) {
      if (this._clearColorDirty) {
        gl.clearColor(this._clearColor[0], this._clearColor[1], this._clearColor[2], this._clearColor[3]);
        this._clearColorDirty = false;
      }
      // 模板缓冲不在帧首清：每个带遮罩的 drawable 在 _beginMaskPass 里**自己清一次**
      // （官方 Cubism 也是这么做的）。没遮罩的帧/场景完全不碰模板缓冲，零额外成本。
      //
      // 深度缓冲相反：**每帧必须清一次**（tile memory 会被复用，残留深度会把本帧的
      // 近处几何整片挡掉）。两步有严格顺序：
      //   1) depthMask(true)：上一帧最后的半透明 run 留下过 depthMask(false)，
      //      写掩码关着时 `gl.clear(DEPTH_BUFFER_BIT)` 是**空操作**（GL 规范）；
      //   2) clearDepth(1) + 一次 clear(COLOR|DEPTH)，不拆成两次 clear。
      // 同时把 DEPTH_TEST 关掉并同步状态缓存：本帧第一个 depth run 会自己重新开。
      if (this._depthApi) {
        gl.depthMask(true);
        this._depthWrites = true;
        gl.disable(gl.DEPTH_TEST);
        if (this._depthTestOn) this._depthTestOn = false;
        gl.clearDepth(1);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        stats.depthClears++;
      } else {
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
    }
    return this;
  }

  setClearColor(color) {
    if (!color || color.length < 4) return this;
    let valid = true;
    for (let i = 0; i < 4; i++) {
      if (!Number.isFinite(color[i])) { valid = false; break; }
    }
    if (!valid) return this;
    this._clearColor[0] = color[0];
    this._clearColor[1] = color[1];
    this._clearColor[2] = color[2];
    this._clearColor[3] = color[3];
    this._clearColorDirty = true;
    return this;
  }

  /**
   * 提交一个 mesh。位置必须已经是 NDC；返回是否真正进入绘制列表。
   *
   * mesh.id 是可选的稳定身份（推荐 Live2D 用 drawable 序号）：
   *  - 有 id：缓存键 = id + 纹理；要求该 drawable 的拓扑/UV 稳定（动画只改 positions）；
   *  - 无 id：缓存键 = indices 数组引用，调用方必须复用同一组 typed array。
   * 若每帧都 new 一套数组，缓存会持续增长（见 docs「已知限制」）。
   */
  submitMesh(mesh) {
    if (this.disposed || !this._frameActive || this._skipFrame) return false;
    const stats = this.stats;
    if (!mesh || typeof mesh !== 'object') {
      stats.rejected++;
      this.lastError = 'mesh-not-object';
      return false;
    }
    if (mesh.visible === false) {
      stats.skippedHidden++;
      return false;
    }
    // 只接受 number，避免 Number(Symbol) 之类的隐式转换把 submitMesh 抛崩
    const rawOpacity = mesh.opacity;
    const opacity = rawOpacity === undefined || rawOpacity === null
      ? 1
      : (typeof rawOpacity === 'number' ? rawOpacity : NaN);
    if (!(opacity > 0.002)) {
      stats.skippedTransparent++;
      return false;
    }
    // 量化到 1/255：alpha 最终按 8bit 混合，没必要因为 0.0001 的抖动每帧重传 alpha 流
    const quantizedOpacity = Math.round(Math.min(1, opacity) * 255) / 255;

    const validation = validateMeshInput(mesh, this._validation);
    if (!validation.ok) {
      stats.rejected++;
      this.lastError = validation.reason;
      return false;
    }
    const vertexCount = validation.vertexCount;
    const indexCount = validation.indexCount;
    if (this._vertexCount + vertexCount > this.maxVertices) {
      stats.dropped++;
      this.lastError = 'too-many-vertices';
      return false;
    }

    // 视口剔除：完全在 NDC 外则连 slot 都不写，省一次 GPU 提交
    const bounds = bounds2D(mesh.positions, this._bounds);
    if (!bounds.valid || !intersectsViewport(bounds, this._view)) {
      stats.culled++;
      return false;
    }

    // ── 深度桶（可选）──
    // `depth` 只认**布尔 true**（`depthTest` 是同一件事的别名：适配器用它，避免和历史上的
    // 数值字段 `depth` = CPU 平均深度撞名）。数值 0.4 之类的 `depth` 一律当「没要求深度」。
    // `transparent` 只在 `depth` 生效时才有意义：半透明桶 = 测深度但不写深度、排最后。
    // 放在剔除之后：统计的是「真正要画的 mesh」有多少被降级（不会被 culled/rejected 干扰）。
    const wantsDepth = mesh.depth === true || mesh.depthTest === true;
    const wantsTransparent = mesh.transparent === true;
    let bucket = BUCKET_2D;
    if (wantsDepth) {
      if (this._depthApi) {
        bucket = wantsTransparent ? BUCKET_TRANSPARENT : BUCKET_OPAQUE;
      } else {
        // 上下文没有深度缓冲（attrs.depth=false / mock）：不静默假装，计数后按 2D 画。
        // 适配器看到 capabilities.depth=false 会自己退回 CPU 画家排序，所以这里不会画错序。
        stats.depthUnavailable++;
      }
    }

    const texture = this._resolveTexture(mesh.texture);
    if (!texture) {
      stats.missingTexture++;
      this.lastError = 'texture-not-registered';
      return false;
    }
    const blendRaw = blendIdOrUnknown(mesh.blend);
    const blendId = blendRaw < 0 ? BLEND.NORMAL : blendRaw;
    if (blendRaw < 0) stats.blendFallbacks++;

    // ── 3D 描边（PMX edge）用的两个逐 mesh 状态（默认 0/false → 与旧行为完全一致）──
    // cull：0=不裁（默认）/ 1=裁正面（壳的背面外扩，PMX 描边用）/ 2=裁背面
    // depthFunc：'lequal'（或 1）= 深度相等也通过 —— 外扩壳与本体共面时必须 LEQUAL，否则轮廓被本体挤掉
    const cullRaw = mesh.cull;
    let cullMode = CULL.NONE;
    if (cullRaw === CULL.FRONT || cullRaw === 'front') cullMode = CULL.FRONT;
    else if (cullRaw === CULL.BACK || cullRaw === 'back') cullMode = CULL.BACK;
    if (cullMode !== CULL.NONE && !this._cullApi) {
      // 受限上下文：不静默假装，计数后按不裁画（描边壳会退化成一块实心色，但绝不能画错深度）
      stats.cullUnavailable++;
      cullMode = CULL.NONE;
    }
    const wantsLequal = mesh.depthFunc === 'lequal' || mesh.depthFunc === 1
      || mesh.depthFuncLEqual === true;

    const id = mesh.id === undefined || mesh.id === null ? mesh.indices : mesh.id;
    let byTexture = this._meshCache.get(id);
    let record = byTexture ? byTexture.get(texture.id) : undefined;

    if (!record || record.vertexCount !== vertexCount || record.indexCount !== indexCount) {
      // 新 mesh（或拓扑变了）：分配一段稳定的全局 vertex slot。
      // slot 一旦分配就不再移动 —— 这是静态索引缓冲「只上传一次」的前提。
      // _ensureCapacity 返回 false 表示「容量本来就够」，不是失败；只有容量上限拦不住时才丢弃。
      this._ensureCapacity(this._vertexCount + vertexCount, (this._vertexCount + vertexCount) * 3);
      if (this._vertexCount + vertexCount > this._vertexCapacity) {
        stats.dropped++;
        this.lastError = 'capacity-exceeded';
        return false;
      }
      const slot = this._vertexCount;
      const uvs = mesh.uvs;
      if (uvs) this._uvData.set(uvs, slot * 2);
      else this._uvData.fill(0.5, slot * 2, (slot + vertexCount) * 2);
      for (let i = 0; i < vertexCount; i++) this._alphaData[slot + i] = quantizedOpacity;

      record = {
        id,
        texture,
        blendId,
        slot,
        vertexCount,
        indexCount,
        indices: mesh.indices,
        opacity: quantizedOpacity,
        // 遮罩：记录只持有「池化列表」的引用，列表元素每帧被重新指向当前帧的顶点缓冲
        maskCount: 0,
        maskTotalIndices: 0,
        maskRecords: null,
        maskInvertedFlags: null,
        maskNormalCount: 0,
        maskInvertedCount: 0,
        // 被遮罩 drawable 自己的「反向遮罩」位（constantFlags bit3）——不属于遮罩源
        maskInverted: 0,
        // 深度桶（0=2D / 1=3D 不透明 / 2=3D 半透明）。**桶变化要让 EBO 重排**，
        // 因为桶 2 在 EBO 里必须整体落在桶 0/1 之后（见 _rebuildIndexBuffer 的两趟）。
        bucket: BUCKET_2D,
        // 3D 描边用的两个状态（0/false = 默认，不参与 run 切分）
        cull: CULL.NONE,
        depthFuncLequal: false,
      };
      if (!byTexture) {
        byTexture = new Map();
        this._meshCache.set(id, byTexture);
        stats.allocations++;
      }
      byTexture.set(texture.id, record);
      stats.allocations++;
      this._vertexCount += vertexCount;

      // 静态流脏区：新 vertex 总是追加在尾部，所以是一个连续区间
      if (!this._uvDirty) {
        this._uvDirty = true;
        this._uvDirtyFrom = slot;
      }
      this._uvDirtyTo = slot + vertexCount;
      this._alphaDirty = true;
      this._runsDirty = true;
    } else {
      if (record.opacity !== quantizedOpacity) {
        record.opacity = quantizedOpacity;
        const slot = record.slot;
        for (let i = 0; i < vertexCount; i++) this._alphaData[slot + i] = quantizedOpacity;
        this._alphaDirty = true;
      }
      if (record.blendId !== blendId) {
        record.blendId = blendId;
        this._runsDirty = true;
      }
      // 面剔除 / depthFunc 变了 → run 结构变（它们是 run 级别的 GL 状态）
      if (record.cull !== cullMode || record.depthFuncLequal !== wantsLequal) {
        record.cull = cullMode;
        record.depthFuncLequal = wantsLequal;
        this._runsDirty = true;
      }
    }
    // 新记录也要把这两个状态落实（上面 record 初始化是默认值，这里统一写一次）
    if (record.cull !== cullMode) record.cull = cullMode;
    if (record.depthFuncLequal !== wantsLequal) record.depthFuncLequal = wantsLequal;
    if (cullMode !== CULL.NONE) stats.cullMeshes++;
    if (wantsLequal) stats.lequalMeshes++;

    // ── 模板遮罩（可选字段 mesh.mask）──
    // 语义：mask 里的每个元素是「遮罩源本帧的几何」。渲染时先清模板缓冲、把这些源的覆盖
    // 区域写进模板（关色彩写入），再一次性测试（EQUAL）画本体。语义与代价见 _beginMaskPass。
    // 注意这里处理的是**几何**而不是 drawable id：遮罩源的顶点每帧都被 Core 原地改写，
    // 只给 id 的话源可能因为被剔除/不可见而没有本帧顶点，遮罩会滞后再退化成一整块。
    const maskInput = mesh.mask;
    if (maskInput !== undefined && maskInput !== null && maskInput !== 0) {
      if (maskInput.length > 0) {
        if (this._stencilApi || this._offscreenMaskApi) {
          // 反向遮罩位属于**被遮罩者**（官方 getDrawableInvertedMaskBit / constantFlags bit3），
          // 不属于遮罩源。适配器把它放在 mesh.maskInverted 上；缺省按 0（正向）。
          record.maskInverted = mesh.maskInverted === true || mesh.maskInverted === 1 ? 1 : 0;
          this._applyMaskList(record, maskInput);
        } else {
          // 两种实现都不可用：不静默画错，计数后按「不裁切」绘制（行为同引入遮罩前）
          stats.maskUnsupported++;
          this.lastError = 'stencil-unavailable';
        }
      }
    } else if (record.maskCount > 0) {
      // 本帧不再带遮罩（例如调用方关掉了遮罩）：让 run/EBO 结构跟着退化
      record.maskCount = 0;
      record.maskTotalIndices = 0;
      record.maskNormalCount = 0;
      record.maskInvertedCount = 0;
      record.maskInverted = 0;
      this._runsDirty = true;
    }

    // 动态位置：写进本帧的 slot；整帧只做一次 bufferSubData
    this._posData.set(mesh.positions, record.slot * 2);

    // ── 深度流 + 桶记账 ──
    // 稳态（2D 帧）这里一次都不写：`_depthData` 只在该 mesh 真的要求深度时更新，
    // 或在该 slot **从深度桶退回 2D** 时擦一次零（否则上一帧的 z 残留会让这个块被裁掉）。
    const prevBucket = record.bucket;
    if (prevBucket !== bucket) {
      record.bucket = bucket;
      this._runsDirty = true;      // 桶换了 = 绘制顺序换了 → EBO 必须重排
    }
    if (this._depthData) {
      const slot = record.slot;
      if (bucket > BUCKET_2D) {
        const stream = mesh.depths;
        if (stream && stream.length >= vertexCount) {
          if (stream.length === vertexCount) this._depthData.set(stream, slot);
          else for (let i = 0; i < vertexCount; i++) this._depthData[slot + i] = stream[i];
        } else {
          // 没给逐顶点深度：按 z=0 画（可见，但没有前后关系），计数供排障
          this._depthData.fill(0, slot, slot + vertexCount);
          stats.depthMissingStream++;
        }
        this._depthDirty = true;
        stats.depthMeshes++;
        if (bucket === BUCKET_TRANSPARENT) stats.depthTransparents++;
      } else if (prevBucket > BUCKET_2D) {
        this._depthData.fill(0, slot, slot + vertexCount);
        this._depthDirty = true;
      }
    }

    this._drawList.push(record);
    stats.vertices += vertexCount;
    stats.triangles += indexCount / 3;
    stats.meshes++;
    return true;
  }

  /**
   * 把 `mesh.mask` 解析成「本体记录 + 本帧遮罩源记录列表」。
   *
   * 零分配纪律：`record.maskRecords`（记录）与 `record.maskInvertedFlags`（正向/反向标记）
   * 都是**池化数组**，第一次（或遮罩个数变化时）建一次，之后每帧只改内容引用 ——
   * 遮罩源的几何引用（`positions/uvs/indices`）是调用方复用的同一批 typed array。
   *
   * 正向/反向：`mask[i].inverted === true` 表示该源是**反向遮罩**（Cubism 用 masks 里的负数
   * 索引、或遮罩源 drawable 的 `csmIsInvertedMaskBit` 表达）。反向源由适配器解出来，
   * 渲染器只认这个布尔位（见 _beginMaskPass 的位编码）。
   *
   * 任何一个遮罩源非法（NaN 顶点 / 索引越界 / 超出顶点上限）→ 整个遮罩本帧降级为
   * 「不裁切 + 计数」，而不是把带遮罩的 drawable 整块丢掉（丢掉会让脸更花）。
   */
  _applyMaskList(record, masks) {
    const stats = this.stats;
    const count = masks.length;
    let records = record.maskRecords;
    if (!records || records.length !== count) {
      records = new Array(count);
      record.maskRecords = records;
      stats.allocations++;
    }
    let flags = record.maskInvertedFlags;
    if (!flags || flags.length !== count) {
      flags = new Uint8Array(count);
      record.maskInvertedFlags = flags;
      stats.allocations++;
    }
    let totalIndices = 0;
    let normalCount = 0;
    let invertedCount = 0;
    for (let m = 0; m < count; m++) {
      const entry = masks[m];
      const maskRecord = this._resolveMaskMesh(entry);
      if (!maskRecord) {
        if (record.maskCount !== 0) {
          record.maskCount = 0;
          record.maskTotalIndices = 0;
          record.maskNormalCount = 0;
          record.maskInvertedCount = 0;
          this._runsDirty = true;
        }
        stats.maskDropped++;
        this.lastError = 'mask-rejected';
        return;
      }
      const inverted = !!(entry && entry.inverted === true);
      records[m] = maskRecord;
      // 遮罩源**自己的贴图**（覆盖度 = 贴图 alpha）。官方语义里遮罩不使用源的 opacity，
      // 但一定要采样它的贴图 —— 拿 1x1 白贴图等于用网格剪影当遮罩（系统性过覆盖）。
      maskRecord.texture = this._resolveTexture(entry ? entry.texture : null);
      flags[m] = inverted ? 1 : 0;
      totalIndices += maskRecord.indexCount;
      if (inverted) invertedCount++;
      else normalCount++;
    }
    if (record.maskCount !== count || record.maskTotalIndices !== totalIndices
      || record.maskNormalCount !== normalCount || record.maskInvertedCount !== invertedCount) {
      record.maskCount = count;
      record.maskTotalIndices = totalIndices;
      record.maskNormalCount = normalCount;
      record.maskInvertedCount = invertedCount;
      this._runsDirty = true; // run 结构（EBO 里遮罩索引段）要跟着重建
    }
  }

  /**
   * 取/建一个遮罩源几何记录（全局 slot 与本体共用同一套流 → 位置随每帧那次唯一的
   * bufferSubData 一起上传，不额外开 buffer）。
   *
   * key 优先用调用方的 `id`（同一个遮罩源被多个 drawable 复用 → 只占一段 slot），
   * 否则退化用 `indices` 引用（要求调用方复用同一组 typed array，同本体记录规则）。
   */
  _resolveMaskMesh(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const validation = validateMeshInput(entry, this._maskValidation);
    if (!validation.ok) {
      this.lastError = `mask-${validation.reason}`;
      return null;
    }
    const vertexCount = validation.vertexCount;
    const indexCount = validation.indexCount;
    if (indexCount <= 0) return null;

    const key = entry.id === undefined || entry.id === null ? entry.indices : entry.id;
    let record = this._maskCache.get(key);
    if (!record || record.vertexCount !== vertexCount || record.indexCount !== indexCount) {
      if (this._vertexCount + vertexCount > this.maxVertices) {
        this.lastError = 'mask-too-many-vertices';
        return null;
      }
      this._ensureCapacity(this._vertexCount + vertexCount, this._vertexCount * 3 + indexCount);
      if (this._vertexCount + vertexCount > this._vertexCapacity) {
        this.lastError = 'mask-capacity-exceeded';
        return null;
      }
      const slot = this._vertexCount;
      const uvs = entry.uvs;
      if (uvs) this._uvData.set(uvs, slot * 2);
      else this._uvData.fill(0.5, slot * 2, (slot + vertexCount) * 2);
      // 遮罩源只贡献「覆盖区域」，alpha 恒 1（关色彩写入时连贴图都不用看，见 _drawRuns）
      for (let i = 0; i < vertexCount; i++) this._alphaData[slot + i] = 1;
      record = { id: key, slot, vertexCount, indexCount, indices: entry.indices };
      this._maskCache.set(key, record);
      this._vertexCount += vertexCount;
      this.stats.allocations++;
      if (!this._uvDirty) {
        this._uvDirty = true;
        this._uvDirtyFrom = slot;
      }
      this._uvDirtyTo = slot + vertexCount;
      this._alphaDirty = true;
      this._runsDirty = true;
    }
    // 同帧顶点：每帧都把遮罩源的 NDC 顶点写进自己的 slot（随位置流一起上传）
    this._posData.set(entry.positions, record.slot * 2);
    return record;
  }

  /** 结束一帧：上传动态位置（+ 必要时 alpha/静态流）、合并批次、发射 draw call。 */
  endFrame() {
    if (!this._frameActive) return this.stats;
    this._frameActive = false;
    const stats = this.stats;
    if (this.disposed || this.isContextLost()) {
      stats.frames++;
      stats.frameCostMs = nowMs() - this._frameStart;
      return stats;
    }
    if (this._skipFrame) {
      stats.frames++;
      stats.frameCostMs = nowMs() - this._frameStart;
      stats.avgFrameCostMs = stats.avgFrameCostMs * 0.9 + stats.frameCostMs * 0.1;
      return stats;
    }

    const changed = this._runsDirty || this._drawListChanged();
    if (changed) {
      this._rebuildIndexBuffer();
      this._copyDrawList();
      this._runsDirty = false;
    }
    // runCount 是「本帧实际合并后的批次数」；稳态帧不会重建 EBO，也要给出正确值
    stats.runCount = this._runCount;
    this._uploadStaticUv();
    if (this._drawList.length > 0) {
      // 每帧唯一一次动态位置上传：DYNAMIC_DRAW + bufferSubData。
      // 为什么不是每 mesh 一次：Mali 驱动对 bufferSubData 的批处理有限，
      // 134 次小上传会变成 134 次驱动调用；合成一条连续流则只有 1 次。
      this._uploadPositions();
      if (this._depthDirty) this._uploadDepths();
      if (this._alphaDirty) this._uploadAlpha();
      this._drawRuns();
    } else {
      stats.drawCalls = 0;
    }

    const cost = nowMs() - this._frameStart;
    stats.frameCostMs = cost;
    stats.avgFrameCostMs = stats.frames === 0 ? cost : stats.avgFrameCostMs * 0.9 + cost * 0.1;
    stats.frames++;
    return stats;
  }

  _drawListChanged() {
    const current = this._drawList;
    const previous = this._prevDrawList;
    if (current.length !== previous.length) return true;
    for (let i = 0; i < current.length; i++) {
      if (current[i] !== previous[i]) return true;
    }
    return false;
  }

  _copyDrawList() {
    const current = this._drawList;
    const previous = this._prevDrawList;
    previous.length = current.length;
    for (let i = 0; i < current.length; i++) previous[i] = current[i];
  }

  /**
   * 按「同纹理 + 同混合模式」把连续 mesh 合并成 run，并重建静态索引缓冲。
   *
   * 为什么只合并**连续**的：alpha 混合不满足交换律，跨纹理重排会改变图层顺序
   * （Live2D 的 drawOrder 就是靠顺序表达的）。要更多合并，应该由调用方按纹理
   * 预排序数据，或使用图集把多个纹理会到一张。
   *
   * 带遮罩的 mesh 一定自己占一个 run：它的「遮罩源索引段」必须紧贴在本体索引之前，
   * 而且模板状态必须在它前后被单独设置/恢复，没法并进同纹理 run 的一次 drawElements。
   * 实测 Hiyori 8 个 / hk416 14 个带遮罩 drawable，banding 代价 = 这几个 run 的拆分，
   * 138 个 drawable 的 7 个 run → 最多 +14。
   */
  _rebuildIndexBuffer() {
    const gl = this.gl;
    const list = this._drawList;

    // 索引容量按「本帧所有 mesh 的索引总数 + 遮罩源索引数」兜底：
    // 极端情况下一个 mesh 可以有很多三角形共享少量顶点，不能假设 indices <= 3*vertices。
    let requiredIndices = 0;
    for (let i = 0; i < list.length; i++) {
      requiredIndices += list[i].indexCount + list[i].maskTotalIndices;
    }
    if (requiredIndices > this._indexCapacity) {
      this._ensureCapacity(this._vertexCount, requiredIndices);
    }

    let runCount = 0;
    let eboOffset = 0;
    let previousTextureId = -1;
    let previousBlendId = -1;
    let previousMasked = false;
    let previousBucket = -1;
    let previousCull = -1;
    let previousLequal = false;
    let first = true;

    // **两趟**：趟 0 = 桶 0（2D）+ 桶 1（3D 不透明），趟 1 = 桶 2（3D 半透明）。
    // 为什么两趟而不是一次稳定排序：半透明必须整体排在不透明之后（alpha 混合不可交换），
    // 而 EBO 的段序就是绘制顺序，所以在索引缓冲里就把它们排到后面最省事（画的时候零判断）。
    // 桶 0/1 内部**保持调用方的提交顺序**（2D 的 drawOrder 就是语义，3D 不透明顺序无所谓）。
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < list.length; i++) {
        const record = list[i];
        const isTransparent = record.bucket === BUCKET_TRANSPARENT;
        if (pass === 0 ? isTransparent : !isTransparent) continue;
        const masked = record.maskCount > 0;
        if (first || masked || previousMasked || record.bucket !== previousBucket
          || record.texture.id !== previousTextureId || record.blendId !== previousBlendId
          || record.cull !== previousCull || record.depthFuncLequal !== previousLequal) {
          let run = this._runs[runCount];
          if (!run) {
            run = {
              texture: null, blendId: 0, indexStart: 0, indexCount: 0,
              maskCount: 0, maskStart: -1, stencilExpected: 0,
              maskIndexCounts: null, maskInvertedFlags: null,
              // 图集遮罩用：各遮罩源的顶点 slot / 顶点数 / 贴图、本体 slot、正反向源个数、
              // 以及本帧分配到的遮罩组下标（-1 = 走 stencil）。热路径零分配。
              maskSlots: null, maskVertexCounts: null, maskTextures: null,
              maskNormalCount: 0, maskInvertedCount: 0, maskGroup: -1,
              bodySlot: -1, bodyVertexCount: 0, bodyInverted: 0,
              // 深度：depth = 本 run 开 DEPTH_TEST；transparent = 只测不写（depthMask(false)）
              bucket: BUCKET_2D, depth: false, transparent: false,
              // 3D 描边：cull = 面剔除模式（0=不裁）；lequal = depthFunc(LEQUAL) 而非 LESS
              cull: CULL.NONE, lequal: false,
            };
            this._runs[runCount] = run;
            this.stats.allocations++;
          }
          run.texture = record.texture;
          run.blendId = record.blendId;
          run.indexStart = eboOffset;
          run.indexCount = 0;
          run.maskCount = 0;
          run.maskStart = -1;
          run.bodySlot = -1;
          run.bodyVertexCount = 0;
          run.bucket = record.bucket;
          run.depth = record.bucket > BUCKET_2D;
          run.transparent = record.bucket === BUCKET_TRANSPARENT;
          run.cull = record.cull | 0;
          run.lequal = record.depthFuncLequal === true;
          runCount++;
          first = false;
        }
        const run = this._runs[runCount - 1];

        if (masked) {
          // 遮罩源索引段：每个源一段（各自 slot 不同 → 各自一次 drawElements）
          const maskCount = record.maskCount;
          run.maskCount = maskCount;
          run.maskStart = eboOffset;
          if (run.maskIndexCounts === null || run.maskIndexCounts.length < maskCount) {
            run.maskIndexCounts = new Int32Array(maskCount);
            run.maskInvertedFlags = new Uint8Array(maskCount);
            run.maskSlots = new Int32Array(maskCount);
            run.maskVertexCounts = new Int32Array(maskCount);
            run.maskTextures = new Array(maskCount);
            this.stats.allocations += 5;
          }
          const records = record.maskRecords;
          const invertedFlags = record.maskInvertedFlags;
          for (let m = 0; m < maskCount; m++) {
            const maskRecord = records[m];
            const maskIndices = maskRecord.indices;
            const maskSlot = maskRecord.slot;
            const maskIndexCount = maskRecord.indexCount;
            for (let k = 0; k < maskIndexCount; k++) {
              this._eboData[eboOffset + k] = maskIndices[k] + maskSlot;
            }
            eboOffset += maskIndexCount;
            run.maskIndexCounts[m] = maskIndexCount;
            run.maskInvertedFlags[m] = invertedFlags ? invertedFlags[m] : 0;
            run.maskSlots[m] = maskSlot;
            run.maskVertexCounts[m] = maskRecord.vertexCount;
            run.maskTextures[m] = maskRecord.texture || null;
          }
          // 本体测试的期望值：有正向源 → 低半字节必须为 1（任一正向源覆盖即可，并集）；
          // 没有正向源（全是反向）→ 期望 0（一个反向源都没覆盖才画）。
          run.stencilExpected = record.maskNormalCount > 0 ? STENCIL_BIT_NORMAL : 0;
          // ⚠️ 这两个字段必须在这里显式落一遍：`_drawMaskedRunAtlas` / `_drawRuns` 读的是 run 上的
          // 正/反向源个数。历史上只写了 record，没写 run → `run.maskNormalCount === undefined`
          // → `u_hasPositive=0` → `maskVal ≡ 1` → **遮罩完全没生效**（且不报任何错）。
          // 这是附录 C.2「offscreen 遮罩对画面无可观测影响」的真正根因，别再删。
          run.maskNormalCount = record.maskNormalCount;
          run.maskInvertedCount = record.maskInvertedCount;
          run.maskGroup = -1;                 // 由 _buildMaskAtlas 每帧重新分配
          run.indexStart = eboOffset; // 本体索引紧跟遮罩源索引段
          run.bodySlot = record.slot;
          run.bodyVertexCount = record.vertexCount;
          run.bodyInverted = record.maskInverted === 1 ? 1 : 0;
        }

        const indices = record.indices;
        const slot = record.slot;
        const count = record.indexCount;
        for (let k = 0; k < count; k++) this._eboData[eboOffset + k] = indices[k] + slot;
        eboOffset += count;
        run.indexCount += count;
        previousTextureId = record.texture.id;
        previousBlendId = record.blendId;
        previousMasked = masked;
        previousBucket = record.bucket;
        previousCull = record.cull | 0;
        previousLequal = record.depthFuncLequal === true;
      }
    }

    this._runCount = runCount;
    this.stats.runCount = runCount;
    this._eboUsed = eboOffset;
    if (eboOffset > 0) {
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this._idxBuf);
      if (this.kind === 'webgl2') {
        gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, 0, this._eboData, 0, eboOffset);
      } else {
        gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, 0, this._eboData.subarray(0, eboOffset));
      }
      this.stats.bufferUploads++;
      this.stats.staticUploads++;
      this.stats.indexUploads++;
    }
  }

  _uploadStaticUv() {
    if (!this._uvDirty || this._vertexCount <= 0) {
      this._uvDirty = false;
      return;
    }
    const from = this._uvDirtyFrom;
    const to = Math.min(this._uvDirtyTo, this._vertexCapacity);
    if (to > from) {
      const gl = this.gl;
      gl.bindBuffer(gl.ARRAY_BUFFER, this._uvBuf);
      if (this.kind === 'webgl2') {
        gl.bufferSubData(gl.ARRAY_BUFFER, from * 8, this._uvData, from * 2, (to - from) * 2);
      } else {
        gl.bufferSubData(gl.ARRAY_BUFFER, from * 8, this._uvData.subarray(from * 2, to * 2));
      }
      this.stats.bufferUploads++;
      this.stats.staticUploads++;
      this.stats.uvUploads++;
    }
    this._uvDirty = false;
    this._uvDirtyFrom = 0;
    this._uvDirtyTo = 0;
  }

  _uploadPositions() {
    const gl = this.gl;
    const floatCount = this._vertexCount * 2;
    gl.bindBuffer(gl.ARRAY_BUFFER, this._posBuf);
    if (this.kind === 'webgl2') {
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this._posData, 0, floatCount);
    } else {
      // WebGL1 的 bufferSubData 没有 srcOffset/length 重载；按整个容量上传。
      // 容量是历史峰值、不会每帧变大，所以没有额外分配。
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this._posData);
    }
    this.stats.bufferUploads++;
    this.stats.positionUploads++;
  }

  _uploadAlpha() {
    const gl = this.gl;
    const count = this._vertexCount;
    if (count <= 0) {
      this._alphaDirty = false;
      return;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this._alphaBuf);
    if (this.kind === 'webgl2') {
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this._alphaData, 0, count);
    } else {
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this._alphaData);
    }
    this.stats.bufferUploads++;
    this.stats.alphaUploads++;
    this._alphaDirty = false;
  }

  /**
   * 上传逐顶点深度流（NDC z）。
   *
   * 只在**本帧真有 3D mesh** 时发生（`_depthDirty`）：纯 2D 帧一次都不会进来，
   * 所以给 Live2D 上下文开 depth:true 也不会多付每帧带宽。与位置流同一条路径
   * （一段时间只做一次 bufferSubData，DYNAMIC_DRAW），不额外拆成每 mesh 一次。
   */
  _uploadDepths() {
    this._depthDirty = false;
    const gl = this.gl;
    if (!this._depthBuf || !this._depthData) return;
    const count = this._vertexCount;
    if (count <= 0) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, this._depthBuf);
    if (this.kind === 'webgl2') {
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this._depthData, 0, count);
    } else {
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this._depthData);
    }
    this.stats.bufferUploads++;
    this.stats.depthUploads++;
  }

  _applyBlend(blendId) {
    const gl = this.gl;
    // 预乘 alpha 约定下的官方映射（RENDERER_SPEC §3.2）：
    //   Normal → (ONE, 1-SRC_ALPHA,      ONE, 1-SRC_ALPHA)
    //   Add    → (ONE, ONE,              ZERO, ONE)          ← 目标 alpha 不动
    //   Mul    → (DST_COLOR, 1-SRC_ALPHA, ZERO, ONE)         ← 目标 alpha 不动
    //   Screen → (ONE, 1-SRC_COLOR,      ZERO, ONE)
    // 为什么必须用 blendFuncSeparate：只给 RGB 用的混合因子如果也作用到 alpha，
    // 加算/正片叠底层会把画布 alpha 累加/乘坏 → 合成到页面后整块偏亮或偏实（§3.4 / §7-#4）。
    const sep = typeof gl.blendFuncSeparate === 'function' && this.useSeparateBlend === true;
    switch (blendId) {
      case BLEND.ADD:
        if (sep) gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ZERO, gl.ONE);
        else gl.blendFunc(gl.ONE, gl.ONE);
        break;
      case BLEND.MULTIPLY:
        // 近似正片叠底：src*dst + dst*(1-srcA)。精确公式需要 shader 里读 dst，
        // 会破坏 tile 内存优化，这里用标准近似（和 Pixi/Spine 的 multiply 行为接近）。
        if (sep) gl.blendFuncSeparate(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
        else gl.blendFunc(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA);
        break;
      case BLEND.SCREEN:
        if (sep) gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_COLOR, gl.ZERO, gl.ONE);
        else gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_COLOR);
        break;
      default:
        if (sep) gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        else gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }
  }

  _drawRuns() {
    const gl = this.gl;
    if (this._vao) this._bindVertexArray(this._vao);
    // 帧级不变量：混合必须开着（预乘 alpha 约定）。图集 pass 内部会临时关它，
    // 这里每帧兜一次，避免任何路径上的遗漏把整帧画成「透明像素擦黑」。
    gl.enable(gl.BLEND);
    this._boundTextureId = -1;
    let maskUsable = this._maskModeActive === 'offscreen';
    const tMask0 = maskUsable ? nowMs() : 0;
    if (maskUsable && this._runHasMask()) {
      // 图集版：**每帧重建一次**整张 256²（官方 doDrawModel 的 setupClippingContext 同款）。
      // 顺序很重要 —— 必须在任何本体绘制之前把所有组的 cell 写好，否则本体采到上一帧的遮罩。
      if (this._ensureMaskProgram() && this._ensureMaskTarget() && this._buildMaskAtlas()) {
        this.stats.maskPassMs = nowMs() - tMask0;
      } else {
        // program / FBO / 图集建不起来：本帧剩余遮罩整体下沉到 stencil（只记一次）
        this._degradeMaskMode('atlas');
        maskUsable = false;
      }
    }
    for (let i = 0; i < this._runCount; i++) {
      const run = this._runs[i];
      // 深度状态在这里切：**逐 run**（不是逐 mesh）—— 同 run 的 mesh 共享同一桶，
      // 所以状态切换次数 ≤ run 数，且 EBO 已把半透明桶排到最后（见 _rebuildIndexBuffer）。
      this._applyDepthState(run);
      // 3D 描边的面剔除也逐 run 切（遮罩 run 的 cull 恒为 0 → 顺手把状态复位）
      this._applyCullState(run);
      if (run.maskCount > 0) {
        if (this._maskModeActive === 'none') {
          // 显式关掉遮罩：照常画本体（调用方明确要求「不裁切」，用于排障对照）
          this._drawPlainRun(run);
          this.stats.maskRuns++;
          continue;
        }
        if (maskUsable && run.maskGroup >= 0) {
          // 图集版：组 + cell 已在 _buildMaskAtlas 里算好，这里只画本体（采样本组的 cell）
          this._drawMaskedRunAtlas(run);
          this.stats.maskRuns++;
          continue;
        }
        // stencil 路径（显式选择 / 单段降级：组超限、正反混用、图集不可用）
        this._drawMaskedRunStencil(run);
        this.stats.maskRuns++;
        continue;
      }
      this._drawPlainRun(run);
    }
    // 离开遮罩状态：stencil 在每段 masked run 末尾就已关掉（不跨 run 泄漏），
    // 这里只需把 program 切回本体那份、纹理单元回到 0 —— 无遮罩帧因此完全不碰任何遮罩状态。
    this._useProgram('main');
    gl.activeTexture(gl.TEXTURE0);
    // 面剔除绝不能跨帧泄漏：描边 run 之后必须回到「不裁」（2D/普通 3D 的前提）
    this._applyCullState(null);
    if (this._vao) this._bindVertexArray(null);
  }

  /** 本帧是否存在带遮罩的 run（没有就完全不碰遮罩 program / FBO） */
  _runHasMask() {
    for (let i = 0; i < this._runCount; i++) {
      if (this._runs[i].maskCount > 0) return true;
    }
    return false;
  }

  /** 切 program（幂等）：三套 program 共用同一组 attrib 位置，所以只切 useProgram。 */
  _useProgram(which) {
    if (this._programActive === which) return;
    const gl = this.gl;
    if (which === 'mask') {
      if (!this._maskProgram) return;
      gl.useProgram(this._maskProgram);
      this._programActive = 'mask';
    } else if (which === 'maskSource') {
      if (!this._maskSourceProgram) return;
      gl.useProgram(this._maskSourceProgram);
      this._programActive = 'maskSource';
    } else {
      gl.useProgram(this._program);
      this._programActive = 'main';
    }
    // 换 program 后 blendFunc 还是全局状态，不受影响；纹理绑定靠 _boundTextureId 失效来重绑
    this._boundTextureId = -1;
  }

  /**
   * 按 run 的深度桶设置 GL 深度状态（幂等：状态没变就不发 GL 调用）。
   *
   *   桶 1（3D 不透明）：DEPTH_TEST on + depthFunc(LESS) + depthMask(true)
   *   桶 2（3D 半透明）：DEPTH_TEST on + depthMask(false)   ← 只测不写，避免半透明把后面挡掉
   *   桶 0（2D）      ：DEPTH_TEST off + depthMask(false)  ← **depthMask(false) 很关键**：
   *      即使测试关着，depthMask(true) 时深度值**仍会被写**（GL 规范：深度测试关闭 = 恒通过），
   *      2D 的 z=0 会把深度缓冲刷成「全屏幕最近」→ 后面的 3D 内容整片消失。
   *
   * 与模板遮罩的关系：**两件事、两套状态**。模板 pass 只碰 STENCIL_TEST / colorMask /
   * stencilFunc|Op|Mask，从不碰 DEPTH_TEST / depthMask；本函数反过来只碰深度，不碰模板。
   * 所以「帧首清深度 + 每段遮罩自清模板」可以共存，互不覆盖。
   */
  _applyDepthState(run) {
    if (!this._depthApi) return;
    const gl = this.gl;
    const wantTest = run.depth === true;
    if (wantTest !== this._depthTestOn) {
      if (wantTest) gl.enable(gl.DEPTH_TEST);
      else gl.disable(gl.DEPTH_TEST);
      this._depthTestOn = wantTest;
      this.stats.depthStateChanges++;
    }
    const wantWrite = wantTest && run.transparent !== true;
    if (wantWrite !== this._depthWrites) {
      gl.depthMask(wantWrite);
      this._depthWrites = wantWrite;
      this.stats.depthStateChanges++;
    }
    // depthFunc 变体（3D 描边专用）：LEQUAL 只对要求它的 run 生效，其余仍是 LESS。
    // 只在深度测试**开着**时设置（关着时比较函数无意义），并归入独立计数，
    // 不污染 `depthStateChanges`（老的 2D 断言数的是 enable/depthMask 切换）。
    if (wantTest) {
      const wantLequal = run.lequal === true;
      const mode = wantLequal ? 1 : 0;
      if (mode !== this._depthFuncMode) {
        gl.depthFunc(wantLequal ? gl.LEQUAL : gl.LESS);
        this._depthFuncMode = mode;
        this.stats.depthFuncChanges++;
      }
    }
  }

  /**
   * 面剔除状态（3D 描边的 inverted hull 用；`run === null` / `run.cull === 0` = 关闭）。
   *
   * 幂等：状态没变就不发 GL 调用（2D 帧恒为 0，所以一次都不会发）。
   * 上下文没有 cullFace（mock/受限）→ 永远按 0 画（`submitMesh` 已经计过 `cullUnavailable`）。
   */
  _applyCullState(run) {
    if (!this._cullApi) return;
    const want = run && run.cull !== undefined && run.cull !== null ? (run.cull | 0) : 0;
    if (want === this._cullMode) return;
    const gl = this.gl;
    if (want === CULL.NONE) {
      gl.disable(gl.CULL_FACE);
    } else {
      gl.enable(gl.CULL_FACE);
      gl.cullFace(want === CULL.FRONT ? gl.FRONT : gl.BACK);
    }
    this._cullMode = want;
    this.stats.cullStateChanges++;
  }

  /** 普通（无遮罩）run：同纹理 + 同混合的一段连续 mesh，一次 drawElements。 */
  _drawPlainRun(run) {
    const gl = this.gl;
    this._useProgram('main');
    if (run.texture.id !== this._boundTextureId) {
      gl.bindTexture(gl.TEXTURE_2D, run.texture.glTexture);
      this._boundTextureId = run.texture.id;
    }
    if (run.blendId !== this._boundBlendId) {
      this._applyBlend(run.blendId);
      this._boundBlendId = run.blendId;
    }
    gl.drawElements(gl.TRIANGLES, run.indexCount, this._indexType, run.indexStart * this._indexBytes);
    this.stats.drawCalls++;
  }

  /**
   * 256² 图集遮罩：**每帧重建一次整张图集**（官方 `doDrawModel` → `setupClippingContext` 同款）。
   *
   * 与 SPEC §2.1~§2.5 逐条对应：
   *   1) **分组**：把「遮罩源集合」（slot + 顶点数 + 正/反向位）逐项相同的带遮罩 run 归成一个
   *      遮罩组。官方 `findSameClip` 比较的也是遮罩列表，这是它的等价物。
   *   2) **组包围盒**：本组所有**被遮罩本体**的 NDC 包围盒并集，各向外扩 5%（官方
   *      `allClippedDrawRect.expand(0.05w, 0.05h)`）。官方**不**统计遮罩源自己的包围盒
   *      （§2.5 瑕疵 1）——源比本体大的部分会被 isInside 硬切，这里同样不复刻「修正」。
   *   3) **cell 布局**：`setupLayoutBounds`（单张 256² 纹理）：每通道 1 个 → 整通道；2 个 →
   *      左右半；3~4 个 → 2×2；5~9 个 → 3×3。官方 >36 组时兜底「全塞 channel 0 整张」，
   *      我们改为该段退回 stencil（宁可慢一点，也不画出错遮罩）。
   *   4) **清屏**：整张 256² 清成**纯白**（缓冲存「1 - 覆盖度」，白 = 未覆盖），每帧一次。
   *   5) **写源**：逐组逐源画进自己的 cell：覆盖度 = 源**贴图 alpha** × isInside，
   *      写入混合 `dst *= (1 - a)` ⇒ 同组多源连乘 = `1 - Π(1-a_k)`（组内软并集）。
   *
   * 反向遮罩：**源反向**（`masks[]` 负索引 / 源自身 bit3）在官方 4.x 里不存在对应表达
   * （§2.6：反向是**被遮罩者**的属性），本实现让这类 run 退回 stencil（stencil 用高半字节
   * 精确表达）；**本体反向**（drawable 自己 bit3）走 `u_invertMask`，图集完全支持。
   *
   * @returns {boolean} false = 本帧图集不可用，调用方应整体下沉到 stencil
   */
  _buildMaskAtlas() {
    const t0 = nowMs();
    const gl = this.gl;
    const stats = this.stats;
    const runs = this._runs;
    const runCount = this._runCount;
    const pos = this._posData;
    const total = this._vertexCount;
    const pool = this._maskGroupPool;
    const sig = this._maskSig;
    // 源 program 都编不出来就没法写图集：让调用方整体下沉到 stencil（而不是画错）
    if (!pos || !this._maskSourceProgram) return false;
    let groupCount = 0;

    // ── 1) 分组 + 组包围盒 ──
    for (let i = 0; i < runCount; i++) {
      const run = runs[i];
      if (!(run.maskCount > 0)) continue;
      const count = run.maskCount;
      // 源里有反向位 / 正反混用：图集的一个 channel 只能表达正向覆盖 → 该段走 stencil
      if (run.maskInvertedCount > 0) {
        run.maskGroup = -1;
        stats.maskAtlasMixed++;
        continue;
      }
      const sigLen = count * 3;
      if (sigLen > sig.length) {
        run.maskGroup = -1;
        stats.maskAtlasOverflow++;
        continue;
      }
      for (let m = 0; m < count; m++) {
        sig[m * 3] = run.maskSlots[m];
        sig[m * 3 + 1] = run.maskVertexCounts[m];
        sig[m * 3 + 2] = run.maskInvertedFlags[m];
      }
      let g = -1;
      for (let k = 0; k < groupCount; k++) {
        const cand = pool[k];
        if (cand.sigLen !== sigLen) continue;
        let same = true;
        for (let t = 0; t < sigLen; t++) {
          if (cand.sig[t] !== sig[t]) { same = false; break; }
        }
        if (same) { g = k; break; }
      }
      if (g < 0) {
        if (groupCount >= MASK_ATLAS_MAX_GROUPS) {
          run.maskGroup = -1;
          stats.maskAtlasOverflow++;
          continue;
        }
        g = groupCount++;
        let grp = pool[g];
        if (!grp) {
          grp = pool[g] = {
            sig: new Int32Array(sig.length), sigLen: 0,
            channel: 0,
            cellX: 0, cellY: 0, cellW: 1, cellH: 1,
            boxU: 0, boxV: 0, boxW: 1, boxH: 1, boundsValid: true,
            srcStart: 0, srcCount: 0, srcIndexCounts: null, srcTextures: null,
            uses: 0,
          };
          stats.allocations++;
        }
        grp.sigLen = sigLen;
        for (let t = 0; t < sigLen; t++) grp.sig[t] = sig[t];
        grp.srcStart = run.maskStart;
        grp.srcCount = count;
        if (!grp.srcIndexCounts || grp.srcIndexCounts.length < count) {
          grp.srcIndexCounts = new Int32Array(count);
          grp.srcTextures = new Array(count);
          stats.allocations += 2;
        }
        for (let m = 0; m < count; m++) {
          grp.srcIndexCounts[m] = run.maskIndexCounts[m];
          // 兜底在这里就落痕（不只是 draw 时）：组台账要能看出「这一组用的是白纹理剪影」，
          // 否则排障时只能看到 null。计数 `maskNoTexture` 在 draw 循环里累加（以真实 draw 为准）。
          const srcTex = run.maskTextures[m];
          grp.srcTextures[m] = srcTex && srcTex.glTexture ? srcTex : this._whiteTexture;
        }
        grp.boxU = Infinity; grp.boxV = Infinity; grp.boxW = -Infinity; grp.boxH = -Infinity;
        grp.boundsValid = true;
        grp.uses = 0;
      }
      run.maskGroup = g;
      const grp = pool[g];
      grp.uses++;
      if (grp.uses > 1) stats.maskPassReuse++;

      // 组包围盒累加：只用本体的顶点（官方 allClippedDrawRect 只算被遮罩 drawable）
      const slot = run.bodySlot;
      const n = run.bodyVertexCount;
      if (grp.boundsValid && slot >= 0 && n > 0 && slot + n <= total) {
        for (let k = 0; k < n; k++) {
          const base = (slot + k) * 2;
          const u = pos[base] * 0.5 + 0.5;
          const v = pos[base + 1] * 0.5 + 0.5;
          if (!(u === u) || !(v === v)) { grp.boundsValid = false; break; }
          if (u < grp.boxU) grp.boxU = u;
          if (u > grp.boxW) grp.boxW = u;
          if (v < grp.boxV) grp.boxV = v;
          if (v > grp.boxH) grp.boxH = v;
        }
      } else {
        // 顶点 slot 失效/NaN：该组退化成「整幅一个 cell」，结果一定正确，只是精度差
        grp.boundsValid = false;
      }
    }
    stats.maskGroups = groupCount;
    this._maskGroups = groupCount;
    if (groupCount === 0) {
      // 所有带遮罩的 run 都不适合图集（全反向/超限）：图集可用但什么都不用画，
      // 这些 run 的 maskGroup = -1，_drawRuns 会逐段走 stencil。
      if (this.debugMaskProbe > 0) this.debugMaskProbe--;
      return true;
    }

    // ── 2) 组包围盒 → 5% margin → 屏幕 UV；退化的组用整幅 ──
    for (let k = 0; k < groupCount; k++) {
      const grp = pool[k];
      let w = grp.boxW - grp.boxU;
      let h = grp.boxH - grp.boxV;
      if (!grp.boundsValid || !(w > 0) || !(h > 0) || !Number.isFinite(w) || !Number.isFinite(h)) {
        grp.boxU = 0; grp.boxV = 0; grp.boxW = 1; grp.boxH = 1;
        stats.maskBoundsFallback++;
        continue;
      }
      const mx = w * 0.05;
      const my = h * 0.05;
      grp.boxU -= mx;
      grp.boxV -= my;
      grp.boxW = w + mx * 2;
      grp.boxH = h + my * 2;
    }

    // ── 3) cell 布局（官方 setupLayoutBounds 的单贴图分支）──
    const divCount = Math.floor(groupCount / 4);
    const modCount = groupCount % 4;
    let index = 0;
    for (let channel = 0; channel < 4; channel++) {
      const layoutCount = divCount + (channel < modCount ? 1 : 0);
      for (let k = 0; k < layoutCount && index < groupCount; k++, index++) {
        const grp = pool[index];
        grp.channel = channel;
        if (layoutCount === 1) {
          grp.cellX = 0; grp.cellY = 0; grp.cellW = 1; grp.cellH = 1;          // 整通道
        } else if (layoutCount === 2) {
          grp.cellX = k * 0.5; grp.cellY = 0; grp.cellW = 0.5; grp.cellH = 1;  // 左右半
        } else if (layoutCount <= 4) {
          grp.cellX = (k % 2) * 0.5; grp.cellY = Math.floor(k / 2) * 0.5;      // 2×2
          grp.cellW = 0.5; grp.cellH = 0.5;
        } else if (layoutCount <= 9) {
          grp.cellX = (k % 3) / 3; grp.cellY = Math.floor(k / 3) / 3;          // 3×3
          grp.cellW = 1 / 3; grp.cellH = 1 / 3;
        } else {
          // 官方这一档是「报错 + 兜底 (0,0,1,1)」；单贴图 ≤36 组时不会到这里
          grp.cellX = 0; grp.cellY = 0; grp.cellW = 1; grp.cellH = 1;
        }
      }
    }

    // ── 4) 清整张图集成纯白（缓冲存 1-覆盖度）──
    // viewport 必须切到 256²：Mali/TBDR 上 clear 范围跟 viewport 走，用画布视口清会只清一角。
    gl.bindFramebuffer(gl.FRAMEBUFFER, this._maskFbo);
    this._maskFboBound = true;
    gl.viewport(0, 0, MASK_ATLAS_SIZE, MASK_ATLAS_SIZE);
    gl.disable(gl.SCISSOR_TEST);
    gl.colorMask(true, true, true, true);
    gl.disable(gl.BLEND);
    gl.clearColor(1, 1, 1, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    stats.maskPasses++;                 // 本帧图集重建一次（官方每帧也恰好一次）
    // clearColor 是全局状态：本帧后面的 beginFrame 必须重设回画布背景色
    this._clearColorDirty = true;
    this._maskProbeShot('afterClear');

    // ── 5) 画遮罩源：覆盖度 = 源贴图 alpha，dst *= (1 - a) ──
    this._useProgram('maskSource');
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    if (typeof gl.blendFuncSeparate === 'function') {
      gl.blendFuncSeparate(gl.ZERO, gl.ONE_MINUS_SRC_COLOR, gl.ZERO, gl.ONE_MINUS_SRC_ALPHA);
    } else {
      // 极少见的受限上下文：只设 RGB 因子，alpha 通道的覆盖度写入会退化（该组仍可用）
      gl.blendFunc(gl.ZERO, gl.ONE_MINUS_SRC_COLOR);
    }
    this._boundBlendId = -1;          // 破坏 blend 缓存：后面本体必须重设
    gl.activeTexture(gl.TEXTURE0);
    const srcUniforms = this._maskSourceUniforms;
    for (let k = 0; k < groupCount; k++) {
      const grp = pool[k];
      const flag = this._maskChannelFlags[grp.channel];
      if (srcUniforms) {
        if (srcUniforms.groupBox) gl.uniform4f(srcUniforms.groupBox, grp.boxU, grp.boxV, grp.boxW, grp.boxH);
        if (srcUniforms.cellBox) gl.uniform4f(srcUniforms.cellBox, grp.cellX, grp.cellY, grp.cellW, grp.cellH);
        if (srcUniforms.channel) gl.uniform4f(srcUniforms.channel, flag[0], flag[1], flag[2], flag[3]);
      }
      let offset = grp.srcStart;
      for (let m = 0; m < grp.srcCount; m++) {
        const maskIndexCount = grp.srcIndexCounts[m];
        let tex = grp.srcTextures[m];
        // 覆盖度源缺失（调用方给了没注册过的贴图 key / 没给 texture / 白纹理都建不起来）
        // → **不许整段跳过**，退回 1×1 白纹理画剪影并计数。
        //
        // 为什么必须兜底：图集里存的是「1 - 覆盖度」，清屏纯白 = 覆盖度 0 ⇒
        // 本体采样 `maskVal = 1 - dot(texel, flag)` 恒为 **0** ⇒ 该 drawable **整块透明**
        // （不是「不裁切」！）。跳过源 = 图集保持全白 = 被遮罩的图层凭空消失。
        // 白纹理剪影的已知偏差是「系统性过覆盖」（§7-#1），但那是可见的近似，不是黑洞。
        if (tex === this._whiteTexture || !tex || !tex.glTexture) {
          tex = this._whiteTexture;
          stats.maskNoTexture++;
        }
        if (tex && maskIndexCount > 0) {
          gl.bindTexture(gl.TEXTURE_2D, tex.glTexture);
          this._boundTextureId = tex.id;
          gl.drawElements(gl.TRIANGLES, maskIndexCount, this._indexType, offset * this._indexBytes);
          stats.drawCalls++;
          stats.maskDraws++;
        }
        offset += maskIndexCount;
      }
    }
    this._maskProbeShot('afterSources');

    // ── 6) 收尾：回主帧缓冲 / 回画布视口 ──
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this._maskFboBound = false;
    const cw = Math.max(1, Math.round(Number(this.canvas.width) || this.width || 1));
    const ch = Math.max(1, Math.round(Number(this.canvas.height) || this.height || 1));
    gl.viewport(0, 0, cw, ch);
    // ⚠️ 必须恢复 BLEND = on：它是**帧级不变量**（只在 _init 里开过一次），
    // 图集 pass 中间为了让 clear / 写源可控临时关过。忘了恢复的后果不是「本帧少一层混合」，
    // 而是**之后每一帧都关着混合**（没人再开）→ 预乘 alpha 的透明像素（RGB=0）会把
    // 已经画好的内容整块擦黑，表现为「身体/衣服整块消失、只剩头发和腿」（真机踩过）。
    gl.enable(gl.BLEND);
    this._programActive = 'maskSource';
    this._boundTextureId = -1;
    this._maskAtlasReady = true;
    this.stats.maskPassMs = nowMs() - t0;
    if (this.debugMaskProbe > 0) this.debugMaskProbe--;
    return true;
  }

  /**
   * 用图集里的本组 cell 画本体（masked program + 1 号纹理单元）。
   * uniform 全部来自 `_buildMaskAtlas` 算好的组信息：
   *   u_groupBox = 组包围盒（屏幕 UV），u_cellBox = 本组 cell（图集 UV），u_channelFlag = 通道 one-hot。
   */
  _drawMaskedRunAtlas(run) {
    const gl = this.gl;
    const stats = this.stats;
    const grp = this._maskGroupPool[run.maskGroup];
    if (!grp) { this._drawMaskedRunStencil(run); return; }
    this._useProgram('mask');
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this._maskTexture);
    gl.activeTexture(gl.TEXTURE0);
    const uniforms = this._maskUniforms;
    if (uniforms) {
      if (uniforms.groupBox) gl.uniform4f(uniforms.groupBox, grp.boxU, grp.boxV, grp.boxW, grp.boxH);
      if (uniforms.cellBox) gl.uniform4f(uniforms.cellBox, grp.cellX, grp.cellY, grp.cellW, grp.cellH);
      const flag = this._maskChannelFlags[grp.channel];
      if (uniforms.channel) gl.uniform4f(uniforms.channel, flag[0], flag[1], flag[2], flag[3]);
      // 图集里只放「全正向源」的组 → hasPositive 恒 1（老实现这里读了一个从未赋值的
      // run.maskNormalCount，导致 u_hasPositive=0、maskVal 恒 1：遮罩「看起来完全没生效」）
      if (uniforms.hasPositive) gl.uniform1f(uniforms.hasPositive, 1);
      // 反向遮罩是**被遮罩者**的属性（官方 getDrawableInvertedMaskBit）。
      // 这里传的是「本段本体 drawable」的 inverted 位，不是遮罩源的位（SPEC §2.6 / §7-#6）。
      if (uniforms.invert) gl.uniform1f(uniforms.invert, run.bodyInverted === 1 ? 1 : 0);
    }
    gl.bindTexture(gl.TEXTURE_2D, run.texture.glTexture);
    this._boundTextureId = run.texture.id;
    if (run.blendId !== this._boundBlendId) {
      this._applyBlend(run.blendId);
      this._boundBlendId = run.blendId;
    }
    gl.drawElements(gl.TRIANGLES, run.indexCount, this._indexType, run.indexStart * this._indexBytes);
    stats.drawCalls++;
  }

  /**
   * 读回**整张**遮罩图集并给出覆盖度统计（一次 readPixels，256×256×4 = 256 KB）。
   *
   * 为什么是整张而不是采样几个点：这是「遮罩到底生效没有」唯一不靠猜的证据 ——
   *   清屏后：`maxCoverage === 0`（缓冲存 1-覆盖度 ⇒ 读回应处处 255）；
   *   画完源后：`maxCoverage > 0` 且 `coveredTexels > 0`（确实有覆盖被写进来）。
   * 老实现（全屏 FBO + 全屏 clear）没法这样断言，只能按像素猜；代价是这张表只有 65,536 个纹理元。
   *
   * @param {string} phase 仅用于标记记录
   * @returns {object|null} 覆盖度统计
   */
  _maskProbeShot(phase) {
    if (!(this.debugMaskProbe > 0)) return null;
    const gl = this.gl;
    if (!this._maskFbo || !this._maskTexture) return null;
    let px = this._maskProbePixels;
    if (!px) {
      px = this._maskProbePixels = new Uint8Array(MASK_ATLAS_SIZE * MASK_ATLAS_SIZE * 4);
      this.stats.allocations++;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this._maskFbo);
    gl.readPixels(0, 0, MASK_ATLAS_SIZE, MASK_ATLAS_SIZE, gl.RGBA, gl.UNSIGNED_BYTE, px);
    // ⚠️ 读回之后必须恢复**原来的绑定**，不能无条件 bind(null)：
    // 探针是在「图集 pass 中间」调用的，一旦在这里解绑，后面的遮罩源就全画到默认帧缓冲上，
    // 覆盖度一个 texel 都不会落地 —— 表现为「读回全是白的 ⇒ 遮罩没生效」的假象。
    // （老实现就是在这一点上被自己的调试代码骗了：clear 其实一直是好的。）
    gl.bindFramebuffer(gl.FRAMEBUFFER, this._maskFboBound ? this._maskFbo : null);
    const n = MASK_ATLAS_SIZE * MASK_ATLAS_SIZE;
    const perChannel = [0, 0, 0, 0];
    let maxCoverage = 0;
    let coveredTexels = 0;
    for (let i = 0; i < n; i++) {
      const base = i * 4;
      let any = 0;
      for (let ch = 0; ch < 4; ch++) {
        const coverage = 255 - px[base + ch];      // 缓冲存 1 - 覆盖度
        if (coverage > 0) { perChannel[ch]++; any = 1; }
        if (coverage > maxCoverage) maxCoverage = coverage;
      }
      if (any) coveredTexels++;
    }
    const record = {
      phase,
      groups: this._maskGroups,
      texels: n,
      coveredTexels,
      perChannel,
      maxCoverage,
      allZeroCoverage: maxCoverage === 0,
      glError: typeof gl.getError === 'function' ? gl.getError() : -1,
    };
    if (!this._maskProbe) this._maskProbe = [];
    this._maskProbe.push(record);
    while (this._maskProbe.length > 8) this._maskProbe.shift();
    return record;
  }

  /**
   * 模板遮罩的核心：**每个带遮罩的 drawable 单独清一次模板缓冲**，把本段的所有遮罩源
   * 合成成位编码，然后一次性测试画本体。语义与代价如下。
   *
   * ── 1) 多遮罩是「并集」，不是「交集」──
   * Cubism 3 的 stencil 版本用 `INCR + EQUAL(maskCount)`（覆盖全部 n 个源才通过 = 交集）；
   * 但 Cubism 4/5 改成「把遮罩源画进 mask 纹理，再按通道采样」，App 自带的官方
   * `web/lib/cubism4.min.js` 里 mask 版 fragment shader 就是：
   *     clipMask = (1.0 - texture2D(s_texture1, ...)) * u_channelFlag;
   *     float maskVal = clipMask.r + clipMask.g + clipMask.b + clipMask.a;
   *     col_formask = col_formask * maskVal;
   * 通道是**相加**的 → 「任一遮罩源覆盖即可见」= **并集**。两个真模型实测都按并集做的：
   *   - xya 眼球组 masks=[26,37]：两个源分别是**左眼/右眼**（bbox 完全不相交），
   *     交集覆盖率恒为 0% —— 用 EQUAL(n) 会整块裁掉瞳孔（实测：眼睛发白）；
   *   - hk416 #203 faceshadow masks=[30,31,95]：顶点覆盖率 交集 0% / 并集 54%。
   * 所以这里用**位**而不是计数：正向源写 bit0、反向源写 bit4，本体测试
   *   `EQUAL(expected)`，expected = 有正向源 ? 0x01 : 0x00。
   * REPLACE 是幂等的 —— 同一个源内部三角形互相重叠也不会把值顶高（INCR 会），
   * 这对第三方 moc3（xya 的源 #12 就有 1.2% 自重叠加）更稳。
   *
   * ── 2) 为什么每个 drawable 都清一次缓冲 ──
   * 位编码只依赖「本段遮罩源」，清完就是干净起点；不做任何跨 drawable 的参考值复用
   * （那套在真机/真模型上不成立）。代价：一帧的模板 clear 次数 = 带遮罩的 drawable 数
   * （Hiyori 8 / hk416 10 / xya 34）。官方 renderer 也是每个 mask 上下文清一次。
   *
   * ── 3) 反向遮罩（csmIsInvertedMaskBit）──
   * 反向源写高半字节，本体测试要求高半字节为 0 → 「被反向源覆盖的像素不画」，
   * 与正向源叠加时就是官方的 mask 相乘语义（正向 ∩ 反向的补集）。
   */
  _beginMaskPass(run) {
    const gl = this.gl;
    const stats = this.stats;
    const count = run.maskCount;

    gl.enable(gl.STENCIL_TEST);
    // 1) 每段独立清模板缓冲（先恢复写掩码，否则上一次的 stencilMask 会把 clear 掩掉）
    gl.stencilMask(0xFF);
    gl.clearStencil(0);
    gl.clear(gl.STENCIL_BUFFER_BIT);
    stats.stencilClears++;

    // 2) 遮罩源：只写模板、不下色。每个源写自己那半个字节（REPLACE 幂等）
    gl.colorMask(false, false, false, false);
    const counts = run.maskIndexCounts;
    const invertedFlags = run.maskInvertedFlags;
    let offset = run.maskStart;
    for (let m = 0; m < count; m++) {
      const inverted = invertedFlags[m] === 1;
      gl.stencilMask(inverted ? STENCIL_BIT_INVERTED_MASK : STENCIL_BIT_NORMAL_MASK);
      gl.stencilFunc(gl.ALWAYS, inverted ? STENCIL_BIT_INVERTED : STENCIL_BIT_NORMAL, 0xFF);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
      const maskIndexCount = counts[m];
      gl.drawElements(gl.TRIANGLES, maskIndexCount, this._indexType, offset * this._indexBytes);
      offset += maskIndexCount;
      // drawCalls 统计**所有** drawElements（含遮罩源）：它衡量的是驱动调用次数，
      // 遮罩源也是真金白银的 draw；maskDraws 只是它的子集，便于单独看遮罩的代价。
      stats.drawCalls++;
      stats.maskDraws++;
      if (inverted) stats.maskInverted++;
    }

    // 3) 恢复色彩写入 + 本体测试（本体不再写模板）
    gl.colorMask(true, true, true, true);
    gl.stencilMask(0xFF);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
    gl.stencilFunc(gl.EQUAL, run.stencilExpected, 0xFF);
  }

  /**
   * stencil 版本的单段遮罩 run（旧实现，现在作为 `maskMode='stencil'` 与 offscreen 降级目标）：
   * 清模板 → 遮罩源写位编码 → 本体 EQUAL 测试 → 关模板。
   * 语义与代价见 `_beginMaskPass` 的注释（1 bit 硬裁，边缘没有亚像素过渡）。
   */
  _drawMaskedRunStencil(run) {
    const gl = this.gl;
    const stats = this.stats;
    // 1) 用 1x1 白贴图先把遮罩源的覆盖区域写进模板缓冲（关色彩写入，贴图内容不参与）。
    //    白贴图比 2048² 图集省采样带宽；遮罩源自己的 UV 在这里没有视觉意义。
    //    （白贴图创建失败时退回 run 的纹理：遮罩只关心覆盖区域，纹理是什么都无所谓。）
    this._useProgram('main');
    const maskTexture = this._whiteTexture ? this._whiteTexture.glTexture : run.texture.glTexture;
    gl.bindTexture(gl.TEXTURE_2D, maskTexture);
    this._boundTextureId = this._whiteTexture ? this._whiteTexture.id : -1;
    this._beginMaskPass(run);
    // 2) 本体：正常纹理 + 正常混合，模板测试 EQUAL 已由 _beginMaskPass 设好
    gl.bindTexture(gl.TEXTURE_2D, run.texture.glTexture);
    this._boundTextureId = run.texture.id;
    if (run.blendId !== this._boundBlendId) {
      this._applyBlend(run.blendId);
      this._boundBlendId = run.blendId;
    }
    gl.drawElements(gl.TRIANGLES, run.indexCount, this._indexType, run.indexStart * this._indexBytes);
    stats.drawCalls++;
    // 3) 恢复：画完立刻关模板测试（后续 run 不再受 EQUAL 限制）
    gl.disable(gl.STENCIL_TEST);
  }

  // ────────────────────────────── 尺寸 / 生命周期 ──────────────────────────────

  /**
   * 设置 CSS 尺寸与 dpr。后备缓冲 = round(css * dpr)。
   * 只在 resize/初始化时调用 viewport，不在每帧调用。
   */
  resize(width, height, dpr = this.dpr) {
    if (this.disposed) return false;
    const cssWidth = Number(width);
    const cssHeight = Number(height);
    const scale = Number(dpr);
    if (!(cssWidth > 0) || !(cssHeight > 0) || !(scale > 0)) return false;
    if (!Number.isFinite(cssWidth) || !Number.isFinite(cssHeight) || !Number.isFinite(scale)) return false;
    this.width = cssWidth;
    this.height = cssHeight;
    this.dpr = scale;
    const deviceWidth = Math.max(1, Math.round(cssWidth * scale));
    const deviceHeight = Math.max(1, Math.round(cssHeight * scale));
    if (this.canvas.width !== deviceWidth) this.canvas.width = deviceWidth;
    if (this.canvas.height !== deviceHeight) this.canvas.height = deviceHeight;
    this.gl.viewport(0, 0, deviceWidth, deviceHeight);
    // 遮罩图集是**固定 256²**、与画布尺寸无关（官方 _clippingMaskBufferSize）→
    // resize 不需要作废它。这里只记下画布像素尺寸，供图集 pass 结束后恢复 viewport 用。
    this._deviceWidth = deviceWidth;
    this._deviceHeight = deviceHeight;
    return true;
  }

  /**
   * 切换遮罩实现（运行期可切，用于排障与真机 A/B）。
   * 取值：'offscreen'（官方 256² 图集 cell）/ 'stencil'（默认，1 bit 模板）/ 'none'（不裁切）。
   * 上下文不支持时会自动降级，实际生效值见 `getMaskMode()`。
   */
  setMaskMode(mode) {
    const next = resolveMaskMode(mode, this._offscreenMaskApi, this._stencilApi);
    if (next === this._maskModeActive && mode === this.maskMode) return this._maskModeActive;
    this.maskMode = mode;
    this._maskModeActive = next;
    if (next === 'offscreen') this._maskTargetFailed = false; // 重新给一次机会
    return this._maskModeActive;
  }

  /** 本上下文实际生效的遮罩实现 */
  getMaskMode() {
    return this._maskModeActive;
  }

  /**
   * 读回遮罩图集某个纹理元（x/y 为 0..1 的图集 UV）。
   * ⚠️ 缓冲里存的是 **1 - 覆盖度**（§2.1）：采样侧 `maskVal = 1 - texel`，
   * 所以这里 `coverage` 才是「被遮罩源覆盖了多少」。
   */
  debugReadMask(nx, ny) {
    const gl = this.gl;
    if (!this._maskFbo || !this._maskTexture) return null;
    const w = this._maskTexWidth;
    const h = this._maskTexHeight;
    const x = Math.max(0, Math.min(w - 1, Math.round(nx * w)));
    const y = Math.max(0, Math.min(h - 1, Math.round(ny * h)));
    const out = new Uint8Array(4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this._maskFbo);
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this._maskFboBound ? this._maskFbo : null);
    const coverage = [255 - out[0], 255 - out[1], 255 - out[2], 255 - out[3]];
    return { xy: [x, y], wh: [w, h], rgba: Array.from(out), coverage };
  }

  /**
   * 读回**整张**图集并返回覆盖度统计（不开探针也能随时调用，用于真机排障）。
   * 判据（与 test/webgl-mask.mjs 里的断言同一个）：
   *   - 刚 clear 完：`allZeroCoverage === true`（maxCoverage = 0）；
   *   - 画完遮罩源：`maxCoverage > 0 && coveredTexels > 0`；
   *   - `glError === 0`。
   * NOTE：`readPixels` 会同步 stall 管线，只用于排障/测试，绝不能进热路径。
   */
  debugReadMaskAll() {
    const budget = this.debugMaskProbe;
    this.debugMaskProbe = 1;               // 借一次探针预算（下面的 shot 会自己消费）
    const record = this._maskProbeShot('manual');
    this.debugMaskProbe = budget;
    return record;
  }

  /** 页面切走/滚动出视口时调用：跳过一切 GL 提交（省电，不是省一次 draw） */
  setVisible(visible) {
    this.visible = visible !== false;
    return this.visible;
  }

  isContextLost() {
    if (this._lost) return true;
    const gl = this.gl;
    if (!gl || typeof gl.isContextLost !== 'function') return false;
    try {
      if (gl.isContextLost()) {
        this._lost = true;
        return true;
      }
    } catch {
      this._lost = true;
      return true;
    }
    return false;
  }

  /**
   * 释放「当前模型」在渲染器侧占用的资源（切模型 / 切卡时由宿主调用）。
   *
   * 为什么必须显式释放（2026-12-14 真机切卡黑屏根因）：
   *   `_textures` / `_meshCache` / `_maskCache` 和全局顶点流都是**按模型只增不减**的。
   *   适配器每次 load 都会换新的 mesh id / 贴图 key（Live2D 的 `gpuModelSequence++`、
   *   PMX 的 `AdapterBridge` 序号），旧记录永远不会命中缓存，也就永远不会被回收：
   *     - `_vertexCount` 持续累加，切 3 张卡后越过 maxVertices（默认 65535）→ 之后每个
   *       `submitMesh()` 都因 too-many-vertices 被丢弃 → 画面彻底黑掉（重启才能恢复）；
   *     - 旧贴图永不 `deleteTexture`：4096² 一张就是 64 MB 显存，连续切卡把 WebGL
   *       上下文顶爆（context lost 后同样黑屏）。
   *
   * 只清「模型态」数据：program / 白纹理 / 顶点缓冲容量 / 上下文保持不动，
   * 顶点流从 slot 0 重新分配（容量复用，不重建 GL buffer），下一帧按新模型重建。
   * 旧贴图记录显式置空 `glTexture` / `renderer`：即使旧适配器在没有 dispose 的短暂窗口里
   * 又提交了一帧，`_resolveTexture()` 也只会把它当缺失贴图，不会重新占回顶点 slot。
   *
   * 调用时机：旧适配器 dispose 之后、新模型 load 完成之后且首次渲染之前（宿主页负责）。
   */
  releaseModelResources() {
    if (this.disposed) return;
    const gl = this.gl;
    if (gl) {
      for (const record of this._textures.values()) {
        if (!record || !record.glTexture) continue;
        try { gl.deleteTexture(record.glTexture); } catch { /* 释放失败不影响切换 */ }
        // 置空后 `_resolveTexture(record)` 会返回 null：旧适配器残留引用不会重新登记 slot
        record.glTexture = null;
        record.renderer = null;
      }
    }
    this._textures.clear();
    this._meshCache.clear();
    this._maskCache.clear();
    this._drawList.length = 0;
    this._prevDrawList.length = 0;
    this._runs.length = 0;
    this._runCount = 0;
    this._runsDirty = true;
    this._vertexCount = 0;
    this._eboUsed = 0;
    this._uvDirty = false;
    this._uvDirtyFrom = 0;
    this._uvDirtyTo = 0;
    this._alphaDirty = false;
    this._depthDirty = false;
    this._boundTextureId = -1;
    this._maskAtlasReady = false;
    this._maskGroups = 0;
    this.stats.textureCount = 0;
    this.stats.textureBytes = 0;
  }

  getInfo() {
    return {
      backend: 'webgl',
      kind: this.kind,
      width: this.width,
      height: this.height,
      dpr: this.dpr,
      maxVertices: this.maxVertices,
      vertexCapacity: this._vertexCapacity,
      indexCapacity: this._indexCapacity,
      vertices: this._vertexCount,
      textures: this._textures.size,
      // 设备能力：GL_MAX_TEXTURE_SIZE（0 = 拿不到）。真机排障第一眼就该看这个数：
      // 它小于贴图边长时，那张贴图在这一台上**永远**传不上去。
      maxTextureSize: this.maxTextureSize,
      stencil: this._stencilApi,
      maskMode: this._maskModeActive,
      maskModeRequested: this.maskMode,
      // 3D 深度缓冲能力协商结果：true = 上下文有深度位 + 着色器有 a_depth + 入口齐全。
      // 适配器（pmx/gltf）据此决定走 GPU 深度还是退回 CPU 画家排序。
      depth: this._depthApi,
      depthBits: this.depthBits,
      capabilities: { ...this.capabilities },
      disposed: this.disposed,
      stats: { ...this.stats },
    };
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.visible = false;
    const gl = this.gl;
    try {
      if (gl) {
        const buffers = [this._posBuf, this._uvBuf, this._alphaBuf, this._depthBuf, this._idxBuf];
        for (let i = 0; i < buffers.length; i++) if (buffers[i]) gl.deleteBuffer(buffers[i]);
        if (this._vao) {
          if (this.kind === 'webgl2' && typeof gl.deleteVertexArray === 'function') gl.deleteVertexArray(this._vao);
          else if (this._vaoExt) this._vaoExt.deleteVertexArrayOES(this._vao);
        }
        if (this._whiteTexture) gl.deleteTexture(this._whiteTexture.glTexture);
        if (this._maskTexture) gl.deleteTexture(this._maskTexture);
        if (this._maskFbo) gl.deleteFramebuffer(this._maskFbo);
        if (this._maskProgram) gl.deleteProgram(this._maskProgram);
        if (this._maskSourceProgram) gl.deleteProgram(this._maskSourceProgram);
        for (const record of this._textures.values()) {
          if (record.glTexture) gl.deleteTexture(record.glTexture);
        }
        if (this._program) gl.deleteProgram(this._program);
        for (let i = 0; i < this._shaders.length; i++) gl.deleteShader(this._shaders[i]);
      }
    } catch {
      // 释放失败不影响调用方降级
    }
    this._shaders.length = 0;
    this._posBuf = null;
    this._uvBuf = null;
    this._alphaBuf = null;
    this._depthBuf = null;
    this._idxBuf = null;
    this._vao = null;
    this._program = null;
    this._whiteTexture = null;
    this._maskTexture = null;
    this._maskFbo = null;
    this._maskProgram = null;
    this._maskUniforms = null;
    this._maskSourceProgram = null;
    this._maskSourceUniforms = null;
    this._maskProgramActive = false;
    this._programActive = 'main';
    this._maskTexWidth = 0;
    this._maskTexHeight = 0;
    this._maskGroups = 0;
    this._maskAtlasReady = false;
    this._maskProbe = [];
    this._maskProbePixels = null;
    this._textures.clear();
    this._meshCache.clear();
    this._maskCache.clear();
    this._drawList.length = 0;
    this._prevDrawList.length = 0;
    this._runs.length = 0;
    this._runCount = 0;
    this._posData = null;
    this._uvData = null;
    this._alphaData = null;
    this._depthData = null;
    this._depthDirty = false;
    this._eboData = null;
    this._vertexCapacity = 0;
    this._indexCapacity = 0;
    this._vertexCount = 0;
    this._eboUsed = 0;
    this.stats.textureCount = 0;
  }
}
