from fastapi.testclient import TestClient

from irodori_annotator import __version__
from irodori_annotator.api.app import create_app
from irodori_annotator.config import Settings, load_settings


def test_health():
    client = TestClient(create_app(Settings()))
    r = client.get("/api/v1/health")
    assert r.status_code == 200
    assert r.json() == {"status": "ok", "version": __version__, "spec_pack": "irodori-v5"}


def test_load_settings_defaults(tmp_path):
    s = load_settings(tmp_path / "none.toml")
    p = s.llm.get_profile()
    assert s.server.port == 7880
    assert p.temperature is None and p.concurrency == 8
