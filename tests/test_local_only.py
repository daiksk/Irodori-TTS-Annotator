import asyncio

import pytest
from fastapi.testclient import TestClient

from irodori_annotator.api.app import create_app
from irodori_annotator.api.local_only import LocalOnlyMiddleware, split_host
from irodori_annotator.config import Settings, StorageSettings


@pytest.fixture
def local(tmp_path, web_dist):
    return create_app(Settings(storage=StorageSettings(dir=str(tmp_path / "data" / "documents"))), web_dist=web_dist)


# ---- Host の検査 ----
@pytest.mark.parametrize("host", ["127.0.0.1", "127.0.0.1:7880", "localhost", "LOCALHOST:5173", "[::1]", "[::1]:7880"])
def test_local_accepts_loopback_hosts(local, host):
    r = TestClient(local).get("/api/v1/health", headers={"Host": host})
    assert r.status_code == 200


@pytest.mark.parametrize("host", ["evil.example", "evil.example:7880", "127.0.0.1.evil.example", "192.168.1.5:7880", ""])
def test_local_rejects_other_hosts(local, host):
    for path in ["/api/v1/health", "/"]:
        r = TestClient(local).get(path, headers={"Host": host})
        assert r.status_code == 403, (host, path)


# ---- Origin ----
def test_origin_checked_on_writes(local):
    c = TestClient(local, base_url="http://localhost:7880")
    ok = c.post("/api/v1/documents", json={}, headers={"Origin": "http://localhost:7880"})
    assert ok.status_code == 201
    assert c.post("/api/v1/documents", json={}).status_code == 201  # Origin なし（CLI など）は通す
    for origin in ["http://evil.example", "null", "http://localhost:9999", "http://127.0.0.1:7880"]:
        r = c.post("/api/v1/documents", json={}, headers={"Origin": origin})
        assert r.status_code == 403, origin
    # 読み取りは Origin を見ない
    assert c.get("/api/v1/documents", headers={"Origin": "http://evil.example"}).status_code == 200


def test_split_host():
    assert split_host("Example.COM:80") == "example.com"
    assert split_host("[::1]:7880") == "[::1]"
    assert split_host("127.0.0.1") == "127.0.0.1"


# ---- SSE：バッファしない ----
async def test_middleware_streams_without_buffering():
    first_sent = asyncio.Event()
    release = asyncio.Event()

    async def app(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"text/event-stream")]})
        await send({"type": "http.response.body", "body": b"data: 1\n\n", "more_body": True})
        await asyncio.wait_for(release.wait(), 5)  # 呼び出し側が 1 つ目を受け取るまで 2 つ目は出さない
        await send({"type": "http.response.body", "body": b"data: 2\n\n", "more_body": False})

    mw = LocalOnlyMiddleware(app)
    received: list[bytes] = []

    async def send(msg):
        if msg["type"] == "http.response.body" and msg.get("body"):
            received.append(msg["body"])
            if len(received) == 1:
                first_sent.set()
                release.set()

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    scope = {
        "type": "http", "method": "POST", "path": "/api/v1/autotag", "query_string": b"",
        "headers": [(b"host", b"127.0.0.1:7880")],
        "client": ("127.0.0.1", 5000),
    }
    await asyncio.wait_for(mw(scope, receive, send), 5)
    assert received == [b"data: 1\n\n", b"data: 2\n\n"] and first_sent.is_set()


def test_no_token_needed(local):
    assert TestClient(local).get("/api/v1/documents").status_code == 200
