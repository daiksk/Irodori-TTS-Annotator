import json

import httpx
import respx
from fastapi.testclient import TestClient

from irodori_annotator.api.app import create_app
from irodori_annotator.api.tts import SpeechRequest, build_upstream_payload, relay_sse
from irodori_annotator.config import Settings

BASE = "http://127.0.0.1:8088"
SPEECH = f"{BASE}/v1/audio/speech"


def _req(**kw):
    return SpeechRequest.model_validate({"text": "[calm]こんにちは。", **kw})


def test_payload_default_speaker_omits_unset():
    p = build_upstream_payload(_req(), stream=False)
    assert p == {"model": "irodori-tts", "input": "[calm]こんにちは。", "response_format": "wav"}


def test_payload_voice_speaker():
    p = build_upstream_payload(
        _req(speaker={"type": "voice", "id": "alice"}, style_caption="落ち着いて", seed=1234,
             cfg_scale_tag=5.0, num_steps=40, speed=1.2),
        stream=False,
    )
    assert p["voice"] == "alice"
    assert p["irodori"] == {"style_caption": "落ち着いて", "seed": 1234, "cfg_scale_tag": 5.0, "num_steps": 40}
    assert p["speed"] == 1.2 and "stream_format" not in p


def test_payload_caption_speaker_has_no_voice():
    p = build_upstream_payload(_req(speaker={"type": "caption", "voice_caption": "若い女性"}, seed=0), stream=True)
    assert "voice" not in p
    assert p["irodori"] == {"voice_caption": "若い女性", "seed": 0}  # seed=0 は「省略」ではない
    assert p["stream_format"] == "sse"


@respx.mock
def test_speech_non_stream_returns_wav_and_seed(client):
    route = respx.post(SPEECH).mock(
        return_value=httpx.Response(200, content=b"RIFFwav", headers={"X-Irodori-Seed": "777"})
    )
    r = client.post("/api/v1/tts/speech", json={"text": "こんにちは", "speaker": {"type": "voice", "id": "alice"}})
    assert r.status_code == 200
    assert r.headers["content-type"] == "audio/wav" and r.content == b"RIFFwav"
    assert r.headers["x-irodori-seed"] == "777"
    sent = json.loads(route.calls[0].request.content)
    assert sent == {"model": "irodori-tts", "input": "こんにちは", "response_format": "wav", "voice": "alice"}


@respx.mock
def test_speech_without_seed_header(client):
    respx.post(SPEECH).mock(return_value=httpx.Response(200, content=b"x"))
    r = client.post("/api/v1/tts/speech", json={"text": "a"})
    assert "x-irodori-seed" not in r.headers


def test_speech_validation(client):
    r = client.post("/api/v1/tts/speech", json={"text": "  "})
    assert r.status_code == 400 and r.json()["error"]["code"] == "empty_text"
    r = client.post("/api/v1/tts/speech", json={"text": "あ" * 4097})
    assert r.status_code == 413 and r.json()["error"]["code"] == "text_too_long"
    r = client.post("/api/v1/tts/speech", json={"text": "a", "speaker": {"type": "voice"}})
    assert r.status_code == 400 and r.json()["error"]["code"] == "invalid_request"


@respx.mock
def test_speech_api_key_header(web_dist, monkeypatch):
    monkeypatch.setenv("MY_TTS_KEY", "secret")
    s = Settings.model_validate({"tts": {"api_key_env": "MY_TTS_KEY"}})
    route = respx.post(SPEECH).mock(return_value=httpx.Response(200, content=b"x"))
    TestClient(create_app(s, web_dist=web_dist)).post("/api/v1/tts/speech", json={"text": "a"})
    assert route.calls[0].request.headers["authorization"] == "Bearer secret"


