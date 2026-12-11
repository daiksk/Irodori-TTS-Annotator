"""仕様パック（specs/<id>/spec.yaml と tags.csv）の読み込み。"""

from __future__ import annotations

import csv
import hashlib
import warnings
from dataclasses import dataclass, field
from pathlib import Path

import yaml
from pydantic import BaseModel, Field

from ..config import REPO_ROOT


class TagEntry(BaseModel):
    tag: str
    tier: int


class Vocabulary(BaseModel):
    event_heads: dict[str, list[str]] = Field(default_factory=dict)
    voice_heads: list[str] = Field(default_factory=list)
    narration_words: list[str] = Field(default_factory=list)


@dataclass
class SpecPack:
    id: str
    dir: Path
    raw: dict
    kinds: list[str]
    categories: list[str]
    vocabulary: Vocabulary
    tags: list[TagEntry] = field(default_factory=list)

    @property
    def dictionary_prompt_path(self) -> Path:
        return self.dir / "prompts" / "dictionary.md"

    def dictionary_prompt(self) -> str:
        return self.dictionary_prompt_path.read_text(encoding="utf-8")


def load_spec(pack_id: str, root: Path | str | None = None) -> SpecPack:
    """仕様パックを読む。root は `specs` フォルダの親（既定はリポジトリ直下）。"""
    base = Path(root) if root else REPO_ROOT
    pack_dir = base / "specs" / pack_id
    raw = yaml.safe_load((pack_dir / "spec.yaml").read_text(encoding="utf-8"))
    tags_path = pack_dir / "tags.csv"
    if not tags_path.is_file():
        from .fetch import MissingSourceError

        raise MissingSourceError(tags_path)
    expected = ((raw.get("source") or {}).get("files") or {}).get("tags.csv", {}).get("sha256")
    actual = hashlib.sha256(tags_path.read_bytes()).hexdigest()
    if expected and expected != actual:
        warnings.warn(
            f"tags.csv の sha256 が spec.yaml の値と違います（spec: {expected}, 実際: {actual}）",
            stacklevel=2,
        )
    with tags_path.open(encoding="utf-8", newline="") as f:
        tags = [TagEntry(tag=row["tag"], tier=int(row["tier"])) for row in csv.DictReader(f)]
    return SpecPack(
        id=raw.get("id", pack_id),
        dir=pack_dir,
        raw=raw,
        kinds=list(raw["kinds"]),
        categories=list(raw["categories"]),
        vocabulary=Vocabulary.model_validate(raw.get("vocabulary") or {}),
        tags=tags,
    )
