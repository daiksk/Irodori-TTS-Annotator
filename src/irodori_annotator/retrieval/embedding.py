"""埋め込みモデルの登録と薄いラッパー（sentence-transformers は使うときに読み込む）。"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

import numpy as np


@dataclass(frozen=True)
class ModelSpec:
    key: str  # 短縮名
    hf_name: str
    query_prefix: str
    doc_prefix: str
    ja_only: bool = False  # 日本語の索引（emb_ja）だけに使う

    @property
    def dir_name(self) -> str:
        return self.hf_name.replace("/", "__")


MODELS: dict[str, ModelSpec] = {
    m.key: m
    for m in (
        ModelSpec("e5-small", "intfloat/multilingual-e5-small", "query: ", "passage: "),
        ModelSpec("e5-base", "intfloat/multilingual-e5-base", "query: ", "passage: "),
        ModelSpec("bge-m3", "BAAI/bge-m3", "", ""),
        ModelSpec("ruri-130m", "cl-nagoya/ruri-v3-130m", "検索クエリ: ", "検索文書: ", ja_only=True),
        ModelSpec("ruri-310m", "cl-nagoya/ruri-v3-310m", "検索クエリ: ", "検索文書: ", ja_only=True),
    )
}


class Embedder(Protocol):
    spec: ModelSpec

    def encode_docs(self, texts: list[str]) -> np.ndarray: ...
    def encode_queries(self, texts: list[str]) -> np.ndarray: ...
    def num_params(self) -> int: ...


class SentenceTransformerEmbedder:
    """CPU 上の sentence-transformers。ベクトルは L2 正規化済みの float32。"""

    def __init__(
        self,
        spec: ModelSpec,
        max_seq_length: int = 128,
        batch_size: int = 64,
        cache_dir: str | Path | None = None,
    ):
        from sentence_transformers import SentenceTransformer

        if cache_dir is None:
            from ..config import load_settings, setup_model_cache

            cache_dir = setup_model_cache(load_settings())

        self.spec = spec
        self.batch_size = batch_size
        self.model = SentenceTransformer(spec.hf_name, device="cpu", cache_folder=str(cache_dir))
        self.model.max_seq_length = max_seq_length

    def _encode(self, texts: list[str], prefix: str) -> np.ndarray:
        vecs = self.model.encode(
            [prefix + t for t in texts],
            batch_size=self.batch_size,
            normalize_embeddings=True,
            convert_to_numpy=True,
            show_progress_bar=len(texts) > 500,
        )
        return np.asarray(vecs, dtype=np.float32)

    def encode_docs(self, texts: list[str]) -> np.ndarray:
        return self._encode(texts, self.spec.doc_prefix)

    def encode_queries(self, texts: list[str]) -> np.ndarray:
        return self._encode(texts, self.spec.query_prefix)

    def num_params(self) -> int:
        return int(sum(p.numel() for p in self.model.parameters()))
