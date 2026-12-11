"""検査と自動修正（docs/markup.md §3）。web/src/markup/lint.ts と 1 対 1 に対応する。"""

from __future__ import annotations

import re
from collections.abc import Callable

from ..specs import SpecPack
from .parse import (
    JS_WHITESPACE,
    ascii_lower,
    build_scopes,
    has_non_ascii,
    js_strip,
    parse_descriptions,
    scoped_names,
    tokenize,
)
from .types import Diagnostic, Fix, Token

SEVERITY = {
    "unclosed_scope": "warning",
    "unmatched_close": "error",
    "crossing_scope": "warning",
    "empty_scope": "warning",
    "bad_scoped": "error",
    "non_english": "error",
    "uppercase": "info",
    "empty_description": "warning",
    "stray_bracket": "warning",
    "mid_word": "info",
    "unknown_description": "info",
    "too_long": "error",
}

_UPPER = re.compile(r"[A-Z]")
_STRAY = re.compile(r"[\[\]]")


def _has_solid(s: str) -> bool:
    return any(ch not in JS_WHITESPACE for ch in s)


def _repair_scoped(raw: str, names: set[str]) -> str | None:
    """bad_scoped を 7 種のどれかに直せるなら直した文字列を返す（大文字・空白の違いだけ）。"""
    inner = ascii_lower(js_strip(raw[1:-1]))
    slash = False
    if inner.startswith("/"):
        slash = True
        inner = js_strip(inner[1:])
    if inner not in names:
        return None
    return f"</{inner}>" if slash else f"<{inner}>"


def lint(
    text: str,
    spec: SpecPack,
    is_known_description: Callable[[str], bool] | None = None,
) -> list[Diagnostic]:
    tokens = tokenize(text, spec)
    result = build_scopes(tokens)
    names = scoped_names(spec)
    after = set(spec.raw["placement"]["after_chars"])
    input_chars = spec.raw["limits"]["input_chars"]
    out: list[Diagnostic] = []

    def push(code: str, idx: int, message: str, start: int, end: int, fix: list[Fix] | None = None) -> None:
        out.append(Diagnostic(code, SEVERITY[code], idx, message, start, end, fix))  # type: ignore[arg-type]

    # 本文の文字（空白以外）を持つ text トークンの累計
    solid = [0] * (len(tokens) + 1)
    for i, t in enumerate(tokens):
        solid[i + 1] = solid[i] + (1 if t.type == "text" and _has_solid(t.raw) else 0)

    for i, t in enumerate(tokens):
        if t.type == "text":
            for m in _STRAY.finditer(t.raw):
                at = t.start + m.start()
                push("stray_bracket", i, f"対応しない「{m.group(0)}」があります", at, at + 1)
        elif t.type == "bad_scoped":
            fixed = _repair_scoped(t.raw, names)
            push(
                "bad_scoped", i, "区間タグとして読めないタグです", t.start, t.end,
                [Fix(t.start, t.end, fixed if fixed is not None else "")],
            )
        elif t.type == "free":
            _lint_free(tokens, i, after, is_known_description, push)

    for i in result.unmatched_closes:
        t = tokens[i]
        push("unmatched_close", i, f"対応する開きタグがない閉じタグです（{t.raw}）", t.start, t.end,
             [Fix(t.start, t.end, "")])
    for i in result.crossing_closes:
        t = tokens[i]
        push("crossing_scope", i, f"区間が交差しています（{t.raw}）", t.start, t.end)

    for s in result.scopes:
        open_tok = tokens[s.open]
        stop = len(tokens) if s.close is None else s.close
        empty = solid[stop] - solid[s.open + 1] == 0
        if empty:
            fix = [Fix(open_tok.start, open_tok.end, "")]
            if s.close is not None:
                c = tokens[s.close]
                fix.append(Fix(c.start, c.end, ""))
            push(
                "empty_scope", s.open, f"<{s.name}> の中に本文がありません", open_tok.start,
                open_tok.end if s.close is None else tokens[s.close].end, fix,
            )
        if s.close is None:
            # 空の区間は empty_scope の fix が開きタグを消すので、閉じタグの追加は付けない。
            push(
                "unclosed_scope", s.open, f"<{s.name}> が閉じていません", open_tok.start, open_tok.end,
                None if empty else [Fix(len(text), len(text), f"</{s.name}>")],
            )

    if len(text) > input_chars:
        push("too_long", 0, f"入力が {input_chars} 文字を超えています", 0, len(text))

    # token_index 順、同じなら code 順（安定ソート）
    out.sort(key=lambda d: (d.token_index, d.code))
    return out


def _lint_free(
    tokens: list[Token],
    i: int,
    after: set[str],
    is_known: Callable[[str], bool] | None,
    push: Callable[..., None],
) -> None:
    t = tokens[i]
    inner = t.raw[1:-1]

    if has_non_ascii(inner):
        push("non_english", i, "タグは英語で書いてください", t.start, t.end)
    if _UPPER.search(inner):
        push("uppercase", i, "タグは小文字で書くのが推奨です", t.start, t.end,
             [Fix(t.start, t.end, ascii_lower(t.raw))])

    descs = parse_descriptions(t)
    if any(d.text == "" for d in descs):
        keep = [d for d in descs if d.text != ""]
        insert = "" if not keep else "[" + ",".join(t.raw[d.raw_start - t.start : d.raw_end - t.start] for d in keep) + "]"
        push("empty_description", i, "空の記述があります", t.start, t.end, [Fix(t.start, t.end, insert)])

    # 置き場所：直前が本文の文字で、直後も本文の文字なら語中
    prev = tokens[i - 1] if i > 0 else None
    nxt = tokens[i + 1] if i + 1 < len(tokens) else None
    if (
        prev and prev.type == "text" and nxt and nxt.type == "text"
        and prev.raw[-1] not in after and nxt.raw[0] not in after
    ):
        push("mid_word", i, "語の途中にタグがあります", t.start, t.end)

    if is_known is not None:
        for d in descs:
            if d.text == "":
                continue
            if not is_known(ascii_lower(d.text)):
                push("unknown_description", i, f"辞書にない記述です（{d.text}）", d.start, d.end)


def _overlaps(a: Fix, b: Fix) -> bool:
    return a.start < b.end and b.start < a.end


def apply_fixes(text: str, diagnostics: list[Diagnostic]) -> str:
    """修正を当てる。指摘の順に採否を決め、採った修正と範囲が重なるものは（その指摘の修正ごと）捨てる。
    位置が同じ挿入は、後の指摘のものが前に入る。"""
    accepted: list[tuple[Fix, int]] = []
    order = 0
    for d in diagnostics:
        if not d.fix:
            continue
        ok = all(
            all(not _overlaps(f, a) for a, _ in accepted) and all(g is f or not _overlaps(f, g) for g in d.fix)
            for f in d.fix
        )
        if not ok:
            continue
        for f in d.fix:
            accepted.append((f, order))
            order += 1
    accepted.sort(key=lambda p: (p[0].start, p[0].end, -p[1]))
    parts: list[str] = []
    cursor = 0
    for f, _ in accepted:
        parts.append(text[cursor : f.start])
        parts.append(f.insert)
        cursor = f.end
    parts.append(text[cursor:])
    return "".join(parts)
