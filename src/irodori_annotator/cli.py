from __future__ import annotations

import argparse
import asyncio
import sys

import httpx

from . import __version__
from .config import HOST, load_env, load_settings, setup_model_cache
from .llm import LLMClient


def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="irodori-annotator", description="Irodori-TTS Annotator")
    p.add_argument("--version", action="version", version=__version__)
    sub = p.add_subparsers(dest="command", required=True)

    sp = sub.add_parser("spec", help="仕様パックの操作").add_subparsers(dest="spec_command", required=True)
    sf = sp.add_parser("fetch", help="本家 Irodori-TTS から tags.csv と tag_examples.md を取得する")
    sf.add_argument("--pack", default=None)
    sf.add_argument("--force", action="store_true", help="あっても取得し直す")

    d = sub.add_parser("dict", help="タグ辞書の操作").add_subparsers(dest="dict_command", required=True)
    b = d.add_parser("build", help="tags.csv の全記述を LLM で訳して dictionary.jsonl を作る")
    b.add_argument("--pack", default=None, help="仕様パック ID（既定は設定の spec.pack）")
    b.add_argument("--profile", default=None, help="LLM プロファイル名")
    b.add_argument("--batch-size", type=int, default=100)
    b.add_argument("--limit", type=int, default=None, help="最初の N 記述だけを対象にする（試し打ち）")
    b.add_argument("--dry-run", action="store_true", help="送らずに件数と費用を見積もる")
    b.add_argument("--concurrency", type=int, default=None)

    e = sub.add_parser("eval", help="検索の評価").add_subparsers(dest="eval_command", required=True)
    bs = e.add_parser("build-set", help="評価セットの下書きを LLM で作る（tests/eval/retrieval_set.jsonl）")
    bs.add_argument("--pack", default=None)
    bs.add_argument("--profile", default=None)
    bs.add_argument("--out", default=None, help="出力先（既定 tests/eval/retrieval_set.jsonl）")
    bs.add_argument("--seed", type=int, default=None)
    bs.add_argument("--max-requests", type=int, default=30)
    bs.add_argument("--dry-run", action="store_true", help="送らずに計画（リクエスト数と束）だけ見る")
    er = e.add_parser("run", help="検索方式を評価して docs/eval/retrieval.md を作る")
    er.add_argument("--pack", default=None)
    er.add_argument("--evalset", default=None)
    er.add_argument("--models", nargs="*", default=None, help="評価するモデルの短縮名（既定は全部）")
    er.add_argument("--skip-latency", action="store_true")
    er.add_argument("--latency-queries", type=int, default=50)
    er.add_argument("--rebuild-index", action="store_true")
    er.add_argument("--qrels", default=None)
    er.add_argument("--out-md", default=None)
    er.add_argument("--out-json", default=None)
    jg = e.add_parser("judge", help="プールの未判定の組を LLM で判定して qrels に追記する")
    jg.add_argument("--pack", default=None)
    jg.add_argument("--profile", default=None)
    jg.add_argument("--evalset", default=None)
    jg.add_argument("--qrels", default=None)
    jg.add_argument("--results", default=None, help="eval run の結果 JSON")
    jg.add_argument("--max-requests", type=int, default=250)
    jg.add_argument("--chunk", type=int, default=200, help="1 リクエストの候補の上限")
    jg.add_argument("--concurrency", type=int, default=8)
    jg.add_argument("--dry-run", action="store_true")
    rp = e.add_parser("report", help="保存済みの順位と判定から指標と docs/eval/retrieval.md を作り直す")
    rp.add_argument("--pack", default=None)
    rp.add_argument("--evalset", default=None)
    rp.add_argument("--qrels", default=None)
    rp.add_argument("--out-md", default=None)
    rp.add_argument("--out-json", default=None)

    ix = sub.add_parser("index", help="検索の索引の操作").add_subparsers(dest="index_command", required=True)
    ib = ix.add_parser("build", help="埋め込み索引を前もって作る（specs/<pack>/index/）")
    ib.add_argument("--pack", default=None)
    ib.add_argument("--rebuild", action="store_true", help="あっても作り直す")

    at = sub.add_parser("autotag", help="自動タグ付け").add_subparsers(dest="autotag_command", required=True)
    ae = at.add_parser("eval", help="tag_examples.md の用例で自動タグ付けを評価する（実 API）")
    ae.add_argument("--pack", default=None)
    ae.add_argument("--profile", default=None)
    ae.add_argument("--max-requests", type=int, default=200)
    ae.add_argument("--limit", type=int, default=None, help="行を間引いて N 行だけ評価する（試し打ち）")
    ae.add_argument("--dry-run", action="store_true", help="送らずに行数とプロンプトの大きさを見る")

    s = sub.add_parser("serve", help="API サーバーを起動する")
    s.add_argument("--port", type=int, default=None)
    s.add_argument("--with-tts", action="store_true", help="TTS サーバーも起動する（設定 [tts.launch] が必要。autostart = true と同じ）")
    return p


def _dict_build(args: argparse.Namespace) -> int:
    from .dictionary.build import build_dictionary, estimate, make_batches
    from .specs import load_spec

    settings = load_settings()
    profile = settings.llm.get_profile(args.profile)
    if args.concurrency:
        profile = profile.model_copy(update={"concurrency": args.concurrency})
    spec = load_spec(args.pack or settings.spec.pack)

    if args.dry_run:
        entries = spec.tags[: args.limit] if args.limit else spec.tags
        batches = make_batches([e.tag for e in entries], args.batch_size)
        est = estimate(spec, batches, profile.pricing)
        print(f"記述数: {len(entries):,}")
        print(f"リクエスト数: {est['requests']:,}")
        print(f"推定入力トークン: {est['input_tokens']:,}")
        print(f"推定出力トークン: {est['output_tokens']:,}")
        print(f"推定費用: ${est['cost']:.4f}")
        return 0

    try:
        client = LLMClient(profile)
    except RuntimeError as e:
        print(f"エラー: {e}", file=sys.stderr)
        return 1
    result = asyncio.run(
        build_dictionary(
            spec,
            client,
            profile.pricing,
            batch_size=args.batch_size,
            limit=args.limit,
            concurrency=profile.concurrency,
        )
    )
    return 0 if result.complete else 2


