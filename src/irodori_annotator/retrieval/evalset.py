"""検索の評価セットの下書き作り（design.md §5.3）。

分類ごとに tier 1〜2 の記述から候補の束を作り、LLM に日本語の問い合わせと正解（束の中の記述）を作らせる。
辞書の `ja` / `ja_alt` は LLM に見せない（訳語と同じ言い回しに偏らないようにするため）。
"""

from __future__ import annotations

import asyncio
import json
import random
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ..config import REPO_ROOT, Pricing
from .corpus import Entry

SEED = 20261210
BUNDLE_SIZE = 40
MAX_REQUESTS = 30
SHORT_EXTRA = 2  # 検証で落ちる分の余裕として多めに作らせる
COMPOUND_EXTRA = 1
SHORT_PER_REQUEST = 10
COMPOUND_PER_REQUEST = 5
COMPOUND_TOTAL = 50
SHORT_QUOTA = {
    "emotion": 30,
    "voice": 15,
    "narration": 8,
    "breath": 15,
    "laugh": 10,
    "cry": 8,
    "vocal": 8,
    "pause": 6,
}
SPEECH_CATEGORIES = {"emotion": 20, "voice": 20}
SOUND_CATEGORIES = {"breath": 10, "laugh": 10, "cry": 10, "pause": 10}
CATEGORY_LABEL = {
    "emotion": "感情・態度（話し方の調子）",
    "voice": "声質・話し方",
    "narration": "ナレーション調",
    "breath": "息・ため息・息をのむ音",
    "laugh": "笑い",
    "cry": "泣き・すすり泣き",
    "vocal": "息以外の発声音（うめき・ハミング・咳・あくびなど）",
    "pause": "間（ポーズ）",
}
SHORT_SCHEMA_NAME = "short_queries"
COMPOUND_SCHEMA_NAME = "compound_queries"

SHORT_SYSTEM = """\
あなたは、日本語で音声合成の演出を指示する利用者です。英語で書かれた「声の演出の記述」の候補の束が渡されます。
この束の記述が当てはまるような、日本語の短い指示（タグ風の語句）を作ってください。

- 指示は 2〜12 字程度。「恥ずかしそうに」「ため息」「くすくす笑う」「間を置いて」のような、利用者が実際に書きそうな言い方にする。
- 辞書の訳語のような硬い言い回しに偏らず、くだけた言い方、口語、擬音語・擬態語（「ふぅ」「えへへ」「ぷんぷん」など）も混ぜる。
- 指示どうしで言い回しや意味を重ねない。束の一部の記述に偏らず、束の中から広く拾う。
- 各指示の gold には、その指示に使ってよい記述を束の中から全て選ぶ（1〜6 件）。意味が同じか、差し替えても指示の意図を外さないものだけを選ぶ。
- gold の文字列は、束の記述を一字一句そのまま書き写す。束に無い記述は書かない。
- 束の中に当てはまる記述が無い指示は作らない。"""

COMPOUND_SYSTEM = """\
あなたは、日本語で音声合成の演出を指示する利用者です。英語で書かれた「声の演出の記述」の候補の束が 2 つ（A：話し方、B：音や間）渡されます。
2〜3 の節からなる、キャプション風の日本語の指示を作ってください。

- 例：「少し震えながら照れくさそうに」「ため息をついてから、だるそうに」「息をのんで、そっと笑いながら」。節は読点、「ながら」「てから」などでつなぐ。
- どの指示も、話し方の節（束 A の記述が当てはまる）と、音や間の節（束 B の記述が当てはまる）を、少なくとも 1 つずつ含める。
- くだけた言い方、口語、擬音語・擬態語も混ぜる。指示どうしで言い回しや構成を重ねない。
- query は指示の全文。clauses には、query を節に分けたものを順に入れる。各節の text は query の一部をそのまま切り出し、gold にはその節に使ってよい記述を、A か B の束の中から全て選ぶ（1〜6 件）。
- gold の文字列は、束の記述を一字一句そのまま書き写す。束に無い記述は書かない。
- どの節にも、当てはまる記述が束の中に無い指示は作らない。"""


