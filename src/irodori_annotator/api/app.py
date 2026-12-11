from __future__ import annotations

import contextlib
import os
from pathlib import Path

from fastapi import FastAPI

from .. import __version__
from ..config import REPO_ROOT, Settings, load_settings
from ..retrieval.service import SuggestService
from ..specs import load_spec
from ..storage import DocumentStore, VoiceNotes
from ..tokenizer import TokenCounter
from ..tts.launcher import TTSLauncher
from . import autotag, documents, spec_routes, suggest, tokens, tts, tts_launch, voices
from .errors import install_error_handlers
from .local_only import LocalOnlyMiddleware
from .web import install_web


def create_app(
    settings: Settings | None = None,
    web_dist: Path | None = None,
    suggest_service: SuggestService | None = None,
) -> FastAPI:
    settings = settings or load_settings()
    spec = load_spec(settings.spec.pack)
    counter = TokenCounter(spec, settings.models.resolve_cache_dir())

    service = suggest_service or SuggestService(settings, spec.id)
    launch = settings.tts.launch
    launcher: TTSLauncher | None = None
    if launch is not None:
        key_env = settings.tts.api_key_env

        def auth_headers() -> dict[str, str]:
            key = os.environ.get(key_env) if key_env else None
            return {"Authorization": f"Bearer {key}"} if key else {}

        launcher = TTSLauncher(launch, settings.tts.base_url, auth_headers)

    @contextlib.asynccontextmanager
    async def lifespan(_: FastAPI):
        if launcher is not None and launch is not None and launch.autostart:
            await launcher.start()  # health は待たない
        try:
            yield
        finally:
            if launcher is not None:
                await launcher.shutdown()

    app = FastAPI(title="Irodori-TTS Annotator", version=__version__, lifespan=lifespan)
    app.state.launcher = launcher
    app.state.settings = settings
    app.state.spec = spec
    app.state.token_counter = counter
    app.state.suggest = service
    install_error_handlers(app)

    @app.get("/api/v1/health")
    def health() -> dict:
        return {"status": "ok", "version": __version__, "spec_pack": settings.spec.pack}

    app.include_router(spec_routes.make_router(spec))
    app.include_router(tokens.make_router(spec, counter))
    app.include_router(suggest.make_router(settings, spec, service))
    app.include_router(autotag.make_router(settings, spec))
    app.include_router(tts.make_router(settings, spec, launcher))
    app.include_router(tts_launch.make_router(launcher))
    store = DocumentStore(settings.storage.resolve_dir())
    app.state.store = store
    app.include_router(documents.make_router(store))
    app.include_router(voices.make_router(settings, store, VoiceNotes(settings.storage.resolve_voice_notes())))
    install_web(app, web_dist if web_dist is not None else REPO_ROOT / "web" / "dist")  # 最後（全パスを受ける）
    app.add_middleware(LocalOnlyMiddleware)
    return app
