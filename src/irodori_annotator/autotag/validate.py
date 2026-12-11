"""自動タグ付けの応答の正規化と検証（api.md の `chunk` イベントの `tagged` が満たす条件）。"""

from __future__ import annotations

import re
from collections import Counter

from ..markup import apply_fixes, lint, plain_text, tokenize
from ..markup.parse import ascii_lower, parse_descriptions
from ..specs import SpecPack
from .chunking import Prepared

_WS_RUN = re.compile(r"\s+")
_FREE_TAGS = r"(?:\[[^\[\]]*\])*"
LINT_ERRORS = {"non_english", "bad_scoped", "unmatched_close"}


class TagError(Exception):
    """検証の失敗。code は text_changed / invalid_tags / existing_lost。hint は再試行の user メッセージに添える。"""

    def __init__(self, code: str, message: str, hint: str = "") -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.hint = hint or message


def normalize_tags(text: str, spec: SpecPack) -> str:
    """`[...]` の中身を小文字にし、空白とカンマ区切りを整える。空の記述は捨て、空になったタグは外す。"""
    out: list[str] = []
    for t in tokenize(text, spec):
        if t.type != "free":
            out.append(t.raw)
            continue
        descs = [_WS_RUN.sub(" ", ascii_lower(d.text)) for d in parse_descriptions(t) if d.text]
        if descs:
            out.append("[" + ", ".join(descs) + "]")
    return "".join(out)


def _errors(diags) -> Counter:
    return Counter(d.code for d in diags if d.code in LINT_ERRORS)


def check_and_clean(text: str, spec: SpecPack) -> tuple[str, Counter, list]:
    """正規化し、大文字小文字だけの区間タグの誤りを直し、閉じ忘れと空の区間を片づける。
    戻り値は (整えた本文, 残った lint の error の数, その診断)。"""
    text = normalize_tags(text, spec)
    diags = lint(text, spec)
    repair = [d for d in diags if d.code == "bad_scoped" and d.fix and d.fix[0].insert]
    if repair:
        text = apply_fixes(text, repair)
        diags = lint(text, spec)
    errs = [d for d in diags if d.code in LINT_ERRORS]
    cleaned = apply_fixes(text, [d for d in diags if d.code in ("unclosed_scope", "empty_scope")])
    return cleaned, _errors(diags), errs


def strip_artificial(text: str, prefix: str, suffix: str) -> str | None:
    """人工の開き・閉じタグを外す。直前・直後に話し方・音タグがあってもよい（残す）。外せなければ None。"""
    if prefix:
        m = re.match("(" + _FREE_TAGS + ")" + re.escape(prefix), text)
        if m is None:
            return None
        text = m.group(1) + text[m.end() :]
    if suffix:
        m = re.search(re.escape(suffix) + "(" + _FREE_TAGS + ")$", text)
        if m is None:
            return None
        text = text[: m.start()] + m.group(1)
    return text


def _diff_hint(src: str, out: str) -> str:
    d = 0
    n = min(len(src), len(out))
    while d < n and src[d] == out[d]:
        d += 1
    lo = max(0, d - 20)
    if d >= len(out):
        return f"前回の出力は本文が途中で終わっていました（「{src[lo:d + 20]}」の付近から先がありません）。本文を最後まで省略せずに書いてください。"
    return (
        f"前回の出力は本文が変わっていました。本文の「{src[lo:d + 20]}」の付近が、"
        f"出力では「{out[lo:d + 20]}」になっていました。"
        "本文の文字は 1 文字も変えず（誤字や記号もそのまま）、タグだけを足してください。"
    )


def _tags_by_offset(text: str, spec: SpecPack) -> dict[int, list[str]]:
    out: dict[int, list[str]] = {}
    off = 0
    for t in tokenize(text, spec):
        if t.type == "text":
            off += len(t.raw)
        else:
            out.setdefault(off, []).append(t.raw)
    return out


def _is_subsequence(small: list[str], big: list[str]) -> bool:
    it = iter(big)
    return all(any(x == y for y in it) for x in small)


