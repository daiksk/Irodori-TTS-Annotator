"""語彙規則による記述の分類（spec.yaml の vocabulary）。

TypeScript 側にも同じ規則で作るため、規則以外の工夫は足さない。
"""

from __future__ import annotations

import re

from .loader import SpecPack

_NON_WORD = re.compile(r"[^A-Za-z0-9-]")
_UPPER = re.compile(r"[A-Z]")
# JavaScript の \s / trim() と同じ空白の集合（TypeScript 版と語の区切りを揃える）。
_JS_SPACE = "\t\n\v\f\r \u00a0\u1680" + "".join(map(chr, range(0x2000, 0x200B))) + "\u2028\u2029\u202f\u205f\u3000\ufeff"
_SPLIT = re.compile("[" + re.escape(_JS_SPACE) + "]+")


def _ascii_lower(text: str) -> str:
    return _UPPER.sub(lambda m: m.group(0).lower(), text)


def _words(text: str) -> list[str]:
    """空白で区切り、各語から英字・数字・ハイフン以外を除く。"""
    return [w for w in (_NON_WORD.sub("", p) for p in _SPLIT.split(text)) if w]


def classify_description(desc: str, spec: SpecPack) -> tuple[str, str]:
    """記述の (kind, category) を返す。

    1. 小文字にし、" of " があればその前だけを見る。
    2. 最後の語が event_heads のどれかに当たれば event（pause 分類なら pause）。
    3. 当たらなければ delivery。narration_words に当たる語があれば narration、
       見出し語が voice_heads なら voice、それ以外は emotion。
    """
    text = _ascii_lower(desc.strip(_JS_SPACE))
    if " of " in text:
        text = text.split(" of ", 1)[0]
    words = _words(text)
    head = words[-1] if words else ""
    vocab = spec.vocabulary
    for category, heads in vocab.event_heads.items():
        if head in heads:
            return ("pause" if category == "pause" else "event", category)
    if any(w in vocab.narration_words for w in words):
        return "delivery", "narration"
    if head in vocab.voice_heads:
        return "delivery", "voice"
    return "delivery", "emotion"
