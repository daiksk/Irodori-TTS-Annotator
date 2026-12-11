"""Web UI（web/dist）の配信。SPA なので `/api` 以外の未知のパスは index.html を返す。"""

from __future__ import annotations

from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, HTMLResponse, Response

from .errors import error_response

_NO_BUILD_HTML = """<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><title>Irodori-TTS Annotator</title></head>
<body style="font-family: sans-serif; max-width: 40em; margin: 4em auto; line-height: 1.7">
<h1>Web UI がまだビルドされていません</h1>
<p><code>web</code> フォルダーで <code>npm run build</code> を実行してから、ページを読み込み直してください。</p>
<p>開発中は <code>npm run dev</code>（http://localhost:5173）を使えます。API は <code>/api/v1</code> で動いています。</p>
</body></html>
"""


def install_web(app: FastAPI, dist: Path) -> None:
    index = dist / "index.html"
    has_dist = index.is_file()
    root = dist.resolve()

    @app.get("/{path:path}", include_in_schema=False)
    def spa(path: str, request: Request) -> Response:
        if path == "api" or path.startswith("api/"):
            return error_response(404, "not_found", "見つかりません")
        if not has_dist:
            if path == "":
                return HTMLResponse(_NO_BUILD_HTML)
            return error_response(404, "not_found", "見つかりません")
        if path:
            target = (root / path).resolve()
            if target.is_file() and target.is_relative_to(root):
                return FileResponse(target)
        return FileResponse(index, media_type="text/html")
