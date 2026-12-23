# WebGL2 渲染核心（自研）

> 实现：`src/render/webgl.js` + `src/render/geometry.js`
> 无头测试：`test/webgl.mjs` · 模板遮罩测试：`test/webgl-mask.mjs`
> 真实 GL 验证页：`test/webgl-browser.html` · `test/webgl-mask-browser.html`
> 验证截图：`assets/webgl-proof.png` · **`assets/stencil-proof.png`（模板遮罩 + 混合模式）**
> 目标平台：**HarmonyOS ArkWeb + 麒麟（Mali GPU）**，Windows 开发/验证

本文回答七件事：为什么需要它、代码怎么组织、批处理怎么做、**模板遮罩（stencil mask）与混合模式
怎么实现**、Mali 上为什么这么写、没有 WebGL 时怎么降级、怎么用 headless Chrome 复现真实 GL 输出。

---

## 1. 为什么需要 WebGL 渲染核心

Live2D 后端当前用 Canvas2D 做逐三角形贴图：每个三角形一次 `clip()` + 一次
`drawImage()`（`src/adapters/live2d.js` 的 `_drawTriangle`）。实测 134 drawable /
3366 三角形/帧只有 **~20.6fps** —— 瓶颈不在 GPU 算力，而在 Canvas2D 的光栅化路径：
每帧几千次路径裁剪、状态切换和图像采样，全部压在 WebView 的 2D 合成器上。

WebGL 版本把同一帧变成：

- 同纹理 + 同混合模式的连续 mesh 合并成 **一次 `drawElements`**；
- UV / 索引 / alpha 是静态流，**整个生命周期只上传一次**；
- 位置是动态流，**每帧只做一次 `bufferSubData`**；
- 单 program、单 VAO、热路径零对象分配。

> ⚠️ 本次交付只新增 `src/render/` 与验证文件，**没有改** `src/core/*`、
> `src/adapters/*`（`live2d.js` 由另一个代理并行优化）以及既有 `test/*.mjs`。
> WebGL 渲染器是「可替换的绘制后端」；适配器侧的直连已由 perf-kirin（task-14）实现，
> 契约见 `docs/PERF_KIRIN.md` §8.1，本文档 §6.5 只讲渲染器侧如何对接。

---

## 2. 架构

```
┌────────────┐   positions/uvs/indices/opacity   ┌──────────────┐
│  adapter   │ ────────────────────────────────► │ geometry.js  │
│ (live2d /  │     校验、三角化、NDC、包围盒       │ 纯数据工具   │
│  spine …)  │ ◄──────────────────────────────── └──────┬───────┘
└─────┬──────┘                                          │ NDC 顶点
      │ submitMesh({id,texture,positions,uvs,indices,…}) │
      ▼                                                 ▼
┌─────────────────────────────────────────────────────────────┐
│ src/render/webgl.js                                         │
│  · 纹理注册（texImage2D 一次）                              │
│  · mesh 身份 → 稳定 slot → 静态 UV/alpha 流 + 动态位置流     │
│  · run 合并（同 texture + 同 blend）→ 静态 EBO               │
│  · beginFrame / submitMesh / endFrame → drawElements         │
└──────────────────────────────┬──────────────────────────────┘
                               │ WebGL2（降级 WebGL1）
                               ▼
                        ArkWeb / Mali GPU
```

### 2.1 模块职责

| 文件 | 职责 | 依赖 |
|---|---|---|
| `src/render/geometry.js` | 网格校验、三角化（扇形/三角带/耳切多边形）、像素→NDC、仿射变换、包围盒与视口剔除、`makeQuad`/`makeTriangle` | 无（node/浏览器通用） |
| `src/render/webgl.js` | GL 上下文创建与降级、program/VAO/纹理/流管理、批处理、上传节奏、统计 | 只依赖 `geometry.js` |
| `test/webgl.mjs` | mock WebGL 无头测试；`--browser` 模式下用 CDP 驱动 headless Chrome | 只依赖 node 内置模块 |
| `test/webgl-browser.html` | 已知图案（红/蓝三角 + 绿 quad）的真实 GL 页面 | 两个源文件 |

### 2.2 一帧的生命周期

```js
const renderer = createRenderer({ canvas, prefer: 'webgl2' });
if (!renderer) { /* 回落 Canvas2D */ }

renderer.resize(cssWidth, cssHeight, dpr); // 只在尺寸变化时调用
renderer.beginFrame({ clearColor: [0, 0, 0, 0] });
for (const drawable of drawables) {
  renderer.submitMesh({
    id: drawable.index,          // 稳定身份（Live2D 用 drawable 序号）
    texture: textureRecord,      // registerTexture() 的返回值
    positions: ndcPositions,     // Float32Array，NDC，y 向上
    uvs: drawable.uvs,           // Float32Array，GL/Cubism 习惯
    indices: drawable.indices,   // Uint16Array/Uint32Array
    opacity: drawable.opacity,
    blend: 'normal',
  });
}
renderer.endFrame();             // 上传位置、合并 run、发射 draw call
```

`beginFrame` 只在开始时清屏并清零**每帧统计**；`endFrame` 完成本帧唯一一次动态
位置上传和所有 draw。渲染器不拥有 rAF 循环，帧循环仍由 `src/core/engine.js` 统一调度。

> 两种驱动方式，**同一帧只能选一种**：
> - **适配器直连（推荐）**：`adapter.submitMesh(renderer)`，由适配器内部完成
>   `beginFrame → 逐 drawable submitMesh → endFrame`（见 §6.5）；
> - **低层手动**：业务代码自己 `beginFrame/endFrame`（见 §6.6）。
>   不要再在适配器直连的同一帧外面包一层 `beginFrame/endFrame`，否则会重复清屏/重置统计。

### 2.3 坐标与 UV 约定

| 数据 | 约定 | 转换函数 |
|---|---|---|
| `positions` | NDC：x,y ∈ [-1,1]，原点画布中心，**y 向上** | `transformToNDC(positions, cssW, cssH)` |
| 像素坐标 | 原点左上、y 向下（Canvas2D 习惯） | 同上 |
| `uvs` | GL / Cubism 习惯：v=0 是贴图**底边** | 上传时 `UNPACK_FLIP_Y_WEBGL=true` 已处理，调用方不要再翻 |
| 透明度 | 0..1，最终写入每顶点 alpha 流 | — |

---

## 3. 批处理策略

### 3.1 稳定 slot：静态索引只上传一次的前提

每个 mesh 第一次提交时按 `(id/indices, texture)` 找到/创建记录，并分配一段
**永不移动的全局 vertex slot**：

- 静态 UV 流：slot 对应的 UV 只写一次；
- 静态 alpha 流：slot 对应的每顶点 alpha，只在 opacity 变化时增量重传；
- 静态 EBO：把每个 mesh 的局部索引加上 `slotBase` 后按 run 顺序拼接；
- 动态位置流：每帧把 `mesh.positions` 写进自己的 slot，整帧一次上传。

slot 不移动，EBO 才能保持静态；代价是 mesh 拓扑/纹理变化时会留下孤儿 slot，
由 `maxVertices` 上限和 `dispose()` 兜底（见 §10）。

### 3.2 run 合并：同纹理 + 同混合模式

`submitMesh` 把记录按提交顺序放进 `drawList`；`endFrame` 遍历它，把**连续且**
`texture` 与 `blend` 相同的 mesh 合并成一个 run：

```
drawList:  [A tex1] [B tex1] [C tex2] [D tex3] [E tex3]
runs:      ├──── run1 (tex1, 2 mesh) ────┤ ├ run2 ┤ ├ run3 ┤
draw:      drawElements(run1)            draw2    draw3
```

134 drawable / 3366 三角形、按纹理连续段组织的模拟（`test/webgl.mjs` §5）结果：

| 指标 | Canvas2D 旧路径 | WebGL 核心（mock 计数） |
|---|---|---|
| drawable 数 | 134 | 134 |
| 三角形/帧 | 3366 | 3366 |
| draw call | 134（每个 drawable 至少一次 drawImage） | **3**（按 3 个纹理连续段合并） |
| 每帧位置上传 | — | 1 次 `bufferSubData` |

**为什么只合并连续段**：alpha 混合不满足交换律。把 `tex1,tex2,tex1` 重排成
`tex1,tex1,tex2` 会改变图层先后顺序，Live2D 的 `drawOrder` 正是靠顺序表达的。
要获得更多合并，正确做法是：

1. 把多个小图打进一张图集（Live2D 本身就有图集）；
2. 在**不重叠的图层区间**内按纹理预排序；
3. 或由调用方显式告诉渲染器安全的排序边界（当前未提供 API）。

### 3.3 上传节奏（稳态）

| 数据 | 首帧 | 稳态每帧 | 触发条件 |
|---|---|---|---|
| 纹理 `texImage2D` | 每个 key 1 次 | 0 | `registerTexture` |
| UV 静态流 | 新顶点 1 次 | 0 | 新增 mesh / 拓扑变化 |
| alpha 静态流 | 首次 1 次 | 0 | opacity 量化值变化 |
| 索引 EBO | 1 次 | 0 | drawList/run 结构变化（增删、混合模式变化） |
| 动态位置流 | 1 次 | **1 次** | 每个有绘制内容的帧 |

