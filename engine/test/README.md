# 自研引擎 · 测试说明（M1）

本目录是 `engine` 的验证层：**无头测试负责「跑通」**，浏览器测试页负责「看得见」。
全部零第三方依赖（没有 npm / jsdom / 打包器），只用 node 内置模块 + 浏览器原生 API。

## 怎么跑

```powershell
cd engine

# 1) 语法检查（适配器）
node --check src/adapters/static.js

# 2) 无头测试：不需要浏览器，逐条打印断言
node test/headless.mjs

# 3) 本地服务器 + 浏览器可视化
node test/serve.mjs
# 打开 http://127.0.0.1:8787/        （自动落到 test/index.html）
```

node 用 PATH 里的 `node` 即可（建议 v20+；DevEco Studio 自带的 Node 也可以）。

`headless.mjs` 全绿时最后一行是：

```
结果：146 通过 / 0 失败（共 146 条断言，耗时 ~140 ms）
全绿：ParameterBus → Engine → StaticAdapter 链路在无头环境成立 ✔
```

任何断言失败都会打印 `✘` 行并以退出码 1 结束（可直接进 CI）。

## 文件职责

| 文件 | 作用 |
|---|---|
| `../src/adapters/static.js` | `StaticAdapter`：零外部图片，纯 Canvas2D 程序化角色（13 个图层），参数驱动口型/眼睑/视线/情绪 |
| `headless.mjs` | node 无头冒烟：ParameterBus、Engine、StaticAdapter 三层共 146 条断言 |
| `serve.mjs` | 零依赖静态服务器（`node:http`），默认端口 8787，`.js` 以 `text/javascript` 返回 |
| `index.html` | 浏览器测试台：引擎 + StaticAdapter + 参数滑块 + 情绪下拉 + 模拟说话 + FPS/超预算帧 HUD |
| `webgl.mjs` | WebGL 渲染核心无头测试（304 条）：geometry / 批处理 / 上传节奏 / 零分配 / 降级；`--browser` 追加真实 GL 截图 |
| `webgl-mask.mjs` | **模板遮罩 + 混合模式**专项（mock 213 条）：模板调用序列 / 多遮罩并集 / 反向遮罩 / 每段清模板 / 零分配 / 降级 / 真 Core（Hiyori+xya+hk416）；`--browser` 追加像素级裁剪 + xya 眼球证明（297 条） |
| `webgl-depth.mjs` | **3D 深度缓冲 + 透明排序**专项（124 条）：mock 上下文的 `DEPTH_BITS=24` 档 + `test/webgl.mjs` 的「无深度入口」档对照；帧首 `clearDepth/depthMask` 顺序、不透明/半透明桶的 EBO 顺序、2D 路径零影响、模板共存、`project3DToNdc` 的逐顶点 z、PMX(HK416 只读夹具) 与 glTF 样例的适配器提交顺序 |
| `webgl-mask-browser.html` | 真实 GL 遮罩验证页：矩形遮罩裁圆、两遮罩交集、additive/multiply → `assets/stencil-proof.png` |
| `live2d-webgl.html` | 真模型 + 真 WebGL：Hiyori 经 `submitMesh(renderer)` 渲染；`?masks=0` 关遮罩 A/B、`?model=/cards/xya/live2d/xya.model3.json` 换 xya |
| `live2d.mjs` / `live2d-perf.mjs` / `bench-live2d.mjs` | Live2D 适配器功能 / 性能契约 / CPU 基准（83 / 279 / 37 条） |

## 无头测试覆盖了什么

1. **ParameterBus**
   - 默认值、上下限 clamp、NaN / 非数字归零；
   - 未知参数被忽略并计数（`unknownCount` / `lastUnknown`）；
   - 订阅收到 clamp 后的值、可取消、单个订阅者抛异常不影响其它订阅者；
   - `snapshot()` 复用同一对象（避免每帧 GC）且内容跟随更新；`setMany` / `reset`。
2. **Engine**（手动 `tick`，node 里没有 `requestAnimationFrame`）
   - `mount` / `loadAsset` 透传到 adapter；
   - 120 帧手动 tick 的 update/render 次数、`frames`、`dt ∈ (0,100]`；
   - `time` 严格单调且与 Σdt 一致；`+5s` 时间跳变 → `dt=100`，时钟回拨 → `dt=0`；
   - 自动眨眼：前 ~1.9s 睁眼，若干秒内 `eyeBlink` 下探到接近 0，之后恢复到 1；
   - `start()/stop()` 在 node 下回退 `setTimeout` 也能推进帧；`dispose` 调用 adapter。
3. **StaticAdapter**（mock canvas，无 DOM）
   - node 里可直接 `new`，`init(mock canvas)` → `load()` → 120 帧不抛错；
   - `getInfo()` 形状：`{ name:'static', loaded, caps: CAP.TEXTURE_SWAP }`；
   - 图层 ≥ 10 且含 backdrop/hairBack/neck/body/ears/head/blush/hairFront/brows/eyes/nose/mouth/ahoge；
   - `update` 精确收到总线值（`lastParams`），平滑状态收敛；mood 改变眉/嘴几何；
   - 渲染有真实绘制调用（>50 次/帧）、坐标全有限（mock 会记录 NaN/Infinity）；
   - `resize` 正确重设后备像素（width×dpr）；`dispose` 后 render 是安全 no-op；
   - node 里没有 `Image` 全局但渲染成功 → 证明不依赖外部图片。

