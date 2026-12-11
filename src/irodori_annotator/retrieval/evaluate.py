"""検索方式の評価（`irodori-annotator eval run`）。結果を docs/eval/retrieval.md と data/eval/retrieval_results.json に書く。"""

from __future__ import annotations

import json
import math
import os
import sys
import time
from collections import defaultdict
from pathlib import Path
from typing import Any

from ..config import REPO_ROOT
from .corpus import Entry, dictionary_path, file_sha256, load_entries
from .embedding import MODELS, Embedder, SentenceTransformerEmbedder
from .evalset import default_evalset_path, load_evalset
from .index import EmbeddingIndex, build_or_load
from .metrics import first_hit_rank, latency_summary, mrr_at, recall_at
from .qrels import Qrels, default_qrels_path, load_qrels
from .search import BM25_NAME, MethodSpec, Searcher, ranker_name

TIER_ALPHAS = (0.1, 0.25, 0.5)
LATENCY_WARMUP = 5


def default_methods(models: list[str]) -> list[MethodSpec]:
    """評価する方式の一覧。単独 → 融合の順。融合には tier 補正を付けた版も加える。"""
    en_models = [m for m in models if not MODELS[m].ja_only]
    ruri = [m for m in models if MODELS[m].ja_only]
    singles: list[tuple[str, ...]] = [(BM25_NAME,)]
    singles += [(ranker_name("en", m),) for m in en_models]
    singles += [(ranker_name("ja", m),) for m in models]
    fusions: list[tuple[str, ...]] = []
    for m in en_models:
        fusions.append((ranker_name("en", m), ranker_name("ja", m)))
        fusions.append((ranker_name("en", m), ranker_name("ja", m), BM25_NAME))
    for r in ruri:
        fusions.append((ranker_name("ja", r), BM25_NAME))
        for m in en_models:
            fusions.append((ranker_name("en", m), ranker_name("ja", r)))
            fusions.append((ranker_name("en", m), ranker_name("ja", r), BM25_NAME))
    if len(en_models) >= 2:
        fusions.append(tuple(ranker_name(s, m) for m in en_models for s in ("en", "ja")))
    methods = [MethodSpec(r) for r in singles + fusions]
    methods += [MethodSpec(r, a) for r in fusions for a in TIER_ALPHAS]
    return methods


def compute_rankings(searcher: Searcher, spec: MethodSpec, rows: list[dict]) -> dict[str, dict]:
    """問い合わせごとの順位（記述の文字列、上位 10 件）。
    final：最終順位（複合は節ごとの結果と全文の結果を融合したもの）、clauses：節の本文だけで検索した結果、
    plain：複合を節に分けずに全文だけで検索した結果。"""
    entries = searcher.entries

    def tags(text: str, compound: bool) -> list[str]:
        return [entries[i].tag for i in searcher.search(text, spec, k=10, compound=compound)]

    out: dict[str, dict] = {}
    for row in rows:
        if row["type"] == "short":
            out[row["id"]] = {"final": tags(row["query"], False)}
        else:
            out[row["id"]] = {
                "final": tags(row["query"], True),
                "plain": tags(row["query"], False),
                "clauses": [tags(c["text"], False) for c in row["clauses"]],
            }
    return out


def _dcg(gains: list[int]) -> float:
    return sum(g / math.log2(i + 2) for i, g in enumerate(gains))


def ndcg_at(ranked: list[str], grades: dict[str, int], k: int = 10) -> float:
    ideal = _dcg(sorted(grades.values(), reverse=True)[:k])
    if ideal == 0:
        return 0.0
    return _dcg([grades.get(t, 0) for t in ranked[:k]]) / ideal


def _covered(row: dict, top: list[str], grade) -> float:
    """grade 2 が top（上位 10 件）に入っている節の割合。"""
    hits = [any(grade(row["id"], j, t) == 2 for t in top[:10]) for j in range(len(row["clauses"]))]
    return sum(hits) / len(hits)