@respx.mock
def test_speech_error_mapping(client):
    respx.post(SPEECH).mock(side_effect=httpx.ConnectError("refused"))
    r = client.post("/api/v1/tts/speech", json={"text": "a"})
    assert r.status_code == 502 and r.json()["error"]["code"] == "tts_unreachable"

    respx.post(SPEECH).mock(side_effect=httpx.ReadTimeout("slow"))
    assert client.post("/api/v1/tts/speech", json={"text": "a"}).status_code == 502

    respx.post(SPEECH).mock(return_value=httpx.Response(503, json={"error": {"message": "loading"}}))
    r = client.post("/api/v1/tts/speech", json={"text": "a"})
    assert r.status_code == 503 and r.json()["error"]["code"] == "tts_busy" and "loading" in r.json()["error"]["message"]

    respx.post(SPEECH).mock(return_value=httpx.Response(400, json={"error": {"message": "text tokens 1200 > 1024"}}))
    r = client.post("/api/v1/tts/speech", json={"text": "a"})
    assert r.status_code == 400 and r.json()["error"]["code"] == "tts_rejected"
    assert "1200" in r.json()["error"]["message"]

    respx.post(SPEECH).mock(return_value=httpx.Response(422, json={"detail": "bad"}))
    assert client.post("/api/v1/tts/speech", json={"text": "a"}).json()["error"]["code"] == "tts_rejected"

    respx.post(SPEECH).mock(return_value=httpx.Response(500, text="boom"))
    r = client.post("/api/v1/tts/speech", json={"text": "a"})
    assert r.status_code == 502 and r.json()["error"]["code"] == "tts_error"


def _sse(event, data):
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"


@respx.mock
def test_speech_stream_relays_events(client):
    chunk0 = {"index": 0, "text": "最初", "audio_base64": "AAAA", "seed": 5}
    body = _sse("audio_chunk", chunk0) + _sse("audio_chunk", {**chunk0, "index": 1}) + _sse("done", {"chunks": 2})
    route = respx.post(SPEECH).mock(
        return_value=httpx.Response(200, content=body.encode(), headers={"content-type": "text/event-stream"})
    )
    r = client.post("/api/v1/tts/speech", json={"text": "a", "stream": True})
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
    assert r.text == body
    assert json.loads(route.calls[0].request.content)["stream_format"] == "sse"


@respx.mock
def test_speech_stream_upstream_error_event(client):
    body = _sse("audio_chunk", {"index": 0}) + _sse(
        "error", {"error": {"message": "queue timeout", "type": "server_error", "code": "synthesis_queue_timeout"}}
    ) + _sse("done", {"chunks": 1})
    respx.post(SPEECH).mock(return_value=httpx.Response(200, content=body.encode()))
    r = client.post("/api/v1/tts/speech", json={"text": "a", "stream": True})
    events = r.text.strip().split("\n\n")
    assert len(events) == 2  # error のあとは流さない（done を出さない）
    assert events[1].startswith("event: error\n")
    assert json.loads(events[1].split("data: ", 1)[1]) == {"code": "synthesis_queue_timeout", "message": "queue timeout"}


@respx.mock
def test_speech_stream_http_error_is_json(client):
    respx.post(SPEECH).mock(return_value=httpx.Response(503, json={"error": {"message": "busy"}}))
    r = client.post("/api/v1/tts/speech", json={"text": "a", "stream": True})
    assert r.status_code == 503 and r.json()["error"]["code"] == "tts_busy"
    respx.post(SPEECH).mock(side_effect=httpx.ConnectError("x"))
    r = client.post("/api/v1/tts/speech", json={"text": "a", "stream": True})
    assert r.status_code == 502 and r.json()["error"]["code"] == "tts_unreachable"


class _Chunks(httpx.AsyncByteStream):
    def __init__(self, parts):
        self.parts = parts
        self.closed = False

    async def __aiter__(self):
        for p in self.parts:
            yield p

    async def aclose(self):
        self.closed = True


class _Broken(_Chunks):
    async def __aiter__(self):
        yield self.parts[0]
        raise httpx.ReadError("cut")


