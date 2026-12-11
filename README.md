# Irodori-TTS Annotator

日本語 | [English](README.en.md)

[Irodori-TTS](https://github.com/Aratako/Irodori-TTS) v5 の自然言語タグ（`[...]` と区間タグ `<...>`）を付けながら台本を書き、そのまま音声を生成する**非公式** Web GUI です。
本アプリはIrodori-TTS v5が利用できることを前提とします。Irodori-TTSの詳細は本家をご覧ください。

## できること

- **タグ付きの台本エディター**：`[` / `<` で英語タグを補完、区間タグの対応の検査、選択範囲をタグで囲む。
- **日本語からタグを探す**：「恥ずかしそうに」などの日本語から英語タグの候補を出し、日本語のまま書いたタグを英語に置き換える。
- **自動タグ付け**：タグのない本文に、LLM がタグを提案する。提案は仮表示され、1 つずつ採否を決められる。
- **音声の生成**：[Irodori-TTS-Server](https://github.com/Aratako/Irodori-TTS-Server) で文ごと・全文を生成し、テイクを保存して聞き比べる。参照音声（声）の登録もできる。

## 必要なもの

- Python 3.12 と [uv](https://docs.astral.sh/uv/)
- Node.js 22 以上（Web UI のビルド）
- 音声の生成：[Irodori-TTS-Server](https://github.com/Aratako/Irodori-TTS-Server)（既定は `http://127.0.0.1:8088`）
- LLM を使う機能（タグ辞書の構築、自動タグ付け、タグの作文）：OpenAI 互換の API とその API キー。既定の設定は Meta Model API の Muse Ember（`muse-ember-1.1`）

開発と動作の確認は Windows で行っています。コマンドの例も PowerShell です。

## セットアップ

```powershell
uv sync --extra retrieval      # 日本語からのタグ検索に埋め込みモデルを使うとき。使わないなら --extra retrieval は不要
cd web
npm install
npm run build
cd ..
```

本家 Irodori-TTS のタグの一覧（`tags.csv`）と用例（`tag_examples.md`）を取得する必要があります。初回の `serve` などで本家の固定のコミットから自動で取得します（`uv run irodori-annotator spec fetch` で先に取得することもできます）。

設定を変えるときは、`annotator.example.toml` を `annotator.toml` にコピーして編集してください。

## LLM の選び方

タグ辞書の構築、自動タグ付け、タグの作文に使用します（エディター、英語タグの補完と検査、音声の生成はLLMなしでも使えます）。
OpenAI 互換の Chat Completions API ならどれでも使えます。API キーは、`.env.example` をリポジトリ直下の `.env` にコピーして書いてください（`.env` は Git 管理外）。

> [!IMPORTANT]
> LLM を使う機能は、台本の本文やタグの記述を、設定した API の提供元に送ります。使う API の利用規約・利用ポリシーと、送った内容の扱い（学習に使われるかどうか）を確かめてください。詳しくは [注意事項と免責](#注意事項と免責) を参照してください。

```dotenv
META_API_KEY=...     # 既定（Meta の Muse Ember）を使うとき
OPENAI_API_KEY=...   # OpenAI に切り替えるとき
```

どの API を使うかは、`annotator.toml` のプロファイルで決めます。`[llm] default` で選んだものが使われ、CLI では `--profile` で一時的に替えられます。

```toml
[llm]
default = "openai"

[llm.profiles.openai]
base_url = "https://api.openai.com/v1"
model = "gpt-5.4-mini"
api_key_env = "OPENAI_API_KEY"            # キーそのものではなく、環境変数の名前
reasoning_effort = "low"
max_tokens_param = "max_completion_tokens" # OpenAI の推論モデルに必要
```

`annotator.example.toml` に、Meta、OpenAI、Gemini、OpenRouter、Ollama（ローカル）の例があります。

| 項目 | 説明 |
| --- | --- |
| `api_key_env` | キーの環境変数名。空文字ならキーを使わない（Ollama・LM Studio などのローカルの LLM） |
| `reasoning_effort` | 推論の深さ。対応していないモデルでは空文字にする（送らない） |
| `response_format` | `json_schema`（既定。スキーマを API に渡して形を守らせる）か `json_object`（JSON であることだけを求め、スキーマはプロンプトに書く。`json_schema` に未対応の API 用） |
| `max_tokens_param` | 出力の上限を送るときの名前。`max_tokens`（既定）か `max_completion_tokens` |

動作を確かめているのは、Meta の Muse Ember（`muse-ember-1.1`、既定）・Muse Spark（`muse-spark-1.3`、`muse-spark-1.3-contributor`）およびOpenAI の `gpt-6-luna`（`json_schema`・`json_object` の両方）です。

## タグ辞書の構築

日本語からタグを探す機能は、タグの記述（本家から取得した `specs/irodori-v5/tags.csv` の約 17,000 件）に日本語訳を付けたタグ辞書 `specs/irodori-v5/dictionary.jsonl` を使います。
辞書は自分の API キーで一度だけ作る必要があります（既定の Muse Ember で約 0.4 ドルの見込みです。`--dry-run` で見積もれます）。

```powershell
uv run irodori-annotator dict build --dry-run   # 件数と費用の見積もりだけ
uv run irodori-annotator dict build --limit 200 # 試し打ち（data/dict_build/ に出力）
uv run irodori-annotator dict build             # 本番。中断しても再実行で続きから
uv run irodori-annotator dict build --profile openai  # 既定以外のプロファイルで作る
```

## 日本語からのタグ検索（埋め込み索引）

日本語の指示から英語の記述を探す検索は、埋め込みモデル（`cl-nagoya/ruri-v3-130m`）と BM25 を組み合わせて使用します。`--extra retrieval` を入れなければ BM25 だけで動きます（`/api/v1/suggest/status` が `engine: "bm25"` を返す）。specs/irodori-v5/index/ に保存されます。

```powershell
uv run irodori-annotator index build
```

索引を作っていない場合、`serve` の起動後に裏で作られます。モデルは `[models] cache_dir`（既定は `data/models`）に保存されます。`[suggest]` で無効化（`enabled = false`）やモデルの変更ができます。

## 起動

```powershell
uv run irodori-annotator serve
```

ブラウザで `http://127.0.0.1:7880/` を開きます。初回は torch の読み込みに数分かかることがあります。

Irodori-TTS-Server も本アプリから起動・停止できます。`annotator.toml` の `[tts.launch]` にサーバーの起動コマンドと作業フォルダーを書くと、生成パネルに「起動」ボタンが出ます（`serve --with-tts` で同時に起動）。

文書とテイク（生成した音声）は `data/documents` に保存されます（設定 `[storage] dir`）。削除した文書は `data/trash` に移るだけで、手で消すまで残ります。

## 開発

```powershell
uv sync --extra dev --extra retrieval
uv run pytest
uv run ruff check .
cd web
npm run dev        # http://localhost:5173（バックエンドを別に起動しておく）
npm run dev:mock   # バックエンドなしで UI だけ動かす
npm test
npm run typecheck
npm run e2e        # モックでの通し確認（Google Chrome と、タグ辞書が必要）
```

要件は [docs/requirements.md](docs/requirements.md)、設計は [docs/design.md](docs/design.md)、API は [docs/api.md](docs/api.md) にあります。

## 注意事項と免責

- 本アプリは、本家 Irodori-TTS の作者とは関係のない非公式のツールです。
- 本アプリは MIT ライセンスのもと「現状のまま」提供され、いかなる保証もありません。本アプリの利用によって生じた損害について、作者は責任を負いません（[LICENSE](LICENSE)）。
- 生成した音声の利用はIrodori-TTS のモデルのライセンスに従ってください。

### LLM の利用について

- **使う API の利用規約・利用ポリシーに従ってください。** このツールは API キーを配らず、利用者が自分のキーと契約で API を呼びます。送った内容がどう扱われるかにもご注意ください。
- **成人向け表現の利用可否はモデルに依存します。** API によっては利用ポリシーに触れたり、拒否されたりすることがあります。辞書の構築は、拒否された記述を `refused` として残して続けます。
- **LLM の出力をAI モデルの学習用データとして配らないでください。** 多くの API の規約は、出力を使って競合するモデルを作ることを禁じています。このツールは出力をアプリの中で使うだけで、AIの学習に使用されることを想定しません。

## ライセンス

[MIT](LICENSE)。

本家 [Irodori-TTS](https://github.com/Aratako/Irodori-TTS) から取得したファイル（`docs/tags.csv`、`docs/tag_examples.md`）には本家のライセンスが適用されます。

## 開発について

このツールは [Claude Code](https://claude.com/claude-code)（Anthropic）と共同で開発しました。
