# `.lcard` 角色卡格式规范（v3）

> **开源整理说明**：本文是开发期设计/实现记录的整理版，保留供参考；文中提到的 `verify-all-app.ps1`、`verify-build-flavor.ps1`、`DEVICE_QA_*` 等为开发期内部 QA / 证据，`PACKER_HANDOFF.md`、`CARDSTUDIO_HANDOFF_2.3.md`、`G2P_DICT.md` 等为开发期内部文档，均不随本仓库提供。`<local-workdir>`、`<private-cards>` 表示开发机本地目录或未分发的私有测试资产；当前可执行入口以仓库根 README、`_tools/` 与源码为准。

> 目标：PC 端把「**外观 + 声音 + 性格 + 台词库**」打包成一个**专属格式文件**，
> 用户传到手机后，App 一键导入即可用。
>
> 当前状态：**只实现手机端**（解码 / 校验 / 安装 / 加载）。
> PC 打包工具（`lcard.exe`）只做本文档的设计约定，**暂不开发**。
>
> 版本：**v3**（2026-12-14，本文档，已实现）。客户端**同时能读 v1 / v2**，见 §7 版本与迁移。

---

## 0. v2 变更摘要

| 项 | v1 | v2 | 为什么改 |
|---|---|---|---|
| 外观块 | `contents.live2d` | `contents.avatar { type, entry, viewHint }` | 字段名写死 `live2d`，将来加 3D 就只能升格式版本 |
| 外观类型 | 隐含 = live2d | `avatar.type`：`live2d` / `vrm` / `gltf` / `spine` | **扩展点**，加 3D 不用再升版本号 |
| 语音块 | `contents.vits` | `contents.voice` | 语义更准：不只是 VITS，将来换别的 TTS 也说得通 |
| 语音的必要性 | 可选 | **可选**（2026-11-28 曾收紧为必需，2026-12-13 放开） | 纯 3D/外观卡不该被迫捆绑 100MB+ 语音；缺语音 → 运行时沿用宿主声音，卡仍可导入（见 §4.2） |
| 取景 | 无（靠 canvas 宽高比自动猜） | `avatar.viewHint`：`bust` / `full` / `auto` | 星野爱是全身立绘、HK416 是半身像，取景得按卡声明 |
| `version` | `1` | `2` | 结构变了（内容块重命名），按约定 bump |

**兼容承诺**：v2 客户端必须能装 v1 卡（自动迁移，见 §7），已装好的 v1 卡不需要重打包。

## 0.1 v3 变更摘要（2026-12-14，已实现）

| 项 | v2 | v3 | 为什么改 |
|---|---|---|---|
| Live2D 模型分发 | 内嵌在卡里（`contents.avatar` / v1 `contents.live2d`） | **不随卡分发**：用户自行放到 `Download/com.livetts.app/live2d/<modelId>/`，在 App 里绑定 | 纯本地/免备案；模型是用户自己的资源，不随卡分发 |
| 卡内 Live2D | `avatar.type = "live2d"` 允许 | **禁止**：`contents.anim.type === "live2d"`（以及 v3 的 `avatar.type="live2d"` / 旧 `live2d` 块）一律拒绝，提示「Live2D 模型请单独导入到 live2d/ 目录」 | 防止模型被误打进卡、商店包夹带第三方模型 |
| 匹配线索 | 无 | 新增可选 `contents.live2dHint`（`names` / `motionGroups` / `paramSig` / `textureCount` / `preferredModelId`，仅元信息） | App / 打包器按线索找用户模型库里的候选 |
| 3D 外观 | `anim.type` 只实现 `pmx` | 协议允许 `pmx` / `gltf` / `image`；运行时仍只实现 `pmx`，其余明确报「暂不支持该 3D 外观类型」 | 3D 扩展预留 |
| PMX 烘焙 | 无 | v3 卡可带 `anim.rig/expressions/materials/idleBaked` + 卡根 `report.json`：App 读入并随 PMX 加载注入宿主页；引擎优先用烘焙（语义骨 / 表情组 / 待机关键帧 / 诊断），`materials.json.hidePatterns` 默认不自动应用；没有烘焙文件回退运行时推断 | 字段定义与实现在本文件及 App/引擎源码（内部打包契约不随公开仓库分发） |
| 绑定表 | 无 | `files/cards/index.json` 的 `avatarBinding`（用户选择优先）；合并 `live2d/bindings.json` | §12：打包器负责匹配，App 只存绑定 + 用户确认/手选 |
| 资源目录 | `cards/`、`models/`、`mods/` | 首次安装/授权资源目录时一次性创建 `cards/ live2d/ models/ mods/` + `README.txt`（缺失自动补建；2026-12-19 起**无 `live2dcore/`**，Core 只放 `mods/`） | `CardManager.ets` 的 `ResourceDir.ensureLayout()` |
| `version` | `2` | `3` | 语义/结构变化，按约定 bump |

**v3 兼容承诺**：v1 / v2 卡继续可导入；**v2 内嵌 live2d 的卡保留兼容加载**（不强制迁移、不崩）；
只有 v3 卡禁止内嵌 live2d。`voice` 仍为可选（见 §4.2）。

---

## 1. 为什么不用现成的 zip 直接读

用 zip 是**容器**层面的选择（`zlib.decompressFile` 成熟可靠），但**必须有专属清单**，否则无法解决：

| 问题 | 靠什么解决 |
|---|---|
| 内容不完整（缺 moc3、缺模型） | `manifest.json` 的 `contents` 声明 + 导入时校验 |
| 未来格式演进（加字段、换结构、**上新 3D**） | `manifest.version` + `avatar.type` + 客户端兼容策略 |
| 用户下错文件（普通 zip、别的卡） | `format` 字段 + 结构校验，不是 `.lcard` 就明确拒绝 |
| 完整性（传输损坏） | 每个文件的 `size` 校验；可选 `sha256` |

所以：**扩展名 `.lcard`，内部是标准 zip，但根目录必须有 `manifest.json`。**

---

## 2. 目录结构

```
myrole.lcard          （zip，无压缩或 store 模式均可）
├── manifest.json     ← 必须有，且必须在根
├── persona.txt       ← 人格 prompt（可选，缺省用内置默认）
├── lines.json        ← 台词库（可选；缺省时轻点无台词、长按仍走 LLM，仅 LLM 失败用内置短句兜底）
├── live2d/           ← 外观资源（type=live2d 时的惯例目录名）
│   ├── myrole.model3.json
│   ├── myrole.moc3
│   ├── textures/
│   │   └── texture_00.png
│   ├── physics3.json
│   └── motions/
│       └── idle.motion3.json
└── vits/             ← 语音模型（**可选**；缺省则沿用宿主声音，见 §4.2）
    ├── text2dur.ms
    ├── mel2wav.ms
    ├── meta.json
    └── tts/
        ├── accent_dict.json
        └── kana_phoneme.json
```

**目录名不是契约，`manifest.json` 里的路径才是。** 上面只是惯例：
`live2d/`、`vits/` 沿用 v1；将来 3D 包用 `vrm/` 或 `gltf/` 都可以，只要 `avatar.entry` 指得对。

---

## 3. `manifest.json`（v2 / v3 通用结构；v3 差异见 §0.1 / §4.5）

```jsonc
{
  "format": "lcard",              // 必须等于 "lcard"，否则拒绝
  "version": 2,                   // 格式版本；客户端只认 <= 自己支持的版本（当前 3；v3 写 3）
  "id": "xya",                    // 唯一标识，同时作为安装目录名（[a-z0-9_-]，≤32）
  "name": "星野爱",                // 显示名
  "subtitle": "偶像 · 元气",        // 可选
  "author": "ChatWaifuL2D",       // 可选
  "createdAt": "2026-11-27T13:00:23Z",  // 可选

  "contents": {
    "avatar": {
      "type": "live2d",           // live2d / vrm / gltf / spine（v2 扩展点）
      "entry": "live2d/xya.model3.json",  // 相对 lcard 根目录的入口文件
      "viewHint": "full"          // bust / full / auto（缺省 auto）
    },
    "voice": {
      "dir": "vits",              // 相对 lcard 根目录
      "sampleRate": 22050
    },
    "persona": "persona.txt",
    "lines": "lines.json"
  },

  "checks": {
    // 可选。客户端至少校验 size；有 sha256 就校验 sha256（尚未实现）
    "live2d/xya.moc3":   { "size": 2104064 },
    "vits/text2dur.ms":  { "size": 28114480 }
  },

  "minAppVersion": 1              // 可选。协议保留字段：当前实现**不读取、不校验**
}
```

