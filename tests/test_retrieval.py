import asyncio
import json
import zlib

import numpy as np
import pytest

from irodori_annotator.config import Pricing
from irodori_annotator.retrieval import evalset as ev
from irodori_annotator.retrieval import judge as jd
from irodori_annotator.retrieval.bm25 import BM25, char_ngrams
from irodori_annotator.retrieval.clauses import split_clauses
from irodori_annotator.retrieval.corpus import Entry
from irodori_annotator.retrieval.embedding import MODELS, ModelSpec
from irodori_annotator.retrieval.evaluate import (
    compute_metrics,
    default_methods,
    ndcg_at,
    run_evaluation,
    write_report,
)
from irodori_annotator.retrieval.fusion import rrf, tier_boost, top_indices
from irodori_annotator.retrieval.index import build_or_load
from irodori_annotator.retrieval.metrics import (
    clause_coverage,
    first_hit_rank,
    latency_summary,
    mrr_at,
    percentile,
    recall_at,
)
from irodori_annotator.retrieval.qrels import append_qrels, bundle_records, load_qrels
from irodori_annotator.retrieval.search import BM25_NAME, MethodSpec, Searcher


def E(tag, tier, ja="", alt=(), cat="emotion", status="ok"):
    return Entry(tag=tag, tier=tier, ja=ja, ja_alt=tuple(alt), kind="delivery", category=cat, status=status)


ENTRIES = [
    E("shy", 1, "恥ずかしそうに", ["照れて", "はにかみながら"]),
    E("trembling voice", 2, "震える声", ["震えながら"]),
    E("soft sigh", 1, "小さなため息", ["ふぅっと息をつく"], cat="breath"),
    E("tired", 2, "だるそうに", ["疲れた様子で"]),
    E("giggle", 3, "くすくす笑い", ["くすっと笑う"], cat="laugh"),
    E("refused one", 3, "", [], status="refused"),
]


class FakeEmbedder:
    """文字 2-gram のハッシュ埋め込み。モデルを読み込まずに索引と検索の流れを試す。"""

    def __init__(self, key="fake", dim=64, ja_only=False):
        self.spec = ModelSpec(key, f"fake/{key}", "q: ", "d: ", ja_only=ja_only)
        self.dim = dim

    def _enc(self, texts):
        out = np.zeros((len(texts), self.dim), dtype=np.float32)
        for i, t in enumerate(texts):
            for g in char_ngrams(t) or [t]:
                out[i, zlib.crc32(g.encode()) % self.dim] += 1
            n = np.linalg.norm(out[i])
            if n:
                out[i] /= n
        return out

    def encode_docs(self, texts):
        return self._enc(texts)

    def encode_queries(self, texts):
        return self._enc(texts)

    def num_params(self):
        return 1


# --- BM25 ---


def test_char_ngrams():
    assert char_ngrams("ため息") == ["ため", "め息"]
    assert char_ngrams("恥ずかしそうに／照れて") == ["恥ず", "ずか", "かし", "しそ", "そう", "うに", "照れ", "れて"]
    assert char_ngrams("ふ") == ["ふ"]
    assert char_ngrams("ＡＢＣ") == ["ab", "bc"]  # NFKC と小文字化


def test_bm25_ranks_matching_doc_first():
    docs = ["恥ずかしそうに／照れて", "小さなため息", "くすくす笑い", ""]
    bm = BM25(docs)
    s = bm.scores("ため息")
    assert int(np.argmax(s)) == 1
    assert s[0] == 0 and s[3] == 0
    assert bm.scores("まったく無関係な語").max() >= 0


def test_bm25_idf_prefers_rarer_term():
    bm = BM25(["ああ いい", "ああ うう", "ああ ええ"])
    s = bm.scores("いい")
    assert int(np.argmax(s)) == 0


# --- 融合 ---


