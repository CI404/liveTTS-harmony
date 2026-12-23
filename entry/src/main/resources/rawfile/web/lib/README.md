# web/lib — 第三方运行时说明

| 文件 | 来源 / 许可 | 是否随仓库 |
|---|---|---|
| `pixi.min.js` | PixiJS v7.4.2，MIT（© 2013-2023 Mathew Groves, Chad Engler） | 是 |
| `live2dcubismcore.r5.min.js` | Live2D Cubism Core（专有，Live2D Proprietary Software License Agreement） | **否** |
| `live2dcubismcore.min.js` | 同上（旧页面兼容名） | **否** |
| `cubism4.min.js` | Live2D Cubism 4 Framework（专有，随 Live2D SDK 分发） | **否** |

## 自备 Live2D Core

本仓库**不包含** Live2D Cubism Core / Framework，`.gitignore` 已排除这些文件。构建 `cloud` 形态前：

1. 从 Live2D 官方 SDK（<https://www.live2d.com/en/sdk/download/web/>）获取兼容的文件；
2. 把 `live2dcubismcore.r5.min.js` 和 `cubism4.min.js` 放进本目录（`live2dcubismcore.min.js` 为可选兼容名）；
3. 按 `docs/BUILD_FLAVOR.md` 的说明构建。`local` 构建会在打包时临时移除它们，不会进入 `local` HAP。

这些文件的使用/再分发受 Live2D 的许可条款约束，**不属于**本项目的 Apache-2.0 许可范围。
