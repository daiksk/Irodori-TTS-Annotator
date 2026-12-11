"""文字 2-gram の BM25（numpy のみ）。日本語は分かち書きなしで扱うので、文字 2-gram を語とする。"""

from __future__ import annotations

import re
import unicodedata
from collections import Counter

import numpy as np

_SPLIT = re.compile(r"[\s／/、。,，.．・「」『』（）()\[\]<>!！?？…~〜-]+")


def char_ngrams(text: str, n: int = 2) -> list[str]:
    """NFKC・小文字化したうえで、区切り記号をまたがない文字 n-gram を返す。1 文字だけの断片はそのまま語にする。"""
    text = unicodedata.normalize("NFKC", text).lower()
    out: list[str] = []
    for seg in _SPLIT.split(text):
        if not seg:
            continue
        if len(seg) <= n:
            out.append(seg)
        else:
            out.extend(seg[i : i + n] for i in range(len(seg) - n + 1))
    return out


class BM25:
    def __init__(self, docs: list[str], k1: float = 1.2, b: float = 0.75, n: int = 2):
        self.n = n
        self.k1 = k1
        self.size = len(docs)
        tokens = [char_ngrams(d, n) for d in docs]
        lengths = np.array([len(t) for t in tokens], dtype=np.float32)
        self.avgdl = float(lengths.mean()) if self.size and lengths.sum() else 1.0
        norm = k1 * (1 - b + b * lengths / self.avgdl)
        postings: dict[str, tuple[list[int], list[float]]] = {}
        for i, toks in enumerate(tokens):
            for term, tf in Counter(toks).items():
                ids, vals = postings.setdefault(term, ([], []))
                ids.append(i)
                vals.append(tf * (k1 + 1) / (tf + float(norm[i])))
        self._post: dict[str, tuple[np.ndarray, np.ndarray, float]] = {}
        for term, (ids, vals) in postings.items():
            df = len(ids)
            idf = float(np.log(1 + (self.size - df + 0.5) / (df + 0.5)))
            self._post[term] = (np.array(ids, dtype=np.int32), np.array(vals, dtype=np.float32), idf)

    def scores(self, query: str) -> np.ndarray:
        s = np.zeros(self.size, dtype=np.float32)
        for term in set(char_ngrams(query, self.n)):
            p = self._post.get(term)
            if p is not None:
                s[p[0]] += p[2] * p[1]
        return s
