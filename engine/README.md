# 自研角色渲染引擎（ziyan-engine）

LiveTTS 的 2D / 3D 角色渲染引擎，独立于 App 放在 `engine/` 内，可单独跑 Node 测试与浏览器演示。
引擎**不内置任何角色素材或模型**：只提供解析、运动/表情驱动与渲染能力；导入资产的权利与许可由使用者自行负责。
Live2D 模型必须搭配用户自备的官方 **Cubism Core** 使用（本仓库不含 Core，也不实现 moc3 反编译/渲染器）。

## 目录

```text
engine/
├─ src/core/       参数总线（唯一真源）、适配器契约、帧循环与预算
├─ src/adapters/   static / image / spine / inochi / live2d / gltf / pmx(MMD) 后端
├─ src/render/     WebGL2 批处理、模板/图集遮罩、可选深度、描边、adapter-bridge
├─ src/anim/       动作/物理/姿态：motion3、physics3、pose3、VMD、MMD 物理/表情/待机等
├─ test/           Node 无头测试 + 浏览器可视化页（见 test/README.md）
├─ docs/           设计、责任边界、各后端规格
└─ _tools/         verify-all.ps1（套件清单与最少通过数）
```

## 运行

在 `engine` 目录下（Node 20+；零 npm 依赖）：

```powershell
node test/headless.mjs      # 自包含冒烟：ParameterBus → Engine → StaticAdapter
node test/serve.mjs         # 本地服务器；浏览器打开 http://127.0.0.1:8787
node test/gltf.mjs          # 其它合成夹具套件可单独运行

# 全量套件（需要自备夹具，见下）
powershell -NoProfile -ExecutionPolicy Bypass -File .\_tools\verify-all.ps1
```

### 测试夹具（不随仓库）

部分套件（`live2d*`、`motion`、`webgl-mask`、`pmx-v3` 等）需要以下**不随仓库分发**的夹具：

| 用途 | 默认位置（相对 `engine/`） | 环境变量覆盖 |
|---|---|---|
| Live2D Core | `assets/live2d-core/live2dcubismcore.min.js` | 见 `docs/LIVE2D_RUNTIME.md` |
| Live2D 模型 | `assets/live2d-hiyori/` 等 | 见 `test/README.md` |
| 解包模型（xya / hk416 / springfield） | `_fixtures/live2d/<name>/live2d/…model3.json` | —（改测试常量） |
| `.lcard` v3 卡 | `_fixtures/cards/`（如 `hk416_full.lcard`、`pmx_*_v3.lcard`） | `LIVETTS_CARDS` |
| MMD 模型/动作 | `_fixtures/mmd/人物/…`、`_fixtures/mmd/动作/…` | `ZIYAN_PMX_FIXTURE`、`ZIYAN_MMD_DIR`、`ZIYAN_MMD_SDEF_FIXTURE` 等 |

`_fixtures/` 与 `engine/assets/` 均被 `.gitignore` 排除。没有夹具时，相关套件会跳过部分用例或失败——这是预期行为。
夹具的布局与各测试自己的环境变量见 `test/README.md` 与对应测试文件头注释。

## 设计要点

- **参数总线是唯一真源**：口型、眨眼、视线、情绪等由 `ParameterBus` 统一驱动，后端只做「参数 → 自身机制」映射。
- **统一渲染契约**：各后端通过适配器向 WebGL2 渲染器提交网格/贴图；也支持 Canvas2D 降级与无头 mock。
- **格式覆盖**：Live2D（官方 Core）、PMX/MMD（解析、蒙皮、VMD、物理、表情、待机、SDEF/付与/IK）、
  glTF 2.0、Spine JSON 子集、Inochi2D INP1、image/static。
- **边界清晰**：`docs/CONTENT-POLICY.md` 说明不内置内容、不逆向 Live2D Core 等原则。

## 文档

- [`docs/DESIGN.md`](docs/DESIGN.md)：架构与参数总线
- [`docs/CONTENT-POLICY.md`](docs/CONTENT-POLICY.md)：内容与运行时责任边界
- [`docs/RENDERER_SPEC.md`](docs/RENDERER_SPEC.md)：WebGL 渲染器规格（Live2D 遮罩语义等）
- [`docs/LIVE2D_RUNTIME.md`](docs/LIVE2D_RUNTIME.md)：Live2D 后端与 Core 加载
- [`docs/PMX_RUNTIME.md`](docs/PMX_RUNTIME.md)：PMX/MMD 运行时
- [`docs/GLTF_RUNTIME.md`](docs/GLTF_RUNTIME.md)、[`docs/GPU_BACKENDS.md`](docs/GPU_BACKENDS.md)、[`docs/INOCHI_FORMAT.md`](docs/INOCHI_FORMAT.md)、[`docs/WEBGL_RENDERER.md`](docs/WEBGL_RENDERER.md)