`stats` 里可以直接看到 `uvUploads / alphaUploads / indexUploads / positionUploads /
staticUploads / bufferUploads`，测试逐项断言了上述节奏（§6）。

### 3.4 无每帧分配

热路径不做这些事：

- 不 new 对象/数组（drawList、run 池、校验结果、包围盒对象全部复用）；
- 不拼 batch key 字符串（run 比较用 texture.id + blend 数字）；
- 不 `subarray()` 切视图（WebGL2 用 `bufferSubData(..., srcOffset, length)` 的 5 参数重载）；
- 不每帧重建 VAO / program。

`stats.allocations` 是渲染器内部显式计数的分配次数（新 mesh 记录、扩容、run 池增长），
测试断言连续 60 帧前后该值、容量、drawList/run 池长度都不增长。

### 3.5 模板遮罩（stencil mask）

Live2D 的**眼窝、嘴内、腮红、眉毛**是「带遮罩的 drawable」：Core 通过
`drawables.maskCounts / masks` 给出「先画哪些 drawable 的网格作为遮罩」。没有模板缓冲时
这些图层要么整块盖上去、要么被简单裁掉 —— 就是本次要修的「脸部图层错误」。

#### 语义：多遮罩是「并集」，不是「交集」

Cubism 3 的 stencil 版本用 `INCR + EQUAL(maskCount)`（覆盖全部 n 个源才通过 = 交集）。
但 **Cubism 4/5 改成了「遮罩纹理」**：App 自带官方 `web/lib/cubism4.min.js` 里的 mask 版
fragment shader 就是

```glsl
vec4 clipMask = (1.0 - texture2D(s_texture1, v_clipPos.xy / v_clipPos.w)) * u_channelFlag;
float maskVal = clipMask.r + clipMask.g + clipMask.b + clipMask.a;
col_formask = col_formask * maskVal;
```

各通道**相加** → 「任一遮罩源覆盖即可见」= **并集**。两个真模型的数据都按并集做的：

| 模型 | 带遮罩 drawable | 多遮罩用例 | 交集覆盖率 | 并集覆盖率 |
|---|---|---|---|---|
| xya | 34（23×1 + **11×2**） | 眼球组 `masks=[26,37]` = **左眼/右眼**（bbox 完全不相交） | **0%** | 71~100% |
| hk416 | 14（12×1 + **2×3**） | `#203 faceshadow masks=[30,31,95]` | **0%** | 54% |

用交集（`EQUAL(n)`）会把 xya 的瞳孔**整块裁掉**（实测：眼睛发白）。所以这里用**位编码**：

```text
enable(STENCIL_TEST)
stencilMask(0xFF); clearStencil(0); clear(STENCIL_BUFFER_BIT)   // 每个带遮罩的 drawable 清一次
colorMask(false,false,false,false)                              // 只写模板，不下色
每个遮罩源：
  正向：stencilMask(0x0F)  stencilFunc(ALWAYS, 0x01, 0xFF)  stencilOp(KEEP,KEEP,REPLACE)
  反向：stencilMask(0xF0)  stencilFunc(ALWAYS, 0x10, 0xFF)  stencilOp(KEEP,KEEP,REPLACE)
  → drawElements(遮罩源)
colorMask(true,true,true,true)
stencilMask(0xFF)
stencilFunc(EQUAL, expected, 0xFF)  stencilOp(KEEP,KEEP,KEEP)  → drawElements(本体)
disable(STENCIL_TEST)                                            // 画完立刻恢复
```

`expected = 有正向源 ? 0x01 : 0x00`：正向源写 bit0（任一覆盖即通过）、反向源写 bit4
（本体要求高半字节为 0，即「被反向源覆盖的地方不画」）。`REPLACE` 是**幂等**的，
所以同一个源内部三角形互相重叠也不会把值顶高（`INCR` 会；xya 的源 #12 就有 1.2% 自重叠加）。
**缺省不带 `mask` 的 mesh 完全不碰模板状态**（连 `colorMask`/clear 都不做）。

#### 为什么每个 drawable 都清一次模板缓冲

位编码只依赖「本段遮罩源」，清完就是干净起点；**不做任何跨 drawable 的参考值复用**
（那套方案在真机/真模型上不成立：上一段残留会污染下一段的测试）。代价是一帧的模板 clear
次数 = 带遮罩的 drawable 数：Hiyori 8 / hk416 10 / xya 34。官方 renderer 也是每个
mask 上下文清一次，这个代价换来的是「正确性不依赖历史状态」。

#### 反向遮罩（真正实现，不降级）

Core 有两种表达，适配器都认（`_buildMaskList`）：

1. `masks[i]` 里的**负索引**（老版本约定，`-idx-1`；越界时退回 `-idx`）；
2. 遮罩源 drawable 的 `constantFlags` 上的 `csmIsInvertedMaskBit`（bit3，Core 6 的正规位）。

解出来的布尔位以 `mask[i].inverted` 传给渲染器，渲染器用高半字节写、本体测试要求它没被覆盖，
即官方的「正向 ∩ 反向的补集」。Hiyori / xya / hk416 三个真模型都没有反向遮罩（`maskInverted = 0`），
所以这条路是单元测试（合成 mask）+ 解码单测覆盖的。

#### 遮罩几何从哪来

`mask` 里放的是**几何**（本帧 NDC 顶点 + 索引），不是 drawable id：

| 字段 | 说明 |
|---|---|
| `mask[i].id` | 可选。同一遮罩源被多个 drawable 复用时**只占一段全局顶点 slot**（Hiyori：8 次引用 → 2 个源；hk416：18 次引用 → 9 个源）。用 `indices` 引用作 key 也可以 |
| `mask[i].positions` | 必填，**本帧**的 NDC 顶点（`Float32Array`） |
| `mask[i].uvs` | 可选。遮罩源关色彩写入，UV/贴图内容**不参与**判定，省略即采样中心 |
| `mask[i].indices` | 必填，三角形列表 |
| `mask[i].inverted` | 可选。反向遮罩（反选），见上 |

为什么不用「遮罩 drawable 的 id」：Core 每帧原地改写 `drawables.vertexPositions`，而遮罩源
本身可能被剔除/不可见（`maskCounts > 0` 的 drawable 未必在可见列表里）。只给 id 的话渲染器
只能读到**上一帧**的 slot → 遮罩滞后一帧，表现为「脸在动、眼窝/腮红的洞不动」。所以适配器
（`src/adapters/live2d.js` 的 `_buildMaskList`）用「本帧是否已写过 NDC」的标记保证遮罩源顶点
与本体**同帧**，渲染器再把它们写进和本体同一条位置流（每帧仍然只 upload 一次）。
遮罩源 drawable 自己如果可见，仍会按 drawOrder 正常画它的彩色本体（没有被「画进模板」吃掉）。

#### 代价（实测）

| 模型 | drawable | 带遮罩 | 遮罩源引用 | 每帧 stencil clear | 本帧 drawElements |
|---|---|---|---|---|---|
| Hiyori | 134 | 8（各 1 个源） | 8 次 → 2 个源 | 8 | **16**（8 本体 + 8 遮罩） |
| hk416 | 223 | 14（12×1 + **2×3**） | 18 次 → 9 个源 | 可见 10 | 10 遮罩 + 10 本体（+ 普通 run） |
| xya | 155 | **34**（23×1 + 11×2） | 45 次 → 9 个源 | **34** | 45 遮罩 + 34 本体（+ 普通 run） |

- 带遮罩的 drawable **自己占一个 run**：遮罩源索引段必须紧贴本体索引之前，模板状态也要在它
  前后单独设置/恢复，没法并进同纹理 run 的一次 `drawElements`；
- 遮罩源不额外占 buffer：顶点进同一条位置流、索引进同一条 EBO，稳态帧上传次数不变（1 次/帧）。

### 3.6 混合模式

`submitMesh().blend` 支持字符串别名或 0..3 编号，内部映射成固定功能 `blendFunc`：

| 编号 | 语义 | `blendFunc(src, dst)` | 依据 |
|---|---|---|---|
| 0 | normal | `ONE, ONE_MINUS_SRC_ALPHA` | 预乘 over，默认值 |
| 1 | additive | `ONE, ONE` | Cubism `colorBlendType = 1`、spine/pixi 的 `add` |
| 2 | multiply | `DST_COLOR, ONE_MINUS_SRC_ALPHA` | Cubism `colorBlendType = 2`（正片叠底）的标准近似 |
| 3 | screen | `ONE, ONE_MINUS_SRC_COLOR` | 家族约定（Cubism Core 6 不用 3，`blendModes` 扩展值见下） |

Core 实测（`drawables.blendModes`，长度 = `2 × count`，官方 native 参考实现读
`blendModes[drawableIndex]` 取 color blend）：

- Hiyori 134 个 drawable **全部是 0**；
- hk416 220 个 0 + **3 个 2**（正片叠底），其余槽位的值不是合法枚举（Core 6 的 alpha/扩展槽），
  一律**回退 normal 并计入 `stats.blendFallbacks`**，不猜。

