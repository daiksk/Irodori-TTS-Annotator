from __future__ import annotations

from fastapi import APIRouter
from pydantic import BaseModel

from ..specs import SpecPack
from ..tokenizer import TokenCounter, TokenizerUnavailable
from .errors import ApiError


class CountRequest(BaseModel):
    text: str


def make_router(spec: SpecPack, counter: TokenCounter) -> APIRouter:
    router = APIRouter(prefix="/api/v1")
    limits = spec.raw.get("limits") or {}
    max_chars = int(limits.get("input_chars", 4096))
    token_limit = int(limits.get("text_tokens", 1024))

    @router.post("/tokens/count")
    def count_tokens(req: CountRequest) -> dict:
        if len(req.text) > max_chars:
            raise ApiError(413, "text_too_long", f"本文が長すぎます（{max_chars} 文字まで）")
        try:
            n = counter.count(req.text)
        except TokenizerUnavailable as e:
            raise ApiError(503, "tokenizer_unavailable", str(e)) from e
        return {"tokens": n, "limit": token_limit}

    return router
