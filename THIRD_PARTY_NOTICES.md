# Third-Party Notices

LiveTTS for HarmonyOS 的源代码以 **Apache-2.0** 发布（见 [`LICENSE`](LICENSE)）。本文件列出仓库中或构建/运行时用到的第三方组件、数据与许可。
**Live2D Cubism Core 不属于本项目，也不在 Apache-2.0 的授权范围内**（见第 2 节）。

## 1. 随仓库/应用分发的第三方组件与数据

### 1.1 PixiJS 7.4.2

- 文件：`entry/src/main/resources/rawfile/web/lib/pixi.min.js`（原样保留，MIT）。
- 许可：MIT，Copyright (c) 2013-2023 Mathew Groves, Chad Engler。
- 上游：<https://github.com/pixijs/pixijs>（v7.4.2 的 LICENSE）。

### 1.2 llama.cpp / ggml

- 文件：`entry/src/main/cpp/llama/include/*.h`（上游头文件）与 `entry/src/main/cpp/libs/arm64-v8a/libllama.a`、`libggml*.a`（交叉编译的 OHOS arm64 静态库）。
- 许可：MIT，Copyright (c) 2023-2026 The ggml authors。
- 上游：<https://github.com/ggml-org/llama.cpp>（许可证文本：<https://github.com/ggml-org/llama.cpp/blob/master/LICENSE>）。
- 说明：仓库不包含 llama.cpp 的完整源码；`entry/src/main/cpp/napi_init.cpp` 是本项目自有的 NAPI 绑定（Apache-2.0）。
  静态库为预编译产物，来源与重建方式见 `entry/src/main/cpp/CMakeLists.txt` 顶部注释；如需审计可自行从上游交叉编译。

### 1.3 hllama 0.0.2（OHPM 依赖）

- 依赖声明：`entry/oh-package.json5` 中的 `"hllama": "^0.0.2"`；由 ohpm 安装，不直接存放在本仓库（`oh_modules/` 被忽略）。
- 许可：MIT，Copyright (c) 2024, Small Grass Forest[田梓萱]。
- 包页面：<https://ohpm.openharmony.cn/#/cn/detail/hllama>。
- 说明：应用当前的本地 LLM 推理通过自有的 `libllama_ohos.so`（llama.cpp NAPI）完成；`hllama` 仍作为依赖被安装/打包，其许可如上。

### 1.4 G2P 词典数据与构建工具

应用随包分发两份由开放许可词典生成的紧凑 JSON（`entry/src/main/resources/rawfile/g2p/ja_dict.json`、`zh_dict.json`）。
许可原文随应用放在 `entry/src/main/resources/rawfile/g2p/licenses/`：

| 组件 / 数据 | 用途 | 许可与版权摘要 | 许可原文（仓库内） |
|---|---|---|---|
| Open JTalk 辞書（NAIST-jdic / UniDic-csj 派生数据，经 pyopenjtalk-plus v0.4.1-post10 的 CSV） | 日语词典数据来源 | BSD 风格；© 2009 Nara Institute of Science and Technology；UniDic © 2011-2017 The UniDic Consortium；Open JTalk © 2008-2016 Nagoya Institute of Technology | `entry/src/main/resources/rawfile/g2p/licenses/OpenJTalk-NAIST-jdic-COPYING.txt` |
| jpreprocess/naist-jdic（仅用 cost 做排序参考） | 日语词条排序 | 同上 BSD 风格（COPYING 含 NAIST / UniDic / Open JTalk 段） | `entry/src/main/resources/rawfile/g2p/licenses/jpreprocess-naist-jdic-COPYING.txt` |
| pyopenjtalk-plus v0.4.1-post10 | 构建期词典 CSV 来源 | MIT，© 2018 Ryuichi Yamamoto | `entry/src/main/resources/rawfile/g2p/licenses/pyopenjtalk-plus-LICENSE.md` |
| pypinyin 0.48.0 | 构建期生成拼音 | MIT，© 2016 mozillazg | `entry/src/main/resources/rawfile/g2p/licenses/pypinyin-LICENSE.txt` |
| jieba 0.42.1 | 构建期词表/词频裁剪 | MIT，© 2013 Sun Junyi | `entry/src/main/resources/rawfile/g2p/licenses/jieba-LICENSE.txt` |

- 分发的 `ja_dict.json` / `zh_dict.json` 是**转换后的紧凑数据**，不是上述项目的源代码；重建脚本见 `_tools/g2p/`。
- 中文符号表约定参考社区 `vits_chinese` 的公开音素符号命名；仅测试夹具使用，不复制其代码/数据。
- `entry/src/main/resources/rawfile/tts/*.json`（`accent_dict.json`、`hanji_dict.json`、`kana_phoneme.json`，合计约 25 KB）是应用早期保留的辅助发音表，随应用构建打包；开发期记录未逐项标明其许可归属，如有遗漏或异议请通过 GitHub Issues 联系以便补充或移除。

### 1.5 系统组件

- **MindSpore Lite**（`@kit.MindSporeLiteKit`）：HarmonyOS 系统提供的端侧推理框架，用于本地 VITS 语音推理；Apache-2.0（Huawei）。它不是以源码形式保存在本仓库中的第三方库。
- HarmonyOS / OpenHarmony 的 ArkTS、ArkUI、ArkWeb、Audio、HUKS 等系统 Kit 按各自 SDK 条款由系统提供，不在此逐项列出。

## 2. 不随本仓库分发的组件

### 2.1 Live2D Cubism Core / Cubism 4 Framework（专有）

- **本仓库不包含** `live2dcubismcore*.js`、`cubism4.min.js` 或任何 Live2D Core 二进制/源码；`.gitignore` 已排除这些文件。
- 如需运行 Live2D 角色，请从 Live2D 官方 SDK 获取兼容的 Cubism Core 并遵守 **Live2D Proprietary Software License Agreement** 及 SDK 条款：
  <https://www.live2d.com/en/sdk/download/web/>。
- 本项目的 Apache-2.0 **不适用于** Live2D Cubism Core。Live2D 是 Live2D Inc. 的商标；本项目与 Live2D Inc. 无关联，也未获其背书。
- **GitHub Releases 中由维护者构建的 unsigned HAP 是 `cloud` 形态，该构建产物内置了自备的 Core 与 Cubism 4 Framework 文件**；
  下载/使用该 HAP 不改变 Live2D Core 的授权条件，使用者/再分发者需自行确认符合 Live2D 条款。

## 3. 不包含的角色素材、模型与数据

角色卡（`.lcard`）、Live2D/PMX 模型与贴图、VMD 动作、GGUF 语言模型、`.ms` 语音模型、`.wav` 音频等未被本仓库包含；
测试脚本中提到/读取的私有夹具也不随仓库分发。使用任何第三方素材前请自行确认其许可。

## 4. MIT License（适用于 PixiJS、llama.cpp/ggml、hllama、pyopenjtalk-plus、pypinyin、jieba）

各组件版权归其各自版权持有人所有（见上文章节）；以下为 MIT 许可原文：

```text
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

BSD 风格许可的完整条款与免责声明见 `entry/src/main/resources/rawfile/g2p/licenses/` 中对应的 COPYING 文件（随包分发）。

## 5. 参考的开放规范

引擎实现对以下公开格式/规范的独立实现，不包含其官方运行时或 SDK 代码：
Live2D Cubism 模型格式（通过官方 Core 驱动）、MMD / PMX / VMD、glTF 2.0、Spine JSON、Inochi2D INP1。
相关规范与来源链接见 `engine/docs/` 各后端文档。
