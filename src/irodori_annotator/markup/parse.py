"""字句・記述・区間・本文（docs/markup.md §1, §2, §4）。web/src/markup/parse.ts と 1 対 1 に対応する。"""

from __future__ import annotations

import re

from ..specs import SpecPack, classify_description
from .types import (
    Description,
    DescriptionLookup,
    Scope,
    ScopeResult,
    TagKind,
    Token,
)

DEFAULT_TAG_PATTERN = r"\[[^\[\]]*\]|<[^<>]*>"

# JavaScript の trim / \s と同じ空白（str.isspace / strip() とは \x1c-\x1f、\x85、﻿ が違う）
JS_WHITESPACE = "\t\n\v\f\r                  　﻿"
_WS_SET = frozenset(JS_WHITESPACE)

_ASCII_LOWER = {c: c + 32 for c in range(ord("A"), ord("Z") + 1)}


def js_strip(s: str) -> str:
    return s.strip(JS_WHITESPACE)


def is_js_space(ch: str) -> bool:
    return ch in _WS_SET


def ascii_lower(s: str) -> str:
    """ASCII の大文字だけを小文字にする（TypeScript 側と揃えるため str.lower は使わない）。"""
    return s.translate(_ASCII_LOWER)


def has_non_ascii(s: str) -> bool:
    return not s.isascii()


def scoped_names(spec: SpecPack) -> set[str]:
    return {t["name"] for t in spec.raw["scoped_tags"]}


def tag_regex(spec: SpecPack) -> re.Pattern[str]:
    return re.compile(spec.raw.get("tag_pattern") or DEFAULT_TAG_PATTERN)


def tokenize(text: str, spec: SpecPack) -> list[Token]:
    """字句に分ける。全トークンの raw をつなぐと入力に戻る。"""
    scoped = scoped_names(spec)
    tokens: list[Token] = []
    pos = 0
    for m in tag_regex(spec).finditer(text):
        raw = m.group(0)
        if not raw:
            continue
        start, end = m.start(), m.end()
        if start > pos:
            tokens.append(Token("text", text[pos:start], pos, start))
        if raw[0] == "[":
            tokens.append(Token("free", raw, start, end))
        elif raw[1:2] == "/":
            name = raw[2:-1]
            tokens.append(
                Token("close", raw, start, end, name) if name in scoped else Token("bad_scoped", raw, start, end)
            )
        else:
            name = raw[1:-1]
            tokens.append(
                Token("open", raw, start, end, name) if name in scoped else Token("bad_scoped", raw, start, end)
            )
        pos = end
    if pos < len(text):
        tokens.append(Token("text", text[pos:], pos, len(text)))
    return tokens


def parse_descriptions(token: Token) -> list[Description]:
    """free トークンの中身をカンマで区切った記述。空の記述も残す。"""
    inner = token.raw[1:-1]
    base = token.start + 1
    out: list[Description] = []
    frm = 0
    while True:
        comma = inner.find(",", frm)
        to = len(inner) if comma < 0 else comma
        seg = inner[frm:to]
        trimmed = js_strip(seg)
        if trimmed == "":
            start = base + frm
        else:
            start = base + frm + (len(seg) - len(seg.lstrip(JS_WHITESPACE)))
        out.append(Description(trimmed, start, start + len(trimmed), base + frm, base + to))
        if comma < 0:
            break
        frm = comma + 1
    return out


def describe(text: str, spec: SpecPack, lookup: DescriptionLookup | None = None) -> tuple[str, str]:
    """辞書にあればその値、なければ語彙規則で推定する。(kind, category)。"""
    if lookup is not None:
        hit = lookup(ascii_lower(js_strip(text)))
        if hit is not None:
            return hit
    return classify_description(text, spec)


def tag_kind(token: Token, spec: SpecPack, lookup: DescriptionLookup | None = None) -> TagKind:
    """free トークン全体の種類。英語でないタグは unknown。空の記述は数えない。"""
    if has_non_ascii(token.raw):
        return "unknown"
    event = False
    for d in parse_descriptions(token):
        if d.text == "":
            continue
        kind, _ = describe(d.text, spec, lookup)
        if kind == "delivery":
            return "delivery"
        if kind == "event":
            event = True
    return "event" if event else "pause"


def build_scopes(tokens: list[Token]) -> ScopeResult:
    """区間の対応づけ（markup.md §2）。"""
    scopes: list[Scope] = []
    unmatched: list[int] = []
    crossing: list[int] = []
    by_name: dict[str, list[int]] = {}
    stack: list[int] = []
    closed: list[bool] = []
    open_count = 0

    for i, t in enumerate(tokens):
        if t.type == "open":
            idx = len(scopes)
            scopes.append(Scope(t.name or "", i, None, open_count))
            closed.append(False)
            stack.append(idx)
            by_name.setdefault(t.name or "", []).append(idx)
            open_count += 1
        elif t.type == "close":
            lst = by_name.get(t.name or "")
            if not lst:
                unmatched.append(i)
                continue
            idx = lst.pop()
            while stack and closed[stack[-1]]:
                stack.pop()
            if not stack or stack[-1] != idx:
                crossing.append(i)
            closed[idx] = True
            scopes[idx].close = i
            open_count -= 1
    return ScopeResult(scopes, unmatched, crossing)


def plain_text(text: str, spec: SpecPack) -> str:
    """タグをすべて除いた本文。"""
    return "".join(t.raw for t in tokenize(text, spec) if t.type == "text")


def spoken_length(text: str, spec: SpecPack) -> int:
    """本文から空白を除いた文字数（コードポイント数）。"""
    return sum(1 for t in tokenize(text, spec) if t.type == "text" for ch in t.raw if ch not in _WS_SET)
