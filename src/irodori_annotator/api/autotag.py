"""自動タグ付け（docs/api.md「自動タグ付け（M3）」）。"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from contextlib import aclosing
from typing import Literal

import anyio
from fastapi import APIRouter
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from ..autotag.prompt import PromptBuilder
from ..autotag.run import AutotagParams, run_autotag
from ..config import Settings
from ..llm.client import LLMClient
from ..specs import SpecPack
from .errors import ApiError


class AutotagRequest(BaseModel):
    text: str = Field(min_length=1, max_length=20000)
    context_before: str = Field(default="", max_length=600)
    existing: Literal["keep", "replace"] = "keep"
    density: Literal["low", "normal", "high"] = "normal"
    use: Literal["narration", "conversation", "acting", "intimate"] = "narration"
    profile: str | None = None


def _sse(event: str, data: dict) -> bytes:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False, separators=(',', ':'))}\n\n".encode()


def make_router(settings: Settings, spec: SpecPack) -> APIRouter:
    router = APIRouter(prefix="/api/v1/autotag")
    builder = PromptBuilder(spec)

    @router.post("")
    async def autotag(req: AutotagRequest) -> StreamingResponse:
        if not req.text.strip():
            raise ApiError(400, "invalid_request", "text が空です")
        params = AutotagParams(req.text, req.context_before, req.existing, req.density, req.use)

        async def stream() -> AsyncIterator[bytes]:
            try:
                profile = settings.llm.get_profile(req.profile)
                client = LLMClient(profile)
            except RuntimeError as e:
                yield _sse("error", {"code": "llm_unconfigured", "message": str(e)})
                return
            except KeyError as e:
                yield _sse("error", {"code": "llm_unconfigured", "message": str(e.args[0])})
                return
            try:
                async with aclosing(
                    run_autotag(
                        params, client=client, builder=builder, spec=spec, settings=settings.autotag, profile=profile
                    )
                ) as events:
                    async for name, data in events:
                        yield _sse(name, data)
            finally:
                with anyio.CancelScope(shield=True):
                    await client._client.close()

        return StreamingResponse(
            stream(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    return router
