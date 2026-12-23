/**
 * PmxAdapter —— 自研 MMD / PMX 2.0·2.1 **3D 后端**（解析 → 静态网格 → 卡通着色/贴图 → WebGL 提交）。
 *
 * 为什么自研：PMX 是 MikuMikuDance / PMXEditor 生态的公开交换格式，**不需要任何第三方运行时**。
 * 这个后端的职责和 gltf.js 一样：把 3D 素材接进同一条参数总线（见 `docs/DESIGN.md` §5），
 * 用真实模型验证「字节解析 → 索引/权重 → 材质切分 → 相机取景 → NDC 提交」整条链路，
 * 而不是做一个生产级 MMD 渲染器。
 *
 * 硬约束（`src/core/adapter.js`）：
 *  - 构造函数零副作用（node 里直接 import 不炸）；
 *  - `update(dt, params)` 只读 params 快照，**不写回总线**；
 *  - 坏容器 / 坏索引 / 截断文件 → 抛**明确**错误（带节名与偏移），让引擎决定降级；
 *  - 运行期缺贴图 → 降级为纯色 + 计数，**绝不崩**；贴图解码由宿主提供（适配器不 fetch）；
 *  - 绝不让 NaN / Infinity 流进画布或 NDC（每个顶点在交给 ctx / GPU 前都验有限）。
 *
 * ── M1 范围（解析 + 静态网格）──────────────────────────────────────────────
 *  ✅ 头：magic/版本/编码（UTF-16LE·UTF-8）/附加 UV 数/顶点·贴图·材质·骨骼·morph·刚体索引宽度（1/2/4 字节）
 *  ✅ 顶点：position / normal / uv / 附加 UV（跳过+计数）/ edge scale
 *  ✅ 权重：BDEF1、BDEF2、BDEF4、SDEF、QDEF 全部解析并存下来
 *  ✅ 面：三角形索引（按头里的宽度读 1/2/4 字节），越界立即抛可读错误
 *  ✅ 材质：名称/diffuse/specular/ambient/贴图/sph/toon/透明/描边/面数区间（材质顺序 = 面区间顺序）
 *  ✅ 骨骼：名称/父子/位置/层级/尾端/付与/轴固定/局部轴/外部亲/IK
 *  ✅ morph：名称/面板/类型/offset（M2 起按类型真正解析 offset 内容）
 *  ✅ 显示枠、刚体、关节：解析（M4 物理用）；PMX 2.1 软体：只读计数并跳过（M5 再做）
 *  ✅ 渲染：静态网格 + 自动取景（正交/弱透视）+ 贴图（WebGL `submitMesh`）+ 双段卡通着色近似（Canvas2D）
 *
 * ── M2 范围（本文件，骨骼 + 蒙皮 + morph）────────────────────────────────────
 *  ✅ 骨骼 FK：`bind(position)` → 父→子 世界矩阵链（按 `depth` 拓扑排序），初始 = 绑定姿势（T/A 姿态）
 *  ✅ 蒙皮：BDEF1 / BDEF2 / BDEF4（权重归一化）/ QDEF（双四元数 DQS 近似）/
 *  ✅       SDEF 双球面修正（M5；数据不全时退化为 BDEF2 并计数）
 *  ✅ 高级骨骼（M5）：付与（移動/回転/ローカル/多重）+ CCD IK（≤8 骨 / ≤40 迭代 / 角度限制）
 *  ✅ 描边（M5）：材质 edgeColor/edgeSize + 顶点 edgeScale → inverted hull（默认关，需深度缓冲）
 *  ✅ 法线：与顶点用**同一个**骨骼旋转矩阵变换，再归一化（否则光照错）
 *  ✅ morph：vertex（口型/表情主用）/ group（递归 + 环保护）/ material（diffuse·alpha）/ bone（位移+旋转）；
 *     uv·flip·impulse 解析并存但不应用（计数 TODO）
 *  ✅ 零分配：每帧蒙皮复用预分配缓冲，耗时写进 `stats.skinMs`
 *
 * ── M3 范围（VMD 动作播放，本文件只做接线）────────────────────────────────
 *  ✅ `playVmd(bytes, opts)` / `stopVmd()` / `updateAnimation(dt)` / `setBonePose()` 直写热路径
 *  ✅ 解析/插值/骨名映射在 `src/anim/vmd.js` + `src/anim/vmd-player.js`（零依赖，与 M2 复用同一套骨骼）
 *
 * ── M6 范围（表情 + 元素显隐，本文件）──────────────────────────────────────
 *  ✅ 材质 morph **28 个 float 字段**（diffuse RGBA / specular RGB+power / ambient /
 *     edge color+size / texture·sphere·toon 系数），乘算 `v = cur·(1+(m−1)w)` / 加算 `v = cur + m·w`，
 *     目标材质 `-1` = 全部材质；组合 morph 递归时权重逐层相乘后落到同一套字段
 *  ✅ **有效 alpha = clamp01(diffuse.a × textureTint.a) ≤ 0.004 的材质本帧不提交**
 *     （`stats.hiddenByAlpha`），且不进不透明/半透明桶 → 不参与深度排序
 *  ✅ 表情 API `setExpression/resetExpression/listExpressions`（语义组 + 别名走 `mmd-expression.js`，
 *     低置信默认不用）+ 卡片 `expressions: {...}` 映射
 *  ✅ 元素显隐 `setMaterialVisible/getMaterialList/setMaterialHiddenPatterns`
 *     + 卡片 `hide: ["影","輪郭"]`（子串匹配、matched 统计、未命中告警一次）
 *  细节与卡片写法见 `docs/PMX_RUNTIME.md` §12。
 *
 * ── M7 范围（内置程序化待机，`src/anim/idle-pose.js` + 本文件接线）──────────
 *  ✅ 呼吸（0.25Hz）/ 重心摆动（0.1Hz）/ 头部微动（0.15Hz）+ 偶尔歪头 / 随机眨眼（2.5~5.5s，120ms）
 *     / 口型（`mouthOpen` → `あ` > `口パク` > `mouth`）/ 视线跟随（`lookX/lookY`）
 *  ✅ 骨名与 morph 全部走语义层（`mmd-standard.js` / `mmd-expression.js`），振幅是**模型高度百分比**
 *     （`STANDARD_MOTION_DEFAULTS`），**没有任何按模型写死的参数**
 *  ✅ 与 VMD **默认不叠加**：有播放器时整帧让位（morph 不被清零），`stopVmd()` 自动恢复；
 *     `setIdleEnabled(false)` → 完全静止（release 回绑定位）；`blend` 权重预留交叉淡化
 *  细节见 `docs/PMX_RUNTIME.md` §13。
 *
 *  ⏳ M4：刚体/关节物理；M5：软体/IK/付与。
 *  人读版与路线图见 `docs/PMX_RUNTIME.md`，VMD 见 `docs/VMD_RUNTIME.md`。
 *
 * ── 坐标与单位（**必读**，换算写错就会左右翻转或背面朝前）─────────────────────
 *  PMX / MMD 是**左手系、Y 轴向上、+Z 朝屏幕里（模型正面朝 -Z）**，单位是 MMD 单位
 *  （1 unit ≈ 0.08 m，即 1 m ≈ 12.5 unit；M1 不做单位换算，自动取景按包围盒归一化）。
 *
 *  引擎 3D 口径（与 gltf.js / adapter-bridge 一致）是**右手系、Y 向上、+Z 朝观察者**、
 *  相机在 +Z 往 -Z 看，投影 `px = cx + x*k`、`py = cy - y*k`。两者只差一个 Z 轴镜像：
 *
 *      x' = x        y' = y        z' = -z
 *
 *  镜像同时把「正面朝 -Z」变成「正面朝 +Z」（正对引擎相机），代价是**三角形绕序翻转**。
 *  M1 的画家算法与 WebGL 路径都**不做背面剔除**（`cull=false`），所以无需再翻索引；
 *  法线也按 `n' = (nx, ny, -nz)` 一起镜像，取 `abs(dot(n, L))` 做双面卡通光。
 *
 *  UV：PMX 的 (0,0) 在贴图**左上角**（DirectX 习惯）。引擎/GL 要 V-up，所以统一 `v' = 1 - v`
 *  （与 gltf.js 的 TEXCOORD_0 处理完全一致；渲染器 registerTexture 时已 `UNPACK_FLIP_Y_WEBGL`）。
 */
import { RendererAdapter, CAP } from '../core/adapter.js';
import { parseVmd } from '../anim/vmd.js';
import { VmdPlayer } from '../anim/vmd-player.js';
import {
  createMmdPhysics,
  MMD_PHYSICS_SUPPORT,
  MMD_PHYSICS_STEP,
} from '../anim/mmd-physics.js';
import {
  resolveBoneInModel,
  getStandardInfo,
  normalizeText,
  MMD_STANDARD_VERSION,
  buildStructure,
  confidenceTier,
  parseSemanticId,
  ALL_SEMANTIC_IDS,
  KEY_SEMANTICS,
  STANDARD_MOTION_DEFAULTS,
} from '../anim/mmd-standard.js';
import {
  resolveExpressions,
  EXPRESSION_GROUPS,
  MMD_EMOTIONS,
  normalizeMmdEmotion,
  buildEmotionPlan,
} from '../anim/mmd-expression.js';
import { IdlePose, IDLE_VERSION } from '../anim/idle-pose.js';
import {
  AdapterBridge,
  SINK_MODE,
  BLEND_ID,
  parseCssColor,
  project3DToNdc,
  sinkSupportsDepth,
} from '../render/adapter-bridge.js';

// ─────────────────────────────── 常量 ───────────────────────────────

/** PMX magic：`"PMX "`（注意末尾空格） */
export const PMX_MAGIC = 'PMX ';
/** 本适配器支持的版本（2.0 / 2.1；更高版本按 2.1 尽力解析并告警） */
export const PMX_VERSION_MIN = 2.0;
export const PMX_VERSION_MAX = 2.1;

/** 顶点权重类型（值就是 PMX 文件里的 u8） */
export const PMX_WEIGHT_TYPES = Object.freeze(['BDEF1', 'BDEF2', 'BDEF4', 'SDEF', 'QDEF']);

/** morph 类型（值就是 PMX 文件里的 u8；9/10 是 PMX 2.1 追加） */
export const PMX_MORPH_TYPES = Object.freeze([
  'group', 'vertex', 'bone', 'uv', 'uv1', 'uv2', 'uv3', 'uv4', 'material', 'flip', 'impulse',
]);

/** morph 面板（UI 分类，仅记录） */
export const PMX_MORPH_PANELS = Object.freeze(['hidden', 'eyebrow', 'eye', 'mouth', 'other']);

/**
 * **材质 morph 的 28 个 float 字段**（顺序即 PMX 2.0/2.1 文件里的字节顺序，已用真实夹具逐字节验证）。
 *
 * 规范里这叫「24 个字段」——指 **diffuse 之外**的 24 个：specular RGB + power(4)、ambient(3)、
 * edge color RGBA + size(5)、texture 系数 RGBA(4)、sphere 系数 RGBA(4)、toon 系数 RGBA(4)。
 * 加上 diffuse RGBA(4) 共 28 个 float = 112 字节。
 *
 * 每个字段的语义（MMD）：
 *  - `diffuse.*` / `ambient.*` / `edgeColor.*`：材质颜色（**乘算/加算**由 `calcMode` 决定）；
 *  - `specularPower`：高光强度（不是颜色，同样按 calcMode 算）；
 *  - `edgeSize`：描边宽度；
 *  - `textureTint.*` / `sphereTint.*` / `toonTint.*`：分别乘在「主贴图 / sph 球面贴图 / toon 贴图」
 *    采样结果上的 RGBA 系数。PMX 的**材质结构体里没有这三组 tint**（它们是 morph 独占的运行时
 *    系数，基准值 = (1,1,1,1)），所以本适配器把它们放在运行时材质状态里，见 `_prepareMorphs`。
 */
export const PMX_MATERIAL_MORPH_FIELDS = Object.freeze([
  'diffuse.r', 'diffuse.g', 'diffuse.b', 'diffuse.a',
  'specular.r', 'specular.g', 'specular.b', 'specularPower',
  'ambient.r', 'ambient.g', 'ambient.b',
  'edgeColor.r', 'edgeColor.g', 'edgeColor.b', 'edgeColor.a', 'edgeSize',
  'textureTint.r', 'textureTint.g', 'textureTint.b', 'textureTint.a',
  'sphereTint.r', 'sphereTint.g', 'sphereTint.b', 'sphereTint.a',
  'toonTint.r', 'toonTint.g', 'toonTint.b', 'toonTint.a',
]);

/** 28 个字段的分组起始下标（写回材质对象 / 手算对拍时用，别手写魔法数字） */
export const PMX_MATERIAL_MORPH_LAYOUT = Object.freeze({
  stride: 28,
  diffuse: 0,          // RGBA
  specular: 4,         // RGB
  specularPower: 7,    // 标量
  ambient: 8,          // RGB
  edgeColor: 11,       // RGBA
  edgeSize: 15,        // 标量
  textureTint: 16,     // RGBA
  sphereTint: 20,      // RGBA
  toonTint: 24,        // RGBA
});

/**
 * **有效 alpha 的隐藏阈值**：`diffuse.a × textureTint.a ≤ 0.004` 的材质本帧**不提交**。
 *
 * 0.004 ≈ 1/255（一档 8 位色阶）：再低就是「肉眼看不见但 GPU 还在画」的纯浪费，
 * 而且半透明材质排序里会占据排序槽位。这类材质也不参与 CPU 深度排序（见 `submitMesh`）。
 */
export const MATERIAL_ALPHA_HIDE_THRESHOLD = 0.004;

/** v3 烘焙待机（idle.json）：loop=false / 首尾不闭合时淡出回绑定姿势的时长（与 VMD 淡出一致 0.35s） */
const BAKED_IDLE_FADE_SEC = 0.35;

/**
 * M5 描边的默认描边色（材质缺 `edgeColor` 时用；MMD 的默认描边是黑色不透明）。
 * PMX 材质结构体里 edgeColor 是必有字段，这里只是坏文件/合成夹具的兜底。
 */
const EDGE_COLOR_DEFAULT = Object.freeze([0, 0, 0, 1]);

/**
 * 描边壳的 mesh id 偏移：本体 id = `materialIndex * 100000 + chunkIndex`
 * （见 `_prepareGeometry`），壳用 `id + 50000` → 两者永不撞车，且跨帧稳定
 * （渲染器的静态拓扑缓存按 id + 纹理缓存 slot；壳与本体共用同一组 indices 但位置流不同）。
 */
const PMX_EDGE_ID_OFFSET = 50000;

/**
 * M5 IK 上限（任务口径）：**每链最多 8 个链接**（真实夹具最长 6，HK416 单链 2）、
 * **每条链最多迭代 40 次**。PMX 里的 loopCount 常是 80/140（甚至 255），我们夹住 ——
 * 腿链通常 3~6 次就收敛，夹上限只影响病态输入；超限时**保留最后一次解**（不回滚、不抖动）。
 */
const PMX_IK_MAX_LINKS = 8;
const PMX_IK_MAX_ITERATIONS = 40;
/** IK 收敛阈值（MMD 单位：1 unit ≈ 8 cm；1e-3 unit ≈ 0.08 mm，肉眼不可辨） */
const PMX_IK_TOLERANCE = 1e-3;

/** 材质描画标志位（drawing flags） */
const MATERIAL_FLAG = Object.freeze({
  doubleSided: 0x01,
  groundShadow: 0x02,
  selfShadowMap: 0x04,
  selfShadow: 0x08,
  edge: 0x10,
});

/** 骨骼标志位（bone flags；按 PMX 2.0 公开规范，已用真实模型逐字节验证过顺序） */
const BONE_FLAG = Object.freeze({
  tailIsBone: 0x0001,
  rotatable: 0x0002,
  translatable: 0x0004,
  visible: 0x0008,
  operable: 0x0010,
  ik: 0x0020,
  inheritLocal: 0x0040,
  inheritRotation: 0x0080,
  inheritTranslation: 0x0100,
  // 注意：0x0200 是「物理后变形」（纯标志、无附加数据），0x0400 才是轴固定（3 float），
  // 0x0800 是局部轴（6 float）。顺序写错会让后面所有骨骼字段整体错位（真实夹具实测）。
  physicsAfterDeform: 0x0200,
  fixedAxis: 0x0400,
  localAxis: 0x0800,
  externalParent: 0x1000,
});

/** 球面贴图（sph）混合模式 */
const SPHERE_MODE_NAMES = Object.freeze(['none', 'multiply', 'add', 'subtexture']);

/** 卡通光的默认方向（引擎世界空间：+Z 朝观察者；与 gltf.js 同一个方向） */
const LIGHT_DIR = (() => {
  const v = [-0.4, 0.6, 0.8];
  const len = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
})();

/** 解析上限：坏文件里的「巨大 count」必须在分配前拦住（否则直接 OOM） */
const LIMIT = Object.freeze({
  vertices: 4_000_000,
  faceIndices: 12_000_000,
  textures: 65_536,
  materials: 65_536,
  bones: 65_536,
  morphs: 65_536,
  frames: 65_536,
  rigidBodies: 65_536,
  joints: 65_536,
  morphOffsets: 12_000_000,
});

/**
 * 本适配器支持的格式范围（`getInfo().support` 与 docs/PMX_RUNTIME.md §2 共用同一份声明）。
 */
export const PMX_SUPPORT = Object.freeze({
  container: {
    magic: '✅ "PMX "（4 字节，含末尾空格）',
    version: '✅ 2.0 / 2.1（更高版本按 2.1 尽力解析并告警）',
    encoding: '✅ UTF-16LE / UTF-8（由头里的 global flag 决定）',
    indexWidth: '✅ 顶点/贴图/材质/骨骼/morph/刚体索引宽度 1/2/4 字节（读头，不写死）',
    additionalUv: '✅ 0~4 组（跳过并计数，M2 的 UV morph 会用到）',
  },
  vertices: {
    position: '✅',
    normal: '✅ 用于卡通光；蒙皮时与顶点用同一旋转矩阵变换后归一化；缺失/零向量时用面法线兜底',
    uv: '✅ 主 UV（v 翻转为 V-up）',
    additionalUv: '✅ 解析跳过并计数',
    edgeScale: '✅ 解析 + M5 描边使用（逐顶点乘到 edgeSize 上）',
    weights: '✅ BDEF1/BDEF2/BDEF4/SDEF/QDEF 全部解析；M2 全部参与蒙皮',
  },
  faces: {
    triangles: '✅ 三角形索引列表（MMD 导出的四边形已三角化）',
    indexRange: '✅ 越界立即抛错（带索引序号与顶点数）',
  },
  materials: {
    names: '✅ 本地名 + 通用名',
    colors: '✅ diffuse/specular/specularPower/ambient/edgeColor/edgeSize',
    texture: '✅ 主贴图（PNG/JPG/BMP/TGA 由宿主解码）',
    sphere: '✅ sph 路径 + 混合模式解析（M1 不采样）',
    toon: '✅ 内嵌 toon 序号 / toon 贴图路径解析（M1 用双段近似，不采样 toon 贴图）',
    flags: '✅ 双面/地面影/自影/描边',
  },
  bones: {
    parse: '✅ 名称/父子/位置/层级/尾端/付与/轴固定/局部轴/外部亲/IK',
    apply: '✅ M2 父→子 FK：`setBone/resetBones/getBoneWorld`；初始 = 绑定姿势（T/A 姿态）',
    skinning: '✅ BDEF1 / BDEF2 / BDEF4（归一化）/ QDEF（双四元数近似）/ SDEF（M5 双球面修正，sdefCorrected/sdefDegraded）',
    ik: '✅ M5 求解（CCD：每链 ≤8 骨 / 迭代 ≤40 / limitRadian + 链接欧拉限位）',
    inheritParent: '⏳ 付与（旋转/移动/局部）解析保留（M5）',
  },
  morphs: {
    parse: '✅ 名称/面板/类型/offset 内容（5 类结构化数组）',
    apply: '✅ vertex / group（递归 + 环保护）/ bone（位移+旋转）/ material（**28 字段全部**）',
    material: '✅ diffuse RGBA·specular RGB+power·ambient·edge color+size·texture/sphere/toon tint；乘算/加算；目标 -1 = 全部材质',
    unsupported: '⏳ uv·uv1~4 / flip / impulse：解析并存，不应用（计数 TODO）',
  },
  expressions: {
    api: '✅ `setExpression/resetExpression/listExpressions/getExpressionSummary/resolveExpressionName/configureExpressions`',
    semantics: '✅ 复用 `src/anim/mmd-expression.js`：21 个语义组 + 日/罗/英/中别名 + 置信度分档（low 默认不用）',
    materialMorph: '✅ 组合 morph 递归里的材质 morph 完整生效（照れ/照れ消/dissapear 类）',
    manifest: '✅ 卡片 `expressions: { smile: "笑い" }` 映射（未命中写 warnings）',
  },
  visibility: {
    alpha: `✅ 有效 alpha（diffuse.a × textureTint.a）≤ ${MATERIAL_ALPHA_HIDE_THRESHOLD} 的材质不提交、不参与深度/排序（hiddenByAlpha）`,
    api: '✅ `setMaterialVisible/getMaterialList/setMaterialHiddenPatterns/resetMaterialVisibility`',
    manifest: '✅ 卡片 `hide: ["影","輪郭"]` 材质名子串匹配（NFKC+小写），matched 计数 + 未命中告警一次',
  },
  idle: {
    module: '✅ `src/anim/idle-pose.js`：纯程序化，零素材、零依赖；`setIdleEnabled(true)` 或卡片 `idle`',
    bones: '✅ 语义骨 center/upperBody/upperBody2/neck/head/shoulder.L·R/arm.L·R（mmd-standard 字典 + 结构回退）',
    motion: '✅ 呼吸 0.25Hz / 重心摆动 0.1Hz / 头微动 0.15Hz / 偶尔歪头（7~15s）/ 眨眼 2.5~5.5s·120ms / 口型 / 视线跟随',
    amplitude: '✅ 唯一一套「模型高度百分比」振幅（STANDARD_MOTION_DEFAULTS）+ 安全阀（单骨 12°、位移 1.2% 高）',
    restPose: '✅ 自然站姿（v1.1）：上臂下旋 38°（总下沉按绑定几何钳到 66°）+ 前臂微屈 14° + 肩略下沉/前；语义骨 elbow.L·R，T/A 姿态模型通用',
    poke: '✅ `poke(zone)`：点头/身 → 0.4s 快起慢回（head/neck 点头+侧摆、upperBody 前后倾），叠加在待机角度上，无骨跳过',
    vmd: '✅ 有 VMD 播放器时默认不叠加（整帧让位、morph 不覆盖），`stopVmd()` 后自动恢复；`blend` 权重预留',
  },
  physics: {
    rigidBodies: '✅ 解析 + **M4 求解**：球/盒/胶囊、模式 0/1/2、质量/衰减/弹性/摩擦/组掩码',
    joints: '✅ 解析 + **M4 求解**：PMX 2.0 6DOF 弹簧（type 0）限位/弹簧/关节阻尼',
    stepping: '✅ 固定 1/60s 子步 + 累加器 + 睡眠；`setPhysicsEnabled(false)` 完全跳过',
    boneBinding: '✅ 模式 1 = 刚体全变换；模式 2 = 刚体旋转 + 骨骼位置；type0→type2 链降级 type1',
    collisions: '✅ 动态 vs 运动学（头发/裙摆 vs 身体）；动态-动态默认关（见 docs/MMD_PHYSICS.md）',
    softBodies: '⏳ PMX 2.1 软体只读计数并跳过（M5）',
    ik: '✅ M5：CCD IK（≤8 骨 / ≤40 迭代 / 角度限制）+ 付与（移動/回転/ローカル/多重）；弹到 VMD 逐骨物理开关',
  },
  renderer: {
    webgl: '✅ 静态/蒙皮网格 / 贴图 / 每材质一块紧凑网格 / 深度缓冲（有则 GPU 前后关系，无则 CPU 画家排序兜底）/ M5 描边壳（需 depth）',
    canvas2d: '✅ 逐三角形卡通着色（无贴图；与 gltf 同口径，验证链路用）',
    skinning: '✅ M2：每帧零分配（复用缓冲），耗时进 stats.skinMs',
    animation: '⏳ M3（VMD）',
  },
  units: 'MMD 单位（1 unit ≈ 0.08 m，1 m ≈ 12.5 unit）/ 左手系 / Y-up / 正面朝 -Z',
});

// ─────────────────────────────── 小工具 ───────────────────────────────

function num(v, fallback = 0) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function clamp01(v) {
  return clamp(num(v, 0), 0, 1);
}

function intOption(v, fallback, lo, hi) {
  return Number.isInteger(v) && v >= lo && v <= hi ? v : fallback;
}

/** 读入各种「字节容器」→ Uint8Array（不拷贝已有视图；ArrayBuffer 才新建视图） */
function toBytes(input) {
  if (!input) return null;
  if (input instanceof Uint8Array) return input;
  if (typeof ArrayBuffer !== 'undefined' && input instanceof ArrayBuffer) return new Uint8Array(input);
  if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (Array.isArray(input)) return Uint8Array.from(input);
  return null;
}

const UTF16_DECODER = new TextDecoder('utf-16le', { fatal: false });
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });

/** PMX 文本：字节长度 + 指定编码；去掉 BOM 与尾部 NUL（有些导出器会补 0） */
function decodeText(raw, encoding) {
  if (!raw || raw.length === 0) return '';
  let text;
  if (encoding === 0) {
    const even = raw.length - (raw.length & 1);
    text = UTF16_DECODER.decode(raw.subarray(0, even));
  } else {
    text = UTF8_DECODER.decode(raw);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text.replace(/\u0000+$/, '');
}

/** PMX 里的「可读错误」：带节名/偏移，方便定位坏文件；测试只用 instanceof + message 片段 */
export class PmxError extends Error {
  constructor(message, offset = -1, section = '') {
    super(message);
    this.name = 'PmxError';
    this.offset = offset;
    this.section = section;
  }
}

/** 诊断收集器（与 gltf.js 的 Diag 同款：warn 只留一次同 key 消息） */
class PmxDiag {
  constructor() {
    this.warnings = [];
    this.counts = Object.create(null);
    this._seen = new Set();
  }

  warn(message) {
    if (this._seen.has(message)) return;
    this._seen.add(message);
    this.warnings.push(message);
  }

  count(key, n = 1) {
    this.counts[key] = (this.counts[key] || 0) + n;
  }
}

/**
 * PMX 二进制读取器：所有读取都走 `need()`，越界一律抛 PmxError（带节名/偏移）。
 * 注意：文件是**小端**；float 用 DataView 的 getFloat32，避免精度/符号问题。
 */
class PmxReader {
  constructor(bytes, label = 'pmx') {
    this.bytes = bytes;
    this.length = bytes.length;
    this.offset = 0;
    this.label = label;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining() {
    return this.length - this.offset;
  }

  need(n, what) {
    if (n < 0 || this.offset + n > this.length) {
      throw new PmxError(
        `[pmx] 文件在「${what}」处截断：需要 ${n} 字节，剩余 ${this.remaining} 字节（偏移 ${this.offset}）`,
        this.offset,
        what,
      );
    }
  }

  u8(what = 'u8') {
    this.need(1, what);
    return this.bytes[this.offset++];
  }

  i8(what = 'i8') {
    this.need(1, what);
    return this.view.getInt8(this.offset++);
  }

  u16(what = 'u16') {
    this.need(2, what);
    const v = this.view.getUint16(this.offset, true);
    this.offset += 2;
    return v;
  }

  i16(what = 'i16') {
    this.need(2, what);
    const v = this.view.getInt16(this.offset, true);
    this.offset += 2;
    return v;
  }

  u32(what = 'u32') {
    this.need(4, what);
    const v = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return v;
  }

  i32(what = 'i32') {
    this.need(4, what);
    const v = this.view.getInt32(this.offset, true);
    this.offset += 4;
    return v;
  }

  f32(what = 'f32') {
    this.need(4, what);
    const v = this.view.getFloat32(this.offset, true);
    this.offset += 4;
    return v;
  }

  raw(n, what = 'bytes') {
    this.need(n, what);
    const out = this.bytes.subarray(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }

  skip(n, what = 'skip') {
    this.need(n, what);
    this.offset += n;
  }

  skipAll() {
    this.offset = this.length;
  }

  /** 索引：顶点索引无符号；其余（材质/骨骼/morph/刚体/贴图）有符号（-1 = 无） */
  index(width, signed, what) {
    if (width === 1) return signed ? this.i8(what) : this.u8(what);
    if (width === 2) return signed ? this.i16(what) : this.u16(what);
    if (width === 4) return signed ? this.i32(what) : this.u32(what);
    throw new PmxError(`[pmx] 索引宽度 ${width} 非法（只允许 1/2/4 字节）`, this.offset, what);
  }

  /** PMX 文本（i32 字节长度 + 编码字节） */
  text(encoding, what) {
    const length = this.i32(`${what} 的字节长度`);
    if (length < 0) {
      throw new PmxError(`[pmx] 「${what}」的字节长度 ${length} 非法（不能为负）`, this.offset - 4, what);
    }
    if (length === 0) return '';
    const raw = this.raw(length, what);
    return decodeText(raw, encoding);
  }
}

// ─────────────────────────────── 解析 ───────────────────────────────

function readHeader(r, diag) {
  const magic = String.fromCharCode(r.u8('magic0'), r.u8('magic1'), r.u8('magic2'), r.u8('magic3'));
  if (magic !== PMX_MAGIC) {
    throw new PmxError(
      `[pmx] 不是 PMX 文件：magic = ${JSON.stringify(magic)}（期望 "PMX "，注意末尾空格）`,
      0,
      'magic',
    );
  }
  const version = r.f32('版本');
  if (!(version >= PMX_VERSION_MIN - 1e-4)) {
    throw new PmxError(`[pmx] 不支持的 PMX 版本 ${version}（只支持 2.0 / 2.1）`, 4, 'version');
  }
  if (version > PMX_VERSION_MAX + 1e-4) {
    diag.warn(`[pmx] 文件版本 ${version} 高于 2.1 → 按 2.1 规则尽力解析（未识别字段会告警）`);
  }
  const headerSize = r.u8('头长度');
  if (headerSize < 8) {
    throw new PmxError(`[pmx] 头长度 ${headerSize} 非法（至少 8 个 global flag）`, 8, 'header');
  }
  if (headerSize > 64) {
    throw new PmxError(`[pmx] 头长度 ${headerSize} 不合理（> 64）`, 8, 'header');
  }
  r.need(headerSize, 'global flags');
  const globals = new Uint8Array(headerSize);
  for (let i = 0; i < headerSize; i++) globals[i] = r.u8(`global flag #${i}`);
  if (headerSize > 8) diag.warn(`[pmx] 头里有 ${headerSize} 个 global flag（前 8 个按 2.0 解释，其余忽略）`);

  const encoding = globals[0];
  if (encoding !== 0 && encoding !== 1) {
    throw new PmxError(`[pmx] 文本编码标志 ${encoding} 非法（0=UTF-16LE，1=UTF-8）`, 9, 'encoding');
  }
  const additionalUvCount = globals[1];
  if (additionalUvCount > 4) {
    throw new PmxError(`[pmx] 附加 UV 数 ${additionalUvCount} 非法（0~4）`, 10, 'additionalUv');
  }
  const indexSizes = {
    vertex: globals[2],
    texture: globals[3],
    material: globals[4],
    bone: globals[5],
    morph: globals[6],
    rigidBody: globals[7],
  };
  for (const [key, width] of Object.entries(indexSizes)) {
    if (width !== 1 && width !== 2 && width !== 4) {
      throw new PmxError(`[pmx] ${key} 索引宽度 ${width} 非法（只允许 1/2/4 字节）`, 9, 'indexSizes');
    }
  }
  return {
    magic,
    version,
    headerSize,
    globals,
    encoding,
    encodingName: encoding === 0 ? 'utf-16le' : 'utf-8',
    additionalUvCount,
    indexSizes,
  };
}

/** 读 count 并做上限/剩余字节粗校验（防止坏文件声明 40 亿个顶点） */
function readCount(r, what, limit, minBytesPerItem = 1) {
  const count = r.u32(`${what} 数量`);
  if (count > limit) {
    throw new PmxError(`[pmx] ${what} 数量 ${count} 超过上限 ${limit}（文件可能已损坏）`, r.offset - 4, what);
  }
  if (count > 0 && count * minBytesPerItem > r.remaining + 4) {
    throw new PmxError(
      `[pmx] ${what} 数量 ${count} 与剩余字节不符（最少需要 ${count * minBytesPerItem} 字节，剩余 ${r.remaining}）`,
      r.offset - 4,
      what,
    );
  }
  return count;
}

function readVertices(r, header, diag, stats) {
  const count = readCount(r, '顶点', LIMIT.vertices, 30);
  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const uvs = new Float32Array(count * 2);
  const edgeScales = new Float32Array(count);
  const weightTypes = new Uint8Array(count);
  const boneIndices = new Int32Array(count * 4);
  const boneWeights = new Float32Array(count * 4);
  boneIndices.fill(-1);
  let sdefC = null;
  let sdefR0 = null;
  let sdefR1 = null;
  let sdefCount = 0;

  const vertexSize = header.indexSizes.vertex;
  const boneSize = header.indexSizes.bone;
  const addUv = header.additionalUvCount;

  for (let i = 0; i < count; i++) {
    const p = i * 3;
    positions[p] = r.f32(`顶点 ${i} 的 position.x`);
    positions[p + 1] = r.f32(`顶点 ${i} 的 position.y`);
    positions[p + 2] = r.f32(`顶点 ${i} 的 position.z`);
    normals[p] = r.f32(`顶点 ${i} 的 normal.x`);
    normals[p + 1] = r.f32(`顶点 ${i} 的 normal.y`);
    normals[p + 2] = r.f32(`顶点 ${i} 的 normal.z`);
    uvs[i * 2] = r.f32(`顶点 ${i} 的 uv.u`);
    uvs[i * 2 + 1] = r.f32(`顶点 ${i} 的 uv.v`);
    if (addUv > 0) {
      const bytes = addUv * 16;
      r.skip(bytes, `顶点 ${i} 的附加 UV（${addUv} 组 × 4 float）`);
      stats.additionalUvValuesSkipped += addUv * 4;
    }

    const type = r.u8(`顶点 ${i} 的权重类型`);
    if (type > 4) {
      throw new PmxError(
        `[pmx] 顶点 ${i} 的权重类型 ${type} 未知（只支持 0=BDEF1 / 1=BDEF2 / 2=BDEF4 / 3=SDEF / 4=QDEF）`,
        r.offset - 1,
        'weights',
      );
    }
    weightTypes[i] = type;
    stats.weightTypes[PMX_WEIGHT_TYPES[type]]++;
    const b = i * 4;
    if (type === 0) {
      boneIndices[b] = r.index(boneSize, true, `顶点 ${i} 的 BDEF1 骨骼索引`);
      boneWeights[b] = 1;
    } else if (type === 1) {
      boneIndices[b] = r.index(boneSize, true, `顶点 ${i} 的 BDEF2 骨骼 0`);
      boneIndices[b + 1] = r.index(boneSize, true, `顶点 ${i} 的 BDEF2 骨骼 1`);
      const w0 = r.f32(`顶点 ${i} 的 BDEF2 权重`);
      boneWeights[b] = w0;
      boneWeights[b + 1] = 1 - w0;
    } else if (type === 2 || type === 4) {
      for (let k = 0; k < 4; k++) {
        boneIndices[b + k] = r.index(boneSize, true, `顶点 ${i} 的 ${PMX_WEIGHT_TYPES[type]} 骨骼 ${k}`);
      }
      for (let k = 0; k < 4; k++) boneWeights[b + k] = r.f32(`顶点 ${i} 的 ${PMX_WEIGHT_TYPES[type]} 权重 ${k}`);
    } else {
      // SDEF：BDEF2 权重 + C/R0/R1 三个球（M1 只存，M2 蒙皮用）
      if (!sdefC) {
        sdefC = new Float32Array(count * 3);
        sdefR0 = new Float32Array(count * 3);
        sdefR1 = new Float32Array(count * 3);
      }
      boneIndices[b] = r.index(boneSize, true, `顶点 ${i} 的 SDEF 骨骼 0`);
      boneIndices[b + 1] = r.index(boneSize, true, `顶点 ${i} 的 SDEF 骨骼 1`);
      const w0 = r.f32(`顶点 ${i} 的 SDEF 权重`);
      boneWeights[b] = w0;
      boneWeights[b + 1] = 1 - w0;
      sdefC[p] = r.f32(`顶点 ${i} 的 SDEF C.x`);
      sdefC[p + 1] = r.f32(`顶点 ${i} 的 SDEF C.y`);
      sdefC[p + 2] = r.f32(`顶点 ${i} 的 SDEF C.z`);
      sdefR0[p] = r.f32(`顶点 ${i} 的 SDEF R0.x`);
      sdefR0[p + 1] = r.f32(`顶点 ${i} 的 SDEF R0.y`);
      sdefR0[p + 2] = r.f32(`顶点 ${i} 的 SDEF R0.z`);
      sdefR1[p] = r.f32(`顶点 ${i} 的 SDEF R1.x`);
      sdefR1[p + 1] = r.f32(`顶点 ${i} 的 SDEF R1.y`);
      sdefR1[p + 2] = r.f32(`顶点 ${i} 的 SDEF R1.z`);
      sdefCount++;
    }
    edgeScales[i] = r.f32(`顶点 ${i} 的 edge scale`);
  }

  if (sdefCount > 0) stats.sdefVertices = sdefCount;
  return {
    count,
    positions,
    normals,
    uvs,
    edgeScales,
    weightTypes,
    boneIndices,
    boneWeights,
    sdef: sdefCount > 0 ? { count: sdefCount, c: sdefC, r0: sdefR0, r1: sdefR1 } : null,
    vertexSize,
  };
}

function readFaces(r, header, vertexCount, diag, stats) {
  const count = readCount(r, '面索引', LIMIT.faceIndices, 1);
  if (count % 3 !== 0) {
    throw new PmxError(
      `[pmx] 面索引数量 ${count} 不是 3 的倍数（PMX 的 surface 必须是三角形列表）`,
      r.offset - 4,
      'faces',
    );
  }
  const faces = new Uint32Array(count);
  const width = header.indexSizes.vertex;
  let maxIndex = -1;
  for (let i = 0; i < count; i++) {
    const index = r.index(width, false, `面索引 #${i}`);
    if (index >= vertexCount) {
      throw new PmxError(
        `[pmx] 面索引 #${i} = ${index} 越界（顶点数 ${vertexCount}）`,
        r.offset - width,
        'faces',
      );
    }
    if (index > maxIndex) maxIndex = index;
    faces[i] = index;
  }
  stats.maxFaceIndex = maxIndex;
  return faces;
}

function readMaterials(r, header, faceCount, diag, stats) {
  const count = readCount(r, '材质', LIMIT.materials, 2);
  const materials = [];
  const texSize = header.indexSizes.texture;
  let assigned = 0;
  for (let i = 0; i < count; i++) {
    const name = r.text(header.encoding, `材质 ${i} 的名称`);
    const nameEn = r.text(header.encoding, `材质 ${i} 的通用名`);
    const diffuse = [r.f32(`材质 ${i} 的 diffuse.r`), r.f32(`材质 ${i} 的 diffuse.g`),
      r.f32(`材质 ${i} 的 diffuse.b`), r.f32(`材质 ${i} 的 diffuse.a`)];
    const specular = [r.f32(`材质 ${i} 的 specular.r`), r.f32(`材质 ${i} 的 specular.g`),
      r.f32(`材质 ${i} 的 specular.b`)];
    const specularPower = r.f32(`材质 ${i} 的 specular 强度`);
    const ambient = [r.f32(`材质 ${i} 的 ambient.r`), r.f32(`材质 ${i} 的 ambient.g`),
      r.f32(`材质 ${i} 的 ambient.b`)];
    const flags = r.u8(`材质 ${i} 的描画标志`);
    const edgeColor = [r.f32(`材质 ${i} 的描边色.r`), r.f32(`材质 ${i} 的描边色.g`),
      r.f32(`材质 ${i} 的描边色.b`), r.f32(`材质 ${i} 的描边色.a`)];
    const edgeSize = r.f32(`材质 ${i} 的描边大小`);
    const textureIndex = r.index(texSize, true, `材质 ${i} 的贴图索引`);
    const sphereTextureIndex = r.index(texSize, true, `材质 ${i} 的 sph 贴图索引`);
    const sphereMode = r.u8(`材质 ${i} 的 sph 模式`);
    const toonMode = r.u8(`材质 ${i} 的 toon 模式`);
    let toonIndex = -1;
    let toonInternal = -1;
    if (toonMode === 0) {
      toonIndex = r.index(texSize, true, `材质 ${i} 的 toon 贴图索引`);
    } else if (toonMode === 1) {
      toonInternal = r.u8(`材质 ${i} 的内嵌 toon 序号`);
    } else {
      diag.warn(`[pmx] 材质「${name}」的 toon 模式 ${toonMode} 未知（按无 toon 处理）`);
    }
    const memo = r.text(header.encoding, `材质 ${i} 的备注`);
    const surfaceCount = r.i32(`材质 ${i} 的面索引数`);
    if (surfaceCount < 0) {
      diag.warn(`[pmx] 材质「${name}」的面索引数 ${surfaceCount} 为负 → 按 0 处理`);
    }
    if (surfaceCount % 3 !== 0 && surfaceCount > 0) {
      diag.warn(`[pmx] 材质「${name}」的面索引数 ${surfaceCount} 不是 3 的倍数 → 末尾 ${surfaceCount % 3} 个索引丢弃`);
    }
    const rawCount = Math.max(0, surfaceCount);
    const indexCount = rawCount - (rawCount % 3);
    const indexStart = assigned;
    assigned += indexCount;
    materials.push({
      index: i,
      name,
      nameEn,
      diffuse,
      specular,
      specularPower,
      ambient,
      flags,
      doubleSided: (flags & MATERIAL_FLAG.doubleSided) !== 0,
      groundShadow: (flags & MATERIAL_FLAG.groundShadow) !== 0,
      selfShadowMap: (flags & MATERIAL_FLAG.selfShadowMap) !== 0,
      selfShadow: (flags & MATERIAL_FLAG.selfShadow) !== 0,
      edge: (flags & MATERIAL_FLAG.edge) !== 0,
      edgeColor,
      edgeSize,
      textureIndex,
      sphereTextureIndex,
      sphereMode,
      sphereModeName: SPHERE_MODE_NAMES[sphereMode] || `unknown(${sphereMode})`,
      toonMode,
      toonIndex,
      toonInternal,
      memo,
      surfaceCount,
      indexStart,
      indexCount,
      triangles: indexCount / 3,
      // 贴图路径在 parse 之后由 _attachPaths 填（避免这里依赖 textures 数组）
      texturePath: null,
      spherePath: null,
      toonPath: null,
    });
  }
  stats.materialsAssignedIndices = Math.min(assigned, faceCount);
  stats.materialsUnassignedIndices = Math.max(0, faceCount - assigned);
  if (assigned > faceCount) {
    diag.warn(`[pmx] 材质面索引总数 ${assigned} 超过面索引总数 ${faceCount} → 末尾材质被截断`);
  } else if (assigned < faceCount) {
    diag.warn(`[pmx] 有 ${faceCount - assigned} 个面索引没有材质引用（M1 不绘制；通常是坏文件）`);
  }
  return materials;
}

function readBones(r, header, diag, stats) {
  const count = readCount(r, '骨骼', LIMIT.bones, 2);
  const boneSize = header.indexSizes.bone;
  const bones = [];
  for (let i = 0; i < count; i++) {
    const name = r.text(header.encoding, `骨骼 ${i} 的名称`);
    const nameEn = r.text(header.encoding, `骨骼 ${i} 的通用名`);
    const position = [r.f32(`骨骼 ${i} 的 position.x`), r.f32(`骨骼 ${i} 的 position.y`),
      r.f32(`骨骼 ${i} 的 position.z`)];
    let parentIndex = r.index(boneSize, true, `骨骼 ${i} 的父骨骼索引`);
    if (parentIndex >= count || parentIndex < -1) {
      diag.warn(`[pmx] 骨骼「${name}」的父骨骼索引 ${parentIndex} 越界（骨骼数 ${count}）→ 按无父处理`);
      parentIndex = -1;
    }
    const layer = r.i32(`骨骼 ${i} 的变形层`);
    const flags = r.u16(`骨骼 ${i} 的标志`);
    let tailBoneIndex = -1;
    let tailOffset = null;
    if (flags & BONE_FLAG.tailIsBone) {
      tailBoneIndex = r.index(boneSize, true, `骨骼 ${i} 的尾端骨骼索引`);
    } else {
      tailOffset = [r.f32(`骨骼 ${i} 的尾端偏移.x`), r.f32(`骨骼 ${i} 的尾端偏移.y`),
        r.f32(`骨骼 ${i} 的尾端偏移.z`)];
    }
    let inherit = null;
    if (flags & (BONE_FLAG.inheritLocal | BONE_FLAG.inheritRotation | BONE_FLAG.inheritTranslation)) {
      let inheritParent = r.index(boneSize, true, `骨骼 ${i} 的付与父索引`);
      if (inheritParent >= count || inheritParent < -1) {
        diag.warn(`[pmx] 骨骼「${name}」的付与父索引 ${inheritParent} 越界 → 按无父处理`);
        inheritParent = -1;
      }
      inherit = {
        parentIndex: inheritParent,
        weight: r.f32(`骨骼 ${i} 的付与权重`),
        local: (flags & BONE_FLAG.inheritLocal) !== 0,
        rotation: (flags & BONE_FLAG.inheritRotation) !== 0,
        translation: (flags & BONE_FLAG.inheritTranslation) !== 0,
      };
    }
    let fixedAxis = null;
    if (flags & BONE_FLAG.fixedAxis) {
      fixedAxis = [r.f32(`骨骼 ${i} 的轴固定.x`), r.f32(`骨骼 ${i} 的轴固定.y`),
        r.f32(`骨骼 ${i} 的轴固定.z`)];
    }
    let localAxis = null;
    if (flags & BONE_FLAG.localAxis) {
      localAxis = {
        x: [r.f32(`骨骼 ${i} 的局部 X 轴.x`), r.f32(`骨骼 ${i} 的局部 X 轴.y`),
          r.f32(`骨骼 ${i} 的局部 X 轴.z`)],
        z: [r.f32(`骨骼 ${i} 的局部 Z 轴.x`), r.f32(`骨骼 ${i} 的局部 Z 轴.y`),
          r.f32(`骨骼 ${i} 的局部 Z 轴.z`)],
      };
    }
    let externalParent = null;
    if (flags & BONE_FLAG.externalParent) {
      externalParent = r.i32(`骨骼 ${i} 的外部亲 key`);
    }
    let ik = null;
    if (flags & BONE_FLAG.ik) {
      const targetIndex = r.index(boneSize, true, `骨骼 ${i} 的 IK 目标索引`);
      const loopCount = r.i32(`骨骼 ${i} 的 IK 循环次数`);
      const limitRadian = r.f32(`骨骼 ${i} 的 IK 单位角度`);
      const linkCount = readCount(r, `骨骼 ${i} 的 IK 链接`, LIMIT.bones, 1);
      const links = [];
      for (let k = 0; k < linkCount; k++) {
        const linkBone = r.index(boneSize, true, `骨骼 ${i} 的 IK 链接 ${k} 骨骼索引`);
        const hasLimit = r.u8(`骨骼 ${i} 的 IK 链接 ${k} 是否有角度限制`);
        let limit = null;
        if (hasLimit) {
          limit = {
            min: [r.f32(`IK 链接 ${k} 的下限.x`), r.f32(`IK 链接 ${k} 的下限.y`), r.f32(`IK 链接 ${k} 的下限.z`)],
            max: [r.f32(`IK 链接 ${k} 的上限.x`), r.f32(`IK 链接 ${k} 的上限.y`), r.f32(`IK 链接 ${k} 的上限.z`)],
          };
        }
        links.push({ boneIndex: linkBone, hasLimit: hasLimit !== 0, limit });
      }
      ik = { targetIndex, loopCount, limitRadian, links };
    }
    bones.push({
      index: i,
      name,
      nameEn,
      position,
      parentIndex,
      layer,
      flags,
      tailBoneIndex,
      tailOffset,
      inherit,
      fixedAxis,
      localAxis,
      externalParent,
      ik,
      depth: 0,
      // 派生的可读布尔位
      isIK: (flags & BONE_FLAG.ik) !== 0,
      visible: (flags & BONE_FLAG.visible) !== 0,
    });
  }

  // 层级深度（坏文件的自环/环引用必须能收敛）
  const depth = new Int32Array(count).fill(-1);
  let cycleBones = 0;
  for (let i = 0; i < count; i++) {
    if (depth[i] >= 0) continue;
    const path = [];
    const seen = new Set();
    let cur = i;
    let cycle = false;
    while (cur >= 0 && depth[cur] < 0) {
      if (seen.has(cur)) {
        cycle = true;
        break;
      }
      seen.add(cur);
      path.push(cur);
      cur = bones[cur].parentIndex;
    }
    let base = cur >= 0 && depth[cur] >= 0 ? depth[cur] + 1 : 0;
    if (cycle) {
      cycleBones += path.length;
      diag.warn(`[pmx] 骨骼层级存在环（涉及 ${path.length} 根骨骼，含「${bones[path[0]].name}」）→ 深度按 0 起算`);
      base = 0;
    }
    for (let k = path.length - 1; k >= 0; k--) {
      depth[path[k]] = base++;
    }
  }
  let maxDepth = 0;
  let roots = 0;
  for (let i = 0; i < count; i++) {
    bones[i].depth = depth[i];
    if (depth[i] > maxDepth) maxDepth = depth[i];
    if (bones[i].parentIndex < 0) roots++;
  }
  stats.boneRoots = roots;
  stats.boneMaxDepth = maxDepth;
  stats.boneCycles = cycleBones;
  stats.ikChains = bones.filter((b) => b.isIK).length;
  return bones;
}

/** morph 每条 offset 的字节数（用于上限校验与位置校验；M2 起按类型真正解析） */
function morphOffsetStride(type, header) {
  const v = header.indexSizes.vertex;
  const m = header.indexSizes.morph;
  const mat = header.indexSizes.material;
  const rb = header.indexSizes.rigidBody;
  switch (type) {
    case 0: return m + 4; // group：morph 索引 + 权重
    case 1: return v + 12; // vertex：顶点索引 + 位移 xyz
    case 2: return header.indexSizes.bone + 12 + 16; // bone：骨骼索引 + 位移 xyz + 旋转 xyzw
    case 3: case 4: case 5: case 6: case 7: return v + 16; // uv / uv1..uv4：顶点索引 + 4 float
    case 8: return mat + 1 + 28 * 4; // material：材质索引 + 运算模式 + 28 float
    case 9: return m + 4; // flip：morph 索引 + 权重
    case 10: return rb + 1 + 6 * 4; // impulse：刚体索引 + 本地标志 + 速度 xyz + 力矩 xyz
    default: return -1;
  }
}

/**
 * 按类型解析 morph 的 offset 列表（M2）。
 *
 * 每种类型都解析成**结构化数组**（不是对象数组）：53,505 顶点量级的模型有上百个 morph，
 * 「每条 offset 一个对象」会直接制造几万个短命对象。写进 typed array 后，
 * `applyMorph` 的内层循环是纯数值运算、零分配。
 */
function readMorphOffsets(r, header, type, count, name) {
  const vertexWidth = header.indexSizes.vertex;
  const morphWidth = header.indexSizes.morph;
  const materialWidth = header.indexSizes.material;
  const boneWidth = header.indexSizes.bone;
  const rigidWidth = header.indexSizes.rigidBody;
  const indices = new Int32Array(count);
  switch (type) {
    case 0:
    case 9: {
      // group / flip：morph 索引 + 权重（flip 的 2x2/4x4 语义 M2 不实现，数据保留）
      const weights = new Float32Array(count);
      for (let i = 0; i < count; i++) {
        indices[i] = r.index(morphWidth, true, `morph「${name}」的 offset #${i} morph 索引`);
        weights[i] = r.f32(`morph「${name}」的 offset #${i} 权重`);
      }
      return { kind: PMX_MORPH_TYPES[type], indices, weights };
    }
    case 1: {
      const offsets = new Float32Array(count * 3);
      for (let i = 0; i < count; i++) {
        indices[i] = r.index(vertexWidth, false, `morph「${name}」的 offset #${i} 顶点索引`);
        offsets[i * 3] = r.f32(`morph「${name}」的 offset #${i} 位移.x`);
        offsets[i * 3 + 1] = r.f32(`morph「${name}」的 offset #${i} 位移.y`);
        offsets[i * 3 + 2] = r.f32(`morph「${name}」的 offset #${i} 位移.z`);
      }
      return { kind: 'vertex', indices, offsets };
    }
    case 2: {
      const translations = new Float32Array(count * 3);
      const rotations = new Float32Array(count * 4);
      for (let i = 0; i < count; i++) {
        indices[i] = r.index(boneWidth, true, `morph「${name}」的 offset #${i} 骨骼索引`);
        translations[i * 3] = r.f32(`morph「${name}」的 offset #${i} 位移.x`);
        translations[i * 3 + 1] = r.f32(`morph「${name}」的 offset #${i} 位移.y`);
        translations[i * 3 + 2] = r.f32(`morph「${name}」的 offset #${i} 位移.z`);
        rotations[i * 4] = r.f32(`morph「${name}」的 offset #${i} 旋转.x`);
        rotations[i * 4 + 1] = r.f32(`morph「${name}」的 offset #${i} 旋转.y`);
        rotations[i * 4 + 2] = r.f32(`morph「${name}」的 offset #${i} 旋转.z`);
        rotations[i * 4 + 3] = r.f32(`morph「${name}」的 offset #${i} 旋转.w`);
      }
      return { kind: 'bone', indices, translations, rotations };
    }
    case 3:
    case 4:
    case 5:
    case 6:
    case 7: {
      // uv / uv1..uv4：PMX 2.0 规范里是 4 个 float（u, v, 以及附加 UV 的 2 个分量）
      const offsets = new Float32Array(count * 4);
      for (let i = 0; i < count; i++) {
        indices[i] = r.index(vertexWidth, false, `morph「${name}」的 offset #${i} 顶点索引`);
        for (let k = 0; k < 4; k++) offsets[i * 4 + k] = r.f32(`morph「${name}」的 offset #${i} uv[${k}]`);
      }
      return { kind: PMX_MORPH_TYPES[type], indices, offsets };
    }
    case 8: {
      const calcModes = new Uint8Array(count);
      const offsets = new Float32Array(count * 28);
      for (let i = 0; i < count; i++) {
        indices[i] = r.index(materialWidth, true, `morph「${name}」的 offset #${i} 材质索引`);
        calcModes[i] = r.u8(`morph「${name}」的 offset #${i} 运算模式`);
        for (let k = 0; k < 28; k++) offsets[i * 28 + k] = r.f32(`morph「${name}」的 offset #${i} 值[${k}]`);
      }
      return { kind: 'material', indices, calcModes, offsets };
    }
    case 10: {
      const localFlags = new Uint8Array(count);
      const velocities = new Float32Array(count * 3);
      const torques = new Float32Array(count * 3);
      for (let i = 0; i < count; i++) {
        indices[i] = r.index(rigidWidth, true, `morph「${name}」的 offset #${i} 刚体索引`);
        localFlags[i] = r.u8(`morph「${name}」的 offset #${i} 本地标志`);
        for (let k = 0; k < 3; k++) {
          velocities[i * 3 + k] = r.f32(`morph「${name}」的 offset #${i} 速度[${k}]`);
          torques[i * 3 + k] = r.f32(`morph「${name}」的 offset #${i} 力矩[${k}]`);
        }
      }
      return { kind: 'impulse', indices, localFlags, velocities, torques };
    }
    default:
      return null;
  }
}

function readMorphs(r, header, diag, stats) {
  const count = readCount(r, 'morph', LIMIT.morphs, 2);
  const morphs = [];
  for (let i = 0; i < count; i++) {
    const name = r.text(header.encoding, `morph ${i} 的名称`);
    const nameEn = r.text(header.encoding, `morph ${i} 的通用名`);
    const panel = r.u8(`morph ${i} 的面板`);
    const type = r.u8(`morph ${i} 的类型`);
    const offsetCount = readCount(r, `morph ${i} 的 offset`, LIMIT.morphOffsets, 1);
    const typeName = PMX_MORPH_TYPES[type];
    if (typeName === undefined) {
      throw new PmxError(
        `[pmx] morph「${name}」的类型 ${type} 未知（只支持 0~10）`,
        r.offset - 1,
        'morphs',
      );
    }
    const stride = morphOffsetStride(type, header);
    if (stride < 0) {
      throw new PmxError(`[pmx] morph「${name}」的类型 ${typeName} 无法计算记录长度`, r.offset, 'morphs');
    }
    const bytes = offsetCount * stride;
    if (!Number.isSafeInteger(bytes)) {
      throw new PmxError(`[pmx] morph「${name}」的 offset 字节数溢出（${offsetCount} × ${stride}）`, r.offset, 'morphs');
    }
    // 先按「有没有足够字节」粗校验，再逐字段解析（截断时给的是具体字段名，不是一句「不够长」）
    r.need(bytes, `morph「${name}」的 ${offsetCount} 条 ${typeName} offset`);
    const data = readMorphOffsets(r, header, type, offsetCount, name);
    stats.morphTypes[typeName] = (stats.morphTypes[typeName] || 0) + 1;
    stats.morphOffsets += offsetCount;
    morphs.push({
      index: i,
      name,
      nameEn,
      panel,
      panelName: PMX_MORPH_PANELS[panel] || 'other',
      type,
      typeName,
      offsetCount,
      data,
    });
  }
  return morphs;
}

function readDisplayFrames(r, header, diag, stats) {
  const count = readCount(r, '显示枠', LIMIT.frames, 2);
  const frames = [];
  const boneSize = header.indexSizes.bone;
  const morphSize = header.indexSizes.morph;
  for (let i = 0; i < count; i++) {
    const name = r.text(header.encoding, `显示枠 ${i} 的名称`);
    const nameEn = r.text(header.encoding, `显示枠 ${i} 的通用名`);
    const special = r.u8(`显示枠 ${i} 的特殊标志`);
    const elementCount = readCount(r, `显示枠 ${i} 的元素`, LIMIT.frames, 2);
    let bones = 0;
    let morphs = 0;
    for (let k = 0; k < elementCount; k++) {
      const type = r.u8(`显示枠 ${i} 元素 ${k} 的类型`);
      if (type === 0) {
        r.index(boneSize, true, `显示枠 ${i} 元素 ${k} 的骨骼索引`);
        bones++;
      } else if (type === 1) {
        r.index(morphSize, true, `显示枠 ${i} 元素 ${k} 的 morph 索引`);
        morphs++;
      } else {
        throw new PmxError(`[pmx] 显示枠「${name}」的元素类型 ${type} 未知（只支持 0=骨骼 / 1=morph）`,
          r.offset - 1, 'displayFrames');
      }
    }
    frames.push({ index: i, name, nameEn, special, elementCount, bones, morphs });
  }
  stats.displayFrames = frames.length;
  return frames;
}

function readRigidBodies(r, header, boneCount, diag, stats) {
  const count = readCount(r, '刚体', LIMIT.rigidBodies, 2);
  const boneSize = header.indexSizes.bone;
  const rigidBodies = [];
  for (let i = 0; i < count; i++) {
    const name = r.text(header.encoding, `刚体 ${i} 的名称`);
    const nameEn = r.text(header.encoding, `刚体 ${i} 的通用名`);
    const boneIndex = r.index(boneSize, true, `刚体 ${i} 的关联骨骼`);
    if (boneIndex >= boneCount || boneIndex < -1) {
      diag.warn(`[pmx] 刚体「${name}」的关联骨骼索引 ${boneIndex} 越界（骨骼数 ${boneCount}）`);
    }
    const group = r.u8(`刚体 ${i} 的组`);
    const collisionMask = r.u16(`刚体 ${i} 的非碰撞组掩码`);
    const shape = r.u8(`刚体 ${i} 的形状`);
    const size = [r.f32(`刚体 ${i} 的尺寸.x`), r.f32(`刚体 ${i} 的尺寸.y`), r.f32(`刚体 ${i} 的尺寸.z`)];
    const position = [r.f32(`刚体 ${i} 的位置.x`), r.f32(`刚体 ${i} 的位置.y`),
      r.f32(`刚体 ${i} 的位置.z`)];
    const rotation = [r.f32(`刚体 ${i} 的旋转.x`), r.f32(`刚体 ${i} 的旋转.y`),
      r.f32(`刚体 ${i} 的旋转.z`)];
    const mass = r.f32(`刚体 ${i} 的质量`);
    const linearDamping = r.f32(`刚体 ${i} 的移动衰减`);
    const angularDamping = r.f32(`刚体 ${i} 的旋转衰减`);
    const restitution = r.f32(`刚体 ${i} 的弹性`);
    const friction = r.f32(`刚体 ${i} 的摩擦`);
    const physicsMode = r.u8(`刚体 ${i} 的物理模式`);
    rigidBodies.push({
      index: i, name, nameEn, boneIndex, group, collisionMask, shape,
      size, position, rotation, mass, linearDamping, angularDamping, restitution, friction, physicsMode,
    });
  }
  stats.rigidBodies = rigidBodies.length;
  return rigidBodies;
}

/** 关节：M1 只解析 2.0 的 6DOF 弹簧型（type=0）；未知类型保留计数并停止解析尾部 */
function readJoints(r, header, diag, stats) {
  const count = readCount(r, '关节', LIMIT.joints, 2);
  const rbSize = header.indexSizes.rigidBody;
  const joints = [];
  for (let i = 0; i < count; i++) {
    const name = r.text(header.encoding, `关节 ${i} 的名称`);
    const nameEn = r.text(header.encoding, `关节 ${i} 的通用名`);
    const type = r.u8(`关节 ${i} 的类型`);
    const rigidA = r.index(rbSize, true, `关节 ${i} 的刚体 A`);
    const rigidB = r.index(rbSize, true, `关节 ${i} 的刚体 B`);
    const position = [r.f32(`关节 ${i} 的位置.x`), r.f32(`关节 ${i} 的位置.y`),
      r.f32(`关节 ${i} 的位置.z`)];
    const rotation = [r.f32(`关节 ${i} 的旋转.x`), r.f32(`关节 ${i} 的旋转.y`),
      r.f32(`关节 ${i} 的旋转.z`)];
    const read3 = (label) => [r.f32(`${label}.x`), r.f32(`${label}.y`), r.f32(`${label}.z`)];
    const movementMin = read3(`关节 ${i} 的移动下限`);
    const movementMax = read3(`关节 ${i} 的移动上限`);
    const rotationMin = read3(`关节 ${i} 的旋转下限`);
    const rotationMax = read3(`关节 ${i} 的旋转上限`);
    const springMovement = read3(`关节 ${i} 的移动弹簧`);
    const springRotation = read3(`关节 ${i} 的旋转弹簧`);
    joints.push({
      index: i, name, nameEn, type, rigidA, rigidB,
      position, rotation, movementMin, movementMax, rotationMin, rotationMax,
      springMovement, springRotation,
    });
    if (type !== 0) {
      // PMX 2.1 的关节类型 1+ 布局未在 2.0 规范里定义：M1 不猜，停止解析并保留已读部分
      diag.warn(`[pmx] 关节「${name}」的类型 ${type} 未支持（PMX 2.1）→ 停止解析后续尾部数据`);
      stats.jointTypeUnsupported = type;
      r.skipAll();
      break;
    }
  }
  stats.joints = joints.length;
  return joints;
}

/**
 * 解析 PMX 字节。
 *
 * @param {ArrayBuffer|Uint8Array|number[]} source PMX 文件字节
 * @param {{diag?:PmxDiag,label?:string}} [options]
 * @returns {object} 文档模型（见下方返回对象；纯数据，不依赖 DOM/node）
 */
export function parsePmx(source, options = {}) {
  const bytes = toBytes(source);
  if (!bytes || bytes.length < 17) {
    throw new PmxError('[pmx] 文件太小（< 17 字节），不是完整的 PMX 头', 0, 'header');
  }
  const diag = options.diag instanceof PmxDiag ? options.diag : new PmxDiag();
  const r = new PmxReader(bytes, options.label || 'pmx');
  const header = readHeader(r, diag);
  const stats = {
    bytes: bytes.length,
    version: header.version,
    encoding: header.encodingName,
    additionalUvCount: header.additionalUvCount,
    indexSizes: { ...header.indexSizes },
    vertexCount: 0,
    faceIndices: 0,
    triangleCount: 0,
    textureCount: 0,
    materialCount: 0,
    boneCount: 0,
    morphCount: 0,
    displayFrames: 0,
    rigidBodies: 0,
    joints: 0,
    softBodyCount: 0,
    softBodiesSkipped: false,
    weightTypes: { BDEF1: 0, BDEF2: 0, BDEF4: 0, SDEF: 0, QDEF: 0 },
    sdefVertices: 0,
    morphTypes: Object.create(null),
    morphOffsets: 0,
    additionalUvValuesSkipped: 0,
    maxFaceIndex: -1,
    materialsAssignedIndices: 0,
    materialsUnassignedIndices: 0,
    boneRoots: 0,
    boneMaxDepth: 0,
    boneCycles: 0,
    ikChains: 0,
    jointTypeUnsupported: -1,
    bytesConsumed: 0,
  };

  const name = r.text(header.encoding, '模型名');
  const nameEn = r.text(header.encoding, '模型通用名');
  const comment = r.text(header.encoding, '模型注释');
  const commentEn = r.text(header.encoding, '模型通用注释');

  const vertexBlock = readVertices(r, header, diag, stats);
  stats.vertexCount = vertexBlock.count;
  const faces = readFaces(r, header, vertexBlock.count, diag, stats);
  stats.faceIndices = faces.length;
  stats.triangleCount = faces.length / 3;

  const textureCount = readCount(r, '贴图', LIMIT.textures, 2);
  const textures = [];
  for (let i = 0; i < textureCount; i++) {
    textures.push(r.text(header.encoding, `贴图 ${i} 的路径`));
  }
  stats.textureCount = textures.length;

  const materials = readMaterials(r, header, faces.length, diag, stats);
  stats.materialCount = materials.length;
  // 路径关联（只做字符串解析，不碰文件系统）
  for (const m of materials) {
    if (m.textureIndex >= 0 && m.textureIndex < textures.length) m.texturePath = textures[m.textureIndex];
    if (m.sphereTextureIndex >= 0 && m.sphereTextureIndex < textures.length) {
      m.spherePath = textures[m.sphereTextureIndex];
    }
    if (m.toonMode === 0 && m.toonIndex >= 0 && m.toonIndex < textures.length) {
      m.toonPath = textures[m.toonIndex];
    }
  }

  const bones = readBones(r, header, diag, stats);
  stats.boneCount = bones.length;
  const morphs = readMorphs(r, header, diag, stats);
  stats.morphCount = morphs.length;
  const displayFrames = readDisplayFrames(r, header, diag, stats);
  const rigidBodies = readRigidBodies(r, header, bones.length, diag, stats);
  const joints = readJoints(r, header, diag, stats);

  // PMX 2.1：关节之后是软体。M1 只需要知道有多少个、并跳过（M5 再实现）。
  if (header.version >= 2.05 - 1e-4 && r.remaining >= 4) {
    const softCount = r.u32('软体数量');
    stats.softBodyCount = softCount;
    stats.softBodiesSkipped = softCount > 0;
    if (softCount > 0) {
      diag.warn(`[pmx] PMX 2.1 软体 ${softCount} 个：M1 只计数不解析（M5 路线见 docs/PMX_RUNTIME.md）`);
    }
    r.skipAll();
  }

  if (r.remaining > 0) {
    diag.warn(`[pmx] 文件尾部还有 ${r.remaining} 字节未解析（已忽略）`);
    stats.trailingBytes = r.remaining;
    r.skipAll();
  }
  stats.bytesConsumed = r.offset;

  // 引用范围检查（M1 不应用，但坏数据必须能被测试抓到）
  let weightRefs = 0;
  for (let i = 0; i < vertexBlock.count; i++) {
    const b = i * 4;
    for (let k = 0; k < 4; k++) {
      const bone = vertexBlock.boneIndices[b + k];
      if (bone >= 0 && bone >= bones.length) weightRefs++;
    }
  }
  if (weightRefs > 0) {
    diag.warn(`[pmx] 有 ${weightRefs} 个权重引用了不存在的骨骼（骨骼数 ${bones.length}）→ M2 蒙皮时按 0 权重处理`);
  }
  stats.weightBoneRefsOutOfRange = weightRefs;

  const doc = {
    format: 'pmx',
    magic: header.magic,
    version: header.version,
    versionLabel: header.version >= 2.05 ? '2.1' : '2.0',
    header,
    name,
    nameEn,
    comment,
    commentEn,
    vertexCount: vertexBlock.count,
    positions: vertexBlock.positions,
    normals: vertexBlock.normals,
    uvs: vertexBlock.uvs,
    edgeScales: vertexBlock.edgeScales,
    weightTypes: vertexBlock.weightTypes,
    boneIndices: vertexBlock.boneIndices,
    boneWeights: vertexBlock.boneWeights,
    sdef: vertexBlock.sdef,
    faces,
    textures,
    materials,
    bones,
    morphs,
    displayFrames,
    rigidBodies,
    joints,
    stats,
    warnings: diag.warnings.slice(),
    diag,
    // 注意：vertexBlock.vertexSize 只是头里的宽度，不参与渲染
    vertexIndexWidth: vertexBlock.vertexSize,
  };
  return doc;
}

// ─────────────────────────────── 贴图路径 ───────────────────────────────

/**
 * 把 PMX 里的贴图路径解析成「相对 PMX 目录」的可读路径。
 *
 * - 统一 `/`（PMX 里常见反斜杠；跨平台比较/URL 都更省事）；
 * - 去掉 `./`；空串 → null；
 * - 绝对路径（`C:\...`、`/...`、`file://...`）原样保留（由宿主决定怎么找图）。
 *
 * @param {string|null|undefined} baseDir PMX 所在目录（可空）
 * @param {string|null|undefined} raw 材质里写的路径
 * @returns {{path:string, normalized:string, resolved:string, absolute:boolean}|null}
 */
export function resolveTexturePath(baseDir, raw) {
  if (typeof raw !== 'string') return null;
  const path = raw.replace(/\u0000/g, '').trim().replace(/\\/g, '/');
  if (!path) return null;
  const normalized = path.replace(/^\.\//, '');
  const absolute = /^[a-zA-Z]:\//.test(normalized)
    || normalized.startsWith('/')
    || /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(normalized);
  let base = '';
  if (typeof baseDir === 'string' && baseDir) {
    base = baseDir.replace(/\\/g, '/').replace(/\/+$/, '');
  }
  const resolved = absolute || !base ? normalized : `${base}/${normalized}`;
  return { path, normalized, resolved, absolute };
}

/** 贴图扩展名 → 归类（M1 不做解码，只用于报告/统计；解码由宿主 Image/原生完成） */
export function textureFormatOf(path) {
  const m = /\.([a-zA-Z0-9]+)$/.exec(String(path || '').replace(/\?.*$/, ''));
  const ext = m ? m[1].toLowerCase() : '';
  if (ext === 'png') return 'png';
  if (ext === 'jpg' || ext === 'jpeg') return 'jpg';
  if (ext === 'bmp') return 'bmp';
  if (ext === 'tga') return 'tga';
  if (ext === 'dds') return 'dds';
  if (ext === 'spa' || ext === 'sph') return 'spa';
  return ext || 'unknown';
}

/**
 * 宿主返回的贴图是否「已经可用」：
 *  - HTMLImageElement / ImageBitmap：naturalWidth/naturalHeight 或 width/height > 0；
 *  - 裸 RGBA：{ width, height, data: Uint8Array }。
 * 返回 `{}` / `{width:0,height:0}`（图还没解码）按缺失处理，避免每帧都去注册一次空图。
 */
function textureImageReady(image) {
  if (!image || typeof image !== 'object') return false;
  const width = Number(image.naturalWidth || image.width || 0);
  const height = Number(image.naturalHeight || image.height || 0);
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
}

/** 卡通明暗：默认 3 段带（half-Lambert），也可切回连续 Lambert */
function toonShade(ndotl, mode, bands) {
  const absN = Math.abs(num(ndotl, 0));
  if (mode === 'lambert') return 0.5 + 0.5 * absN;
  const nd = clamp01(0.5 + 0.5 * absN);
  if (bands >= 3) {
    if (nd < 0.34) return 0.55;
    if (nd < 0.67) return 0.78;
    return 1.0;
  }
  return nd < 0.5 ? 0.62 : 1.0;
}

// ─────────────────────────────── 骨骼数学（M2） ───────────────────────────────

/**
 * 四元数 + 3×3 旋转的最小实现。
 *
 * 为什么不复用 `gltf.js` 的 `mat4/quat`：PMX 的骨骼**没有缩放**，而且蒙皮矩阵是
 * 「世界旋转 × 逆绑定平移」的仿射特例，用 3×3 + 3 平移比 4×4 少一半乘加（53.5k 顶点 ×
 * 每帧都要算）。两个后端各自自包含，避免适配器之间互相 import。
 *
 * 约定：
 *  - 四元数顺序 `[x, y, z, w]`（与 gltf.js / PMX 的 VMD 一致）；
 *  - 3×3 矩阵**行主序**：`m[0..2]` 是矩阵第一行，所以 `y = m·x` 是
 *    `y[i] = m[i*3+0]·x[0] + m[i*3+1]·x[1] + m[i*3+2]·x[2]`（列主序的转置，别混）。
 */

const QUAT_IDENTITY = Object.freeze([0, 0, 0, 1]);

/**
 * 材质的**有效 alpha**：`diffuse.a × textureTint.a`（各自 clamp 到 0~1）。
 *
 * 为什么不是只看 `diffuse.a`：PMX 材质 morph 的 texture 系数（字段 16~19）也会乘在贴图上，
 * `spa off` / `light all` 这类 morph 就是靠它做整体淡出；只看 diffuse.a 会漏掉「morph 把
 * 材质变成全透明」的情况（Haku 的 `dissapear` morph 就是一个例子）。
 */
function effectiveMaterialAlpha(material) {
  if (!material) return 0;
  const a = material.diffuse ? clamp01(num(material.diffuse[3], 0)) : 0;
  const tint = material.textureTint ? clamp01(num(material.textureTint[3], 1)) : 1;
  return clamp01(a * tint);
}

function quatNormalize(q) {
  const len = Math.sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]);
  if (!(len > 1e-12) || !Number.isFinite(len)) return [0, 0, 0, 1];
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
}

/** a ⊗ b（先 a 后 b） */
function quatMultiply(a, b) {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

/** 四元数乘法（标量参数版，写进 out[0..3]）：热路径用，**不分配对象** */
function quatMulInto(ax, ay, az, aw, bx, by, bz, bw, out) {
  out[0] = aw * bx + ax * bw + ay * bz - az * by;
  out[1] = aw * by - ax * bz + ay * bw + az * bx;
  out[2] = aw * bz + ax * by - ay * bx + az * bw;
  out[3] = aw * bw - ax * bx - ay * by - az * bz;
  return out;
}

/** 名字归一化：忽略大小写/空白/下划线/连字符（MMD 里「左腕」「L_Arm」「l-arm」应视作同一个） */
function normName(value) {
  return typeof value === 'string' ? value.toLowerCase().replace(/[\s_\-.]+/g, '') : '';
}

function quatFromAxisAngle(axis, radians) {
  const len = Math.hypot(axis[0], axis[1], axis[2]);
  if (!(len > 1e-12)) return [0, 0, 0, 1];
  const half = radians / 2;
  const s = Math.sin(half) / len;
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(half)];
}

/** 欧拉角（度）→ 四元数；顺序 R = Rz·Ry·Rx（先绕 X） */
function quatFromEulerDegrees(x, y, z) {
  const rx = (num(x, 0) * Math.PI) / 360;
  const ry = (num(y, 0) * Math.PI) / 360;
  const rz = (num(z, 0) * Math.PI) / 360;
  const cx = Math.cos(rx);
  const sx = Math.sin(rx);
  const cy = Math.cos(ry);
  const sy = Math.sin(ry);
  const cz = Math.cos(rz);
  const sz = Math.sin(rz);
  return quatNormalize([
    sx * cy * cz - cx * sy * sz,
    cx * sy * cz + sx * cy * sz,
    cx * cy * sz - sx * sy * cz,
    cx * cy * cz + sx * sy * sz,
  ]);
}

/** 归一化并写进 out[0..3]（零分配版 quatNormalize） */
function quatNormalizeInto(x, y, z, w, out) {
  const len = Math.sqrt(x * x + y * y + z * z + w * w);
  if (!(len > 1e-12) || !Number.isFinite(len)) {
    out[0] = 0; out[1] = 0; out[2] = 0; out[3] = 1;
    return out;
  }
  out[0] = x / len; out[1] = y / len; out[2] = z / len; out[3] = w / len;
  return out;
}

/** 欧拉角（度，R = Rz·Ry·Rx）→ 四元数写进 out[0..3]（零分配版 quatFromEulerDegrees） */
function quatFromEulerDegreesInto(x, y, z, out) {
  const rx = (num(x, 0) * Math.PI) / 360;
  const ry = (num(y, 0) * Math.PI) / 360;
  const rz = (num(z, 0) * Math.PI) / 360;
  const cx = Math.cos(rx);
  const sx = Math.sin(rx);
  const cy = Math.cos(ry);
  const sy = Math.sin(ry);
  const cz = Math.cos(rz);
  const sz = Math.sin(rz);
  return quatNormalizeInto(
    sx * cy * cz - cx * sy * sz,
    cx * sy * cz + sx * cy * sz,
    cx * cy * sz - sx * sy * cz,
    cx * cy * cz + sx * sy * sz,
    out,
  );
}

/**
 * `parseRotationInput` 的零分配版本：把解析结果写进 out[0..3]，返回是否解析成功。
 * 语义与 parseRotationInput 逐项一致（数组 ≥4 = 四元数；长度 3 = 欧拉角度；对象 w / xyz 同理）。
 * VMD 播放器默认路径（fastPath:false）每帧对每个已映射骨骼调 setBone → 旧实现每次 new 两个数组。
 */
function parseRotationInputInto(value, out) {
  if (!value) return false;
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    if (value.length >= 4) {
      quatNormalizeInto(num(value[0]), num(value[1]), num(value[2]), num(value[3]), out);
      return true;
    }
    if (value.length === 3) {
      quatFromEulerDegreesInto(value[0], value[1], value[2], out);
      return true;
    }
    return false;
  }
  if (typeof value === 'object') {
    if (Number.isFinite(value.w)) {
      quatNormalizeInto(num(value.x), num(value.y), num(value.z), value.w, out);
      return true;
    }
    if (Number.isFinite(value.x) || Number.isFinite(value.y) || Number.isFinite(value.z)) {
      quatFromEulerDegreesInto(value.x, value.y, value.z, out);
      return true;
    }
  }
  return false;
}

/**
 * 解析 `setBone` 的 rotation 参数：
 *  - 长度 4 → 四元数 `[x,y,z,w]`（归一化）；
 *  - 长度 3 → 欧拉角（**度**，XYZ 顺序）——写脚本/测试时比手算四元数方便；
 *  - `{x,y,z,w}` → 四元数；
 *  - 其它 → null（调用方保持原值）。
 */
function parseRotationInput(value) {
  if (!value) return null;
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    if (value.length >= 4) {
      const q = [num(value[0]), num(value[1]), num(value[2]), num(value[3])];
      if (q.every(Number.isFinite)) return quatNormalize(q);
      return null;
    }
    if (value.length === 3) return quatFromEulerDegrees(value[0], value[1], value[2]);
    return null;
  }
  if (typeof value === 'object') {
    if (Number.isFinite(value.w)) {
      const q = [num(value.x), num(value.y), num(value.z), num(value.w)];
      return quatNormalize(q);
    }
    if (Number.isFinite(value.x) || Number.isFinite(value.y) || Number.isFinite(value.z)) {
      return quatFromEulerDegrees(value.x, value.y, value.z);
    }
  }
  return null;
}

/**
 * **付与率补正**：`slerp(identity, q, t)` 的零分配实现（= 四元数幂 `q^t`）。
 *
 * PMX 规范：「付与率が1以外の場合 : 回転量を付与率で補正(Quaternion.Slerp()想定)」。
 * 也就是把付与親の回転量按份额 slerp 到单位旋转上：
 *   - t = 1 → q（全量付与）；
 *   - t = 0.5 → 半角旋转（HK416 的 腕捩1/2/3 = 0.25/0.5/0.75 就是这个）；
 *   - t = -1 → q⁻¹（腰キャンセル 用负权重把付与親の回転抵消掉）。
 *
 * `t` 超出 [0,1] 时按同一公式外推（等价于 `Quaternion.Slerp` 的 t<0 / t>1 行为），
 * 不做 clamp —— 负付与率是 MMD 的真实用法（腰キャンセル w=-1）。
 *
 * @param {number} qx 四元数分量（会自动翻到半球 qw ≥ 0，保证最短路径连续）
 * @param {number} out 输出（长度 4，复用的 scratch）
 */
function quatSlerpFromIdentity(qx, qy, qz, qw, t, out) {
  if (qw < 0) {
    qx = -qx;
    qy = -qy;
    qz = -qz;
    qw = -qw;
  }
  if (!(Math.abs(t - 1) > 1e-9)) {
    out[0] = qx;
    out[1] = qy;
    out[2] = qz;
    out[3] = qw;
    return out;
  }
  if (!(Math.abs(t) > 1e-9)) {
    out[0] = 0;
    out[1] = 0;
    out[2] = 0;
    out[3] = 1;
    return out;
  }
  const cosHalf = qw > 1 ? 1 : (qw < -1 ? -1 : qw);
  const halfAngle = Math.acos(cosHalf);
  const sinHalf = Math.sin(halfAngle);
  if (sinHalf < 1e-6) {
    // 近单位旋转：线性化（slerp ≈ nlerp）
    const w = 1 + (qw - 1) * t;
    out[0] = qx * t;
    out[1] = qy * t;
    out[2] = qz * t;
    out[3] = w;
    const len = Math.sqrt(out[0] * out[0] + out[1] * out[1] + out[2] * out[2] + out[3] * out[3]) || 1;
    out[0] /= len;
    out[1] /= len;
    out[2] /= len;
    out[3] /= len;
    return out;
  }
  const sinT = Math.sin(t * halfAngle);
  const sinT0 = Math.sin((1 - t) * halfAngle);
  const k = sinT / sinHalf;
  out[0] = qx * k;
  out[1] = qy * k;
  out[2] = qz * k;
  out[3] = sinT0 / sinHalf + qw * k;
  const len = Math.sqrt(out[0] * out[0] + out[1] * out[1] + out[2] * out[2] + out[3] * out[3]) || 1;
  out[0] /= len;
  out[1] /= len;
  out[2] /= len;
  out[3] /= len;
  return out;
}

// ─────────────────── v3 烘焙数据（PACKER_HANDOFF §3–§6）───────────────────

/**
 * 烘焙文件（rig/expressions/materials/idle/report）可以是对象，也可以是 JSON 字符串
 * （App 侧 PmxLoader 直接读文本注入；测试直接给对象）。坏数据一律返回 null → 回退运行时推断。
 */
function bakedJsonOf(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    if (!value) return null;
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (_) {
      return null;
    }
  }
  return typeof value === 'object' ? value : null;
}

/** 四元数 slerp（a/b 都是 xyzw；半球对齐 + 近同向线性化；结果写入 out[0..3]） */
function bakedQuatSlerp(ax, ay, az, aw, bx, by, bz, bw, t, out) {
  let dot = ax * bx + ay * by + az * bz + aw * bw;
  if (dot < 0) {
    bx = -bx; by = -by; bz = -bz; bw = -bw;
    dot = -dot;
  }
  if (dot > 0.9995) {
    const x = ax + (bx - ax) * t;
    const y = ay + (by - ay) * t;
    const z = az + (bz - az) * t;
    const w = aw + (bw - aw) * t;
    const len = Math.sqrt(x * x + y * y + z * z + w * w) || 1;
    out[0] = x / len; out[1] = y / len; out[2] = z / len; out[3] = w / len;
    return out;
  }
  const theta = Math.acos(dot > 1 ? 1 : dot);
  const sinTheta = Math.sin(theta);
  const wa = Math.sin((1 - t) * theta) / sinTheta;
  const wb = Math.sin(t * theta) / sinTheta;
  out[0] = ax * wa + bx * wb;
  out[1] = ay * wa + by * wb;
  out[2] = az * wa + bz * wb;
  out[3] = aw * wa + bw * wb;
  const len = Math.sqrt(out[0] * out[0] + out[1] * out[1] + out[2] * out[2] + out[3] * out[3]) || 1;
  out[0] /= len; out[1] /= len; out[2] /= len; out[3] /= len;
  return out;
}

/**
 * 烘焙待机关键帧采样（keys = [[t, v...], ...]，已按 t 升序）。
 * 返回左端键下标；`t` 落在首键前 / 末键后由调用方夹住（这里只负责二分）。
 */
function bakedSegmentAt(keys, t) {
  const n = keys.length;
  if (n <= 1) return 0;
  if (t <= keys[0][0]) return 0;
  if (t >= keys[n - 1][0]) return n - 2;
  let lo = 0;
  let hi = n - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (keys[mid][0] <= t) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** 线性采样（translation / morph 权重）：out[0..comps-1] */
function bakedLinearAt(keys, t, comps, out) {
  const n = keys.length;
  if (!n) {
    for (let i = 0; i < comps; i++) out[i] = 0;
    return out;
  }
  if (t <= keys[0][0]) {
    for (let i = 0; i < comps; i++) out[i] = num(keys[0][i + 1], 0);
    return out;
  }
  if (t >= keys[n - 1][0]) {
    for (let i = 0; i < comps; i++) out[i] = num(keys[n - 1][i + 1], 0);
    return out;
  }
  const i = bakedSegmentAt(keys, t);
  const a = keys[i];
  const b = keys[i + 1];
  const span = num(b[0], 0) - num(a[0], 0);
  const u = span > 0 ? (t - num(a[0], 0)) / span : 0;
  for (let j = 0; j < comps; j++) {
    const av = num(a[j + 1], 0);
    out[j] = av + (num(b[j + 1], 0) - av) * u;
  }
  return out;
}

/** 四元数采样（rotation）：out[0..3] = xyzw */
function bakedQuatAt(keys, t, out) {
  const n = keys.length;
  if (!n) {
    out[0] = 0; out[1] = 0; out[2] = 0; out[3] = 1;
    return out;
  }
  if (t <= keys[0][0] || t >= keys[n - 1][0] || n === 1) {
    const k = (n === 1 || t <= keys[0][0]) ? keys[0] : keys[n - 1];
    const x = num(k[1], 0);
    const y = num(k[2], 0);
    const z = num(k[3], 0);
    const w = num(k[4], 1);
    const len = Math.sqrt(x * x + y * y + z * z + w * w) || 1;
    out[0] = x / len; out[1] = y / len; out[2] = z / len; out[3] = w / len;
    return out;
  }
  const i = bakedSegmentAt(keys, t);
  const a = keys[i];
  const b = keys[i + 1];
  const span = num(b[0], 0) - num(a[0], 0);
  const u = span > 0 ? (t - num(a[0], 0)) / span : 0;
  return bakedQuatSlerp(
    num(a[1], 0), num(a[2], 0), num(a[3], 0), num(a[4], 1),
    num(b[1], 0), num(b[2], 0), num(b[3], 0), num(b[4], 1),
    u, out,
  );
}

/** 0..1 smoothstep（烘焙待机淡出用） */
function bakedEase(x) {
  const t = x < 0 ? 0 : x > 1 ? 1 : x;
  return t * t * (3 - 2 * t);
}

/** 四元数 → 欧拉角（弧度，**与 quatFromEulerDegrees 同一约定** R = Rz·Ry·Rx），写入 out[0..2] */
function quatToEulerXYZ(q, out) {
  const x = q[0];
  const y = q[1];
  const z = q[2];
  const w = q[3];
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;
  const m00 = 1 - (yy + zz);
  const m10 = xy + wz;
  const m20 = xz - wy;
  const m21 = yz + wx;
  const m22 = 1 - (xx + yy);
  const sy = -m20;
  if (sy > 1) out[1] = -Math.PI / 2;
  else if (sy < -1) out[1] = Math.PI / 2;
  else out[1] = Math.asin(sy);
  out[0] = Math.atan2(m21, m22);
  out[2] = Math.atan2(m10, m00);
  return out;
}

/** 欧拉角（弧度，R = Rz·Ry·Rx）→ 四元数，写入 out[0..3] */
function quatFromEulerXYZ(x, y, z, out) {
  const hx = x * 0.5;
  const hy = y * 0.5;
  const hz = z * 0.5;
  const cx = Math.cos(hx);
  const sx = Math.sin(hx);
  const cy = Math.cos(hy);
  const sy = Math.sin(hy);
  const cz = Math.cos(hz);
  const sz = Math.sin(hz);
  // q = qz ⊗ qy ⊗ qx（对应矩阵 Rz·Ry·Rx）
  const ax = sx * cy * cz - cx * sy * sz;
  const ay = cx * sy * cz + sx * cy * sz;
  const az = cx * cy * sz - sx * sy * cz;
  const aw = cx * cy * cz + sx * sy * sz;
  const len = Math.sqrt(ax * ax + ay * ay + az * az + aw * aw) || 1;
  out[0] = ax / len;
  out[1] = ay / len;
  out[2] = az / len;
  out[3] = aw / len;
  return out;
}

/** 四元数绕任意单位轴转 `radians`（写入 out[0..3]；轴必须是单位向量） */
function quatFromAxisAngleInto(ax, ay, az, radians, out) {
  const half = radians * 0.5;
  const s = Math.sin(half);
  out[0] = ax * s;
  out[1] = ay * s;
  out[2] = az * s;
  out[3] = Math.cos(half);
  return out;
}

/** 单位四元数取逆（共轭）写入 out[0..3] */
function quatConjugate(qx, qy, qz, qw, out) {
  out[0] = -qx;
  out[1] = -qy;
  out[2] = -qz;
  out[3] = qw;
  return out;
}

/** 用四元数旋转向量（等价 R·v），写入 out[0..2] */
function quatRotateVector(qx, qy, qz, qw, vx, vy, vz, out) {
  // v' = v + 2w(q×v) + 2q×(q×v)
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  out[0] = vx + qw * tx + (qy * tz - qz * ty);
  out[1] = vy + qw * ty + (qz * tx - qx * tz);
  out[2] = vz + qw * tz + (qx * ty - qy * tx);
  return out;
}

/** 四元数 → 行主序 3×3（写入 out[0..8]） */
function quatToMat3(q, out) {  const x = q[0];
  const y = q[1];
  const z = q[2];
  const w = q[3];
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;
  out[0] = 1 - (yy + zz);
  out[1] = xy - wz;
  out[2] = xz + wy;
  out[3] = xy + wz;
  out[4] = 1 - (xx + zz);
  out[5] = yz - wx;
  out[6] = xz - wy;
  out[7] = yz + wx;
  out[8] = 1 - (xx + yy);
  return out;
}

/** 行主序 3×3 相乘：out = a × b（out 可与 a/b 不同） */
function mat3Multiply(a, b, out) {
  for (let r = 0; r < 3; r++) {
    const a0 = a[r * 3];
    const a1 = a[r * 3 + 1];
    const a2 = a[r * 3 + 2];
    out[r * 3] = a0 * b[0] + a1 * b[3] + a2 * b[6];
    out[r * 3 + 1] = a0 * b[1] + a1 * b[4] + a2 * b[7];
    out[r * 3 + 2] = a0 * b[2] + a1 * b[5] + a2 * b[8];
  }
  return out;
}

/** 导出给 `test/pmx-skin.mjs` 做数学自检（渲染内部走同一套，避免两份实现漂移） */
export const pmxMath = {
  quatNormalize,
  quatMultiply,
  quatFromAxisAngle,
  quatFromEulerDegrees,
  quatToMat3: (q) => quatToMat3(quatNormalize(q), new Float64Array(9)),
  mat3Multiply,
  identityQuat: () => QUAT_IDENTITY.slice(),
};

/** 单调时钟（node/浏览器都有 performance.now；没有就退回 Date.now） */
const nowMs = (() => {
  const perf = typeof performance !== 'undefined' && performance && typeof performance.now === 'function'
    ? performance
    : null;
  return perf ? () => perf.now() : () => Date.now();
})();

/** morph 递归深度上限（坏文件里的 group 自引用/长链必须能收敛） */
const MORPH_RECURSION_LIMIT = 24;

// ─────────────────── 表情名 → 语义组（复用 mmd-expression.js 的别名表）───────────────────

/**
 * 别名 → 语义组的**缓存**（归一化名 → `{ group, score }` / `null`）。
 *
 * 为什么这么做而不是自己再抄一份别名表：`mmd-expression.js` 已经是 21 个语义组、4 种语言
 * 别名的唯一真源（还有归一化/启发式），但它的别名表是模块私有的、没有导出「别名 → 组」的
 * 查询函数。本文件又不能改它，于是这里**借它的分类器**：把一个假 morph（名字 = 待查别名、
 * 面板 other、类型 vertex）喂给 `resolveExpressions()`，别名表命中就会返回语义组。
 * 这样「照れ」「Blush」「脸红」的解析规则永远和 `test/mmd-generic.mjs` 里测的那份一致，
 * 零重复、零漂移。
 *
 * @param {string} alias
 * @returns {{group:string, score:number, via:string}|null}
 */
const ALIAS_GROUP_CACHE = new Map();
export function semanticGroupOfAlias(alias) {
  if (typeof alias !== 'string' || !alias) return null;
  const norm = normalizeText(alias);
  if (!norm) return null;
  if (ALIAS_GROUP_CACHE.has(norm)) return ALIAS_GROUP_CACHE.get(norm);
  let hit = null;
  try {
    const probe = {
      morphs: [{
        index: 0,
        name: alias,
        nameEn: '',
        type: 1,          // vertex
        typeName: 'vertex',
        panel: 4,         // other
        panelName: 'other',
        data: null,
      }],
    };
    const result = resolveExpressions(probe);
    const groups = result.perMorph[0].groups;
    if (groups.length) {
      const best = groups[0];
      hit = { group: best.group, score: best.score, via: `expression-alias:${best.via}` };
    }
  } catch (_) {
    hit = null;
  }
  ALIAS_GROUP_CACHE.set(norm, hit);
  return hit;
}

/**
 * 表情解析结果是否**允许生效**（`setExpression` 的唯一判据，单独导出以便测试）。
 *
 * 规则（对齐 `docs/MMD_GENERIC.md` §7 的置信度语义）：
 *  - 没解析到 → 不生效；
 *  - **显式 morph 名**（`group === null`：第 ②/⑤ 级解析）→ 永远生效（用户写死了名字）；
 *  - 语义组 / 别名 / 卡片映射：`tier !== 'low'`（分数 ≥ 0.6）才生效；
 *  - `allowLow === true` 时连 `low` 也放行（UI「我也知道是猜的，就用它」）。
 *
 * @param {{group:string|null, tier?:string}|null} resolved
 * @param {boolean} [allowLow=false]
 * @returns {boolean}
 */
export function expressionAllowed(resolved, allowLow = false) {
  if (!resolved) return false;
  if (!resolved.group) return true;
  const tier = resolved.tier || 'high';
  if (tier !== 'low') return true;
  return allowLow === true;
}


// ─────────────────────────────── 适配器 ───────────────────────────────

/**
 * PMX 2.0/2.1 **静态网格**后端（M1）。
 *
 * 用法（与 gltf.js 同一套生命周期）：
 * ```js
 * const adapter = new PmxAdapter({ background: '#0b0f16', projection: 'orthographic' });
 * await adapter.init({ canvas, width, height, dpr });
 * await adapter.load({
 *   source: bytes,                       // PMX 文件字节（适配器不 fetch / 不读盘）
 *   baseDir: '_fixtures/mmd/...\\HK416_Upload_0127',
 *   loadTexture: async (info) => image,   // 可选：宿主负责解码 PNG/JPG/BMP/TGA
 * });
 * adapter.update(16, {});
 * if (renderer) adapter.submitMesh(renderer); else adapter.render();
 * ```
 */
export class PmxAdapter extends RendererAdapter {
  /**
   * @param {{
   *   projection?: 'orthographic'|'perspective', // 默认 orthographic（静态模型取景最稳）
   *   distance?: number,        // 弱透视相机距离 = 包围球半径 × distance（默认 3）
   *   fitFraction?: number,     // 取景占比 0~1（默认 0.88：模型约占视口 88%）
   *   background?: string|null, // 背景色；默认透明（null）
   *   cull?: boolean,           // 背面剔除（默认 false；镜像后绕序翻转，双面更稳）
   *   maxTriangles?: number,    // Canvas2D 单帧最多收集的三角形（默认 60000）
   *   maxBatchVertices?: number,// 单块网格的顶点上限（默认 60000；渲染器总上限 65535）
   *   toonShading?: 'band'|'lambert', // 卡通明暗：默认 'band'（3 段）
   *   toonBands?: 2|3,          // band 模式段数（默认 3）
   *   toonLight?: number[],     // 世界空间光方向（默认同 gltf）
   * }} [options]
   */
  constructor(options = {}) {
    super();
    this.options = options || {};
    this.projection = this.options.projection === 'perspective' ? 'perspective' : 'orthographic';
    this.toonShading = this.options.toonShading === 'lambert' ? 'lambert' : 'band';
    this.toonBands = this.options.toonBands === 2 ? 2 : 3;
    this.cull = this.options.cull === true;
    // ── M5：PMX 描边（edge）──
    // `edge` 默认 **false**：描边会多提交一倍网格（每材质一块外扩壳），且只在有深度缓冲的 sink
    // 上才有意义（2D/画家排序路径没有 LEQUAL/面剔除）。默认关闭 = M1~M4 的画面与统计逐字节不变。
    this.edgeEnabled = this.options.edge === true;
    // 描边像素宽度 = edgeSize(材质) × edgeScale(顶点) × edgePixelsPerUnit × (height / 1080)。
    // PMX 规范只定义「エッジサイズ」是个材质级缩放系数，没有规定它等于多少像素（实现相关），
    // 所以这里的换算系数是可调参数：8 让典型模型（edgeSize 0.25~0.8，见 docs/PMX_RUNTIME.md M5）
    // 在 1080p 下落在 2~6.4 px —— 与 MMD 观感同量级（HK416 实测 0.18~0.57 → 1.4~4.6 px）。
    this.edgePixelsPerUnit = (() => {
      const v = num(this.options.edgePixelsPerUnit, 8);
      return v > 0 && v <= 50 ? v : 8;
    })();
    this.edgeMaxPixels = (() => {
      const v = num(this.options.edgeMaxPixels, 8);
      return v > 0 && v <= 64 ? v : 8;
    })();
    // 壳的 NDC z 朝相机偏移量（抵消 z-fighting + 让轮廓在共面处压过本体，配 depthFunc(LEQUAL)）
    this.edgeZOffset = (() => {
      const v = num(this.options.edgeZOffset, 1e-4);
      return v >= 0 && v <= 0.05 ? v : 1e-4;
    })();
    this.light = Array.isArray(this.options.toonLight) && this.options.toonLight.length >= 3
      ? (() => {
        const v = this.options.toonLight;
        const len = Math.hypot(num(v[0]), num(v[1]), num(v[2])) || 1;
        return [num(v[0]) / len, num(v[1]) / len, num(v[2]) / len];
      })()
      : LIGHT_DIR;

    this.canvas = null;
    this.ctx = null;
    this.width = 0;
    this.height = 0;
    this.dpr = 1;

    this.model = null;
    this.loaded = false;
    this.disposed = false;
    this.error = null;

    // ── M2 骨骼 / 蒙皮 / morph 状态（load 时按模型尺寸预分配，之后每帧复用）──
    this.skeleton = null;   // 见 _prepareSkeleton()
    this.morphState = null; // 见 _prepareMorphs()
    // ── M3 VMD 动作（playVmd/stopVmd/updateAnimation）──
    this.vmd = null;        // parseVmd() 结果
    this.vmdPlayer = null;  // VmdPlayer 实例
    this._poseDirty = false;  // 骨骼/morph 变过 → 需要重算蒙皮
    this._skinBuffer = null;  // { positions, normals, morphDelta }（PMX 空间，全模型一份）
    this._boneRot = null;     // 世界旋转（行主序 3×3，每骨 9）
    this._boneTrans = null;   // 世界平移（每骨 3）
    this._boneSkinTrans = null; // 蒙皮用平移 = worldTrans - worldRot·bindPos
    this._boneWorldQuat = null; // 世界旋转四元数（QDEF 的双四元数用）
    this._boneInputQuat = new Float64Array(4); // setBone 的零分配解析输出（VMD 默认路径每帧复用）
    // ── M4 物理（刚体 + 关节）──
    this.physics = null;        // MmdPhysicsSolver（load 时构造）
    this.physicsEnabled = false;// setPhysicsEnabled() 控制；false = 完全跳过
    this._physicsPose = null;   // 物理写回的骨骼世界位姿覆盖（_evaluateBones 读）
    this._physicsStepped = false; // 本帧是否已经跑过物理子步（避免 updateAnimation/update 双跑）
    this._physicsBinding = null;

    this.bounds = null;
    this.camera = null;
    this._camera = null;
    this._bounds = null;
    /**
     * 用户手势驱动的相机视图（宿主页 engine-host.html 的拖动/捏合写进来；**不移动 canvas**）。
     *
     * 为什么放在相机层而不是 CSS：3D 的投影是适配器自己算的（project3DToNdc 用
     * `camera.cx/cy/orthoScale`），动 canvas 元素只会让画布外的部分画不出来（真机「拖动后
     * 上方截断」）。所以：
     *   scale = 相对 auto-fit 的缩放倍数（1 = 自动取景）
     *   panX/panY = **CSS 像素**平移（和 2D 后端的 `view.offX/offY` 同一量纲，1:1 跟手）
     * `_computeFit()` 每次都把它们乘/加在基准相机上 → 窗口尺寸变化后手势也不会丢。
     */
    this._view = { scale: 1, panX: 0, panY: 0 };

    this.batches = [];
    this._drawBatches = [];
    // 提交顺序池（每帧 length=0 后复用，稳态零分配）：
    //   _orderedBatches   = 本帧最终提交顺序（不透明在前、半透明在后）
    //   _transparentBatches = 半透明块（按平均深度**远→近**排序；深度缓冲下也要这个顺序，
    //                       因为半透明不写深度、混合结果与绘制顺序有关）
    this._orderedBatches = [];
    this._transparentBatches = [];
    // M6：本帧被隐藏（有效 alpha / 用户显隐）的不同材质索引（Set 复用，稳态零分配）
    this._hiddenMaterialSet = new Set();
    this._ndcDirty = true;
    this._ndcBehind = 0;

    // ── M6：表情（语义组/别名 → morph）与卡片 manifest ──
    this._expressionAliases = new Map(); // 卡片 `expressions: {微笑: '笑い'}` 的键 → { key, index }
    this._expressionApplied = new Set(); // 由 setExpression 设置的 morph 索引（resetExpression 用）
    this._lastExpression = null;         // 最近一次 setExpression 的解析结果（诊断）
    this.expressionAllowLow = this.options.expressionAllowLow === true; // 低置信语义组是否也生效
    // ── 语义情绪 setEmotion（2026-12-17）：情绪 → 多 morph 组合 + 平滑/保持/衰减 ──
    //   与 Live2D 的 setEmotion 同一套规范名（neutral/happy/angry/sad/surprised/blush/tear/blink/smile）；
    //   组合映射在 mmd-expression.js 的 buildEmotionPlan() 里按语义组/面板通用选择，不按模型硬编码。
    {
      const ec = this.options.emotion && typeof this.options.emotion === 'object' ? this.options.emotion : {};
      this._emotionConfig = {
        holdSec: clamp(num(ec.holdSec, 3), 0, 600),
        smoothSec: clamp(num(ec.smoothSec, 0.22), 0.02, 5),
      };
    }
    this._emotion = {
      plans: null,
      current: 'neutral',
      requested: 'neutral',
      plan: null,
      weight: 0,
      target: 0,
      holdSec: 0,
      holdRemaining: 0,
      smoothSec: this._emotionConfig.smoothSec,
      appliedCount: 0,
      revertedDirty: false,
      // 复用热路径缓冲：最多 24 个 morph 组合项（足够覆盖 preset 里的多组叠加）
      appliedIndices: new Int32Array(24),
      appliedWeights: new Float64Array(24),
      entries: Array.from({ length: 24 }, () => [0, 0]),
    };

    // ── M7：内置程序化待机（src/anim/idle-pose.js，task-34）──
    this.idle = null;                  // IdlePose 实例（setIdleEnabled(true) 时按需创建）
    this.idlePausedByVmd = false;      // 「有 VMD → idle 不叠加」的开关状态
    this._idleStepped = false;         // 本帧 updateAnimation 已经推进过 idle（update 里不重复推进）
    this.idleEnabled = this.options.idle === true
      || (this.options.idle && typeof this.options.idle === 'object' && this.options.idle.enabled === true);
    this._idleOptions = this.options.idle && typeof this.options.idle === 'object' ? this.options.idle : null;
    // 参数总线 → idle 的输入快照（复用同一个对象，热路径零分配）
    this._idleParams = { mouthOpen: 0, eyeBlink: 1, lookX: 0, lookY: 0, mood: 'neutral' };

    // ── v3 烘焙数据（bundle.baked；没有 = 运行时推断回退；全部只读消费）──
    this.baked = null;                // { rig, expressions, materials, idle, report } 原始对象
    this._bakedRig = null;            // rig.json 归一化后的语义骨表
    this._bakedStandard = null;       // getStandardInfo() 烘焙版缓存
    this._bakedExpr = null;           // expressions.json 归一化后的语义组表
    this._exprMerged = null;          // 烘焙组 + 运行时兜底的合并视图（懒构建）
    this._runtimeExpr = null;         // 运行时 resolveExpressions 缓存（合并视图用）
    this._bakedMaterial = null;       // materials.json 归一化提示
    this._bakedMaterialApplied = { hidePatterns: false, hiddenByDefault: false, depthHints: false };
    this._bakedDepthHints = null;     // 显式开启 depthHints 后：materialIndex → 'transparent'|'opaque'
    this._bakedIdleRaw = null;        // idle.json 原始对象（_prepareBakedIdle 消费）
    this._bakedIdle = null;           // 烘焙待机播放器状态（有它 = 代替程序化 IdlePose）

    this.textureStates = [];
    this.textureStats = {
      referenced: 0,   // doc.textures 条目数
      used: 0,         // 被材质主贴图引用的不同索引数
      loaded: 0,
      missing: 0,
      failed: 0,
      formats: Object.create(null),
    };
    this.missingTextures = [];

    this.stats = {
      frames: 0,
      framesRendered: 0,
      framesSubmitted: 0,
      batches: 0,
      vertices: 0,
      submittedVertices: 0,
      triangles: 0,
      trianglesTotal: 0,
      trianglesAssigned: 0,
      trianglesDrawn: 0,
      trianglesSkipped: 0,
      droppedTriangles: 0,
      materialsDrawn: 0,
      solidFallbacks: 0,
      // 本帧「连纯色兜底都没拿到」而完全没提交的网格块数（诊断；见 submitMesh 末尾）
      skippedNoTexture: 0,
      transparentBatches: 0,  // 本帧半透明块数（有深度缓冲时排在不透明之后，depthMask(false)）
      // ── M5：描边（edge）──
      edgeMeshes: 0,          // 本帧提交的描边壳网格数
      edgeTriangles: 0,       // 本帧描边壳三角形数
      edgeSkipped: 0,         // 本帧因贴图/透明度/宽度而跳过的描边壳数
      edgeMaterials: 0,       // load 时带描边（edge 标志 + 宽度 > 0）的材质数
      textureUploadFailures: 0,
      skippedBehindCamera: 0,
      // ── M2：蒙皮 / morph ──
      skinFrames: 0,        // 执行过多少次蒙皮（= 姿势变化次数）
      skinMs: 0,            // 最近一次蒙皮耗时（ms）
      skinMsTotal: 0,       // 累加耗时（ms）
      skinMsAvg: 0,         // 平均耗时（ms）
      skinnedVertices: 0,   // 最近一次蒙皮的顶点数
      sdefApprox: 0,        // 最近一次遇到的 SDEF 顶点总数（历史字段名；= corrected + degraded）
      sdefCorrected: 0,     // 最近一次走 SDEF 球面修正的顶点数（M5）
      sdefDegraded: 0,      // 最近一次因数据不全/权重异常退回 BDEF2 的 SDEF 顶点数（M5）
      // ── M5：付与 / IK ──
      inheritBones: 0,        // 带付与的骨骼数（load 时定，static）
      ikChains: 0,            // IK 链数
      ikLinks: 0,             // IK 链接总数
      ikLinksClamped: 0,      // 因「每链 ≤ 8 骨」被丢弃的链接数
      ikSolved: 0,            // 最近一次解算里到达目标点的链数
      ikUnsolved: 0,          // 最近一次解算里没收敛的链数
      ikIterations: 0,        // 最近一次解算的总迭代次数（≤ 40 × 链数）
      ikAngleClamped: 0,      // 最近一次解算里被 limitRadian 夹过的步数
      qdefDualQuat: 0,      // 最近一次走双四元数的 QDEF 顶点数
      bdef4Normalized: 0,   // 最近一次权重需要归一化的 BDEF4/QDEF 顶点数
      weightsOutOfRange: 0, // 最近一次丢掉越界骨骼引用的顶点数
      poseDirty: false,
      // ── M2：morph ──
      morphApplied: 0,        // 最近一次重建里真正生效的 morph 数（含组展开）
      morphVertexVerts: 0,    // 顶点 morph 触及的顶点数（含重复）
      morphGroupExpanded: 0,  // 组 morph 展开出的子 morph 数
      morphMaterialApplied: 0,// 材质 morph 应用的「材质条目」数（目标 -1 会展开成多个）
      morphMaterialOffsets: 0,// 材质 morph 的 offset 记录数
      morphMaterialFields: 0, // 材质 morph 实际改写的字段数（28 字段里每字段 +1）
      morphMaterialAllTargets: 0, // 目标 -1（全部材质）展开出的材质数
      morphBoneApplied: 0,    // 骨骼 morph 应用的 offset 数
      morphUnsupported: 0,    // 解析了但不应用的 offset 数（uv/flip/impulse）
      morphCycleDropped: 0,   // 环引用被丢弃的次数（坏文件保护）
      morphDepthDropped: 0,   // 递归深度超限被丢弃的次数
      morphRebuilds: 0,
      // ── M6：表情 / 材质显隐 ──
      expressionsApplied: 0,      // setExpression 成功生效的次数（累计）
      expressionsSkippedLow: 0,   // 低置信语义组被默认跳过（unmatched/低分）的次数（累计）
      expressionsMissed: 0,       // 名字/语义组都没解析到（累计）
      expressionResets: 0,        // resetExpression 调用次数（累计）
      // ── 语义情绪（setEmotion）：切换/清除/跳过/未知名/衰减/写入统计 ──
      emotionChanges: 0,
      emotionCleared: 0,
      emotionSkipped: 0,
      emotionMissed: 0,
      emotionDecays: 0,
      emotionMorphWrites: 0,
      hiddenByAlpha: 0,           // 本帧因有效 alpha ≤ 阈值而不提交的网格块数
      hiddenByUser: 0,            // 本帧因 setMaterialVisible(false) 不提交的网格块数
      hiddenMaterials: 0,         // 本帧被隐藏的**不同材质**数
      materialPatternMatched: 0,  // hide 子串一共命中的材质数（累计；未命中会告警一次）
      materialPatternMissed: 0,   // hide 子串里一个都没命中的条数（累计）
      // ── M7：内置待机 ──
      idleEnabled: false,         // 当前是否开启（setIdleEnabled / load({idle})）
      idleFrames: 0,              // 本帧 idle 真的推进过的次数（累计）
      idlePausedFrames: 0,        // 因「有 VMD」而让位的帧数（累计）
      idleReleaseCount: 0,        // release（交还姿势）次数（累计）
      /** 骨骼触碰（点头/身）：成功触发次数（累计；没有该骨/待机关闭时不计） */
      pokeEvents: 0,
      pokeMissed: 0,              // 触发了但没有对应骨/待机未开 → 跳过（累计）
      // ── v3：烘焙数据（rig/expressions/materials/idle/report）──
      bakedRig: false,            // 本次 load 是否用上了 rig.json
      bakedExpressions: false,    // 本次 load 是否用上了 expressions.json
      bakedMaterials: false,      // 本次 load 是否读到了 materials.json（默认不应用隐藏/深度提示）
      bakedIdle: false,           // 本次 load 是否用上了 idle.json（代替程序化待机）
      bakedReport: false,         // 本次 load 是否读到了 report.json（仅诊断）
      bakedIdleFrames: 0,         // 烘焙待机推进过的帧数（累计）
      bakedIdleLoops: 0,          // 烘焙待机回绕次数（累计）
      bakedIdleFades: 0,          // 烘焙待机 loop=false/首尾不闭合时的淡出次数（累计）
      bakedIdleReleases: 0,       // 烘焙待机交还姿势次数（累计）
      bakedMaterialApplied: 0,    // 显式应用 materials.json 隐藏提示的材质数（累计）
      // ── M4：物理（刚体 + 关节）──
      physicsEnabled: false,
      physicsFrames: 0,       // 真的跑过物理子步的帧数
      physicsMs: 0,           // 最近一次物理步耗时（ms；含 FK 前处理）
      physicsMsTotal: 0,
      physicsMsAvg: 0,
      physicsSteps: 0,        // 累计子步数
      physicsSubsteps: 0,     // 最近一帧的子步数
      physicsBodies: 0,
      physicsJoints: 0,
      physicsBonesWritten: 0, // 最近一次物理接管的骨骼数
      physicsSleeping: 0,
      physicsContacts: 0,
      physicsErrors: 0,       // 物理抛错次数（抛错后自动关闭物理，不影响渲染）
    };

    // ── GPU 直连（submitMesh）──
    this._bridge = new AdapterBridge('PmxAdapter');
    this._gpuProjection = { ok: false, depth: 0, vertices: 0, behind: 0 };
    this._meshCmd = {
      id: undefined,
      texture: null,
      positions: null,
      uvs: null,
      indices: null,
      vertexCount: 0,
      indexCount: 0,
      opacity: 1,
      blend: BLEND_ID.NORMAL,
      blendMode: 'normal',
      visible: true,
      modelUnits: false,
      uvFlipY: true,
      textureIndex: 0,
      depth: 0,
      // 深度缓冲：`depthTest` 要求渲染器开 DEPTH_TEST（`depth` 字段保留 CPU 平均深度，
      // 历史上就是这个语义，别混用）；`transparent` 让它排到所有不透明之后。
      depthTest: false,
      transparent: false,
      depths: null,
      nodeIndex: -1,
      nodeName: null,
      primitiveIndex: 0,
      material: null,
      // M5 描边：面剔除（0=不裁 / 'front' / 'back'）与深度比较函数（'less' | 'lequal'）。
      // 渲染器对这两个字段做最小支持；不支持它们的 sink 会忽略（本体永远是 0/'less'）。
      cull: 0,
      depthFunc: 'less',
    };
    this._frameInfo = {
      name: 'pmx',
      width: 0,
      height: 0,
      dpr: 1,
      scale: 1,
      offsetX: 0,
      offsetY: 0,
      yDown: false,
      background: null,
      frames: 0,
      drawables: 0,
      modelUnits: false,
      uvFlipY: true,
      ndc: true,
    };
    this._submitStats = {
      framesSubmitted: 0,
      drawn: 0,
      triangles: 0,
      textures: 0,
      skippedUnloaded: 0,
      skippedNoTexture: 0,
      skippedUnsupported: 0,
      skippedBehindCamera: 0,
      blendFallbacks: 0,
      rejected: 0,
      // 本帧是否走 GPU 深度（true = submitMesh 不再按平均深度排序不透明块）
      depth: false,
      transparent: 0,
      edge: 0,
      edgeTriangles: 0,
    };
    // 上一帧 sink 是否支持深度（换了 sink/换能力 → NDC 里的逐顶点 z 要重算）
    this._depthMode = null;
    this._clearColorSource = null;
    this._clearColor = null;
  }

  get name() {
    return 'pmx';
  }

  // ───────────────────────── 生命周期 ─────────────────────────

  /** @param {{canvas:any,width:number,height:number,dpr:number}} ctx */
  async init(ctx) {
    if (this.disposed) throw new Error('PmxAdapter.init: 实例已 dispose');
    const info = ctx || {};
    this.canvas = info.canvas || null;
    this.dpr = num(info.dpr, 1) > 0 ? num(info.dpr, 1) : 1;
    this.width = num(info.width, 0) > 0 ? num(info.width, 0) : 0;
    this.height = num(info.height, 0) > 0 ? num(info.height, 0) : 0;
    this.ctx = null;
    if (this.canvas && typeof this.canvas.getContext === 'function') {
      try {
        const got = this.canvas.getContext('2d');
        if (got && typeof got === 'object') this.ctx = got;
      } catch (_) {
        this.ctx = null;
      }
    }
    if (!this.width || !this.height) {
      const cw = this.canvas ? num(this.canvas.width, 0) : 0;
      const ch = this.canvas ? num(this.canvas.height, 0) : 0;
      this.width = this.width || (cw > 0 ? cw / this.dpr : 0);
      this.height = this.height || (ch > 0 ? ch / this.dpr : 0);
    }
    this._computeFit();
    return this;
  }

  async resize(width, height, dpr) {
    if (this.disposed) return;
    const nextDpr = num(dpr, 0) > 0 ? num(dpr, 0) : this.dpr;
    this.dpr = nextDpr;
    this.width = num(width, 0) > 0 ? num(width, 0) : this.width;
    this.height = num(height, 0) > 0 ? num(height, 0) : this.height;
    if (this.canvas && typeof this.canvas === 'object') {
      try {
        this.canvas.width = Math.max(1, Math.round(this.width * this.dpr));
        this.canvas.height = Math.max(1, Math.round(this.height * this.dpr));
      } catch (_) {
        /* mock canvas 只读尺寸时忽略 */
      }
    }
    this._computeFit();
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.loaded = false;
    this.model = null;
    this.ctx = null;
    this.canvas = null;
    this.batches = [];
    this._drawBatches = [];
    this.textureStates = [];
    this.missingTextures = [];
    this._bounds = null;
    this.camera = null;
    this._camera = null;
    this.skeleton = null;
    this.morphState = null;
    this._expressionAliases.clear();
    this._expressionApplied.clear();
    this._lastExpression = null;
    this.expressionManifest = null;
    this._resetEmotionState();
    this.hideManifest = null;
    this._hiddenMaterialSet.clear();
    this._resetIdle();
    this._resetBaked();
    if (this.vmdPlayer && typeof this.vmdPlayer.dispose === 'function') this.vmdPlayer.dispose();
    this.vmd = null;
    this.vmdPlayer = null;
    this._skinBuffer = null;
    this._boneRot = null;
    this._boneTrans = null;
    this._boneSkinTrans = null;
    this._boneWorldQuat = null;
    if (this.physics && typeof this.physics.dispose === 'function') this.physics.dispose();
    this.physics = null;
    this.physicsEnabled = false;
    this._physicsPose = null;
    this._physicsBinding = null;
    this._physicsStepped = false;
    this._poseDirty = false;
    this._resetBridge();
  }

  // ───────────────────────── 加载 ─────────────────────────

  /**
   * 加载 PMX。适配器**不读盘不 fetch**：字节由调用方给，贴图解码由 `loadTexture` 回调给。
   *
   * @param {{
   *   source?: ArrayBuffer|Uint8Array|number[],  // PMX 字节
   *   pmx?: ArrayBuffer|Uint8Array|number[],     // source 的别名
   *   bytes?: ArrayBuffer|Uint8Array|number[],   // source 的别名
   *   baseDir?: string,                          // PMX 所在目录（贴图相对路径的基准，仅用于报告/回调）
   *   images?: object|Map,                       // 预解码贴图：{ 'tex/face.png': image }
   *   loadTexture?: (info:{index:number,path:string,resolved:string,format:string}) => any,
   *   projection?: 'orthographic'|'perspective',
   *   background?: string|null,
   *   fitFraction?: number,
   *   maxBatchVertices?: number,
   * }} bundle
   */
  async load(bundle) {
    if (this.disposed) throw new Error('PmxAdapter.load: 实例已 dispose');
    if (bundle == null || typeof bundle !== 'object') {
      throw new Error('[pmx] load(bundle) 需要 { source } / { pmx } / { bytes } 之一');
    }
    let picked = null;
    for (const key of ['source', 'pmx', 'bytes', 'data']) {
      if (bundle[key] !== undefined && bundle[key] !== null) {
        picked = { key, value: bundle[key] };
        break;
      }
    }
    if (!picked) throw new Error('[pmx] bundle 需要 source / pmx / bytes / data 之一（PMX 文件字节）');

    this.error = null;
    this._resetBridge();
    // 换模型：上一张卡的烘焙数据必须清空（这张卡没给 baked 时不能继续吃上一张的）
    this._resetBaked();
    // 换模型 / 同实例 reload：上一张卡的表达式 manifest 别名与「表情已应用」集合也要清空。
    // 否则旧别名仍能解析（按旧索引指到新模型的 morph），resetExpression() 还会误清
    // 新会话里 applyMorph() 设置的 morph。bundle.expressions 在下面会重新配置。
    this._expressionAliases.clear();
    this._expressionApplied.clear();
    this._lastExpression = null;
    this.expressionManifest = null;
    this.hideManifest = null;
    const diag = new PmxDiag();
    let doc;
    try {
      doc = parsePmx(picked.value, { diag, label: 'pmx' });
    } catch (err) {
      this.error = err;
      throw err;
    }
    this.model = doc;

    if (bundle.projection === 'perspective' || bundle.projection === 'orthographic') {
      this.projection = bundle.projection;
    }
    if (bundle.background !== undefined) this.options.background = bundle.background;
    if (Number.isFinite(bundle.fitFraction) && bundle.fitFraction > 0) {
      this.options.fitFraction = bundle.fitFraction;
    }
    if (Number.isInteger(bundle.maxBatchVertices) && bundle.maxBatchVertices >= 3) {
      this.options.maxBatchVertices = bundle.maxBatchVertices;
    }

    this.baseDir = typeof bundle.baseDir === 'string' && bundle.baseDir ? bundle.baseDir : '';
    this._resetSkinStats();
    this._prepareGeometry();
    this._prepareSkeleton();
    this._prepareMorphs();
    this._preparePhysics();
    this._computeBounds();
    // ── v3 烘焙数据（PACKER_HANDOFF §3–§6）：有就优先，没有就回退运行时推断 ──
    //   bundle.baked = { rig, expressions, materials, idle, report }（对象或 JSON 字符串均可）
    //   - rig         → resolveBone()/getStandardInfo() 走烘焙语义骨表
    //   - expressions → 语义组 → morph 映射（优先于运行时分类器；缺失的组仍回退）
    //   - materials   → 只读提示；load 时**不自动隐藏**，需显式 applyBakedMaterialHints()
    //   - idle        → 烘焙待机关键帧代替程序化 IdlePose（loop=false 走淡出回绑定）
    //   - report      → 仅诊断（getBakedInfo().report），不参与渲染
    const bakedRaw = bakedJsonOf(bundle.baked);
    this._ingestBaked(bakedRaw);
    // ── M6：卡片 manifest（表情映射 / 材质显隐）──
    //   expressions: { smile: '笑い', blush: '照れ' } —— 语义键 → 本模型 morph 名
    //   hide:        [ '影', '輪郭' ]                —— 材质名子串，命中即隐藏（未命中告警一次）
    if (bundle.expressions && typeof bundle.expressions === 'object') {
      const configured = this.configureExpressions(bundle.expressions);
      this.expressionManifest = configured;
    }
    // 换模型/重载：情绪计划与已写入的权重状态归零（morphState 是新的；统计计数保留为累计值）
    this._resetEmotionState();
    if (bundle.hide !== undefined) {
      this.hideManifest = this.setMaterialHiddenPatterns(bundle.hide);
    }
    // ── M7：内置程序化待机（卡片只给 PMX、没有 motion 时也要「活着」）──
    //   bundle.idle = true | { breathing: {hz}, ... } | false
    this._resetIdle();
    this._prepareBakedIdle();
    const idleSpec = bundle.idle !== undefined ? bundle.idle : this.options.idle;
    if (idleSpec !== undefined && idleSpec !== null && idleSpec !== false) {
      const idleOptions = idleSpec && typeof idleSpec === 'object' ? idleSpec : null;
      if (idleSpec.enabled !== false) this.setIdleEnabled(true, idleOptions);
    }
    // 换模型 → 手势视图归零：新模型必须从 auto-fit 开始（不能继承上一张卡的拖动/捏合）
    this._view.scale = 1;
    this._view.panX = 0;
    this._view.panY = 0;
    this._computeFit();
    await this._loadTextures(bundle);

    this.stats.trianglesTotal = doc.faces.length / 3;
    this.stats.trianglesAssigned = doc.materials.reduce((sum, m) => sum + m.triangles, 0);
    this.stats.triangles = 0;
    this.stats.vertices = doc.vertexCount;
    this.stats.batches = this.batches.length;
    this.stats.submittedVertices = this.batches.reduce((sum, b) => sum + b.vertexCount, 0);
    this._ndcDirty = true;
    this.loaded = true;
    return this;
  }

  // ───────────────────────── 模型准备 ─────────────────────────

  /**
   * 按材质把面区间切成「紧凑网格」：每个 batch 只含该材质真正用到的顶点，
   * 索引重映射到 [0, vertexCount)。这样 GPU 侧每块网格的顶点数最小，
   * 也给画家算法提供「每材质一块」的排序粒度。
   *
   * 顶点超过 `maxBatchVertices` 的材质会继续切块（同一材质多块网格）。
   */
  _prepareGeometry() {
    const doc = this.model;
    const faces = doc.faces;
    const maxVerts = intOption(this.options.maxBatchVertices, 60000, 3, 60000);
    this.batches = [];

    const buildBatch = (material, materialIndex, map, vertices, localIndices, chunkIndex) => {
      const vertexCount = vertices.length;
      const indexCount = localIndices.length;
      if (!(vertexCount >= 3) || indexCount < 3) return null;
      const positions3 = new Float32Array(vertexCount * 3);
      const normals3 = new Float32Array(vertexCount * 3);
      const uvs = new Float32Array(vertexCount * 2);
      let shadeSum = 0;
      let shadeCount = 0;
      for (let j = 0; j < vertexCount; j++) {
        const g = vertices[j];
        const p = g * 3;
        const q = j * 3;
        // 左手系 → 右手系：z 取反（见文件头坐标说明）
        positions3[q] = doc.positions[p];
        positions3[q + 1] = doc.positions[p + 1];
        positions3[q + 2] = -doc.positions[p + 2];
        normals3[q] = doc.normals[p];
        normals3[q + 1] = doc.normals[p + 1];
        normals3[q + 2] = -doc.normals[p + 2];
        uvs[j * 2] = doc.uvs[g * 2];
        // PMX UV 原点在左上 → GL 的 V-up
        uvs[j * 2 + 1] = 1 - doc.uvs[g * 2 + 1];
      }
      const indices = vertexCount <= 65535 ? new Uint16Array(indexCount) : new Uint32Array(indexCount);
      for (let j = 0; j < indexCount; j++) indices[j] = localIndices[j];
      // 全局顶点索引（M2 蒙皮用：每帧从全模型的蒙皮结果重映射进这块网格，零分配）
      const globalIndices = Int32Array.from(vertices);
      // 材质平均 N·L（只用于「无贴图时的纯色卡通底」；有贴图由贴图决定明暗）
      for (let t = 0; t + 2 < indexCount; t += 3) {
        let nx = 0;
        let ny = 0;
        let nz = 0;
        for (let k = 0; k < 3; k++) {
          const q = indices[t + k] * 3;
          nx += normals3[q];
          ny += normals3[q + 1];
          nz += normals3[q + 2];
        }
        const len = Math.hypot(nx, ny, nz);
        if (len > 1e-9) {
          shadeSum += (nx / len) * this.light[0] + (ny / len) * this.light[1] + (nz / len) * this.light[2];
          shadeCount++;
        }
      }
      const avgNdotL = shadeCount > 0 ? shadeSum / shadeCount : 0;
      const textureIndex = material.textureIndex >= 0 ? material.textureIndex : -1;
      // ── M5：描边（edge）用的外扩壳缓冲 ──
      // 只对有描边标志且宽度 > 0 的材质分配；壳与本体共享 indices/uvs，只多一套 NDC 位置
      // （+ 逐顶点 NDC z）。顶点 edge scale 是 PMX 的「エッジ倍率」，逐顶点乘到宽度上。
      const hasEdge = material.edge === true && num(material.edgeSize) > 0;
      let outline = null;
      let edgeScales = null;
      if (hasEdge) {
        outline = {
          ndc: new Float32Array(vertexCount * 2),
          depthZ: new Float32Array(vertexCount),
        };
        edgeScales = new Float32Array(vertexCount);
        const docEdgeScales = doc.edgeScales;
        if (docEdgeScales) for (let j = 0; j < vertexCount; j++) edgeScales[j] = docEdgeScales[vertices[j]];
        else edgeScales.fill(1);
      }
      return {
        id: materialIndex * 100000 + chunkIndex,
        materialIndex,
        chunkIndex,
        material,
        textureIndex,
        vertexCount,
        indexCount,
        triangleCount: indexCount / 3,
        indices,
        globalIndices,
        positions3,
        normals3,
        uvs,
        ndc: new Float32Array(vertexCount * 2),
        // 逐顶点 NDC z（深度缓冲用；只在 renderer 有深度缓冲时才填/提交）
        depthZ: new Float32Array(vertexCount),
        // 半透明快照（load 时，仅供诊断）：真正的排序判据在 submitMesh 里按**本帧** alpha 重算，
        // 因为材质 morph 会改 diffuse.a。
        transparent: clamp01(material.diffuse[3]) < 0.999,
        avgNdotL,
        depth: 0,
        visible: false,
        // M5 描边：外扩壳的 NDC / NDC z（null = 该材质不描边）
        outline,
        edgeScales,
      };
    };

    if (doc.materials.length === 0) {
      // 没有材质：所有面归一个默认材质（纯白），仍然能看（坏文件兜底）
      const fallback = {
        index: -1,
        name: '(default)',
        nameEn: '',
        diffuse: [1, 1, 1, 1],
        specular: [0, 0, 0],
        specularPower: 0,
        ambient: [1, 1, 1],
        flags: 0,
        doubleSided: true,
        edge: false,
        textureIndex: -1,
        sphereTextureIndex: -1,
        sphereMode: 0,
        sphereModeName: 'none',
        toonMode: 1,
        toonIndex: -1,
        toonInternal: 0,
        texturePath: null,
        spherePath: null,
        toonPath: null,
        indexStart: 0,
        indexCount: faces.length - (faces.length % 3),
        triangles: Math.floor(faces.length / 3),
      };
      this._buildBatchesForMaterial(fallback, 0, buildBatch, maxVerts);
      this.stats.batches = this.batches.length;
      this.stats.edgeMaterials = 0;
      return;
    }

    let edgeMaterials = 0;
    for (let mi = 0; mi < doc.materials.length; mi++) {
      const material = doc.materials[mi];
      if (material.indexCount <= 0) continue;
      if (material.edge === true && num(material.edgeSize) > 0) edgeMaterials++;
      this._buildBatchesForMaterial(material, mi, buildBatch, maxVerts);
    }
    this.stats.edgeMaterials = edgeMaterials;

    // batch id = materialIndex*100000 + chunkIndex，天然唯一
    this.stats.batches = this.batches.length;
  }

  /**
   * 单个材质的面区间 → 一个或多个紧凑网格。
   * 用 Map 全局顶点 → 局部顶点；块满时 flush 并清空 map。
   */
  _buildBatchesForMaterial(material, materialIndex, buildBatch, maxVerts) {
    const doc = this.model;
    const faces = doc.faces;
    const start = material.indexStart;
    const end = Math.min(start + material.indexCount, faces.length);
    let map = new Map();
    let vertices = [];
    let localIndices = [];
    let chunkIndex = 0;
    const flush = () => {
      const batch = buildBatch(material, materialIndex, map, vertices, localIndices, chunkIndex);
      if (batch) this.batches.push(batch);
      chunkIndex++;
      map = new Map();
      vertices = [];
      localIndices = [];
    };
    for (let t = start; t + 2 < end; t += 3) {
      const a = faces[t];
      const b = faces[t + 1];
      const c = faces[t + 2];
      // 预估加入这个三角形后的新顶点数：块满则先 flush（保证单块 ≤ maxVerts）
      let add = 0;
      if (!map.has(a)) add++;
      if (!map.has(b)) add++;
      if (!map.has(c)) add++;
      if (vertices.length + add > maxVerts && localIndices.length > 0) flush();
      for (const g of [a, b, c]) {
        let local = map.get(g);
        if (local === undefined) {
          local = vertices.length;
          map.set(g, local);
          vertices.push(g);
        }
        localIndices.push(local);
      }
    }
    if (localIndices.length > 0) flush();
  }

  // ───────────────────────── M2：骨骼 / 蒙皮 / morph ─────────────────────────

  /** load 时清零 M2 统计（同一个适配器重复 load 时不把上一次的计数带过来） */
  _resetSkinStats() {
    const stats = this.stats;
    stats.skinFrames = 0;
    stats.skinMs = 0;
    stats.skinMsTotal = 0;
    stats.skinMsAvg = 0;
    stats.skinnedVertices = 0;
    stats.sdefApprox = 0;
    stats.sdefCorrected = 0;
    stats.sdefDegraded = 0;
    stats.qdefDualQuat = 0;
    // M5：描边（同一个适配器重复 load 时不带旧计数）
    stats.edgeMeshes = 0;
    stats.edgeTriangles = 0;
    stats.edgeSkipped = 0;
    stats.edgeMaterials = 0;
    // M5：付与 / IK（load 时定静态值；每帧计数由 _evaluateBones 覆盖）
    stats.inheritBones = this.skeleton ? (this.skeleton.inheritCount || 0) : 0;
    stats.ikSolved = 0;
    stats.ikUnsolved = 0;
    stats.ikIterations = 0;
    stats.ikAngleClamped = 0;
    stats.bdef4Normalized = 0;
    stats.weightsOutOfRange = 0;
    stats.poseDirty = false;
    stats.morphApplied = 0;
    stats.morphVertexVerts = 0;
    stats.morphGroupExpanded = 0;
    stats.morphMaterialApplied = 0;
    stats.morphMaterialOffsets = 0;
    stats.morphMaterialFields = 0;
    stats.morphMaterialAllTargets = 0;
    stats.morphBoneApplied = 0;
    stats.morphUnsupported = 0;
    stats.morphCycleDropped = 0;
    stats.morphDepthDropped = 0;
    stats.morphRebuilds = 0;
    // M6：表情 / 材质显隐（同一个适配器重复 load 时不带旧计数）
    stats.expressionsApplied = 0;
    stats.expressionsSkippedLow = 0;
    stats.expressionsMissed = 0;
    stats.expressionResets = 0;
    stats.hiddenByAlpha = 0;
    stats.hiddenByUser = 0;
    stats.hiddenMaterials = 0;
    stats.materialPatternMatched = 0;
    stats.materialPatternMissed = 0;
    // M7：内置待机（同一个适配器重复 load 时不带旧计数；idle 实例在 load 里重建）
    stats.idleEnabled = this.idleEnabled === true;
    stats.idleFrames = 0;
    stats.idlePausedFrames = 0;
    stats.idleReleaseCount = 0;
    // v3 烘焙数据（同一个适配器重复 load 时不带旧计数；_ingestBaked 会重新置位）
    stats.bakedRig = false;
    stats.bakedExpressions = false;
    stats.bakedMaterials = false;
    stats.bakedIdle = false;
    stats.bakedReport = false;
    stats.bakedIdleFrames = 0;
    stats.bakedIdleLoops = 0;
    stats.bakedIdleFades = 0;
    stats.bakedIdleReleases = 0;
    stats.bakedMaterialApplied = 0;
    // M4：物理统计
    stats.physicsEnabled = this.physicsEnabled === true;
    stats.physicsFrames = 0;
    stats.physicsMs = 0;
    stats.physicsMsTotal = 0;
    stats.physicsMsAvg = 0;
    stats.physicsSteps = 0;
    stats.physicsSubsteps = 0;
    stats.physicsBodies = this.physics ? this.physics.bodyCount : 0;
    stats.physicsJoints = this.physics ? this.physics.jointCount : 0;
    stats.physicsBonesWritten = 0;
    stats.physicsSleeping = 0;
    stats.physicsContacts = 0;
    stats.physicsErrors = 0;
  }

  /**
   * 预分配骨骼运行时状态（load 时一次，之后每帧复用）。
   *
   * **绑定姿势**：PMX 的 `bone.position` 是**模型空间的绝对坐标**（不是相对父骨骼），
   * 所以父→子的绑定偏移 = `position - parent.position`；绑定世界矩阵就是 `T(position)`
   * （PMX 的绑定姿势没有骨骼旋转）。于是蒙皮矩阵是
   *
   *     skinMatrix_i = World_i × Bind_i⁻¹ = [R_i | t_i - R_i·p_i]
   *
   * 全部骨骼旋转都是单位四元数时 `World_i = Bind_i` → `skinMatrix_i = I` → **顶点保持原样**，
   * 这正是「reset 后是模型自带的 T/A 姿态，不要歪」的数学保证（不是靠特判）。
   *
   * 世界矩阵用四元数链累乘（`q_world = q_parent ⊗ q_local`）+ 行主序 3×3 + 3 平移表示：
   * 骨骼没有缩放，3×3 够用，且比 4×4 少一半乘加（53.5k 顶点 × 每帧）。
   */
  _prepareSkeleton() {
    const doc = this.model;
    const bones = doc.bones;
    const n = bones.length;
    const parent = new Int32Array(n);
    const bindPos = new Float32Array(n * 3);
    const offset = new Float32Array(n * 3);
    const localRot = new Float32Array(n * 4);
    const morphRot = new Float32Array(n * 4);
    const byName = new Map();
    const byNorm = new Map();

    for (let i = 0; i < n; i++) {
      const bone = bones[i];
      parent[i] = bone.parentIndex;
      for (let k = 0; k < 3; k++) bindPos[i * 3 + k] = num(bone.position[k]);
      localRot[i * 4 + 3] = 1;
      morphRot[i * 4 + 3] = 1;
      if (!byName.has(bone.name)) byName.set(bone.name, i);
      if (bone.nameEn && !byName.has(bone.nameEn)) byName.set(bone.nameEn, i);
      const norm = normName(bone.name);
      if (norm && !byNorm.has(norm)) byNorm.set(norm, i);
      const normEn = normName(bone.nameEn);
      if (normEn && !byNorm.has(normEn)) byNorm.set(normEn, i);
    }

    // 绑定偏移：相对父骨骼（根骨骼 = 自身绝对位置）
    for (let i = 0; i < n; i++) {
      const p = parent[i];
      for (let k = 0; k < 3; k++) {
        offset[i * 3 + k] = bindPos[i * 3 + k] - (p >= 0 ? bindPos[p * 3 + k] : 0);
      }
    }

    // 计算顺序：深度升序（父一定在子前面）；同深度按索引稳定排序
    const order = new Int32Array(n);
    for (let i = 0; i < n; i++) order[i] = i;
    const depth = new Int32Array(n);
    for (let i = 0; i < n; i++) depth[i] = bones[i].depth;
    order.sort((a, b) => (depth[a] - depth[b]) || (a - b));

    // ── M5：付与（inherit）+ IK 链的静态表（load 时建一次，之后每帧只读）──
    // 付与：PMX 的 0x0080=回転付与 / 0x0100=移動付与 / 0x0040=ローカル付与。
    // 规范口径（PMX 2.1「ローカル変形順序」）：
    //   回転 = slerp(I, 付与親の回転量, 付与率) ⊗ 自分の回転 ⊗ 自分の回転モーフ ⊗ IKリンク回転量
    //   移動 = 付与親の移動量 · 付与率 + 自分の移動 + 自分の移動モーフ
    // 其中「付与親の回転量/移動量」**不是世界状态**（规范明确「親の親子変形による変形状態は付与対象外」）：
    //   - 局部付与（local）：用付与親の**局部変形量**（含它自己的付与/IK），
    //   - 否则：付与親自身也是付与ボーン → 用它保存的「付与回転量/付与移動量」（多重付与）；
    //           否则用它的 ユーザー回転⊗回転モーフ / ユーザー移動+移動モーフ，再乘它的 IK リンク回転量。
    const inheritIndex = new Int32Array(n).fill(-1);
    const inheritFlags = new Uint8Array(n);   // bit0=local / bit1=rotation / bit2=translation
    const inheritWeight = new Float32Array(n);
    let inheritCount = 0;
    for (let i = 0; i < n; i++) {
      const inh = bones[i].inherit;
      if (!inh) continue;
      inheritCount++;
      inheritIndex[i] = inh.parentIndex;
      inheritWeight[i] = num(inh.weight, 1);
      let f = 0;
      if (inh.local) f |= 1;
      if (inh.rotation) f |= 2;
      if (inh.translation) f |= 4;
      inheritFlags[i] = f;
    }

    // IK 链：每链 **最多 8 个链接**（任务上限；真实夹具最长 6，HK416 单链 2），
    // 超出的链接丢弃并计 `ikLinksClamped`（`stats.ikLinksClamped`）。
    // PMX 的 links 顺序 = 从 IK 目标骨侧到根侧（MMD 也按这个顺序逐个旋转）。
    const chains = [];
    let linksClamped = 0;
    const isIkLink = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const ik = bones[i].ik;
      if (!ik) continue;
      const target = ik.targetIndex;
      if (!(target >= 0 && target < n)) {
        this.model.warnings.push(`[pmx] IK 骨骼「${bones[i].name}」的目标索引 ${target} 越界 → 该链跳过`);
        continue;
      }
      const links = [];
      const src = Array.isArray(ik.links) ? ik.links : [];
      for (let k = 0; k < src.length; k++) {
        if (links.length >= PMX_IK_MAX_LINKS) {
          linksClamped += src.length - k;
          break;
        }
        const linkBone = src[k].boneIndex;
        if (!(linkBone >= 0 && linkBone < n)) {
          linksClamped++;
          continue;
        }
        links.push(src[k]);
        isIkLink[linkBone] = 1;
      }
      chains.push({
        index: i,
        targetIndex: target,
        loopCount: intOption(ik.loopCount, 1, 1, 1_000_000),
        limitRadian: num(ik.limitRadian, Math.PI) > 0 ? num(ik.limitRadian, Math.PI) : Math.PI,
        links,
      });
    }

    this.skeleton = {
      count: n,
      parent,
      bindPos,
      offset,
      order,
      localRot,
      localTrans: new Float32Array(n * 3),
      morphRot,
      morphTrans: new Float32Array(n * 3),
      byName,
      byNorm,
      depth,
      inheritIndex,
      inheritFlags,
      inheritWeight,
      inheritCount,
      isIkLink,
    };
    this._boneRot = new Float32Array(n * 9);
    this._boneTrans = new Float32Array(n * 3);
    this._boneSkinTrans = new Float32Array(n * 3);
    this._boneWorldQuat = new Float32Array(n * 4);
    // M5：付与量 / IK 链接旋转量 / 局部总旋转 / 「不含 IK 的局部旋转」及其世界版本
    this._boneOwnQuat = new Float32Array(n * 4);      // ユーザー回転 ⊗ 回転モーフ
    this._boneLocalQuat = new Float32Array(n * 4);    // 局部总旋转（含付与 + IK）
    this._bonePreLocalQuat = new Float32Array(n * 4); // 付与 ⊗ 自身（**不含** IK 链接旋转）
    this._bonePreWorldQuat = new Float32Array(n * 4); // 父世界 ⊗ 上面这个（IK 轴换算用）
    this._boneInheritRot = new Float32Array(n * 4);   // 保存的「付与回転量」（多重付与用）
    this._boneInheritTrans = new Float32Array(n * 3); // 保存的「付与移動量」
    this._ikRot = new Float32Array(n * 4);            // IK 链接旋转量（每帧解算前清零）
    for (let i = 0; i < n; i++) {
      this._boneOwnQuat[i * 4 + 3] = 1;
      this._boneLocalQuat[i * 4 + 3] = 1;
      this._bonePreLocalQuat[i * 4 + 3] = 1;
      this._bonePreWorldQuat[i * 4 + 3] = 1;
      this._boneInheritRot[i * 4 + 3] = 1;
      this._ikRot[i * 4 + 3] = 1;
    }
    // IK 解算的临时缓冲（每实例一份，CCD 每步复用 → 热路径零分配）
    this._ikScratchA = new Float64Array(4);
    this._ikScratchB = new Float64Array(4);
    this._ikScratchC = new Float64Array(4);
    this._ikQuat = new Float64Array(4);
    this._ikEuler = new Float64Array(3);
    this._ikAxis = new Float64Array(3);
    this._ikPathScratch = [];
    this._ikChains = chains;
    this.stats.inheritBones = inheritCount;
    this.stats.ikChains = chains.length;
    this.stats.ikLinks = chains.reduce((sum, c) => sum + c.links.length, 0);
    this.stats.ikLinksClamped = linksClamped;
    this._ikIterations = 0;
    this._ikSolved = 0;
    this._ikUnsolved = 0;
    // 骨骼数是 0 时也要有合法的世界矩阵：让蒙皮退化成恒等（顶点不动）
    this._poseDirty = false;
  }

  /**
   * 预分配 morph 运行时状态：
   *  - 顶点 morph 的累加缓冲 `morphDelta`（3n）；
   *  - 材质 morph 需要「原始 diffuse」才能 clear 后还原；
   *  - 名字索引（`applyMorph('あ')` 直接用名字）。
   *
   * 另外按名字建「口型」候选表：MMD 的母音口型通常叫「あ」「い」「う」「え」「お」，
   * 组 morph 常叫「まばたき」「笑い」。口径写进 docs/PMX_RUNTIME.md §11。
   */
  _prepareMorphs() {
    const doc = this.model;
    const morphs = doc.morphs;
    const count = morphs.length;
    const byName = new Map();
    const byNorm = new Map();
    for (let i = 0; i < count; i++) {
      const m = morphs[i];
      if (!byName.has(m.name)) byName.set(m.name, i);
      if (m.nameEn && !byName.has(m.nameEn)) byName.set(m.nameEn, i);
      const norm = normName(m.name);
      if (norm && !byNorm.has(norm)) byNorm.set(norm, i);
      const normEn = normName(m.nameEn);
      if (normEn && !byNorm.has(normEn)) byNorm.set(normEn, i);
    }
    const materialCount = doc.materials.length;
    // ── 材质运行时状态（材质 morph 的 28 字段基准 + 当前值）──
    //   base：load 时的材质快照（含 PMX 材质结构体里没有的 3 组 tint = 1,1,1,1）
    //   cur ：morph 重建时从 base 复位、逐个 morph 累加，最后写回 material 对象
    const stride = PMX_MATERIAL_MORPH_LAYOUT.stride;
    const baseMaterial = new Float32Array(materialCount * stride);
    const curMaterial = new Float32Array(materialCount * stride);
    for (let i = 0; i < materialCount; i++) {
      const material = doc.materials[i];
      const b = i * stride;
      const diffuse = material.diffuse;
      for (let c = 0; c < 4; c++) baseMaterial[b + PMX_MATERIAL_MORPH_LAYOUT.diffuse + c] = num(diffuse[c], c === 3 ? 1 : 0);
      for (let c = 0; c < 3; c++) {
        baseMaterial[b + PMX_MATERIAL_MORPH_LAYOUT.specular + c] = num(material.specular && material.specular[c], 0);
        baseMaterial[b + PMX_MATERIAL_MORPH_LAYOUT.ambient + c] = num(material.ambient && material.ambient[c], 1);
      }
      baseMaterial[b + PMX_MATERIAL_MORPH_LAYOUT.specularPower] = num(material.specularPower, 0);
      for (let c = 0; c < 4; c++) baseMaterial[b + PMX_MATERIAL_MORPH_LAYOUT.edgeColor + c] = num(material.edgeColor && material.edgeColor[c], c === 3 ? 1 : 0);
      baseMaterial[b + PMX_MATERIAL_MORPH_LAYOUT.edgeSize] = num(material.edgeSize, 0);
      for (const group of ['textureTint', 'sphereTint', 'toonTint']) {
        const at = b + PMX_MATERIAL_MORPH_LAYOUT[group];
        baseMaterial[at] = 1; baseMaterial[at + 1] = 1; baseMaterial[at + 2] = 1; baseMaterial[at + 3] = 1;
      }
      // 运行时字段（材质对象上新增；不污染解析结果结构，只是 morph/显隐的运行时视图）
      material.textureTint = [1, 1, 1, 1];
      material.sphereTint = [1, 1, 1, 1];
      material.toonTint = [1, 1, 1, 1];
      material.visible = material.visible !== false;   // 用户显隐（setMaterialVisible）
      material.effectiveAlpha = clamp01(baseMaterial[b + 3]);
    }
    curMaterial.set(baseMaterial);
    this.morphState = {
      count,
      weights: new Float32Array(count),
      byName,
      byNorm,
      inPath: new Uint8Array(count),
      materialCount,
      materialStride: stride,
      baseMaterial,
      curMaterial,
      // 兼容旧字段（M2 的测试按 4 通道看 diffuse 基准）
      baseDiffuse: (() => {
        const out = new Float32Array(materialCount * 4);
        for (let i = 0; i < materialCount; i++) {
          for (let c = 0; c < 4; c++) out[i * 4 + c] = baseMaterial[i * stride + c];
        }
        return out;
      })(),
    };
    const vc = doc.vertexCount;
    this._skinBuffer = {
      positions: new Float32Array(vc * 3),
      normals: new Float32Array(vc * 3),
      morphDelta: new Float32Array(vc * 3),
    };
    // 初值 = 绑定姿势本身（PMX 的顶点已经是绑定姿势）。这样「还没摆过姿势」时
    // getSkinnedPositions() 也直接等于原模型，而不是一片 0。
    this._skinBuffer.positions.set(doc.positions);
    this._skinBuffer.normals.set(doc.normals);
    this._qScratch = new Float64Array(4);
    this._qScratch2 = new Float64Array(4);
    this._mat3Scratch = new Float64Array(9);
  }

  /**
   * **M4：构造刚体/关节物理求解器**（`load()` 时一次；之后每帧只跑 `step()`）。
   *
   * 绑定接口直接指向 M2 的运行时缓冲（零拷贝、零分配）：
   *  - `worldPos = _boneTrans` / `worldQuat = _boneWorldQuat` 是 FK 输出，物理只读；
   *  - `ensurePose = _evaluateBones`：物理步进前先跑一遍 FK（清掉上一帧的物理覆盖）；
   *  - 物理结果写进 `physics.pose`（骨骼世界位姿覆盖），`_evaluateBones()` 看到
   *    `pose.flags[bone] === 1` 就直接采用，从而实现「物理覆盖受刚体影响的骨骼」。
   *
   * **默认关闭**：M1~M3 的既有行为（绑定姿势/蒙皮/morph/VMD）逐字节不变；
   *  `setPhysicsEnabled(true)` 或 `new PmxAdapter({ physics: { enabled: true } })` 打开。
   */
  _preparePhysics() {
    const doc = this.model;
    const sk = this.skeleton;
    this.physics = null;
    this._physicsPose = null;
    this._physicsBinding = null;
    this.physicsEnabled = false;
    this._physicsStepped = false;
    this.stats.physicsBodies = 0;
    this.stats.physicsJoints = 0;
    this.stats.physicsEnabled = false;
    if (!doc || !sk || sk.count === 0) return;
    const opts = this.options.physics && typeof this.options.physics === 'object' ? this.options.physics : null;
    const options = opts ? { ...opts } : {};
    const enable = options.enabled === true;
    options.enabled = enable;
    const binding = {
      boneCount: sk.count,
      parent: sk.parent,
      bindPos: sk.bindPos,
      worldPos: this._boneTrans,
      worldQuat: this._boneWorldQuat,
      ensurePose: () => this._evaluateBones(),
    };
    this._physicsBinding = binding;
    let physics = null;
    try {
      physics = createMmdPhysics(doc.rigidBodies, doc.joints, binding, options);
    } catch (err) {
      doc.warnings.push(`[pmx] 物理初始化失败（已跳过）：${err && err.message ? err.message : err}`);
      return;
    }
    this.physics = physics;
    this.physicsEnabled = enable && physics.bodyCount > 0;
    physics.enabled = this.physicsEnabled;
    this._physicsPose = this.physicsEnabled ? physics.pose : null;
    this.stats.physicsBodies = physics.bodyCount;
    this.stats.physicsJoints = physics.jointCount;
    this.stats.physicsEnabled = this.physicsEnabled;
  }

  /** 名字归一化：忽略大小写/空白/下划线/连字符（MMD 骨骼名常有全角/半角差异） */
  _resolveName(key, count, byName, byNorm, list, nameOf, nameEnOf) {
    if (Number.isInteger(key)) return key >= 0 && key < count ? key : -1;
    if (typeof key !== 'string') return -1;
    const exact = byName.get(key);
    if (exact !== undefined) return exact;
    const norm = normName(key);
    if (!norm) return -1;
    const hit = byNorm.get(norm);
    if (hit !== undefined) return hit;
    // 兜底：包含匹配（调用方常写「腕」而不是「左腕」）。取索引最小的那根，行为确定。
    for (let i = 0; i < count; i++) {
      if (normName(nameOf(list[i])).includes(norm) || normName(nameEnOf(list[i])).includes(norm)) return i;
    }
    return -1;
  }

  /** 找骨骼（索引 / 名字 / 通用名 / 名字片段），找不到返回 null */
  findBone(key) {
    const sk = this.skeleton;
    if (!sk) return null;
    const bones = this.model.bones;
    // VMD 热路径（setBone(boneIndex, pose)）走整数索引：直接返回，别再为 _resolveName
    // 每次调用创建两个名字闭包（130 骨 × 60fps × 2 个闭包/帧会被 GC 实打实回收）。
    if (Number.isInteger(key)) return key >= 0 && key < sk.count ? bones[key] : null;
    const index = this._resolveName(key, sk.count, sk.byName, sk.byNorm, bones,
      (b) => b.name, (b) => b.nameEn);
    return index >= 0 ? bones[index] : null;
  }

  /** 找 morph（索引 / 名字 / 通用名 / 名字片段），找不到返回 null */
  findMorph(key) {
    const st = this.morphState;
    if (!st) return null;
    const morphs = this.model.morphs;
    // 同 findBone：整数 morph 索引是热路径（VMD 表情轨道每帧 applyMorph(index, w)）。
    if (Number.isInteger(key)) return key >= 0 && key < st.count ? morphs[key] : null;
    const index = this._resolveName(key, st.count, st.byName, st.byNorm, morphs,
      (m) => m.name, (m) => m.nameEn);
    return index >= 0 ? morphs[index] : null;
  }

  // ── 跨模型通用语义层（M6 / mmd-standard.js + mmd-expression.js）──────────────
  // 只加方法、不改 M1~M4 任何既有语义：findBone/findMorph 的「名字/片段」行为保持原样，
  // 下面三个入口走「语义字典 + 结构回退」，让任意模型都能被同一套驱动代码使用。

  /**
   * 语义骨解析（**任意模型**通用）。
   *
   * 接受的 key：
   *  - 语义 id：`'center'` / `'upperBody'` / `'arm.L'` / `'head'` / `'eye.R'` …
   *  - 日文标准名或别名：`'頭'` / `'上半身2'` / `'Center'` / `'左臂'` / `'wrist_L'` …
   *  - 模型实际骨名（本地名/通用名）：原样命中
   *  - 骨骼索引：原样返回
   *
   * @param {number|string} key
   * @returns {{id:string|null,baseId:string|null,side:string,index:number,name:string,
   *   nameEn:string,confidence:number,tier:'high'|'medium'|'low',via:string,rule:string}|null}
   */
  resolveBone(key) {
    if (!this.model) return null;
    // v3：有 rig.json 时语义骨表以烘焙为准（不再运行时推断）；模型实际骨名仍可直接查
    if (this._bakedRig) {
      if (Number.isInteger(key)) {
        if (key < 0 || key >= this.model.bones.length) return null;
        const bone = this.model.bones[key] || {};
        return {
          id: null, baseId: null, side: 'center', index: key,
          name: typeof bone.name === 'string' ? bone.name : '',
          nameEn: typeof bone.nameEn === 'string' ? bone.nameEn : '',
          confidence: 1, tier: 'high', via: 'index', rule: '',
        };
      }
      if (typeof key === 'string' && key) {
        const direct = this._bakedRig.map[key];
        if (direct) return direct;
        // 别名（頭 / 上半身 / Center…）先借运行时字典反查语义 id，但**只认烘焙表**里的条目：
        // 烘焙表里没有（低置信 / 未解析）→ 返回 null，不退回运行时推断。
        const runtime = resolveBoneInModel(this.model, key);
        if (runtime) {
          if (runtime.id && this._bakedRig.map[runtime.id]) return this._bakedRig.map[runtime.id];
          if (runtime.via === 'name' || runtime.via === 'index') return runtime;
        }
        return null;
      }
      return null;
    }
    return resolveBoneInModel(this.model, key);
  }

  /**
   * 表情语义分类：`{ semantic: { blink: [index...], 'mouth.a': [...], blush: [...] }, ... }`。
   * 找不到的语义组在 `unresolved`，每条命中的分数/档位在 `detail`。
   */
  resolveExpressions(options) {
    if (!this.model) return null;
    if (this._bakedExpr) return this._exprAll();
    return resolveExpressions(this.model, options);
  }

  /**
   * 归一化驱动信息（尺度/关键骨/默认振幅）。所有振幅用「模型高度百分比」表达，
   * 人形模型通用一套参数，不按模型调。
   */
  getStandardInfo() {
    if (!this.model) return null;
    if (this._bakedRig) {
      if (!this._bakedStandard) this._bakedStandard = this._buildBakedStandardInfo();
      return this._bakedStandard;
    }
    return getStandardInfo(this.model);
  }

  /**
   * 表情语义表（v3 烘焙优先）：expressions.json 里定义的组用烘焙结果，其余组回退运行时分类器。
   * 无烘焙文件时直接返回 `resolveExpressions(model)`（与原行为完全一致）。
   */
  _exprAll() {
    if (!this._bakedExpr) return resolveExpressions(this.model);
    if (this._exprMerged) return this._exprMerged;
    const baked = this._bakedExpr;
    let runtime = null;
    try {
      runtime = resolveExpressions(this.model);
    } catch (_) {
      runtime = null;
    }
    this._runtimeExpr = runtime;
    const order = this._exprGroupOrder();
    const detail = Object.create(null);
    const semantic = Object.create(null);
    for (const g of order) {
      if (baked.groups.has(g)) {
        detail[g] = baked.detail[g];
        semantic[g] = baked.semantic[g];
      } else if (runtime && runtime.detail && runtime.detail[g]) {
        detail[g] = runtime.detail[g];
        semantic[g] = runtime.semantic && runtime.semantic[g]
          ? runtime.semantic[g] : detail[g].map((e) => e.index);
      } else {
        detail[g] = [];
        semantic[g] = [];
      }
    }
    const unresolved = order.filter((g) => !semantic[g] || semantic[g].length === 0);
    const morphs = this.model && this.model.morphs ? this.model.morphs : [];
    const perMorph = [];
    for (let i = 0; i < morphs.length; i++) {
      const base = runtime && runtime.perMorph && runtime.perMorph[i]
        ? runtime.perMorph[i]
        : {
          name: morphs[i].name || '', nameEn: morphs[i].nameEn || '',
          type: morphs[i].typeName || '', panel: morphs[i].panelName || '',
        };
      const groups = [];
      if (Array.isArray(base.groups)) {
        for (const hit of base.groups) {
          if (!baked.groups.has(hit.group)) groups.push(hit);
        }
      }
      const bm = baked.perMorph[i];
      if (bm && Array.isArray(bm.groups)) {
        for (const hit of bm.groups) groups.push(hit);
      }
      perMorph.push({
        index: i, name: base.name || '', nameEn: base.nameEn || '',
        type: base.type || '', panel: base.panel || '', groups,
      });
    }
    const groupsFound = order.filter((g) => semantic[g] && semantic[g].length > 0);
    const classified = perMorph.filter((p) => p.groups.length > 0).length;
    const stats = {
      version: MMD_STANDARD_VERSION,
      morphs: morphs.length,
      classified,
      unclassified: morphs.length - classified,
      byType: runtime && runtime.stats ? { ...runtime.stats.byType } : {},
      groupsFound,
      groupsMissing: unresolved.slice(),
      hasBlink: (semantic.blink || []).length > 0 || (semantic.wink || []).length > 0,
      hasMouth: (semantic.mouth || []).length > 0 || (semantic['mouth.a'] || []).length > 0,
      hasBlush: (semantic.blush || []).length > 0,
      source: 'baked+fallback',
    };
    this._exprMerged = {
      version: MMD_STANDARD_VERSION,
      source: 'baked+fallback',
      semantic,
      detail,
      unresolved,
      perMorph,
      stats,
    };
    return this._exprMerged;
  }

  /** 表情组遍历顺序：运行时 21 组在前，烘焙里多出来的组追加在后 */
  _exprGroupOrder() {
    const order = [];
    for (const g of EXPRESSION_GROUPS) order.push(g);
    if (this._bakedExpr) {
      for (const g of Object.keys(this._bakedExpr.detail)) {
        if (!order.includes(g)) order.push(g);
      }
    }
    return order;
  }

  /** 烘焙 rig.json → getStandardInfo() 同形状对象（真实高度 / 语义骨 / 覆盖率；跳过运行时推断） */
  _buildBakedStandardInfo() {
    const baked = this._bakedRig;
    const doc = this.model;
    const structure = buildStructure(doc);
    const height = baked.height > 0 ? baked.height : structure.meshHeight;
    const boneLengths = new Float32Array(structure.count);
    for (let i = 0; i < structure.count; i++) {
      const p = structure.parent[i];
      if (p < 0) {
        boneLengths[i] = 0;
        continue;
      }
      boneLengths[i] = Math.hypot(
        structure.px[i] - structure.px[p],
        structure.py[i] - structure.py[p],
        structure.pz[i] - structure.pz[p],
      );
    }
    const mb = structure.meshBounds;
    const bb = structure.boneBounds;
    const keyBones = Object.create(null);
    for (const id of KEY_SEMANTICS) {
      const entry = baked.map[id];
      keyBones[id] = entry ? {
        index: entry.index, name: entry.name, confidence: entry.confidence,
        tier: entry.tier, via: entry.via,
      } : null;
    }
    const defaults = {
      ...STANDARD_MOTION_DEFAULTS,
      breathing: { ...STANDARD_MOTION_DEFAULTS.breathing },
      sway: { ...STANDARD_MOTION_DEFAULTS.sway },
      headMotion: { ...STANDARD_MOTION_DEFAULTS.headMotion },
      blink: { ...STANDARD_MOTION_DEFAULTS.blink },
      mouth: { ...STANDARD_MOTION_DEFAULTS.mouth },
    };
    const amps = baked.amplitudes || {};
    if (Number.isFinite(amps.breath) && amps.breath > 0) {
      defaults.breathing.centerLiftPercent = amps.breath * 100;
    }
    if (Number.isFinite(amps.sway) && amps.sway > 0) {
      defaults.sway.centerShiftPercent = amps.sway * 100;
    }
    if (Number.isFinite(amps.headBob) && amps.headBob > 0) {
      defaults.breathing.headBobPercent = amps.headBob * 100;
    }
    const keyMissing = [];
    let keyHits = 0;
    for (const id of KEY_SEMANTICS) {
      if (baked.map[id]) keyHits++;
      else keyMissing.push(id);
    }
    let resolved = 0;
    const byVia = Object.create(null);
    for (const id of ALL_SEMANTIC_IDS) {
      if (baked.map[id]) {
        resolved++;
        const via = baked.map[id].via;
        byVia[via] = (byVia[via] || 0) + 1;
      }
    }
    const targets = ALL_SEMANTIC_IDS.length;
    return {
      version: MMD_STANDARD_VERSION,
      source: 'baked-rig',
      bakedVersion: baked.version,
      height,
      meshHeight: structure.meshHeight,
      boneHeight: structure.heightBone,
      modelScale: height / 20,
      unitsPerPercent: height / 100,
      unitHeight: 20,
      bounds: {
        min: [mb.minX, mb.minY, mb.minZ],
        max: [mb.maxX, mb.maxY, mb.maxZ],
        size: [mb.maxX - mb.minX, mb.maxY - mb.minY, mb.maxZ - mb.minZ],
        center: [(mb.minX + mb.maxX) / 2, (mb.minY + mb.maxY) / 2, (mb.minZ + mb.maxZ) / 2],
      },
      boneBounds: bb,
      meshBounds: mb,
      boneLengths,
      boneCount: structure.count,
      defaults,
      keyBones,
      coverage: {
        keyHits,
        keyTotal: KEY_SEMANTICS.length,
        keyRate: KEY_SEMANTICS.length > 0 ? keyHits / KEY_SEMANTICS.length : 0,
        keyMissing,
        semanticsResolved: resolved,
        semanticsTargets: targets,
        semanticsRate: targets > 0 ? resolved / targets : 0,
        byVia,
        source: 'baked-rig',
      },
    };
  }

  /** 当前适配器使用的语义字典版本（写进日志/report 用） */
  get standardVersion() {
    return MMD_STANDARD_VERSION;
  }

  // ─────────────────── M6：表情 API（材质 / 组合 morph）───────────────────

  /**
   * 解析表情名 → morph（**5 级解析**，语义表全部来自 `mmd-expression.js`）。
   *
   * | 优先级 | 输入示例 | 走什么 |
   * |---|---|---|
   * | ① | `'smile'` + 卡片 `expressions: { smile: '笑い' }` | 卡片 manifest 映射（精确 → 归一化） |
   * | ② | `'blush'` / `'mouth.a'` / `'blink'` | 语义组 id（`EXPRESSION_GROUPS`） |
   * | ③ | `'テレ0'` / `'あ'` / `'照れ_mat'` | morph **实际名**（本地名、通用名精确命中） |
   * | ④ | `'照れ'` / `'Blush'` / `'脸红'` / `'びっくり'` | 别名 → 语义组（借 mmd-expression 的 21 组别名表） |
   * | ⑤ | `'瞬き'` / `'blink2'` | morph 名归一化 / 片段兜底（同 `findMorph`） |
   *
   * ② 在 ③ 之前是刻意的：morph 的通用名经常就叫 `blush`/`smile`，用户写组名时想要的是**组语义**
   * （inverse 偏好 + 置信度）；而 `照れ消` 这种**不是组名**的具体名字会落到 ③ 按名字命中，
   * 不会被「照れ消 → blush 组 → 照れ」的语义归并改写。
   *
   * @param {number|string} name
   * @returns {{index:number,group:string|null,name:string,nameEn:string,type:string,panel:string,
   *   tier:string,score:number,inverse:boolean,via:string,candidates:number}|null}
   */
  resolveExpressionName(name) {
    const doc = this.model;
    const st = this.morphState;
    if (!doc || !st) return null;
    if (Number.isInteger(name)) {
      if (!(name >= 0 && name < st.count)) return null;
      return this._expressionEntry(name, null, 'index', 0, false, 1);
    }
    if (typeof name !== 'string') return null;
    const key = name.trim();
    if (!key) return null;
    // ① 卡片 manifest：`expressions: { smile: '笑い', blush: '照れ' }`
    const aliases = this._expressionAliases;
    if (aliases && aliases.size) {
      const hit = aliases.get(key) || aliases.get(normalizeText(key));
      if (hit) return this._expressionEntry(hit.index, hit.key, 'manifest', 1, false, 1);
    }
    // ② 语义组 id（`blush` / `mouth.a` / `smile` …）—— 放在名字之前：
    //    morph 的**通用名**经常就叫 `blush`/`smile`，用户写组名时想要的是组语义
    //    （带 inverse 偏好与置信度），而不是「恰好同名的那个 morph」。
    if (this._exprGroupOrder().includes(key) || key === 'eyeOther') {
      const fromGroup = this._expressionFromGroup(key, 'semantic');
      if (fromGroup) return fromGroup;
    }
    // ③ morph 实际名（本地名 / 通用名精确命中）
    const exact = st.byName.get(key);
    if (exact !== undefined) return this._expressionEntry(exact, null, 'morph', 0, false, 1);
    // ④ 别名 → 语义组（照れ / Blush / 脸红 → blush）
    const aliasHit = semanticGroupOfAlias(key);
    if (aliasHit) {
      const fromAlias = this._expressionFromGroup(aliasHit.group, 'alias');
      if (fromAlias) {
        fromAlias.via = `${aliasHit.via} → ${fromAlias.via}`;
        return fromAlias;
      }
    }
    // ⑤ morph 名归一化 / 片段兜底
    const index = this._resolveName(key, st.count, st.byName, st.byNorm, doc.morphs,
      (m) => m.name, (m) => m.nameEn);
    if (index >= 0) return this._expressionEntry(index, null, 'morph-fuzzy', 0, false, 1);
    return null;
  }

  /** 组装一条表情解析结果（内部；`group` 为 null 表示按 morph 名直接命中） */
  _expressionEntry(index, group, via, score, inverse, candidates, tierHint) {
    const doc = this.model;
    const morph = doc && doc.morphs ? doc.morphs[index] : null;
    if (!morph) return null;
    // 语义组命中时用 mmd-expression 的分数/档位（含 inverse），否则按「显式名字」算 high
    if (group) {
      const all = this._exprAll();
      const detail = all.detail[group] || [];
      const entry = detail.find((d) => d.index === index && d.inverse === inverse) || null;
      if (entry) {
        return {
          index,
          group,
          name: entry.name,
          nameEn: entry.nameEn,
          type: entry.type,
          panel: entry.panel,
          tier: entry.tier,
          score: entry.score,
          inverse: entry.inverse === true,
          via,
          candidates: detail.length,
        };
      }
    }
    return {
      index,
      group: group || null,
      name: morph.name,
      nameEn: morph.nameEn,
      type: morph.typeName,
      panel: morph.panelName,
      tier: tierHint || 'high',
      score,
      inverse: inverse === true || this._morphInverse(index),
      via,
      candidates: candidates || 1,
    };
  }

  /**
   * 该 morph 是否被 `mmd-expression` 标注为 inverse（`照れ消`/`髪影消`/`瞳透過` 这类
   * 「把表情擦掉」的 morph）。按名字直接命中时也要能报出来（UI 标注「反向」用）。
   */
  _morphInverse(index) {
    const doc = this.model;
    if (!doc) return false;
    const all = this._exprAll();
    const per = all.perMorph && all.perMorph[index];
    if (!per || !per.groups) return false;
    return per.groups.some((g) => g.inverse === true);
  }

  /** 从语义组里挑「首选 morph」：**优先非 inverse**（`照れ消` 这类是反向 morph） */
  _expressionFromGroup(group, via) {
    const doc = this.model;
    if (!doc) return null;
    const all = this._exprAll();
    const detail = (all.detail && all.detail[group]) || [];
    if (!detail.length) return null;
    const entry = detail.find((d) => d.inverse !== true) || detail[0];
    return this._expressionEntry(entry.index, group, via, entry.score, entry.inverse === true, detail.length);
  }

  /**
   * 设置表情（**绝对权重**，重复设置同一个是覆盖，不是叠加）。
   *
   * 组合 morph（group）里的材质 morph / 顶点 morph 由 `_rebuildMorphs()` 递归展开
   * —— 所以「照れ」是材质 morph 时改的是腮红材质 alpha，是顶点 morph 时改的是腮红顶点，
   * 对调用方**没有区别**。
   *
   * 低置信（`tier === 'low'`，分数 < 0.6）的**语义组**默认不生效（`stats.expressionsSkippedLow++`），
   * 因为那是结构猜测；显式写 morph 名（第 ② 级解析）永远生效。
   *
   * **权重方向**：和 MMD 表情面板一致，用户给的 weight 原样写进 morph（不做负号翻转）。
   * `inverse`（`照れ消`/`髪影消` 这类「把表情擦掉」的 morph）只作为**选主 morph 时的偏好**
   * 与返回值里的标注：语义组解析时优先挑非 inverse 的那条。
   *
   * @param {number|string} name 语义组 / 别名 / morph 名 / 卡片映射键
   * @param {number} [weight=1] 0~1（越界按 0/1 截断）
   * @param {{allowLow?:boolean}} [options]
   * @returns {boolean} 是否真的设置了（没解析到 / 低置信被跳过 → false）
   */
  setExpression(name, weight = 1, options = {}) {
    const st = this.morphState;
    if (!this.model || !st) return false;
    const w = clamp01(Number.isFinite(weight) ? weight : 0);
    const resolved = this.resolveExpressionName(name);
    if (!resolved) {
      this.stats.expressionsMissed++;
      this._lastExpression = { requested: name, applied: false, reason: 'unresolved' };
      return false;
    }
    const allowLow = (options && options.allowLow === true) || this.expressionAllowLow === true;
    if (!expressionAllowed(resolved, allowLow)) {
      this.stats.expressionsSkippedLow++;
      this._lastExpression = { ...resolved, requested: name, applied: false, reason: 'low-confidence' };
      return false;
    }
    if (st.weights[resolved.index] !== w) {
      st.weights[resolved.index] = w;
      this._rebuildMorphs();
    }
    this._expressionApplied.add(resolved.index);
    this.stats.expressionsApplied++;
    this._lastExpression = { ...resolved, requested: name, weight: w, applied: true };
    return true;
  }

  /**
   * 复位表情：不带参数 → 清掉**所有由 setExpression 设置的** morph 权重；
   * 带参数 → 只清那一个。**不动** `applyMorph()` 直接写进去的其它 morph。
   *
   * @param {number|string} [name]
   * @returns {boolean}
   */
  resetExpression(name) {
    const st = this.morphState;
    if (!this.model || !st) return false;
    this.stats.expressionResets++;
    if (name === undefined || name === null) {
      let changed = false;
      for (const index of this._expressionApplied) {
        if (st.weights[index] !== 0) {
          st.weights[index] = 0;
          changed = true;
        }
      }
      this._expressionApplied.clear();
      this._lastExpression = null;
      if (changed) this._rebuildMorphs();
      return true;
    }
    const resolved = this.resolveExpressionName(name);
    if (!resolved) return false;
    const changed = st.weights[resolved.index] !== 0;
    if (changed) {
      st.weights[resolved.index] = 0;
      this._rebuildMorphs();
    }
    this._expressionApplied.delete(resolved.index);
    return true;
  }

  /**
   * 列出该模型**可用**的表情（语义组 × morph，名称 + 类型 + 档位 + 当前权重）。
   *
   * 供卡片/UI 选表情用；顺序 = `mmd-expression.js` 的 21 个语义组 + 组内按分数降序。
   *
   * @returns {Array<{group:string,index:number,name:string,nameEn:string,type:string,panel:string,
   *   score:number,tier:string,inverse:boolean,applied:boolean,weight:number}>}
   */
  listExpressions() {
    const doc = this.model;
    const st = this.morphState;
    if (!doc) return [];
    const all = this._exprAll();
    const out = [];
    for (const group of this._exprGroupOrder()) {
      const detail = (all.detail && all.detail[group]) || [];
      for (const entry of detail) {
        const weight = st ? st.weights[entry.index] || 0 : 0;
        out.push({
          group,
          index: entry.index,
          name: entry.name,
          nameEn: entry.nameEn,
          type: entry.type,
          panel: entry.panel,
          score: entry.score,
          tier: entry.tier,
          inverse: entry.inverse === true,
          applied: weight !== 0,
          weight,
        });
      }
    }
    return out;
  }

  /** 表情摘要（每个语义组的首选项 + 缺失组；UI/report 用，冷路径） */
  getExpressionSummary() {
    const doc = this.model;
    if (!doc) return null;
    const all = this._exprAll();
    const groups = Object.create(null);
    for (const group of this._exprGroupOrder()) {
      const detail = (all.detail && all.detail[group]) || [];
      const first = detail.find((d) => d.inverse !== true) || detail[0] || null;
      groups[group] = first
        ? {
          index: first.index,
          name: first.name,
          type: first.type,
          tier: first.tier,
          score: first.score,
          inverse: first.inverse === true,
          count: detail.length,
        }
        : null;
    }
    return {
      version: all.version,
      morphs: all.stats ? all.stats.morphs : doc.morphs.length,
      groups,
      missing: (all.unresolved || []).slice(),
      aliases: this._expressionAliases ? [...this._expressionAliases.keys()] : [],
    };
  }

  /**
   * 卡片 manifest 的 `expressions: { smile: '笑い', blush: '照れ' }` 映射。
   *
   * 键 = 调用 `setExpression(key)` 时用的名字；值 = 该模型里的 morph 名（本地名/通用名/片段）。
   * 没匹配到的键会写进 `model.warnings` 并计入返回值的 `missing`。
   *
   * @param {Record<string,string|number>} map
   * @returns {{mapped: Record<string,{index:number,name:string}>, missing: string[]}}
   */
  configureExpressions(map) {
    const doc = this.model;
    const st = this.morphState;
    const mapped = Object.create(null);
    const missing = [];
    if (!doc || !st || !map || typeof map !== 'object') return { mapped, missing };
    if (!this._expressionAliases) this._expressionAliases = new Map();
    for (const [key, target] of Object.entries(map)) {
      if (typeof key !== 'string' || !key) continue;
      let index = -1;
      if (Number.isInteger(target)) index = target >= 0 && target < st.count ? target : -1;
      else if (typeof target === 'string' && target) {
        index = this._resolveName(target, st.count, st.byName, st.byNorm, doc.morphs,
          (m) => m.name, (m) => m.nameEn);
      }
      if (index < 0) {
        missing.push(key);
        continue;
      }
      this._expressionAliases.set(key, { key, index });
      const normKey = normalizeText(key);
      if (normKey && normKey !== key) this._expressionAliases.set(normKey, { key, index });
      mapped[key] = { index, name: doc.morphs[index].name };
    }
    if (missing.length) {
      const msg = `[pmx] 卡片 expressions 映射里这些键没找到 morph：${missing.join('、')}`;
      if (!doc.warnings.includes(msg)) doc.warnings.push(msg);
    }
    return { mapped, missing };
  }

  // ─────────────────────── 语义情绪 setEmotion（2026-12-17，对齐 Live2D）───────────────────────

  /** 归零情绪运行态与已编译计划（构造/load/dispose 用；不改 morphState 的当前权重） */
  _resetEmotionState() {
    const E = this._emotion;
    if (!E) return;
    E.plans = null;
    E.current = 'neutral';
    E.requested = 'neutral';
    E.plan = null;
    E.weight = 0;
    E.target = 0;
    E.holdSec = 0;
    E.holdRemaining = 0;
    E.smoothSec = this._emotionConfig ? this._emotionConfig.smoothSec : 0.22;
    E.appliedCount = 0;
    E.revertedDirty = false;
  }

  /** 惰性编译 9 个语义情绪的 morph 组合（优先用合并后的语义组：烘焙 + 运行时回退） */
  _ensureEmotionPlans() {
    const E = this._emotion;
    if (E.plans) return E.plans;
    const plans = Object.create(null);
    if (this.model && this.morphState) {
      let all = null;
      try { all = this._exprAll(); } catch (_) { all = null; }
      for (const name of MMD_EMOTIONS) plans[name] = buildEmotionPlan(all, name);
    }
    E.plans = plans;
    return plans;
  }

  /**
   * 把上一帧情绪叠加到 morph 权重上的贡献**撤回**（在下一帧的 idle/VMD/apply 写入基权重之前调用）。
   * 只做减法、不立刻重建；后续的 `applyMorphWeights()` 或 `_applyEmotionFrame()` 会统一 `_rebuildMorphs()`。
   * 这样情绪组合即使与 idle 的 blink/口型轨道共用同一个 morph，也不会把基权重当成情绪权重一起清掉。
   */
  _revertEmotionWeights() {
    const E = this._emotion;
    const st = this.morphState;
    if (!E || !st || E.appliedCount <= 0) return;
    let changed = false;
    for (let i = 0; i < E.appliedCount; i++) {
      const idx = E.appliedIndices[i];
      if (!(idx >= 0 && idx < st.count)) continue;
      let w = clamp(st.weights[idx] - E.appliedWeights[i], 0, 1);
      // 浮点回减残差（~1e-9）归零，避免衰减结束后还留一个「激活」的 morph 需要重建
      if (w < 1e-6) w = 0;
      if (st.weights[idx] !== w) {
        st.weights[idx] = w;
        changed = true;
      }
    }
    E.appliedCount = 0;
    if (changed) E.revertedDirty = true;
  }

  /**
   * 每帧推进情绪状态：保持倒计时 → 目标衰减 → 指数平滑 → 与基权重相加写回。
   * 热路径：只读计划数组 + 复用 `_emotion.entries`，不 new 对象/数组/闭包。
   */
  _applyEmotionFrame(dtSeconds) {
    const E = this._emotion;
    const st = this.morphState;
    if (!E || !st) return false;
    if (!E.plan && E.weight <= 0) {
      if (E.revertedDirty) {
        this._rebuildMorphs();
        E.revertedDirty = false;
      }
      return false;
    }
    const dt = clamp(num(dtSeconds, 0), 0, 0.25);
    // 1) 保持时间到点 → target=0（随后按 smoothSec 平滑淡出）
    if (E.holdRemaining > 0) {
      E.holdRemaining -= dt;
      if (E.holdRemaining <= 0) {
        E.holdRemaining = 0;
        if (E.target > 0) {
          E.target = 0;
          this.stats.emotionDecays++;
        }
      }
    }
    // 2) 标量权重指数平滑（时间常数 smoothSec；dt 小时近似线性，切换不跳变）
    const smooth = clamp(num(E.smoothSec, 0.22), 0.02, 5);
    const k = dt > 0 ? 1 - Math.exp(-dt / smooth) : 1;
    const target = clamp01(num(E.target, 0));
    if (E.weight !== target) {
      E.weight += (target - E.weight) * k;
      if (Math.abs(target - E.weight) < 5e-4) E.weight = target;
    }
    E.weight = clamp01(E.weight);
    const plan = E.plan;
    if (plan && plan.entries.length > 0 && E.weight > 5e-4) {
      const entries = plan.entries;
      const maxN = Math.min(entries.length, E.entries.length);
      let count = 0;
      for (let i = 0; i < maxN; i++) {
        const p = entries[i];
        const idx = p.index;
        if (!(idx >= 0 && idx < st.count)) continue;
        const contrib = clamp01(E.weight * p.weight);
        const finalW = clamp01(st.weights[idx] + contrib);
        E.entries[count][0] = idx;
        E.entries[count][1] = finalW;
        E.appliedIndices[count] = idx;
        E.appliedWeights[count] = contrib;
        count++;
      }
      E.appliedCount = count;
      const written = count > 0 ? this.applyMorphWeights(E.entries, count) : 0;
      this.stats.emotionMorphWrites += written;
      if (E.revertedDirty && written === 0) this._rebuildMorphs();
      E.revertedDirty = false;
      return count > 0;
    }
    if (E.revertedDirty) {
      this._rebuildMorphs();
      E.revertedDirty = false;
    }
    if (E.plan && E.weight <= 5e-4) {
      E.plan = null;
      E.appliedCount = 0;
      if (E.target <= 0) E.current = 'neutral';
    }
    return false;
  }

  /**
   * **语义情绪**（PMX 侧，对齐 Live2D `setEmotion`）。
   *
   * - `name`：neutral / happy / angry / sad / surprised / blush / tear / blink / smile（认别名：
   *   shy→blush、joy→happy、笑顔→happy、照れ→blush、惊讶→surprised…）；
   * - `weight`：0..1 目标权重（默认 1；0 等价 neutral）；
   * - `holdSecOrOptions`：第三参可直接传保持秒数（`holdSec`），也可传 `{ holdSec, smoothSec }`；
   *   省略用构造参数 `emotion.holdSec`（默认 3s）；`0` = 不自动衰减；
   * - 映射：`mmd-expression.js` 的语义组 → 多 morph 组合（每个面板首选项 + 左右镜像对）；例如
   *   smile = 眼睛笑 + 口角笑 + 眉毛笑 + 淡腮红；surprised = 睁眼 + 张嘴；angry = 眼 + 眉；
   *   sad = 眉 + 眼 + 口角下撇 + 左右成对；
   * - 平滑：切换/衰减按 `smoothSec` 指数过渡；保持到期后自动淡回 neutral；
   * - 无 morph：返回 false、`stats.emotionSkipped++`，保持原状不抛错；未知名字：`stats.emotionMissed++`。
   *
   * @param {string} name
   * @param {number} [weight=1]
   * @param {number|{holdSec?:number,smoothSec?:number}} [holdSecOrOptions]
   * @returns {boolean} 是否接受（neutral 永远 true；无映射/未加载/未知名字 false）
   */
  setEmotion(name, weight = 1, holdSecOrOptions = undefined) {
    if (!this.model || !this.morphState || this.disposed) {
      this.stats.emotionMissed++;
      return false;
    }
    const canonical = normalizeMmdEmotion(name);
    if (!canonical) {
      this.stats.emotionMissed++;
      return false;
    }
    const plans = this._ensureEmotionPlans();
    const plan = plans[canonical] || null;
    const w = clamp01(num(weight, 1));
    const E = this._emotion;
    if (canonical === 'neutral' || w <= 0) {
      E.requested = 'neutral';
      E.target = 0;
      E.holdRemaining = 0;
      this.stats.emotionCleared++;
      return true;
    }
    if (!plan || !plan.available) {
      this.stats.emotionSkipped++;
      return false;
    }
    let hold = this._emotionConfig.holdSec;
    let smooth = this._emotionConfig.smoothSec;
    if (typeof holdSecOrOptions === 'number' && Number.isFinite(holdSecOrOptions)) {
      hold = holdSecOrOptions;
    } else if (holdSecOrOptions && typeof holdSecOrOptions === 'object') {
      if (holdSecOrOptions.holdSec !== undefined) hold = num(holdSecOrOptions.holdSec, hold);
      if (holdSecOrOptions.smoothSec !== undefined) smooth = num(holdSecOrOptions.smoothSec, smooth);
    }
    hold = clamp(hold, 0, 600);
    smooth = clamp(smooth, 0.02, 5);
    if (E.plan !== plan) E.weight = 0;  // 换表情从基权重淡入，避免上一张表情直接跳成新表情
    E.current = canonical;
    E.requested = canonical;
    E.plan = plan;
    E.target = w;
    E.holdSec = hold;
    E.holdRemaining = hold;
    E.smoothSec = smooth;
    this.stats.emotionChanges++;
    return true;
  }

  /** 清除当前情绪（等价 `setEmotion('neutral')`，按 smoothSec 淡出） */
  clearEmotion() {
    return this.setEmotion('neutral');
  }

  /**
   * 列出 9 个语义情绪在本模型上的可用情况（冷路径）。
   * 每项：`{ name, available, groups, missingGroups, morphs:[{index,group,weight,panel,morphName,nameEn}], active, weight }`。
   */
  listEmotions() {
    const plans = this.model && this.morphState ? this._ensureEmotionPlans() : null;
    const E = this._emotion;
    const out = [];
    for (const name of MMD_EMOTIONS) {
      const plan = plans ? plans[name] : null;
      const active = E.current === name && E.weight > 0;
      out.push({
        name,
        available: !!(plan && plan.available),
        groups: plan ? plan.groups.map((g) => ({ ...g })) : [],
        missingGroups: plan ? plan.missingGroups.slice() : [],
        morphs: plan ? plan.entries.map((e) => ({
          index: e.index, group: e.group, weight: e.weight, panel: e.panel,
          morphName: e.morphName, nameEn: e.nameEn,
        })) : [],
        active,
        weight: active ? Math.round(E.weight * 1000) / 1000 : 0,
      });
    }
    return out;
  }

  /** 情绪状态快照（HUD / 测试 / 宿主排障用；冷路径） */
  getEmotionInfo() {
    const E = this._emotion;
    const plan = E.plan;
    const r3 = (v) => Math.round((Number.isFinite(v) ? v : 0) * 1000) / 1000;
    return {
      version: '1.0.0',
      loaded: this.loaded === true,
      names: MMD_EMOTIONS.slice(),
      current: E.current,
      requested: E.requested,
      weight: r3(E.weight),
      targetWeight: r3(E.target),
      holdSec: r3(E.holdSec),
      holdRemainingSec: r3(E.holdRemaining),
      smoothSec: E.smoothSec,
      defaultHoldSec: this._emotionConfig.holdSec,
      plan: plan
        ? {
          name: plan.name,
          entries: plan.entries.map((e) => ({
            index: e.index, group: e.group, weight: e.weight, panel: e.panel,
            morphName: e.morphName, nameEn: e.nameEn,
          })),
          groups: plan.groups.map((g) => ({ ...g })),
          missingGroups: plan.missingGroups.slice(),
        }
        : null,
      stats: {
        changes: this.stats.emotionChanges,
        cleared: this.stats.emotionCleared,
        skipped: this.stats.emotionSkipped,
        missed: this.stats.emotionMissed,
        decays: this.stats.emotionDecays,
        morphWrites: this.stats.emotionMorphWrites,
      },
    };
  }

  /**
   * 设置骨骼姿势（**绝对**值，不是增量）。
   *
   * @param {number|string} key 骨骼索引 / 名字（本地名或通用名，可只写片段）
   * @param {{rotation?:number[], translation?:number[], rotationEuler?:number[]}} pose
   *   - `rotation`：四元数 `[x,y,z,w]`；写 3 个分量时按**欧拉角（度）**处理（方便手写）；
   *   - `translation`：相对父骨骼的位移（MMD 的骨骼移动通道同口径）；
   *   - `rotationEuler`：显式欧拉角（度）。
   * @returns {boolean} 骨骼是否存在
   */
  setBone(key, pose) {
    const bone = this.findBone(key);
    if (!bone) return false;
    const sk = this.skeleton;
    // 热路径（VMD 播放器默认 fastPath:false）：每帧每根已映射骨都会进这里。
    // 写进构造时分配的 scratch，不 new 数组（旧实现 parseRotationInput 每次 2 个短命数组）。
    const q = this._boneInputQuat;
    if (parseRotationInputInto(pose && (pose.rotationEuler || pose.rotation), q)) {
      const i = bone.index * 4;
      sk.localRot[i] = q[0];
      sk.localRot[i + 1] = q[1];
      sk.localRot[i + 2] = q[2];
      sk.localRot[i + 3] = q[3];
    }
    const t = pose && pose.translation;
    if (t && (Array.isArray(t) || ArrayBuffer.isView(t)) && t.length >= 3) {
      const i = bone.index * 3;
      sk.localTrans[i] = num(t[0]);
      sk.localTrans[i + 1] = num(t[1]);
      sk.localTrans[i + 2] = num(t[2]);
    }
    this._poseDirty = true;
    return true;
  }

  /**
   * 热路径：按**索引**直接写骨骼局部旋转/位移，语义与 `setBone` 相同（绝对值），但
   * **不查名字、不分配数组**——给已经预解析好「轨道 → 骨骼索引」映射表的调用方（VMD 播放器）。
   *
   * @param {number} index 骨骼索引
   * @param {number} qx @param {number} qy @param {number} qz @param {number} qw 四元数（内部归一化）
   * @param {number} [tx=0] @param {number} [ty=0] @param {number} [tz=0] 相对父骨骼的位移
   * @returns {boolean} 索引是否有效
   */
  setBonePose(index, qx, qy, qz, qw, tx = 0, ty = 0, tz = 0) {
    const sk = this.skeleton;
    if (!sk || !Number.isInteger(index) || index < 0 || index >= sk.count) return false;
    let x = num(qx);
    let y = num(qy);
    let z = num(qz);
    let w = num(qw);
    const len = Math.sqrt(x * x + y * y + z * z + w * w);
    if (!(len > 1e-12) || !Number.isFinite(len)) {
      x = 0;
      y = 0;
      z = 0;
      w = 1;
    } else {
      x /= len;
      y /= len;
      z /= len;
      w /= len;
    }
    const i4 = index * 4;
    const i3 = index * 3;
    sk.localRot[i4] = x;
    sk.localRot[i4 + 1] = y;
    sk.localRot[i4 + 2] = z;
    sk.localRot[i4 + 3] = w;
    sk.localTrans[i3] = num(tx);
    sk.localTrans[i3 + 1] = num(ty);
    sk.localTrans[i3 + 2] = num(tz);
    this._poseDirty = true;
    return true;
  }

  /**
   * 热路径（v2.2.0 / 2026-12-17）：把**增量姿势**叠加到当前骨骼局部姿势上（不分配）。
   *
   * 用途：v3 烘焙 idle（先写 center/upperBody/head）与程序化 IdlePose overlay（restPose /
   * poke / 偶发动作池）共存时，程序化层只贡献增量、不覆盖烘焙通道：
   *   rot = 当前四元数 ⊗ 增量四元数（归一化）；trans = 当前位移 + 增量位移。
   * 当前姿势为单位四元数/零位移时与 `setBonePose` 等价。
   *
   * @returns {boolean} 索引是否有效
   */
  addBonePose(index, qx, qy, qz, qw, tx = 0, ty = 0, tz = 0) {
    const sk = this.skeleton;
    if (!sk || !Number.isInteger(index) || index < 0 || index >= sk.count) return false;
    let bx = num(qx);
    let by = num(qy);
    let bz = num(qz);
    let bw = num(qw);
    const blen = Math.sqrt(bx * bx + by * by + bz * bz + bw * bw);
    if (!(blen > 1e-12) || !Number.isFinite(blen)) {
      bx = 0;
      by = 0;
      bz = 0;
      bw = 1;
    } else {
      bx /= blen;
      by /= blen;
      bz /= blen;
      bw /= blen;
    }
    const i4 = index * 4;
    const ax = sk.localRot[i4];
    const ay = sk.localRot[i4 + 1];
    const az = sk.localRot[i4 + 2];
    const aw = sk.localRot[i4 + 3];
    // 当前姿势 ⊗ 叠加增量（增量按局部轴作用在当前姿势之上）
    let x = aw * bx + ax * bw + ay * bz - az * by;
    let y = aw * by - ax * bz + ay * bw + az * bx;
    let z = aw * bz + ax * by - ay * bx + az * bw;
    let w = aw * bw - ax * bx - ay * by - az * bz;
    const len = Math.sqrt(x * x + y * y + z * z + w * w);
    if (!(len > 1e-12) || !Number.isFinite(len)) {
      x = ax;
      y = ay;
      z = az;
      w = aw;
    } else {
      x /= len;
      y /= len;
      z /= len;
      w /= len;
    }
    sk.localRot[i4] = x;
    sk.localRot[i4 + 1] = y;
    sk.localRot[i4 + 2] = z;
    sk.localRot[i4 + 3] = w;
    const i3 = index * 3;
    sk.localTrans[i3] = sk.localTrans[i3] + num(tx);
    sk.localTrans[i3 + 1] = sk.localTrans[i3 + 1] + num(ty);
    sk.localTrans[i3 + 2] = sk.localTrans[i3 + 2] + num(tz);
    this._poseDirty = true;
    return true;
  }

  /** 所有骨骼回到绑定姿势（不动 morph：morph 有独立的 clearMorphs） */
  resetBones() {
    const sk = this.skeleton;
    if (!sk) return;
    sk.localRot.fill(0);
    for (let i = 0; i < sk.count; i++) sk.localRot[i * 4 + 3] = 1;
    sk.localTrans.fill(0);
    this._poseDirty = true;
  }

  /** 骨骼当前世界矩阵（列主序 4×4，和 gltf.js 的 nodeWorldMatrix 同口径：m[12..14] = 平移） */
  getBoneWorld(key) {
    const bone = this.findBone(key);
    if (!bone) return null;
    this._evaluateBones();
    return this._boneWorldMatrix(bone.index);
  }

  _boneWorldMatrix(index) {
    const r = this._boneRot;
    const t = this._boneTrans;
    const b = index * 9;
    const out = new Float64Array(16);
    out[0] = r[b];
    out[1] = r[b + 3];
    out[2] = r[b + 6];
    out[4] = r[b + 1];
    out[5] = r[b + 4];
    out[6] = r[b + 7];
    out[8] = r[b + 2];
    out[9] = r[b + 5];
    out[10] = r[b + 8];
    out[12] = t[index * 3];
    out[13] = t[index * 3 + 1];
    out[14] = t[index * 3 + 2];
    out[15] = 1;
    return out;
  }

  /** 骨骼世界坐标位置（[x,y,z]，PMX 模型空间） */
  getBoneWorldPosition(key) {
    const bone = this.findBone(key);
    if (!bone) return null;
    this._evaluateBones();
    const i = bone.index * 3;
    return [this._boneTrans[i], this._boneTrans[i + 1], this._boneTrans[i + 2]];
  }

  /** 骨骼名字列表（调试/找手臂骨骼用；顺序 = PMX 索引） */
  listBoneNames() {
    return this.model ? this.model.bones.map((b) => b.name) : [];
  }

  /** morph 列表（找口型/表情用）。返回副本，热路径不调用 */
  listMorphs() {
    if (!this.model) return [];
    return this.model.morphs.map((m) => ({
      index: m.index,
      name: m.name,
      nameEn: m.nameEn,
      type: m.type,
      typeName: m.typeName,
      panel: m.panel,
      panelName: m.panelName,
      offsetCount: m.offsetCount,
      applied: !!(this.morphState && this.morphState.weights[m.index] !== 0),
      weight: this.morphState ? this.morphState.weights[m.index] : 0,
    }));
  }

  /** 当前激活的 morph（weight ≠ 0），按 PMX 顺序 */
  getMorphWeights() {
    const st = this.morphState;
    if (!st || !this.model) return [];
    const out = [];
    for (let i = 0; i < st.count; i++) {
      if (st.weights[i] !== 0) {
        out.push({
          index: i,
          name: this.model.morphs[i].name,
          typeName: this.model.morphs[i].typeName,
          weight: st.weights[i],
        });
      }
    }
    return out;
  }

  /**
   * 应用一个 morph（weight 为**绝对值**，重复调用同一个 morph 是覆盖而不是叠加）。
   *
   * 顶点位移会**加算**进累加缓冲（`morphDelta`），所以同时激活多个 morph 的效果是相加的
   * —— 这正是 MMD 的语义（口型 + 表情可以同时生效）；组 morph 会把子 morph 的权重
   * 乘上组权重后递归应用。
   */
  applyMorph(key, weight = 1) {
    const morph = this.findMorph(key);
    if (!morph) return false;
    const w = Number.isFinite(weight) ? weight : 0;
    if (this.morphState.weights[morph.index] === w) return true;
    this.morphState.weights[morph.index] = w;
    this._rebuildMorphs();
    return true;
  }

  /** 一次性设置多个 morph：`{ 'あ': 0.8, まばたき: 1 }` 或 `[[index, weight], ...]` */
  applyMorphs(entries) {
    if (!entries) return 0;
    let applied = 0;
    const pairs = Array.isArray(entries) ? entries : Object.entries(entries);
    for (const pair of pairs) {
      if (!pair) continue;
      const key = Array.isArray(pair) ? pair[0] : pair;
      const weight = Array.isArray(pair) ? pair[1] : 1;
      if (this.applyMorph(key, weight)) applied++;
    }
    return applied;
  }

  /**
   * **批量写 morph 权重但只重建一次**（内置待机的热路径用它；`applyMorphs` 是「每个都重建」）。
   *
   * 语义与 `applyMorph` 完全一致（绝对权重、覆盖），只是把 `_rebuildMorphs()` 挪到最后，
   * 所以「眨眼 + 口型同帧变化」不会重建两遍（53.5k 顶点的模型上差别是实打实的）。
   *
   * @param {Array<[number,number]>|\{[index:string]:number\}} entries 索引 → 权重
   * @param {number} [count] entries 是**数组**时只取前 count 条（热路径传已复用的定长数组）
   * @returns {number} 实际写入的 morph 数
   */
  applyMorphWeights(entries, count) {
    const st = this.morphState;
    if (!st || !entries) return 0;
    const pairs = Array.isArray(entries) ? entries : Object.entries(entries);
    const limit = Number.isInteger(count) ? Math.min(count, pairs.length) : pairs.length;
    let written = 0;
    for (let i = 0; i < limit; i++) {
      const pair = pairs[i];
      if (!pair) continue;
      const index = Array.isArray(pair) ? pair[0] : pair;
      const weight = Array.isArray(pair) ? pair[1] : 1;
      if (!Number.isInteger(index) || index < 0 || index >= st.count) continue;
      const w = Number.isFinite(weight) ? weight : 0;
      if (st.weights[index] === w) continue;
      st.weights[index] = w;
      written++;
    }
    if (written > 0) this._rebuildMorphs();
    return written;
  }

  /** 清空所有 morph（材质色也还原）。**不**动骨骼姿势（那是 resetBones 的职责） */
  clearMorphs() {
    const st = this.morphState;
    if (!st) return;
    let changed = false;
    for (let i = 0; i < st.count; i++) {
      if (st.weights[i] !== 0) {
        st.weights[i] = 0;
        changed = true;
      }
    }
    if (changed) this._rebuildMorphs();
  }

  /** 重建 morph 累加结果（顶点位移 / 材质色 / 骨骼增量） */
  _rebuildMorphs() {
    const doc = this.model;
    const st = this.morphState;
    if (!doc || !st) return;
    const stats = this.stats;
    stats.morphRebuilds++;
    stats.morphApplied = 0;
    stats.morphVertexVerts = 0;
    stats.morphGroupExpanded = 0;
    stats.morphMaterialApplied = 0;
    stats.morphMaterialOffsets = 0;
    stats.morphMaterialFields = 0;
    stats.morphMaterialAllTargets = 0;
    stats.morphBoneApplied = 0;
    stats.morphUnsupported = 0;
    stats.morphCycleDropped = 0;
    stats.morphDepthDropped = 0;

    this._skinBuffer.morphDelta.fill(0);
    const sk = this.skeleton;
    if (sk) {
      sk.morphTrans.fill(0);
      for (let i = 0; i < sk.count; i++) {
        sk.morphRot[i * 4] = 0;
        sk.morphRot[i * 4 + 1] = 0;
        sk.morphRot[i * 4 + 2] = 0;
        sk.morphRot[i * 4 + 3] = 1;
      }
    }
    for (let i = 0; i < st.materialCount; i++) {
      const diffuse = doc.materials[i].diffuse;
      for (let c = 0; c < 4; c++) diffuse[c] = st.baseDiffuse[i * 4 + c];
    }
    // 材质 morph：28 字段工作区从基准复位（真正的写回在全部 morph 累加完之后）
    if (st.curMaterial && st.baseMaterial) st.curMaterial.set(st.baseMaterial);
    st.inPath.fill(0);
    for (let i = 0; i < st.count; i++) {
      const w = st.weights[i];
      if (w !== 0) this._applyMorphIndex(i, w, 0);
    }
    this._writeMaterialState();
    this._poseDirty = true;
  }

  /** 递归应用 morph（组 morph 递归 + 环保护 + 深度上限）；weight 已乘好组权重 */
  _applyMorphIndex(index, weight, depth) {
    const st = this.morphState;
    const morphs = this.model.morphs;
    if (!(index >= 0 && index < morphs.length)) return;
    if (!Number.isFinite(weight) || weight === 0) return;
    const stats = this.stats;
    if (depth > MORPH_RECURSION_LIMIT) {
      stats.morphDepthDropped++;
      return;
    }
    if (st.inPath[index]) {
      stats.morphCycleDropped++;
      return;
    }
    const morph = morphs[index];
    const data = morph.data;
    if (!data) return;
    st.inPath[index] = 1;
    stats.morphApplied++;

    switch (morph.type) {
      case 0: { // group：递归
        const indices = data.indices;
        const weights = data.weights;
        for (let i = 0; i < indices.length; i++) {
          const childWeight = weights[i];
          if (!(childWeight > 0) || !Number.isFinite(childWeight)) continue;
          stats.morphGroupExpanded++;
          this._applyMorphIndex(indices[i], weight * childWeight, depth + 1);
        }
        break;
      }
      case 1: { // vertex：加算到位移缓冲（口型/表情主用）
        const delta = this._skinBuffer.morphDelta;
        const vc = this.model.vertexCount;
        const indices = data.indices;
        const offsets = data.offsets;
        for (let i = 0; i < indices.length; i++) {
          const vi = indices[i];
          if (vi >= vc) continue;
          const o = i * 3;
          const d = vi * 3;
          delta[d] += offsets[o] * weight;
          delta[d + 1] += offsets[o + 1] * weight;
          delta[d + 2] += offsets[o + 2] * weight;
          stats.morphVertexVerts++;
        }
        break;
      }
      case 2: { // bone：位移加算 + 旋转按权重插值后累乘
        const sk = this.skeleton;
        if (!sk) break;
        const indices = data.indices;
        for (let i = 0; i < indices.length; i++) {
          const b = indices[i];
          if (!(b >= 0 && b < sk.count)) continue;
          sk.morphTrans[b * 3] += data.translations[i * 3] * weight;
          sk.morphTrans[b * 3 + 1] += data.translations[i * 3 + 1] * weight;
          sk.morphTrans[b * 3 + 2] += data.translations[i * 3 + 2] * weight;
          const rx = data.rotations[i * 4];
          const ry = data.rotations[i * 4 + 1];
          const rz = data.rotations[i * 4 + 2];
          const rw = data.rotations[i * 4 + 3];
          if (rx !== 0 || ry !== 0 || rz !== 0 || rw !== 1) {
            // 从单位四元数向 offset 插值 weight（nlerp；骨骼 morph 的旋转通常很小）
            const dx = rx * weight;
            const dy = ry * weight;
            const dz = rz * weight;
            const dw = 1 + (rw - 1) * weight;
            const len = Math.sqrt(dx * dx + dy * dy + dz * dz + dw * dw);
            if (len > 1e-9) {
              const out = this._qScratch2;
              // morphRot = morphRot ⊗ delta
              quatMulInto(
                sk.morphRot[b * 4], sk.morphRot[b * 4 + 1], sk.morphRot[b * 4 + 2], sk.morphRot[b * 4 + 3],
                dx / len, dy / len, dz / len, dw / len,
                out,
              );
              sk.morphRot[b * 4] = out[0];
              sk.morphRot[b * 4 + 1] = out[1];
              sk.morphRot[b * 4 + 2] = out[2];
              sk.morphRot[b * 4 + 3] = out[3];
            }
          }
          stats.morphBoneApplied++;
        }
        break;
      }
      case 8: // material
        this._applyMaterialMorph(data, weight);
        break;
      case 3: case 4: case 5: case 6: case 7: // uv / uv1..uv4
      case 9: // flip
      case 10: // impulse
      default:
        // 解析并保存，M2 不应用（计数 TODO，见 docs/PMX_RUNTIME.md §8）
        stats.morphUnsupported += data.indices.length;
        break;
    }
    st.inPath[index] = 0;
  }

  /**
   * **材质 morph 的完整 28 字段语义**（PMX 2.0/2.1 规范）。
   *
   * 运算模式（`calcMode`）：
   *  - `0` 乘算：`v = cur × (1 + (m − 1)·w)`。w=0 → 不变；w=1 → `cur × m`；
   *    所以 morph 里写 **1 = 无变化**、写 **0 = 归零**（`dissapear` 类「全材质消失」就靠这个）；
   *  - `1` 加算：`v = cur + m·w`。morph 里写 0 = 无变化。
   *
   * 目标材质索引 `-1` = **影响全部材质**（PMX 2.0 规范；`toon暗`/`black all` 这类全局 morph 用）。
   *
   * 字段顺序见 `PMX_MATERIAL_MORPH_FIELDS`；累加结果写进 `morphState.curMaterial`，
   * 全部 morph 处理完由 `_writeMaterialState()` 一次性写回材质对象（避免每字段一次对象写）。
   *
   * 组合 morph（group）递归引用材质 morph 时，weight 已在上层乘好，这里只做单条 offset 的累加，
   * 所以「组 → 材质 morph」与「直接应用材质 morph」的数值路径完全相同。
   */
  _applyMaterialMorph(data, weight) {
    const st = this.morphState;
    const stats = this.stats;
    const materials = this.model.materials;
    if (!materials.length || !st.curMaterial) return;
    const stride = PMX_MATERIAL_MORPH_LAYOUT.stride;
    const cur = st.curMaterial;
    const indices = data.indices;
    const calcModes = data.calcModes;
    const offsets = data.offsets;
    const count = st.materialCount;
    for (let i = 0; i < indices.length; i++) {
      const target = indices[i];
      const mode = calcModes[i] === 1 ? 1 : 0;
      const off = i * 28;
      const first = target < 0 ? 0 : target;
      const last = target < 0 ? count - 1 : target;
      if (target >= count) continue;
      stats.morphMaterialOffsets++;
      if (target < 0) stats.morphMaterialAllTargets += last - first + 1;
      for (let mi = first; mi <= last; mi++) {
        const b = mi * stride;
        for (let k = 0; k < stride; k++) {
          const m = num(offsets[off + k]);
          if (mode === 1) {
            if (m === 0) continue;
            cur[b + k] += m * weight;
          } else {
            if (m === 1) continue;
            cur[b + k] *= 1 + (m - 1) * weight;
          }
          stats.morphMaterialFields++;
        }
        stats.morphMaterialApplied++;
      }
    }
  }

  /**
   * 把 `morphState.curMaterial`（28 字段工作区）写回材质对象。
   *
   * 写回的字段：`diffuse/specular/specularPower/ambient/edgeColor/edgeSize`（PMX 结构体自带）
   * + `textureTint/sphereTint/toonTint`（morph 独占的运行时系数，基准 1）
   * + `effectiveAlpha`（= `clamp01(diffuse.a × textureTint.a)`，显隐与排序的判据）。
   *
   * **不做 clamp**（除了 effectiveAlpha）：乘算 morph 允许把颜色推到 >1（MMD 的高光/透过技巧
   * 依赖溢出），clamp 放在真正用色的地方（`submitMesh` / `collectTriangles` / 渲染器）。
   */
  _writeMaterialState() {
    const st = this.morphState;
    if (!st || !st.curMaterial || !this.model) return;
    const materials = this.model.materials;
    const stride = PMX_MATERIAL_MORPH_LAYOUT.stride;
    const cur = st.curMaterial;
    for (let i = 0; i < st.materialCount; i++) {
      const material = materials[i];
      if (!material) continue;
      const b = i * stride;
      const diffuse = material.diffuse;
      for (let c = 0; c < 4; c++) diffuse[c] = cur[b + PMX_MATERIAL_MORPH_LAYOUT.diffuse + c];
      const specular = material.specular || (material.specular = [0, 0, 0]);
      for (let c = 0; c < 3; c++) specular[c] = cur[b + PMX_MATERIAL_MORPH_LAYOUT.specular + c];
      material.specularPower = cur[b + PMX_MATERIAL_MORPH_LAYOUT.specularPower];
      const ambient = material.ambient || (material.ambient = [1, 1, 1]);
      for (let c = 0; c < 3; c++) ambient[c] = cur[b + PMX_MATERIAL_MORPH_LAYOUT.ambient + c];
      const edgeColor = material.edgeColor || (material.edgeColor = [0, 0, 0, 1]);
      for (let c = 0; c < 4; c++) edgeColor[c] = cur[b + PMX_MATERIAL_MORPH_LAYOUT.edgeColor + c];
      material.edgeSize = cur[b + PMX_MATERIAL_MORPH_LAYOUT.edgeSize];
      const tintAt = PMX_MATERIAL_MORPH_LAYOUT.textureTint;
      const textureTint = material.textureTint || (material.textureTint = [1, 1, 1, 1]);
      for (let c = 0; c < 4; c++) textureTint[c] = cur[b + tintAt + c];
      const sphereTint = material.sphereTint || (material.sphereTint = [1, 1, 1, 1]);
      for (let c = 0; c < 4; c++) sphereTint[c] = cur[b + PMX_MATERIAL_MORPH_LAYOUT.sphereTint + c];
      const toonTint = material.toonTint || (material.toonTint = [1, 1, 1, 1]);
      for (let c = 0; c < 4; c++) toonTint[c] = cur[b + PMX_MATERIAL_MORPH_LAYOUT.toonTint + c];
      material.effectiveAlpha = clamp01(diffuse[3] * textureTint[3]);
    }
  }

  // ─────────────────── M6：元素显隐 API（材质级）───────────────────

  /**
   * 找材质索引：数值索引 / 精确名（本地名、通用名）/ 归一化名 / **子串**（`'影'` → `'髪影'`）。
   * @param {number|string} key
   * @returns {number} 找不到 → -1
   */
  _resolveMaterialIndex(key) {
    const doc = this.model;
    if (!doc || !doc.materials.length) return -1;
    const materials = doc.materials;
    if (Number.isInteger(key)) return key >= 0 && key < materials.length ? key : -1;
    if (typeof key !== 'string') return -1;
    const raw = key.trim();
    if (!raw) return -1;
    for (let i = 0; i < materials.length; i++) {
      if (materials[i].name === raw || materials[i].nameEn === raw) return i;
    }
    const norm = normalizeText(raw);
    if (!norm) return -1;
    for (let i = 0; i < materials.length; i++) {
      if (normalizeText(materials[i].name) === norm || normalizeText(materials[i].nameEn) === norm) return i;
    }
    for (let i = 0; i < materials.length; i++) {
      if (normalizeText(materials[i].name).includes(norm) || normalizeText(materials[i].nameEn).includes(norm)) return i;
    }
    return -1;
  }

  /** 找材质对象（语义同 `_resolveMaterialIndex`）；找不到 → null */
  findMaterial(key) {
    const index = this._resolveMaterialIndex(key);
    return index >= 0 ? this.model.materials[index] : null;
  }

  /**
   * 显式显隐一个材质（卡片的「影/輪郭/下着」这类）。
   *
   * 与「有效 alpha ≤ 0.004 自动不提交」是**两条独立通道**：这里只看用户意图，
   * 两者都会让本帧不提交该材质的所有网格块（统计分别为 `hiddenByUser` / `hiddenByAlpha`）。
   *
   * @param {number|string|Array<number|string>} nameOrIndex 索引 / 名字 / 名字子串（可传数组）
   * @param {boolean} [visible=true]
   * @returns {boolean} 全部命中 → true（数组里任一条没命中也返回 false，但仍会应用命中的那些）
   */
  setMaterialVisible(nameOrIndex, visible = true) {
    const doc = this.model;
    if (!doc) return false;
    const show = visible !== false;
    if (Array.isArray(nameOrIndex)) {
      let all = true;
      for (const key of nameOrIndex) {
        const index = this._resolveMaterialIndex(key);
        if (index < 0) { all = false; continue; }
        doc.materials[index].visible = show;
      }
      return all;
    }
    const index = this._resolveMaterialIndex(nameOrIndex);
    if (index < 0) return false;
    doc.materials[index].visible = show;
    return true;
  }

  /** 全部材质恢复可见（等价于 setMaterialVisible 全部 true；调试/切卡用） */
  resetMaterialVisibility() {
    const doc = this.model;
    if (!doc) return this;
    for (const material of doc.materials) material.visible = true;
    return this;
  }

  // ───────────────────────── M5：描边（edge）─────────────────────────

  /**
   * 开/关 PMX 描边（材质 `edge` 标志 + `edgeColor` + `edgeSize` 驱动的 inverted hull）。
   *
   * 语义（见 `submitMesh` 的 M5 段与 docs/PMX_RUNTIME.md M5 章节）：
   *  - 每个带描边的材质会**多提交一块网格**：同一组 indices/uvs + 沿屏幕法线外扩的位置流；
   *  - 壳只画背面（`cull:'front'`）+ `depthFunc(LEQUAL)` + NDC z 朝相机偏移，本体随后盖住内部；
   *  - **只在 sink 有真深度缓冲时生效**（2D / 画家排序路径没有 LEQUAL/面剔除，宁可不画）；
   *  - 默认关闭（`new PmxAdapter({ edge: true })` 才开）：默认关 = M1~M4 的画面与统计逐字节不变。
   *
   * @param {boolean} enabled
   * @returns {this}
   */
  setEdgeEnabled(enabled) {
    const next = enabled === true;
    if (next === this.edgeEnabled) return this;
    this.edgeEnabled = next;
    // 壳的 NDC 只在开启时才算：开关变化要让 `_ensureNdc` 重算一遍
    this._ndcDirty = true;
    return this;
  }

  /** 当前描边开关与参数（调试/UI 用；冷路径） */
  getEdgeInfo() {
    return {
      enabled: this.edgeEnabled,
      materials: this.stats.edgeMaterials,
      meshes: this.stats.edgeMeshes,
      triangles: this.stats.edgeTriangles,
      skipped: this.stats.edgeSkipped,
      pixelsPerUnit: this.edgePixelsPerUnit,
      maxPixels: this.edgeMaxPixels,
      zOffset: this.edgeZOffset,
    };
  }

  /**
   * 卡片 manifest 的 `hide: ["影", "輪郭"]`：按材质名**子串**（本地名 + 通用名，归一化后）
   * 匹配并隐藏，返回命中数量；某条规则一个都没匹配到 → `model.warnings` 里告警**一次**。
   *
   * @param {string|string[]} patterns
   * @param {boolean} [visible=false] 传 true 就变成「只显示匹配到的材质」（反向用法）
   * @returns {{patterns:string[], matched:number, materials:number[], unmatched:string[],
   *   matchedNames:string[]}}
   */
  setMaterialHiddenPatterns(patterns, visible = false) {
    const doc = this.model;
    const empty = { patterns: [], matched: 0, materials: [], unmatched: [], matchedNames: [] };
    if (!doc) return empty;
    const list = Array.isArray(patterns) ? patterns : (typeof patterns === 'string' ? [patterns] : []);
    const show = visible === true;
    const hit = new Set();
    const unmatched = [];
    for (const raw of list) {
      if (typeof raw !== 'string' || !raw.trim()) {
        unmatched.push(String(raw));
        continue;
      }
      const norm = normalizeText(raw);
      if (!norm) {
        unmatched.push(raw);
        continue;
      }
      let count = 0;
      for (let i = 0; i < doc.materials.length; i++) {
        const material = doc.materials[i];
        if (normalizeText(material.name).includes(norm) || normalizeText(material.nameEn).includes(norm)) {
          hit.add(i);
          count++;
        }
      }
      this.stats.materialPatternMatched += count;
      if (count === 0) {
        unmatched.push(raw);
        this.stats.materialPatternMissed++;
      }
    }
    for (const index of hit) doc.materials[index].visible = show;
    if (unmatched.length) {
      // 「没匹配到要告警一次」：同一条规则反复调用不刷屏
      const msg = `[pmx] hide 规则没有匹配到任何材质：${unmatched.join('、')}（材质名可能是英文/中文，换个子串试试）`;
      if (!doc.warnings.includes(msg)) doc.warnings.push(msg);
    }
    return {
      patterns: list.slice(),
      matched: hit.size,
      materials: [...hit].sort((a, b) => a - b),
      unmatched,
      matchedNames: [...hit].sort((a, b) => a - b).map((i) => doc.materials[i].name),
    };
  }

  /**
   * 材质清单（名称 / 贴图 / 有效 alpha / 是否被隐藏 / 网格块数）。UI 与显隐调试用，冷路径。
   *
   * `effectiveAlpha = clamp01(diffuse.a × textureTint.a)`（现算，材质 morph 改完立刻反映）。
   */
  getMaterialList() {
    const doc = this.model;
    if (!doc) return [];
    const batchCount = new Map();
    for (const batch of this.batches) batchCount.set(batch.materialIndex, (batchCount.get(batch.materialIndex) || 0) + 1);
    return doc.materials.map((material, index) => {
      const alpha = clamp01(material.diffuse[3]);
      const tintA = material.textureTint ? clamp01(material.textureTint[3]) : 1;
      const effectiveAlpha = clamp01(alpha * tintA);
      const textureIndex = material.textureIndex;
      return {
        index,
        name: material.name,
        nameEn: material.nameEn,
        textureIndex,
        texture: textureIndex >= 0 ? (material.texturePath || doc.textures[textureIndex] || null) : null,
        triangles: material.triangles,
        batches: batchCount.get(index) || 0,
        alpha,
        effectiveAlpha,
        visible: material.visible !== false,
        hiddenByAlpha: effectiveAlpha <= MATERIAL_ALPHA_HIDE_THRESHOLD,
        // 材质 morph 的运行时视图（28 字段里 UI 最常看的几项）
        diffuse: material.diffuse.slice(),
        specular: material.specular ? material.specular.slice() : null,
        specularPower: material.specularPower,
        ambient: material.ambient ? material.ambient.slice() : null,
        edgeColor: material.edgeColor ? material.edgeColor.slice() : null,
        edgeSize: material.edgeSize,
        textureTint: material.textureTint ? material.textureTint.slice() : [1, 1, 1, 1],
        sphereTint: material.sphereTint ? material.sphereTint.slice() : [1, 1, 1, 1],
        toonTint: material.toonTint ? material.toonTint.slice() : [1, 1, 1, 1],
      };
    });
  }

  // ───────────────────────── M3：VMD 动作 ─────────────────────────

  /**
   * 加载并播放一段 VMD 动作。
   *
   * @param {ArrayBuffer|Uint8Array|object} source VMD 字节，或 `parseVmd()` 的结果
   * @param {{
   *   autoPlay?: boolean,        // 默认 true
   *   loop?: boolean,            // 默认 false（MMD 动作本身不循环）
   *   speed?: number,            // 默认 1
   *   boneAlias?: object|Map,    // VMD 骨名 → PMX 骨名 / 索引
   *   morphAlias?: object|Map,   // VMD 表情名 → PMX 表情名 / 索引
   *   fuzzy?: boolean,           // 严格匹配失败后是否退到 findBone（默认 false）
   *   fastPath?: boolean,        // 用 setBonePose() 直写（默认 false；语义与 setBone 相同）
   *   warn?: boolean,            // 未匹配骨名是否告警一次（默认 true）
   *   parse?: object,            // 透传给 parseVmd 的选项
   * }} [options]
   * @returns {VmdPlayer}
   */
  playVmd(source, options = {}) {
    if (this.disposed) throw new Error('[pmx] playVmd: 实例已 dispose');
    if (!this.loaded) throw new Error('[pmx] playVmd 需要先 load(PMX)');
    const opts = options && typeof options === 'object' ? options : {};
    const vmd = source && typeof source === 'object' && source.bones && source.morphs && source.version
      ? source
      : parseVmd(source, opts.parse || {});
    if (this.vmdPlayer && typeof this.vmdPlayer.dispose === 'function') this.vmdPlayer.dispose();
    const player = new VmdPlayer(this, opts);
    player.load(vmd, opts);
    this.vmd = vmd;
    this.vmdPlayer = player;
    if (opts.autoPlay !== false) player.play({ loop: opts.loop === true, speed: opts.speed });
    return player;
  }

  /** 停止播放并复位姿势/morph，同时释放播放器引用（再播请重新 playVmd） */
  stopVmd() {
    if (this.vmdPlayer) {
      this.vmdPlayer.stop();
      this.vmdPlayer.dispose();
    }
    this.vmdPlayer = null;
    this.vmd = null;
    // VMD 走了 → 内置待机恢复（`setIdleEnabled(true)` 过的实例会在下一帧继续写姿势）
    this.idlePausedByVmd = false;
    this._poseDirty = true;
    return this;
  }

  // ───────────────────────── M7：内置待机（程序化 idle）─────────────────────────

  /**
   * 开/关**内置程序化待机**（呼吸 / 重心摆动 / 头部微动+歪头 / 眨眼 / 口型）。
   *
   * 叠加语义（和 VMD 的关系）：
   *  - **没有 VMD 播放器**时才真正驱动（有播放器 → 本帧让位，`stats.idlePausedFrames++`）；
   *  - `stopVmd()` 之后再自动恢复（不需要重新 `setIdleEnabled`）；
   *  - 关掉时 `release()` 把驱动过的骨写回单位四元数、morph 权重写回 0 → **完全静止**，
   *    不会残留一个「半口气」的姿势。
   *
   * @param {boolean} enabled
   * @param {object} [idleOptions] 待机参数（见 `src/anim/idle-pose.js` 的 `idleDefaults()`）
   * @returns {this}
   */
  setIdleEnabled(enabled, idleOptions) {
    const next = enabled === true;
    if (!this.model || this.disposed) {
      this.idleEnabled = false;
      this.stats.idleEnabled = false;
      return this;
    }
    // v3（2026-12-17 修订）：烘焙待机（idle.json）只提供 idle 运动通道，**IdlePose 仍始终创建**，
    // 负责自然站姿 restPose / poke 触碰 / 偶发动作池；IdlePose 以 overlay 模式把增量叠加到烘焙骨姿势上。
    if (this._bakedIdle) {
      const p = this._bakedIdle;
      if (next) {
        if (!p.enabled) {
          // 从 disable/暂停恢复：t=0 是绑定姿势（打包器保证），从头播不会跳
          p.enabled = true;
          p.time = 0;
          p.mode = 'play';
          p.fadeT = 0;
          p.mouth = 0;
        }
        if (!this.idle) {
          this.idle = new IdlePose(this, idleOptions || this._idleOptions || undefined);
          this.idle.setOverlayMode(true, p.boneIndices);
        } else if (idleOptions) {
          this.idle.configure(idleOptions);
        }
        if (this.idle.overlayMode !== true) this.idle.setOverlayMode(true, p.boneIndices);
        this.idle.setEnabled(true);
        this.idlePausedByVmd = false;
      } else {
        this._releaseBakedIdle(true);
        if (this.idle) {
          this.idle.setEnabled(false);      // release()：站姿/触碰/动作骨交还绑定姿势（overlay 不清 morph）
          this.stats.idleReleaseCount = this.idle.stats.releases;
        }
      }
      this.idleEnabled = next;
      this.stats.idleEnabled = next;
      this._poseDirty = true;
      return this;
    }
    if (next) {
      if (!this.idle) {
        this.idle = new IdlePose(this, idleOptions || this._idleOptions || undefined);
      } else if (idleOptions) {
        this.idle.configure(idleOptions);
      }
      this.idle.setEnabled(true);
      this.idlePausedByVmd = false;
    } else if (this.idle) {
      this.idle.setEnabled(false);        // setEnabled(false) 内部会 release()
      this.stats.idleReleaseCount = this.idle.stats.releases;
    }
    this.idleEnabled = next;
    this.stats.idleEnabled = next;
    this._poseDirty = true;
    return this;
  }

  /** 待机权重 0~1（预留：以后做「待机 ↔ 动作」交叉淡化；0 = 绑定位） */
  setIdleBlend(blend) {
    if (this._bakedIdle) {
      this._bakedIdle.blend = clamp01(num(blend, this._bakedIdle.blend));
      if (this.idle) this.idle.setBlend(this._bakedIdle.blend);
      this._poseDirty = true;
      return this;
    }
    if (!this.idle) return this;
    this.idle.setBlend(blend);
    this._poseDirty = true;
    return this;
  }

  /** 待机状态快照（含解析出的语义骨/morph/振幅/统计；冷路径） */
  getIdleInfo() {
    if (this._bakedIdle) {
      const p = this._bakedIdle;
      const out = {
        version: IDLE_VERSION,
        available: true,
        enabled: p.enabled === true,
        pausedByVmd: this.idlePausedByVmd,
        /** 待机来源：procedural（IdlePose）| baked（idle.json 关键帧） */
        source: 'baked',
        bakedVersion: p.version,
        fps: p.fps,
        loop: p.loop === true,
        requestedLoop: p.requestedLoop === true,
        firstFrameClosesLoop: p.firstCloses === true,
        seamMaxDiff: Math.round(p.seamMaxDiff * 1e6) / 1e6,
        durationSec: p.durationSec,
        time: Math.round(p.time * 10000) / 10000,
        blend: p.blend,
        mode: p.mode,
        tracks: {
          bones: p.bones.length,
          morphs: p.morphs.length,
          channels: p.bones.reduce((acc, b) => acc + (b.translation ? 1 : 0) + (b.rotation ? 1 : 0), 0),
        },
        unresolved: { bones: p.unresolvedBones.slice(), morphs: p.unresolvedMorphs.slice() },
        morphs: { mouth: p.mouthIndex >= 0 ? p.mouthIndex : -1 },
        stats: { ...p.stats },
        adapterStats: {
          frames: this.stats.bakedIdleFrames,
          loops: this.stats.bakedIdleLoops,
          fades: this.stats.bakedIdleFades,
          releases: this.stats.bakedIdleReleases,
          idleEnabled: this.stats.idleEnabled,
        },
      };
      if (this.idle) {
        const oi = this.idle.getInfo();
        /** 2026-12-17：烘焙 idle + 程序化 overlay（restPose/poke/动作池）共存时的附加快照 */
        out.poseSource = 'baked+procedural';
        out.overlay = {
          enabled: this.idle.enabled === true && this.idleEnabled === true,
          overlayMode: oi.overlayMode === true,
          restPose: oi.restPose,
          poke: this.idle.getPokeInfo(),
          actions: oi.actions,
          stats: {
            frames: oi.stats.frames,
            boneWrites: oi.stats.boneWrites,
            releases: oi.stats.releases,
            maxAngleDeg: oi.stats.maxAngleDeg,
            gestureMaxAngleDeg: oi.stats.gestureMaxAngleDeg,
            gestureActiveFrames: oi.stats.gestureActiveFrames,
            restAngleDeg: oi.stats.restAngleDeg,
            maxBoneAngleDeg: oi.stats.maxBoneAngleDeg,
            maxShift: oi.stats.maxShift,
          },
        };
      } else {
        out.poseSource = 'baked';
      }
      return out;
    }
    if (!this.idle) {
      return {
        version: IDLE_VERSION,
        available: false,
        enabled: false,
        pausedByVmd: this.idlePausedByVmd,
        source: 'none',
        stats: {
          enabled: this.stats.idleEnabled,
          frames: this.stats.idleFrames,
          pausedFrames: this.stats.idlePausedFrames,
        },
      };
    }
    const info = this.idle.getInfo();
    info.available = true;
    info.source = 'procedural';
    info.pausedByVmd = this.idlePausedByVmd;
    info.adapterStats = {
      frames: this.stats.idleFrames,
      pausedFrames: this.stats.idlePausedFrames,
      releases: this.stats.idleReleaseCount,
      idleEnabled: this.stats.idleEnabled,
    };
    return info;
  }

  /** 口头型输入（不接参数总线时用；总线快照的 `mouthOpen` 优先） */
  setMouthOpen(value) {
    if (this.idle) this.idle.setMouthOpen(value);
    this._idleParams.mouthOpen = clamp01(num(value, 0));
    return this;
  }

  /**
   * **通用骨骼触碰**：轻点角色 → 头/身做一次小幅回弹（点头 + 侧摆 / 上身前后倾）。
   *
   * 语义与限制（与 `idle-pose.js` 的 §4/§5 一致）：
   *  - 骨骼全部按语义 id 解析（`head`/`neck`/`upperBody`），模型没有对应骨 → 返回 false 跳过；
   *  - 结果**叠加在待机层上**（同一套角度输出），所以与呼吸/歪头/摆动自然混合，不是覆盖；
   *  - 只在内置待机开着时生效（有 VMD 时待机整层让位，触碰同样让位，避免和动作轨道打架）。
   *
   * @param {string} zone `'head'`（头/颈）| `'body'`（上半身）
   * @returns {boolean} 是否登记了一次触碰
   */
  poke(zone) {
    if (this.disposed || !this.model) return false;
    if (!this.idle || !this.idleEnabled) {
      this.stats.pokeMissed++;
      return false;
    }
    const ok = this.idle.poke(zone) === true;
    if (ok) {
      this.stats.pokeEvents++;
      this._poseDirty = true;
    } else {
      this.stats.pokeMissed++;
    }
    return ok;
  }

  /** 触碰状态快照（配置/统计/正在回弹的事件；冷路径） */
  getPokeInfo() {
    if (!this.idle) {
      return {
        available: false,
        enabled: false,
        stats: { events: this.stats.pokeEvents, missed: this.stats.pokeMissed },
      };
    }
    const info = this.idle.getPokeInfo();
    info.available = true;
    info.enabled = this.idleEnabled === true;
    info.adapterStats = { events: this.stats.pokeEvents, missed: this.stats.pokeMissed };
    return info;
  }

  /** 重置待机动作/内部实例（load 时与 dispose 用；不碰 VMD 状态） */
  _resetIdle() {
    if (this._bakedIdle) {
      try {
        this._releaseBakedIdle(true);
      } catch (_) { /* 释放失败不影响 load */ }
      this._bakedIdle = null;
    }
    if (this.idle) {
      try {
        if (this.idle.release()) this.stats.idleReleaseCount++;
      } catch (_) { /* 释放失败不影响 load */ }
    }
    this.idle = null;
    this.idleEnabled = false;
    this.idlePausedByVmd = false;
    this._idleStepped = false;
    this.stats.idleEnabled = false;
  }

  // ─────────────────── v3 烘焙数据：加载 / 归一化 / 诊断 ───────────────────

  /** 清空烘焙数据状态（load 换模型 / dispose 用；不碰 _bakedIdleRaw 之外的运行时状态） */
  _resetBaked() {
    this.baked = null;
    this._bakedRig = null;
    this._bakedStandard = null;
    this._bakedExpr = null;
    this._exprMerged = null;
    this._runtimeExpr = null;
    this._bakedMaterial = null;
    this._bakedMaterialApplied = { hidePatterns: false, hiddenByDefault: false, depthHints: false };
    this._bakedDepthHints = null;
    this._bakedIdleRaw = null;
    this._bakedIdle = null;
  }

  /**
   * 读入 bundle.baked（PACKER_HANDOFF §3–§6）。
   *
   * 顺序与依赖：rig → expressions → materials → report；idle 只记原文，等骨架/morph 就绪后
   * 由 `_prepareBakedIdle()` 编译（要用到烘焙 rig 的语义骨表与烘焙 expressions 的 morph 组）。
   * 缺字段 / 坏 JSON 一律当没给 → 回退运行时推断（现有行为逐字节不变）。
   */
  _ingestBaked(raw) {
    if (!raw || typeof raw !== 'object') return;
    const baked = {
      rig: bakedJsonOf(raw.rig),
      expressions: bakedJsonOf(raw.expressions),
      materials: bakedJsonOf(raw.materials),
      idle: bakedJsonOf(raw.idle),
      report: bakedJsonOf(raw.report),
    };
    if (!baked.rig && !baked.expressions && !baked.materials && !baked.idle && !baked.report) return;
    this.baked = baked;
    if (baked.rig) this._applyBakedRig(baked.rig);
    if (baked.expressions) this._applyBakedExpressions(baked.expressions);
    if (baked.materials) this._applyBakedMaterials(baked.materials);
    if (baked.report) this.stats.bakedReport = true;
    this._bakedIdleRaw = baked.idle || null;
  }

  /**
   * rig.json（PACKER_HANDOFF §3）→ 语义骨表。
   * 规则：`confidence === 'low'` 的映射**运行时不使用**（即使打包器没把它改成 -1，这里也跳过）；
   * 本模型没有的语义 id 不在 map 里（`resolveBone` 返回 null）→ 不再走运行时推断。
   */
  _applyBakedRig(rig) {
    const doc = this.model;
    const bonesRaw = rig && rig.bones;
    if (!doc || !bonesRaw || typeof bonesRaw !== 'object') return;
    const count = doc.bones ? doc.bones.length : 0;
    const confRaw = rig.confidence && typeof rig.confidence === 'object' ? rig.confidence : null;
    const map = Object.create(null);
    const unresolved = [];
    const ids = [];
    for (const id of ALL_SEMANTIC_IDS) {
      if (Object.prototype.hasOwnProperty.call(bonesRaw, id)) ids.push(id);
    }
    for (const id of Object.keys(bonesRaw)) {
      if (!ids.includes(id)) ids.push(id);
    }
    let resolved = 0;
    for (const id of ids) {
      const rawIndex = bonesRaw[id];
      const index = Number.isInteger(rawIndex) ? rawIndex : -1;
      let conf = confRaw && typeof confRaw[id] === 'string' ? confRaw[id].toLowerCase() : 'high';
      if (conf !== 'high' && conf !== 'medium' && conf !== 'low') conf = 'high';
      // low 置信 / -1 / 越界 → 运行时不用，计入 unresolved（与打包器口径一致）
      if (index < 0 || index >= count || conf === 'low') {
        unresolved.push(id);
        continue;
      }
      const bone = doc.bones[index] || {};
      const parsed = parseSemanticId(id);
      const score = conf === 'high' ? 1 : (conf === 'medium' ? 0.7 : 0.4);
      map[id] = {
        id,
        baseId: parsed ? parsed.baseId : id,
        side: parsed ? parsed.side : 'center',
        index,
        name: typeof bone.name === 'string' ? bone.name : '',
        nameEn: typeof bone.nameEn === 'string' ? bone.nameEn : '',
        confidence: score,
        tier: confidenceTier(score),
        via: 'baked-rig',
        rule: 'rig.json',
      };
      resolved++;
    }
    if (Array.isArray(rig.unresolved)) {
      for (const id of rig.unresolved) {
        if (typeof id === 'string' && !unresolved.includes(id)) unresolved.push(id);
      }
    }
    this._bakedRig = {
      version: num(rig.version, 1),
      map,
      unresolved,
      total: ids.length,
      resolved,
      height: num(rig.modelHeight, 0),
      amplitudes: rig.normalizedAmplitudes && typeof rig.normalizedAmplitudes === 'object'
        ? rig.normalizedAmplitudes : null,
    };
    this.stats.bakedRig = true;
  }

  /**
   * expressions.json（PACKER_HANDOFF §4）→ 语义组 → morph 下标表。
   * 打包器只输出 9 个语义组；本文件里没定义的组，`_exprAll()` 回退运行时分类器（优先烘焙）。
   */
  _applyBakedExpressions(expr) {
    const doc = this.model;
    const rawGroups = expr && expr.groups;
    if (!doc || !rawGroups || typeof rawGroups !== 'object' || !doc.morphs) return;
    const morphs = doc.morphs;
    const count = morphs.length;
    const typesRaw = expr.types && typeof expr.types === 'object' ? expr.types : null;
    const confRaw = expr.confidence && typeof expr.confidence === 'object' ? expr.confidence : null;
    const groupOrder = [];
    for (const g of EXPRESSION_GROUPS) groupOrder.push(g);
    for (const g of Object.keys(rawGroups)) {
      if (!groupOrder.includes(g)) groupOrder.push(g);
    }
    const bakedGroups = new Set();
    const detail = Object.create(null);
    const semantic = Object.create(null);
    const groupCounts = Object.create(null);
    const perMorph = [];
    for (let i = 0; i < count; i++) {
      const m = morphs[i] || {};
      perMorph.push({
        index: i,
        name: typeof m.name === 'string' ? m.name : '',
        nameEn: typeof m.nameEn === 'string' ? m.nameEn : '',
        type: typeof m.typeName === 'string' ? m.typeName : '',
        panel: typeof m.panelName === 'string' ? m.panelName : '',
        groups: [],
      });
    }
    for (const id of Object.keys(rawGroups)) {
      bakedGroups.add(id);
    }
    let entriesTotal = 0;
    for (const g of groupOrder) {
      const rawList = Array.isArray(rawGroups[g]) ? rawGroups[g] : [];
      const isBaked = bakedGroups.has(g);
      let conf = confRaw && typeof confRaw[g] === 'string' ? confRaw[g].toLowerCase() : 'high';
      if (conf !== 'high' && conf !== 'medium' && conf !== 'low') conf = 'high';
      const tier = conf === 'low' ? 'low' : (conf === 'medium' ? 'medium' : 'high');
      const score = conf === 'high' ? 1 : (conf === 'medium' ? 0.7 : 0.4);
      const list = [];
      const seen = new Set();
      if (isBaked) {
        for (const rawIndex of rawList) {
          if (!Number.isInteger(rawIndex) || rawIndex < 0 || rawIndex >= count || seen.has(rawIndex)) continue;
          seen.add(rawIndex);
          const m = morphs[rawIndex] || {};
          const typeKey = String(rawIndex);
          const type = typesRaw && typeof typesRaw[typeKey] === 'string' && typesRaw[typeKey]
            ? typesRaw[typeKey] : (m.typeName || '');
          const entry = {
            index: rawIndex,
            name: typeof m.name === 'string' ? m.name : '',
            nameEn: typeof m.nameEn === 'string' ? m.nameEn : '',
            type,
            panel: m.panelName || '',
            score,
            via: 'baked',
            inverse: false,
            tier,
          };
          list.push(entry);
          perMorph[rawIndex].groups.push({ group: g, score, via: 'baked', inverse: false });
          entriesTotal++;
        }
      }
      detail[g] = list;
      semantic[g] = list.map((e) => e.index);
      groupCounts[g] = list.length;
    }
    const unresolved = [];
    for (const g of groupOrder) {
      if (semantic[g] && semantic[g].length === 0) unresolved.push(g);
    }
    if (Array.isArray(expr.unresolved)) {
      for (const g of expr.unresolved) {
        if (typeof g === 'string' && !unresolved.includes(g)) unresolved.push(g);
      }
    }
    this._bakedExpr = {
      version: num(expr.version, 1),
      groups: bakedGroups,
      detail,
      semantic,
      unresolved,
      groupCounts,
      perMorph,
      entryCount: entriesTotal,
      raw: expr,
    };
    this.stats.bakedExpressions = true;
  }

  /**
   * materials.json（PACKER_HANDOFF §5）→ 只读提示，**load 时不改变任何材质状态**。
   * hidePatterns / hiddenByDefault / depthHint 只有在调用方显式 `applyBakedMaterialHints()`
   * 后才生效（打包器契约：自动隐藏会改变外观，App 若要用请显式读）。
   */
  _applyBakedMaterials(mat) {
    if (!mat || typeof mat !== 'object') return;
    const items = [];
    const rawItems = Array.isArray(mat.items) ? mat.items : [];
    for (const it of rawItems) {
      if (!it || typeof it !== 'object') continue;
      items.push({
        index: Number.isInteger(it.index) ? it.index : -1,
        name: typeof it.name === 'string' ? it.name : '',
        alpha: num(it.alpha, 1),
        transparent: it.transparent === true,
        hiddenByDefault: it.hiddenByDefault === true,
        depthHint: typeof it.depthHint === 'string' ? it.depthHint : '',
        reason: typeof it.reason === 'string' ? it.reason : '',
      });
    }
    const hidePatterns = [];
    if (Array.isArray(mat.hidePatterns)) {
      for (const p of mat.hidePatterns) {
        if (typeof p === 'string' && p.trim()) hidePatterns.push(p);
      }
    }
    this._bakedMaterial = {
      version: num(mat.version, 1),
      items,
      hidePatterns,
      matchedHidden: num(mat.matchedHidden, 0),
    };
    this.stats.bakedMaterials = true;
  }

  /**
   * **显式**应用 materials.json 的提示（默认关；load 时什么都不做）。
   *
   * @param {{hidePatterns?:boolean, hiddenByDefault?:boolean, depthHints?:boolean}} [mode]
   *   - hidePatterns   : 按 hidePatterns 子串隐藏材质（等价卡片 manifest 的 `hide`）
   *   - hiddenByDefault: 隐藏 items[].hiddenByDefault === true 的材质
   *   - depthHints     : 把 depthHint==='transparent'（或 transparent===true）的材质排进半透明桶
   * @returns {{applied:boolean, hidePatterns:object|null, hiddenByDefault:number[], depthHints:{opaque:number,transparent:number}}}
   */
  applyBakedMaterialHints(mode = {}) {
    const out = {
      applied: false,
      hidePatterns: null,
      hiddenByDefault: [],
      depthHints: { opaque: 0, transparent: 0 },
    };
    const baked = this._bakedMaterial;
    const doc = this.model;
    if (!baked || !doc) return out;
    const m = mode && typeof mode === 'object' ? mode : {};
    out.applied = true;
    const items = baked.items;
    if (m.hidePatterns === true && baked.hidePatterns.length > 0) {
      out.hidePatterns = this.setMaterialHiddenPatterns(baked.hidePatterns);
      this._bakedMaterialApplied.hidePatterns = true;
    }
    if (m.hiddenByDefault === true) {
      for (const it of items) {
        if (!it.hiddenByDefault) continue;
        let index = it.index;
        if (!(index >= 0 && index < doc.materials.length)) {
          index = -1;
          if (it.name) {
            for (let i = 0; i < doc.materials.length; i++) {
              if (doc.materials[i].name === it.name) { index = i; break; }
            }
          }
        }
        if (index >= 0) {
          doc.materials[index].visible = false;
          out.hiddenByDefault.push(index);
          this.stats.bakedMaterialApplied++;
        }
      }
      this._bakedMaterialApplied.hiddenByDefault = true;
    }
    if (m.depthHints === true) {
      const map = new Map();
      for (const it of items) {
        if (!(it.index >= 0 && it.index < doc.materials.length)) continue;
        if (it.depthHint === 'transparent' || it.transparent === true) {
          map.set(it.index, 'transparent');
          out.depthHints.transparent++;
        } else if (it.depthHint === 'opaque') {
          map.set(it.index, 'opaque');
          out.depthHints.opaque++;
        }
      }
      this._bakedDepthHints = map;
      this._bakedMaterialApplied.depthHints = true;
    }
    this._poseDirty = true;
    return out;
  }

  /** 烘焙数据摘要（诊断 / getInfo().baked / 测试；不返回 base64 或大数组） */
  getBakedInfo() {
    const rig = this._bakedRig;
    const expr = this._bakedExpr;
    const mat = this._bakedMaterial;
    const idle = this._bakedIdle;
    const rep = this.baked && this.baked.report ? this.baked.report : null;
    return {
      present: !!(rig || expr || mat || idle || rep),
      rig: rig
        ? {
          present: true, version: rig.version, resolved: rig.resolved, total: rig.total,
          unresolved: rig.unresolved.slice(), height: rig.height,
          amplitudes: rig.amplitudes ? { ...rig.amplitudes } : null,
        }
        : { present: false },
      expressions: expr
        ? {
          present: true, version: expr.version, groups: { ...expr.groupCounts },
          groupsBaked: expr.groups.size, unresolved: expr.unresolved.slice(),
          entries: expr.entryCount, source: 'baked+fallback',
        }
        : { present: false },
      materials: mat
        ? {
          present: true, version: mat.version, items: mat.items.length,
          hidePatterns: mat.hidePatterns.slice(), matchedHidden: mat.matchedHidden,
          applied: { ...this._bakedMaterialApplied },
          depthHintActive: this._bakedDepthHints !== null,
        }
        : { present: false },
      idle: idle
        ? {
          present: true, version: idle.version, fps: idle.fps, loop: idle.loop,
          requestedLoop: idle.requestedLoop, firstFrameClosesLoop: idle.firstCloses,
          durationSec: idle.durationSec, seamMaxDiff: Math.round(idle.seamMaxDiff * 1e6) / 1e6,
          bones: idle.bones.length, morphs: idle.morphs.length,
          unresolvedBones: idle.unresolvedBones.slice(), unresolvedMorphs: idle.unresolvedMorphs.slice(),
        }
        : { present: false },
      report: rep
        ? {
          present: true,
          version: num(rep.version, 0),
          counts: rep.counts || null,
          coverage: rep.coverage || null,
          sdef: rep.sdef === true,
          textures: rep.textures || null,
          warningCount: Array.isArray(rep.warnings) ? rep.warnings.length : 0,
          warnings: Array.isArray(rep.warnings) ? rep.warnings.slice(0, 8) : [],
          errorCount: Array.isArray(rep.errors) ? rep.errors.length : 0,
          errors: Array.isArray(rep.errors) ? rep.errors.slice(0, 8) : [],
        }
        : { present: false },
    };
  }

  // ─────────────────── v3 烘焙待机（idle.json 关键帧）───────────────────

  /**
   * 把 `_bakedIdleRaw`（idle.json）编译成可直接采样的播放器状态。
   * 关键帧按**语义骨 id**（center/upperBody/head…）与语义组（blink…）解析：
   *   - 骨：`this.resolveBone()`（优先烘焙 rig，其次运行时推断）
   *   - morph：`this.resolveExpressionName()`（优先烘焙 expressions）
   * 不能解析的轨道跳过并记入 unresolved（不崩）。
   * 安全策略（与 VMD/Live2D Idle 的 `_idleLoopSafe` 同口径）：
   *   - 只有 `loop===true` 且 `firstFrameClosesLoop!==false` 且首尾最大差 < 1e-3 才循环；
   *   - 否则只播一遍，到末尾用 0.35s 淡出回绑定姿势（不硬切）。
   */
  _prepareBakedIdle() {
    const data = this._bakedIdleRaw;
    const doc = this.model;
    if (!data || typeof data !== 'object' || !doc) return null;
    const boneTracksRaw = Array.isArray(data.boneTracks) ? data.boneTracks : [];
    const morphTracksRaw = Array.isArray(data.morphTracks) ? data.morphTracks : [];
    const byBone = new Map();
    const unresolvedBones = [];
    for (const tr of boneTracksRaw) {
      if (!tr || typeof tr !== 'object') continue;
      const id = typeof tr.bone === 'string' ? tr.bone : '';
      if (!id) continue;
      const channel = tr.channel === 'translation' ? 'translation' : (tr.channel === 'rotation' ? 'rotation' : '');
      if (!channel) continue;
      const hit = this.resolveBone(id);
      if (!hit) {
        if (!unresolvedBones.includes(id)) unresolvedBones.push(id);
        continue;
      }
      const keys = [];
      if (Array.isArray(tr.keys)) {
        for (const k of tr.keys) {
          if (!Array.isArray(k) || !Number.isFinite(k[0])) continue;
          if (channel === 'translation' && k.length >= 4) {
            keys.push([num(k[0]), num(k[1]), num(k[2]), num(k[3])]);
          } else if (channel === 'rotation' && k.length >= 5) {
            keys.push([num(k[0]), num(k[1]), num(k[2]), num(k[3]), num(k[4])]);
          }
        }
      }
      if (!keys.length) continue;
      keys.sort((a, b) => a[0] - b[0]);
      let entry = byBone.get(hit.index);
      if (!entry) {
        entry = { boneIndex: hit.index, boneId: id, translation: null, rotation: null };
        byBone.set(hit.index, entry);
      }
      entry[channel] = keys;
    }
    const bones = Array.from(byBone.values());
    const morphs = [];
    const unresolvedMorphs = [];
    for (const tr of morphTracksRaw) {
      if (!tr || typeof tr !== 'object') continue;
      const name = typeof tr.morph === 'string' ? tr.morph : '';
      if (!name) continue;
      const hit = this.resolveExpressionName(name);
      if (!hit) {
        if (!unresolvedMorphs.includes(name)) unresolvedMorphs.push(name);
        continue;
      }
      const keys = [];
      if (Array.isArray(tr.keys)) {
        for (const k of tr.keys) {
          if (!Array.isArray(k) || !Number.isFinite(k[0])) continue;
          if (k.length >= 2) keys.push([num(k[0]), num(k[1])]);
        }
      }
      if (!keys.length) continue;
      keys.sort((a, b) => a[0] - b[0]);
      morphs.push({
        morphIndex: hit.index,
        morph: name,
        isBlink: hit.group === 'blink' || name === 'blink',
        keys,
      });
    }
    if (!bones.length && !morphs.length) return null;

    // 时长 / 首尾差（循环安全判据）
    let duration = num(data.durationSec, 0);
    let seam = 0;
    const seamOf = (keys, isQuat) => {
      if (!Array.isArray(keys) || keys.length < 2) return 0;
      const a = keys[0];
      const b = keys[keys.length - 1];
      if (isQuat) {
        let d1 = 0;
        let d2 = 0;
        for (let i = 1; i <= 4; i++) {
          const av = num(a[i], i === 4 ? 1 : 0);
          const bv = num(b[i], i === 4 ? 1 : 0);
          d1 = Math.max(d1, Math.abs(av - bv));
          d2 = Math.max(d2, Math.abs(av + bv));
        }
        return Math.min(d1, d2);
      }
      let d = 0;
      const comps = Math.min(a.length, b.length) - 1;
      for (let i = 1; i <= comps; i++) d = Math.max(d, Math.abs(num(a[i], 0) - num(b[i], 0)));
      return d;
    };
    for (const b of bones) {
      if (b.translation) {
        duration = Math.max(duration, b.translation[b.translation.length - 1][0]);
        seam = Math.max(seam, seamOf(b.translation, false));
      }
      if (b.rotation) {
        duration = Math.max(duration, b.rotation[b.rotation.length - 1][0]);
        seam = Math.max(seam, seamOf(b.rotation, true));
      }
    }
    for (const m of morphs) {
      duration = Math.max(duration, m.keys[m.keys.length - 1][0]);
      seam = Math.max(seam, seamOf(m.keys, false));
    }
    if (!(duration > 0)) duration = num(data.durationSec, 4) > 0 ? num(data.durationSec, 4) : 4;
    const requestedLoop = data.loop === true;
    const firstCloses = data.firstFrameClosesLoop !== false;
    const loop = requestedLoop && firstCloses && seam < 1e-3;

    // 口型 morph：烘焙 'mouth' 组首选（缺失时走合并视图的运行时兜底）
    let mouthIndex = -1;
    const mouthHit = this.resolveExpressionName('mouth');
    if (mouthHit) mouthIndex = mouthHit.index;
    else {
      const mouthAHit = this.resolveExpressionName('mouth.a');
      if (mouthAHit) mouthIndex = mouthAHit.index;
    }

    // 参数总线 eyeBlink 的接收 morph：优先用烘焙 morphTracks 里标了 isBlink 的轨道；
    // idle.json 没有 blink 轨道时（合法）仍解析语义组 blink / wink，保证总线眨眼不被静默丢掉
    // （PACKER_HANDOFF §13：烘焙待机「仍吃参数总线 eyeBlink / mouthOpen」）。
    let blinkIndex = -1;
    for (let i = 0; i < morphs.length; i++) {
      if (morphs[i].isBlink) { blinkIndex = morphs[i].morphIndex; break; }
    }
    if (blinkIndex < 0) {
      const blinkHit = this.resolveExpressionName('blink');
      if (blinkHit) blinkIndex = blinkHit.index;
    }

    const maxMorph = morphs.length + 2;
    const entries = [];
    for (let i = 0; i < maxMorph; i++) entries.push([0, 0]);
    const player = {
      version: num(data.version, 1),
      fps: num(data.fps, 30),
      requestedLoop,
      firstCloses,
      loop,
      seamMaxDiff: seam,
      durationSec: duration,
      bones,
      /** 烘焙已拥有的骨索引（overlay 只对这些骨做增量叠加；其余骨由 overlay 绝对写） */
      boneIndices: bones.map((b) => b.boneIndex),
      morphs,
      unresolvedBones,
      unresolvedMorphs,
      enabled: false,
      ownsPose: false,
      time: 0,
      blend: 1,
      mode: 'play',
      fadeT: 0,
      mouthIndex,
      blinkIndex,
      mouth: 0,
      stats: {
        frames: 0, boneWrites: 0, morphWrites: 0, loops: 0, fades: 0, releases: 0, mouthFrames: 0,
      },
      _rot: new Float64Array(4),
      _trans: new Float64Array(3),
      _morphOne: new Float64Array(1),
      _mIdx: new Int32Array(maxMorph),
      _mW: new Float64Array(maxMorph),
      _entries: entries,
    };
    this._bakedIdle = player;
    this.stats.bakedIdle = true;
    if (unresolvedBones.length > 0 || unresolvedMorphs.length > 0) {
      const msg = `[pmx] baked idle 有未解析轨道（已跳过）：${unresolvedBones.concat(unresolvedMorphs).join('、')}`;
      if (!doc.warnings.includes(msg)) doc.warnings.push(msg);
    }
    if (requestedLoop && !loop) {
      const msg = `[pmx] baked idle 首尾差 ${seam.toFixed(4)} ≥ 1e-3（或 firstFrameClosesLoop=false）→ 不循环，播完淡出回绑定姿势`;
      if (!doc.warnings.includes(msg)) doc.warnings.push(msg);
    }
    return player;
  }

  /** 烘焙待机交还姿势：驱动过的骨写回绑定位，morph 权重写回 0（morphs=false 时不动 morph） */
  _clearBakedPose(morphs = true) {
    const p = this._bakedIdle;
    if (!p) return false;
    const had = p.ownsPose;
    if (this.skeleton) {
      for (let i = 0; i < p.bones.length; i++) {
        this.setBonePose(p.bones[i].boneIndex, 0, 0, 0, 1, 0, 0, 0);
      }
    }
    if (morphs !== false && this.morphState) {
      const seen = new Set();
      for (let i = 0; i < p.morphs.length; i++) {
        const idx = p.morphs[i].morphIndex;
        if (!seen.has(idx)) {
          seen.add(idx);
          this.applyMorph(idx, 0);
        }
      }
      if (p.mouthIndex >= 0 && !seen.has(p.mouthIndex)) this.applyMorph(p.mouthIndex, 0);
      // 总线 eyeBlink 驱动的 blink morph（可能不在 p.morphs 轨道里）也要交还，否则关待机后残留。
      if (p.blinkIndex >= 0 && !seen.has(p.blinkIndex)) this.applyMorph(p.blinkIndex, 0);
    }
    p.ownsPose = false;
    if (had) {
      p.stats.releases++;
      this.stats.bakedIdleReleases = p.stats.releases;
      this.stats.idleReleaseCount = p.stats.releases;
    }
    this._poseDirty = true;
    return had;
  }

  /** 关闭 / 暂停烘焙待机：交还姿势并回到可重新开始的状态（下次 enable 从 t=0 播） */
  _releaseBakedIdle(morphs = true) {
    const p = this._bakedIdle;
    if (!p) return false;
    const had = this._clearBakedPose(morphs);
    p.enabled = false;
    p.time = 0;
    p.mode = 'play';
    p.fadeT = 0;
    p.mouth = 0;
    return had;
  }

  /**
   * 推进烘焙待机一帧：采样骨翻译/旋转 + morph 轨道（blink），再接参数总线的 eyeBlink / mouthOpen。
   * loop=false / 首尾不闭合：播到 durationSec 后用 0.35s 淡出回绑定姿势，然后停住（安全策略）。
   */
  _stepBakedIdle(dtSeconds, params) {
    const p = this._bakedIdle;
    if (!p || !p.enabled || this.disposed) return false;
    if (p.mode === 'done') return false;
    const dt = clamp(num(dtSeconds, 0), 0, 0.25);
    const prm = params && typeof params === 'object' ? params : null;
    p.stats.frames++;
    if (p.mode === 'play') {
      p.time += dt;
      if (p.time >= p.durationSec) {
        if (p.loop) {
          p.time = p.durationSec > 0 ? (p.time % p.durationSec) : 0;
          p.stats.loops++;
          this.stats.bakedIdleLoops = p.stats.loops;
        } else {
          p.time = p.durationSec;
          p.mode = 'fade';
          p.fadeT = 0;
        }
      }
    } else if (p.mode === 'fade') {
      p.fadeT += dt;
      if (p.fadeT >= BAKED_IDLE_FADE_SEC) {
        // 淡出完成：写回绑定姿势并**停住**（enabled 保持 true、mode='done'：
        // 宿主每帧都会 setIdleEnabled(true)，不能在这里置 enabled=false 否则会无限重播）
        this._clearBakedPose(true);
        p.mode = 'done';
        p.stats.fades++;
        this.stats.bakedIdleFades = p.stats.fades;
        return false;
      }
    }
    const t = p.mode === 'fade' ? p.durationSec : p.time;
    const fadeWeight = p.mode === 'fade' ? 1 - bakedEase(p.fadeT / BAKED_IDLE_FADE_SEC) : 1;
    const blend = clamp01(p.blend);
    const w = fadeWeight * blend;
    const r = p._rot;
    const tr = p._trans;
    let boneWrites = 0;
    for (let i = 0; i < p.bones.length; i++) {
      const b = p.bones[i];
      let tx = 0;
      let ty = 0;
      let tz = 0;
      if (b.translation) {
        bakedLinearAt(b.translation, t, 3, tr);
        tx = tr[0] * w;
        ty = tr[1] * w;
        tz = tr[2] * w;
      }
      let qx = 0;
      let qy = 0;
      let qz = 0;
      let qw = 1;
      if (b.rotation) {
        bakedQuatAt(b.rotation, t, r);
        if (w < 0.999999) bakedQuatSlerp(0, 0, 0, 1, r[0], r[1], r[2], r[3], w, r);
        qx = r[0];
        qy = r[1];
        qz = r[2];
        qw = r[3];
      }
      if (this.setBonePose(b.boneIndex, qx, qy, qz, qw, tx, ty, tz)) boneWrites++;
    }
    // morph：烘焙轨道（blink）+ 外部 eyeBlink（取更闭）+ 口型 mouthOpen
    const idxOut = p._mIdx;
    const wOut = p._mW;
    let count = 0;
    const addMorph = (index, weight) => {
      if (!(index >= 0 && index < this.morphState.count)) return;
      const ww = clamp01(weight);
      for (let i = 0; i < count; i++) {
        if (idxOut[i] === index) {
          if (ww > wOut[i]) wOut[i] = ww;
          return;
        }
      }
      idxOut[count] = index;
      wOut[count] = ww;
      count++;
    };
    const externalBlink = prm && prm.eyeBlink !== undefined ? 1 - clamp01(prm.eyeBlink) : 0;
    for (let i = 0; i < p.morphs.length; i++) {
      const m = p.morphs[i];
      bakedLinearAt(m.keys, t, 1, p._morphOne);
      let mw = p._morphOne[0] * w;
      if (m.isBlink) mw = Math.max(mw, externalBlink * w);
      addMorph(m.morphIndex, mw);
    }
    // 参数总线 eyeBlink：没有 blink 轨道时（或轨道是另一个 morph 时）也要生效；addMorph 对
    // 同一 morph 索引取 max，所以不会和上面轨道里的 externalBlink 叠加成 2 倍。
    if (p.blinkIndex >= 0 && externalBlink > 0) addMorph(p.blinkIndex, externalBlink * w);
    if (p.mouthIndex >= 0) {
      const target = prm && prm.mouthOpen !== undefined
        ? clamp01(prm.mouthOpen) : clamp01(this._idleParams.mouthOpen);
      const tau = 0.0875;
      const k = dt > 0 ? Math.min(1, dt / tau) : 1;
      p.mouth += (target - p.mouth) * k;
      if (Math.abs(target - p.mouth) < 1e-4) p.mouth = target;
      const mouthWeight = clamp01(p.mouth) * w;
      addMorph(p.mouthIndex, mouthWeight);
      if (mouthWeight > 0) p.stats.mouthFrames++;
    }
    if (count > 0 && this.morphState) {
      for (let i = 0; i < count; i++) {
        p._entries[i][0] = idxOut[i];
        p._entries[i][1] = wOut[i];
      }
      this.applyMorphWeights(p._entries, count);
    }
    p.ownsPose = boneWrites > 0 || count > 0;
    p.stats.boneWrites += boneWrites;
    p.stats.morphWrites += count;
    this.stats.bakedIdleFrames = p.stats.frames;
    return p.ownsPose;
  }

  /**
   * 参数总线快照 → idle 输入（**只读** params，写进复用对象）。
   * `eyeBlink`（1=睁眼）只在 idle 自己的眨眼之外额外「更闭」时才生效。
   */
  _readIdleParams(params) {
    const out = this._idleParams;
    if (!params || typeof params !== 'object') return out;
    out.mouthOpen = clamp01(num(params.mouthOpen, out.mouthOpen));
    out.eyeBlink = clamp01(num(params.eyeBlink, out.eyeBlink));
    out.lookX = clamp(num(params.lookX, out.lookX), -1, 1);
    out.lookY = clamp(num(params.lookY, out.lookY), -1, 1);
    // v2.0：心情/情绪透传给待机（`mood` 是字符串参数，参数总线默认 'neutral'）
    if (typeof params.mood === 'string') out.mood = params.mood;
    return out;
  }

  /**
   * 「有 VMD → 待机让位」的**帧前处理**（必须在 `vmdPlayer.update()` **之前**调用）。
   *
   * 为什么顺序重要：让位时要 `release()` 把待机写过的骨交还绑定位，如果这一步排在 VMD
   * 之后，就会把 VMD 刚写好的姿势清成单位四元数（表现为「一播 VMD 模型就站回 T 姿态」）。
   */
  _preFrameIdle() {
    if (!this.idleEnabled) return false;
    if (!this.vmdPlayer) return false;
    if (!this.idlePausedByVmd) {
      this.idlePausedByVmd = true;
      // 烘焙 idle 与程序化 overlay 一起让位：两道都交还骨骼（morphs:false 保住 VMD 的表情轨道）
      if (this._bakedIdle) this._releaseBakedIdle(false);
      if (this.idle) this.idle.setEnabled(false, { morphs: false });
      // morphs:false —— VMD 的表情轨道不能被待机清零（骨骼照常交还）
      if (this.idle) this.stats.idleReleaseCount = this.idle.stats.releases;
    }
    this.stats.idlePausedFrames++;
    return true;
  }

  /**
   * 本帧推进待机（内部）：**有 VMD 播放器就让位**（默认不叠加，避免两套驱动打架）。
   * @returns {boolean} 本帧是否真的驱动了姿势
   */
  _stepIdle(dtSeconds) {
    if (!this.idleEnabled || this.disposed) return false;
    if (this.vmdPlayer) {
      // 兜底：调用方没走 updateAnimation（没调 _preFrameIdle）时也能正确让位
      this._preFrameIdle();
      return false;
    }
    const dt = num(dtSeconds, 0);
    let driven = false;
    // ① 烘焙 idle 先写它拥有的通道（center/upperBody/head + blink/mouth）
    if (this._bakedIdle) {
      const p = this._bakedIdle;
      if (!p.enabled) {
        // VMD 停止后自动恢复（与程序化 idle 同一套语义）
        this.idlePausedByVmd = false;
        p.enabled = true;
        p.time = 0;
        p.mode = 'play';
        p.fadeT = 0;
        p.mouth = 0;
      }
      if (this._stepBakedIdle(dt, this._idleParams)) driven = true;
    }
    // ② 程序化 IdlePose（烘焙模式下是 overlay：restPose + poke + 偶发动作池）以增量叠加在其上
    if (this.idle) {
      // VMD 停止后自动恢复（stopVmd 会把 idlePausedByVmd 清掉）
      if (!this.idle.enabled) {
        this.idlePausedByVmd = false;
        this.idle.setEnabled(true);
        this.idle.reset();
      }
      if (this.idle.update(dt, this._idleParams)) driven = true;
    }
    if (driven) {
      this.stats.idleFrames++;
      this._poseDirty = true;
    }
    return driven;
  }


  /**
   * 渲染循环入口：推进 VMD 时间（FK 写局部姿势）→ **M7 内置待机**（无 VMD 时）→ **M4 物理步进**。
   *
   * 顺序严格是 **FK（VMD 或待机）→ 物理（刚体/关节）→ [物理后 FK]**，蒙皮仍由
   * `update(dtMs, params)` 惰性重算（保持 M1/M2 语义）。物理关闭时这里与 M3 完全一致。
   *
   * **待机与 VMD 不叠加**：挂着 VMD 播放器时本帧待机让位（`stats.idlePausedFrames++`），
   * `stopVmd()` 之后自动恢复。
   *
   * @param {number} dtSeconds 帧间隔（秒）
   * @returns {boolean} 是否有播放器在驱动
   */
  updateAnimation(dtSeconds) {
    // 先撤回上一帧情绪对 morph 权重的叠加；随后 VMD/idle 写基权重，update() 再统一叠回情绪。
    this._revertEmotionWeights();
    // 「有 VMD → 待机让位」必须在 VMD 写姿势**之前**（否则 release 会把 VMD 姿态清掉）
    this._preFrameIdle();
    const playing = this.vmdPlayer ? this.vmdPlayer.update(dtSeconds) : false;
    this._idleStepped = this._stepIdle(dtSeconds);
    // 本帧是否已经「喂过」物理：只要带正 dt 调了 physics.step（哪怕固定子步累加器还没满、
    // 返回 0 子步），update() 就不能再喂一次 dt。旧实现按「返回 >0 子步」判定：高刷帧
    // （dt=8ms < 1/60s）下 updateAnimation 返回 0 → 同帧 update() 又加 8ms → 物理 2× 速度。
    if (num(dtSeconds, 0) > 0 && this.physics && this.physicsEnabled && !this.disposed) {
      this._physicsStepped = true;
    }
    if (this._stepPhysics(dtSeconds) > 0) this._physicsStepped = true;
    return playing;
  }

  // ───────────────────────── M4：物理（刚体 + 关节）─────────────────────────

  /**
   * 开/关物理。**关闭时完全跳过**：不读骨骼、不跑子步、不写位姿、`stats.physicsMs` 保持 0，
   * 骨骼回到 VMD/绑定姿势（物理覆盖被清掉），因此关闭后的画面与「没有物理」逐字节一致。
   *
   * @param {boolean} enabled
   * @returns {this}
   */
  setPhysicsEnabled(enabled) {
    const next = enabled === true;
    if (!this.physics) {
      this.physicsEnabled = false;
      this.stats.physicsEnabled = false;
      return this;
    }
    if (next === this.physicsEnabled) return this;
    this.physicsEnabled = next;
    this.stats.physicsEnabled = next;
    this.physics.setEnabled(next);
    this._physicsPose = next ? this.physics.pose : null;
    if (!next) {
      // 清覆盖：FK 回到 VMD/绑定姿势（不残留在上一次物理结果）
      this.physics.pose.flags.fill(0);
      this.physics.pose.count = 0;
    }
    this._poseDirty = true;
    return this;
  }

  /** 物理状态快照（冷路径；`available = false` 表示模型没骨骼/物理初始化失败） */
  getPhysicsInfo() {
    const physics = this.physics;
    if (!physics) {
      return {
        available: false,
        enabled: false,
        bodies: 0,
        joints: 0,
        support: MMD_PHYSICS_SUPPORT,
      };
    }
    const info = physics.getInfo();
    info.available = true;
    info.enabled = this.physicsEnabled;
    info.support = MMD_PHYSICS_SUPPORT;
    info.adapterStats = {
      frames: this.stats.physicsFrames,
      ms: this.stats.physicsMs,
      msTotal: this.stats.physicsMsTotal,
      msAvg: this.stats.physicsMsAvg,
      steps: this.stats.physicsSteps,
      substeps: this.stats.physicsSubsteps,
      bonesWritten: this.stats.physicsBonesWritten,
      sleeping: this.stats.physicsSleeping,
      contacts: this.stats.physicsContacts,
      errors: this.stats.physicsErrors,
    };
    return info;
  }

  /**
   * 刚体列表（名称/模式/形状/质量/骨骼/睡眠状态；调试与预览面板用，冷路径）。
   * @returns {object[]}
   */
  listPhysicsBodies() {
    if (!this.physics) return [];
    const list = [];
    for (let i = 0; i < this.physics.bodyCount; i++) list.push(this.physics.describeBody(i));
    return list;
  }

  /** 关节列表（限位/弹簧/模式；调试用，冷路径） */
  listPhysicsJoints() {
    if (!this.physics) return [];
    const list = [];
    for (let i = 0; i < this.physics.jointCount; i++) list.push(this.physics.describeJoint(i));
    return list;
  }

  /** 物理回到 PMX 绑定姿势（速度清零、解除睡眠、清掉骨骼覆盖） */
  resetPhysics() {
    if (!this.physics) return this;
    this.physics.reset();
    this._physicsStepped = false;
    this._poseDirty = true;
    return this;
  }

  /**
   * 物理步进（内部）：`physics.step()` 自己会先 `ensurePose()`（FK）→ 子步 → 写覆盖，
   * 这里再跑一次 FK 让覆盖生效（物理后变形），最后标记姿势脏 → `update()` 里蒙皮。
   * @returns {number} 本帧子步数（0 = 没跑/物理关闭）
   */
  _stepPhysics(dtSeconds) {
    const physics = this.physics;
    if (!physics || !this.physicsEnabled || this.disposed) return 0;
    const dt = num(dtSeconds, 0);
    if (!(dt > 0)) return 0;
    const started = nowMs();
    let steps = 0;
    try {
      steps = physics.step(dt);
    } catch (err) {
      // 物理异常不能拖垮渲染：关闭物理、记录告警，下一帧退回 M3 行为
      this.stats.physicsErrors++;
      this.physicsEnabled = false;
      this.stats.physicsEnabled = false;
      this._physicsPose = null;
      physics.setEnabled(false);
      if (this.model && Array.isArray(this.model.warnings)) {
        this.model.warnings.push(`[pmx] 物理步进异常（已自动关闭物理）：${err && err.message ? err.message : err}`);
      }
      return 0;
    }
    const elapsed = nowMs() - started;
    const stats = this.stats;
    stats.physicsMs = elapsed;
    stats.physicsSubsteps = steps;
    if (steps > 0) {
      stats.physicsFrames++;
      stats.physicsMsTotal += elapsed;
      stats.physicsMsAvg = stats.physicsMsTotal / stats.physicsFrames;
      stats.physicsSteps += steps;
      // 物理后 FK：让被物理接管的骨骼世界位姿生效（子骨骼与蒙皮都看到）
      this._evaluateBones();
      this._poseDirty = true;
    }
    const ps = physics.stats;
    stats.physicsBonesWritten = ps.bonesWritten;
    stats.physicsSleeping = ps.sleeping;
    stats.physicsContacts = ps.contacts;
    return steps;
  }

  /** VMD 播放状态快照（没有播放器返回 null；冷路径） */
  get animationState() {
    return this.vmdPlayer ? this.vmdPlayer.getState() : null;
  }

  /**
   * 骨骼世界矩阵求值（父→子一次遍历，零分配）。
   *
   * 局部变换 = `T(offset + 用户位移 + morph 位移) · R(用户旋转 ⊗ morph 旋转)`，
   * 世界变换 = `World_parent · Local`。绑定姿势下所有旋转是单位四元数、位移为 0，
   * 于是 `World_i = T(position_i)`，蒙皮矩阵为恒等 → **顶点不歪**。
   */
  _evaluateBones() {
    if (!this.skeleton) return;
    // IK 旋转量**必须**在 FK 之前清零：否则第一趟 FK 用的是上一帧的 IK 残留姿势，
    // 复位 / 换姿势时链骨会被陈旧状态拽住（实测 HK416 复位后 0.0262 的残留）。
    this._clearIkRot();
    // 第一趟：FK（付与 + 干净姿势；此时 IK リンク回転量 = 单位）
    this._fkPass();
    // 第二趟：IK 解算（会改写链骨的 IK リンク回転量）→ 再跑一趟 FK 把结果传播到子树
    const chains = this._ikChains;
    if (chains && chains.length > 0) {
      const solved = this._solveIkChains();
      if (solved >= 0) this._fkPass();
    }
    const stats = this.stats;
    stats.inheritBones = this.skeleton.inheritCount;
    stats.ikChains = chains ? chains.length : 0;
    stats.ikSolved = this._ikSolved;
    stats.ikUnsolved = this._ikUnsolved;
    stats.ikIterations = this._ikIterations;
  }

  /**
   * 骨骼世界矩阵求值（父→子一次遍历，零分配）。
   *
   * 局部变换 = `T(offset + 用户位移 + morph 位移) · R(用户旋转 ⊗ morph 旋转)`，
   * 世界变换 = `World_parent · Local`。绑定姿势下所有旋转是单位四元数、位移为 0，
   * 于是 `World_i = T(position_i)`，蒙皮矩阵为恒等 → **顶点不歪**。
   *
   * ── M5：付与（inherit）────────────────────────────────────────────────────
   * 规范口径见 `_prepareSkeleton` 里的静态表注释。一句话：
   *   q_local = slerp(I, q_付与親の回転量, 付与率) ⊗ q_ユーザー ⊗ q_回転モーフ ⊗ q_IKリンク
   *   t_local = t_付与親の移動量 · 付与率 + t_ユーザー + t_移動モーフ
   * 「付与親の回転量/移動量」不是世界状态（规范：親の親子変形は付与対象外），
   * 所以本函数把每根骨的 `OWN`（用户⊗morph）、`IR/ITR`（付与量）、`PLQ`（付与前+IK前）
   * 都留在实例缓冲里，供子骨骼与 IK 解算读取 —— 零分配、父先子后一次遍历。
   */
  _fkPass() {
    const sk = this.skeleton;
    if (!sk) return;
    const n = sk.count;
    const parent = sk.parent;
    const bindPos = sk.bindPos;
    const offset = sk.offset;
    const localRot = sk.localRot;
    const localTrans = sk.localTrans;
    const morphRot = sk.morphRot;
    const morphTrans = sk.morphTrans;
    const inhIndex = sk.inheritIndex;
    const inhFlags = sk.inheritFlags;
    const inhWeight = sk.inheritWeight;
    const isIkLink = sk.isIkLink;
    const R = this._boneRot;
    const T = this._boneTrans;
    const ST = this._boneSkinTrans;
    const WQ = this._boneWorldQuat;
    const OWN = this._boneOwnQuat;
    const LQ = this._boneLocalQuat;
    const PLQ = this._bonePreLocalQuat;
    const PWQ = this._bonePreWorldQuat;
    const IR = this._boneInheritRot;
    const ITR = this._boneInheritTrans;
    const IROT = this._ikRot;
    const qScratch = this._qScratch;
    const irScratch = this._ikScratchA;
    const matScratch = this._mat3Scratch;
    // ── M4：物理写回的「世界位姿覆盖」（null = 物理关闭，行为与 M2 完全一致）──
    const pose = this._physicsPose;
    const poseFlags = pose ? pose.flags : null;
    const posePos = pose ? pose.pos : null;
    const poseQuat = pose ? pose.quat : null;
    const order = sk.order;

    for (let oi = 0; oi < n; oi++) {
      const i = order[oi];
      const i4 = i * 4;
      const i3 = i * 3;
      const i9 = i * 9;
      const p = parent[i];
      if (poseFlags !== null && poseFlags[i] === 1) {
        // 物理接管这根骨骼：世界旋转/位移直接采用物理给的值（局部值本帧不参与）
        const oqx = poseQuat[i4];
        const oqy = poseQuat[i4 + 1];
        const oqz = poseQuat[i4 + 2];
        const oqw = poseQuat[i4 + 3];
        WQ[i4] = oqx; WQ[i4 + 1] = oqy; WQ[i4 + 2] = oqz; WQ[i4 + 3] = oqw;
        const qp = this._ikQuat;
        qp[0] = oqx; qp[1] = oqy; qp[2] = oqz; qp[3] = oqw;
        quatToMat3(qp, matScratch);
        for (let k = 0; k < 9; k++) R[i9 + k] = matScratch[k];
        T[i3] = posePos[i3];
        T[i3 + 1] = posePos[i3 + 1];
        T[i3 + 2] = posePos[i3 + 2];
        // 让「局部状态」缓存自洽（局部付与 / 子骨骼要读；物理骨的局部值本帧无意义）
        if (p >= 0) {
          const p4 = p * 4;
          quatConjugate(WQ[p4], WQ[p4 + 1], WQ[p4 + 2], WQ[p4 + 3], qScratch);
          quatMulInto(qScratch[0], qScratch[1], qScratch[2], qScratch[3],
            oqx, oqy, oqz, oqw, qScratch);
        } else {
          qScratch[0] = oqx; qScratch[1] = oqy; qScratch[2] = oqz; qScratch[3] = oqw;
        }
        OWN[i4] = qScratch[0]; OWN[i4 + 1] = qScratch[1];
        OWN[i4 + 2] = qScratch[2]; OWN[i4 + 3] = qScratch[3];
        LQ[i4] = qScratch[0]; LQ[i4 + 1] = qScratch[1];
        LQ[i4 + 2] = qScratch[2]; LQ[i4 + 3] = qScratch[3];
        PLQ[i4] = qScratch[0]; PLQ[i4 + 1] = qScratch[1];
        PLQ[i4 + 2] = qScratch[2]; PLQ[i4 + 3] = qScratch[3];
        PWQ[i4] = oqx; PWQ[i4 + 1] = oqy; PWQ[i4 + 2] = oqz; PWQ[i4 + 3] = oqw;
      } else {
      // 自分量：用户旋转 ⊗ morph 旋转
      let qx = localRot[i4];
      let qy = localRot[i4 + 1];
      let qz = localRot[i4 + 2];
      let qw = localRot[i4 + 3];
      const mx = morphRot[i4];
      const my = morphRot[i4 + 1];
      const mz = morphRot[i4 + 2];
      const mw = morphRot[i4 + 3];
      if (mx !== 0 || my !== 0 || mz !== 0 || mw !== 1) {
        quatMulInto(qx, qy, qz, qw, mx, my, mz, mw, qScratch);
        qx = qScratch[0];
        qy = qScratch[1];
        qz = qScratch[2];
        qw = qScratch[3];
      }
      OWN[i4] = qx;
      OWN[i4 + 1] = qy;
      OWN[i4 + 2] = qz;
      OWN[i4 + 3] = qw;
      let tx = offset[i3] + localTrans[i3] + morphTrans[i3];
      let ty = offset[i3 + 1] + localTrans[i3 + 1] + morphTrans[i3 + 1];
      let tz = offset[i3 + 2] + localTrans[i3 + 2] + morphTrans[i3 + 2];
      // ── 付与（M5）──
      const ifl = inhFlags[i];
      if (ifl !== 0) {
        const ip = inhIndex[i];
        if (ip >= 0 && ip < n) {
          const w = inhWeight[i];
          const ip4 = ip * 4;
          const ip3 = ip * 3;
          // 付与親の「回転量 / 移動量」（不是世界状态）
          let sx = 0;
          let sy = 0;
          let sz = 0;
          let sqx;
          let sqy;
          let sqz;
          let sqw;
          if ((ifl & 1) !== 0) {
            // ローカル付与：付与親の**局部変形量（行列）の回転成分** + 局部移動量
            sqx = LQ[ip4];
            sqy = LQ[ip4 + 1];
            sqz = LQ[ip4 + 2];
            sqw = LQ[ip4 + 3];
            sx = localTrans[ip3] + morphTrans[ip3] + ITR[ip3];
            sy = localTrans[ip3 + 1] + morphTrans[ip3 + 1] + ITR[ip3 + 1];
            sz = localTrans[ip3 + 2] + morphTrans[ip3 + 2] + ITR[ip3 + 2];
          } else if (inhFlags[ip] !== 0) {
            // 多重付与：用付与親保存的「付与回転量 / 付与移動量」
            sqx = IR[ip4];
            sqy = IR[ip4 + 1];
            sqz = IR[ip4 + 2];
            sqw = IR[ip4 + 3];
            sx = ITR[ip3];
            sy = ITR[ip3 + 1];
            sz = ITR[ip3 + 2];
          } else {
            // 付与親の ユーザー回転 ⊗ 回転モーフ / ユーザー移動 + 移動モーフ
            sqx = OWN[ip4];
            sqy = OWN[ip4 + 1];
            sqz = OWN[ip4 + 2];
            sqw = OWN[ip4 + 3];
            sx = localTrans[ip3] + morphTrans[ip3];
            sy = localTrans[ip3 + 1] + morphTrans[ip3 + 1];
            sz = localTrans[ip3 + 2] + morphTrans[ip3 + 2];
          }
          // 付与親が IK リンクなら、その IK リンク回転量も掛ける（規範 1.2）
          if (isIkLink[ip] === 1) {
            quatMulInto(sqx, sqy, sqz, sqw,
              IROT[ip4], IROT[ip4 + 1], IROT[ip4 + 2], IROT[ip4 + 3], qScratch);
            sqx = qScratch[0];
            sqy = qScratch[1];
            sqz = qScratch[2];
            sqw = qScratch[3];
          }
          // 付与率补正：slerp(I, q_src, w)（负付与率 = 反向抵消，腰キャンセル 用）
          quatSlerpFromIdentity(sqx, sqy, sqz, sqw, w, irScratch);
          IR[i4] = irScratch[0];
          IR[i4 + 1] = irScratch[1];
          IR[i4 + 2] = irScratch[2];
          IR[i4 + 3] = irScratch[3];
          ITR[i3] = sx * w;
          ITR[i3 + 1] = sy * w;
          ITR[i3 + 2] = sz * w;
          // q = q_inherit ⊗ q_own ; t = t_own + t_src · w
          quatMulInto(IR[i4], IR[i4 + 1], IR[i4 + 2], IR[i4 + 3], qx, qy, qz, qw, qScratch);
          qx = qScratch[0];
          qy = qScratch[1];
          qz = qScratch[2];
          qw = qScratch[3];
          tx += ITR[i3];
          ty += ITR[i3 + 1];
          tz += ITR[i3 + 2];
        }
      }
      // 保存「不含 IK 的局部旋转」（IK 解算换算旋转轴用）
      PLQ[i4] = qx;
      PLQ[i4 + 1] = qy;
      PLQ[i4 + 2] = qz;
      PLQ[i4 + 3] = qw;
      // ⊗ IK リンク回転量（規範 3：IK リンクなら最後に掛ける）
      if (isIkLink[i] === 1) {
        quatMulInto(qx, qy, qz, qw,
          IROT[i4], IROT[i4 + 1], IROT[i4 + 2], IROT[i4 + 3], qScratch);
        qx = qScratch[0];
        qy = qScratch[1];
        qz = qScratch[2];
        qw = qScratch[3];
      }
      LQ[i4] = qx;
      LQ[i4 + 1] = qy;
      LQ[i4 + 2] = qz;
      LQ[i4 + 3] = qw;
      if (p < 0) {
        WQ[i4] = qx; WQ[i4 + 1] = qy; WQ[i4 + 2] = qz; WQ[i4 + 3] = qw;
        const qp = this._ikQuat;
        qp[0] = qx; qp[1] = qy; qp[2] = qz; qp[3] = qw;
        quatToMat3(qp, matScratch);
        for (let k = 0; k < 9; k++) R[i9 + k] = matScratch[k];
        T[i3] = tx;
        T[i3 + 1] = ty;
        T[i3 + 2] = tz;
        PWQ[i4] = PLQ[i4]; PWQ[i4 + 1] = PLQ[i4 + 1];
        PWQ[i4 + 2] = PLQ[i4 + 2]; PWQ[i4 + 3] = PLQ[i4 + 3];
      } else {
        const p4 = p * 4;
        const p3 = p * 3;
        const p9 = p * 9;
        // 「不含 IK 的世界旋转」：IK 旋转轴要换算到这个帧里再左乘
        quatMulInto(WQ[p4], WQ[p4 + 1], WQ[p4 + 2], WQ[p4 + 3],
          PLQ[i4], PLQ[i4 + 1], PLQ[i4 + 2], PLQ[i4 + 3], qScratch);
        PWQ[i4] = qScratch[0];
        PWQ[i4 + 1] = qScratch[1];
        PWQ[i4 + 2] = qScratch[2];
        PWQ[i4 + 3] = qScratch[3];
        // 世界四元数 = 父世界四元数 ⊗ 局部
        quatMulInto(PWQ[i4], PWQ[i4 + 1], PWQ[i4 + 2], PWQ[i4 + 3],
          IROT[i4], IROT[i4 + 1], IROT[i4 + 2], IROT[i4 + 3], qScratch);
        WQ[i4] = qScratch[0];
        WQ[i4 + 1] = qScratch[1];
        WQ[i4 + 2] = qScratch[2];
        WQ[i4 + 3] = qScratch[3];
        const qp = this._ikQuat;
        qp[0] = qScratch[0]; qp[1] = qScratch[1]; qp[2] = qScratch[2]; qp[3] = qScratch[3];
        quatToMat3(qp, matScratch);
        for (let k = 0; k < 9; k++) R[i9 + k] = matScratch[k];
        const rp0 = R[p9];
        const rp1 = R[p9 + 1];
        const rp2 = R[p9 + 2];
        const rp3 = R[p9 + 3];
        const rp4 = R[p9 + 4];
        const rp5 = R[p9 + 5];
        const rp6 = R[p9 + 6];
        const rp7 = R[p9 + 7];
        const rp8 = R[p9 + 8];
        T[i3] = rp0 * tx + rp1 * ty + rp2 * tz + T[p3];
        T[i3 + 1] = rp3 * tx + rp4 * ty + rp5 * tz + T[p3 + 1];
        T[i3 + 2] = rp6 * tx + rp7 * ty + rp8 * tz + T[p3 + 2];
      }
      } // end：物理未接管的骨骼（M2 原有路径）
      // 蒙皮矩阵平移：t - R·bindPos（把模型空间的绑定姿势顶点搬到当前姿势）
      const r0 = R[i9];
      const r1 = R[i9 + 1];
      const r2 = R[i9 + 2];
      const r3 = R[i9 + 3];
      const r4 = R[i9 + 4];
      const r5 = R[i9 + 5];
      const r6 = R[i9 + 6];
      const r7 = R[i9 + 7];
      const r8 = R[i9 + 8];
      const bp0 = bindPos[i3];
      const bp1 = bindPos[i3 + 1];
      const bp2 = bindPos[i3 + 2];
      ST[i3] = T[i3] - (r0 * bp0 + r1 * bp1 + r2 * bp2);
      ST[i3 + 1] = T[i3 + 1] - (r3 * bp0 + r4 * bp1 + r5 * bp2);
      ST[i3 + 2] = T[i3 + 2] - (r6 * bp0 + r7 * bp1 + r8 * bp2);
    }
  }

  /**
   * CCD IK 解算（M5；PMX 规范「IK リンク回転量」）。
   *
   * 每链约束（见 `_prepareSkeleton`）：**链接 ≤ 8**（`PMX_IK_MAX_LINKS`）、
   * **迭代 ≤ 40**（`PMX_IK_MAX_ITERATIONS`；PMX 的 loopCount 常是 80/140，我们夹到 40 ——
   * 腿链通常 3~6 次就收敛，夹上限只影响病态输入）。超限时**保留最后解**（不抖动、不回滚）。
   *
   * 一步 CCD 的几何（MMD 同款）：把链骨绕它的**世界原点**旋转，使
   * 「链骨 → IK 目标骨」与「链骨 → IK 骨（目标点）」两个方向夹角减小：
   *   - 夹角 = acos(dot)，夹到 `limitRadian`（PMX 的「1 回あたりの制限角度」）；
   *   - 旋转轴 = cross(现在方向, 目标方向)，换算到**该骨不含 IK 的局部帧**再左乘 IK 回転量；
   *   - 链接若带角度限制（欧拉 XYZ 的 min/max），把**累计局部旋转**夹进范围再回写。
   * 每次旋转后只重算这条链骨路径上的世界变换（≤9 根骨），不做全模型 FK。
   *
   * @returns {number} 实际参与解算的链数（0 = 没有链）
   */
  /**
   * 清零所有 IK 链接旋转量（单位四元数）。每帧在 FK 之前调用一次 ——
   * IK 是「每帧从干净姿势重新解算」的量，绝不能跨帧累积（否则会抖、会在复位时拽住链骨）。
   */
  _clearIkRot() {
    const chains = this._ikChains;
    const IROT = this._ikRot;
    if (!chains || !IROT) return;
    for (let ci = 0; ci < chains.length; ci++) {
      const links = chains[ci].links;
      for (let li = 0; li < links.length; li++) {
        const b4 = links[li].boneIndex * 4;
        IROT[b4] = 0;
        IROT[b4 + 1] = 0;
        IROT[b4 + 2] = 0;
        IROT[b4 + 3] = 1;
      }
    }
  }

  _solveIkChains() {
    const chains = this._ikChains;
    const sk = this.skeleton;
    if (!chains || chains.length === 0 || !sk) {
      this._ikSolved = 0;
      this._ikUnsolved = 0;
      this._ikIterations = 0;
      return 0;
    }
    const IROT = this._ikRot;
    const q = this._ikScratchA;
    const q2 = this._ikScratchB;
    const q3 = this._ikScratchC;
    const euler = this._ikEuler;
    const stats = this.stats;
    let solved = 0;
    let unsolved = 0;
    let iterations = 0;
    let angleClamped = 0;
    for (let ci = 0; ci < chains.length; ci++) {
      const chain = chains[ci];
      const links = chain.links;
      const goal = chain.index;
      const target = chain.targetIndex;
      if (links.length === 0) {
        unsolved++;
        continue;
      }
      const maxIter = Math.min(chain.loopCount > 0 ? chain.loopCount : 1, PMX_IK_MAX_ITERATIONS);
      const limit = chain.limitRadian > 0 ? chain.limitRadian : Math.PI;
      // 目标点 = 目标骨的绑定位置 + IK 骨的位移（Δ = 当前世界 − 绑定）。
      // 复位时 Δ = 0 ⇒ 目标点就是目标骨自身 ⇒ 距离 0 ⇒ 不旋转（绑定姿势不变）。
      const bind = sk.bindPos;
      const T0 = this._boneTrans;
      const goalX = bind[target * 3] + (T0[goal * 3] - bind[goal * 3]);
      const goalY = bind[target * 3 + 1] + (T0[goal * 3 + 1] - bind[goal * 3 + 1]);
      const goalZ = bind[target * 3 + 2] + (T0[goal * 3 + 2] - bind[goal * 3 + 2]);
      // 链骨路径（root → effector）：旋转后按深度升序重算世界变换
      const path = this._ikPathScratch;
      path.length = 0;
      for (let li = 0; li < links.length; li++) {
        const b = links[li].boneIndex;
        if (path.indexOf(b) < 0) path.push(b);
      }
      if (path.indexOf(target) < 0) path.push(target);
      path.sort((a, b) => (sk.depth[a] - sk.depth[b]) || (a - b));
      let reached = false;
      let iter = 0;
      for (; iter < maxIter; iter++) {
        // 已经到位就不迭代（绑定姿势 / 已收敛的链 → 0 次，不白写世界矩阵）
        {
          const T = this._boneTrans;
          const ddx = T[target * 3] - goalX;
          const ddy = T[target * 3 + 1] - goalY;
          const ddz = T[target * 3 + 2] - goalZ;
          if (Math.sqrt(ddx * ddx + ddy * ddy + ddz * ddz) < PMX_IK_TOLERANCE) {
            reached = true;
            break;
          }
        }
        iterations++;
        for (let li = 0; li < links.length; li++) {
          const link = links[li];
          const b = link.boneIndex;
          const b3 = b * 3;
          const b4 = b * 4;
          const T = this._boneTrans;
          const ox = T[b3];
          const oy = T[b3 + 1];
          const oz = T[b3 + 2];
          const ex = T[target * 3] - ox;
          const ey = T[target * 3 + 1] - oy;
          const ez = T[target * 3 + 2] - oz;
          const gx = goalX - ox;
          const gy = goalY - oy;
          const gz = goalZ - oz;
          const el = Math.sqrt(ex * ex + ey * ey + ez * ez);
          const gl = Math.sqrt(gx * gx + gy * gy + gz * gz);
          if (!(el > 1e-6) || !(gl > 1e-6)) continue;
          const cos = (ex * gx + ey * gy + ez * gz) / (el * gl);
          let angle = Math.acos(cos > 1 ? 1 : (cos < -1 ? -1 : cos));
          if (!(angle > 1e-6)) continue;
          if (angle > limit) {
            angle = limit;
            angleClamped++;
          }
          let ax = ey * gz - ez * gy;
          let ay = ez * gx - ex * gz;
          let az = ex * gy - ey * gx;
          const alen = Math.sqrt(ax * ax + ay * ay + az * az);
          if (!(alen > 1e-9)) continue;
          ax /= alen;
          ay /= alen;
          az /= alen;
          // 世界轴 → 「该骨不含 IK 的世界帧」的逆 → 局部轴
          const PWQ = this._bonePreWorldQuat;
          quatConjugate(PWQ[b4], PWQ[b4 + 1], PWQ[b4 + 2], PWQ[b4 + 3], q);
          quatRotateVector(q[0], q[1], q[2], q[3], ax, ay, az, this._ikAxis);
          const axis = this._ikAxis;
          quatFromAxisAngleInto(axis[0], axis[1], axis[2], angle, q2);
          // q_ik' = delta ⊗ q_ik（局部帧里左乘）
          quatMulInto(q2[0], q2[1], q2[2], q2[3], IROT[b4], IROT[b4 + 1], IROT[b4 + 2], IROT[b4 + 3], q3);
          IROT[b4] = q3[0];
          IROT[b4 + 1] = q3[1];
          IROT[b4 + 2] = q3[2];
          IROT[b4 + 3] = q3[3];
          // 链接角度限制：夹「局部累计旋转」（欧拉 XYZ）
          if (link.hasLimit && link.limit && link.limit.min && link.limit.max) {
            const PLQ = this._bonePreLocalQuat;
            quatMulInto(PLQ[b4], PLQ[b4 + 1], PLQ[b4 + 2], PLQ[b4 + 3],
              IROT[b4], IROT[b4 + 1], IROT[b4 + 2], IROT[b4 + 3], q3);
            quatToEulerXYZ(q3, euler);
            const min = link.limit.min;
            const max = link.limit.max;
            let clamped = false;
            for (let k = 0; k < 3; k++) {
              const lo = num(min[k], -Math.PI);
              const hi = num(max[k], Math.PI);
              if (lo <= hi) {
                if (euler[k] < lo) { euler[k] = lo; clamped = true; }
                else if (euler[k] > hi) { euler[k] = hi; clamped = true; }
              }
            }
            if (clamped) {
              quatFromEulerXYZ(euler[0], euler[1], euler[2], q2);
              // q_ik = PLQ⁻¹ ⊗ q_clamped
              quatConjugate(PLQ[b4], PLQ[b4 + 1], PLQ[b4 + 2], PLQ[b4 + 3], q);
              quatMulInto(q[0], q[1], q[2], q[3], q2[0], q2[1], q2[2], q2[3], q3);
              IROT[b4] = q3[0];
              IROT[b4 + 1] = q3[1];
              IROT[b4 + 2] = q3[2];
              IROT[b4 + 3] = q3[3];
            }
          }
          this._recomputeChainPath(path);
        }
        const T = this._boneTrans;
        const dx = T[target * 3] - goalX;
        const dy = T[target * 3 + 1] - goalY;
        const dz = T[target * 3 + 2] - goalZ;
        if (Math.sqrt(dx * dx + dy * dy + dz * dz) < PMX_IK_TOLERANCE) {
          reached = true;
          break;
        }
      }
      if (reached) solved++;
      else unsolved++;
    }
    this._ikSolved = solved;
    this._ikUnsolved = unsolved;
    this._ikIterations = iterations;
    stats.ikSolved = solved;
    stats.ikUnsolved = unsolved;
    stats.ikIterations = iterations;
    stats.ikAngleClamped = angleClamped;
    return solved;
  }

  /**
   * IK 解算中的**局部重算**：只把链骨路径上的世界变换刷新一遍（≤9 根骨）。
   * 与 `_fkPass` 的差别：不重算付与量（IK 只改 IK リンク回転量，付与源是本骨以外的量）、
   * 也不碰其它骨骼 —— 这是 CCD 每步都能承受的开销。
   */
  _recomputeChainPath(path) {
    const sk = this.skeleton;
    const parent = sk.parent;
    const bindPos = sk.bindPos;
    const offset = sk.offset;
    const localTrans = sk.localTrans;
    const morphTrans = sk.morphTrans;
    const R = this._boneRot;
    const T = this._boneTrans;
    const ST = this._boneSkinTrans;
    const WQ = this._boneWorldQuat;
    const LQ = this._boneLocalQuat;
    const PLQ = this._bonePreLocalQuat;
    const IROT = this._ikRot;
    const ITR = this._boneInheritTrans;
    const matScratch = this._mat3Scratch;
    const q = this._ikScratchA;
    const qW = this._ikScratchB;
    for (let k = 0; k < path.length; k++) {
      const i = path[k];
      const i3 = i * 3;
      const i4 = i * 4;
      const i9 = i * 9;
      const p = parent[i];
      // 局部总旋转 = PLQ ⊗ IROT
      quatMulInto(PLQ[i4], PLQ[i4 + 1], PLQ[i4 + 2], PLQ[i4 + 3],
        IROT[i4], IROT[i4 + 1], IROT[i4 + 2], IROT[i4 + 3], q);
      LQ[i4] = q[0];
      LQ[i4 + 1] = q[1];
      LQ[i4 + 2] = q[2];
      LQ[i4 + 3] = q[3];
      const tx = offset[i3] + localTrans[i3] + morphTrans[i3] + ITR[i3];
      const ty = offset[i3 + 1] + localTrans[i3 + 1] + morphTrans[i3 + 1] + ITR[i3 + 1];
      const tz = offset[i3 + 2] + localTrans[i3 + 2] + morphTrans[i3 + 2] + ITR[i3 + 2];
      if (p < 0) {
        WQ[i4] = q[0]; WQ[i4 + 1] = q[1]; WQ[i4 + 2] = q[2]; WQ[i4 + 3] = q[3];
        const qp = this._ikQuat;
        qp[0] = q[0]; qp[1] = q[1]; qp[2] = q[2]; qp[3] = q[3];
        quatToMat3(qp, matScratch);
        for (let t = 0; t < 9; t++) R[i9 + t] = matScratch[t];
        T[i3] = tx;
        T[i3 + 1] = ty;
        T[i3 + 2] = tz;
      } else {
        const p3 = p * 3;
        const p4 = p * 4;
        const p9 = p * 9;
        quatMulInto(WQ[p4], WQ[p4 + 1], WQ[p4 + 2], WQ[p4 + 3], q[0], q[1], q[2], q[3], qW);
        WQ[i4] = qW[0]; WQ[i4 + 1] = qW[1]; WQ[i4 + 2] = qW[2]; WQ[i4 + 3] = qW[3];
        const qp = this._ikQuat;
        qp[0] = qW[0]; qp[1] = qW[1]; qp[2] = qW[2]; qp[3] = qW[3];
        quatToMat3(qp, matScratch);
        for (let t = 0; t < 9; t++) R[i9 + t] = matScratch[t];
        const rp0 = R[p9];
        const rp1 = R[p9 + 1];
        const rp2 = R[p9 + 2];
        const rp3 = R[p9 + 3];
        const rp4 = R[p9 + 4];
        const rp5 = R[p9 + 5];
        const rp6 = R[p9 + 6];
        const rp7 = R[p9 + 7];
        const rp8 = R[p9 + 8];
        T[i3] = rp0 * tx + rp1 * ty + rp2 * tz + T[p3];
        T[i3 + 1] = rp3 * tx + rp4 * ty + rp5 * tz + T[p3 + 1];
        T[i3 + 2] = rp6 * tx + rp7 * ty + rp8 * tz + T[p3 + 2];
      }
      const r0 = R[i9];
      const r1 = R[i9 + 1];
      const r2 = R[i9 + 2];
      const r3 = R[i9 + 3];
      const r4 = R[i9 + 4];
      const r5 = R[i9 + 5];
      const r6 = R[i9 + 6];
      const r7 = R[i9 + 7];
      const r8 = R[i9 + 8];
      const bp0 = bindPos[i3];
      const bp1 = bindPos[i3 + 1];
      const bp2 = bindPos[i3 + 2];
      ST[i3] = T[i3] - (r0 * bp0 + r1 * bp1 + r2 * bp2);
      ST[i3 + 1] = T[i3 + 1] - (r3 * bp0 + r4 * bp1 + r5 * bp2);
      ST[i3 + 2] = T[i3 + 2] - (r6 * bp0 + r7 * bp1 + r8 * bp2);
    }
  }

  /**
   * 蒙皮全部顶点（PMX 空间，写入 `_skinBuffer`）。**零分配**：所有缓冲在 load 时分配好。
   *
   * 分支：BDEF1（单骨）→ BDEF2（两骨线性）/ **SDEF 球面修正（M5）**
   *      → BDEF4（四骨加权，权重和≠1 时归一化并计数）→ QDEF（双四元数 DQS）。
   * 法线与顶点用同一套旋转（`R`），最后归一化。
   *
   * ── SDEF（M5）────────────────────────────────────────────────────────────
   * 规范（PMX 2.1「SDEF は実際の計算ではさらに補正値の算出が必要」/ OpenMMD、mmd_tools 同口径）：
   *
   *     R~  = w0·R0 + w1·R1                     （R0/R1 是 vec3，不是标量半径）
   *     C0  = C + (R0 − R~)/2
   *     C1  = C + (R1 − R~)/2
   *     p'  = w0·(R_b0·C0 + ST_b0) + w1·(R_b1·C1 + ST_b1) + Rblend·(p − C)
   *
   * 其中 `R_blend = normalize(w0·q0 + w1·q1)`（四元数 nlerp 转 3×3），**法线用 R_blend**。
   * 这就是「双球混合」：关节弯折时两个球各自绕自己的骨骼转，中间用混合球补差，
   * 避免了 BDEF2 在关节内侧的体积塌陷。
   *
   * 关键退化性质（既有测试 `test/pmx-skin.mjs:4.6` 硬依赖）：**R0 == R1 时** C0 == C1 == C，
   * 且 w0·R0 + w1·R1 == R_blend（同旋转四元数 nlerp 后不变），于是公式严格退化为 BDEF2，
   * 与 13 号对照顶点逐位相等（误差只来自 nlerp 的归一化，< 1e-6）。
   *
   * 统计语义（`sdefApprox` **字段名保留**、语义不变 = SDEF 顶点**总数**，老断言不动）：
   *   - `sdefApprox`   ：本次蒙皮遇到的 SDEF 顶点总数（= corrected + degraded）
   *   - `sdefCorrected`：真正走了球面修正的顶点数
   *   - `sdefDegraded` ：数据不全 / 权重异常 → 退回 BDEF2 的顶点数（已计入 weightsOutOfRange 的除外）
   */
  _skinVertices() {
    const doc = this.model;
    const sk = this.skeleton;
    if (!sk) return;
    const count = doc.vertexCount;
    const base = doc.positions;
    const baseN = doc.normals;
    const buf = this._skinBuffer;
    const outP = buf.positions;
    const outN = buf.normals;
    const delta = buf.morphDelta;
    const types = doc.weightTypes;
    const boneIdx = doc.boneIndices;
    const boneW = doc.boneWeights;
    const R = this._boneRot;
    const ST = this._boneSkinTrans;
    const WQ = this._boneWorldQuat;
    const bc = sk.count;
    const stats = this.stats;
    let sdefApprox = 0;
    let sdefCorrected = 0;
    let sdefDegraded = 0;
    // SDEF 的 C/R0/R1（全模型共用一块 3n 缓冲；没有 SDEF 顶点时为 null）
    const sdefData = doc.sdef && doc.sdef.c && doc.sdef.r0 && doc.sdef.r1 ? doc.sdef : null;
    let qdefCount = 0;
    let normalized = 0;
    let badRefs = 0;
    // BDEF1 热缓存：连续顶点经常绑同一根骨（同一材质/部件；HK416 65.7% 顶点是 BDEF1）。
    // 把该骨 9 个旋转 + 3 个平移留在局部变量里，命中时不重复读 12 次 typed array。
    let cBone = -1;
    let cR0 = 0, cR1 = 0, cR2 = 0, cR3 = 0, cR4 = 0, cR5 = 0, cR6 = 0, cR7 = 0, cR8 = 0;
    let cT0 = 0, cT1 = 0, cT2 = 0;

    // 没有骨骼（纯静态/坏文件）：蒙皮退化成「只应用 morph 位移」，别把每个顶点都算成越界引用
    if (bc === 0) {
      for (let v = 0; v < count; v++) {
        const i3 = v * 3;
        outP[i3] = base[i3] + delta[i3];
        outP[i3 + 1] = base[i3 + 1] + delta[i3 + 1];
        outP[i3 + 2] = base[i3 + 2] + delta[i3 + 2];
        outN[i3] = baseN[i3];
        outN[i3 + 1] = baseN[i3 + 1];
        outN[i3 + 2] = baseN[i3 + 2];
      }
      stats.skinnedVertices = count;
      stats.sdefApprox = 0;
      stats.sdefCorrected = 0;
      stats.sdefDegraded = 0;
      stats.qdefDualQuat = 0;
      stats.bdef4Normalized = 0;
      stats.weightsOutOfRange = 0;
      return;
    }

    for (let v = 0; v < count; v++) {
      const i3 = v * 3;
      const i4 = v * 4;
      const px = base[i3] + delta[i3];
      const py = base[i3 + 1] + delta[i3 + 1];
      const pz = base[i3 + 2] + delta[i3 + 2];
      const nx0 = baseN[i3];
      const ny0 = baseN[i3 + 1];
      const nz0 = baseN[i3 + 2];
      let ox = px;
      let oy = py;
      let oz = pz;
      let onx = nx0;
      let ony = ny0;
      let onz = nz0;
      const type = types[v];

      if (type === 0) {
        // BDEF1：单骨 100%（上一根骨的 R/ST 缓存在局部变量里）
        const b = boneIdx[i4];
        if (b >= 0 && b < bc) {
          if (b !== cBone) {
            cBone = b;
            const r = b * 9;
            const t = b * 3;
            cR0 = R[r]; cR1 = R[r + 1]; cR2 = R[r + 2];
            cR3 = R[r + 3]; cR4 = R[r + 4]; cR5 = R[r + 5];
            cR6 = R[r + 6]; cR7 = R[r + 7]; cR8 = R[r + 8];
            cT0 = ST[t]; cT1 = ST[t + 1]; cT2 = ST[t + 2];
          }
          ox = cR0 * px + cR1 * py + cR2 * pz + cT0;
          oy = cR3 * px + cR4 * py + cR5 * pz + cT1;
          oz = cR6 * px + cR7 * py + cR8 * pz + cT2;
          onx = cR0 * nx0 + cR1 * ny0 + cR2 * nz0;
          ony = cR3 * nx0 + cR4 * ny0 + cR5 * nz0;
          onz = cR6 * nx0 + cR7 * ny0 + cR8 * nz0;
        } else {
          badRefs++;
        }
      } else if (type === 1 || type === 3) {
        // BDEF2（两骨线性）/ SDEF（两骨 + 球面修正，M5；数据不全时退回 BDEF2）
        const isSdef = type === 3;
        const b0 = boneIdx[i4];
        const b1 = boneIdx[i4 + 1];
        const w0 = boneW[i4];
        const w1 = boneW[i4 + 1];
        if (isSdef) sdefApprox++;
        const ok0 = b0 >= 0 && b0 < bc;
        const ok1 = b1 >= 0 && b1 < bc;
        if (!ok0 && !ok1) {
          badRefs++;
          if (isSdef) sdefDegraded++;
        } else if (!ok1 || !(w1 > 0)) {
          if (!ok0) {
            badRefs++;
            if (isSdef) sdefDegraded++;
          } else {
            // 退化成 BDEF1（有效权重全在 b0 上）—— SDEF 在这里也退化成 BDEF1
            if (isSdef) sdefDegraded++;
            const r = b0 * 9;
            const t = b0 * 3;
            const r0 = R[r];
            const r1 = R[r + 1];
            const r2 = R[r + 2];
            const r3 = R[r + 3];
            const r4 = R[r + 4];
            const r5 = R[r + 5];
            const r6 = R[r + 6];
            const r7 = R[r + 7];
            const r8 = R[r + 8];
            ox = r0 * px + r1 * py + r2 * pz + ST[t];
            oy = r3 * px + r4 * py + r5 * pz + ST[t + 1];
            oz = r6 * px + r7 * py + r8 * pz + ST[t + 2];
            onx = r0 * nx0 + r1 * ny0 + r2 * nz0;
            ony = r3 * nx0 + r4 * ny0 + r5 * nz0;
            onz = r6 * nx0 + r7 * ny0 + r8 * nz0;
          }
        } else if (!ok0 || !(w0 > 0)) {
          if (isSdef) sdefDegraded++;
          const r = b1 * 9;
          const t = b1 * 3;
          const r0 = R[r];
          const r1 = R[r + 1];
          const r2 = R[r + 2];
          const r3 = R[r + 3];
          const r4 = R[r + 4];
          const r5 = R[r + 5];
          const r6 = R[r + 6];
          const r7 = R[r + 7];
          const r8 = R[r + 8];
          ox = r0 * px + r1 * py + r2 * pz + ST[t];
          oy = r3 * px + r4 * py + r5 * pz + ST[t + 1];
          oz = r6 * px + r7 * py + r8 * pz + ST[t + 2];
          onx = r0 * nx0 + r1 * ny0 + r2 * nz0;
          ony = r3 * nx0 + r4 * ny0 + r5 * nz0;
          onz = r6 * nx0 + r7 * ny0 + r8 * nz0;
        } else {
          // 两根骨骼索引与两个权重都有效
          let sdOk = false;
          let scx = 0;
          let scy = 0;
          let scz = 0;
          let s0x = 0;
          let s0y = 0;
          let s0z = 0;
          let s1x = 0;
          let s1y = 0;
          let s1z = 0;
          if (isSdef && sdefData) {
            // doc.sdef 的 C/R0/R1 与顶点同索引（3 浮点一组）
            const s3 = i3;
            const sc = sdefData.c;
            const sr0 = sdefData.r0;
            const sr1 = sdefData.r1;
            scx = sc[s3];
            scy = sc[s3 + 1];
            scz = sc[s3 + 2];
            s0x = sr0[s3];
            s0y = sr0[s3 + 1];
            s0z = sr0[s3 + 2];
            s1x = sr1[s3];
            s1y = sr1[s3 + 1];
            s1z = sr1[s3 + 2];
            // 规范口径：w1 = 1 - w0（权重和必须为 1；w0 越界视为坏数据）
            sdOk = w0 <= 1
              && Math.abs(w0 + w1 - 1) <= 1e-3
              && scx === scx && scy === scy && scz === scz
              && s0x === s0x && s0y === s0y && s0z === s0z
              && s1x === s1x && s1y === s1y && s1z === s1z;
          }
          if (sdOk) {
            // ── SDEF 球面修正（M5）──
            // R~ = w0·R0 + w1·R1；C0 = C + (R0−R~)/2；C1 = C + (R1−R~)/2
            const rwx = w0 * s0x + w1 * s1x;
            const rwy = w0 * s0y + w1 * s1y;
            const rwz = w0 * s0z + w1 * s1z;
            const c0x = scx + (s0x - rwx) * 0.5;
            const c0y = scy + (s0y - rwy) * 0.5;
            const c0z = scz + (s0z - rwz) * 0.5;
            const c1x = scx + (s1x - rwx) * 0.5;
            const c1y = scy + (s1y - rwy) * 0.5;
            const c1z = scz + (s1z - rwz) * 0.5;
            // R_blend = normalize(w0·q0 + w1·q1)（半球一致，避免绕远路）
            const q4a = b0 * 4;
            const q4b = b1 * 4;
            let m0x = WQ[q4a];
            let m0y = WQ[q4a + 1];
            let m0z = WQ[q4a + 2];
            let m0w = WQ[q4a + 3];
            let m1x = WQ[q4b];
            let m1y = WQ[q4b + 1];
            let m1z = WQ[q4b + 2];
            let m1w = WQ[q4b + 3];
            if (m0x * m1x + m0y * m1y + m0z * m1z + m0w * m1w < 0) {
              m1x = -m1x;
              m1y = -m1y;
              m1z = -m1z;
              m1w = -m1w;
            }
            const bqx = w0 * m0x + w1 * m1x;
            const bqy = w0 * m0y + w1 * m1y;
            const bqz = w0 * m0z + w1 * m1z;
            const bqw = w0 * m0w + w1 * m1w;
            const qlen = Math.sqrt(bqx * bqx + bqy * bqy + bqz * bqz + bqw * bqw);
            const qs = this._qScratch;
            if (qlen > 1e-9) {
              qs[0] = bqx / qlen;
              qs[1] = bqy / qlen;
              qs[2] = bqz / qlen;
              qs[3] = bqw / qlen;
            } else {
              // 两骨旋转互相抵消（罕见）：退回 b0 的世界旋转
              qs[0] = m0x;
              qs[1] = m0y;
              qs[2] = m0z;
              qs[3] = m0w;
            }
            const S = this._mat3Scratch;
            quatToMat3(qs, S);
            const ra = b0 * 9;
            const ta = b0 * 3;
            const rb = b1 * 9;
            const tb = b1 * 3;
            // 两骨各自把修正后的球心搬到当前姿势
            const ax = R[ra] * c0x + R[ra + 1] * c0y + R[ra + 2] * c0z + ST[ta];
            const ay = R[ra + 3] * c0x + R[ra + 4] * c0y + R[ra + 5] * c0z + ST[ta + 1];
            const az = R[ra + 6] * c0x + R[ra + 7] * c0y + R[ra + 8] * c0z + ST[ta + 2];
            const bx = R[rb] * c1x + R[rb + 1] * c1y + R[rb + 2] * c1z + ST[tb];
            const by = R[rb + 3] * c1x + R[rb + 4] * c1y + R[rb + 5] * c1z + ST[tb + 1];
            const bz = R[rb + 6] * c1x + R[rb + 7] * c1y + R[rb + 8] * c1z + ST[tb + 2];
            // 混合球补差：R_blend·(p − C)
            const dx = px - scx;
            const dy = py - scy;
            const dz = pz - scz;
            ox = w0 * ax + w1 * bx + (S[0] * dx + S[1] * dy + S[2] * dz);
            oy = w0 * ay + w1 * by + (S[3] * dx + S[4] * dy + S[5] * dz);
            oz = w0 * az + w1 * bz + (S[6] * dx + S[7] * dy + S[8] * dz);
            // 法线用 R_blend（规范口径：与顶点同一个混合旋转）
            onx = S[0] * nx0 + S[1] * ny0 + S[2] * nz0;
            ony = S[3] * nx0 + S[4] * ny0 + S[5] * nz0;
            onz = S[6] * nx0 + S[7] * ny0 + S[8] * nz0;
            sdefCorrected++;
          } else {
            // BDEF2 线性混合（SDEF 数据不全/权重异常时的兜底）
            if (isSdef) sdefDegraded++;
            const ra = b0 * 9;
            const ta = b0 * 3;
            const rb = b1 * 9;
            const tb = b1 * 3;
            ox = w0 * (R[ra] * px + R[ra + 1] * py + R[ra + 2] * pz + ST[ta])
              + w1 * (R[rb] * px + R[rb + 1] * py + R[rb + 2] * pz + ST[tb]);
            oy = w0 * (R[ra + 3] * px + R[ra + 4] * py + R[ra + 5] * pz + ST[ta + 1])
              + w1 * (R[rb + 3] * px + R[rb + 4] * py + R[rb + 5] * pz + ST[tb + 1]);
            oz = w0 * (R[ra + 6] * px + R[ra + 7] * py + R[ra + 8] * pz + ST[ta + 2])
              + w1 * (R[rb + 6] * px + R[rb + 7] * py + R[rb + 8] * pz + ST[tb + 2]);
            onx = w0 * (R[ra] * nx0 + R[ra + 1] * ny0 + R[ra + 2] * nz0)
              + w1 * (R[rb] * nx0 + R[rb + 1] * ny0 + R[rb + 2] * nz0);
            ony = w0 * (R[ra + 3] * nx0 + R[ra + 4] * ny0 + R[ra + 5] * nz0)
              + w1 * (R[rb + 3] * nx0 + R[rb + 4] * ny0 + R[rb + 5] * nz0);
            onz = w0 * (R[ra + 6] * nx0 + R[ra + 7] * ny0 + R[ra + 8] * nz0)
              + w1 * (R[rb + 6] * nx0 + R[rb + 7] * ny0 + R[rb + 8] * nz0);
          }
        }
      } else if (type === 2) {
        // BDEF4：四骨加权；权重和≠1 → 归一化（按规范「归一化后应用」）
        let sum = boneW[i4] + boneW[i4 + 1] + boneW[i4 + 2] + boneW[i4 + 3];
        if (!(sum > 1e-9)) {
          badRefs++;
        } else {
          if (Math.abs(sum - 1) > 1e-3) normalized++;
          const scale = Math.abs(sum - 1) > 1e-3 ? 1 / sum : 1;
          let sx = 0;
          let sy = 0;
          let sz = 0;
          let snx = 0;
          let sny = 0;
          let snz = 0;
          let used = 0;
          for (let k = 0; k < 4; k++) {
            const w = boneW[i4 + k] * scale;
            if (!(w > 0)) continue;
            const b = boneIdx[i4 + k];
            if (!(b >= 0 && b < bc)) continue;
            used++;
            const r = b * 9;
            const t = b * 3;
            sx += w * (R[r] * px + R[r + 1] * py + R[r + 2] * pz + ST[t]);
            sy += w * (R[r + 3] * px + R[r + 4] * py + R[r + 5] * pz + ST[t + 1]);
            sz += w * (R[r + 6] * px + R[r + 7] * py + R[r + 8] * pz + ST[t + 2]);
            snx += w * (R[r] * nx0 + R[r + 1] * ny0 + R[r + 2] * nz0);
            sny += w * (R[r + 3] * nx0 + R[r + 4] * ny0 + R[r + 5] * nz0);
            snz += w * (R[r + 6] * nx0 + R[r + 7] * ny0 + R[r + 8] * nz0);
          }
          if (used > 0) {
            ox = sx;
            oy = sy;
            oz = sz;
            onx = snx;
            ony = sny;
            onz = snz;
          } else {
            badRefs++;
          }
        }
      } else {
        // QDEF：双四元数（DQS / DLB）近似 —— 比 BDEF4 少了「线性混合导致的塌陷」，
        // 关节处体积保持更好。结果与 BDEF4 在单骨/权重集中时一致。
        qdefCount++;
        let bqx = 0;
        let bqy = 0;
        let bqz = 0;
        let bqw = 0;
        let bdx = 0;
        let bdy = 0;
        let bdz = 0;
        let bdw = 0;
        let refx = 0;
        let refy = 0;
        let refz = 0;
        let refw = 0;
        let hasRef = false;
        let used = 0;
        let sum = boneW[i4] + boneW[i4 + 1] + boneW[i4 + 2] + boneW[i4 + 3];
        if (Math.abs(sum - 1) > 1e-3 && sum > 1e-9) normalized++;
        const scale = sum > 1e-9 && Math.abs(sum - 1) > 1e-3 ? 1 / sum : 1;
        for (let k = 0; k < 4; k++) {
          const w = boneW[i4 + k] * scale;
          if (!(w > 0)) continue;
          const b = boneIdx[i4 + k];
          if (!(b >= 0 && b < bc)) continue;
          used++;
          const q4 = b * 4;
          let qx = WQ[q4];
          let qy = WQ[q4 + 1];
          let qz = WQ[q4 + 2];
          let qw = WQ[q4 + 3];
          // 半球一致性（否则混合会「打架」）
          if (!hasRef) {
            refx = qx; refy = qy; refz = qz; refw = qw;
            hasRef = true;
          } else if (qx * refx + qy * refy + qz * refz + qw * refw < 0) {
            qx = -qx;
            qy = -qy;
            qz = -qz;
            qw = -qw;
          }
          bqx += w * qx;
          bqy += w * qy;
          bqz += w * qz;
          bqw += w * qw;
          // 对偶部分：0.5 · (0, t) ⊗ q，其中 t = 蒙皮平移
          const t3 = b * 3;
          const tx = ST[t3];
          const ty = ST[t3 + 1];
          const tz = ST[t3 + 2];
          bdx += 0.5 * w * (tx * qw + ty * qz - tz * qy);
          bdy += 0.5 * w * (ty * qw + tz * qx - tx * qz);
          bdz += 0.5 * w * (tz * qw + tx * qy - ty * qx);
          bdw += 0.5 * w * (-(tx * qx + ty * qy + tz * qz));
        }
        if (used === 0) {
          badRefs++;
        } else {
          const len = Math.sqrt(bqx * bqx + bqy * bqy + bqz * bqz + bqw * bqw);
          if (!(len > 1e-9)) {
            badRefs++;
          } else {
            const qx = bqx / len;
            const qy = bqy / len;
            const qz = bqz / len;
            const qw = bqw / len;
            let dx = bdx / len;
            let dy = bdy / len;
            let dz = bdz / len;
            let dw = bdw / len;
            // 正交化（数值上抵御线性混合带来的分量漂移）
            const dotqd = qx * dx + qy * dy + qz * dz + qw * dw;
            dx -= qx * dotqd;
            dy -= qy * dotqd;
            dz -= qz * dotqd;
            dw -= qw * dotqd;
            const idx = this._qScratch;
            const dout = this._qScratch2;
            quatMulInto(dx, dy, dz, dw, -qx, -qy, -qz, qw, dout);
            const tx = 2 * dout[0];
            const ty = 2 * dout[1];
            const tz = 2 * dout[2];
            idx[0] = qx;
            idx[1] = qy;
            idx[2] = qz;
            idx[3] = qw;
            const r = this._mat3Scratch;
            quatToMat3(idx, r);
            const r0 = r[0];
            const r1 = r[1];
            const r2 = r[2];
            const r3 = r[3];
            const r4 = r[4];
            const r5 = r[5];
            const r6 = r[6];
            const r7 = r[7];
            const r8 = r[8];
            ox = r0 * px + r1 * py + r2 * pz + tx;
            oy = r3 * px + r4 * py + r5 * pz + ty;
            oz = r6 * px + r7 * py + r8 * pz + tz;
            onx = r0 * nx0 + r1 * ny0 + r2 * nz0;
            ony = r3 * nx0 + r4 * ny0 + r5 * nz0;
            onz = r6 * nx0 + r7 * ny0 + r8 * nz0;
          }
        }
      }

      // 归一化（加权和/混合后的法线不再是单位长度；否则卡通光是错的）
      // 用 sqrt 而不是 Math.hypot：53.5k 顶点 × 每帧，hypot 的溢出保护在这里是纯开销
      const nlen = Math.sqrt(onx * onx + ony * ony + onz * onz);
      if (nlen > 1e-9) {
        outN[i3] = onx / nlen;
        outN[i3 + 1] = ony / nlen;
        outN[i3 + 2] = onz / nlen;
      } else {
        outN[i3] = nx0;
        outN[i3 + 1] = ny0;
        outN[i3 + 2] = nz0;
      }
      outP[i3] = ox;
      outP[i3 + 1] = oy;
      outP[i3 + 2] = oz;
    }

    stats.skinnedVertices = count;
    stats.sdefApprox = sdefApprox;
    stats.sdefCorrected = sdefCorrected;
    stats.sdefDegraded = sdefDegraded;
    stats.qdefDualQuat = qdefCount;
    stats.bdef4Normalized = normalized;
    stats.weightsOutOfRange = badRefs;
  }

  /**
   * 把全模型的蒙皮结果重映射进每块紧凑网格（引擎空间：`z' = -z`，与 M1 同一套镜像）。
   *
   * 顺带按顶点法线重算每块网格的平均 `N·L`（缺贴图时的纯色卡通底要用）。
   * 三角形数与索引完全不变（拓扑是静态的），所以渲染器的静态缓存不会失效。
   */
  _writeBatchGeometry() {
    const buf = this._skinBuffer;
    if (!buf) return;
    const SP = buf.positions;
    const SN = buf.normals;
    const light = this.light;
    for (const batch of this.batches) {
      const global = batch.globalIndices;
      if (!global) continue;
      const p3 = batch.positions3;
      const n3 = batch.normals3;
      const vertexCount = global.length;
      let shadeSum = 0;
      for (let j = 0; j < vertexCount; j++) {
        const g = global[j] * 3;
        const q = j * 3;
        p3[q] = SP[g];
        p3[q + 1] = SP[g + 1];
        p3[q + 2] = -SP[g + 2];
        const nx = SN[g];
        const ny = SN[g + 1];
        const nz = -SN[g + 2];
        n3[q] = nx;
        n3[q + 1] = ny;
        n3[q + 2] = nz;
        shadeSum += nx * light[0] + ny * light[1] + nz * light[2];
      }
      if (vertexCount > 0) batch.avgNdotL = shadeSum / vertexCount;
    }
  }

  /**
   * 惰性求值：姿势/morph 变过就重算一次蒙皮（每帧最多一次，没有变化就完全跳过）。
   *
   * 这个设计让 M1 的静态路径保持**逐字节不变**（加载后 `_poseDirty=false`，
   * `positions3` 就是绑定姿势，NDC 缓存也不失效）；一旦有人动了骨骼或 morph，
   * 才进入 M2 的蒙皮路径。
   *
   * @returns {boolean} 本次是否真的跑了蒙皮
   */
  _ensureSkinned() {
    if (!this.skeleton || !this._poseDirty || this.disposed) return false;
    this._poseDirty = false;
    const started = nowMs();
    this._evaluateBones();
    this._skinVertices();
    this._writeBatchGeometry();
    const elapsed = nowMs() - started;
    const stats = this.stats;
    stats.skinFrames++;
    stats.skinMs = elapsed;
    stats.skinMsTotal += elapsed;
    stats.skinMsAvg = stats.skinMsTotal / stats.skinFrames;
    stats.poseDirty = false;
    this._ndcDirty = true;
    return true;
  }

  /**
   * 蒙皮后的顶点位置。
   *
   * @param {boolean} [raw=false] true → 返回 **PMX 模型空间**（左手系，未镜像）；
   *   false（默认）→ 返回**引擎空间**（z 已镜像，和渲染器看到的一致，也是包围盒/相机口径）。
   * @returns {Float32Array} 长度 3n 的**副本**（测试/调试用；渲染热路径不走这里）
   */
  getSkinnedPositions(raw = false) {
    if (!this._skinBuffer) return new Float32Array(0);
    this._ensureSkinned();
    const src = this._skinBuffer.positions;
    if (raw) return src.slice();
    const out = new Float32Array(src.length);
    for (let i = 0; i < src.length; i += 3) {
      out[i] = src[i];
      out[i + 1] = src[i + 1];
      out[i + 2] = -src[i + 2];
    }
    return out;
  }

  /** 单个顶点的蒙皮位置；越界返回 null。`raw` 语义同 getSkinnedPositions */
  getSkinnedPosition(vertexIndex, raw = false) {
    const doc = this.model;
    if (!doc || !this._skinBuffer) return null;
    if (!(vertexIndex >= 0 && vertexIndex < doc.vertexCount)) return null;
    this._ensureSkinned();
    const i = vertexIndex * 3;
    const p = this._skinBuffer.positions;
    return raw ? [p[i], p[i + 1], p[i + 2]] : [p[i], p[i + 1], -p[i + 2]];
  }

  /** 单个顶点的蒙皮后法线（与顶点用同一旋转矩阵，已归一化）；越界返回 null */
  getSkinnedNormal(vertexIndex, raw = false) {
    const doc = this.model;
    if (!doc || !this._skinBuffer) return null;
    if (!(vertexIndex >= 0 && vertexIndex < doc.vertexCount)) return null;
    this._ensureSkinned();
    const i = vertexIndex * 3;
    const n = this._skinBuffer.normals;
    return raw ? [n[i], n[i + 1], n[i + 2]] : [n[i], n[i + 1], -n[i + 2]];
  }

  /** 蒙皮后法线副本（引擎空间，除非 raw）；用于「法线也被骨骼旋转」的整体断言 */
  getSkinnedNormals(raw = false) {
    if (!this._skinBuffer) return new Float32Array(0);
    this._ensureSkinned();
    const src = this._skinBuffer.normals;
    if (raw) return src.slice();
    const out = new Float32Array(src.length);
    for (let i = 0; i < src.length; i += 3) {
      out[i] = src[i];
      out[i + 1] = src[i + 1];
      out[i + 2] = -src[i + 2];
    }
    return out;
  }

  /** 绑定姿势（未蒙皮）的顶点位置副本（引擎空间），用于「顶点动没动」的对照 */
  getBindPositions(raw = false) {
    if (!this.model) return new Float32Array(0);
    const src = this.model.positions;
    if (raw) return src.slice();
    const out = new Float32Array(src.length);
    for (let i = 0; i < src.length; i += 3) {
      out[i] = src[i];
      out[i + 1] = src[i + 1];
      out[i + 2] = -src[i + 2];
    }
    return out;
  }

  /** 世界包围盒（只用被面引用的顶点；未引用顶点可能被作者丢在远处，不能参与取景） */
  _computeBounds() {
    const doc = this.model;
    if (!doc) {
      this._bounds = null;
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    let seen = 0;
    const useAll = doc.faces.length === 0;
    const used = useAll ? null : new Uint8Array(doc.vertexCount);
    if (used) {
      for (let i = 0; i < doc.faces.length; i++) used[doc.faces[i]] = 1;
    }
    for (let i = 0; i < doc.vertexCount; i++) {
      if (used && !used[i]) continue;
      const x = doc.positions[i * 3];
      const y = doc.positions[i * 3 + 1];
      const z = -doc.positions[i * 3 + 2];
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
      seen++;
    }
    if (!seen) {
      this._bounds = {
        center: [0, 0, 0],
        halfExtents: [1, 1, 1],
        radius: Math.SQRT2,
        min: [-1, -1, -1],
        max: [1, 1, 1],
        vertices: 0,
      };
      this.bounds = this._bounds;
      return;
    }
    const min = [minX, minY, minZ];
    const max = [maxX, maxY, maxZ];
    const center = [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2];
    const halfExtents = [(maxX - minX) / 2, (maxY - minY) / 2, (maxZ - minZ) / 2];
    const radius = Math.max(1e-4, 0.5 * Math.hypot(maxX - minX, maxY - minY, maxZ - minZ));
    this._bounds = { center, halfExtents, radius, min, max, vertices: seen };
    this.bounds = this._bounds;
  }

  /**
   * 自动取景：把整个包围盒按各向异性比例塞进视口（比 gltf 的「包围球 × 固定系数」更贴合
   * 高瘦的角色模型：竖屏预览不会只用到一半高度）。
   *
   * **用户手势**（`setViewTransform`）叠加在同一套基准上：缩放倍率乘 `orthoScale`/`focal`，
   * 平移量直接加在屏幕中心 `cx/cy`（CSS 像素，1:1 跟手）。因为每次都从包围盒重算基准，
   * 窗口尺寸变化 / 重新 auto-fit 都不会把用户拖出来的视图弄丢，也不会累加漂移。
   */
  _computeFit() {
    const b = this._bounds;
    if (!b || !this.width || !this.height) {
      this._camera = null;
      this.camera = null;
      return;
    }
    const fit = clamp(num(this.options.fitFraction, 0.88), 0.1, 1.2);
    const hx = Math.max(1e-4, b.halfExtents[0]);
    const hy = Math.max(1e-4, b.halfExtents[1]);
    const baseOrthoScale = Math.min((fit * this.width * 0.5) / hx, (fit * this.height * 0.5) / hy);
    const distanceScale = num(this.options.distance, 3) > 1.01 ? num(this.options.distance, 3) : 3;
    const dist = Math.max(b.radius * distanceScale, b.halfExtents[2] + b.radius * 0.25, 1e-3);
    const view = this._view || { scale: 1, panX: 0, panY: 0 };
    // 缩放钳位（0.2~8）：宿主页更窄（0.55~3.2），这里只做「别让画面消失/糊掉」的硬兜底
    const viewScale = clamp(num(view.scale, 1), 0.2, 8);
    const panX = num(view.panX, 0);
    const panY = num(view.panY, 0);
    const orthoScale = baseOrthoScale * viewScale;
    const focal = orthoScale * dist;
    this._camera = {
      center: b.center.slice(),
      radius: b.radius,
      dist,
      cx: this.width / 2 + panX,
      cy: this.height / 2 + panY,
      focal,
      orthoScale,
      near: Math.max(1e-5, b.radius * 0.001),
      baseOrthoScale,
      viewScale,
    };
    this.camera = this._camera;
    this._ndcDirty = true;
  }

  /**
   * 设置用户视图（3D 拖动/捏合）：**只改相机**，不动 canvas 元素、不重载模型。
   *
   * @param {{scale?:number, panX?:number, panY?:number}} [transform]
   *   scale = 相对 auto-fit 的倍数（1 = 自动取景）；panX/panY = CSS 像素平移
   * @returns {this}
   */
  setViewTransform(transform = {}) {
    const t = transform && typeof transform === 'object' ? transform : {};
    const view = this._view;
    if (t.scale !== undefined) view.scale = clamp(num(t.scale, view.scale), 0.2, 8);
    if (t.panX !== undefined) view.panX = num(t.panX, view.panX);
    if (t.panY !== undefined) view.panY = num(t.panY, view.panY);
    this._computeFit();
    return this;
  }

  /** 手势视图归零（切卡/重置时用）：回到纯 auto-fit */
  resetViewTransform() {
    this._view.scale = 1;
    this._view.panX = 0;
    this._view.panY = 0;
    this._computeFit();
    return this;
  }

  /** 当前视图快照（宿主页排障/验收回读；含相机与基准缩放） */
  getViewTransform() {
    const cam = this._camera;
    return {
      scale: this._view.scale,
      panX: this._view.panX,
      panY: this._view.panY,
      camera: cam ? {
        cx: cam.cx,
        cy: cam.cy,
        orthoScale: cam.orthoScale,
        baseOrthoScale: cam.baseOrthoScale,
        dist: cam.dist,
      } : null,
    };
  }

  // ───────────────────────── 贴图 ─────────────────────────

  _imageMap(bundle) {
    const source = bundle.images;
    if (!source) return null;
    if (source instanceof Map) return source;
    if (typeof source === 'object') return source;
    return null;
  }

  _lookupImage(map, info) {
    if (!map) return undefined;
    const keys = [info.path, info.normalized, info.resolved];
    const base = info.normalized.split('/').pop();
    if (base) keys.push(base);
    for (const key of keys) {
      if (!key) continue;
      if (map instanceof Map) {
        if (map.has(key)) return { found: true, value: map.get(key) };
      } else if (Object.prototype.hasOwnProperty.call(map, key)) {
        return { found: true, value: map[key] };
      }
    }
    // 大小写不敏感兜底（Windows 上路径大小写经常不一致）
    if (map instanceof Map) {
      const lower = info.normalized.toLowerCase();
      for (const [key, value] of map) {
        if (typeof key === 'string' && key.replace(/\\/g, '/').toLowerCase() === lower) {
          return { found: true, value };
        }
      }
    } else {
      const lower = info.normalized.toLowerCase();
      for (const key of Object.keys(map)) {
        if (key.replace(/\\/g, '/').toLowerCase() === lower) return { found: true, value: map[key] };
      }
    }
    return undefined;
  }

  /**
   * 只加载「材质主贴图」用到的贴图（toon/sph 在 M1 不采样，避免把几十张 10MB 图都读进来）。
   * 缺失/失败 → 记入 missingTextures + 计数；材质渲染时回退纯色。
   */
  async _loadTextures(bundle) {
    const doc = this.model;
    this.textureStates = new Array(doc.textures.length).fill(null);
    this.missingTextures = [];
    this.textureStats = {
      referenced: doc.textures.length,
      used: 0,
      loaded: 0,
      missing: 0,
      failed: 0,
      formats: Object.create(null),
    };
    const used = new Set();
    for (const m of doc.materials) {
      if (m.textureIndex >= 0 && m.textureIndex < doc.textures.length) used.add(m.textureIndex);
    }
    this.textureStats.used = used.size;
    const images = this._imageMap(bundle);
    const loader = typeof bundle.loadTexture === 'function' ? bundle.loadTexture : null;

    for (const index of used) {
      const raw = doc.textures[index];
      const info = resolveTexturePath(this.baseDir, raw);
      const state = {
        index,
        path: raw,
        normalized: info ? info.normalized : '',
        resolved: info ? info.resolved : '',
        format: textureFormatOf(raw),
        image: null,
        status: 'missing',
        error: '',
      };
      if (!info) {
        this.textureStats.missing++;
        this.missingTextures.push({ index, path: raw, resolved: '', reason: 'empty-path' });
        this.textureStates[index] = state;
        continue;
      }
      this.textureStats.formats[state.format] = (this.textureStats.formats[state.format] || 0) + 1;
      let image;
      const preloaded = this._lookupImage(images, info);
      if (preloaded && preloaded.found) image = preloaded.value;
      if (image === undefined || image === null) {
        if (loader) {
          try {
            image = await loader({ ...info, index, format: state.format });
          } catch (err) {
            state.error = err && err.message ? err.message : String(err);
            this.textureStats.failed++;
          }
        }
      }
      if (image === undefined || image === null || !textureImageReady(image)) {
        state.status = 'missing';
        state.error = state.error || (image ? 'image-not-ready' : (loader ? 'loader-returned-null' : 'no-loader'));
        this.textureStats.missing++;
        this.missingTextures.push({
          index,
          path: raw,
          resolved: state.resolved,
          reason: state.error,
        });
      } else {
        state.image = image;
        state.status = 'ok';
        this.textureStats.loaded++;
      }
      this.textureStates[index] = state;
    }
  }

  /** 贴图报告（测试/UI/日志用；返回新数组，不进热路径） */
  getTextureReport() {
    const doc = this.model;
    const entries = [];
    if (doc) {
      for (const index of Object.keys(this.textureStates)) {
        const state = this.textureStates[index];
        if (!state) continue;
        entries.push({
          index: state.index,
          path: state.path,
          resolved: state.resolved,
          format: state.format,
          status: state.status,
          error: state.error,
        });
      }
    }
    return {
      referenced: this.textureStats.referenced,
      used: this.textureStats.used,
      loaded: this.textureStats.loaded,
      missing: this.textureStats.missing,
      failed: this.textureStats.failed,
      formats: { ...this.textureStats.formats },
      entries,
      missingTextures: this.missingTextures.map((m) => ({ ...m })),
    };
  }

  // ───────────────────────── 每帧 ─────────────────────────

  /**
   * 每帧：推进时间、消费参数（参数总线 → 待机口型/视线/眨眼）、惰性蒙皮。
   *
   * **M7 待机兜底**：正常循环里 `updateAnimation(dt)` 已经推进过待机；只有调用方**没调**
   * `updateAnimation` 时，这里才用 `dtMs` 补跑一次（一帧最多推进一次，不会双倍速）。
   *
   * @param {number} dtMs
   * @param {object} params 只读快照（`mouthOpen` / `eyeBlink` / `lookX` / `lookY` 供待机用）
   */
  update(dtMs, params) {
    if (this.disposed || !this.model) return;
    this.stats.frames++;
    const dt = Number.isFinite(dtMs) ? dtMs / 1000 : 0;
    this._readIdleParams(params);
    if (!this._physicsStepped && this.physicsEnabled) this._stepPhysics(dt);
    this._physicsStepped = false;
    // 调用方只走 update() 没走 updateAnimation() 时，情绪叠加的撤回也在这里做（一帧只撤一次）
    if (!this._idleStepped) this._revertEmotionWeights();
    if (!this._idleStepped) this._stepIdle(dt);
    this._idleStepped = false;
    // idle/VMD 写完基权重后叠回语义情绪（多 morph 组合 + 平滑/保持/衰减）
    this._applyEmotionFrame(dt);
    // 姿势/morph 变过 → 这里完成本帧蒙皮（一次遍历，零分配）；没变则完全跳过
    this._ensureSkinned();
  }

  /** 世界坐标 → 屏幕（CSS 像素）；与 gltf.js 同一套投影口径 */
  projectPoint(point) {
    const cam = this._camera;
    if (!cam || !point || point.length < 3) return { x: 0, y: 0, depth: 0, visible: false };
    const vx = point[0] - cam.center[0];
    const vy = point[1] - cam.center[1];
    const vz = point[2] - cam.center[2];
    const depth = cam.dist - vz;
    if (!(depth > cam.near) || !Number.isFinite(depth)) {
      return { x: 0, y: 0, depth: Number.isFinite(depth) ? depth : 0, visible: false };
    }
    if (this.projection === 'orthographic') {
      return { x: cam.cx + vx * cam.orthoScale, y: cam.cy - vy * cam.orthoScale, depth, visible: true };
    }
    const k = cam.focal / depth;
    const x = cam.cx + vx * k;
    const y = cam.cy - vy * k;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { x: 0, y: 0, depth, visible: false };
    return { x, y, depth, visible: true };
  }

  /**
   * 收集本帧三角形（Canvas2D 画家算法输入）：世界顶点 → 投影 → 平均深度 →
   * 按远到近排序 → 材质色 × 卡通明暗。贴图在 Canvas2D 路径不采样（M1 只用纯色验证链路）。
   */
  collectTriangles() {
    if (this.disposed || !this.model || !this.loaded) return [];
    this._ensureSkinned();
    const cam = this._camera;
    if (!cam) return [];
    const maxTriangles = intOption(this.options.maxTriangles, 60000, 1, 3_000_000);
    const list = [];
    let skipped = 0;
    let dropped = 0;
    let hiddenByAlpha = 0;
    let hiddenByUser = 0;
    const materialsDrawn = new Set();
    const hiddenSet = this._hiddenMaterialSet;
    hiddenSet.clear();

    for (const batch of this.batches) {
      const material = batch.material;
      const positions = batch.positions3;
      const normals = batch.normals3;
      const indices = batch.indices;
      const triangleCount = batch.triangleCount || indices.length / 3;
      // M6：有效 alpha ≤ 阈值 / 用户隐藏 → 整块跳过（不参与本帧深度排序与绘制）
      if (material.visible === false) {
        hiddenByUser++;
        hiddenSet.add(batch.materialIndex);
        skipped += triangleCount;   // 与旧口径一致：被整块跳过的三角形仍计入 trianglesSkipped
        continue;
      }
      const effectiveAlpha = effectiveMaterialAlpha(material);
      if (!(effectiveAlpha > MATERIAL_ALPHA_HIDE_THRESHOLD)) {
        hiddenByAlpha++;
        hiddenSet.add(batch.materialIndex);
        skipped += triangleCount;
        continue;
      }
      for (let t = 0; t < triangleCount; t++) {
        if (list.length >= maxTriangles) {
          dropped += triangleCount - t;
          break;
        }
        const i0 = indices[t * 3];
        const i1 = indices[t * 3 + 1];
        const i2 = indices[t * 3 + 2];
        const ax = positions[i0 * 3];
        const ay = positions[i0 * 3 + 1];
        const az = positions[i0 * 3 + 2];
        const bx = positions[i1 * 3];
        const by = positions[i1 * 3 + 1];
        const bz = positions[i1 * 3 + 2];
        const cx = positions[i2 * 3];
        const cy = positions[i2 * 3 + 1];
        const cz = positions[i2 * 3 + 2];
        if (!Number.isFinite(ax + ay + az + bx + by + bz + cx + cy + cz)) {
          skipped++;
          continue;
        }
        const p0 = this.projectPoint([ax, ay, az]);
        const p1 = this.projectPoint([bx, by, bz]);
        const p2 = this.projectPoint([cx, cy, cz]);
        if (!p0.visible || !p1.visible || !p2.visible) {
          skipped++;
          continue;
        }
        const area2 = (p1.x - p0.x) * (p2.y - p0.y) - (p1.y - p0.y) * (p2.x - p0.x);
        if (!Number.isFinite(area2) || Math.abs(area2) < 1e-7) {
          skipped++;
          continue;
        }
        if (this.cull && area2 > 0) {
          skipped++;
          continue;
        }
        // 卡通光：法线取三个顶点法线之和，dots 用绝对值（双面）
        let nx = normals[i0 * 3] + normals[i1 * 3] + normals[i2 * 3];
        let ny = normals[i0 * 3 + 1] + normals[i1 * 3 + 1] + normals[i2 * 3 + 1];
        let nz = normals[i0 * 3 + 2] + normals[i1 * 3 + 2] + normals[i2 * 3 + 2];
        const len = Math.hypot(nx, ny, nz);
        let shade;
        if (len > 1e-9) {
          nx /= len; ny /= len; nz /= len;
          shade = toonShade(nx * this.light[0] + ny * this.light[1] + nz * this.light[2],
            this.toonShading, this.toonBands);
        } else {
          // 零法线：用面法线兜底
          const ux = bx - ax; const uy = by - ay; const uz = bz - az;
          const vx = cx - ax; const vy = cy - ay; const vz = cz - az;
          let fx = uy * vz - uz * vy;
          let fy = uz * vx - ux * vz;
          let fz = ux * vy - uy * vx;
          const flen = Math.hypot(fx, fy, fz);
          if (flen > 1e-9) {
            fx /= flen; fy /= flen; fz /= flen;
            shade = toonShade(fx * this.light[0] + fy * this.light[1] + fz * this.light[2],
              this.toonShading, this.toonBands);
          } else {
            shade = 0.72;
          }
        }
        const rgba = material.diffuse;
        const alpha = effectiveAlpha;
        list.push({
          depth: (p0.depth + p1.depth + p2.depth) / 3,
          x0: p0.x, y0: p0.y,
          x1: p1.x, y1: p1.y,
          x2: p2.x, y2: p2.y,
          color: `rgb(${Math.round(clamp01(rgba[0] * shade) * 255)},${Math.round(clamp01(rgba[1] * shade) * 255)},${Math.round(clamp01(rgba[2] * shade) * 255)})`,
          alpha,
          material: material.name,
          materialIndex: batch.materialIndex,
        });
        materialsDrawn.add(batch.materialIndex);
      }
    }
    list.sort((a, b) => b.depth - a.depth);
    this.stats.triangles = list.length;
    this.stats.trianglesSkipped = skipped;
    this.stats.droppedTriangles = dropped;
    this.stats.materialsDrawn = materialsDrawn.size;
    this.stats.hiddenByAlpha = hiddenByAlpha;
    this.stats.hiddenByUser = hiddenByUser;
    this.stats.hiddenMaterials = hiddenSet.size;
    return list;
  }

  render() {
    if (this.disposed || !this.model || !this.loaded) return;
    const ctx = this.ctx;
    if (!ctx || typeof ctx.setTransform !== 'function' || typeof ctx.clearRect !== 'function') return;
    if (!this.width || !this.height) return;
    const dpr = this.dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1;
    if (typeof ctx.globalCompositeOperation === 'string') ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, this.width, this.height);
    if (typeof this.options.background === 'string') {
      ctx.fillStyle = this.options.background;
      if (typeof ctx.fillRect === 'function') ctx.fillRect(0, 0, this.width, this.height);
    }
    const triangles = this.collectTriangles();
    let drawn = 0;
    for (const tri of triangles) {
      if (typeof ctx.beginPath !== 'function' || typeof ctx.moveTo !== 'function'
        || typeof ctx.lineTo !== 'function' || typeof ctx.fill !== 'function') {
        break;
      }
      ctx.beginPath();
      ctx.moveTo(tri.x0, tri.y0);
      ctx.lineTo(tri.x1, tri.y1);
      ctx.lineTo(tri.x2, tri.y2);
      if (typeof ctx.closePath === 'function') ctx.closePath();
      ctx.fillStyle = tri.color;
      ctx.globalAlpha = tri.alpha;
      ctx.fill();
      drawn++;
    }
    ctx.globalAlpha = 1;
    if (typeof ctx.globalCompositeOperation === 'string') ctx.globalCompositeOperation = 'source-over';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.stats.trianglesDrawn = drawn;
    this.stats.framesRendered++;
  }

  // ───────────────────────── GPU 提交 ─────────────────────────

  /**
   * 静态几何的 NDC 只算一次（load/resize/切投影/换深度模式时置 dirty）。
   *
   * 深度模式（`this._depthMode === true`，由 submitMesh 每帧探测 sink 能力后设置）：
   *   顺便算出**逐顶点 NDC z**（`batch.depthZ`），并把「按平均深度排序」彻底关掉 ——
   *   前后关系交给 GPU 的深度缓冲（depthFunc LESS），这就是修「头发盖脸 / 枪穿衣服」的核心。
   * 非深度模式（通用 sink / mock / 上下文没有深度缓冲）：
   *   保留旧的 CPU 画家算法（按平均深度远→近排序），否则这些环境会画错层。
   *
   * @param {boolean} [painterSort] 是否按平均深度排序（无深度缓冲时才需要）
   */
  _ensureNdc(painterSort = true) {
    if (!this._ndcDirty) return;
    this._ndcDirty = false;
    const cam = this._camera;
    this._drawBatches = [];
    this._ndcBehind = 0;
    if (!cam || !this.width || !this.height) return;
    const orthographic = this.projection === 'orthographic';
    const useDepth = this._depthMode === true;
    for (const batch of this.batches) {
      const result = project3DToNdc(
        batch.positions3, batch.ndc, cam, orthographic, this.width, this.height, this._gpuProjection,
        useDepth ? batch.depthZ : null,
      );
      if (!result.ok) {
        batch.visible = false;
        this._ndcBehind++;
        continue;
      }
      batch.depth = result.depth;
      batch.visible = true;
      // M5 描边：壳的 NDC 由本体的 NDC + 屏幕空间法线方向外扩得到（只在本体可见时算）
      if (batch.outline && this.edgeEnabled && useDepth) this._buildOutlineNdc(batch, useDepth);
      this._drawBatches.push(batch);
    }
    // 画家算法：远的先画（depth 越大越远），提交顺序 = 绘制顺序。
    // ⚠️ 只在**没有深度缓冲**时做（有深度缓冲还按平均深度整体排序，正是层次错乱的根源）。
    if (painterSort && this._drawBatches.length > 1) this._drawBatches.sort((a, b) => b.depth - a.depth);
  }

  /**
   * 生成一个批次的**描边壳 NDC**（M5）。
   *
   * 为什么在屏幕空间外扩、而不是在世界空间「沿顶点法线加长」：
   *   - MMD 的描边是**固定像素宽**的（同一模型不管远近都一样粗），世界空间外扩会随距离变；
   *   - 我们的 sink 只吃 NDC（`position → gl_Position`），在 NDC 里外扩就是零成本；
   *   - 本体与壳共用 indices/uvs，只有位置流不同 —— 渲染器的静态拓扑缓存不会失效。
   *
   * 屏幕空间法线方向用相机投影的**解析雅可比**（不额外投影一遍 position+normal）：
   *   透视 `px = cx + (x−cx0)·f/depth`、`py = cy − (y−cy0)·f/depth`，`depth = dist − (z−cz0)`，
   *   于是 `∂px/∂x = f/depth`、`∂px/∂z = (x−cx0)·f/depth²`、`∂py/∂y = −f/depth`、`∂py/∂z = −(y−cy0)·f/depth²`；
   *   正交则只剩 `∂px/∂x = orthoScale`、`∂py/∂y = −orthoScale`。
   * 再按像素空间归一化后乘宽度（`edgeSize × 顶点 edgeScale × edgePixelsPerUnit × height/1080`，
   * 夹到 `edgeMaxPixels`），最后换成 NDC 增量（`Δnx = 2·Δpx/width`、`Δny = −2·Δpy/height`）。
   *
   * z：壳朝相机偏移 `edgeZOffset`（NDC），并夹到 ±0.999（同 project3DToNdc，避免被裁剪）。
   * 法线在屏幕上退化成 0 长度（正对相机）→ 该顶点不外扩（不会把三角形拉出尖刺）。
   */
  _buildOutlineNdc(batch, useDepth) {
    const cam = this._camera;
    const n = batch.vertexCount;
    const src = batch.positions3;
    const nrm = batch.normals3;
    const ndc = batch.ndc;
    const zIn = batch.depthZ;
    const outline = batch.outline;
    const out = outline.ndc;
    const outZ = outline.depthZ;
    const w = this.width;
    const h = this.height;
    if (!(n > 0) || !(w > 0) || !(h > 0) || !cam || !src || !nrm || !ndc || !out) return;
    const ortho = this.projection === 'orthographic';
    const center = cam.center;
    if (!center || center.length < 3) return;
    const cx0 = center[0];
    const cy0 = center[1];
    const cz0 = center[2];
    const dist = cam.dist;
    const focal = cam.focal;
    const orthoScale = cam.orthoScale;
    const near = cam.near > 0 ? cam.near : 1e-5;
    const invHalfW = 2 / w;
    const invHalfH = 2 / h;
    const edgeSize = num(batch.material.edgeSize, 0);
    const pixelScale = this.edgePixelsPerUnit * (h / 1080);
    const maxPixels = this.edgeMaxPixels;
    const zBias = this.edgeZOffset;
    const scales = batch.edgeScales;
    for (let v = 0; v < n; v++) {
      const q = v * 3;
      const nx = nrm[q];
      const ny = nrm[q + 1];
      const nz = nrm[q + 2];
      const x = src[q] - cx0;
      const y = src[q + 1] - cy0;
      const z = src[q + 2] - cz0;
      const depth = dist - z;
      let gx = 0;
      let gy = 0;
      if (ortho) {
        gx = orthoScale * nx;
        gy = -orthoScale * ny;
      } else if (depth > near) {
        const inv = focal / depth;
        const invz = inv / depth;
        gx = inv * nx + x * invz * nz;
        gy = -inv * ny - y * invz * nz;
      }
      let dpx = 0;
      let dpy = 0;
      const glen = Math.sqrt(gx * gx + gy * gy);
      if (glen > 1e-12) {
        let pixels = edgeSize * num(scales ? scales[v] : 1, 1) * pixelScale;
        if (!(pixels > 0)) pixels = 0;
        else if (pixels > maxPixels) pixels = maxPixels;
        const k = pixels / glen;
        dpx = gx * k;
        dpy = gy * k;    // (gx, gy) 已经是「CSS 像素、y 向下」分量，别再取反（取反 = 法线被镜像）
      }
      out[v * 2] = ndc[v * 2] + invHalfW * dpx;
      out[v * 2 + 1] = ndc[v * 2 + 1] - invHalfH * dpy;
      if (useDepth && zIn) {
        let oz = zIn[v] - zBias;
        if (oz < -0.999) oz = -0.999;
        else if (oz > 0.999) oz = 0.999;
        outZ[v] = oz;
      } else {
        outZ[v] = 0;
      }
    }
  }

  /**
   * 把本帧的紧凑网格提交给外部渲染器（识别规则/两种 sink 语义与 gltf.js、docs/GPU_BACKENDS.md §3 一致）。
   *
   * - **一个材质（必要时再加顶点上限切块）一块网格**：positions 是相机投影后的 **NDC**，
   *   索引是加载时展开好的静态三角形列表（渲染器只上传一次）；
   * - **前后关系由 sink 能力决定**：sink 有真深度缓冲（`capabilities.depth`，即宿主用
   *   `createRenderer({depth:true})` 建的上下文）→ 不透明块**保持材质顺序**、逐顶点 z 交给
   *   GPU（DEPTH_TEST + LESS），**不做任何按平均深度的整体排序**；半透明块排最后、
   *   `depthMask(false)`、内部按平均深度远→近。sink 没有深度缓冲（通用 sink / mock）→
   *   退回旧的 CPU 画家算法（按平均深度远→近），行为与引入深度缓冲前一致。
   * - 材质主贴图可用 → 采样贴图（M1 GPU 路径不做逐像素卡通光）；缺失 → 纯色 × 卡通明暗；
   * - 顶点总预算受 WebGL 渲染器 65535 限制：默认 `maxBatchVertices=60000` 切块，
   *   若多材质紧凑顶点总数超限，渲染器会拒收（`rejected`），统计可查（见 docs/PMX_RUNTIME.md §5）。
   *
   * @param {object|Function} sink 渲染器对象（带 submitMesh/registerTexture/beginFrame）或函数
   * @returns {object} 本帧提交统计
   */
  submitMesh(sink) {
    const bridge = this._bridge;
    const mode = bridge.resolve(sink);
    const out = this._submitStats;
    if (this.disposed || !this.model || !this.loaded) {
      // 没加载/已销毁：明确返回「本帧什么都没提交」，不把上一帧的统计当成本帧结果
      out.framesSubmitted = this.stats.framesSubmitted;
      out.drawn = 0;
      out.triangles = 0;
      out.textures = 0;
      out.skippedUnloaded = 0;
      out.skippedNoTexture = 0;
      out.skippedUnsupported = 0;
      out.skippedBehindCamera = 0;
      out.blendFallbacks = 0;
      out.rejected = 0;
      return out;
    }
    const cam = this._camera;
    if (!cam || !this.width || !this.height) {
      out.drawn = 0;
      out.triangles = 0;
      return out;
    }
    // M2：姿势/morph 变过 → 先重算蒙皮（同时把 _ndcDirty 置为 true）
    this._ensureSkinned();
    // 深度能力探测：渲染器真有深度缓冲（`createRenderer({depth:true})`）才走 GPU 前后关系，
    // 否则退回旧的 CPU 画家排序（通用 sink / mock / 2D 上下文都在这条路上）。
    const depthOk = sinkSupportsDepth(bridge.sink);
    if (depthOk !== this._depthMode) {
      this._depthMode = depthOk;
      this._ndcDirty = true;   // 逐顶点 z 要不要算，随深度模式变化
    }
    this._ensureNdc(!depthOk);
    const direct = mode === SINK_MODE.DIRECT;
    const stats = this.stats;

    const background = typeof this.options.background === 'string' && this.options.background
      ? this.options.background
      : null;
    if (this._clearColorSource !== background) {
      this._clearColorSource = background;
      this._clearColor = parseCssColor(background);
    }

    const info = this._frameInfo;
    info.width = this.width;
    info.height = this.height;
    info.dpr = this.dpr;
    info.background = background;
    info.frames = stats.frames;
    info.drawables = this._drawBatches.length;
    bridge.begin(info, direct ? this._clearColor : null);

    const cmd = this._meshCmd;
    let submitted = 0;
    let triangles = 0;
    let solidFallbacks = 0;
    let transparentDrawn = 0;
    let edgeMeshes = 0;        // M5：本帧提交的描边壳网格数
    let edgeTriangles = 0;     // M5：本帧描边壳三角形数

    // ── 提交顺序 ──
    // 有深度缓冲：不透明块**按材质顺序**（不再按平均深度排序 —— 那是层次错乱的根因），
    //   半透明块整体排到最后，内部仍按平均深度远→近（半透明不写深度，混合结果与顺序有关）。
    //   半透明判定按**本帧的 diffuse.a**（材质 morph 会改 alpha，不能用 load 时的快照）。
    // 无深度缓冲：沿用旧顺序（`_ensureNdc(true)` 已按平均深度整体排序）。
    const ordered = this._orderedBatches;
    ordered.length = 0;
    const transparents = this._transparentBatches;
    transparents.length = 0;
    // M6：**先按显隐过滤，再分桶** —— 被隐藏的材质既不入不透明桶也不入半透明桶，
    // 所以它们天然不参与本帧的排序与深度提交（`hiddenByAlpha` / `hiddenByUser` 分开计数）。
    const hiddenSet = this._hiddenMaterialSet;
    hiddenSet.clear();
    let hiddenByAlpha = 0;
    let hiddenByUser = 0;
    if (depthOk) {
      for (let i = 0; i < this._drawBatches.length; i++) {
        const batch = this._drawBatches[i];
        const material = batch.material;
        if (material.visible === false) {
          hiddenByUser++;
          hiddenSet.add(batch.materialIndex);
          continue;
        }
        const alpha = effectiveMaterialAlpha(material);
        if (!(alpha > MATERIAL_ALPHA_HIDE_THRESHOLD)) {
          hiddenByAlpha++;
          hiddenSet.add(batch.materialIndex);
          continue;
        }
        // v3：显式开启 baked depthHints 后，materials.json 标 transparent 的材质强制进半透明桶
        // （默认 _bakedDepthHints === null，行为与旧版逐字节一致）
        const depthHint = this._bakedDepthHints ? this._bakedDepthHints.get(batch.materialIndex) : undefined;
        if (alpha < 0.999 || depthHint === 'transparent') transparents.push(batch);
        else ordered.push(batch);
      }
      if (transparents.length > 1) transparents.sort((a, b) => b.depth - a.depth);
      for (let i = 0; i < transparents.length; i++) ordered.push(transparents[i]);
    } else {
      for (let i = 0; i < this._drawBatches.length; i++) {
        const batch = this._drawBatches[i];
        const material = batch.material;
        if (material.visible === false) {
          hiddenByUser++;
          hiddenSet.add(batch.materialIndex);
          continue;
        }
        if (!(effectiveMaterialAlpha(material) > MATERIAL_ALPHA_HIDE_THRESHOLD)) {
          hiddenByAlpha++;
          hiddenSet.add(batch.materialIndex);
          continue;
        }
        ordered.push(batch);
      }
    }
    stats.hiddenByAlpha = hiddenByAlpha;
    stats.hiddenByUser = hiddenByUser;
    stats.hiddenMaterials = hiddenSet.size;

    // ── M5 描边：先算「壳还能用多少顶点预算」──
    // 渲染器的顶点流是**全帧共享**的一段 slot（16 位索引上限 65535；显式要更大预算 +
    // 32 位索引时才放宽，见 src/render/webgl.js 的 MAX_VERTICES_UINT）。壳与本体顶点不共享，
    // 所以「本体已经占满预算」的模型如果硬提交壳，会把**本体**挤掉（壳在循环里先提交）——
    // 那是最坏的结果。这里按 sink 的 maxVertices 预留本体用量，只把剩下的给壳；
    // 预算不够就跳过该壳并计数（`edgeSkipped`），本体永远优先。
    let edgeBudget = Infinity;
    let edgeVertsUsed = 0;
    const sinkMaxVertices = bridge.sink && typeof bridge.sink === 'object'
      ? num(bridge.sink.maxVertices, 0) : 0;
    if (this.edgeEnabled && sinkMaxVertices > 0) {
      let bodyTotal = 0;
      for (let i = 0; i < ordered.length; i++) bodyTotal += ordered[i].vertexCount;
      edgeBudget = sinkMaxVertices - bodyTotal;
      if (edgeBudget < 0) edgeBudget = 0;
    }

    for (let i = 0; i < ordered.length; i++) {
      const batch = ordered[i];
      const material = batch.material;
      const effectiveAlpha = effectiveMaterialAlpha(material);
      const depthHint = this._bakedDepthHints ? this._bakedDepthHints.get(batch.materialIndex) : undefined;
      const passthrough = effectiveAlpha > 0.999 && depthHint !== 'transparent';   // 本帧不透明（已过滤过有效 alpha）
      let texture = null;
      const state = batch.textureIndex >= 0 ? this.textureStates[batch.textureIndex] : null;
      if (state && state.image) {
        texture = bridge.texture(mode, state.image, { filter: 'linear' });
        if (direct && !texture) this.stats.textureUploadFailures++;
      }
      if (!texture && direct) {
        const shade = toonShade(batch.avgNdotL, this.toonShading, this.toonBands);
        texture = bridge.solidTexture(
          mode,
          clamp01(material.diffuse[0] * shade),
          clamp01(material.diffuse[1] * shade),
          clamp01(material.diffuse[2] * shade),
        );
        if (!texture) {
          bridge.frame.skippedNoTexture++;
          continue;
        }
        solidFallbacks++;
      }

      // ── M5 描边壳：**先画壳、再画本体** ──
      // 壳 = 沿屏幕空间法线外扩的 inverted hull，只画背面（`cull:'front'`）+ `depthFunc(LEQUAL)`；
      // 本体随后照常绘制，把壳落在本体内部的部分盖掉，只剩轮廓外那圈 → 就是 MMD 的描边。
      // 只要求 sink 有真深度缓冲（`depthOk`）：2D / 画家算法路径没有 LEQUAL/面剔除，宁可不画。
      const outline = batch.outline;
      if (depthOk && this.edgeEnabled && outline) {
        const edgeColor = material.edgeColor || EDGE_COLOR_DEFAULT;
        const edgeAlpha = clamp01(edgeColor[3]);
        const edgeR = clamp01(edgeColor[0]);
        const edgeG = clamp01(edgeColor[1]);
        const edgeB = clamp01(edgeColor[2]);
        const edgeTexture = direct ? bridge.solidTexture(mode, edgeR, edgeG, edgeB) : null;
        if (direct && !edgeTexture) {
          stats.edgeSkipped++;               // 1x1 纯色贴图注册失败：不画（不静默画成白色）
        } else if (!(edgeAlpha > 0.004) || !(num(material.edgeSize) > 0)) {
          stats.edgeSkipped++;               // 描边色全透明 / 宽度 0（可能是材质 morph 改的）
        } else if (edgeVertsUsed + batch.vertexCount > edgeBudget) {
          stats.edgeSkipped++;               // 顶点预算不够（本体优先，壳跳过）
        } else {
          edgeVertsUsed += batch.vertexCount;
          cmd.id = batch.id + PMX_EDGE_ID_OFFSET;
          cmd.texture = edgeTexture;
          cmd.positions = outline.ndc;
          cmd.uvs = batch.uvs;
          cmd.indices = batch.indices;
          cmd.vertexCount = batch.vertexCount;
          cmd.indexCount = batch.indexCount;
          cmd.opacity = edgeAlpha;
          cmd.blend = BLEND_ID.NORMAL;
          cmd.blendMode = 'normal';
          cmd.visible = true;
          cmd.modelUnits = false;
          cmd.uvFlipY = true;
          cmd.textureIndex = 0;             // 纯色贴图：没有贴图索引
          cmd.depth = batch.depth;
          cmd.depthTest = true;
          cmd.transparent = !passthrough;   // 与本体同桶 → 排序语义不变
          cmd.depths = outline.depthZ;
          cmd.nodeIndex = batch.materialIndex;
          cmd.nodeName = `${material.name} ·edge`;
          cmd.primitiveIndex = batch.chunkIndex;
          cmd.material = `${material.name} ·edge`;
          cmd.cull = 'back';                // inverted hull：只留**背面**（屏幕上的轮廓外圈）
          cmd.depthFunc = 'lequal';
          if (bridge.submit(cmd)) {
            edgeMeshes++;
            edgeTriangles += batch.indexCount / 3;
            if (cmd.transparent) transparentDrawn++;
          }
        }
      }

      cmd.id = batch.id;
      cmd.texture = texture;
      cmd.positions = batch.ndc;
      cmd.uvs = batch.uvs;
      cmd.indices = batch.indices;
      cmd.vertexCount = batch.vertexCount;
      cmd.indexCount = batch.indexCount;
      // 透明度用**有效 alpha**（diffuse × textureTint），否则 tint 淡出的材质会以全不透明提交
      cmd.opacity = effectiveMaterialAlpha(material);
      cmd.blend = BLEND_ID.NORMAL;
      cmd.blendMode = 'normal';
      cmd.visible = true;
      cmd.modelUnits = false;
      cmd.uvFlipY = true;
      cmd.textureIndex = batch.textureIndex >= 0 ? batch.textureIndex + 1 : 0;
      cmd.depth = batch.depth;              // CPU 平均深度（诊断/无深度 sink 的排序依据）
      cmd.depthTest = depthOk;              // 渲染器：true → DEPTH_TEST + LESS + depthMask(true)
      // 半透明桶：排序桶与 cmd 标记用**同一个**判据（本帧有效 alpha），否则两者会打架
      cmd.transparent = depthOk && !passthrough;
      cmd.depths = depthOk ? batch.depthZ : null;               // 逐顶点 NDC z
      cmd.nodeIndex = batch.materialIndex;
      cmd.nodeName = material.name;
      cmd.primitiveIndex = batch.chunkIndex;
      cmd.material = material.name;
      // 复用同一个 cmd 对象：描边壳那次写过的面剔除 / LEQUAL 必须复位，否则本体也会被裁掉
      cmd.cull = 0;
      cmd.depthFunc = 'less';
      if (bridge.submit(cmd)) {
        submitted++;
        triangles += batch.indexCount / 3;
        if (cmd.transparent) transparentDrawn++;
      }
    }

    stats.triangles = triangles;
    stats.trianglesDrawn = triangles;
    stats.solidFallbacks = solidFallbacks;
    stats.materialsDrawn = submitted;
    stats.skippedBehindCamera = this._ndcBehind;
    stats.transparentBatches = transparentDrawn;
    stats.edgeMeshes = edgeMeshes;
    stats.edgeTriangles = edgeTriangles;
    stats.framesSubmitted++;

    const f = bridge.frame;
    // 诊断（2026-12-13）：把「连纯色兜底都没拿到、本帧完全没提交的块数」也记进 stats。
    // 以前它只在 submitMesh 的返回值里，而 getInfo().stats 看不到 —— 真机排障
    // （vitsHost.onDiag → diag.log）拿不到这个数，只能猜「是不是材质被跳过了」。
    stats.skippedNoTexture = f.skippedNoTexture;
    out.framesSubmitted = stats.framesSubmitted;
    out.drawn = f.meshes;
    out.triangles = f.triangles;
    out.textures = f.textures;
    out.skippedUnloaded = f.skippedUnloaded;
    out.skippedNoTexture = f.skippedNoTexture;
    out.skippedUnsupported = f.skippedUnsupported;
    out.skippedBehindCamera = this._ndcBehind;
    out.blendFallbacks = f.blendFallbacks;
    out.rejected = f.rejected;
    out.depth = depthOk;
    out.transparent = stats.transparentBatches;
    out.edge = edgeMeshes;
    out.edgeTriangles = edgeTriangles;
    bridge.end(out);
    return out;
  }

  _resetBridge() {
    this._bridge.reset();
    this._ndcDirty = true;
  }

  // ───────────────────────── 信息 ─────────────────────────

  /** 精简统计（日志/UI 用；不返回 typed array） */
  getModelSummary() {
    const doc = this.model;
    if (!doc) return null;
    const textures = this.getTextureReport();
    return {
      format: 'pmx',
      version: doc.version,
      versionLabel: doc.versionLabel,
      name: doc.name,
      nameEn: doc.nameEn,
      encoding: doc.stats.encoding,
      vertices: doc.vertexCount,
      triangles: doc.stats.triangleCount,
      faces: doc.faces.length,
      materials: doc.materials.length,
      textures: doc.textures.length,
      texturesUsed: textures.used,
      texturesLoaded: textures.loaded,
      texturesMissing: textures.missing,
      bones: doc.bones.length,
      maxBoneDepth: doc.stats.boneMaxDepth,
      morphs: doc.morphs.length,
      morphTypes: { ...doc.stats.morphTypes },
      rigidBodies: doc.rigidBodies.length,
      joints: doc.joints.length,
      weightTypes: { ...doc.stats.weightTypes },
      // M6：材质显隐 / 表情覆盖（卡片体检用）
      materialsVisible: doc.materials.filter((m) => m.visible !== false).length,
      materialsHiddenByAlpha: doc.materials.filter((m) => effectiveMaterialAlpha(m) <= MATERIAL_ALPHA_HIDE_THRESHOLD).length,
      expressions: (() => {
        const summary = this.getExpressionSummary();
        if (!summary) return null;
        const groupsFound = EXPRESSION_GROUPS.filter((g) => summary.groups[g]);
        return {
          version: summary.version,
          supported: groupsFound.length,
          total: EXPRESSION_GROUPS.length,
          groups: groupsFound,
          missing: summary.missing,
          morphsListed: this.listExpressions().length,
        };
      })(),
      skin: {
        bones: this.skeleton ? this.skeleton.count : 0,
        frames: this.stats.skinFrames,
        lastMs: this.stats.skinMs,
        avgMs: this.stats.skinMsAvg,
      },
      // M5：描边（材质数量 / 开关 / 本帧壳网格数）
      edge: {
        enabled: this.edgeEnabled,
        materials: this.stats.edgeMaterials,
        meshes: this.stats.edgeMeshes,
        triangles: this.stats.edgeTriangles,
        skipped: this.stats.edgeSkipped,
      },
      physics: this.physics
        ? {
          available: true,
          enabled: this.physicsEnabled,
          bodies: this.physics.bodyCount,
          joints: this.physics.jointCount,
          dynamicBodies: this.physics.stats.dynamic,
          kinematicBodies: this.physics.stats.kinematic,
          bonesWritten: this.physics.writeCount,
          zeroRotationJoints: this.physics.countZeroRotationJoints(),
          stepSeconds: this.physics.fixedStep,
          frames: this.stats.physicsFrames,
          lastMs: this.stats.physicsMs,
          avgMs: this.stats.physicsMsAvg,
          sleeping: this.stats.physicsSleeping,
        }
        : { available: false, enabled: false, bodies: 0, joints: 0 },
      batches: this.batches.length,
      submittedVertices: this.batches.reduce((sum, b) => sum + b.vertexCount, 0),
      // v3：烘焙数据（rig/expressions/materials/idle/report；没有就是全 false）
      baked: this.getBakedInfo(),
      bounds: this._bounds
        ? {
          min: this._bounds.min.slice(),
          max: this._bounds.max.slice(),
          center: this._bounds.center.slice(),
          radius: this._bounds.radius,
        }
        : null,
      warnings: doc.warnings.slice(),
    };
  }

  getInfo() {
    const doc = this.model;
    const summary = this.getModelSummary();
    const skeleton = this.skeleton;
    const morphState = this.morphState;
    return {
      name: this.name,
      loaded: this.loaded,
      format: doc ? doc.format : null,
      version: doc ? doc.version : null,
      versionLabel: doc ? doc.versionLabel : null,
      modelName: doc ? doc.name : '',
      encoding: doc ? doc.stats.encoding : null,
      additionalUvCount: doc ? doc.stats.additionalUvCount : 0,
      indexSizes: doc ? { ...doc.stats.indexSizes } : null,
      vertices: doc ? doc.vertexCount : 0,
      triangles: doc ? doc.stats.triangleCount : 0,
      materials: doc ? doc.materials.length : 0,
      textures: doc ? doc.textures.length : 0,
      bones: doc ? doc.bones.length : 0,
      morphs: doc ? doc.morphs.length : 0,
      rigidBodies: doc ? doc.rigidBodies.length : 0,
      joints: doc ? doc.joints.length : 0,
      projection: this.projection,
      toonShading: this.toonShading,
      batches: this.batches.length,
      submittedVertices: this.batches.reduce((sum, b) => sum + b.vertexCount, 0),
      // M2：蒙皮 / morph 运行期状态（UI 可用来显示「还在绑定姿势」还是「已摆姿势」）
      skinning: {
        bones: skeleton ? skeleton.count : 0,
        poseDirty: this._poseDirty,
        skinFrames: this.stats.skinFrames,
        skinMs: this.stats.skinMs,
        skinMsAvg: this.stats.skinMsAvg,
      },
      // M5：描边（inverted hull；见 getEdgeInfo）
      edge: this.getEdgeInfo(),
      morphState: {
        count: morphState ? morphState.count : 0,
        active: this.getMorphWeights(),
      },
      // M6：表情（语义组/别名/卡片映射）+ 材质显隐
      expressions: this.getExpressionSummary(),
      lastExpression: this._lastExpression ? { ...this._lastExpression } : null,
      expressionManifest: this.expressionManifest || null,
      materials: doc
        ? {
          total: doc.materials.length,
          visible: doc.materials.filter((m) => m.visible !== false).length,
          hiddenByUser: doc.materials.filter((m) => m.visible === false).length,
          hiddenByAlpha: doc.materials.filter((m) => effectiveMaterialAlpha(m) <= MATERIAL_ALPHA_HIDE_THRESHOLD).length,
          batches: this.batches.length,
          hiddenByAlphaThisFrame: this.stats.hiddenByAlpha,
          hiddenByUserThisFrame: this.stats.hiddenByUser,
        }
        : null,
      hideManifest: this.hideManifest || null,
      // v3：烘焙数据摘要（不参与渲染；report 只用于诊断）
      baked: this.getBakedInfo(),
      // M7：内置待机
      idle: this.getIdleInfo(),
      /** M7+：骨骼触碰（点头/身）的状态与统计 */
      poke: this.getPokeInfo(),
      /** 手势视图（拖动/捏合写在相机层；宿主页排障与真机取证回读） */
      view: this.getViewTransform(),
      // M4：物理（刚体 + 关节）运行期状态
      physics: this.getPhysicsInfo(),
      camera: this._camera
        ? {
          dist: this._camera.dist,
          orthoScale: this._camera.orthoScale,
          focal: this._camera.focal,
          center: this._camera.center.slice(),
          cx: this._camera.cx,
          cy: this._camera.cy,
          baseOrthoScale: this._camera.baseOrthoScale,
          viewScale: this._camera.viewScale,
        }
        : null,
      bounds: summary ? summary.bounds : null,
      texturesReport: this.getTextureReport(),
      // M2 静态网格 + 蒙皮 + morph；M4 起额外上报 PHYSICS（模型带刚体/关节时）
      caps: CAP.MESH | CAP.MORPH | (this.physics && this.physics.bodyCount > 0 ? CAP.PHYSICS : 0),
      support: PMX_SUPPORT,
      stats: { ...this.stats },
      warnings: doc ? doc.warnings.slice() : [],
    };
  }
}

export default PmxAdapter;
