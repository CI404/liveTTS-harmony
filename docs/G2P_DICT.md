# G2P 全文词典 + 日中双语路由 + 角色语言校验（方案 C，2026-12-15）

> **开源整理说明**：本文是开发期设计/实现记录的整理版，保留供参考；文中提到的 `verify-all-app.ps1`、`verify-build-flavor.ps1`、`DEVICE_QA_*` 等为开发期内部 QA / 证据，不随本仓库提供。`<local-workdir>`、`<private-cards>` 表示开发机本地目录或未分发的私有测试资产；当前可执行入口以仓库根 README 与 `_tools/` 为准。

> 一句话：**日语用 Open JTalk/NAIST-jdic 的 5 万条全文词典补汉字读音与音高重音；中文用 pypinyin + jieba
> 词频做词/单字拼音表；端侧 G2P 按「卡片符号表 + 卡片语言」一次路由到日文或中文路径；角色语言再给
> LLM 输出加槽位守卫，防止「日语角色说中文被日语 G2P 硬读」。**
>
> 相关：`docs/G2P_FALLBACK.md`（旧假名/声调兜底语义，仍保持）、`docs/LCARD_FORMAT.md`（manifest.language）、
> `docs/PACKER_HANDOFF.md`（打包器约定）、`docs/THIRD_PARTY_LICENSES.md`（许可清单）。
>
> 2026-12-17 真机复验（`docs/DEVICE_QA_2026-12-17_R2.md` §2.5，v2.3 对齐）：hk416（ja）有声；zh 占位 `.ms` 文字降级不崩；other 卡正常导入。上方为 12-15 写作时点。

---

## 1. 产物一览（随 HAP 分发的 rawfile/g2p/）

| 文件 | 大小（原始） | gzip 估算 | HAP 内实际 | 说明 |
| --- | ---: | ---: | ---: | --- |
| `ja_dict.json` | 1,437,320 B | 354,274 B | **1,437,320 B（STORED）** | 日语 50,000 条：表層 → `"かな読み,アクセント型"` |
| `zh_dict.json` | 1,406,199 B | 578,734 B | **1,406,199 B（STORED）** | 中文：词 45,966 + 单字 20,901 + 音节表 414 |
| `kana_phoneme.json` | 22,704 B | — | 22,704 B | 原有假名→音素表（329 条） |
| `accent_dict.json` | 12,651 B | — | 12,651 B | 原有声调词典（197 条，卡片/内置兜底） |
| `licenses/*`（5 份） | 16,691 B | — | 16,691 B | 第三方许可原文（见 §2） |

- **HAP 里 rawfile 的压缩类型是 STORED（不压缩）**：用 Python `zipfile` 读刚落盘的 HAP 验证，
  `resources/rawfile/g2p/ja_dict.json` 与 `zh_dict.json` 的 `compress_size == file_size`。所以新增词典对
  安装包的直接增量是 **2,843,519 B（约 2.71 MiB）+ 许可 16,691 B ≈ 2.86 MB**，不是 gzip 后的 0.93 MB。
  这一点已在闸门/报告中注明（`_tools/g2p/README.md` 的「体积口径」）。
- 如果要进一步压 HAP：把词典改成 `.gz` 自己解压（可省 ~1.9 MB）或二进制/DAWG（估计再省 20~35%）。
  本轮没做：rawfile 文本 JSON 解析简单、易验证；先把功能与覆盖率做实。
- 全量日语词典（**不随包**，仅对照）：`_tools/g2p/_out/ja_dict_full.json` — 311,812 条 / 9,740,458 B /
  gzip 2,475,076 B。50k 是它的 16.0%（条数）/ 14.8%（原始体积）。
- 最终构建（2026-12-15 01:19，`build.ps1 -NoInstall`）：**local signed HAP 19,927,915 B（19.0 MiB）** /
  **cloud signed HAP 20,362,307 B（19.4 MiB）**。落盘 local HAP 里 `rawfile/g2p/` 全部条目（旧 accent/kana 35,355 B +
  两份新词典 + 5 份许可）合计 **2,895,565 B**；其中本轮新增 **2,860,210 B**（`ja_dict` 1,437,320 + `zh_dict` 1,406,199 +
  licenses 16,691）。旧版 HAP 基线在本轮开始时已被其他改动覆盖，未单独称重；增量按 HAP 条目逐字节核对。

### 数据格式

`ja_dict.json`（无 BOM，紧凑 JSON；运行时 `JSON.parse` 一次建 Map）：
```json
{"v":1,"entries":{"天気":"てんき,1","時間":"じかん,0","大丈夫":"だいじょーぶ,3"}}
```
- key：表層（只收含汉字的词；假名单词继续走原假名规则）；value：`かな読み(発音形・平仮名),アクセント型`。
- 読み取的是词典的 **pron（発音形）**（例：こんにちは → コンニチワ，長音用 `ー`）；`-1` 表示 accent 未知（不加标记）。
- アクセント型 0=平板、1=頭高、N=第 N 拍后下降；端侧按拍插入 `↑` / `↓`（规则见 §3）。

