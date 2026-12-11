# Annotator API（/api/v1）

バックエンドと Web UI の取り決め。M1 の範囲を定め、以降の段階で足していく。
エラーは `{"error": {"code": "...", "message": "..."}}`（HTTP ステータスは 4xx / 5xx）。`message` は日本語。

## 仕様パックと辞書

### `GET /api/v1/spec`
読み込み中の仕様パック `spec.yaml` の内容を JSON で返す（キーは spec.yaml と同じ snake_case）。加えて `id` と `dictionary_version`（`dictionary.jsonl` の sha256 の先頭 12 桁。辞書の取り直しの判断に使う）。

### `GET /api/v1/spec/descriptions`
辞書の全記述。エディターの補完・色分け・未収録の検査に使う。大きい（約 17,000 件）ので、列の配列で返し、gzip で圧縮して配る。`ETag` は `dictionary_version`。

```json
{
  "columns": ["tag", "tier", "kind", "category", "ja"],
  "rows": [["abrupt", 2, "delivery", "voice", "唐突に"], ...]
}
```

`dictionary.jsonl` がなければ `tags.csv` と語彙規則から作り、`ja` は空文字にする。

## トークン数

### `POST /api/v1/tokens/count`
本文のトークン数をモデルと同じトークナイザーで数える（design.md §4）。エディターは入力が止まって 500 ms 後に呼ぶ。

- 要求：`{"text": "..."}`（4096 文字まで。超えたら 413）
- 応答：`{"tokens": 123, "limit": 1024}`
- トークナイザーを用意できない（初回のダウンロードに失敗したなど）ときは 503 `tokenizer_unavailable`。エディターはこの表示を「数えられない」にする。

## 音声生成（Irodori-TTS-Server の中継）

接続先は設定 `[tts] base_url`。TTS サーバーに API キーがあるときは `[tts] api_key_env` の環境変数から `Authorization: Bearer` を付ける。

### `GET /api/v1/tts/status`
`{"reachable": true, "base_url": "http://127.0.0.1:8088"}`。TTS サーバーの `GET /health` に 2 秒で問い合わせる。届かなければ `reachable: false` と `message`。

### `GET /api/v1/tts/voices`
TTS サーバーの `GET /v1/audio/voices` の `data[].id` を `{"voices": ["alice", ...]}` で返す。

### `POST /api/v1/tts/speech`

```json
{
  "text": "[calm]こんにちは。",
  "speaker": {"type": "voice", "id": "alice"},
  "style_caption": "落ち着いた語り口",
  "seed": 1234,
  "cfg_scale_tag": 5.0,
  "num_steps": 40,
  "speed": 1.0,
  "stream": false
}
```

- `speaker`：`{"type": "voice", "id": ...}`（登録済みの声）/ `{"type": "caption", "voice_caption": ...}`（Voice キャプション）/ `{"type": "default"}`（サーバーの既定の声）。省略時は default。
- `style_caption`、`seed`、`cfg_scale_tag`、`num_steps`、`speed` は任意。省略したものは TTS サーバーに送らない。
- 中継先への要求：`model` は `irodori-tts`、`input` は `text`、`response_format` は `wav`。
  - 話者が voice なら `voice` に id を入れる。caption なら `voice` を送らず、`irodori.voice_caption` を入れる。
  - `irodori` には、ほかに `style_caption`、`seed`、`cfg_scale_tag`、`num_steps` を入れる。
  - `speed` は最上位に入れる。
