"""声の登録（docs/api.md「声の登録」）。"""

from __future__ import annotations

import io
import json
import re
import wave

import httpx
import pytest
import respx
from fastapi.testclient import TestClient

from irodori_annotator.api.app import create_app
from irodori_annotator.api.errors import ApiError
from irodori_annotator.api.voices import check_voice_id
from irodori_annotator.config import Settings

BASE = "http://127.0.0.1:8088"
VOICES = f"{BASE}/v1/audio/voices"


def wav_bytes(seconds: float = 0.1) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(8000)
        w.writeframes(b"\x00\x00" * int(8000 * seconds))
    return buf.getvalue()


@pytest.fixture
def vclient(tmp_path, web_dist):
    s = Settings.model_validate({"storage": {
        "dir": str(tmp_path / "docs"), "voice_notes": str(tmp_path / "notes.json"),
    }})
    c = TestClient(create_app(s, web_dist=web_dist))
    c.notes_path = tmp_path / "notes.json"
    return c


def _upload(c, voice_id="alice", note="", replace=False, name="a.wav", data=b"RIFFxx"):
    form = {"voice_id": voice_id, "note": note}
    if replace:
        form["replace"] = "true"
    return c.post("/api/v1/tts/voices", data=form, files={"file": (name, data, "audio/wav")})


@pytest.mark.parametrize("vid", ["alice", "a-b_C9", "x" * 64])
def test_id_ok(vid):
    assert check_voice_id(vid) == vid


@pytest.mark.parametrize("vid", ["", "あいう", "a b", "a/b", "../x", "x" * 65, "none", "None", "null"])
def test_id_ng(vid):
    with pytest.raises(ApiError) as e:
        check_voice_id(vid)
    assert e.value.status == 400 and e.value.code == "invalid_voice_id"


@respx.mock
def test_post_uses_post_and_saves_note(vclient):
    route = respx.post(VOICES).mock(return_value=httpx.Response(201, json={"id": "alice"}))
    r = _upload(vclient, note="落ち着いた女性")
    assert r.status_code == 201
    j = r.json()
    assert j["id"] == "alice" and j["note"] == "落ち着いた女性" and j["source"] is None and j["registered_at"]
    body = route.calls[0].request.content
    assert b'name="voice_id"' in body and b"alice" in body and b'filename="alice.wav"' in body
    assert json.loads(vclient.notes_path.read_text(encoding="utf-8"))["alice"]["note"] == "落ち着いた女性"


@respx.mock
def test_replace_uses_put(vclient):
    put = respx.put(f"{VOICES}/alice").mock(return_value=httpx.Response(200, json={"id": "alice"}))
    post = respx.post(VOICES).mock(return_value=httpx.Response(201, json={}))
    assert _upload(vclient, replace=True).status_code == 201
    assert put.called and not post.called


@respx.mock
def test_replace_falls_back_to_post_when_missing(vclient):
    respx.put(f"{VOICES}/alice").mock(return_value=httpx.Response(404, json={"detail": "x"}))
    post = respx.post(VOICES).mock(return_value=httpx.Response(201, json={}))
    assert _upload(vclient, replace=True).status_code == 201
    assert post.called


@respx.mock
def test_409_voice_exists(vclient):
    respx.post(VOICES).mock(return_value=httpx.Response(409, json={"detail": "exists"}))
    r = _upload(vclient)
    assert r.status_code == 409 and r.json()["error"]["code"] == "voice_exists"
    assert not vclient.notes_path.exists()


@respx.mock
def test_400_invalid_audio_with_detail(vclient):
    respx.post(VOICES).mock(return_value=httpx.Response(400, json={"detail": "bad audio"}))
    r = _upload(vclient)
    e = r.json()["error"]
    assert r.status_code == 400 and e["code"] == "invalid_audio" and "bad audio" in e["message"]


@respx.mock
def test_502_unreachable(vclient):
    respx.post(VOICES).mock(side_effect=httpx.ConnectError("x"))
    r = _upload(vclient)
    assert r.status_code == 502 and r.json()["error"]["code"] == "tts_unreachable"


