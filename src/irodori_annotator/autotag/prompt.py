"""自動タグ付けの system プロンプトの組み立て（specs/<pack>/prompts/autotag.md と autotag_options.yaml）。"""

from __future__ import annotations

import re
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path

import yaml

from ..markup import plain_text
from ..retrieval.corpus import Entry, MissingDictionaryError, dictionary_path, entries_from_tags, load_entries
from ..specs import SpecPack

EXISTING = ("keep", "replace")
DENSITY = ("low", "normal", "high")
USES = ("narration", "conversation", "acting", "intimate")

# 語彙に抜く件数（分類ごと）。並びは autotag.md の「語彙」の表示順。
VOCAB_COUNTS = {
    "emotion": 60,
    "voice": 40,
    "narration": 20,
    "breath": 40,
    "laugh": 20,
    "cry": 15,
    "vocal": 25,
    "pause": 8,
}
PER_SECTION_MAX = 6
TOTAL_EXAMPLES = 22
LONG_SECTION = "Long texts"
LONG_MAX = 2
# Long texts の行の選び方（見出しの語がその行の説明に含まれるものを先に取る）
LONG_PREFER = {"narration": ["Narration"], "conversation": ["Talk-show"], "acting": ["emotion keeps"], "intimate": ["bedtime"]}

_ROW = re.compile(r"^\|\s*(?P<what>.*?)\s*\|\s*`(?P<text>.*)`\s*\|\s*$")


@dataclass(frozen=True)
class Example:
    section: str
    what: str
    text: str  # タグ付きの元の行


def parse_examples(md: str) -> dict[str, list[Example]]:
    """tag_examples.md の表を、節の見出しごとの行にする。タグのない行は例にしない。"""
    out: dict[str, list[Example]] = defaultdict(list)
    section = ""
    for line in md.splitlines():
        if line.startswith("## "):
            section = line[3:].strip()
            continue
        m = _ROW.match(line)
        if not section or m is None or m.group("what") in ("What it shows",):
            continue
        text = m.group("text")
        if "[" not in text and "<" not in text:
            continue
        out[section].append(Example(section, m.group("what"), text))
    return dict(out)


def _spread(items: list, k: int) -> list:
    """順序を保ったまま、等間隔に k 個選ぶ。"""
    n = len(items)
    if k >= n:
        return list(items)
    return [items[int(i * n / k)] for i in range(k)]


class PromptBuilder:
    def __init__(self, spec: SpecPack, entries: list[Entry] | None = None):
        self.spec = spec
        base = spec.dir / "prompts"
        self.template = (base / "autotag.md").read_text(encoding="utf-8")
        self.options = yaml.safe_load((base / "autotag_options.yaml").read_text(encoding="utf-8"))
        examples_path = spec.dir / "tag_examples.md"
        if not examples_path.is_file():
            from ..specs.fetch import MissingSourceError

            raise MissingSourceError(examples_path)
        self.examples = parse_examples(examples_path.read_text(encoding="utf-8"))
        self._entries = entries
        self._vocab: str | None = None
        self._cache: dict[tuple, str] = {}

    # ---- 語彙 ----
    def entries(self) -> list[Entry]:
        if self._entries is None:
            try:
                self._entries = load_entries(dictionary_path(self.spec.id, self.spec.dir.parents[1]))
            except MissingDictionaryError:  # 辞書がなくても語彙は tags.csv から抜ける
                self._entries = entries_from_tags(self.spec)
        return self._entries

    def vocabulary(self) -> str:
        """tier 1 から分類ごとに抜く。辞書は見出し語の ABC 順なので、先頭から取らず等間隔に抜く
        （先頭から取ると a〜c で始まる語に偏る）。1〜3 語の記述だけを対象にする。"""
        if self._vocab is not None:
            return self._vocab
        by_cat: dict[str, list[str]] = defaultdict(list)
        for e in self.entries():
            if e.tier == 1 and e.status == "ok" and 1 <= len(e.tag.split()) <= 3 and e.category in VOCAB_COUNTS:
                by_cat[e.category].append(e.tag)
        lines = []
        for cat, n in VOCAB_COUNTS.items():
            tags = _spread(by_cat.get(cat, []), n)
            if tags:
                lines.append(f"- {cat}：" + ", ".join(tags))
        self._vocab = "\n".join(lines)
        return self._vocab

    # ---- 例 ----
    def select_examples(self, use: str, exclude: frozenset[str] = frozenset()) -> list[Example]:
        sections = [*self.options["examples"]["always"], *self.options["examples"][use]]
        cap = min(PER_SECTION_MAX, max(3, round(TOTAL_EXAMPLES / len(sections))))
        picked: list[Example] = []
        for name in sections:
            pool = [e for e in self.examples.get(name, []) if e.text not in exclude]
            if name == LONG_SECTION:
                prefer = [e for e in pool if any(k in e.what for k in LONG_PREFER.get(use, []))]
                rest = [e for e in pool if e not in prefer]
                picked.extend((prefer + _spread(rest, LONG_MAX))[:LONG_MAX])
            else:
                picked.extend(_spread(pool, cap))
        return picked

    def format_examples(self, use: str, exclude: frozenset[str] = frozenset()) -> str:
        blocks = []
        for e in self.select_examples(use, exclude):
            blocks.append(f"本文：{plain_text(e.text, self.spec)}\n結果：{e.text}")
        return "\n\n".join(blocks)

    # ---- 組み立て ----
    def system(self, existing: str, density: str, use: str, exclude: frozenset[str] = frozenset()) -> str:
        key = (existing, density, use, exclude)
        hit = self._cache.get(key)
        if hit is not None:
            return hit
        values = {
            "{existing_rule}": self.options["existing"][existing],
            "{density_rule}": self.options["density"][density],
            "{use_rule}": self.options["use"][use],
            "{examples}": self.format_examples(use, exclude),
            "{vocabulary}": self.vocabulary(),
        }
        out = self.template
        for k, v in values.items():
            out = out.replace(k, v)
        self._cache[key] = out
        return out


def load_builder(spec: SpecPack, entries: list[Entry] | None = None) -> PromptBuilder:
    return PromptBuilder(spec, entries)


def prompt_path(spec: SpecPack) -> Path:
    return spec.dir / "prompts" / "autotag.md"
