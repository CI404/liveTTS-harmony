# glTF / GLB 运行时（自研 3D 后端）

> 代码：`src/adapters/gltf.js`（单文件、零第三方依赖）
> 测试：`test/gltf.mjs`（262 条断言，无头 node）
> 样例：`assets/gltf-sample/`（由 `make-gltf.mjs` **程序化生成**，无第三方资产）

## 1. 定位与许可口径

### 1.1 我们是什么

引擎的 **3D 后端**：把 glTF 2.0 / GLB 素材接进同一条参数总线（`src/core/parameter-bus.js`），
验证「accessor → 节点层级世界矩阵 → 蒙皮 → morph → 相机投影 → 逐三角填充」整条链路。

定位不是「生产级 3D 渲染器」：

- 没有 WebGL/WebGPU 时用 **Canvas2D 画家算法**（投影后逐三角填充 + 深度排序）把几何画出来；
- 目的首先是**可量化验证**（口型 morph weight 0→1 时顶点坐标必须有可测位移），其次才是肉眼可看；
- 正式应用应该用 WebGL 后端（本文 §7），这个适配器是链路验证 + 格式落地的地基。

为什么能自研：glTF 2.0 是 Khronos 的**开放规范**（规范文本公开；实现不需要购买运行时许可），
本文件不包含、不链接任何第三方 glTF 运行时（three.js / Babylon / gltf-transform 都没有），
格式知识来自公开规范。样例资产是本仓库 `make-gltf.mjs` 程序化生成的，不是下载的模型。

### 1.2 硬约束（与 `src/core/adapter.js` 一致）

| 约束 | 做法 |
|---|---|
| 构造函数零副作用 | node 里 `import` 不访问 DOM/canvas |
| `update(dt, params)` 只读参数快照 | 适配器**不写回**总线；所有驱动都只读 `params` |
| 加载失败抛明确错误 | 坏容器 / 坏 accessor / 缺外部 buffer / 必需压缩扩展 → `throw`（不静默白屏） |
| 运行期缺特性优雅降级 | 贴图 / PBR / 相机动画 / JOINTS_1 / 点线图元 → 跳过并计数，不崩 |
| 绝不把 NaN 流进画布 | 每个投影坐标进 canvas 前都验 `Number.isFinite`；退化三角形直接丢 |

## 2. 支持子集

图例：✅ 支持 · ⚠️ 降级 · ⏳ TODO · ❌ 明确报错 · ⏭ 不计划（不影响本后端目标）

### 2.1 文件形态

| 形态 | 状态 | 说明 |
|---|---|---|
| `.gltf`（JSON 文本/对象） | ✅ | `asset.version` 必须 `2.x`；1.0 直接报错 |
| buffer：data URI 内嵌 | ✅ | `data:application/octet-stream;base64,...` |
| buffer：外部 `.bin` | ✅ | 由调用方通过 `bundle.buffers` 提供；**适配器不自己 fetch** |
| `.glb`（二进制容器） | ✅ | magic `glTF`、version=2、chunk 0=JSON、chunk 1=BIN |
| 未知 GLB chunk | ✅ | 跳过并记 warning |
| GLB 截断 / chunk 越界 / 缺 JSON chunk | ❌ 明确报错 | 错误信息含期望/实际长度 |
| Draco (`KHR_draco_mesh_compression`) | ❌ 明确报错 | 压缩几何无法降级，需先离线解压 |
| meshopt (`EXT_meshopt_compression`) | ❌ 明确报错 | 同上 |
| `KHR_mesh_quantization` | ✅ | 整数 POSITION/NORMAL/TEXCOORD 会按 normalized 规则转 float |
| 只影响外观的 required 扩展 | ⚠️ | warning + 按基础材质降级（如 `KHR_materials_clearcoat`） |

### 2.2 accessor / bufferView

| 字段 | 状态 | 说明 |
|---|---|---|
| 全部 componentType（5120/5121/5122/5123/5125/5126） | ✅ | 小端读取 |
| SCALAR / VEC2 / VEC3 / VEC4 / MAT2 / MAT3 / MAT4 | ✅ | |
| `bufferView.byteStride`（交错） | ✅ | 样例的 POSITION/NORMAL 就是 stride=24 交错 |
| `normalized`（整数归一化） | ✅ | 有符号类型按 `max(v/max, -1)`，无符号按 `v/max` |
| `sparse`（稀疏覆盖） | ✅ | 索引/值越界会报错 |
| accessor 缺 `bufferView` | ✅ | 全 0（规范允许） |
| accessor 越界 / 非法 type / 未知 componentType | ❌ 明确报错 | |

