"""TTS サーバーの起動・停止（偽サーバーを実際に子プロセスとして起動して確かめる）。"""

from __future__ import annotations

import socket
import sys
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from irodori_annotator.api.app import create_app
from irodori_annotator.config import Settings
from irodori_annotator.tts import launcher as launcher_mod

FAKE_SERVER = r'''
import os, subprocess, sys, time
from http.server import BaseHTTPRequestHandler, HTTPServer

port = int(sys.argv[1]); work = sys.argv[2]
delay = float(os.environ.get("FAKE_DELAY", "0"))
exit_after = float(os.environ.get("FAKE_EXIT_AFTER", "0"))
never_ready = os.environ.get("FAKE_NEVER_READY") == "1"
speech_secs = float(os.environ.get("FAKE_SPEECH_SECS", "0"))
print("fake server starting", flush=True)

# 孫プロセス：0.1 秒ごとにファイルへ時刻を書く。止められたら更新が止まる。
child = subprocess.Popen([sys.executable, "-c",
    "import sys,time\nwhile True:\n open(sys.argv[1],'w').write(str(time.time())); time.sleep(0.1)",
    os.path.join(work, "beat")])
open(os.path.join(work, "child.pid"), "w").write(str(child.pid))

if exit_after:
    time.sleep(exit_after)
    print("fake server crashed", flush=True)
    os._exit(3)
if never_ready:
    time.sleep(3600)
time.sleep(delay)

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        self.send_response(200); self.end_headers(); self.wfile.write(b"ok")
    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        time.sleep(speech_secs)
        self.send_response(200); self.send_header("Content-Type", "audio/wav"); self.end_headers(); self.wfile.write(b"RIFF")

print("fake server ready", flush=True)
HTTPServer(("127.0.0.1", port), H).serve_forever()
'''


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_for(pred, timeout=20.0, step=0.1):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        v = pred()
        if v:
            return v
        time.sleep(step)
    raise AssertionError("条件が満たされませんでした")


def heartbeat_alive(work: Path) -> bool:
    """孫プロセスが動いているか（心拍ファイルが更新され続けているか）。"""
    f = work / "beat"
    if not f.exists():
        return False
    a = f.read_text() if f.stat().st_size else ""
    time.sleep(0.5)
    b = f.read_text() if f.stat().st_size else ""
    return a != b


@pytest.fixture(autouse=True)
def _fast_poll(monkeypatch):
    monkeypatch.setattr(launcher_mod, "POLL_SECONDS", 0.1)


@pytest.fixture
def env(tmp_path, web_dist):
    script = tmp_path / "fake_server.py"
    script.write_text(FAKE_SERVER, encoding="utf-8")
    work = tmp_path / "work"
    work.mkdir(exist_ok=True)
    for old in work.iterdir():  # 前回の実行の残りがあると心拍の確認を誤る
        old.unlink()
    port = free_port()

    def make(launch_env=None, **launch):
        cfg = {
            "tts": {
                "base_url": f"http://127.0.0.1:{port}",
                "launch": {
                    "command": [sys.executable, str(script), str(port), str(work)],
                    "cwd": str(tmp_path),
                    "env": launch_env or {},
                    "log_file": str(tmp_path / "tts.log"),
                    "ready_timeout": 30,
                    **launch,
                },
            }
        }
        return create_app(Settings.model_validate(cfg), web_dist=web_dist)

    make.work = work
    make.port = port
    make.log = tmp_path / "tts.log"
    return make


def state(c):
    return c.get("/api/v1/tts/launch").json()


def wait_state(c, want, timeout=20.0):
    return wait_for(lambda: (s := state(c))["state"] == want and s, timeout)


def test_not_configured_404(client):
    for method in ("get", "post", "delete"):
        r = getattr(client, method)("/api/v1/tts/launch")
        assert r.status_code == 404 and r.json()["error"]["code"] == "launch_not_configured"
    assert client.get("/api/v1/tts/launch/log").status_code == 404


def test_start_run_stop_kills_children(env):
    with TestClient(env(launch_env={"FAKE_DELAY": "0.5"})) as c:
        assert state(c)["state"] == "stopped"
        r = c.post("/api/v1/tts/launch")
        assert r.status_code == 202 and r.json()["state"] == "starting"
        s = wait_state(c, "running")
        assert s["managed"] and s["pid"] and s["ready_at"]
        assert heartbeat_alive(env.work)
        assert c.get("/api/v1/tts/status").json()["reachable"] is True

        # 二重起動しない
        r = c.post("/api/v1/tts/launch")
        assert r.status_code == 200 and r.json()["pid"] == s["pid"]

        r = c.delete("/api/v1/tts/launch")
        assert r.status_code == 202
        wait_state(c, "stopped")
        assert not heartbeat_alive(env.work)  # 子プロセスまで止まっている
        assert c.get("/api/v1/tts/status").json()["reachable"] is False
        log = c.get("/api/v1/tts/launch/log", params={"lines": 5}).json()["lines"]
        assert any("fake server ready" in ln for ln in log)


def test_concurrent_starts_spawn_once(env):
    with TestClient(env()) as c:
        from concurrent.futures import ThreadPoolExecutor

        with ThreadPoolExecutor(4) as ex:
            rs = list(ex.map(lambda _: c.post("/api/v1/tts/launch"), range(4)))
        assert sorted(r.status_code for r in rs).count(202) == 1
        assert len({r.json()["pid"] for r in rs}) == 1
        wait_state(c, "running")
        c.delete("/api/v1/tts/launch")
        wait_state(c, "stopped")
        assert env.log.read_text(encoding="utf-8").count("起動：") == 1