def compute_metrics(rankings: dict[str, dict], rows: list[dict], qrels: Qrels) -> dict[str, Any]:
    """判定済みの組だけで計算する（判定のない組は grade 0）。Recall / MRR は元の束の正解で計算する参考値。"""
    by_clause: dict[tuple[str, int], dict[str, int]] = defaultdict(dict)
    for (qid, j, tag), g in qrels.items():
        by_clause[(qid, j)][tag] = g

    def g(qid: str, j: int, tag: str) -> int:
        return qrels.get((qid, j, tag), 0)

    p5, hit5, ndcg = [], [], []
    ranks: list[int | None] = []
    by_cat: dict[str, dict[str, list[float]]] = defaultdict(lambda: defaultdict(list))
    cov, cov_all, cov_plain = [], [], []
    for row in rows:
        rk = rankings[row["id"]]
        if row["type"] == "short":
            top = rk["final"]
            gs = [g(row["id"], 0, t) for t in top]
            p5v = sum(1 for x in gs[:5] if x >= 1) / 5
            hitv = 1.0 if any(x == 2 for x in gs[:5]) else 0.0
            ndv = ndcg_at(top, by_clause[(row["id"], 0)], 10)
            p5.append(p5v)
            hit5.append(hitv)
            ndcg.append(ndv)
            ranks.append(first_hit_rank(top, row["clauses"][0]["gold"]))
            cat = by_cat[row.get("category", "")]
            cat["hit@5"].append(hitv)
            cat["ndcg@10"].append(ndv)
        else:
            cov.append(_covered(row, rk["final"], g))
            cov_all.append(1.0 if cov[-1] == 1.0 else 0.0)
            cov_plain.append(_covered(row, rk["plain"], g))
    mean = lambda xs: sum(xs) / len(xs) if xs else 0.0
    return {
        "short": {
            "n": len(p5),
            "p@5": mean(p5),
            "hit@5": mean(hit5),
            "ndcg@10": mean(ndcg),
            "recall@5_bundle": recall_at(ranks, 5),
            "recall@10_bundle": recall_at(ranks, 10),
            "mrr@10_bundle": mrr_at(ranks, 10),
            "by_category": {c: {k: mean(v) for k, v in d.items()} for c, d in by_cat.items()},
        },
        "compound": {
            "n": len(cov),
            "coverage@10": mean(cov),
            "all_clauses_covered@10": mean(cov_all),
            "coverage@10_full_text_only": mean(cov_plain),
        },
    }


def measure_latency(
    searcher_factory, spec: MethodSpec, short_q: list[str], compound_q: list[str], warmup: int = LATENCY_WARMUP
) -> dict[str, Any]:
    """メモ化しない検索器で、問い合わせ 1 件あたりの時間（埋め込みの計算と検索）を測る。"""
    s: Searcher = searcher_factory()
    for q in (short_q + compound_q)[:warmup]:
        s.search(q, spec, 10)

    def run(queries: list[str], compound: bool) -> dict[str, float]:
        times = []
        for q in queries:
            t0 = time.perf_counter()
            s.search(q, spec, 10, compound=compound)
            times.append((time.perf_counter() - t0) * 1000)
        return latency_summary(times)

    return {"short": run(short_q, False), "compound": run(compound_q, True)}


def fmt_pct(x: float) -> str:
    return f"{x * 100:.1f}"


def judge_stats_path() -> Path:
    return REPO_ROOT / "data" / "eval" / "judge_stats.json"


def apply_metrics(results: dict[str, Any], rows: list[dict], qrels: Qrels) -> None:
    for m in results["methods"]:
        m["metrics"] = compute_metrics(m["rankings"], rows, qrels)


def qrels_summary(qrels: Qrels, sources: dict) -> dict[str, Any]:
    grades = {0: 0, 1: 0, 2: 0}
    for g in qrels.values():
        grades[g] += 1
    src: dict[str, int] = defaultdict(int)
    for s in sources.values():
        src[s] += 1
    return {"pairs": len(qrels), "grades": grades, "sources": dict(src)}


