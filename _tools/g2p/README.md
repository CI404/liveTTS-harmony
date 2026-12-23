# `_tools/g2p` — G2P 词典构建管线

给手机端 `G2P.ets` 生成两份紧凑词典，并可复现地收集许可、核对体积与数据来源。

| 产物 | 路径 | 说明 |
|---|---|---|
| 日语词典 | `entry/src/main/resources/rawfile/g2p/ja_dict.json` | 50,000 条：表層 → `かな読み,アクセント型` |
| 中文词典 | `entry/src/main/resources/rawfile/g2p/zh_dict.json` | 词 45,966 + 单字 20,901 + 音节 414；词/单字 → TONE3 拼音 |
| 许可原文 | `entry/src/main/resources/rawfile/g2p/licenses/` | 5 份（NAIST-jdic / UniDic / Open JTalk、jpreprocess、pyopenjtalk-plus、pypinyin、jieba） |

> HAP 内 `rawfile/**` 的压缩类型是 STORED（不压缩）；两份词典约 2.84 MB，会原样计入安装包体积。
> 端侧读取规则与覆盖率说明见 [`docs/G2P_DICT.md`](../../docs/G2P_DICT.md)。

## 目录

```text
_tools/g2p/
  common.py           下载缓存（_cache/）、sha256、体积统计
  build_ja_dict.py    日语：固定版本 CSV（pyopenjtalk-plus）+ jpreprocess cost 参考排序 → 50k
  build_zh_dict.py    中文：jieba dict.txt 词频 + pypinyin TONE3 → 词/单字/音节
  collect_licenses.py 收集/下载许可原文 → rawfile/g2p/licenses/
  g2p_ref.py          PC 参考实现（与 G2P.ets 同规则，便于对照）
  corpus/extra_*.txt  手写通用测试句
  fixtures/zh_vits_chinese_meta.json  中文符号表夹具（219 符号，vits_chinese 约定）
  _cache/             下载缓存（CSV ~200MB，.gitignore 排除，可删）
  _out/               构建统计与全量词典（.gitignore 排除，可删）
```

## 重建词典

在仓库根目录，使用 Python 3.10+，并安装：
`pypinyin==0.48.0`、`jieba==0.42.1`、`pyopenjtalk-plus==0.4.1.post10`。

```powershell
python -X utf8 _tools\g2p\collect_licenses.py
python -X utf8 _tools\g2p\build_ja_dict.py
python -X utf8 _tools\g2p\build_zh_dict.py
```

- 脚本按固定 URL + SHA256 下载数据到 `_cache/`（缺失时重取）；不要改用来源不明的词典数据。
- 修改版本必须同步修改脚本中的版本号 / SHA256，并更新 [`docs/G2P_DICT.md`](../../docs/G2P_DICT.md) 与 [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md)。
- 需要 Node 的校验/构建命令见仓库根 README 与 [`docs/BUILD_FLAVOR.md`](../../docs/BUILD_FLAVOR.md)。

## 范围说明

- 本目录**不包含**开发期的真实台词语料与覆盖率报告脚本（它们读取私有 `.lcard` 角色卡和开发机日志，不属于公开资产）。
  因此文中“真实语料覆盖率”等历史数字无法仅凭本仓库复现，仅供参考。
- `corpus/extra_*.txt` 是通用测试句，`fixtures/zh_vits_chinese_meta.json` 是符号表约定夹具（不随 HAP 分发）。

## 许可

- 词典数据的来源与许可见仓库根 [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md) 及 `entry/src/main/resources/rawfile/g2p/licenses/`。
- `collect_licenses.py` 只做收集/固定版本下载，不改变各上游许可。