def test_external_when_already_running(env):
    with TestClient(env()) as c1:
        c1.post("/api/v1/tts/launch")
        wait_state(c1, "running")
        # 同じ base_url を見る別の本アプリ（外で動いているものとして扱う）
        with TestClient(env()) as c2:
            r = c2.post("/api/v1/tts/launch")
            assert r.status_code == 200
            assert r.json()["state"] == "external" and r.json()["managed"] is False
            r = c2.delete("/api/v1/tts/launch")
            assert r.status_code == 409 and r.json()["error"]["code"] == "not_managed"
        c1.delete("/api/v1/tts/launch")
        wait_state(c1, "stopped")


def test_ready_timeout_fails(env):
    with TestClient(env(launch_env={"FAKE_NEVER_READY": "1"}, ready_timeout=1)) as c:
        c.post("/api/v1/tts/launch")
        s = wait_state(c, "failed")
        assert "応答しませんでした" in s["message"] and "fake server starting" in s["message"]
        assert not s["managed"]
        wait_for(lambda: not heartbeat_alive(env.work))


def _kill_orphan(work: Path) -> None:
    """親が異常終了すると孫が残る（偽サーバーを os._exit で落とすため）。後始末する。"""
    import subprocess

    pid = (work / "child.pid").read_text().strip()
    if sys.platform == "win32":
        subprocess.run(["taskkill", "/F", "/PID", pid], check=False, capture_output=True)
    else:
        subprocess.run(["kill", "-9", pid], check=False, capture_output=True)


def test_unexpected_exit_fails(env):
    with TestClient(env(launch_env={"FAKE_EXIT_AFTER": "0.5"})) as c:
        c.post("/api/v1/tts/launch")
        s = wait_state(c, "failed")
        assert "終了コード 3" in s["message"] and "fake server crashed" in s["message"]
        _kill_orphan(env.work)
        # 失敗のあとは再び起動できる
        assert c.post("/api/v1/tts/launch").status_code == 202
        wait_state(c, "failed")
        _kill_orphan(env.work)


def test_idle_stop(env):
    with TestClient(env(idle_stop_minutes=0.05)) as c:  # 3 秒
        c.post("/api/v1/tts/launch")
        wait_state(c, "running")
        wait_state(c, "stopped", timeout=15)
        assert not heartbeat_alive(env.work)


def test_idle_stop_waits_for_speech(env):
    with TestClient(env(launch_env={"FAKE_SPEECH_SECS": "5"}, idle_stop_minutes=0.05)) as c:
        c.post("/api/v1/tts/launch")
        wait_state(c, "running")
        r = c.post("/api/v1/tts/speech", json={"text": "a"})  # 5 秒かかる（3 秒の無通信を超える）
        assert r.status_code == 200
        assert state(c)["state"] == "running"  # 生成の完了の直後は止まらない
        wait_state(c, "stopped", timeout=15)


def test_bad_config_fails_with_message(env, tmp_path):
    with TestClient(env(command=[])) as c:
        r = c.post("/api/v1/tts/launch")
        assert r.json()["state"] == "failed" and "command" in r.json()["message"]
    with TestClient(env(cwd=str(tmp_path / "nothing"))) as c:
        r = c.post("/api/v1/tts/launch")
        assert r.json()["state"] == "failed" and "cwd" in r.json()["message"]
    with TestClient(env(command=["no-such-command-xyz"])) as c:
        r = c.post("/api/v1/tts/launch")
        assert r.json()["state"] == "failed" and "起動できませんでした" in r.json()["message"]


def test_lifespan_exit_stops_server(env):
    with TestClient(env()) as c:
        c.post("/api/v1/tts/launch")
        wait_state(c, "running")
        wait_for(lambda: heartbeat_alive(env.work))
        assert heartbeat_alive(env.work)
    assert not heartbeat_alive(env.work)
    with pytest.raises(OSError):
        socket.create_connection(("127.0.0.1", env.port), timeout=1).close()


def test_stop_on_exit_false_leaves_server(env):
    with TestClient(env(stop_on_exit=False)) as c:
        c.post("/api/v1/tts/launch")
        wait_state(c, "running")
        wait_for(lambda: heartbeat_alive(env.work))
    try:
        assert heartbeat_alive(env.work)
    finally:
        # 後始末（残したものを止める）
        _kill_by_port(env.port)


def _kill_by_port(port: int) -> None:
    import subprocess

    if sys.platform == "win32":
        out = subprocess.run(["netstat", "-ano", "-p", "tcp"], check=False, capture_output=True, text=True).stdout
        for ln in out.splitlines():
            if f"127.0.0.1:{port} " in ln and "LISTENING" in ln:
                subprocess.run(["taskkill", "/F", "/T", "/PID", ln.split()[-1]], check=False, capture_output=True)
    else:
        subprocess.run(["fuser", "-k", f"{port}/tcp"], check=False, capture_output=True)


def test_autostart(env):
    with TestClient(env(autostart=True)) as c:
        assert state(c)["state"] in ("starting", "running")
        wait_state(c, "running")


def test_child_environ_drops_hf_home_set_by_app(monkeypatch):
    from irodori_annotator import config

    monkeypatch.setenv("HF_HOME", "x")
    monkeypatch.setattr(config, "_hf_home_set_by_app", True)
    assert "HF_HOME" not in config.child_environ()
    monkeypatch.setattr(config, "_hf_home_set_by_app", False)  # ユーザー自身が設定したものは引き継ぐ
    assert config.child_environ()["HF_HOME"] == "x"
