import io
import json
import struct
import wave

import pytest
from fastapi.testclient import TestClient

from irodori_annotator.api.app import create_app
from irodori_annotator.config import Settings, StorageSettings

D = "/api/v1/documents"


def make_wav(seconds: float = 0.5, rate: int = 8000) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(struct.pack("<h", 0) * int(rate * seconds))
    return buf.getvalue()


@pytest.fixture
def storage_dir(tmp_path):
    return tmp_path / "data" / "documents"


@pytest.fixture
def client(tmp_path, storage_dir, web_dist):
    settings = Settings(
        storage=StorageSettings(dir=str(storage_dir)),
    )
    return TestClient(create_app(settings, web_dist=web_dist))


def new_doc(client, **body):
    r = client.post(D, json=body)
    assert r.status_code == 201, r.text
    return r.json()


def add_take(client, doc_id, meta=None, audio=None):
    return client.post(
        f"{D}/{doc_id}/takes",
        files={"audio": ("a.wav", audio if audio is not None else make_wav(), "audio/wav")},
        data={"meta": json.dumps(meta or {})},
    )


def test_create_list_get(client):
    assert client.get(D).json() == {"documents": []}
    doc = new_doc(client, title="一つ目", text="こんにちは", settings={"seed": 1})
    assert doc["revision"] == 1 and len(doc["id"]) == 12
    assert doc["settings"] == {"seed": 1}
    default = new_doc(client)
    assert default["title"] == "無題" and default["text"] == ""
    listed = client.get(D).json()["documents"]
    assert [d["id"] for d in listed] == [default["id"], doc["id"]]  # 更新の新しい順
    assert listed[1]["chars"] == 5 and listed[1]["takes"] == 0
    assert client.get(f"{D}/{doc['id']}").json() == doc


def test_put_increments_revision_and_keeps_omitted(client):
    doc = new_doc(client, title="T", settings={"a": 1})
    r = client.put(f"{D}/{doc['id']}", json={"text": "本文", "base_revision": 1})
    assert r.status_code == 200
    body = r.json()
    assert body["revision"] == 2 and body["text"] == "本文"
    assert body["title"] == "T" and body["settings"] == {"a": 1}
    r = client.put(f"{D}/{doc['id']}", json={"title": "新", "text": "x", "settings": {}, "base_revision": 2})
    assert r.json()["title"] == "新" and r.json()["settings"] == {}


def test_put_conflict_returns_current(client):
    doc = new_doc(client)
    client.put(f"{D}/{doc['id']}", json={"text": "先に保存", "base_revision": 1})
    r = client.put(f"{D}/{doc['id']}", json={"text": "後から", "base_revision": 1})
    assert r.status_code == 409
    err = r.json()["error"]
    assert err["code"] == "conflict" and err["current"]["text"] == "先に保存" and err["current"]["revision"] == 2
    assert client.get(f"{D}/{doc['id']}").json()["text"] == "先に保存"


def test_limits(client):
    doc = new_doc(client)
    r = client.put(f"{D}/{doc['id']}", json={"text": "あ" * 20_001, "base_revision": 1})
    assert r.status_code == 400
    r = client.put(f"{D}/{doc['id']}", json={"text": "あ" * 20_000, "base_revision": 1})
    assert r.status_code == 200
    big = {"x": "a" * (64 * 1024)}
    assert client.post(D, json={"settings": big}).status_code == 400
    assert client.put(f"{D}/{doc['id']}", json={"text": "", "settings": big, "base_revision": 2}).status_code == 400
    assert client.post(D, json={"settings": {"x": "a" * 60_000}}).status_code == 201


def test_delete_moves_to_trash(client, storage_dir):
    doc = new_doc(client)
    assert client.delete(f"{D}/{doc['id']}").status_code == 204
    assert client.get(f"{D}/{doc['id']}").status_code == 404
    assert not (storage_dir / doc["id"]).exists()
    trashed = list((storage_dir.parent / "trash").iterdir())
    assert len(trashed) == 1 and trashed[0].name.startswith(doc["id"] + "_")
    assert (trashed[0] / "document.json").is_file()
    assert client.delete(f"{D}/{doc['id']}").status_code == 404