def render_markdown(results: dict[str, Any], qsum: dict[str, Any] | None = None, judge_stats: dict | None = None) -> str:
    m = results["meta"]
    out = ["# 検索の評価結果（design.md §5.3）", ""]
    out.append(
        f"- 実行日: {m['date']}／辞書: {m['entries']:,} 記述（`dictionary.jsonl` sha256 `{m['dictionary_sha256'][:12]}`）"
    )
    out.append(
        f"- 評価セット: 短い語句 {m['short_n']} 件・複合 {m['compound_n']} 件（`tests/eval/retrieval_set.jsonl`）"
    )
    out.append(
        "- 判定：全方式の上位 10 件の和集合（プール）を Muse Spark が 3 段階で判定した（2＝そのまま使える、1＝部分的に合う、0＝合わない）。"
        "束から選んだ元の正解は grade 2。判定のない組は 0 とみなす。"
    )
    if qsum:
        g = qsum["grades"]
        out.append(
            f"  - 判定済みの組 {qsum['pairs']:,} 件（grade 2: {g[2]:,}／1: {g[1]:,}／0: {g[0]:,}）、"
            f"出所：{', '.join(f'{k} {v:,}' for k, v in sorted(qsum['sources'].items()))}"
        )
    if judge_stats:
        out.append(
            f"  - 判定の費用：リクエスト {judge_stats['requests']:,} 回、入力 {judge_stats['prompt_tokens']:,} / "
            f"出力 {judge_stats['completion_tokens']:,} トークン、${judge_stats['cost']:.4f}"
        )
    out.append("- 指標（短い語句）：P@5＝上位 5 件のうち grade≥1 の割合、Hit@5＝上位 5 件に grade 2 が 1 つ以上ある割合、nDCG@10＝grade をそのまま利得にした nDCG。")
    out.append("- 指標（複合）：節の被覆率@10＝各節の grade 2 が最終の上位 10 件に入った節の割合（問い合わせごとの平均）。全節被覆＝全ての節が被覆された問い合わせの割合。")
    out.append("- 参考：R@5 / R@10 は、元の束の正解（判定前の正解）だけで数えた値。")
    out.append("- 遅延：CPU、読み込み済みのモデル、ウォームアップ後の中央値 / p95（ミリ秒）。埋め込みの計算と検索を含む。")
    out.append("")
    out.append("## モデルと索引の大きさ")
    out.append("")
    out.append("| モデル | 用途 | パラメーター | 次元 | 索引（MB） | 索引の構築（秒） |")
    out.append("| --- | --- | ---: | ---: | ---: | ---: |")
    for k, v in results["models"].items():
        use = "日本語のみ" if v["ja_only"] else "英語・日本語"
        out.append(
            f"| {k}（`{v['hf_name']}`） | {use} | {v['params'] / 1e6:.0f}M | {v['dim']} | {v['index_mb']:.1f} | {v.get('build_seconds', '-')} |"
        )
    out.append("")
    lat = results.get("latency", {})
    header = (
        "| 方式 | P@5 | Hit@5 | nDCG@10 | 複合 節被覆@10 | 全節被覆 | 被覆（節分けなし） | R@5 | R@10 | 遅延 短 | 遅延 複合 |\n"
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"
    )

    def line(r: dict) -> str:
        s, c = r["metrics"]["short"], r["metrics"]["compound"]
        la = lat.get(MethodSpec(tuple(r["rankers"])).name)
        ls = f"{la['short']['median_ms']:.0f} / {la['short']['p95_ms']:.0f}" if la else "-"
        lc = f"{la['compound']['median_ms']:.0f} / {la['compound']['p95_ms']:.0f}" if la else "-"
        return (
            f"| {r['method']} | {fmt_pct(s['p@5'])} | {fmt_pct(s['hit@5'])} | {s['ndcg@10']:.3f} | "
            f"{fmt_pct(c['coverage@10'])} | {fmt_pct(c['all_clauses_covered@10'])} | {fmt_pct(c['coverage@10_full_text_only'])} | "
            f"{fmt_pct(s['recall@5_bundle'])} | {fmt_pct(s['recall@10_bundle'])} | {ls} | {lc} |"
        )

    ms = results["methods"]
    best = sorted(ms, key=lambda r: -(r["metrics"]["short"]["ndcg@10"] + r["metrics"]["compound"]["coverage@10"]))[:5]
    out.append("## 上位 5 方式（短い語句の nDCG@10 と複合の節被覆@10 の和）")
    out.append("")
    out.append(header)
    out += [line(r) for r in best]
    out.append("")
    out.append("## 方式ごとの結果")
    out.append("")
    out.append(header)
    out += [line(r) for r in ms]
    out.append("")
    out.append("tier 補正の加点は `alpha × (1/61) × 重み`（重みは tier 1 が 1、tier 2 が 0.5、tier 3 が 0）。遅延は tier 補正の有無で変わらないので、補正なしの行にだけ書く。")
    out.append("")
    cats = sorted({c for r in ms for c in r["metrics"]["short"]["by_category"]})
    out.append("## 分類別 nDCG@10（短い語句、補正なしの方式）")
    out.append("")
    out.append("| 方式 | " + " | ".join(cats) + " |")
    out.append("| --- | " + " | ".join("---:" for _ in cats) + " |")
    for r in ms:
        if r["tier_alpha"] > 0:
            continue
        v = r["metrics"]["short"]["by_category"]
        out.append(f"| {r['method']} | " + " | ".join(f"{v.get(c, {}).get('ndcg@10', 0.0):.3f}" for c in cats) + " |")
    out.append("")
    return "\n".join(out)


