"""タグ辞書（dictionary.jsonl）の読み込み。検索の対象になる記述の一覧。"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from pathlib import Path

from ..config import REPO_ROOT
from ..specs import SpecPack
from ..specs.classify import classify_description

JA_JOINER = "／"


@dataclass(frozen=True)
class Entry:
    tag: str
    tier: int
    ja: str = ""
    ja_alt: tuple[str, ...] = field(default_factory=tuple)
    kind: str = "delivery"
    category: str = "other"
    status: str = "ok"

    @property
    def ja_text(self) -> str:
        """`ja` と `ja_alt` をつないだ文（例：「恥ずかしそうに／照れて／はにかみながら」）。拒否された記述は空。"""
        if self.status != "ok" or not self.ja:
            return ""
        return JA_JOINER.join([self.ja, *self.ja_alt])


class MissingDictionaryError(FileNotFoundError):
    """タグ辞書がまだ作られていない。辞書は Git 管理外で、利用者が `dict build` で作る。"""

    def __init__(self, path: Path) -> None:
        super().__init__(
            f"タグ辞書 {path} がありません。`uv run irodori-annotator dict build` で作ってください（README「タグ辞書の構築」）。"
        )
        self.path = path


def dictionary_path(pack: str = "irodori-v5", root: Path | None = None) -> Path:
    return (root or REPO_ROOT) / "specs" / pack / "dictionary.jsonl"


def load_entries(path: Path | str) -> list[Entry]:
    path = Path(path)
    if not path.is_file() and path.name == "dictionary.jsonl":
        raise MissingDictionaryError(path)
    entries: list[Entry] = []
    with path.open(encoding="utf-8") as f:
        for line in f:
            if not line.strip():
                continue
            r = json.loads(line)
            entries.append(
                Entry(
                    tag=r["tag"],
                    tier=int(r["tier"]),
                    ja=r.get("ja", ""),
                    ja_alt=tuple(r.get("ja_alt") or ()),
                    kind=r.get("kind", "delivery"),
                    category=r.get("category", "other"),
                    status=r.get("status", "ok"),
                )
            )
    return entries


def entries_from_tags(spec: SpecPack) -> list[Entry]:
    """辞書がないときの代わり：tags.csv の記述に語彙規則の分類だけを付ける（日本語訳はなし）。"""
    out = []
    for t in spec.tags:
        kind, category = classify_description(t.tag, spec)
        out.append(Entry(tag=t.tag, tier=t.tier, kind=kind, category=category))
    return out


def file_sha256(path: Path | str) -> str:
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()
