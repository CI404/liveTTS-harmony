# 四个后端的 GPU 直连（image / spine / inochi / gltf）

> 目标：把「现在只有 Live2D 走 GPU」扩大成四个位图/2D/3D 后端都能直连
> `src/render/webgl.js`（批处理 + 模板遮罩 + 混合模式），**Canvas2D 全部保留为回退**。
>
> 本文是给宿主页接线的人看的：契约、能力边界、与 Canvas2D 的差异、已知缺口、验证命令。
> 渲染器本身的能力与内部实现见 `docs/WEBGL_RENDERER.md`；Live2D 的直连经验与性能手册见
> `docs/PERF_KIRIN.md` §8。

---

## 1. 结论先说

| 后端 | GPU 直连 | 粒度 | 三角形 | 贴图 | 混合 | 备注 |
|---|---|---|---|---|---|---|
| `image.js` | ✅ 新增 `submitMesh()` | 每图层一个四边形 | 2/层 | 注册一次（同图共享） | normal | 分层 / 单图 / 序列帧都支持 |
| `spine.js` | ✅ 新增 `submitMesh()` | 每个 region 附件一个四边形 | 2/附件 | 注册一次（按图集页） | normal/add/multiply/screen | mesh/skinnedmesh 附件跳过 + 计数 |
| `inochi.js` | ✅ 新增 `submitMesh()` | 每个 Part 一整块网格 | `indices/3` | 注册一次（按纹理） | normal/add/multiply/screen | 变形后的顶点、UV 翻转已处理 |
| `gltf.js` | ✅ 新增 `submitMesh()` | 每个 (node, primitive) 一块网格 | `indices/3` | 1×1 纯色（按材质色缓存） | normal | CPU 侧画家算法；材质明暗/贴图是已知缺口 |

- `render()`（Canvas2D）**行为未变**，仍然是每帧可用的回退；
- `submitMesh()` 是**新增**能力；同一帧**二选一**（与 `live2d.js` 的约定一致，见 §7）；
- 四个适配器共用 `src/render/adapter-bridge.js`，不再各抄一份「sink 识别 + 贴图注册 + NDC 变换」。

---

## 2. 架构：`src/render/adapter-bridge.js`

```
宿主页
  ├─ adapter.update(dt, params)        // 状态推进（所有后端都一样）
  ├─ adapter.submitMesh(renderer)      // A. GPU 直连（推荐）
  └─ adapter.render()                  // B. Canvas2D 回退（renderer 为 null 时）
                │
                ▼
        src/render/adapter-bridge.js    ← 四个适配器共用
          AdapterBridge
            · resolve(sink)      → 'direct' | 'generic'（非法 sink 抛可读错误）
            · begin/end          → 帧边界（直连时顺带按需 resize + clearColor）
            · texture()          → 图片 → registerTexture 记录（同图只注册一次）
            · solidTexture()     → 1×1 纯色贴图（gltf 材质平涂用）
            · frame              → 每帧计数（meshes/triangles/textures/skipped*）
          matrixToNdc / deviceMatrixToNdc / transformPoints2D
          project3DToNdc（gltf：世界坐标 → NDC，含"相机背后"上报）
          sinkModeOf / assertSink / blendIdFromOp / blendIdFromName / parseCssColor
                │
                ▼
        src/render/webgl.js（WebGLRenderer） 或 任意通用 sink
```

桥接层只有三个「冷路径」分配点：新 sink、新贴图、新几何（每图层/附件/Part/primitive 一次）。
稳态帧里 `begin/end/texture/submit` 不产生新对象；适配器每帧复用自己的 mesh 命令对象、
NDC 位置缓冲与帧信息对象。

---

## 3. 双模式 sink 契约

识别规则**与 `live2d.js` 完全一致**（`sinkModeOf()`）：