def test_rrf_basic():
    fused = rrf([[1, 2, 3], [2, 1, 4]], k=60)
    d = dict(fused)
    assert d[1] == pytest.approx(1 / 61 + 1 / 62)
    assert d[2] == pytest.approx(1 / 62 + 1 / 61)
    assert [i for i, _ in fused][2:] == [3, 4]  # 同点は先に現れた順、3 位(1/63) > 4 位
    assert d[3] == pytest.approx(1 / 63) and d[4] == pytest.approx(1 / 63)


def test_rrf_item_in_both_lists_beats_single():
    fused = rrf([[10, 20], [30, 20]])
    assert fused[0][0] == 20


def test_top_indices_mask_and_positive():
    s = np.array([0.1, 0.9, 0.5, 0.0], dtype=np.float32)
    assert top_indices(s, 2) == [1, 2]
    assert top_indices(s, 10, valid=np.array([True, False, True, True])) == [2, 0, 3]
    assert top_indices(s, 10, positive_only=True) == [1, 2, 0]


def test_tier_boost_prefers_lower_tier():
    fused = [(0, 1 / 61), (1, 1 / 61 - 1e-5)]
    boosted = tier_boost(fused, [3, 1], alpha=0.25)
    assert [i for i, _ in boosted] == [1, 0]
    assert [i for i, _ in tier_boost(fused, [3, 1], alpha=0)] == [0, 1]
    # tier 1 > 2 > 3
    same = [(0, 0.01), (1, 0.01), (2, 0.01)]
    assert [i for i, _ in tier_boost(same, [3, 2, 1], alpha=0.5)] == [2, 1, 0]


# --- 節の分割 ---


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("少し震えながら照れくさそうに", ["少し震えながら", "照れくさそうに"]),
        ("ため息をついてから、だるそうに", ["ため息をついてから", "だるそうに"]),
        ("恥ずかしそうに", ["恥ずかしそうに"]),
        ("息をのんで、そっと笑いながら、小声で", ["息をのんで", "そっと笑いながら", "小声で"]),
        ("囁くように、、笑う", ["囁くように", "笑う"]),
        ("", [""]),
    ],
)
def test_split_clauses(text, expected):
    assert split_clauses(text) == expected


def test_split_clauses_merges_tiny_fragment():
    assert split_clauses("笑いながら、ね") == ["笑いながらね"]


# --- 指標 ---


def test_metrics():
    assert first_hit_rank(["a", "b", "c"], ["c", "b"]) == 2
    assert first_hit_rank(["a"], ["z"]) is None
    ranks = [1, 3, None, 11, 6]
    assert recall_at(ranks, 5) == pytest.approx(2 / 5)
    assert recall_at(ranks, 10) == pytest.approx(3 / 5)
    assert mrr_at(ranks, 10) == pytest.approx((1 + 1 / 3 + 1 / 6) / 5)
    assert recall_at([], 5) == 0.0
    assert clause_coverage(["a", "b", "c"], [["a"], ["x", "c"], ["z"]], 10) == pytest.approx(2 / 3)
    assert clause_coverage(["a", "b", "c"], [["c"]], 2) == 0.0
    assert percentile([1, 2, 3, 4], 50) == pytest.approx(2.5)
    assert percentile([1, 2, 3, 4], 95) == pytest.approx(3.85)
    assert latency_summary([10, 20, 30])["median_ms"] == 20


# --- 索引・検索（モック埋め込み） ---


def test_index_build_and_reload(tmp_path):
    emb = FakeEmbedder()
    idx = build_or_load(ENTRIES, emb, tmp_path, say=lambda m: None)
    assert idx.en.shape == (6, 64) and idx.ja.shape == (6, 64)
    assert list(idx.ja_valid) == [True] * 5 + [False]
    assert not idx.ja[5].any()
    assert (tmp_path / "fake__fake" / "en.npy").is_file()

    class Boom(FakeEmbedder):
        def encode_docs(self, texts):
            raise AssertionError("再計算してはいけない")

    idx2 = build_or_load(ENTRIES, Boom(), tmp_path, say=lambda m: None)
    assert np.allclose(idx.ja, idx2.ja)
    # 辞書が変わったら作り直す
    changed = [*ENTRIES[:-1], E("new", 1, "新しい")]
    with pytest.raises(AssertionError):
        build_or_load(changed, Boom(), tmp_path, say=lambda m: None)


