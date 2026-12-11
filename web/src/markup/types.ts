// タグの解析と検査（docs/markup.md）で使う型。DOM にも React にも依存しない。

export interface Vocabulary {
  /** 見出し語（最後の語）→ 分類。分類が "pause" なら kind は pause、それ以外は event。 */
  eventHeads: Record<string, string[]>;
  voiceHeads: string[];
  narrationWords: string[];
}

/** spec.yaml から作る規則（camelCase）。 */
export interface SpecRules {
  scopedTags: string[];
  vocabulary: Vocabulary;
  placement: { afterChars: string };
  limits: { inputChars: number };
  /** 省略時は markup.md §1 の既定のパターン。 */
  tagPattern?: string;
}

export type TokenType = "text" | "free" | "open" | "close" | "bad_scoped";

export interface Token {
  type: TokenType;
  raw: string;
  /** UTF-16 の添字（start 以上 end 未満）。 */
  start: number;
  end: number;
  /** open / close のときだけ：区間タグの名前。 */
  name?: string;
}

export type DescriptionKind = "delivery" | "event" | "pause";
export type TagKind = DescriptionKind | "unknown";

export interface Classification {
  kind: DescriptionKind;
  category: string;
}

export interface Description {
  /** 前後の空白を除いた中身。 */
  text: string;
  /** text の位置（文書全体の添字）。空の記述では start === end。 */
  start: number;
  end: number;
  /** カンマで区切った元の断片の範囲（空白を含む）。 */
  rawStart: number;
  rawEnd: number;
}

export interface Scope {
  name: string;
  /** open のトークン番号。 */
  open: number;
  /** close のトークン番号。閉じなければ null。 */
  close: number | null;
  /** 外側から 0。 */
  depth: number;
}

export interface ScopeResult {
  /** open のトークン番号順。 */
  scopes: Scope[];
  /** 対応する open がない close のトークン番号。 */
  unmatchedCloses: number[];
  /** 内側に開いたままの区間を越えて閉じた close のトークン番号（交差）。 */
  crossingCloses: number[];
}

export type Severity = "error" | "warning" | "info";

export type DiagnosticCode =
  | "unclosed_scope"
  | "unmatched_close"
  | "crossing_scope"
  | "empty_scope"
  | "bad_scoped"
  | "non_english"
  | "uppercase"
  | "empty_description"
  | "stray_bracket"
  | "mid_word"
  | "unknown_description"
  | "too_long";

/** text の [from, to) を insert で置き換える。 */
export interface Fix {
  from: number;
  to: number;
  insert: string;
}

export interface Diagnostic {
  code: DiagnosticCode;
  severity: Severity;
  tokenIndex: number;
  message: string;
  /** 指摘の範囲（UTF-16 の添字）。 */
  from: number;
  to: number;
  fix?: Fix[];
}

export interface LintOptions {
  /** 辞書にある記述か。小文字にして前後の空白を除いた記述を渡す。渡さなければ unknown_description は出さない。 */
  isKnownDescription?: (description: string) => boolean;
}
