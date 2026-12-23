# PMX（MMD）运行时 —— 自研 3D 后端 · M1–M7（当前 M5 已收尾）

> **开源整理说明**：本文是开发期设计/实现记录的整理版，保留供参考；文中提到的 `verify-all-app.ps1`、`verify-build-flavor.ps1`、`DEVICE_QA_*` 等为开发期内部 QA / 证据，不随本仓库提供。`<local-workdir>`、`<private-cards>` 表示开发机本地目录或未分发的私有测试资产；当前可执行入口以仓库根 README 与 `_tools/` 为准。

> 代码：`src/adapters/pmx.js`　测试：`test/pmx.mjs`（解析/渲染）+ `test/pmx-skin.mjs`（骨骼/蒙皮/morph）
> + `test/mmd-m5.mjs`（SDEF / 描边 / 付与 / CCD IK，§14）+ `test/pmx-expression.mjs`（表情/材质 morph/显隐，§12）
> 预览台架：`<local-workdir>/_scratch/pmx-preview/`（M1 静态）+ `<local-workdir>/_scratch/pmx-m2/`（M2 姿势/基准）+ `<local-workdir>/_scratch/pmx-expr-idle/`（表情/待机证据）
> 状态：**M1 解析/静态网格 → M2 骨骼 FK + 蒙皮 + morph → M3 VMD（`docs/VMD_RUNTIME.md`）
> → M4 刚体/关节物理（`docs/MMD_PHYSICS.md`）→ **M5 SDEF/描边/付与/IK（§14，已完成）**
> → M6 表情/显隐（§12）→ M7 内置待机（§13）**。
> 本文是唯一的人读口径，`PMX_SUPPORT`（`getInfo().support`）与本文 §2 一一对应。
> 注：`<local-workdir>/_scratch/mmd-m5/BREAKPOINT.md` 是 2026-12-14 上午实现前的勘察断点（"零代码改动"），最终口径以 §14 为准。

---

## 1. 定位与许可口径

### 1.1 我们是什么

`PmxAdapter` 是自研引擎的**第 7 个渲染后端**，把 MikuMikuDance 生态的 **PMX 2.0 / 2.1** 模型接进
同一条参数总线（见 `docs/DESIGN.md` §5）。它和 `gltf.js` 是「3D 双后端」：

| | glTF / GLB | PMX / MMD |
|---|---|---|
| 规范 | Khronos glTF 2.0 公开规范 | PMX 2.0 / 2.1 公开交换格式 |
| 定位 | 通用 3D 验证（蒙皮/动画/morph） | MMD 素材接入（角色/服装） |
| 现状 | 解析 + 蒙皮 + morph + 动画 + 画家算法 | **解析 + 静态网格 + 骨骼 FK + 蒙皮 + morph + 贴图 + VMD 动作 + 刚体物理 + 表情/显隐 + 内置待机 + 深度缓冲 + M5（SDEF/描边/付与/CCD IK）** |
| 后续 | PBR / 贴图 / 相机（TODO） | **PMX 2.1 软体、IK×刚体耦合、默认档取舍（见 KB §7.2）；M5 已完成（§14）** |

**PMX 格式按公开规范自行实现**，不抄任何第三方解析器/运行时，不引入依赖；夹具只读、
**不复制进仓库、不打包进 App**（见 `docs/CONTENT-POLICY.md`）。

### 1.2 硬约束（与 `src/core/adapter.js` 一致）

- 构造函数**零副作用**（node 里直接 `import` 不炸）；
- `update(dt, params)` 只读 params 快照，**不写回总线**（M1 静态模型甚至不消费参数）；
- 坏容器 / 截断 / 索引越界 → 抛**可读** `PmxError`（带节名 + 文件偏移），让引擎决定降级；
- 运行期缺贴图 → **纯色降级 + 计数**，绝不崩；
- 画布 / NDC 里**不允许 NaN / Infinity**（每个顶点在给 ctx / GPU 前都验有限）；
- 适配器**不读盘、不 fetch**：PMX 字节由调用方给，贴图解码由宿主 `loadTexture` 回调给。

---

## 2. 支持子集（M1 解析 + M2 蒙皮/morph）

图例：✅ 已实现并测试　⚠️ 降级/近似　⏳ 解析但不应用　❌ 明确不支持

### 2.1 文件头

| 字段 | 状态 | 说明 |
|---|---|---|
| magic `"PMX "`（含末尾空格） | ✅ | 错误 → `不是 PMX 文件：magic = ...` |
| 版本 2.0 / 2.1 | ✅ | 更高版本按 2.1 尽力解析 + 告警 |
| 文本编码 | ✅ | global[0]：0=UTF-16LE，1=UTF-8（含 BOM 清理） |
| 附加 UV 数 | ✅ | 0~4；M1 跳过并计数（`additionalUvValuesSkipped`） |
| 顶点索引宽度 | ✅ | global[2]：1/2/4 字节（无符号） |
| 贴图索引宽度 | ✅ | global[3]：1/2/4 字节（有符号，-1=无） |
| 材质索引宽度 | ✅ | global[4]：1/2/4 字节 |
| 骨骼索引宽度 | ✅ | global[5]：1/2/4 字节（父/尾端/付与/IK 用） |
| morph 索引宽度 | ✅ | global[6]：1/2/4 字节 |
| 刚体索引宽度 | ✅ | global[7]：1/2/4 字节 |
| 头长度 > 8 | ⚠️ | 读掉多余 global 并告警，前 8 个按 2.0 解释 |

### 2.2 顶点 / 面

| 字段 | 状态 | 说明 |
|---|---|---|
| position / normal / UV | ✅ | Float32×3 / ×3 / ×2 |
| 附加 UV（0~4 组） | ⏳ | **跳过并计数**；M2 的 UV morph 会用到 |
| edge scale | ✅ | 解析并用于 M5 描边（顶点级宽度倍率，§14.2） |
| 权重 BDEF1 | ✅ | 1 骨 + 权重 1（M2 蒙皮：单骨矩阵直接变换） |
| 权重 BDEF2 | ✅ | 2 骨 + w0（w1 = 1-w0；**注意 PMX 只写一个权重**，第二权重必须是 `1-w0`，M2 按规范实现） |
| 权重 BDEF4 | ✅ | 4 骨 + 4 权重（M2 蒙皮：权值和≠1 时归一化并计数 `bdef4Normalized`） |
| 权重 SDEF | ✅ | 2 骨 + w + C/R0/R1；**M5 已实现球面修正**（§14.1），`sdefApprox` 保留为 SDEF 顶点总数，另有 `sdefCorrected/sdefDegraded` |
| 权重 QDEF | ✅ | 4 骨 + 4 权重；M2 用**双四元数（DQS/DLB）**近似，计数 `qdefDualQuat` |
| 面（三角形索引列表） | ✅ | 索引宽度按头；**越界立即抛错**（带 #序号/顶点数） |
| 面索引数不是 3 的倍数 | ✅ | 明确报错（PMX 的 surface 必须是三角形列表） |

顶点数据以**结构化数组**保存（M2 直接可用、零对象爆炸）：

```js
doc.vertexCount          // number
doc.positions            // Float32Array(3n)  PMX 原始坐标（左手系 Y-up）
doc.normals              // Float32Array(3n)
doc.uvs                  // Float32Array(2n)  (u,v)，v=0 在贴图顶部（DirectX 习惯）
doc.edgeScales           // Float32Array(n)
doc.weightTypes          // Uint8Array(n)  0..4 → PMX_WEIGHT_TYPES
doc.boneIndices          // Int32Array(4n)  -1 = 空槽
doc.boneWeights          // Float32Array(4n)
doc.sdef                 // null 或 { count, c:Float32Array(3n), r0, r1 }
```

### 2.3 材质

| 字段 | 状态 | 说明 |
|---|---|---|
| 名称 / 通用名 | ✅ | 本地名 + 英文名 |
| diffuse RGBA / specular RGB / specularPower / ambient RGB | ✅ | 原样保存；M1 只用 diffuse |
| 描画标志 | ✅ | 双面 / 地面影 / 自影贴图 / 自影 / 描边 |
| edgeColor / edgeSize | ✅ 解析 + **M5 绘制** | 描边色（RGBA）+ 宽度；配合顶点 edge scale 变成外扩壳（见 §14.2） |
| 主贴图索引 + 路径 | ✅ | 路径相对 **PMX 所在目录**；M1 采样 |
| sph（球面）贴图索引 + 模式 | ⏳ | 解析路径/模式（none/multiply/add/subtexture），M1 不采样 |
| toon 模式（贴图/内嵌） | ✅ | toon 贴图路径 / 内嵌序号都可读；M1 用「双段/三段近似」，不采样 toon 贴图 |
| 备注 | ✅ | 原样保存 |
| 面索引数 | ✅ | 按材质顺序累加出 `indexStart/indexCount/triangles`；总和对不上会告警并截断/丢弃 |

> **透明模式**：PMX 2.0 没有独立的「透明模式」字段；材质的透明度由 `diffuse.a` 与贴图 alpha
> 共同决定（MMD 里另有描画标志控制自影/描边）。M1 把 `diffuse.a` 直接作为 `mesh.opacity`
> 交给渲染器，贴图 alpha 由 GPU 的预乘 alpha 混合处理；`diffuse.a ≤ 0.002` 的材质整块跳过并计数。

### 2.4 骨骼 / morph / 显示枠 / 物理

| 段 | 状态 | 说明 |
|---|---|---|
| 骨骼 | ✅ 解析 + **M2/M5 应用** | 名称/父子/位置/层级/尾端/付与/轴固定/局部轴/外部亲/IK；`depth`/根数/最大层级/环检测；M2 起父→子 FK 世界矩阵生效（§10.1）；**M5 起付与（移动/旋转/局部/多重）与 CCD IK 生效**（§14.3/§14.4） |
| morph | ✅ 解析 + **M2 应用** | 名称/面板/类型/offset **内容**（5 类结构化数组）；M2 应用 vertex / group（递归）/ material / bone |
| 显示枠 | ✅ | 名称/特殊标志/元素（骨骼/morph）计数 |
| 刚体 | ✅ | 名称/骨骼/组/碰撞掩码/形状/尺寸/位置/旋转/质量/衰减/弹性/摩擦/模式 |
| 关节 | ✅ | 2.0 的 6DOF 弹簧型（type=0）全部字段；未知 type 停止解析并告警 |
| 软体（2.1） | ⏳ | 只读 count 并跳过（M5 未做，仍在待办；见 KB §7.2） |

> §2.4 的「解析但不应用」不是占位：真实 HK416 夹具已验证 292 根骨骼、235 个 morph、
> 150 个刚体、132 个关节全部**逐字节正确对齐**（0 告警）；M2 的骨骼与 morph 已经直接消费
> 这些结构（§10），M3/M4 继续用剩下的刚体/关节。

### 2.5 贴图格式

PMX 只写路径，解码由宿主负责。M1 对路径做格式归类（`textureFormatOf`）：
`png / jpg / jpeg / bmp / tga / dds / spa`；浏览器预览用 `Image`（PNG/JPG/BMP），
TGA/DDS 在 M1 预览里会按「缺失」降级（M1.5 可加解码器或原生解码）。

### 2.6 渲染

| 路径 | 状态 | 说明 |
|---|---|---|
| WebGL（`submitMesh`） | ✅ | **每材质一块紧凑网格**（超过顶点预算再切块），NDC + CPU 画家排序 + 贴图/纯色 |
| Canvas2D（`render`） | ✅ | 逐三角形投影 + 卡通明暗 + 纯色填充（与 gltf 同口径，验证链路用；**不采样贴图**） |
| 自动取景 | ✅ | 正交（默认）/ 弱透视；按包围盒**各向异性**适配视口（取景按**绑定姿势**算，姿势变化不会导致镜头跳动） |
| 卡通光近似 | ✅ | `nd = 0.5 + 0.5·|n·L|` 半兰伯特，默认 3 段带（`0.55/0.78/1.0`），可切连续 Lambert |
| 蒙皮 | ✅ M2 | 每帧零分配重算顶点+法线，耗时进 `stats.skinMs`（见 §10.2） |
| morph | ✅ M2 | vertex/group/material/bone（见 §10.3） |
| 描边（edge） | ✅ M5 | inverted hull：屏幕空间外扩壳 + `cull:'back'` + `depthFunc(LEQUAL)` + z 偏移；**只在有深度缓冲的 sink 上生效**（§14.2） |
| toon 贴图 / sph / 自影 | ⏳ | 字段已解析；M1 不绘制（见 §8） |

---

## 3. 坐标与单位约定（**必读**）

### 3.1 PMX / MMD 口径

- **左手系，Y 轴向上**；
- **模型正面朝 -Z**（MMD 默认相机在 -Z 往 +Z 看）；
- 单位是 **MMD 单位**：1 unit ≈ **0.08 m**（1 m ≈ 12.5 unit）。例：HK416 夹具高 21.2 unit ≈ 1.70 m；
- UV 原点在贴图**左上角**（DirectX 习惯），`v` 向下增长。

### 3.2 引擎 3D 口径（`gltf.js` / `adapter-bridge.js`）

- **右手系，Y 轴向上，+Z 朝观察者**；
- 相机在模型中心 **+Z**、朝 **-Z** 看；投影：
  - 正交：`px = cx + (x-cx0)·orthoScale`，`py = cy - (y-cy0)·orthoScale`
  - 弱透视：`k = focal / depth`，`depth = dist - (z-cz0)`，`px = cx + (x-cx0)·k`，`py = cy - (y-cy0)·k`
- 像素（y 向下）→ NDC：`nx = px/(w/2) - 1`，`ny = 1 - py/(h/2)`。

### 3.3 换算（只差一个 Z 镜像）

```
x' = x        y' = y        z' = -z
n' = (nx, ny, -nz)
uv' = (u, 1 - v)
```

- 镜像把「正面朝 -Z」变成「正面朝 +Z」→ 正对引擎相机，**不需要转 180°**；
- 镜像**翻转三角形绕序**：M1 的画家算法与 WebGL 路径都不做背面剔除（`cull=false`），无需翻索引；
- 法线同步镜像后再取 `abs(n·L)` 做双面卡通光（背面也不会全黑）；
- UV 的 `v` 翻转与 `gltf.js` 的 `TEXCOORD_0` 处理完全一致；渲染器上传贴图时已
  `UNPACK_FLIP_Y_WEBGL=true`，**适配器不要再翻一次**。

> 单位：M1 **不做米制换算**。自动取景按包围盒归一化，20 单位高的 MMD 角色和 1.8 米高的
> glTF 角色在画面上一样大；真要做物理/碰撞时把「1 unit = 0.08 m」写进 M4 配置。

---

## 4. 加载方式

### 4.1 最小示例

```js
import { PmxAdapter } from './src/adapters/pmx.js';

const adapter = new PmxAdapter({
  background: '#0b0f16',      // 清屏色（null = 透明）
  projection: 'orthographic',  // 'orthographic'（默认）| 'perspective'
  fitFraction: 0.88,           // 模型占视口比例
  distance: 3,                 // 弱透视相机距离 = 包围球半径 × distance
  toonShading: 'band',         // 'band'（默认，3 段）| 'lambert'
  toonBands: 3,
  maxBatchVertices: 60000,     // 单块网格顶点上限（超过再切块）
  maxTriangles: 60000,         // Canvas2D 单帧最多三角形
});

await adapter.init({ canvas, width: 900, height: 1200, dpr: 1 });

await adapter.load({
  source: bytes,                          // PMX 字节（ArrayBuffer / Uint8Array / Buffer / number[]）
  baseDir: '_fixtures/mmd/模型\\人物\\HK416_Upload_0127', // PMX 所在目录（贴图相对路径基准）
  images: { 'sourceimages/pupil_hk416.png': htmlImage }, // 可选：预解码图
  loadTexture: async (info) => image,     // 可选：宿主解码回调（info 见下）
});

adapter.update(16, {});
if (renderer) adapter.submitMesh(renderer); else adapter.render();
```

`bundle` 字段：

