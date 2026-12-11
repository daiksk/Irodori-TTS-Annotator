"""文書とテイクのファイル保存（docs/api.md「文書とテイク」）。

このモジュールは同期処理だけを持つ。文書ごとの排他（asyncio.Lock）は呼び出し側（api/documents.py）が行う。
"""

from __future__ import annotations

import io
import json
import os
import re
import shutil
import uuid
import wave
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

ID_RE = re.compile(r"^[0-9a-f]{12}$")
MAX_AUDIO_BYTES = 50 * 1024 * 1024


class DocNotFound(Exception):
    pass


class TakeNotFound(Exception):
    pass


class InvalidAudio(Exception):
    pass


class AudioTooLarge(Exception):
    pass


class RevisionConflict(Exception):
    def __init__(self, current: dict[str, Any]) -> None:
        super().__init__("conflict")
        self.current = current


def valid_id(value: str) -> bool:
    return bool(ID_RE.fullmatch(value))


def new_id() -> str:
    return uuid.uuid4().hex[:12]


def now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds")


def write_atomic(path: Path, data: bytes) -> None:
    """一時ファイルに書いてから置き換える（途中で落ちても元のファイルは壊れない）。"""
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex[:8]}.tmp")
    try:
        with tmp.open("wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def wav_duration(data: bytes) -> float:
    """WAV の長さ（秒）。RIFF/WAVE でなければ、または読めなければ InvalidAudio。"""
    if len(data) < 12 or data[:4] != b"RIFF" or data[8:12] != b"WAVE":
        raise InvalidAudio("WAV ファイルではありません")
    try:
        with wave.open(io.BytesIO(data), "rb") as w:
            rate = w.getframerate()
            frames = w.getnframes()
            frame_size = w.getnchannels() * w.getsampwidth()
    except (wave.Error, EOFError, ValueError) as e:
        raise InvalidAudio(f"WAV を読めません（{e}）") from e
    if rate <= 0 or frame_size <= 0:
        raise InvalidAudio("WAV の形式が正しくありません")
    # ストリーム出力などで見出しの長さが実際より大きいときは、実データの長さに合わせる
    frames = min(frames, max(len(data) - 44, 0) // frame_size)
    return round(frames / rate, 3)


class DocumentStore:
    def __init__(self, root: Path, trash: Path | None = None) -> None:
        self.root = Path(root)
        self.trash = Path(trash) if trash else self.root.parent / "trash"
        self.root.mkdir(parents=True, exist_ok=True)

    # ---- パス ----
    def _doc_dir(self, doc_id: str) -> Path:
        if not valid_id(doc_id):
            raise DocNotFound(doc_id)
        return self.root / doc_id

    def _existing_dir(self, doc_id: str) -> Path:
        d = self._doc_dir(doc_id)
        if not (d / "document.json").is_file():
            raise DocNotFound(doc_id)
        return d

    def audio_path(self, doc_id: str, take_id: str) -> Path:
        d = self._existing_dir(doc_id)
        if not valid_id(take_id):
            raise TakeNotFound(take_id)
        p = d / "takes" / f"{take_id}.wav"
        if not p.is_file():
            raise TakeNotFound(take_id)
        return p

    # ---- 文書 ----
    def _read_doc(self, d: Path) -> dict[str, Any]:
        return json.loads((d / "document.json").read_text(encoding="utf-8"))

    def _write_doc(self, d: Path, doc: dict[str, Any]) -> None:
        write_atomic(d / "document.json", json.dumps(doc, ensure_ascii=False, indent=1).encode("utf-8"))

    def create(self, title: str, text: str, settings: dict[str, Any]) -> dict[str, Any]:
        doc_id = new_id()
        d = self.root / doc_id
        d.mkdir(parents=True)
        now = now_iso()
        doc = {
            "id": doc_id, "title": title, "text": text, "settings": settings,
            "created_at": now, "updated_at": now, "revision": 1,
        }
        self._write_doc(d, doc)
        return doc

    def get(self, doc_id: str) -> dict[str, Any]:
        return self._read_doc(self._existing_dir(doc_id))

    def list(self) -> list[dict[str, Any]]:
        items = []
        for d in self.root.iterdir():
            if not (d.is_dir() and valid_id(d.name)):
                continue
            try:
                doc = self._read_doc(d)
            except (OSError, ValueError):
                continue
            items.append({
                "id": doc["id"], "title": doc.get("title", ""), "updated_at": doc.get("updated_at", ""),
                "chars": len(doc.get("text", "")), "takes": len(self._read_takes(d)),
            })
        items.sort(key=lambda x: x["updated_at"], reverse=True)
        return items

    def update(
        self, doc_id: str, *, text: str, base_revision: int,
        title: str | None, settings: dict[str, Any] | None,
    ) -> dict[str, Any]:
        d = self._existing_dir(doc_id)
        doc = self._read_doc(d)
        if doc["revision"] != base_revision:
            raise RevisionConflict(doc)
        doc["text"] = text
        if title is not None:
            doc["title"] = title
        if settings is not None:
            doc["settings"] = settings
        doc["revision"] += 1
        doc["updated_at"] = now_iso()
        self._write_doc(d, doc)
        return doc

    def delete(self, doc_id: str) -> None:
        d = self._existing_dir(doc_id)
        self.trash.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        dest = self.trash / f"{doc_id}_{stamp}"
        n = 1
        while dest.exists():
            dest = self.trash / f"{doc_id}_{stamp}_{n}"
            n += 1
        shutil.move(str(d), str(dest))

    # ---- テイク ----
    def _read_takes(self, d: Path) -> list[dict[str, Any]]:
        p = d / "takes.jsonl"
        if not p.is_file():
            return []
        rows = []
        for line in p.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            try:
                rows.append(json.loads(line))
            except ValueError:
                continue  # 途中で切れた行は読み飛ばす
        return rows

    def _write_takes(self, d: Path, rows: list[dict[str, Any]]) -> None:
        body = "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows)
        write_atomic(d / "takes.jsonl", body.encode("utf-8"))

    def list_takes(self, doc_id: str) -> list[dict[str, Any]]:
        return list(reversed(self._read_takes(self._existing_dir(doc_id))))

    def add_take(self, doc_id: str, meta: dict[str, Any], audio: bytes) -> dict[str, Any]:
        d = self._existing_dir(doc_id)
        if len(audio) > MAX_AUDIO_BYTES:
            raise AudioTooLarge()
        duration = wav_duration(audio)
        take = {"id": new_id(), "created_at": now_iso(), **meta, "duration": duration}
        (d / "takes").mkdir(exist_ok=True)
        wav = d / "takes" / f"{take['id']}.wav"
        write_atomic(wav, audio)
        try:
            self._write_takes(d, [*self._read_takes(d), take])
        except BaseException:
            wav.unlink(missing_ok=True)
            raise
        return take

    def patch_take(self, doc_id: str, take_id: str, changes: dict[str, Any]) -> dict[str, Any]:
        d = self._existing_dir(doc_id)
        rows = self._read_takes(d)
        for r in rows:
            if r.get("id") == take_id:
                r.update(changes)
                self._write_takes(d, rows)
                return r
        raise TakeNotFound(take_id)

    def delete_take(self, doc_id: str, take_id: str) -> None:
        d = self._existing_dir(doc_id)
        if not valid_id(take_id):
            raise TakeNotFound(take_id)
        rows = self._read_takes(d)
        kept = [r for r in rows if r.get("id") != take_id]
        if len(kept) == len(rows):
            raise TakeNotFound(take_id)
        self._write_takes(d, kept)
        (d / "takes" / f"{take_id}.wav").unlink(missing_ok=True)