### 字段约束

| 字段 | 必填 | 说明 |
|---|---|---|
| `format` | ✅ | 必须 `"lcard"` |
| `version` | ✅ | 正整数。当前客户端支持 `1`、`2`、`3`；`> 3` 明确拒绝（`CardManager.SUPPORTED_FORMAT_VERSION = 3`） |
| `id` | ✅ | `[a-z0-9_-]+`，长度 ≤ 32 |
| `name` | ✅ | 显示名，≤ 40 字符 |
| `contents` | ✅ | 至少有一个非空块（外观 / 语音 / 人格 / 台词库）。`live2dHint` 只是元信息，**不算内容块** |
| `contents.avatar` | ⭕ | 外观块。**v2 起用这个**；没有它就只能沿用宿主外观 |
| `contents.voice` | ⭕ | 语音块。**2026-12-13 起可选**：缺失不报错，运行时沿用宿主声音（见 §4.2） |
| `contents.live2dHint` | ⭕ | **v3 新增**：Live2D 匹配线索（不含模型文件），见 §4.5 |
| `language` | ⭕ | **2026-12-15 新增（建议写）**：角色语言 `"ja"` / `"zh"`。写了它 App 直接以此为准；不写则按 `vits/meta.json` 的 symbols 形态 + `persona.txt`/`lines.json` 文本推断。与语音符号或内容语言冲突时**导入被拒**（报「角色语言不一致：…」）。**2026-12-17 修订**：无语音的纯外观卡（如 v3 烘焙 PMX 卡）不适用角色语言校验，允许写 `"other"` 或省略，不因内容语言拒绝。见 §4.3.1 |
| `minAppVersion` | ❌ | **协议保留，当前实现不校验**（不满足也不会被拒）。
  第三方做卡时不要依赖它；将来要实现就得同时升格式版本，否则老 App 会静默接受 |

---

## 4. 内容块详解

### 4.1 `avatar`（外观）

```jsonc
"avatar": {
  "type": "live2d",
  "entry": "live2d/xya.model3.json",
  "viewHint": "full"
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `type` | ⭕ | 缺省 `"live2d"`。取值：`live2d` / `vrm` / `gltf` / `spine`。**当前客户端只实现 `live2d`**，其余在导入时明确报「暂不支持该外观类型：vrm（当前只支持 live2d）」，不认识的类型报「未知的外观类型」 |
| `entry` | ✅ | 相对 `.lcard` 根目录的入口文件。`live2d` → `.model3.json`；将来 `vrm` → `.vrm`。导入时校验**文件必须存在** |
| `viewHint` | ✅ | 取景提示，见 §6。缺省 `auto`；拼错或未知值一律按 `auto` 处理。
   ArkTS 侧已透传给 Web（`Index.ets` 的 applyLive2d 调用里带 viewHint） |

### 4.2 `voice`（语音）

```jsonc
"voice": { "dir": "vits", "sampleRate": 22050 }
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `dir` | ✅（若写了 `voice`） | 相对 `.lcard` 根目录的模型目录，其下必须有 `text2dur.ms` / `mel2wav.ms` / `meta.json` |
| `sampleRate` | ❌ | 采样率；实际以 `meta.json` 为准 |

**`voice` 自 2026-12-13 起为可选**（2026-11-28 曾收紧为强制必需，已放开）。规则与
`CardManager.validateManifest()` 现状一致：

1. **写了 `voice` 块** → `voice.dir` 必须给出，且该目录下必须有 `text2dur.ms` / `mel2wav.ms` /
   `meta.json`（缺一个就报「缺少语音模型：…」）。
2. **没写 `voice` 块 → 不报错**。运行时 `card.json` 写 `voice: ""` / `vitsDir: ""`，
   加载时「沿用宿主当前声音」，`Cards` 页标注「无自带语音 · 沿用宿主声音」。
3. 内容块计数只在真有语音文件时才 +1；外观 / 人格 / 台词库至少要有一个，否则报
   「这张卡是空的（外观 / 语音 / 人格 / 台词库都没有）」。

**为什么放开**：

- MMD/PMX 这类「纯外观卡」不该被迫捆绑 100MB+ 语音（强制语音时期纯 3D 外观卡直接导不进）；
- `.pth → .ms` 转换链路目前只在自用范围跑通，第三方做卡拿不出 `.ms`；
- 「沿用宿主声音」是既有能力，缺语音只是**标注**，不是错误。

> 历史：`xya.lcard` v1 曾因缺语音被重打包为 `xya_v2.lcard`（113 MB，含 live2d + vits）；
> 该卡仍然有效，只是**语音不再是必要条件**。

### 4.3 `persona` / `lines`

| 字段 | 说明 |
|---|---|
| `persona` | 人格 prompt 文本文件（相对根目录）。缺省用内置默认人设 |
| `lines` | 台词库 JSON（相对根目录）。缺省则聊天/长按仍走 LLM；轻点提示「台词库为空」，长按仅在 LLM 失败时用内置通用短句兜底 |

两者仍为可选，语义与 v1 完全一致。

`lines.json` 形状：`{ "lines": [ { "key": "...", "text": "...", "zh": "...", "ids": [...], "w_ceil": [...] } ] }`。
触摸相关 `key`（2026-12-14 长按延迟优化后）：

### 4.3.1 `language` 与角色语言校验（2026-12-15；**2026-12-17 v2.3 对齐 CardStudio 2.3.0 §2.4/§2.5**）

```jsonc
{ "language": "ja" }    // v3，有语音：ja / zh / other 精确枚举（不 trim、不认 jp/cn 等别名；非法 → E8104）
{ "language": "other" } // 无语音卡的标准值（无语音不判语言）；有语音时 other 与 voice=ja/zh 冲突 → E8103
```

- **适用范围**：语言校验只对 **v3** 卡生效；v1/v2 旧卡不跑语言检查（字段/报告形状不变），仍按原逻辑按符号 / 内容推断路由语言。
- **无语音的 v3 卡**（`contents.voice` 缺失或 `voice.dir` 为空）不判语言：`manifest.language` 允许 `other` / 缺失 / ja / zh；
  `consistent=true`；显式 `other` 保留为 `card.language="other"`（`langSource=manifest`），不按内容猜；
  缺失声明时按内容推断（只用于缓存/诊断）。例：`pmx_clukay_v3` / `pmx_noelle_v3`（`other`、无语音）。
- **有语音的 v3 卡判定（语音权威 symbols，先 zh 后 ja）**：
  - `zh`：symbol 匹配 `^[A-Za-züÜ]+[1-5]$` 且数量 ≥3，或 ≥1 且占含字母 symbol ≥15%；
  - `ja`：出现 `ʃ ʧ ʦ ɯ ɹ ə ɥ ⁼ ʰ` / `cl pau sil N Q A E I O U` / 假名；
  - `symbols` 缺失/非 list/空 → 直接 `other`（不回落 `g2p_type`）；非空但认不出才 `g2p_type` 兜底；冲突以 symbols 为准。
  - **文本**：`persona.txt` 与 `lines.json[].text` **分别**判：假名/（假名+汉字）≥0.15 → ja；<0.02 且汉字 ≥5 → zh；其余 other。
  - `consistent`：排除 `other` 后 voice / persona / lines 取值唯一才 true（无语音恒 true）。
- **最终语言 / 路由**：v3 合法 `manifest.language` > voiceLang（非 other）> contentLang（v1/v2 忽略 declared）。
  日语符号表 → Open JTalk 路由；中文拼音符号表 → zh_dict 路由；其余 other 降级不崩。
- **导入校验**（`CardManager.validateManifest`，与 card-v3 校验同一处；只对 v3，E8101/E8103/E8104 → 拒绝，W8102 → 放行）：
  1. `E8104`：`language` 不是精确的 `ja` / `zh` / `other`（空串、别名、大小写、空白、非字符串都算非法）→ 拒绝；
  2. `E8103`：有语音且 declared（任意合法值，含 `other`）与 `vits/meta.json` 推出的 voice（ja/zh）冲突 → 拒绝；
  3. `E8101`：有语音且 voice / persona / lines 排除 other 后不一致 → 拒绝，文案带 `voice=… persona=… lines=…`；
  4. `W8102`：有语音但 meta 读不到 / 符号表认不出 → warning **允许导入**（voice=other 不参与一致性）。
