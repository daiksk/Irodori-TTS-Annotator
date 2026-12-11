"""本家 Irodori-TTS のファイル（tags.csv、tag_examples.md）の取得。

本リポジトリは本家のファイルを再配布しない。spec.yaml の source に書いた commit から取得し、
sha256 で照合してから仕様パックのフォルダに置く（Git 管理外）。
"""

from __future__ import annotations

import hashlib
from collections.abc import Callable
from pathlib import Path

import httpx
import yaml

from ..config import REPO_ROOT

RAW_URL = "https://raw.githubusercontent.com/{repo}/{commit}/{path}"


class MissingSourceError(FileNotFoundError):
    """本家のファイルがまだ取得されていない。"""

    def __init__(self, path: Path) -> None:
        super().__init__(
            f"{path} がありません。`uv run irodori-annotator spec fetch` で本家 Irodori-TTS から取得してください。"
        )
        self.path = path


class SourceMismatchError(ValueError):
    """取得したファイルが spec.yaml の sha256 と合わない（本家の commit の指定が違うなど）。"""


def _source(pack_dir: Path) -> tuple[str, str, dict[str, dict]]:
    raw = yaml.safe_load((pack_dir / "spec.yaml").read_text(encoding="utf-8"))
    src = raw.get("source") or {}
    repo = str(src["repository"]).removeprefix("https://github.com/").rstrip("/")
    return repo, str(src["commit"]), dict(src.get("files") or {})


def missing_sources(pack_id: str, root: Path | None = None) -> list[Path]:
    pack_dir = (root or REPO_ROOT) / "specs" / pack_id
    _, _, files = _source(pack_dir)
    return [pack_dir / name for name in files if not (pack_dir / name).is_file()]


def fetch_sources(
    pack_id: str,
    *,
    root: Path | None = None,
    force: bool = False,
    client: httpx.Client | None = None,
    say: Callable[[str], None] = print,
) -> list[Path]:
    """取得していないファイル（force なら全部）を取得して照合する。取得したパスを返す。"""
    pack_dir = (root or REPO_ROOT) / "specs" / pack_id
    repo, commit, files = _source(pack_dir)
    own = client is None
    http = client or httpx.Client(timeout=60, follow_redirects=True)
    fetched: list[Path] = []
    try:
        for name, info in files.items():
            dest = pack_dir / name
            if dest.is_file() and not force:
                continue
            url = RAW_URL.format(repo=repo, commit=commit, path=info["from"])
            say(f"取得：{url}")
            resp = http.get(url)
            resp.raise_for_status()
            data = resp.content
            expected = info.get("sha256")
            actual = hashlib.sha256(data).hexdigest()
            if expected is not None and actual != str(expected):
                raise SourceMismatchError(f"{name} の sha256 が spec.yaml の値と違います（spec: {expected}, 取得: {actual}）")
            tmp = dest.with_suffix(dest.suffix + ".part")
            tmp.write_bytes(data)
            tmp.replace(dest)
            fetched.append(dest)
    finally:
        if own:
            http.close()
    return fetched


def ensure_sources(pack_id: str, root: Path | None = None, say: Callable[[str], None] = print) -> None:
    """なければ取得する（serve やテストの前に呼ぶ）。"""
    if missing_sources(pack_id, root):
        say("本家 Irodori-TTS のファイルを取得します（初回だけ）。")
        fetch_sources(pack_id, root=root, say=say)