def test_index_ja_only_has_no_en(tmp_path):
    emb = FakeEmbedder("ruri", ja_only=True)
    idx = build_or_load(ENTRIES, emb, tmp_path, say=lambda m: None)
    assert idx.en is None
    assert not (tmp_path / "fake__ruri" / "en.npy").exists()


@pytest.fixture
def searcher(tmp_path):
    emb = FakeEmbedder()
    idx = build_or_load(ENTRIES, emb, tmp_path, say=lambda m: None)
    return Searcher(ENTRIES, {"fake": emb}, {"fake": idx}, Searcher.build_bm25(ENTRIES))


def test_search_single_rankers(searcher):
    top = searcher.search("ため息", MethodSpec((BM25_NAME,)), k=3)
    assert top[0] == 2
    top = searcher.search("ため息", MethodSpec(("emb_ja:fake",)), k=3)
    assert top[0] == 2
    assert 5 not in searcher.search("ため息", MethodSpec(("emb_ja:fake",)), k=10)  # 拒否された記述は日本語索引に出ない


def test_search_fusion_and_compound(searcher):
    spec = MethodSpec(("emb_en:fake", "emb_ja:fake", BM25_NAME))
    top = searcher.search("少し震えながら照れくさそうに", spec, k=3, compound=True)
    assert set(top[:2]) >= {0, 1}  # 節ごとの検索で両方の記述が上位に来る
    assert len(top) == 3


def test_search_tier_boost_changes_order(tmp_path):
    ents = [E("a", 3, "あいう"), E("b", 1, "あいう")]
    emb = FakeEmbedder()
    idx = build_or_load(ents, emb, tmp_path, say=lambda m: None)
    s = Searcher(ents, {"fake": emb}, {"fake": idx}, Searcher.build_bm25(ents))
    assert s.search("あいう", MethodSpec((BM25_NAME,)), k=2) == [0, 1]
    assert s.search("あいう", MethodSpec((BM25_NAME, "emb_ja:fake"), 0.5), k=2) == [1, 0]


def test_memo_avoids_second_encoding(tmp_path):
    emb = FakeEmbedder()
    idx = build_or_load(ENTRIES, emb, tmp_path, say=lambda m: None)
    calls = []
    orig = emb.encode_queries
    emb.encode_queries = lambda t: (calls.append(t), orig(t))[1]
    s = Searcher(ENTRIES, {"fake": emb}, {"fake": idx}, Searcher.build_bm25(ENTRIES), memo=True)
    s.search("ため息", MethodSpec(("emb_en:fake", "emb_ja:fake")))
    s.search("ため息", MethodSpec(("emb_ja:fake",)))
    assert len(calls) == 1


def test_default_methods():
    ms = default_methods(["e5-small", "ruri-130m"])
    names = [m.name for m in ms]
    assert "bm25_ja" in names and "emb_en:e5-small" in names and "emb_ja:ruri-130m" in names
    assert not any(n.startswith("emb_en:ruri") for n in names)
    assert any("tier×" in n for n in names)
    assert len(set(names)) == len(names)


ROWS = [
    {"id": "s001", "type": "short", "query": "ため息", "category": "breath",
     "clauses": [{"text": "ため息", "gold": ["soft sigh"]}]},
    {"id": "s002", "type": "short", "query": "照れて", "category": "emotion",
     "clauses": [{"text": "照れて", "gold": ["shy"]}]},
    {"id": "s003", "type": "compound", "query": "震えながらため息をついて", "category": "speech+sound",
     "clauses": [{"text": "震えながら", "gold": ["trembling voice"]}, {"text": "ため息をついて", "gold": ["soft sigh"]}]},
]


