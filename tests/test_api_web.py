from fastapi.testclient import TestClient

from irodori_annotator.api.app import create_app
from irodori_annotator.config import Settings


def test_root_serves_index_when_built(client):
    r = client.get("/")
    assert r.status_code == 200 and "SPA" in r.text


def test_static_asset_and_spa_fallback(client):
    assert client.get("/assets/app.js").text == "console.log(1)"
    r = client.get("/some/route")
    assert r.status_code == 200 and "SPA" in r.text


def test_path_traversal_falls_back_to_index(client):
    r = client.get("/..%2f..%2fpyproject.toml")
    assert r.status_code == 200 and "SPA" in r.text


def test_unknown_api_is_json_404(client):
    r = client.get("/api/v1/nothing")
    assert r.status_code == 404 and r.json()["error"]["code"] == "not_found"
    r = client.post("/api/v1/nothing", json={})  # GET 専用の受け皿に当たる
    assert r.status_code == 405 and r.json()["error"]["code"] == "method_not_allowed"


def test_wrong_method_on_known_api_is_json_error(client):
    r = client.get("/api/v1/tokens/count")
    assert r.status_code == 404 and r.json()["error"]["code"] == "not_found"


def test_root_guidance_without_dist(tmp_path):
    c = TestClient(create_app(Settings(), web_dist=tmp_path / "missing"))
    r = c.get("/")
    assert r.status_code == 200 and "npm run build" in r.text
    assert c.get("/other").status_code == 404
    assert c.get("/api/v1/health").status_code == 200
