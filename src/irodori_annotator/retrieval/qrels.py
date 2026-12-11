"""判定（qrels）の入出力。1 行 `{"id", "clause", "tag", "grade", "source": "bundle"|"llm"}`。"""

from __future__ import annotations

import json
from pathlib import Path

from ..config import REPO_ROOT

Qrels = dict[tuple[str, int, str], int]  # (問い合わせ id, 節の番号, 記述) → grade


def default_qrels_path() -> Path:
    return REPO_ROOT / "tests" / "eval" / "retrieval_qrels.jsonl"


def load_qrels(path: Path | str) -> tuple[Qrels, dict[tuple[str, int, str], str]]:
    """(grade, source) を返す。無ければ空。"""
    grades: Qrels = {}
    sources: dict[tuple[str, int, str], str] = {}
    p = Path(path)
    if p.is_file():
        for line in p.read_text(encoding="utf-8").splitlines():
            if line.strip():
                r = json.loads(line)
                k = (r["id"], int(r["clause"]), r["tag"])
                grades[k] = int(r["grade"])
                sources[k] = r.get("source", "llm")
    return grades, sources


def append_qrels(path: Path | str, records: list[dict]) -> None:
    if not records:
        return
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    with p.open("a", encoding="utf-8", newline="\n") as f:
        for r in records:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")


def bundle_records(rows: list[dict]) -> list[dict]:
    """評価セットの元の正解（束から選ばれたもの）は grade 2 とする。"""
    return [
        {"id": r["id"], "clause": j, "tag": g, "grade": 2, "source": "bundle"}
        for r in rows
        for j, c in enumerate(r["clauses"])
        for g in c["gold"]
    ]