- 送る前に検査する：`text` が空、`limits.input_chars` 超え → 400 / 413。
- `stream: false`：応答は `audio/wav` の本体。ヘッダー `X-Irodori-Seed` に実際の seed（中継先の応答に seed があれば）。
- `stream: true`：中継先に `stream_format: "sse"` を付けて要求し、`text/event-stream` をそのまま流す（`audio_chunk` / `done` イベント。各 `audio_chunk` の `data` は JSON で `index`、`text`、`audio_base64`、`seed`）。中継先のエラーは `event: error` と `data: {"code","message"}` で流して終える。
- 中継先のエラー：届かない → 502 `tts_unreachable`、503（モデル読み込み中・混雑）→ 503 `tts_busy`、4xx → 400 `tts_rejected`（`message` に中継先の詳細。トークン数超過もここに来る）。
- 生成を中断したいときは、ブラウザが要求を取り消す（fetch の AbortController）。バックエンドは中継先への要求も閉じる。

## Web UI の配信

`web/dist` があれば `/` で配る（SPA なので、`/api` 以外の未知のパスは `index.html`）。なければ `/` は「`npm run build` を実行してください」という案内を返す。開発中は Vite（`npm run dev`、5173）から `/api` をプロキシする。

## 英語タグの提案（M2）

design.md §5.2・§5.3 の検索（ruri-v3-130m の日本語訳索引 ＋ BM25、RRF、tier の加点）。

### `POST /api/v1/suggest`
日本語の語句や指示から、英語の記述の候補を返す。LLM は使わない（要件 F2-4）。目安 300 ms 以内。

- 要求：`{"query": "照れくさそうに、小さくため息", "k": 8, "split": true}`
  - `query`：1〜200 文字。`k`：節ごとの候補数（1〜30、既定 8）。`split`：節に分けるか（既定 true。1 つの記述だけを探す補完では false）。
- 応答：

```json
{
  "engine": "hybrid",
  "clauses": [
    {"text": "照れくさそうに", "candidates": [
      {"tag": "bashful", "tier": 1, "ja": "照れくさそうに", "kind": "delivery", "category": "emotion", "score": 0.031}
    ]},
    {"text": "小さくため息", "candidates": [ ... ]}
  ],
  "combined": [ ... ],
  "elapsed_ms": 42
}
```

- `engine`：`hybrid`（埋め込み ＋ BM25）か `bm25`（埋め込みを使えない、または準備中）。
- `clauses`：節ごとの候補。節に分けなかったときは 1 つ。
- `combined`：全文と節の結果を融合した 1 本の順位（k 件）。
- 埋め込みモデルと索引はサーバーの起動後に裏で読み込む。索引がなければ作る（CPU で 2 分程度）。その間は `bm25` で答える。

### `GET /api/v1/suggest/status`
`{"engine": "hybrid"|"bm25", "state": "ready"|"loading"|"building_index"|"unavailable", "message": "..."}`。

### `POST /api/v1/suggest/compose`（任意の追加操作、LLM を使う）
日本語の指示から、タグ 1 つ分の記述の組み合わせを LLM に組み立てさせる（要件 F2-2、F2-4）。

- 要求：`{"query": "少し震えながら照れくさそうに", "kind": "delivery"|"event"|null}`
- 処理：まず `/suggest` と同じ検索で候補を集め（節ごとに上位 15 件）、指示と候補を LLM に渡す。LLM は候補から 1〜3 個の記述を選んでタグを 1〜3 案作る。候補にない記述を使ってもよいが、その記述には `known: false` を付ける。
- 応答：`{"proposals": [{"tag": "[shy, trembling]", "descriptions": [{"text": "shy", "known": true, "ja": "恥ずかしそうに"}, ...], "note": "短い日本語の説明"}]}`
- LLM のエラーは種類を分けて返す：`llm_refusal`（拒否）、`llm_length`、`llm_error`（HTTP など）、`llm_unconfigured`（API キーがない）。いずれも 502 か 503。

## 自動タグ付け（M3）

design.md §6。対象の本文を分割して LLM に並列で送り、検証したタグ付きの本文をチャンクごとに返す。差分の計算と採否はエディター側で行う。

### `POST /api/v1/autotag`（`text/event-stream`）

```json
{
  "text": "対象の本文（選択範囲か全文。既存のタグを含んでよい）",
  "context_before": "対象の直前の本文（最大 600 文字。書き換えない参考情報）",
  "existing": "keep",
  "density": "normal",
  "use": "narration",
  "profile": null
}
```

