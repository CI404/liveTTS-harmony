"""PC 端参考实现（与 entry/src/main/ets/services/G2P.ets 规则一致，用于覆盖率报告）。

只用于构建/报告，不参与端侧运行。JS 侧同规则镜像见 _tools/verify-g2p-dict.mjs。
"""
from __future__ import annotations

import json
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
RAW_G2P = ROOT / "entry/src/main/resources/rawfile/g2p"

KANJI_RE = re.compile(r"[\u4e00-\u9fff]")
KANA_RE = re.compile(r"[\u3040-\u309f\u30a0-\u30ff]")
HAN_RE = re.compile(r"[\u4e00-\u9fff]")

ZH_PUNCT = {"，": ",", "、": ",", "；": ",", "：": ",", "。": ".", "！": "!", "？": "?", "—": "-", "–": "-", "－": "-", "…": "…"}
ZH_DIGITS = {"0": "ling2", "1": "yi1", "2": "er4", "3": "san1", "4": "si4", "5": "wu3",
             "6": "liu4", "7": "qi1", "8": "ba1", "9": "jiu3"}
ZH_FINAL_ALIASES = {
    "uei": ["uei", "ui"], "uen": ["uen", "un"], "iou": ["iou", "iu"],
    "ii": ["ii", "i"], "iii": ["iii", "i"], "v": ["v", "ü"], "ve": ["ve", "ve", "üe", "ue"],
    "van": ["van", "üan", "uan"], "vn": ["vn", "ün", "un"],
}


def kata_to_hira(s: str) -> str:
    return "".join(chr(ord(c) - 0x60) if 0x30A1 <= ord(c) <= 0x30F6 else c for c in s)


def phonemes_to_ipa(phs: list[str]) -> str:
    s = "".join(phs)
    return s.replace("ch", "ʧ").replace("sh", "ʃ").replace("cl", "Q").replace("ts", "ʦ").replace("u", "ɯ")


