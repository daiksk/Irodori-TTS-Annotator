"""検索：BM25・英語索引・日本語索引の順位を RRF で融合し、tier で補正する（design.md §5.2）。"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from .bm25 import BM25
from .clauses import split_clauses
from .corpus import Entry
from .embedding import Embedder
from .fusion import rrf, tier_boost, top_indices
from .index import EmbeddingIndex

DEPTH = 100  # 方式ごとに融合へ渡す上位件数
BM25_NAME = "bm25_ja"


def ranker_name(side: str, model_key: str) -> str:
    return f"emb_{side}:{model_key}"


@dataclass(frozen=True)
class MethodSpec:
    """rankers を RRF で融合し、tier_alpha > 0 なら tier の加点をつける。"""

    rankers: tuple[str, ...]
    tier_alpha: float = 0.0

    @property
    def name(self) -> str:
        base = "+".join(self.rankers) if len(self.rankers) > 1 else self.rankers[0]
        base = f"rrf({base})" if len(self.rankers) > 1 else base
        return base + (f" tier×{self.tier_alpha:g}" if self.tier_alpha > 0 else "")


class Searcher:
    def __init__(
        self,
        entries: list[Entry],
        embedders: dict[str, Embedder] | None = None,
        indices: dict[str, EmbeddingIndex] | None = None,
        bm25: BM25 | None = None,
        memo: bool = False,
    ):
        self.entries = entries
        self.tiers = [e.tier for e in entries]
        self.embedders = embedders or {}
        self.indices = indices or {}
        self.bm25 = bm25
        self._ones = np.ones(len(entries), dtype=bool)
        self._memo: dict | None = {} if memo else None

    @staticmethod
    def build_bm25(entries: list[Entry]) -> BM25:
        return BM25([e.ja_text for e in entries])

    def _qvec(self, model: str, text: str, local: dict) -> np.ndarray:
        key = (model, text)
        if self._memo is not None and ("q", *key) in self._memo:
            return self._memo[("q", *key)]
        if key not in local:
            local[key] = self.embedders[model].encode_queries([text])[0]
            if self._memo is not None:
                self._memo[("q", *key)] = local[key]
        return local[key]

    def rank(self, ranker: str, text: str, local: dict | None = None, depth: int = DEPTH) -> list[int]:
        """1 つの方式の上位 depth 件（記述の添字）。"""
        if self._memo is not None and (ranker, text) in self._memo:
            return self._memo[(ranker, text)]
        local = {} if local is None else local
        if ranker == BM25_NAME:
            assert self.bm25 is not None
            out = top_indices(self.bm25.scores(text), depth, positive_only=True)
        else:
            kind, model = ranker.split(":", 1)
            idx = self.indices[model]
            q = self._qvec(model, text, local)
            if kind == "emb_en":
                assert idx.en is not None
                out = top_indices(idx.en @ q, depth)
            elif kind == "emb_ja":
                out = top_indices(idx.ja @ q, depth, valid=idx.ja_valid)
            else:
                raise ValueError(f"未知の方式: {ranker}")
        if self._memo is not None:
            self._memo[(ranker, text)] = out
        return out

    def _fuse(self, text: str, rankers: tuple[str, ...], local: dict) -> list[tuple[int, float]]:
        lists = [self.rank(r, text, local) for r in rankers]
        fused = rrf(lists)
        return fused[:DEPTH]

    def search_scored(
        self, text: str, spec: MethodSpec, k: int = 10, compound: bool = False
    ) -> list[tuple[int, float]]:
        """上位 k 件の (添字, スコア)。compound なら節ごとの検索結果と全文の検索結果を RRF で 1 本にする。"""
        local: dict = {}
        fused = self._fuse(text, spec.rankers, local)
        if compound:
            clauses = split_clauses(text)
            if len(clauses) > 1:
                lists = [[i for i, _ in fused]] + [
                    [i for i, _ in self._fuse(c, spec.rankers, local)] for c in clauses
                ]
                fused = rrf(lists)
        return tier_boost(fused, self.tiers, spec.tier_alpha)[:k]

    def search(self, text: str, spec: MethodSpec, k: int = 10, compound: bool = False) -> list[int]:
        """上位 k 件の添字。"""
        return [i for i, _ in self.search_scored(text, spec, k, compound)]
