# 引擎文档索引

| 文档 | 内容 |
|---|---|
| [`DESIGN.md`](DESIGN.md) | 架构总览、参数总线与模块职责 |
| [`CONTENT-POLICY.md`](CONTENT-POLICY.md) | 内容与运行时责任边界（不内置素材、不逆向 Live2D Core 等） |
| [`LIVE2D_RUNTIME.md`](LIVE2D_RUNTIME.md) | Live2D 后端：Core 加载、参数映射、遮罩、待机、情绪 |
| [`WEBGL_RENDERER.md`](WEBGL_RENDERER.md) | WebGL2 渲染器实现与验证方法 |
| [`RENDERER_SPEC.md`](RENDERER_SPEC.md) | 渲染器规格/验收判据（完整版，同时置于仓库根 `docs/`） |
| [`PMX_RUNTIME.md`](PMX_RUNTIME.md) | PMX/MMD 3D 后端：解析、蒙皮、物理、IK、表情、待机（完整版，同时置于仓库根 `docs/`） |
| [`GLTF_RUNTIME.md`](GLTF_RUNTIME.md) | glTF / GLB 后端 |
| [`GPU_BACKENDS.md`](GPU_BACKENDS.md) | GPU 适配与直连提交 |
| [`INOCHI_FORMAT.md`](INOCHI_FORMAT.md) | Inochi2D INP1 容器格式笔记 |

## 约定

- 文档中的 `<local-workdir>` 表示开发机本地目录（`_scratch` 等，未随仓库提供）；`_fixtures/` 与 `assets/` 是自备夹具目录（`.gitignore` 排除）。
- 这些文档是开发期记录的整理版，部分链接指向未随仓库分发的内部 QA/证据文件；当前可执行入口见仓库根 README 与 [`../test/README.md`](../test/README.md)。
- 文档中的部分验证数字/日期为当时的实测记录，开源整理时未重新运行。
- Live2D Cubism Core 与 Framework 为专有组件，需从 Live2D 官方 SDK 自行获取并遵守其许可（见 [`../../THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md)）。