真实 GL 像素证据在 `assets/stencil-proof.png` 底部：两块 90 灰 `additive` 叠加后重叠区亮度翻倍，
白底上叠 `multiply` 后重叠区 G/B 明显变暗（`test/webgl-mask.mjs --browser` 逐像素断言）。

### 3.7 深度缓冲（3D 后端；2D 完全不走）

本渲染器出生时是**2D 合成器**：没有深度缓冲，前后关系由调用方的提交顺序（画家算法）承担。
3D 后端（PMX / glTF）「按材质平均深度排序」在材质跨前后时**必然错层**（头发盖脸、枪穿衣服），
所以加了一档**可选**深度模式。它有三道闸，缺一不生效：

| 闸 | 判据 | 不满足时 |
|---|---|---|
| 上下文 | `createRenderer({depth:true})` → `getParameter(DEPTH_BITS) > 0` | `capabilities.depth = false` |
| 入口 | `depthFunc` / `clearDepth` / `depthMask` 三个函数都在（mock/受限上下文常缺） | 同上 |
| 着色器 | `getAttribLocation('a_depth') >= 0`（优化器把没用到的属性删掉时是 -1） | 同上 |

`capabilities.depth === false` 时 `submitMesh({depth:true})` **退化为普通绘制**并计
`stats.depthUnavailable` —— 绝不在没有深度缓冲的上下文上 `enable(DEPTH_TEST)` 假装生效
（那样所有片元 z=0，只有第一批能过测试，画面直接丢掉大半）。

**帧首**（`beginFrame`）顺序是硬要求，别调换：

```
depthMask(true)                 // ① 上一帧半透明 run 留下过 depthMask(false)；写掩码关着时
clearDepth(1)                   //    gl.clear(DEPTH_BUFFER_BIT) 是**空操作**（GL 规范）
clear(COLOR_BUFFER_BIT | DEPTH_BUFFER_BIT)   // ② 一次 clear，不拆两次
disable(DEPTH_TEST)             // ③ 本帧从「2D 干净状态」开始，第一个 depth run 自己重开
```

**逐 run 状态**（`_applyDepthState`，幂等：状态没变不发 GL 调用）：

| 桶 | 触发 | DEPTH_TEST | depthMask | 位置 |
|---|---|---|---|---|
| 0 = 2D | 省略 `depth` | off | **false**（2D 的 z=0 不许写进深度缓冲，否则会把整屏刷成「最近」） | 原位置（提交顺序 = 绘制顺序） |
| 1 = 3D 不透明 | `depth:true` | on, `LESS` | true | 不透明区 |
| 2 = 3D 半透明 | `depth:true, transparent:true` | on, `LESS` | false（只测不写） | **EBO 里整体排到桶 0/1 之后** |

**逐顶点 z**：顶点着色器 `gl_Position = vec4(a_position, a_depth, 1.0)`，`a_depth` 是独立
属性流（location 3），由适配器按相机投影算出（`adapter-bridge.js` 的 `project3DToNdc(..., outZ)`：
`z = (depth − dist) / (2·radius)` 再夹到 ±0.999 —— 既保证不被近/远平面裁掉，又把深度缓冲的精度
全用在模型的前后范围上）。2D mesh 的 slot 写 0；`_depthDirty` 只在真有 3D mesh 的帧置位 →
**纯 2D 帧一次深度上传都没有**（`stats.depthUploads === 0`）。

**与模板遮罩共存**：两件事、两套状态。模板 pass 只碰 `STENCIL_TEST / colorMask / stencilFunc|Op|Mask`，
深度只碰 `DEPTH_TEST / depthFunc / depthMask / clear(DEPTH)`，互不覆盖。`test/webgl-depth.mjs` §7
用「同帧 = 带遮罩的 2D run + 深度 run」逐条比对：混合帧的模板调用序列与纯 2D 帧**逐条相同**。

---

## 4. Mali / 麒麟优化点（逐条 + 为什么）

Mali 是 **TBDR（Tile-Based Deferred Rendering）** 架构：顶点阶段 → tiler 分块 →
每块在片上 tile memory 里光栅化/混合 → 最后 resolve 写回系统内存。下面每条都围绕
「减少 tile resolve / 减少带宽 / 减少驱动调用 / 减少 CPU-GPU 同步」。

### 4.1 着色器与像素

| # | 做法 | 为什么 |
|---|---|---|
| 1 | fragment shader 使用 `precision mediump float` | Mali 的 fp16（mediump）吞吐通常是 fp32 的 2 倍；2D 贴图/纯色只到 8bit，10bit 精度足够，肉眼无差。顶点阶段保持默认 highp，避免不同 Mali 代次默认精度差异导致几何抖动。 |
| 2 | 上下文 `premultipliedAlpha: true`，上传时 `UNPACK_PREMULTIPLY_ALPHA_WEBGL=true`，fragment 输出预乘色 | ① Canvas 合成层按预乘 alpha 处理，省掉合成时的反预乘/重预乘；② Live2D 把整张图集切成三角形，直通 alpha 在三角形接缝处线性采样会渗出黑边，预乘后不会；③ 固定功能混合 `ONE / ONE_MINUS_SRC_ALPHA` 是预乘 over 的标准形式。 |
| 3 | `antialias: false` | MSAA 在 TBDR 上意味着额外的 tile resolve 和成倍带宽；2D 角色边缘靠贴图 alpha，几何边缘几乎不可见。需要抗锯齿时应在图集/美术侧处理，而不是 MSAA。 |
| 4 | `preserveDrawingBuffer: false` | 保留 drawingBuffer 会阻止交换链优化并要求每帧拷贝；截图由合成器完成，不需要 `readPixels`。 |
| 5 | `alpha: true, depth: false, stencil: true` | 角色需要透明背景叠在页面/场景上；2D 不需要深度缓冲。**stencil 必须开**：眼窝/嘴内/腮红/眉毛是带遮罩的 drawable，官方 renderer 用模板缓冲做「先画遮罩源覆盖区、再按 `EQUAL` 画本体」。代价是每像素多 8 bit 模板（tile memory + 一次 resolve），换来的是脸部图层**必然正确**的合成 —— 画错的遮罩是必然可见的缺陷，这笔交易值得。纯无遮罩场景不会多付 clear：只有上一帧真画过遮罩时，清屏才带上 `STENCIL_BUFFER_BIT`（§3.5）。**3D 后端另走一档**：`createRenderer({depth:true})`（= `DEPTH_CONTEXT_ATTRIBUTES`，只把 `depth` 改成 true）才付深度缓冲的 tile memory/带宽，见 §3.7。 |
| 6 | fragment 不写 `discard` / alpha test | `discard` 会破坏 TBDR 的 hidden-surface removal，还可能打断 transaction elimination；透明像素交给混合即可。 |

### 4.2 同步与热路径

| # | 做法 | 为什么 |
|---|---|---|
| 7 | 热路径禁止 `gl.finish()` | 强制等待 GPU 完成，CPU/GPU 完全串行，ArkWeb 上直接表现为掉帧/口型停止。 |
| 8 | 热路径禁止 `gl.getError()` | 按规范会同步到命令流（flush），每帧调用等于每帧一次全管线等待。 |
| 9 | 热路径禁止 `gl.readPixels()` | 会强制 flush + resolve + 回读，打断 TBDR 的片上处理；像素验证改用截图（§7）。 |
| 10 | 编译/link 只在初始化做；`getShaderInfoLog` 只在失败路径读 | infoLog 可能触发驱动同步；成功路径不碰。 |
| 11 | 每帧只做一次 `bufferSubData`（位置流） | 134 个 drawable 各传一次小 buffer 会变成 134 次驱动调用；合成一条连续流只传一次。 |
| 12 | 静态流只在结构变化时更新 | UV/索引/alpha 稳态零上传，省带宽也省驱动校验。 |

### 4.3 驱动开销与状态

| # | 做法 | 为什么 |
|---|---|---|
| 13 | 单 program、单 VAO | 每帧不重建 VAO、不切 program；属性指针只配置一次（扩容量时除外）。Mali 驱动对 VAO/状态切换有可观测开销。 |
| 14 | 批处理：draw call 从「每 drawable」降到「每纹理 run」 | 每个 draw call 都有固定驱动成本；134 → 3 是最大的单项收益。 |
| 15 | 纹理参数：`CLAMP_TO_EDGE` + 单级 `LINEAR`（可选 `NEAREST`），不生成 mipmap | NPOT 图集在 WebGL1 下也不能 REPEAT/mipmap；`generateMipmap` 在 Mali 上是同步的额外带宽/驱动开销，2D 精灵只用得到 mip0。 |
| 16 | 纹理整个生命周期只 `texImage2D` 一次；同 key 重复注册直接复用 | 避免换装/每帧重复上传整张图集。 |
| 17 | 索引固定 Uint16，单次渲染顶点数上限 65535 | 不需要 `OES_element_index_uint`，WebGL1/2 行为一致；超出直接丢弃并计数（不会静默画错）。 |
| 18 | 视口剔除 + `visible`/`setVisible` 跳过 | 完全在 NDC 外的 mesh 连 slot 都不写；页面切走/滚动出视口时整个渲染器零 GL 提交。 |
| 19 | opacity 量化到 1/255 | 8bit 混合下 0.0001 的抖动没有意义，量化后静态 alpha 不会每帧重传。 |
| 20 | 每帧零对象分配 | ArkWeb 的 JS 堆 GC 会造成帧抖动；复用池把稳态分配降为 0（测试断言 60 帧 allocations 不增长）。 |
| 21 | 遮罩**不**每个 drawable 清模板缓冲，用「单调参考值 + REPLACE 基准 + INCR 计数」表达交集 | TBDR 上 mid-frame `glClear(STENCIL_BUFFER_BIT)` 要额外处理模板 tile；一帧 8~14 段遮罩若都清，代价和收益不成比例（§3.5）。 |
| 22 | 只有真画过遮罩的帧，`beginFrame` 清屏才带 `STENCIL_BUFFER_BIT` | 20 个 drawable 的普通场景一辈子不写模板，就不该为它每帧清一块缓冲；顺带把参考值代数重置回 1。 |
| 23 | 遮罩源用 1×1 白贴图绘制（关色彩写入） | 只看覆盖区域，2048² 图集的采样带宽完全没必要；Mali 上 fragment 采样是主要成本之一。 |