### 2.3 网格图元

| 项目 | 状态 | 说明 |
|---|---|---|
| `POSITION` | ✅ | 必填；缺失 → 报错 |
| `NORMAL` | ✅ | 参与简易明暗；缺失时用三角面法线 |
| `TEXCOORD_0` | ✅ 解析 | 贴图是 TODO，暂不参与绘制 |
| `JOINTS_0` / `WEIGHTS_0` | ✅ | 单套蒙皮；权重内部归一化；全 0 权重按 100% joint 0 处理 |
| `JOINTS_1` / `WEIGHTS_1` | ⏳ TODO | 忽略并记 warning |
| `COLOR_0` | ⏳ TODO | 忽略并记 warning |
| `indices` | ✅ | UNSIGNED_BYTE/SHORT/INT；越界 → 报错 |
| mode 4（TRIANGLES） | ✅ | |
| mode 5（TRIANGLE_STRIP） | ✅ | 内部转三角（保持绕序） |
| mode 6（TRIANGLE_FAN） | ✅ | 内部转三角 |
| mode 0/1/2/3（点/线） | ⏭ | 不绘制、计数，不影响其它图元 |
| node 无索引（非 indexed） | ✅ | 顶点按顺序三三成三角 |

### 2.4 morph targets

| 项目 | 状态 | 说明 |
|---|---|---|
| target 的 `POSITION` 位移 | ✅ | 口型/眨眼核心；每个 target 独立 weight |
| target 的 `NORMAL` / `TANGENT` | ⏳ TODO | 只做位置，不做法线 |
| `mesh.weights` 默认值 | ✅ | |
| `node.weights` 覆盖 | ✅ | 优先于 `mesh.weights`（规范语义：node 覆盖 mesh） |
| 动画 `weights` 通道 | ✅ | 逐 target 线性插值 |
| 参数总线驱动 | ✅ | `mouthOpen`/`eyeBlink` → 名字含 `mouth`/`eye` 的 target，或按卡片声明 |
| 名字来源 | ✅ | `mesh.extras.targetNames`（样例即如此）；缺失时合成 `target0..N` |

### 2.5 蒙皮

| 项目 | 状态 | 说明 |
|---|---|---|
| `skins.joints` + 节点层级世界矩阵 | ✅ | 父先子后（内部拓扑排序，不信任 JSON 顺序） |
| `skins.inverseBindMatrices` | ✅ | `skinMatrix[j] = jointWorld[j] × IBM[j]` |
| 缺 IBM | ⚠️ | warning，按单位矩阵处理 |
| 权重混合 | ✅ | `Σ wᵢ · (skinMatrix[jᵢ] × p)`；权重先归一化 |
| 蒙皮网格节点自身变换 | ✅ | 按 glTF 规范**忽略**（`node.matrix/TRS` 不作用于蒙皮顶点） |
| 多套权重 / 双四元数 | ⏳ TODO | 只取 JOINTS_0/WEIGHTS_0 |

### 2.6 动画

| 通道 | 状态 | 插值 |
|---|---|---|
| `translation` | ✅ | LINEAR / STEP |
| `rotation`（四元数） | ✅ | LINEAR 用 **slerp**（不是直接 lerp），STEP |
| `scale` | ✅ | LINEAR / STEP |
| `weights` | ✅ | LINEAR / STEP，逐 target |
| `CUBICSPLINE` | ⚠️ 降级 | 取每段中间值按 LINEAR 播，记 warning（TODO：Hermite） |
| 时长/循环/倍速/seek | ✅ | `bundle.loop/speed/time`、`setAnimation()`、`seek()` |
| 多段动画 | ✅ | `bundle.animation` 选名字；未指定时播第一段；`null` = 明确不播 |
| 动画 `weights` 与参数绑定的优先级 | ✅ | 先动画、后参数绑定；总线值最后覆盖（口型优先） |

### 2.7 材质 / 场景 / 相机

