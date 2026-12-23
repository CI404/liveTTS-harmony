"""中文 G2P 词典构建：jieba 词频词表 + pypinyin（TONE3 数字声调）-> 紧凑 JSON。

数据来源与许可（都允许随 App 分发，许可原文收在 rawfile/g2p/licenses/）：
  * pypinyin 0.48.0（MIT，https://github.com/mozillazg/python-pinyin）：
      单字读音 + 词组多音字（pypinyin 自带 phrases_dict）
  * jieba 0.42.1（MIT，https://github.com/fxsjy/jieba）的 dict.txt：
      词 + 词频；我们只用「词」与「词频」做裁剪，不引入 jieba 运行时

产物 entry/src/main/resources/rawfile/g2p/zh_dict.json：
  {
    "v": 1,
    "syllables": {"chong":["ch","ong"], ...},   # 无调拼音 -> 声母/韵母（vits_chinese 约定）
    "chars": {"重":"zhong4", ...},              # 单字 -> 主读音（pypinyin 默认读音，TONE3）
    "words": {"重庆":"chong2 qing4", ...}       # 词（≥2 字）-> 空格分隔的带调拼音
  }

约定（与社区 vits_chinese / maxmax20160403 的符号表一致，见 docs/G2P_DICT.md）：
  * 零声母用 "^"；zhi/chi/shi/ri 的韵母记 "iii"，zi/ci/si 记 "ii"
  * iu/uei/uen 归并为 iou/uei/uen；ü 记 v（v/ve/van/vn）
  * 声调用 1-5（轻声=5）
  * 端侧最长匹配：先查 words（最长），再 chars，再按 syllables 拆声母/韵母；
    卡内符号表决定用「韵母+声调」合成符号（如 ang1）还是「韵母 + 声调数字」分开两个符号。

用法（在仓库根目录，使用已安装依赖的 Python 3.10+ 环境）：
  python _tools/g2p/build_zh_dict.py
"""
from __future__ import annotations

import os
import re
import sys
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import OUT, RAW_G2P, fmt, gzip_size, main_guard, sha256_file, write_json, write_report  # noqa: E402

# 词频门槛：jieba dict.txt 的 freq。
#   实测 >=20：多字词 72,022，原始 JSON 2.11MB / gzip 0.89MB，126 句语料覆盖 100%；
#        >=50：多字词 45,966（+ 单字表 20,901），原始 JSON 1.41MB / gzip 0.58MB，覆盖率仍 100%。
# 取 50：HAP 的 rawfile 是 STORED（不压缩），体积差直接落在安装包上；常见词覆盖不变。
MIN_WORD_FREQ = 50
MAX_WORD_LEN = 8
# 端侧单字表只收基本区 + 词表里出现的字（生僻扩展区不收）
BASIC_HAN = (0x4E00, 0x9FFF)
HAN_RE = re.compile(r"^[\u4e00-\u9fff]+$")

# 与社区 vits_chinese（maxmax20160403）pinyin_dict 对齐的特殊音节
SPECIAL_SYLLABLES = {
    "ng": ["^", "en"],
    "n": ["^", "en"],
    "m": ["^", "en"],
    "hm": ["^", "en"],
    "hng": ["^", "en"],
    "lo": ["l", "o"],
    # 单字表里没有对应主读音，但词组里 pypinyin 会读出（如「总得」「鹿死谁手」）
    "dei": ["d", "ei"],
    "shei": ["sh", "ei"],
}

# pypinyin 0.48 的词组多音字覆盖不到的少量常用词（人工核对后固定；只影响这些词条）
WORD_PINYIN_OVERRIDES = {
    "行长": "hang2 zhang3",
    "银行行长": "yin2 hang2 hang2 zhang3",
}


def strip_tone(syllable: str) -> tuple[str, int]:
    s = syllable.replace("ü", "v").replace("u:", "v")
    tone = 5
    if s and s[-1].isdigit():
        tone = int(s[-1])
        s = s[:-1]
    return s, tone


