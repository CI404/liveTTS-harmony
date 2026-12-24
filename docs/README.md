# 文档索引

公开仓库只保留面向使用者与贡献者的必要文档。本目录包含构建形态与角色卡格式两篇说明；引擎的开发者文档在
[`engine/docs/`](../engine/docs/README.md)。开发期的设计笔记、QA/RCA、设备证据、发布记录和交接文档**不随公开仓库分发**；
可执行的入口以仓库根 [`README.md`](../README.md)、`_tools/` 与源码为准。

> 2026-12-25：本仓库只维护并发行 GitHub 版（`cloud`，含 `INTERNET` 与可选联网）；`local` 仅作为代码中的构建形态保留，AppGallery 上架版不再维护。

| 文档 | 内容 |
|---|---|
| [`BUILD_FLAVOR.md`](BUILD_FLAVOR.md) | `local` / `cloud` 两种构建形态（仅发行 `cloud`）、签名、Live2D Core 处理与构建命令 |
| [`LCARD_FORMAT.md`](LCARD_FORMAT.md) | `.lcard` v3 角色卡格式：manifest、人格、台词、语音/外观绑定与校验 |
| [`engine/docs/README.md`](../engine/docs/README.md) | 引擎文档索引：架构、渲染器、Live2D / PMX / glTF / Spine 等后端 |

## 文档阅读约定

- `<local-workdir>`：开发机的本地临时工作目录（如 `_scratch`、`_evidence`），**不随仓库提供**，文中相关命令/路径只作历史说明。
- `<private-cards>`、`_fixtures/`、`engine/assets/`：需要自备、未随仓库分发的角色卡/模型/Core 夹具；布局见 [`engine/test/README.md`](../engine/test/README.md)。
- `<repo>`：本仓库根目录；`engine` 指 `engine/`；`_fixtures/mmd` 指 `engine/_fixtures/mmd/`。
- `<device>`：已验证/调试过的设备占位符，不是序列号。
- 文档中可能提到 `verify-all-app.ps1`、`verify-build-flavor.ps1`、`DEVICE_QA_*` 等开发期 QA 脚本与内部报告；它们依赖内部夹具/设备，**不随本仓库提供**。公开仓保留的脚本见 `_tools/` 与 `engine/_tools/`。
- 开源整理时移除了开发机绝对路径、设备序列号、证书/密码相关值、个人联系方式以及私有角色卡/日志的引用；文档中的历史数字未重新实测。
