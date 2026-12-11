// バックエンド（docs/api.md）との取り決めの型。UI はこの Api だけを見る（http.ts と mock.ts が実装）。

export interface ScopedTagSpec {
  name: string;
  ja: string;
  span: string;
}

export interface SpecResponse {
  id: string;
  dictionary_version: string;
  scoped_tags: ScopedTagSpec[];
  limits: { text_tokens: number; input_chars: number; caption_tokens: number };
  // 以降は spec.yaml のキー（rulesFromSpec が読む）
  [key: string]: unknown;
}

export interface DescriptionsResponse {
  columns: string[];
  rows: (string | number)[][];
}

export interface TokenCount {
  tokens: number;
  limit: number;
}

export interface TtsStatus {
  reachable: boolean;
  base_url?: string;
  message?: string;
}

export type LaunchState = "stopped" | "starting" | "running" | "stopping" | "external" | "failed";

/** TTS サーバーの起動・停止の状態（`GET /tts/launch`）。 */
export interface TtsLaunch {
  state: LaunchState;
  /** 本アプリが起動したプロセスか */
  managed: boolean;
  pid: number | null;
  started_at: string | null;
  ready_at: string | null;
  message: string | null;
  idle_stop_minutes: number;
}

/** 声を登録したテイクの条件（docs/api.md「声の登録」） */
export interface VoiceSource {
  doc_id: string;
  take_id: string;
  voice_caption: string | null;
  style_caption: string | null;
  seed: number | null;
  /** 本文の最初の 200 文字 */
  text: string;
}

export interface VoiceDetail {
  id: string;
  /** 表示名（日本語可）。本アプリで登録した声だけ。なければ空で、ID がそのまま名前 */
  name: string;
  /** 本アプリで登録したときのメモ。なければ空 */
  note: string;
  source: VoiceSource | null;
  registered_at: string | null;
}

export interface VoiceRegisterBody {
  /** 省くとサーバーが名前から作る */
  voice_id?: string;
  name: string;
  note: string;
  replace: boolean;
}

export type SpeakerSpec =
  | { type: "default" }
  | { type: "voice"; id: string }
  | { type: "caption"; voice_caption: string };

export interface SpeechRequest {
  text: string;
  speaker: SpeakerSpec;
  style_caption?: string;
  seed?: number;
  cfg_scale_tag?: number;
  num_steps?: number;
  speed?: number;
  stream: boolean;
}

export interface SpeechResult {
  /** audio/wav の本体 */
  bytes: Uint8Array;
  /** X-Irodori-Seed。分からなければ null */
  seed: number | null;
}

export interface StreamChunk {
  index: number;
  text: string;
  bytes: Uint8Array;
  seed: number | null;
}

export interface SuggestCandidate {
  tag: string;
  tier: number;
  ja: string;
  kind: "delivery" | "event" | "pause";
  category: string;
  score: number;
}

export interface SuggestClause {
  text: string;
  candidates: SuggestCandidate[];
}

export interface SuggestResponse {
  engine: "hybrid" | "bm25";
  clauses: SuggestClause[];
  combined: SuggestCandidate[];
  elapsed_ms: number;
}

export interface SuggestStatus {
  engine: "hybrid" | "bm25";
  state: "ready" | "loading" | "building_index" | "unavailable";
  message?: string;
}

export interface ComposeProposal {
  tag: string;
  descriptions: { text: string; known: boolean; ja?: string }[];
  note: string;
}

export interface AutotagRequest {
  text: string;
  context_before: string;
  existing: "keep" | "replace";
  density: "low" | "normal" | "high";
  use: "narration" | "conversation" | "acting" | "intimate";
  profile?: string | null;
}

export interface AutotagError {
  code: string;
  message: string;
}

export type AutotagEvent =
  | { type: "plan"; chunks: { index: number; source: string }[] }
  | { type: "chunk"; index: number; status: "ok"; tagged: string; attempts: number }
  | { type: "chunk"; index: number; status: "failed"; error: AutotagError; attempts: number }
  | { type: "done"; ok: number; failed: number; usage?: { prompt_tokens: number; completion_tokens: number }; elapsed_ms: number }
  | ({ type: "error" } & AutotagError);

// ---------- 文書とテイク（docs/api.md「文書とテイク（M4）」） ----------

export interface DocumentSummary {
  id: string;
  title: string;
  updated_at: string;
  chars: number;
  takes: number;
}

export interface DocumentFull {
  id: string;
  title: string;
  text: string;
  /** 画面の生成設定と自動タグ付けのオプション。サーバーは中身を解釈しない */
  settings: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  revision: number;
}

export interface DocumentPut {
  title?: string;
  text: string;
  settings?: Record<string, unknown>;
  base_revision: number;
}

