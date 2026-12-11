"""自動タグ付けの評価（`irodori-annotator autotag eval`、実 API）。
tag_examples.md の各行からタグを外した本文に自動でタグを付け、元の用例（人が書いた正解）と同じ指標で比べる。
結果を docs/eval/autotag.md（集計だけ）と data/eval/ に書く。本家の用例の文そのもの（例と失敗した行）は
公開する docs には載せず、Git 管理外の data/eval/autotag_examples.md にだけ書く。"""

from __future__ import annotations

import asyncio
import json
import re
import sys
import time
from collections import Counter
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Any

from ..config import REPO_ROOT, AutotagSettings, LLMProfile, Settings
from ..llm.client import LLMClient, LLMResult
from ..markup import lint, parse_descriptions, plain_text, tag_kind, tokenize
from ..markup.parse import ascii_lower, js_strip
from ..retrieval.corpus import Entry
from ..specs import SpecPack
from .prompt import USES, Example, PromptBuilder
from .run import AutotagParams, ChunkTrace, run_autotag

SECTION_USE = {
    "Narration and reading": "narration",
    "Conversation and talk": "conversation",
    "Character acting and emotions": "acting",
    "Changing the delivery within a line": "acting",
    "Non-verbal sounds": "acting",
    "Close-mic and whispered speech": "intimate",
    "NSFW": "intimate",
}
LONG_USE = [("Narration", "narration"), ("Talk-show", "conversation"), ("bedtime", "intimate"), ("emotion keeps", "acting")]
LONG_SECTION = "Long texts"
JOIN = "\n"


def default_paths() -> tuple[Path, Path, Path]:
    return (
        REPO_ROOT / "docs" / "eval" / "autotag.md",
        REPO_ROOT / "data" / "eval" / "autotag_results.jsonl",
        REPO_ROOT / "data" / "eval" / "autotag_requests.log",
    )


def examples_path() -> Path:
    return REPO_ROOT / "data" / "eval" / "autotag_examples.md"


def guess_use(text: str) -> str:
    """Basic shapes / Scoped tags の行の用途を、元のタグの内容から決める。"""
    if text.startswith("<soft>") or "<whisper>" in text:
        return "intimate"
    if re.search(r"narrat|measured|newsreading|composed", text):
        return "narration"
    if re.search(r"conversational|casual|chuckle|smiling", text):
        return "conversation"
    return "acting"


def use_of(e: Example) -> str:
    if e.section in SECTION_USE:
        return SECTION_USE[e.section]
    if e.section == LONG_SECTION:
        return next((u for k, u in LONG_USE if k in e.what), "narration")
    return guess_use(e.text)


@dataclass
class EvalRow:
    id: str
    section: str
    what: str
    use: str
    original: str
    plain: str


def build_rows(builder: PromptBuilder, spec: SpecPack) -> tuple[list[EvalRow], EvalRow]:
    rows = []
    longs = []
    for section, items in builder.examples.items():
        for i, e in enumerate(items):
            row = EvalRow(f"{section}#{i}", section, e.what, use_of(e), e.text, plain_text(e.text, spec))
            (longs if section == LONG_SECTION else rows).append(row)
    originals = JOIN.join(r.original for r in longs)
    long_row = EvalRow("long", "Long texts (joined)", "Long texts の 5 行をつないだ長文", "narration", originals,
                       plain_text(originals, spec))
    # 全行（Long texts も 1 行ずつ）を評価し、つないだ長文は別に 1 本
    return rows + longs, long_row


