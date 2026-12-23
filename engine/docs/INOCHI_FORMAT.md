# Inochi2D 格式调研与解析方案

> 目标：为自研 2D 角色渲染引擎（本仓库）确定 Inochi2D 的**可实现子集**，并给 `src/adapters/inochi.js` 提供逐字段依据。
>
> 结论时间：2026-12。资料以 **Inochi2D 仓库源码 `v0.8.6`/`v0.8.7` 标签**（= Inochi Creator 当前稳定版所依赖的运行时）为基准，`main`（0.9 开发线）作为前瞻。
>
> 证据分级标记：
> - **【确认·代码】** 直接读官方源码/序列化器确认。
> - **【确认·文档】** 官方文档 `docs.inochi2d.com` 确认。
> - **【确认·社区】** 由成熟的第三方解析器（`inochi2d-parser` Rust）+ 官方源码交叉印证。
> - **【推测·需实测】** 无法凭静态资料确认，必须用真实 `.inp/.inx` 文件验证。
>
> 全文所有字段名都给出来源，**不要凭印象补字段**。

---

## 0. 一句话结论

`.inx` 与 `.inp` 在 Inochi Creator 0.8.x 里**是同一个 INP1 二进制容器**（仅扩展名/导出优化不同），容器 = `TRNSRTS\0` 魔数 + 大端 JSON 长度 + JSON 绑定数据 + `TEX_SECT` 内嵌纹理（PNG/TGA/BC7）+ 可选 `EXT_SECT` 扩展数据。角色数据全在 JSON 里：节点树 `nodes` + 参数表 `param` + 绑定 `bindings`；网格是 `mesh.verts/uvs/indices/origin` 扁平数组。参数通过 `param_name`（`transform.t.x`…/`deform`）+ 关键点网格值驱动节点变换与顶点偏移——**口型就是"参数 → mesh 顶点偏移"这条路**，不需要 morph target。

**重要版式认知纠正**：任务简报假设 `.inx` 是"纯 JSON"。实测 Creator 0.8.x 的 `.inx` 是二进制（保存走 `inWriteINPPuppet`，与 `.inp` 同一写入器）。纯 JSON 只在**容器内部的 payload 层**成立（引擎另有 `inLoadPuppetFromMemory` 可直接吃 JSON）。因此适配器**以魔数为准、不按扩展名分支**，同时保留 JSON 入口。

---

## 1. 版本与文件类型

### 1.1 版本现状

| 版本线 | 状态 | 依据 |
|---|---|---|
| 0.8.7 / Creator 0.8.6 | **当前稳定线**（Creator 最新 release 2024-09） | GitHub releases：`inochi2d v0.8.7`、`inochi-creator v0.8.6`【确认·代码】 |
| 0.9 (`main`) | 开发线，引入 INP2 容器 | `tech-docs/inp2.md` 明说 "With Inochi2D 0.9 a new file format…"【确认·文档】 |

**我方 MVP 必须先做 0.8.x**——因为用户用免费版 Creator 导出的就是它；0.9 正式发布后再加 INP2 读取器（容器层替换，JSON 层复用）。

### 1.2 三种后缀

| 后缀 | 用途 | 实际内容 | 依据 |
|---|---|---|---|
| `.inx` | Inochi Creator **工程文件**（可编辑，含未打包纹理、相机、未使用节点） | **INP1 二进制容器** | `creator/io/save.d: incSaveProject()` → `inWriteINPPuppet()`；`inochi2d/.../format/inp/package.d: inLoadPuppet()` 对 `.inx` 也先 `inVerifyMagicBytes`【确认·代码】 |
| `.inp` | **分发用**成品 | 同一个 INP1 容器，但导出时做了优化 | `creator/io/inpexport.d: incINPExport()`【确认·代码】 |
| `.inr` | 社区缓存格式（原始 RGBA8，加载更快），**非官方** | 第三方（bevy_inochi2d）定义 | crates.io `bevy_inochi2d` 文档【确认·社区】 |

### 1.3 `.inp` 导出对模型做了什么（影响解析器预期）

读 `creator/io/inpexport.d`【确认·代码】：

1. **重打图集**：默认 2048×2048、padding 16、可非等比缩放；`Part` 的 UV 被重新映射进图集 0..1 空间（`incINPExportFinalizePacking`）。
2. **裁剪禁用节点**：`enabled=false` 的子树被删除（`incINPExportOptimizePrune`）。
3. **拍平 MeshGroup 变形**：`applyDeformToChildren()` 把网格组变形烘进子节点。
4. **删除相机节点**。
5. 可选**水印**（`decorateWatermark`，默认 `Clip toLower` 混合）。
6. 最后仍用 `inWriteINPPuppet` 写出 → 纹理编码固定 **TGA**（见 §2.4）。