`zh_dict.json`：
```json
{"v":1,
 "syllables":{"chong":["ch","ong"],"zhi":["zh","iii"],"zi":["z","ii"],"yi":["^","i"]},
 "chars":{"重":"zhong4","长":"zhang3"},
 "words":{"重庆":"chong2 qing4","银行":"yin2 hang2","长大":"zhang3 da4"}}
```
- 拼音一律 **TONE3（数字声调，轻声=5）**，来自 pypinyin `lazy_pinyin(style=Style.TONE3, neutral_tone_with_five=True)`；
  词条含 pypinyin 的词组多音字（重庆/银行/音乐/快乐），另手工修正 2 条 pypinyin 0.48 漏掉的词（`行长`→`hang2 zhang3`、
  `银行行长`→`yin2 hang2 hang2 zhang3`）。
- 音节表与社区 `vits_chinese`（maxmax20160403）符号表约定对齐：零声母 `^`；`zhi/chi/shi/ri` 韵母 `iii`、`zi/ci/si` 韵母 `ii`；
  `iu/uei/uen` 记 `iou/uei/uen`；`ü` 记 `v`（v/ve/van/vn）。该表由 pypinyin 的 strict INITIALS/FINALS 在构建期归纳（414 个音节）。
- 词表只收 **纯汉字、2~8 字、jieba 词频 ≥ 50** 的词（45,966 条）；单字表 20,901 条（基本区 + 词表用字，取 pypinyin 默认主读音）。
- 构建时的 pypinyin/jieba 版本与 sha256 见 `_tools/g2p/_out/stats_zh.json`。

---

## 2. 词典来源与许可（全部允许随 App 分发；许可原文随包）

| 数据/组件 | 版本/来源 | 许可 | 随包许可文本 |
| --- | --- | --- | --- |
| Open JTalk 词典 / NAIST-jdic / UniDic-csj | pyopenjtalk-plus **v0.4.1-post10**（commit `b312c6f41dd8…`）的 `pyopenjtalk/dictionary/*.csv`；与本机 `pyopenjtalk-plus 0.4.1.post10` 的 `sys.dic` 同源 | NAIST-jdic / UniDic：BSD 3-Clause 类；Open JTalk：BSD 类（见 COPYING） | `rawfile/g2p/licenses/OpenJTalk-NAIST-jdic-COPYING.txt` |
| pyopenjtalk-plus 封装代码 | v0.4.1-post10（MIT） | MIT | `rawfile/g2p/licenses/pyopenjtalk-plus-LICENSE.md` |
| NAIST-jdic（jpreprocess 维护版，**只借 cost 做排序**） | `jpreprocess/naist-jdic` main `naist-jdic.csv`（sha256 `140e0b81…`） | 同 NAIST 许可（BSD 类） | `rawfile/g2p/licenses/jpreprocess-naist-jdic-COPYING.txt` |
| pypinyin | **0.48.0**（MIT） | MIT | `rawfile/g2p/licenses/pypinyin-LICENSE.txt` |
| jieba 词频表 `dict.txt` | **0.42.1**（MIT）；只用词与词频做裁剪，不引入 jieba 运行时 | MIT | `rawfile/g2p/licenses/jieba-LICENSE.txt` |

- 不用任何来源不明/限制商用的数据；不包含 JMdict/Tatoeba 等带额外义务的语料。
- 构建下载固定 URL + sha256（`build_ja_dict.py` 头部与 `_out/stats_ja.json`）；CSV 下载缓存在 `_tools/g2p/_cache/`
  （约 200 MB，**不随包**，交付前可删；重新构建会按 URL 重新拉取并校验 sha256）。
- 许可清单汇总见 `docs/THIRD_PARTY_LICENSES.md`。
- 中文符号表夹具（`_tools/g2p/fixtures/zh_vits_chinese_meta.json`）只是「219 个符号名 + g2p_type」的测试数据，
  按社区 `vits_chinese`（maxmax20160403）的公开符号约定构造；**不包含其代码**，也不随 App 分发。

### 日语裁剪策略（为什么不是简单按 cost 取前 5 万）

`_tools/g2p/build_ja_dict.py`：
1. 合并 6 份 CSV（naist-jdic / unidic-csj / fillers / symbols / heteronyms / rare_syllables），只收：
   纯日语文字（汉字+假名+々〆ヶー）、含至少 1 个汉字、读音字段无 `:`（分割读音）、动词/形容词/助动词只收基本形。
2. 同名多行取 cost 最小的一行（最常用读音/アクセント）。
3. 排序用 **jpreprocess NAIST-jdic 的 cost 参考值**修正（只改排序不改读音）：pyopenjtalk-plus 的 CSV 里
   一些常用词只剩高 cost 行（如 時間 9528、日本 只剩余 10787 的 ニホン 行），只按它的 cost 排会漏掉高频名词。
4. **按词性配额取 50,000 条**（单纯按总 cost 排会被名词/形容词挤满，常用动词 cost 普遍 6~8k 会被漏掉）：
   - 全部单字汉字（约 4,000 条，作为未命中多字词时的兜底单字）
   - 全部形容词（2,678）/ 副词 / 连体词 / 接续词 / 感动词 / 接头词 / 助词 / 助动词等（约 1,900）
   - 动词 top 12,000（按 cost）
   - 60 个手工白名单常用固有名词（日本/東京/大阪/…，词典里是固有名詞，默认排除；ソニー/トヨタ 词典里没有）
   - 剩余名额给名词（按 cost），最终 50,000 条（名词 33,449 / 动词 12,001 / 形容词 2,678 / …）