- `existing`：`keep`（既存のタグを残して足す）/ `replace`（既存のタグを外して付け直す）。
- `density`：`low` / `normal` / `high`。`use`：`narration` / `conversation` / `acting` / `intimate`。
- `profile`：LLM の接続先プロファイル名。null なら設定の既定。
- `text` は 1〜20,000 文字。空や超過は 400。
- 位置（オフセット）はやりとりしない。エディターは、送った `text` と返ってきたチャンクのタグ付き本文から差分を作る。

イベント（順に流れる。`chunk` はチャンクが終わった順で、`index` の順とは限らない）：

| event | data |
| --- | --- |
| `plan` | `{"chunks": [{"index": 0, "source": "そのチャンクの元の本文（タグ込み）"}, ...]}`。`source` をつなぐと `text` に戻る |
| `chunk` | `{"index": 0, "status": "ok", "tagged": "タグ付きの本文", "attempts": 1}` または `{"index": 0, "status": "failed", "error": {"code", "message"}, "attempts": 2}` |
| `done` | `{"ok": 5, "failed": 1, "usage": {"prompt_tokens", "completion_tokens"}, "elapsed_ms"}` |
| `error` | 全体が始められないとき（LLM の設定がない等）。`{"code", "message"}` を流して終える |

- `chunk` の `tagged` は、`existing: keep` なら `source` の既存タグをすべて同じ位置に残したもの、`replace` なら既存タグを外した本文に新しいタグを付けたもの。どちらも `plain_text(tagged) == plain_text(source)`（タグを除いた本文が完全一致）を満たす。
- 失敗の `code`：`text_changed`（本文が変わった）、`invalid_tags`（書式の誤り）、`existing_lost`（keep で既存タグが消えた）、`llm_refusal`、`llm_length`、`llm_error`。失敗したチャンクは元のまま扱う。
- ブラウザが要求を取り消したら、送信前のチャンクは送らず、送信中の要求も閉じる。

## 文書とテイク（M4）

文書とテイクはバックエンドのファイルに保存する（設定 `[storage] dir = "data/documents"`）。

```text
data/documents/<doc_id>/document.json   # id, title, text, settings, created_at, updated_at, revision
data/documents/<doc_id>/takes.jsonl      # テイクのメタ情報（1 行 1 件。追記と書き換え）
data/documents/<doc_id>/takes/<take_id>.wav
data/trash/<doc_id>_<日時>/              # 削除した文書（手で消すまで残る）
```

- `doc_id` と `take_id` はサーバーが作る（`uuid4().hex[:12]`）。パスに使う前に `^[0-9a-f]{12}$` で検査する。
- 書き込みは一時ファイルに書いてから置き換える（途中で落ちても壊れない）。
- `settings` は画面の生成設定（話者・キャプション・seed・パラメーター・自動タグ付けのオプション）をそのまま入れる JSON オブジェクト。サーバーは中身を解釈しない（64 KiB まで）。

### `GET /api/v1/documents`
`{"documents": [{"id", "title", "updated_at", "chars", "takes"}]}`（更新の新しい順）。

### `POST /api/v1/documents`
`{"title": "無題", "text": "", "settings": {}}` → 201、文書の全体（`GET` と同じ形）。

### `GET /api/v1/documents/{id}`
`{"id", "title", "text", "settings", "created_at", "updated_at", "revision"}`。`revision` は保存のたびに 1 増える整数。

### `PUT /api/v1/documents/{id}`
`{"title", "text", "settings", "base_revision"}`（`title` と `settings` は省略可。省略すると元のまま）。
- `base_revision` が今の `revision` と違えば 409 `{"error": {"code": "conflict", "message", "current": <文書の全体>}}`。別のタブやウィンドウが先に保存した場合。
- `text` は 20,000 文字まで。成功すると文書の全体を返す。

