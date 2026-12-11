"""声の登録（docs/api.md「声の登録」）。Irodori-TTS-Server の `/v1/audio/voices` を中継する。"""

from __future__ import annotations

import os
import re
import secrets
from datetime import datetime
from pathlib import Path
from typing import Any

import anyio.to_thread
import httpx
from fastapi import APIRouter, Request
from fastapi.responses import Response
from pydantic import BaseModel

from ..config import Settings
from ..storage import DocNotFound, DocumentStore, TakeNotFound, VoiceNotes
from ..storage.store import MAX_AUDIO_BYTES, now_iso
from .errors import ApiError
from .tts import _detail, unreachable, upstream_error

VOICE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
# TTS サーバーが「参照なし」として予約している名前
RESERVED_IDS = {"none", "no_ref", "no-ref", "null", "text-only"}
MAX_NOTE = 200
MAX_NAME = 40
AUDIO_EXTS = {".wav", ".flac", ".mp3", ".m4a", ".ogg", ".opus", ".aac", ".webm"}
_FORM_OVERHEAD = 256 * 1024


def check_voice_id(voice_id: str) -> str:
    voice_id = voice_id.strip()
    if not VOICE_ID_RE.fullmatch(voice_id):
        raise ApiError(
            400, "invalid_voice_id",
            "声の ID は半角の英数字・_（アンダースコア）・-（ハイフン）だけで、1〜64 文字にしてください",
        )
    if voice_id.lower() in RESERVED_IDS:
        raise ApiError(400, "invalid_voice_id", f"「{voice_id}」は予約された名前なので使えません")
    return voice_id


def check_note(note: str) -> str:
    note = note.strip()
    if len(note) > MAX_NOTE:
        raise ApiError(400, "invalid_request", f"メモは {MAX_NOTE} 文字までです")
    return note


def check_name(name: str) -> str:
    name = name.strip()
    if len(name) > MAX_NAME:
        raise ApiError(400, "invalid_request", f"名前は {MAX_NAME} 文字までです")
    return name


def auto_voice_id() -> str:
    """名前から作れないときの ID：`voice_<YYYYMMDD>_<4 桁の乱数>`。"""
    return f"voice_{datetime.now().strftime('%Y%m%d')}_{secrets.randbelow(10000):04d}"


def id_from_name(name: str) -> str:
    """名前が ID の規則に合えばそのまま、合わなければ自動の ID。"""
    n = name.strip()
    if n and VOICE_ID_RE.fullmatch(n) and n.lower() not in RESERVED_IDS:
        return n
    return auto_voice_id()


class TakeVoiceRequest(BaseModel):
    voice_id: str = ""
    name: str = ""
    note: str = ""
    replace: bool = False


class VoicePatch(BaseModel):
    name: str | None = None
    note: str | None = None


