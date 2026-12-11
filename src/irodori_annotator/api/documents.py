"""文書とテイクの API（docs/api.md「文書とテイク」）。"""

from __future__ import annotations

import asyncio
import json
from typing import Any, Literal

import anyio.to_thread
from fastapi import APIRouter, Request
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, Field

from ..storage import (
    AudioTooLarge,
    DocNotFound,
    DocumentStore,
    InvalidAudio,
    RevisionConflict,
    TakeNotFound,
)
from ..storage.store import MAX_AUDIO_BYTES
from .errors import ApiError

MAX_TEXT_CHARS = 20_000
MAX_SETTINGS_BYTES = 64 * 1024
MAX_META_BYTES = 256 * 1024
MAX_TITLE_CHARS = 200
MAX_NOTE_CHARS = 5_000
_NOT_FOUND = ApiError(404, "not_found", "見つかりません")


def _check_settings(settings: dict[str, Any] | None) -> None:
    if settings is not None and len(json.dumps(settings, ensure_ascii=False).encode("utf-8")) > MAX_SETTINGS_BYTES:
        raise ApiError(400, "invalid_request", "settings が大きすぎます（64 KiB まで）")


class DocumentCreate(BaseModel):
    title: str = Field(default="無題", max_length=MAX_TITLE_CHARS)
    text: str = Field(default="", max_length=MAX_TEXT_CHARS)
    settings: dict[str, Any] = Field(default_factory=dict)


class DocumentUpdate(BaseModel):
    title: str | None = Field(default=None, max_length=MAX_TITLE_CHARS)
    text: str = Field(max_length=MAX_TEXT_CHARS)
    settings: dict[str, Any] | None = None
    base_revision: int


class TakeMeta(BaseModel):
    """`meta` に来たキーのうち、ここにあるものだけを保存する。"""

    target: Literal["whole", "selection", "sentence"] = "whole"
    text: str = Field(default="", max_length=MAX_TEXT_CHARS * 2)
    carried: str | None = None
    speaker: dict[str, Any] = Field(default_factory=lambda: {"type": "default"})
    style_caption: str | None = None
    seed: int | None = None
    cfg_scale_tag: float | None = None
    num_steps: int | None = None
    speed: float | None = None
    streamed: bool = False
    starred: bool = False
    note: str = Field(default="", max_length=MAX_NOTE_CHARS)


class TakePatch(BaseModel):
    starred: bool | None = None
    note: str | None = Field(default=None, max_length=MAX_NOTE_CHARS)


class _closing:
    """multipart の一時ファイルを閉じる。"""

    def __init__(self, form) -> None:
        self.form = form

    async def __aenter__(self):
        return self.form

    async def __aexit__(self, *exc) -> None:
        await self.form.close()


def make_router(store: DocumentStore) -> APIRouter:
    router = APIRouter(prefix="/api/v1/documents")
    locks: dict[str, asyncio.Lock] = {}

    async def run(doc_id: str, fn, *args, **kwargs):
        """文書ごとに順番に実行する。ファイル操作はスレッドで行い、イベントループを止めない。"""
        lock = locks.setdefault(doc_id, asyncio.Lock())
        async with lock:
            try:
                return await anyio.to_thread.run_sync(lambda: fn(*args, **kwargs))
            except (DocNotFound, TakeNotFound):
                raise _NOT_FOUND from None
            except RevisionConflict as e:
                raise ApiError(
                    409, "conflict", "別のタブが先に保存しました", current=e.current
                ) from None
            except InvalidAudio as e:
                raise ApiError(400, "invalid_audio", str(e)) from None
            except AudioTooLarge:
                raise ApiError(413, "too_large", "音声が大きすぎます（50 MiB まで）") from None

    @router.get("")
    async def list_documents() -> dict:
        return {"documents": await anyio.to_thread.run_sync(store.list)}

    @router.post("", status_code=201)
    async def create_document(body: DocumentCreate) -> dict:
        _check_settings(body.settings)
        return await anyio.to_thread.run_sync(store.create, body.title, body.text, body.settings)

    @router.get("/{doc_id}")
    async def get_document(doc_id: str) -> dict:
        return await run(doc_id, store.get, doc_id)

    @router.put("/{doc_id}")
    async def put_document(doc_id: str, body: DocumentUpdate) -> dict:
        _check_settings(body.settings)
        return await run(
            doc_id, store.update, doc_id,
            text=body.text, base_revision=body.base_revision, title=body.title, settings=body.settings,
        )

    @router.delete("/{doc_id}", status_code=204)
    async def delete_document(doc_id: str) -> Response:
        await run(doc_id, store.delete, doc_id)
        locks.pop(doc_id, None)
        return Response(status_code=204)

    @router.get("/{doc_id}/takes")
    async def list_takes(doc_id: str) -> dict:
        return {"takes": await run(doc_id, store.list_takes, doc_id)}

    @router.post("/{doc_id}/takes", status_code=201)
    async def add_take(doc_id: str, request: Request) -> dict:
        # multipart は FastAPI の引数に任せると上限なしで一時ファイルへ溜めてしまうので、先に長さを見る。
        try:
            length = int(request.headers.get("content-length", "0"))
        except ValueError:
            length = 0
        if length > MAX_AUDIO_BYTES + MAX_META_BYTES + 64 * 1024:
            raise ApiError(413, "too_large", "音声が大きすぎます（50 MiB まで）")
        await run(doc_id, store.get, doc_id)  # 文書があるか（不正な id なら 404）を先に確かめる
        try:
            form = await request.form()
        except Exception:  # noqa: BLE001  multipart でない、壊れている
            raise ApiError(400, "invalid_request", "multipart/form-data で audio と meta を送ってください") from None
        async with _closing(form):
            audio = form.get("audio")
            if not hasattr(audio, "read"):
                raise ApiError(400, "invalid_request", "audio（WAV ファイル）がありません")
            data = await audio.read(MAX_AUDIO_BYTES + 1)
            if len(data) > MAX_AUDIO_BYTES:
                raise ApiError(413, "too_large", "音声が大きすぎます（50 MiB まで）")
            raw_meta = form.get("meta") or "{}"
            if not isinstance(raw_meta, str) or len(raw_meta.encode("utf-8")) > MAX_META_BYTES:
                raise ApiError(400, "invalid_request", "meta は JSON 文字列で送ってください")
            try:
                parsed = json.loads(raw_meta)
                meta = TakeMeta.model_validate(parsed).model_dump()  # dict でなければ ValidationError
            except ValueError as e:  # JSON の誤りと pydantic の ValidationError（どちらも ValueError）
                raise ApiError(400, "invalid_request", f"meta が正しくありません（{type(e).__name__}）") from None
        return await run(doc_id, store.add_take, doc_id, meta, data)

    @router.get("/{doc_id}/takes/{take_id}/audio")
    async def take_audio(doc_id: str, take_id: str) -> Response:
        path = await run(doc_id, store.audio_path, doc_id, take_id)
        return FileResponse(path, media_type="audio/wav")

    @router.patch("/{doc_id}/takes/{take_id}")
    async def patch_take(doc_id: str, take_id: str, body: TakePatch) -> dict:
        changes = body.model_dump(exclude_none=True)
        return await run(doc_id, store.patch_take, doc_id, take_id, changes)

    @router.delete("/{doc_id}/takes/{take_id}", status_code=204)
    async def delete_take(doc_id: str, take_id: str) -> Response:
        await run(doc_id, store.delete_take, doc_id, take_id)
        return Response(status_code=204)

    return router
