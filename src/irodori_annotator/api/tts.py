"""Irodori-TTS-Server の中継（docs/api.md「音声生成」）。"""

from __future__ import annotations

import json
import os
from collections.abc import AsyncIterator, Callable
from typing import Annotated, Any, Literal

import anyio
import httpx
from fastapi import APIRouter
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, Field

from ..config import Settings
from ..specs import SpecPack
from ..tts.launcher import TTSLauncher
from .errors import ApiError

MODEL_ID = "irodori-tts"


class VoiceSpeaker(BaseModel):
    type: Literal["voice"]
    id: str = Field(min_length=1)


class CaptionSpeaker(BaseModel):
    type: Literal["caption"]
    voice_caption: str = Field(min_length=1)


class DefaultSpeaker(BaseModel):
    type: Literal["default"] = "default"


Speaker = Annotated[VoiceSpeaker | CaptionSpeaker | DefaultSpeaker, Field(discriminator="type")]


class SpeechRequest(BaseModel):
    text: str
    speaker: Speaker = Field(default_factory=DefaultSpeaker)
    style_caption: str | None = None
    seed: int | None = None
    cfg_scale_tag: float | None = None
    num_steps: int | None = None
    speed: float | None = None
    stream: bool = False


def build_upstream_payload(req: SpeechRequest, *, stream: bool) -> dict[str, Any]:
    """TTS サーバーの `/v1/audio/speech` への要求。省略された値は入れない。"""
    payload: dict[str, Any] = {"model": MODEL_ID, "input": req.text, "response_format": "wav"}
    irodori: dict[str, Any] = {}
    sp = req.speaker
    if isinstance(sp, VoiceSpeaker):
        payload["voice"] = sp.id
    elif isinstance(sp, CaptionSpeaker):
        irodori["voice_caption"] = sp.voice_caption
    for key in ("style_caption", "seed", "cfg_scale_tag", "num_steps"):
        value = getattr(req, key)
        if value is not None:
            irodori[key] = value
    if irodori:
        payload["irodori"] = irodori
    if req.speed is not None:
        payload["speed"] = req.speed
    if stream:
        payload["stream_format"] = "sse"
    return payload


def _detail(resp: httpx.Response) -> str:
    """中継先のエラー本文から人が読める詳細を取り出す。"""
    try:
        body = resp.json()
        err = body.get("error") if isinstance(body, dict) else None
        if isinstance(err, dict) and err.get("message"):
            return str(err["message"])
        if isinstance(body, dict) and body.get("detail"):
            return str(body["detail"])
    except ValueError:
        pass
    return resp.text[:500] or f"HTTP {resp.status_code}"


def upstream_error(resp: httpx.Response) -> ApiError:
    detail = _detail(resp)
    if resp.status_code == 503:
        return ApiError(503, "tts_busy", f"TTS サーバーが混み合っているか、モデルを読み込み中です：{detail}")
    if 400 <= resp.status_code < 500:
        return ApiError(400, "tts_rejected", f"TTS サーバーが要求を受け付けませんでした：{detail}")
    return ApiError(502, "tts_error", f"TTS サーバーがエラーを返しました（HTTP {resp.status_code}）：{detail}")


def unreachable(base_url: str, e: Exception) -> ApiError:
    if isinstance(e, httpx.TimeoutException):
        return ApiError(502, "tts_unreachable", f"TTS サーバー（{base_url}）の応答を待ちきれませんでした")
    return ApiError(502, "tts_unreachable", f"TTS サーバー（{base_url}）に接続できません")


def _sse(event: str, data: dict[str, Any]) -> bytes:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False, separators=(',', ':'))}\n\n".encode()


def _convert_error_event(block: str) -> bytes:
    """中継先の `event: error`（OpenAI 形式）を `{code, message}` にそろえる。"""
    data_lines = [ln[5:].lstrip() for ln in block.split("\n") if ln.startswith("data:")]
    code, message = "tts_error", "生成中にエラーが起きました"
    try:
        body = json.loads("\n".join(data_lines))
        err = body.get("error", body) if isinstance(body, dict) else {}
        message = str(err.get("message") or message)
        code = str(err.get("code") or code)
    except (ValueError, AttributeError):
        pass
    return _sse("error", {"code": code, "message": message})


