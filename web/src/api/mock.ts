import { encodeWav } from "../audio/wav";
import type {
  Api,
  AutotagEvent,
  AutotagRequest,
  ComposeProposal,
  DescriptionsResponse,
  SpecResponse,
  SpeechRequest,
  StreamChunk,
  TtsLaunch,
  VoiceDetail,
  SuggestCandidate,
  SuggestClause,
} from "./types";
import { createMemoryDocsApi } from "./memoryDocs";
import { ApiError } from "./types";

// バックエンドなしで UI を動かすためのモック（`npm run dev:mock`）。
// spec と辞書は specs/irodori-v5 をそのまま読み、音声は文ごとの合成音（文字数に比例した長さ）を返す。

const delay = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("aborted", "AbortError"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new DOMException("aborted", "AbortError"));
      },
      { once: true },
    );
  });

function tone(text: string, seed: number): Uint8Array {
  const rate = 24000;
  const plain = text.replace(/\[[^\]]*\]|<[^>]*>/g, "");
  const sec = Math.min(8, Math.max(0.4, Array.from(plain).length * 0.12));
  const n = Math.floor(rate * sec);
  const ch = new Float32Array(n);
  const base = 180 + (seed % 7) * 25;
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const env = Math.min(1, t * 20, (sec - t) * 20) * (0.5 + 0.5 * Math.sin(t * 9));
    ch[i] = 0.18 * env * Math.sin(2 * Math.PI * (base + 40 * Math.sin(t * 3)) * t);
  }
  return encodeWav([ch], rate);
}

function splitForStream(text: string): string[] {
  const parts = text.match(/[^。！？!?\n]+[。！？!?]*/g) ?? [text];
  return parts.map((p) => p.trim()).filter(Boolean);
}

let specCache: Promise<SpecResponse> | null = null;
let dictCache: Promise<DescriptionsResponse> | null = null;

async function loadSpec(): Promise<SpecResponse> {
  if (import.meta.env.MODE !== "mock") throw new Error("mock disabled");
  const [{ parse }, raw] = await Promise.all([
    import("yaml"),
    import("../../../specs/irodori-v5/spec.yaml?raw"),
  ]);
  const spec = parse(raw.default) as SpecResponse;
  return { ...spec, id: "irodori-v5", dictionary_version: "mock" };
}

// 辞書は Git 管理外（`irodori-annotator dict build` で作る）。ないときは空として扱う。
const dictFiles = import.meta.glob<string>("../../../specs/irodori-v5/dictionary.jsonl", { query: "?raw", import: "default" });
async function loadDictText(): Promise<string> {
  const load = Object.values(dictFiles)[0];
  return load ? await load() : "";
}

async function loadDict(): Promise<DescriptionsResponse> {
  if (import.meta.env.MODE !== "mock") throw new Error("mock disabled");
  const raw = await loadDictText();
  const rows: (string | number)[][] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const e = JSON.parse(line) as { tag: string; tier: number; kind: string; category: string; ja?: string };
    rows.push([e.tag, e.tier, e.kind, e.category, e.ja ?? ""]);
  }
  return { columns: ["tag", "tier", "kind", "category", "ja"], rows };
}

// 意味検索のモック：辞書の ja / ja_alt との部分一致だけで順位をつける。
interface MockEntry extends SuggestCandidate {
  alts: string[];
}
let entriesCache: Promise<MockEntry[]> | null = null;
async function loadEntries(): Promise<MockEntry[]> {
  if (import.meta.env.MODE !== "mock") throw new Error("mock disabled");
  const raw = await loadDictText();
  const out: MockEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const e = JSON.parse(line) as { tag: string; tier: number; kind: SuggestCandidate["kind"]; category: string; ja?: string; ja_alt?: string[] };
    if (!e.ja) continue;
    out.push({ tag: e.tag, tier: e.tier, ja: e.ja, kind: e.kind, category: e.category, score: 0, alts: e.ja_alt ?? [] });
  }
  return out;
}

function matchScore(clause: string, e: MockEntry): number {
  let best = 0;
  for (const w of [e.ja, ...e.alts]) {
    if (!w) continue;
    if (w === clause) best = Math.max(best, 1);
    else if (clause.includes(w) && w.length >= 2) best = Math.max(best, 0.6 * (w.length / clause.length) + 0.3);
    else if (w.includes(clause) && clause.length >= 2) best = Math.max(best, 0.5 * (clause.length / w.length) + 0.2);
  }
  return best;
}