| 项目 | 状态 | 说明 |
|---|---|---|
| `baseColorFactor` | ✅ | 纯色 + 按世界法线的简易 Lambert 明暗 |
| `alphaMode` OPAQUE/BLEND/MASK | ✅ | 无贴图时按 baseColorFactor.a 判断 |
| `doubleSided` | ✅ 记录 | 画家算法默认双面填充；背面剔除是实验选项 |
| `KHR_materials_unlit` | ✅ | 不做明暗 |
| `baseColorTexture` / PBR / 法线贴图 | ⏳ TODO | 只记录引用并计数（`missing.textures`），不取样 |
| `scenes` / 默认 scene | ✅ | 只渲染激活场景可达节点；无 scenes 时渲染全部 |
| glTF `camera` / 相机动画 | ⏳ TODO | 当前是固定自动取景（见 §4） |
| 节点层级环 / 多父级 / 非法 child 索引 | ⚠️ | 断环 + warning，绝不栈溢出 |

## 3. 口型 / 眨眼 / 视线：绑定约定

### 3.1 默认绑定（`DEFAULT_BINDINGS`）

| 总线参数 | 默认目标 | 作用 | 值域映射 |
|---|---|---|---|
| `mouthOpen` | morph target 名含 `mouth` / `jaw` / `lip` / `口` / `嘴` | morph weight | `0 → 0`，`1 → 1` |
| `eyeBlink` | morph target 名含 `eye` / `blink` / `lid` / `closed` / `眼` | morph weight（闭眼） | 总线是**睁眼程度**：`1 → 0`，`0 → 1` |
| `lookX` | 节点名含 `head` / `neck` / `root` / `spine` | 绕节点局部 **Y** 轴旋转 | `-15° → +15°` |
| `lookY` | 同上 | 绕节点局部 **X** 轴旋转 | `+10° → -10°`（总线 +1 = 向下看） |

- `lookX/lookY` 的 -1..1 先归一化成 `(v+1)/2`，再 `lerp(from, to)`；
- 目标节点优先选**皮肤 joint**（旋转才真正影响蒙皮顶点），其次选有子节点的分支；
- 名字对不上时不报错：记进 `getInfo().missing.params`，运行期静默跳过。

### 3.2 卡片/配置怎么声明 `params`

`bundle.params` 覆盖默认绑定（逐字段浅合并），示例：

```js
await adapter.load({
  source: gltfText,
  animation: 'idle',
  params: {
    // 按名字（包含匹配，忽略大小写/下划线/空格）
    mouthOpen: { target: 'mouth_open', from: 0, to: 1.2 },
    // 按 mesh + target 索引（最精确；模型 target 名不可靠时用这个）
    eyeBlink: { mesh: 'Face', index: 1 },
    // 视线：显式指定节点与轴
    lookX: { bone: 'head', axis: 'y', from: -20, to: 20 },
    lookY: { bone: 'head', axis: 'x', from: 8, to: -8 },
  },
});
```

| 字段 | 作用 |
|---|---|
| `target` | morph target 名字（包含匹配） |
| `mesh` | 限定 mesh（名字包含匹配，或索引数字） |
| `index` | 直接指定 target 索引（给了它就不再按名字匹配） |
| `names` | 覆盖启发式名字列表 |
| `from` / `to` | 总线归一化到 t∈[0,1] 后的两端值（morph 是 weight，旋转是角度） |
| `bone` / `node` | 旋转绑定目标节点名（大小写不敏感，支持包含匹配） |
| `axis` | 旋转轴 `x` / `y` / `z`（默认 `y`） |
| `kind` | `morph` / `nodeRotation` / `none`（可选，一般不用写） |

### 3.3 怎么确认口型真的生效（可量化）

「口型」在这个后端里不做像素判断，直接查**顶点坐标**：

```js
await adapter.load({ source: gltfText, animation: null });
adapter.update(0, { mouthOpen: 0 });
const p0 = adapter.computeVertexPositions('FaceMesh', 0); // 世界坐标（已含蒙皮）

adapter.update(0, { mouthOpen: 1 });
const p1 = adapter.computeVertexPositions('FaceMesh', 0);

adapter.getMorphWeights('FaceMesh'); // 例如 [1, 0] → mouth_open=1
p1[1] - p0[1];                       // 样例里 = -0.5（顶点被拉下去，张嘴）
```

