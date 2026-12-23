"""G2P 词典构建公共工具（下载缓存 / sha256 / 体积报告）。

只依赖 Python 标准库。所有网络来源都固定在版本 + sha256 上，
已下载的文件放在 _tools/g2p/_cache/（不随 HAP 分发）。
"""
from __future__ import annotations

import gzip
import hashlib
import json
import os
import sys
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
CACHE = HERE / "_cache"
OUT = HERE / "_out"
RAW_G2P = ROOT / "entry" / "src" / "main" / "resources" / "rawfile" / "g2p"
RAW_LICENSES = RAW_G2P / "licenses"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def fetch(url: str, filename: str, sha256: str, timeout: int = 180) -> Path:
    """下载到 _cache；已存在则校验 sha256 后复用。"""
    CACHE.mkdir(parents=True, exist_ok=True)
    dst = CACHE / filename
    if not dst.exists():
        print(f"[fetch] {url}")
        req = urllib.request.Request(url, headers={"User-Agent": "liveTTS-g2p-builder/1.0"})
        with urllib.request.urlopen(req, timeout=timeout) as r, dst.open("wb") as f:
            while True:
                b = r.read(1 << 20)
                if not b:
                    break
                f.write(b)
    got = sha256_file(dst)
    if got != sha256:
        raise SystemExit(f"sha256 mismatch for {filename}: got {got}, want {sha256}")
    return dst


def gzip_size(data: bytes) -> int:
    return len(gzip.compress(data, compresslevel=9, mtime=0))


def write_json(path: Path, obj: object) -> bytes:
    """无 BOM、无多余空白的 UTF-8 JSON（JSON.parse 可直接吃）。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    data = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    path.write_bytes(data)
    return data


def write_report(name: str, report: dict) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / name).write_text(json.dumps(report, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"[report] {OUT / name}")


def fmt(n: int) -> str:
    return f"{n:,}"


def main_guard() -> None:
    if sys.version_info < (3, 10):
        raise SystemExit("需要 Python >= 3.10")
