"""設定の読み込み。`annotator.toml`（Git 管理外）を tomllib で読み、なければ既定値を使う。"""

from __future__ import annotations

import tomllib
from pathlib import Path
from typing import Literal

from dotenv import load_dotenv
from pydantic import BaseModel, Field

REPO_ROOT = Path(__file__).resolve().parents[2]


def _repo_path(value: str) -> Path:
    p = Path(value)
    return p if p.is_absolute() else REPO_ROOT / p


HOST = "127.0.0.1"  # 起動した PC からだけ使う。別の端末からの接続は想定しない（認証を持たない）


class ServerSettings(BaseModel):
    port: int = 7880


class TTSLaunchSettings(BaseModel):
    """Irodori-TTS-Server を本アプリから起動・停止するための設定（`[tts.launch]`。ないときは機能ごと無効）。"""

    command: list[str] = Field(default_factory=list)
    cwd: str = ""  # 相対パスはリポジトリ直下から
    env: dict[str, str] = Field(default_factory=dict)  # 親の環境変数に足す
    autostart: bool = False  # serve と同時に起動する（serve --with-tts でも同じ）
    stop_on_exit: bool = True  # 本アプリの終了時に、本アプリが起動したものを止める
    idle_stop_minutes: float = 0  # 最後の生成からこの分数で止める。0 なら止めない
    ready_timeout: float = 300  # 起動してから health が通るまで待つ秒数
    log_file: str = "data/tts-server.log"

    def resolve_cwd(self) -> Path:
        return _repo_path(self.cwd)

    def resolve_log_file(self) -> Path:
        return _repo_path(self.log_file)


class TTSSettings(BaseModel):
    launch: TTSLaunchSettings | None = None
    base_url: str = "http://127.0.0.1:8088"
    api_key_env: str | None = None  # TTS サーバーに API キーがあるとき、その環境変数名
    timeout: float = 600  # 生成の待ち時間（秒）


class SpecSettings(BaseModel):
    pack: str = "irodori-v5"


class SuggestSettings(BaseModel):
    """英語タグの提案（検索）。enabled = false なら埋め込みを使わず BM25 だけで答える。"""

    enabled: bool = True
    model: str = "cl-nagoya/ruri-v3-130m"
    tier_alpha: float = 0.5


class AutotagSettings(BaseModel):
    """自動タグ付けのチャンク分割（本文の文字数。タグは数えない）。"""

    chunk_min_chars: int = 300
    chunk_max_chars: int = 600
    chunk_hard_max_chars: int = 1500  # 区間タグの外で切れないときの最大
    context_chars: int = 600  # 直前の文脈として渡す文字数


class ModelSettings(BaseModel):
    """埋め込みモデルなどの保存先。リポジトリ直下からの相対パス、または絶対パス。"""

    cache_dir: str = "data/models"

    def resolve_cache_dir(self) -> Path:
        p = Path(self.cache_dir)
        return p if p.is_absolute() else REPO_ROOT / p


class Pricing(BaseModel):
    """費用の見積もり用（100 万トークンあたりのドル）。既定は muse-ember-1.1 の料金。"""

    input_per_million: float = 0.07
    output_per_million: float = 0.35

    def cost(self, prompt_tokens: int, completion_tokens: int) -> float:
        return (
            prompt_tokens * self.input_per_million + completion_tokens * self.output_per_million
        ) / 1_000_000