| 形态 | 识别指纹 | `positions` 语义 | `texture` 语义 | 帧边界 |
|---|---|---|---|---|
| **A. 直连 `webgl.js`** | 同时有 `submitMesh` + `registerTexture` + `beginFrame` | **NDC**（[-1,1]，y 向上） | `registerTexture()` 返回的**纹理记录** | 适配器调 `beginFrame/endFrame` |
| **B. 通用 sink** | `function` 或任意带 `submitMesh` 的对象 | **模型/设计单位**（各后端见 §6） | 图片对象（gltf 为 `null`） | `beginFrame/endFrame` 可选 |

```js
// A. WebGL 直连
const renderer = createRenderer({ canvas, prefer: 'webgl2' }); // 失败返回 null，不抛错
adapter.update(dt, params);
if (renderer) adapter.submitMesh(renderer); else adapter.render();  // 每帧二选一

// B. 通用 sink（自研/远端渲染器、测试替身）
const sink = {
  beginFrame(info) {},     // 可选
  submitMesh(mesh) {},     // 必需：同步消费，不要长期持有 mesh/positions
  endFrame(stats) {},      // 可选：适配器自己的 stats（只读视图）
};
adapter.submitMesh(sink);
```

`sink` 非法（`null` / `{}`）→ 抛**可读错误**（`ImageAdapter.submitMesh: sink 必须是函数或带 submitMesh() 的渲染器对象`），
不静默白屏；适配器没 `load` / 已 `dispose` → 安全 no-op（返回统计对象，不抛错）。

### 3.1 直连模式的 mesh 字段

| 字段 | 四个后端传什么 |
|---|---|
| `id` | 稳定数值：`bridgeId*100000 + 序号`（bridgeId 每个适配器实例唯一；同一几何跨帧不变） |
| `texture` | `registerTexture()` 的记录（image/spine/inochi），或 1×1 纯色记录（gltf） |
| `positions` | `Float32Array`，**NDC**，长度 `vertexCount*2`，每帧原地覆盖写 |
| `uvs` | `Float32Array`，**V-up（GL 习惯）**；四边形式 8 个值；gltf 命中 `TEXCOORD_0` 时带、否则省略 |
| `indices` | `Uint16Array`（顶点数允许时）/`Uint32Array`；**创建后不变**（渲染器只上传一次） |
| `opacity` | 0..1（图层 alpha / slot alpha / Part 有效透明度 / 材质 alpha） |
| `blend` | `0=normal / 1=additive / 2=multiply / 3=screen`（映射见 §5） |
| `visible` | 恒 `true`（可见性/剔除已在适配器侧完成） |
| `modelUnits` / `uvFlipY` | `false`/`true`（直连模式固定）；通用模式 `modelUnits=true` |
| `depthTest` / `transparent` / `depths` | **只有 3D 后端（pmx / gltf）会传**：sink 有真深度缓冲时 `depthTest=true` + 逐顶点 NDC z（`depths`），半透明块 `transparent=true`；2D 后端（image/spine/inochi/live2d）**一个都不传**（画家顺序不可破坏） |
| 调试字段 | `textureIndex`（批处理分组键）、`textureWidth/Height`、`layerIndex`/`slotIndex`/`drawableIndex`/`primitiveIndex`、`nodeName`、`depth`（gltf/pmx 的 CPU 平均深度，**数值**，不是开关） |

> **3D 前后关系**：宿主用 `createRenderer({depth:true})` 建上下文 → 适配器探测
> `sink.capabilities.depth === true`（`adapter-bridge.js` 的 `sinkSupportsDepth()`）→ 不透明块不再
> 按平均深度排序，交给 `DEPTH_TEST + LESS`；没有深度缓冲的 sink 自动退回画家算法。
> 逐顶点 z 由 `project3DToNdc(..., outZ)` 算。详见 `docs/PMX_RUNTIME.md` §5.6 与
> `docs/WEBGL_RENDERER.md` §3.7。

