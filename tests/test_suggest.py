from __future__ import annotations

import hashlib
from typing import ClassVar

import numpy as np
import pytest
from fastapi.testclient import TestClient

from irodori_annotator.api.app import create_app
from irodori_annotator.config import Settings
from irodori_annotator.retrieval.bm25 import char_ngrams
from irodori_annotator.retrieval.corpus import Entry
from irodori_annotator.retrieval.embedding import MODELS
from irodori_annotator.retrieval.search import BM25_NAME, MethodSpec, Searcher, ranker_name
from irodori_annotator.retrieval.service import SuggestService

DIM = 64
SPEC = MODELS["ruri-130m"]


class FakeEmbedder:
    """文字 2-gram のハッシュによる決まったベクトル（モデルを読まない）。"""

    spec = SPEC

    def __init__(self, on_docs=None):
        self.on_docs = on_docs

    def _enc(self, texts):
        out = np.zeros((len(texts), DIM), dtype=np.float32)
        for r, t in enumerate(texts):
            for g in char_ngrams(t):
                out[r, int(hashlib.md5(g.encode()).hexdigest(), 16) % DIM] += 1
        n = np.linalg.norm(out, axis=1, keepdims=True)
        return out / np.maximum(n, 1e-9)

    def encode_docs(self, texts):
        if self.on_docs:
            self.on_docs()
        return self._enc(texts)

    def encode_queries(self, texts):
        return self._enc(texts)

    def num_params(self):
        return 0


def E(tag, tier, ja, alt=(), kind="delivery", cat="emotion"):
    return Entry(tag=tag, tier=tier, ja=ja, ja_alt=tuple(alt), kind=kind, category=cat)


ENTRIES = [
    E("shy", 1, "恥ずかしそうに", ["照れて", "はにかみながら"]),
    E("bashful", 2, "照れくさそうに", ["はにかんで"]),
    E("trembling", 1, "震えながら", ["声を震わせて"], cat="voice"),
    E("trembling voice", 2, "震える声で", cat="voice"),
    E("soft sigh", 1, "小さなため息", ["そっとため息"], kind="event", cat="breath"),
    E("giggle", 1, "くすくす笑う", ["ふふっと笑う"], kind="event", cat="laugh"),
    E("calm", 1, "落ち着いて", ["穏やかに"]),
    E("angry", 1, "怒って", ["怒りを込めて"]),
    E("long pause", 2, "長い間", kind="pause", cat="pause"),
]


def make_service(tmp_path, *, enabled=True, factory=None):
    s = Settings.model_validate({"suggest": {"enabled": enabled}})
    return SuggestService(
        s,
        "irodori-v5",
        index_root=tmp_path / "index",
        embedder_factory=factory or (lambda spec, cache: FakeEmbedder()),
        entries=ENTRIES,
    )


def test_bm25_until_ready_then_hybrid(tmp_path):
    svc = make_service(tmp_path)
    assert svc.status() == {"engine": "bm25", "state": "loading", "message": ""}
    assert svc.suggest("恥ずかしそうに").engine == "bm25"
    svc.start()
    assert svc.wait_ready(30)
    assert svc.status()["state"] == "ready" and svc.suggest("恥ずかしそうに").engine == "hybrid"


def test_state_building_index_then_load_existing(tmp_path):
    seen = []
    holder = {}
    svc = make_service(tmp_path, factory=lambda spec, cache: FakeEmbedder(lambda: seen.append(holder["s"].state)))
    holder["s"] = svc
    svc.start()
    assert svc.wait_ready(30)
    assert seen == ["building_index"]  # 索引がないので作る
    svc2 = make_service(tmp_path, factory=lambda spec, cache: FakeEmbedder(lambda: seen.append("rebuilt")))
    svc2.start()
    assert svc2.wait_ready(30) and seen == ["building_index"]  # 2 回目は読み込むだけ


