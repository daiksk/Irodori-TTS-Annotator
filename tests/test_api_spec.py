from fastapi.testclient import TestClient

from irodori_annotator.api.app import create_app
from irodori_annotator.config import Settings


def test_spec(client):
    r = client.get("/api/v1/spec")
    assert r.status_code == 200
    body = r.json()
    assert body["id"] == "irodori-v5"
    assert len(body["dictionary_version"]) == 12
    assert [t["name"] for t in body["scoped_tags"]][:2] == ["soft", "whisper"]
    assert body["limits"]["text_tokens"] == 1024


def test_descriptions_gzip_and_etag(client):
    r = client.get("/api/v1/spec/descriptions", headers={"Accept-Encoding": "gzip"})
    assert r.status_code == 200
    assert r.headers["content-encoding"] == "gzip"
    body = r.json()
    assert body["columns"] == ["tag", "tier", "kind", "category", "ja"]
    assert len(body["rows"]) > 10000
    assert body["rows"][0][0] == "abrupt"
    etag = r.headers["etag"]
    assert etag.strip('"') == client.get("/api/v1/spec").json()["dictionary_version"]

    r2 = client.get("/api/v1/spec/descriptions", headers={"If-None-Match": etag})
    assert r2.status_code == 304 and r2.content == b""
    r3 = client.get("/api/v1/spec/descriptions", headers={"If-None-Match": f"W/{etag}, \"x\""})
    assert r3.status_code == 304
    r4 = client.get("/api/v1/spec/descriptions", headers={"If-None-Match": '"other"'})
    assert r4.status_code == 200


def test_descriptions_identity(client):
    r = client.get("/api/v1/spec/descriptions", headers={"Accept-Encoding": "identity"})
    assert "content-encoding" not in r.headers
    assert r.json()["columns"][0] == "tag"


def test_spec_etag_304(client):
    r = client.get("/api/v1/spec")
    assert client.get("/api/v1/spec", headers={"If-None-Match": r.headers["etag"]}).status_code == 304


def test_descriptions_fallback_without_dictionary(monkeypatch, tmp_path):
    from irodori_annotator.api import spec_routes

    monkeypatch.setattr(spec_routes, "dictionary_path", lambda *_a, **_k: tmp_path / "none.jsonl")
    c = TestClient(create_app(Settings(), web_dist=tmp_path))
    rows = c.get("/api/v1/spec/descriptions").json()["rows"]
    assert len(rows) > 10000
    assert all(r[4] == "" for r in rows[:50])
    assert {r[2] for r in rows} <= {"delivery", "event", "pause"}


def test_descriptions_use_dictionary(monkeypatch, tmp_path):
    from irodori_annotator.api import spec_routes

    path = tmp_path / "dictionary.jsonl"
    path.write_text(
        '{"tag": "abrupt", "tier": 2, "ja": "テスト訳", "kind": "delivery", "category": "voice", "status": "ok"}\n',
        encoding="utf-8",
    )
    monkeypatch.setattr(spec_routes, "dictionary_path", lambda *_a, **_k: path)
    c = TestClient(create_app(Settings(), web_dist=tmp_path))
    assert c.get("/api/v1/spec/descriptions").json()["rows"] == [["abrupt", 2, "delivery", "voice", "テスト訳"]]


def test_suggest_without_dictionary(monkeypatch, tmp_path):
    from irodori_annotator.retrieval import service as svc

    monkeypatch.setattr(svc, "dictionary_path", lambda *_a, **_k: tmp_path / "dictionary.jsonl")
    c = TestClient(create_app(Settings(), web_dist=tmp_path))
    status = c.get("/api/v1/suggest/status").json()
    assert status["state"] == "unavailable" and "dict build" in status["message"]
    body = c.post("/api/v1/suggest", json={"query": "恥ずかしそうに"}).json()
    assert body["combined"] == [] and body["clauses"][0]["candidates"] == []
