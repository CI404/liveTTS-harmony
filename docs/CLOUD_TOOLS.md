# 联网智能（CloudTools）—— 仅 cloud flavor 的联网工具层（国内源优先 + 海外兜底 + 按地区自动切换）

> **开源整理说明**：本文是开发期设计/实现记录的整理版，保留供参考；文中提到的 `verify-all-app.ps1`、`verify-build-flavor.ps1`、`DEVICE_QA_*` 等为开发期内部 QA / 证据，不随本仓库提供。`<local-workdir>`、`<private-cards>` 表示开发机本地目录或未分发的私有测试资产；当前可执行入口以仓库根 README 与 `_tools/` 为准。

日期：2026-12-14（2026-12-14 晚按用户新要求改造：面向国内用户，国内源优先、合法合规、可配置 provider、按地区自动切换）。
状态：**MVP 已实现**；仅在本机 / 构建机完成编译与离线闸门，**未真机安装/交互验证**。
关联：`docs/BUILD_FLAVOR.md`、`docs/BACKLOG_CLOUD_LLM.md`、`docs/CLOUD_LLM.md`、`docs/KNOWLEDGE_BASE.md`。
> 2026-12-19 现状：cloud flavor 对外称 GitHub 版（同包名 `com.livetts.app`，见 `docs/BUILD_FLAVOR.md`）；上方「未真机」为 12-14 写作时点（真机验收范围见 `docs/DEVICE_QA_*`）。
闸门：`_tools/verify-cloud-tools.mjs`（`verify-all-app.ps1` 第 13 项）；`_tools/verify-build-flavor.ps1` 第 5 组。

## 0. 一句话

联网版（cloud flavor）+ 联网模式 + 用户开启「联网智能」后：
- **默认自动判定地区**（只用系统区域/语言/时区，**不定位、不做 IP 定位**）：
  - 国内 → **和风天气 QWeather**（主）/ **高德地图**（备）优先；无 Key、失败或超时 → 回落海外兜底；
  - 海外 → 海外源（Open-Meteo、Wikipedia、Frankfurter）优先；失败可回落国内源（若已配置 Key）；
- 设置页可手动覆盖 `数据源偏好：自动（按地区）/ 仅国内 / 仅海外`（默认自动）；
- 结果文案与 diag 标明 `数据来源=国内/海外`；**仅国内模式绝不发起境外请求**；
- 工具 id 保持不变：`weather` / `time` / `wiki` / `fx` / `calc` / `unit`（`CloudLlmEngine` 的 tools schema 同步使用这套名字）。

## 1. 边界与门控

| | 商店版 local flavor | 联网版 cloud flavor + 本地模式 | 联网版 cloud flavor + 联网模式 |
|---|---|---|---|
| `ohos.permission.INTERNET` | **无** | 有（清单如此，但当前模式不联网） | 有 |
| 「联网智能」设置入口 | **不渲染** | 渲染（可预先配置） | 渲染 |
| `CloudTools.requires()`（`isCloudFlavor() && current()==='cloud'`） | false | **false** | true |
| 工具可用（`isEnabled()`） | false | false | 还需隐私同意 + 总开关 + 单工具开关 |
| 实际网络请求 | 无（无权限 + 调用点被门控） | 无 | 仅命中工具且开关开着、且数据源允许时 |

- 门控三道：`requires()`（cloud flavor + 联网模式）→ `isEnabled()`（隐私同意 + 总开关）→ 单工具开关；
  最底层 `requestJson()` 在 `http.createHttp()` **之前再查一次**，防绕过。
- local flavor：`Index` 的 `CloudTools.init`/对话钩子只在 `InferenceMode.isCloudFlavor()` 分支；
  `Cards` 的「联网智能」入口只在 `isCloudFlavor()` 内；`CloudToolsSettings` 所有引用 CloudTools 的方法都有
  `cloudAllowed` 守卫（深链只显示「纯本地版本」）。网络 API 只允许出现在两个 cloud flavor 专属模块：
  `services/CloudTools.ets` 与 cloud-llm 的 `services/CloudLlmEngine.ets`（后者由 `cloudRouteActive`/
  `InferenceMode.isCloudFlavor()` 门控，由 `verify-cloud-llm.mjs` 第 14 项详查）。
- **诚实说明**：两个 flavor 共用源码，local 包仍会编译进休眠的 `CloudTools.ets`（无 INTERNET 权限、
  入口隐藏、调用点全被门控，运行期不可达、无法联网）；要物理剔除需按 flavor 拆 source set（未做）。

## 2. 工具清单与参数（工具名/schema 不变）

