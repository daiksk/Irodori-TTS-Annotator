"""本家 Irodori-TTS のファイルの取得（specs/fetch.py）。通信はしない。"""

from __future__ import annotations

import hashlib
import shutil
from pathlib import Path

import httpx
import pytest

from irodori_annotator.config import REPO_ROOT
from irodori_annotator.specs import load_spec
from irodori_annotator.specs.fetch import (
    MissingSourceError,
    SourceMismatchError,
    fetch_sources,
    missing_sources,
)

CSV = b"tag,tier\ncalm,1\nsoft breathy sigh,2\n"
EXAMPLES = b"# Tag examples\n"


def make_pack(tmp_path: Path, csv_sha: str | None = None) -> Path:
    pack = tmp_path / "specs" / "irodori-v5"
    pack.mkdir(parents=True)
    text = (REPO_ROOT / "specs" / "irodori-v5" / "spec.yaml").read_text(encoding="utf-8")
    text = text.replace(
        "ae64b4fc5737c9a07749a483f36bcc0bd7d147924135114c5c9f17722eb1e2ea",
        csv_sha or hashlib.sha256(CSV).hexdigest(),
    ).replace(
        "8bfe5870b0fd21a79076bb5974517b25600cbac3b53941961c3cf8a9bb3e19a7", hashlib.sha256(EXAMPLES).hexdigest()
    )
    (pack / "spec.yaml").write_text(text, encoding="utf-8")
    return pack


def fake_client(seen: list[str]) -> httpx.Client:
    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        body = CSV if request.url.path.endswith("tags.csv") else EXAMPLES
        return httpx.Response(200, content=body)

    return httpx.Client(transport=httpx.MockTransport(handler))


def test_fetch_from_pinned_commit(tmp_path):
    pack = make_pack(tmp_path)
    assert {p.name for p in missing_sources("irodori-v5", tmp_path)} == {"tags.csv", "tag_examples.md"}
    seen: list[str] = []
    got = fetch_sources("irodori-v5", root=tmp_path, client=fake_client(seen), say=lambda m: None)
    assert {p.name for p in got} == {"tags.csv", "tag_examples.md"}
    assert seen == [
        "https://raw.githubusercontent.com/Aratako/Irodori-TTS/8761685dfca6fa5fd56a4f1db0316f8254a4ee6a/docs/tags.csv",
        "https://raw.githubusercontent.com/Aratako/Irodori-TTS/8761685dfca6fa5fd56a4f1db0316f8254a4ee6a/docs/tag_examples.md",
    ]
    assert (pack / "tags.csv").read_bytes() == CSV
    assert missing_sources("irodori-v5", tmp_path) == []
    assert [t.tag for t in load_spec("irodori-v5", tmp_path).tags] == ["calm", "soft breathy sigh"]
    # 取得済みなら送らない。force なら取り直す
    assert fetch_sources("irodori-v5", root=tmp_path, client=fake_client(seen), say=lambda m: None) == []
    assert len(fetch_sources("irodori-v5", root=tmp_path, client=fake_client(seen), force=True, say=lambda m: None)) == 2


def test_sha256_mismatch_keeps_nothing(tmp_path):
    pack = make_pack(tmp_path, csv_sha="f" * 64)
    with pytest.raises(SourceMismatchError, match="tags.csv"):
        fetch_sources("irodori-v5", root=tmp_path, client=fake_client([]), say=lambda m: None)
    assert not (pack / "tags.csv").exists() and not list(pack.glob("*.part"))


def test_missing_tags_csv_is_explained(tmp_path):
    make_pack(tmp_path)
    with pytest.raises(MissingSourceError, match="spec fetch"):
        load_spec("irodori-v5", tmp_path)


def test_real_files_match_spec(tmp_path):
    """手元に取得済みの本家のファイルが spec.yaml の sha256 と一致する。"""
    real = REPO_ROOT / "specs" / "irodori-v5"
    for name in ["tags.csv", "tag_examples.md"]:
        assert (real / name).is_file()
    pack = tmp_path / "specs" / "irodori-v5"
    shutil.copytree(real, pack, ignore=shutil.ignore_patterns("index", "dictionary*.jsonl"))
    assert missing_sources("irodori-v5", tmp_path) == []
    assert fetch_sources("irodori-v5", root=tmp_path, client=fake_client([]), say=lambda m: None) == []