# ---------------------------------------------------------------- 指標
class Metrics:
    def __init__(self, spec: SpecPack, entries: list[Entry]):
        self.spec = spec
        self.by_tag = {e.tag: e for e in entries}

    def lookup(self, desc: str):
        e = self.by_tag.get(desc)
        return (e.kind, e.category) if e is not None else None

    def of(self, text: str) -> dict[str, Any]:
        tokens = tokenize(text, self.spec)
        delivery = sound = scoped = 0
        tiers: Counter = Counter()
        for t in tokens:
            if t.type == "open":
                scoped += 1
            elif t.type == "free":
                kind = tag_kind(t, self.spec, self.lookup)
                if kind == "delivery":
                    delivery += 1
                else:
                    sound += 1
                for d in parse_descriptions(t):
                    if not d.text:
                        continue
                    e = self.by_tag.get(ascii_lower(js_strip(d.text)))
                    tiers[f"tier{e.tier}" if e is not None else "unknown"] += 1
        # 行頭：最初の本文の文字より前に話し方タグがあるか
        starts = False
        for t in tokens:
            if t.type == "text":
                if js_strip(t.raw):
                    break
            elif t.type == "free" and tag_kind(t, self.spec, self.lookup) == "delivery":
                starts = True
        diags = lint(text, self.spec)
        return {
            "delivery": delivery,
            "sound": sound,
            "scoped": scoped,
            "tiers": dict(tiers),
            "mid_word": sum(1 for d in diags if d.code == "mid_word"),
            "starts_with_delivery": starts,
        }


def aggregate(ms: list[dict]) -> dict[str, float]:
    n = len(ms) or 1
    tiers: Counter = Counter()
    for m in ms:
        tiers.update(m["tiers"])
    total = sum(tiers.values()) or 1
    known = total - tiers.get("unknown", 0)
    return {
        "lines": len(ms),
        "delivery": sum(m["delivery"] for m in ms) / n,
        "sound": sum(m["sound"] for m in ms) / n,
        "scoped": sum(m["scoped"] for m in ms) / n,
        "total": sum(m["delivery"] + m["sound"] + m["scoped"] for m in ms) / n,
        "known": known / total,
        "tier1": tiers.get("tier1", 0) / total,
        "tier2": tiers.get("tier2", 0) / total,
        "tier3": tiers.get("tier3", 0) / total,
        "unknown": tiers.get("unknown", 0) / total,
        "mid_word": sum(m["mid_word"] for m in ms),
        "starts": sum(1 for m in ms if m["starts_with_delivery"]) / n,
    }


# ---------------------------------------------------------------- 実行
class Budget:
    """送ったリクエスト数を数え、上限を超えたら送らずに失敗で返す。"""

    def __init__(self, client: LLMClient, limit: int):
        self._inner = client
        self._client = client._client
        self.limit = limit
        self.count = 0

    async def complete_json(self, *a, **kw):
        if self.count >= self.limit:
            return LLMResult(error="http", error_detail="評価のリクエスト数の上限に達しました")
        self.count += 1
        return await self._inner.complete_json(*a, **kw)


async def _run_row(row: EvalRow, client: Any, builder: PromptBuilder, spec: SpecPack, settings: AutotagSettings,
                   profile: LLMProfile) -> dict:
    traces: list[ChunkTrace] = []
    chunks: dict[int, dict] = {}
    usage = {"prompt_tokens": 0, "completion_tokens": 0}
    plan = 0
    async for name, data in run_autotag(
        AutotagParams(row.plain, "", "replace", "normal", row.use),
        client=client, builder=builder, spec=spec, settings=settings, profile=profile,
        exclude_examples=frozenset({row.original}), traces=traces,
    ):
        if name == "plan":
            plan = len(data["chunks"])
        elif name == "chunk":
            chunks[data["index"]] = data
        elif name == "done":
            usage = data["usage"]
    ok = len(chunks) == plan and all(c["status"] == "ok" for c in chunks.values())
    tagged = "".join(chunks[i]["tagged"] for i in sorted(chunks)) if ok else None
    return {
        "id": row.id, "section": row.section, "what": row.what, "use": row.use,
        "original": row.original, "plain": row.plain, "tagged": tagged,
        "status": "ok" if ok else "failed",
        "chunks": plan,
        "attempts": [c["attempts"] for _, c in sorted(chunks.items())],
        "attempt_codes": [t.codes for t in traces],
        "final_errors": [c["error"]["code"] for _, c in sorted(chunks.items()) if c["status"] == "failed"],
        "outputs": [t.outputs for t in traces],
        "usage": usage,
    }


