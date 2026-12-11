"""本アプリで登録した声のメモ（`data/voice_notes.json`、docs/api.md「声の登録」）。"""

from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Any

from .store import write_atomic


class VoiceNotes:
    """`{voice_id: {"note", "source", "registered_at"}}`。書き込みは一時ファイルから置き換える。"""

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self._lock = threading.Lock()

    def _read(self) -> dict[str, dict[str, Any]]:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return data if isinstance(data, dict) else {}

    def _write(self, data: dict[str, dict[str, Any]]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        write_atomic(self.path, json.dumps(data, ensure_ascii=False, indent=1).encode("utf-8"))

    def all(self) -> dict[str, dict[str, Any]]:
        with self._lock:
            return self._read()

    def put(self, voice_id: str, entry: dict[str, Any]) -> None:
        with self._lock:
            data = self._read()
            data[voice_id] = entry
            self._write(data)

    def remove(self, voice_id: str) -> None:
        with self._lock:
            data = self._read()
            if data.pop(voice_id, None) is not None:
                self._write(data)

    def update(self, voice_id: str, changes: dict[str, Any]) -> dict[str, Any] | None:
        """あるメモの項目を更新して返す。メモがなければ None。"""
        with self._lock:
            data = self._read()
            entry = data.get(voice_id)
            if not isinstance(entry, dict):
                return None
            entry.update(changes)
            self._write(data)
            return entry