- 结果：50k 条目全部带 accent；最长 key 14 字。**词性配额排序把真实语料汉字覆盖率从 79.5%（按总 cost 取前 5 万）提到 95.1%。**

### 中文裁剪策略

- 词表：jieba `dict.txt`（349,046 行）里纯汉字 2~8 字词中词频 ≥ 50 的 45,966 条（freq ≥ 20 时有 72,022 条、
  原始 2.11 MB / 覆盖率同样 100%；取 50 是为了 HAP 体积）。
- 单字表：基本区 20,992 字中有读音的 + 词表用到的扩展字 = 20,901 条；多音字单字只存默认主读音（多音靠词表最长匹配）。
- 零声母/卷舌韵母等按 `vits_chinese` 习惯；`行长` 等 2 条手工 override（pypinyin 0.48 词表缺陷）。

---

## 3. 端侧 G2P 路由与回退（`entry/src/main/ets/services/G2P.ets` + `CardLanguage.ets`）

### 3.1 语言判定（启动/导入时一次，不按句猜）

`CardLanguage.evaluateCard(CardLangInput)`（**2026-12-17 v2.3 对齐 CardStudio 2.3.0 §2.4/§2.5**；旧 `evaluate(...)` 仅保留兼容）：

1. **manifest.language（仅 v3；最高优先；精确枚举 `ja` / `zh` / `other`，不 trim、不认 jp/cn 等别名）**：
   非法值 → **E8104**（空串也是非法）；字段缺失 = 未声明（由下面推断）。**无语音卡不判语言**：`other` / 缺失 / ja / zh 均允许。
2. **语音语言**（`vits/meta.json.symbols` **权威**；先 zh 后 ja）：
   - `symbols` 缺失 / 非 list / 空 → 直接 `other`（**不**回落 `g2p_type`；有语音时 W8102）；
   - **zh**：symbol 匹配 `^[A-Za-züÜ]+[1-5]$`（如 `a1` `ma1` `de5` `nü3` `v2`）的数量 ≥3，**或** ≥1 且占「含字母 symbol」≥15%；
   - **ja**：出现 `ʃ ʧ ʦ ɯ ɹ ə ɥ ⁼ ʰ` 任一字符，或整 token 为 `cl/pau/sil/N/Q/A/E/I/O/U`，或假名（含 ー / 半角片假名）；
   - 都认不出（且 symbols 非空）才用 `g2p_type` 兜底：`zh*` 前缀 / 含 `pinyin` → zh；`ja*` 前缀 / 含 `kana`/`jtalk`/`open jtalk` → ja；其余 other。
   - symbols 与 `g2p_type` 冲突时**以 symbols 为准**。
3. **文本语言**（persona.txt 与 lines.json 的 `text` **分别**判，不含 `zh` 翻译）：假名 /（假名+汉字）≥ 0.15 → `ja`；
   该比例 **< 0.02 且汉字 ≥ 5** → `zh`；其余 `other`。字符集与打包器 `_is_kana_char` / `_is_kanji_char` 一致（含 ー、半角片假名、扩展汉字）。
4. **一致性**（仅 v3、有 voice 时判）：voice / persona / lines 排除 `other` 后剩下的取值全部相同才 `consistent=true`；
   `voice=other` 时 persona 与 lines 仍可判不一致（如 ja 与 zh → E8101）；**无语音恒 `consistent=true`**。
5. **最终路由语言**：v3 的合法 declared（ja/zh/other）> voiceLang（非 other）> contentLang；`source = manifest|inferred`。
   无语音显式 `other` → `language=other / source=manifest`（保留声明，不按内容猜）；缺失声明时按内容推断（只用于缓存/诊断）。

**校验码（只对 v3 生效，与 CardStudio 2.3.0 一致；`CardLanguage.evaluateCard` 产出 `errors/warnings`）**：

| 码 | 级别 | App 行为 |
|---|---|---|
| `E8104` | error | `manifest.language` 非法 → 拒绝导入（`manifest.language 只能是 "ja" / "zh" / "other"…`） |
| `E8103` | error | 有语音且 declared（任意合法值，含 `other`）≠ meta 推出的 voice（ja/zh）→ 拒绝导入 |
| `E8101` | error | 有语音且 voice / persona / lines 排除 other 后不一致 → 拒绝导入（文案含 `voice=… persona=… lines=…`） |
| `W8102` | warning | 有语音但 meta 读不到 / symbols 认不出 → **只记 diag、允许导入**（voice=other 不参与一致性） |

导入校验在 `CardManager.validateManifest()`（与 card-v3 校验同一处）：`errors` 非空 → `角色语言不一致：…` 拒绝；`warnings` 放行。
`manifest.language=other` 在枚举上合法，但**有语音**且 voice=ja/zh 时按 E8103 拒绝（与桌面端一致）。
缓存：`materializeCardJson` 写 `language/voiceLang/contentLang/personaLang/linesLang/langConsistent/langRaw/langDeclared/langSource/langWarning/langRule=2.3`；
旧缓存（无 `langRule` 或 ≠2.3）在 `readUser()` 现算一次并回写，diag 打 `cardLanguage: id=… warning=…`；不崩。
另读 `report.json.language` 只写一行 diag：`card lang report: voice=… persona=… lines=… consistent=…`（**不参与路由/校验**；无 voice 写 `voice=null`）。