> 渲染器对「同 `id`」的要求：顶点数/索引数不变、UV/索引不变，**只有 positions 可以每帧改**。
> 四个适配器都按这个纪律分配几何（附件切换、换皮、换模型、序列帧不同帧尺寸都会得到新的 id）。

---

## 4. 能力矩阵（逐后端）

| 能力 | image | spine | inochi | gltf |
|---|---|---|---|---|
| 分层/多网格 | ✅ 每层 1 quad | ✅ 每 region 1 quad | ✅ 每 Part 1 块 | ✅ 每 primitive 1 块 |
| 序列帧 | ✅ 单 quad + 帧 UV | ⏳ 由 slot 换附件实现 | — | — |
| 顶点动画（骨骼/变形/蒙皮） | ❌（只有透明度/视线/缩放） | ✅ 骨骼世界矩阵 | ✅ deform 顶点 | ✅ 蒙皮 + morph |
| UV 来源 | 图片全图 / 序列帧矩形 | atlas region（trim/offset/rotate） | 网格 UV（翻 V） | `TEXCOORD_0`（翻 V，仅调试用） |
| 混合模式 | normal | normal/add/multiply/screen | normal/add/multiply/screen | normal（BLEND 材质） |
| 模板遮罩（`mesh.mask`） | ❌ 无权限数据 | ❌（Spine slot 没有遮罩概念） | ❌（0.8 masks 未实现） | ❌ |
| 每帧分配 | 0（几何懒建后复用） | 0（同左） | 1 个排序数组 + 变形顶点（见 §9） | 每 primitive 1 个世界顶点数组（`computeVertexPositions` 现状） |
| Canvas2D 回退 | ✅ | ✅ | ✅ | ✅ |

---

## 5. 与 Canvas2D 的差异（视觉/行为）

### 5.1 image.js

| 项 | Canvas2D | GPU 直连 |
|---|---|---|
| 层序 | z 升序（同 z 保持插入顺序） | **完全一致**（`_collectDrawList()` 两条路径共用） |
| fit 映射 | `translate(ox,oy); scale(sx,sy)` | 同一条仿射 → NDC（`matrixToNdc`） |
| 旋转 | `ctx.rotate(rad)` | 同一条矩阵（绕 (x,y)） |
| 锚点 | `dx = -ax*w, dy = -ay*h` | 同一条几何 |
| 透明度 | `globalAlpha = layer._alpha*layer.opacity` | `mesh.opacity`（交叉淡入淡出照样工作） |
| 平滑 | `imageSmoothingEnabled` | `registerTexture` 的 `filter`（pixelated → `nearest`） |
| 背景色 | `fillRect` 铺满 | `beginFrame({clearColor})`（`#rgb/#rrggbb/rgba()` 解析；解析失败不清屏） |
| 图片未解码 | `drawImage` 静默失败（该层不画） | **跳过 + `skippedUnloaded` 计数**，下一帧重试 |
| 序列帧（显式 frames 尺寸不一） | 每帧按自己的 dest 矩形画 | **按帧下标各建一个四边形**（UV 不可变约束，§8） |

### 5.2 spine.js

| 项 | Canvas2D | GPU 直连 |
|---|---|---|
| 矩阵链 | `view ∘ boneWorld ∘ TRS ∘ FLIP_Y` | 同一条链，最后 `/dpr` 后套 NDC 公式（`deviceMatrixToNdc`） |
| atlas 裁剪 | `orig/offset` 修正 `regionQuad` | 同一条几何 |
| `rotate:true` 区域 | 绕自身中心 `rotate(-π/2)` + 打包宽高互换 | **同一条矩阵/同一条 UV**（不是跳过） |
| 缺贴图 | 画占位色块（`placeholder`） | **跳过 + `skippedNoTexture`**（GPU 没有「纯色块」通道） |
| mesh/skinnedmesh 附件 | 跳过 + `unsupportedAttachments++` | **一样**（`skippedUnsupported`） |
| 混合 | `globalCompositeOperation` | `blend` 0..3（`BLEND_MAP` 之外的混合名回退 normal 并计数） |

