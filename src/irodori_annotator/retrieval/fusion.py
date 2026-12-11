"""順位の融合（RRF）と tier による補正。"""

from __future__ import annotations

from collections.abc import Sequence

import numpy as np

RRF_K = 60
RRF_UNIT = 1.0 / (RRF_K + 1)  # 1 位 1 件が与える点
TIER_WEIGHT = {1: 1.0, 2: 0.5}  # tier 3 以降は 0


def top_indices(scores: np.ndarray, depth: int, valid: np.ndarray | None = None, positive_only: bool = False) -> list[int]:
    """スコアの高い順に上位 depth 件の添字を返す。valid が False の添字、positive_only のとき 0 以下は除く。"""
    s = scores.astype(np.float32, copy=True)
    if valid is not None:
        s[~valid] = -np.inf
    if positive_only:
        s[s <= 0] = -np.inf
    depth = min(depth, len(s))
    if depth <= 0:
        return []
    part = np.argpartition(-s, depth - 1)[:depth]
    part = part[np.argsort(-s[part], kind="stable")]
    return [int(i) for i in part if np.isfinite(s[i])]


def rrf(rankings: Sequence[Sequence[int]], k: int = RRF_K, weights: Sequence[float] | None = None) -> list[tuple[int, float]]:
    """Reciprocal Rank Fusion。(添字, スコア) をスコアの降順で返す。同点は先に現れた順。"""
    acc: dict[int, float] = {}
    for j, ranking in enumerate(rankings):
        w = 1.0 if weights is None else weights[j]
        for r, idx in enumerate(ranking, 1):
            acc[idx] = acc.get(idx, 0.0) + w / (k + r)
    return sorted(acc.items(), key=lambda kv: -kv[1])


def tier_boost(fused: Sequence[tuple[int, float]], tiers: Sequence[int], alpha: float) -> list[tuple[int, float]]:
    """融合スコアに tier ごとの加点（alpha × RRF_UNIT × 重み。tier 1 > 2 > 3）を足して並べ直す。"""
    if alpha <= 0:
        return list(fused)
    out = [(i, s + alpha * RRF_UNIT * TIER_WEIGHT.get(tiers[i], 0.0)) for i, s in fused]
    return sorted(out, key=lambda kv: -kv[1])
