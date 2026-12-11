# Changelog

このファイルは [Keep a Changelog](https://keepachangelog.com/ja/1.1.0/) の形式に従う。

## [Unreleased]

## [0.1.0] - 2026-12-11

最初の公開版。

### Added
- タグ付きの台本エディター（CodeMirror 6）：`[` / `<` の補完、区間タグの対応と記述の検査、選択範囲を区間タグで囲むツールバー。
- 仕様パック `specs/irodori-v5/`：区間タグ・語彙規則による記述の分類など。本家 Irodori-TTS の `tags.csv` と `tag_examples.md` は同梱せず、`irodori-annotator spec fetch`（初回の `serve` などでは自動）で固定のコミットから取得し、sha256 で照合する。
- タグ辞書の構築 CLI（`irodori-annotator dict build`）：記述に日本語訳と分類を LLM で付ける。バッチ処理、検証、再試行、拒否時の分割、再開、dry-run。辞書はリポジトリに含めず、利用者が作る。辞書がなくてもアプリは起動する。
- 日本語からの英語タグ提案（`/api/v1/suggest`）：ruri-v3-130m の埋め込みと BM25 の融合。埋め込みが使えないときは BM25 だけで答える。日本語のまま書いたタグの置き換え。
- 自動タグ付け（`/api/v1/autotag`）：分割・並列・検証・1 回の再試行。用途と密度の指定、提案の仮表示と採否（Tab / Enter / Delete）、すべて採用は 1 回の取り消しで戻る。
- 音声の生成：Irodori-TTS-Server に文ごと・全文で生成を依頼する。長い全文はストリームで順に再生する。
- 文書とテイクの保存（`data/documents/`）：自動保存、`revision` による衝突の検出、テイク履歴（星・メモ・本文の差分・A/B の聞き比べ・書き出し）。
- 声の登録：ファイルやテイクから TTS サーバーに参照音声を登録し、日本語の表示名とメモを残す。
- TTS サーバーの起動・停止：設定 `[tts.launch]` のコマンドを本アプリから起動し、本アプリが起動したものだけを止める。
- 起動した PC からだけ使う：`127.0.0.1` で待ち受け、Host・Origin を検査する（悪意のあるサイトからの DNS リバインディングと書き込み要求を防ぐ）。
- 幅の狭い画面：幅 820px 未満でパネルを下からのシートに。
- LLM のプロファイル：OpenAI 互換の API を設定で切り替える。キーのいらない接続先（`api_key_env = ""`）、`response_format = "json_object"`、`max_tokens_param = "max_completion_tokens"`。設定例に Meta・OpenAI・Gemini・OpenRouter・Ollama。既定は Meta の `muse-ember-1.1`（Standard モデル。送った内容は学習に使われない）。