async function search(clauseText: string, k: number): Promise<SuggestClause> {
  const entries = await (entriesCache ??= loadEntries());
  const scored: SuggestCandidate[] = [];
  for (const e of entries) {
    const s = matchScore(clauseText, e);
    if (s > 0) scored.push({ tag: e.tag, tier: e.tier, ja: e.ja, kind: e.kind, category: e.category, score: s - e.tier * 0.01 });
  }
  scored.sort((a, b) => b.score - a.score);
  return { text: clauseText, candidates: scored.slice(0, k) };
}

const docsApi = createMemoryDocsApi({ storage: typeof localStorage === "undefined" ? null : localStorage });

// 起動・停止のモック。`?launch=stopped` で開いたときだけ、止まった状態から始まる（起動すると 3 秒で running）。
// それ以外は [tts.launch] 未設定（ボタンなし・常に接続済み）として動く。
const launchMock = {
  enabled: typeof location !== "undefined" && new URLSearchParams(location.search).get("launch") === "stopped",
  state: "stopped" as TtsLaunch["state"],
  startedAt: 0,
};
function launchSnapshot(): TtsLaunch {
  if (launchMock.state === "starting" && Date.now() - launchMock.startedAt >= 3000) launchMock.state = "running";
  const managed = launchMock.state === "starting" || launchMock.state === "running";
  return {
    state: launchMock.state,
    managed,
    pid: managed ? 4242 : null,
    started_at: managed ? new Date(launchMock.startedAt).toISOString() : null,
    ready_at: launchMock.state === "running" ? new Date(launchMock.startedAt + 3000).toISOString() : null,
    message: null,
    idle_stop_minutes: 10,
  };
}

// 声の登録のモック（メモリーだけ）。ID `taken` は、フォルダーに直接置かれた声として、登録も削除もできない。
const mockVoices = new Map<string, VoiceDetail>(
  ["alice", "bob", "narrator", "taken"].map((id) => [
    id,
    { id, name: id === "alice" ? "アリス" : "", note: id === "alice" ? "落ち着いた女性" : "", source: null, registered_at: null },
  ]),
);
const MOCK_VOICE_ID = /^[A-Za-z0-9_-]{1,64}$/;

function mockRegister(body: { voice_id?: string; name: string; note: string; replace: boolean }, source: VoiceDetail["source"]): VoiceDetail {
  const id = body.voice_id || (MOCK_VOICE_ID.test(body.name) ? body.name : `voice_${new Date().toISOString().slice(0, 10).replaceAll("-", "")}_${String(Math.floor(Math.random() * 10000)).padStart(4, "0")}`);
  body = { ...body, voice_id: id };
  if (!MOCK_VOICE_ID.test(id)) throw new ApiError("invalid_voice_id", "声の ID は半角の英数字・_・- だけで、1〜64 文字にしてください", 400);
  if (mockVoices.has(id) && (!body.replace || id === "taken")) {
    throw new ApiError("voice_exists", `声「${id}」はすでに登録されています。置き換えるか、別の ID にしてください`, 409);
  }
  const v: VoiceDetail = { id, name: body.name.trim(), note: body.note.trim(), source, registered_at: new Date().toISOString() };
  mockVoices.set(v.id, v);
  return v;
}