`test/gltf.mjs` 里写死了这些可测量值（不是「看起来变了」）：

- `mouth_open` weight `0 → 0.5 → 1` 时，样例 v0 的 y 位移是 `0 → -0.25 → -0.5`（单调、线性、可量化）；
- v1 位移 `-0.6`，上半顶点 v2/v3 位移 `0`（证明 target 只作用于目标顶点）；
- `eyeBlink` 1→0 时，`eye_blink` weight `0 → 1`，v2 的 y 位移 `-0.25`；
- 蒙皮：动画 t=0.5 时 Jaw 转 20°，v0（100% Jaw 权重）的位置严格等于
  `Jaw 蒙皮矩阵 × morph 后顶点`（误差 < 1e-5），v2（100% Head 权重）同理；
- 画家算法：两个不同深度的三角形必须「远的先填充」，`fillStyle` 顺序与 `collectTriangles()` 一致。

## 4. 坐标与单位约定

- glTF 2.0 规范：**右手系、Y 轴向上、+Z 朝向观察者**（相机看向 -Z），单位**米**。
  本适配器不改模型坐标，原样计算。
- Canvas2D 的 y 轴向下，投影时统一翻转：`sx = cx + vx·k`，`sy = cy − vy·k`。
- 自动取景（没有 glTF 相机时）：
  - 用绑定姿势下所有顶点的世界 AABB → 中心 `center` 与包围球半径 `radius`；
  - 相机固定在 `center + (0,0,dist)`，看向 -Z；`dist = radius × distance`（默认 2.4）；
  - **弱透视**（默认）：`k = focal / depth`，`depth = dist − (z − center.z)`，
    `focal = fitFraction × min(w,h) × dist / radius`（默认 `fitFraction=0.44`，直径约占视口 88%）；
  - **正交**（`projection: 'orthographic'`）：`scale = fitFraction × min(w,h) / radius`，与深度无关；
  - 相机背后 / 太近（`depth <= near`）的点标记 `visible=false`，三角形直接跳过。
- 深度 = 相机空间距离；Canvas2D 路径按**三角形平均深度降序**（远 → 近）填充。
- **GPU 路径的前后关系**：`submitMesh` 里不再由 CPU 决定（见 §6.3「深度缓冲与透明排序」）——
  sink 有真深度缓冲时，每条 primitive 带**逐顶点 NDC z**（`z = (depth − dist) / (2·radius)`，
  夹到 ±0.999，近小远大）交给 `DEPTH_TEST + LESS`；`alphaMode = BLEND` 的 primitive 排最后、
  `depthMask(false)`。sink 没有深度缓冲时退回按平均深度整体排序的画家算法（行为与本文档此前一致）。
- 蒙皮网格：按规范忽略 mesh 节点自身变换，蒙皮空间 = 骨骼节点层级世界矩阵。
- 自动取景只在 `load` / `resize` 时重算；动画导致的位移不改变取景（避免画面抖动）。

## 5. 加载方式

适配器**不 fetch**：调用方把内容读好再给 `load(bundle)`（与 spine/inochi 一致）：

| 字段 | 含义 |
|---|---|
| `source` / `gltf` / `glb` / `json` / `bytes` | `.gltf` JSON 文本/对象，或 `.glb` 字节（自动识别 magic） |
| `bin` | 没有 uri 的 buffer #0（GLB 之外手测/合成用） |
| `buffers` | 外部 buffer：`{ 'sample.bin': Uint8Array }` / `Map` / 单个 `Uint8Array` |
| `params` | 覆盖默认绑定（见 §3.2） |
| `animation` | 动画名；`null` = 不播；省略 = 播第一段 |
| `loop` / `speed` / `time` | 循环 / 倍速 / 起始时间（秒） |
| `projection` | `'perspective'`（默认弱透视）或 `'orthographic'` |