### 4.4 统计口径

`stats.frameCostMs` 是 **beginFrame → endFrame 的 CPU 提交耗时**（含 JS 循环、
`bufferSubData` 调用、draw call 发射），**不是 GPU 完成时间**。WebGL 是异步的，
要测真实 GPU 成本需要：

- ArkWeb / Chrome 的 tracing（`gpu` category）；
- 或 `EXT_disjoint_timer_query_webgl2`（当前未集成，避免热路径查询）；
- 或设备侧 fps 采样（`engine.stats.fps`）。

截图页里 `frameCostMs` 可能显示 `0.000`（两三个 draw 的 CPU 提交低于 Chrome 的
计时器分辨率），`avgFrameCostMs` 会给出更稳的参考值（样例约 0.03ms）。

---

## 5. 降级矩阵

| 场景 | 行为 | 调用方应该做什么 |
|---|---|---|
| `canvas` 缺失 / 没有 `getContext` | `createRenderer` 返回 `null`，不抛错 | 回落 Canvas2D |
| `getContext('webgl2')` 返回 null | 依次尝试 `getContext('webgl')`；都失败 → `null` | 回落 Canvas2D |
| `getContext` 抛异常 | 捕获后继续尝试下一个；最终 `null` | 回落 Canvas2D |
| WebGL2 上下文创建成功但 shader/link/属性初始化失败 | 返回 `null`（同一 canvas 已无法再取 webgl1） | 回落 Canvas2D |
| 运行中 context lost | 跳过上传/绘制，不抛错；不自动恢复资源 | 监听 `webglcontextlost/restored`，重建渲染器 |
| mesh 未指定 texture | 使用内部 1x1 白贴图（纯色/占位） | 可行；建议显式注册 |
| 纹理 key 未注册 | `stats.missingTexture++`，跳过该 mesh | 检查资源加载顺序 |
| mesh 数据非法（非 Float32、NaN、索引越界…） | `stats.rejected++`，跳过单个 mesh，整帧继续 | 修复数据；看 `renderer.lastError` |
| 顶点总数超过 `maxVertices`（默认 65535） | `stats.dropped++`，跳过 | 拆分图集/网格 |
| `opacity <= 0.002` | 跳过提交 | 无 |
| 完全在视口外 | `stats.culled++`，不产生 draw | 无 |
| `renderer.setVisible(false)` / `mesh.visible=false` | 跳过 | 页面隐藏、滚动出视口 |
| 未知 blend 字符串/数字 | 回退 `normal`，`stats.blendFallbacks++` | 无（看统计排查数据） |
| 上下文没有模板入口（`stencilFunc/stencilOp/stencilMask/clearStencil` 缺失，例如受限/mock 上下文），或 `attrs` 把 `stencil` 覆盖成 false（`STENCIL_BITS = 0`） | 遮罩退化为「不裁切」，`stats.maskUnsupported++`，本体照常画 | 用真 GL；或按 `renderer.getInfo().stencil` 判断；不要关 `stencil` |
| 遮罩源数据非法（非 Float32 / NaN / 索引越界 / 超出 `maxVertices`） | 该 mesh 的遮罩本帧降级为「不裁切」，`stats.maskDropped++`，本体照常画 | 检查 mask 几何；看 `renderer.lastError`（`mask-*`） |
| 反向遮罩（`masks` 负数 / 遮罩源 `constantFlags` bit3） | **已实现**：写高半字节 bit4，本体测试要求它没被覆盖 | 无（三个真模型都没有反向遮罩，逻辑由合成用例覆盖） |
| 遮罩顶点总数超过 `maxVertices` | 遮罩源分不到 slot → `stats.maskDropped++` | 拆图集/提高 `maxVertices` |
| WebGL1 且无 `OES_vertex_array_object` | 使用无 VAO 路径（属性指针全局配置），功能不降级 | 无 |
| WebGL1 位置上传 | `bufferSubData` 传整个容量数组（无 srcOffset 重载），容量按峰值固定 | 无 |
| 上下文没开深度（`createRenderer({depth:false})` / `DEPTH_BITS = 0` / mock 缺 `depthFunc` / 着色器没有 `a_depth`） | `depth:true` 的 mesh 退化为普通绘制，`stats.depthUnavailable++`，**不会**开 DEPTH_TEST | 3D 后端用 `createRenderer({depth:true})`；或看 `renderer.getInfo().depth` / `capabilities.depth` 决定要不要 CPU 画家排序兜底 |
| `depth:true` 但没给 `depths` | 该 mesh 按 z=0 画（可见、无前后关系），`stats.depthMissingStream++` | 传逐顶点 NDC z（`adapter-bridge.js` 的 `project3DToNdc(..., outZ)`） |
| `depths` 长度 < vertexCount | 同上（按 z=0 画 + 计数） | 长度必须 = vertexCount |

---

## 6. API 契约

### 6.1 `createRenderer(options) → WebGLRenderer | null`

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `canvas` | `HTMLCanvasElement`/mock | 必填 | 有 `getContext` 即可，node 测试传 mock |
| `prefer` | `'webgl2' \| 'webgl1'` | `'webgl2'` | webgl2 失败会自动尝试 webgl1 |
| `attrs` | object | — | 覆盖默认上下文属性（不建议改 premultipliedAlpha/antialias） |
| `maxVertices` | number | 65535 | 单次绘制的全局顶点上限（Uint16 索引安全范围） |
| `hidden` | boolean | false | 初始是否跳过提交 |

**任何失败都返回 null，不抛错。**

### 6.2 渲染器方法

| 方法 | 说明 |
|---|---|
| `resize(cssWidth, cssHeight, dpr)` | 设置 CSS 尺寸与后备缓冲（`canvas.width = round(cssW*dpr)`），并 `viewport`。**只在尺寸变化时调用**。 |
| `registerTexture(key, source, {filter})` | 上传一次贴图。`source` 可以是 `{width,height,data:Uint8Array}` 裸 RGBA，或浏览器图片源（Image/ImageBitmap/Canvas）。同 key 直接返回已有记录。失败返回 `null`。 |
| `beginFrame({clearColor?, clear?})` | 开始一帧：清零每帧 stats、清屏（默认 clear=true）。 |
| `submitMesh(mesh)` | 提交 mesh，返回 boolean。非法/剔除/隐藏都返回 false 并计数，不抛错。 |
| `endFrame()` | 上传位置（稳态 1 次）、必要时更新 alpha/静态流、按 run 发射 draw。 |
| `setVisible(bool)` | 页面级开关；false 时 begin/submit/end 全部跳过 GL 提交。 |
| `setClearColor([r,g,b,a])` | 设置清屏色。 |
| `isContextLost()` | 是否丢失（结果缓存）。 |
| `getInfo()` | 后端、尺寸、容量、纹理数、**`stencil`（模板缓冲是否真的可用：`stencil*` 入口齐全且 `STENCIL_BITS > 0`）**、stats 快照（调试用）。 |
| `dispose()` | 删除 buffer/texture/VAO/program，幂等。 |