async def _open(stream):
    client = httpx.AsyncClient(transport=httpx.MockTransport(lambda req: httpx.Response(200, stream=stream)))
    resp = await client.send(client.build_request("POST", SPEECH), stream=True)
    return client, resp


async def test_relay_closes_upstream_when_browser_disconnects():
    stream = _Chunks([_sse("audio_chunk", {"index": 0}).encode(), _sse("audio_chunk", {"index": 1}).encode()])
    client, resp = await _open(stream)
    gen = relay_sse(client, resp, BASE)
    first = await gen.__anext__()
    assert first.startswith(b"event: audio_chunk")
    assert not stream.closed
    await gen.aclose()  # ブラウザが切れると Starlette がこうして閉じる
    assert stream.closed and client.is_closed


async def test_relay_activity_count_is_balanced_on_early_disconnect():
    """生成中の数は、生成器が動き始めてから増え、閉じられれば必ず戻る（動く前に閉じられたら増えない）。"""
    count = {"n": 0}

    def start():
        count["n"] += 1

    def done():
        count["n"] -= 1

    # 動き始める前に閉じられた
    client, resp = await _open(_Chunks([_sse("audio_chunk", {"index": 0}).encode()]))
    gen = relay_sse(client, resp, BASE, on_start=start, on_done=done)
    await gen.aclose()
    assert count["n"] == 0
    await resp.aclose()
    await client.aclose()

    # 1 つ流したところで切れた
    client, resp = await _open(_Chunks([_sse("audio_chunk", {"index": i}).encode() for i in range(3)]))
    gen = relay_sse(client, resp, BASE, on_start=start, on_done=done)
    await gen.__anext__()
    assert count["n"] == 1
    await gen.aclose()
    assert count["n"] == 0

    # 中継先が途中で壊れた
    client, resp = await _open(_Broken([_sse("audio_chunk", {"index": 0}).encode()]))
    _ = [b async for b in relay_sse(client, resp, BASE, on_start=start, on_done=done)]
    assert count["n"] == 0


async def test_relay_midstream_failure_becomes_error_event():
    stream = _Broken([_sse("audio_chunk", {"index": 0}).encode()])
    client, resp = await _open(stream)
    out = [b async for b in relay_sse(client, resp, BASE)]
    assert out[0].startswith(b"event: audio_chunk")
    assert out[-1].startswith(b"event: error") and b"tts_unreachable" in out[-1]
    assert stream.closed


async def test_relay_splits_events_across_network_chunks():
    raw = _sse("audio_chunk", {"index": 0}).encode()
    stream = _Chunks([raw[:10], raw[10:-1], raw[-1:], _sse("done", {"chunks": 1}).encode()])
    client, resp = await _open(stream)
    out = b"".join([b async for b in relay_sse(client, resp, BASE)])
    assert out == raw + _sse("done", {"chunks": 1}).encode()


@respx.mock
def test_status_reachable_and_not(client):
    respx.get(f"{BASE}/health").mock(return_value=httpx.Response(200, json={"status": "ok"}))
    assert client.get("/api/v1/tts/status").json() == {"reachable": True, "base_url": BASE}
    respx.get(f"{BASE}/health").mock(side_effect=httpx.ConnectError("refused"))
    j = client.get("/api/v1/tts/status").json()
    assert j["reachable"] is False and "接続できません" in j["message"]


@respx.mock
def test_voices(client):
    respx.get(f"{BASE}/v1/audio/voices").mock(
        return_value=httpx.Response(200, json={"object": "list", "data": [{"id": "alice"}, {"id": "bob"}]})
    )
    assert client.get("/api/v1/tts/voices").json()["voices"] == ["alice", "bob"]
    respx.get(f"{BASE}/v1/audio/voices").mock(side_effect=httpx.ConnectError("x"))
    r = client.get("/api/v1/tts/voices")
    assert r.status_code == 502 and r.json()["error"]["code"] == "tts_unreachable"


