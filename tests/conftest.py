from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from irodori_annotator.api import local_only
from irodori_annotator.api.app import create_app
from irodori_annotator.config import Settings


def pytest_configure(config):
    """--basetemp（data/pytest-tmp）の親を作る。pytest は親のないフォルダーを作れない（clone 直後は data/ がない）。"""
    basetemp = config.option.basetemp
    if basetemp:
        Path(basetemp).parent.mkdir(parents=True, exist_ok=True)
    # 本家 Irodori-TTS の tags.csv と tag_examples.md（リポジトリに含めない）。なければ取得する。
    from irodori_annotator.specs.fetch import ensure_sources

    ensure_sources("irodori-v5")


@pytest.fixture(autouse=True)
def _allow_testserver_host(monkeypatch):
    """TestClient の既定の Host（testserver）を、テストの間だけ通す（本番の既定には入れない）。"""
    monkeypatch.setattr(local_only, "LOCAL_HOSTNAMES", local_only.LOCAL_HOSTNAMES | {"testserver"})


@pytest.fixture
def web_dist(tmp_path):
    d = tmp_path / "dist"
    (d / "assets").mkdir(parents=True)
    (d / "index.html").write_text("<!doctype html><title>SPA</title>", encoding="utf-8")
    (d / "assets" / "app.js").write_text("console.log(1)", encoding="utf-8")
    return d


@pytest.fixture
def client(web_dist):
    return TestClient(create_app(Settings(), web_dist=web_dist))