def short_schema() -> dict:
    return {
        "type": "object",
        "properties": {
            "queries": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string"},
                        "gold": {"type": "array", "items": {"type": "string"}},
                    },
                    "required": ["query", "gold"],
                    "additionalProperties": False,
                },
            }
        },
        "required": ["queries"],
        "additionalProperties": False,
    }


def compound_schema() -> dict:
    return {
        "type": "object",
        "properties": {
            "queries": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string"},
                        "clauses": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "text": {"type": "string"},
                                    "gold": {"type": "array", "items": {"type": "string"}},
                                },
                                "required": ["text", "gold"],
                                "additionalProperties": False,
                            },
                        },
                    },
                    "required": ["query", "clauses"],
                    "additionalProperties": False,
                },
            }
        },
        "required": ["queries"],
        "additionalProperties": False,
    }


@dataclass
class Request:
    kind: str  # "short" | "compound"
    category: str  # compound では "speech+sound"
    n: int  # 欲しい件数（LLM には n + extra を頼む）
    bundles: dict[str, list[str]]  # 束の名前 → 記述


class BundleSampler:
    """分類ごとに記述を混ぜて、順に切り出す（使い切るまで重ならない）。"""

    def __init__(self, entries: list[Entry], seed: int):
        self._rng = random.Random(seed)
        self._pools: dict[str, list[str]] = {}
        self._pos: dict[str, int] = {}
        self._by_cat: dict[str, list[str]] = {}
        for e in entries:
            if e.status == "ok" and e.tier <= 2:
                self._by_cat.setdefault(e.category, []).append(e.tag)

    def pool_size(self, category: str) -> int:
        return len(self._by_cat.get(category, []))

    def take(self, category: str, n: int) -> list[str]:
        src = self._by_cat.get(category, [])
        n = min(n, len(src))
        if n == 0:
            return []
        pool = self._pools.get(category)
        pos = self._pos.get(category, 0)
        if pool is None or pos + n > len(pool):
            pool = sorted(src)
            self._rng.shuffle(pool)
            self._pools[category] = pool
            pos = 0
        self._pos[category] = pos + n
        return pool[pos : pos + n]