### 6.3 `submitMesh(mesh)` 字段

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `id` | 任意 Map key | 建议 | mesh 稳定身份。Live2D 用 drawable 序号；同类多个 mesh 必须不同。省略时用 `indices` 引用作 key。 |
| `texture` | 纹理记录/字符串 key | 否 | 省略用 1x1 白贴图。 |
| `positions` | `Float32Array` | 是 | NDC 顶点（x,y 交错），长度 2n。 |
| `uvs` | `Float32Array` | 否 | 长度 2n；省略则全 0.5（采样贴图中心）。 |
| `indices` | `Uint16Array`/`Uint32Array`/`Uint8Array` | 是（当前实现） | 长度 3 的倍数，索引 < n。 |
| `opacity` | number | 否 | 默认 1；≤0.002 跳过；量化到 1/255。 |
| `blend` | `'normal'\|'add'\|'multiply'\|'screen'` 或 0..3 | 否 | 未知值回退 normal 并计数（§3.6）。 |
| `visible` | boolean | 否 | false 跳过。 |
| `mask` | `Array<{id?, positions, uvs?, indices}>` | 否 | **模板遮罩**（§3.5）。每个元素是一个遮罩源的**本帧**几何，语义是交集（`EQUAL(n)`）。省略 = 完全不碰模板状态。 |
| `depth` | boolean | 否 | **深度测试**（3D 后端）。只认 `=== true`：`enable(DEPTH_TEST)` + `depthFunc(LESS)` + `depthMask(true)`。省略 = 2D 路径（不开 DEPTH_TEST、不读深度流），行为与本字段引入前逐字节一致。数值（例如适配器的 CPU 平均深度）**不会**被当成开关。 |
| `depthTest` | boolean | 否 | `depth` 的别名（PMX/glTF 适配器用它，避免和历史字段 `depth: <number>` 撞名）。 |
| `transparent` | boolean | 否 | 仅当 `depth` 生效时有意义：本 mesh 进**半透明桶** —— 深度测试开、`depthMask(false)`，且**排在所有不透明 mesh 之后**（渲染器内部按桶重排，调用方不必自己排）。 |
| `depths` | `Float32Array` | `depth` 时建议 | **逐顶点 NDC z**（长度 = vertexCount，`[-1,1]`，近小远大）。深度缓冲要的是每顶点前后关系，不是每块网格一个平均深度；省略时按 z=0 画并计 `depthMissingStream`。 |

> **深度缓冲是可选上下文属性**：`CONTEXT_ATTRIBUTES.depth` 仍是 `false`（2D 默认，省 tile memory 与带宽）；
> 3D 后端必须 `createRenderer({ depth: true })`（等价 `attrs: DEPTH_CONTEXT_ATTRIBUTES`）建上下文。
> 没开深度时 `submitMesh({depth:true})` **不会**假装生效：退化为普通绘制并计 `depthUnavailable`。
> 详见 `docs/PMX_RUNTIME.md` §5.6「深度缓冲与透明排序」。

**数组稳定性要求**：`uvs/indices` 首次提交后视为不可变；`positions` 可以每帧原地改
（动画只更新位置）。同 `id` 的顶点数/索引数变化会分配新 slot，旧 slot 变孤儿。

### 6.4 `stats` 字段

| 字段 | 口径 |
|---|---|
| `drawCalls` | 本帧 `drawElements` 次数 |
| `triangles` / `vertices` / `meshes` | 本帧提交的三角形/顶点/mesh 数 |
| `runCount` | 本帧合并后的批次数 |
| `culled` / `rejected` / `skippedHidden` / `skippedTransparent` / `missingTexture` / `dropped` | 本帧各类跳过原因计数 |
| `bufferUploads` | 本帧 `bufferSubData` 总次数 |
| `positionUploads` / `alphaUploads` / `uvUploads` / `indexUploads` / `staticUploads` | 分项上传次数（本帧；`textureUploads` 为累计） |
| `textureBytes` / `textureCount` | 用户纹理累计显存估算（w×h×4，不含内部白贴图） |
| `frameCostMs` / `avgFrameCostMs` | CPU 提交耗时（见 §4.4） |
| `frames` | 累计帧数 |
| `allocations` | 渲染器内部显式分配计数（用于「无每帧分配」回归） |
| `maskRuns` / `maskDraws` | 本帧带遮罩的 run 数 / 遮罩源 `drawElements` 次数（每段都真的画所有源，不复用） |
| `maskUnsupported` / `maskDropped` | 本帧因「无模板入口 / 遮罩数据非法」而降级为不裁切的 mesh 数 |
| `maskInverted` | 本帧画进模板的**反向**遮罩源个数 |
| `stencilClears` | 本帧模板缓冲 clear 次数（= 带遮罩的 drawable 数，每段一次；无遮罩帧为 0） |
| `blendFallbacks` | 本帧 blend 取值不认识、回退 normal 的 mesh 数 |
| `depthClears` / `depthMeshes` / `depthTransparents` | 本帧深度缓冲 clear 次数（有深度缓冲的上下文 = 每帧 1）/ 走深度测试的 mesh 数 / 其中的半透明数 |
| `depthUploads` | 本帧深度流 `bufferSubData` 次数（**纯 2D 帧恒为 0**：不给 Live2D 白付带宽） |
| `depthStateChanges` | 本帧 `enable/disable(DEPTH_TEST)` + `depthMask` 切换次数（按 run 幂等合并） |
| `depthUnavailable` / `depthMissingStream` | 上下文没有深度缓冲而 `depth:true` 被降级的 mesh 数 / 没给 `depths` 的 mesh 数（都应为 0） |

### 6.5 与 Live2D 适配器直连（推荐路径）

`src/adapters/live2d.js`（perf-kirin，task-14）的 `submitMesh(sink)` 会自动识别
「同时有 `registerTexture` + `beginFrame` + `submitMesh`」的 sink，也就是本渲染器：

```js
import { createRenderer } from './src/render/webgl.js';

const renderer = createRenderer({ canvas: glCanvas, prefer: 'webgl2' }); // 失败返回 null
if (renderer) renderer.resize(cssWidth, cssHeight, dpr); // 首次 submit 前自己先 resize

adapter.update(dtMs, params);
if (renderer) {
  adapter.submitMesh(renderer); // 内部：beginFrame → 逐 drawable submitMesh → endFrame
} else {
  adapter.render();             // 无 WebGL → Canvas2D 兜底
}
```

适配器在直连模式下已经处理好这些字段（**不要在外面再逐 mesh 调渲染器**）：

| 字段 | 适配器传入 | 渲染器行为 |
|---|---|---|
| `id` | `modelId*100000+drawableIndex`（数字、跨模型不撞） | 作为静态拓扑缓存键 |
| `texture` | `registerTexture()` 返回的记录（首帧注册一次） | `_resolveTexture` 校验 `record.renderer===this` 后使用 |
| `positions` | **NDC** `Float32Array`（每 drawable 预分配复用） | 写动态位置流，不重新换算 |
| `uvs` | Cubism Core 原始 UV（V-up） | 上传时 `UNPACK_FLIP_Y_WEBGL=true` 已翻，不要再翻 |
| `indices` | `Uint16Array` | 静态 EBO，只传一次 |
| `opacity` | 0..1 | 量化到 1/255 写静态 alpha 流 |
| `blend` | 0/1/2 = normal/add/multiply（Core 的 `colorBlendType`） | 对应 `BLEND.NORMAL/ADD/MULTIPLY`；3+ 回退 normal 并计数 |
| `visible` | 恒 true（可见性已在适配器侧做完） | 仍会做一次 NDC 包围盒剔除 |
| `maskCount/maskIndices` | 带过来（Core 的 `maskCounts/masks`，drawable 下标） | 兼容字段，供自定义 sink 使用；WebGL 直连走下面的 `mask` |
| `mask` | **本帧**遮罩源几何列表（池化数组 + 池化元素，零分配），元素带 `inverted` 反向位 | 模板遮罩（§3.5）：多遮罩是**并集**；遮罩源 id 用负数命名空间 |
| `modelUnits/uvFlipY` | 标记位 | 忽略（直连模式已固定 NDC + V-up） |

> ⚠️ **canvas 所有权**：同一个 `HTMLCanvasElement` **不能**同时持有 `2d` 和 `webgl2`
> 上下文。适配器现在支持 `allowNo2d`，两种接法：
> 1. **单 canvas（推荐，`allowNo2d: true`）**：先 `createRenderer({canvas})`，再
>    `adapter.init({ canvas, allowNo2d: true, ... })`。此时 `adapter.canvasMode ===
>    'submit-only'`、`ctx === null`，适配器不改 `canvas.width/height`（归渲染器所有），
>    `adapter.render()` 是安全 no-op；`renderer` 创建失败时不要再走这条。
> 2. **两个 canvas**：适配器用一个隐藏的 2d canvas（逻辑尺寸/DPR 与可见 canvas 一致），
>    渲染器用可见 canvas；适合还需要保留 Canvas2D 兜底的场景。
>
> 顺序很重要：在同一个 canvas 上先 `adapter.init()` 会拿到 2d 上下文（即使传了
> `allowNo2d:true`），之后 `createRenderer()` 的 `getContext('webgl2')` 会返回 null。
> 所以单 canvas 必须先 `createRenderer()`，再 `adapter.init({ allowNo2d:true })`。
> 首次 `adapter.submitMesh(renderer)` 时适配器会调 `renderer.resize(...)`；之后
> `adapter.resize()` 会持续转发。

本机已用**真实 Hiyori 模型 + 真实 `Live2DAdapter.submitMesh(renderer)` + mock GL** 验证了
两种形态（单 canvas `allowNo2d:true` 与双 canvas 结果一致）：

```text
adapter.canvasMode = submit-only  ctx = null  renderer.kind = webgl2
125 个可见 mesh / 3366 三角形 / 2 张 2048² 图集 / 8 个带遮罩 drawable / 2790 个顶点 slot
首帧：drawCalls=22  runCount=14  textureUploads=2  staticUploads=2  gpuRejected=0
      maskRuns=8  maskDraws=8  maskDropped=0  stencilClears=8
第二帧：drawCalls=22  positionUploads=1  staticUploads=0  alphaUploads=0  uvUploads=0  stencilClears=8
adapter.render() = 安全 no-op，canvas 尺寸由 renderer.resize 控制
```