### 3.2 G2P 路由（以卡片语言为准）

`loadWithFallback(rm, cardPrefix, kanaPath, accentPath, metaG2pType?, cardLang?)` 一次决定 `route`：

| 卡片语言 | 符号表 | route | 行为 |
| --- | --- | --- | --- |
| ja（或缺省且语音判 ja） | kana-IPA（HK416/xya） | **ja** | 日文 G2P |
| zh（或缺省且语音判 zh） | 中文拼音符号 | **zh** | 中文 G2P |
| ja | 中文拼音符号 | **other** | 不硬读；`unsupportedChars++`，返回空 ids；日志 `g2p: … lang=other` |
| zh | kana-IPA（如 zh_ja_mixture 的 IPA 版） | **other** | 同上（IPA 中文模型暂不支持，见 §9） |
| other/空 | 任意 | 不路由 ja/zh | other 降级 |

**不按每句文本猜**：卡片语言一旦决定，整轮都走同一路由（日语卡的中文泄漏由 §6 的守卫在进 TTS 前拦掉）。
`G2PStats.lang/voiceLang/cardLang` 记录结果；`summary()` 保持旧前缀
`g2p: kana=<…> accent=<…> unknown=<n>`，后面追加 `lang= dict= hits= miss=`。

### 3.3 日语路径

```
文本
 ├─ 1) accent_dict（卡片优先，缺失/坏/<20 条回落内置 g2p/accent_dict.json）最长匹配
 │      命中 -> 直接用整词 IPA+↑↓（与原实现逐字符一致，HK416 回归保持不变）
 ├─ 2) ja_dict.json 全文词典最长匹配（按首字最长长度索引）
 │      命中 -> かな読み + アクセント型 -> kana 表（卡片→内置→硬编码）-> IPA + ↑↓
 │      重音规则：acc=0 第 2 拍前 ↑；acc=1 第 1 拍后 ↓；acc≥2 第 2 拍前 ↑ 且第 acc 拍后 ↓（acc<总拍数）；
 │                卡内 symbols 没有 ↑/↓ 时不加；acc=-1 不加
 ├─ 3) 旧兜底：汉字未收录 -> 跳过并 stats.unknownKanji++（flush 假名缓冲）
 │      假名/标点 -> 原 kanaToPhonemes 规则（促音 Q / 拨音 N / 长音 ー / お段+う・え段+い / 标点 / 2 字拗音优先）
 └─ 4) 无路由（other）-> 返回空
```

- `loadWithFallback` 语义保持：kana 表与 accent 词典仍是「卡 → 内置 → 硬编码 / 无」；`MIN_ENTRIES=20` 不变；
  `は→wa`、`へ→e`、删除 `ー` 的 normalize 不变。
- 回归（闸门 `verify-g2p-dict.mjs`）：`こんにちは、指揮官。` → `ko↑Nniʧiwa,ʃI↑ki↓kaN.`（accent 命中 2 次、
  未用全文词典）；`ありがとう、指揮官。` → `a↑ri↓gatoo,ʃI↑ki↓kaN.`；HK416 `lines.json` 10 条全部非空 ids、
  所有字符在 68 符号表内、unknownKanji=0。
- 已知近似：词典是**词级**重音，不模拟跨词アクセント句连接/連濁；去声化（I/U 大写）只在 accent_dict 里的整词有，
  全文词典路径用普通 i/u。卡内 accent_dict 仍可覆盖任意词（角色名/口头禅）。

### 3.4 中文路径（`vits_chinese` 风格拼音符号表）

```
文本
 ├─ 1) 最长匹配 zh_dict.words（按首字最长长度索引，2~8 字词；词频≥50）
 │      命中 -> 拼音串（如 "chong2 qing4"）-> 逐音节（initial, final, tone）
 ├─ 2) 未命中 -> zh_dict.chars 单字主读音（pypinyin 默认读音）
 ├─ 3) 未命中汉字 -> 跳过并 stats.zhUnknownHan++
 ├─ 4) 数字 0~9 -> 中文数字单字读法（ling2/yi1/er4/san1/si4/wu3/liu4/qi1/ba1/jiu3；只逐字，不做数词合成）
 ├─ 5) 标点 ，、；：, -> ','；。. -> '.'；！ -> '!'；？ -> '?'；— -> '-'；… -> '…'；
 │      卡里有该符号就发；没有就发 'sp'（vits_chinese 停顿符）；也没有就跳过
 └─ 6) 空白跳过；拉丁字母/假名/emoji 等跳过并 stats.zhSkippedChars++（不抛异常）
```

- **符号类型由卡内 symbols 决定**（`detectZhMode`）：
  - `combined`（vits_chinese 219 符号夹具）：发 `initial` + `final+tone`（如 `n i3 h ao3`；`你好`→`n i3 h ao3`）
  - `separate`（声母 + 韵母 + 数字声调）：发 `initial` + `final` + `toneDigit`（如 `n i 3 h ao 3`）
  - 两者都不满足 → route 降级 other（不硬读）
