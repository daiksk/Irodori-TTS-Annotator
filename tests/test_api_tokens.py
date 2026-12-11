import pytest
from tokenizers import Tokenizer, models, pre_tokenizers

from irodori_annotator.text_normalize import normalize_text


@pytest.fixture
def fake_tokenizer(monkeypatch, tmp_path):
    """文字単位の小さなトークナイザー（ネットワークを使わない）。"""
    vocab = {"<unk>": 0}
    for ch in "[]<>/abcdefghijklmnopqrstuvwxyz,-! 　こんにちは。":
        vocab[ch] = len(vocab)
    tok = Tokenizer(models.WordLevel(vocab, unk_token="<unk>"))
    tok.pre_tokenizer = pre_tokenizers.Split("", "isolated")
    path = tmp_path / "tokenizer.json"
    tok.save(str(path))
    calls = []

    def fake_download(repo, filename, **kw):
        calls.append((repo, filename, kw))
        return str(path)

    monkeypatch.setattr("huggingface_hub.hf_hub_download", fake_download)
    return calls


def test_count_adds_bos_and_scoped_tokens(client, fake_tokenizer):
    # BOS(1) + こ・ん・に・ち・は(5) = 6
    assert client.post("/api/v1/tokens/count", json={"text": "こんにちは"}).json() == {"tokens": 6, "limit": 1024}
    # 区間タグは開き・閉じとも 1 トークン：BOS + <soft> + a + </soft> = 4
    assert client.post("/api/v1/tokens/count", json={"text": "<soft>a</soft>"}).json()["tokens"] == 4
    # 未知の <x> は特殊トークンではなく文字に分かれる：BOS + < x > a < / x > = 9
    assert client.post("/api/v1/tokens/count", json={"text": "<x>a</x>"}).json()["tokens"] == 9
    assert len(fake_tokenizer) == 1 and fake_tokenizer[0][1] == "tokenizer.json"  # 読み込みは 1 回だけ


def test_count_normalizes_like_the_model(client, fake_tokenizer):
    # 全角の「！」は NFKC で「!」になり 1 トークン
    a = client.post("/api/v1/tokens/count", json={"text": "a！"}).json()["tokens"]
    b = client.post("/api/v1/tokens/count", json={"text": "a!"}).json()["tokens"]
    assert a == b == 3


def test_count_too_long(client, fake_tokenizer):
    r = client.post("/api/v1/tokens/count", json={"text": "a" * 4097})
    assert r.status_code == 413 and r.json()["error"]["code"] == "text_too_long"
    assert client.post("/api/v1/tokens/count", json={"text": "a" * 4096}).status_code == 200


def test_count_invalid_body(client):
    r = client.post("/api/v1/tokens/count", json={})
    assert r.status_code == 400 and r.json()["error"]["code"] == "invalid_request"


def test_tokenizer_unavailable_then_retry(client, monkeypatch, fake_tokenizer):
    good = __import__("huggingface_hub").hf_hub_download  # fake_tokenizer が差し替えた関数

    def boom(*a, **k):
        raise OSError("offline")

    monkeypatch.setattr("huggingface_hub.hf_hub_download", boom)
    r = client.post("/api/v1/tokens/count", json={"text": "a"})
    assert r.status_code == 503 and r.json()["error"]["code"] == "tokenizer_unavailable"
    monkeypatch.setattr("huggingface_hub.hf_hub_download", good)  # 失敗は覚えず、次の要求でやり直す
    assert client.post("/api/v1/tokens/count", json={"text": "a"}).status_code == 200


def test_normalize_matches_known_cases():
    assert normalize_text("「えっ？」") == "えっ?"  # 外側の括弧を除き、全角？を半角にする
    assert normalize_text("[n]あ") == "[n]あ"  # タグは保たれる
    assert normalize_text("a...b") == "a…b"


@pytest.mark.network
def test_real_tokenizer_matches_model_counts(tmp_path):
    """本家の PretrainedTextTokenizer（transformers + register_special_tokens）で確かめた値。"""
    from irodori_annotator.config import load_settings
    from irodori_annotator.specs import load_spec
    from irodori_annotator.tokenizer import TokenCounter

    spec = load_spec("irodori-v5")
    c = TokenCounter(spec, load_settings().models.resolve_cache_dir())
    assert c.count("[calm, matter-of-fact]締め切りは<emphasis>金曜日</emphasis>です。") == 18
    assert c.count("こんにちは") == 2
    assert c.count("「えっ？」[soft gasp of surprise]…本当！？　ＡＢＣ１２３ ～ ...") == 24


def test_warm_loads_in_background(monkeypatch):
    """warm() は裏で読み込み、失敗しても例外を外に出さない。"""
    import threading

    from irodori_annotator.tokenizer import TokenCounter, TokenizerUnavailable

    calls = []
    done = threading.Event()

    def fake_load(self):
        calls.append(1)
        done.set()
        raise TokenizerUnavailable("offline")

    monkeypatch.setattr(TokenCounter, "_load", fake_load)
    counter = TokenCounter.__new__(TokenCounter)
    counter._tokenizer = None
    counter._lock = threading.Lock()
    counter.warm()
    assert done.wait(5)
    assert calls == [1]