def test_local_validation_before_relay(vclient):
    assert _upload(vclient, voice_id="あ").json()["error"]["code"] == "invalid_voice_id"
    assert _upload(vclient, note="x" * 201).status_code == 400
    assert _upload(vclient, name="a.txt").json()["error"]["code"] == "invalid_audio"
    assert _upload(vclient, data=b"").json()["error"]["code"] == "invalid_audio"
    assert vclient.post("/api/v1/tts/voices", data={"voice_id": "a"}).status_code == 400


@respx.mock
def test_upload_keeps_extension(vclient):
    route = respx.post(VOICES).mock(return_value=httpx.Response(201, json={}))
    assert _upload(vclient, name="メモ 1.M4A").status_code == 201
    assert b'filename="alice.m4a"' in route.calls[0].request.content


@respx.mock
def test_list_merges_notes(vclient):
    respx.post(VOICES).mock(return_value=httpx.Response(201, json={}))
    _upload(vclient, note="メモ")
    respx.get(VOICES).mock(return_value=httpx.Response(200, json={"data": [{"id": "alice"}, {"id": "bob"}]}))
    j = vclient.get("/api/v1/tts/voices").json()
    assert j["voices"] == ["alice", "bob"]
    d = {x["id"]: x for x in j["details"]}
    assert d["alice"]["note"] == "メモ" and d["alice"]["registered_at"]
    assert d["bob"] == {"id": "bob", "name": "", "note": "", "source": None, "registered_at": None}


@respx.mock
def test_list_hides_notes_of_vanished_voices_but_keeps_file(vclient):
    respx.post(VOICES).mock(return_value=httpx.Response(201, json={}))
    _upload(vclient, note="メモ")
    respx.get(VOICES).mock(return_value=httpx.Response(200, json={"data": []}))
    assert vclient.get("/api/v1/tts/voices").json() == {"voices": [], "details": []}
    assert "alice" in json.loads(vclient.notes_path.read_text(encoding="utf-8"))


@respx.mock
def test_register_from_take(vclient):
    doc = vclient.post("/api/v1/documents", json={"title": "t", "text": "x"}).json()
    meta = {"text": "こんにちは" * 100, "seed": 42, "style_caption": "明るく",
            "speaker": {"type": "caption", "voice_caption": "落ち着いた女性"}}
    wav = wav_bytes()
    take = vclient.post(
        f"/api/v1/documents/{doc['id']}/takes",
        data={"meta": json.dumps(meta)}, files={"audio": ("t.wav", wav, "audio/wav")},
    ).json()
    route = respx.post(VOICES).mock(return_value=httpx.Response(201, json={}))
    r = vclient.post(
        f"/api/v1/documents/{doc['id']}/takes/{take['id']}/voice",
        json={"voice_id": "from_take", "note": "気に入った"},
    )
    assert r.status_code == 201
    j = r.json()
    assert j["source"] == {
        "doc_id": doc["id"], "take_id": take["id"], "voice_caption": "落ち着いた女性",
        "style_caption": "明るく", "seed": 42, "text": ("こんにちは" * 100)[:200],
    }
    body = route.calls[0].request.content
    assert wav in body and b'filename="from_take.wav"' in body
    assert vclient.post(
        f"/api/v1/documents/{doc['id']}/takes/{'0' * 12}/voice", json={"voice_id": "x"}
    ).status_code == 404
    assert vclient.post(
        f"/api/v1/documents/{doc['id']}/takes/{take['id']}/voice", json={"voice_id": "あ"}
    ).json()["error"]["code"] == "invalid_voice_id"


@respx.mock
def test_delete_removes_note(vclient):
    respx.post(VOICES).mock(return_value=httpx.Response(201, json={}))
    _upload(vclient, note="メモ")
    route = respx.delete(f"{VOICES}/alice").mock(return_value=httpx.Response(200, json={"deleted": True}))
    assert vclient.delete("/api/v1/tts/voices/alice").status_code == 204
    assert route.called
    assert "alice" not in json.loads(vclient.notes_path.read_text(encoding="utf-8"))


@respx.mock
def test_delete_404_not_deletable(vclient):
    respx.delete(f"{VOICES}/manual").mock(return_value=httpx.Response(404, json={"detail": "nf"}))
    r = vclient.delete("/api/v1/tts/voices/manual")
    assert r.status_code == 404 and r.json()["error"]["code"] == "voice_not_deletable"
    assert "voices フォルダー" in r.json()["error"]["message"]