def _eval_build_set(args: argparse.Namespace) -> int:
    import json
    from pathlib import Path

    from .retrieval import evalset as ev
    from .retrieval.corpus import dictionary_path, load_entries

    settings = load_settings()
    profile = settings.llm.get_profile(args.profile)
    entries = load_entries(dictionary_path(args.pack or settings.spec.pack))
    seed = args.seed if args.seed is not None else ev.SEED
    out = Path(args.out) if args.out else ev.default_evalset_path()

    if args.dry_run:
        reqs = ev.plan_requests(entries, seed)
        print(f"リクエスト数: {len(reqs)}（上限 {args.max_requests}）")
        for r in reqs:
            print(f"  {r.kind:8s} {r.category:13s} n={r.n} 束 {', '.join(f'{k}:{len(v)}' for k, v in r.bundles.items())}")
        return 0

    try:
        client = LLMClient(profile)
    except RuntimeError as e:
        print(f"エラー: {e}", file=sys.stderr)
        return 1
    log: list[dict] = []
    rows, stats = asyncio.run(
        ev.build_evalset(entries, client, seed=seed, max_requests=args.max_requests, log=log)
    )
    raw = ev.raw_log_path()
    raw.parent.mkdir(parents=True, exist_ok=True)
    raw.write_text(json.dumps(log, ensure_ascii=False, indent=1), encoding="utf-8")
    ev.write_evalset(rows, out)
    print(ev.summarize(rows, stats, profile.pricing))
    print(f"書き出しました：{out}（生の応答：{raw}）")
    return 0


def _eval_dispatch(args: argparse.Namespace) -> int:
    if args.eval_command == "build-set":
        return _eval_build_set(args)
    from .retrieval import evaluate as evl

    return {"run": evl.run_cli, "judge": evl.judge_cli, "report": evl.report_cli}[args.eval_command](args)


def _index_build(args: argparse.Namespace) -> int:
    from .config import REPO_ROOT
    from .retrieval.corpus import dictionary_path, load_entries
    from .retrieval.embedding import MODELS, SentenceTransformerEmbedder
    from .retrieval.index import build_or_load

    settings = load_settings()
    pack = args.pack or settings.spec.pack
    spec = next((m for m in MODELS.values() if m.hf_name == settings.suggest.model), None)
    if spec is None:
        print(f"エラー: 埋め込みモデル {settings.suggest.model} は登録されていません", file=sys.stderr)
        return 1
    entries = load_entries(dictionary_path(pack))
    embedder = SentenceTransformerEmbedder(spec, cache_dir=settings.models.resolve_cache_dir())
    build_or_load(entries, embedder, REPO_ROOT / "specs" / pack / "index", rebuild=args.rebuild)
    return 0


def _serve(args: argparse.Namespace) -> int:
    import uvicorn

    from .api.app import create_app

    settings = load_settings()
    if args.port:
        settings.server.port = args.port
    if args.with_tts:
        if settings.tts.launch is None:
            print("エラー: --with-tts には設定の [tts.launch] が必要です", file=sys.stderr)
            return 1
        settings.tts.launch.autostart = True
    app = create_app(settings)
    print(f"http://{HOST}:{settings.server.port}/ を開いてください（この PC からだけ使えます）。", flush=True)
    app.state.suggest.start()  # 埋め込みモデルと索引は裏で用意する（その間は BM25 で答える）
    app.state.token_counter.warm()  # トークナイザーも裏で読み込み、最初のトークン数の表示を待たせない
    uvicorn.run(
        app,
        host=HOST,
        port=settings.server.port,
    )
    return 0


def main(argv: list[str] | None = None) -> None:
    # Windows のコンソール（cp932）でも日本語と記号が化けないようにする。
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    load_env()
    setup_model_cache()
    args = _build_parser().parse_args(argv)
    from .retrieval.corpus import MissingDictionaryError
    from .specs.fetch import MissingSourceError, SourceMismatchError, ensure_sources, fetch_sources

    try:
        pack = getattr(args, "pack", None) or load_settings().spec.pack
        if args.command == "spec":
            fetched = fetch_sources(pack, force=args.force)
            print(f"取得しました：{len(fetched)} ファイル" if fetched else "取得済みです（取得し直すには --force）")
            sys.exit(0)
        ensure_sources(pack)  # 本家のファイルがなければ取得する（初回だけ）
        if args.command == "dict":
            code = _dict_build(args)
        elif args.command == "index":
            code = _index_build(args)
        elif args.command == "eval":
            code = _eval_dispatch(args)
        elif args.command == "autotag":
            from .autotag.evaluate import run_cli

            code = run_cli(args)
        else:
            code = _serve(args)
    except (MissingDictionaryError, MissingSourceError, SourceMismatchError) as e:
        print(f"エラー: {e}", file=sys.stderr)
        code = 1
    except httpx.HTTPError as e:
        print(f"エラー: 本家 Irodori-TTS のファイルを取得できませんでした（{type(e).__name__}: {e}）", file=sys.stderr)
        code = 1
    sys.exit(code)
