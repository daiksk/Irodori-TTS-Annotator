"""タグ辞書の構築（design.md §5.1）。tags.csv の記述を LLM で日本語訳・分類する。"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ..config import REPO_ROOT, Pricing
from ..specs import SpecPack, classify_description

SCHEMA_NAME = "dictionary_items"
USER_INSTRUCTION = "次の記述の配列について、入力と同じ順で全ての記述に項目を付けてください。\n"
REFUSED_SPLIT_MIN = 10  # この件数以下で拒否されたら refused にする
OUTPUT_TOKENS_PER_TAG = 60


def build_schema(spec: SpecPack) -> dict:
    return {
        "type": "object",
        "properties": {
            "items": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "tag": {"type": "string"},
                        "ja": {"type": "string"},
                        "ja_alt": {"type": "array", "items": {"type": "string"}},
                        "kind": {"type": "string", "enum": list(spec.kinds)},
                        "category": {"type": "string", "enum": list(spec.categories)},
                    },
                    "required": ["tag", "ja", "ja_alt", "kind", "category"],
                    "additionalProperties": False,
                },
            }
        },
        "required": ["items"],
        "additionalProperties": False,
    }


def batch_id(tags: list[str]) -> str:
    """バッチ内の最初と最後の記述と件数から決める ID（同じ入力なら同じ）。"""
    raw = json.dumps([tags[0], tags[-1], len(tags)], ensure_ascii=False)
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:12]


def make_batches(tags: list[str], size: int) -> list[list[str]]:
    return [tags[i : i + size] for i in range(0, len(tags), size)]


# 日本語の言い回しに混じった英単語（3 文字以上）やラテン文字の拡張（ベトナム語など）。MC や DJ のような 2 文字の略語は残す。
_FOREIGN = re.compile(r"[A-Za-z]{3,}|[\u00c0-\u024f\u1e00-\u1eff]")


class ValidationError(Exception):
    pass


def validate_items(tags: list[str], parsed: dict, spec: SpecPack) -> list[dict]:
    """応答を検証して正規化した項目（status=ok）を返す。失敗時は ValidationError。"""
    items = parsed.get("items")
    if not isinstance(items, list):
        raise ValidationError("items が配列ではありません")
    if [i.get("tag") if isinstance(i, dict) else None for i in items] != tags:
        raise ValidationError(f"tag の集合・順序が入力と一致しません（入力 {len(tags)} 件、応答 {len(items)} 件）")
    out = []
    for it in items:
        tag = it["tag"]
        kind, category = it.get("kind"), it.get("category")
        if kind not in spec.kinds:
            raise ValidationError(f"{tag!r}: kind が不正です: {kind!r}")
        if category not in spec.categories:
            raise ValidationError(f"{tag!r}: category が不正です: {category!r}")
        ja = it.get("ja")
        if not isinstance(ja, str) or not ja.strip():
            raise ValidationError(f"{tag!r}: ja が空です")
        ja = ja.strip()
        if kind == "pause":
            category = "pause"
        elif kind == "delivery" and category == "pause":
            # 話し方に「間」の分類は付けない。泣き声の調子（cry）などの音の分類は、話し方としても妥当なので許す。
            category = "other"
        alts: list[str] = []
        for a in it.get("ja_alt") or []:
            a = a.strip() if isinstance(a, str) else ""
            if a and a != ja and a not in alts and not _FOREIGN.search(a):
                alts.append(a)
        out.append(
            {"tag": tag, "ja": ja, "ja_alt": alts[:3], "kind": kind, "category": category, "status": "ok"}
        )
    return out


def refused_item(tag: str, spec: SpecPack) -> dict:
    kind, category = classify_description(tag, spec)
    return {"tag": tag, "ja": "", "ja_alt": [], "kind": kind, "category": category, "status": "refused"}


@dataclass
class Totals:
    prompt_tokens: int = 0
    completion_tokens: int = 0
    done_batches: int = 0
    total_batches: int = 0
    failed: list[str] = field(default_factory=list)

    def add(self, usage: dict) -> None:
        self.prompt_tokens += usage.get("prompt_tokens", 0)
        self.completion_tokens += usage.get("completion_tokens", 0)


@dataclass
class BuildResult:
    totals: Totals
    cost: float
    complete: bool
    remaining: int
    output_path: Path | None
    requests_sent: int = 0


def estimate(spec: SpecPack, batches: list[list[str]], pricing: Pricing) -> dict:
    """文字数ベースの粗い見積もり。"""
    system_tokens = len(spec.dictionary_prompt())  # 日本語主体: 1 文字 ≒ 1 トークン
    schema_tokens = len(json.dumps(build_schema(spec))) // 4
    inp = 0
    out = 0
    for b in batches:
        inp += system_tokens + schema_tokens + len(USER_INSTRUCTION) + len(json.dumps(b, ensure_ascii=False)) // 4
        out += OUTPUT_TOKENS_PER_TAG * len(b)
    return {
        "requests": len(batches),
        "input_tokens": inp,
        "output_tokens": out,
        "cost": pricing.cost(inp, out),
    }


def _load_done(path: Path) -> dict[str, list[dict]]:
    done: dict[str, list[dict]] = {}
    if path.is_file():
        for line in path.read_text(encoding="utf-8").splitlines():
            if line.strip():
                rec = json.loads(line)
                done[rec["batch_id"]] = rec["items"]
    return done


async def _process(
    client: Any, spec: SpecPack, system: str, schema: dict, tags: list[str], totals: Totals, counter: list[int]
) -> list[dict]:
    """1 グループ分を処理して項目を返す。拒否は半分に割る。失敗時は ValidationError / RuntimeError。"""
    user = USER_INSTRUCTION + json.dumps(tags, ensure_ascii=False)
    last_error = ""
    for _attempt in range(2):
        counter[0] += 1
        res = await client.complete_json(system, user, SCHEMA_NAME, schema)
        totals.add(res.usage)
        if res.error == "refusal":
            if len(tags) <= REFUSED_SPLIT_MIN:
                return [refused_item(t, spec) for t in tags]
            mid = len(tags) // 2
            left = await _process(client, spec, system, schema, tags[:mid], totals, counter)
            right = await _process(client, spec, system, schema, tags[mid:], totals, counter)
            return left + right
        if res.error:
            last_error = f"{res.error}: {res.error_detail}"
            continue
        try:
            return validate_items(tags, res.parsed or {}, spec)
        except ValidationError as e:
            last_error = f"検証失敗: {e}"
    raise RuntimeError(last_error)


async def build_dictionary(
    spec: SpecPack,
    client: Any,
    pricing: Pricing,
    *,
    batch_size: int = 100,
    limit: int | None = None,
    concurrency: int = 8,
    data_dir: Path | None = None,
    progress: Callable[[str], None] | None = None,
) -> BuildResult:
    say = progress or (lambda m: print(m, file=sys.stderr))
    entries = spec.tags[:limit] if limit else spec.tags
    tags = [e.tag for e in entries]
    batches = make_batches(tags, batch_size)
    work_dir = (data_dir or REPO_ROOT / "data") / "dict_build" / spec.id
    work_dir.mkdir(parents=True, exist_ok=True)
    log_path = work_dir / "batches.jsonl"
    done = _load_done(log_path)
    totals = Totals(total_batches=len(batches))
    pending = [b for b in batches if batch_id(b) not in done]
    totals.done_batches = len(batches) - len(pending)
    if totals.done_batches:
        say(f"再開：{totals.done_batches}/{len(batches)} バッチは完了済み")
    system = spec.dictionary_prompt()
    schema = build_schema(spec)
    counter = [0]
    limiter = asyncio.Semaphore(max(1, concurrency))

    def report() -> None:
        cost = pricing.cost(totals.prompt_tokens, totals.completion_tokens)
        say(
            f"進捗 {totals.done_batches}/{totals.total_batches} バッチ  "
            f"トークン 入力 {totals.prompt_tokens:,} / 出力 {totals.completion_tokens:,}  "
            f"費用 ${cost:.4f}"
        )

    async def run_one(b: list[str]) -> None:
        async with limiter:
            local = Totals()
            try:
                items = await _process(client, spec, system, schema, b, local, counter)
            except RuntimeError as e:
                totals.add({"prompt_tokens": local.prompt_tokens, "completion_tokens": local.completion_tokens})
                totals.failed.append(batch_id(b))
                say(f"失敗 バッチ {batch_id(b)}（{b[0]!r} ほか {len(b)} 件）: {e}")
                return
        totals.add({"prompt_tokens": local.prompt_tokens, "completion_tokens": local.completion_tokens})
        rec = {
            "batch_id": batch_id(b),
            "items": items,
            "usage": {"prompt_tokens": local.prompt_tokens, "completion_tokens": local.completion_tokens},
            "time": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        }
        with log_path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
        done[batch_id(b)] = items
        totals.done_batches += 1
        report()

    await asyncio.gather(*(run_one(b) for b in pending))

    by_tag = {it["tag"]: it for items in done.values() for it in items}
    missing = [t for t in tags if t not in by_tag]
    cost = pricing.cost(totals.prompt_tokens, totals.completion_tokens)
    if missing:
        say(f"未完了：残り {len(missing)} 件（失敗バッチ {len(totals.failed)}）。再実行すると続きから行います。")
        return BuildResult(totals, cost, False, len(missing), None, counter[0])
    out = work_dir / "dictionary.partial.jsonl" if limit else spec.dir / "dictionary.jsonl"
    with out.open("w", encoding="utf-8", newline="\n") as f:
        for e in entries:
            it = by_tag[e.tag]
            row = {
                "tag": e.tag,
                "tier": e.tier,
                "ja": it["ja"],
                "ja_alt": it["ja_alt"],
                "kind": it["kind"],
                "category": it["category"],
                "status": it["status"],
            }
            f.write(json.dumps(row, ensure_ascii=False) + "\n")
    say(f"書き出しました：{out}（{len(entries)} 件）")
    return BuildResult(totals, cost, True, 0, out, counter[0])