def test_failure_falls_back_to_bm25(tmp_path):
    def boom(spec, cache):
        raise OSError("モデルがない")

    svc = make_service(tmp_path, factory=boom)
    svc.start()
    assert not svc.wait_ready(30)
    st = svc.status()
    assert st["state"] == "unavailable" and st["engine"] == "bm25" and "モデルがない" in st["message"]
    assert svc.suggest("照れて").combined  # 答え続ける


def test_disabled_is_bm25_only(tmp_path):
    svc = make_service(tmp_path, enabled=False)
    svc.start()
    assert svc.status()["state"] == "unavailable" and svc.suggest("照れて").engine == "bm25"


def test_ranking_matches_evaluated_method(tmp_path):
    """採用構成（BM25 + ruri の日本語索引を RRF、tier×0.5、複合は節＋全文）と同じ順位になる。"""
    svc = make_service(tmp_path)
    svc.start()
    assert svc.wait_ready(30)
    ref = Searcher(
        ENTRIES,
        embedders={"ruri-130m": FakeEmbedder()},
        indices={"ruri-130m": svc._hybrid.indices["ruri-130m"]},
        bm25=Searcher.build_bm25(ENTRIES),
    )
    spec = MethodSpec((BM25_NAME, ranker_name("ja", "ruri-130m")), 0.5)
    for q in ["恥ずかしそうに", "くすくす笑う", "小さくため息"]:
        got = [c.tag for c in svc.suggest(q, k=5, split=False).combined]
        assert got == [ENTRIES[i].tag for i in ref.search(q, spec, k=5)]
    q = "少し震えながら照れくさそうに"
    res = svc.suggest(q, k=5, split=True)
    assert [c.tag for c in res.combined] == [ENTRIES[i].tag for i in ref.search(q, spec, k=5, compound=True)]
    assert [c.text for c in res.clauses] == ["少し震えながら", "照れくさそうに"]
    assert [c.tag for c in res.clauses[1].candidates] == [ENTRIES[i].tag for i in ref.search("照れくさそうに", spec, k=5)]


@pytest.fixture
def api(tmp_path, web_dist):
    svc = make_service(tmp_path)
    svc.start()
    svc.wait_ready(30)
    return TestClient(create_app(Settings(), web_dist=web_dist, suggest_service=svc))


def test_api_suggest(api):
    r = api.post("/api/v1/suggest", json={"query": "照れくさそうに、小さくため息", "k": 3})
    assert r.status_code == 200
    j = r.json()
    assert j["engine"] == "hybrid" and len(j["clauses"]) == 2
    assert j["clauses"][0]["text"] == "照れくさそうに" and len(j["clauses"][0]["candidates"]) <= 3
    c = j["clauses"][0]["candidates"][0]
    assert set(c) == {"tag", "tier", "ja", "kind", "category", "score"}
    assert len(j["combined"]) <= 3 and isinstance(j["elapsed_ms"], int)
    assert j["clauses"][1]["candidates"][0]["tag"] == "soft sigh"


def test_api_suggest_no_split_and_validation(api):
    j = api.post("/api/v1/suggest", json={"query": "震えながら照れて", "split": False}).json()
    assert len(j["clauses"]) == 1 and j["clauses"][0]["candidates"] == j["combined"]
    for body in ({"query": ""}, {"query": "   "}, {"query": "あ" * 201}, {"query": "a", "k": 0}, {"query": "a", "k": 31}):
        r = api.post("/api/v1/suggest", json=body)
        assert r.status_code == 400 and r.json()["error"]["code"] == "invalid_request"


def test_api_status(api):
    assert api.get("/api/v1/suggest/status").json() == {"engine": "hybrid", "state": "ready", "message": ""}


# ---- compose ----
class FakeResult:
    def __init__(self, parsed=None, error=None, detail=""):
        self.parsed, self.error, self.error_detail = parsed, error, detail