→ 对解析器的含义：`.inp` 通常"更干净"（节点少、单图集），`.inx` 可能出现**多个纹理、跨纹理 UV**、相机节点、以及未打包的原始坐标。**先拿 `.inp` 做 MVP**，`.inx` 走同一路径但多纹理支持要跟上。

---

## 2. INP1 容器（0.8.x）逐字节规范

来源：官方文档 [INP Specification](https://docs.inochi2d.com/en/latest/spec/inp/)，并用 `inochi2d/core/format/inp/{package,binfmt}.d` 与 Rust 解析器 `owned.rs` 交叉验证【确认·文档+代码+社区】。

**所有整数为大端（Big Endian）**。文档特别提醒：endianness 搞错是最常见解析事故。

### 2.1 布局

| 偏移 | 长度(字节) | 内容 | 说明 |
|---|---|---|---|
| 0 | 8 | `TRNSRTS\0` | 魔数，ASCII，末字节 0x00（"Trans Rights!"） |
| 8 | 4 | JSON Payload Length | **大端 u32** |
| 12 | N | JSON Data | UTF-8，Inochi2D 模型/绑定数据 |
| 12+N | 8 | `TEX_SECT` | 纹理段头（固定 ASCII，无 `\0`） |
| 20+N | 4 | Texture Count | 大端 u32 |
| 24+N | … | Texture Blob × count | 见 §2.2 |
| … | 8 | `EXT_SECT` | **可选**；文件到 EOF 即没有 |
| … | 4 | Payload Count | 大端 u32 |
| … | … | EXT Section Blob × count | 见 §2.3 |

### 2.2 单个纹理块

| 长度 | 内容 | 说明 |
|---|---|---|
| 4 | Texture Payload Length | 大端 u32 |
| 1 | Texture Encoding | 0=PNG，1=TGA，2=BC7 |
| N | Texture Data | 编码字节流 |

【确认·文档】编码表来自 INP 规范；【确认·代码】`binfmt.d` 只定义 `IN_TEX_PNG=0/IN_TEX_TGA=1/IN_TEX_BC7=2`，且 0.8 写入器**永远写 TGA**（`inWriteINPPuppetMemory` 里 `app ~= cast(ubyte)IN_TEX_TGA`）。
→ 阅读器必须支持 PNG(0)+TGA(1)；BC7(2) 官方自己都没实现（0.9 `Puppet.loadTextures()` 对 BC7 `assert(0)`），MVP 直接报"不支持"。

### 2.3 扩展段（可选）

每个条目：`u32 NameLength` + `Name` + `u32 PayloadLength` + `Payload`。
写入器在 `extData.length == 0` 时**整段省略**——所以解析到 EOF 是正常情况，不是截断。【确认·代码】

### 2.4 关键实现细节

- JSON 段**不压缩、不加密**，就是明文 UTF-8。【确认·代码】
- 纹理按 `TEX_SECT` 中**出现顺序**获得 id 0..count-1；`Part.textures` 里存的就是这些 id（`NO_TEXTURE = 0xFFFFFFFF` 表示空槽）。【确认·代码】
- 0.8 的 `.inx/.inp` 纹理是**内嵌**的，没有外链路径字段；"外链纹理"只可能出现在纯 JSON payload 场景（工具链/手写模型）。【确认·代码（无该字段）+ 推测（旧版本可能有）】

### 2.5 INP2（0.9 开发线，MVP 不支持）

`TRNSRTS2` 魔数（`0x54524E5352545332`），**小端**、32-bit 对齐、tag 化数据节点：`0x00 nil / 0x01 bool / 0x02 i32 / 0x03 u32 / 0x04 f32 / 0x05 string / 0x06 blob(带 CRC32) / 0x10..0x13 数组与对象哨兵 / 0xF0 对象键`。来源 [inp2.md](https://github.com/inochi2d/inochi2d/blob/main/tech-docs/inp2.md)【确认·文档】。
→ 适配器检测到 `TRNSRTS2` 必须**明确抛错**（"INP2 待 M3"），不能当 JSON 乱解析。

---

## 3. JSON payload 结构（0.8.x）

### 3.1 根对象

| 键 | 类型 | 说明 | 证据 |
|---|---|---|---|
| `meta` | object | 作者/版本/版权/缩略图 | 【确认·代码】`puppet.d` 的 `onDeserialize` 显式读 legacy `meta`；【确认·社区】Rust 解析器字段表 |
| `physics` | object | `{ pixelsPerMeter, gravity }`，全局物理 | 【确认·代码/社区】 |
| `nodes` | object | **根节点**（递归树） | 【确认·代码】 |
| `param` | array | 参数表 | 【确认·代码】 |
| `animations` | object | 命名动画（`main` 里读的是 `animation`，是已知不一致） | 【确认·代码】+【推测·需实测】 |
| `groups` | array | 编辑器分组（视觉组织） | 【确认·社区】 |
| `vendor` / 扩展 | object | 厂商扩展 | 【确认·代码】EXT 段对应 |

`meta` 常用字段：`name`、`version`、`rigger`、`artist`、`rights`、`copyright`、`licenseURL`、`contact`、`reference`、`thumbnailId`、`preservePixels`。【确认·社区】
`physics`：`pixelsPerMeter` 默认 1000、`gravity` 默认 9.8。【确认·代码】

> **0.9 前瞻**：`main` 分支把 `meta/physics` 合并成 `properties`（`name/author/thumbnail/physicsPixelsPerMeter/physicsGravity/graphicsUsePointFiltering`）。注意源码里**序列化写 `physicsPixelsPerMeter`、反序列化却读 `pixelsPerMeter`**，两边不对称【确认·代码】→ 解析器应两个键都认（这是【推测·需实测】级别的坑）。

### 3.2 节点通用字段（0.8.6 序列化器）

`Node.serializeSelfImpl` 写死的键【确认·代码】：

```json
{
  "uuid": 123456789,          // 数字 GUID（0.8）
  "name": "Head",
  "type": "Part",             // 节点类型，见 §4
  "enabled": true,
  "zsort": -0.05,             // float，局部队列
  "transform": { "trans": [x,y,z], "rot": [x,y,z], "scale": [sx,sy] },
  "lockToRoot": false,
  "children": [ ... ]
}
```

- `transform` 的 `trans/rot/scale` 键名由 `inochi2d.math.serialization` 的向量序列化产生（数组），字段名取自【确认·社区】Rust 解析器（解析真实文件）。
- **`uuid` 是数字**（0.8）；0.9 换成 `guid` 字符串，并保留 `uuid` 回退（`object.tryGetGUID(state, "uuid", "guid")`）【确认·代码】。
- 0.9 `main` 分支 `Node.onSerialize` 里出现 `object["transform"] = zsort_;` 这样的**疑似笔误**（把 zsort 写进 transform）【确认·代码（快照如此）】——不能照抄；以 0.8.6 显式 serde 为准。
- 旋转单位是**弧度**（`transform.r.*`），不是角度。【确认·社区】+【推测·需实测】（部分工具用度数的地方要实测）。

### 3.3 参数与绑定

`Parameter.onSerialize` 写死【确认·代码】：

| 键 | 类型 | 说明 |
|---|---|---|
| `uuid` | number | 参数 id，绑定时被引用 |
| `name` | string | 显示名（也是我们做映射的唯一抓手） |
| `is_vec2` | bool | 1D 还是 2D 参数 |
| `min` / `max` / `defaults` | 数值数组 | 范围与初值（1D 也常写成 `[v]`/`[x,y]`） |
| `axis_points` | `[[...],[...]]` | 各轴关键点列表（滑杆的"刻度"、也是绑定值矩阵的索引维度） |
| `merge_mode` | string | `Additive`/`Multiplicative`/`Weighted`/`Forced`（0.8 枚举 `ParamMergeMode`）【确认·代码】 |
| `bindings` | array | 见下 |

单个 binding【确认·代码】：

```json
{
  "node": 987654321,          // 目标节点 uuid
  "param_name": "transform.t.x", // 目标属性，见下表
  "values": [ [ ... ] ],      // 关键点网格上的值；deform 时是每顶点 [dx,dy]
  "isSet": [ [ true ] ],      // 哪些网格点被作者显式设过
  "interpolate_mode": "Linear" // Linear/Stepped/Nearest/Cubic
}
```

`param_name` 的合法取值直接来自 `Node.hasParam()`【确认·代码】：

```
zSort
transform.t.x / transform.t.y / transform.t.z
transform.r.x / transform.r.y / transform.r.z
transform.s.x / transform.s.y
```

外加 `deform`（变形绑定，`DeformationParameterBinding` 强制 `param_name == "deform"` 并 `push` 到 Drawable 的 `deformStack`）【确认·代码】。
`opacity` 在 0.9 的属性系统里存在（`PROP_OPACITY`），但 0.8 `Node.hasParam` 不含 opacity → **透明度绑定只能靠实测确认**。【推测·需实测】

**应用语义（照抄官方，不要自创）**【确认·代码】：

| param_name | 合并方式 |
|---|---|
| `transform.t.*` / `transform.r.*` | **累加**（`+= value`） |
| `transform.s.*` | **累乘**（`*= value`） |
| `zSort` | **累加**（`+= value` 到 `offsetSort`） |
| `deform` | 顶点偏移**压栈累加**（世界空间偏移） |

**值网格的维度**：`values[x][y]`，x = 0 轴关键点索引，y = 1 轴关键点索引；1D 参数退化成 `values[i][0]`。`isSet[x][y]` 是"该点是否被显式记录"，运行时要对未记录的点做插值。【确认·代码】+【确认·社区】（Rust 解析器 `FlatDeformValues` 注释 `values[x][y][vertex] = [dx,dy]`）。

### 3.4 参数怎么能驱动"口型"

链路：`参数` → `binding(node=嘴部网格组, param_name="deform")` → `MeshGroup/Part` 的**顶点偏移**。

- 口型 = 一个 0..1 的 1D 参数（如 `MouthOpen`），关键点通常 `[0, 0.5, 1]` 三档；
- 对应 binding 的 `values[i][0]` 是**每个顶点在那一档的 [dx,dy]**；
- 运行时按当前值找到相邻关键点、线性插值出顶点偏移、叠加到 mesh 上 → 嘴形连续变化。
- 因此**只要模型作者把嘴做了网格，我们就能驱动**；不需要"切换嘴部图层"那套（StaticAdapter 的做法）。

Creator 里新建参数的模板包含 1D(0..1)、1D(-1..1)、2D、以及**口型专用若干种**（日文第三方教程提到"口の形用の5種類"）【确认·社区(二手)】。**参数名完全由作者自定义**，没有任何强制命名 → 我们的映射必须"按名字猜 + 可配置覆盖 + 找不到就回退"，见 §7。

### 3.5 网格数据

`Part.mesh` / `MeshGroup.mesh` 的 JSON 形状【确认·代码（`Mesh.createFromLegacy`）+ 社区】：

```json
"mesh": {
  "verts":  [x0,y0, x1,y1, ...],   // 扁平 float，单位：像素
  "uvs":    [u0,v0, u1,v1, ...],   // 扁平 float，归一化 0..1，相对纹理
  "indices":[0,1,2, 2,3,0, ...],   // u32 三角形索引
  "origin": [x, y]                 // 轴心（旋转/缩放中心）
}
```

**易错点（官方 loader 行为）**：`createFromLegacy` 读完 `verts` 后立刻 `mesh.offset(-origin)` —— 即**真实局部坐标 = verts - origin**。渲染器若直接用 `verts` 会整体偏移一个轴心。【确认·代码】

- 纹理引用：`Part.textures` 是**槽位数组**，`[0]=Albedo, [1]=Emissive, [2]=Bumpmap`；值 = 纹理 id 或 `0xFFFFFFFF`（`NO_TEXTURE`）。【确认·代码】
- `.inp` 里通常只有槽位 0，且 UV 已被重映射进图集。【确认·代码（inpexport.d）】
- 大端/小端与网格无关（网格在 JSON 里，是文本数字）。【确认·代码】

---

## 4. 节点类型清单（别照简报的名单抄）

### 4.1 0.8.x（要实现的）

| `type` | 类 | 作用 | 类型专属字段 | 证据 |
|---|---|---|---|---|
| `Node` | Node | 通用容器/根节点 | — | 【确认·代码】 |
| `Part` | Part (Drawable) | **可绘制网格+纹理** | `mesh`, `textures[]`, `blend_mode`, `tint[3]`, `screenTint[3]`, `emissionStrength`, `opacity`, `masks[]`, `mask_threshold`, `psdLayerPath` | 【确认·社区】+ 0.9 源码同名字段【确认·代码】 |
| `Composite` | Composite | 分组+组级混合/透明度 | `blend_mode`, `tint`, `screenTint`, `opacity`, `masks`, `mask_threshold`, `propagate_meshgroup` | 【确认·社区】 |
| `MeshGroup` | MeshGroup | **网格变形器**：用网格形变影响所有子节点 | `mesh`, `dynamic_deformation`, `translate_children` | 【确认·社区】；0.9 改名为 `MeshDeformer` 并兼容旧名【确认·代码】 |
| `SimplePhysics` | SimplePhysics | 简易摆/弹簧物理，输出到参数 | §6 全字段 | 【确认·代码】 |
| `Camera` | Camera | 视口（导出 `.inp` 时会被删） | `viewport:[w,h]` | 【确认·社区】+【推测·需实测】 |
| `Mask` | （0.8.7 已移除节点，见下） | 旧遮罩 | `mesh` | 【确认·社区】+ release notes |

**关于 `Mask`**：0.8 的遮罩主要是 `Part/Composite.masks = [{source: <节点uuid>, mode: "mask"|"dodgeMask"}]`（被遮罩节点引用遮罩源节点）；0.9 改成独立 `Mask` 节点包住子节点（`main` 的 `Visual.onDeserialize` 会把 0.8 的 `masks` 包装成 `Mask` 节点）【确认·代码】。0.8.7 release notes 也写了 "Removed deprecated Mask node"。→ **两代模型都要兼容两套遮罩表达**，MVP 先只认不画。

### 4.2 0.9 / `main`（前瞻，先只做兼容读取）

`Node` / `Visual`(抽象) / `Part` / `Composite` / `Mask` / `Solo` / `AnimatedPart` / `Camera` / `MeshDeformer`(旧名 `MeshGroup`) / `LatticeDeformer` / `Deformer`(抽象) / `Bone`。类型 id 来自 `@TypeId("…")` 注解【确认·代码】。

### 4.3 简报里几个名字的纠正

- **`Puppet`**：**不是节点类型，是根对象**。`Puppet` 持有 `root`（一个普通 `Node`）、参数表、纹理缓存；`nodes` 字段序列化的就是这棵根节点树（`puppet.d` 的 `onSerialize`：`object["nodes"] = root.serialize()`）【确认·代码】。所以解析入口是"`puppet.root`"，不存在 `type:"Puppet"` 的节点（Creator 的 `ExPuppet` 只是 `Puppet` 的子类，仍是根对象）。
- **`Mesh`**：也**不是节点**，是被 `Part`/`MeshGroup` 引用的**资源**（§3.5）。节点和网格是 1:1 还是共享，取决于作者怎么用。
- **`PathDeformer`**：**存在过，但不在 0.8/0.9 的节点注册表里**。0.5 时代的文档/`inochi2d.core.nodes.pathdeform.PathDeform`（dpldocs 2022-05）确有 "A node that deforms multiple nodes against a path"，0.5.0 的 README 也写了 PathDeforms；而 0.8.6 的 `core/nodes/` 目录只有 `drawable/composite/deformer/drivers`，0.9 的 `nodes/` 只有 `bone/deformer/visual/legacy`。Creator 里现在的"path 工具"是**编辑工具**（移动/旋转节点原点），不是节点类型（Creator issue #324 可佐证）。→ 解析器遇到 `PathDeform*` **按未知类型当普通分组处理并记警告**。【确认·代码/社区】
- **`ParameterDeformer`**：**没有找到这个节点类型**（0.8/0.9 源码均无）。参数驱动变形就是 §3.3 的 `param_name="deform"` 绑定。推测是与其它引擎（Live2D 的 Warp/Parameter）概念串了。【确认·代码（不存在）+ 推测】

---

## 5. 渲染要点

### 5.1 z 排序

- 每个节点有 `zsort`（float，0.8；0.9 改 int）。
- 世界 z = 所有祖先 `zsort` 之和 + 自身 + 参数偏移（`zSort = zSortBase + relZSort + offsetSort`）。【确认·代码】
- `Puppet.draw()` 里 `sortNodes(visuals_)` 按 `zSortRender` **升序**绘制（后面的盖前面）。【确认·代码】
- → 扁平化绘制列表时，必须**累加祖先 z**，不能只看自身。

### 5.2 混合模式

官方 [Blending 规范](https://docs.inochi2d.com/en/latest/spec/payload/blending.html) 给出 Porter-Duff 式方程【确认·文档】：

| 模式 | 方程 | Src | Dst |
|---|---|---|---|
| Normal | Add | 1 | 1−SrcAlpha |
| Multiply | Add | DstColor | 1−SrcAlpha |
| Screen | Add | 1 | 1−SrcColor |
| Lighten | Max | DstColor | 1 |
| Color Dodge | Add | DstColor | 1 |
| Linear Dodge | Add | 1 | 1−SrcColor |
| Add (Glow) | Add | 1 | 1 |
| Subtract | ReverseSubtract | 1−DstColor | 1 |
| Exclusion | Add | 1−DstColor | 1−SrcColor |
| Inverse | Add | 1−DstColor | 1−SrcAlpha |
| Destination In | Add | 0 | SrcAlpha |
| **Clip to Lower** | Add | DstAlpha | 1−SrcAlpha |
| **Slice from Lower** | Add | 0 | 1−SrcAlpha |
| Overlay / Darken / Color Burn / Hard Light / Soft Light / Difference | 需 `I2D_EXTENDED_BLEND_MODES` | | |

- 只有 **Part 和 Composite** 支持混合模式。【确认·文档】
- 后两种 `Clip/Slice from Lower` 是官方推荐的"轻量遮罩"（比真遮罩简单但自由度低）。【确认·文档】
- Canvas2D 只能覆盖其中一部分（`multiply/screen/overlay/darken/lighten/difference/color-burn/hard-light/soft-light` 有 `globalCompositeOperation`；`lighter` ≈ Add；`destination-in` 有；`Subtract/Clip/Slice` 需离屏+合成）。MVP：Normal + Multiply + Screen + Add + DestinationIn，其余降级为 Normal 并计数告警。【推测·需实测 → 视觉验收】

### 5.3 遮罩

- 0.8：被遮罩节点带 `masks:[{source, mode}]`，`mode` = `mask`（只留内部）或 `dodgeMask`（只留外部）；`mask_threshold` 控制 alpha 阈值。【确认·社区】+【确认·代码（0.9 升级逻辑）】
- 0.9：`Mask` 节点包住子节点，`MaskingMode` 区分。【确认·代码】
- 实现代价高（需要把遮罩源画到离屏 → 作为 alpha 模板）。bevy_inochi2d 的做法是 **CPU 多边形裁剪、烘进网格**（无 stencil/RT），可作为低成本路线参考。【确认·社区】

### 5.4 alpha / 纹理性质

- Creator 导入纹理时会 **premultiply**（`inTexPremultiply`）并做 color bleed。【确认·代码】
- 即 TGA/PNG 里大概率是 **预乘 alpha**；Canvas2D 的 `drawImage` 期望**直通 alpha** → 边缘会出现暗边/亮边。正确做法是加载时反预乘（或 shader 里处理）。【推测·需实测（需像素级看边）】
- `graphicsUsePointFiltering` / 旧 `preservePixels` = 像素风，需要 `imageSmoothingEnabled=false`。【确认·代码/社区】

---

## 6. 物理：`SimplePhysics`

序列化键（0.8.6 `drivers/simplephysics.d`，逐个来自 `putKey`）【确认·代码】：

| 键 | 含义 | 备注 |
|---|---|---|
| `param` | 被驱动的参数 uuid | 物理的**输出目标** |
| `model_type` | `Pendulum` / `SpringPendulum` | 摆 / 弹簧摆 |
| `map_mode` | `AngleLength` / `LengthAngle` / `XY` / `YX`（0.8.4 加了 flipped 变体） | 角度/长度 ↔ XY 的映射方向 |
| `gravity` | 本节点重力 | |
| `length` | "摆臂"长度（像素） | |
| `frequency` | 摆动频率（Hz） | |
| `angle_damping` | 角阻尼 | |
| `length_damping` | 长度阻尼（弹簧用） | |
| `output_scale` | `[sx,sy]` 输出缩放 | |
| `local_only` | 是否只在局部坐标模拟 | |

全局：`physics.pixelsPerMeter`（默认 1000）、`physics.gravity`（默认 9.8）。【确认·代码】
**MVP 不解物理**（写死 `TODO(M2.3)`）——物理只影响附属参数（头发/尾巴），不影响"先跑起来"。

---

## 7. 参数总线 → Inochi 参数的映射策略

总线契约（`src/core/parameter-bus.js`）：`mouthOpen 0..1`、`eyeBlink 0..1(1=睁)`、`lookX/lookY -1..1`、`mood`、`time`、`speaking`。

Inochi 侧**没有任何命名约束**，所以：

1. **按名字模糊匹配**（大小写/空格/下划线不敏感），维护别名表。例如
   - `mouthOpen` → `MouthOpen`、`mouth_open`、`Mouth`、`口`、`MouthA`…
   - `eyeBlink` → `EyeBlink`、`Blink`、`EyeClose`、`EyeOpen*`…
   - `lookX/lookY` → `LookX/LookY`、`EyeX/EyeY`、`HeadX/HeadY`…
2. **极性判断**：名字含 `Open` → 总线 `eyeBlink(1=睁)` 直接用；名字含 `Blink/Close` → **取反**（1−v）。这是启发式，允许 `paramMap` 配置覆盖【推测·需实测】。
3. **区间映射**：总线值 → 参数 `[min,max]`；2D 参数按轴分别喂。
4. **缺省回退**：找不到参数**不要报错**，记录到 `getInfo().missing`，渲染照旧（静态立绘也能看）。
5. `mood/time/speaking`：MVP 忽略（mood 需要表情参数约定；time 用于动画）。`speaking` 可作为"没有嘴部参数时"的降级提示。

---

## 8. BSD-2 合规义务（重要，别踩坑）

Inochi2D 是 **BSD 2-Clause**（`LICENSE`，Copyright (c) 2020-2025, Inochi2D Project）【确认·代码】。义务只有两条：

1. **源码分发**：保留版权声明、条件列表、免责声明；
2. **二进制分发**：在文档/随附材料中复现版权声明、条件、免责声明。

其它要点：

- **允许闭源商用、允许改协议**（BSD-2 不是 copyleft）。我们自研引擎本身不必开源，但**只要拷贝了它的代码**就必须带声明。
- 如果我们**只实现格式、不拷贝代码**（本仓库的做法：读规范+自己写 JS），则不触发再分发义务；但格式文档/规范的引用建议注明出处，且 `docs/` 里保留本报告来源链接最稳妥。
- **模型资产 ≠ 引擎代码**：Creator 生成的模型带 `meta.copyright/rights/licenseURL`，播放器应当**读出并展示**（产品层面合规 + 尊重作者）。
- 无商标授权条款 → 别用 "Inochi2D" 做产品名/暗示官方背书。
- 若将来用 WASM 版官方运行时，二进制里必须能取到 LICENSE 文本（建议应用内"开源许可"页）。

---

## 9. 最小可行子集（MVP）

### 9.1 做

- [x] **INP1 容器解析**：魔数校验、大端长度、JSON 切片、TEX_SECT（PNG/TGA 原样存字节）、EXT_SECT 跳过；`TRNSRTS2` 明确报错。
- [x] **纯 JSON payload 入口**：`{type:'inx', json}`（解出来自 `.inp` 的 payload 或工具导出的 JSON 都能吃）。
- [x] **节点树**：`uuid/guid`、`name`、`type`、`enabled`、`zsort`、`transform`、`lockToRoot`、`children`；未知类型降级为分组。
- [x] **Part 网格绘制**：`verts/uvs/indices/origin`，Canvas2D 逐三角形贴图（仿射），按 z 排序。
- [x] **TGA 解码**（uncompressed/RLE，24/32bpp）：Creator 的 `.inp` 纹理固定 TGA，浏览器普遍不支持 `image/tga`，必须自己解（§2.2）。
- [x] **参数 + 值绑定**：`transform.t/r/s`、`zSort`；1D/2D 关键点网格的双线性取值。
- [x] **deform 绑定（简化）**：顶点偏移累加，够驱动嘴/眼。
- [x] **口型/眨眼/视线**映射 + 可配置覆盖 + 找不到就回退。
- [x] **opacity**（Part/Composite 组级累乘）、`globalAlpha`。
- [x] **基础混合模式**：Normal/Multiply/Screen/Add/DestinationIn，其余降级 + 告警。

### 9.2 不做（写 `TODO(M2.x)`，注明依据）

- [ ] **物理** SimplePhysics（§6）→ `TODO(M2.3)`
- [ ] **遮罩** `masks[]` / `Clip/Slice to Lower` / `Mask` 节点（§5.3）→ `TODO(M2.4)`
- [ ] **MeshGroup/Lattice 网格变形**（子节点随网格形变）→ `TODO(M2.2)`，MVP 当分组处理
- [ ] **动画** `animations`（播放器/时间轴）→ `TODO(M2.5)`
- [ ] **BC7 纹理**、**INP2(0.9)** 容器 → 明确报错
- [ ] **Emissive/Bump 槽位**、**表情/口型多参数组合**、**纹理热切换** → 后续
- [ ] **预乘 alpha 反解**（先用直通 alpha 看效果，视觉验收后再修）

### 9.3 验收

1. `node --check src/adapters/inochi.js` 通过；Node 里 `import` 不碰 DOM。
2. 构造 `InochiAdapter` + `Engine.mount(fakeCanvas)` 跑 60 帧不抛异常。
3. 用真实 Creator 导出的 `.inp`：能出图、`mouthOpen` 变化时嘴部顶点有位移（`getInfo().stats` 里能看到 deform 生效数）。
4. 缺参数模型不崩、不白屏（回退为静态）。

---

## 10. 给解析器实现的检查清单（踩坑表）

| 坑 | 正确做法 | 依据 |
|---|---|---|
| 大端/小端 | INP1 **全部大端**；INP2 小端 | §2 |
| `.inx` 当 JSON | 先看魔数 `TRNSRTS\0`，是二进制；JSON 只是 payload | §1.2 |
| `uuid` vs `guid` | 两个都认（0.8 数字 uuid；0.9 guid 字符串） | §3.2 |
| 网格 `origin` | 顶点要 `- origin` | §3.5 |
| 1D 参数 `min/max` | 可能是数字也可能是 `[v]`，两种都接受 | §3.3 + 需实测 |
| `type` 大小写 | 官方注册表是 `"Part"` 等；社区解析器小写匹配 → **比较时统一小写** | §4 |
| `blend_mode` | 0.8 是**字符串**，0.9 是**数字枚举**（读取器两种都认） | 0.9 `part.d`【确认·代码】 |
| z 排序 | 祖先 `zsort` 要累加 | §5.1 |
| alpha | 纹理可能预乘 | §5.4 |
| 无 DOM 环境 | 构造/load 不得触碰 `window/document/Image` | 本仓库契约 |

---

## 11. 来源

官方文档
- INP 规范：<https://docs.inochi2d.com/en/latest/spec/inp/>
- 混合模式规范：<https://docs.inochi2d.com/en/latest/spec/payload/blending.html>
- Payload 规范（内容较空，字段以源码为准）：<https://docs.inochi2d.com/en/latest/spec/payload/>
- INP2 规范：<https://github.com/Inochi2D/inochi2d/blob/main/tech-docs/inp2.md>

官方源码（0.8.6 稳定标签）
- 节点 JSON 序列化：<https://github.com/Inochi2D/inochi2d/blob/v0.8.6/source/inochi2d/core/nodes/package.d>
- Part 节点：<https://github.com/Inochi2D/inochi2d/blob/main/source/inochi2d/nodes/visual/part.d>
- Mesh 资源与 `createFromLegacy`：<https://github.com/Inochi2D/inochi2d/blob/main/source/inochi2d/resource/mesh.d>
- MeshGroup/MeshDeformer：<https://github.com/Inochi2D/inochi2d/blob/main/source/inochi2d/nodes/deformer/meshdeformer.d>
- 参数与绑定：<https://github.com/Inochi2D/inochi2d/blob/v0.8.6/source/inochi2d/core/param/package.d>、<https://github.com/Inochi2D/inochi2d/blob/v0.8.6/source/inochi2d/core/param/binding.d>
- SimplePhysics：<https://github.com/Inochi2D/inochi2d/blob/v0.8.6/source/inochi2d/core/nodes/drivers/simplephysics.d>
- INP 读写器：<https://github.com/Inochi2D/inochi2d/blob/v0.8/source/inochi2d/core/format/inp/package.d>
- Puppet（meta/physics/properties 与 0.8→0.9 兼容）：<https://github.com/Inochi2D/inochi2d/blob/main/source/inochi2d/puppet.d>
- LICENSE：<https://github.com/Inochi2D/inochi2d/blob/v0_8/LICENSE>

编辑器（Inochi Creator，决定真实文件长相）
- 保存 `.inx`：<https://github.com/Inochi2D/inochi-creator/blob/v0_8/source/creator/io/save.d>
- 导出 `.inp`（图集/裁剪/拍平）：<https://github.com/Inochi2D/inochi-creator/blob/v0_8/source/creator/io/inpexport.d>

社区实现（交叉验证字段名）
- `inochi2d-parser` (Rust) 反序列化实现：<https://github.com/Huskysis/inochi2d-parser/blob/main/src/owned.rs>
- `bevy_inochi2d`（.inr / 遮罩 CPU 裁剪说明）：<https://github.com/Huskysis/bevy_inochi2d>
- 历史 `PathDeform`（0.5 时代）：<https://inochi2d.dpldocs.info/inochi2d.core.nodes.pathdeform.PathDeform.html>

---

## 12. 尚未验证、必须实测的清单

1. 真实 `.inp` 里 `min/max/defaults` 对 1D 参数到底是标量还是数组。
2. `interpolate_mode` / `merge_mode` 的**精确字符串大小写**（`Linear` vs `linear`、`Multiplicative` vs `multiply`）。
3. `transform` 里 `trans/rot/scale` 的键名（本报告依赖社区解析器，未在 0.8.6 的 `math/serialization` 里直接看到字段名）。
4. 纹理是否真的预乘 alpha、TGA 是 BGRA 还是 RGBA（`imagefmt` 行为）。
5. `Part.opacity` 是否可被参数绑定（0.8 `Node.hasParam` 不含）。
6. 0.9 `properties` 的 `physicsPixelsPerMeter` ↔ `pixelsPerMeter` 不对称到底哪个是现行。
