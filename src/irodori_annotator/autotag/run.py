"""自動タグ付けの処理。チャンクごとに 1 リクエストを並列に送り、検証して、終わった順にイベントを流す。"""

from __future__ import annotations

import asyncio
import time
from collections.abc import AsyncIterator
from contextlib import suppress
from dataclasses import dataclass, field
from typing import Any

from ..config import AutotagSettings, LLMProfile
from ..llm.client import LLMClient
from ..markup import plain_text
from ..specs import SpecPack
from .chunking import Chunk, Prepared, prepare, split_chunks
from .prompt import PromptBuilder
from .validate import TagError, validate_output

SCHEMA_NAME = "autotagged_text"
SCHEMA = {
    "type": "object",
    "properties": {"tagged_text": {"type": "string"}},
    "required": ["tagged_text"],
    "additionalProperties": False,
}
MAX_ATTEMPTS = 2
CHARS_TO_TOKENS = 4
BASE_TOKENS = 2000  # 推論（reasoning）のトークンも max_tokens に入る。1000 では短い行の約 5% が llm_length になった


@dataclass
class AutotagParams:
    text: str
    context_before: str = ""
    existing: str = "keep"
    density: str = "normal"
    use: str = "narration"


@dataclass
class ChunkTrace:
    """評価用の記録。API の応答には出ない。"""

    index: int
    codes: list[str | None] = field(default_factory=list)  # 試行ごとの失敗の code（成功は None）
    outputs: list[str] = field(default_factory=list)  # 試行ごとの LLM の生の出力
    sent: str = ""


def build_user(context: str, body: str, hint: str = "") -> str:
    msg = f"## 直前の文脈（参考。書き換えない・出力しない）\n{context or '（なし）'}\n\n## 本文\n{body}"
    if hint:
        msg += f"\n\n## 前回の出力の問題\n{hint}"
    return msg


def _llm_error(res: Any) -> tuple[str, str, str] | None:
    """LLM 呼び出しの失敗を (code, message, hint) にする。成功なら None。"""
    if res.error == "refusal":
        return "llm_refusal", f"LLM が応答を拒否しました：{res.error_detail}", ""
    if res.error == "length":
        return (
            "llm_length",
            "LLM の応答が長さの上限で切れました",
            "前回の出力は長さの上限で途中で切れました。タグは控えめにし、本文は最後まで省略せずに書いてください。",
        )
    if res.error or res.parsed is None:
        return "llm_error", f"LLM の呼び出しに失敗しました：{res.error_detail}", ""
    if not isinstance(res.parsed.get("tagged_text"), str):
        return "llm_error", "LLM の応答に tagged_text がありません", "出力は {\"tagged_text\": \"...\"} の形にしてください。"
    return None


async def _run_chunk(
    chunk: Chunk,
    *,
    client: LLMClient,
    system: str,
    context: str,
    spec: SpecPack,
    keep: bool,
    max_tokens_cap: int,
    usage: dict[str, int],
    trace: ChunkTrace,
) -> dict:
    prep: Prepared = prepare(chunk, spec, keep)
    if not prep.has_text(spec):
        return {"index": chunk.index, "status": "ok", "tagged": chunk.body(spec, keep), "attempts": 0}
    trace.sent = prep.sent
    n_chars = len(plain_text(prep.inner, spec))
    max_tokens = min(n_chars * CHARS_TO_TOKENS + BASE_TOKENS, max_tokens_cap)
    hint = ""
    code, message = "llm_error", ""
    attempts = 0
    for attempt in range(1, MAX_ATTEMPTS + 1):
        attempts = attempt
        res = await client.complete_json(system, build_user(context, prep.sent, hint), SCHEMA_NAME, SCHEMA, max_tokens)
        usage["prompt_tokens"] += res.usage.get("prompt_tokens", 0)
        usage["completion_tokens"] += res.usage.get("completion_tokens", 0)
        trace.outputs.append(res.content)
        failure = _llm_error(res)
        if failure is None:
            try:
                tagged = validate_output(res.parsed["tagged_text"], prep, spec, keep)
            except TagError as e:
                code, message, hint = e.code, e.message, e.hint
            else:
                trace.codes.append(None)
                return {"index": chunk.index, "status": "ok", "tagged": tagged, "attempts": attempt}
        else:
            code, message, hint = failure
            if code == "llm_length":
                max_tokens = min(max_tokens * 2, max_tokens_cap)
        trace.codes.append(code)
    return {
        "index": chunk.index,
        "status": "failed",
        "error": {"code": code, "message": message},
        "attempts": attempts,
    }


async def run_autotag(
    params: AutotagParams,
    *,
    client: LLMClient,
    builder: PromptBuilder,
    spec: SpecPack,
    settings: AutotagSettings,
    profile: LLMProfile,
    exclude_examples: frozenset[str] = frozenset(),
    traces: list[ChunkTrace] | None = None,
) -> AsyncIterator[tuple[str, dict]]:
    """(イベント名, data) を流す：plan、chunk（終わった順）、done。
    呼び出し側が途中で閉じたら、未送信のチャンクは取り消し、送信中の要求も閉じる。"""
    t0 = time.perf_counter()
    keep = params.existing == "keep"
    chunks = split_chunks(
        params.text,
        spec,
        min_chars=settings.chunk_min_chars,
        max_chars=settings.chunk_max_chars,
        hard_max_chars=settings.chunk_hard_max_chars,
        keep=keep,
    )
    yield "plan", {"chunks": [{"index": c.index, "source": c.source} for c in chunks]}

    system = builder.system(params.existing, params.density, params.use, exclude_examples)
    history = plain_text(params.context_before, spec)
    usage = {"prompt_tokens": 0, "completion_tokens": 0}
    tasks: dict[asyncio.Task, int] = {}
    chunk_traces = [ChunkTrace(c.index) for c in chunks]
    try:
        for c in chunks:
            context = history[-settings.context_chars :] if settings.context_chars > 0 else ""
            history += plain_text(c.source, spec)
            task = asyncio.create_task(
                _run_chunk(
                    c,
                    client=client,
                    system=system,
                    context=context,
                    spec=spec,
                    keep=keep,
                    max_tokens_cap=profile.max_tokens,
                    usage=usage,
                    trace=chunk_traces[c.index],
                )
            )
            tasks[task] = c.index
        pending = set(tasks)
        ok = failed = 0
        while pending:
            done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
            for t in sorted(done, key=lambda x: tasks[x]):
                try:
                    data = t.result()
                except Exception as e:  # noqa: BLE001  想定外の例外でも他のチャンクは続ける
                    data = {
                        "index": tasks[t],
                        "status": "failed",
                        "error": {"code": "llm_error", "message": f"{type(e).__name__}: {e}"},
                        "attempts": 0,
                    }
                if data["status"] == "ok":
                    ok += 1
                else:
                    failed += 1
                yield "chunk", data
        yield "done", {
            "ok": ok,
            "failed": failed,
            "usage": dict(usage),
            "elapsed_ms": round((time.perf_counter() - t0) * 1000),
        }
    finally:
        for t in tasks:
            t.cancel()
        if tasks:
            with suppress(BaseException):
                await asyncio.gather(*tasks, return_exceptions=True)
        if traces is not None:
            traces.extend(chunk_traces)
