from __future__ import annotations

import asyncio
import json

import pytest
from fastapi.testclient import TestClient

from irodori_annotator.api.app import create_app
from irodori_annotator.autotag.chunking import prepare, split_chunks
from irodori_annotator.autotag.prompt import PromptBuilder, parse_examples
from irodori_annotator.autotag.run import AutotagParams, ChunkTrace, run_autotag
from irodori_annotator.autotag.validate import TagError, normalize_tags, strip_artificial, validate_output
from irodori_annotator.config import AutotagSettings, LLMProfile, Settings
from irodori_annotator.llm.client import LLMResult
from irodori_annotator.markup import plain_text
from irodori_annotator.specs import load_spec

SPEC = load_spec("irodori-v5")


def plain(s: str) -> str:
    return plain_text(s, SPEC)


def depth_ok(chunks) -> list[bool]:
    return [not (c.prefix or c.suffix) for c in chunks]


# ---------------------------------------------------------------- 分割
def test_short_text_single_chunk():
    cs = split_chunks("こんにちは。[pause]さようなら。", SPEC)
    assert len(cs) == 1 and cs[0].source == "こんにちは。[pause]さようなら。"


SENT = "あいうえお。"  # 6 文字


@pytest.mark.parametrize("keep", [True, False])
def test_chunks_concatenate_to_text(keep):
    text = "<soft>" + SENT * 100 + "</soft>\n" + "かきくけこ！[pause]" * 60 + "\n\n" + ("さしすせそ、" * 40 + "。")
    cs = split_chunks(text, SPEC, keep=keep)
    assert len(cs) > 1
    assert "".join(c.source for c in cs) == text
    assert [c.index for c in cs] == list(range(len(cs)))
    for c in cs[:-1]:
        assert len(plain(c.source)) <= 600


def test_tag_after_sentence_goes_to_next_chunk_and_not_split_inside_tag():
    text = SENT * 100 + "[soft inhalation]" + SENT * 30
    cs = split_chunks(text, SPEC)
    assert len(cs) == 2
    assert cs[1].source.startswith("[soft inhalation]")
    assert cs[0].source.endswith("。")


def test_close_tag_after_sentence_stays_with_previous_chunk():
    text = "<soft>" + SENT * 100 + "</soft>" + SENT * 30
    cs = split_chunks(text, SPEC)
    assert cs[0].source.endswith("</soft>")
    assert not cs[0].suffix and not cs[1].prefix


def test_prefers_paragraph_break():
    text = SENT * 55 + "\n" + SENT * 25 + SENT * 40  # 330 字の所に改行、その後に文の切れ目が続く
    cs = split_chunks(text, SPEC)
    assert cs[0].source.endswith("\n")


def test_stays_outside_scope_by_extending_to_hard_max():
    text = SENT * 20 + "<slow>" + "ゆっくり。" * 140 + "</slow>" + SENT * 10  # 区間は 700 字
    cs = split_chunks(text, SPEC)
    assert all(not (c.prefix or c.suffix) for c in cs)
    assert cs[0].source.endswith("</slow>") or len(cs) == 1


def test_artificial_tags_when_scope_is_too_long():
    text = "<slow>" + "ゆっくり。" * 400 + "</slow>"  # 2000 字の区間
    cs = split_chunks(text, SPEC)
    assert len(cs) >= 3
    assert cs[0].prefix == "" and cs[0].suffix == "</slow>"
    assert cs[1].prefix == "<slow>" and cs[1].suffix == "</slow>"
    assert cs[-1].prefix == "<slow>" and cs[-1].suffix == ""
    assert "".join(c.source for c in cs) == text
    p = prepare(cs[1], SPEC, True)
    assert p.sent.startswith("<slow>") and p.sent.endswith("</slow>")


def test_nested_artificial_tags_order():
    text = "<soft>" + "<slow>" + "ゆっくり。" * 400 + "</slow></soft>"
    cs = split_chunks(text, SPEC)
    assert cs[1].prefix == "<soft><slow>" and cs[1].suffix == "</slow></soft>"