async def run_eval(settings: Settings, spec: SpecPack, builder: PromptBuilder, profile: LLMProfile, *,
                   max_requests: int, limit: int | None = None) -> tuple[list[dict], dict, float, int]:
    rows, long_row = build_rows(builder, spec)
    if limit:
        step = max(1, len(rows) // limit)
        rows = rows[::step][:limit]
    client = Budget(LLMClient(profile), max_requests)
    t0 = time.perf_counter()
    try:
        results = await asyncio.gather(
            *[_run_row(r, client, builder, spec, settings.autotag, profile) for r in rows],
            _run_row(long_row, client, builder, spec, settings.autotag, profile),
        )
    finally:
        await client._client.close()
    return list(results[:-1]), results[-1], time.perf_counter() - t0, client.count


# ---------------------------------------------------------------- 報告
def pct(x: float) -> str:
    return f"{x * 100:.1f}%"


def build_report(results: list[dict], long_res: dict, spec: SpecPack, entries: list[Entry], profile: LLMProfile,
                 requests: int, elapsed: float, prompt_chars: dict[str, int], comparison: str = "") -> str:
    """公開する集計（docs/eval/autotag.md）。本家の用例の文は載せない（build_examples）。"""
    M = Metrics(spec, entries)
    okr = [r for r in results if r["status"] == "ok"]
    for r in results:
        r["m_auto"] = M.of(r["tagged"]) if r["tagged"] is not None else None
        r["m_orig"] = M.of(r["original"])
    auto = aggregate([r["m_auto"] for r in okr])
    orig = aggregate([r["m_orig"] for r in okr])
    orig_all = aggregate([r["m_orig"] for r in results])
    n = len(results)
    retried = sum(1 for r in results if any(a > 1 for a in r["attempts"]))
    final_fail = Counter(c for r in results for c in r["final_errors"])
    all_fail = Counter(code for r in results for codes in r["attempt_codes"] for code in codes if code)
    pt = sum(r["usage"]["prompt_tokens"] for r in results) + long_res["usage"]["prompt_tokens"]
    ct = sum(r["usage"]["completion_tokens"] for r in results) + long_res["usage"]["completion_tokens"]
    cost = profile.pricing.cost(pt, ct)
    n_calls = max(1, requests)

    L: list[str] = []
    L.append("# 自動タグ付けの評価\n")
    L.append(f"{date.today().isoformat()}。`irodori-annotator autotag eval` の結果（実 API）。\n")
    L.append(f"- モデル：`{profile.model}`（reasoning_effort = {profile.reasoning_effort}）、リクエスト {requests} 回、{elapsed:.0f} 秒")
    L.append(f"- 入力：tag_examples.md の {n} 行からタグを外した本文（タグのない行は除く）。density = normal、existing = replace。"
             "用途（use）は節ごとに決めた（Basic shapes / Scoped tags は元のタグの内容で判断）")
    L.append("- 各行は、その行自身を例から除いた system プロンプトで処理した（答えが見えない）")
    L.append("- 「元の用例」は人が書いた正解。同じ指標を同じ行（自動が成功した行）で計算して並べる\n")
    L.append("## 成功率と失敗\n")
    L.append("| 項目 | 値 |\n| --- | --- |")
    L.append(f"| 成功率（検証を通った行） | {len(okr)}/{n}（{pct(len(okr) / n)}） |")
    L.append(f"| 再試行した行 | {retried}（{pct(retried / n)}） |")
    L.append(f"| 最初の試行で失敗した行 | {sum(1 for r in results if any(c and c[0] for c in r['attempt_codes']))} |")
    L.append(f"| 失敗の内訳（全試行） | {', '.join(f'{k} {v}' for k, v in all_fail.most_common()) or 'なし'} |")
    L.append(f"| 最終的な失敗の内訳 | {', '.join(f'{k} {v}' for k, v in final_fail.most_common()) or 'なし'} |")
    L.append("")
    L.append("## タグの指標：自動と元の用例\n")
    L.append("| 指標 | 自動 | 元の用例 |\n| --- | --- | --- |")
    rowsdef = [
        ("1 行あたりのタグ数（合計）", "total", "{:.2f}"),
        ("　話し方タグ `[...]`", "delivery", "{:.2f}"),
        ("　音・間のタグ `[...]`", "sound", "{:.2f}"),
        ("　区間タグ `<...>`", "scoped", "{:.2f}"),
    ]
    for label, key, fmt in rowsdef:
        L.append(f"| {label} | {fmt.format(auto[key])} | {fmt.format(orig[key])} |")
    L.append(f"| 辞書にある記述の割合 | {pct(auto['known'])} | {pct(orig['known'])} |")
    L.append(f"| 　tier 1 / 2 / 3 の割合 | {pct(auto['tier1'])} / {pct(auto['tier2'])} / {pct(auto['tier3'])} | "
             f"{pct(orig['tier1'])} / {pct(orig['tier2'])} / {pct(orig['tier3'])} |")
    L.append(f"| 　辞書にない記述 | {pct(auto['unknown'])} | {pct(orig['unknown'])} |")
    L.append(f"| `mid_word`（語の途中）の件数 | {auto['mid_word']} | {orig['mid_word']} |")
    L.append(f"| 行頭が話し方タグで始まる割合 | {pct(auto['starts'])} | {pct(orig['starts'])} |")
    L.append("")
    if len(okr) != n:
        L.append(f"（元の用例の全 {n} 行での値：合計 {orig_all['total']:.2f}、辞書にある割合 {pct(orig_all['known'])}）\n")
    L.append("## 用途ごとのタグ数（1 行あたり）\n")
    L.append("| 用途 | 行数 | 自動：話し方 / 音・間 / 区間 | 元の用例：話し方 / 音・間 / 区間 |\n| --- | --- | --- | --- |")
    for use in USES:
        rs = [r for r in okr if r["use"] == use]
        if not rs:
            continue
        a, o = aggregate([r["m_auto"] for r in rs]), aggregate([r["m_orig"] for r in rs])
        L.append(f"| {use} | {len(rs)} | {a['delivery']:.2f} / {a['sound']:.2f} / {a['scoped']:.2f} | "
                 f"{o['delivery']:.2f} / {o['sound']:.2f} / {o['scoped']:.2f} |")
    L.append("")
    L.append("## 長文（Long texts の 5 行をつないだもの）\n")
    lm = M.of(long_res["tagged"]) if long_res["tagged"] is not None else None
    lo = M.of(long_res["original"])
    L.append(f"- 本文 {len(long_res['plain'])} 字、{long_res['chunks']} チャンク、結果：{long_res['status']}"
             f"（試行 {long_res['attempts']}、失敗 {long_res['final_errors'] or 'なし'}）")
    if lm:
        L.append(f"- タグ数（話し方 / 音・間 / 区間）：自動 {lm['delivery']} / {lm['sound']} / {lm['scoped']}、"
                 f"元 {lo['delivery']} / {lo['sound']} / {lo['scoped']}")
    L.append("")
    L.append("## 費用\n")
    L.append(f"- トークン：入力 {pt:,}、出力 {ct:,}（長文を含む）。リクエスト 1 回あたり入力 {pt // n_calls:,}、出力 {ct // n_calls:,}")
    L.append(f"- 費用：${cost:.4f}（入力 ${profile.pricing.input_per_million}/M、出力 ${profile.pricing.output_per_million}/M で計算）")
    L.append("- system プロンプトの文字数（用途別、例の除外なし）：" + "、".join(f"{k} {v:,}" for k, v in prompt_chars.items()))
    L.append("")
    if comparison:
        L.append(comparison)
    fails = [r for r in results if r["status"] != "ok"]
    if fails:
        L.append("## 失敗した行\n")
        for r in fails:
            L.append(f"- {r['id']}（{r['use']}）：{r['final_errors']}")
        L.append("")
    L.append("## 注記\n")
    L.append("- 用例の文と自動の結果の例は、本家のファイルを再配布しないため載せていない。"
             "評価を実行すると data/eval/autotag_examples.md に書き出される。")
    L.append("- `Basic shapes` と `Scoped tags` の用途は、元のタグの内容から決めた簡易判定（`guess_use`）。用途別の比較は目安。")
    L.append("- 各行は、その行自身を例から除いた system プロンプトで処理している。")
    return "\n".join(L) + "\n"


def build_examples(results: list[dict]) -> str:
    """用例と自動の結果の例、失敗した行の本文（Git 管理外の data/eval/autotag_examples.md 用）。"""
    okr = [r for r in results if r["status"] == "ok"]
    L = ["# 自動タグ付けの評価：例（Git 管理外）\n"]
    for use in USES:
        rs = [r for r in okr if r["use"] == use]
        if not rs:
            continue
        pick = [rs[len(rs) // 4], rs[(3 * len(rs)) // 4]] if len(rs) > 2 else rs
        L.append(f"## {use}\n")
        for r in pick:
            L.append(f"- 節：{r['section']}（{r['what']}）")
            L.append(f"  - 元の用例：`{r['original']}`")
            L.append(f"  - 自動：`{r['tagged']}`")
        L.append("")
    fails = [r for r in results if r["status"] != "ok"]
    if fails:
        L.append("## 失敗した行\n")
        for r in fails:
            L.append(f"- {r['id']}（{r['use']}）：{r['final_errors']}  `{r['plain'][:60]}`")
        L.append("")
    return "\n".join(L) + "\n"


def compare_stats(results: list[dict], spec: SpecPack, entries: list[Entry]) -> dict[str, float]:
    """前回との比較用の集計（成功した行の自動の結果）。"""
    M = Metrics(spec, entries)
    ok = [r for r in results if r["status"] == "ok" and r["tagged"] is not None]
    ms = [M.of(r["tagged"]) for r in ok]
    a = aggregate(ms)
    descs = Counter()
    ends = 0
    for r in ok:
        t = r["tagged"]
        for tok in tokenize(t, spec):
            if tok.type == "open":
                descs[f"<{tok.name}>"] += 1
            elif tok.type == "free":
                for d in parse_descriptions(tok):
                    d = ascii_lower(d.text)
                    if d == "soft inhalation":
                        descs["soft inhalation"] += 1
                    if d.endswith("pause"):
                        descs["pause"] += 1
        toks = tokenize(t, spec)
        last = next((x for x in reversed(toks) if x.type != "text" or js_strip(x.raw)), None)
        if last is not None and last.type == "free" and tag_kind(last, spec, M.lookup) != "delivery":
            ends += 1
    n = len(ok) or 1
    retried = sum(1 for r in results if any(x > 1 for x in r["attempts"]))
    return {
        "retry": retried / max(1, len(results)),
        "delivery": a["delivery"], "sound": a["sound"], "scoped": a["scoped"],
        "soft inhalation": descs["soft inhalation"], "pause": descs["pause"],
        "emphasis": descs["<emphasis>"], "fast": descs["<fast>"],
        "ends": ends / n,
    }


def comparison_table(
    prevs: list[tuple[str, list[dict]]], cur: list[dict], spec: SpecPack, entries: list[Entry], cur_label: str = "今回"
) -> str:
    """過去の版（名前, 結果）と今回、元の用例を並べる。"""
    cols = [(n, compare_stats(r, spec, entries)) for n, r in prevs]
    cols.append((cur_label, compare_stats(cur, spec, entries)))
    orig = [{"status": "ok", "tagged": r["original"], "attempts": [1]} for r in cur]
    cols.append(("元の用例", compare_stats(orig, spec, entries)))
    rows = [
        ("再試行した行の割合", "retry", pct), ("話し方タグ / 行", "delivery", "{:.2f}".format),
        ("音・間タグ / 行", "sound", "{:.2f}".format), ("区間タグ / 行", "scoped", "{:.2f}".format),
        ("`soft inhalation` の件数", "soft inhalation", "{:.0f}".format),
        ("`pause` 系（`...pause`）の件数", "pause", "{:.0f}".format),
        ("`<emphasis>` の件数", "emphasis", "{:.0f}".format), ("`<fast>` の件数", "fast", "{:.0f}".format),
        ("行末が音・間タグで終わる行の割合", "ends", pct),
    ]
    L = ["## 過去の版との比較\n", "| 項目 | " + " | ".join(n for n, _ in cols) + " |",
         "| --- |" + " --- |" * len(cols)]
    for label, k, f in rows:
        v = [("-" if (k == "retry" and n == "元の用例") else f(c[k])) for n, c in cols]
        L.append(f"| {label} | " + " | ".join(v) + " |")
    return "\n".join(L) + "\n\n"


def run_cli(args) -> int:
    from ..config import load_settings
    from ..retrieval.corpus import dictionary_path, load_entries
    from ..specs import load_spec

    settings = load_settings()
    spec = load_spec(args.pack or settings.spec.pack)
    profile = settings.llm.get_profile(args.profile)
    entries = load_entries(dictionary_path(spec.id))
    builder = PromptBuilder(spec, entries)
    md_path, jsonl_path, log_path = default_paths()

    rows, _ = build_rows(builder, spec)
    print(f"評価の行数: {len(rows)}（+ 長文 1 本）、最小リクエスト数は {len(rows) + 3}、上限 {args.max_requests}")
    if args.dry_run:
        for use in USES:
            s = builder.system("replace", "normal", use)
            print(f"  {use}: system {len(s):,} 字、例 {len(builder.select_examples(use))} 行")
        print(Counter(r.use for r in rows))
        return 0

    try:
        results, long_res, elapsed, requests = asyncio.run(
            run_eval(settings, spec, builder, profile, max_requests=args.max_requests, limit=args.limit)
        )
    except RuntimeError as e:
        print(f"エラー: {e}", file=sys.stderr)
        return 1
    prompt_chars = {u: len(builder.system("replace", "normal", u)) for u in USES}
    for p in (md_path, jsonl_path):
        p.parent.mkdir(parents=True, exist_ok=True)
    prevs = []
    for name in ("v1", "v2"):
        pp = jsonl_path.with_name(f"autotag_results_{name}.jsonl")
        if pp.is_file():
            label = name
            md = jsonl_path.with_name(f"autotag_{name}.md")  # その版の報告。モデル名を列見出しに添える
            if md.is_file():
                m = re.search(r"モデル：`([^`]+)`", md.read_text(encoding="utf-8"))
                if m:
                    label = f"{name}（{m.group(1)}）"
            prevs.append((label, [json.loads(x) for x in pp.read_text(encoding="utf-8").splitlines() if x.strip()][:-1]))
    comparison = comparison_table(prevs, results, spec, entries, f"今回（{profile.model}）") if prevs else ""
    report = build_report(results, long_res, spec, entries, profile, requests, elapsed, prompt_chars, comparison)
    md_path.write_text(report, encoding="utf-8")
    examples_path().write_text(build_examples(results), encoding="utf-8")
    with jsonl_path.open("w", encoding="utf-8") as f:
        for r in [*results, long_res]:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    with log_path.open("a", encoding="utf-8") as f:
        f.write(f"{date.today().isoformat()} requests={requests} rows={len(results)}\n")
    print(report)
    print(f"書き出しました：{md_path}、{jsonl_path}、{examples_path()}（リクエスト {requests} 回）")
    return 0