```js
import fs from 'node:fs';
import { GltfAdapter } from '../src/adapters/gltf.js';

const adapter = new GltfAdapter({ background: '#101820' });
await adapter.init({ canvas, width: 400, height: 500, dpr: 1 });

// .gltf（内嵌 buffer）
await adapter.load({ source: fs.readFileSync('asset.gltf', 'utf8'), animation: 'idle' });

// .gltf + 外部 buffer（浏览器里由调用方 fetch 成 ArrayBuffer 后传入）
await adapter.load({
  source: gltfText,
  buffers: { 'asset.bin': binBytes },
  params: { mouthOpen: { target: 'mouth_open' } },
});

// .glb
await adapter.load({ glb: fs.readFileSync('asset.glb') });

// 每帧：引擎只读参数快照 → 适配器
engine.bus.set('mouthOpen', envelope);
```

浏览器里 `canvas` 用真实 `HTMLCanvasElement`；无头环境（node 测试）传 mock canvas 或
完全不传 canvas（纯逻辑播放，`render()` 安全 no-op）。

## 6. 样例资源与验证

### 6.1 `assets/gltf-sample/`

| 文件 | 内容 |
|---|---|
| `sample.gltf` | .gltf + data URI 内嵌 buffer（616 字节） |
| `sample-external.gltf` + `sample.bin` | .gltf + 外部 buffer 路径 |
| `sample.glb` | .glb 容器（JSON chunk + BIN chunk） |
| `make-gltf.mjs` | 生成全部样例的脚本（可复现，无随机数） |
| `README.md` | 资源结构、来源、重新生成步骤 |

样例内容：四边形（2 三角面）+ Head/Jaw 两根骨骼 + `mouth_open`/`eye_blink` 两个 morph target +
`idle` 动画（rotation/translation/scale STEP/weights）。所有内容**程序化自建**，
不下载任何第三方模型（依据 `docs/CONTENT-POLICY.md` §4）。

### 6.2 已做过的验证

```powershell
cd engine
node test/gltf.mjs      # 262 条断言全绿
node test/headless.mjs  # 146 条断言仍然全绿（未改动核心）
```

`test/gltf.mjs` 覆盖：GLB 容器（正常/坏魔数/坏版本/截断/缺 JSON/坏 JSON/未知 chunk/越界）、
.gltf 三种 buffer 形态、accessor（交错/normalized/sparse/越界）、节点层级（含环/多父级/非法 child）、
蒙皮（绑定姿势单位阵、Jaw 旋转后按权重混合、节点变换被忽略）、morph（0→1 顶点位移写死期望值）、
动画（LINEAR/slerp/STEP/weights/越界夹取/循环/seek）、画家算法（深度排序/fillStyle 顺序/dpr/背景/正交投影）、
契约（init/load/update/render/resize/dispose）与 Engine 集成（含自动眨眼驱动 morph）。

### 6.3 GPU 直连的深度缓冲与透明排序（`submitMesh`）

`adapter.submitMesh(renderer)` 走的是「一个 (node, primitive) 一块网格 + NDC 顶点」的直连路径，
前后关系分两条路（与 `src/adapters/pmx.js` **完全同一套口径**，实现与证据见
`docs/PMX_RUNTIME.md` §5.6 / `docs/WEBGL_RENDERER.md` §3.7）：

| sink 能力 | 不透明 primitive | 半透明（`alphaMode=BLEND`） | CPU 排序 |
|---|---|---|---|
| `capabilities.depth === true`（宿主用 `createRenderer({depth:true})`） | `depthTest:true` + 逐顶点 `depths`，**保持节点顺序** | 排最后、`transparent:true`（`depthMask(false)`）、桶内按平均深度远→近 | **不再按平均深度整体排序** |
| 其他（通用 sink / mock / `attrs.depth:false`） | 普通提交（不开 DEPTH_TEST） | 普通提交 | 整体按平均深度降序（画家算法，历史行为） |

- `MASK` 且 alpha<0.5 仍然整块跳过（GPU 路径没有 alpha test 的等价实现），不参与排序；
- `cmd.depth`（数值）保留为 **CPU 平均深度**（诊断/无深度 sink 的排序依据，也是历史字段）；
  开关是布尔 `cmd.depthTest` —— 渲染器只认布尔 `true`，数值永远不会被当成开关；
- 几何/三角形数不因深度模式改变：`sample.gltf` 两种模式下块数与三角形数一致
  （`test/webgl-depth.mjs` §10 断言）。

## 7. 性能说明（Canvas2D 画家算法仅用于验证）

