"""記述の埋め込み索引。`specs/<pack>/index/<モデル名>/` に .npy で保存し、2 回目からは読み込む。"""

from __future__ import annotations

import json
import sys
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .corpus import Entry
from .embedding import Embedder

META = "meta.json"


@dataclass
class EmbeddingIndex:
    model_key: str
    en: np.ndarray | None  # (N, d)。ja_only のモデルでは None
    ja: np.ndarray  # (N, d)。拒否された記述の行は 0
    ja_valid: np.ndarray  # (N,) bool

    def size_bytes(self) -> int:
        return (0 if self.en is None else self.en.nbytes) + self.ja.nbytes


def ja_mask(entries: list[Entry]) -> np.ndarray:
    return np.array([bool(e.ja_text) for e in entries], dtype=bool)


def _fingerprint(entries: list[Entry]) -> str:
    import hashlib

    h = hashlib.sha256()
    for e in entries:
        h.update(f"{e.tag}\t{e.ja_text}\n".encode())
    return h.hexdigest()


def index_dir(root: Path, embedder_dir_name: str) -> Path:
    return root / embedder_dir_name


def index_is_current(entries: list[Entry], embedder_spec, root: Path) -> bool:
    """保存済みの索引が、いまの辞書とモデルに合っているか（読み込むだけで済むか）。"""
    meta_path = index_dir(root, embedder_spec.dir_name) / META
    if not meta_path.is_file():
        return False
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    return meta.get("fingerprint") == _fingerprint(entries) and meta.get("model") == embedder_spec.hf_name


def build_or_load(
    entries: list[Entry], embedder: Embedder, root: Path, *, rebuild: bool = False, say=None
) -> EmbeddingIndex:
    say = say or (lambda m: print(m, file=sys.stderr))
    spec = embedder.spec
    d = index_dir(root, spec.dir_name)
    fp = _fingerprint(entries)
    mask = ja_mask(entries)
    meta_path = d / META
    if not rebuild and meta_path.is_file():
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        if meta.get("fingerprint") == fp and meta.get("model") == spec.hf_name:
            en = None if spec.ja_only else np.load(d / "en.npy")
            ja = np.load(d / "ja.npy")
            say(f"索引を読み込みました：{d}")
            return EmbeddingIndex(spec.key, en, ja, mask)
    d.mkdir(parents=True, exist_ok=True)
    en = None
    if not spec.ja_only:
        say(f"{spec.key}: 英語の記述 {len(entries):,} 件を埋め込み中")
        en = embedder.encode_docs([e.tag for e in entries])
        np.save(d / "en.npy", en)
    valid_idx = np.flatnonzero(mask)
    say(f"{spec.key}: 日本語の記述 {len(valid_idx):,} 件を埋め込み中")
    vecs = embedder.encode_docs([entries[i].ja_text for i in valid_idx])
    ja = np.zeros((len(entries), vecs.shape[1]), dtype=np.float32)
    ja[valid_idx] = vecs
    np.save(d / "ja.npy", ja)
    meta_path.write_text(
        json.dumps({"model": spec.hf_name, "fingerprint": fp, "rows": len(entries), "dim": int(ja.shape[1])}, indent=1),
        encoding="utf-8",
    )
    return EmbeddingIndex(spec.key, en, ja, mask)
