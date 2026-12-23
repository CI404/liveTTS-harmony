"""日语 G2P 词典构建：NAIST-jdic（经 pyopenjtalk-plus 的 CSV）-> 表層 -> (かな読み, アクセント型)。

数据来源（固定版本，全部可复现）：
  https://github.com/tsukumijima/pyopenjtalk-plus  tag v0.4.1-post10
  pyopenjtalk/dictionary/{naist-jdic,unidic-csj,fillers,symbols,heteronyms,rare_syllables}.csv
  这些 CSV 就是本机 pyopenjtalk-plus 0.4.1.post10 的 sys.dic 的构建源；许可见
  pyopenjtalk/dictionary/COPYING（NAIST-jdic / UniDic / Open JTalk，BSD 类）与
  pyopenjtalk-plus 的 MIT LICENSE.md（已收集到 rawfile/g2p/licenses/）。

CSV 列（15 列）：
  0 surface, 1 left, 2 right, 3 cost, 4 POS1, 5 POS2, 6 POS3, 7 POS4,
  8 ctype, 9 cform, 10 orig, 11 read(カタカナ), 12 pron(カタカナ),
  13 accent ("アクセント型/モーラ数" 或 "*/*"), 14 chain_rule

产物：
  entry/src/main/resources/rawfile/g2p/ja_dict.json   裁剪版（默认 50,000 条，随 HAP）
  _tools/g2p/_out/ja_dict_full.json                    全量（只做体积/覆盖率对照，不随包）
  _tools/g2p/_out/stats_ja.json                        构建统计与体积

条目选择（裁剪版，50,000 条）：
  * 只收含汉字的词（假名单词由端侧假名规则处理；词典的目标是补汉字读音）
  * 动词/形容词/助动词只收基本形（CSV 里同一形容词有大量活用形，别浪费预算）
  * 固有名词（人名/地名）默认不进（该词典里大量是「小川岳」「神田岬」这类微地名）；
    只手工加入 COMMON_PROPER 里的常用地名（若词典里有）
  * **按词性配额**（只按总 cost 排会被名词/形容词挤满，常用动词 cost 普遍 6~8k 会被漏掉）：
      全部单字汉字（约 4,000） + 全部形容词/副词/连体词/接续词/感动词/接头词等（约 2,000）
      + 动词 top 12,000（按 cost）+ 常用固有名词白名单 + 剩余名额给名词（按 cost）
  * 实测真实语料汉字覆盖率：按总 cost 排序 79.5% -> 按词性配额 95.1%
  * 每条存 `pron`（发音形，已转平假名）与アクセント型整数；`*` 或格式不对记 -1（无重音标记）

运行时（G2P.ets）按最长匹配查表：表層 -> かな読み + アクセント型 -> かな音素表 ->
音素列（必要时插入 ↑/↓）。跨词的アクセント句連濁/连接规则端侧不模拟（词级近似，文档注明）。
"""
from __future__ import annotations

import json
import re
import sys
from collections import Counter

sys.path.insert(0, str(__import__("pathlib").Path(__file__).resolve().parent))
from common import (  # noqa: E402
    CACHE, OUT, RAW_G2P, fetch, fmt, gzip_size, main_guard, sha256_file, write_json, write_report,
)

TAG = "v0.4.1-post10"
BASE_URL = f"https://raw.githubusercontent.com/tsukumijima/pyopenjtalk-plus/{TAG}/pyopenjtalk/dictionary/"
SOURCES = {
    "naist-jdic.csv": "8707c8e850e01e8bc9297acaf223d791f8bb32fcc699ccccda2a8a4088167830",
    "unidic-csj.csv": "2a245e4f5cbfc9f278bc7b1971d16e0e40b39fd9249693d249a575ae4f64cc4d",
    "fillers.csv": "4311c0537c962a71d433cf2db9764757d122d2ca28911a7a6802a6f926e54b0d",
    "symbols.csv": "92c3364eb54df2f587a64d7fddd64090e1b31df0652a5f6c2337b1bff2594ffc",
    "heteronyms.csv": "338f875208da0e70595ca9ce909f2699627ccbfde80a87fabdfc48f7601d97e8",
    "rare_syllables.csv": "a5fc0a1b844055f3c7de172165f17a89bae8bb9e5291bf5ea5e1d6fff437d6c8",
}
# 词频/cost 参考：jpreprocess 维护的 NAIST-jdic（同一套 NAIST 许可，BSD 类）。
# 为什么混入它：pyopenjtalk-plus 的 CSV 里部分常用词只剩高 cost 行（例：時間 只有 9528 的
# 名詞-一般 行，而 jpreprocess 还有 2561 的 副詞可能 行；日本 的 ニッポン 行被删只剩 10787 行）。
# 只借用它的 cost 做排序，读音/アクセント仍取自 pyopenjtalk-plus（与运行时 sys.dic 同源）。
RANK_SOURCE = {
    "file": "jpreprocess_naist-jdic.csv",
    "url": "https://raw.githubusercontent.com/jpreprocess/naist-jdic/main/naist-jdic.csv",
    "sha256": "140e0b8189732fa1e65d22079f399b895cb5d7e6ba8b1b1afed656d3fb10b84e",
}

