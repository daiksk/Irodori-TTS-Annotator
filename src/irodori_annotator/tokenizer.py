"""モデルと同じ数え方のトークン数。

irodori_tts の `PretrainedTextTokenizer.encode` と同じ手順：
  1. `normalize_text(text, preserve_tags=True)` で整え、前後の空白を除く（`conditioning_text`）。
  2. `tokenizer.json` で `add_special_tokens=False` のままエンコードする。
  3. `add_bos` なら先頭に BOS を 1 つ足す。
区間タグ 14 個（開き・閉じ）は、モデルと同じく特殊トークン（`normalized=False`）として語彙に足す。
"""

from __future__ import annotations

import threading
from pathlib import Path

from .specs import SpecPack
from .text_normalize import normalize_text


class TokenizerUnavailable(RuntimeError):
    """トークナイザーを用意できない（取得に失敗した、など）。"""


def scoped_special_tokens(spec: SpecPack) -> list[str]:
    """spec.yaml の scoped_tags の順に、開き・閉じを並べる。"""
    names = [t["name"] for t in spec.raw.get("scoped_tags") or []]
    return [tok for n in names for tok in (f"<{n}>", f"</{n}>")]


class TokenCounter:
    def __init__(self, spec: SpecPack, cache_dir: Path) -> None:
        tk = spec.raw.get("tokenizer") or {}
        self.repo: str = tk.get("repo", "sbintuitions/modernbert-ja-310m")
        self.add_bos: bool = bool(tk.get("add_bos", True))
        self.special_tokens = scoped_special_tokens(spec)
        self.cache_dir = cache_dir
        self._tokenizer = None
        self._lock = threading.Lock()

    def _load(self):
        from huggingface_hub import hf_hub_download
        from tokenizers import AddedToken, Tokenizer

        try:
            try:
                # 手元にあればネットワークに問い合わせない（更新の確認で初回の数えが遅れるのを避ける）
                path = hf_hub_download(
                    self.repo, "tokenizer.json", cache_dir=str(self.cache_dir), local_files_only=True
                )
            except Exception:  # noqa: BLE001 - 手元にないときだけ取得する
                path = hf_hub_download(self.repo, "tokenizer.json", cache_dir=str(self.cache_dir))
            tok = Tokenizer.from_file(path)
        except Exception as e:  # ネットワーク、認証、壊れたファイルなど
            raise TokenizerUnavailable(f"トークナイザー {self.repo} を用意できません：{e}") from e
        tok.no_padding()
        tok.no_truncation()
        tok.add_special_tokens([AddedToken(t, normalized=False, special=True) for t in self.special_tokens])
        return tok

    def get(self):
        """初回の呼び出しで読み込む。失敗は覚えず、次の要求でやり直す。"""
        if self._tokenizer is None:
            with self._lock:
                if self._tokenizer is None:
                    self._tokenizer = self._load()
        return self._tokenizer

    def warm(self) -> None:
        """裏のスレッドで読み込んでおく（失敗は無視し、要求のときにやり直す）。"""

        def run() -> None:
            try:
                self.get()
            except TokenizerUnavailable:
                pass

        threading.Thread(target=run, name="tokenizer-loader", daemon=True).start()

    def count(self, text: str) -> int:
        tok = self.get()
        body = normalize_text(text).strip()
        n = len(tok.encode(body, add_special_tokens=False).ids)
        return n + 1 if self.add_bos else n