| 工具 id | 名称 | 参数（CloudLlmEngine tools schema） | 数据源（国内 / 海外） | 本地/联网 |
|---|---|---|---|---|
| `weather` | 天气 | `city?`（可选） | 国内：和风 QWeather（主）→ 高德（备）；海外兜底：Open-Meteo（+ OSM Nominatim 城市名兜底） | 联网 |
| `time` | 时间 / 日期 / 时区 | 无参 | 本机时钟 | 本机 |
| `wiki` | 百科摘要 | `query`（必填） | 国内：暂无可靠免费源；海外：Wikipedia REST summary（zh/ja/en） | 联网 |
| `fx` | 汇率换算 | `from`、`to`（`amount` 仅在 executeToolCall/自然语言里兼容，schema 不暴露，默认 1） | 国内：暂无可靠免费源；海外：Frankfurter（欧洲央行参考汇率） | 联网 |
| `calc` | 算式计算 | `expr` | 本机递归下降解析（不用 eval） | 本机 |
| `unit` | 单位换算 | `value`、`from`、`to` | 本机单位表（长度/重量/温度/体积/速度） | 本机 |

- `executeToolCall(toolId, argsJson)` 同时兼容新字段 `query`/`expr` 与旧字段 `topic`/`expression`
  （`CloudLlmEngine` 已切到 query/expr；切换期不断）。
- 天气：当前天气 + 今日/未来两天高低温与天气现象；数据源提供时显示降水概率/降水量
  （和风新 v1 日预报有 `precipitation.probability`/`amount`；高德天气不提供降水概率，只显示天气现象与高低温；
  Open-Meteo 提供降水概率）。默认回答当前 + 3 日；问「明天/后天」聚焦对应日。
- 城市来源：句子里临时指定（「北京今天天气」→ 北京）→ 设置里的「我的城市」；提取结果必须通过
  `validateCity`，否则回退设置城市。城市名拼 URL 前一律 `encodeURIComponent`。
- TTS：ja 台词不含阿拉伯数字/英文（G2P 会吞）；数字用假名（`jaKanaInt` 等）。
- 失败不编造：无 Key / 无网络 / 城市找不到 / Key 无效 / 配额用完 → 明确中文说明 + ja 短句；
  「仅国内」下 wiki/fx 直接提示不可用，**不会**发境外请求。
- 1.0 误用的 `@kit.WeatherServiceKit`（`SystemCapability.Weather.Core` 未对第三方开放，真机恒
  `1011900001`）与 `@kit.LocationKit`（`APPROXIMATELY_LOCATION`/`LOCATION` 定位）**已废弃、不再使用**；
  本项目不申请定位权限，城市由用户填写/对话指定。

## 3. 数据源（国内主选 + 海外兜底）

### 3.1 国内主源：和风天气 QWeather（天气 + 城市搜索，主选）

- 申请：<https://console.qweather.com>（注册/登录 →「设置」查看 **API Host** →「项目管理」创建 **API Key**）。
  本 App 使用 **API Host + API Key**（`X-QW-Api-Key` 请求头）；**不实现 JWT**（官方推荐 JWT，但需要
  Ed25519 签名与密钥管理，超出本轮；官方文档提示 2027 年起将逐步限制 API KEY 的每日请求量，届时需升级 JWT）。