- 零声母 `^` 也按卡内 symbols 查；没有就跳过并计入缺符号。韵母别名（uei/ui、uen/un、iou/iu、ii/i、iii/i、v/ü、
  ve/üe/ue、van/üan/uan、vn/ün/un）在缺符号时尝试。
- **缺符号统计**：加载时 `collectZhMissing()` 对全部音节×声调预检，缺失 token 去重写入 `unknownPhonemes` 与
  `zhMissingSymbols`；运行时 `addZhMissing()` 跳过该 token 并 `droppedPhonemes++`。整句不会因缺一个符号失败。
- 输出：`toPhonemes()` 返回空格分隔的 token 串（中文）；`textToIds()` 按 token 查 `sym2id` 并加 blank（`add_blank`）。
- 槽位行为：`add_blank=true` 时 ids = `[0, id…, 0]`；`false` 时原样。
- 已知限制：最长匹配不处理句法歧义（如「研究生命」）；数词不做「十二/二十」合成；不处理儿化音/轻声变调；
  单字表只有主读音（多音单字单独出现时可能读默认音）；拉丁字母不读。中文卡片请把 `manifest.language` 写 `"zh"`。

---

## 4. 覆盖率测试（真实台词 + 补充样本）

语料（`_tools/g2p/corpus/`，构建/闸门用）：
- **真实日语 53 条**：HK416 `lines.json`（10）∪ xya_v2 `lines.json`（10）∪ 卡片 persona 示例 ∪ 真机 chatlog 的 `ja="…"` 输出（去重）。
- **真实中文 25 条**：上述卡片的 `zh` 字段 ∪ persona 中文示例 ∪ 真机 chatlog 的 `zh="…"` 输出（去重）。
- **补充日语 105 条 / 补充中文 101 条**：`extra_ja.txt` / `extra_zh.txt`（手写常用句，覆盖日常/通用词汇）。
- 合计：日语 **158 条**、中文 **126 条**（都在 100~300 区间）。`real_*` 是真实卡片/真机日志，`extra_*` 是补充语料，分开报数。

结果（`_tools/g2p/_out/coverage.json`，`coverage_report.py` 生成，JS 闸门镜像同数值）：

| 语言/词典 | 子集 | 句数 | 汉字数 | 未知汉字 | 汉字覆盖率 | 整句覆盖（无未知汉字） | 备注 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| 日语 ja_dict 50k | 真实 | 53 | 122 | 6 | **95.08%** | 88.68% | accent 命中 65 / 全文词典命中 52 词 / 兜底假名 303 字 |
| 日语 ja_dict 50k | 补充 | 105 | 606 | 11 | 98.18% | 89.52% | accent 263 / 词典 316 词 / 假名 788 字 |
| 日语 ja_dict 50k | 合计 | 158 | 728 | 17 | **97.66%** | 89.24% | 未收录 17 字（多为活用语尾/罕见字） |
| 日语 ja_dict 全量 311k | 真实 | 53 | 122 | 1 | 99.18% | 98.11% | 对照，不随包 |
| 日语 ja_dict 全量 311k | 合计 | 158 | 728 | 2 | 99.73% | 98.73% | 对照，不随包 |
| 中文 zh_dict | 真实 | 25 | 169 | 0 | **100%** | 100% | 词命中 52 / 单字命中 56 / 缺符号 0 |
| 中文 zh_dict | 补充 | 101 | 1315 | 0 | 100% | 100% | 词命中 470 / 单字命中 355 |
| 中文 zh_dict | 合计 | 126 | 1484 | 0 | **100%** | 100% | 产出 3,187 个 token，全部在 vits_chinese 219 符号内 |

> 覆盖率口径：汉字覆盖率 = 1 − 未知汉字/总汉字；日语里未收录汉字会被跳过（计数），假名与标点不计入分母。
> 注意：命中不等于读音一定正确（例如没有进词典的多字词会拆成单字，可能读成单字的默认音）；真实语料里的
> 6 个未收录汉字来自「使え/休んで/許す? 等」特定活用形或未收录词（`使う`、`休む` 等基本形已在词典里）。
> 50k 裁剪把真实语料汉字覆盖率从「按总 cost 排序」的 79.5% 提到 95.08%；全量 311k 也只到 99.18%，
> 说明剩余瓶颈是**词形活用/分词**而不是词表大小。

闸门阈值（`verify-g2p-dict.mjs`，不达标退出码 1）：
- 日语真实 53 条汉字覆盖率 ≥ 90%；日语合计 158 条汉字覆盖率 ≥ 93%；样本数 100~300；
- 中文真实 25 条覆盖率 100% / 无缺符号；中文合计 126 条覆盖率 100% / 整句 100% / tokens 全部在夹具符号表内；
- HK416 10 条台词：ids 非空、字符全在 68 符号表、unknownKanji=0、两条代表句逐字符输出不变。

### 实际运行统计字段（`G2PStats`，Index 写 diag）