`stencilClears` 首帧 0、之后每帧 1：**只有上一帧真的写过遮罩，帧首清屏才带
`STENCIL_BUFFER_BIT`**（并顺带把参考值代数重置回 1）。中段再没有 clear。

无遮罩时是 7 次 draw；现在 16 个 run + 2 次遮罩源 = 18 次 `drawElements`：
① `drawOrder` 把两张图集的 drawable 交错排列，只能合并**连续**同纹理段（重排会破坏 alpha
图层顺序，见 §3.2）；② 8 个带遮罩的 drawable 各自要一个独立 run（§3.5）。遮罩源只画了 2 次
（8 段里 6 段命中「相邻同源复用」）。想再压缩就合并图集、并让同源遮罩的 drawable 相邻提交。

### 6.6 低层手动提交（自定义后端 / 测试用）

```js
// 1. init：把图集注册成纹理（每张一次）
for (let i = 0; i < this.textures.length; i++) {
  renderer.registerTexture(`live2d-${i}`, this.textures[i]);
}

// 2. update：模型坐标 → NDC（y 翻转、缩放、居中都在这里）
const ndc = new Float32Array(drawable.vertexPositions.length);
transformPoints(drawable.vertexPositions, viewMatrix, ndc);
transformToNDC(ndc, this.width, this.height, ndc); // 或合成一个矩阵

// 3. render：自己管理帧边界
renderer.beginFrame({ clearColor: [0, 0, 0, 0] });
for (const drawable of visibleDrawables) {
  renderer.submitMesh({
    id: drawable.index,
    texture: `live2d-${drawable.textureIndex}`,
    positions: drawable.ndcPositions,
    uvs: drawable.uvs,
    indices: drawable.indices,
    opacity: drawable.opacity,
    blend: drawable.blendMode === 0 ? 'normal' : 'add', // 按需映射
    // 带遮罩的 drawable（§3.5）：遮罩源的**本帧**几何，缺省则不裁切
    mask: drawable.masks && drawable.masks.length > 0
      ? drawable.masks.map((source) => ({
        id: `mask-${drawable.index}-${source.index}`, // 稳定 id：复用同一遮罩源只占一个 slot
        positions: source.ndcPositions,
        indices: source.indices,
      }))
      : undefined,
  });
}
renderer.endFrame();
```

---

## 7. 无头验证

### 7.1 mock WebGL（默认）

```powershell
cd engine
& 'C:\Program Files\Huawei\DevEco Studio\tools\node\node.exe' test/webgl.mjs
```

当前结果：**304 条断言全绿**（不依赖 GPU、不依赖浏览器）。mock context 记录每一次
GL 调用（含 `bufferSubData` 的源数据/偏移/长度），测试断言：

1. **批次数**：3 个不同纹理 → 3 draw；同纹理 5 个 mesh → 1 draw；混合模式切换拆批；
   `A,B,A` 不重排（3 draw）；134 drawable / 3366 三角形 → 3 draw。
2. **上传节奏**：首帧静态 UV/索引/alpha 各一次；第二帧起只有 1 次位置
   `bufferSubData`；60 帧恰好 60 次；opacity 变化才重传 alpha；新增 mesh 才增量传 UV/索引。
3. **降级**：无 canvas / 无 getContext / getContext 抛错 / shader 编译失败 / link 失败
   → `null` 且全程不抛；webgl1-only 环境能真实绘制（GLSL1、无 VAO、整数组重载）。
4. **无每帧分配**：60 帧后 `allocations`、顶点/索引容量、drawList/prevDrawList、run 池
   全部不增长。
5. **剔除**：完全在 NDC 外的 mesh 不产生 draw；贴边仍可见；`visible=false`、
   `opacity≈0`、NaN 网格分别计数并跳过。
6. **纪律**：整个 mock 调用日志里 `getError()` / `finish()` / `readPixels()` 次数必须为 0。

### 7.2 模板遮罩 / 混合模式：mock WebGL（`test/webgl-mask.mjs`）

```powershell
cd engine
& 'C:\Program Files\Huawei\DevEco Studio\tools\node\node.exe' test/webgl-mask.mjs
```

为什么单独一个文件：`test/webgl.mjs` 的 mock **故意**只实现最小方法集（没有
`stencilFunc/stencilOp/stencilMask/clearStencil`），正好用来锁死「没有模板入口时也不崩、
不偷偷调 `stencil*`」的降级行为；`test/webgl-mask.mjs` 的 mock 实现了模板入口，并用
「按调用顺序重放 GL 状态机」的方式断言每一次 `drawElements` 之前的模板状态：

1. **调用序列**：`enable(STENCIL_TEST)` → `clear(STENCIL_BUFFER_BIT)` → `colorMask(false×4)` →
   每个遮罩源 `ALWAYS + REPLACE`（正向 `stencilMask 0x0F/ref 0x01`、反向 `0xF0/0x10`）→
   `colorMask(true×4)` → `stencilFunc(EQUAL,0x01,0xFF)` + `stencilOp(KEEP,KEEP,KEEP)` → 本体 → `disable`；
2. **多遮罩 / 反向**：2~3 个源都是**并集**（本体 `EQUAL(0x01)`）；正向+反向混合写 bit0/bit4，
   全反向时本体 `EQUAL(0x00)`；
3. **无遮罩零污染**：不带 `mask` 的帧 `stencil*` / `colorMask` / `clear(STENCIL)` 调用数为 0；
4. **每段独立**：3 个同源遮罩各清一次模板、各画一次遮罩源（`stencilClears=3`、`maskDraws=3`），
   不跨 drawable 复用参考值；
5. **流**：遮罩源与本体共用位置流（每帧仍 1 次 `bufferSubData`）、EBO 里遮罩段紧贴本体段、
   同 `id` 的遮罩源只占一个 slot；
6. **零分配**：60 帧后 `allocations` / 容量 / run 池 / 遮罩缓存都不增长；
7. **降级**：无模板入口 → `maskUnsupported`、坏遮罩（NaN）→ `maskDropped`、
   容量不够 → `maskDropped`，三种情况都照常画出本体（不黑屏）；
8. **clear 次数**：300 段遮罩 = 300 次模板 clear + 300 次遮罩源 draw（正确性优先，代价可测）；
9. **混合模式**：normal/additive/multiply/screen 的 `blendFunc` 参数逐项断言，未知值回退 + 计数；
10. **真 Core 集成**：真 Cubism Core + **Hiyori / xya / hk416** 走真渲染器：Hiyori 8 段、
    xya **34 段（11 个双源）**、hk416 `maskCounts=3` 的 drawable；含反向遮罩解码单测，60 帧零分配。

当前结果：**213 条断言全绿**（不依赖 GPU）。

### 7.2b 3D 深度缓冲 / 透明排序：mock（`test/webgl-depth.mjs`）

```powershell
& 'C:\Program Files\Huawei\DevEco Studio\tools\node\node.exe' test/webgl-depth.mjs
```

同一台架的第三个 mock 档：**DEPTH_BITS = 24** 且 `depthFunc/clearDepth/depthMask` 齐全
（`test/webgl.mjs` 的 mock 故意没有这两个入口 → 正好钉死降级；`test/webgl-mask.mjs` 只关心模板）：

1. **能力协商**：`CONTEXT_ATTRIBUTES.depth` 仍 false；`DEPTH_CONTEXT_ATTRIBUTES.depth = true`；
   `createRenderer({depth:true})` 才拿到 `capabilities.depth`；缺深度位 / 缺入口 / 缺 `a_depth` 三条各自降级；
2. **帧首**：`clearDepth(1)`、`depthMask(true)` 必须在 `clear(COLOR|DEPTH)` 之前（顺序断言）；
   `disable(DEPTH_TEST)` 复位；2D 上下文 `depth*` 调用数 **0**；
3. **不透明**：`enable(DEPTH_TEST)` + `depthFunc(LESS)` + `depthMask(true)`、深度流内容逐值相等、
   `a_depth` 指向 location 3、同桶两个 run 只切一次状态；
4. **半透明**：**故意先提交半透明**，断言 EBO 里不透明在前、`depthMask(false)` 在第二次 draw 之前、
   半透明内部保持提交顺序；
5. **2D 零影响**：提交顺序 = 绘制顺序（合并行为不变）、深度上传 0 次、`depthMask(false)`、
   稳态 3 帧零额外上传；
6. **桶切换**：同一 `id` 2D ↔ 深度，EBO 重排 + 残留 z 擦零；
7. **模板共存**：同帧「遮罩 2D run + 深度 run」的模板调用序列与纯 2D 帧逐条相同；
8. **桥接**：`sinkSupportsDepth` 四种输入、`project3DToNdc` 的 `outZ`（近 < 远、`|z| < 1`、背后顶点写 0）；
9. **适配器**：PMX(HK416 只读夹具) / glTF 样例 → 有深度时**不按平均深度排序**（材质顺序提交、逐块
   `depthTest` + 逐顶点 z、半透明块 2 个排最后），无深度时旧画家算法逐字节保留；