- 每帧流程：求值动画 → 世界矩阵 → morph/蒙皮顶点 → 投影 → 三角形排序 → 逐三角 `beginPath/fill`；
- 排序是 `O(n log n)`，填充是「一个三角形一次 `fill`」——**没有批处理、没有贴图、没有 GPU**；
- 每帧会为顶点数组和三角形列表分配临时对象（验证优先，没做对象池）；
- 默认 `maxTriangles = 60000`，超出部分丢弃并计数（`stats.droppedTriangles`），避免卡死；
- 经验值：≤ 几千三角形在桌面浏览器还能接受；真实角色（几万三角形 + 贴图）必须上 WebGL。

正式 3D 后端建议：保留本文件的**解析 / 蒙皮 / morph / 动画**部分（它们是纯数据，可直接复用），
把渲染换成 WebGL（顶点着色器做 skinning，morph 用 attribute 混合，画家算法换成深度缓冲）。
> ✅ 上述 WebGL 路径**已经落地**（`adapter.submitMesh(renderer)` + `src/render/webgl.js`），
> 深度缓冲见 §6.3；本文档 §7 的性能数字描述的是**仅供验证的 Canvas2D 路径**。
本文件里的 `_meshes`（预解析后的顶点数组）与 `computeVertexPositions()` 就是给未来 WebGL 后端的现成输入。

## 8. 已知差异 / TODO（按优先级）

| # | 项 | 影响 | 计划 |
|---|---|---|---|
| 1 | 贴图（baseColor/normal/emissive）不取样 | 只有纯色，看不到角色皮肤贴图 | WebGL 后端或离屏贴图 |
| 2 | PBR（metallic/roughness/IBL）只记录不参与 | 明暗是简易 Lambert | WebGL 后端 |
| 3 | `CUBICSPLINE` 降级 LINEAR | 曲线动画节奏偏硬 | M4 实现 Hermite |
| 4 | glTF 相机 / 相机动画不读 | 固定自动取景 | 可选：相机节点 + 动画通道 |
| 5 | morph 只做 POSITION（NORMAL/TANGENT 忽略） | 极端表情下明暗不随形变 | 低优先 |
| 6 | 只支持 JOINTS_0/WEIGHTS_0 | 4 骨以上权重的模型会丢影响 | 按需加 JOINTS_1 |
| 7 | `COLOR_0` 顶点色忽略 | 顶点色模型颜色不对 | 低优先 |
| 8 | 节点负缩放/镜像分解是近似 | 镜像节点旋转可能不准 | 需实测修正 |
| 9 | 每帧顶点/三角形分配 | 大模型 GC 压力 | 对象池 |
| 10 | 无背面剔除默认（画家算法双面画） | 封闭模型多画一半三角形 | `cull: true` 实验选项 |
| 11 | 动画 `weights` 通道按节点求值 | 同 mesh 多实例时参数绑定会同时作用到所有实例 | 与 glTF 语义一致（weight 属于 mesh），暂不区分 |
| 12 | 没有蒙皮包围盒/视锥剔除 | 全部三角形都进排序 | 大模型需要 |
| 13 | GPU 路径没有 alpha test：`alphaMode=MASK` 且 alpha<0.5 的 primitive **整块跳过** | 叶片/发丝这类贴图镂空模型会缺块 | 着色器加 `discard`（Mali 上会让 TBDR 的 hidden-surface removal 失效，需 A/B） |
| 14 | 半透明 primitive **之间**的相对顺序仍按平均深度（渲染器只保证「全部半透明在不透明之后」） | 两个半透明块互相重叠时可能错序 | 需要时做 OIT / 逐三角形排序 |

## 9. 和其他后端的关系

| 后端 | 口型机制 | 能力位 |
|---|---|---|
| `static.js` | 切嘴部图层 | `TEXTURE_SWAP` |
| `inochi.js` | 参数 → 网格变形 | `MESH` |
| `spine.js` | 骨骼缩放/换图 | `TEXTURE_SWAP` |
| `live2d.js` | Core 参数 → drawable 顶点 | `MESH \| TEXTURE_SWAP` |
| **`gltf.js`** | **morph target weight** | **`MESH \| MORPH`** |

参数总线不变，换后端不改业务代码（见 `docs/DESIGN.md` §5）。