def test_replace_ignores_tags_and_plans_original_source():
    text = "<soft>[calm]" + SENT * 100 + "</soft>"
    cs = split_chunks(text, SPEC, keep=False)
    assert all(not (c.prefix or c.suffix) for c in cs)
    assert "".join(c.source for c in cs) == text
    p = prepare(cs[0], SPEC, False)
    assert "[" not in p.sent and "<" not in p.sent


def test_prepare_keeps_edge_whitespace_out_of_the_sent_body():
    cs = split_chunks("\n  本文です。 \n", SPEC)
    p = prepare(cs[0], SPEC, True)
    assert (p.lead, p.inner, p.trail) == ("\n  ", "本文です。", " \n")


# ---------------------------------------------------------------- プロンプト
def test_parse_examples_sections():
    ex = parse_examples((SPEC.dir / "tag_examples.md").read_text(encoding="utf-8"))
    assert {"Basic shapes", "Scoped tags", "Long texts", "NSFW"} <= set(ex)
    assert sum(len(v) for v in ex.values()) >= 90
    assert all("[" in e.text or "<" in e.text for v in ex.values() for e in v)


@pytest.fixture(scope="module")
def builder():
    return PromptBuilder(SPEC)


@pytest.mark.parametrize("use", ["narration", "conversation", "acting", "intimate"])
def test_system_prompt_assembly(builder, use):
    s = builder.system("keep", "high", use)
    for ph in ("{existing_rule}", "{density_rule}", "{use_rule}", "{examples}", "{vocabulary}"):
        assert ph not in s
    assert "既存のタグは 1 つも消さず" in s and "多めに付ける" in s
    assert s.count("\n結果：") == len(builder.select_examples(use))
    assert 15 <= len(builder.select_examples(use)) <= 24
    assert "- breath：" in s and "- emotion：" in s
    assert builder.system("keep", "high", use) is s  # キャッシュ


def test_examples_format_and_exclusion(builder):
    exs = builder.select_examples("narration")
    first = exs[0]
    block = builder.format_examples("narration")
    assert f"本文：{plain(first.text)}\n結果：{first.text}" in block
    after = builder.select_examples("narration", frozenset({first.text}))
    assert first.text not in [e.text for e in after]
    assert first.text not in builder.system("keep", "normal", "narration", frozenset({first.text}))


def test_vocabulary_counts(builder):
    lines = builder.vocabulary().splitlines()
    cats = {ln.split("：")[0][2:]: len(ln.split("：")[1].split(", ")) for ln in lines}
    assert cats["emotion"] == 60 and cats["voice"] == 40 and cats["breath"] == 40
    assert cats["pause"] <= 8


# ---------------------------------------------------------------- 検証
def _prep(body: str, prefix: str = "", suffix: str = ""):
    from irodori_annotator.autotag.chunking import Prepared

    return Prepared("", body, "", prefix, suffix)


def v(raw: str, body: str, keep: bool = False, prefix: str = "", suffix: str = "") -> str:
    return validate_output(raw, _prep(body, prefix, suffix), SPEC, keep)


def code_of(raw: str, body: str, **kw) -> str:
    with pytest.raises(TagError) as ei:
        v(raw, body, **kw)
    return ei.value.code


def test_normalize_tags():
    assert normalize_tags("[ Calm ,  Measured   Narration ,]本文[ , ]<emphasis>ね</emphasis>", SPEC) == (
        "[calm, measured narration]本文<emphasis>ね</emphasis>"
    )


def test_valid_output_is_normalized_and_closed():
    assert v("[Calm]今日は<emphasis>晴れ。", "今日は晴れ。") == "[calm]今日は<emphasis>晴れ。</emphasis>"
    assert v("[pause]え<slow></slow>。", "え。") == "[pause]え。"  # 空の区間は外す


def test_text_changed_has_hint_with_context():
    with pytest.raises(TagError) as ei:
        v("[calm]今日わ晴れ。", "今日は晴れ。")
    assert ei.value.code == "text_changed"
    assert "今日は晴れ" in ei.value.hint and "今日わ晴れ" in ei.value.hint


def test_text_truncated_hint():
    with pytest.raises(TagError) as ei:
        v("[calm]今日は", "今日は晴れ。")
    assert "途中で終わって" in ei.value.hint


