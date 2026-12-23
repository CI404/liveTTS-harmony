# 文档索引

本目录保留 8 篇核心设计/格式/架构文档。它们是开发期记录的整理版，部分章节仍带有当时的日期、验证数字与命令，
用于理解设计取舍与已知限制；当前可执行的构建入口以仓库根 [`README.md`](../README.md) 为准。

| 文档 | 内容 |
|---|---|
| [`LCARD_FORMAT.md`](LCARD_FORMAT.md) | `.lcard` v3 角色卡格式：manifest、人格、台词、语音/外观绑定与校验 |
| [`G2P_DICT.md`](G2P_DICT.md) | 日/中 G2P 词典的来源、裁剪、端侧规则与限制 |
| [`CLOUD_LLM.md`](CLOUD_LLM.md) | 云端对话（OpenAI 兼容端点）的架构、密钥存储、工具调用与隐私边界 |
| [`CLOUD_TOOLS.md`](CLOUD_TOOLS.md) | 联网工具（天气/时间/百科/汇率/算式/单位）的数据源、许可与隐私边界 |
| [`BUILD_FLAVOR.md`](BUILD_FLAVOR.md) | `local` / `cloud` 两种构建形态、签名、Live2D Core 处理与构建命令 |
| [`DUAL_TRACK.md`](DUAL_TRACK.md) | 一包两形态的分发边界与数据共享规则 |
| [`RENDERER_SPEC.md`](RENDERER_SPEC.md) | 自研 WebGL2 渲染器规格（批处理、遮罩、混合、Live2D 兼容语义等） |
| [`PMX_RUNTIME.md`](PMX_RUNTIME.md) | PMX/MMD 3D 运行时：解析、蒙皮、IK、物理、表情、待机与性能 |

引擎其余文档（`DESIGN.md`、`CONTENT-POLICY.md`、`LIVE2D_RUNTIME.md`、`WEBGL_RENDERER.md`、`GLTF_RUNTIME.md`、
`GPU_BACKENDS.md`、`INOCHI_FORMAT.md`）位于 [`engine/docs/`](../engine/docs/README.md)。

## 阅读约定

- `<local-workdir>`：开发机的本地临时工作目录（如 `_scratch`、`_evidence`），**不随仓库提供**，文中相关命令/路径只作历史说明。
- `<private-cards>`、`_fixtures/`、`engine/assets/`：需要自备、未随仓库分发的角色卡/模型/Core 夹具；布局见 [`engine/test/README.md`](../engine/test/README.md)。
- `<repo>`：本仓库根目录；`engine` 指 `engine/`；`_fixtures/mmd` 指 `engine/_fixtures/mmd/`。
- `<device>`：已验证/调试过的设备占位符，不是序列号。
- 文中可能提到 `verify-all-app.ps1`、`verify-build-flavor.ps1`、`verify-g2p-dict.mjs`、`DEVICE_QA_*`、`SINGLE_BUNDLE_*` 等
  开发期 QA 脚本与报告；它们依赖内部夹具/设备，**不随本仓库提供**。公开仓保留的脚本见 `_tools/` 与 `engine/_tools/`。
- 开源整理时移除了开发机绝对路径、设备序列号、证书/密码相关值、个人联系方式以及私有角色卡/日志的引用；文档中的历史数字未重新实测。