原有：`kanaSource/accentSource/kanaEntries/accentEntries/unknownPhonemes/droppedPhonemes`。
新增：`lang/voiceLang/cardLang/jpDictSource/jpDictEntries/zhDictSource/zhDictEntries/zhWords/zhChars/zhMode/
jpDictHits/jpDictChars/accentHits/unknownKanji/zhWordHits/zhCharHits/zhUnknownHan/zhMissingSymbols/zhMissingSyllables/
zhSkippedChars/unsupportedChars`。

`summary()` 例：
```
g2p: kana=card accent=card unknown=0 lang=ja cardLang=ja dict=ja:50000 hits=65/52 miss=0
g2p: kana=none accent=none unknown=0 lang=zh cardLang=zh dict=zh:45966+20901/combined hits=52/56 miss=0/0
g2p: kana=none accent=none unknown=0 lang=other cardLang=ja dict=none hits=0/0 miss=0
```
（`unknownPhonemes`：ja = kana+accent 表里模型没有的音素字符去重数；zh = 词典会用到的 token 里卡内没有的去重数。）

---

## 5. 构建步骤（可复现）

环境：Python 3.10+（验证时用 3.12），并安装 pypinyin 0.48.0 / jieba 0.42.1 / pyopenjtalk-plus 0.4.1.post10。

```powershell
python -X utf8 _tools\g2p\collect_licenses.py     # 许可文本 → rawfile/g2p/licenses/
python -X utf8 _tools\g2p\build_ja_dict.py        # 下载/校验 CSV → ja_dict.json（50k）+ _out/ja_dict_full.json
python -X utf8 _tools\g2p\build_zh_dict.py        # pypinyin + jieba → zh_dict.json
```
- 下载缓存：`_tools/g2p/_cache/`（CSV ~200MB，**不提交/不随包**，已由 `.gitignore` 排除）；重跑脚本自动按固定 sha256 校验。
- 输出：`_tools/g2p/_out/`（不随仓库）；`stats_ja.json` / `stats_zh.json` 记录构建统计，`ja_dict_full.json` 只作对照。
- 端侧相关文件：`services/G2P.ets`、`services/CardLanguage.ets`、`services/CardManager.ets`（语言校验+缓存）、
  `services/CardSession.ets`（VoiceLoadResult.cardLang）、`pages/Index.ets`（路由参数、TTS 闸门、LLM 守卫、langMismatch）。
- 开源仓保留了词典构建脚本、PC 参考实现、通用测试句与中文符号表夹具；开发期的真实语料提取、覆盖率报告与 QA 闸门脚本依赖私有角色卡/真机日志，未随仓库提供。

---

## 6. 角色语言校验（防「日语角色说中文」，同时省掉无效 TTS）

### 6.1 卡片语言缓存（CardInfo）

- **v3 卡**：`manifest.language`（CardStudio 2.2+ 打包器写 `"ja"` / `"zh"` / `"other"`，精确枚举）存在 → 直接作为 `card.language`
  （`langSource=manifest`）；缺失 → 由符号表（voiceLang）与 persona+lines 文本推断（`langSource=inferred`）。
  `v1/v2` 旧卡不跑语言检查、忽略 `manifest.language`，仍按语音符号 / 内容推断。
- **无语音的纯外观卡**：不适用角色语言校验（`consistent=true`）—— `manifest.language` 允许 `"other"` / 缺失 / ja / zh；
  显式 `"other"` 保留为 `card.language="other"`（`langSource=manifest`），内容语言只入缓存不拒绝；`warning` 恒为空。
- 导入时 `validateManifest`（仅 v3）按 §3.1 的 E8101 / E8103 / E8104 拒绝、W8102 放行；通过后 `materializeCardJson` 把
  `language/voiceLang/contentLang/personaLang/linesLang/langConsistent/langRaw/langDeclared/langSource/langWarning/langRule`
  写进 `card.json`；`readUser` 直读缓存（`langRule=2.3`），旧口径缓存现算并回写一次。
- `CardLanguage.isLanguageValue` 只认精确 `ja` / `zh` / `other`（校验用）；`normalizeLang` 仅用于内部路由入参（兼容旧调用）。
- `report.json.language` 只读来做诊断（`card lang report: …` diag），**不参与路由**；路由只看 `card.language` / 符号推断。

### 6.2 LLM 输出槽位守卫规则表（`CardLanguage.guardLeft/guardReply` + `Index.ets`）

| 角色语言 | 左槽（主回复 / TTS 输入） | 右槽（翻译） | 不合规处理 |
| --- | --- | --- | --- |
| **ja** | 必须含假名（平/片假名）；纯汉字/中文 → `ja-left-no-kana` | 非空时必须中文（有汉字且无假名）→ `ja-right-has-kana` / `ja-right-not-zh`；`chat()` 要求非空 → `ja-right-empty` | 计数 + diag（只记原因码/次数，不记原文）→ 纠偏提示重试一次 → 仍不合规用本地模板 |
| **zh** | 必须中文：有汉字且无假名 → `zh-left-has-kana` / `zh-left-no-han` | 非空时不能有假名、须有汉字 → `zh-right-has-kana` / `zh-right-not-zh` | 同上 |
| other / 未知 | 不拦（放行） | 不拦 | — |