- **诊断**：`report.json.language`（可选，四键 `voice/persona/lines/consistent`，无语音 `voice=null`）只读来写一行 diag
  `card lang report: voice=… persona=… lines=… consistent=…`，**不参与路由/校验**。
- **缓存**：安装通过后 `materializeCardJson` 写 `language/voiceLang/contentLang/personaLang/linesLang/langConsistent/langRaw/
  langDeclared/langSource/langWarning/langRule=2.3` 进 `card.json`；旧缓存（无 langRule 或 ≠2.3）由 `readUser` 现算并回写一次。
- **语音占位/坏文件**：`zh_voice_test_v3` 的 `.ms` 是 1024 字节全零占位——`VitsEngine.modelBytesUnusable` 在送 MindSpore Lite 前拦截，
  `CardSession`/`Index` 按「文字卡」降级（engine/g2p=null、cardLang 保留、人设/外观照常），气泡按文本时长兜底 `hidden by=timeout`，不崩。
- **运行时**：G2P 按卡片语言路由；LLM 输出槽位守卫（ja 卡左槽必须含假名、右槽中文；zh 卡左槽必须中文且无假名）不合规
  不送 TTS，重试一次后仍不合规用本地模板回复。实现见 `entry/src/main/ets/services/G2P.ets` 与 `_tools/g2p/README.md`。

- 轻点：`tap_head` / `tap_body`（按部位），再退回 `hello/wait/good` 或 `ready/thanks/bye`，最后卡内任意一句；
- 长按（摸头/摸身）：**默认走 LLM 生成贴人设的临场反应**（台词库不参与正常路径）；
  只有 LLM 失败/超时/热档拒绝时才兜底：`longpress_head` / `longpress_body`（可选，兜底优先）→
  `tap_head` / `tap_body` → 卡内任意台词 → 无台词库时内置通用短句（`な、なに…？` / `くすぐったい…`）。

### 4.4 `anim`（PMX/MMD 3D 外观，2026-12-12 起）

```jsonc
"contents": {
  "anim": {
    "type": "pmx",
    "model": "pmx/Clukay.pmx",
    "motion": "pmx/motion/wave.vmd",
    "idle": "pmx/motion/breathe.vmd"
  },
  "voice": { "dir": "vits" }
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `type` | ⭕ | 缺省 `"pmx"`；协议允许 `pmx` / `gltf` / `image`（**v3 起明确禁止 `live2d`**，见下）。运行时目前只实现 `pmx`（PMX 2.0/2.1 是 MMD 公开交换格式，自研解析器，不分发第三方运行时）；`gltf` / `image` 导入时明确报「暂不支持该 3D 外观类型：…（当前只支持 pmx）」 |
| `model` | ✅ | 相对根目录的 `.pmx` 入口。导入时校验文件必须存在 |
| `motion` | ❌ | 一次性动作（`.vmd`）。播完 **0.35s 淡出**（有 `idle` 时改为淡入 `idle`，**不硬复位**） |
| `idle` | ❌ | 循环动作（`.vmd`）。一次性动作结束后按自己的时间轴淡入（不回第 0 帧） |
| `rig` | ❌ | v3 烘焙：语义骨表（`rig.json`）。导入时校验存在；引擎 `resolveBone()/getStandardInfo()` 优先走它（`confidence:"low"` / `bones:-1` 不生效）。缺失 → 回退运行时推断 |
| `expressions` | ❌ | v3 烘焙：语义组 → morph 下标（`expressions.json`）。校验存在；引擎表情解析 / `listExpressions` / `setExpression` 以烘焙为准，未定义的组回退运行时分类器 |
| `materials` | ❌ | v3 烘焙：材质提示（`materials.json`）。校验存在；**load 时不自动隐藏**：`hidePatterns` / `hiddenByDefault` / `depthHint` 需显式 `applyBakedMaterialHints()`（App 只认 manifest 的 `hide`，不读 `hidePatterns`） |
| `idleBaked` | ❌ | v3 烘焙：待机关键帧（`idle.json`）。校验存在；有它时代替程序化待机（`loop=false`、`firstFrameClosesLoop=false` 或首尾差 ≥1e-3 → 播完 0.35s 淡出回绑定姿势并停住） |
| `expressionsMap` | ❌ | 语义组 → 实际 morph 名映射（现在就生效）。去空键值后透传进 `card.json.anim.expressionsMap` → 宿主页 `bundle.expressions`（解析优先级最高） |
| `hide` | ❌ | 材质名子串隐藏（现在就生效）。去空白/去重后透传进 `card.json.anim.hide` → 宿主页 `bundle.hide`。**显式配置**：`materials.json.hidePatterns` 默认不自动抄进来 |

**衔接实测（历史，2026-12-13 / 12-14）**：动作结束「抽回第一帧」的循环回绕首尾差 11.2°，
经 0.35s 淡出 + 复位绑定姿势 + 待机层淡入后单帧差 0.84°；App 宿主页实测硬切接缝 132.495° →
0.35s 淡出后 3.5°（<5°/帧，详见 `<local-workdir>/_evidence/pmx-app/REPORT.md` §3）。

**贴图怎么放**：按 PMX 里声明的相对路径放（可带子目录 / 反斜杠 / 中文名）。
App 端不做 PMX 文本解析，而是把卡内所有 `png/jpg/jpeg/bmp` 内联后交给宿主页，
由宿主页按「卡根相对路径 / PMX 目录相对路径 / 文件名」三种 key 匹配；缺失的贴图
**降级为纯色材质并计数**，不会让整张卡加载失败。

**与 `avatar` 的关系**：两者互斥（PMX 卡不生成 `model3.json`，Live2D 卡没有 `.pmx`）。
兼容写法 `avatar: {type:"pmx", entry:"pmx/x.pmx", motion, idle}` 会被等价翻译成 `anim`；
新卡请直接写 `anim`。

**运行时**：`card.json` 里原样保留 `anim` 块；引擎宿主页用 `ZiYanHost.loadModel({type:'pmx',…})`
加载，渲染走 WebGL（`PmxAdapter.submitMesh`）。**只有新引擎（`engine-host.html`）能渲染 PMX**：
旧页面是 PixiJS + Cubism，遇到 PMX 卡会自动临时启用 `engine-host.html`（不写 `engine.conf`）；
新引擎也失败时按「其它后端」同一套逻辑回退旧页面并在状态条说明，不会白屏。

**v3 烘焙文件怎么读（2026-12-15 已实现）**：

```
manifest.contents.anim：rig / expressions / materials / idleBaked（+ 显式 expressionsMap / hide）
  → CardManager.validateManifest 校验声明文件存在（缺 → 明确报错）；materializeCardJson 写进 card.json.anim
  → CardInfo.animRig / animExpressions / animMaterials / animIdleBaked / animExpressionsMap / animHide
  → PmxLoader.build 读 JSON 文本（+ 卡根 report.json）→ EngineBridge 注入 __ZIYAN_PMX_DATA.baked
  → engine-host.html 解析 → PmxAdapter.load({ baked })：rig 语义骨 / expressions 语义组 /
     idle 关键帧待机 / report 仅诊断；materials 只读提示（需显式 applyBakedMaterialHints）