async def relay_sse(
    client: httpx.AsyncClient, resp: httpx.Response, base_url: str,
    on_start: Callable[[], None] | None = None, on_done: Callable[[], None] | None = None,
) -> AsyncIterator[bytes]:
    """中継先の SSE をイベント単位で流す。中継先のエラーは `{code, message}` にして流して終える。
    ブラウザが切れて生成器が閉じられたら、中継先の要求も閉じる。"""
    buf = ""
    try:
        if on_start:
            on_start()
        async for text in resp.aiter_text():
            buf += text.replace("\r\n", "\n")
            while "\n\n" in buf:
                block, buf = buf.split("\n\n", 1)
                if not block.strip():
                    continue
                if any(ln.strip() == "event: error" for ln in block.split("\n")):
                    yield _convert_error_event(block)
                    return
                yield (block + "\n\n").encode()
        if buf.strip():
            yield (buf + "\n\n").encode()
    except httpx.HTTPError as e:
        err = unreachable(base_url, e)
        yield _sse("error", {"code": err.code, "message": err.message})
    finally:
        with anyio.CancelScope(shield=True):
            await resp.aclose()
            await client.aclose()
        if on_start and on_done:
            on_done()  # on_start が動いたときだけ（動く前に閉じられたら数えていない）


def make_router(settings: Settings, spec: SpecPack, launcher: TTSLauncher | None = None) -> APIRouter:
    router = APIRouter(prefix="/api/v1/tts")
    tts = settings.tts
    base_url = tts.base_url.rstrip("/")
    max_chars = int((spec.raw.get("limits") or {}).get("input_chars", 4096))

    def auth_headers() -> dict[str, str]:
        key = os.environ.get(tts.api_key_env) if tts.api_key_env else None
        return {"Authorization": f"Bearer {key}"} if key else {}

    @router.get("/status")
    async def status() -> dict:
        try:
            async with httpx.AsyncClient(timeout=2.0) as client:
                r = await client.get(f"{base_url}/health", headers=auth_headers())
            if r.status_code >= 500:
                return {"reachable": False, "base_url": base_url, "message": f"TTS サーバーが HTTP {r.status_code} を返しました"}
        except httpx.HTTPError:
            # Windows では拒否された接続の確認にも約 2 秒かかり、タイムアウトと区別できない。
            return {"reachable": False, "base_url": base_url, "message": f"TTS サーバー（{base_url}）に接続できません"}
        return {"reachable": True, "base_url": base_url}

    @router.post("/speech", response_model=None)
    async def speech(req: SpeechRequest) -> Response:
        if not req.text.strip():
            raise ApiError(400, "empty_text", "本文が空です")
        if len(req.text) > max_chars:
            raise ApiError(413, "text_too_long", f"本文が長すぎます（{max_chars} 文字まで）")
        # 生成の最中は自動停止しない。数える側（begin）は「必ず減らす側（end）が動く所」でだけ増やす：
        # 非ストリームは try/finally の中、ストリームは応答の生成器が動き始めてから（relay_sse の on_start）。
        if launcher is not None:
            launcher.touch()
        payload = build_upstream_payload(req, stream=req.stream)
        url = f"{base_url}/v1/audio/speech"
        timeout = httpx.Timeout(tts.timeout, connect=5.0)

        if not req.stream:
            if launcher is not None:
                launcher.begin_activity()
            try:
                async with httpx.AsyncClient(timeout=timeout) as client:
                    r = await client.post(url, json=payload, headers=auth_headers())
            except httpx.HTTPError as e:
                raise unreachable(base_url, e) from e
            finally:
                if launcher is not None:
                    launcher.end_activity()
            if r.status_code >= 400:
                raise upstream_error(r)
            headers = {}
            if (seed := r.headers.get("X-Irodori-Seed")) is not None:
                headers["X-Irodori-Seed"] = seed
            return Response(r.content, media_type="audio/wav", headers=headers)

        client = httpx.AsyncClient(timeout=timeout)
        try:
            resp = await client.send(
                client.build_request("POST", url, json=payload, headers={**auth_headers(), "Accept": "text/event-stream"}),
                stream=True,
            )
        except httpx.HTTPError as e:
            await client.aclose()
            raise unreachable(base_url, e) from e
        if resp.status_code >= 400:
            try:
                await resp.aread()
                err = upstream_error(resp)
            finally:
                await resp.aclose()
                await client.aclose()
            raise err
        return StreamingResponse(
            relay_sse(
                client, resp, base_url,
                on_start=launcher.begin_activity if launcher else None,
                on_done=launcher.end_activity if launcher else None,
            ),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    return router