class FakeLLM:
    result = FakeResult()
    calls: ClassVar[list] = []

    def __init__(self, profile):
        self._client = self

    async def close(self):
        pass

    async def complete_json(self, system, user, name, schema):
        FakeLLM.calls.append((system, user, name, schema))
        return FakeLLM.result


@pytest.fixture
def fake_llm(monkeypatch):
    FakeLLM.calls = []
    monkeypatch.setattr("irodori_annotator.api.suggest.LLMClient", FakeLLM)
    return FakeLLM


def test_compose_success(api, fake_llm):
    fake_llm.result = FakeResult(
        {
            "proposals": [
                {"descriptions": ["Shy", "trembling"], "note": "照れと震え"},
                {"descriptions": ["shy", "quivering with nerves"], "note": "別案"},
                {"descriptions": ["恥ずかしい"], "note": "日本語なので捨てる"},
                {"descriptions": [], "note": "空なので捨てる"},
            ]
        }
    )
    r = api.post("/api/v1/suggest/compose", json={"query": "少し震えながら照れくさそうに", "kind": "delivery"})
    assert r.status_code == 200
    p = r.json()["proposals"]
    assert [x["tag"] for x in p] == ["[shy, trembling]", "[shy, quivering with nerves]"]
    assert p[0]["descriptions"] == [
        {"text": "shy", "known": True, "ja": "恥ずかしそうに"},
        {"text": "trembling", "known": True, "ja": "震えながら"},
    ]
    assert p[1]["descriptions"][1] == {"text": "quivering with nerves", "known": False, "ja": ""}
    system, user, _name, schema = fake_llm.calls[0]
    assert "小文字" in system and "指示：少し震えながら照れくさそうに" in user and "種類：delivery" in user
    assert "- shy（tier 1）：恥ずかしそうに" in user and "soft sigh" not in user  # kind で絞る
    assert schema["properties"]["proposals"]["type"] == "array"


@pytest.mark.parametrize(
    ("result", "status", "code"),
    [
        (FakeResult(error="refusal", detail="no"), 502, "llm_refusal"),
        (FakeResult(error="length", detail=""), 503, "llm_length"),
        (FakeResult(error="http", detail="timeout"), 502, "llm_error"),
        (FakeResult(error="invalid_json", detail="x"), 502, "llm_error"),
        (FakeResult({"proposals": [{"descriptions": ["日本語"], "note": ""}]}), 502, "llm_error"),
    ],
)
def test_compose_errors(api, fake_llm, result, status, code):
    fake_llm.result = result
    r = api.post("/api/v1/suggest/compose", json={"query": "照れて"})
    assert r.status_code == status and r.json()["error"]["code"] == code


def test_compose_unconfigured(api, monkeypatch):
    monkeypatch.delenv("META_API_KEY", raising=False)
    r = api.post("/api/v1/suggest/compose", json={"query": "照れて"})
    assert r.status_code == 503 and r.json()["error"]["code"] == "llm_unconfigured"


def test_compose_validation(api, fake_llm):
    assert api.post("/api/v1/suggest/compose", json={"query": "a", "kind": "pause"}).status_code == 400
    assert api.post("/api/v1/suggest/compose", json={"query": " "}).status_code == 400


@pytest.mark.network
def test_real_model_top_candidates():
    """実モデルで上位を表示する確認（-s で見る）。索引は specs/irodori-v5/index/ を使う。"""
    from irodori_annotator.config import load_settings, setup_model_cache

    settings = load_settings()
    setup_model_cache(settings)
    svc = SuggestService(settings, "irodori-v5")
    svc.start()
    assert svc.wait_ready(600), svc.status()
    for q in ["恥ずかしそうに", "くすくす笑う", "少し震えながら照れくさそうに"]:
        res = svc.suggest(q, k=5)
        print(q, "->", [c.tag for c in res.combined])
    assert "shy" in [c.tag for c in svc.suggest("恥ずかしそうに", k=5).combined]