### 5.3 inochi.js

| 项 | Canvas2D | GPU 直连 |
|---|---|---|
| 顶点 | `verts`（含 deform）逐三角形仿射贴图 | 同一批顶点 → NDC（每 Part 一次变换） |
| UV | 图片左上原点 | **翻转成 V-up** 后上传（`1 - v`） |
| z 序 | `worldZ` 升序 | **完全一致**（`_collectParts()` 共用） |
| 透明度 | `part.opacityEff`（父级乘法） | 同值 → `mesh.opacity` |
| 混合 | `_blendOp()`（`lighter/multiply/screen/...`） | 映射 0..3；`darken/overlay/...` 回退 normal 并计数 |
| tint | 跳过（TODO） | 跳过（同样缺口） |
| 缺贴图 | 画占位三角形 | **跳过 + `skippedNoTexture`** |
| 坏索引 | 跳过该三角形 | **整块 Part 跳过** + `skippedUnsupported`（不让错索引进 GPU） |

### 5.4 gltf.js（差异最大，务必读 §10）

| 项 | Canvas2D | GPU 直连 |
|---|---|---|
| 绘制顺序 | **逐三角形**按深度排序（画家算法） | **逐 primitive**按平均深度排序（粒度变粗） |
| 明暗 | 世界空间面法线 + 简易 Lambert（`0.55+0.45*d`） | **不还原**（纯色平涂，没有 per-vertex color 通道） |
| 材质色 | `baseColorFactor` × shade → `fillStyle` | `baseColorFactor` → 1×1 纯色贴图（颜色缓存，冷路径注册） |
| 背面剔除 | `options.cull` 逐三角形有向面积剔除 | **不剔除**（渲染器 `CULL_FACE` 关闭，双面填充；`cull` 选项在 GPU 路径忽略） |
| `baseColorTexture` | 未实现（TODO） | 未实现（同样缺口；渲染器支持贴图，但适配器没有材质图集语义） |
| `MASK` | alpha<0.5 的三角形不画 | alpha<0.5 时**整块 primitive** 跳过 + `skippedUnsupported` |
| `BLEND` | `globalAlpha = color.a` | `mesh.opacity = color.a` |
| 相机背后 | 逐三角形跳过 | **整块 primitive 跳过** + `skippedBehindCamera`（2D NDC 没有裁剪） |

---

## 6. 坐标与 UV 约定（逐后端）

直连模式统一是 NDC（`nx = 2*px/w - 1`，`ny = 1 - 2*py/h`），差异只在「模型 → CSS 像素」这一段：

| 后端 | 模型 → CSS（像素，y 向下） | 说明 |
|---|---|---|
| image | `cssX = ox + x*sx`，`cssY = oy + y*sy`（`_viewTransform`） | 设计坐标 y 向下；`sx≠sy` 只在 `fit:'stretch'` |
| spine | `cssX = ox + x*scale`，`cssY = oy - y*scale`（`_fit`） | 模型 y **向上** |
| inochi | `cssX = ox + x*scale`，`cssY = oy + y*scale`（`_fit`） | 模型 y **向下**（Inochi 口径） |
| gltf | 透视/正交投影（`projectPoint` 同一套公式） | 3D 世界坐标 → 2D NDC（`project3DToNdc`） |

**通用 sink 模式的 `positions` 语义**（`beginFrame(info)` 里带附加字段）：

| 后端 | 通用 sink positions | `frameInfo` 字段 | 换算 |
|---|---|---|---|
| image | 设计坐标（y 向下，已含图层变换） | `sx/sy/ox/oy`、`yDown:true` | `cssX = ox + x*sx`，`cssY = oy + y*sy` |
| spine | 世界坐标（y 向上） | `scale/offsetX/offsetY` | `screenX = offsetX + x*scale`，`screenY = offsetY - y*scale` |
| inochi | 世界坐标（y 向上，**y 取反**） | `scale/offsetX/offsetY` | 同 spine（所以 y 取反后与 Canvas2D 等价） |
| gltf | **NDC**（`ndc:true`） | `ndc:true` | 3D 投影是后端内部知识；`texture = null` |

