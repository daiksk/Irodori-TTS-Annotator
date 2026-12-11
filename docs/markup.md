# タグの解析と検査（markup）の仕様

設計 §4 の詳細。同じ解析器を Python（`src/irodori_annotator/markup/`）と TypeScript（`web/src/markup/`）に置き、
`tests/fixtures/markup/*.json` の共通テストケースで挙動を揃える。仕様の値（区間タグ、語彙規則、置き場所の規則、上限）は
仕様パックの `spec.yaml` から読み、コードに書き写さない。

## 1. 字句

`spec.yaml` の `tag_pattern`（`\[[^\[\]]*\]|<[^<>]*>`）に当たる部分をタグ、それ以外を本文とする。モデルの
`ANNOTATION_TAG_PATTERN` と同じなので、モデルがタグとして読む範囲と一致する。

| トークン | 条件 |
| --- | --- |
| `text` | タグでない部分。連続する本文は 1 トークン |
| `free` | `[...]` |
| `open` | `<name>`。name は `scoped_tags` の 7 種のどれか（完全一致、小文字、空白なし） |
| `close` | `</name>`。同上 |
| `bad_scoped` | 上の 2 つに当たらない `<...>`（`<Soft>`、`< soft>`、`<foo>`、`<>`） |

- 全トークンの `raw` をつなぐと入力に戻る。
- 対応しない `[` `]`（`[` だけ、`]` だけ）は本文の一部として扱い、検査で指摘する。
- 位置は各言語の文字列の添字（Python はコードポイント、TypeScript は UTF-16）。共通テストケースは位置を持たず、`raw` の並びで比べる。

### 記述

`free` の中身をカンマ（`,`）で区切ったものを記述とする。前後の空白を除いたものを `text`、元の位置も持つ。
空の記述（`[a,,b]` の 2 つ目、`[]`）も 1 つの記述として残し、検査で指摘する。

### 種類

記述の種類（`delivery` / `event` / `pause`）と分類は、辞書（`dictionary.jsonl`）にあればその値、なければ
`spec.yaml` の語彙規則で推定する（照合は小文字にして前後の空白を除いた記述で行う）。
語彙規則の語の取り出し：前後の空白を除き、ASCII の大文字だけを小文字にし、空白（JavaScript の `\s` と同じ集合）で区切り、
各語から英字・数字・ハイフン以外を除く（`breath/sigh` は 1 語 `breathsigh`）。期待値は `tests/fixtures/markup/classify.json`。
タグ全体の種類は、記述に `delivery` が 1 つでもあれば `delivery`、なければ `event` が 1 つでもあれば `event`、
それ以外は `pause`。日本語など英語でないタグは `unknown` とする。

## 2. 区間

`open` と `close` をスタックで対応づけ、区間 `{name, open, close, depth}` の一覧を作る。`depth` は外側から 0。

- `close` はスタックの中で同じ name の最も内側の `open` と対応づける。それより内側に開いたままの区間があれば「交差」。
- 対応する `open` がない `close` は「余分な閉じタグ」。
- 最後まで閉じない `open` は、本文の末尾まで続く区間とする（モデルの挙動と同じ）。

## 3. 検査

各指摘は `{code, severity, token_index, message}` と、自動修正できるものは `fix`（置換する範囲と文字列）を持つ。
`severity` は `error`（モデルが意図どおりに読まない）/ `warning`（効果が意図と違う可能性）/ `info`（推奨から外れる）。

| code | severity | 条件 | fix |
| --- | --- | --- | --- |
| `unclosed_scope` | warning | 閉じない `open` | 末尾に閉じタグを足す |
| `unmatched_close` | error | 対応する `open` がない `close` | 削除 |
| `crossing_scope` | warning | 交差する区間（内側の閉じ忘れを含む） | なし |
| `empty_scope` | warning | 区間の中に本文の文字（空白以外）がない | 開き・閉じを削除 |
| `bad_scoped` | error | `bad_scoped` トークン | 7 種のどれかに直せるもの（大文字・空白の違い）は直す、それ以外は削除 |
| `non_english` | error | `free` の中身に ASCII 以外の文字がある | なし（F2 の英語候補で置き換える） |
| `uppercase` | info | `free` の中身に大文字がある | 小文字にする |
| `empty_description` | warning | 空の記述 | 空の記述を除く（全部空ならタグを削除） |
| `stray_bracket` | warning | 対応しない `[` か `]` | なし |
| `mid_word` | info | 置き場所の規則（下記）に反する `free` | なし |
| `unknown_description` | info | 辞書にない記述（辞書を渡したときだけ） | なし（近い記述は別の API で示す） |
| `too_long` | error | 入力全体の文字数が `limits.input_chars` を超える | なし |

置き場所の規則（`mid_word`）：`free` の直前が行頭・タグ・`placement.after_chars` のどれかなら可。そうでなく、直後も
本文の文字（`after_chars` 以外）なら語中と見なす。行末のタグ、直後が別のタグのものは可。

## 4. 本文

- `plain_text(text)`：タグをすべて除いた本文。自動タグ付けの検証（本文の同一性）はこれを完全一致で比べる。
- `spoken_length(text)`：本文から空白を除いた文字数。

## 5. 共通テストケース

`tests/fixtures/markup/*.json`。1 ファイルに複数のケースを持つ。

```json
{
  "cases": [
    {
      "name": "delivery tag and emphasis",
      "input": "[calm, matter-of-fact]締め切りは<emphasis>金曜日</emphasis>です。",
      "tokens": [["free", "[calm, matter-of-fact]"], ["text", "締め切りは"], ["open", "<emphasis>"],
                 ["text", "金曜日"], ["close", "</emphasis>"], ["text", "です。"]],
      "descriptions": [["calm", "matter-of-fact"]],
      "tag_kinds": ["delivery"],
      "scopes": [["emphasis", 2, 4, 0]],
      "diagnostics": [],
      "plain_text": "締め切りは金曜日です。"
    }
  ]
}
```

- `descriptions`：`free` トークンごとの記述の `text` の並び。
- `tag_kinds`：`free` トークンごとのタグ全体の種類（辞書なし、語彙規則だけで判定した値）。
- `scopes`：`[name, open のトークン番号, close のトークン番号（閉じなければ null）, depth]`。
- `diagnostics`：`[code, token_index]` の並び（並びは token_index 順、同じなら code 順）。`fix` を持つものは
  `fixed` に修正をすべて当てた結果の文字列も書く。
- `known`（任意）：辞書にある記述の集合（小文字）。あるときだけ `unknown_description` を検査し、なければ辞書を渡さない。
- 省略したキーは比べない。
