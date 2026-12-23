"""收集随包分发的第三方许可文本到 rawfile/g2p/licenses/（可复现）。

来源：
  * OpenJTalk-NAIST-jdic-COPYING.txt : 本机 pyopenjtalk-plus v0.4.1-post10 包内
      pyopenjtalk/dictionary/COPYING（NAIST-jdic + UniDic + Open JTalk，BSD 类）
  * pyopenjtalk-plus-LICENSE.md      : 同版本 GitHub tag 的 LICENSE.md（MIT）
      （_cache/licenses/ 已保存原文；缺失时从固定 tag URL 重新取）
  * pypinyin-LICENSE.txt             : pypinyin 0.48.0 dist-info/LICENSE.txt（MIT）
  * jieba-LICENSE.txt                : fxsjy/jieba GitHub LICENSE（MIT；_cache/licenses/）

用法：python _tools/g2p/collect_licenses.py
"""
from __future__ import annotations

import importlib.metadata
import importlib.util
import shutil
import sys
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from common import CACHE, RAW_LICENSES, main_guard, sha256_file  # noqa: E402

TAG = "v0.4.1-post10"
URLS = {
    "pyopenjtalk-plus-LICENSE.md":
        f"https://raw.githubusercontent.com/tsukumijima/pyopenjtalk-plus/{TAG}/LICENSE.md",
    "jieba-LICENSE.txt": "https://raw.githubusercontent.com/fxsjy/jieba/master/LICENSE",
}


def main() -> None:
    main_guard()
    RAW_LICENSES.mkdir(parents=True, exist_ok=True)
    lic_cache = CACHE / "licenses"
    lic_cache.mkdir(parents=True, exist_ok=True)

    for name, url in URLS.items():
        dst = lic_cache / name
        if not dst.exists():
            with urllib.request.urlopen(url, timeout=60) as r:
                dst.write_bytes(r.read())
        shutil.copyfile(dst, RAW_LICENSES / name)
        print(f"[license] {name} <- {url}")

    spec = importlib.util.find_spec("pypinyin")
    ver = importlib.metadata.version("pypinyin")
    dist = Path(spec.origin).resolve().parent.parent / f"pypinyin-{ver}.dist-info"
    cands = list(dist.glob("LICENSE*"))
    if not cands:
        raise SystemExit(f"找不到 pypinyin 许可文件（dist={dist}）")
    shutil.copyfile(cands[0], RAW_LICENSES / "pypinyin-LICENSE.txt")
    print(f"[license] pypinyin-LICENSE.txt <- {cands[0]} (pypinyin {ver})")

    import pyopenjtalk
    src = Path(pyopenjtalk.__file__).resolve().parent / "dictionary" / "COPYING"
    shutil.copyfile(src, RAW_LICENSES / "OpenJTalk-NAIST-jdic-COPYING.txt")
    print(f"[license] OpenJTalk-NAIST-jdic-COPYING.txt <- {src}")

    # jpreprocess/naist-jdic 的 COPYING（只借它的 cost 做排序）
    jp_copy = lic_cache / "jpreprocess-naist-jdic-COPYING.txt"
    if not jp_copy.exists():
        with urllib.request.urlopen(
                "https://raw.githubusercontent.com/jpreprocess/naist-jdic/main/COPYING", timeout=60) as r:
            jp_copy.write_bytes(r.read())
    shutil.copyfile(jp_copy, RAW_LICENSES / "jpreprocess-naist-jdic-COPYING.txt")
    print("[license] jpreprocess-naist-jdic-COPYING.txt")

    for p in sorted(RAW_LICENSES.iterdir()):
        print(f"  {p.name:40s} {p.stat().st_size:6d} B  sha256={sha256_file(p)[:16]}…")


if __name__ == "__main__":
    main()