`beginFrame(info)` 公共字段：`{ name, width, height, dpr, frames, drawables, background, modelUnits, uvFlipY }`。

---

## 7. 绘制顺序、剔除、帧协议

- **顺序**：适配器负责，渲染器**不要**再重排。
  - image：z 升序（同 z 插入序，基础层 → 口型 → 眼型 → 情绪）；
  - spine：slot 声明顺序（= 现行 Canvas2D 顺序）；
  - inochi：`worldZ` 升序；
  - gltf：primitive 平均深度**远 → 近**（提交顺序即绘制顺序）；
  - pmx：材质平均深度**远 → 近**（同上）。
  - ⚠️ 3D 后端（gltf / pmx）的这两条**只在 sink 没有深度缓冲时成立**：宿主用
    `createRenderer({depth:true})` 时，渲染器把不透明块**保持提交顺序**交给 GPU 深度测试、
    并把半透明块整体排到最后（见 §3.1 与 `docs/PMX_RUNTIME.md` §5.6）。2D 后端（image/spine/
    inochi/live2d）永远走提交顺序，**不受深度缓冲影响**。
- **剔除**：
  - 适配器侧：不可见/透明/缺图/无相机；
  - 渲染器侧：NDC 包围盒再剔一次（`renderer.stats.culled`），两层都保留。
- **帧协议**（适配器内部完成，调用方**不要**再手动调渲染器）：
  ```
  beginFrame({ clearColor, clear: true })   // 首次/尺寸变化时顺带 resize(cssW, cssH, dpr)
    submitMesh × N（按绘制顺序）
  endFrame()                                // 渲染器做一次位置上传 + 合并批次 + drawElements
  ```
- **二选一**：同一帧只调 `render()` 或 `submitMesh()` 之一。两个计数器分开
  （`framesRendered` / `framesSubmitted`），互不干扰；同时调不会抛错，但画面会重复提交。
- **尺寸变化**：`adapter.resize(w, h, dpr)` → 下一次 `submitMesh` 自动 `renderer.resize(...)`；
  渲染器只在尺寸真的变化时被调用一次。

---

## 8. 纹理注册与 id 稳定性

- 直连模式：`registerTexture('<Adapter>-<bridgeId>-tex-<n>', image, {filter})`
  - 同一张图片对象**只注册一次**（`Map<image, record>`；image 的 base 层与口型层共享图片 → 1 次）；
  - 渲染器换了（`sink !== this._sink`）→ 清缓存重新注册（旧记录对新渲染器无效）；
  - `registerTexture` 返回 `null`（图源不可上传）→ 跳过该 mesh + `textureFailures` 计数，下一帧重试；
  - gltf 的材质色贴图：`<Adapter>-<id>-solid-<rgb>`，1×1 RGBA，`nearest` 过滤，按 8bit RGB 缓存。
- 通用 sink：`texture` 直接是图片对象（gltf 为 `null`），由 sink 自己缓存/上传。
- `id` 稳定性：几何只在「首次出现 / 顶点数变化 / 换模型」时分配新 id；动画/参数只改 positions。
  附件切换（Spine 眨眼换图）、换皮、序列帧不同帧尺寸、重新 `load()` 都会用新的 id，
  避免渲染器把旧 UV/索引套到新几何上。

### 8.1 每帧统计（`adapter.getGpuInfo()`）

```js
{
  name, mode,               // 'image' | ... / 'direct' | 'generic'
  frames,                   // submitMesh 帧数
  meshes, triangles,        // 本帧提交的 mesh / 三角形
  textures,                 // 本帧新注册的贴图数（稳态 0）
  registrations,            // 累计注册数
  rejected,                 // 渲染器拒收（缺纹理/NDC 剔除/容量）
  skippedUnloaded,          // 贴图未就绪（未解码/缺失）
  skippedNoTexture,         // 有几何但贴图不可用
  skippedUnsupported,       // 后端不支持的几何/材质
  blendFallbacks,           // 混合模式不认识 → normal
  textureFailures,          // registerTexture 失败
}
```

