"""自動タグ付けの分割。本文の文字数（タグを除く）で目安の長さに切り、区間タグの外・文の切れ目を選ぶ。

- 切れ目は文の終わり（。！？!?）と改行。文の直後の閉じ区間タグ（`</soft>`）は前のチャンクに付き、
  話し方・音タグと開き区間タグは次のチャンクに付く（web の generation/sentence.ts と同じ）。
- できるだけ区間タグの外（深さ 0）で切る。切れないときはチャンクの最大を hard_max まで伸ばし、
  それでも切れなければ、送るときだけ末尾で区間を閉じ、次のチャンクの先頭で開き直す（人工のタグ）。
- replace のときは本文のタグを無視して切る（送るのはタグを外した本文）。
"""

from __future__ import annotations

from bisect import bisect_right
from dataclasses import dataclass

from ..markup import plain_text, tokenize
from ..markup.parse import JS_WHITESPACE
from ..specs import SpecPack

TERMINATORS = frozenset("。！？!?")
CLOSERS = frozenset("」』）)】〕”\"")
_WS = frozenset(JS_WHITESPACE)


@dataclass
class Chunk:
    index: int
    start: int
    end: int
    source: str  # 元の本文（タグ込み）。つなぐと要求の text に戻る
    prefix: str = ""  # 送るときだけ先頭に足す開き区間タグ（人工）
    suffix: str = ""  # 送るときだけ末尾に足す閉じ区間タグ（人工）

    def body(self, spec: SpecPack, keep: bool) -> str:
        """送る本文の元（前後の空白を含む）。replace ならタグを外したもの。"""
        return self.source if keep else plain_text(self.source, spec)


@dataclass
class Prepared:
    lead: str  # 前後の空白は LLM に送らず、結果にそのまま付け直す
    inner: str
    trail: str
    prefix: str
    suffix: str

    @property
    def sent(self) -> str:
        return self.prefix + self.inner + self.suffix

    def has_text(self, spec: SpecPack) -> bool:
        return any(ch not in _WS for ch in plain_text(self.inner, spec))


def prepare(chunk: Chunk, spec: SpecPack, keep: bool) -> Prepared:
    body = chunk.body(spec, keep)
    inner = body.strip(JS_WHITESPACE)
    if not inner:
        return Prepared(body, "", "", "", "")
    i = body.index(inner)
    return Prepared(body[:i], inner, body[i + len(inner) :], chunk.prefix, chunk.suffix)


def _candidates(text: str, tokens: list, keep: bool) -> dict[int, str]:
    """切れ目の候補 {位置: "para" | "sent"}。"""
    cands: dict[int, str] = {}

    def add(pos: int, kind: str) -> None:
        if 0 < pos < len(text) and cands.get(pos) != "para":
            cands[pos] = kind

    for ti, t in enumerate(tokens):
        if t.type != "text":
            continue
        raw = t.raw
        i = 0
        while i < len(raw):
            ch = raw[i]
            if ch in TERMINATORS:
                j = i + 1
                while j < len(raw) and (raw[j] in TERMINATORS or raw[j] in CLOSERS):
                    j += 1
            elif ch == "\n":
                j = i + 1
            else:
                i += 1
                continue
            newline = ch == "\n"
            while j < len(raw) and raw[j] in _WS:
                newline = newline or raw[j] == "\n"
                j += 1
            pos = t.start + j
            if j == len(raw) and keep:
                # 文の直後の閉じ区間タグは前のチャンクに付ける
                tj = ti + 1
                while tj < len(tokens) and tokens[tj].type == "close":
                    pos = tokens[tj].end
                    tj += 1
            add(pos, "para" if newline else "sent")
            i = j
    return cands


def split_chunks(
    text: str,
    spec: SpecPack,
    *,
    min_chars: int = 300,
    max_chars: int = 600,
    hard_max_chars: int = 1500,
    keep: bool = True,
) -> list[Chunk]:
    tokens = tokenize(text, spec)
    # plain_before[i]：text[:i] にある本文の文字数
    is_text = [False] * len(text)
    for t in tokens:
        if t.type == "text":
            for k in range(t.start, t.end):
                is_text[k] = True
    plain_before = [0] * (len(text) + 1)
    for i, f in enumerate(is_text):
        plain_before[i + 1] = plain_before[i] + (1 if f else 0)

    cands = sorted(_candidates(text, tokens, keep).items())
    positions = [p for p, _ in cands]

    # 候補の位置での開いている区間（keep のときだけ。replace はタグを送らないので常に空）
    stacks: dict[int, tuple[str, ...]] = {}
    if keep:
        stack: list[str] = []
        ti = 0
        for pos in positions:
            while ti < len(tokens) and tokens[ti].end <= pos:
                t = tokens[ti]
                if t.type == "open":
                    stack.append(t.name or "")
                elif t.type == "close" and t.name in stack:
                    del stack[len(stack) - 1 - stack[::-1].index(t.name)]
                ti += 1
            stacks[pos] = tuple(stack)

    def stack_at(pos: int) -> tuple[str, ...]:
        return stacks.get(pos, ()) if pos else ()

    bounds: list[int] = [0]
    cursor = 0
    while plain_before[-1] - plain_before[cursor] > max_chars:
        opts = []
        for k in range(bisect_right(positions, cursor), len(positions)):
            pos, kind = cands[k]
            opts.append((pos, kind, plain_before[pos] - plain_before[cursor], len(stack_at(pos))))
        chosen = _choose(opts, min_chars, max_chars, hard_max_chars)
        if chosen is None:
            break
        bounds.append(chosen)
        cursor = chosen
    bounds.append(len(text))

    chunks = []
    for i in range(len(bounds) - 1):
        s, e = bounds[i], bounds[i + 1]
        pre = stack_at(s) if i > 0 else ()
        suf = stack_at(e) if i < len(bounds) - 2 else ()
        chunks.append(
            Chunk(
                i, s, e, text[s:e],
                "".join(f"<{n}>" for n in pre),
                "".join(f"</{n}>" for n in reversed(suf)),
            )
        )
    return chunks


def _choose(opts: list[tuple[int, str, int, int]], lo: int, hi: int, hard: int) -> int | None:
    """切れ目を選ぶ。opts は (位置, 種類, 本文の文字数, 深さ)。選べなければ None（残りを 1 つにする）。"""
    if not opts:
        return None
    within = [o for o in opts if o[2] <= hi]
    d0 = [o for o in within if o[3] == 0]
    good = [o for o in d0 if o[2] >= lo]
    if good:
        para = [o for o in good if o[1] == "para"]
        return max(para or good, key=lambda o: o[2])[0]
    beyond0 = [o for o in opts if hi < o[2] <= hard and o[3] == 0]
    if d0:
        best = max(d0, key=lambda o: o[2])
        if best[2] * 2 >= lo or not beyond0:
            return best[0]
    if beyond0:
        return min(beyond0, key=lambda o: o[2])[0]
    if within:  # 区間の中で切る（人工のタグ）
        ok = [o for o in within if o[2] >= lo] or within
        return max(ok, key=lambda o: o[2])[0]
    return min(opts, key=lambda o: o[2])[0]  # 最大を超える 1 文。文の途中では切らない