### `DELETE /api/v1/documents/{id}`
`data/trash/` に移す。204。

### テイク
- `GET /api/v1/documents/{id}/takes` → `{"takes": [テイク]}`（新しい順）。
- `POST /api/v1/documents/{id}/takes`（`multipart/form-data`）：`audio`（WAV、50 MiB まで。先頭が `RIFF....WAVE` でなければ 400）と `meta`（JSON 文字列）。→ 201、テイク。
- `GET /api/v1/documents/{id}/takes/{take_id}/audio` → `audio/wav`。
- `PATCH /api/v1/documents/{id}/takes/{take_id}` `{"starred": bool, "note": str}`（どちらも省略可）→ テイク。
- `DELETE /api/v1/documents/{id}/takes/{take_id}` → 204（音声も消す）。

テイク：

```json
{
  "id": "…", "created_at": "ISO 8601",
  "target": "whole | selection | sentence", "text": "送った本文（タグ込み）", "carried": "足したものの説明 | null",
  "speaker": {…}, "style_caption": null, "seed": 123, "cfg_scale_tag": null, "num_steps": null, "speed": null,
  "duration": 4.52, "streamed": false, "starred": false, "note": ""
}
```

`meta` に来たキーのうち、上の形にあるものだけを保存する（`id`・`created_at`・`duration` はサーバーが決める。`duration` は WAV の見出しから計算）。

## 接続元の検査

本アプリは `127.0.0.1`（ポートは設定 `[server] port`）で待ち受け、起動した PC からだけ使う。認証は持たない。代わりに、ブラウザで開いた悪意のあるサイトからの操作を次の 2 つで防ぐ（`api/local_only.py`）。

- **Host ヘッダーの検査**：Host が `127.0.0.1`・`localhost`・`[::1]`（ポート付き可）以外なら 403 `{"error": {"code": "forbidden_host"}}`。悪いサイトが DNS リバインディングでこの API を叩き、LLM の費用を使うのを防ぐ。
- **書き込み要求の Origin 検査**：GET・HEAD 以外で `Origin` ヘッダーがあり、その host が要求の Host と違えば 403 `{"error": {"code": "forbidden_origin"}}`。`Origin` のない要求（CLI など）は通す。

## TTS サーバーの起動と停止（M4 追加）

設定 `[tts.launch]` があるときだけ使える。ないときは次の 3 つの API がすべて 404 `{"error": {"code": "launch_not_configured"}}` を返し、UI はボタンを出さない。

```toml
[tts.launch]
command = ["uv", "run", "--no-sync", "python", "-m", "irodori_openai_tts", "--host", "127.0.0.1", "--port", "8088"]
cwd = "C:/path/to/Irodori-TTS-Server"
env = { IRODORI_EMPTY_CACHE_INTERVAL = "1" }   # 親の環境変数に足す
autostart = false          # serve と同時に起動する（serve --with-tts でも同じ）
stop_on_exit = true        # 本アプリの終了時に、本アプリが起動したものを止める
idle_stop_minutes = 0      # 最後の生成からこの分数で止める。0 なら止めない
ready_timeout = 300        # 起動してから health が通るまで待つ秒数
log_file = "data/tts-server.log"
```

- 起動できるのは設定の `command` だけ。API はコマンドも引数も受け取らない。
- 止めるのは本アプリが起動したプロセス（とその子プロセス）だけ。外で起動された TTS サーバーには触らない。
- 起動の前に `base_url` の health が通れば、起動せずに `external`（外で動いている）とする。

### `GET /api/v1/tts/launch`
```json
{"state": "stopped | starting | running | stopping | external | failed",
 "managed": true, "pid": 1234, "started_at": "ISO 8601 | null", "ready_at": "ISO 8601 | null",
 "message": "失敗の理由など | null", "idle_stop_minutes": 0}
```
- `managed`：本アプリが起動したプロセスかどうか。