`submitMesh()` 的返回值是适配器自己的帧统计对象（`framesSubmitted / drawn / triangles / skipped*；
gltf 另有 skippedBehindCamera`），与 `render()` 的 `framesRendered` 分开。

---

## 9. 降级矩阵

| 情况 | 行为 | 计数 |
|---|---|---|
| `createRenderer()` 返回 `null` | 宿主改调 `adapter.render()`（Canvas2D） | — |
| sink 非法 | 抛可读错误 | — |
| 适配器未 `load` / 已 `dispose` / 无尺寸 | 安全 no-op | — |
| 图片未解码（`width=0`）或缺失 | 跳过该 mesh | `skippedUnloaded` |
| `registerTexture` 失败 | 跳过该 mesh，下一帧重试 | `textureFailures` / `skippedNoTexture` |
| Spine mesh/skinnedmesh 附件 | 跳过（与 Canvas2D 一致） | `skippedUnsupported` / `stats.unsupportedAttachments` |
| Spine 缺图集页 | 跳过（Canvas2D 画占位色块） | `skippedNoTexture` / `stats.missingTextures` |
| Inochi 缺图 / 坏索引 | 缺图跳过；坏索引整块跳过 | `skippedNoTexture` / `skippedUnsupported` |
| gltf `MASK` 且 alpha<0.5 | 整块跳过 | `skippedUnsupported` |
| gltf 顶点在相机背后 | 整块跳过（没有裁剪，不写假坐标） | `skippedBehindCamera` |
| gltf 无相机（宽度/高度为 0 等） | 不开帧、直接返回 | — |
| 未知混合模式 | 回退 normal | `blendFallbacks`（premultiplied over） |
| 单 mesh 超过渲染器顶点容量 | 渲染器拒收（`dropped`），不影响其它 mesh | `rejected` |

---

## 10. 已知缺口 / TODO（按优先级）

1. **gltf 材质**：GPU 路径只有「`baseColorFactor` 纯色 + 法线不可见」，Canvas2D 的逐三角形
   Lambert 明暗在直连模式**不还原**；`baseColorTexture` / 法线贴图 / `COLOR_0` 顶点色两条路径都没做。
   要补齐需要在 `webgl.js` 的顶点格式里加 color 属性（或预烘焙材质色），属于渲染器侧改动。
2. **gltf 绘制粒度**：从「逐三角形排序」退到「逐 primitive 排序」。多数单网格模型无差异；
   多 primitive 交错的模型在 GPU 路径可能出现前后遮挡差异。要严格等价需要 per-triangle 提交
   （draw call 数会爆）或按三角形分桶重建索引（拓扑每帧变化会让渲染器反复分配 slot）。
3. **gltf 背面剔除**：`options.cull` 在 GPU 路径无效（渲染器关着 `CULL_FACE`，双面更稳）。
4. **Spine mesh / skinnedmesh / boundingbox 附件**：仍然跳过（几何需要逐顶点网格 + 变形，
   适配器目前只解析 region 附件）。GPU 路径与 Canvas2D 行为一致，没有额外退化。
5. **占位色块**：spine/inochi 在 Canvas2D 缺图时会画占位色块，GPU 路径直接跳过
   （渲染器没有「纯色 mesh」通道；给每个占位色注册 1×1 贴图也可以，但会污染真实内容的统计）。
6. **inochi tint / 遮罩**：与 Canvas2D 相同的 TODO（`tint` 需离屏；0.8 `masks` 需 stencil）。
7. **真机视觉验证未做**：本任务只用 mock 渲染器钉住契约（§12）。UV 方向、premultiplied alpha、
   图集边缘、gltf 前后顺序需要按 `docs/WEBGL_RENDERER.md` §7 的方法在浏览器/真机上截图确认。