def plan_requests(entries: list[Entry], seed: int = SEED, sampler: BundleSampler | None = None) -> list[Request]:
    s = sampler or BundleSampler(entries, seed)
    reqs: list[Request] = []
    for cat, quota in SHORT_QUOTA.items():
        remaining = quota
        parts = -(-quota // SHORT_PER_REQUEST)
        for i in range(parts):
            n = remaining // (parts - i) + (1 if remaining % (parts - i) else 0)
            remaining -= n
            reqs.append(Request("short", cat, n, {"A": s.take(cat, BUNDLE_SIZE)}))
    remaining = COMPOUND_TOTAL
    parts = -(-COMPOUND_TOTAL // COMPOUND_PER_REQUEST)
    for i in range(parts):
        n = remaining // (parts - i) + (1 if remaining % (parts - i) else 0)
        remaining -= n
        reqs.append(Request("compound", "speech+sound", n, _compound_bundles(s)))
    return reqs


def _compound_bundles(s: BundleSampler) -> dict[str, list[str]]:
    a = [t for c, k in SPEECH_CATEGORIES.items() for t in s.take(c, k)]
    b = [t for c, k in SOUND_CATEGORIES.items() for t in s.take(c, k)]
    random.Random(len(a) * 7919 + sum(map(len, a))).shuffle(a)
    random.Random(len(b) * 104729 + sum(map(len, b))).shuffle(b)
    return {"A": a, "B": b}


def build_user_message(req: Request) -> str:
    if req.kind == "short":
        n = req.n + SHORT_EXTRA
        bundle = req.bundles["A"]
        return (
            f"この束は「{CATEGORY_LABEL[req.category]}」の記述です。\n"
            f"候補の束：\n{json.dumps(bundle, ensure_ascii=False)}\n\n"
            f"日本語の短い指示を {n} 件作ってください。"
        )
    n = req.n + COMPOUND_EXTRA
    return (
        f"束 A（話し方）：\n{json.dumps(req.bundles['A'], ensure_ascii=False)}\n\n"
        f"束 B（音や間）：\n{json.dumps(req.bundles['B'], ensure_ascii=False)}\n\n"
        f"キャプション風の指示を {n} 件作ってください。"
    )


def _clean_gold(gold: Any, bundle: set[str]) -> list[str]:
    out: list[str] = []
    if not isinstance(gold, list):
        return out
    for g in gold:
        if isinstance(g, str) and g in bundle and g not in out:
            out.append(g)
    return out[:6]


def validate_short(parsed: dict, bundle: list[str]) -> list[dict]:
    """束に実在する正解だけを残す。正解が空になった問い合わせは捨てる。"""
    members = set(bundle)
    out = []
    for q in parsed.get("queries") or []:
        if not isinstance(q, dict) or not isinstance(q.get("query"), str):
            continue
        text = q["query"].strip()
        gold = _clean_gold(q.get("gold"), members)
        if not text or not gold or len(text) > 20:
            continue
        out.append({"query": text, "gold": gold})
    return out


def validate_compound(parsed: dict, bundles: dict[str, list[str]]) -> list[dict]:
    members = set(bundles["A"]) | set(bundles["B"])
    out = []
    for q in parsed.get("queries") or []:
        if not isinstance(q, dict) or not isinstance(q.get("query"), str):
            continue
        text = q["query"].strip()
        clauses = []
        for c in q.get("clauses") or []:
            if not isinstance(c, dict) or not isinstance(c.get("text"), str):
                continue
            gold = _clean_gold(c.get("gold"), members)
            if c["text"].strip() and gold:
                clauses.append({"text": c["text"].strip(), "gold": gold})
        if text and 2 <= len(clauses) <= 3:
            out.append({"query": text, "clauses": clauses})
    return out


class BudgetExceeded(RuntimeError):
    pass


@dataclass
class BuildStats:
    requests: int = 0
    prompt_tokens: int = 0
    completion_tokens: int = 0
    errors: list[str] = field(default_factory=list)


async def _ask(client: Any, req: Request, stats: BuildStats, limit: int, log: list[dict]) -> list[dict]:
    """1 リクエスト分。通信・形式の失敗は 1 回だけやり直す（上限の回数に含める）。"""
    if req.kind == "short":
        system, name, schema = SHORT_SYSTEM, SHORT_SCHEMA_NAME, short_schema()
    else:
        system, name, schema = COMPOUND_SYSTEM, COMPOUND_SCHEMA_NAME, compound_schema()
    user = build_user_message(req)
    for _attempt in range(2):
        if stats.requests >= limit:
            raise BudgetExceeded(f"リクエスト数の上限 {limit} に達しました")
        stats.requests += 1
        res = await client.complete_json(system, user, name, schema)
        stats.prompt_tokens += res.usage.get("prompt_tokens", 0)
        stats.completion_tokens += res.usage.get("completion_tokens", 0)
        log.append({"kind": req.kind, "category": req.category, "error": res.error, "content": res.content})
        if res.error:
            stats.errors.append(f"{req.category}: {res.error} {res.error_detail}")
            continue
        parsed = res.parsed or {}
        if req.kind == "short":
            return validate_short(parsed, req.bundles["A"])
        return validate_compound(parsed, req.bundles)
    return []


def _dedupe(items: list[dict], seen: set[str]) -> list[dict]:
    out = []
    for it in items:
        if it["query"] not in seen:
            seen.add(it["query"])
            out.append(it)
    return out


async def build_evalset(
    entries: list[Entry],
    client: Any,
    *,
    seed: int = SEED,
    max_requests: int = MAX_REQUESTS,
    log: list[dict] | None = None,
    progress: Any = None,
) -> tuple[list[dict], BuildStats]:
    say = progress or (lambda m: print(m, file=sys.stderr))
    log = log if log is not None else []
    stats = BuildStats()
    sampler = BundleSampler(entries, seed)
    reqs = plan_requests(entries, seed, sampler)
    say(f"計画：{len(reqs)} リクエスト（上限 {max_requests}）")

    async def run(r: Request) -> list[dict]:
        try:
            return await _ask(client, r, stats, max_requests, log)
        except BudgetExceeded as e:
            say(str(e))
            return []

    results = await asyncio.gather(*(run(r) for r in reqs))
    seen: set[str] = set()
    short: dict[str, list[dict]] = {c: [] for c in SHORT_QUOTA}
    compound: list[dict] = []
    for r, items in zip(reqs, results, strict=True):
        items = _dedupe(items, seen)[: r.n]
        if r.kind == "short":
            short[r.category] += [{**it, "category": r.category} for it in items]
        else:
            compound += [{**it, "category": r.category} for it in items]

    # 不足分は、足りない分類の新しい束で補う（上限の範囲内）。
    for _round in range(2):
        todo: list[Request] = []
        for cat, quota in SHORT_QUOTA.items():
            lack = quota - len(short[cat])
            if lack > 0:
                todo.append(Request("short", cat, lack, {"A": sampler.take(cat, BUNDLE_SIZE)}))
        lack = COMPOUND_TOTAL - len(compound)
        if lack > 0:
            todo.append(Request("compound", "speech+sound", lack, _compound_bundles(sampler)))
        if not todo or stats.requests >= max_requests:
            break
        say(f"不足を補う：{len(todo)} リクエスト")
        for r, items in zip(todo, await asyncio.gather(*(run(r) for r in todo)), strict=True):
            items = _dedupe(items, seen)[: r.n]
            if r.kind == "short":
                short[r.category] += [{**it, "category": r.category} for it in items]
            else:
                compound += [{**it, "category": r.category} for it in items]

    rows: list[dict] = []
    for cat in SHORT_QUOTA:
        for it in short[cat][: SHORT_QUOTA[cat]]:
            rows.append(
                {
                    "type": "short",
                    "category": cat,
                    "query": it["query"],
                    "clauses": [{"text": it["query"], "gold": it["gold"]}],
                }
            )
    for it in compound[:COMPOUND_TOTAL]:
        rows.append({"type": "compound", "category": it["category"], "query": it["query"], "clauses": it["clauses"]})
    out = []
    for i, r in enumerate(rows, 1):
        out.append({"id": f"s{i:03d}", "type": r["type"], "query": r["query"], "clauses": r["clauses"], "category": r["category"]})
    return out, stats


def write_evalset(rows: list[dict], path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="\n") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")


def load_evalset(path: Path | str) -> list[dict]:
    with Path(path).open(encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def default_evalset_path() -> Path:
    return REPO_ROOT / "tests" / "eval" / "retrieval_set.jsonl"


def summarize(rows: list[dict], stats: BuildStats, pricing: Pricing) -> str:
    lines = [f"問い合わせ {len(rows)} 件"]
    for t in ("short", "compound"):
        sub = [r for r in rows if r["type"] == t]
        lines.append(f"  {t}: {len(sub)} 件")
        cats: dict[str, int] = {}
        for r in sub:
            cats[r["category"]] = cats.get(r["category"], 0) + 1
        lines.append("    " + ", ".join(f"{k} {v}" for k, v in cats.items()))
    golds = [len(c["gold"]) for r in rows for c in r["clauses"]]
    if golds:
        lines.append(f"  正解数/節 の平均 {sum(golds) / len(golds):.2f}（最大 {max(golds)}）")
    cost = pricing.cost(stats.prompt_tokens, stats.completion_tokens)
    lines.append(
        f"リクエスト {stats.requests} 回、入力 {stats.prompt_tokens:,} / 出力 {stats.completion_tokens:,} トークン、費用 ${cost:.4f}"
    )
    if stats.errors:
        lines.append(f"エラー {len(stats.errors)} 件: " + "; ".join(stats.errors[:5]))
    return "\n".join(lines)


def raw_log_path() -> Path:
    return REPO_ROOT / "data" / "eval" / "evalset_build" / f"raw-{time.strftime('%Y%m%d-%H%M%S')}.json"