def load_embedder(key: str) -> Embedder:
    return SentenceTransformerEmbedder(MODELS[key])


def run_evaluation(
    entries: list[Entry],
    rows: list[dict],
    *,
    models: list[str],
    index_root: Path,
    embedder_factory=load_embedder,
    rebuild_index: bool = False,
    skip_latency: bool = False,
    latency_queries: int = 50,
    say=None,
    dictionary_sha: str = "",
) -> dict[str, Any]:
    say = say or (lambda m: print(m, file=sys.stderr))
    embedders: dict[str, Embedder] = {}
    indices: dict[str, EmbeddingIndex] = {}
    model_info: dict[str, Any] = {}
    for key in models:
        t0 = time.perf_counter()
        emb = embedder_factory(key)
        embedders[key] = emb
        before = time.perf_counter()
        idx = build_or_load(entries, emb, index_root, rebuild=rebuild_index, say=say)
        indices[key] = idx
        built = time.perf_counter() - before
        spec = MODELS[key]
        model_info[key] = {
            "hf_name": spec.hf_name,
            "ja_only": spec.ja_only,
            "params": emb.num_params(),
            "dim": int(idx.ja.shape[1]),
            "index_mb": idx.size_bytes() / 1e6,
            "build_seconds": round(built, 1),
            "load_seconds": round(before - t0, 1),
        }
        say(f"{key}: 読み込み {before - t0:.1f}s、索引 {built:.1f}s")
    bm25 = Searcher.build_bm25(entries)
    searcher = Searcher(entries, embedders, indices, bm25, memo=True)
    methods = default_methods(models)
    results = []
    for i, spec in enumerate(methods, 1):
        results.append(
            {
                "method": spec.name,
                "rankers": list(spec.rankers),
                "tier_alpha": spec.tier_alpha,
                "rankings": compute_rankings(searcher, spec, rows),
            }
        )
        say(f"[{i}/{len(methods)}] {spec.name}")
    latency: dict[str, Any] = {}
    if not skip_latency:
        short_q = [r["query"] for r in rows if r["type"] == "short"][:latency_queries]
        compound_q = [r["query"] for r in rows if r["type"] == "compound"][:latency_queries]
        for spec in methods:
            if spec.tier_alpha > 0:
                continue
            latency[spec.name] = measure_latency(
                lambda: Searcher(entries, embedders, indices, bm25, memo=False), spec, short_q, compound_q
            )
            say(f"遅延 {spec.name}: 短 {latency[spec.name]['short']['median_ms']:.0f}ms")
    return {
        "meta": {
            "date": time.strftime("%Y-%m-%d"),
            "entries": len(entries),
            "dictionary_sha256": dictionary_sha,
            "short_n": sum(1 for r in rows if r["type"] == "short"),
            "compound_n": sum(1 for r in rows if r["type"] == "compound"),
            "models": models,
        },
        "models": model_info,
        "methods": results,
        "latency": latency,
    }


def results_path(arg: str | None = None) -> Path:
    return Path(arg) if arg else REPO_ROOT / "data" / "eval" / "retrieval_results.json"


def write_report(results: dict, rows: list[dict], qrels_path: Path, out_json: Path, out_md: Path) -> dict:
    """qrels から指標を計算し直して、JSON と Markdown を書く。"""
    qrels, sources = load_qrels(qrels_path)
    apply_metrics(results, rows, qrels)
    qsum = qrels_summary(qrels, sources)
    jp = judge_stats_path()
    jstats = json.loads(jp.read_text(encoding="utf-8")) if jp.is_file() else None
    results["qrels"] = qsum
    out_json.parent.mkdir(parents=True, exist_ok=True)
    out_md.parent.mkdir(parents=True, exist_ok=True)
    out_json.write_text(json.dumps(results, ensure_ascii=False), encoding="utf-8")
    out_md.write_text(render_markdown(results, qsum, jstats), encoding="utf-8", newline="\n")
    return qsum


def _common(args):
    from ..config import load_settings

    settings = load_settings()
    pack = args.pack or settings.spec.pack
    evalset = Path(args.evalset) if getattr(args, "evalset", None) else default_evalset_path()
    qrels = Path(args.qrels) if getattr(args, "qrels", None) else default_qrels_path()
    return settings, pack, load_evalset(evalset), qrels