落地位置（2026-12-15）：
- **TTS 中央闸门**（`VitsHost.speakText` 入口）：所有路径（本地/云端/流式分句/台词库/助手）统一过 `guardLeft(cardLang, clean)`；
  不合规只 `langMismatch++` + `logDiag('langMismatch: where=tts lang=… reason=… count=…')` 并 return，**绝不送进 G2P/VITS**。
- **本地普通对话**（`VitsHost.chat`）：`guardAndRepairReply(clean, reply, zhText, true, true)` — 校验左右槽 → 纠偏提示
  `CardLanguage.retryHint(lang)` 重试一次 → 模板（ja：`ごめんなさい、今はうまく答えられないみたい。|||抱歉，我现在好像没办法好好回答。`；
  zh：中文歉句）→ 气泡与 TTS 都用修复后的结果。
- **本地流式长按 / 云端普通对话 / 云端流式长按**：`onSentence` 里统计 `validSentences`；分句仍由 TTS 闸门逐句拦。
  `onDone` 校验整对（`longpress-done` / `cloud-done` / `cloud-longpress-done`）；若整轮 0 句合规 → 气泡 + TTS 用本地模板兜底。
  非流式长按也走 `guardAndRepairReply(situation, reply, reply.zh, false, true)`。
- 计数：`VitsHost.langMismatch` 运行时累计；每轮对话 `langMismatch` 只进 diag，不上传、不写原文。
- 边界：`IntentRouter` / `CloudTools` / `AssistantExt` 的确定性日语模板（时间/天气等）没有中文版本；中文卡上这些被 TTS 闸门拒绝
  （气泡仍有文字），属于已知限制（见 §9）。

---

## 7. 测试与闸门

`_tools/verify-g2p-dict.mjs`（第 16 项，**142 项断言**，`node` 直跑）覆盖：
- [A] 词典产物/许可：ja 50,000 条、zh 词≥40k/字≥20k/音节≥400、格式、5 份许可文件、COPYING 版权段、原始体积、覆盖率文件。
- [B] 源码契约：路由/词典路径/优先级/统计字段；Index 两处路由参数、TTS 闸门、守卫重试、三处流式 validSentences 兜底、
  langMismatch 日志；CardManager 校验/缓存/回写；CardSession.cardLang/textOnly；VitsEngine 占位 `.ms` 拦截；闸门接线。
- [C] 规则镜像/真实 ETS：日语 HK416 回归、中文 vits_chinese 夹具/符号缺失/多音字样例（与上同）；
  **语言段不再手写 JS 镜像 — 直接把真实 `CardLanguage.ets` 用 DevEco TS 编成 CJS 在 vm 执行**：
  §2.5 语音/文本阈值与字符集、先 zh 后 ja、symbols 空不回落、g2p_type 兜底、E8101/E8103/E8104/W8102、v3-only、
  无语音 consistent=true、9 组槽位规则、模拟对话；
  以及 **4 张真实 `<private-cards>/*.lcard` 验收**（HK416 ja / Clukay other 无语音 / Noelle other 无语音 / zh_voice_test zh；
  report.language 对账 + 全零 `.ms` 判定）。
- [D] 文档与 `verify-all-app.ps1` 接线。

已验证（2026-12-17 v2.3 对齐后复跑）：`verify-g2p-dict.mjs` **142/142**；`verify-bubble-tts.mjs` **90/90**；
`verify-card-v3.mjs` **144/144**；`verify-all-app.ps1` **18/18**。另有 1203 例与打包器 `core/language.py` 对拍 0 差异
（`<local-workdir>/_evidence/lang-v2.3/`）。按要求**未装机**，没有真机验收数据；v2.3 本轮未重新 build。

---

## 8. 打包器 / CardStudio 约定（给打包器团队）

- **v3 卡的 `manifest.json.language` 是精确枚举 `ja` / `zh` / `other`**（CardStudio 2.2+ 自动写；`other` 是无语音卡的标准值）。
  App 校验与打包器 2.3.0 同口径（见 §3.1 / `docs/CARDSTUDIO_REPLY_2.3.md`）；`report.json.language` 只做诊断。
- **无语音的纯外观卡（如 v3 烘焙 PMX 卡）**：`manifest.language` 写 `"other"`（或省略 / ja / zh），
  **不适用角色语言校验**，不会因 persona/lines 内容语言被拒绝导入；`consistent=true`。
- 语音符号表：
  - 日语 VITS：kana-IPA（HK416 68 符号 / xya 52 符号），`g2p_type: "ja-kana-dict"`，可带 `kana_table`/`accent_dict`。
  - 中文 VITS：拼音符号表（vits_chinese 风格：`_pause + initials + finals×tones`；或 finals + 声调数字分开），
    `g2p_type` 含 `zh`/`pinyin`；`language: "zh"`。**目前不支持 IPA 风格中文模型**（`zh_ja_mixture` 等），
    会被判为语音非拼音 → 导入校验报语言不一致 / 路由 other。
- 内容（**仅 v3 带语音卡**）：`persona.txt`、`lines.json` 的 `text` 各自判语言后须与 voice 一致（`lines[].zh` 是翻译，不参与）；
  voice=ja/zh 与 persona、lines 排除 `other` 后不一致 → E8101（`lines` 全是英文/短句时为 other，不参与）。
