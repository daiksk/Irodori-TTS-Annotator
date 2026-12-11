import json
import shutil
from pathlib import Path

import pytest

from irodori_annotator.config import Pricing
from irodori_annotator.dictionary.build import build_dictionary, estimate, make_batches
from irodori_annotator.llm.client import LLMResult
from irodori_annotator.specs import load_spec

REAL = Path(__file__).resolve().parents[1] / "specs" / "irodori-v5"
TAGS = ["shy", "soft inhale", "brief pause", "breathy", "sharp gasp", "calm narrative tone", "giggle"]


@pytest.fixture
def spec(tmp_path):
    pack = tmp_path / "specs" / "irodori-v5"
    (pack / "prompts").mkdir(parents=True)
    shutil.copy(REAL / "spec.yaml", pack / "spec.yaml")
    shutil.copy(REAL / "prompts" / "dictionary.md", pack / "prompts" / "dictionary.md")
    (pack / "tags.csv").write_text(
        "tag,tier\n" + "".join(f"{t},{i % 3 + 1}\n" for i, t in enumerate(TAGS)), encoding="utf-8"
    )
    with pytest.warns(UserWarning):  # sha256 不一致
        return load_spec("irodori-v5", root=tmp_path)


class FakeClient:
    def __init__(self, behavior=None):
        self.calls: list[list[str]] = []
        self.behavior = behavior or (lambda tags, n: None)

    async def complete_json(self, system, user, schema_name, schema):
        tags = json.loads(user.split("\n", 1)[1])
        self.calls.append(tags)
        special = self.behavior(tags, len(self.calls))
        if special is not None:
            return special
        return ok_result(tags)


def ok_result(tags, **override):
    items = [
        {"tag": t, "ja": f"訳:{t}", "ja_alt": ["別 ", "別", f"訳:{t}", "a", "b", "c"],
         "kind": "delivery", "category": "emotion"}
        for t in tags
    ]
    items = override.get("items", items)
    return LLMResult(content="{}", parsed={"items": items}, usage={"prompt_tokens": 100, "completion_tokens": 50})


def run(spec, client, tmp_path, **kw):
    import asyncio

    return asyncio.run(
        build_dictionary(spec, client, Pricing(), data_dir=tmp_path / "data", progress=lambda m: None, **kw)
    )


def read_rows(path):
    return [json.loads(x) for x in path.read_text(encoding="utf-8").splitlines()]


def test_normal(spec, tmp_path):
    client = FakeClient()
    res = run(spec, client, tmp_path, batch_size=3)
    assert res.complete and len(client.calls) == 3
    rows = read_rows(spec.dir / "dictionary.jsonl")
    assert [r["tag"] for r in rows] == TAGS
    assert rows[0]["ja_alt"] == ["別", "a", "b"]
    assert rows[0]["status"] == "ok" and set(rows[0]) == {"tag", "tier", "ja", "ja_alt", "kind", "category", "status"}
    assert res.totals.prompt_tokens == 300 and res.cost > 0


def test_retry_after_validation_failure(spec, tmp_path):
    def behavior(tags, n):
        if n == 1:
            return ok_result(tags[:-1])  # 件数不足
    client = FakeClient(behavior)
    res = run(spec, client, tmp_path, batch_size=100)
    assert res.complete and len(client.calls) == 2


def test_failure_recorded_and_resumable(spec, tmp_path):
    bad = FakeClient(lambda tags, n: LLMResult(error="http", error_detail="boom"))
    res = run(spec, bad, tmp_path, batch_size=100)
    assert not res.complete and res.remaining == len(TAGS) and len(bad.calls) == 2
    assert not (spec.dir / "dictionary.jsonl").exists()
    good = FakeClient()
    assert run(spec, good, tmp_path, batch_size=100).complete


def test_delivery_category_rules(spec, tmp_path):
    """話し方に音の分類（cry など）は許し、「間」の分類は other に直す。"""

    def behavior(tags, n):
        cats = ["cry", "pause"]
        items = [
            {"tag": t, "ja": "x", "ja_alt": [], "kind": "delivery", "category": cats[i % 2]}
            for i, t in enumerate(tags)
        ]
        return ok_result(tags, items=items)

    res = run(spec, FakeClient(behavior), tmp_path, batch_size=100)
    assert res.complete
    rows = read_rows(spec.dir / "dictionary.jsonl")
    assert [r["category"] for r in rows[:2]] == ["cry", "other"]


def test_refusal_split_and_refused(spec, tmp_path):
    spec.tags = spec.tags * 3  # 21 件にして分割を起こす（tag 重複を避けるため別名にする）
    for i, e in enumerate(spec.tags):
        e.tag = f"{TAGS[i % len(TAGS)]} {i}"
    target = spec.tags[0].tag

    def behavior(tags, n):
        if target in tags:
            return LLMResult(error="refusal", error_detail="no")
    client = FakeClient(behavior)
    res = run(spec, client, tmp_path, batch_size=100)
    assert res.complete
    rows = read_rows(spec.dir / "dictionary.jsonl")
    assert len(rows) == 21
    refused = [r for r in rows if r["status"] == "refused"]
    assert refused and all(r["ja"] == "" and r["ja_alt"] == [] for r in refused)
    assert rows[0]["tag"] == target and rows[0]["status"] == "refused"
    assert rows[0]["kind"] == "delivery"  # "shy 0" は語彙規則で delivery
    assert max(len(c) for c in client.calls[1:]) < 21


def test_resume_sends_nothing(spec, tmp_path):
    run(spec, FakeClient(), tmp_path, batch_size=3)
    again = FakeClient()
    res = run(spec, again, tmp_path, batch_size=3)
    assert res.complete and again.calls == []


def test_limit_writes_partial(spec, tmp_path):
    res = run(spec, FakeClient(), tmp_path, batch_size=100, limit=2)
    assert res.complete
    assert res.output_path == tmp_path / "data" / "dict_build" / "irodori-v5" / "dictionary.partial.jsonl"
    assert [r["tag"] for r in read_rows(res.output_path)] == TAGS[:2]
    assert not (spec.dir / "dictionary.jsonl").exists()


def test_dry_run_estimate(spec):
    est = estimate(spec, make_batches(TAGS, 3), Pricing())
    assert est["requests"] == 3 and est["output_tokens"] == 60 * len(TAGS)
    assert est["input_tokens"] > 0 and est["cost"] > 0


def test_cli_dry_run(capsys):
    from irodori_annotator.cli import main

    with pytest.raises(SystemExit) as e:
        main(["dict", "build", "--dry-run"])
    assert e.value.code == 0
    out = capsys.readouterr().out
    assert "リクエスト数: 175" in out
