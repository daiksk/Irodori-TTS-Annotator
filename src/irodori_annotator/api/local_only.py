"""起動した PC からだけ使うための、Host・Origin の検査（docs/api.md「接続元の検査」）。

本アプリは 127.0.0.1 で待ち受け、認証を持たない。ブラウザで開いた悪意のあるサイトが、
DNS リバインディングや別のオリジンからの書き込み要求でこのアプリを操作するのを、ここで防ぐ。
純粋な ASGI ミドルウェア。応答をバッファしないので、SSE（/tts/speech のストリーム、/autotag）もそのまま流れる。
"""

from __future__ import annotations

from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

LOCAL_HOSTNAMES = frozenset({"127.0.0.1", "localhost", "[::1]"})
SAFE_METHODS = frozenset({"GET", "HEAD"})


def split_host(host: str) -> str:
    """Host ヘッダーからポートを除いたホスト名（小文字。IPv6 は角括弧付きのまま）。"""
    host = host.strip().lower()
    if host.startswith("["):
        end = host.find("]")
        return host[: end + 1] if end != -1 else host
    return host.rsplit(":", 1)[0] if ":" in host else host


class LocalOnlyMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app
        self.local_hosts = LOCAL_HOSTNAMES

    async def _deny(self, scope: Scope, receive: Receive, send: Send, resp: JSONResponse) -> None:
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 1008})
        else:
            await resp(scope, receive, send)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] not in ("http", "websocket"):
            await self.app(scope, receive, send)
            return

        headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope["headers"]}
        host = headers.get("host", "")

        # 1. Host の検査（DNS リバインディング対策）
        if split_host(host) not in self.local_hosts:
            await self._deny(scope, receive, send, _json(403, "forbidden_host", "この Host ではアクセスできません"))
            return

        # 2. 書き込み要求の Origin の検査（別のサイトからの書き込みを防ぐ）
        origin = headers.get("origin")
        if scope["type"] == "http" and scope.get("method", "GET") not in SAFE_METHODS and origin is not None:
            origin_host = origin.split("://", 1)[-1].rstrip("/").lower() if "://" in origin else None
            if origin_host != host.strip().lower():
                await self._deny(scope, receive, send, _json(403, "forbidden_origin", "Origin が一致しません"))
                return

        await self.app(scope, receive, send)


def _json(status: int, code: str, message: str) -> JSONResponse:
    return JSONResponse({"error": {"code": code, "message": message}}, status_code=status)