def _run(tmp_path):
    return run_evaluation(
        ENTRIES,
        ROWS,
        models=["e5-small"],
        index_root=tmp_path / "index",
        embedder_factory=lambda key: FakeEmbedder(key),
        latency_queries=2,
        say=lambda m: None,
    )


def test_run_evaluation_rankings_and_metrics(tmp_path):
    res = _run(tmp_path)
    assert "bm25_ja" in res["latency"]
    by = {r["method"]: r for r in res["methods"]}
    rk = by["bm25_ja"]["rankings"]
    assert rk["s001"]["final"][0] == "soft sigh"
    assert set(rk["s003"]) == {"final", "plain", "clauses"} and len(rk["s003"]["clauses"]) == 2
    qrels = {(r["id"], r["clause"], r["tag"]): r["grade"] for r in bundle_records(ROWS)}
    m = compute_metrics(rk, ROWS, qrels)
    assert m["short"]["hit@5"] == 1.0 and m["short"]["ndcg@10"] == 1.0 and m["short"]["mrr@10_bundle"] == 1.0
    assert m["short"]["p@5"] == pytest.approx(0.2)
    assert m["compound"]["coverage@10"] == 1.0
    # 判定のない組は 0。grade 1 は P@5 に数えるが Hit@5 には数えない。
    q2 = {("s001", 0, "soft sigh"): 1, ("s001", 0, "tired"): 1}
    m2 = compute_metrics({"s001": rk["s001"], "s002": rk["s002"], "s003": rk["s003"]}, ROWS[:1], q2)
    assert m2["short"]["hit@5"] == 0.0 and m2["short"]["p@5"] > 0


def test_ndcg_at():
    assert ndcg_at(["a", "b"], {"a": 2, "b": 1}) == pytest.approx(1.0)
    assert ndcg_at(["b", "a"], {"a": 2, "b": 1}) < 1.0
    assert ndcg_at(["x"], {"a": 2}) == 0.0


def test_write_report_end_to_end(tmp_path):
    res = _run(tmp_path)
    qp = tmp_path / "qrels.jsonl"
    append_qrels(qp, bundle_records(ROWS))
    qsum = write_report(res, ROWS, qp, tmp_path / "r.json", tmp_path / "r.md")
    assert qsum["pairs"] == 4 and qsum["grades"][2] == 4
    md = (tmp_path / "r.md").read_text(encoding="utf-8")
    assert "| bm25_ja |" in md and "nDCG@10" in md and "上位 5 方式" in md
    assert json.loads((tmp_path / "r.json").read_text(encoding="utf-8"))["methods"][0]["metrics"]


class JudgeLLM:
    def __init__(self, omit_first=False):
        self.calls = []
        self.omit_first = omit_first

    async def complete_json(self, system, user, schema_name, schema):
        from irodori_annotator.llm.client import LLMResult

        cands = json.loads(user.split("候補（英語の記述）：\n")[1].split("\n")[0])
        self.calls.append((user, cands))
        if self.omit_first and len(self.calls) == 1:
            cands = cands[1:]
        js = [{"tag": c, "grade": 1} for c in cands] + [{"tag": "ghost", "grade": 2}]
        return LLMResult(content="{}", parsed={"judgments": js}, usage={"prompt_tokens": 7, "completion_tokens": 3})