8. **零分配审计**：四个适配器的几何/贴图/命令对象都是复用的，但 gltf 的 `computeVertexPositions()`
   与 inochi 的 `_collectParts()` 排序仍是每帧分配（沿用 Canvas2D 现状），没有纳入
   `test/live2d-perf.mjs` 的零分配审计（那份审计只覆盖 live2d）。

---

## 11. 如何接入宿主页

### 11.1 两种 canvas 接法

浏览器里一个 canvas 只能拿到一种上下文（先 `getContext('webgl2')` 之后 `getContext('2d')` 永远 null）。
四个后端的 `init()` 对「拿不到 2d 上下文」的容忍度不同：

| 后端 | `init()` 需要 2d 上下文？ | 单 canvas（WebGL 占用）可行？ |
|---|---|---|
| image | **需要**（`load()` 也要求 `ctx`） | ❌ 两个 canvas |
| spine / inochi / gltf | 不需要（拿不到就 `ctx=null`，`render()` 安全 no-op） | ✅ 但先 `createRenderer()` 再 `init()` |

**方式 A：两个 canvas（四个后端都推荐，最稳）**

```js
import { createRenderer } from './src/render/webgl.js';
import { ImageAdapter } from './src/adapters/image.js';

const visible = document.querySelector('#stage');           // 只给 WebGL
const hidden = document.createElement('canvas');            // 只给适配器做 2D 回退

const renderer = createRenderer({ canvas: visible, prefer: 'webgl2' }); // 失败返回 null
const adapter = new ImageAdapter({ loader });
await adapter.init({ canvas: hidden, width: cssW, height: cssH, dpr });
await adapter.load(manifest);

adapter.update(dtMs, params);
if (renderer) adapter.submitMesh(renderer); else adapter.render();  // 每帧二选一

window.addEventListener('resize', () => {
  adapter.resize(cssW, cssH, dpr);   // 下一次 submitMesh 会转发 renderer.resize(...)
});
```

**方式 B：单 canvas（spine / inochi / gltf）**

```js
const renderer = createRenderer({ canvas: visible, prefer: 'webgl2' }); // 必须先建渲染器
const adapter = new SpineAdapter();
await adapter.init({ canvas: visible, width: cssW, height: cssH, dpr }); // ctx=null → render() no-op
await adapter.load({ skeleton, atlas, textures });
adapter.update(dt, params);
if (renderer) adapter.submitMesh(renderer);
else { /* 渲染器创建失败：换一个 2d canvas 重新 init，或提示用户 */ }
```

### 11.2 帧循环骨架

```js
function frame(now) {
  const dt = Math.min(100, now - last); last = now;
  adapter.update(dt, bus.snapshot());
  if (renderer && !renderer.isContextLost()) {
    adapter.submitMesh(renderer);
  } else {
    fallbackRenderer = fallbackRenderer || createRenderer({ canvas: visible });
    if (fallbackRenderer) adapter.submitMesh(fallbackRenderer);
    else adapter.render();           // 两条路都不可用 → Canvas2D（需要 2d canvas）
  }
  requestAnimationFrame(frame);
}
```

### 11.3 多后端同屏

渲染器支持一帧里多次 `beginFrame({clear:false})`；但每个适配器的 `submitMesh()` 都自带
`beginFrame/endFrame`，所以**同屏多角色**要么：

1. 每个角色一个渲染器/canvas（最简单，适合一屏一个主角色）；
2. 自己接管帧边界：先 `renderer.beginFrame({clear:true})`，再让各适配器提交到
   `{ submitMesh: (m) => renderer.submitMesh(m) }` 这类**薄 sink**（自动走通用 sink 模式，
   但这样传给渲染器的是模型单位坐标 —— 只有直连模式才做 NDC 换算，因此不推荐）；
