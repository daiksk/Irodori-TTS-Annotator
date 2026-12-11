"""本番用の検索サービス（design.md §5.2・§5.3 の採用構成）。

採用構成：ruri-v3-130m の日本語訳索引 ＋ 文字 2-gram BM25 を RRF で融合し、tier の加点を付ける。
複合の指示は節に分けて検索し、全文の結果と RRF で融合する。評価用のコード（evaluate.py など）には依存しない。
埋め込みモデルと索引は裏のスレッドで用意し、その間と、使えないときは BM25 だけで答える。
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from ..config import REPO_ROOT, Settings
from .clauses import split_clauses
from .corpus import Entry, MissingDictionaryError, dictionary_path, load_entries
from .embedding import MODELS, Embedder, ModelSpec
from .index import build_or_load, index_is_current
from .search import BM25_NAME, MethodSpec, Searcher, ranker_name

CLAUSE_DEPTH = 100


class _LockedEmbedder:
    """同時に呼ばれても 1 つずつ推論する（torch のモデルを複数スレッドで共有するため）。"""

    def __init__(self, inner: Embedder) -> None:
        self.inner = inner
        self.spec = inner.spec
        self._lock = threading.Lock()

    def encode_queries(self, texts: list[str]) -> np.ndarray:
        with self._lock:
            return self.inner.encode_queries(texts)

    def encode_docs(self, texts: list[str]) -> np.ndarray:
        with self._lock:
            return self.inner.encode_docs(texts)

    def num_params(self) -> int:
        return self.inner.num_params()


@dataclass
class Candidate:
    tag: str
    tier: int
    ja: str
    kind: str
    category: str
    score: float

    def to_json(self) -> dict:
        return {
            "tag": self.tag,
            "tier": self.tier,
            "ja": self.ja,
            "kind": self.kind,
            "category": self.category,
            "score": round(self.score, 5),
        }


@dataclass
class ClauseResult:
    text: str
    candidates: list[Candidate]


@dataclass
class SuggestResult:
    engine: str
    clauses: list[ClauseResult]
    combined: list[Candidate]


EmbedderFactory = Callable[[ModelSpec, Path], Embedder]


def _default_embedder(spec: ModelSpec, cache_dir: Path) -> Embedder:
    from .embedding import SentenceTransformerEmbedder

    return SentenceTransformerEmbedder(spec, cache_dir=cache_dir)


class SuggestService:
    def __init__(
        self,
        settings: Settings,
        pack: str,
        *,
        index_root: Path | None = None,
        embedder_factory: EmbedderFactory | None = None,
        entries: list[Entry] | None = None,
    ) -> None:
        self.settings = settings.suggest
        self.cache_dir = settings.models.resolve_cache_dir()
        self.missing_dictionary: str = ""
        if entries is None:
            try:
                entries = load_entries(dictionary_path(pack))
            except MissingDictionaryError as e:
                entries, self.missing_dictionary = [], str(e)
        self.entries: list[Entry] = entries
        self.by_tag: dict[str, Entry] = {e.tag.lower(): e for e in self.entries}
        self.index_root = index_root or REPO_ROOT / "specs" / pack / "index"
        self._factory = embedder_factory or _default_embedder
        self._bm25_searcher: Searcher | None = None  # 初回の検索で作る（約 0.5 秒）
        self._bm25_lock = threading.Lock()
        self._hybrid: Searcher | None = None
        self._hybrid_spec: MethodSpec | None = None
        self._bm25_spec = MethodSpec((BM25_NAME,), self.settings.tier_alpha)
        self.state = "loading" if self.settings.enabled else "unavailable"
        self.message = "" if self.settings.enabled else "設定 [suggest] enabled が false です（BM25 だけで答えます）"
        if self.missing_dictionary:
            self.state, self.message = "unavailable", self.missing_dictionary
        self._thread: threading.Thread | None = None

    def _bm25(self) -> Searcher:
        if self._bm25_searcher is None:
            with self._bm25_lock:
                if self._bm25_searcher is None:
                    self._bm25_searcher = Searcher(self.entries, bm25=Searcher.build_bm25(self.entries))
        return self._bm25_searcher

    # ---- 状態 ----
    @property
    def engine(self) -> str:
        return "hybrid" if self._hybrid is not None else "bm25"

    def status(self) -> dict:
        return {"engine": self.engine, "state": self.state, "message": self.message}

    # ---- 裏での読み込み ----
    def start(self) -> None:
        if not self.settings.enabled or self.missing_dictionary or self._thread is not None:
            return
        self._thread = threading.Thread(target=self._load, name="suggest-loader", daemon=True)
        self._thread.start()

    def wait_ready(self, timeout: float | None = None) -> bool:
        if self._thread is not None:
            self._thread.join(timeout)
        return self.state == "ready"

    def _load(self) -> None:
        try:
            spec = next((m for m in MODELS.values() if m.hf_name == self.settings.model), None)
            if spec is None or not spec.ja_only:
                self._fail(f"埋め込みモデル {self.settings.model} は日本語訳索引用に登録されていません")
                return
            if self._factory is _default_embedder:
                try:
                    import sentence_transformers  # noqa: F401
                except ImportError:
                    self._fail("埋め込みを使うには `uv sync --extra retrieval` が必要です（BM25 だけで答えます）")
                    return
            self.state, self.message = "loading", "埋め込みモデルを読み込み中です"
            embedder = _LockedEmbedder(self._factory(spec, self.cache_dir))
            if not index_is_current(self.entries, spec, self.index_root):
                self.state, self.message = "building_index", "索引を作っています（CPU で 2 分ほど）"
            index = build_or_load(self.entries, embedder, self.index_root, say=lambda _m: None)
            searcher = Searcher(
                self.entries,
                embedders={spec.key: embedder},
                indices={spec.key: index},
                bm25=self._bm25().bm25,
            )
            self._hybrid_spec = MethodSpec((BM25_NAME, ranker_name("ja", spec.key)), self.settings.tier_alpha)
            self._hybrid = searcher
            self.state, self.message = "ready", ""
        except Exception as e:  # noqa: BLE001 - 読み込みの失敗は BM25 に落として知らせる
            self._fail(f"埋め込みを用意できませんでした（BM25 だけで答えます）：{type(e).__name__}: {e}")

    def _fail(self, message: str) -> None:
        self.state, self.message = "unavailable", message

    # ---- 検索 ----
    def _candidates(self, pairs: list[tuple[int, float]]) -> list[Candidate]:
        out = []
        for i, score in pairs:
            e = self.entries[i]
            out.append(Candidate(e.tag, e.tier, e.ja if e.status == "ok" else "", e.kind, e.category, score))
        return out

    def suggest(self, query: str, k: int = 8, split: bool = True) -> SuggestResult:
        if not self.entries:  # 辞書がない
            clauses = split_clauses(query.strip()) if split else [query.strip()]
            return SuggestResult("bm25", [ClauseResult(c, []) for c in clauses], [])
        searcher, spec = (
            (self._hybrid, self._hybrid_spec) if self._hybrid is not None else (self._bm25(), self._bm25_spec)
        )
        assert searcher is not None and spec is not None
        engine = "hybrid" if searcher is self._hybrid else "bm25"
        query = query.strip()
        clauses = split_clauses(query) if split else [query]
        if len(clauses) == 1:
            pairs = searcher.search_scored(clauses[0], spec, k)
            cands = self._candidates(pairs)
            return SuggestResult(engine, [ClauseResult(clauses[0], cands)], list(cands))
        results = [
            ClauseResult(c, self._candidates(searcher.search_scored(c, spec, k))) for c in clauses
        ]
        combined = self._candidates(searcher.search_scored(query, spec, k, compound=True))
        return SuggestResult(engine, results, combined)

    def lookup(self, description: str) -> Entry | None:
        return self.by_tag.get(description.strip().lower())


def now_ms() -> float:
    return time.perf_counter() * 1000