10. **几何不变**：三角形 / 块数在两种模式下完全一致（深度只改顺序与状态，不改几何）。

当前结果：**124 条断言全绿**（不依赖 GPU；夹具不存在时自动跳过第 9 段）。

### 7.3 真实 GL：headless Chrome + CDP

```powershell
& 'C:\Program Files\Huawei\DevEco Studio\tools\node\node.exe' test/webgl.mjs --browser
```

流程（全部用 node 内置模块，零 npm）：

1. 起一个临时静态服务器（随机端口，服务项目根目录）；
2. 用独立 `--user-data-dir` 启动 `chrome --headless=new --remote-debugging-port=0`；
3. 通过 `DevToolsActivePort` + `/json/list` 找到页面 target，用 node 内置 `WebSocket`
   跑最小 CDP 客户端；
4. 打开 `test/webgl-browser.html`，等 `window.__PROOF__`（页面同步跑 31 帧后写入）；
5. `Page.captureScreenshot` 截图，写入 **`assets/webgl-proof.png`**；
6. 用 node `zlib` 解码 PNG，按已知坐标断言像素：
   左三角红、右三角蓝、绿 quad 绿、背景深色；
7. 断言页面 stats：`drawCalls=2`、`triangles=4`、`frameCostMs` 有限且 ≥0，
   且 console 里确实打印了 `drawCalls/triangles/frameCostMs`。

当前结果：**mock + 真实 GL 共 326 条断言全绿**。截图：

（验证截图 `assets/webgl-proof.png` 由开发机的测试页生成，不随公开仓库分发。）

截图里的图案：

| 区域 | 内容 | 期望 |
|---|---|---|
| 左 | 红色三角形 | 2x1 红/蓝贴图 + nearest，取 texel 0 |
| 右 | 蓝色三角形 | 同一贴图、同一 blend → 与左三角**合并成 1 次 draw** |
| 下 | 绿色 quad | 第二张贴图 → 第 2 次 draw |
| 面板 | stats 文本 | `drawCalls=2 triangles=4 frameCostMs=…` |

#### 手动复现

```powershell
cd engine
node test/serve.mjs
# 浏览器打开 http://127.0.0.1:8787/test/webgl-browser.html
```

#### 没有可用的真实 GPU 时

Chrome 128+ 需要显式允许 SwiftShader：

```powershell
chrome --headless=new --enable-unsafe-swiftshader `
  --use-gl=angle --use-angle=swiftshader `
  --window-size=760,640 `
  --screenshot=engine\assets\webgl-proof.png `
  http://127.0.0.1:8787/test/webgl-browser.html
```

（`--screenshot` 只负责截图；stats 断言仍建议走 `--browser` 的 CDP 流程。）

### 7.4 真实 GL：模板遮罩 + 混合模式（`test/webgl-mask.mjs --browser`）

```powershell
& 'C:\Program Files\Huawei\DevEco Studio\tools\node\node.exe' test/webgl-mask.mjs --browser
```

mock 只能证明「调了哪些 GL 函数」，**不能**证明模板缓冲里真的按 `EQUAL` 裁掉了像素。
所以 `test/webgl-mask-browser.html` 用真 GPU（或 SwiftShader）画一组已知图案，截图后由 node
解码 PNG 逐像素断言（`assets/stencil-proof.png`）：

（验证截图 `assets/stencil-proof.png` 由开发机的测试页生成，不随公开仓库分发。）

| 区域 | 内容 | 像素断言 |
|---|---|---|
| 左上 | 圆 + 1 个矩形遮罩 | 圆内遮罩内 = 红；圆内遮罩外 = **背景色**（被模板裁掉）；遮罩左缘仍是红（不是整块没画） |
| 中上 | 圆 + 2 个矩形遮罩 | 交集区 = 绿；只在遮罩 A 内 = 背景；只在遮罩 B 内 = 背景 |
| 右上 | 无遮罩对照圆 | 整圆都在（模板测试不泄漏到别的 drawable） |
| 左下 | 两块 90 灰 `additive` 叠加 | 单块 ≈ 背景+90；重叠 > 单块 + 50（加算生效） |
| 右下 | 白底 + 红色 `multiply` | 白底浅色；重叠区 G/B 明显变暗（正片叠底生效） |

当前结果：**mock + 真实 GL 共 297 条断言全绿**，截图 640×640（含面板 stats：
`drawCalls=9 runCount=6 maskRuns=2 maskDraws=3 stencilClears=1 vertices=178`）。
手动复现：`node test/serve.mjs` 后打开
`http://127.0.0.1:8787/test/webgl-mask-browser.html`。

### 7.5 真实 GL：真模型 A/B（Hiyori 闭眼 / xya 多遮罩并集）

```powershell
# 一个页面对比两种状态（不用脚本也能眼看）
node test/serve.mjs
# 遮罩开（正确）：  http://127.0.0.1:8787/test/live2d-webgl.html?masks=1&mouth=1&eye=0.05
# 遮罩关（复现错误）：http://127.0.0.1:8787/test/live2d-webgl.html?masks=0&mouth=1&eye=0.05
```

`test/live2d-webgl.html` 用**真 Cubism Core + 真 Hiyori + 真 WebGL 渲染器**渲染，页面把
`renderer.stats / adapter.renderStats` 写进 `window.__PROOF__`；`test/webgl-mask.mjs --browser`
会把两种状态各截一张图，在 **node 侧逐像素对比画布区域**（不含底部面板文字）：

| 断言 | 实测 |
|---|---|
| 遮罩开：可见 drawable 全提交、`masked = 8`、`maskRuns = 8`、`maskDraws = 8`、`stencilClears = 8` | ✔ |
| 遮罩开：`drawCalls = runCount + maskDraws` | ✔ |
| 遮罩关：`maskRuns = 0`、`masked = 0`（复现"没有模板遮罩"的面画） | ✔ |
| 两次渲染的差异像素 | `differ ≈ 615`（其中 481 个是「实色替换」级差异），集中在**眼部** |

xya（多遮罩并集）的 A/B 也在同一脚本里断言（§14）：眼球组 `masks=[26,37]` 是**左眼/右眼**两个
不相交的源，用交集语义会把瞳孔整块裁掉（眼睛发白），并集语义下 34 段遮罩 / 45 次遮罩源 draw
全部正常出图。存证截图：`assets/stencil-xya-eyes.png`（左=遮罩开，右=遮罩关）与
`assets/stencil-hk416-blink.png`（闭眼时开/关对比：关遮罩会看到虹膜从眼皮上方溢出）。

闭眼姿态（`eye=0.05`）下差异肉眼可辨：遮罩开时是正常的闭眼；遮罩关时 Hiyori 的
**眼球/虹膜从眼皮上方溢出**（ArtMesh9~16 被 ArtMesh36/37 裁掉的那几块）—— 正是用户反馈的
"脸部图层错误"。睁眼姿态（`eye=1`）时这 8 块完全落在遮罩源内部，开关遮罩看不出差别，
所以 A/B 必须用闭眼/眯眼姿态做。

---

## 8. 移动端调参建议（ArkWeb / 麒麟）

### 8.1 分辨率与 dpr

| 设备 | 建议 dpr 上限 | 说明 |
|---|---|---|
| 高端旗舰（Mali-G7xx/G8xx 及以上） | 2.0 | 先 `min(devicePixelRatio, 2)`，再按帧成本下调 |
| 中端（Mali-G5x/G6x） | 1.5 | 角色通常占屏幕一部分，1.5 已足够 |
| 低端/省电模式 | 1.25 或 1.0 | 优先保帧率与发热 |

```js
const dpr = Math.min(window.devicePixelRatio || 1, isLowEnd ? 1.25 : 2);
renderer.resize(cssW, cssH, dpr);
```

自适应策略：每 2 秒看一次 `engine.stats.avgMs` / 设备 fps；连续超预算
（`engine.budgetMs`）就把 dpr 降一档，稳定 5 秒后再尝试升一档（带滞后，避免抖动）。

### 8.2 idle 降帧与不可见跳过

- 页面隐藏 / `document.hidden` / 角色滚出视口：`renderer.setVisible(false)`，
  或在引擎层停 rAF；不要每帧画一个看不见的角色。
- 静态待机（无参数变化）：把 60fps 降到 30fps 甚至 15fps；口型/眨眼等参数变化时
  再临时恢复 60fps。
- 推荐用 `IntersectionObserver` 监听 canvas：

```js
new IntersectionObserver(([entry]) => {
  renderer.setVisible(entry.isIntersecting && !document.hidden);
}).observe(canvas);
```

### 8.3 批处理与图集

- **把多张小图合并进一张图集**：这是把 `drawCalls` 从「按纹理 run 数」进一步压到 1～2
  的最有效办法；
- 同一图集内的 drawable 如果绘制顺序允许，连续提交，不要跨纹理来回切；
- 纹理数量控制在个位数，避免每帧 `bindTexture` 切换。

### 8.4 显存与上传