3. 目前 4 个后端**没有**「一帧多模型共享一次 beginFrame」的接口（Live2D 也没有）。
   真要多角色同屏，优先方案 1 或给 bridge 增加一个 `frameGroup` 概念（TODO）。

### 11.4 宿主页要守的约定

- 同一帧**不要**同时调 `render()` 和 `submitMesh()`；
- 不要手动调 `renderer.beginFrame/submitMesh/endFrame`（适配器已经做完）；
- `mesh` 对象是**池化复用**的，sink 必须同步消费（不要存起来下一帧再用）；
- `positions` 缓冲区每帧原地改写，同样不要跨帧持有；
- 换模型/换装请重新 `load()`（bridge 会清掉贴图缓存与几何 id）；
- 参数总线：`update(dt, params)` 只读，不写回（四个后端都遵守）。

---

## 12. 验证

```powershell
cd engine
$node = 'C:\Program Files\Huawei\DevEco Studio\tools\node\node.exe'

# 1) 本任务新增：四个后端 GPU 直连 + adapter-bridge（347 条断言）
& $node test/gpu-adapters.mjs

# 2) 全量回归闸门（基线 2,019 条断言；四个后端 Canvas2D 路径不回归）
powershell -NoProfile -ExecutionPolicy Bypass -File .\_tools\verify-all.ps1

# 3) 渲染器自身（另一方维护）
& $node test/webgl.mjs
& $node test/webgl-mask.mjs
```

`test/gpu-adapters.mjs` 覆盖：

1. `adapter-bridge`：双模式识别 / NDC 公式 / `out` 复用 / 混合映射 / CSS 颜色 / 3D 投影 /
   纹理缓存 / 纯色贴图 / 换渲染器重注册；
2. **mock 直连渲染器**按 `docs/WEBGL_RENDERER.md` §6.3 校验每个 mesh（NDC、Float32Array、
   索引范围、纹理记录、id 拓扑稳定），并记录 `begin/end/registerTexture` 次数；
3. ImageAdapter：3 层 → 3 quad / 6 三角形、贴图 2 次（同图共享）、fit:none 与 contain 的
   NDC 精确值、90° 旋转包围盒、序列帧 UV 与「不同帧尺寸换 id」、未解码/缺图降级、
   通用 sink / 函数 sink / 裸 sink；
4. SpineAdapter：2 个 region → 2 quad、mesh 附件跳过、UV（含 `rotate:true` 交错）、
   通用 sink 的**世界坐标**精确值、骨骼旋转后同 id 改 positions、缺页降级；
5. InochiAdapter：2 个 Part / 3 三角形、z 序、NDC 精确值、UV 翻转、混合/透明、
   缺贴图与坏索引降级、通用 sink 的 y 轴取反；
6. GltfAdapter：逐 primitive 提交、**深度排序顺序**、纯色贴图缓存、BLEND/MASK、
   相机背后整块跳过、无相机 no-op、通用 sink（NDC + texture=null）；
7. 跨后端：四个适配器同一套 sink 识别、换渲染器重注册、`render()` 仍可用且计数分开、
   `dispose()` 后 no-op、纹理 key 前缀不冲突。

> 该套件目前**没有**写进 `_tools/verify-all.ps1` 的套件表（该文件不在本任务的写权限内）。
> 闸门维护者建议追加一行：
> `@{ name = 'gpu-adapters'; file = 'test\gpu-adapters.mjs'; min = 347 }`

---

## 13. 一句话

四个后端的 `submitMesh(sink)` 都是**同一种双模式写法**（直连 NDC + 注册纹理 / 通用模型单位），
共用 `adapter-bridge.js`；Canvas2D 一行没退，GPU 路径把「每层/每附件/每 Part/每 primitive」
压成少量 mesh 交给批处理渲染器 —— 已知缺口集中在 gltf 的材质明暗与绘制粒度（§10），
其余差异都是**同一条几何、同一条矩阵、同一套顺序**换了个输出通道。