@pytest.mark.parametrize("bad", ["abc", "ABCDEF123456", "0123456789ab0", "0123456789a", "zzzzzzzzzzzz", "..%5c..", "a.b"])
def test_invalid_ids_are_404(client, bad):
    assert client.get(f"{D}/{bad}").status_code == 404
    assert client.put(f"{D}/{bad}", json={"text": "", "base_revision": 1}).status_code == 404
    assert client.delete(f"{D}/{bad}").status_code == 404
    assert client.get(f"{D}/{bad}/takes").status_code == 404
    assert add_take(client, bad).status_code == 404


def test_invalid_take_id_is_404(client):
    doc = new_doc(client)
    for bad in ["x", "0123456789ab0", "..%5c..", "a.b"]:
        assert client.get(f"{D}/{doc['id']}/takes/{bad}/audio").status_code == 404
        assert client.patch(f"{D}/{doc['id']}/takes/{bad}", json={"starred": True}).status_code == 404
        assert client.delete(f"{D}/{doc['id']}/takes/{bad}").status_code == 404
    assert client.get(f"{D}/{doc['id']}/takes/0123456789ab/audio").status_code == 404


def test_take_lifecycle(client, storage_dir):
    doc = new_doc(client)
    meta = {
        "target": "selection", "text": "[笑い]こんにちは", "carried": "前の文脈", "seed": 7,
        "speaker": {"type": "voice", "id": "v1"}, "speed": 1.1, "streamed": True,
        "id": "evil", "duration": 999, "unknown": "捨てる",
    }
    r = add_take(client, doc["id"], meta, make_wav(0.5, 8000))
    assert r.status_code == 201, r.text
    take = r.json()
    assert take["id"] != "evil" and len(take["id"]) == 12
    assert take["duration"] == pytest.approx(0.5, abs=0.01)
    assert "unknown" not in take and take["seed"] == 7 and take["target"] == "selection"
    assert take["starred"] is False and take["note"] == "" and take["style_caption"] is None
    assert take["created_at"]

    second = add_take(client, doc["id"]).json()
    assert second["target"] == "whole" and second["speaker"] == {"type": "default"}
    takes = client.get(f"{D}/{doc['id']}/takes").json()["takes"]
    assert [t["id"] for t in takes] == [second["id"], take["id"]]  # 新しい順
    assert client.get(D).json()["documents"][0]["takes"] == 2

    a = client.get(f"{D}/{doc['id']}/takes/{take['id']}/audio")
    assert a.status_code == 200 and a.headers["content-type"] == "audio/wav"
    assert a.content == make_wav(0.5, 8000)

    r = client.patch(f"{D}/{doc['id']}/takes/{take['id']}", json={"starred": True})
    assert r.json()["starred"] is True and r.json()["note"] == ""
    r = client.patch(f"{D}/{doc['id']}/takes/{take['id']}", json={"note": "良い"})
    assert r.json()["starred"] is True and r.json()["note"] == "良い"
    assert client.get(f"{D}/{doc['id']}/takes").json()["takes"][1]["note"] == "良い"

    assert client.delete(f"{D}/{doc['id']}/takes/{take['id']}").status_code == 204
    assert not (storage_dir / doc["id"] / "takes" / f"{take['id']}.wav").exists()
    assert client.get(f"{D}/{doc['id']}/takes/{take['id']}/audio").status_code == 404
    assert client.delete(f"{D}/{doc['id']}/takes/{take['id']}").status_code == 404
    assert [t["id"] for t in client.get(f"{D}/{doc['id']}/takes").json()["takes"]] == [second["id"]]


