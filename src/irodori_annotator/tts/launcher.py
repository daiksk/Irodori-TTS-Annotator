"""Irodori-TTS-Server の起動と停止（docs/api.md「TTS サーバーの起動と停止」）。

状態は 1 つのオブジェクトで持ち、起動の要求は `asyncio.Lock` で直列にする。
止めるのは本アプリが起動したプロセスだけ（子プロセスごと）。
"""

from __future__ import annotations

import asyncio
import contextlib
import os
import signal
import subprocess
import sys
import time
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Literal

import httpx

from ..config import TTSLaunchSettings, child_environ

State = Literal["stopped", "starting", "running", "stopping", "external", "failed"]

IS_WINDOWS = sys.platform == "win32"
POLL_SECONDS = 1.0
HEALTH_TIMEOUT = 2.0
TERM_GRACE_SECONDS = 10.0


class NotManagedError(Exception):
    """本アプリが起動したプロセスがない。"""


def _now() -> str:
    return datetime.now(UTC).astimezone().isoformat(timespec="seconds")


async def kill_tree(proc: asyncio.subprocess.Process) -> None:
    """プロセスと子プロセスを止める。Windows は taskkill /T /F、それ以外はプロセスグループへ SIGTERM（10 秒で SIGKILL）。"""
    if IS_WINDOWS:
        killer = await asyncio.create_subprocess_exec(
            "taskkill", "/T", "/F", "/PID", str(proc.pid),
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        await killer.wait()
        with contextlib.suppress(asyncio.TimeoutError, ProcessLookupError):
            await asyncio.wait_for(proc.wait(), 10)
        return
    for sig, grace in ((signal.SIGTERM, TERM_GRACE_SECONDS), (signal.SIGKILL, 5.0)):
        try:
            os.killpg(proc.pid, sig)
        except ProcessLookupError:
            return
        try:
            await asyncio.wait_for(proc.wait(), grace)
            return
        except TimeoutError:
            continue


class TTSLauncher:
    def __init__(
        self,
        cfg: TTSLaunchSettings,
        base_url: str,
        auth_headers: Callable[[], dict[str, str]] = dict,
    ) -> None:
        self.cfg = cfg
        self.base_url = base_url.rstrip("/")
        self._auth_headers = auth_headers
        self.state: State = "stopped"
        self.started_at: str | None = None
        self.ready_at: str | None = None
        self.message: str | None = None
        self._proc: asyncio.subprocess.Process | None = None
        self._lock = asyncio.Lock()
        self._monitor_task: asyncio.Task | None = None
        self._stop_task: asyncio.Task | None = None
        self._log_start = 0
        # 生成の最中は止めない。最後の生成の完了からの時間で自動停止する。
        self._active = 0
        self._last_activity = time.monotonic()

    # ---- 状態 ----

    @property
    def managed(self) -> bool:
        return self._proc is not None and self._proc.returncode is None and self.state in ("starting", "running", "stopping")

    def snapshot(self) -> dict:
        return {
            "state": self.state,
            "managed": self.managed,
            "pid": self._proc.pid if self.managed and self._proc else None,
            "started_at": self.started_at if self.managed else None,
            "ready_at": self.ready_at if self.managed else None,
            "message": self.message,
            "idle_stop_minutes": self.cfg.idle_stop_minutes,
        }

    async def refresh(self) -> None:
        """外で動かしている（external）ものが止まっていたら stopped に戻す。"""
        if self.state == "external" and not await self._healthy():
            self.state = "stopped"

    # ---- 生成の出入り（自動停止のため） ----

    def touch(self) -> None:
        """生成の要求が来た（まだ数えない）。要求から生成器が動き始めるまでの間に止めないため。"""
        self._last_activity = time.monotonic()

    def begin_activity(self) -> None:
        self._active += 1
        self._last_activity = time.monotonic()

    def end_activity(self) -> None:
        self._active = max(0, self._active - 1)
        self._last_activity = time.monotonic()

    # ---- 起動 ----

    async def _healthy(self) -> bool:
        try:
            async with httpx.AsyncClient(timeout=HEALTH_TIMEOUT) as client:
                r = await client.get(f"{self.base_url}/health", headers=self._auth_headers())
            return r.status_code < 500
        except httpx.HTTPError:
            return False

    def _fail(self, message: str) -> None:
        self.state = "failed"
        self.message = message

    def _log_tail_line(self) -> str:
        """この起動で出力された最後の 1 行。"""
        path = self.cfg.resolve_log_file()
        try:
            with path.open("rb") as f:
                f.seek(self._log_start)
                text = f.read().decode("utf-8", errors="replace")
        except OSError:
            return ""
        lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
        return lines[-1][:300] if lines else ""

    async def start(self) -> bool:
        """起動する。新しく起動を試みたら True（失敗を含む）、すでに starting / running / external なら False。
        health が通るのは待たない。"""
        if self._stop_task and not self._stop_task.done():
            await asyncio.shield(self._stop_task)
        async with self._lock:
            if self.state in ("starting", "running"):
                return False
            if self.state == "external" and await self._healthy():
                return False
            cfg = self.cfg
            self.message = None
            if not cfg.command:
                self._fail("設定の [tts.launch] command が空です。annotator.toml に起動コマンドを書いてください")
                return True
            cwd = cfg.resolve_cwd() if cfg.cwd else None
            if cwd is not None and not cwd.is_dir():
                self._fail(f"設定の [tts.launch] cwd（{cwd}）がありません")
                return True
            if await self._healthy():
                self.state = "external"
                return False

            log_path = cfg.resolve_log_file()
            try:
                log_path.parent.mkdir(parents=True, exist_ok=True)
                with log_path.open("ab") as log:
                    stamp = datetime.now().isoformat(timespec="seconds")
                    log.write(f"\n===== {stamp} 起動：{' '.join(cfg.command)} =====\n".encode())
                    log.flush()
                    self._log_start = log.tell()
                    env = {**child_environ(), "PYTHONUNBUFFERED": "1", **cfg.env}
                    kwargs: dict = (
                        {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP}
                        if IS_WINDOWS
                        else {"start_new_session": True}
                    )
                    self._proc = await asyncio.create_subprocess_exec(
                        *cfg.command, cwd=str(cwd) if cwd else None, env=env,
                        stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, **kwargs,
                    )
            except (OSError, ValueError) as e:
                self._proc = None
                self._fail(f"TTS サーバーを起動できませんでした：{e}")
                return True

            self.state = "starting"
            self.started_at = _now()
            self.ready_at = None
            self._monitor_task = asyncio.create_task(self._monitor(self._proc))
            return True

    # ---- 見張り ----

    async def _monitor(self, proc: asyncio.subprocess.Process) -> None:
        deadline = time.monotonic() + self.cfg.ready_timeout
        waiter = asyncio.ensure_future(proc.wait())
        try:
            while True:
                done, _ = await asyncio.wait({waiter}, timeout=POLL_SECONDS)
                if done:
                    line = self._log_tail_line()
                    detail = f"：{line}" if line else ""
                    self._fail(f"TTS サーバーが終了しました（終了コード {proc.returncode}）{detail}")
                    return
                if self.state == "starting":
                    if await self._healthy():
                        self.state = "running"
                        self.ready_at = _now()
                        self._last_activity = time.monotonic()
                    elif time.monotonic() > deadline:
                        line = self._log_tail_line()
                        detail = f"（ログの最後：{line}）" if line else ""
                        self._fail(f"{self.cfg.ready_timeout:g} 秒以内に TTS サーバーが応答しませんでした{detail}")
                        await kill_tree(proc)
                        return
                elif self.state == "running" and self._idle_due():
                    self.message = f"使われない時間が {self.cfg.idle_stop_minutes:g} 分を超えたので止めました"
                    self.state = "stopping"
                    self._stop_task = asyncio.create_task(self._do_stop(proc, keep_message=True))
                    return
        finally:
            waiter.cancel()

    def _idle_due(self) -> bool:
        minutes = self.cfg.idle_stop_minutes
        if minutes <= 0 or self._active > 0:
            return False
        return time.monotonic() - self._last_activity >= minutes * 60

    # ---- 停止 ----

    async def stop(self) -> None:
        """本アプリが起動したものを止める（止め終わるのは待たない）。なければ NotManagedError。"""
        if not self.managed or self._proc is None:
            raise NotManagedError
        if self.state == "stopping":
            return
        self.state = "stopping"
        self._stop_task = asyncio.create_task(self._do_stop(self._proc))

    async def _do_stop(self, proc: asyncio.subprocess.Process, keep_message: bool = False) -> None:
        mon = self._monitor_task
        if mon is not None and mon is not asyncio.current_task() and not mon.done():
            mon.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await mon
        await kill_tree(proc)
        self.state = "stopped"
        self.ready_at = None
        if not keep_message:
            self.message = None

    async def wait_stopped(self) -> None:
        if self._stop_task:
            await asyncio.shield(self._stop_task)

    async def shutdown(self) -> None:
        """本アプリの終了時。`stop_on_exit` なら止め終わるまで待つ。そうでなければ見張りをやめるだけ。"""
        if self.cfg.stop_on_exit and self.managed:
            if self.state != "stopping":
                await self.stop()
            await self.wait_stopped()
        elif self._monitor_task and not self._monitor_task.done():
            self._monitor_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._monitor_task


def read_log_tail(path, lines: int) -> list[str]:
    """ログの末尾の `lines` 行。"""
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - 512 * 1024))
            data = f.read()
    except OSError:
        return []
    return data.decode("utf-8", errors="replace").splitlines()[-lines:]