@pytest.mark.parametrize(
    "raw",
    ["[穏やかに]今日は晴れ。", "<shout>今日は</shout>晴れ。", "今日は晴れ。</soft>", "<soft>今日は晴れ。</slow>"],
)
def test_invalid_tags(raw):
    assert code_of(raw, "今日は晴れ。") == "invalid_tags"


def test_bad_scoped_case_is_repaired():
    assert v("<Soft>今日は晴れ。</SOFT>", "今日は晴れ。") == "<soft>今日は晴れ。</soft>"


def test_keep_requires_existing_tags_in_place():
    body = "[calm]今日は<slow>晴れ</slow>。"
    assert v("[calm][soft inhalation]今日は<slow>晴れ</slow>。[pause]", body, keep=True).startswith("[calm][soft")
    assert code_of("今日は<slow>晴れ</slow>。", body, keep=True) == "existing_lost"
    assert code_of("[calm]今日は晴れ。", body, keep=True) == "existing_lost"
    assert code_of("今日は[calm]<slow>晴れ</slow>。", body, keep=True) == "existing_lost"  # 位置が動いた


def test_keep_returns_existing_tags_in_their_raw_form():
    body = "[Shy]今日は[a,b]晴れ<Slow>です</slow>。"
    out = v("[shy]今日は[soft inhalation][a, b]晴れ<slow>です</slow>。", body, keep=True)
    assert out == "[Shy]今日は[soft inhalation][a,b]晴れ<slow>です</slow>。"
    # 新しく足したタグは正規化されたまま
    out = v("[Shy][CALM]今日は[a,b]晴れ<slow>です</slow>。", body, keep=True)
    assert out == "[Shy][calm]今日は[a,b]晴れ<slow>です</slow>。"


def test_keep_tolerates_existing_errors_in_source():
    body = "[ささやき]今日は晴れ。"
    assert v("[ささやき][calm]今日は晴れ。", body, keep=True) == "[ささやき][calm]今日は晴れ。"


def test_artificial_tags_stripped_and_edges_restored():
    from irodori_annotator.autotag.chunking import Prepared

    prep = Prepared("\n", "ゆっくり。", " ", "<slow>", "</slow>")
    out = validate_output("[calm]<slow>ゆっくり。[pause]</slow>", prep, SPEC, False)
    assert out == "\n[calm]ゆっくり。[pause] "
    assert code_of("ゆっくり。", "ゆっくり。", prefix="<slow>", suffix="</slow>") == "invalid_tags"
    assert strip_artificial("[a]<slow>x</slow>[b]", "<slow>", "</slow>") == "[a]x[b]"


# ---------------------------------------------------------------- 処理
class FakeClient:
    def __init__(self, handler):
        self.handler = handler
        self.calls: list[dict] = []
        self.started = 0
        self.closed = False
        self._client = self

    async def close(self):
        self.closed = True

    async def complete_json(self, system, user, name, schema, max_tokens=None):
        self.started += 1
        self.calls.append({"system": system, "user": user, "max_tokens": max_tokens})
        r = self.handler(user)
        if asyncio.iscoroutine(r):
            r = await r
        return r


def body_of(user: str) -> str:
    return user.split("## 本文\n", 1)[1].split("\n\n## 前回の出力の問題", 1)[0]


def ok(text: str, tokens=(10, 5)) -> LLMResult:
    return LLMResult(
        content=json.dumps({"tagged_text": text}),
        parsed={"tagged_text": text},
        usage={"prompt_tokens": tokens[0], "completion_tokens": tokens[1]},
    )


def tagger(user: str) -> LLMResult:
    return ok("[calm]" + body_of(user))


PROFILE = LLMProfile()
SMALL = AutotagSettings(chunk_min_chars=30, chunk_max_chars=60, chunk_hard_max_chars=150, context_chars=40)


async def collect(params, client, settings=SMALL, builder=None, traces=None):
    events = []
    async for ev in run_autotag(
        params,
        client=client,
        builder=builder or _builder(),
        spec=SPEC,
        settings=settings,
        profile=PROFILE,
        traces=traces,
    ):
        events.append(ev)
    return events


_B: PromptBuilder | None = None


def _builder() -> PromptBuilder:
    global _B
    if _B is None:
        _B = PromptBuilder(SPEC)
    return _B