class JaG2P:
    def __init__(self, kana_path: Path | None = None, accent_path: Path | None = None,
                 dict_path: Path | None = None, symbols: list[str] | None = None):
        kana_rows = json.loads((kana_path or RAW_G2P / "kana_phoneme.json").read_text(encoding="utf-8"))
        self.kana: dict[str, list[str]] = {r["kana"]: r["phonemes"] for r in kana_rows}
        self.kana["は"] = ["w", "a"]
        self.kana["へ"] = ["e"]
        self.kana.pop("ー", None)
        acc = json.loads((accent_path or RAW_G2P / "accent_dict.json").read_text(encoding="utf-8"))["entries"]
        self.accent: dict[str, str] = {e["w"]: e["p"] for e in acc}
        self.accent_max = max((len(k) for k in self.accent), default=1)
        jp = json.loads((dict_path or RAW_G2P / "ja_dict.json").read_text(encoding="utf-8"))["entries"]
        self.jp: dict[str, tuple[str, int]] = {}
        self.jp_max_first: dict[str, int] = {}
        for w, v in jp.items():
            reading, _, a = v.partition(",")
            try:
                acc_n = int(a)
            except ValueError:
                acc_n = -1
            self.jp[w] = (reading, acc_n)
            if len(w) > self.jp_max_first.get(w[0], 0):
                self.jp_max_first[w[0]] = len(w)
        self.symbols = set(symbols) if symbols is not None else None
        # 统计
        self.reset_stats()

    def reset_stats(self) -> None:
        self.accent_hits = 0
        self.dict_hits = 0
        self.dict_chars = 0
        self.unknown_kanji = 0
        self.fallback_kana_chars = 0
        self.out = ""

    def _mora_chunks(self, text: str) -> list[tuple[str, bool]]:
        hira = kata_to_hira(text)
        out: list[tuple[str, bool]] = []
        last_seg = ""
        i = 0
        last_vowel = ""
        last_tail = ""
        while i < len(hira):
            matched = False
            for ln in (2, 1):
                if i + ln > len(hira):
                    continue
                seg = hira[i:i + ln]
                ph = self.kana.get(seg)
                if ph is None:
                    continue
                if seg == "う" and out and last_tail == "o" and last_seg and last_seg[-1] in "おこごそぞとのほぼぽもよろょ":
                    ipa = "o"
                elif seg == "い" and out and last_tail == "e" and last_seg and last_seg[-1] in "えけげせぜてでねへべぺめれ":
                    ipa = "e"
                else:
                    ipa = phonemes_to_ipa(ph)
                out.append((ipa, True))
                lv = next((c for c in reversed(ipa) if c in "aiueoɯ"), "")
                if lv:
                    last_vowel = lv
                if ipa:
                    last_tail = ipa[-1]
                last_seg = seg
                i += ln
                matched = True
                break
            if matched:
                continue
            ch = hira[i]
            ipa = ""
            if ch == "っ":
                ipa = "Q"
            elif ch == "ん":
                ipa = "N"
            elif ch == "ー":
                ipa = last_vowel
            elif ch == "、":
                ipa = ","
            elif ch == "。":
                ipa = "."
            elif ch == "！":
                ipa = "!"
            elif ch == "？":
                ipa = "?"
            elif ch in "-,.!?…~ ":
                ipa = ch
            mora = bool(ipa) and ch not in "、。！？-,.!?…~ " and not (ch == "ー" and ipa == "")
            if ipa:
                out.append((ipa, mora))
            lv = next((c for c in reversed(ipa) if c in "aiueoɯ"), "")
            if lv:
                last_vowel = lv
            if ipa:
                last_tail = ipa[-1]
            last_seg = ch
            i += 1
        return out

    def kana_to_phonemes(self, text: str) -> str:
        return "".join(ipa for ipa, _ in self._mora_chunks(text))

    def kana_accent(self, reading: str, acc: int) -> str:
        chunks = self._mora_chunks(reading)
        moras = sum(1 for _, m in chunks if m)
        can_up = self.symbols is None or "↑" in self.symbols
        can_down = self.symbols is None or "↓" in self.symbols
        out = []
        idx = 0
        for ipa, mora in chunks:
            out.append(ipa)
            if not mora:
                continue
            idx += 1
            if acc >= 0 and can_up and idx == 1 and acc != 1 and moras >= 2:
                out.append("↑")
            if acc >= 1 and can_down and idx == acc and acc < moras:
                out.append("↓")
        return "".join(out)

    def to_phonemes(self, text: str) -> str:
        out: list[str] = []
        buf = ""

        def flush() -> None:
            nonlocal buf
            if buf:
                self.fallback_kana_chars += sum(1 for c in buf if KANA_RE.match(c))
                out.append(self.kana_to_phonemes(buf))
                buf = ""

        i = 0
        while i < len(text):
            hit = None
            hit_n = 0
            for ln in range(min(self.accent_max, len(text) - i), 0, -1):
                seg = text[i:i + ln]
                if seg in self.accent:
                    hit = self.accent[seg]
                    hit_n = ln
                    break
            if hit is not None:
                flush()
                out.append(hit)
                self.accent_hits += 1
                i += hit_n
                continue
            hit_w = None
            hit_ln = 0
            ml = min(self.jp_max_first.get(text[i], 0), len(text) - i)
            for ln in range(ml, 0, -1):
                seg = text[i:i + ln]
                if seg in self.jp:
                    hit_w = self.jp[seg]
                    hit_ln = ln
                    break
            if hit_w is not None:
                flush()
                out.append(self.kana_accent(hit_w[0], hit_w[1]))
                self.dict_hits += 1
                self.dict_chars += hit_ln
                i += hit_ln
                continue
            ch = text[i]
            if KANJI_RE.match(ch):
                flush()
                self.unknown_kanji += 1
                i += 1
                continue
            buf += ch
            i += 1
        flush()
        return "".join(out)