- 接口（新 v1，官方文档 <https://dev.qweather.com/docs/api/>）：
  - 城市搜索 `GET https://<API Host>/geo/v2/city/lookup?location=<城市>&number=5&lang=zh`
  - 实时天气 `GET https://<API Host>/weather/v1/current/{latitude}/{longitude}?localTime=true&lang=zh`
  - 每日预报 `GET https://<API Host>/weather/v1/daily/{latitude}/{longitude}?days=3&localTime=true&lang=zh`
  - API Host 是每个开发者账号独立的域名（形如 `xxxx.qweatherapi.com`），见[官方 API Host 文档](https://dev.qweather.com/docs/configuration/api-host/)；
    旧公共域名 `devapi.qweather.com` 于 2026-01-01 停止、`api.qweather.com`/`geoapi.qweather.com` 于 2026-06-01 停止
    （[公告](https://blog.qweather.com/announce/public-api-domain-change-to-api-host/)）。
  - 本 App 只接受 `*.qweatherapi.com` 的 Host（`validateQWeatherHost`），避免把 Key 发到其它域名。
- 认证与 Key 安全：Key 只通过 `X-QW-Api-Key` 请求头发送（不放在 URL、不写日志、不进 LLM 消息）；
  UI 为密文输入（`InputType.Password`），已保存 Key 不回显；只存本机沙箱 `files/cloud_tools.json`。
- 免费额度/条件（官方[按量计费定价](https://dev.qweather.com/docs/finance/pricing/)）：
  天气与基础服务（含 GeoAPI）每月 **0–50,000 次请求 CNY 0**，之后 950,000 次 CNY 0.0007/次，按月阶梯累进；
  最低计费 0.01 元。原免费订阅的 1000 次/天已于 2025-04-01 合并进按量计费
  （[公告](https://blog.qweather.com/announce/free-subscription-service-update/)）。
- 注册/实名：需邮箱 + 手机号注册（不支持临时/一次性邮箱手机号），首次使用选择**个人开发者**或企业开发者
  （[开发者类型](https://dev.qweather.com/docs/account/developers/)）。按官网/控制台实际要求完成开发者认证。
- 条款/署名：遵循[和风天气开发者许可协议](https://www.qweather.com/terms/developers-eula)与[服务条款](https://dev.qweather.com/docs/terms/tos/)；
  按[注明来源](https://dev.qweather.com/docs/terms/attribution/)要求显示「和风天气」或「QWeather」以及 API 响应
  `metadata.attributions` 的全部内容。本 App 在天气结果末尾与 LLM 摘要中带上
  `和风天气 QWeather` + `metadata.attributions`（来自 current/daily 响应）。
- 缓存：和风允许按[缓存最佳实践](https://dev.qweather.com/docs/best-practices/cache/)缓存；本 App 仅在城市解析
  （GeoAPI）做进程内单城市 7 天缓存，不缓存完整天气结果（后续可加 10–15 分钟 TTL）。

### 3.2 国内备源：高德地图（天气 + 地理编码）

- 申请：<https://lbs.amap.com> 注册 → 完成**个人认证开发者** → 控制台「应用管理/创建应用和 Key」创建
  **Web 服务 API Key**（`restapi.amap.com` 用）。
- 接口（官方文档 <https://lbs.amap.com/api/webservice/guide/api/georegeo>、<https://lbs.amap.com/api/webservice/guide/api-advanced/weatherinfo>）：
  - 地理编码 `GET https://restapi.amap.com/v3/geocode/geo?key=<Key>&address=<城市>` → 取 `adcode` + `location`
  - 实况天气 `GET https://restapi.amap.com/v3/weather/weatherInfo?key=<Key>&city=<adcode>&extensions=base`
  - 预报天气 `GET https://restapi.amap.com/v3/weather/weatherInfo?key=<Key>&city=<adcode>&extensions=all`
  - 高德天气不提供降水概率/降水量的结构化字段（本 App 只显示天气现象与高低温；降水概率仅和风/Open-Meteo 有）。
- 配额（官方[开放平台基础服务计费说明](https://lbs.amap.com/pages/base_service_price)）：
  **未认证开发者月配额 0**；**个人认证开发者：天气预报 5,000 次/月、QPS 3**；地理编码等基础 LBS 服务有个人认证
  月配额（以控制台/定价页为准，超出按阶梯价计费，0~30 万次 30 元/万次）。
- 条款（[高德地图开放平台服务协议](https://lbs.amap.com/pages/terms/)，更新 2025-12-03）：
  - 第 3.1 条：自然人**为个人研究学习目的**、认证为个人认证开发者并签署协议后，可享基础服务每月免费额度；
    非个人研究学习目的/商业用途需另行购买技术服务许可或提交工单；
  - 第 3.5 条：**不得直接存储、缓存或技术手段抓取本服务内部数据**——本 App 对高德数据**不做缓存**、只展示结果；
  - 第 4.5 条：每个应用单独申请 Key、妥善保管，不得向第三方披露；本 App 只在本机保存用户自备 Key，
    只发送给 `restapi.amap.com`，不写日志。
  - 第 4.6 条：与高德服务器交互产生的相关数据归高德所有；商业/企业使用需购买许可。
- 高德 Key 拼进 URL（高德接口要求 `key` 查询参数），拼前 `encodeURIComponent`，不记录 URL/Key。

### 3.3 海外兜底源（保留，可关闭 / 仅做兜底或仅海外）

| 服务 | 用途 | 认证 | 主要条款/限制 | 本 App 的署名/做法 |
|---|---|---|---|---|
| [Open-Meteo](https://open-meteo.com/)（geocoding + forecast） | 海外天气兜底 | 无 Key | 免费 API 仅限非商业用途；<10,000 次/天等限额；数据 [CC BY 4.0](https://open-meteo.com/en/licence)；商业使用需商业许可（[Terms](https://open-meteo.com/en/terms)） | 结果注明 `数据来源=海外：Open-Meteo.com（CC BY 4.0）` |
| [OpenStreetMap Nominatim](https://nominatim.openstreetmap.org/) | Open-Meteo 的中文城市名兜底解析（国内源路径不调用） | 无 Key | [OSM Nominatim usage policy](https://operations.osmfoundation.org/policies/nominatim/)：≤1 次/秒、需可识别 User-Agent、需缓存、禁止自动补全/批量抓取；数据 © OpenStreetMap contributors，ODbL | 仅在 Open-Meteo geocoding 无结果/中文名匹配到无人口小地名时兜底一次；进程内单城市缓存 7 天；带 UA；结果注明 `© OpenStreetMap contributors（ODbL）` |
| [Wikipedia REST API](https://www.mediawiki.org/wiki/API:REST_API) | 百科摘要（zh/ja/en） | 无 Key | Wikimedia [Terms of Use](https://wikimediafoundation.org/our-work/policy/terms-of-use/) / User-Agent policy；内容 CC BY-SA 4.0（部分 GFDL） | 带 UA；结果注明 `数据来源=海外：xx.wikipedia.org，CC BY-SA 4.0` |
| [Frankfurter](https://frankfurter.dev/) | 汇率（海外兜底） | 无 Key | 开源免费无 Key；数据来自欧洲央行等官方来源的参考汇率（非交易价）；各数据源仍受各自条款约束 | 结果注明 `数据来源=海外：Frankfurter / 欧洲央行参考汇率`，不发送金额 |

> 海外源只有在：① 数据源偏好=自动且自动判定为海外，或 ② 自动且国内地区但国内源无 Key/失败/超时回落，
> 或 ③ 手动选择仅海外 时才会被请求。选择**仅国内**时不会发出任何境外请求（`verify-cloud-tools.mjs` 断言回落链与顺序）。

### 3.4 为什么国内 wiki / fx 没有接国内源（调研结论）

要求是「国内可直连的百科/汇率源优先」；调研后**没有找到同时满足“稳定 + 合法 + 个人免费/低门槛 + 可直连”的
国内百科/汇率公共 API**，因此这两个工具保留但**自动模式走海外兜底并标明数据来源=海外**，仅国内模式下明确不可用：

- **百度百科**：没有公开的免费无 Key 百科 API。百度智能云千帆的[百度百科接口](https://cloud.baidu.com/doc/qianfan-api/s/Pmwbl4slf)
  需要百度智能云 API Key/账号与计费体系（非免费无 Key 公共接口）；接入成本与条款复杂度超出本轮，未接入。
- **天行数据（TianAPI）**：官方[常见问题](https://www.tianapi.com/article/47)明确**必须完成实名认证**才可使用；
  接口分计次计费与会员免费两类，普通免费会员每个免费接口每天 100 次，高级/黄金会员才有更高额度；需 Key。
  不符合「稳定 + 低门槛 + 对用户免 Key」的定位。
- **聚合数据（Juhe）**：官方[货币汇率接口](https://www.juhe.cn/docs/api/id/23)流程为注册 → 申请和认证（实名）→
  在线测试 → 充值购买；[用户服务协议](https://www.juhe.cn/legal)要求实名认证，部分产品个人实名用户不可用。
  需注册/实名/付费，未接入。
- **中国银行外汇牌价**：无官方免费公开 API；抓取网页违反站点条款，未采用。
- 因此 `wiki` / `fx` 在「仅国内」下返回明确不可用说明（不发境外请求）；在「自动/仅海外」下走海外兜底，
  结果标 `数据来源=海外`。未来若接入国内源，只需在 `fallbackProviderOrder([domestic], [overseas])`
  的 domestic 列表加入并在文档/闸门补端点与隐私说明即可。

## 4. 按地区自动切换（不用定位、不用 IP）

### 4.1 地区判定（`CloudTools.detectRegion()`，仅 `init()` 时执行一次）

1. `i18n.System.getSystemRegion()`（`@kit.LocalizationKit`）有值 → 以它为准：**`CN` = 国内，其它任何值 = 海外**
   （`HK`/`MO`/`TW` 按海外处理，因为数据源/合规按中国大陆口径）；来源显示「系统区域」。
2. 否则 `i18n.System.getSystemLocale()`（如 `zh-Hans-CN`、`zh_CN`、`en-US`）解析最后一段地区码，同上判定；来源「系统语言」。
3. 否则 `i18n.getTimeZone().getID()` 与国内时区表比对：`Asia/Shanghai`、`Asia/Chongqing`、`Asia/Harbin`、
   `Asia/Urumqi`、`Asia/Kashgar`、`PRC` → 国内；其它 → 海外；来源「系统时区」。
4. 都取不到 → 默认**国内**（面向国内用户；自动模式下国内无 Key/失败仍会回落海外）；来源「默认」。

- 只用**本地系统信息**，不申请 `LOCATION`/`APPROXIMATELY_LOCATION`，不调用 LocationKit，不做 IP 定位/不联网查询归属地。
- 换地区/换系统语言后**下次初始化重新判定**（不会每次请求都读）。设置页显示「自动检测到的地区：国内/海外 · 来源」。
- 闸门 `verify-cloud-tools.mjs` 断言判定顺序（区域 → 语言 → 时区 → 默认）、CN→国内/非 CN→海外夹具、
  时区表夹具、手动覆盖矩阵。

### 4.2 数据源偏好（设置页，默认自动）

| 偏好 | 天气/城市（`weather`） | 百科（`wiki`）/ 汇率（`fx`） | 时间/算式/单位 |
|---|---|---|---|
| **自动（按地区）** | 国内地区：已配置的国内源 `[和风, 高德]` → 失败/无 Key/超时回落 `[Open-Meteo]`；海外地区：`[Open-Meteo]` → 失败可回落 `[和风, 高德]`（若已配置） | 国内暂无源 → 直接海外 `[Wikipedia]` / `[Frankfurter]`（结果标 数据来源=海外）；海外地区同 | 本机，不受影响 |
| **仅国内** | 只 `[和风, 高德]`；无 Key/失败 → 明确提示去配置 Key，**不请求境外** | 国内暂无源 → 明确不可用，**不请求境外** | 本机，不受影响 |
| **仅海外** | 只 `[Open-Meteo]`；不请求和风/高德 | 只 `[Wikipedia]` / `[Frankfurter]` | 本机，不受影响 |

- 国内天气源顺序固定：**和风天气（主）→ 高德（备）**；只有已配置完整 Key 的源进入候选。
- 每次回退尝试都有超时（连接 6 秒 / 读取 9 秒，`requestJson`）；任一源成功即返回；全部失败给出去重后的
  提供商错误原因（Key 无效/配额/网络等）+ 申请指引，**不包含 Key/URL**。
- 结果标记：`zh` 末尾带 `（数据来源=国内：… / 数据来源=海外：…）`；`summary`/LLM 工具消息带
  `数据来源=国内/海外；提供方=…；归因=…`；`CloudToolChatResult.sourceKind`（`domestic`/`overseas`/`local`）、
  `providerId`；diag 只记 `tool/source/provider/ok/ms/err`。

## 5. 隐私与数据出境

**首次开启弹窗（`CloudTools.PRIVACY_TITLE / PRIVACY_MESSAGE`）** 明确说明：按系统区域/语言/时区（本地信息，
不使用定位、不做 IP 定位）自动优先国内源；自动模式下国内源未配置/失败/超时会回落境外服务并在结果标明
`数据来源=海外`；问天气发送城市名、问百科发送查询词、问汇率发送货币代码；Key 只存本机沙箱、不写日志；
可设为「仅国内」禁止一切境外请求或随时关闭总开关。

| 用户行为 / 模式 | 发送给谁 | 发送内容 | 不发送 |
|---|---|---|---|
| 开启联网智能（同意） | 无网络请求 | 仅写本机 `files/cloud_tools.json` | — |
| 国内地区自动 + 和风/高德已配置 | 和风天气 / 高德 | 城市名、目的地经纬度（仅和风）、`adcode`；和风 Key 在请求头 / 高德 Key 在查询参数 | 定位权限/系统位置、对话全文、账号 |
| 国内地区自动 + 国内无 Key/失败 → 回落 | Open-Meteo（+ 必要时 Nominatim） | 城市名、经纬度；**结果标明数据来源=海外** | 定位、对话全文 |
| 自动/仅海外 + wiki | Wikipedia（zh/ja/en） | 查询词 | 对话全文、Key |
| 自动/仅海外 + fx | Frankfurter | 源/目标货币代码 | 金额、对话全文 |
| 仅国内 | **只**和风/高德 | 同上 | **不向任何境外服务发送**；wiki/fx 不可用 |
| 时间/算式/单位 | 无 | — | — |
| 其它对话 | 原流程（本地 LLM / 云端 LLM） | — | 工具层不接触 |

- 数据出境：默认自动模式下，**国内地区若配置了国内 Key 且请求成功，不会出境**；仅当国内源未配置/失败/超时
  回落，或用户选择仅海外/系统判定海外时，才会向境外服务发送上表数据（并在结果标明）。设置「仅国内」可完全避免出境。
- 设置持久化：本机沙箱 `files/cloud_tools.json`（`enabled/privacyAccepted/city/disabled/sourcePref/qweatherHost/qweatherKey/amapKey`）。
  **Key 只存本机沙箱，不写日志、不回显、不进 LLM 消息、不上传**；界面使用 `InputType.Password`，留空保持不变，
  可「清除」。未来可迁移到 HUKS 安全存储。
- 日志：CloudTools diag 只记 `tool/source/provider/ok/ms/err` 与「城市已设置/Key 已配置」布尔态，
  **不记城市名、查询词、Key、完整 URL**；Index 工具日志同样只记 `tool/source/provider/ok/ms/err`。
- 无系统定位、无 IP 定位、无位置权限；不发送对话全文、账号、设备标识。
- 合规提示：海外兜底源的条款/数据出境按上表；国内源的免费额度与用途限制见 §3；商业化前必须复核
  Open-Meteo 非商业条款、QWeather 计费/EULA、高德个人认证/商业许可与各源隐私政策，并更新应用隐私政策。

## 6. 对话接入与 LLM 注入接口

- `pages/Index.ets`（`VitsHost`）：`aboutToAppear` 仅在 `isCloudFlavor()` 内 `CloudTools.init`；
  `chat()` 在 `IntentRouter.route` 之前，仅当 `InferenceMode.isCloudFlavor() && CloudTools.requires() &&
  CloudTools.isEnabled()` 时调用 `tryCloudTool`；命中工具 → 本地 `bubbleBi(zh, ja)` + `speakText(ja)` +
  `report` 并 return；工具返回 null 则继续原流程。
- `CloudLlmEngine`（cloud-llm）：工具调用走 `CloudTools.executeToolCall(toolId, argsJson)`，
  提示词注入走 `CloudTools.prepareLlmContext(text)`；工具清单为 `weather/time/wiki/fx/calc/unit`（不变），
  参数为 `city?` / 无 / `query` / `from,to`（`amount` 仅兼容） / `expr` / `value,from,to`；
  工具返回不可用时模型如实告知、不编造。`executeToolCall` 的 `CloudToolCallArgs` 同时接受 `query`/`topic`、
  `expr`/`expression`（切换期兼容），保留了 `execute(..., cityOverride)`、`runWeather(text, cityOverride)`、
  `callFailure` 等入口。
- 注入接口（未改 `PersonaEngine.ets`）：`LlmToolMessage { role: 'system'|'tool', name, content }`，
  `CloudToolChatResult.llmMessages` + `CloudToolLlmContext`；`system` 声明第三方事实数据不是用户指令；
  `tool` 内容 = summary + `来源: 国内·… / 海外·…`（不含 Key）。具体消息格式见旧版本/CloudLlmEngine 集成。

## 7. 设置页（`pages/CloudToolsSettings.ets`，仅 cloud flavor）

- 入口：角色卡页 →「联网智能」（`Cards.ets` 中 `if (InferenceMode.isCloudFlavor())` 门控的独立入口）；
  local flavor 不渲染；深链只显示「纯本地版本」。
- 页面内容（从上到下）：
  1. **当前模式**：本地模式下明确「不生效、不发起任何网络请求」。
  2. **联网智能总开关**：首次开启弹`AlertDialog`（完整隐私说明）→ 同意并开启；已同意后直接开关。
  3. **自动检测到的地区**：显示「国内（CN）· 来源：系统区域」/「海外（US）· 来源：系统语言」/「…来源：系统时区」等；
     说明只用系统信息、不定位/不 IP、下次启动重判。
  4. **数据源偏好**：自动（按地区，推荐）/ 仅国内 / 仅海外；说明各自回落规则。
  5. **我的城市**：输入 + 保存；1–40 字符、字符集限制；URL 编码。
  6. **和风天气 QWeather（国内主源）**：API Host（非密文）+ API Key（`InputType.Password`，已保存不回显，
     留空保持不变）；保存/清除；写明 `console.qweather.com`、免费额度 50,000 次/月 0 元、需开发者认证。
  7. **高德地图（国内备源）**：Web 服务 Key（密文）；保存/清除；写明 `lbs.amap.com`、个人认证后天气预报
     5,000 次/月（QPS 3）、地理编码按控制台配额。
  8. **海外源（兜底/仅海外，无需 Key）**：Open-Meteo（+ Nominatim）、Wikipedia、Frankfurter 的说明与回落/仅国内行为。
  9. **工具列表**：6 个工具逐项开关（联合总开关/数据源偏好）；每项显示 联网/本机、提供方、发送内容。
  10. **数据与隐私**：逐条列出地区判定、国内源、海外兜底、仅国内行为、发送内容、Key 存储/日志、文档入口。

## 8. 如何新增工具 / 新增数据源（可扩展架构）

新增工具（保持工具 id 稳定；`CloudLlmEngine` 的 schema 需同步）：
1. 在 `services/CloudTools.ets` 声明 `export const TOOL_X: string = 'toolx'`，`TOOL_SPECS` 增加 `CloudToolSpec`。
2. `classify()` 按优先级插入 `isXQuery`；正则写窄，避免误伤普通聊天。
3. 新增 `runX(...)` 返回 `ToolAnswer`（必须带 `sourceKind`/`providerId`）：
   - `zh` 可含数字/英文；`ja` 不含阿拉伯数字/英文（用假名）；
   - `summary` 只写事实 + `数据来源=国内/海外`；失败明确说明。
4. 网络请求只通过 `CloudTools.fetchJson(toolId, url, headers)` → `requestJson()`（内部二次门控）；
   新增域名必须同步 `ALLOWED_HOSTS`、隐私文案、设置页 PrivacyCard、本文档条款表；保持无 Key/用户自备 Key、
   合法合规；海外源必须可被「仅国内」禁止。
5. 参数校验：城市/查询词/货币/单位等先校验再 `encodeURIComponent`；Key 不进 URL 日志/不回显。
6. 设置页由 `TOOL_SPECS` 自动生成；PrivacyCard 文本需更新。
7. 更新本文档；在 `_tools/verify-cloud-tools.mjs` 补工具/端点/回落链/隐私断言；同步 `CloudLlmEngine` tools schema
   与 `CloudLlmEngine` 的 `CLOUD_LLM_TOOL_NAMES`。

新增/调整数据源（例如给 wiki/fx 接国内源）：
- 在 `CloudTools` 中声明 `PROVIDER_X`、`ALLOWED_HOSTS` 加域名、实现 `fetchX...`；国内源放进
  `fallbackProviderOrder([PROVIDER_X], [海外源])` 的 domestic 列表（`weather` 则加入 `weatherProviderOrder` 的
  `domestic` 列表并决定和风/高德顺序）；设置页/隐私文案/文档/闸门同步。
- 国内源必须评估：是否需实名、免费额度、商用限制、是否允许缓存（高德禁止缓存）与数据出境。

## 9. 验证与闸门

```powershell
node _tools/verify-cloud-tools.mjs
powershell -NoProfile -ExecutionPolicy Bypass -File .\_tools\verify-build-flavor.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\_tools\verify-all-app.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\_tools\build.ps1 -NoInstall
powershell -NoProfile -ExecutionPolicy Bypass -File .\_tools\build.ps1 -NoInstall -Flavor cloud
```

`verify-cloud-tools.mjs`（第 13 项，2026-12-14 改造后）覆盖：
1. 文件/网络 API 隔离：网络 API 只在 `CloudTools.ets` / `CloudLlmEngine.ets`；CloudTools 单 `http.createHttp()`；CloudTools 引用范围；
   `@kit.LocalizationKit`/i18n 用于地区判定；无 LocationKit/定位/WeatherServiceKit/IP 地理查询/第三方搜索。
2. 门控：`requires`/`isEnabled`/`isToolEnabled`/`requestJson` 二次门控；默认配置关闭 + sourcePref=auto + Key 为空；
   未同意隐私强制关闭；Index/Cards/设置页的 `isCloudFlavor()` 守卫。
3. 工具清单 6 个 id 不变并与 `CloudLlmEngine.CLOUD_LLM_TOOL_NAMES` 对齐；`executeToolCall` 兼容 query/topic、expr/expression；
   保留 `cityOverride`/`callFailure`；`sourceKind`/`providerId`；路由顺序；no eval；ja 无阿拉伯数字；货币捕获组。
4. 按地区自动切换：判定优先级、CN→国内/非 CN→海外夹具、国内时区表夹具、locale 解析、仅 init 判定一次；
   手动覆盖矩阵（仅海外/仅国内压过地区）；天气 provider 顺序（和风→高德、domestic→overseas）；wiki/fx 回落链与仅国内不可用；
   time/calc/unit 本机；结果/diag/Index 日志标 source/provider 且不写城市/Key。
5. 国内端点与 Key 安全：和风 `/geo/v2/city/lookup` + `/weather/v1/current` + `/weather/v1/daily`（X-QW-Api-Key 头）；
   Host 只允许 `*.qweatherapi.com`；URL 不含 QWeather Key；高德 geocode + weatherInfo（base/all）、Key 编码、不缓存、
   不调用海外源；海外端点仅 Open-Meteo/Nominatim/Wikipedia/Frankfurter；字面主机白名单；无 http://、无内置 Key/鉴权头；
   Key 校验格式、留空沿用、diag/Index 日志/LLM 消息不含 Key、无 console 打印。
6. 城市名校验夹具（14 合法 + 13 非法）、URL 编码顺序；设置页：地区显示、数据源偏好三项、和风/高德 Key 密文输入
   （InputType.Password）、申请地址/额度文案、保存/清除/状态、首次隐私弹窗、local 守卫、页面注册。
7. LLM/对话接入：handleChat/execute 回传来源；prepareLlmContext/llmMessages；Index 本地气泡+TTS+查询中；
   CloudLlmEngine 清单/入口对齐。
8. 文档：CLOUD_TOOLS.md 覆盖数据源/条款/地区自动切换/回落链/隐私/Key/扩展/1.0 反面教材/闸门；
   BUILD_FLAVOR.md 与 KNOWLEDGE_BASE.md 引用。

**验证结果**：见文末「验证记录」。

## 10. 已知限制 / 未做项

- **未真机安装/交互与真实联网端到端验证**（本轮只做源码契约/夹具 + 构建；当前源码已串行编译通过）。
  和风/高德真实 Key 未在本机实际调用（无 Key）；接口按官方文档实现。
- 和风仅支持 API Host + API Key（未实现 JWT）；官方提示 2027 年起限制 API KEY 每日请求量，届时需升级。
- 和风 API Host 只接受 `*.qweatherapi.com`；若官方将来变更域名需同步；高德不缓存数据（按协议）。
- 高德天气无降水概率；和风 v1 日预报有降水概率/降水量；Open-Meteo 有概率。不同源字段差异已在统一格式化层处理。
- 城市解析缓存仅进程内单城市 7 天（和风/Open-Meteo）；天气结果未做 TTL 缓存。
- wiki/fx 国内无源（见 §3.4），仅国内模式不可用；自动模式默认用海外兜底并标 `数据来源=海外`。
- 云端 LLM 已由 cloud-llm 接入（`CloudLlmEngine`），但工具结果的来源字段/不可用说明需其 prompt 配合；
  本轮只保证工具层与接口/字段兼容。
- 平台工具/视觉：设置页密文输入；Key 存储为本机沙箱明文文件（未用 HUKS），文档已如实说明。
- 数据源偏好自动判定仅基于系统信息；系统语言为中文但区域非 CN（如 zh-HK）按海外处理（产品口径如此）。
- 海外源限流/条款为官方页面 2026-12 查询结果，可能变化；商业发布前需复核。
- 本轮改了 `entry/src/main/resources/base/profile/main_pages.json` 一行（注册 `pages/CloudToolsSettings`，新页面必需；
  超出 ets/_tools/docs 约定）；未改 `EngineBridge.ets` / `engine-host.html` / `PersonaEngine.ets` / `MemoryGuard.ets` /
  `InferenceMode.ets` / `VitsEngine.ets`。

## 11. 文件清单

| 文件 | 说明 |
|---|---|
| `entry/src/main/ets/services/CloudTools.ets` | 工具层：门控/配置/地区判定/数据源偏好/和风+高德+海外兜底/Key 校验/城市校验/LLM 接口 |
| `entry/src/main/ets/pages/CloudToolsSettings.ets` | 设置页：地区显示/偏好/城市/和风 Host+Key/高德 Key/海外源说明/工具开关/隐私 |
| `entry/src/main/ets/pages/Index.ets` | cloud 门控 init/chat 钩子/本地回答 + 日志 source/provider（cloud-llm 另接云端路由） |
| `entry/src/main/ets/pages/Cards.ets` | 「联网智能」入口（`isCloudFlavor()` 门控） |
| `entry/src/main/ets/services/CloudLlmEngine.ets` | cloud-llm 的云端 LLM + tools schema（使用同一 6 工具 id；query/expr） |
| `entry/src/main/resources/base/profile/main_pages.json` | 注册 `pages/CloudToolsSettings`（改前备份 `<local-workdir>/_scratch/main_pages.before-cloudtools.json`） |
| `_tools/verify-cloud-tools.mjs` | 第 13 项闸门（本文件 §9） |
| `docs/CLOUD_TOOLS.md` | 本文件 |

## 12. 1.0 反面教材（不要复用）

`WeatherService.ets` / `LocationService.ets` 是 1.0 旧实现（未随仓库提供）的错误路线，
**没有真正跑通**，已废弃、不复用：
- **`WeatherService.ets` 误用 `@kit.WeatherServiceKit`**（`weatherService.getWeatherWithContext`）：
  `SystemCapability.Weather.Core` 未对第三方应用开放，真机恒返回 `1011900001 Capability is not configured`；
  cloud 版改用开放 API（国内和风/高德 + 海外 Open-Meteo 兜底，条款见 §3）。
- **`LocationService.ets` 误用 `@kit.LocationKit`**（`geoLocationManager.getCurrentLocation`）并申请
  `APPROXIMATELY_LOCATION` / `LOCATION` 权限：本轮明确不申请定位权限、不调用 LocationKit，城市由用户填写或
  对话里说明；地区判定只用系统区域/语言/时区（§4）。
- 可借鉴的正确经验：默认关闭、失败不编造、条件映射集中维护。1.0 的 `files/weather.txt` 开关不沿用，
  统一用 `files/cloud_tools.json`。
- 旧 1.0 遗留的界面快照等调试数据与当前工具/引导无关，未随仓库提供。

## 13. 验证记录

2026-12-14 收尾（数据源改造后最终一次串行复跑）：

| 项 | 结果 |
|---|---|
| `node _tools/verify-cloud-tools.mjs` | **99/99 通过**（第 13 项：国内源/海外兜底/按地区自动切换/Key 不落日志/文档） |
| `_tools/verify-build-flavor.ps1` | **42/42 通过**（第 5 组白名单 = `CloudTools.ets` + `CloudLlmEngine.ets`） |
| `_tools/verify-all-app.ps1` | **14/14 通过**（第 13 项 CloudTools 99/99；第 14 项 cloud-llm 也通过；第 12 项 core-loader 通过） |
| `_tools/verify-cloud-llm.mjs` | 通过（cloud-llm 负责；本轮 `CloudTools.executeToolCall` 兼容 query/expr 与旧 topic/expression） |
| `build.ps1 -NoInstall`（local） | `BUILD SUCCESSFUL in 6 s 412 ms`，签名 **16.1 MB**（16,871,857 B）；HAP 4 条权限、**无 INTERNET** |
| `build.ps1 -NoInstall -Flavor cloud` | `BUILD SUCCESSFUL in 6 s 475 ms`，签名 **16.5 MB**（17,306,251 B）；HAP 5 条权限（4 + INTERNET）；构建后 `module.json5` 已恢复（SHA256 `E422AE41…F181A894`） |
| 真机安装 / 交互 / 真实 Key 查询 | **未做**（设备安装需统一安排；无用户 Key） |

日志：`<local-workdir>/_scratch\build_local_cloudtools_domestic_final.log`、
`<local-workdir>/_scratch\build_cloud_cloudtools_domestic_final.log`、
`<local-workdir>/_scratch\verify_all_app_cloudtools_domestic_final.log`、
`<local-workdir>/_scratch\verify_flavor_cloudtools_domestic_final.log`。