TRIM_N = 50000
VERB_QUOTA = 12000
OTHER_POS = ("形容詞", "副詞", "連体詞", "接続詞", "感動詞", "接頭詞", "助詞", "助動詞", "記号", "フィラー")

# 常用地名/国名（词典里是 固有名詞，默认被排除；手工放行，若 CSV 里存在）
COMMON_PROPER = (
    "日本 東京 大阪 京都 北海道 沖縄 中国 韓国 台湾 名古屋 横浜 神戸 福岡 仙台 札幌 広島 "
    "長崎 鹿児島 埼玉 千葉 神奈川 愛知 兵庫 奈良 滋賀 和歌山 岡山 群馬 栃木 茨城 静岡 新潟 "
    "長野 山梨 岐阜 三重 福井 石川 富山 鳥取 島根 山口 徳島 香川 愛媛 高知 佐賀 熊本 大分 "
    "宮崎 青森 岩手 秋田 山形 福島 宮城 東京大学 京都大学 早稲田 慶応 ソニー トヨタ"
).split()

JP_RE = re.compile(r"^[\u3041-\u3096\u30a1-\u30fa\u30fc\u4e00-\u9fff\u3005\u3006\u30fd\u30fe\u30f6\u309d\u309e々〆ヶ]+$")
KANJI_RE = re.compile(r"[\u4e00-\u9fff]")
KATA_RE = re.compile(r"[\u30a1-\u30fa\u30fc]")


def to_hira(s: str) -> str:
    return "".join(chr(ord(c) - 0x60) if 0x30A1 <= ord(c) <= 0x30F6 else c for c in s)


def load_rows() -> dict[str, tuple[int, list[str], bool]]:
    """surface -> (cost, fields, is_proper)；同名取 cost 最小（最常用）的行。"""
    rows: dict[str, tuple[int, list[str], bool]] = {}
    for fn in SOURCES:
        path = fetch(BASE_URL + fn, fn, SOURCES[fn])
        with path.open(encoding="utf-8", errors="replace") as f:
            for line in f:
                p = line.rstrip("\n").split(",")
                if len(p) < 15:
                    continue
                surf = p[0]
                if not JP_RE.match(surf) or not KANJI_RE.search(surf):
                    continue
                # 复合词的分割读音（日本:アメリカ...）端侧 kana 表接不住；跳过
                if ":" in p[12] or p[12] in ("*", ""):
                    continue
                # 活用形只留基本形
                if p[4] in ("動詞", "形容詞", "助動詞") and p[9] not in ("基本形", "*"):
                    continue
                cost = int(p[3])
                is_proper = p[4] == "名詞" and p[5] == "固有名詞"
                old = rows.get(surf)
                if old is None or cost < old[0]:
                    rows[surf] = (cost, p, is_proper)
    # 用 jpreprocess NAIST-jdic 的 cost 修正排序（同名取更小的 cost；读音/品词不变）
    ref = fetch(RANK_SOURCE["url"], RANK_SOURCE["file"], RANK_SOURCE["sha256"])
    ref_cost: dict[str, int] = {}
    with ref.open(encoding="utf-8", errors="replace") as f:
        for line in f:
            p = line.rstrip("\n").split(",")
            if len(p) < 15:
                continue
            w = p[0]
            if w not in rows:
                continue
            try:
                c = int(p[3])
            except ValueError:
                continue
            if w not in ref_cost or c < ref_cost[w]:
                ref_cost[w] = c
    for w, c in ref_cost.items():
        cost, p, prop = rows[w]
        if c < cost:
            rows[w] = (c, p, prop)
    return rows


def parse_accent(field: str) -> int:
    """アクセント型字段 "N/M" -> N；"*/*" 或格式不对 -> -1。"""
    try:
        n = int(field.split("/")[0])
    except (ValueError, IndexError):
        return -1
    return n if n >= 0 else -1


def make_entry(fields: list[str]) -> tuple[str, int] | None:
    pron = fields[12]
    if not pron or pron in ("*", "?"):
        return None
    if KATA_RE.search(pron):
        reading = to_hira(pron)
    elif re.search(r"[\u3041-\u3096\u30fc]", pron):
        reading = pron
    else:
        return None
    # 读音里只允许假名/长音/小書き（片假名已折平假名）
    if not re.match(r"^[\u3041-\u3096\u30fc]+$", reading):
        return None
    return reading, parse_accent(fields[13])