TEXT = "".join(f"これは{i}番目の文です。" for i in range(1, 21))  # 約 200 字


async def test_events_plan_chunks_done_and_context():
    client = FakeClient(tagger)
    ev = await collect(AutotagParams(TEXT, context_before="前の文。", existing="replace"), client)
    assert ev[0][0] == "plan" and ev[-1][0] == "done"
    plan = ev[0][1]["chunks"]
    assert "".join(c["source"] for c in plan) == TEXT and len(plan) >= 3
    chunks = [d for n, d in ev if n == "chunk"]
    assert sorted(c["index"] for c in chunks) == list(range(len(plan)))
    assert all(c["status"] == "ok" and c["attempts"] == 1 and c["tagged"].startswith("[calm]") for c in chunks)
    done = ev[-1][1]
    assert done["ok"] == len(plan) and done["failed"] == 0
    assert done["usage"] == {"prompt_tokens": 10 * len(plan), "completion_tokens": 5 * len(plan)}
    # 1 番目のチャンクの文脈は context_before、以降は前のチャンクの本文の末尾（40 字以内）
    first = next(c for c in client.calls if "前の文。" in c["user"].split("## 本文")[0])
    assert "## 直前の文脈" in first["user"]
    later = [c["user"].split("## 本文")[0] for c in client.calls if "前の文。" not in c["user"].split("## 本文")[0]]
    assert later and all(len(x.split("\n", 1)[1].strip()) <= 40 + 5 for x in later)
    assert client.calls[0]["max_tokens"] >= 1000


async def test_chunk_events_in_completion_order():
    async def handler(user):
        b = body_of(user)
        if "これは1番目" in b:
            await asyncio.sleep(0.05)
        return ok("[calm]" + b)

    ev = await collect(AutotagParams(TEXT, existing="replace"), FakeClient(handler))
    order = [d["index"] for n, d in ev if n == "chunk"]
    assert order[-1] == 0 and sorted(order) == list(range(len(order)))


async def test_retry_with_hint_then_success():
    state = {"n": 0}

    def handler(user):
        b = body_of(user)
        state["n"] += 1
        if state["n"] == 1:
            return ok("[calm]" + b.replace("です", "デス", 1))
        assert "## 前回の出力の問題" in user and "デス" in user
        return ok("[calm]" + b)

    traces: list[ChunkTrace] = []
    ev = await collect(AutotagParams("これは文です。", existing="replace"), FakeClient(handler), traces=traces)
    c = next(d for n, d in ev if n == "chunk")
    assert c["status"] == "ok" and c["attempts"] == 2
    assert traces[0].codes == ["text_changed", None]


async def test_failed_after_two_attempts():
    client = FakeClient(lambda u: ok("[穏やか]" + body_of(u)))
    ev = await collect(AutotagParams("これは文です。", existing="replace"), client)
    c = next(d for n, d in ev if n == "chunk")
    assert c["status"] == "failed" and c["attempts"] == 2 and c["error"]["code"] == "invalid_tags"
    assert client.started == 2
    assert ev[-1][1]["failed"] == 1


@pytest.mark.parametrize(
    ("result", "code"),
    [
        (LLMResult(error="refusal", error_detail="x"), "llm_refusal"),
        (LLMResult(error="length"), "llm_length"),
        (LLMResult(error="http", error_detail="boom"), "llm_error"),
    ],
)
async def test_llm_errors_retry_once(result, code):
    client = FakeClient(lambda u: result)
    ev = await collect(AutotagParams("これは文です。", existing="replace"), client)
    c = next(d for n, d in ev if n == "chunk")
    assert c["error"]["code"] == code and c["attempts"] == 2 and client.started == 2
    if code == "llm_length":
        assert client.calls[1]["max_tokens"] > client.calls[0]["max_tokens"]


async def test_retry_after_refusal_can_succeed():
    seq = iter([LLMResult(error="refusal"), None])

    def handler(u):
        r = next(seq)
        return r if r is not None else ok("[calm]" + body_of(u))

    ev = await collect(AutotagParams("これは文です。", existing="replace"), FakeClient(handler))
    assert next(d for n, d in ev if n == "chunk")["status"] == "ok"