### `POST /api/v1/tts/launch`
起動する。202 と状態を返す（health が通るまで待たない。UI は `GET` を 2 秒おきに見る）。すでに `starting` / `running` / `external` なら 200 で今の状態。
- 起動後、`ready_timeout` 秒のうちに health が通らないか、その前にプロセスが終われば `failed`（`message` にログの末尾 1 行）。

### `DELETE /api/v1/tts/launch`
本アプリが起動したものを止める。202。`managed` でなければ 409 `{"code": "not_managed"}`。止め方は、Windows では `taskkill /T /F /PID`、それ以外ではプロセスグループに SIGTERM、10 秒で終わらなければ SIGKILL。

### `GET /api/v1/tts/launch/log?lines=200`
`log_file` の末尾（最大 1,000 行）を `{"lines": [...]}` で。

## 声の登録（M4 追加）

Irodori-TTS-Server の `POST/PUT/DELETE /v1/audio/voices` を中継する。声の ID は TTS サーバーの規則どおり ASCII の英数字・`_`・`-`（1〜64 文字。`none` は使えない）。本アプリ側でも先に検査して 400 を返す。

**名前と ID**：日本語で付けたい「名前」（`name`、1〜40 文字）は、ID とは別にメモに持つ。`voice_id` を省くと、名前が ID の規則に合えばその名前を、合わなければ `voice_<YYYYMMDD>_<4 桁の乱数>` を ID にする。名前も省けるが、UI は名前を主な入力にしている。

### `GET /api/v1/tts/voices`（拡張）
`{"voices": ["alice", ...], "details": [{"id": "alice", "name": "…", "note": "…", "source": {…} | null, "registered_at": "… | null"}]}`。`voices` は従来どおり。`details` は本アプリで登録した声のメモ（下記）を合わせたもの。メモのない声（フォルダーに直接置いた声）は `name: ""`、`note: ""`、`source: null`（ID がそのまま名前）。

### `POST /api/v1/tts/voices`（`multipart/form-data`）
`file`（音声。50 MiB まで）、`voice_id`（任意）、`name`（任意、40 文字まで）、`note`（任意、200 文字まで）、`replace`（`"true"` なら同じ ID を置き換える）。
- `replace` でなければ TTS サーバーの `POST`、そうなら `PUT` を呼ぶ。同じ ID があって `replace` でなければ 409 `{"code": "voice_exists"}`。
- 成功すると 201 `{"id", "name", "note", "source": null, "registered_at"}`。

### `POST /api/v1/documents/{doc_id}/takes/{take_id}/voice`
`{"voice_id", "name", "note", "replace": false}`（`voice_id`・`name`・`note` は任意）。保存済みのテイクの WAV を、その声として登録する（中身は上と同じ）。`source` にテイクの条件を残す：`{"doc_id", "take_id", "voice_caption", "style_caption", "seed", "text"}`（`text` は最初の 200 文字）。

### `PATCH /api/v1/tts/voices/{voice_id}`
`{"name", "note"}`（どちらも任意）。メモの更新だけを行い、TTS サーバーには触れない。200 で `{"id", "name", "note", "source", "registered_at"}`。メモのない声（本アプリで登録していない声）は 404 `{"code": "voice_not_editable"}`。

### `DELETE /api/v1/tts/voices/{voice_id}`
TTS サーバーの `DELETE` を呼び、メモも消す。204。アップロードではなくフォルダーに直接置いた声は TTS サーバーが 404 を返すので、そのまま 404 `{"code": "voice_not_deletable"}`（「TTS サーバーの voices フォルダーから消してください」）。規則に合わない ID（日本語名の声など）は、TTS サーバーに問い合わせずに同じ 404 を返す。

### メモ
`data/voice_notes.json`（`{voice_id: {"name", "note", "source", "registered_at"}}`）。書き込みは一時ファイルから置き換える。TTS サーバー側で消えた声のメモは一覧に出さない（ファイルからも消さない）。`name` のない古いメモは `name: ""` として扱う。