def run_cli(args) -> int:
    settings, pack, rows, qrels_path = _common(args)
    dpath = dictionary_path(pack)
    entries = load_entries(dpath)
    models = args.models if args.models is not None else list(MODELS)
    unknown = [m for m in models if m not in MODELS]
    if unknown:
        print(f"未知のモデル: {', '.join(unknown)}（使えるもの: {', '.join(MODELS)}）", file=sys.stderr)
        return 1
    index_root = REPO_ROOT / "specs" / pack / "index"
    print(f"モデルの保存先: {settings.models.resolve_cache_dir()}（HF_HOME={os.environ.get('HF_HOME')}）", file=sys.stderr)
    results = run_evaluation(
        entries,
        rows,
        models=models,
        index_root=index_root,
        rebuild_index=args.rebuild_index,
        skip_latency=args.skip_latency,
        latency_queries=args.latency_queries,
        dictionary_sha=file_sha256(dpath),
    )
    out_json = results_path(args.out_json)
    out_md = Path(args.out_md) if args.out_md else REPO_ROOT / "docs" / "eval" / "retrieval.md"
    write_report(results, rows, qrels_path, out_json, out_md)
    print(f"書き出しました：{out_md}、{out_json}")
    return 0


def report_cli(args) -> int:
    """保存済みの順位と判定から、指標と Markdown だけを作り直す。"""
    _settings, _pack, rows, qrels_path = _common(args)
    out_json = results_path(args.out_json)
    results = json.loads(out_json.read_text(encoding="utf-8"))
    out_md = Path(args.out_md) if args.out_md else REPO_ROOT / "docs" / "eval" / "retrieval.md"
    qsum = write_report(results, rows, qrels_path, out_json, out_md)
    print(f"書き出しました：{out_md}（判定 {qsum['pairs']:,} 組）")
    return 0


def judge_cli(args) -> int:
    import asyncio

    from ..llm import LLMClient
    from . import judge as jd

    settings, _pack, rows, qrels_path = _common(args)
    profile = settings.llm.get_profile(args.profile)
    results = json.loads(results_path(args.results).read_text(encoding="utf-8"))
    known, _ = load_qrels(qrels_path)
    added = jd.ensure_bundle_records(rows, known, qrels_path)
    pool = jd.build_pool(results, rows)
    tasks = jd.pending_tasks(pool, rows, known, args.chunk)
    est = jd.estimate(tasks, profile.pricing)
    print(f"束の正解を追記: {added} 組／プール: {sum(len(v) for v in pool.values()):,} 組、未判定: {est['pairs']:,} 組")
    print(f"リクエスト数: {est['requests']}（上限 {args.max_requests}）、推定入力 {est['input_tokens']:,} / 出力 {est['output_tokens']:,} トークン、推定費用 ${est['cost']:.4f}")
    if args.dry_run or not tasks:
        return 0
    if est["requests"] > args.max_requests:
        print("リクエスト数が上限を超えます。--chunk を大きくするか --max-requests を上げてください。", file=sys.stderr)
        return 1
    try:
        client = LLMClient(profile.model_copy(update={"concurrency": args.concurrency}))
    except RuntimeError as e:
        print(f"エラー: {e}", file=sys.stderr)
        return 1
    stats = asyncio.run(jd.judge(client, tasks, qrels_path, max_requests=args.max_requests))
    cost = profile.pricing.cost(stats.prompt_tokens, stats.completion_tokens)
    jp = judge_stats_path()
    prev = json.loads(jp.read_text(encoding="utf-8")) if jp.is_file() else {"requests": 0, "prompt_tokens": 0, "completion_tokens": 0, "cost": 0.0}
    jp.parent.mkdir(parents=True, exist_ok=True)
    jp.write_text(
        json.dumps(
            {
                "requests": prev["requests"] + stats.requests,
                "prompt_tokens": prev["prompt_tokens"] + stats.prompt_tokens,
                "completion_tokens": prev["completion_tokens"] + stats.completion_tokens,
                "cost": prev["cost"] + cost,
            }
        ),
        encoding="utf-8",
    )
    print(f"判定 {stats.judged:,} 組、未判定 {stats.unjudged}、リクエスト {stats.requests} 回、入力 {stats.prompt_tokens:,} / 出力 {stats.completion_tokens:,} トークン、${cost:.4f}")
    if stats.errors:
        print(f"エラー {len(stats.errors)} 件: " + "; ".join(stats.errors[:5]))
    return 0 if stats.unjudged == 0 else 2