async def test_keep_lost_existing_tags_fail():
    text = "[shy]これは文です。[pause]次の文です。"
    ev = await collect(AutotagParams(text, existing="keep"), FakeClient(lambda u: ok(plain(body_of(u)))))
    c = next(d for n, d in ev if n == "chunk")
    assert c["status"] == "failed" and c["error"]["code"] == "existing_lost"


async def test_keep_adds_tags_and_preserves_source_tags():
    text = "[shy]これは文です。[pause]次の文です。"
    ev = await collect(AutotagParams(text), FakeClient(lambda u: ok(body_of(u).replace("次の", "[soft inhalation]次の"))))
    c = next(d for n, d in ev if n == "chunk")
    assert c["tagged"] == "[shy]これは文です。[pause][soft inhalation]次の文です。"
    assert plain(c["tagged"]) == plain(text)


async def test_replace_strips_existing_tags_but_plan_source_is_original():
    text = "[shy]これは文です。<soft>次の文です。</soft>"
    client = FakeClient(tagger)
    ev = await collect(AutotagParams(text, existing="replace"), client)
    assert ev[0][1]["chunks"][0]["source"] == text
    assert "[shy]" not in client.calls[0]["user"] and "<soft>" not in client.calls[0]["user"]
    c = next(d for n, d in ev if n == "chunk")
    assert c["tagged"] == "[calm]これは文です。次の文です。"


async def test_long_scope_uses_artificial_tags_and_results_have_none():
    text = "<slow>" + "ゆっくりです。" * 60 + "</slow>"  # 420 字、区間は hard_max(150) を超える

    def handler(user):
        b = body_of(user)
        return ok("[calm]" + b)

    client = FakeClient(handler)
    ev = await collect(AutotagParams(text, existing="keep"), client)
    plan = ev[0][1]["chunks"]
    assert len(plan) >= 4 and "".join(c["source"] for c in plan) == text
    for call in client.calls:
        b = body_of(call["user"])
        assert b.count("<slow>") == 1 and b.count("</slow>") == 1  # 送る本文では必ず閉じている
    chunks = {d["index"]: d for n, d in ev if n == "chunk"}
    assert all(c["status"] == "ok" for c in chunks.values())
    # 結果から人工のタグが除かれ、元の区間タグだけが残る（先頭の開きと末尾の閉じ）
    joined = "".join(chunks[i]["tagged"] for i in sorted(chunks))
    assert joined.count("<slow>") == 1 and joined.count("</slow>") == 1
    assert plain(joined) == plain(text)


async def test_artificial_tag_missing_is_invalid():
    text = "<slow>" + "ゆっくりです。" * 60 + "</slow>"
    ev = await collect(AutotagParams(text), FakeClient(lambda u: ok(plain(body_of(u)))))
    chunks = [d for n, d in ev if n == "chunk"]
    assert any(c["status"] == "failed" and c["error"]["code"] == "invalid_tags" for c in chunks)


async def test_blank_chunk_is_not_sent():
    client = FakeClient(tagger)
    ev = await collect(AutotagParams("   \n", existing="replace"), client)
    c = next(d for n, d in ev if n == "chunk")
    assert c["status"] == "ok" and c["attempts"] == 0 and client.started == 0


async def test_close_cancels_unsent_and_inflight():
    release = asyncio.Event()
    cancelled = []

    async def handler(user):
        try:
            await release.wait()
        except asyncio.CancelledError:
            cancelled.append(1)
            raise
        return ok("[calm]" + body_of(user))

    client = FakeClient(handler)
    gen = run_autotag(
        AutotagParams(TEXT * 3, existing="replace"),
        client=client,
        builder=_builder(),
        spec=SPEC,
        settings=SMALL,
        profile=PROFILE,
    )
    first = await gen.__anext__()
    assert first[0] == "plan"
    nxt = asyncio.ensure_future(gen.__anext__())
    await asyncio.sleep(0.05)
    assert client.started >= 2 and not cancelled
    nxt.cancel()
    with pytest.raises(asyncio.CancelledError):
        await nxt
    await gen.aclose()
    assert len(cancelled) == client.started  # 送信中のものはすべて取り消された
    started = client.started
    release.set()
    await asyncio.sleep(0.05)
    assert client.started == started  # 取り消された後に新しく送られない