def test_pool_and_judge_incremental(tmp_path):
    res = _run(tmp_path)
    pool = jd.build_pool(res, ROWS)
    assert set(pool) == {("s001", 0), ("s002", 0), ("s003", 0), ("s003", 1)}
    assert "soft sigh" in pool[("s001", 0)]
    qp = tmp_path / "q.jsonl"
    known, _ = load_qrels(qp)
    assert jd.ensure_bundle_records(ROWS, known, qp) == 4
    tasks = jd.pending_tasks(pool, ROWS, known)
    assert all("soft sigh" not in t.candidates for t in tasks if t.id == "s001")  # 束の正解は送らない
    est = jd.estimate(tasks, Pricing())
    assert est["requests"] == len(tasks) and est["pairs"] > 0
    llm = JudgeLLM(omit_first=True)
    stats = asyncio.run(jd.judge(llm, tasks, qp, progress=lambda m: None))
    assert stats.unjudged == 0 and stats.requests == len(tasks) + 1  # 欠けた 1 件を再送
    assert all("秘密" not in u for u, _ in llm.calls)
    known2, src = load_qrels(qp)
    assert "ghost" not in {k[2] for k in known2}
    assert set(src.values()) == {"bundle", "llm"}
    # 2 回目は送らない
    assert jd.pending_tasks(pool, ROWS, known2) == []


def test_judge_request_cap(tmp_path):
    res = _run(tmp_path)
    tasks = jd.pending_tasks(jd.build_pool(res, ROWS), ROWS, {})
    stats = asyncio.run(jd.judge(JudgeLLM(), tasks, tmp_path / "q.jsonl", max_requests=2, progress=lambda m: None))
    assert stats.requests == 2 and stats.unjudged > 0


def test_pending_tasks_chunking():
    pool = {("s001", 0): [f"t{i}" for i in range(5)]}
    tasks = jd.pending_tasks(pool, ROWS, {}, chunk=2)
    assert [len(t.candidates) for t in tasks] == [2, 2, 1]


def test_model_registry_prefixes():
    assert MODELS["e5-base"].query_prefix == "query: " and MODELS["e5-base"].doc_prefix == "passage: "
    assert MODELS["ruri-310m"].query_prefix == "検索クエリ: " and MODELS["ruri-310m"].doc_prefix == "検索文書: "
    assert MODELS["bge-m3"].query_prefix == "" and MODELS["bge-m3"].doc_prefix == ""
    assert MODELS["ruri-130m"].ja_only and MODELS["ruri-310m"].ja_only and not MODELS["bge-m3"].ja_only


# --- 評価セットの下書き ---


def _dict_entries():
    ents = []
    for cat, n in [("emotion", 120), ("voice", 80), ("narration", 50), ("breath", 60), ("laugh", 50),
                   ("cry", 50), ("vocal", 50), ("pause", 28)]:
        ents += [E(f"{cat} {i}", 1 + i % 2, "訳", cat=cat) for i in range(n)]
    ents += [E("emotion t3", 3, "訳")]
    return ents


def test_plan_requests_counts():
    reqs = ev.plan_requests(_dict_entries(), seed=1)
    short = [r for r in reqs if r.kind == "short"]
    assert len(reqs) == 22
    per_cat: dict[str, int] = {}
    for r in short:
        per_cat[r.category] = per_cat.get(r.category, 0) + r.n
    assert per_cat == ev.SHORT_QUOTA
    assert sum(r.n for r in reqs if r.kind == "compound") == 50
    assert all(len(r.bundles["A"]) <= 40 for r in reqs)
    # tier 3 は束に入らず、同じ分類の束は重ならない
    emo = [t for r in short if r.category == "emotion" for t in r.bundles["A"]]
    assert "emotion t3" not in emo and len(emo) == len(set(emo))
    assert ev.plan_requests(_dict_entries(), seed=1)[0].bundles == reqs[0].bundles  # seed 固定で再現


def test_validate_short_drops_unknown_gold():
    bundle = ["shy", "tired"]
    parsed = {"queries": [
        {"query": "照れて", "gold": ["shy", "ghost", "shy"]},
        {"query": "謎", "gold": ["ghost"]},
        {"query": "", "gold": ["shy"]},
    ]}
    assert ev.validate_short(parsed, bundle) == [{"query": "照れて", "gold": ["shy"]}]


