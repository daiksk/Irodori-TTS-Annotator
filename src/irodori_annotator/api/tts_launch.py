"""TTS サーバーの起動・停止の API（docs/api.md「TTS サーバーの起動と停止」）。"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Query
from fastapi.responses import JSONResponse

from ..tts.launcher import NotManagedError, TTSLauncher, read_log_tail
from .errors import ApiError


def make_router(launcher: TTSLauncher | None) -> APIRouter:
    router = APIRouter(prefix="/api/v1/tts/launch")

    def need() -> TTSLauncher:
        if launcher is None:
            raise ApiError(404, "launch_not_configured", "TTS サーバーの起動は設定されていません（[tts.launch]）")
        return launcher

    @router.get("")
    async def get_state() -> dict:
        la = need()
        await la.refresh()
        return la.snapshot()

    @router.post("")
    async def start() -> JSONResponse:
        la = need()
        launched = await la.start()
        return JSONResponse(la.snapshot(), status_code=202 if launched else 200)

    @router.delete("")
    async def stop() -> JSONResponse:
        la = need()
        try:
            await la.stop()
        except NotManagedError:
            raise ApiError(409, "not_managed", "本アプリが起動した TTS サーバーではないので止められません") from None
        return JSONResponse(la.snapshot(), status_code=202)

    @router.get("/log")
    async def log(lines: Annotated[int, Query(ge=1, le=1000)] = 200) -> dict:
        la = need()
        return {"lines": read_log_tail(la.cfg.resolve_log_file(), lines)}

    return router