export const mockApi: Api = {
  ...docsApi,
  autotag: mockAutotag,
  async suggest(query, opts, signal) {
    await delay(120, signal);
    const k = opts.k ?? 8;
    const texts = opts.split === false ? [query.trim()] : query.split(/[、,，。\s]+|(?<=[てで])(?=[^、])/).map((t) => t.trim()).filter(Boolean);
    const clauses = await Promise.all(texts.map((t) => search(t, k)));
    const combined = [...(await search(query.trim(), k)).candidates];
    return { engine: "bm25", clauses, combined, elapsed_ms: 120 };
  },
  async suggestStatus() {
    return { engine: "bm25", state: "loading", message: "モック：語句の一致だけで検索しています" };
  },
  async compose(query, kind, signal) {
    await delay(900, signal);
    if (query.includes("拒否")) throw new ApiError("llm_refusal", "この内容は LLM に断られました", 502);
    if (query.includes("設定")) throw new ApiError("llm_unconfigured", "LLM の API キーが設定されていません", 503);
    const { clauses } = await mockApi.suggest(query, { k: 3, split: true }, signal);
    const pick = clauses.flatMap((c) => c.candidates.slice(0, 1)).filter((c) => !kind || c.kind === kind || (kind === "event" && c.kind === "pause"));
    if (pick.length === 0) return [];
    const proposals: ComposeProposal[] = [
      {
        tag: `[${pick.slice(0, 3).map((c) => c.tag).join(", ")}]`,
        descriptions: pick.slice(0, 3).map((c) => ({ text: c.tag, known: true, ja: c.ja })),
        note: "（モック）各節の上位を組み合わせました",
      },
    ];
    proposals.push({
      tag: `[${pick[0]!.tag}, trembling softly]`,
      descriptions: [
        { text: pick[0]!.tag, known: true, ja: pick[0]!.ja },
        { text: "trembling softly", known: false },
      ],
      note: "（モック）辞書にない記述を含む案",
    });
    return proposals;
  },
  getSpec: () => (specCache ??= loadSpec()),
  getDescriptions: () => (dictCache ??= loadDict()),
  async countTokens(text, signal) {
    await delay(120, signal);
    return { tokens: Math.round(Array.from(text).length * 0.8) + 1, limit: 1024 };
  },
  async ttsStatus() {
    await delay(80);
    if (launchMock.enabled && launchSnapshot().state !== "running") {
      return { reachable: false, base_url: "http://127.0.0.1:8088 (mock)", message: "TTS サーバー（http://127.0.0.1:8088）に接続できません" };
    }
    return { reachable: true, base_url: "http://127.0.0.1:8088 (mock)" };
  },
  async ttsLaunch() {
    await delay(60);
    return launchMock.enabled ? launchSnapshot() : null;
  },
  async ttsLaunchStart() {
    await delay(150);
    if (launchSnapshot().state === "stopped" || launchMock.state === "failed") {
      launchMock.state = "starting";
      launchMock.startedAt = Date.now();
    }
    return launchSnapshot();
  },
  async ttsLaunchStop() {
    await delay(300);
    launchMock.state = "stopped";
    return launchSnapshot();
  },
  async ttsLaunchLog() {
    return ["===== 起動（モック） =====", "モデルを読み込んでいます…"];
  },
  async ttsVoices() {
    await delay(40);
    return [...mockVoices.values()].map((v) => ({ ...v }));
  },
  async registerVoice(_file, _filename, body) {
    await delay(200);
    return mockRegister(body, null);
  },
  async registerTakeVoice(docId, takeId, body) {
    await delay(200);
    const take = (await docsApi.listTakes(docId)).find((t) => t.id === takeId);
    if (!take) throw new ApiError("not_found", "見つかりません", 404);
    const sp = take.speaker;
    return mockRegister(body, {
      doc_id: docId,
      take_id: takeId,
      voice_caption: sp.type === "caption" ? sp.voice_caption : null,
      style_caption: take.style_caption,
      seed: take.seed,
      text: take.text.slice(0, 200),
    });
  },
  async patchVoice(voiceId, patch) {
    await delay(80);
    const v = mockVoices.get(voiceId);
    if (!v || !v.registered_at) throw new ApiError("voice_not_editable", "この声は本アプリで登録したものではないので、名前を変えられません", 404);
    if (patch.name !== undefined) v.name = patch.name.trim();
    if (patch.note !== undefined) v.note = patch.note.trim();
    return { ...v };
  },
  async deleteVoice(voiceId) {
    await delay(100);
    const v = mockVoices.get(voiceId);
    if (!v || voiceId === "taken" || !v.registered_at) {
      throw new ApiError("voice_not_deletable", "この声は本アプリから消せません（フォルダーに直接置かれた声など）。TTS サーバーの voices フォルダーから消してください", 404);
    }
    mockVoices.delete(voiceId);
  },
  async speech(req: SpeechRequest, signal) {
    if (!req.text.trim()) throw new ApiError("empty_text", "本文が空です", 400);
    await delay(600, signal);
    const seed = req.seed ?? Math.floor(Math.random() * 2 ** 31);
    return { bytes: tone(req.text, seed), seed };
  },
  async speechStream(req, onChunk, signal) {
    if (!req.text.trim()) throw new ApiError("empty_text", "本文が空です", 400);
    const seed = req.seed ?? Math.floor(Math.random() * 2 ** 31);
    let index = 0;
    for (const part of splitForStream(req.text)) {
      await delay(500, signal);
      const chunk: StreamChunk = { index: index++, text: part, bytes: tone(part, seed), seed };
      onChunk(chunk);
    }
  },
};

