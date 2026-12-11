"""仕様パックと辞書の配信（起動時に 1 回読み、gzip 済みの本体と ETag を持つ）。"""

from __future__ import annotations

import gzip
import hashlib
import json
from dataclasses import dataclass

from fastapi import APIRouter, Request, Response

from ..retrieval.corpus import dictionary_path, load_entries
from ..specs import SpecPack, classify_description

DESCRIPTION_COLUMNS = ["tag", "tier", "kind", "category", "ja"]


@dataclass
class Payload:
    plain: bytes
    gz: bytes
    etag: str  # 引用符つき


def _payload(obj: object, version: str) -> Payload:
    plain = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return Payload(plain, gzip.compress(plain, compresslevel=6), f'"{version}"')


def dictionary_version(spec: SpecPack) -> str:
    """dictionary.jsonl の sha256 の先頭 12 桁。ファイルがなければ tags.csv の値。"""
    path = dictionary_path(spec.id)
    if not path.is_file():
        path = spec.dir / "tags.csv"
    return hashlib.sha256(path.read_bytes()).hexdigest()[:12]


def build_description_rows(spec: SpecPack) -> list[list]:
    path = dictionary_path(spec.id)
    if path.is_file():
        return [
            [e.tag, e.tier, e.kind, e.category, e.ja if e.status == "ok" else ""] for e in load_entries(path)
        ]
    rows = []
    for t in spec.tags:
        kind, category = classify_description(t.tag, spec)
        rows.append([t.tag, t.tier, kind, category, ""])
    return rows


def _respond(request: Request, p: Payload) -> Response:
    headers = {"ETag": p.etag, "Cache-Control": "no-cache", "Vary": "Accept-Encoding"}
    inm = request.headers.get("if-none-match")
    if inm:
        tags = {t.strip().removeprefix("W/") for t in inm.split(",")}
        if p.etag in tags or "*" in tags:
            return Response(status_code=304, headers=headers)
    accepts_gzip = "gzip" in request.headers.get("accept-encoding", "").lower()
    if accepts_gzip:
        headers["Content-Encoding"] = "gzip"
    return Response(p.gz if accepts_gzip else p.plain, media_type="application/json", headers=headers)


def make_router(spec: SpecPack) -> APIRouter:
    version = dictionary_version(spec)
    spec_body = {**spec.raw, "id": spec.id, "dictionary_version": version}
    spec_hash = hashlib.sha256(json.dumps(spec_body, sort_keys=True, default=str).encode()).hexdigest()[:12]
    spec_payload = _payload(spec_body, f"{version}-{spec_hash}")
    desc_payload = _payload(
        {"columns": DESCRIPTION_COLUMNS, "rows": build_description_rows(spec)}, version
    )
    router = APIRouter(prefix="/api/v1")

    @router.get("/spec")
    def get_spec(request: Request) -> Response:
        return _respond(request, spec_payload)

    @router.get("/spec/descriptions")
    def get_descriptions(request: Request) -> Response:
        return _respond(request, desc_payload)

    return router