def build() -> dict:
    import jieba
    import pypinyin
    from pypinyin import Style, lazy_pinyin
    from pypinyin.pinyin_dict import pinyin_dict as py_chars

    jieba_dict = Path(jieba.__file__).resolve().parent / "dict.txt"
    raw_lines = jieba_dict.read_text(encoding="utf-8").splitlines()

    # ---- 1) 词表：jieba 词频 >= 门槛、纯汉字、2..8 字 ----
    words_raw: list[tuple[str, int]] = []
    for ln in raw_lines:
        parts = ln.split(" ")
        if len(parts) < 2:
            continue
        w = parts[0]
        if len(w) < 2 or len(w) > MAX_WORD_LEN or not HAN_RE.match(w):
            continue
        try:
            freq = int(parts[1])
        except ValueError:
            continue
        if freq < MIN_WORD_FREQ:
            continue
        words_raw.append((w, freq))
    words_raw.sort(key=lambda t: (-t[1], t[0]))
    print(f"[zh] jieba words selected (freq>={MIN_WORD_FREQ}): {fmt(len(words_raw))}")

    words: dict[str, str] = {}
    bad_words = 0
    for w, _freq in words_raw:
        py = lazy_pinyin(w, style=Style.TONE3, neutral_tone_with_five=True)
        if len(py) != len(w) or any(not re.match(r"^[a-z]+[1-5]$", p) for p in py):
            bad_words += 1
            continue
        words[w] = WORD_PINYIN_OVERRIDES.get(w, " ".join(py))
    print(f"[zh] words converted: {fmt(len(words))} (skipped {bad_words})")

    # ---- 2) 单字表：基本区全部 + 词表里出现的字 ----
    chars_set = {chr(cp) for cp in range(BASIC_HAN[0], BASIC_HAN[1] + 1) if cp in py_chars}
    for w in words:
        for ch in w:
            chars_set.add(ch)
    chars: dict[str, str] = {}
    for ch in sorted(chars_set):
        got = pypinyin.pinyin(ch, style=Style.TONE3, neutral_tone_with_five=True)
        if got and got[0] and re.match(r"^[a-z]+[1-5]$", got[0][0]):
            chars[ch] = got[0][0]
    print(f"[zh] single chars: {fmt(len(chars))}")

    # ---- 3) 音节表（无调拼音 -> [声母, 韵母]），从单字读音归纳 ----
    syllables: dict[str, list[str]] = {}
    for ch, tone_py in chars.items():
        base, _tone = strip_tone(tone_py)
        if base in syllables:
            continue
        ini = pypinyin.pinyin(ch, style=Style.INITIALS, strict=True)[0][0]
        fin = pypinyin.pinyin(ch, style=Style.FINALS, strict=True)[0][0]
        if not ini:
            ini = "^"
        if fin == "i" and ini in ("zh", "ch", "sh", "r"):
            fin = "iii"
        elif fin == "i" and ini in ("z", "c", "s"):
            fin = "ii"
        if not fin:
            continue
        syllables[base] = [ini, fin]
    for w, py in words.items():
        for syl in py.split(" "):
            base, _tone = strip_tone(syl)
            if base not in syllables:
                print(f"[zh][warn] syllable missing: {base} (word {w})")
    for k, v in SPECIAL_SYLLABLES.items():
        syllables.setdefault(k, v)
    print(f"[zh] syllables: {fmt(len(syllables))}")

    data = {"v": 1, "syllables": dict(sorted(syllables.items())),
            "chars": chars, "words": words}
    out = RAW_G2P / "zh_dict.json"
    raw = write_json(out, data)

    # 全量（freq>=1，仅用于体积对照，不随包）：按需求不生成全量，这里只给换算数字
    all_han_words = sum(1 for ln in raw_lines if (lambda p: len(p) >= 2 and HAN_RE.match(p[0]) and len(p[0]) >= 2)(ln.split(" ")))
    report = {
        "sources": {
            "pypinyin": {"version": getattr(pypinyin, "__version__", "?"),
                         "license": "MIT", "url": "https://github.com/mozillazg/python-pinyin"},
            "jieba": {"version": getattr(jieba, "__version__", "?"),
                      "license": "MIT", "url": "https://github.com/fxsjy/jieba",
                      "dict": str(jieba_dict), "dict_sha256": sha256_file(jieba_dict)},
        },
        "min_word_freq": MIN_WORD_FREQ,
        "word_entries": len(words),
        "char_entries": len(chars),
        "syllable_entries": len(syllables),
        "jieba_total_han_words": all_han_words,
        "raw_json_bytes": len(raw),
        "gzip_bytes": gzip_size(raw),
        "sha256": sha256_file(out),
        "notes": "pinyin=TONE3 with neutral=5; words are longest-match entries; "
                 "words with freq<min are omitted; no full variant is shipped.",
    }
    write_report("stats_zh.json", report)
    print(f"[zh] -> {out}")
    print(f"     raw {fmt(len(raw))} B / gzip {fmt(gzip_size(raw))} B")
    print("[zh] sample:", [(w, words[w]) for w in list(words)[:6]])
    return report


if __name__ == "__main__":
    main_guard()
    build()