mock canvas 是 `headless.mjs` 里的 ~70 行记录型 2D context：只统计方法调用、`dpr` 变换、
坐标是否为有限数，不做像素光栅化，也不引入 jsdom。

## 浏览器测试页

- 顶部 HUD：真实 FPS（按 rAF 回调频率测）、**超预算帧数**、总帧数、平均单帧耗时、适配器信息。
  > 注意：`engine.stats.fps` 是核心的「1000 / 单帧渲染耗时」，不是刷新率；页面另外测真实 FPS。
- 滑块直接写 `ParameterBus`：`mouthOpen` / `eyeBlink` / `lookX` / `lookY`；
- `mood` 下拉切换 neutral / happy / angry / sad（改眉形、嘴形、腮红）；
- 「模拟说话」用两个不同频率的正弦波驱动 `mouthOpen` 并置 `speaking=true`，再点一次停止；
- 鼠标在画布内移动可驱动视线，实时快照面板显示总线当前值；
- 自动眨眼由 `Engine` 内部调度（2.5~5.5s 一次、约 120ms），眨眼瞬间会短暂覆盖手动 `eyeBlink` 滑块，这是预期行为。

## 语义提醒（容易踩的坑）

- **`eyeBlink` 实际表示「睁眼程度」**：`1` = 完全睁开，`0` = 闭合。引擎眨眼时把它从 1 下探到 0 再回到 1，所以适配器不要再取反。
- 适配器只读快照，不写回总线；所有口型/视线/情绪都从 `params` 取。
- `init` 只准备资源，`load` 才置 `loaded=true`；`width/height` 是逻辑（CSS）像素，适配器负责 `canvas.width = width × dpr`。
- 服务器根路径 `/` 会直接返回 `test/index.html`，方便打开；其它路径相对项目根目录解析，且禁止越界访问。

## 夹具（不随仓库）

仓库**不包含**任何角色模型、Live2D Core、`.lcard` 角色卡或 MMD 模型/动作。部分套件自带合成夹具可独立运行
（`headless.mjs`、`gltf.mjs`、`spine.mjs`、`image.mjs`、`pmx.mjs` 合成段等）；以下套件还需要自备夹具：

| 测试 | 需要的夹具（默认位置相对 `engine/`） | 覆盖方式 |
|---|---|---|
| `live2d*.mjs`、`motion.mjs`、`live2d-idle*.mjs`、`webgl-mask.mjs` 真 Core 段 | `assets/live2d-core/live2dcubismcore.min.js`、`assets/live2d-hiyori/` | 自备 Core 与模型 |
| 同上（xya / hk416 / springfield 段） | `_fixtures/live2d/xya/live2d/xya.model3.json`、`_fixtures/live2d/hk416/live2d/hk416.model3.json`、`_fixtures/live2d/springfield/live2d/normal.model3.json` | 自备解包模型；不存在时多数段落跳过 |
| `motion.mjs`、`pmx-v3.mjs` | `_fixtures/cards/hk416_full.lcard`、`_fixtures/cards/hk416.lcard.zip`（可选）、`_fixtures/cards/pmx_{hk416,clukay,noelle}_v3.lcard` | `LIVETTS_CARDS` 可覆盖目录；`motion` / `pmx-v3` 缺卡会失败 |
| `pmx*.mjs`、`mmd-*.mjs`、`vmd.mjs`、`webgl-depth.mjs` 真实夹具段 | `_fixtures/mmd/人物/...`、`_fixtures/mmd/动作/...`（如 HK416 / Noelle / Haku 的 PMX 与 VMD） | 环境变量 `ZIYAN_PMX_FIXTURE`、`ZIYAN_MMD_DIR`、`ZIYAN_MMD_SDEF_FIXTURE`、`ZIYAN_NOELLE_FIXTURE`、`ZIYAN_HAKU_FIXTURE` 等；缺失时相关段落跳过或失败 |

- `_fixtures/` 与 `engine/assets/` 均被 `.gitignore` 排除，请自行准备；不要把无授权的第三方素材提交到仓库。
- `_tools/verify-all.ps1` 会依次运行所有套件并检查最少通过数；没有夹具时部分套件不达标属于预期。
- 浏览器真实 GL 段还需要本机 Chrome/Edge 或 `CHROME_PATH`。

## 已知边界

- 无头测试使用 mock canvas，验证「调用正确、数值合法、状态正确」，不验证最终像素；视觉验证用浏览器测试页。
- 自动眨眼有随机间隔，测试只断言「若干秒内出现 `eyeBlink < 1` 且能恢复」，不断言精确时间点。
- 本后端没有音频输入：`mouthOpen` 需由外部（未来接 VITS 包络）写入总线；页面里的「模拟说话」只是 UI 演示。
