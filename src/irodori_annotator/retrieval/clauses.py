"""複合的な指示を節に分ける（design.md §5.2）。読点と、「ながら」「てから」などの接続で区切る。"""

from __future__ import annotations

import re

# 接続を表す語の直後で切る（語は前の節に残す）。
_CONNECTIVES = ("ながら", "つつ", "てから", "でから", "たあと", "た後", "てそれから")
_PUNCT = "、，,。.！!？?…"

# Python の後読みは固定長なので、語ごとに分けて並べる。
_BOUNDARY = re.compile("|".join(["(?<=[" + re.escape(_PUNCT) + "\\n])"] + [f"(?<={re.escape(w)})" for w in _CONNECTIVES]))
MIN_CLAUSE_CHARS = 2


def split_clauses(text: str) -> list[str]:
    """節に分ける。1 節しか取れなければ元の文を 1 要素で返す。句読点は節から取り除く。"""
    parts = [p.strip() for p in _BOUNDARY.split(text) if p and p.strip()]
    cleaned: list[str] = []
    for p in parts:
        c = p.strip(_PUNCT + " 　\n")
        if not c:
            continue
        # 短すぎる断片（「ね」など）は前の節につなぐ。
        if len(c) < MIN_CLAUSE_CHARS and cleaned:
            cleaned[-1] += c
        else:
            cleaned.append(c)
    return cleaned or [text.strip()]