async def test_unsent_chunks_are_not_sent_after_close():
    release = asyncio.Event()

    from irodori_annotator.llm.client import LLMClient

    calls = {"n": 0}

    class Raw:
        def __init__(self):
            self.chat = self
            self.completions = self

        async def create(self, **kw):
            calls["n"] += 1
            await release.wait()

    real = LLMClient(PROFILE.model_copy(update={"concurrency": 2}), client=Raw())
    gen = run_autotag(
        AutotagParams(TEXT * 3, existing="replace"),
        client=real,
        builder=_builder(),
        spec=SPEC,
        settings=SMALL,
        profile=PROFILE,
    )
    plan = (await gen.__anext__())[1]["chunks"]
    assert len(plan) > 4
    waiter = asyncio.ensure_future(gen.__anext__())
    await asyncio.sleep(0.05)
    assert calls["n"] == 2  # 並列は 2、残りはセマフォで待つ
    waiter.cancel()
    with suppress_cancel():
        await waiter
    await gen.aclose()
    release.set()
    await asyncio.sleep(0.05)
    assert calls["n"] == 2  # 未送信のチャンクは送られなかった


class suppress_cancel:
    def __enter__(self):
        return self

    def __exit__(self, et, ev, tb):
        return et is asyncio.CancelledError


# ---------------------------------------------------------------- API（SSE）
def parse_sse(body: str) -> list[tuple[str, dict]]:
    out = []
    for block in body.strip().split("\n\n"):
        lines = block.split("\n")
        out.append((lines[0][len("event: ") :], json.loads(lines[1][len("data: ") :])))
    return out


@pytest.fixture
def api(web_dist, monkeypatch):
    monkeypatch.setenv("META_API_KEY", "dummy")
    return TestClient(create_app(Settings(autotag=SMALL), web_dist=web_dist))


@pytest.fixture
def fake(monkeypatch):
    holder = {}

    def factory(profile):
        holder["client"] = FakeClient(tagger)
        return holder["client"]

    monkeypatch.setattr("irodori_annotator.api.autotag.LLMClient", factory)
    return holder


def test_api_stream_events(api, fake):
    r = api.post("/api/v1/autotag", json={"text": TEXT, "existing": "replace", "use": "acting", "density": "low"})
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
    ev = parse_sse(r.text)
    names = [n for n, _ in ev]
    assert names[0] == "plan" and names[-1] == "done" and set(names[1:-1]) == {"chunk"}
    plan = ev[0][1]["chunks"]
    assert "".join(c["source"] for c in plan) == TEXT
    assert ev[-1][1]["ok"] == len(plan)
    assert set(ev[-1][1]) == {"ok", "failed", "usage", "elapsed_ms"}
    assert set(ev[1][1]) == {"index", "status", "tagged", "attempts"}
    system = fake["client"].calls[0]["system"]
    assert "用途はキャラクターの演技" in system and "控えめに付ける" in system and "一から付ける" in system
    assert fake["client"].closed


def test_api_validation(api, fake):
    assert api.post("/api/v1/autotag", json={"text": ""}).status_code == 400
    assert api.post("/api/v1/autotag", json={"text": "  \n"}).status_code == 400
    assert api.post("/api/v1/autotag", json={"text": "あ" * 20001}).status_code == 400
    assert api.post("/api/v1/autotag", json={"text": "あ", "use": "x"}).status_code == 400
    assert api.post("/api/v1/autotag", json={"text": "あ", "context_before": "あ" * 601}).status_code == 400


def test_api_unconfigured_emits_error_event(web_dist, monkeypatch):
    monkeypatch.delenv("META_API_KEY", raising=False)
    c = TestClient(create_app(Settings(), web_dist=web_dist))
    r = c.post("/api/v1/autotag", json={"text": "こんにちは。"})
    ev = parse_sse(r.text)
    assert [n for n, _ in ev] == ["error"] and ev[0][1]["code"] == "llm_unconfigured"


def test_api_unknown_profile_is_error_event(api, fake):
    r = api.post("/api/v1/autotag", json={"text": "こんにちは。", "profile": "nope"})
    ev = parse_sse(r.text)
    assert ev[0][0] == "error" and ev[0][1]["code"] == "llm_unconfigured"