def make_router(settings: Settings, store: DocumentStore, notes: VoiceNotes) -> APIRouter:
    router = APIRouter()
    tts = settings.tts
    base_url = tts.base_url.rstrip("/")
    voices_url = f"{base_url}/v1/audio/voices"

    def auth_headers() -> dict[str, str]:
        key = os.environ.get(tts.api_key_env) if tts.api_key_env else None
        return {"Authorization": f"Bearer {key}"} if key else {}

    async def upload(
        voice_id: str, filename: str, content_type: str, data: bytes, name: str, note: str,
        replace: bool, source: dict[str, Any] | None,
    ) -> dict[str, Any]:
        files = {"file": (filename, data, content_type)}
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(60.0, connect=5.0)) as client:
                if replace:
                    r = await client.put(f"{voices_url}/{voice_id}", files=files, headers=auth_headers())
                    if r.status_code == 404:  # 置き換え先がなければ新規登録にする
                        r = await client.post(
                            voices_url, files=files, data={"voice_id": voice_id}, headers=auth_headers()
                        )
                else:
                    r = await client.post(
                        voices_url, files=files, data={"voice_id": voice_id}, headers=auth_headers()
                    )
        except httpx.HTTPError as e:
            raise unreachable(base_url, e) from e
        if r.status_code == 409:
            raise ApiError(409, "voice_exists", f"声「{voice_id}」はすでに登録されています。置き換えるか、別の ID にしてください")
        if r.status_code == 400:
            raise ApiError(400, "invalid_audio", f"TTS サーバーが音声を受け付けませんでした：{_detail(r)}")
        if r.status_code >= 400:
            raise upstream_error(r)
        entry = {"name": name, "note": note, "source": source, "registered_at": now_iso()}
        await anyio.to_thread.run_sync(notes.put, voice_id, entry)
        return {"id": voice_id, **entry}

    @router.get("/api/v1/tts/voices")
    async def list_voices() -> dict:
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                r = await client.get(voices_url, headers=auth_headers())
        except httpx.HTTPError as e:
            raise unreachable(base_url, e) from e
        if r.status_code >= 400:
            raise upstream_error(r)
        try:
            ids = [str(v["id"]) for v in r.json().get("data", [])]
        except (ValueError, KeyError, TypeError, AttributeError) as e:
            raise ApiError(502, "tts_error", "TTS サーバーの声の一覧を読み取れませんでした") from e
        saved = await anyio.to_thread.run_sync(notes.all)
        details = []
        for vid in ids:
            n = saved.get(vid) if isinstance(saved.get(vid), dict) else {}
            details.append({
                "id": vid, "name": n.get("name") or "", "note": n.get("note") or "", "source": n.get("source"),
                "registered_at": n.get("registered_at"),
            })
        return {"voices": ids, "details": details}

    @router.post("/api/v1/tts/voices", status_code=201)
    async def register_voice(request: Request) -> dict:
        try:
            length = int(request.headers.get("content-length", "0"))
        except ValueError:
            length = 0
        if length > MAX_AUDIO_BYTES + _FORM_OVERHEAD:
            raise ApiError(413, "too_large", "音声が大きすぎます（50 MiB まで）")
        try:
            form = await request.form()
        except Exception:  # noqa: BLE001  multipart でない、壊れている
            raise ApiError(400, "invalid_request", "multipart/form-data で file と voice_id を送ってください") from None
        try:
            f = form.get("file")
            if not hasattr(f, "read"):
                raise ApiError(400, "invalid_request", "file（音声ファイル）がありません")
            raw_id, raw_note, raw_name = form.get("voice_id") or "", form.get("note") or "", form.get("name") or ""
            if not all(isinstance(x, str) for x in (raw_id, raw_note, raw_name)):
                raise ApiError(400, "invalid_request", "voice_id・name・note は文字列で送ってください")
            name = check_name(raw_name)
            voice_id = check_voice_id(raw_id) if raw_id.strip() else id_from_name(name)
            note = check_note(raw_note)
            replace = str(form.get("replace") or "").lower() == "true"
            filename = getattr(f, "filename", "") or ""
            ext = Path(filename).suffix.lower()
            if ext not in AUDIO_EXTS:
                raise ApiError(
                    400, "invalid_audio",
                    f"この形式の音声は使えません（{ext or '拡張子なし'}）。wav・mp3・m4a・flac・ogg などを選んでください",
                )
            data = await f.read(MAX_AUDIO_BYTES + 1)
            if len(data) > MAX_AUDIO_BYTES:
                raise ApiError(413, "too_large", "音声が大きすぎます（50 MiB まで）")
            if not data:
                raise ApiError(400, "invalid_audio", "音声ファイルが空です")
            ctype = getattr(f, "content_type", None) or "application/octet-stream"
        finally:
            await form.close()
        return await upload(voice_id, f"{voice_id}{ext}", ctype, data, name, note, replace, None)

    @router.post("/api/v1/documents/{doc_id}/takes/{take_id}/voice", status_code=201)
    async def register_take_voice(doc_id: str, take_id: str, body: TakeVoiceRequest) -> dict:
        name = check_name(body.name)
        voice_id = check_voice_id(body.voice_id) if body.voice_id.strip() else id_from_name(name)
        note = check_note(body.note)
        try:
            takes = await anyio.to_thread.run_sync(store.list_takes, doc_id)
            take = next((t for t in takes if t.get("id") == take_id), None)
            if take is None:
                raise TakeNotFound(take_id)
            path = await anyio.to_thread.run_sync(store.audio_path, doc_id, take_id)
            data = await anyio.to_thread.run_sync(path.read_bytes)
        except (DocNotFound, TakeNotFound, OSError):
            raise ApiError(404, "not_found", "見つかりません") from None
        speaker = take.get("speaker") if isinstance(take.get("speaker"), dict) else {}
        source = {
            "doc_id": doc_id,
            "take_id": take_id,
            "voice_caption": speaker.get("voice_caption") if speaker.get("type") == "caption" else None,
            "style_caption": take.get("style_caption"),
            "seed": take.get("seed"),
            "text": str(take.get("text") or "")[:200],
        }
        return await upload(voice_id, f"{voice_id}.wav", "audio/wav", data, name, note, body.replace, source)

    @router.patch("/api/v1/tts/voices/{voice_id}")
    async def patch_voice(voice_id: str, body: VoicePatch) -> dict:
        """名前とメモの更新だけ（TTS サーバーには触れない）。本アプリで登録した声（メモのある声）だけ。"""
        changes: dict[str, str] = {}
        if body.name is not None:
            changes["name"] = check_name(body.name)
        if body.note is not None:
            changes["note"] = check_note(body.note)
        entry = await anyio.to_thread.run_sync(notes.update, voice_id, changes)
        if entry is None:
            raise ApiError(404, "voice_not_editable", "この声は本アプリで登録したものではないので、名前を変えられません")
        return {"id": voice_id, "name": "", "note": "", **entry}

    @router.delete("/api/v1/tts/voices/{voice_id}", status_code=204)
    async def delete_voice(voice_id: str) -> Response:
        not_deletable = ApiError(
            404, "voice_not_deletable",
            "この声は本アプリから消せません（フォルダーに直接置かれた声など）。TTS サーバーの voices フォルダーから消してください",
        )
        try:
            check_voice_id(voice_id)
        except ApiError:
            # 日本語名など、アップロードの規則に合わない ID はフォルダーに直接置かれた声
            raise not_deletable from None
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                r = await client.delete(f"{voices_url}/{voice_id}", headers=auth_headers())
        except httpx.HTTPError as e:
            raise unreachable(base_url, e) from e
        if r.status_code == 404:
            raise not_deletable
        if r.status_code >= 400:
            raise upstream_error(r)
        await anyio.to_thread.run_sync(notes.remove, voice_id)
        return Response(status_code=204)

    return router
