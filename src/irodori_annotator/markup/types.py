"""タグの解析と検査（docs/markup.md）で使うデータ型。位置は Python の文字列の添字（コードポイント）。"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Literal

TokenType = Literal["text", "free", "open", "close", "bad_scoped"]
DescriptionKind = Literal["delivery", "event", "pause"]
TagKind = Literal["delivery", "event", "pause", "unknown"]
Severity = Literal["error", "warning", "info"]

# 辞書の参照関数：小文字にして前後の空白を除いた記述 -> (kind, category)。なければ None。
DescriptionLookup = Callable[[str], "tuple[str, str] | None"]


@dataclass
class Token:
    type: TokenType
    raw: str
    start: int
    end: int
    # open / close のときだけ：区間タグの名前
    name: str | None = None


@dataclass
class Description:
    # 前後の空白を除いた中身
    text: str
    # text の位置（文書全体の添字）。空の記述では start == end
    start: int
    end: int
    # カンマで区切った元の断片の範囲（空白を含む）
    raw_start: int
    raw_end: int


@dataclass
class Scope:
    name: str
    open: int
    close: int | None
    depth: int


@dataclass
class ScopeResult:
    scopes: list[Scope] = field(default_factory=list)
    unmatched_closes: list[int] = field(default_factory=list)
    crossing_closes: list[int] = field(default_factory=list)


@dataclass
class Fix:
    """text の [start, end) を insert で置き換える。"""

    start: int
    end: int
    insert: str


@dataclass
class Diagnostic:
    code: str
    severity: Severity
    token_index: int
    message: str
    start: int
    end: int
    fix: list[Fix] | None = None
