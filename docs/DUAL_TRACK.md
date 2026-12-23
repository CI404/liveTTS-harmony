# 双形态与分发边界（DUAL TRACK）

LiveTTS 采用「一包两形态」：同一个应用包 `com.livetts.app`、同一版本号，通过两个构建 flavor 区分使用场景。
本地优先是默认姿态；联网是 `cloud` 形态下由用户显式开启的可选项。

## 1. 两形态

| | `local`（上架版） | `cloud`（GitHub 版） |
|---|---|---|
| 用途 | 应用商店分发，纯本地 | GitHub Release / 侧载，可选用云端能力 |
| `INTERNET` 权限 | 无 | 有 |
| 分发渠道 | AppGallery | GitHub Release / 侧载 |
| 联网入口 | 无 | 用户主动切到「联网模式」并同意后可见 |
| Live2D Core | 不随 HAP 分发；用户自备后放 `Download/com.livetts.app/mods/` | 构建前自备 Core；随构建 HAP 打包 |

两形态**同包名、同版本**，**不能同机并存**：后装会覆盖先装。同证书覆盖安装时，共享的沙箱 `files/` 与公共目录
`Download/com.livetts.app` 数据保留；若签名不同，系统可能要求卸载旧版——卸载会清空沙箱，公共目录里的文件不受影响。

## 2. 边界

1. **离线优先**：`local` 包不得声明 `INTERNET` 或任何定位权限；启动/构建脚本会检查 `module.json5`。
   除 `services/CloudTools.ets` 与 `services/CloudLlmEngine.ets` 外，其他 ArkTS 服务不直接发起网络请求。
2. **联网必须显式同意**：`cloud` 的云端对话与联网工具默认关闭，需用户切换联网模式并逐项同意隐私说明；
   用户可随时切回本地模式。API Key 仅保存在本机（优先 HUKS，失败时降级 preferences 并标注），不写入日志、不上传给维护者。
3. **源码与产物分离**：仓库只放源码、构建脚本与必要的小型词典数据；**不放**角色卡、模型权重（GGUF / `.ms`）、
   Live2D Core、签名证书或密码。维护者的 GitHub Release HAP 是 `cloud` 构建且内置 Core，属于构建产物，
   其内嵌 Core 的授权不来自本项目许可证。
4. **数据目录共享**：公共目录固定为 `Download/com.livetts.app/{cards,live2d,models,mods}`；两形态共用。
   应用沙箱 `files/` 同样共用，覆盖安装不会丢记忆、状态、日记和云端配置。
5. **可复现构建**：任何 flavor 在发布前都应能由仓库源码与自备依赖重建；`local` 与 `cloud` 都要分别验证。
   涉及联网的改动不得削弱 `local` 的离线约束（无权限、无入口）。

## 3. 相关文档

- [`BUILD_FLAVOR.md`](BUILD_FLAVOR.md)：构建命令、产物路径、签名与 Core 处理
- [`CLOUD_LLM.md`](CLOUD_LLM.md)：云端对话（OpenAI 兼容接口）与密钥存储
- [`CLOUD_TOOLS.md`](CLOUD_TOOLS.md)：联网工具（天气/时间/百科/汇率/算式/单位）的数据源与隐私边界
