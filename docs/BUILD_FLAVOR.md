# 构建形态：local（本地形态，不再发行）/ cloud（GitHub 版）

> 开源说明：本仓库**不含** Live2D Cubism Core、证书、密钥、模型权重或角色卡。两种形态共用同一份源码，只是构建开关不同。
> GitHub Releases 上由维护者构建的 unsigned HAP 是 **cloud** 形态，随该构建产物内置了 Live2D Cubism Core；它不属于本仓库源码，也不在 Apache-2.0 覆盖范围内。
> **维护状态（2026-12-25）**：只维护并发行 GitHub 版（`cloud`）。`local` 仅作为代码中的构建形态保留，AppGallery 上架版不再维护。

## 1. 一包两形态

LiveTTS 只有一个应用：同一个包名 `com.livetts.app`、同一个版本号 `2.0.1 / 2000001`。
`local` 与 `cloud` 是同一工程的两种构建 flavor，**不能同机并存**：后装者会覆盖先装者。

| | 本地形态 `local`（默认） | GitHub 版 `cloud`（发行形态） |
|---|---|---|
| 应用名 / label | `LiveTTS`（`$string:app_name`） | 相同 |
| 包名 `bundleName` | `com.livetts.app` | 相同 |
| 版本 | `2.0.1` / `2000001` | 相同 |
| 分发方式 | 仅保留构建形态，不再发行 | GitHub Release / 侧载（唯一发行形态） |
| `ohos.permission.INTERNET` | **无** | **有** |
| 云端 LLM / 联网工具 | 无入口、无权限；`Cloud*` 代码被 flavor 门控 | 可在「推理方式」中主动切到联网模式后使用 |
| Live2D Core | 构建时临时从 HAP 中剔除，不内置 | 构建前需自备 Core；构建时打包进 HAP（见 §3） |
| 共用数据目录 | `Download/com.livetts.app/{cards,live2d,models,mods}` | 相同 |

两个 flavor 共享同一个应用沙箱（`files/` 下的记忆、状态、日记、推理方式、云端配置等）和同一个公共目录
`Download/com.livetts.app`。使用**同一证书**签名时，二者可以 `hdc install -r` 互相覆盖安装并保留数据；
若签名不同（例如 debug 包与 release 包），系统可能要求先卸载旧版——卸载会清空沙箱，公共目录里的文件不受影响。

代码层差异只有构建开关：

1. 根 `build-profile.json5` 的 `products`（`default` / `cloud`）与 `entry/build-profile.json5` 的 `BUILD_FLAVOR` 字段
   （`default` target = `local`，`cloud` target = `cloud`）；
2. `cloud` 构建期间，`_tools/build.ps1` 临时用 `entry/src/main/module.json5` 的内容替换为
   `module.cloud.json5`（仅多一条 `ohos.permission.INTERNET`），构建结束在 `finally` 中恢复并校验 SHA256；
3. `InferenceMode.isCloudFlavor()` 门控联网入口与云端能力；`local` 包既无入口也无 INTERNET 权限；
4. `local` 构建期间临时移出 `rawfile/web/lib/` 下自备的
   `live2dcubismcore.r5.min.js`、`live2dcubismcore.min.js`、`cubism4.min.js`（结束后恢复），因此 `local` HAP 不含 Core；
5. `cloud` 构建要求 `rawfile/web/lib/` 下已有自备的 `cubism4.min.js` 和 `live2dcubismcore.r5.min.js`，并会把它们打进 HAP。
   `live2dcubismcore.min.js` 是旧页面的兼容名，存在则一并打包。

联网能力只在用户主动选择「联网模式」并同意对应隐私说明后启用；实现见
`entry/src/main/ets/services/CloudLlmEngine.ets` 与 `CloudTools.ets`（开发期设计笔记不随公开仓库分发）。
应用内《隐私政策》《用户协议》随包分发，正文统一按 GitHub（cloud）版口径描述（含 `INTERNET`、可选联网与内置的 2D 运行时），
2026-12-25 更新为 v2.1；不再追加「联网版补充说明」。

## 2. 构建

环境：HarmonyOS SDK API 26、DevEco Studio（含 hvigor / Node / JDK / hap-sign-tool / hdc）。
`_tools/build.ps1` 默认假定 DevEco 安装在 `C:\Program Files\Huawei\DevEco Studio`；如不同，请先修改脚本顶部的 `$devEco`。

