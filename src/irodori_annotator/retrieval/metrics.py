"""評価指標。順位は記述の文字列（tag）の並び、正解は記述の集合。"""

from __future__ import annotations

import statistics
from collections.abc import Sequence


def first_hit_rank(ranked: Sequence[str], gold: Sequence[str]) -> int | None:
    """正解のどれかが最初に現れる順位（1 始まり）。無ければ None。"""
    g = set(gold)
    for r, tag in enumerate(ranked, 1):
        if tag in g:
            return r
    return None


def recall_at(ranks: Sequence[int | None], k: int) -> float:
    if not ranks:
        return 0.0
    return sum(1 for r in ranks if r is not None and r <= k) / len(ranks)


def mrr_at(ranks: Sequence[int | None], k: int) -> float:
    if not ranks:
        return 0.0
    return sum(1.0 / r for r in ranks if r is not None and r <= k) / len(ranks)


def clause_coverage(ranked: Sequence[str], clause_golds: Sequence[Sequence[str]], k: int) -> float:
    """各節の正解のどれかが上位 k 件に入っている節の割合。"""
    if not clause_golds:
        return 0.0
    top = set(ranked[:k])
    return sum(1 for g in clause_golds if top & set(g)) / len(clause_golds)


def percentile(values: Sequence[float], p: float) -> float:
    """線形補間の百分位（p は 0〜100）。"""
    if not values:
        return 0.0
    s = sorted(values)
    pos = (len(s) - 1) * p / 100
    lo = int(pos)
    hi = min(lo + 1, len(s) - 1)
    return s[lo] + (s[hi] - s[lo]) * (pos - lo)


def latency_summary(times_ms: Sequence[float]) -> dict[str, float]:
    return {"median_ms": statistics.median(times_ms) if times_ms else 0.0, "p95_ms": percentile(times_ms, 95)}