// ---------- 自動タグ付けのモック ----------
// 文の頭に話し方タグ、読点の後に [soft inhalation] を入れる。チャンクは行ごと（長い行は文でまとめる）。
// 本文に「失敗」を含むチャンクは text_changed で失敗させる。

const MOCK_TAG_RE = /\[[^\[\]]*\]|<[^<>]*>/g;
const MOCK_DELIVERY = ["calm, reflective narrative tone", "cheerful and enthusiastic", "tender, breathy", "serious, composed narrative tone"];

export function mockChunks(text: string): string[] {
  const out: string[] = [];
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    if (Array.from(line).length <= 60) {
      out.push(line);
      continue;
    }
    let cur = "";
    for (const s of line.match(/[^。！？!?]*[。！？!?]+\n?|[^。！？!?]+$/g) ?? [line]) {
      cur += s;
      if (Array.from(cur).length >= 40) {
        out.push(cur);
        cur = "";
      }
    }
    if (cur) out.push(cur);
  }
  return out;
}

export function mockTag(source: string, opts: { existing: string; density: string }, chunkIndex: number): string {
  const base = opts.existing === "replace" ? source.replace(MOCK_TAG_RE, "") : source;
  // 本文の文字ごとに処理し、既存のタグはそのまま通す
  const parts = base.split(/(\[[^\[\]]*\]|<[^<>]*>)/);
  let out = "";
  let atHead = true;
  let heads = 0;
  let breaths = 0;
  parts.forEach((part, pi) => {
    if (/^(\[[^\[\]]*\]|<[^<>]*>)$/.test(part)) {
      out += part;
      // 直後に話し方タグがある文頭には足さない
      if (part.startsWith("[")) atHead = false;
      return;
    }
    const next = parts[pi + 1] ?? "";
    const chars = Array.from(part);
    chars.forEach((ch, ci) => {
      if (atHead && !/\s/.test(ch)) {
        const wantsHead = opts.density === "low" ? heads === 0 : true;
        if (wantsHead) out += `[${MOCK_DELIVERY[(chunkIndex + heads) % MOCK_DELIVERY.length]}]`;
        heads++;
        atHead = false;
      }
      out += ch;
      if (/[。！？!?\n]/.test(ch)) atHead = true;
      if (ch === "、" && opts.density !== "low") {
        const tail = chars.slice(ci + 1).join("") + (ci === chars.length - 1 ? next : "");
        const limit = opts.density === "high" ? 99 : 1;
        if (!tail.startsWith("[") && breaths < limit) {
          out += "[soft inhalation]";
          breaths++;
        }
      }
    });
  });
  return out;
}

async function mockAutotag(req: AutotagRequest, onEvent: (ev: AutotagEvent) => void, signal?: AbortSignal) {
  await delay(350, signal);
  const sources = mockChunks(req.text);
  onEvent({ type: "plan", chunks: sources.map((source, index) => ({ index, source })) });
  let ok = 0;
  let failed = 0;
  for (let i = 0; i < sources.length; i++) {
    await delay(450 + (i % 2) * 250, signal);
    const source = sources[i]!;
    if (source.includes("失敗")) {
      failed++;
      onEvent({ type: "chunk", index: i, status: "failed", error: { code: "text_changed", message: "本文が変わりました" }, attempts: 2 });
    } else {
      ok++;
      onEvent({ type: "chunk", index: i, status: "ok", tagged: mockTag(source, req, i), attempts: 1 });
    }
  }
  onEvent({ type: "done", ok, failed, usage: { prompt_tokens: 0, completion_tokens: 0 }, elapsed_ms: 350 + sources.length * 550 });
}