在仓库根目录执行：

```powershell
# 本地形态（local，默认，不再发行）：纯本地、无 INTERNET、不带 Core
powershell -NoProfile -ExecutionPolicy Bypass -File .\_tools\build.ps1 -NoInstall -Flavor local

# GitHub 版（cloud，唯一发行形态）：含 INTERNET；需先在 rawfile/web/lib 中放好自备 Core（见 §3）
powershell -NoProfile -ExecutionPolicy Bypass -File .\_tools\build.ps1 -NoInstall -Flavor cloud

# 也可用环境变量 BUILD_FLAVOR=local|cloud（默认 local）
```

- **产物校验**：产物生成后，脚本读取 HAP 内 `module.json` 与 `pack.info` 校验 `bundleName=com.livetts.app`、`label=$string:app_name`。
- **unsigned 产物**位于：

  | flavor | 产物目录 |
  |---|---|
  | `local` | `entry/build/default/outputs/default/`（`entry-default-unsigned.hap`） |
  | `cloud` | `entry/build/cloud/outputs/cloud/`（`entry-cloud-unsigned.hap`） |

- 不传 `-NoInstall` 时会尝试通过 `hdc` 安装到设备；需要环境变量 `LIVETTS_DEVICE`（hdc 目标序列号）。
  只编译/签名时请始终加 `-NoInstall`。`-ForceReinstall` 会卸载重装并清空沙箱。
- 证书与签名：见下节。仓库本身不含证书与密码。

### 2.1 签名与凭据

`_tools/build.ps1` 的默认签名输入（**均需自备，位于被 `.gitignore` 忽略的 `credentials/` 下**）：

| 文件 | 说明 |
|---|---|
| `credentials/livetts.p12` | 密钥库，key alias 默认 `livetts`（可用 `LIVETTS_KEY_ALIAS` 覆盖） |
| `credentials/livetts-debug.cer` | 签名证书 |
| `credentials/LiveTTS-debugDebug.p7b` | debug Profile（绑定 `com.livetts.app`；也可用 `-ProfileFile <path>` 指定别的 p7b） |

密码读取顺序：环境变量 `LIVETTS_KEY_PWD` → `credentials/password.txt`（单行）。两者都没有时脚本报错退出，不会回退到任何内置密码。
也可不使用脚本签名，直接在 DevEco Studio 中通过「自动签名 / 自备证书」构建与运行。

需要 release 签名时，可使用可选的 `_tools/sign-release.ps1`：它读取自备的
`credentials/release/{release.p12, release.cer, Release-Profile.p7b}`，密码从环境变量 `LIVETTS_RELEASE_KEY_PWD` 读取，
key alias 默认 `livetts_release`（可用 `LIVETTS_RELEASE_KEY_ALIAS` 或 `-KeyAlias` 覆盖）。

> `hap-sign-tool` 的 profile 必须与包名 `com.livetts.app` 匹配。
> Release 包与 debug 包签名不同，不能直接 `install -r`。

## 3. Live2D Core（自备）

- **本仓库不包含** Live2D Cubism Core 及其 Framework（`live2dcubismcore*.js`、`cubism4.min.js`），也不包含任何模型素材。
  `.gitignore` 已排除这些文件；请在 Live2D 官方 SDK 获取，并自行遵守 Live2D 的许可条款。
- 构建 `cloud` 前，将自备的 `live2dcubismcore.r5.min.js` 与 `cubism4.min.js` 放到
  `entry/src/main/resources/rawfile/web/lib/`（旧页面兼容可选 `live2dcubismcore.min.js`）。
- 构建 `local` 时这些文件会被临时移出（构建后恢复），不会进入 `local` HAP。
- `local` 形态运行期从 `Download/com.livetts.app/mods/` 读取用户放入的 Core（需要开启应用内开发者模式）；
  `cloud` 形态优先使用 HAP 内置 Core，也允许 `mods/` 兜底。缺少 Core 只影响 Live2D 卡显示，对话、语音与 3D 外观不受影响。
- 分发的 HAP 若包含 Core（例如维护者发布的 cloud unsigned HAP），其再分发/使用受 Live2D 的条款约束，不由 Apache-2.0 授权。