class LLMProfile(BaseModel):
    """OpenAI 互換 API の接続先とモデル。Meta 以外の例は annotator.example.toml。"""

    base_url: str = "https://api.meta.ai/v1"
    # Standard モデル（送った内容を Meta の学習に使わない）。muse-spark-1.3-contributor は安いが学習に使われる。
    model: str = "muse-ember-1.1"
    api_key_env: str = "META_API_KEY"  # 空文字ならキーを使わない（ローカルの LLM など）
    reasoning_effort: str | None = "low"  # 空文字なら送らない
    temperature: float | None = None  # None のときは送らない
    # json_schema：スキーマを API に渡して形を守らせる（strict）。
    # json_object：JSON であることだけを API に求め、スキーマはシステムプロンプトに書く（json_schema に未対応の API 用）。
    response_format: Literal["json_schema", "json_object"] = "json_schema"
    # 出力の上限を送るときの名前。OpenAI の推論モデル（o 系・GPT-5 系）は max_completion_tokens しか受け付けない。
    max_tokens_param: Literal["max_tokens", "max_completion_tokens"] = "max_tokens"
    concurrency: int = 8
    timeout: float = 600
    max_tokens: int = 16000
    max_retries: int = 5
    pricing: Pricing = Field(default_factory=Pricing)


class LLMSettings(BaseModel):
    default: str = "meta"
    profiles: dict[str, LLMProfile] = Field(default_factory=lambda: {"meta": LLMProfile()})

    def get_profile(self, name: str | None = None) -> LLMProfile:
        key = name or self.default
        if key not in self.profiles:
            raise KeyError(f"LLM プロファイル '{key}' が設定にありません（定義済み: {', '.join(self.profiles)}）")
        return self.profiles[key]


class StorageSettings(BaseModel):
    """文書とテイクの保存先。削除した文書は同じ階層の `trash`（`data/documents` なら `data/trash`）へ移す。"""

    dir: str = "data/documents"
    voice_notes: str = "data/voice_notes.json"  # 本アプリで登録した声のメモ

    def resolve_dir(self) -> Path:
        return _repo_path(self.dir)

    def resolve_voice_notes(self) -> Path:
        return _repo_path(self.voice_notes)


class Settings(BaseModel):
    server: ServerSettings = Field(default_factory=ServerSettings)
    tts: TTSSettings = Field(default_factory=TTSSettings)
    spec: SpecSettings = Field(default_factory=SpecSettings)
    llm: LLMSettings = Field(default_factory=LLMSettings)
    models: ModelSettings = Field(default_factory=ModelSettings)
    suggest: SuggestSettings = Field(default_factory=SuggestSettings)
    autotag: AutotagSettings = Field(default_factory=AutotagSettings)
    storage: StorageSettings = Field(default_factory=StorageSettings)


def load_settings(path: Path | str | None = None) -> Settings:
    """設定を読む。path 省略時は環境変数 `ANNOTATOR_CONFIG`、なければリポジトリ直下の `annotator.toml`。ファイルがなければ既定値。"""
    import os

    env = os.environ.get("ANNOTATOR_CONFIG", "").strip()
    p = Path(path) if path else Path(env) if env else REPO_ROOT / "annotator.toml"
    if not p.is_file():
        return Settings()
    with p.open("rb") as f:
        data = tomllib.load(f)
    return Settings.model_validate(data)


def setup_model_cache(settings: Settings | None = None) -> Path:
    """HF_HOME が未設定なら `<cache_dir>/hf` にする（C ドライブの既定の場所に落とさないため）。
    huggingface 系のライブラリを import する前に呼ぶ。"""
    import os

    global _hf_home_set_by_app
    cache = (settings or load_settings()).models.resolve_cache_dir()
    if "HF_HOME" not in os.environ:
        os.environ["HF_HOME"] = str(cache / "hf")
        _hf_home_set_by_app = True
    return cache


# setup_model_cache が HF_HOME を設定したか。TTS サーバーなど子プロセスには引き継がない（それぞれの既定の置き場を使わせる）。
_hf_home_set_by_app = False


def child_environ() -> dict[str, str]:
    """子プロセス用の環境変数。本アプリが足した HF_HOME は除く。"""
    import os

    env = dict(os.environ)
    if _hf_home_set_by_app:
        env.pop("HF_HOME", None)
    return env


def load_env() -> None:
    """リポジトリ直下の `.env` を環境変数に読み込む（既存の環境変数は上書きしない）。"""
    load_dotenv(REPO_ROOT / ".env", override=False)