| 字段 | 说明 |
|---|---|
| `source` / `pmx` / `bytes` / `data` | PMX 文件字节（四选一，必填） |
| `baseDir` | PMX 所在目录；贴图相对路径的基准。适配器只把它拼进报告/回调，不读盘 |
| `images` | 预解码贴图（object 或 `Map`）：key 可以是原始路径 / 统一 `/` 的路径 / 解析后的绝对路径 / basename |
| `loadTexture(info)` | **异步**回调；`info = { index, path, normalized, resolved, format, absolute }`。返回图片对象（`width/height` 或 `naturalWidth/naturalHeight`，或 `{width,height,data:Uint8Array RGBA}`）、`null` 表示缺失 |
| `projection` / `background` / `fitFraction` / `maxBatchVertices` | 覆盖构造参数 |

### 4.2 贴图与缺失降级

- **只加载「材质主贴图」用到的图片**（HK416 是 29 条贴图路径里的 15 张）。toon/sph
  在 M1 不采样，避免把几十张 10 MB 图全部读进来（M1.5 需要时再加载）；
- 缺失 → 该材质用 **diffuse × 卡通明暗** 的纯色替代；统计：
  - `adapter.textureStats = { referenced, used, loaded, missing, failed, formats }`
  - `adapter.missingTextures = [{ index, path, resolved, reason }]`
  - `getTextureReport()` 返回完整报告；
- `loadTexture` 抛错 → 记 `failed++` 与 `reason`，**不向上抛**；
- 图片未解码完成（`width=0`）→ 直连渲染器计数 `skippedUnloaded` 并跳过该块，不画黑块；
- 路径大小写：Windows 文件系统不区分大小写（HK416 的 PMX 写小写、磁盘是大写也能命中）；
  绝对路径（`C:\...`、`file://...`）原样保留，由宿主决定怎么加载。

### 4.3 坏数据

解析期错误一律 `PmxError`（`name='PmxError'`，带 `offset`）：

| 情况 | 错误信息示例 |
|---|---|
| magic 错 | `[pmx] 不是 PMX 文件：magic = "PMX\\u0000"（期望 "PMX "，注意末尾空格）` |
| 版本 < 2.0 | `[pmx] 不支持的 PMX 版本 1.5（只支持 2.0 / 2.1）` |
| 头/顶点/面/材质截断 | `[pmx] 文件在「顶点 123 的 weightType」处截断：需要 1 字节，剩余 0 字节（偏移 12345）` |
| 面索引越界 | `[pmx] 面索引 #12 = 99999 越界（顶点数 53505）` |
| 未知权重/morph 类型 | `[pmx] 顶点 7 的权重类型 9 未知（只支持 0=BDEF1 / ... / 4=QDEF）` |
| 数量离谱（坏文件） | `[pmx] 顶点数量 4294967295 超过上限 4000000（文件可能已损坏）` |

---

## 5. 渲染实现（M1）

### 5.1 紧凑网格（每材质一块）

PMX 的面按材质顺序分段（`material.indexStart/indexCount`），顶点是全局的。为了让
WebGL 渲染器「一个 mesh 一个纹理」且顶点数最小，加载时对每个材质：

1. 只收集该材质面**真正引用**的顶点；
2. 重映射成局部索引，生成 `positions3 / normals3 / uvs / indices`；
3. 材质顶点数超过 `maxBatchVertices`（默认 60000）时继续切块；
4. `batch.id = materialIndex * 100000 + chunkIndex`（跨帧稳定，渲染器缓存拓扑用）。

HK416：77 个材质 → 77 块网格，紧凑顶点 **53,607**（原始 53,505，边界重复仅 +102）。

### 5.2 相机与排序

- 包围盒只用**被面引用的顶点**（作者丢在远处的孤立顶点不参与取景）；
- 正交取景按各向异性适配：`orthoScale = min(fit·w/2/hx, fit·h/2/hy)`，再夹到 `fitFraction`；
- 弱透视：`dist = radius·distance`，`focal = orthoScale·dist`（中心平面处与正交同尺度）；
- 静态模型：NDC 在 **load / resize / 切投影 / 换深度模式**时算一次并缓存（`_ndcDirty`），稳态帧零重算；
- **前后关系分两条路**（详见 §5.6）：
  - sink 有真深度缓冲（`createRenderer({depth:true})`，`capabilities.depth === true`）→
    不透明块**保持材质顺序**，逐顶点 NDC z 交给 `DEPTH_TEST + LESS`，**不做任何按平均深度的整体排序**；
    半透明块（`diffuse.a < 1`，HK416 上就是 `Hair_Shadow_mtr` 0.4 / `Eye_Shadow_mtr` 0.6 两张阴影卡）
    排最后、`depthMask(false)`、内部按平均深度远→近；
  - sink 没有深度缓冲（通用 sink / mock / 2D 上下文）→ 退回**画家算法**：每块网格取所有顶点的平均深度，
    按远→近排序，提交顺序 = 绘制顺序（行为与引入深度缓冲前逐字节一致）。

### 5.3 `submitMesh` 契约

与 `docs/GPU_BACKENDS.md` §3 / `docs/WEBGL_RENDERER.md` 一致：

```js
{
  id, texture, positions,   // positions = NDC（Float32Array，2/顶点）
  uvs, indices,             // 静态拓扑；uv v 已是 V-up
  opacity, blend,           // blend = BLEND_ID.NORMAL
  visible, uvFlipY: true,
  textureIndex,             // 贴图批次键（-1 → 0）
  depth,                    // CPU 平均深度（诊断/无深度 sink 的排序依据，**不是**开关）
  depthTest,                // boolean：渲染器是否开 DEPTH_TEST（= sink 有深度缓冲）
  transparent,              // boolean：半透明桶（排最后、depthMask(false)）
  depths,                   // Float32Array：逐顶点 NDC z（仅 depthTest 时有值，否则 null）
  nodeIndex, nodeName, primitiveIndex, material,
}
```

- **直连 sink**（有 `registerTexture` + `beginFrame`）：贴图走 `registerTexture` 只注册一次；
  缺失 → `solidTexture` 1×1 纯色 × 卡通明暗；
- **通用 sink**（只有 `submitMesh`）：`positions` 仍是 NDC，`texture` 是图片对象或 `null`；
- 帧边界由适配器调 `beginFrame/endFrame`，调用方**不要**再手动清屏；
- 提交统计：`{ framesSubmitted, drawn, triangles, textures, skippedUnloaded, skippedNoTexture, skippedUnsupported, skippedBehindCamera, blendFallbacks, rejected, depth, transparent }`
  （`depth` = 本帧是否走 GPU 深度，`transparent` = 真正提交的半透明块数）。
- ⚠️ `depth`（数值，CPU 平均深度）与 `depthTest`（布尔，开深度测试）是两个字段：渲染器只认布尔
  `depth === true` / `depthTest === true`，数值永远不会被当成开关（历史字段撞名的坑，别合并）。

### 5.4 顶点预算（WebGL 渲染器的硬限制）

`src/render/webgl.js` 是 WebGL1 兼容路径：**单帧总顶点 ≤ 65535、索引固定 Uint16**。
HK416 提交 **53,319 < 65,535**，没有触发降级；但更复杂的模型（>65k 顶点或多材质边界重复多）
会让渲染器丢块（`renderer.stats.dropped` / `submit.rejected`）。

M1 的处理：
- `getInfo().submittedVertices` 可提前判断；
- 超预算时 `submitMesh` 仍按顺序提交，被渲染器拒收的块**只计数**（`rejected`），不崩；
- 真正的解决办法在 M1.5/M2：按纹理合并材质、或给渲染器加 WebGL2 Uint32 索引（需改
  `src/render/webgl.js`，属于**独立任务**，M1 不动现有语义）。

### 5.5 卡通着色近似

Canvas2D 路径（逐三角形）：

```
n = normalize(Σ 3 个顶点法线)
nd = 0.5 + 0.5·|n·L|            // 半兰伯特，双面
shade = 3 段带: nd<0.34 ? 0.55 : nd<0.67 ? 0.78 : 1.0
color = clamp01(diffuse.rgb · shade)
alpha = diffuse.a
```

`toonShading: 'lambert'` 改为连续 `0.5 + 0.5·|n·L|`。默认光方向与 gltf 相同 `(-0.4, 0.6, 0.8)`
（引擎世界空间，+Z 朝观察者）。

WebGL 路径：有贴图 → 贴图（材质里通常已烘焙明暗），**不做逐像素卡通光**（渲染器没有
光照/色带 uniform，这是 M1 的已知缺口，见 §8）；无贴图/缺贴图 → 纯色 × 该材质的平均 `N·L` 色带。

### 5.6 深度缓冲与透明排序（修「头发盖脸 / 枪穿衣服」）

**症状与根因**：`src/render/webgl.js` 出生时是 **2D 合成渲染器**（Live2D 角色叠在页面/场景上），
**没有深度缓冲**；PMX 只能退化到「按材质平均深度排序」的画家算法。只要一个材质同时跨越前后
（长发从脸前绕到脑后、枪套横在身体侧面、裙摆包住大腿），它的**平均深度**就一定属于错的层 ——
于是头发盖住脸、发饰插进额头、枪从身体另一侧穿出来。这不是排序写错了，是**信息不足**。

**修法**：给渲染器加一档**可选**深度模式，3D 后端用真深度缓冲，2D 后端完全不受影响。

```js
// 宿主（3D 后端）显式要深度缓冲；属性只和 2D 默认值差 depth 这一项
const renderer = createRenderer({ canvas, prefer: 'webgl2', depth: true });
// 等价写法：createRenderer({ canvas, attrs: DEPTH_CONTEXT_ATTRIBUTES })

// 适配器每帧照旧：能力探测 → 决定要不要 CPU 画家排序
adapter.update(dt, params);
adapter.submitMesh(renderer);      // 内部：不透明块 depthTest=true，半透明块 transparent=true
```

四件事，逐条对应实现：

1. **真深度缓冲**：上下文 `depth: true`（`DEPTH_CONTEXT_ATTRIBUTES`，与 `stencil: true` 并存），
   帧首 `depthMask(true) → clearDepth(1) → clear(COLOR|DEPTH) → disable(DEPTH_TEST)`
   （顺序不能换：写掩码关着时深度 clear 是空操作）；
2. **不透明**：`submitMesh({depth:true})` → `enable(DEPTH_TEST)` + `depthFunc(LESS)` + `depthMask(true)`，
   逐顶点 NDC z 走独立属性流（`gl_Position = vec4(a_position, a_depth, 1.0)`）；
   不透明块**保持材质顺序**，CPU 端**不再做任何按平均深度的整体排序**；
3. **透明**：`diffuse.a < 1` 的材质（PMX 没有单独的透明模式字段，透明度就是 diffuse 的 alpha）
   进半透明桶 —— 深度测试开、`depthMask(false)`、**整体排在所有不透明块之后**
   （渲染器内部按桶重排 EBO，适配器也按平均深度远→近排一遍桶内顺序）。HK416 实测这 2 块是
   `Hair_Shadow_mtr`(α=0.4) / `Eye_Shadow_mtr`(α=0.6)，即头发/眼部阴影卡 —— 修前它们按平均深度
   被塞进中间层，会把阴影糊到脸上或整块消失；
4. **降级**：sink 没有深度缓冲（通用 sink / mock / `attrs.depth:false`）→ 适配器探测
   `capabilities.depth === false`，退回旧的画家算法。**没有任何环境会因为升级而画错层**。

**逐顶点 z 怎么来**：`adapter-bridge.js` 的 `project3DToNdc(..., outZ)` 在投影 x,y 的同一个循环里算
`z = (depth − dist) / (2·radius)`（再夹到 ±0.999）。`depth = dist − vz` 是相机空间距离，
模型自身的 z 跨度 ≤ 2·radius，所以 `|z| ≤ 0.5`：既保证**不被近/远平面裁掉**，又把整段深度缓冲
的精度都花在模型的前后范围上。HK416 实测 `radius = 13.31`（包围盒半对角线）、`dist = 39.93`，
24 bit 深度缓冲下的世界单位分辨率 ≈ `2·radius / 2²⁴ ≈ 1.6×10⁻⁶` MMD 单位 —— 比模型自身
顶点间距小几个数量级，前后判定不会因为精度抖动而闪烁。

**代价（可测）**：HK416 单帧 `depthMeshes=76`、`depthTransparents=2`、`depthUploads=1`
（一条深度流一次 `bufferSubData`）、`depthStateChanges=2`（不透明开写 → 半透明关写）；
draw call 从画家算法的 **52** 降到 **27**（材质顺序不需要为排序拆批，同贴图相邻块更容易合并）。
纯 2D 帧（Live2D）**零代价**：`stats.depthUploads === 0`，`depth*` 调用一个都没有。

**模板遮罩共存**：遮罩（`mask`，Live2D 用）与深度是**两套独立状态** —— 模板 pass 只碰
`STENCIL_TEST / colorMask / stencilFunc|Op|Mask`，深度只碰 `DEPTH_TEST / depthFunc / depthMask`，
互不覆盖。`test/webgl-depth.mjs` §7 用「同帧 = 带遮罩的 2D run + 深度 run」逐条比对模板调用序列。

**证据**（同一台架、同一相机、同一帧，靠 `?depth=0|1` 切 A/B）：

| 文件 | 内容 |
|---|---|
| `assets/pmx-hk416-depth-before.png` | 修前：`depth=0` → 画家算法。刘海/长发盖住额头与脸颊，领口、胸前的装饰被头发压住 |
| `assets/pmx-hk416-depth-after.png` | 修后：`depth=1` → 真深度缓冲。脸完整露出、头发落在身体后方、枪套在身体正确一侧 |
| `assets/pmx-hk416-depth-face-ab.png` | 脸部 3× 并排放大（BEFORE \| AFTER） |
| `assets/pmx-hk416-depth-head-ab.png` | 头部 2× 并排放大（含领口/胸前装饰） |
| `assets/pmx-hk416-depth-diff.png` | 差异高亮（红 = 变化像素） |
| `assets/pmx-hk416-depth-stats.json` | 机器可读统计（同相机判定、差异比例、脸部遮挡率、两帧的渲染器计数） |

量化（`<local-workdir>/_scratch/depth-ab/compare.py` 实测）：

- **同一相机**：两张图的模型包围盒逐值相同 `[73,120,826,1127]`；几何完全相同
  （76 块 / 61,671 三角形 / 53,319 顶点，两种模式一致）；
- 画面差异 6.49%（70,136 像素），头部区域差异 **19.3%**；
- **修后可见的脸部像素里，修前有 15.0% 被头发/阴影/发饰盖住**
  （`faceOcclusionRatio`，见 stats.json）；
- 两张图重跑一次**逐字节相同**（哈希一致），证据可复现；
- **画家路径零回归**：`?depth=0` 重跑出的画面与仓库里的历史资产 `assets/pmx-hk416-preview.png`
  在 HUD 面板以下（y ≥ 240）**逐像素 maxdiff = 0** —— 深度缓冲的引入对 2D/画家路径一个像素都没动。

---

## 6. 真实夹具与验证

### 6.1 夹具（只读）

- 默认：`_fixtures/mmd/模型\人物\HK416_Upload_0127\HK416_V081.pmx`（3.65 MB，同目录 `sourceimages/` 30 张图）
- 环境变量覆盖：`$env:ZIYAN_PMX_FIXTURE = 'F:\...\HK416_V081.pmx'`（指向同一夹具的副本/其他位置；
  换成别的模型需同步更新 `test/pmx.mjs` 第 6 段的精确计数期望）
- **绝不复制进 `engine`、不打包**；测试只读文件系统（`fs.readFileSync` / `fs.existsSync`）
- 文件不存在 → 测试第 6 段整套跳过并打印原因；合成段仍跑（**285 条断言**，不因 `_fixtures/mmd` 被移除而红）

HK416 实测（PMX 2.0 / UTF-16LE）：

| 项 | 值 |
|---|---|
| 顶点 | 53,505 |
| 面索引 / 三角形 | 186,393 / 62,131 |
| 材质 / 贴图（主贴图引用） | 77 / 29（15） |
| 骨骼（最大层级 / IK 链） | 292（17 / 4） |
| morph | 235（vertex 192 / group 39 / material 4） |
| 刚体 / 关节 | 150 / 132 |
| 权重 | BDEF1 35,156 · BDEF2 15,431 · BDEF4 2,918 · SDEF 0 · QDEF 0 |
| 解析耗时 | **~27 ms**（3.7 MB，约 137 MB/s） |
| 适配器 load | ~39 ms（含 15 张贴图回调校验） |
| 提交 | 76 块 / 61,671 三角形（1 个 alpha=0 材质整块跳过） |
| 渲染器 | WebGL2，drawCalls **52**（同贴图合并），顶点 53,319，`rejected=0 dropped=0` |

