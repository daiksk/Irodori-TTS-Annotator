"""タグの解析と検査（docs/markup.md）。TypeScript 版 web/src/markup/ と同じ挙動。"""

from .lint import apply_fixes, lint
from .parse import (
    build_scopes,
    describe,
    parse_descriptions,
    plain_text,
    spoken_length,
    tag_kind,
    tokenize,
)
from .types import (
    Description,
    Diagnostic,
    Fix,
    Scope,
    ScopeResult,
    Token,
)

__all__ = [
    "Description", "Diagnostic", "Fix", "Scope", "ScopeResult", "Token",
    "apply_fixes", "build_scopes", "describe", "lint", "parse_descriptions",
    "plain_text", "spoken_length", "tag_kind", "tokenize",
]
