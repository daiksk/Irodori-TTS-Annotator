"""tests/fixtures/markup/*.json の共通テストケース（docs/markup.md §5）。TypeScript 版と同じケースを読む。"""

import json
from pathlib import Path

import pytest

from irodori_annotator.markup import (
    apply_fixes,
    build_scopes,
    lint,
    parse_descriptions,
    plain_text,
    tag_kind,
    tokenize,
)
from irodori_annotator.specs import load_spec

FIXTURE_DIR = Path(__file__).parent / "fixtures" / "markup"
FILES = ["tokens", "scopes", "lint", "examples"]


def _cases():
    out = []
    for f in FILES:
        data = json.loads((FIXTURE_DIR / f"{f}.json").read_text(encoding="utf-8"))
        for c in data["cases"]:
            out.append(pytest.param(c, id=f"{f}:{c['name']}"))
    return out


@pytest.fixture(scope="module")
def spec():
    return load_spec("irodori-v5")


def test_fixture_count():
    total = sum(len(json.loads((FIXTURE_DIR / f"{f}.json").read_text(encoding="utf-8"))["cases"]) for f in FILES)
    assert total >= 80


@pytest.mark.parametrize("case", _cases())
def test_case(case, spec):
    text = case["input"]
    tokens = tokenize(text, spec)
    assert "".join(t.raw for t in tokens) == text
    # 位置が元の文字列と一致する
    assert all(text[t.start : t.end] == t.raw for t in tokens)

    if "tokens" in case:
        assert [[t.type, t.raw] for t in tokens] == case["tokens"]
    frees = [t for t in tokens if t.type == "free"]
    if "descriptions" in case:
        assert [[d.text for d in parse_descriptions(t)] for t in frees] == case["descriptions"]
    if "tag_kinds" in case:
        assert [tag_kind(t, spec) for t in frees] == case["tag_kinds"]
    if "scopes" in case:
        assert [[s.name, s.open, s.close, s.depth] for s in build_scopes(tokens).scopes] == case["scopes"]
    if "plain_text" in case:
        assert plain_text(text, spec) == case["plain_text"]

    if "diagnostics" in case or "fixed" in case:
        known = set(case["known"]) if "known" in case else None
        diags = lint(text, spec, (lambda d: d in known) if known is not None else None)
        if "diagnostics" in case:
            assert [[d.code, d.token_index] for d in diags] == case["diagnostics"]
        if "fixed" in case:
            assert apply_fixes(text, diags) == case["fixed"]
        else:
            assert not any(d.fix for d in diags)


def test_upstream_examples_parse_cleanly(spec):
    """本家の tag_examples.md（取得したもの）の用例は、どれも誤りなく解析できる。"""
    from irodori_annotator.autotag.prompt import parse_examples

    examples = [e for es in parse_examples((spec.dir / "tag_examples.md").read_text(encoding="utf-8")).values() for e in es]
    assert len(examples) >= 90
    for e in examples:
        tokens = tokenize(e.text, spec)
        assert "".join(t.raw for t in tokens) == e.text
        assert lint(e.text, spec) == [], e.what