def test_take_rejects_bad_audio_and_meta(client, storage_dir):
    doc = new_doc(client)
    assert add_take(client, doc["id"], audio=b"not a wav at all").status_code == 400
    assert add_take(client, doc["id"], audio=b"RIFF\x00\x00\x00\x00WAVEjunk").status_code == 400
    assert add_take(client, doc["id"], audio=b"").status_code == 400
    r = client.post(f"{D}/{doc['id']}/takes", data={"meta": "{}"})
    assert r.status_code == 400
    for bad_meta in ["{", "[]", '{"target": "nope"}', '{"seed": "abc"}']:
        r = add_take_raw(client, doc["id"], bad_meta)
        assert r.status_code == 400, bad_meta
    assert client.get(f"{D}/{doc['id']}/takes").json()["takes"] == []
    assert not list((storage_dir / doc["id"] / "takes").glob("*.wav")) if (storage_dir / doc["id"] / "takes").exists() else True


def add_take_raw(client, doc_id, meta_text):
    return client.post(
        f"{D}/{doc_id}/takes", files={"audio": ("a.wav", make_wav(), "audio/wav")}, data={"meta": meta_text}
    )


def test_take_size_limit(client):
    doc = new_doc(client)
    ok = make_wav(0.1)
    # 50 MiB ちょうどは通り、1 バイト超えると 413
    limit = 50 * 1024 * 1024
    r = add_take(client, doc["id"], audio=ok + b"\x00" * (limit - len(ok)))
    assert r.status_code == 201
    r = add_take(client, doc["id"], audio=ok + b"\x00" * (limit - len(ok) + 1))
    assert r.status_code == 413 and r.json()["error"]["code"] == "too_large"


def test_streamed_wav_header_with_oversized_length(client):
    """ストリーム出力の WAV は見出しの長さが実データより大きいことがある。実データの長さで計算する。"""
    wav = bytearray(make_wav(1.0, 8000))
    wav[40:44] = struct.pack("<I", 0xFFFFFFFF)
    doc = new_doc(client)
    r = add_take(client, doc["id"], audio=bytes(wav))
    assert r.status_code == 201
    assert r.json()["duration"] == pytest.approx(1.0, abs=0.01)


def test_concurrent_puts_serialize(tmp_path, storage_dir, web_dist):
    """同じ revision で同時に保存しても、成功は 1 件だけで残りは 409。"""
    import concurrent.futures as cf

    s = Settings(storage=StorageSettings(dir=str(storage_dir)))
    # with を使い、全要求が 1 つのイベントループ（本番と同じ）で動くようにする
    with TestClient(create_app(s, web_dist=web_dist)) as client:
        doc = new_doc(client)

        def save(i):
            return client.put(f"{D}/{doc['id']}", json={"text": f"v{i}", "base_revision": 1}).status_code

        with cf.ThreadPoolExecutor(8) as ex:
            codes = list(ex.map(save, range(8)))
        assert sorted(codes) == [200] + [409] * 7
        assert client.get(f"{D}/{doc['id']}").json()["revision"] == 2


def test_documents_persist_across_apps(tmp_path, storage_dir, web_dist):
    s = Settings(storage=StorageSettings(dir=str(storage_dir)))
    c1 = TestClient(create_app(s, web_dist=web_dist))
    doc = new_doc(c1, title="残る")
    add_take(c1, doc["id"], {"note": "n"})
    c2 = TestClient(create_app(s, web_dist=web_dist))
    assert c2.get(f"{D}/{doc['id']}").json()["title"] == "残る"
    assert c2.get(f"{D}/{doc['id']}/takes").json()["takes"][0]["note"] == "n"


def test_store_rejects_traversal_directly(tmp_path):
    from irodori_annotator.storage import DocNotFound, DocumentStore, TakeNotFound

    store = DocumentStore(tmp_path / "documents")
    (tmp_path / "secret").mkdir()
    (tmp_path / "secret" / "document.json").write_text("{}", encoding="utf-8")
    for bad in ["..", "../secret", "/etc", "..\\secret", ""]:
        with pytest.raises(DocNotFound):
            store.get(bad)
        with pytest.raises(DocNotFound):
            store.delete(bad)
    doc = store.create("t", "", {})
    with pytest.raises(TakeNotFound):
        store.audio_path(doc["id"], "../../document")