> 该夹具里没有 SDEF/QDEF 顶点（很多量产模型也不用）——五种权重由 `test/pmx.mjs` 的
> **合成 PMX**逐字段覆盖；真实夹具保证「大文件、复杂骨骼/材质/morph 对齐正确」。

### 6.2 截图

| 文件 | 内容 |
|---|---|
| `assets/pmx-hk416-preview.png` | **M1**：900×1200，深色 `#0b0f16` 背景，正交自动取景，**绑定姿势**（静态网格） |
| `assets/pmx-hk416-pose.png` | **M2**：同一模型、同一相机、同一取景，**「左腕」(L_Arm #46) 绕 Z 轴 +30°** —— 手臂被抬到接近水平，3,237 个顶点移动、最大位移 3.885 MMD 单位，其余 50,268 个顶点**一动不动**。面板直接打印蒙皮耗时与位移统计，是「蒙皮真的在跑」的实证 |
| `assets/pmx-hk416-depth-before.png` / `-after.png` | **深度缓冲 A/B**（§5.6）：同一相机、同一帧、同一几何，只切 `?depth=0/1`。修前刘海/长发盖住额头与脸颊、头发压在领口和胸前装饰上；修后脸完整露出、头发落在身体后方、枪套在身体正确一侧 |
| `assets/pmx-hk416-depth-face-ab.png` / `-head-ab.png` | 上述 A/B 的 3× / 2× 并排放大（BEFORE \| AFTER），肉眼即可判读 |
| `assets/pmx-hk416-depth-diff.png` | 差异高亮（红 = 变化像素，6.49%） |
| `assets/pmx-hk416-depth-stats.json` | A/B 的机器可读统计：同相机判定（包围盒逐值相同）、差异比例、脸部遮挡率 15.0%、两帧的渲染器计数 |

复现：

```powershell
cd engine
node <local-workdir>/_scratch\pmx-preview\serve.mjs                     # http://127.0.0.1:8899/  （仓库 + _fixtures/mmd 只读映射）

# M1 静态（绑定姿势）
node <local-workdir>/_scratch\pmx-preview\shot.mjs 'http://127.0.0.1:8899/<local-workdir>/_scratch/pmx-preview/pmx-preview.html' 'assets/pmx-hk416-preview.png'

# M2 蒙皮（左腕 +30°；可用 ?bone=右腕&deg=-20 换骨骼/角度）
node <local-workdir>/_scratch\pmx-preview\shot.mjs 'http://127.0.0.1:8899/<local-workdir>/_scratch/pmx-m2/pmx-pose.html' 'assets/pmx-hk416-pose.png'

# 深度缓冲 A/B（同相机同帧；stop=1 只画一帧，depth=0/1 切画家算法与深度缓冲）
node <local-workdir>/_scratch\pmx-preview\shot.mjs 'http://127.0.0.1:8899/<local-workdir>/_scratch/pmx-preview/pmx-preview.html?depth=0&stop=1' 'assets/pmx-hk416-depth-before.png' '<local-workdir>/_scratch/depth-ab/before.json'
node <local-workdir>/_scratch\pmx-preview\shot.mjs 'http://127.0.0.1:8899/<local-workdir>/_scratch/pmx-preview/pmx-preview.html?depth=1&stop=1' 'assets/pmx-hk416-depth-after.png'  '<local-workdir>/_scratch/depth-ab/after.json'
python <local-workdir>/_scratch\depth-ab\compare.py                    # 出并排放大图 / 差异图 / stats.json

# M2 性能基准（稳态每帧蒙皮耗时，只读夹具）
node <local-workdir>/_scratch\pmx-m2\bench.mjs
```

台架说明：`serve.mjs` 只额外把 `/fixture/*` 映射到夹具目录；页面只 import 引擎自己的
`/src/render/webgl.js` 与 `/src/adapters/pmx.js`，不引入任何第三方库。
`shot.mjs` 的第 3 个位置参数可选：给了就把页面里的 `window.__PMX__`（含 `capabilities.depth`、
`depthMeshes`/`depthUploads` 等）原样落成 JSON，供 `compare.py` 生成 stats。

### 6.3 测试与闸门

```powershell
node test/pmx.mjs                                   # 338 条断言（解析 + 静态渲染；真夹具存在）
$env:ZIYAN_PMX_FIXTURE='F:\不存在.pmx'; node test/pmx.mjs   # 285 条（第 5 段跳过）

node test/pmx-skin.mjs                              # 358 条断言（骨骼 + 蒙皮 + morph；真夹具存在）
$env:ZIYAN_PMX_FIXTURE='F:\不存在.pmx'; node test/pmx-skin.mjs  # 238 条（第 7 段整套跳过）

node test/mmd-m5.mjs                                # 174 条断言（SDEF 球面修正 / 描边 / 付与 / CCD IK；真夹具存在）
$env:ZIYAN_PMX_FIXTURE='F:\不存在.pmx'; $env:ZIYAN_MMD_SDEF_FIXTURE='F:\不存在.pmx'; node test/mmd-m5.mjs  # 136 条（真夹具段跳过）

node test/vmd.mjs                                   # 282 条断言（VMD 解析/插值/播放器；真夹具存在）
$env:ZIYAN_PMX_FIXTURE='F:\不存在.pmx'; node test/vmd.mjs  # 235 条（第 8 段整套跳过）

node test/webgl-depth.mjs                           # 124 条断言（深度状态机 + 透明排序 + PMX/glTF 适配器）
$env:ZIYAN_PMX_FIXTURE='F:\不存在.pmx'; node test/webgl-depth.mjs  # 第 9 段跳过，其余照跑

powershell -NoProfile -ExecutionPolicy Bypass -File .\_tools\verify-all.ps1
```

`_tools/verify-all.ps1` 里的 `pmx` 套件 `min = 285`、`pmx-skin` 套件 `min = 238`、
`mmd-m5` 套件 `min = 130`、`vmd` 套件 `min = 200`、`webgl-depth` 套件 `min = 60`：夹具在时
338 + 358 + 174 + 282 + 124 条全跑；夹具被移除时仍有 285 + 238 + 130 + 235 +（124 − 20）条
（合成夹具 + 坏数据 + 适配器），闸门不会因为外部素材缺失而变红。
当前闸门 **5,552 通过 / 0 失败（21 个套件，2026-12-14 M5 收尾实跑）**。

`test/pmx-skin.mjs` 的关键设计（见 §10.5）：合成夹具覆盖 5 骨 / 17 顶点 / 11 morph，
并用**测试内独立写的参考实现**（4×4 列主序矩阵）逐顶点对拍适配器的优化路径 ——
两份实现刻意用不同的数据结构，避免「自己验自己」。

---

## 7. 性能说明

- **解析**：单遍顺序读 + 结构化数组写入；HK416 3.7 MB / 53.5k 顶点约 **27 ms**（node v24）。
  顶点/面循环里没有对象分配，权重只写进 4 个 `Int32Array/Float32Array` 槽。
- **加载**：几何批处理 O(面数)（Hash Map 重映射）；HK416 77 块约 **12 ms**；贴图解码是宿主的
  主要成本（15 张 PNG，预览页 headless 首帧约 2–4 s，取决于磁盘/解码）。
- **稳态帧（WebGL，静态）**：静态几何 NDC 缓存 + 渲染器静态拓扑缓存 → 每帧只有**一次 position
  bufferSubData（深度模式下多一次 z 流）+ 52 次 drawElements**；适配器侧零新对象（复用
  `_meshCmd` / `_frameInfo`）。开深度缓冲后不透明块保持材质顺序、同贴图相邻块不再为排序拆批 →
  HK416 实测 draw call **52 → 27**（`depthUploads=1`、`depthStateChanges=2`，见 §5.6）。
- **稳态帧（WebGL，蒙皮）**：姿势/morph 变过一次就整帧重算一次（`stats.skinFrames++`）：

  | 项 | HK416 实测（node v24 / i7 级桌面） |
  |---|---|
  | 蒙皮（292 骨骼 FK + 53,505 顶点 + 法线 + 76 块网格重映射） | **0.91 ms / 帧**（中位；p95 1.05 ms） |
  | NDC 重投影 + 76 次 `submitMesh` | **0.14 ms / 帧**（中位） |
  | 合计（摆姿势的帧） | **≈ 1.05 ms / 帧** → 60 fps 预算的 6% |
  | 只改 morph（口型「あ」，752 顶点） | 0.91 ms / 帧（固定成本，与影响顶点数无关） |

  姿势没变时**完全跳过**（`_poseDirty = false`），退回静态路径的零成本。所有缓冲
  （蒙皮位置/法线、morph 位移、骨骼旋转/平移/四元数、每块网格的 positions3/ndc）都在 load 时
  分配一次，之后**每帧零分配**（`test/pmx-skin.mjs` 第 6 段用对象身份断言）。
- **Canvas2D**：逐三角形 `beginPath/moveTo/lineTo/fill`，6 万三角形在现代桌面约几十 ms；
  只用于链路验证/兜底，不要在生产上跑（与 gltf 的结论一致）。
- **内存**：顶点 53.5k × (3+3+2+1 float + 4 index + 4 weight + 1 type) ≈ **4.8 MB**；批处理
  另占约 2.6 MB（positions3/normals3/uvs/ndc/indices）；M2 蒙皮再加
  3n×2（位置/法线）+ 3n（morph 位移）≈ **1.9 MB**，骨骼 292×(9+3+3+4) float ≈ 22 KB。

---

## 8. 与官方 MMD 的差异 / 已知限制（M2）

| # | 差异 | 影响 | 计划 |
|---|---|---|---|
| 1 | ~~不蒙皮~~ → **M2 已实现** BDEF1/2/4 + QDEF(双四元数) + SDEF(BDEF2 近似) | 骨骼能动、能摆姿势 | 已完成 |
| 2 | ~~不播 VMD 动作~~ → **M3 已实现**（`src/anim/vmd.js` + `vmd-player.js`，见 `docs/VMD_RUNTIME.md`） | 动作能播；物理见 M4，IK/付与见 M5（§14） | 已完成 |
| 3 | ~~无刚体/关节物理~~ → **M4 已实现**（150 刚体 / 132 关节，固定 1/60s 子步 + 睡眠，**默认关**，`setPhysicsEnabled(true)` 打开） | 开物理后头发/裙摆会摆动；HK416 的 132 个关节限位全是 0/0 = 锁死，见 `MMD_PHYSICS.md` §3.4 | 已完成 |
| 4 | ~~无描边（edge）~~ → **M5 已实现**（inverted hull，**opt-in 默认关**，§14.2） | 默认路径与 M1~M4 一致；开描边后 drawCalls 增加（HK416 27→74），且只在有深度缓冲的 sink 上生效 | 已完成（默认档待定） |
| 5 | 不采样 toon 贴图 / sph 球面贴图 | 高光/金属反射缺失 | M1.5 |
| 6 | GPU 路径不做逐像素卡通光（贴图材质是「平光」） | 明暗对比弱于 MMD | M1.5（加色带 uniform 或预烘焙） |
| 7 | Canvas2D 路径不采样贴图（纯色） | 只用于验证链路 | 不计划（生产用 WebGL） |
| 8 | 自影/地面影不画 | — | M4 以后 |
| 9 | PMX 2.1 软体只计数（未实现） | 软体不生效 | 待办（M5 未做，见 KB §7.2） |
| 10 | 默认单帧总顶点 ≤ 65535（WebGL1 兼容限制）；描边可 opt-in 32 位索引（`maxVertices: 262144`） | 超大模型/描边壳受预算保护；无 `uint` 索引能力时自动夹回 65,535 | 已有 opt-in 路径（§14.2） |
| 11 | ~~IK 不求解 / 付与不应用~~ → **M5 已实现**（CCD IK + 移动/旋转/局部/多重付与，§14.3/§14.4）；**轴固定/局部轴/外部亲仍不应用** | 腿/足 IK、捩骨跟随已生效；后三项目前只影响编辑器操作轴语义 | IK/付与已完成；后三项未排期 |
| 12 | ~~SDEF 退化为 BDEF2~~ → **M5 已实现球面修正**（§14.1） | 关节处体积与 MMD 更接近；真夹具 TDA Haku 已量化「退化 vs 正确」 | 已完成 |
| 13 | **QDEF 用双四元数近似**（不是 MMD 的二次插值） | 关节处与 MMD 有细微差别 | 可接受 |
| 14 | morph 应用 vertex/group/material/bone；**uv/flip/impulse 解析但不应用** | UV 滚动/材质翻转/物理冲量缺失 | 未排期 |
| 15 | 材质 morph **28 字段已实现**（M6，§12）；uv/flip/impulse 仍只解析 | 高光/描边等材质 morph 已生效；morph 的 uv/flip/impulse 仍缺 | 材质 morph 已完成 |
| 16 | 骨骼 morph 的旋转用 **nlerp 插值**（不是精确 slerp） | 大角度骨骼 morph 会有极小偏差 | 可接受 |
| 17 | TGA/DDS 需要宿主解码器 | 预览页把 TGA 当缺失 | M1.5 |
| 18 | ~~边缘描边（edge）不画~~ → **M5 已实现**（§14.2）：inverted hull（`cull:'back'` + `depthFunc(LEQUAL)` + NDC z 偏移），只在有深度缓冲的 sink 上生效，默认关 | 轮廓已可按模型 edge 字段绘制；开描边会增加壳网格与 drawCall，默认路径不变 | 已完成（opt-in） |
| 19 | 半透明材质**之间**的相对顺序仍由 CPU 平均深度决定（渲染器只保证「全部半透明在不透明之后」） | 两张半透明卡互相重叠时可能有细节错序（HK416 的两张阴影卡不重叠，实测无感） | 需要时用 OIT（加权混合）或逐三角形排序，成本远高于收益 |

> 差异 6 的实测：HK416 的贴图本身已带明暗，M1 截图观感接近 MMD 的「无描边/无 toon」状态；
> **描边已在 M5 落地（opt-in）**；要更接近官方，下一步优先做 **toon / sphere 贴图采样**。

---

## 9. M2 ~ M5 路线

### M2：骨骼 + 蒙皮 + morph —— ✅ **已完成**（实现细节见 §10）

1. **骨骼世界矩阵**：`parent → child`，按 `depth` 拓扑排序；绑定姿势 = 解析出的 `position`；
2. **BDEF1/2/4**：`M_bone · M_bind⁻¹ · v` 线性混合；BDEF2 的第二个权重取 `1-w0`；BDEF4 归一化；
3. **SDEF**：M2 当时退化为 BDEF2（C/R0/R1 保留），计数 `sdefApprox`；**M5 已替换为球面修正（§14.1）**；
4. **QDEF**：双四元数（DQS/DLB）近似，计数 `qdefDualQuat`；
5. **morph**：vertex / group（递归 + 环保护）/ material（diffuse·alpha）/ bone（位移+旋转）；
   uv / flip / impulse 解析但不应用（计数）；
6. 保留 M1 的 `submitMesh` 与批处理，只是姿势变化后重算 `positions3 / normals3 / ndc`。

### M3：VMD 动作 —— ✅ **已完成**（实现细节见 `docs/VMD_RUNTIME.md`）

- `src/anim/vmd.js`：VMD 解析（0002/0001、Shift-JIS 名字、64B 分块贝塞尔插值、镜头/照明/自影/IK 段）
  + 采样（位移逐轴曲线、旋转 slerp、morph 线性）；
- `src/anim/vmd-player.js`：骨名映射（严格 → 别名 → 归一化 → 可选模糊，统计 + 一次性告警）+
  时间轴（`play/pause/stop/seek/update/getState`，loop/speed）；
- `src/adapters/pmx.js`：`playVmd / stopVmd / updateAnimation / setBonePose`，渲染循环里与
  `update(dtMs)` 配合（播放器写姿势，蒙皮仍惰性重算）；
- 能力边界：M3 当时 IK/付与/物理未应用（M4/M5 已补）；镜头/照明/可见性仍不应用（见 `docs/VMD_RUNTIME.md` §11）；
- 真实夹具（HK416 53.5k 顶点）：解析 43k 关键帧 ≈ 11 ms，播放+蒙皮 ≈ 1.4 ms/帧；
  真实舞见动作的骨名帧加权匹配率 99%+、轨道级 27%~53%（辅助骨命名差异，预期）。

### M4：物理（刚体 + 关节）—— ✅ **已完成**（实现细节见 `docs/MMD_PHYSICS.md`）

- 顺序：**骨骼变形 → 物理步进 → 物理后变形**（bone flag 0x0200）；
- 刚体：形状（球/盒/胶囊）、质量/衰减/弹性/摩擦、组与碰撞掩码；
- 关节：6DOF 弹簧（type 0），每帧约束求解；MMD 的「物理后变形」骨骼在物理后接收结果；
- 重力 -9.8 m/s²（MMD 单位换算 ×12.5）。

### M5：SDEF / 描边 / 付与 / IK —— ✅ **已完成**（实现细节见 §14）

- ✅ **SDEF 球面修正**：C/R0/R1 双球混合（替换 BDEF2 退化），新增 `sdefCorrected/sdefDegraded`；
- ✅ **描边（edge）**：材质 edgeColor/edgeSize + 顶点 edge scale → 屏幕空间外扩壳
  （`cull:'back'` + `depthFunc(LEQUAL)` + NDC z 偏移），默认关闭（`new PmxAdapter({ edge: true })`）；
- ✅ **付与**：移動付与 / 回転付与 / ローカル付与 / 多重付与（真样本只有移動付与，旋转用合成用例）；
- ✅ **CCD IK**：每链 ≤8 骨、迭代 ≤40、角度限制（limitRadian + 链接欧拉限位）、`stats.ikSolved`；
- ⏳ **PMX 2.1 软体**（形状/锚点/引脚/弯曲/前向链接）仍未做：只读 count 并跳过；
- ⏳ 外部亲 / 轴固定 / 局部轴的**应用**仍未做（字段已解析，只影响编辑器操作轴，不影响变形）；
- ⏳ 与刚体/软体的碰撞交互（IK 与物理的耦合）未做：物理接管的骨骼仍按物理世界位姿写入。

---

## 10. M2：骨骼 / 蒙皮 / morph（实现细节）

### 10.1 骨骼变换与初始姿势

**PMX 的 `bone.position` 是模型空间的绝对坐标**（不是相对父骨骼），而且绑定姿势下骨骼**没有旋转**。
所以：

```
父→子绑定偏移   offset_i = position_i − position_parent(i)        （根骨骼 = position_i）
局部变换        Local_i  = T(offset_i + userT_i + morphT_i) · R(q_user_i ⊗ q_morph_i)
世界变换        World_i  = World_parent · Local_i                 （按 depth 升序，父先子后）
绑定世界矩阵    Bind_i   = T(position_i)                          （绑定姿势没有旋转）
蒙皮矩阵        Skin_i   = World_i · Bind_i⁻¹ = [R_i | t_i − R_i·position_i]
```

`Skin_i` 只含旋转 + 平移（PMX 骨骼无缩放），所以内部用**行主序 3×3 + 3 平移 + 世界四元数**
表示，比 4×4 少一半乘加；`q_world = q_parent ⊗ q_local` 直接链乘，矩阵只在需要时展开。

**「reset 后就是 T/A 姿态、不歪」不是靠特判，而是恒等式**：所有 `q = 单位`、`T = 0` 时
`World_i = Bind_i` → `Skin_i = I` → 顶点原样输出。测试里用两种方式钉住它：

- `getBoneWorld(i)[12..14] == bone.position`（292 根骨骼，误差 < 1e-4）；
- 绑定姿势下 `getSkinnedPositions() == doc.positions`（**逐字节相等**，最大偏差 0）。

API：

```js
adapter.findBone('左腕')                       // { index: 46, name: '左腕', nameEn: 'L_Arm', ... }
adapter.setBone('左腕', { rotation: [0, 0, 30] })     // 3 个分量 = 欧拉角（度），方便手写
adapter.setBone(46, { rotation: [0, 0, sin15, cos15] }) // 4 个分量 = 四元数 [x,y,z,w]
adapter.setBone('左腕', { translation: [0, 1, 0] })     // 相对父骨骼的位移（MMD 移动通道口径）
adapter.getBoneWorld('左腕')                    // Float64Array(16)，**列主序**（m[12..14]=平移）
adapter.getBoneWorldPosition('左腕')            // [x, y, z]（PMX 模型空间）
adapter.resetBones()                           // 回绑定姿势（不影响 morph）
```

### 10.2 蒙皮

| 权重类型 | 实现 | 备注 |
|---|---|---|
| BDEF1 | 单骨矩阵直接变换 | HK416 里 35,156 顶点（66%）走这条最快路径 |
| BDEF2 | `w0·M0·v + w1·M1·v`，**`w1 = 1 − w0`** | PMX 只存一个权重；写成「同一权重用两次」会直接把关节压扁 |
| BDEF4 | 四骨加权，`|Σw−1| > 1e-3` 时除以 `Σw` | 计数 `stats.bdef4Normalized` |
| SDEF | **球面修正（M5，§14.1）**；R0==R1 时数学上恒等 BDEF2；异常数据退回 BDEF2/BDEF1 | `stats.sdefApprox` = SDEF 顶点总数（历史字段名）；`sdefCorrected` / `sdefDegraded` 分解 |
| QDEF | **双四元数**（DLB：半球对齐 → 线性混合 → 归一化/正交化 → 还原 `R,t`） | 计数 `stats.qdefDualQuat`；单骨时与 BDEF1 逐位相等 |

**法线用同一套旋转**：`n' = normalize(Σ w_i · R_i · n)`。不这么做的话姿势一动光照就错
（M1 的法线是绑定姿势的，旋转手臂后高光/明暗会停在旧位置）。测试对 10 个 BDEF1 顶点断言
「法线 == 绕 Z 转 30° 的精确结果」且长度为 1。

**父骨骼被旋转 ≠ 子骨骼被旋转**：`Skin_i` 的平移项是 `t_i − R_i·position_i`，所以
「绕骨骼自身原点旋转」时骨骼原点不动（测试里对 10 个顶点断言半径不变 + 旋转角 30°）。

**每帧零分配**：所有缓冲在 `load()` 时按模型尺寸分配一次 ——
`_skinBuffer.positions/normals/morphDelta`（各 3n）、`_boneRot`（9×骨骼数）、
`_boneTrans/_boneSkinTrans`（3×）、`_boneWorldQuat`（4×）；每块网格额外存
`globalIndices`（紧凑顶点 → 全局顶点）用于把蒙皮结果重映射回去。
`_ensureSkinned()` 只在 `_poseDirty` 为真时跑一次（有姿势/morph 变化），否则完全跳过 ——
M1 的静态路径因此保持逐字节不变（NDC 缓存都不失效）。

**取景不跟着姿势变**：包围盒按绑定姿势算一次，摆姿势后相机不跳（否则每帧缩放抖动）。

**统计**（`adapter.stats` / `getInfo().stats`）：

```
skinFrames       已执行蒙皮次数（= 姿势变化次数）
skinMs           最近一次耗时（ms）
skinMsAvg/Total  平均 / 累计
skinnedVertices  最近一次蒙皮的顶点数
sdefApprox       SDEF 顶点总数（历史字段名；= sdefCorrected + sdefDegraded）
qdefDualQuat     走双四元数的 QDEF 顶点数
bdef4Normalized  权重需要归一化的 BDEF4/QDEF 顶点数
weightsOutOfRange 丢掉越界骨骼引用的顶点数（坏文件保护，绝不产生 NaN）
```

### 10.3 morph

| 类型 | M2 行为 | 细节 |
|---|---|---|
| vertex | ✅ 应用 | 位移 × 权重**加算**进 `morphDelta`；多个 morph 同时生效 = 相加 |
| group | ✅ 递归 | 子 morph 有效权重 = `父权重 × 组内权重`，**层级递归**；24 层深度上限 + 环检测（`morphCycleDropped` / `morphDepthDropped`） |
| material | ✅ 全部 28 字段 | diffuse RGBA / specular RGB+power / ambient / edge color+size / texture·sphere·toon 系数；乘算（`v = cur·(1+(m−1)w)`）/ 加算（`v = cur + m·w`）；目标 `-1` = 全部材质；**组 morph 递归引用时权重逐层相乘**（见 §12） |
| bone | ✅ 应用 | 位移加算 + 旋转按 weight 插值后累乘（nlerp 近似） |
| uv / uv1~4 | ⏳ 解析 | 保存 4 float/条，不应用（`morphUnsupported` 计数） |
| flip | ⏳ 解析 | 同上（2×2/4×4 块翻转语义） |
| impulse | ⏳ 解析 | 同上（M4 物理会用到） |

API：

```js
adapter.listMorphs()                 // [{ index, name, nameEn, typeName, panelName, offsetCount, weight }]
adapter.findMorph('あ')              // 精确名 → 通用名 → 名字片段（'あ' 就是 HK416 的开口口型）
adapter.applyMorph('あ', 1)          // 绝对权重；重复调用同一个是覆盖，不是叠加
adapter.applyMorphs({ あ: 0.8, まばたき: 1 })   // 批量
adapter.getMorphWeights()            // [{ index, name, typeName, weight }]（只列 weight ≠ 0）
adapter.clearMorphs()                // 全部清零 + 材质色还原（**不**动骨骼姿势）
```

**口型 morph 的用法**（HK416 实测）：

```js
const mouth = adapter.findMorph('あ');       // index 85，type 'vertex'，752 个 offset
adapter.applyMorph('あ', 1);                  // 口型张到最大（位移随权重线性）
adapter.update(16, {});                       // 触发一次蒙皮（也可以直接 submitMesh）
```

- 母音口型在 MMD 模型里几乎都叫「あ」「い」「う」「え」「お」（HK416：#85~#89）；
- **口型必须用顶点 morph**（不是材质/UV morph），强度与权重严格线性（测试断言 weight 0.5 时
  位移精确减半）；
- 组 morph（「まばたき」#2、「笑い」#5）会递归展开成若干个顶点 morph，位移是**加算**的，
  所以「あ + 笑い」可以同时生效；
- 参数总线驱动留给 M3：把总线的 `mouthOpen` 映射到 `applyMorph('あ', t)` 即可（`DEFAULT_BINDINGS` 同款）。

### 10.4 与 MMD 的差异（M2 相关，完整表见 §8）

1. **IK/付与已由 M5 实现**（§14）：腿/足 IK、捩骨跟随已自动解算；
2. **SDEF 已由 M5 实现球面修正**（§14.1）；真夹具 TDA Haku 量化了退化与正确的差异；
3. **QDEF → 双四元数**：比线性混合好，但不是 MMD 的二次插值；
4. **轴固定/局部轴/外部亲仍不应用**：它们只影响「复合骨骼」的便捷语义，不影响基本蒙皮；
5. morph 的 uv/flip/impulse 仍未应用；材质 morph 28 字段已在 M6 实现（§12）；高光/描边等材质字段已随之生效。

### 10.5 测试设计（`test/pmx-skin.mjs`，358 条断言）

| 段 | 内容 | 断言 |
|---|---|---|
| 1 | 四元数/3×3 行主序约定、正交性、欧拉角 | 15 |
| 2 | 合成 PMX 的 morph offset 内容（5 类结构化数组） | 44 |
| 3 | 骨骼：初始姿势、setBone、父→子传播、世界矩阵列主序、reset | 42 |
| 4 | 蒙皮：BDEF1/2/4、SDEF 退化、QDEF 单骨/四骨、法线、越界保护、**参考实现对拍** | 39 |
| 5 | morph：vertex/加算/组递归/环/material/bone/unsupported/clear | 67 |
| 6 | 渲染：submitMesh 拓扑不变、Canvas2D、**零分配对象身份**、stats | 31 |
| 7 | 真实夹具：20 根骨骼初始姿势、手臂 30° 逐顶点分类（受影响 ⇔ 动了）、法线、口型、组 morph、材质 morph、性能（**夹具缺失时整套跳过**） | 120 |

合成夹具只覆盖 M2 需要的最小面：5 根骨骼一条链（root→spine→arm→forearm→hand）、17 个顶点
（含 BDEF1/2/4/SDEF/QDEF、权重和=2 的 BDEF4、越界骨骼索引、第二骨为 −1 的退化两骨）、
11 个 morph（vertex×2、group×3 含两级递归与自引用环、material×2 乘算/加算、bone、uv、flip、impulse）。
**参考实现**在测试内用 4×4 列主序矩阵独立重写一遍规范公式，逐顶点与适配器的优化路径对拍 ——
两份实现刻意用不同的数据结构，避免「自己验自己」。

---

## 11. 与其他后端的关系 / 文件清单

| 文件 | 作用 |
|---|---|
| `src/adapters/pmx.js` | PMX 解析器（纯数据）+ `PmxAdapter`（骨骼/蒙皮/morph/渲染/提交） |
| `test/pmx.mjs` | 338 条断言（真夹具）/ 285 条（无夹具）：解析 + 静态渲染 |
| `test/pmx-skin.mjs` | 358 条断言（真夹具）/ 238 条（无夹具）：骨骼 + 蒙皮 + morph |
| `test/mmd-m5.mjs` | **174 条断言**（真夹具）/ 136 条（无夹具）：SDEF / 描边 / 付与 / CCD IK（§14） |
| `test/vmd.mjs` | 282 条断言（真夹具）/ 235 条（无夹具）：VMD 解析 + 插值 + 播放器（M3） |
| `test/pmx-expression.mjs` | **341 条断言**（真夹具）/ 291 条（无夹具）：材质 morph 28 字段 + 组合 morph + 表情 + 显隐（M6，§12） |
| `test/pmx-idle.mjs` | **484 条断言**（真夹具；无真夹具 441 条）：内置待机 v2.0.0（M7，§13） |
| `src/anim/idle-pose.js` | 程序化待机 v2.0.0（非对称呼吸/漂移摆动/随机微目标/摆臂肘动/双连眨/丰富触碰/心情调制，MMD 语义骨 + 高度百分比振幅） |
| `src/anim/vmd.js` / `src/anim/vmd-player.js` | VMD 解析/采样 + 时间轴播放器（M3，见 `docs/VMD_RUNTIME.md`） |
| `_tools/verify-all.ps1` | 注册 `pmx`（`min = 285`）、`pmx-skin`（`min = 238`）、`mmd-m5`（`min = 130`）、`vmd`（`min = 200`）、`pmx-expression`（`min = 291`）等套件 |
| `<local-workdir>/_scratch/pmx-preview/serve.mjs` | 仓库 + 只读夹具的静态服务器 |
| `<local-workdir>/_scratch/pmx-preview/shot.mjs` | headless Chrome + CDP 截图 |
| `<local-workdir>/_scratch/pmx-preview/pmx-preview.html` | M1 预览页（绑定姿势，只 import 引擎模块） |
| `<local-workdir>/_scratch/pmx-m2/pmx-pose.html` | M2 预览页（默认「左腕」+30°，可 `?bone=&deg=` 换） |
| `<local-workdir>/_scratch/pmx-m2/bench.mjs` | 稳态每帧蒙皮耗时基准 |
| `<local-workdir>/_scratch/pmx-m2/smoke.mjs` / `diag-bones.mjs` | 冒烟脚本 / 骨骼与 morph 名字诊断 |
| `<local-workdir>/_scratch/pmx-expr-idle/pmx-expr.html` | M6 证据页（`window.__setMode__('off'\|'blush'\|'hidden')`） |
| `<local-workdir>/_scratch/pmx-expr-idle/shot.mjs` | M6 截图（同一相机三态：基准 / 照れ / 隐藏） |
| `<local-workdir>/_scratch/pmx-expr-idle/pmx-idle.html` | M7 证据页（`window.__setIdleTime__(t)` 确定性回放；`?pmx=&base=` 换模型） |
| `<local-workdir>/_scratch/pmx-expr-idle/shot-idle.mjs` | M7 截图（单模型三帧 / `--cross` 三模型各一帧） |
| `assets/pmx-hk416-preview.png` | M1 真模渲染截图（绑定姿势） |
| `assets/pmx-hk416-pose.png` | M2 蒙皮证据截图（左腕 +30°） |
| `assets/pmx-hk416-anim-1/2/3.png` | M3 VMD 播放证据（合成 30 帧动作第 1/15/30 帧） |
| `assets/pmx-hk416-expr-off.png` / `-expr-blush.png` / `-hidden.png` | M6 表情/显隐证据（同相机三态，§12.7） |
| `assets/pmx-hk416-physics-1/2/3.png` / `-stats.json` | M4 物理证据（合成摆动 3 帧，`mmd-physics` 236 断言） |
| `docs/PMX_RUNTIME.md` | 本文（PMX/蒙皮/morph 基线） |
| `docs/VMD_RUNTIME.md` | M3 VMD 解析/插值/映射/播放器 |

与其它后端共用：

- `src/core/adapter.js` 的 7 方法契约与 `CAP`（M2 起 `caps = CAP.MESH | CAP.MORPH`）；
- `src/render/adapter-bridge.js` 的 sink 识别、贴图注册、`project3DToNdc`、纯色贴图；
- `src/render/webgl.js`（**M1/M2 都未修改任何语义**）、`docs/GPU_BACKENDS.md` §3 的 NDC/UV 口径。

---

## 12. 表情与材质显隐（M6）

### 12.1 为什么「小表情」以前看不到

MMD 的表情**没有统一 API**：

| 表情实现 | 例子 | M2 以前 |
|---|---|---|
| 顶点 morph | 口型 `あ/い/う/え/お`、`まばたき`、`笑い`（组） | ✅ 能看见 |
| **材质 morph** | `照れ消`（腮红材质 alpha×0）、`ハイライト消`、`dissapear`（全材质消失） | ⚠️ 只改了 diffuse RGBA，其余 24 字段丢 |
| **组合 morph**（group） | 「照れ」组里同时挂顶点 + 材质 morph | ⚠️ 递归有，但材质那支只有部分生效 |

于是「脸红/泪/汗」这类**靠材质做的表情**会看不见 —— 这就是 M6 补的两件事：
**材质 morph 的 28 个字段** + **组合 morph 递归里的材质支路**。

### 12.2 材质 morph 的 28 个 float（PMX 2.0/2.1 规范顺序）

规范里叫「24 字段」，指 diffuse 之外的 24 个；加上 diffuse RGBA 共 **28 float = 112 字节**。
顺序即文件字节顺序（`PMX_MATERIAL_MORPH_FIELDS` / `PMX_MATERIAL_MORPH_LAYOUT` 两个导出常量）：

| 下标 | 字段 | 个数 | 说明 |
|---|---|---|---|
| 0~3 | `diffuse` RGBA | 4 | 材质基色 + **alpha**（显隐的核心） |
| 4~6 | `specular` RGB | 3 | 高光颜色 |
| 7 | `specularPower` | 1 | 高光强度（标量，同样吃 calcMode） |
| 8~10 | `ambient` RGB | 3 | 环境色 |
| 11~14 | `edgeColor` RGBA | 4 | 描边颜色 |
| 15 | `edgeSize` | 1 | 描边宽度 |
| 16~19 | `textureTint` RGBA | 4 | 乘在**主贴图**采样结果上的系数 |
| 20~23 | `sphereTint` RGBA | 4 | 乘在 **sph 球面贴图**上的系数 |
| 24~27 | `toonTint` RGBA | 4 | 乘在 **toon 贴图**上的系数 |

运算模式（`calcMode`）：

```
乘算（0）：v = cur × (1 + (m − 1) × w)     w=0 → 不变；w=1 → cur × m
加算（1）：v = cur + m × w                 w=0 → 不变
```

- 乘算里 **m 写 1 = 无变化、写 0 = 归零**：`dissapear`（全材质消失）就是 28 个字段全 0；
  `照れ消` 是「除 alpha=0 外全 1」→ 只把腮红材质变全透明（真实夹具 Haku 实测）；
- 三组 **tint 在 PMX 材质结构体里并不存在**（morph 独占的运行时系数，基准 `(1,1,1,1)`），
  所以本适配器把它们挂在材质对象的 `textureTint / sphereTint / toonTint` 上；`getMaterialList()` 可查；
- 目标材质索引 **`-1` = 全部材质**（`toon暗` / `black all` 这类全局 morph）；
- 累加顺序：`_rebuildMorphs()` → 工作区 `curMaterial` 从 `baseMaterial` 复位 → 所有激活 morph
  （含 group 递归，权重已在上层乘好）→ 最后 `_writeMaterialState()` **一次性**写回材质对象；
- **字段不 clamp**：乘算允许把颜色推到 >1（MMD 的高光/透过技巧依赖溢出），clamp 只在渲染/提交时做；
- 计数器：`morphMaterialApplied`（材质条目）/ `morphMaterialOffsets`（offset 记录）/
  `morphMaterialFields`（真正改写的字段数）/ `morphMaterialAllTargets`（目标 -1 展开出的材质数）。

### 12.3 有效 alpha：≤ 0.004 的材质**不提交**

```
effectiveAlpha = clamp01(diffuse.a × textureTint.a)      // MATERIAL_ALPHA_HIDE_THRESHOLD = 0.004
```

- 0.004 ≈ 1/255（一档 8 位色阶）：再低就是「肉眼看不见但 GPU 还在画」，还会占半透明排序槽；
- 判定发生在**每帧分流之前**（`submitMesh` 的「先过滤、再分不透明/半透明桶」）：
  被隐藏的材质既不进不透明桶、也不进半透明桶 → **不参与深度排序、不提交**；
  Canvas2D 画家算法路径（`collectTriangles`）用同一套判据；
- **两条独立通道**：`hiddenByAlpha`（自动，morph 把 alpha 压到阈值下）与
  `hiddenByUser`（显式 `setMaterialVisible(false)` / 卡片 `hide`）；
  `hiddenMaterials` 是本帧被隐藏的**不同材质**数；
- 为什么不是只看 `diffuse.a`：texture 系数也会把材质整体淡出（`spa off` / `light all` 这类 morph）。

### 12.4 表情 API

```js
adapter.setExpression('照れ', 1);          // 权重 0~1（绝对值；重复调用是覆盖）
adapter.setExpression('blush', 0.6);       // 语义组 id
adapter.setExpression('脸红', 1);           // 中文别名
adapter.setExpression('smile', 1);         // 卡片 expressions 映射的键（见下）
adapter.resetExpression();                 // 清掉所有「由 setExpression 设置」的 morph（不动 applyMorph 的）
adapter.listExpressions();                 // [{group, index, name, nameEn, type, panel, score, tier, inverse, applied, weight}]
adapter.getExpressionSummary();            // 每个语义组的首选项 + missing
adapter.resolveExpressionName('照れ消');    // 单条解析结果（调试/UI 用）
```

**名字解析 5 级**（全部复用 `src/anim/mmd-expression.js` 的语义表，不另抄一份别名）：

| 优先级 | 输入 | 走什么 |
|---|---|---|
| ① | `smile`（卡片映射过的键） | 卡片 `expressions: { smile: '笑い' }` 映射 |
| ② | `blush` / `mouth.a` / `blink` | 语义组 id（21 组，含 `wink.L` 这类侧别组） |
| ③ | `テレ0` / `あ` / `照れ消` | morph **实际名**（本地名、通用名精确命中） |
| ④ | `照れ` / `Blush` / `脸红` / `びっくり` | 别名 → 语义组（mmd-expression 的四语言别名表） |
| ⑤ | `瞬き` / `blink2` | morph 名归一化 / 片段兜底（同 `findMorph`） |

- **② 在 ③ 之前**：morph 的通用名常被导成 `blush`/`smile`，用户写组名时想要的是组语义
  （inverse 偏好 + 置信度）；而 `照れ消` 不是组名 → 落到 ③ 按名字命中，不被语义归并改写；
- **置信度**：`tier === 'low'`（分数 < 0.6）的**语义组**默认不生效（`stats.expressionsSkippedLow++`），
  这是 `docs/MMD_GENERIC.md` §7 的口径；显式 morph 名永远生效；`{ allowLow: true }` 或
  构造参数 `expressionAllowLow` 可放行（判据是导出的 `expressionAllowed()`，单测直接打这个守卫）；
- **权重方向**：和 MMD 表情面板一致，weight 原样写进 morph（不做负号翻转）；
  `inverse`（`照れ消`/`髪影消`/`瞳透過`）只作为**选主 morph 的偏好**与返回值标注 ——
  语义组解析时优先挑非 inverse 的那条；
- 统计：`expressionsApplied` / `expressionsSkippedLow` / `expressionsMissed` / `expressionResets`。

**卡片 manifest 写法**（`load()` 或运行时）：

```js
await adapter.load({
  source: bytes,
  expressions: { smile: '笑い', blush: '照れ' },   // 语义键 → 本模型 morph 名
  hide: ['影', '輪郭'],                            // 材质名子串，命中即隐藏
});
// 或运行时：adapter.configureExpressions({ smile: '笑い' }); adapter.setMaterialHiddenPatterns(['影']);
```

没匹配到的 `expressions` 键、一条都没命中的 `hide` 规则 → 写进 `model.warnings`（**只告警一次**，
反复调用不刷屏），并在 `hideManifest.unmatched` / `configureExpressions().missing` 里返回。

### 12.5 元素显隐 API

```js
adapter.setMaterialVisible('Cheek', false);        // 索引 / 名字 / 通用名 / 子串 / 数组
adapter.getMaterialList();                          // [{index,name,nameEn,texture,alpha,effectiveAlpha,
                                                    //   visible,hiddenByAlpha,batches,diffuse,specular,edgeSize,tints...}]
adapter.setMaterialHiddenPatterns(['影', '輪郭']);   // → { patterns, matched, materials, matchedNames, unmatched }
adapter.resetMaterialVisibility();                  // 全部恢复
```

- 匹配规则：**NFKC + 小写 + 去分隔符**后做子串包含（本地名 + 通用名），所以 `shadow`/`Shadow` 等价；
- `matched` = 命中的**不同材质数**（同一材质被多条规则命中只算一次）；
- **注意命名风格**：经典 MMD 模型是日文材质名（`影`/`輪郭`/`下着`），但 HK416 / Noelle / Haku
  这类模型是**英文/中文材质名**（`Hair_Shadow_mtr`、`脸`），`['影','輪郭']` 在 HK416 上命中 0
  → 触发告警一次；换 `['shadow','USP']` 命中 15。这条告警就是为此设计的（不是 bug）。

### 12.6 真夹具实测

| 模型 | 材质 / morph | 关键现象 |
|---|---|---|
| HK416_V081 | 77 / 235 | 只有 4 个材质 morph（`ハイライト透過`/`瞳透過`/`瞳ロゴ透過`/`稼動舌表示`）；**照れ 是顶点 morph**（`テレ0` #212，权重 1 位移 1.40 单位、0.5 时 0.70 = 精确减半）；`Tongue_BEEEEE_mtr` load 时 alpha=0 → 默认 `hiddenByAlpha=1`；`hide ['shadow','USP']` 命中 15（提交 76 → 61 网格） |
| TDA Snowflake Haku | 42 / 84 | `照れ消`（材质 morph，乘算）把 `cheek` alpha 变 0 → `hiddenByAlpha`；`dissapear`（目标 −1、28 字段全 0）让 **42/42 材质透明 → 0 网格提交** |
| Noelle | 28 / 49 | 照れ 是 high 置信顶点 morph；3 个材质 morph（`EyeAL`/`紅寶石AL`/`神之眼AL`，加算 specularPower +10） |

### 12.7 测试与证据

- `test/pmx-expression.mjs`：**341 条断言**（无夹具 291 条）——
  28 字段乘算/加算逐字段对拍手算值（`refApply()` 独立实现）、组递归权重相乘、环保护、
  有效 alpha 隐藏与恢复（mesh 数、`hiddenByAlpha`、半透明桶）、显隐 API、表情 5 级解析、
  卡片映射、低置信守卫、无 NaN、三张真夹具（HK416 + Haku）；
- 闸门：`_tools/verify-all.ps1` 注册 `pmx-expression`（`min = 291`）；
- 证据（同一模型、同一自动取景相机，`<local-workdir>/_scratch/pmx-expr-idle/` 的页面 + CDP 截图）：
  | 文件 | 内容 | 与基准的像素差 |
  |---|---|---|
  | `assets/pmx-hk416-expr-off.png` | 基准（无表情、无隐藏），`hiddenByAlpha=1` | — |
  | `assets/pmx-hk416-expr-blush.png` | `setExpression('照れ', 1)` → blush #212 `テレ0`，最大位移 1.40 | 2.39% 像素 |
  | `assets/pmx-hk416-hidden.png` | `hide ['shadow','USP']` 命中 15 → 提交 76→61 网格 | 2.70% 像素 |
  | `assets/pmx-hk416-expr-stats.json` | 三张图的完整统计（提交数/隐藏计数/解析结果） | — |

---

## 13. 内置待机动作（程序化 idle，M7 → v2.0.0）

> 代码：`src/anim/idle-pose.js`（**v2.0.0**，独立可测）；接线：`PmxAdapter` 的
> `setIdleEnabled / setIdleBlend / getIdleInfo / setMouthOpen / applyMorphWeights / poke`，
> 以及参数总线 `mood` → `PmxAdapter._readIdleParams()` → `IdlePose`（`idle.setMood()` 也可直接设）。
> 测试：`test/pmx-idle.mjs`（**484 条断言**；无真夹具时 441 条）。

### 13.1 为什么「程序化」而不是给每个模型配一段 VMD

3D 卡经常只给 PMX、没有 `motion`。没有动作时模型是一张 T/A 姿态的静止照片，「活着」的感觉全靠
外部 VMD —— 而 VMD 素材要么缺失、要么授权不清楚。程序化待机只用**模型自带的骨骼与 morph**，
零素材、零依赖、随时可关，正好填这个空档。

### 13.2 骨名：只认语义，不认模型

九根骨全部经 `src/anim/mmd-standard.js` 的语义字典 + 结构回退解析（见 `docs/MMD_GENERIC.md`）：

| 语义 id | MMD 标准名 | 驱动什么 | 缺了会怎样 |
|---|---|---|---|
| `center` | `センター` | 呼吸上下 + 重心左右 + 侧倾 | 待机退化成只剩头/眨眼 |
| `upperBody` | `上半身` | 呼吸起伏 + 摆动侧倾 | 同上 |
| `upperBody2` | `上半身2` | 反向抵消一点（胸起伏自然） | 跳过 |
| `neck` / `head` | `首` / `頭` | 头部微动 + 随机微目标 + 偶尔歪头 + 视线跟随 + 触碰 | 跳过（不影响身体） |
| `shoulder.L/R` | `肩.L`/`肩.R` | 摆动 + 呼吸联动（0.8°）+ 站姿肩下沉 | 跳过 |
| `arm.L/R` | `腕.L`/`腕.R` | 站姿下垂 + 摆动 + 呼吸微动 + 前后轻摆（1.8°）+ 手臂触碰抬起 | 跳过 |
| `elbow.L/R` | `ひじ.L`/`ひじ.R` | 站姿前臂微屈 + 肘随呼吸（0.35°）+ 手臂触碰屈肘（rest 骨，单独统计） | 跳过（站姿仍可下垂） |

触碰分区 `IDLE_POKE_ZONES = ['head', 'body', 'arm']`；`arm` 可细分为 `arm.L`/`arm.R`（语义骨），
未指定侧别时在左右上臂里选一侧（连点沿用同一侧）。

`getIdleInfo().boneCoverage` 给出 `found / missing`；实战三个模型（HK416 / Noelle / TDA Haku）
都是 **9/9、全部 high 置信**，没有一处按模型写死。

### 13.3 振幅：唯一一套「模型高度百分比」

振幅全部来自 `STANDARD_MOTION_DEFAULTS`（`docs/MMD_GENERIC.md` §5.1），**换算成 MMD 单位再写骨骼**：

```
units = getStandardInfo(model).height × percent / 100
```

**v2.0 动作幅度统计表**（设计值 + HK416 实测 600s @60fps，数据见
`assets/pmx-idle-rich/motion-stats.json`；实测峰值是「所有通道叠加后」的包络，所以略大于单项设计值）：

| 动作 | 频率 / 节奏 | 设计振幅 | HK416 600s 实测峰值 | 备注 |
|---|---|---|---|---|
| 呼吸（非对称） | **0.25Hz**（周期 4s）；吸气 42% = **1.68s**、呼气 58% = **2.32s**（`inhaleFraction=0.42`） | センター 上下 0.20% 高、上半身 上下 0.35% 高、头 bob 0.10% 高、上半身前倾 0.6°、肩联动 0.8° | センター 上下 **0.200% 高**（0.0424 单位，RMS 0.141% 高）；呼吸俯仰 0.60° | 波形 `asymmetricBreathWave` 归一化到 ±1，峰值与 v1 正弦一致 |
| 重心摆动（主摆 + 漂移） | **0.10Hz** 主摆 + **0.037Hz** 低频漂移（权重 0.3、初相 1.7）；归一化到 ±1 | センター 左右 0.35% 高、骨盆侧倾 0.9°、上身**反相**侧倾 0.4°、上身**反相**位移 0.18× 重心位移、肩 0.5°、上臂 0.8° | センター 左右 **0.350% 高**（0.0742 单位，RMS 0.189% 高）；上身反相位移 0.063% 高；上身侧倾 0.400° | 相隔 10s（一个主频周期）不再回到同一点；100s 内上身侧倾/位移 100% 与重心反相 |
| 头部连续微动 | **0.15Hz**（偏航）；俯仰 0.63×、滚转 0.41× 并错相位 | 偏航 4.0°、俯仰 2.5°、滚转 2.5°（颈部分担 35%，`head.neckShare`） | 偏航 6.89° / 俯仰 4.62° / 滚转 8.04°（与微目标/歪头叠加后的轴峰值）；合成最大 9.21° | 头部微动受心情 `headGain` 缩放 |
| 头部随机微目标 | 事件驱动：**间隔随机 4~10s**（上一事件结束后计）；进 0.55s / 停 1.0s / 回 0.75s（共 2.3s） | 视线扫视 1~3°、点头/轻抬 1~2.2°、每次在「只扫视 45% / 只点头 35% / 两者 20%」中随机；方向随机（点头 75% 向下） | 600s 共 **61 次**；偏航峰值 2.996°、俯仰峰值 2.192°；三类事件都出现、左右方向都出现 | 与歪头错开：任一方开始时把另一方顺延（歪头至少晚 1.0s）；固定 seed 可复现 |
| 偶尔歪头 | 事件驱动：每 **7~15s** 一次（与微目标撞车时顺延）；进 0.7s / 持 1.0s / 回 0.9s | 滚转 5.5° | 600s 共 **42 次**；歪头保持帧头滚转 ≈ −3.25°（叠加连续微动后的净值） | 与随机微目标同帧重叠次数 = 0（测试 300s 长跑断言） |
| 手臂前后轻摆 | **0.07Hz**（周期 14.3s，左右相位差 0.55rad） | ±1.8°（叠在自然站姿 forward 之上） | 上臂动态转角 2.00°（L/R 均 ≈2.0°，含摆动的 0.8° 摆动分量） | 不改站姿 down/forward，站姿 + 摆动四元数对拍 |
| 肘随呼吸 | 跟呼吸 0.25Hz | 0.35°（左右符号分别带对） | 肘动态转角 0.351° | 站姿关闭时也随呼吸微动 |
| 呼吸肩联动 | 跟呼吸 0.25Hz | 0.8°（吸气微抬 / 呼气回沉，左右镜像） | 肩动态转角 1.28°（含摆动 0.5° 分量） | 左肩与呼吸正相关、右肩负相关（实测 corr ≈ ±0.88） |
| 眨眼 | 随机 **2.5~5.5s** 一次，单次 **120ms**；自然眨眼结束按 **15%** 概率双连眨（0.16s 间隔，第二下不再连判） | morph `まばたき` 权重 0→1→0（闭快睁慢 0.45/0.55） | 1200s：334 次眨眼、43 对双连、概率估计 **14.8%**（`seed=20260101`）；600s：174 次 / 27 对 | 触碰可触发一次强制眨眼（不参与双连眨判定）；缺 morph 时跳过并计数 |
| 口型 | 跟参数总线 `mouthOpen` | 目标 = `mouthOpen × openGain(1.0)`，时间平滑 τ≈0.09s | — | 未变 |
| 视线跟随（可选） | 跟 `lookX/lookY` | 偏航 ±3°、俯仰 ±2° | — | 未变 |
| 触碰（见 13.4.2） | 事件 0.4s「快起 20% / 慢回 80%」；连点窗口 0.4s | 头：点头 6.5° + 侧摆 4.5° + 眨眼 + 呼气（含胸 0.5°、沉肩 0.5°、重心 −0.08% 高）；身：前倾 3.5° + 侧倾 1.2° + 重心轻移 0.28% 高 + 骨盆侧倾 0.5°；臂：抬起 8° + 前摆 3° + 屈肘 4° | 单次头触碰头部合成角 ≈ 7.9°；连点峰值封顶 `maxStack=1.6`（头部合成角 ≤ 12° 安全阀） | 叠加在待机角度上，不是覆盖 |

**安全阀**（v2.0 加强）：
- 单骨**逐轴**角 ≤ 12°，且 head / upperBody / upperBody2 / arm 的**多轴合成旋转角**也 ≤ 12°
  （`_angleScale()` 按三分量平方和归一；之前只逐轴钳制，极端叠加时合成角可达 12.6°）；
- 位移 ≤ 高度 1.2%（`_clampShift`；重心/上身/头位移都过这个钳）；
- 自然站姿总下沉 = 绑定已下沉 + 肩下沉 + 上臂下旋 ≤ `maxTotalArmDownDeg`（默认 66°），肘 ≤ 30°；
- 坏配置（字符串 / NaN / null / 负数 / Infinity）全部走 `idleNum/idleClamp` 兜底，不抛错、不产生 NaN；
- 心情系数钳制：headGain 0.5~1.6、breathRate 0.5~1.5、targetIntervalScale 0.5~2 —— 心情不会突破安全阀。

实测（同一套参数、三个不同身高的模型；v2.0，`assets/pmx-idle-rich/cross-check.mjs`）：

| 模型 | 高度 | 骨覆盖 | センター 上下/左右 | 300 帧最大角 | 10s 眨眼（含双连眨） |
|---|---|---|---|---|---|
| HK416 | 21.21 | 9/9 | 0.20% / 0.35% 高 | 4.0° | 4 次 |
| Noelle | 18.79 | 9/9 | 0.20% / 0.35% 高 | 4.0° | 4 次 |
| TDA Haku | 21.71 | 9/9 | 0.20% / 0.35% 高 | 4.0° | 4 次 |

> 位移的**绝对值**随身高变，比例**完全相同**（0.002 / 0.0035）—— 这就是「按高度百分比」的判据；
> `test/pmx-idle.mjs` 第 9 段对三个真夹具逐一断言。

### 13.4 v2.0.0 层次感、丰富触碰、心情调制与热路径

> 起因：用户评价 v1.1「有自动眨眼，仅此而已」。v2.0 在**同一套语义骨 + 高度百分比 + 同一套参数**
> 的前提下，把待机从「几条同步正弦」升级成多层叠加 + 事件状态机，并保持跨模型通用、固定 seed 可复现。

#### 13.4.1 待机层次（避免「机械正弦」）

- **非对称呼吸**：`asymmetricBreathWave(cycles, inhaleFraction=0.42)` 两段半余弦（导数为 0、无折角），
  呼气末 −1 → 吸气峰 +1 → 呼气末 −1；吸气占 42%（1.68s）、呼气占 58%（2.32s），`|wave| ≤ 1` 所以峰值仍是
  0.20% / 0.35% 高、0.6°；**肩部联动** `breathing.shoulderLiftDeg=0.8°`（吸气微抬、呼气回沉，左右镜像）。
- **重心低频漂移**：`sway = 0.7·sin(2π·0.10t) + 0.3·sin(2π·0.037t + 1.7)`（`sway.driftHz/driftWeight/driftPhase`），
  归一化后 `|sway| ≤ 1`，振幅仍是 0.35% 高；两个频率不构成简单整数比，所以 10s 主周期后位置不重复。
- **上身反相补偿**：骨盆（センター）侧倾 `+sway·0.9°`、位移 `+sway·0.35% 高`；上身（上半身）**反相**侧倾
  `−sway·0.4°`、**反相**局部位移 `−sway·0.18×重心位移`，上半身2 再叠 `−sway·0.4°×0.35`；重心移时上身微反相，
  不是整个人一起晃。
- **头部随机微目标**：额外事件状态机（`headTarget`）：`yawDeg 3 / pitchDeg 2.2 / minAmpDeg 1`，
  每次随机「只扫视 45% / 只点头 35% / 边扫边点 20%」，方向随机（点头 75% 向下），
  进 0.55s / 停 1.0s / 回 0.75s；**间隔 = 上一事件结束 + 随机 4~10s**。
  **与歪头错开**：微目标开始时若下一次歪头会落在「本事件 + 1.0s」内，就把歪头顺延；
  歪头进行中也不开始新微目标（兜底再顺延）。实测 300s 同帧重叠 = 0。
- **手臂**：前后轻摆 `arm.swingDeg 1.8° @0.07Hz`（左右相位差 0.55rad，绕 Y，叠在站姿 forward 上）；
  肘随呼吸 `arm.elbowBreathDeg 0.35°`（带左右符号；关掉站姿也随呼吸微动）；上臂 roll 仍保留站姿 down。
- **双连眨**：自然眨眼结束按 `blink.doubleChance=0.15` 概率排第二次（间隔 0.16s，起-起约 0.30s）；
  第二次结束**不再连判**，随后仍是随机 2.5~5.5s；触碰触发的眨眼不参与双连眨判定。
- **可复现**：全部随机（眨眼/双连眨/微目标/歪头/触碰方向）走构造时的 mulberry32(`seed`)；
  `reset()` 重置 RNG、时间、事件和呼吸相位后，事件序列逐帧一致（测试断言两个 60s 序列字符串相等）。

#### 13.4.2 触碰反应（poke）

`poke(zone)` 登记事件（最多 4 个），在 `update()` 里按 0.4s 包络（前 20% 快起、后 80% 慢回，两端导数为 0）
**叠加**在待机角度上（不是覆盖）；没有对应骨 → 返回 false 并计 `pokeSkipped`。

| 分区 | 动作 | 幅度 | 说明 |
|---|---|---|---|
| `head` | 点头 + 侧摆（方向随机） + **一次眨眼** + **轻呼气** | 点头 6.5°、侧摆 4.5°（颈部分担 `poke.neckShare=0.45`）；眨眼在登记后 ~70ms 启动；轻呼气：含胸 0.5°、沉肩 0.5°、重心 −0.08% 高 | 实测单次头部合成角 ≈ 7.9°；单次动作头部四元数每帧变化 ≤ 0.05（不抖） |
| `body` | 上身前后倾 + 侧倾 + **重心轻移** + 骨盆侧倾 | 前倾 3.5°、侧倾 1.2°（随机方向）；重心 0.28% 高；骨盆侧倾 0.5° | 不触发眨眼；0.6s 后回正 |
| `arm` / `arm.L` / `arm.R` | 选中侧上臂**抬起** + 略前摆 + 屈肘 | 抬起 8°、前摆 3°、屈肘 4°（全部用语义骨 `arm.L/R` + `elbow.L/R`） | 只驱动被点那一侧；未指定侧别时随机一侧，连点沿用同一侧 |

**连续互动**：`poke.chainWindowSec=0.4` 内同区再点 → 复用上一次事件的方向/手臂侧别（`stats.pokeCombos++`），
事件权重线性相加，再在 `_pokeEnvelope()` 里按 `poke.maxStack=1.6` 封顶；新事件从 0 经 0.08s 快起叠加，
不会产生跳变/方向翻转（测试：0.1s 内两次点头叠到 1.6、侧摆同号、四元数每帧变化 ≤ 0.06、6 连点后合成角 ≤ 12°）。

#### 13.4.3 心情 / 情绪调制（可选，默认中性不改动 v2 其它动作）

`mood` 参数总线（`params.mood`）→ `PmxAdapter._readIdleParams()` 透传 → `IdlePose`；直接使用可用
`idle.setMood(name)`（`params.mood` 优先）。系数按 `mood.smoothSec=0.7` 线性平滑，未知心情回退 neutral，
`mood.enabled=false` 时完全不参与（happy 与 neutral 动作逐帧相同）。

| 心情 | headGain（头微动 + 微目标幅度） | breathRate（呼吸相位速度） | targetIntervalScale（微目标间隔） |
|---|---|---|---|
| `neutral` | 1 | 1 | 1 |
| `happy` | 1.3 | 1.06 | 0.8 |
| `sad` | 0.85 | 0.8 | 1.2 |
| `angry` | 1.12 | 1.14 | 0.9 |
| `relaxed` | 0.95 | 0.9 | 1.1 |

HK416 实测（20s 平均）：头部平均角 neutral **3.698°** → happy **4.808°**（×1.30）、sad **3.143°**（×0.85）、
angry **4.142°**（×1.12）；呼吸周期 neutral **4.000s** → sad **5.000s**（÷0.8）、happy **3.775s**（÷1.06）。
系数在配置里被钳制（headGain 0.5~1.6 / breathRate 0.5~1.5 / interval 0.5~2），不会突破安全阀。

#### 13.4.4 热路径零分配与性能

- `update()` 内**不创建对象/数组/闭包/模板字符串**：触碰包络写进构造时复用的 `_pokeOut`（v1.1 每次
  `return {..}` 的分配已去掉），morph 条目复用 `_morphEntries`，四元数复用 `_q`；
  测试第 17 段做**源码静态检查**（`update()` / `_pokeEnvelope()` 无 `{`/`[` 字面量、`new`、`=>`、反引号）
  + 运行时对象身份断言（帧前后 `_pokeOut` / `_morphEntries` / `_q` 同一引用）。
- 每帧新增的计算只有：1 次非对称呼吸 `cos`、1 次漂移 `sin`、2 次摆臂 `sin`、少量乘加与 1 次 `Math.sqrt`
  合成角钳制（`_angleScale` 只在多轴骨上调用）。
- 基准（`assets/pmx-idle-rich/bench-idle.mjs`：HK416、`IdlePose.update()` 热路径、7 轮 × 60,000 帧取中位数，
  同机同夹具）：

| 版本 | µs / 帧（中位数） | 备注 |
|---|---|---|
| v1.1.0（改动前，`perf-before.json`） | **14.45** | 7 轮范围 14.17~14.71；425k 帧写骨 4,675,000 次（11 根/帧） |
| v2.0.0（改动后，`perf-after.json`） | **14.58** | 7 轮范围 14.43~15.72；重复 3 次中位数 14.17~14.69；写骨次数相同 |

  > 增量 +0.13 µs/帧（+0.9%），与重复测量的噪声（±3%）同量级 —— 每帧耗时**没有明显上升**。

### 13.5 与 VMD 的关系（默认不叠加）

```
无 VMD 播放器 + idle 开  → idle 驱动（updateAnimation / update 两个入口，一帧只推进一次）
有 VMD 播放器            → idle 整帧让位（骨骼/morph 全交给 VMD，stats.idlePausedFrames++）
stopVmd()                → idle 自动恢复（不需要重新 setIdleEnabled）
```

- 让位时的 `release()` **只交还骨骼、不碰 morph**（`{ morphs: false }`）——VMD 的表情轨道不能被待机清零；
- 让位动作排在 `vmdPlayer.update()` **之前**，否则会把 VMD 刚写好的姿势清成 T 姿态（实现里踩过这个坑）。
- `applyMorph` 与待机的权重规则：待机只写**它自己解析出的两个 morph 索引**（眨眼 / 口型）；
  VMD 播放期间待机整体暂停，`applyMorph` 直接写的 morph 也不会被待机覆盖。
- v2.0 的 `poke` 也遵守让位：VMD 播放期间待机不推进（`_stepIdle` 返回 false），恢复时 `reset()` 清空触碰事件，
  不会在 VMD 动作里突然点头；`mood` 调制同样只在待机驱动时生效。

### 13.6 API 与卡片写法

```js
// 卡片只在 load 时给 idle 配置（没有 motion 也会活起来）
await adapter.load({ source: bytes, idle: true });                       // 默认参数
await adapter.load({ source: bytes, idle: { seed: 42, mouth: { openGain: 0.8 } } });
await adapter.load({ source: bytes, idle: { seed: 42, breathing: { inhaleFraction: 0.42 } } }); // v2.0 非对称呼吸
adapter.setIdleEnabled(false);   // 立刻回到绑定姿势、morph 归零（完全静止）
adapter.setIdleEnabled(true);    // 再打开
adapter.setIdleBlend(0.5);       // 权重预留：0 = 绑定位，0.5 = 振幅减半（做交叉淡化用）
adapter.getIdleInfo();           // 解析出的骨/morph、频率、振幅、configure、统计
adapter.setMouthOpen(0.6);       // 不接参数总线时的口头型输入（总线 mouthOpen 优先）
adapter.applyMorphWeights([[85, 1], [2, 0]], 2);  // 批量写 morph 只重建一次（待机热路径用）
adapter.poke('head');            // 触碰：'head' | 'body' | 'arm'（或 'arm.L' / 'arm.R'）
adapter.poke('arm');             // 未指定侧别 → 随机一侧，连点沿用同一侧
adapter.update(16, { mood: 'happy' });       // 参数总线 mood 透传 → 待机心情调制（'happy'|'sad'|...）
adapter.idle.setMood('sad');     // 直接使用 IdlePose 时可 setMood()（params.mood 优先；setMood(null) 清除）
```

每个模型的实时数字在 `getIdleInfo()`：`stats.frames / boneWrites / blinkEvents / blinkSkipped /
mouthFrames / mouthSkipped / tiltEpisodes / maxAngleDeg / maxShift`；v2.0 新增
`stats.blinkDoubles / pokeBlinks / headTargetEvents / headTargetYawEvents / headTargetPitchEvents /
headTargetBothEvents / pokeArmEvents / pokeCombos / moodChanges`，以及 `getInfo().headTarget`（当前事件/下次时刻/统计）、
`getInfo().mood`（当前系数/系数表/`changes`）、`getPokeInfo()`（zones / 连续点击参数 / 各分区统计 / active 事件含 side）。
**缺 morph 的模型**（没有 `まばたき`）只会让 `blinkSkipped` 增长，骨骼动作照跑、绝不崩。

### 13.7 测试与证据

- `test/pmx-idle.mjs`：**484 条断言**（真夹具；无真夹具 441 条；v1.1 原 181 条 + v2.0 新增 303 条）：
  - 原有 1~9 段保留并更新为 v2.0 公式对拍：语义解析 9/9、波形精确对拍（非对称呼吸 / 双频重心 / 上身反相）、
    300 帧无 NaN / 每帧在动 / 振幅不越界、20 秒歪头 + 60 秒长跑（微目标/错开/安全阀）、
    10 秒眨眼 ≥2 次 + 单次 ~120ms、口型单调 + 优先级 + 缺 morph 计数、VMD 让位/恢复/morph 不被覆盖、
    关闭后完全静止、blend 0/0.5（0.5 = 与 blend=1 同一轨迹的**精确一半**）、`IdlePose` 直用与配置覆盖、三个真模型同参数；
  - 新增 10~17 段：非对称呼吸（吸气 1.68s / 呼气 2.32s、肩联动相关 ±）· 重心漂移（两频率、10s 不重合、100s 反相 100%）
    · 头部微目标（1~3° 范围、间隔 4~10s、三类事件、方向随机、固定 seed 可复现、与歪头 0 重叠）·
    手臂摆/肘呼吸（左右符号、站姿叠加四元数对拍）· 双连眨（1200s 大样本概率 14.8%、不连判、2.5~5.5s、
    doubleChance 0/0.5 配置、强制眨眼/缺 morph）· 触碰（头/身/臂四元数对拍、重心轻移/呼气/眨眼、连点叠加不抖/封顶/安全阀）·
    心情（happy/sad/angry 比例、sad 呼吸周期 5.0s、平滑、未知回退、可关、适配器透传、系数钳制）·
    安全阀（极端配置、调低生效、坏配置无 NaN、热路径零分配源码静态检查 + 对象复用身份）。
- 闸门：`_tools/verify-all.ps1` 注册 `pmx-idle`（`min = 138`；v2.0 实测 484）。
  全量闸门（本次交付）：**21 套件 / 5,875 通过 / 0 失败**（其余 20 套件亦全绿）。
- 证据（`assets/pmx-idle-rich/pmx-idle-rich.html` + `shot-idle-rich.mjs`，确定性回放 `seed=20260101`，
  同一模型 HK416、同一自动相机 900×1200；`assets/pmx-hk416-idle-rich-stats.json` 为三帧/触碰完整数值）：

  | 文件 | 内容 | 关键数字 |
  |---|---|---|
  | `assets/pmx-hk416-idle-rich-1.png` | t=8.467s **双连眨**（第二下闭眼） | 眨眼权重 0.984、呼吸 −0.129% 高、重心 −0.254% 高、头 yaw/pitch/roll 3.97/−0.87/−1.98° |
  | `assets/pmx-hk416-idle-rich-2.png` | t=21.683s 呼吸峰 + 头部随机微目标（扫视+点头）+ 摆臂 | 呼吸 **0.200% 高**、重心 0.260% 高、头 2.63/4.44/−2.17°（目标 yaw −1.37° / pitch +2.10° 保持中）、眨眼 0 |
  | `assets/pmx-hk416-idle-rich-3.png` | t=13.717s 歪头保持 | 呼吸 0.200% 高、重心 0.074% 高、头 1.41/0.93/−3.25°（歪头保持中），眨眼 0 |
  | `assets/pmx-hk416-idle-rich-poke.png` | 额外：`poke('head')` +0.14s（点头 + 侧摆 + 强制眨眼 + 轻呼气） | 眨眼 0.984、头 1.93/3.84/−1.95°、重心 −0.268% 高、肩联动 1.578° |
  | `assets/pmx-hk416-idle-rich-stats.json` | 三帧 + 触碰 + 计划 + 配置摘要 | — |
  | `assets/pmx-idle-rich/motion-stats.json` | 600s 自然待机「动作幅度统计」（实测峰值 / RMS） | 见 §13.3 表 |
  | `assets/pmx-idle-rich/perf-before.json` / `perf-after.json` | 待机热路径基准（v1.1.0 → v2.0.0） | 14.45 → 14.58 µs/帧（+0.9%，噪声内） |
  | `assets/pmx-idle-rich/bench-idle.mjs` / `plan-rich.mjs` / `cross-check.mjs` / `pixdiff.py` | 基准 / 幅度统计 / 三模型冒烟 / 像素差工具 | 可复跑 |
  | `assets/pmx-hk416-idle-1/2/3.png`、`pmx-idle-generic-*`、`pmx-idle-generic-stats.json`（v1.1 旧证据） | 旧版三帧与跨模型三帧（保留作历史对照） | — |

  > 三帧之间（排除顶部 HUD 区域）的像素差：rich-1↔rich-2 **9.36%**、rich-1↔rich-3 **8.50%**、
  > rich-2↔rich-3 **3.81%**（`pixdiff.py` 实测），对应双连眨 / 头部微目标+呼吸+摆臂 / 歪头三种不同状态。
  > TDA Haku 的贴图是 **TGA**（宿主的 `Image` 解不了），v1.1 跨模型帧是纯色降级；v2.0 三模型数值一致
  > （`cross-check.mjs`：9/9 骨、0.20%/0.35% 高、300 帧最大角 4.0°、10s 眨眼 4 次）。

### 13.8 v2.1.0 偶发动作池（2026-12-15）

> 一句话：在 v2.0 的呼吸/重心/头微目标/歪头/摆臂/触碰之上，加一个**低概率偶发小动作池** ——
> 每 30~90s 按权重抽一个 3 秒左右的小动作（左右张望 / 偷看手机 / 伸懒腰），打破「只有呼吸+眨眼」的单调；
> 全部用语义骨 + 高度归一化 + 同一套安全阀，有 VMD 时整层让位。`IDLE_VERSION = '2.1.0'`。

**动作表（默认配置见 `idleDefaults().actions`）**

| 动作名 | 标签 | 时长（in+hold+out） | 驱动（默认值；角度为绝对值/范围分数） | 主要语义骨 |
|---|---|---|---|---|
| `glanceAround` | 左右张望 | 3.6s（0.5+2.5+0.6） | 头 yaw ±9°（`sin(2πx)` 一摆扫右→左，x 为 hold 进度）· 头 pitch −1.2° · 上身 yaw ±2.4°（随头）· 上身 roll ∓0.8° | head / neck / upperBody |
| `phonePeek` | 偷看手机 | 3.2s（0.65+1.8+0.75） | 低头 head pitch −7.5° · 头 yaw ±2.8° / roll ±1.8°（dir 随机） · 上身前倾 +2.2° / roll ±0.6° · 重心轻移 0.10% 高 · 单臂（**右**）抬 9° / 前摆 6° / 屈肘 14° · 肩抬 0.6° | head / neck / upperBody / center / shoulder / arm.R / elbow.R |
| `stretch` | 伸懒腰 | 3.3s（1.0+1.2+1.1） | **双臂**微抬 15° / 前摆 1.2° / 双肘 5° · 抬头 +3.5° · 上身后仰 −2.4° · 重心微升 0.16% 高 · 双肩 1.6° | head / upperBody / center / shoulder.L/R / arm.L/R / elbow.L/R |

- **概率**：默认 `glanceAround 0.40 / phonePeek 0.35 / stretch 0.25`（权重自动归一化；全缺失/全 0 回退默认）。
  固定 `seed` 完全可复现（`_rng` 同源）；`probabilities`、`minIntervalSec/maxIntervalSec`、每动作的
  `inSec/holdSec/outSec/*Deg/*Percent` 都可用 `idle: { actions: { … } }` 覆盖。
- **调度**：构造/reset 时 `_nextActionAt = time + random(30, 90)`；到点按权重抽动作（`_pickAction`）；
  下一次从**本次开始时刻**起算 `random(min, max)`，且至少 `动作时长 + 0.5s` → 相邻两次动作开始间隔恒在
  30~90s（默认动作 ≤3.6s）。动作开始时**取消当前头部微目标/歪头**，并把它们的下一次推到动作结束 + 1s 之后。
  包络三段 smoothstep（进 / 保持 / 出），两端导数为 0；`_actionEnvelope()` 每帧写入复用的 `_actionOut`（零分配）。
- **安全阀**：每个通道先按自身上限钳制（yaw ≤10°、俯仰 ≤8°、上身 yaw ≤4°/roll ≤3°/pitch ≤4°、抬臂 ≤20°、
  前摆 ≤10°、肘 ≤16°、肩 ≤3°、位移 ≤ `maxShiftPercent`），再与呼吸/微动/触碰相加后统一走
  `_clampAngle`（12°）、`_angleScale`（三轴合成角 ≤12°）与 `_clampShift`（1.2% 高）；`blend` 同样缩放动作；
  所以「伸长懒腰默认 15°」实际输出被 12° 安全阀钳到 ≤12°（`stats.maxAngleDeg` 恒 ≤12°）。坏配置（NaN/负间隔/
  `inSec=500` 等）回退默认或钳制，时长 >8s 等比压到 8s，不产生 NaN。
- **与 VMD / 开关 / 触碰**：`PmxAdapter` 挂上 VMD 播放器仍整层 `setEnabled(false)` → `release()` 中止进行中的动作、
  输出清零、不再触发；`stopVmd()` 后 `reset()` 重新排期（30~90s 后首个动作）。`actions.enabled=false` 时完全不触发。
  与 v2.0 的 `poke` 叠加在同一个 `_writeBone` 通道里（触碰 + 动作同时发生时受合成角安全阀兜底）。
- **API**：

```js
adapter.idle.triggerAction('glanceAround');   // 手动触发（冷路径；测试/演示）；已有动作/未知/未启用 → false
const info = adapter.getIdleInfo();
info.actions = {
  enabled, names: ['glanceAround','phonePeek','stretch'], labels: {…},
  probabilities: { glanceAround: 0.4, phonePeek: 0.35, stretch: 0.25 },
  minIntervalSec: 30, maxIntervalSec: 90,
  active, activeName, activeAgeSec, nextAt,
  durationsSec: { glanceAround: 3.6, phonePeek: 3.2, stretch: 3.3 },
  amplitudes: { glanceAround: { yawDeg, pitchDeg, bodyYawDeg, bodyRollDeg },
                phonePeek: { headPitchDeg, … armRaiseDeg, … }, stretch: { armRaiseDeg, … } },
  out: { yawDeg, pitchDeg, …, armRaiseLDeg, … },       // 当前动作包络输出（度 / 高度百分比）
  stats: { events, glanceAround, phonePeek, stretch, activeFrames, lastAction },
};
```
  直接使用 `IdlePose` 时同样有 `triggerAction(name)` 与 `getInfo().actions`；`IDLE_ACTIONS` / `IDLE_ACTION_LABELS`
  从 `src/anim/idle-pose.js` 导出。

**测试与证据（`test/pmx-idle.mjs` §18；484 → 621 条断言，+137）**

- 常量/默认配置/`getInfo().actions` 暴露（动作名、标签、概率、间隔、时长、nextAt）；
- **概率统计（固定 seed，12000s @0.1s）**：动作次数 130~400；三类占比均在 0.40/0.35/0.25 ±0.08；
  每类 ≥15 次；相邻开始间隔全部落在 30~90s（含 0.1s 网格误差，min ≥29.9、max ≤90.1）；
  间隔跨度 >30s（非固定节拍）；动作时长 2.8~4.2s；动态最大角 ≤12°、位移 ≤1.2% 高、抽样无 NaN；
- 固定 seed：开始时刻/动作名序列逐项一致；不同 seed 不同；自定义概率 `stretch=1` 200s 内 ≥40 次全为 stretch；
  30s 前不触发、95s 前至少 1 次；
- 三动作静音隔离对拍：glance 双向 yaw（min <−7.5°、max >7.5°、≤9.05°）+ 上身 yaw 1.5~2.45° + 结束归零；
  phone 低头 <−5°（≥−8.2°）+ 上身前倾 >1° + **只**抬右臂（out 9°、右臂/右肘骨骼角变化、左臂不动）+ 重心轻移；
  stretch 抬头 >2.5° + 上身后仰 <−1.5° + 双臂 out 15°/双肘 5°/双肩 1.6° + 重心微升 >0.1% 高 + 结束归位；
- 坏配置/极端振幅（yaw/bodyYaw 钳 10/4、抬臂/屈肘/低头钳 20/16/8、centerLift ≤1.2%、时长 ≤8s、安全阀 12°/1.2°、无 NaN）；
  `actions.enabled=false` 120s 零触发；`blend=0.5` 偏航峰值 ≈ 一半且仍在动；
- VMD 让位：挂 VMD → actionIndex=-1、out 清零、idle.enabled=false、3s 内 actionEvents/activeFrames/frames 不增；
  `stopVmd()` → idle 恢复、time 归零、nextAt 在 30~90s、可再次手动触发；热路径静态检查 `_actionEnvelope()`
  无对象/数组字面量/闭包/模板字符串 + `_actionOut` 复用同一对象。
- 本轮引擎全量闸门见 `docs/AVATAR_FEEL.md`（`pmx-idle` 621 项；23 套件全绿）。

**2026-12-17 更新（v2.2 overlay + v2.3.0 12 动作 + PMX setEmotion）**

- **v3 烘焙卡站姿统一**：`_bakedIdle` 分支不再跳过 `IdlePose` —— 始终创建并以 overlay 模式运行（`setOverlayMode(true, p.boneIndices)`）：烘焙骨（center/upperBody/head）走 `addBonePose()` 增量叠加，其余骨（shoulder/arm/elbow）绝对写 restPose + 动作；`release()` 在 overlay 下不清 morph。旧 `hk416pmx` 与 v3 `pmx_hk416_v3` 的 PMX 字节相同，t=0 手臂四元数逐项一致（见 `MMD_NATURAL_2026-12-17.md` §2、`test/pmx-v3.mjs` §3b）。
- **动作库扩到 12 个**（`IDLE_VERSION='2.3.0'`）：新增 `nod / bow / thinkTilt / wave / armSway / weightShift / happyBounce / lookHands / collarFix`；默认权重和为 1；全部语义骨 + 高度归一化 + 12°/1.2% 高安全阀，保持段带副振荡/相位差/左右不对称；`_actionOut` 新增 `centerRoll`；`getInfo().actions.stats.counts` 给 12 类计数，旧字段保留。默认时长/权重/通道详见 `MMD_NATURAL_2026-12-17.md` §3。
- **PMX 语义情绪**：新增 `setEmotion(name, weight=1, holdSecOrOptions)` / `clearEmotion()` / `listEmotions()` / `getEmotionInfo()`（规范名对齐 Live2D；`mmd-expression.js` 的 `MMD_EMOTIONS / MMD_EMOTION_PRESETS / normalizeMmdEmotion / buildEmotionPlan`）；多 morph 组合、指数平滑、保持到期衰减、与 idle/VMD 权重可叠加、无 morph 跳过并计数；宿主页 `setEmotion` / `bus.mood` / `pmxPoke` 已路由。详见 `MMD_NATURAL_2026-12-17.md` §4。
- 本轮测试：`pmx-idle` 696、`pmx-v3` 227、`pmx-expression` 401、`mmd-generic` 554 全绿；证据 `<local-workdir>/_evidence/mmd-natural2-20261217/`（01 双卡站姿 + 6 表情 + 3 动作截图与 stats）。原文以下的历史数字为 2026-12-15 口径。

---

*M1 交付：PMX 2.0/2.1 解析（含 BDEF/SDEF/QDEF 存储、morph/骨骼/刚体/关节）+ 真实模型静态渲染 +
贴图缺失降级 + 可复现截图 + 闸门注册。
M2 交付：父→子骨骼 FK（初始 T/A 姿态精确）+ BDEF1/2/4 + QDEF 双四元数 + SDEF 退化蒙皮
（顶点与法线同旋转、每帧零分配、0.91 ms @ 53.5k 顶点）+ vertex/group(递归)/material/bone morph
+ 358 条断言 + 姿势截图证据。M3 交付：VMD 解析（Shift-JIS + 64B 分块贝塞尔）+ 骨名映射
+ 30fps 时间轴播放器（`playVmd/updateAnimation`）+ 282 条断言 + 三帧播放截图（见 `docs/VMD_RUNTIME.md`）。
M6 交付：材质 morph **28 字段完整语义**（乘算/加算、目标 −1、三组 tint）+ 组合 morph 递归里的材质支路
+ **有效 alpha ≤ 0.004 不提交**（`hiddenByAlpha`，不参与深度/排序）+ 表情 API（5 级解析：卡片映射/
语义组/实际名/别名/模糊，21 组语义 + 低置信守卫）+ 元素显隐 API（`hide` 子串匹配 + matched 统计 +
未命中告警一次）+ 341 条断言 + 三张同相机证据图（见 §12）。
M7 交付：`src/anim/idle-pose.js` 程序化待机（语义骨 9/9 + 高度百分比振幅 + 呼吸 0.25Hz / 摆动 0.1Hz /
头微动 0.15Hz / 随机眨眼 2.5~5.5s·120ms / 口型 / 偶尔歪头 / 视线跟随）+ 与 VMD 互斥（有动作时让位、
stopVmd 自动恢复）+ blend 权重 + `setIdleEnabled/getIdleInfo/setMouthOpen/applyMorphWeights` +
自然站姿（restPose）+ 通用骨骼触碰 poke + 181 条断言 + 三帧同相机证据 + 三模型同参数通用性证据（见 §13）。
M7-v2.0 交付（用户反馈「有自动眨眼，仅此而已」后）：`idle-pose.js` **v2.0.0** —— 非对称呼吸（吸气 1.68s/呼气 2.32s）
+ 肩联动 0.8° · 重心双频漂移（0.10 + 0.037Hz）+ 上身上身反相侧倾/位移 · 头部随机微目标（1~3°、4~10s、与歪头错开）
· 手臂轻摆 1.8°@0.07Hz + 肘随呼吸 0.35° · 双连眨 15% · 触碰扩展 head/body/arm（点头+侧摆+眨眼+轻呼气 /
前倾+重心轻移 / 抬臂 8°+屈肘 4°）+ 0.4s 连点叠加封顶 1.6 · 可选 mood 调制（happy 头 ×1.3、sad 呼吸 ×0.8，
`PmxAdapter._readIdleParams()` 透传）· 合成转角安全阀 12° · 热路径零分配 · **484 条断言**（+303）·
证据 `assets/pmx-hk416-idle-rich-1/2/3.png` + `-poke.png` + `motion-stats.json` + 性能 14.45→14.58 µs/帧（见 §13）。*

---

## 14. M5：SDEF / 描边 / 付与 / CCD IK（实现细节）

> 一句话：M5 把 PMX 里「高级骨骼」的四件事补齐 —— **SDEF 球面修正、描边壳、付与、CCD IK**。
> 全部改动集中在 `src/adapters/pmx.js` + `src/render/webgl.js`（描边所需的最小 3D 支持），
> 默认行为与 M1~M4 逐字节一致（`edge` 默认关、IK/付与在绑定姿势下是恒等）。

### 14.1 SDEF 球面修正

PMX 的 SDEF 顶点在 BDEF2 的「两骨 + 权重」之外还带 `C / R0 / R1` 三个 `float3`
（规范只说「実際の計算ではさらに補正値の算出が必要」，公式如下，与 OpenMMD / mmd_tools 同口径）：

```
R~  = w0·R0 + w1·R1                       （R0/R1 是 vec3，不是标量半径）
C0  = C + (R0 − R~)/2
C1  = C + (R1 − R~)/2
p'  = w0·(R_b0·C0 + ST_b0) + w1·(R_b1·C1 + ST_b1) + Rblend·(p − C)
Rblend = normalize(w0·q0 + w1·q1)        （四元数 nlerp → 3×3；法线也用它）
```

实现口径（`_skinVertices` 的 `type === 3` 分支）：

| 情况 | 行为 | 统计 |
|---|---|---|
| C/R0/R1 完整、`w0+w1≈1`、骨骼引用有效 | 走球面修正 | `sdefCorrected++` |
| R0 == R1（或 C/R 全零） | **严格退化为 BDEF2**（数学恒等，不是特判） | `sdefCorrected++`（仍是正确公式） |
| `doc.sdef` 缺失 / NaN / `w0+w1≠1` / 骨骼索引无效 / 权重为 0 | 退回 BDEF2（或 BDEF1） | `sdefDegraded++` |
| 没有骨骼（坏文件） | 全部不蒙皮 | 三者都清 0 |

**`sdefApprox` 的语义保留为「SDEF 顶点总数」**（历史字段名，既有断言 `pmx-skin.mjs:947` 不动），
新增 `sdefCorrected` / `sdefDegraded`；恒等式 `sdefApprox == sdefCorrected + sdefDegraded`。

**为什么 R0==R1 时必然等于 BDEF2**（这是既有测试 4.6 的硬依赖）：
`R~ = R0 = R1` ⇒ `C0 = C1 = C`；nlerp 同一个四元数还是它自己 ⇒ `Rblend = R`；
于是 `p' = w0(R_b0·C + ST_b0) + w1(R_b1·C + ST_b1) + R(p−C)`，而 `(w0·R_b0 + w1·R_b1) = R`
（两骨同旋转）⇒ 恰好是 BDEF2。

### 14.2 描边（edge / inverted hull）

**材质侧**：`flags & 0x10` = 描边开，`edgeColor`（RGBA）+ `edgeSize`（标量），顶点另有
`edgeScale`（PMX 的「エッジ倍率」，HK416 全 1.0）。

**几何侧**：每个带描边的材质在 `submitMesh` 里**多提交一块壳**（同一组 indices/uvs，
只有位置流不同 —— 渲染器的静态拓扑缓存不失效）：

```
像素宽度 px = edgeSize × 顶点 edgeScale × edgePixelsPerUnit × (height / 1080)   // 默认 8，夹到 edgeMaxPixels=8
方向      = 屏幕空间法线（相机投影的解析雅可比 J·n 归一化）
NDC 位置  = 本体 NDC + (2·Δpx/width, −2·Δpy/height)
NDC z     = 本体 z − edgeZOffset（默认 1e-4，配 depthFunc(LEQUAL)）
```

**渲染侧**（`src/render/webgl.js` 的最小支持，**不碰 2D 遮罩/混合**）：
`submitMesh({cull, depthFunc})` → run 级 GL 状态（`_applyCullState` / LEQUAL 分支）：
壳只画**背面**（`cull:'back'`，等价于 MMD 的 inverted hull）、`depthFunc(LEQUAL)` 让共面处也能通过、
逐顶点 z 朝相机偏移防 z-fighting。本体随后照常绘制并盖住壳的内部，只剩轮廓外那圈。

**默认关闭**（`new PmxAdapter({ edge: true })` 才开），原因：
1. 多提交一倍网格；
2. **只在有真深度缓冲的 sink 上生效**（2D / CPU 画家排序路径没有面剔除/LEQUAL，宁可不画）；
3. 默认路径必须与 M1~M4 的画面与统计逐字节一致。

**顶点预算**：壳与本体**不共享**顶点 slot。渲染器的顶点流是全帧共享的一段连续 slot
（16 位索引上限 65,535）。HK416 本体 53,607，开描边后壳另需 40,154 → 93,761，
所以 `webgl.js` 增加了 **opt-in 的 32 位索引**（`createRenderer({ maxVertices: 262144 })`，
WebGL2 原生 / WebGL1 需 `OES_element_index_uint`，缺能力时自动夹回 65,535）。
PMX 侧再兜一层：只把「本体用剩」的预算给壳，不够就跳过并计 `edgeSkipped`（**本体永远优先**）。

**统计**：`stats.edgeMaterials`（load 时带描边的材质数）、`edgeMeshes` / `edgeTriangles`（本帧壳数）、
`edgeSkipped`；渲染器侧 `cullMeshes / lequalMeshes / cullStateChanges / depthFuncChanges / cullUnavailable`。

**证据**：`assets/pmx-hk416-edge.png`（开/关 + 三处放大；同一相机、同一帧、同一几何）。
HK416 实测：29 个 edge 材质（15 种 edgeColor、edgeSize 0.18~0.57、均值 0.373），
开描边后壳 29 网格 / 43,964 三角形，drawCalls 27 → 74，`cullMeshes/lequalMeshes` 每帧 58。

### 14.3 付与（inherit）

规范（PMX 2.1「ローカル変形順序」）与实现：

```
q_local = slerp(I, q_付与親の回転量, 付与率) ⊗ q_ユーザー ⊗ q_回転モーフ ⊗ q_IKリンク回転量
t_local = t_付与親の移動量 · 付与率 + t_ユーザー + t_移動モーフ
```

**「付与親の回転量/移動量」不是世界状态**（规范明确：親の親子変形による変形状態は付与対象外）：

| 付与親的类型 | 回転量 | 移動量 |
|---|---|---|
| 局部付与（`0x0040`） | 付与親的**局部变形量矩阵**的旋转成分（含它自己的付与/IK） | 付与親的局部移动量（不含 offset） |
| 付与親也是付与ボーン（多重付与） | 它保存的**付与回転量** | 它保存的**付与移動量** |
| 普通骨骼 | 它的 ユーザー回転 ⊗ 回転モーフ | 它的 ユーザー移動 + 移動モーフ |
| 付与親是 IK 链接 | 再 ⊗ 它的 **IK リンク回転量** | — |

付与率补正 = `slerp(I, q, w)`（`quatSlerpFromIdentity`）：`w=1` 全量、`w=0.5` 半量、
**`w=-1` 反向抵消**（MMD 的 腰キャンセル 就是 -1）。`t` 超出 [0,1] 按同一公式外推，不 clamp。

**真样本覆盖**：`_fixtures/mmd/模型\人物` 下全部 PMX 里付与只有**移動付与**
（HK416 24 根：腰キャンセル w=-1、腕捩1/2/3 w=0.25/0.5/0.75、足D/ひざD/足首D w=1），
**回転付与 0 根、ローカル付与 0 根** —— 后两者**仅合成用例验证**（`test/mmd-m5.mjs` §3），
文档在此标注，不要把它当成「真机已验」。

### 14.4 CCD IK

```
对每条 IK 链（PMX: IK 骨 → target 骨 + links + loopCount + limitRadian）：
  1. 清空所有链接的 IK 旋转量（单位四元数）        ← 必须在 FK **之前**（否则会拽住链骨）
  2. FK 一趟（含付与）得到干净姿势
  3. 对每条链：最多 loopCount 次（**夹到 40**）迭代：
       对每个链接（PMX 顺序 = 从目标侧到根侧）：
         当前目标方向 = target − link，目标方向 = goal − link
         angle = acos(dot)，夹到 limitRadian（每步上限）
         axis  = cross(当前方向, 目标方向)，换算到该骨「不含 IK 的局部帧」再左乘 IK 旋转量
         链接带角度限制 → 把**累计局部旋转**转成欧拉 XYZ、夹进 min/max、再转回四元数
         只重算这条链路径上的世界变换（≤9 根骨）
       若 target 与 goal 距离 < 1e-3 → 收敛
  4. 再 FK 一趟，让 IK 结果传播到子树/蒙皮
```

**目标点用「相对绑定姿势」**：`goal = 目标骨绑定位置 + (IK 骨当前世界 − IK 骨绑定位置)`。
PMX 里 IK 骨与目标骨的绑定位置并不总重合（实测 Noelle 足IK 差 0.042、つま先IK 差 0.4483），
用绝对坐标会让**复位时**被拽动几毫米到几厘米，破坏「复位 = 模型自带姿势」的契约；
用相对位移后，复位时 Δ=0 ⇒ 目标点就是目标骨本身 ⇒ 距离 0 ⇒ 一次都不旋转。

**上限与计数**：每链 ≤ **8** 个链接（超出丢弃并 `stats.ikLinksClamped`）、迭代 ≤ **40**
（PMX 的 loopCount 常是 80/140/255；腿链通常 3~6 次收敛）、超限**保留最后一次解**（不回滚、不抖动）。
`stats.ikSolved / ikUnsolved / ikIterations / ikAngleClamped` 每帧覆盖。

**物理与 IK 的关系**：物理接管的骨骼（`_physicsPose.flags[i]=1`）直接用物理世界位姿，不参与付与/IK；
IK 与刚体的碰撞交互（脚踩地反推）仍未做。

### 14.5 测试设计（`test/mmd-m5.mjs`，174 条断言）

| 段 | 覆盖 |
|---|---|
| 1 SDEF | 合成夹具 12 顶点：非退化按**独立参考实现**（4×4 列主序，公式重写一遍）对拍、R0==R1 严格等于 BDEF2、NaN/坏索引/权重和≠1 退化计数；真夹具 TDA Haku（2901 SDEF）逐顶点量化「退化 vs 正确」：max 0.2311 / mean 0.0744 / 全部 > 1e-3（MMD 单位；1 unit ≈ 8 cm） |
| 2 描边 | 材质字段；壳的像素宽度与解析公式逐顶点对拍（误差 < 1e-3 px）；壳命令 `cull/depthFunc/纯色贴图/id 偏移/透明度`；先壳后本体；开/关不改变本体统计；无深度 sink 不画；预算不够跳过；2D 路径无壳 |
| 3 付与 | 移動付与 w=1/0.5/-1；回転付与 w=1/0.5/-1（**合成**）；ローカル付与；多重付与；bone morph 位移参与付与；真夹具 HK416 24 根（含 腰キャンセル w=-1 抵消父平移） |
| 4 CCD IK | 收敛（残差 < 1e-3）、角度限制导致不可达（`ikUnsolved`）、每链 ≤8 骨、迭代夹到 40、结果稳定（连续 10 帧抖动 = 0）、真夹具 4 条链拖动 IK 骨后足首/脚趾跟随 |
| 5 端到端 | 三特性同时开启时绑定姿势/复位严格不变、缓冲零分配、stats 字段齐全 |

闸门：`_tools/verify-all.ps1` 注册 `mmd-m5` 套件（`min = 130`；夹具缺失时 136 条，夹具在时 174 条）。
全量闸门（2026-12-14 M5 收尾）：**5,552 通过 / 0 失败（21 个套件）**。
