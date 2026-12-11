"""LLMClient が API に送る引数（プロファイルによる違い）。"""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from irodori_annotator.config import LLMProfile, load_settings
from irodori_annotator.llm import client as llm_client
from irodori_annotator.llm.client import LLMClient

SCHEMA = {"type": "object", "properties": {"x": {"type": "string"}}, "required": ["x"], "additionalProperties": False}


class FakeOpenAI:
    def __init__(self, content='{"x": "ok"}'):
        self.calls: list[dict] = []
        self.content = content
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self.create))

    async def create(self, **params):
        self.calls.append(params)
        message = SimpleNamespace(content=self.content, refusal=None)
        return SimpleNamespace(
            choices=[SimpleNamespace(message=message, finish_reason="stop")],
            usage=SimpleNamespace(prompt_tokens=3, completion_tokens=2),
        )


async def test_default_profile_sends_json_schema_and_max_tokens():
    fake = FakeOpenAI()
    res = await LLMClient(LLMProfile(), client=fake).complete_json("sys", "user", "out", SCHEMA, max_tokens=100)
    assert res.parsed == {"x": "ok"} and res.error is None
    p = fake.calls[0]
    assert p["max_tokens"] == 100 and "max_completion_tokens" not in p
    assert p["response_format"]["type"] == "json_schema"
    assert p["response_format"]["json_schema"] == {"name": "out", "strict": True, "schema": SCHEMA}
    assert p["reasoning_effort"] == "low"
    assert p["messages"][0] == {"role": "system", "content": "sys"}


async def test_json_object_puts_schema_in_system_prompt():
    fake = FakeOpenAI()
    profile = LLMProfile(response_format="json_object", reasoning_effort="", max_tokens_param="max_completion_tokens")
    await LLMClient(profile, client=fake).complete_json("sys", "user", "out", SCHEMA)
    p = fake.calls[0]
    assert p["response_format"] == {"type": "json_object"}
    assert p["max_completion_tokens"] == profile.max_tokens and "max_tokens" not in p
    assert "reasoning_effort" not in p
    system = p["messages"][0]["content"]
    assert system.startswith("sys") and json.dumps(SCHEMA, ensure_ascii=False) in system


def test_missing_key_is_error(monkeypatch):
    monkeypatch.delenv("NO_SUCH_KEY_FOR_TEST", raising=False)
    with pytest.raises(RuntimeError, match="NO_SUCH_KEY_FOR_TEST"):
        LLMClient(LLMProfile(api_key_env="NO_SUCH_KEY_FOR_TEST"))


def test_empty_key_env_means_no_key(monkeypatch):
    seen = {}

    class Recorder:
        def __init__(self, **kw):
            seen.update(kw)

    monkeypatch.setattr(llm_client, "AsyncOpenAI", Recorder)
    LLMClient(LLMProfile(base_url="http://127.0.0.1:11434/v1", api_key_env=""))
    assert seen["api_key"] == llm_client.NO_KEY and seen["base_url"] == "http://127.0.0.1:11434/v1"


def test_example_config_profiles_parse(tmp_path):
    """annotator.example.toml のコメントを外したプロファイル例が、そのまま読める。"""
    from irodori_annotator.config import REPO_ROOT

    text = (REPO_ROOT / "annotator.example.toml").read_text(encoding="utf-8")
    lines, on = [], False
    for line in text.splitlines():
        if line.startswith("# [llm.profiles."):
            on = True
        elif on and not line.startswith("# "):
            on = False
        lines.append(line[2:] if on else line)
    path = tmp_path / "annotator.toml"
    path.write_text("\n".join(lines), encoding="utf-8")
    profiles = load_settings(path).llm.profiles
    assert {"meta", "openai", "gemini", "openrouter", "ollama"} <= set(profiles)
    assert profiles["ollama"].api_key_env == ""
    assert profiles["openai"].max_tokens_param == "max_completion_tokens"