@respx.mock
def test_delete_unreachable(vclient):
    respx.delete(f"{VOICES}/a").mock(side_effect=httpx.ConnectError("x"))
    assert vclient.delete("/api/v1/tts/voices/a").status_code == 502


def test_delete_folder_voice_with_japanese_name(vclient):
    # フォルダーに直接置かれた日本語名の声は、TTS サーバーに問い合わせずに案内を返す
    r = vclient.delete("/api/v1/tts/voices/ひなた")
    assert r.status_code == 404
    assert r.json()["error"]["code"] == "voice_not_deletable"


@respx.mock
def test_name_used_as_id_when_ascii(vclient):
    route = respx.post(VOICES).mock(return_value=httpx.Response(201, json={}))
    r = vclient.post("/api/v1/tts/voices", data={"name": "alice-2"}, files={"file": ("a.wav", b"RIFFxx", "audio/wav")})
    assert r.status_code == 201 and r.json()["id"] == "alice-2" and r.json()["name"] == "alice-2"
    assert b'filename="alice-2.wav"' in route.calls[0].request.content


@respx.mock
def test_japanese_name_gets_auto_id(vclient):
    respx.post(VOICES).mock(return_value=httpx.Response(201, json={}))
    r = vclient.post("/api/v1/tts/voices", data={"name": "ひなた", "note": "m"}, files={"file": ("a.wav", b"RIFFxx", "audio/wav")})
    j = r.json()
    assert r.status_code == 201 and re.fullmatch(r"voice_\d{8}_\d{4}", j["id"]) and j["name"] == "ひなた"
    respx.get(VOICES).mock(return_value=httpx.Response(200, json={"data": [{"id": j["id"]}]}))
    d = vclient.get("/api/v1/tts/voices").json()["details"][0]
    assert d["name"] == "ひなた" and d["note"] == "m"


@respx.mock
def test_explicit_id_wins_and_name_too_long(vclient):
    respx.post(VOICES).mock(return_value=httpx.Response(201, json={}))
    r = _upload(vclient, voice_id="x1")
    assert r.json()["id"] == "x1"
    form = {"name": "あ" * 41}
    r = vclient.post("/api/v1/tts/voices", data=form, files={"file": ("a.wav", b"RIFFxx", "audio/wav")})
    assert r.status_code == 400


@respx.mock
def test_take_register_with_name_only(vclient):
    doc = vclient.post("/api/v1/documents", json={"title": "t", "text": "x"}).json()
    take = vclient.post(
        f"/api/v1/documents/{doc['id']}/takes", data={"meta": "{}"}, files={"audio": ("t.wav", wav_bytes(), "audio/wav")},
    ).json()
    respx.post(VOICES).mock(return_value=httpx.Response(201, json={}))
    r = vclient.post(f"/api/v1/documents/{doc['id']}/takes/{take['id']}/voice", json={"name": "ゆうか"})
    assert r.status_code == 201 and r.json()["name"] == "ゆうか" and r.json()["id"].startswith("voice_")


@respx.mock
def test_patch_name_and_note_only_touches_notes(vclient):
    post = respx.post(VOICES).mock(return_value=httpx.Response(201, json={}))
    _upload(vclient, note="古いメモ")
    n_calls = len(respx.calls)
    r = vclient.patch("/api/v1/tts/voices/alice", json={"name": "新しい名前"})
    assert r.status_code == 200 and r.json()["name"] == "新しい名前" and r.json()["note"] == "古いメモ"
    r = vclient.patch("/api/v1/tts/voices/alice", json={"note": "新メモ"})
    assert r.json()["name"] == "新しい名前" and r.json()["note"] == "新メモ"
    assert len(respx.calls) == n_calls and post.call_count == 1
    assert vclient.patch("/api/v1/tts/voices/alice", json={"name": "あ" * 41}).status_code == 400
    r = vclient.patch("/api/v1/tts/voices/nobody", json={"name": "x"})
    assert r.status_code == 404 and r.json()["error"]["code"] == "voice_not_editable"