def check_existing(source_core: str, tagged_core: str, spec: SpecPack) -> None:
    """keep：元のタグがすべて、本文の同じ位置に同じ順で残っていること（新しいタグは間に入ってよい）。"""
    old = _tags_by_offset(source_core, spec)
    new = _tags_by_offset(tagged_core, spec)
    plain = plain_text(source_core, spec)
    for off, raws in sorted(old.items()):
        if _is_subsequence(raws, new.get(off, [])):
            continue
        missing = next((r for r in raws if r not in new.get(off, [])), raws[0])
        near = plain[max(0, off - 10) : off + 10]
        raise TagError(
            "existing_lost",
            f"既存のタグ {missing} が消えたか、位置が動きました（本文「{near}」の付近）",
            f"前回の出力では、既存のタグ {missing} が消えたか位置が動いていました（本文「{near}」の付近）。"
            "既存のタグは 1 つも消さず、元の位置のまま残してください。",
        )


def restore_existing(core: str, source_raw_core: str, spec: SpecPack) -> str:
    """keep：既存タグを、正規化前の元の文字列に戻す（`[Shy]`、`[a,b]` など）。UI の差分が既存タグを動かさないため。"""
    old: dict[int, list[tuple[str, str]]] = {}
    off = 0
    for t in tokenize(source_raw_core, spec):
        if t.type == "text":
            off += len(t.raw)
            continue
        norm = normalize_tags(t.raw, spec)
        if norm:
            old.setdefault(off, []).append((norm, t.raw))
    ptr: dict[int, int] = {}
    out: list[str] = []
    off = 0
    for t in tokenize(core, spec):
        if t.type == "text":
            off += len(t.raw)
            out.append(t.raw)
            continue
        lst = old.get(off, [])
        p = ptr.get(off, 0)
        if p < len(lst) and lst[p][0] == t.raw:
            out.append(lst[p][1])
            ptr[off] = p + 1
        else:
            out.append(t.raw)
    return "".join(out)


def validate_output(raw: str, prep: Prepared, spec: SpecPack, keep: bool) -> str:
    """LLM の `tagged_text`（送った本文 prep.sent にタグを足したもの）を検証して、チャンクの結果を返す。
    結果は前後の空白を付け直した、人工のタグのないタグ付き本文。失敗は TagError。"""
    sent_plain = plain_text(prep.sent, spec)
    out_plain = plain_text(normalize_tags(raw, spec), spec)
    if out_plain != sent_plain:
        raise TagError("text_changed", "本文が変わりました", _diff_hint(sent_plain, out_plain))

    cleaned, errs, _ = check_and_clean(raw, spec)
    _, src_errs, _ = check_and_clean(prep.sent, spec)
    extra = errs - src_errs
    if extra:
        detail = "、".join(f"{k}×{v}" for k, v in extra.items())
        raise TagError(
            "invalid_tags",
            f"タグの書式が正しくありません（{detail}）",
            "前回の出力はタグの書式が正しくありませんでした（"
            + "、".join(
                {
                    "non_english": "タグの中身が英語でない",
                    "bad_scoped": "区間タグは soft, whisper, slow, fast, forceful, emphasis, stress の 7 種だけ",
                    "unmatched_close": "開いていない区間タグを閉じている",
                }[k]
                for k in extra
            )
            + "）。直してください。",
        )

    core = strip_artificial(cleaned, prep.prefix, prep.suffix)
    if core is None:
        raise TagError(
            "invalid_tags",
            "送った区間タグ（先頭の開きタグか末尾の閉じタグ）が残っていません",
            f"本文の先頭 {prep.prefix or '（なし）'} と末尾 {prep.suffix or '（なし）'} の区間タグはそのまま残してください。",
        )
    if keep:
        src_cleaned = check_and_clean(prep.sent, spec)[0]
        src_core = strip_artificial(src_cleaned, prep.prefix, prep.suffix)
        check_existing(src_core if src_core is not None else src_cleaned, core, spec)
        raw_core = strip_artificial(prep.sent, prep.prefix, prep.suffix)
        core = restore_existing(core, raw_core if raw_core is not None else prep.sent, spec)
    return prep.lead + core + prep.trail
