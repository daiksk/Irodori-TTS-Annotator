"""Irodori-TTS v5 本体の `text_normalization.normalize_text(preserve_tags=True)` の写し。

トークン数を数える前に、モデルが読む本文と同じ形に整えるために使う。
元：irodori_tts/text_normalization.py（本家コミット 8761685）。
"""

from __future__ import annotations

import re
import unicodedata

_SIMPLE_REPLACE: dict[str, str] = {
    "\t": " ",
    "[n]": "",
    "　": " ",
    "？": "?",
    "！": "!",
    "♥": "♡",
    "●": "○",
    "◯": "○",
    "〇": "○",
}

_REGEX_REPLACE: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"[▼♀♂《》≪≫①②③④⑤⑥]"), ""),
    (re.compile(r"[˗‐-‒⁃−]"), "-"),
    (re.compile(r"[―⸺⸻]"), "—"),
    (re.compile(r"[⎯⏤─━]"), ""),
    (re.compile(r"[～〜]"), "ー"),
    (re.compile(r"…{3,}"), "……"),
]

ANNOTATION_TAG_PATTERN = re.compile(r"\[[^\[\]]*\]|<[^<>]*>")
_BRACKET_PAIRS = {"「": "」", "『": "』", "（": "）", "【": "】", "(": ")"}


def _strip_outer_brackets(text: str) -> str:
    while len(text) >= 2:
        start, end = text[0], text[-1]
        if _BRACKET_PAIRS.get(start) != end:
            break
        depth = 0
        enclosing = True
        for i, ch in enumerate(text):
            if ch == start:
                depth += 1
            elif ch == end:
                depth -= 1
            if depth == 0 and i < len(text) - 1:
                enclosing = False
                break
        if enclosing and depth == 0:
            text = text[1:-1]
            continue
        break
    return text


def normalize_text(text: str) -> str:
    """タグを保ったまま本文を正規化する（全角→半角、NFKC、outer の括弧除去など）。"""
    tags: list[str] = []
    marker = ""
    while marker in text:
        marker = chr(ord(marker) + 1)

    def protect(m: re.Match[str]) -> str:
        tags.append(m.group())
        return f"{marker}{len(tags) - 1}{marker}"

    text = ANNOTATION_TAG_PATTERN.sub(protect, text)
    for old, new in _SIMPLE_REPLACE.items():
        text = text.replace(old, new)
    for pattern, repl in _REGEX_REPLACE:
        text = pattern.sub(repl, text)
    text = _strip_outer_brackets(text)
    text = unicodedata.normalize("NFKC", text)
    text = text.replace("...", "…").replace("..", "…")
    for i, tag in enumerate(tags):
        text = text.replace(f"{marker}{i}{marker}", tag)
    return text