```

没有烘焙字段 / JSON 坏 / 文件被删 → 当作没有，全部回退运行时推断与程序化待机（老 PMX 卡行为不变）。
`report.json` 的 counts / coverage / sdef / textures.bytesDecoded / warnings 只进 `diag.log`
（`web-diag` 里的 `pmx[report]` / `pmx[baked]` 行），**不参与渲染**。

**v3 起 Live2D 不得出现在卡里（2026-12-14 已实现）**：
`contents.anim.type === "live2d"` 被校验器直接拒绝，文案为
「这张卡内嵌了 Live2D 模型：Live2D 模型请单独导入到 live2d/ 目录（在角色卡页的「外观绑定」里选择）」
（`CardManager.LIVE2D_IN_CARD_ERROR`）。v3 卡若写 `contents.avatar.type="live2d"` 或旧 `contents.live2d` 块，
同样按这句拒绝；**v1 / v2 卡继续走兼容路径**（含内嵌 live2d，见 §7.5）。

### 4.5 `live2dHint`（v3，Live2D 匹配线索，**不含模型文件**）

```jsonc
{
  "format": "lcard", "version": 3,
  "id": "hk416", "name": "HK416",
  "contents": {
    "persona": "persona.txt",
    "voice": { "dir": "vits" },
    "lines": "lines.json",
    "anim": { "type": "pmx", "model": "pmx/x.pmx" },   // 可选，仅 pmx/gltf/image
    "live2dHint": {
      "names": ["HK416", "HK416_Upload", "416"],
      "motionGroups": ["TapHead", "TapBody", "Idle"],
      "paramSig": "sha1:…",
      "textureCount": 2,
      "preferredModelId": "hk416_full"
    }
  }
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `names` | ❌ | 别名（中/日/英）。匹配时与卡 `id` / `name` 一起作为卡侧名字集合 |
| `motionGroups` | ❌ | 模型动作组名（`model3.json` 的 `FileReferences.Motions` 键）；与模型动作组交集占卡侧比例 ≥ 0.6 才命中 |
| `paramSig` | ❌ | 标准参数集合哈希（`sha1:…`）；与 `live2d/models.json` 里模型的 `paramSig` 相等 → 最高置信 |
| `textureCount` | ❌ | 贴图张数（辅助指纹；**只命中它时 confidence=low**，不自动绑定） |
| `preferredModelId` | ❌ | 打包器推荐的 `modelId`；模型库里存在同名模型 → high（score 96） |

规则（`CardManager.resolveLive2dHint` / `hintFromRaw`）：
- 字段全部可选；去空白、过滤空别名/空动作组、非法 `textureCount` 按 0；**任一字段非空**才 `present=true`。
- **`live2dHint` 不是内容块**：只有 hint 没有任何外观/语音/人格/台词库的卡仍按「空卡」拒绝；无 hint 的卡
  = 纯语音 / 2D / 3D 卡，**App 不提示绑定**。
- 安装时原样透传进运行时 `card.json.live2dHint`，`CardInfo.live2dHint` 读回（`CardInfo.hasLive2dHint()`）。
- hint 只描述「长什么样」，**不包含任何模型文件路径**；模型由用户放在 `live2d/<modelId>/`。

匹配优先级（内部打包契约，不随公开仓库分发；App 侧简化实现见 §4.6）：

```
显式（forCard.txt == 卡 id / 目录名 == 卡 id）    high  score 100
  > preferredModelId                              high  score 96
  > paramSig 相等                                 high  score 100
  > 名字（归一化后相等/前缀 high 90/84；仅包含 medium 68）
  > 动作组交集占比 ≥0.6                            medium（score 60~80；多依据叠加可升 high）
  > 贴图数相同（单独出现）                          low   score 30
```

说明：App 侧 `live2dHint` 不带完整参数表，所以「参数集合 Jaccard ≥0.8」一项**未在 App 端实现**（由打包器匹配时做）；
App 扫描时用 `*.cdi3.json` 的 `Parameters`（排序后逗号拼接）算 `sha1:` 签名，与打包器写入的 `paramSig` 对齐比较。
多个候选并列/接近（第一名领先 < 10 分）时**不自动绑定、不猜**，只作为候选列表交给用户选。

### 4.6 Download 资源目录 / Live2D 模型库 / 绑定（v3，已实现）

```
Download/com.livetts.app/
  cards/          *.lcard（角色卡：人格 + 语音 + 可选 3D；Live2D 不要打进卡）
  live2d/         <modelId>/（用户导入的 Live2D 模型；含 *.model3.json / *.moc3 / 贴图 / 物理 / 动作）
    models.json   App 扫描生成的模型清单（§12.3 同等；可删，自动重建）
    bindings.json 卡 ↔ 模型绑定表（打包器/用户写；§12.5）
  models/         *.gguf（人格模型）
  mods/           Live2D Cubism Core 的唯一目录：开发者模式开启后从这里加载用户 Core：live2dcubismcore.r5.min.js（或 live2dcubismcore.min.js）
  README.txt      中文放置说明（App 生成；已存在不覆盖）
```

**目录创建**（`ResourceDir.ensureLayout`，`CardManager.ets`）：首次安装 / 授权资源目录 / 启动恢复时
**一次性**创建 `cards/ live2d/ models/ mods/` 并写 `README.txt`；已存在的不动，缺失的自动补建（**不再创建 `live2dcore/`**；2026-12-19 用户口径：Core 只放 mods/），
两条路径（URI / `FileUri.path`）都试，失败只返回给 diag/UI，不抛异常。调用点：`Index.probeDownloadModeDir`
（授权 DOWNLOAD 目录时）、`Index.restoreDownloadDirQuietly` / `tryRestoreOrRequestDownloadDir`（恢复时自愈）、
`Index.activateRootDir`（启动激活权限后）、`Cards.chooseRoot`（经 `ResourceDir.ensureSubdirs` 复用）。

**`live2d/models.json`**（`Live2DLibrary.scanModels` / `writeModelsManifest`）：扫描 `live2d/*/` 下含
`*.model3.json` 的目录生成：

```jsonc
{
  "version": 1, "updated": "2026-12-14T…Z",
  "models": [
    { "modelId": "hk416_full", "name": "HK416", "dir": "live2d/hk416_full",
      "entry": "hk416.model3.json", "params": ["ParamAngleX", "…"],
      "motionGroups": ["TapHead", "TapBody", "Idle"], "paramSig": "sha1:…",
      "textures": 2, "mocVersion": 3, "source": "user" }
  ]
}
```

- `modelId` = 模型目录名；`entry` = 目录里按名字排序的第一个 `*.model3.json`；`motionGroups` = `Motions` 键；
  `textures` = `Textures` 数组长度；`mocVersion` = `.moc3` 头第 5 字节（读不到 0）；
  `params` / `paramSig` = 已有 `models.json` 值优先，否则从 `*.cdi3.json` 的 `Parameters` 计算。
- 打包器预先写好的 `models.json` 会被**合并**：同 `modelId` 已存在的 `name` / `params` / `paramSig` /
  `motionGroups` / `mocVersion` / `source` 优先保留，扫描补全其余字段。目录里未出现在 `models.json`
  的模型也会被扫到；模型目录内 `forCard.txt`（内容 = 角色卡 id）是显式绑定线索（写进 `Live2DModelInfo.forCard`，不写进 `models.json`）。
- 没有 `*.model3.json` 的目录不算模型；读不了 `models.json` 时按空清单重建，不抛。

**`live2d/bindings.json`**（§12.5；`readBindings` 兼容根目录 `live2d_bindings.json`）：

```jsonc
{
  "version": 1,
  "bindings": {
    "hk416": { "modelId": "hk416_full", "confidence": "high", "basis": ["explicit", "paramSig"],
               "boundAt": "2026-12-14T…Z", "source": "packager" }
  }
}
```

**写/合并 `files/cards/index.json.avatarBinding`**（`CardManager`，用户选择优先）：

```jsonc
{
  "avatarBinding": {
    "hk416": { "modelId": "hk416_full", "live2d": "hk416_full",
               "confidence": "high", "basis": ["paramSig"],
               "boundAt": "2026-12-14T…Z", "source": "user", "confirmed": true }
  },
  "avatarDismissed": ["some_card_id"]
}
```

- 字段：`modelId`（= 模型目录名）、`live2d`（兼容设计稿字段名的别名）、`confidence`（high/medium/low）、
  `basis`、`boundAt`、`source`（`auto` 自动匹配 / `packager` bindings.json / `user` 用户选择或确认）、
  `confirmed`（用户是否确认过）。
- `mergeAvatarBindings(incoming)`：**已有 `source='user'` 或 `confirmed=true` 的绑定绝不覆盖**；被用户拒绝过的
  卡（`avatarDismissed`）跳过；其余 `incoming.source='user'` → user（confirmed），否则 → packager（未确认）；
  `bindings.json` 里模型不在当前库中的条目**不合并**（避免悬空绑定）。
- 自动匹配（`Live2DLibrary.sync`）：对「有 live2dHint + 无内嵌外观/PMX + 无绑定 + 未被拒绝」的卡，
  只有 `confidence='high' && score≥80 && 唯一领先（或唯一候选，领先第 2 名 ≥10 分）` 才写 `source='auto', confirmed=false`；
  其余只作 UI 候选。`models.json` 写失败不影响绑定/匹配（只少了清单文件）。
- 用户「暂不绑定」/ 手动「解除绑定」：`declineAvatarBinding(cardId)` 删除绑定并记入 `avatarDismissed`，
  之后不再自动绑定/弹窗；手动选择 `setAvatarBinding(..., 'user', ...)` 会清除拒绝标记并写 `confirmed=true`。
- `live2d/bindings.json` 由打包器/用户写，App 只读；App 合并时按 `sync` 规则覆盖 auto/无确认绑定。

**UI（`pages/Cards.ets`）**：
- 每张卡多一行「外观绑定」：显示 `外观：3D 模型（卡内）` / `外观：Live2D（卡内）` / `外观：<模型名>`（自动匹配未确认标「待确认」）
  / `未绑定外观 · 点此选择 Live2D 模型`（有 hint 时 `未绑定外观 · 有 Live2D 线索（点此绑定）`）。
  该行独立可点（与切卡行分开，不嵌套点击），打开底部「外观绑定」面板：候选推荐（按优先级/score）+ 全部扫描到的
  模型 + 「解除绑定」；点模型 → `setAvatarBinding(cardId, modelId, 'user', ...)`，立即落盘并重绘。
- **切卡一次确认**：点卡片内容区切卡时，若卡有 `live2dHint`、无内嵌外观/3D，且绑定是 `high` 未确认的
  auto/packager 绑定 → 弹一次「发现匹配的 Live2D 模型」面板：**绑定并切换**（写 user + 切卡）/
  **暂不绑定**（`declineAvatarBinding` + 切卡）。没有绑定也没有 3D 的卡照常切换（纯语音/2D 运行，不崩）。
- 进入卡片页、授权/同步资源目录、Index boot 都会调用 `Live2DLibrary.sync` 扫库/合并/自动匹配。

**运行时外观加载（`Index.applyLive2dNow` / `Live2DLibrary.boundCardFor`）**：卡没有内嵌 `live2d`、不是 PMX，
且 `index.avatarBinding` 有绑定、模型入口文件真实存在 → 构造「外观专用副本」：`rootPrefix` 指向资源目录、
`live2d` = `live2d/<modelId>/<entry>`，走现有 `Live2DLoader` / `EngineBridge` 加载链路（新旧引擎都适用）。
绑定模型不存在/资源目录不可访问时返回 null → 沿用旧行为「没有自带外观，保持当前模型」，不崩。
优先级：**卡内嵌 live2d > 绑定模型 > 沿用当前模型**。`cards/ live2d/ models/ mods/` 与 README 已创建（Core 只放 `mods/`；无 `live2dcore/`）。

**Live2D Core 加载链（2026-12-14，最终口径 v2 已接线）**：`services/Live2DCore.ets` 按
`LOAD_ORDER = ['rawfile', 'mods']` 查找 —— cloud flavor 先看 `rawfile/web/lib/live2dcubismcore.r5.min.js`
（再兼容 `.min.js`）；local flavor **不内置 Core**，仅在开发者模式（`files/dev_mode.txt`，默认 off）开启时
从 `Download/com.livetts.app/mods/` 读取 `live2dcubismcore.r5.min.js`（或 `live2dcubismcore.min.js`）；
都没有则 Live2D 后端不可用，Live2D 卡显示占位提示（3D/语音照常，不崩），文案
「Live2D Core 未安装：请开启开发者模式并把 live2dcubismcore.r5.min.js 放入 Download/com.livetts.app/mods/」。
`EngineBridge` 将 rawfile 路径或 mods 文本（1MB 分块，宿主页 `setCoreSource({type:'text'})`）注入
`engine-host.html`；`Index.applyLive2dNow` 的旧页面分支没有 rawfile Core 时直接提示、不再调 `reloadModel`。
设置 → 高级（`pages/Cards.ets`）显示「Live2D Core：内置 / 来自 mods / 未安装」与开发者模式开关/放置说明。

---

## 5. 运行时 `card.json`（手机内部格式，**不是**分发格式）

安装时由客户端把 `manifest.json` **翻译**成运行时的 `card.json`，两者解耦：

```
manifest.json   ← 分发用（PC → 手机），描述「这个包有什么」
card.json       ← 安装后用（手机内部），描述「装在哪、怎么加载」
```

v2 manifest → `card.json` 的翻译规则（**运行时字段名保持 v1 不变**，减少上层改动）：

| manifest（v2） | manifest（v1） | → `card.json` |
|---|---|---|
| `contents.avatar.entry` | `contents.live2d.entry` | `live2d` |
| `contents.avatar.viewHint` | `contents.live2d.viewHint`（v1 扩展，可选） | `viewHint`（**v2 新增字段**） |
| `contents.voice.dir` | `contents.vits.dir` | `vitsDir` |
| `contents.persona` | 同 | `personaFile` |
| `contents.lines` | 同 | `linesFile` |
| `contents.live2dHint`（v3） | 无 | `live2dHint`（**v3 新增**；仅元信息，见 §4.5） |
| `language`（可选） | 同 | `language` / `voiceLang` / `contentLang` / `langDeclared` / `langSource` / `langWarning`（**2026-12-15 新增**；语言判定与缓存，缺省时客户端推断；旧卡在 readUser 自动补齐） |

一张 v2 卡装完后，`card.json` 长这样（v3 卡版本写 `"3.0"`，并多一个 `live2dHint` 块）：

```jsonc
{
  "id": "xya",
  "name": "星野爱",
  "subtitle": "偶像 · 元气",
  "author": "ChatWaifuL2D",
  "version": "2.0",            // 仅展示用；v1 = "1.0"、v3 = "3.0"
  "builtin": false,
  "voice": "xya",              // 有自带语音 = 卡的 id；没有 = ""
  "vitsDir": "vits",           // 没有语音 = ""（= 沿用宿主声音）
  "live2d": "live2d/xya.model3.json",  // 没有自带外观 = ""
  "viewHint": "full",          // 新增：bust / full / auto
  "linesFile": "",
  "personaFile": "persona.txt"
}
```

一张 v3 卡（人格 + 语音 + Live2D 线索，无内嵌外观）装完后：

```jsonc
{
  "id": "hk416",
  "name": "HK416",
  "version": "3.0",
  "voice": "hk416",
  "vitsDir": "vits",
  "live2d": "",                 // v3 不允许内嵌 Live2D；外观由 avatarBinding 指向用户模型库
  "viewHint": "auto",
  "live2dHint": {
    "names": ["HK416", "HK416_Upload", "416"],
    "motionGroups": ["TapHead", "TapBody", "Idle"],
    "paramSig": "sha1:…",
    "textureCount": 2,
    "preferredModelId": "hk416_full"
  },
  "linesFile": "lines.json",
  "personaFile": "persona.txt"
}
```

> **为什么 `avatar` 在运行时又叫回 `live2d`**：`Index.ets` / `Live2DLoader` 只认入口路径，
> 现在只有 2D 渲染器。保持字段名不变 = 换格式不发散到所有上层代码。
> 等真正的 3D 渲染器落地，运行时再加 `avatarType` 字段（新增字段不破坏兼容）。

---

## 6. `viewHint` 取景语义

同一个 canvas，不同卡的「正确取景」完全不同：**HK416 是半身像**（整幅塞进屏幕就好看），
**星野爱是全身立绘**（canvas 高/宽 ≈ 1.82，整幅塞进屏幕会缩成一小团）。所以取景要按卡声明。

| 取值 | 含义 | 效果 |
|---|---|---|
| `bust`（半身特写） | 只要上半身 | 半身像：按高度适配、底边贴屏幕底。全身立绘：放大后只取画布上部，下半身自然裁掉（`BUST_CROP_H = 0.55`，`BUST_CROP_TOP = 0.02`） |
| `full`（全身） | 整幅完整可见 | 纵向居中、四周留边（`FULL_PAD = 0.92`），按宽高取较小缩放 |
| `auto`（缺省） | 不声明，交给渲染层猜 | 走 `bust` 逻辑，由渲染层按 **canvas 高/宽 ≥ 1.65** 判断是否当全身立绘处理 |

**当前实现细节（诚实说明）**：`rawfile/web/app.js` 的 `normalizeHint()` 只认 `full`，
其余（含 `auto`、`undefined`、拼错的值）**一律当 `bust`**。所以：

- `auto` 目前**等价于 `bust`** —— 所谓「按比例猜」只发生在 `bust` 分支内部；
- 好处是**完全向后兼容**：v1 卡没有 `viewHint` → `auto` → 与改动前的渲染结果逐像素一致；
- 将来若要让 `auto` 真的在「比例接近 1.65」时选 `full`，只需改 `app.js`，卡格式不用动。

建议值：**半身像写 `bust`，全身立绘写 `full`**，不想管就省略（= `auto`）。

---

## 7. 版本与迁移（v1 → v2 → v3）

### 7.1 v1 是什么样

```jsonc
{
  "format": "lcard",
  "version": 1,
  "id": "xya",
  "name": "星野爱",
  "contents": {
    "live2d": { "entry": "live2d/xya.model3.json" },   // ← 写死 live2d
    "vits":   { "dir": "vits" },                        // ← 可选
    "persona": "persona.txt",
    "lines": "lines.json"
  }
}
```

### 7.2 迁移路径：**客户端自动翻译，用户不需要重打包**

v2 客户端读到 `version: 1` 的卡，会把内容块**等价翻译**后走同一条校验 / 落盘路径：

| v1 | 等价于 v2 |
|---|---|
| `contents.live2d` | `contents.avatar { type: "live2d", entry: ..., viewHint: ... }` |
| `contents.vits` | `contents.voice { dir: ..., sampleRate: ... }` |
| `contents.persona` / `contents.lines` | 不变 |

具体代码路径（`entry/src/main/ets/services/CardManager.ets`）：

1. `validateManifest(root)` —— 先判 `format`，再判 `version`
   （`version > SUPPORTED_FORMAT_VERSION` 才拒绝；当前 `SUPPORTED_FORMAT_VERSION = 3`，所以 v1 / v2 放行）。
2. `CardManager.resolveAvatar(contents)` —— `avatar` 优先，没有就回落 `live2d`，
   统一产出 `ResolvedAvatar { type, entry, viewHint, present }`（v1 的 `type` 固定为 `live2d`）。
3. `CardManager.resolveVoice(contents)` —— `voice` 优先，没有就回落 `vits`，
   统一产出 `ResolvedVoice { dir, sampleRate, present }`。
4. `materializeCardJson(root, m)` —— 只面对归一化后的结构，写出的 `card.json`
   **v1 卡和 v2 卡结构完全一致**（v1 卡的 `version` 仍写 `"1.0"`，与改动前逐字相同）。

**v1 的宽松行为被刻意保留**：v1 的 `live2d` 块若 `entry` 为空，老代码是「当这块不存在」，
新代码同样不报错（只有 v2 的 `avatar` 块存在时才会严格报「缺 entry」）。
这样任何历史遗留的 v1 卡都不会因为升级后校验变严而突然装不上。

### 7.3 已装好的卡（重要）

**已安装在沙箱里的 v1 卡（`files/cards/xya/card.json`）都是运行时格式，安装时就已经翻译好了
（内置卡与 `readBuiltin()` 已于 2026-12-12 删除，`rawfile/cards/` 不存在）。** 它们根本没有
`manifest.json`，读取走的是 `readUser()`，不看 `version` 字段，所以：

- 缺 `viewHint` → 默认 `'auto'`（`CardManager.normalizeViewHint()`）→ 与升级前渲染结果一致；
- `vitsDir` / `live2d` 字段名没变，加载逻辑不用改；
- 历史遗留的 `"avatar": ""` 字段**不再被读取**（保留只为不破坏旧文件，见 `RawCardJson`）；卡在哪
  内置与否只看它在不在沙箱。

结论：**不需要迁移脚本，也不需要重装已经装好的卡。**

### 7.4 只加 `viewHint`、不想升版本的情况

如果只是想给**已有的 v1 卡**补上取景，可以不升版本，直接在 v1 的 `live2d` 块里加：

```jsonc
"contents": {
  "live2d": { "entry": "live2d/xya.model3.json", "viewHint": "full" }
}
```

客户端会认（`resolveAvatar()` 读 `live2d.viewHint`）。下次重新导入这张卡后，
`card.json` 里就会出现 `"viewHint": "full"`。

### 7.5 v2 → v3（2026-12-14，已实现）

- **v3 客户端同时接受 v1 / v2 / v3**（`SUPPORTED_FORMAT_VERSION = 3`）；v4+ 明确拒绝。
- **v2 卡含内嵌 live2d：保留兼容 + 自动迁移（2026-12-15 已实现）**。导入时 `validateManifest` 只对 v3+ 拒绝内嵌 Live2D，
  v2 的 `contents.avatar.type="live2d"` / v1 的 `contents.live2d` 继续走 `resolveAvatar()` 兼容路径，
  `materializeCardJson()` 仍写 `live2d`（入口相对卡根），沙箱加载逻辑不变；`diag.log` 留一行
  「v2 卡内嵌 live2d，按兼容路径保留」。
  **迁移（`CardManager.migrateEmbeddedLive2d`，安装成功后 best-effort）**：把内嵌模型目录递归复制到
  `Download/com.livetts.app/live2d/<modelId>/`（`modelId` = 入口文件名去 `.model3.json`；目标入口已存在则跳过；
  拒绝 `..`/绝对路径；上限 500 文件/8 层），并写
  `index.json.avatarBinding[cardId] = { modelId, confidence:"high", basis:["v2-migration"], source:"user", confirmed:true }`
  （已有 `source="user"` 或 `confirmed=true` 的绑定不覆盖；资源目录未授权/写入失败只写 diag，不影响安装）。
  **卡内嵌 `live2d` 入口保留**，运行时优先级仍是 卡内嵌外观 > 绑定模型，加载行为不变。
- 若想彻底迁到 v3：用户模型库已有该模型（迁移写入），把卡重打成 v3（去掉内嵌 live2d、补 `live2dHint`）即可；
  `live2d/bindings.json`（`source:"packager"`）或 `index.json.avatarBinding`（`source:"user"`）都可以继续用。
- **v3 卡内嵌 live2d 一律拒绝**（`contents.anim.type="live2d"`、`avatar.type="live2d"`、旧 `contents.live2d`
  三种写法都报 `CardManager.LIVE2D_IN_CARD_ERROR`），见 §4.4 / §4.5。
- v3 卡 `live2dHint` 透传进 `card.json.live2dHint`；`live2d` 字段为空串（卡里无外观），
  运行时外观由 `index.avatarBinding` → 用户 Live2D 库提供（见 §4.6）。

---

## 8. 3D 预留说明（`avatar.type` 是扩展点）

**加 3D 不需要再升格式版本号。** 设计上做了三件事：

1. **外观块用 `type` 区分**，不再用字段名区分。`avatar.type = "vrm"` 的那一天，
   `entry` 指向 `avatar/xya.vrm`，其余内容块（语音 / 人格 / 台词库）完全复用。
2. **类型是有白名单的**：`live2d` / `vrm` / `gltf` / `spine`。
   白名单外的类型报「未知的外观类型」，白名单内但未实现的报「暂不支持该外观类型」——
   两种都**明确拒绝**，不会把 3D 卡当 2D 卡硬加载导致黑屏。
3. **新增字段一律可选**：3D 需要的额外参数（骨骼映射、材质覆盖、相机距离…）
   都放进 `avatar` 或新的可选块里，老客户端忽略即可，不需要 bump `version`。

真正需要 bump 版本的是**破坏性变更**（比如把 `contents` 改成数组、把 `entry` 改成必填对象）。
判断标准见 §10。

---

## 9. 手机端解码流程（已实现 / 待实现的标注）

```
用户选文件
   ↓
① 扩展名检查（.lcard / .zip 都接受，但内部必须有 manifest.json 或 card.json）
   ↓
② 解压到 cards/_import/out
   ↓
③ 兼容「多套一层文件夹」：如果 out 下只有一个目录且其中含 manifest.json/card.json，就下沉一层
   ↓
④ 读 manifest.json → 校验 format / version(1|2|3) / id / name / contents
   ↓ v3 卡内嵌 live2d → 拒绝「Live2D 模型请单独导入到 live2d/ 目录」；其它失败 → 明确报错，清理临时目录
⑤ 校验 contents 里声明的每个文件都存在（外观 entry / 语音三件套 / persona / lines）
   ↓ 失败 → 报「缺 xxx，这张卡不完整」
⑥ 翻译成运行时 card.json（avatar→live2d、voice→vitsDir、viewHint→viewHint、live2dHint→live2dHint、version→"3.0"）
   ↓
⑦ 移动到 cards/<id>/（**按 id upsert + 原子替换，不再加 `_1` 后缀**，见 §9.2）
   ↓
⑧ 切换生效后由 `CardSession` 写 `cards/active.txt`
   （注意：`CardManager.installOne()` **不碰** active.txt —— 导入与"切到这张卡"
    是两件事，混在一起会出现「导入了一张卡但当前卡莫名变了」）
   ↓
⑨ 加载：
   - 外观（live2d 内嵌；v3 无内嵌时看 index.avatarBinding → 用户 live2d/<modelId>/）
      → Live2DLoader.buildModelUrl() → 注入 Web 层 → reloadModel(url, viewHint)；都没有 → 沿用当前模型
   - 语音（vitsDir）→ VitsEngine.init(沙箱路径)；vitsDir 为空 → 沿用当前语音
   - persona → 读 persona.txt 存到 AppStorage
   - lines → 读 lines.json 给 VitsHost.lines
```

**已实现**：②③④⑤⑥⑦⑨（vits/persona/lines 部分）
**待实现（协议保留，当前实现均不校验）**：① 扩展名提示、`checks` 的 size/sha256 校验、`minAppVersion` 校验、
⑨ 里把 `viewHint` 真正传给 Web 层（`app.js` 的 `reloadModel(dataUrl, hint)` 已经支持第二参数，
ArkTS 侧还没有调用方传它）。

### 9.1 导入入口的唯一性（2026-11-29 修正）

- **资源目录里的 `.lcard` 导入必须走 `CardManager.syncPublicCards()`**，不要绕开它直接 `install(uri)`：
  同步的「已装过」判据来自 `cards/index.json`（来源 zip + size），绕开它就等于每次重装。
- `syncPublicCards()` 只补「新增 / 大小变化」的卡，装完把来源 zip / size 写进索引；「单卡导入」和
  「同步全部」对它是同一件事（已导入且没变的一张都不动）。
- 旧 `.from_root.json` stamp 只用于**一次性迁移**（迁完改名 `*.migrated`），**不再写新 stamp**。
- 界面上的四态对账（`pages/CardPicker.ets`）：已导入 / 有更新 / 未导入 / 已删除。
  判据全部来自 stamp + 沙箱目录 + zip 大小；**已删除用墓碑（tombstone）记录**，
  只有 zip 大小变了才会被重新装回来。
- 删除单卡走 `CardManager.remove(id)`：打墓碑 + 跳过正在使用的那张卡，源 `.lcard` 保留。

### 9.3 `files/cards/index.json` = 「装了哪些卡」的唯一真相源（2026-12-13 落地）

- 结构：`{ version, active, cards: { <id>: { name, manifestHash, installedAt, sourceZip, sourceSize, size, fromRoot } }, removed: [{ name, size }] }`；
  `cards` 的键就是 `manifest.id`，与安装目录名**一一对应**。
- 导入 / 删除 / 切卡 / 列表 / 对账全部走它；`cards/active.txt` 只是「冷启预判 PMX」用的兼容镜像
  （`Index.activeCardIsPmx` 读它）。
- 启动顺序（`CardManager` 构造）：`loadIndex()` → `cleanupDuplicates()` → `reconcileIndex()`；
  旧 `.from_root.json` + `active.txt` 只做一次性迁移，迁完改名 `*.migrated`。
- 安装是 **upsert**：`cards/_import` → `.tmp_<id>` → 旧目录挪 `.old_<id>` →
  `rename(.tmp_<id>, <id>)` → 删 `.old_<id>`；任一步失败都把旧卡挪回去。**禁止**「重名加后缀」
  （`while (exists) id + '_' + n` 正是重复卡的成因）。
- 判重键**不再是源 zip 文件名**，而是 `manifest.id`；墓碑按 `{name, size}`，同名同大小不再自动导入。
- 打包/分发侧约束：**一个 `manifest.id` 只应有一个 `.lcard` 源**。换包请用同名文件替换或删掉旧 zip，
  否则每次同步都会因为「来源 zip 对不上」再 upsert 一次（各 100 MB+ 的复制/解压）。

#### 9.3.1 启动三步与判重规则（从 KB 迁入，2026-12-14）

起因：资源目录导入后沙箱出现 `xya` / `xya_1`、`hk416` / `hk416_1`、`pmx_clukay` / `pmx_clukay_1`
等重复卡（每份 100+ MB），且 `_1` 那份可能是另一版包（例如 `xya_1` 来自 6 MB 的精简 zip，
没有 vits/lines）。用户原话：「应该做个重复校验，app 要有自己的文件管理体系，而不是拆东墙补西墙」。

**`CardManager` 构造时按固定顺序做三件事**：

```
loadIndex()          读 index.json；没有/坏了 → 从 .from_root.json + active.txt 迁移一次
                     （迁移完把旧文件改名 *.migrated，不再参与判断）
cleanupDuplicates()  删「同 id 副本」与安装残留：
                     · <base>_<数字> 且两边的 card.json id 相同 → 删（删前写 diag）
                     · id 不同 / 缺 card.json → 保留并写 diag（可能是用户自己起的名字）
                     · .tmp_* / .old_* → 删（上次安装中途被杀留下的）
reconcileIndex()     索引 ⇄ 目录对账：
                     · 索引有、目录没了 → 删条目（不碰别的）
                     · 目录有、索引没登记 → 收编（手工 hdc push 的老卡也能列出来）
                     · active 指向不存在的卡 → 清空（否则冷启拿着死 id 加载 = 黑屏的一种成因）
```

**判重规则（`syncPublicCards`）**：

- 去重键**不再是源 zip 文件名**（旧 `.from_root.json` 的键就是它，换个资源目录/换 zip 名
  就认不出来 → 重装 → `_1`）。现在按 `index` 里「来源 = 这个 zip」反查 → size 没变且目录
  还在 → 跳过；
- size 变了 → 走 upsert（同 id 直接替换）；如果新包换了 `manifest.id`，装完把旧 id 目录删掉
  （一个来源 zip 也只留一份）；
- 用户删过的卡写**墓碑** `{name,size}`：同名同大小不再自动导入（「删了又回来」最招人烦）；
  换 zip（size 变了）才会重新导入；
- `setRootUri()` **不再清空任何记录**（旧实现清 `.from_root.json`，等于每次重选目录都把
  600 MB 的卡全部重装一遍）。

**已知边界（写在这里避免下一个人踩）**：

- **一个 `manifest.id` 只应有一个 `.lcard` 源**。两个不同文件名的 zip 打同一个 id 时，
  同步会收敛成一份（不出 `_1`），但每次同步都会因为「来源 zip 对不上」再 upsert 一次
  （各 100 MB 的复制/解压）。打包侧请用**同名文件替换**，或删掉旧 zip。
- 收编来的卡（手工推进沙箱）没有 `sourceZip`，删除时不会打墓碑 —— 因为它本来就没有源。
- `manifestHash` 是 `manifest.json`（老卡 `card.json`）的 sha256；迁移来的老条目可能为空。

**闸门**：`_tools/verify-card-fs.ps1`（已并入 `verify-all-app.ps1`）：

- 源码契约：禁止「重名加后缀」、必须有 upsert 四要素 / index API / 启动三步 / `sanitizeId`；
- 离线夹具：`xya` + `xya_1`（同 id）判重复、`foo` + `foo_1`（id 不同）不误删；
- 真机审计（App 在跑才跑）：无同 id 副本、无 `.tmp_`/`.old_` 残留、index ⇄ 目录双向一致、
  `active` 在 index 里、`active.txt` 与 `index.active` 一致；
- `-E2E`：真机重复导入（同 id 换包 / 换 zip 名）后断言只剩 1 份。

---

## 10. 版本兼容策略

**客户端只认自己支持的版本**：

```ts
if (manifest.version > SUPPORTED_FORMAT_VERSION) {
  // 明确拒绝，而不是尝试解析
  throw new Error(`这张卡需要更新的 App（格式 v${manifest.version}），请升级`);
}
if (manifest.minAppVersion !== undefined && appVersion < manifest.minAppVersion) {
  throw new Error('这张卡要求 App 版本 ≥ ' + manifest.minAppVersion);
}
```

当前 `SUPPORTED_FORMAT_VERSION = 3`，即：**v1 只读兼容 + v2 / v3 完整支持**，v4+ 拒绝。

**向后兼容原则**：

- 新增字段一律**可选**，读的时候缺省即用默认值 → **不 bump 版本**；
- 重命名字段 / 改结构 / 收紧必填 → **bump 版本**，且客户端继续读老版本；
- 枚举值（`avatar.type`、`viewHint`）新增也**不 bump**：老客户端明确报「不支持」即可。

---

## 11. PC 打包工具构想（**不开发，只约定**）

```
lcard.exe
├── 输入：一个工作目录
│   ├── live2d/ 或 vrm/（用户拖进来的外观模型）
│   ├── vits/（.pth 或已转换的 .ms）
│   ├── persona.txt
│   └── lines.json
├── 处理：
│   1. 识别外观类型 → 写 avatar.type / avatar.entry（并让用户选 viewHint）
│   2. .pth → ONNX → .ms（复用 vits/scripts 里现有的转换链）
│   3. 音素表对齐（把 meta.json 的 symbols 写进 vits/meta.json）
│   4. 计算每个文件的 size / sha256
│   5. 生成 manifest.json（version = 2）
│   6. 打包成 zip，改名为 .lcard
└── 输出：myrole.lcard
```

**关键设计约束（留给未来实现）**：

- **转换失败要明确报错**，不能产出半成品卡；
- **VITS 必须 `.ms`**（端侧没有 PyTorch / converter_lite）；
- **Live2D 只需原样复制**（内联在端侧做，不必在 PC 预处理）；
- **`voice` 是可选块**（2026-12-13 起；缺省 = 沿用宿主声音）：打包器可以只打「外观 + 人格 +
  台词库」的卡，不必强行塞 100 MB 语音。

---

## 12. 安全与体积

| 项 | 处理 |
|---|---|
| **路径穿越**（`../`） | 解压前检查 zip 内条目名，拒绝含 `..` 的（`zlib` 从 API 13 起也会拒） |
| **超大卡** | 限制解压后总大小（建议 500 MB）和文件数（建议 2000） |
| **体积参考** | 纯外观卡 ~20 MB；带 TTS 的完整卡 ~120 MB |
| **压缩率** | `.ms` 和贴图已经是压缩格式，zip 几乎无收益 —— 可用 store 模式，省 CPU |

---

## 13. 与现有实现的对应关系

| 规范 | 现有代码 | 状态 |
|---|---|---|
| zip 解压 + 多套一层兼容 | `CardManager.install()` | ✅ |
| `manifest` v1 / v2 / v3 校验 | `CardManager.validateManifest()` | ✅ 结构校验（v3 禁内嵌 live2d；v1/v2 兼容；`anim` 声明的 rig/expressions/materials/idleBaked 也校验文件存在）。**`checks` / `minAppVersion` 当前既不读也不校验**（`LcardManifest` 里没有 `checks` 字段）—— 第三方做卡不要依赖它们 |
| v3 烘焙文件读取（rig/expressions/materials/idle/report） | `CardManager.resolveAnim/readUser/materializeCardJson` + `PmxLoader.build` + `EngineBridge.loadPmxCard` + `engine-host.html` + 引擎 `pmx.js` | ✅ 2026-12-15：随 PMX load 注入 `baked`；rig→语义骨、expressions→语义组、idle→关键帧待机、report→diag；`materials.json` 只读提示（默认不自动隐藏，显式 `applyBakedMaterialHints`）；无烘焙回退运行时推断 |
| manifest `anim.expressionsMap` / `anim.hide` | `CardManager` → `CardInfo.animExpressionsMap/animHide` → `PmxLoader` → 宿主页 `bundle.expressions` / `bundle.hide` | ✅ 2026-12-15 接线（此前引擎支持、App 未传）；`hidePatterns` 不自动抄 |
| v2 → v3 自动迁移 | `CardManager.migrateEmbeddedLive2d()`（`installOne` 成功后） | ✅ 内嵌 live2d 复制到 `live2d/<modelId>/` + `index.json.avatarBinding`（`source="user"`，`basis=["v2-migration"]`）；幂等、不覆盖用户绑定、失败只写 diag；卡内嵌入口保留 |
| v1 → v2 自动迁移 | `resolveAvatar()` / `resolveVoice()` | ✅ |
| v2 内嵌 live2d 兼容（v3 客户端） | `validateManifest()`（仅 v3+ 拒绝）+ `materializeCardJson()` | ✅ 保留原加载路径，不强制迁移（§7.5） |
| `contents.live2dHint` 解析 / 透传 | `resolveLive2dHint()` / `hintFromRaw()` / `card.json.live2dHint` / `CardInfo.live2dHint` | ✅ v3 |
| Download 四目录 + README | `ResourceDir.ensureLayout()`（`CardManager.ets`） | ✅ `cards/ live2d/ models/ mods/` + `README.txt`（无 `live2dcore/`；Core 只放 `mods/`）；Index 授权/恢复/启动 + Cards 选目录调用 |
| Live2D Core 查找 / 注入 / 开发者模式 | `services/Live2DCore.ets` + `services/DevMode.ets` + `services/EngineBridge.ets` + `rawfile/web/engine-host.html` | ✅ `rawfile(仅 cloud) → mods(仅开发者模式) → 不可用占位`；local 构建不含 Core；`files/dev_mode.txt` 默认 off；设置 → 高级显示 `Live2D Core：内置/来自 mods/未安装`；闸门 `verify-core-loader.mjs` |
| Live2D 模型库扫描 / `models.json` | `Live2DLibrary.scanModels()` / `writeModelsManifest()`（`services/Live2DLibrary.ets`） | ✅ `live2d/<modelId>/*.model3.json` + forCard.txt + cdi3 指纹 |
| `live2d/bindings.json` 读取 / 合并 | `Live2DLibrary.readBindings()` + `CardManager.mergeAvatarBindings()` | ✅ 写入 `index.json.avatarBinding`；**用户选择优先**；拒绝记录 `avatarDismissed` |
| 自动匹配（显式/推荐/指纹/名字/动作组/贴图数） | `Live2DLibrary.matchModel()` / `matchCard()` / `bestAutoBind()` / `sync()` | ✅ 简化实现 + confidence；high 且唯一领先才自动绑定，不猜 |
| 卡片页「外观绑定」UI + 切卡一次确认 | `pages/Cards.ets`（`BindSheet` / `ConfirmSheet` / `appearanceLine`） | ✅ 显示绑定模型名或「未绑定外观」；候选+全库手选；确认/拒绝落盘 |
| 绑定模型参与运行时外观加载 | `Index.applyLive2dNow()` → `Live2DLibrary.boundCardFor()` | ✅ 无内嵌外观/PMX 时按绑定加载（新旧引擎）；缺失/不可访问回落「沿用当前模型」 |
| `manifest` → `card.json` 翻译 | `CardManager.materializeCardJson()` | ✅ |
| `card.json` 读取 | `CardManager.readUser()` | ✅（`viewHint` 已读，缺省 `auto`；`readBuiltin()` / 内置卡已于 2026-12-12 删除） |
| 取景提示给到渲染层 | `CardInfo.viewHint` → `reloadModel(url, hint)` | ⚠️ ArkTS 侧字段已有，`Index.ets` 尚未传参 |
| 无语音标注 | `CardManager.summaryOf()` | ✅（`无自带语音 · 沿用宿主声音`） |
| Live2D 内联 | `Live2DLoader.buildModelUrl()` | ✅ |
| VITS 加载 | `Index.loadVoice()` | ✅ |
| 人格 override | `PersonaEdit` + `AppStorage` | ✅ |
| size/sha256 校验 | — | ❌ 待实现 |
| `minAppVersion` 检查 | — | ❌ 待实现 |

### 运行时 `card.json` 字段总表

| 字段 | 来源 | 缺省 |
|---|---|---|
| `id` / `name` / `subtitle` / `author` | manifest 同名 | — |
| `version` | `"3.0"`（v3 卡）/ `"2.0"`（v2 卡）/ `"1.0"`（v1 卡） | `"1.0"` |
| `builtin` | `false`（运行时固定写 false；内置卡已删除，字段不再被读取） | `false` |
| `voice` | 有自带语音 = 卡 id；否则 `""` | `""` |
| `vitsDir` | `voice.dir` / `vits.dir` | `""`（= 沿用宿主声音） |
| `live2d` | `avatar.entry` / `live2d.entry` | `""` |
| `anim` | `contents.anim` / `avatar{type:"pmx"}`（2026-12-12 新增）；v3 还含 `rig/expressions/materials/idleBaked/expressionsMap/hide`（2026-12-15） | 无（纯 Live2D 卡） |
| `live2dHint` | `contents.live2dHint`（v3，仅元信息；没有就不写） | 无 |
| `viewHint` | `avatar.viewHint` / `live2d.viewHint` | `"auto"` |
| `linesFile` | `contents.lines` | `""` |
| `personaFile` | `contents.persona` | `""` |
