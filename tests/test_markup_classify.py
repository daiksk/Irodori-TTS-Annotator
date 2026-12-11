"""classify_description の期待値表。tests/fixtures/markup/classify.json（TypeScript 版と共通）。"""

import json
from pathlib import Path

import pytest

from irodori_annotator.specs import classify_description, load_spec

TABLE = [
    (c["input"], c["kind"], c["category"])
    for c in json.loads(
        (Path(__file__).parent / "fixtures" / "markup" / "classify.json").read_text(encoding="utf-8")
    )["cases"]
]


@pytest.fixture(scope="module")
def spec():
    return load_spec("irodori-v5")


@pytest.mark.parametrize(("desc", "kind", "category"), TABLE, ids=[repr(r[0]) for r in TABLE])
def test_classify(desc, kind, category, spec):
    assert classify_description(desc, spec) == (kind, category)
