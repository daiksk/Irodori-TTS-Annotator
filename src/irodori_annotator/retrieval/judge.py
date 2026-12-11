"""プーリングによる判定（TREC 方式）。各方式の上位に入った記述のうち判定のないものを LLM に判定させる。

LLM に見せるのは日本語の指示（節）と英語の記述だけ。辞書の ja / ja_alt は見せない。
"""

from __future__ import annotations

import asyncio
import json
import sys
from dataclasses import dataclass, field
from typing import Any

from ..config import Pricing
from .qrels import Qrels, append_qrels, bundle_records

SCHEMA_NAME = "judgments"
MAX_REQUESTS = 250
CHUNK = 200  # 1 リクエストの候補の上限

SYSTEM = """\
あなたは、日本語で音声合成の演出を指示する利用者の意図を判定する審査員です。
日本語の指示（1 つの節）と、英語で書かれた「声の演出の記述」の候補が渡されます。各候補が、その指示にどれだけ合うかを 3 段階で判定してください。

- 2：その指示にそのまま使える（意味が同じか、ほぼ同じ。差し替えても指示の意図を外さない）。
- 1：部分的に合う、または近い（一部の意味だけ合う、程度や調子が少し違う、関連が深い）。
- 0：合わない。

判定は候補の英語の意味だけで行い、全ての候補に 1 つずつ grade を付ける。tag は候補の文字列を一字一句そのまま書き写す。"""


def schema() -> dict:
    return {
        "type": "object",
        "properties": {
            "judgments": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "tag": {"type": "string"},
                        "grade": {"type": "integer", "enum": [0, 1, 2]},
                    },
                    "required": ["tag", "grade"],
                    "additionalProperties": False,
                },
            }
        },
        "required": ["judgments"],
        "additionalProperties": False,
    }


@dataclass
class Task:
    id: str
    clause: int
    text: str  # 判定する節（短い語句ではその問い合わせ）
    query: str  # 全文（複合のときの文脈）
    candidates: list[str]


def build_pool(results: dict, rows: list[dict]) -> dict[tuple[str, int], list[str]]:
    """全方式の上位の和集合。短い語句は最終順位、複合の節は「その節の検索結果」と「最終順位」の和集合。"""
    pool: dict[tuple[str, int], set[str]] = {}
    for m in results["methods"]:
        for row in rows:
            rk = m["rankings"][row["id"]]
            if row["type"] == "short":
                pool.setdefault((row["id"], 0), set()).update(rk["final"])
            else:
                for j in range(len(row["clauses"])):
                    s = pool.setdefault((row["id"], j), set())
                    s.update(rk["final"])
                    s.update(rk["clauses"][j])
    return {k: sorted(v) for k, v in pool.items()}


def pending_tasks(pool: dict[tuple[str, int], list[str]], rows: list[dict], known: Qrels, chunk: int = CHUNK) -> list[Task]:
    by_id = {r["id"]: r for r in rows}
    tasks: list[Task] = []
    for (qid, j), tags in sorted(pool.items()):
        todo = [t for t in tags if (qid, j, t) not in known]
        row = by_id[qid]
        for i in range(0, len(todo), chunk):
            tasks.append(Task(qid, j, row["clauses"][j]["text"], row["query"], todo[i : i + chunk]))
    return tasks


def user_message(t: Task) -> str:
    ctx = f"（指示の全文：{t.query}）\n" if t.text != t.query else ""
    return (
        f"日本語の指示：{t.text}\n{ctx}\n候補（英語の記述）：\n{json.dumps(t.candidates, ensure_ascii=False)}\n\n"
        "全ての候補に grade を付けてください。"
    )


def estimate(tasks: list[Task], pricing: Pricing) -> dict:
    inp = out = 0
    for t in tasks:
        inp += len(SYSTEM) + 150 + len(user_message(t)) // 2
        out += 14 * len(t.candidates)
    return {"requests": len(tasks), "pairs": sum(len(t.candidates) for t in tasks), "input_tokens": inp,
            "output_tokens": out, "cost": pricing.cost(inp, out)}


@dataclass
class JudgeStats:
    requests: int = 0
    prompt_tokens: int = 0
    completion_tokens: int = 0
    judged: int = 0
    errors: list[str] = field(default_factory=list)
    unjudged: int = 0


def parse_judgments(parsed: dict, candidates: list[str]) -> dict[str, int]:
    cand = set(candidates)
    out: dict[str, int] = {}
    for j in parsed.get("judgments") or []:
        if isinstance(j, dict) and j.get("tag") in cand and j.get("grade") in (0, 1, 2) and j["tag"] not in out:
            out[j["tag"]] = int(j["grade"])
    return out


async def judge(
    client: Any,
    tasks: list[Task],
    qrels_path,
    *,
    max_requests: int = MAX_REQUESTS,
    progress=None,
) -> JudgeStats:
    """判定を qrels に追記する。候補が欠けた分は 1 回だけ再送する（回数は上限に含める）。"""
    say = progress or (lambda m: print(m, file=sys.stderr))
    stats = JudgeStats()
    sch = schema()
    lock = asyncio.Lock()

    async def one(t: Task) -> None:
        remaining = list(t.candidates)
        for _attempt in range(2):
            if not remaining:
                break
            async with lock:
                if stats.requests >= max_requests:
                    break
                stats.requests += 1
            sub = Task(t.id, t.clause, t.text, t.query, remaining)
            res = await client.complete_json(SYSTEM, user_message(sub), SCHEMA_NAME, sch)
            async with lock:
                stats.prompt_tokens += res.usage.get("prompt_tokens", 0)
                stats.completion_tokens += res.usage.get("completion_tokens", 0)
            if res.error:
                stats.errors.append(f"{t.id}/{t.clause}: {res.error} {res.error_detail}")
                continue
            got = parse_judgments(res.parsed or {}, remaining)
            recs = [{"id": t.id, "clause": t.clause, "tag": tag, "grade": g, "source": "llm"} for tag, g in got.items()]
            append_qrels(qrels_path, recs)
            stats.judged += len(recs)
            remaining = [c for c in remaining if c not in got]
        stats.unjudged += len(remaining)
        say(f"{t.id}/{t.clause}: 完了（残り {len(remaining)}）  累計 {stats.requests} リクエスト")

    await asyncio.gather(*(one(t) for t in tasks))
    return stats


def ensure_bundle_records(rows: list[dict], known: Qrels, qrels_path) -> int:
    recs = [r for r in bundle_records(rows) if (r["id"], r["clause"], r["tag"]) not in known]
    append_qrels(qrels_path, recs)
    for r in recs:
        known[(r["id"], r["clause"], r["tag"])] = 2
    return len(recs)
