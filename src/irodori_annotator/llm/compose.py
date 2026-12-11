"""日本語の指示から、タグ 1 つ分の記述の組み合わせを LLM で組み立てる（api.md「/suggest/compose」）。"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path

from ..retrieval.service import Candidate, ClauseResult, SuggestService
from .client import LLMClient

SCHEMA_NAME = "tag_proposals"
SCHEMA = {
    "type": "object",
    "properties": {
        "proposals": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "descriptions": {"type": "array", "items": {"type": "string"}},
                    "note": {"type": "string"},
                },
                "required": ["descriptions", "note"],
                "additionalProperties": False,
            },
        }
    },
    "required": ["proposals"],
    "additionalProperties": False,
}

# 英語の記述：小文字の英数字・ハイフン・アポストロフィ・空白だけ。
_DESC_OK = re.compile(r"^[a-z0-9][a-z0-9'\- ]*$")
MAX_DESCRIPTIONS = 4
PER_CLAUSE = 15


class ComposeError(Exception):
    """code は `llm_refusal` / `llm_length` / `llm_error`。"""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass
class Proposal:
    descriptions: list[dict] = field(default_factory=list)
    note: str = ""

    @property
    def tag(self) -> str:
        return "[" + ", ".join(d["text"] for d in self.descriptions) + "]"

    def to_json(self) -> dict:
        return {"tag": self.tag, "descriptions": self.descriptions, "note": self.note}


def _kind_ok(c: Candidate, kind: str | None) -> bool:
    if kind is None:
        return True
    return c.kind in ("event", "pause") if kind == "event" else c.kind == kind


def build_user_prompt(query: str, kind: str | None, clauses: list[ClauseResult]) -> str:
    lines = [f"指示：{query}", f"種類：{kind or '指定なし'}", "", "候補："]
    for cl in clauses:
        lines.append(f"## 「{cl.text}」に近い記述")
        for c in cl.candidates:
            lines.append(f"- {c.tag}（tier {c.tier}）：{c.ja}")
    return "\n".join(lines)


def collect_candidates(service: SuggestService, query: str, kind: str | None) -> list[ClauseResult]:
    res = service.suggest(query, k=PER_CLAUSE, split=True)
    out = [ClauseResult(cl.text, [c for c in cl.candidates if _kind_ok(c, kind)]) for cl in res.clauses]
    return [cl for cl in out if cl.candidates] or res.clauses


def validate(parsed: dict, service: SuggestService) -> list[Proposal]:
    """記述を小文字にそろえ、英語でない・空の記述を含む案は捨てる。残る案がなければ llm_error。"""
    proposals: list[Proposal] = []
    seen: set[tuple[str, ...]] = set()
    for item in parsed.get("proposals", []):
        texts = [str(t).strip().lower() for t in item.get("descriptions", [])]
        if not texts or len(texts) > MAX_DESCRIPTIONS or not all(_DESC_OK.match(t) for t in texts):
            continue
        key = tuple(texts)
        if key in seen:
            continue
        seen.add(key)
        descs = []
        for t in texts:
            e = service.lookup(t)
            descs.append({"text": t, "known": e is not None, "ja": e.ja if e is not None and e.status == "ok" else ""})
        proposals.append(Proposal(descs, str(item.get("note", "")).strip()))
    if not proposals:
        raise ComposeError("llm_error", "LLM の応答から有効なタグ案を取り出せませんでした（英語・小文字の記述がありません）")
    return proposals


async def compose(
    client: LLMClient, service: SuggestService, system_prompt: str, query: str, kind: str | None
) -> list[Proposal]:
    import anyio

    clauses = await anyio.to_thread.run_sync(collect_candidates, service, query, kind)
    result = await client.complete_json(system_prompt, build_user_prompt(query, kind, clauses), SCHEMA_NAME, SCHEMA)
    if result.error == "refusal":
        raise ComposeError("llm_refusal", f"LLM が応答を拒否しました：{result.error_detail}")
    if result.error == "length":
        raise ComposeError("llm_length", "LLM の応答が長さの上限で切れました")
    if result.error or result.parsed is None:
        raise ComposeError("llm_error", f"LLM の呼び出しに失敗しました：{result.error_detail}")
    return validate(result.parsed, service)


def load_prompt(spec_dir: Path) -> str:
    return (spec_dir / "prompts" / "compose.md").read_text(encoding="utf-8")