- 2x 图集 + 4 字节/像素：1024×1024 ≈ 4MB，2048×2048 ≈ 16MB。低端机建议单图集
  ≤2048²，总纹理预算 ≤64MB；
- 不要每帧 `texImage2D`；换装用**预注册的多套纹理记录**切换，而不是重建；
- 位置流每帧上传量 = 顶点数 × 8 字节。3366 三角形约 2000～7000 顶点，
  即每帧 ~16～56KB，可接受；如果顶点继续增长，优先做**按 mesh 脏区上传**（见 §10）。

### 8.5 其他

- 单帧顶点数保持 <65535；超过就拆网格/图集；
- 避免每帧调用 `getError/finish/readPixels`（已在渲染器内杜绝，集成代码也不要加）；
- 不要把 `renderer.stats` 的读取放在热循环里（它是一次普通对象读取，但别每帧
  拼字符串/打日志）；
- 低端机先关 `antialias`（已关）和 mipmap（已关）；不要为了「锐利」开 MSAA。

---

## 9. 性能账本

| 项 | Canvas2D 旧路径 | WebGL 核心 | 证据 |
|---|---|---|---|
| 134 drawable 的绘制调用 | 134+（每 drawable 多次路径/图像调用） | **3**（模拟按 3 个纹理连续段） | `test/webgl.mjs` §5 |
| 3366 三角形 | 每个三角形一次 clip+drawImage | 3 次 `drawElements` | 同上 |
| 每帧位置上传 | — | 1 次 `bufferSubData` | `test/webgl.mjs` §6 |
| 稳态静态上传 | — | 0 | 同上 |
| 适配器 `submitMesh` CPU（mock，129 mesh/3438 三角形） | — | submit ≈ 0.008 ms/帧（含 NDC 换算） | `test/live2d-perf.mjs` §10、`test/bench-live2d.mjs` |
| 适配器 `submitMesh` CPU（真 Core + 真 Hiyori，134 mesh/3366 三角形，**含遮罩组包**） | — | submit ≈ 0.39 ms/帧（实现遮罩前 0.385，同一量级） | `test/bench-live2d.mjs` §1 |
| 模板遮罩的 draw call / clear 代价（Hiyori） | — | `drawElements` 7 → **16**（8 本体 + 8 遮罩源）、模板 clear **8 次/帧** | `test/webgl-mask.mjs` §11 |
| 同上（真模型 xya，34 段遮罩） | — | 45 次遮罩源 draw + 34 次模板 clear；帧成本仍 < 0.5ms（headless SwiftShader 也测不出明显差异） | `test/webgl-mask.mjs` §11/§14 |
| 模板遮罩的显存代价 | — | 每像素 +8 bit 模板；无额外 buffer（遮罩源复用同一套位置流/EBO） | `src/render/webgl.js` §3.5 |
| 验证页真实 GL | — | drawCalls=2 / triangles=4 / frameCostMs<0.1ms | `assets/webgl-proof.png` + `--browser` |
| 真实 GL 遮罩验证页 | — | drawCalls=9（6 本体 + 3 遮罩源）/ maskRuns=2 / vertices=178 | `assets/stencil-proof.png` + `test/webgl-mask.mjs --browser` |
| 真实设备 fps | Live2D 旧路径 ~20.6fps（50ms/帧） | **待真机测量**（本环境是 Windows + RTX 5070 Ti） | — |

> 在麒麟真机上跑之前，不要宣称具体 fps。这里能证明的是：**绘制路径从
> 「几千次 Canvas2D 裁剪/绘制」变成了「每帧 1 次位置上传 + 少量 drawElements」**，
> 结构上消除了旧路径的主要瓶颈。真机验证建议直接用 ArkWeb 打开
> `test/webgl-browser.html`（或把它接到真实 Live2D 模型），用 `engine.stats` 采样。

---

## 10. 已知限制与后续工作

| 限制 | 影响 | 计划 |
|---|---|---|
| 只合并**连续**同纹理/同混合的 run | 交错纹理时 draw call 不会降到纹理种类数 | 图集化 / 调用方安全预排序；或提供多区间合并扩展 |
| **每个带遮罩的 drawable 清一次模板缓冲** | Hiyori 8 次/帧、xya 34 次/帧（TBDR 上是一次 tile 级 clear）；换来正确性不依赖历史状态 | 需要更多段时改成离屏 alpha 遮罩纹理（官方 4.x 的做法：一次绘制 + 一次采样） |
| 带遮罩的 mesh 自成一个 run | Hiyori 的 `drawElements` 7 → 16 | 让同源遮罩的 drawable 相邻提交；或图集化 |
| 反向遮罩已实现但三个真模型都没用到 | 只用合成用例覆盖（负索引 / `csmIsInvertedMaskBit` 两条解码 + 模板位测试），没有真模型像素级验证 | 拿到带反向遮罩的 moc3 时补一条浏览器 A/B |
| 遮罩源拓扑变化会留孤儿 slot | 和本体记录同一套规则（换装/换网格时） | 提供 `invalidateMesh(id)` 统一回收 |
| `multiply` 是标准近似（`DST_COLOR, ONE_MINUS_SRC_ALPHA`） | 极端透明叠加与精确公式有差异 | 需要像素级精确时改用 shader 读 dst 或预乘预算 |
| 不支持 context restore 自动重建 | 丢失后需调用方重建渲染器 | 监听 `webglcontextrestored` 重建资源（TODO） |
| 同 `id` 的 UV/拓扑视为不变 | 换装/变形网格需换 id 或重建 | 提供 `invalidateMesh(id)` / 纹理更新 API |
| 单次顶点上限 65535（Uint16 索引） | 超大网格被丢弃 | 拆网格；WebGL2 可扩展 Uint32 索引 |
| 动态位置整段上传 | 部分 mesh 动画时仍上传整个已用区间（含遮罩源） | 按 mesh 脏区上传 / 多缓冲 |
| 没有 GPU timer query | `frameCostMs` 是 CPU 提交时间 | 可选集成 `EXT_disjoint_timer_query_webgl2`（调试构建） |
| 同 canvas 不能同时拿 2d/webgl | 单 canvas 必须按「先 createRenderer → 再 adapter.init({allowNo2d:true})」顺序；否则一方拿不到上下文 | 见 §6.5；也可用两个 canvas |
| Canvas2D 降级路径只有简单 `clip()` + over 混合 | 反向遮罩仍直接跳过、混合模式仍按 over 画 | WebGL 路径已完整（stencil + 4 种混合）；真机强制走 WebGL |
| Live2D 适配器已直连、**遮罩已消费**、尚未真机视觉验证 | 适配器侧 `submitMesh(renderer)` 已把遮罩源几何按同帧顶点传下去；mock + 真实 GL 均已验证 | 真机 ArkWeb/麒麟视觉验收（本任务按约束未改 App/未装机） |

---

## 11. 验收清单

```powershell
cd engine
# 1) mock GL：304 条断言
& 'C:\Program Files\Huawei\DevEco Studio\tools\node\node.exe' test/webgl.mjs

# 2) mock + 真实 GL + 截图：326 条断言，产出 assets/webgl-proof.png
& 'C:\Program Files\Huawei\DevEco Studio\tools\node\node.exe' test/webgl.mjs --browser

# 3) 既有测试不回归：146 条
& 'C:\Program Files\Huawei\DevEco Studio\tools\node\node.exe' test/headless.mjs

# 4) 适配器直连契约（perf-kirin/task-14）：279 条
& 'C:\Program Files\Huawei\DevEco Studio\tools\node\node.exe' test/live2d-perf.mjs

# 5) 模板遮罩 + 混合模式：mock 213 条断言（新增）
& 'C:\Program Files\Huawei\DevEco Studio\tools\node\node.exe' test/webgl-mask.mjs

# 6) 模板遮罩 + 混合模式：mock + 真实 GL 像素断言 297 条，产出 assets/stencil-proof.png
& 'C:\Program Files\Huawei\DevEco Studio\tools\node\node.exe' test/webgl-mask.mjs --browser

# 6b) 3D 深度缓冲 + 透明排序：mock（DEPTH_BITS=24）+ 真 PMX 夹具 + glTF 样例，124 条断言
& 'C:\Program Files\Huawei\DevEco Studio\tools\node\node.exe' test/webgl-depth.mjs

# 7) 其它回归：见 `_tools/verify-all.ps1`（12 个套件全绿）
& 'C:\Program Files\Huawei\DevEco Studio\tools\node\node.exe' test/live2d.mjs
& 'C:\Program Files\Huawei\DevEco Studio\tools\node\node.exe' test/headless.mjs
& 'C:\Program Files\Huawei\DevEco Studio\tools\node\node.exe' test/bench-live2d.mjs
```

- `assets/webgl-proof.png` 能直接看出真实 GL 渲染结果（红/蓝三角 + 绿 quad + stats 面板）；
- `assets/stencil-proof.png` 能直接看出**圆形被矩形遮罩裁掉**、两遮罩取交集、additive/multiply 生效；
- mock 测试全程 0 次 `getError/finish/readPixels`；
- 零第三方依赖（只用 node 内置模块 + 原生 WebGL）。