def test_validate_compound():
    b = {"A": ["shy"], "B": ["soft sigh"]}
    parsed = {"queries": [
        {"query": "照れながらため息", "clauses": [{"text": "照れながら", "gold": ["shy", "x"]}, {"text": "ため息", "gold": ["soft sigh"]}]},
        {"query": "片方だけ", "clauses": [{"text": "片方", "gold": ["shy"]}, {"text": "だけ", "gold": ["x"]}]},
    ]}
    out = ev.validate_compound(parsed, b)
    assert len(out) == 1 and out[0]["clauses"][0]["gold"] == ["shy"]


class FakeLLM:
    def __init__(self):
        self.calls = 0
        self.seen: list[str] = []

    async def complete_json(self, system, user, schema_name, schema):
        from irodori_annotator.llm.client import LLMResult

        self.calls += 1
        self.seen.append(user)
        bundle_tags = [t for t in _tags_in(user)]
        if schema_name == ev.SHORT_SCHEMA_NAME:
            n = int(user.rsplit("を ", 1)[1].split(" ")[0].split("件")[0])
            items = [{"query": f"問い合わせ{self.calls}-{i}", "gold": [bundle_tags[i], "存在しない"]} for i in range(n)]
        else:
            n = int(user.rsplit("を ", 1)[1].split("件")[0].strip())
            items = [{"query": f"複合{self.calls}-{i}、あれ", "clauses": [
                {"text": "前", "gold": [bundle_tags[0]]}, {"text": "後", "gold": [bundle_tags[-1]]}]} for i in range(n)]
        return LLMResult(content="{}", parsed={"queries": items}, usage={"prompt_tokens": 10, "completion_tokens": 5})


def _tags_in(user: str) -> list[str]:
    import re

    return [t for m in re.finditer(r"\[[^\]]*\]", user) for t in json.loads(m.group(0))]


def test_build_evalset_with_fake_llm_hides_ja():
    entries = [Entry(e.tag, e.tier, "秘密の訳語", ("秘密の別訳",), e.kind, e.category, e.status) for e in _dict_entries()]
    llm = FakeLLM()
    rows, stats = __import__("asyncio").run(ev.build_evalset(entries, llm, seed=3, progress=lambda m: None))
    assert len(rows) == 150
    assert sum(r["type"] == "short" for r in rows) == 100
    assert stats.requests == 22
    assert not any("秘密の" in u for u in llm.seen)  # ja / ja_alt は渡さない
    assert [r["id"] for r in rows][:2] == ["s001", "s002"]
    assert all(len(r["clauses"]) == 1 for r in rows if r["type"] == "short")
    assert all("存在しない" not in c["gold"] for r in rows for c in r["clauses"])


def test_build_evalset_respects_request_cap():
    llm = FakeLLM()
    _rows, stats = __import__("asyncio").run(ev.build_evalset(_dict_entries(), llm, seed=3, max_requests=5, progress=lambda m: None))
    assert stats.requests == 5 and llm.calls == 5


def test_model_cache_dir(monkeypatch, tmp_path):
    from irodori_annotator.config import REPO_ROOT, ModelSettings, Settings, setup_model_cache

    assert ModelSettings().resolve_cache_dir() == REPO_ROOT / "data" / "models"
    assert ModelSettings(cache_dir=str(tmp_path)).resolve_cache_dir() == tmp_path
    monkeypatch.delenv("HF_HOME", raising=False)
    import os

    setup_model_cache(Settings(models=ModelSettings(cache_dir=str(tmp_path))))
    assert os.environ["HF_HOME"] == str(tmp_path / "hf")
    monkeypatch.setenv("HF_HOME", "X")
    setup_model_cache(Settings())
    assert os.environ["HF_HOME"] == "X"
