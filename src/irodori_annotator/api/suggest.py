"""英語タグの提案（docs/api.md「英語タグの提案（M2）」）。"""

from __future__ import annotations

import time
from typing import Literal

import anyio
from fastapi import APIRouter
from pydantic import BaseModel, Field

from ..config import Settings
from ..llm.client import LLMClient
from ..llm.compose import ComposeError, compose, load_prompt
from ..retrieval.service import SuggestService
from ..specs import SpecPack
from .errors import ApiError


class SuggestRequest(BaseModel):
    query: str = Field(min_length=1, max_length=200)
    k: int = Field(default=8, ge=1, le=30)
    split: bool = True


class ComposeRequest(BaseModel):
    query: str = Field(min_length=1, max_length=200)
    kind: Literal["delivery", "event"] | None = None


def make_router(settings: Settings, spec: SpecPack, service: SuggestService) -> APIRouter:
    router = APIRouter(prefix="/api/v1/suggest")

    @router.post("")
    def suggest(req: SuggestRequest) -> dict:
        t0 = time.perf_counter()
        if not req.query.strip():
            raise ApiError(400, "invalid_request", "query が空です")
        res = service.suggest(req.query, k=req.k, split=req.split)
        return {
            "engine": res.engine,
            "clauses": [
                {"text": c.text, "candidates": [x.to_json() for x in c.candidates]} for c in res.clauses
            ],
            "combined": [x.to_json() for x in res.combined],
            "elapsed_ms": round((time.perf_counter() - t0) * 1000),
        }

    @router.get("/status")
    def status() -> dict:
        return service.status()

    @router.post("/compose")
    async def compose_tag(req: ComposeRequest) -> dict:
        if not req.query.strip():
            raise ApiError(400, "invalid_request", "query が空です")
        try:
            client = LLMClient(settings.llm.get_profile())
        except RuntimeError as e:
            raise ApiError(503, "llm_unconfigured", str(e)) from e
        except KeyError as e:
            raise ApiError(503, "llm_unconfigured", str(e.args[0])) from e
        try:
            proposals = await compose(client, service, load_prompt(spec.dir), req.query, req.kind)
        except ComposeError as e:
            raise ApiError(503 if e.code == "llm_length" else 502, e.code, e.message) from e
        finally:
            with anyio.CancelScope(shield=True):
                await client._client.close()
        return {"proposals": [p.to_json() for p in proposals]}

    return router