export type TakeTarget = "whole" | "selection" | "sentence";

export interface TakeMeta {
  target: TakeTarget;
  /** 送った本文（タグ込み） */
  text: string;
  carried: string | null;
  speaker: SpeakerSpec;
  style_caption: string | null;
  seed: number | null;
  cfg_scale_tag: number | null;
  num_steps: number | null;
  speed: number | null;
  streamed: boolean;
}

export interface TakeRecord extends TakeMeta {
  id: string;
  created_at: string;
  duration: number | null;
  starred: boolean;
  note: string;
}

export interface DocsApi {
  listDocuments(signal?: AbortSignal): Promise<DocumentSummary[]>;
  createDocument(body: { title: string; text: string; settings: Record<string, unknown> }, signal?: AbortSignal): Promise<DocumentFull>;
  getDocument(id: string, signal?: AbortSignal): Promise<DocumentFull>;
  /** base_revision が古ければ ApiError（code "conflict"、status 409、current に今の文書）で失敗する */
  putDocument(id: string, body: DocumentPut, signal?: AbortSignal): Promise<DocumentFull>;
  deleteDocument(id: string): Promise<void>;
  listTakes(docId: string, signal?: AbortSignal): Promise<TakeRecord[]>;
  postTake(docId: string, wav: Uint8Array, meta: TakeMeta): Promise<TakeRecord>;
  getTakeAudio(docId: string, takeId: string, signal?: AbortSignal): Promise<Uint8Array>;
  patchTake(docId: string, takeId: string, patch: { starred?: boolean; note?: string }): Promise<TakeRecord>;
  deleteTake(docId: string, takeId: string): Promise<void>;
}

export interface Api extends DocsApi {
  /** 自動タグ付け（SSE）。届いたイベントごとに onEvent を呼ぶ。done か error が来たら解決する。 */
  autotag(req: AutotagRequest, onEvent: (ev: AutotagEvent) => void, signal?: AbortSignal): Promise<void>;
  getSpec(signal?: AbortSignal): Promise<SpecResponse>;
  getDescriptions(signal?: AbortSignal): Promise<DescriptionsResponse>;
  countTokens(text: string, signal?: AbortSignal): Promise<TokenCount>;
  ttsStatus(signal?: AbortSignal): Promise<TtsStatus>;
  ttsVoices(signal?: AbortSignal): Promise<VoiceDetail[]>;
  /** 音声ファイルを声として登録する。同じ ID があって replace でなければ ApiError（code "voice_exists"、409）。 */
  registerVoice(file: Blob, filename: string, body: VoiceRegisterBody): Promise<VoiceDetail>;
  /** 保存済みのテイクを声として登録する */
  registerTakeVoice(docId: string, takeId: string, body: VoiceRegisterBody): Promise<VoiceDetail>;
  /** 名前とメモの更新だけ（本アプリで登録した声）。それ以外は ApiError（code "voice_not_editable"、404）。 */
  patchVoice(voiceId: string, patch: { name?: string; note?: string }): Promise<VoiceDetail>;
  /** 本アプリから登録した声を消す。フォルダーに直接置いた声は ApiError（code "voice_not_deletable"、404）。 */
  deleteVoice(voiceId: string): Promise<void>;
  /** 起動・停止の状態。`[tts.launch]` が設定されていなければ null。 */
  ttsLaunch(signal?: AbortSignal): Promise<TtsLaunch | null>;
  ttsLaunchStart(): Promise<TtsLaunch>;
  ttsLaunchStop(): Promise<TtsLaunch>;
  /** 起動ログの末尾 */
  ttsLaunchLog(lines?: number, signal?: AbortSignal): Promise<string[]>;
  speech(req: SpeechRequest, signal?: AbortSignal): Promise<SpeechResult>;
  suggest(query: string, opts: { k?: number; split?: boolean }, signal?: AbortSignal): Promise<SuggestResponse>;
  suggestStatus(signal?: AbortSignal): Promise<SuggestStatus>;
  compose(query: string, kind: "delivery" | "event" | null, signal?: AbortSignal): Promise<ComposeProposal[]>;
  /** stream: true で呼び、届いたチャンクごとに onChunk を呼ぶ。全部届いたら解決する。 */
  speechStream(req: SpeechRequest, onChunk: (chunk: StreamChunk) => void, signal?: AbortSignal): Promise<void>;
}

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  /** 409 conflict のとき、サーバー側の今の文書 */
  current?: DocumentFull;
  constructor(code: string, message: string, status = 0) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
  }
}

export function isAbort(e: unknown): boolean {
  return e instanceof DOMException && e.name === "AbortError";
}