- CardStudio 2.3.0 已实现的校验（与 App 对齐，见 `docs/CARDSTUDIO_HANDOFF_2.3.md` §2.4）：E8101（voice≠persona/lines）、
  E8103（manifest.language 与 meta 推出的 voice 冲突）、E8104（language 非 ja/zh/other）、W8102（meta 认不出，other 放行）；
  只对 v3 生效、无语音不判。
- 运行时不依赖打包器推断：以 `card.json` 里 App 写入的语言缓存为准。

---

## 9. 已知限制 / 未做项（诚实清单）

- **中文 IPA 系模型（zh_ja_mixture / CjangCjengh）未实现 G2P**：符号与日语 kana-IPA 相同，无法只靠符号表区分；需要 `g2p_type`
  才能识别为 zh，但路由会因没有拼音符号降级 other（不硬读）。本轮只支持拼音符号系中文 VITS。
- **未在真机验证**：按要求只做了 `-NoInstall` 编译（local + cloud）与离线闸门；真机导入/切卡/合成/LLM 守卫的实际听感与
  日志需主控在解锁后验（步骤见 `_tools/g2p/README.md` 的「真机怎么验」）。
- **日语**：全文词典只有**基本形**（不覆盖活用语尾）；词级重音不做跨词连接/连浊/去声化（I/U）；单字兜底可能把未收录复合词读成
  单字默认音；50k 之外的高 cost 常用名词（如 本当/最後/任務 未进 50k）会拆读 → 建议用全量 311k 或扩大 noun quota（体积换覆盖率：
  全量 9.74MB 原始 / gzip 2.48MB；90k 约 2.6MB 原始 / 0.95MB gzip，extra 覆盖率 98.5%）。
- **中文**：最长匹配无句法歧义处理；多音字靠词表（pypinyin 0.48 的 行长/朝阳 等个别词有缺陷，已手工修正 2 条）；
  数字逐字读（不做十二/二十）；无轻声变调/儿化；单字表只有主读音；拉丁字母不读；标点在卡无标点符号时发 `sp`。
- **HAP 体积**：rawfile 不压缩，新增词典实际 +2.86MB；未做 gzip/二进制压缩加载。
- **确定性模板**（IntentRouter/CloudTools/AssistantExt）仍是日语，中文卡上会被 TTS 闸门拒绝（文字气泡正常）；未做中文本地化。
- **中文卡示例/真机**：`<private-cards>/` 只有 `zh_voice_test_v3.lcard`（`vits/*.ms` 是 1024 字节全零占位，仅测语言判定/路由；
  App 已按文字卡降级，**不能出声**）；真实可发声的中文 VITS 卡仍待桌面端提供（见 `docs/CARDSTUDIO_REPLY_2.3.md` §5）。
  `zh_dict` 的读音正确性只做了人工样例与词表核对。
- `manifest.language="other"`（v2.3 口径）：枚举上 `ja/zh/other` 都合法；**无语音卡不判语言**（other / 缺失 / ja / zh 都可）；
  **有语音卡**的 `other` 若与 meta 推出的 voice（ja/zh）冲突 → E8103 拒绝（与桌面端一致）；voice=other 且 declared=other 时允许（W8102）。
- 旧卡缓存回写会重写 `card.json` 一次（去掉空白），不影响字段；若沙箱只读则仅本次内存生效（忽略写失败）。

---

## 10. 真机验证步骤（主控解锁后做）

1. `build.ps1 -NoInstall` 的 local/cloud 包已通过；真机装机（主控决定）后，先看 diag.log：
   - 切到 HK416：`g2p: kana=card accent=card unknown=0 lang=ja cardLang=ja dict=ja:50000 hits=…`
   - 若装了中文 VITS 拼音卡：`g2p: kana=none accent=none unknown=0 lang=zh cardLang=zh dict=zh:45966+20901/combined hits=…`
2. 语言校验（CardStudio 2.3.0 口径）：造一张「日语语音 + 中文 persona/lines」的卡导入 → E8101 拒绝并提示
   「角色语言不一致：E8101 角色语言不一致：voice=ja persona=zh lines=zh」；同一卡 `manifest.language="zh"` → E8103 拒绝；
   `manifest.language="en"` → E8104 拒绝；meta 读不到 / 符号认不出 → W8102 放行。正常 HK416 卡与无语音 Clukay/Noelle 卡导入不受影响。
   `zh_voice_test_v3` 导入后 diag 应出现 `card lang report: voice=zh persona=zh lines=zh consistent=true`；其全零 `.ms` 被拦截后
   按文字卡降级（不崩），对话气泡走文本时长兜底 `hidden by=timeout`。
3. 槽位守卫：让本地 LLM 在日语卡上吐中文（或临时改 persona 让它说中文）→ diag.log 出现 `langMismatch: where=… lang=ja reason=ja-left-no-kana`，
   TTS 不念中文；若重试后仍不合规应听到本地模板日语。中文卡说中文应正常合成，不产生 langMismatch。
4. 中文合成：导入支持拼音符号的中文 VITS 卡，说「你好，指挥官。」→ 听合成是否正常（历史没有真机中文模型验证，需人工确认）。