class ZhG2P:
    def __init__(self, symbols: list[str], dict_path: Path | None = None):
        data = json.loads((dict_path or RAW_G2P / "zh_dict.json").read_text(encoding="utf-8"))
        self.syllables: dict[str, list[str]] = data["syllables"]
        self.chars: dict[str, str] = data["chars"]
        self.words: dict[str, str] = data["words"]
        self.max_first: dict[str, int] = {}
        for w in self.words:
            if len(w) > self.max_first.get(w[0], 0):
                self.max_first[w[0]] = len(w)
        self.symbols = set(symbols)
        self.combined = any((f + str(t)) in self.symbols for f in ("a", "i", "ang", "ong") for t in range(1, 6))
        self.separate = all(str(t) in self.symbols for t in range(1, 6)) and "ang" in self.symbols
        self.missing: set[str] = set()
        self.reset_stats()

    def reset_stats(self) -> None:
        self.word_hits = 0
        self.word_chars = 0
        self.char_hits = 0
        self.miss_han = 0
        self.miss_syllables = 0
        self.missing_tokens = 0
        self.punct_emitted = 0

    def _final_candidates(self, final: str) -> list[str]:
        return ZH_FINAL_ALIASES.get(final, [final])

    def _emit_syllable(self, syl: str, tokens: list[str]) -> None:
        syl = syl.replace("ü", "v")
        tone = 5
        if syl and syl[-1].isdigit():
            tone = int(syl[-1])
            syl = syl[:-1]
        pair = self.syllables.get(syl)
        if pair is None:
            self.miss_syllables += 1
            return
        ini, fin = pair
        if ini != "^":
            if ini in self.symbols:
                tokens.append(ini)
            else:
                self.missing.add(ini); self.missing_tokens += 1
        else:
            if "^" in self.symbols:
                tokens.append("^")
            else:
                self.missing.add("^"); self.missing_tokens += 1
        cands = self._final_candidates(fin)
        if self.combined:
            tok = None
            for c in cands:
                if f"{c}{tone}" in self.symbols:
                    tok = f"{c}{tone}"; break
            if tok is None and tone == 5:
                for c in cands:
                    if c in self.symbols:
                        tok = c; break
            if tok is not None:
                tokens.append(tok)
            else:
                self.missing.add(f"{fin}{tone}"); self.missing_tokens += 1
        elif self.separate:
            tok = None
            for c in cands:
                if c in self.symbols:
                    tok = c; break
            if tok is None:
                self.missing.add(fin); self.missing_tokens += 1
            else:
                tokens.append(tok)
                ts = str(tone)
                if ts in self.symbols:
                    tokens.append(ts)
                else:
                    self.missing.add(ts); self.missing_tokens += 1
        else:
            self.missing.add(f"{fin}{tone}"); self.missing_tokens += 1

    def tokens_of(self, text: str) -> list[str]:
        tokens: list[str] = []
        i = 0
        while i < len(text):
            ch = text[i]
            if HAN_RE.match(ch):
                hit = None
                hit_ln = 0
                for ln in range(min(self.max_first.get(ch, 1), len(text) - i), 1, -1):
                    seg = text[i:i + ln]
                    if seg in self.words:
                        hit = self.words[seg]; hit_ln = ln; break
                if hit is not None:
                    for syl in hit.split(" "):
                        self._emit_syllable(syl, tokens)
                    self.word_hits += 1
                    self.word_chars += hit_ln
                    i += hit_ln
                    continue
                py = self.chars.get(ch)
                if py is not None:
                    self._emit_syllable(py, tokens)
                    self.char_hits += 1
                    i += 1
                    continue
                self.miss_han += 1
                i += 1
                continue
            if ch in ZH_DIGITS:
                self._emit_syllable(ZH_DIGITS[ch], tokens)
                i += 1
                continue
            p = ZH_PUNCT.get(ch)
            if p is not None:
                if p in self.symbols:
                    tokens.append(p); self.punct_emitted += 1
                elif "sp" in self.symbols:
                    tokens.append("sp"); self.punct_emitted += 1
                i += 1
                continue
            if ch.isspace() or re.match(r"[A-Za-z]", ch):
                i += 1
                continue
            i += 1
        return tokens