def build(trim_n: int = TRIM_N) -> dict:
    rows = load_rows()
    print(f"[ja] 可用汉字词 surface: {fmt(len(rows))}")

    entries: dict[str, str] = {}
    skipped_no_reading = 0
    for surf, (cost, p, is_proper) in rows.items():
        e = make_entry(p)
        if e is None:
            skipped_no_reading += 1
            continue
        entries[surf] = f"{e[0]},{e[1]}"
    print(f"[ja] 可转换条目: {fmt(len(entries))}（跳过错读音 {skipped_no_reading}）")

    # 常用固有名词白名单
    allow = set()
    missing_common = []
    for w in COMMON_PROPER:
        if w in entries:
            allow.add(w)
        else:
            missing_common.append(w)

    # ---- 词性配额选择（见文件头说明） ----
    cats: dict[str, list[tuple[int, str]]] = {}
    single_kanji: list[tuple[int, str]] = []
    for s, (cost, p, is_proper) in rows.items():
        if is_proper or s not in entries:
            continue
        if len(s) == 1:
            single_kanji.append((cost, s))
        if p[4] == "名詞" and p[5] == "固有名詞":
            continue
        cats.setdefault(p[4], []).append((cost, s))
    for arr in cats.values():
        arr.sort()
    single_kanji.sort()
    chosen = set(allow)
    for pos in OTHER_POS:
        chosen |= {s for _, s in cats.get(pos, [])}
    chosen |= {s for _, s in cats.get("動詞", [])[:VERB_QUOTA]}
    # 单字汉字全部放行（约 4,000；端侧最长匹配里它们是「未命中词表时的兜底单字」）
    chosen |= {s for _, s in single_kanji}
    nouns = [(c, s) for c, s in cats.get("名詞", []) if s not in chosen]
    slots = max(0, trim_n - len(chosen))
    chosen |= {s for _, s in nouns[:slots]}
    if len(chosen) > trim_n:
        # 极端情况（配额参数被改大）：保底裁到 trim_n，至少保留白名单与单字
        keep = set(allow) | {s for _, s in single_kanji}
        extra = sorted(chosen - keep)[: max(0, trim_n - len(keep))]
        chosen = keep | set(extra)
    chosen_names = sorted(chosen)
    chosen_names = sorted(chosen)

    trimmed = {s: entries[s] for s in chosen_names}
    full = dict(sorted(entries.items(), key=lambda kv: kv[0]))

    g2p_dir = RAW_G2P
    out_trim = g2p_dir / "ja_dict.json"
    data_trim = write_json(out_trim, {"v": 1, "entries": trimmed})
    out_full = OUT / "ja_dict_full.json"
    data_full = write_json(out_full, {"v": 1, "entries": full})

    acc_count = sum(1 for v in trimmed.values() if not v.endswith(",-1"))
    proper_in_trim = sum(1 for s in chosen_names if rows[s][2])
    kanji_in_trim = sum(1 for s in chosen_names if KANJI_RE.search(s))
    margin = "0 保留项" if trim_n <= 0 else ""

    report = {
        "source": f"NAIST-jdic + UniDic-csj via pyopenjtalk-plus {TAG} CSVs",
        "source_url": f"https://github.com/tsukumijima/pyopenjtalk-plus/tree/{TAG}/pyopenjtalk/dictionary",
        "csv_sha256": {k: sha256_file(CACHE / k) for k in SOURCES},
        "rank_cost_reference": {
            "url": RANK_SOURCE["url"], "sha256": RANK_SOURCE["sha256"],
            "note": "jpreprocess/naist-jdic cost used only for ranking (same NAIST BSD license)",
        },
        "usable_kanji_surfaces": len(rows),
        "convertible_entries": len(entries),
        "trimmed_entries": len(trimmed),
        "trimmed_kanji_entries": kanji_in_trim,
        "trimmed_with_accent": acc_count,
        "trimmed_common_proper_allowlist": sorted(allow),
        "missing_common_proper": missing_common,
        "max_key_len": max(len(k) for k in trimmed) if trimmed else 0,
        "raw_json_bytes": len(data_trim),
        "gzip_bytes": gzip_size(data_trim),
        "sha256": sha256_file(out_trim) if out_trim.exists() else "",
        "full_entries": len(full),
        "full_raw_json_bytes": len(data_full),
        "full_gzip_bytes": gzip_size(data_full),
        "notes": "reading=pronunciation(カタカナ→平仮名), accent=アクセント型(-1=unknown); "
                 "word-level accent only (no cross-word sandhi).",
        "trim_strategy": "kanji-only, base forms, non-proper + small proper allowlist; "
                         "POS quotas: all single-kanji, all adjectives/adverbs/etc, "
                         f"top {VERB_QUOTA} verbs by cost, remaining slots nouns by cost",
        "pos_counts_in_trim": dict(sorted(Counter(rows[s][1][4] for s in chosen_names).items())),
    }
    write_report("stats_ja.json", report)
    print(f"[ja] trimmed {fmt(len(trimmed))} entries -> {out_trim}")
    print(f"     raw {fmt(len(data_trim))} B / gzip {fmt(gzip_size(data_trim))} B")
    print(f"[ja] full    {fmt(len(full))} entries -> {out_full}")
    print(f"     raw {fmt(len(data_full))} B / gzip {fmt(gzip_size(data_full))} B")
    print(f"[ja] allowlisted common proper: {len(allow)}; missing: {missing_common} {margin}")
    print("[ja] sample:", [(s, trimmed[s]) for s in chosen_names[:8]])
    return report


if __name__ == "__main__":
    main_guard()
    build()
