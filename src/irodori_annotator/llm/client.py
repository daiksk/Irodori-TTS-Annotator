"""OpenAI 互換 API の非同期クライアント（Muse Spark、OpenAI、ローカルの LLM など）。"""

from __future__ import annotations

import asyncio
import json
import os
from dataclasses import dataclass, field
from typing import Any

from openai import AsyncOpenAI

from ..config import LLMProfile

NO_KEY = "no-key"
JSON_OBJECT_NOTE = (
    "\n\n# 出力の形式\n\n"
    "JSON のオブジェクトだけを出力する（前後に説明やコードブロックを付けない）。次の JSON Schema に従う。\n\n"
)


@dataclass
class LLMResult:
    content: str = ""
    parsed: dict | None = None
    error: str | None = None  # None / "refusal" / "length" / "http" / "invalid_json"
    error_detail: str = ""
    usage: dict[str, int] = field(default_factory=lambda: {"prompt_tokens": 0, "completion_tokens": 0})


class LLMClient:
    def __init__(self, profile: LLMProfile, client: Any | None = None):
        self.profile = profile
        if client is None:
            if profile.api_key_env:
                api_key = os.environ.get(profile.api_key_env)
                if not api_key:
                    raise RuntimeError(
                        f"環境変数 {profile.api_key_env} が設定されていません。"
                        ".env に書くか、環境変数で渡してください。"
                    )
            else:
                api_key = NO_KEY  # キーの要らない接続先。SDK は空のキーを受け付けないので仮の値を渡す
            client = AsyncOpenAI(
                base_url=profile.base_url,
                api_key=api_key,
                max_retries=profile.max_retries,
                timeout=profile.timeout,
            )
        self._client = client
        self._sem = asyncio.Semaphore(max(1, profile.concurrency))

    async def complete_json(
        self, system: str, user: str, schema_name: str, schema: dict, max_tokens: int | None = None
    ) -> LLMResult:
        p = self.profile
        if p.response_format == "json_object":
            system += JSON_OBJECT_NOTE + json.dumps(schema, ensure_ascii=False)
            response_format: dict[str, Any] = {"type": "json_object"}
        else:
            response_format = {
                "type": "json_schema",
                "json_schema": {"name": schema_name, "strict": True, "schema": schema},
            }
        params: dict[str, Any] = {
            "model": p.model,
            p.max_tokens_param: min(max_tokens, p.max_tokens) if max_tokens else p.max_tokens,
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": user},
            ],
            "response_format": response_format,
        }
        if p.temperature is not None:
            params["temperature"] = p.temperature
        if p.reasoning_effort:
            params["reasoning_effort"] = p.reasoning_effort
        async with self._sem:
            try:
                response = await self._client.chat.completions.create(**params)
            except Exception as e:  # noqa: BLE001
                return LLMResult(error="http", error_detail=f"{type(e).__name__}: {e}")
        usage = {"prompt_tokens": 0, "completion_tokens": 0}
        u = getattr(response, "usage", None)
        if u is not None:
            usage["prompt_tokens"] = getattr(u, "prompt_tokens", 0) or 0
            usage["completion_tokens"] = getattr(u, "completion_tokens", 0) or 0
        choice = response.choices[0]
        content = choice.message.content or ""
        result = LLMResult(content=content, usage=usage)
        refusal = getattr(choice.message, "refusal", None)
        if refusal:
            result.error, result.error_detail = "refusal", str(refusal)
            return result
        if choice.finish_reason == "length":
            result.error, result.error_detail = "length", "max_tokens に達しました"
            return result
        try:
            parsed = json.loads(content)
            if isinstance(parsed, dict):
                result.parsed = parsed
            else:
                result.error, result.error_detail = "invalid_json", "JSON のトップレベルがオブジェクトではありません"
        except ValueError as e:
            result.error, result.error_detail = "invalid_json", str(e)
        return result
