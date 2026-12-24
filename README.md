# LiveTTS for HarmonyOS

> 本地优先的 HarmonyOS 角色陪伴应用：端侧 LLM + VITS 语音 + 自研 2D/3D 渲染引擎 + `.lcard` v3 角色卡。

> **维护状态（2026-12-25）**：只维护并发行 GitHub 版（`cloud`，含 `INTERNET` 与可选联网）；`local` 仅作为代码中的构建形态保留，AppGallery 上架版不再维护。

LiveTTS 让角色在手机上离线完成「对话 → 语音 → 口型/表情/动作」的完整链路。语言模型用 llama.cpp（C++ NAPI），
语音用 MindSpore Lite 运行 VITS，角色渲染由 [`engine/`](engine/)（Live2D / PMX(MMD) / glTF / Spine 等）完成；
角色素材以 `.lcard` v3 角色卡导入，可用 [CardStudio](https://github.com/CI404/liveTTS-cardstudio) 制作。
**本仓库不包含任何角色模型、模型权重、Live2D Cubism Core、证书或密码。**

当前版本：`2.0.1`（versionCode `2000001`），包名 `com.livetts.app`，源码许可 [Apache-2.0](LICENSE)。

## 两种形态（同一份源码）

| | 本地形态 `local`（默认） | GitHub 版 `cloud`（发行形态） |
|---|---|---|
| 网络权限 | 无 `INTERNET`，纯本地 | 有 `INTERNET`，可选联网 |
| 云端对话 / 联网工具 | 无入口、不可用 | 用户主动切到「联网模式」并同意后可用 |
| Live2D Core | 构建时剔除，不随 HAP 分发（运行时可由用户自备放入 `mods/`） | 构建前自备，构建时打包进 HAP |
| 分发 | 仅保留构建形态，不再发行 | GitHub Release / 侧载（唯一发行形态） |

两形态**同包名、同版本**，不能同机并存；同证书签名时互相覆盖安装并保留应用沙箱 `files/` 与公共目录
`Download/com.livetts.app`。目前只发行并维护 `cloud` 形态。

## 功能

- **本地对话**：端侧 LLM（GGUF；llama.cpp NAPI，异步生成、流式显示）；人格/系统提示；模型与线程可调。
- **云端对话（仅 cloud）**：OpenAI 兼容端点，用户自填 Base URL / 模型 / API Key；Key 优先存 HUKS，不写日志；失败可回落本地。
- **语音**：MindSpore Lite 跑 VITS（`vits-mobile/v1`，两段模型）；G2P 支持日语 50k 词典与中文拼音词典；
  语音输入为离线识别；合成与播放带口型同步。
- **陪伴**：长程记忆、角色状态（心情/好感度）、每日日记、主动关怀、自然语言提醒与系统提醒。
- **角色表现**：自研引擎；Live2D 遮罩与语义情绪/待机；PMX 3D 自然站姿、18 个待机动作与表情；VMD 动作、物理、IK、描边等。
- **联网工具（仅 cloud）**：天气、时间、百科、汇率、算式、单位换算；逐项开关与隐私确认，默认关闭。
- **合规与隐私**：隐私同意门、AI 生成内容标识、首次语音提示；已移除应用层温控/内存门控，不接管系统调度。

## 仓库结构

```text
├─ AppScope/                 应用级配置与图标
├─ entry/src/main/
│  ├─ ets/                   ArkTS 页面与服务（对话、语音、记忆、云端、Live2D 宿主等）
│  ├─ cpp/                   llama.cpp NAPI 绑定、NPU 探针、头文件与预编译静态库
│  ├─ resources/             G2P 词典/许可、法律文本、Web 引擎宿主与前端脚本
│  ├─ module.json5           local 形态清单（无 INTERNET，不再发行）
│  └─ module.cloud.json5     cloud 形态清单（多 INTERNET，发行形态）
├─ engine/                   自研角色渲染引擎：src/ test/ docs/ _tools/
├─ docs/                     面向贡献者的必要文档：角色卡格式、构建形态（内部设计/工作文档不随仓库分发）
├─ _tools/                   构建/签名脚本、G2P 词典构建工具
├─ hvigor/、hvigorfile.ts、build-profile.json5、oh-package*.json5
└─ README.md、LICENSE、THIRD_PARTY_NOTICES.md
```

## 环境

- **HarmonyOS SDK API 26**（`compatibleSdkVersion` / `targetSdkVersion` 均为 `26.0.0`）与 DevEco Studio（含 hvigor、Node、JDK、`hap-sign-tool`、`hdc`）。
- Windows + PowerShell（仓库脚本按 Windows 编写；默认假定 DevEco 安装在 `C:\Program Files\Huawei\DevEco Studio`，不同则改 `_tools/build.ps1` 顶部变量）。
- Node 20+（`engine/` 测试与引擎 bundle 构建）；重建 G2P 词典另需 Python 3.10+ 与依赖（见 [`_tools/g2p/README.md`](_tools/g2p/README.md)）。
- 可选：回归测试（Node 24+，使用 `stripTypeScriptTypes`）——在仓库根执行：
  - `node _tools/verify-playback-pcm.mjs`：语音播放分块/口型包络（对 8 种采样率的 80 组输入逐字节比对旧实现，并检查打断/flush/重播）。
  - `node _tools/verify-stability.mjs`：语音输入状态机、合成超时/并发播放、文件拷贝与人格模型原子导入、云端 SSE/货币/算式解析、卡片自动同步。
  - `node _tools/verify-card-tiles.mjs`：卡片列表展示快照、绑定读取次数与库同步索引。

## 构建

在仓库根目录执行（详细说明见 [`docs/BUILD_FLAVOR.md`](docs/BUILD_FLAVOR.md)）：

```powershell
# 1) 可选：校验/重建引擎单文件 bundle（改动 engine/src 后需要重建）
powershell -NoProfile -ExecutionPolicy Bypass -File .\_tools\build-engine.ps1 -Check
powershell -NoProfile -ExecutionPolicy Bypass -File .\_tools\build-engine.ps1

# 2) 签名准备（自备证书/密码；也可改用 DevEco 自动签名，见下）
$env:LIVETTS_KEY_PWD = '<你的密钥库密码>'

# 3) 构建（-NoInstall 只编译+签名，不连设备）
powershell -NoProfile -ExecutionPolicy Bypass -File .\_tools\build.ps1 -NoInstall -Flavor local
powershell -NoProfile -ExecutionPolicy Bypass -File .\_tools\build.ps1 -NoInstall -Flavor cloud
```

- **Live2D Core 自备**：仓库不含 Core。构建 `cloud` 前，从 Live2D 官方 SDK 取得 `live2dcubismcore.r5.min.js` 与
  `cubism4.min.js`，放到 `entry/src/main/resources/rawfile/web/lib/`（可选兼容名 `live2dcubismcore.min.js`）。
  `local` 构建会临时移出这些文件，不会打进 local 包。`.gitignore` 已排除它们；使用/再分发须遵守 Live2D 的许可条款。
- **签名**：仓库不含任何证书、Profile 或密码。`build.ps1` 默认读取自备的 `credentials/livetts.p12`、`credentials/livetts-debug.cer`、
  `credentials/LiveTTS-debugDebug.p7b`（`-ProfileFile` 可覆盖 p7b；key alias 默认 `livetts`，可用 `LIVETTS_KEY_ALIAS` 覆盖）。
  密码优先取环境变量 `LIVETTS_KEY_PWD`，其次 `credentials/password.txt`（单行）。也可在 DevEco Studio 中配置自动签名/自备证书后直接构建。
  可选的 release 签名辅助脚本为 `_tools/sign-release.ps1`（读取 `LIVETTS_RELEASE_KEY_PWD`，细节见脚本头注释）。
- 不传 `-NoInstall` 时脚本会通过 `hdc` 覆盖安装，需 `LIVETTS_DEVICE`（目标设备序列号）；`-ForceReinstall` 会卸载重装。
  产物位于 `entry/build/default/outputs/default/`（local）或 `entry/build/cloud/outputs/cloud/`（cloud）。

## 安装 Release 包

当前发布：[v2.0.1](https://github.com/CI404/liveTTS-harmony/releases/tag/v2.0.1)。2026-12-25 已刷新三份资产以对齐应用内 v2.1 法律文本（GitHub 版口径），校验值以 Release 页与 `SHA256SUMS.txt` 为准。

GitHub Releases 的 `LiveTTS-2.0.1-github-unsigned.hap` 是 **cloud 形态的 unsigned HAP**（含 INTERNET 权限，
并内置维护者自备的 Live2D Cubism Core）。它**没有签名**，不能直接安装：

1. 使用 HOKit 等自签工具，用自己的证书/Profile 对 HAP 签名（调试 Profile 只对其中登记的设备有效）；
2. 与 local 形态**同包名** `com.livetts.app`。若设备上已有旧版且签名不同，先卸载旧版再安装；
   卸载会清空应用沙箱（记忆、设置等），公共目录 `Download/com.livetts.app` 里的角色卡/模型不受影响；
3. 通过工具或 `hdc install` 侧载安装。想保留数据时，尽量使用同一套证书覆盖安装，而不是卸载。

模型权重、`.lcard` 角色卡、Live2D/PMX 模型与动作等需自行准备，放在 `Download/com.livetts.app/{models,cards,live2d,mods}` 等目录；
CardStudio（[仓库](https://github.com/CI404/liveTTS-cardstudio)，[v2.3.0](https://github.com/CI404/liveTTS-cardstudio/releases/tag/v2.3.0)）可用于制作 `.lcard` v3 角色卡。

## 已知限制

- 中文语音仅支持**拼音符号型 VITS**，且缺少真实中文角色卡的端到端验证；日语音色也依赖自备 VITS 模型。
- 日语 G2P 为 50k 裁剪词典（词级重音近似，覆盖有限）；中文为拼音词典方案，不是 IPA 模型。
- Live2D 需要官方 Cubism Core；仓库与 Apache-2.0 不涵盖 Core。仅支持 API 26+ 的 HarmonyOS 设备；无 Google Play 版本，仅通过 GitHub Releases 侧载分发。
- 未做：多轮云端上下文与 token 计费显示、PMX 2.1 软体、部分 MMD 高级特性；部分测试依赖未随仓库分发的夹具。

## 文档与许可

- 文档索引：[`docs/README.md`](docs/README.md)；引擎文档：[`engine/docs/README.md`](engine/docs/README.md)。更多开发期内部设计、QA/RCA 与交接文档不随公开仓库分发。
- 许可以 [Apache-2.0](LICENSE) 为主；第三方组件、G2P 数据许可与 **Live2D Core 专有条款**见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)
  （PixiJS、llama.cpp/ggml、hllama：MIT；Open JTalk/NAIST-jdic/UniDic、jpreprocess：BSD 风格；pyopenjtalk-plus、pypinyin、jieba：MIT）。
- 隐私：本仓库只发行 GitHub 版（`cloud` 形态）：默认在本机运行，声明 `INTERNET` 权限仅用于用户主动开启的联网模式与联网工具，
  联网功能默认关闭、按项征得同意。应用内《隐私政策》《用户协议》随包分发（2026-12-25 更新为 v2.1，如实描述
  `INTERNET` 权限、可选联网与数据外发范围，以及随包内置的 Live2D 运行时）。安全问题或隐私问题请通过
  [GitHub Issues](https://github.com/CI404/liveTTS-harmony/issues) 联系。
- 项目总览与其它端：[CI404/liveTTS](https://github.com/CI404/liveTTS)。感谢所有上游开源项目与社区贡献者。
