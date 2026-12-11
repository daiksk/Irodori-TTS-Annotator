import { SseParser } from "./sse";
import {
  ApiError,
  type Api,
  type AutotagEvent,
  type DescriptionsResponse,
  type DocumentFull,
  type DocumentSummary,
  type TakeRecord,
  type ComposeProposal,
  type SpecResponse,
  type SuggestResponse,
  type SuggestStatus,
  type SpeechRequest,
  type SpeechResult,
  type StreamChunk,
  type TokenCount,
  type TtsLaunch,
  type TtsStatus,
  type VoiceDetail,
  type VoiceRegisterBody,
} from "./types";

const BASE = "/api/v1";

async function failure(res: Response): Promise<ApiError> {
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string; current?: DocumentFull } };
    if (body.error) {
      const err = new ApiError(body.error.code ?? "error", body.error.message ?? res.statusText, res.status);
      if (body.error.current) err.current = body.error.current;
      return err;
    }
  } catch {
    // 本文が JSON でない
  }
  return new ApiError("http_error", `サーバーがエラーを返しました（HTTP ${res.status}）`, res.status);
}

async function request(path: string, init?: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(BASE + path, init);
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    throw new ApiError("network", "バックエンドに接続できません", 0);
  }
  if (!res.ok) {
    throw await failure(res);
  }
  return res;
}

async function json<T>(path: string, init?: RequestInit): Promise<T> {
  return (await request(path, init)).json() as Promise<T>;
}

function postJson(body: unknown, signal?: AbortSignal): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  };
}

function parseSeed(v: string | null): number | null {
  if (v === null || v.trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const enc = encodeURIComponent;

function patchJson(body: unknown): RequestInit {
  return { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

export const httpApi: Api = {
  async listDocuments(signal) {
    return (await json<{ documents: DocumentSummary[] }>("/documents", { signal })).documents;
  },
  createDocument: (body) => json<DocumentFull>("/documents", postJson(body)),
  getDocument: (id, signal) => json<DocumentFull>(`/documents/${enc(id)}`, { signal }),
  putDocument: (id, body, signal) =>
    json<DocumentFull>(`/documents/${enc(id)}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal }),
  async deleteDocument(id) {
    await request(`/documents/${enc(id)}`, { method: "DELETE" });
  },
  async listTakes(docId, signal) {
    return (await json<{ takes: TakeRecord[] }>(`/documents/${enc(docId)}/takes`, { signal })).takes;
  },
  postTake(docId, wav, meta) {
    const fd = new FormData();
    fd.append("audio", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "take.wav");
    fd.append("meta", JSON.stringify(meta));
    return json<TakeRecord>(`/documents/${enc(docId)}/takes`, { method: "POST", body: fd });
  },
  async getTakeAudio(docId, takeId, signal) {
    const res = await request(`/documents/${enc(docId)}/takes/${enc(takeId)}/audio`, { signal });
    return new Uint8Array(await res.arrayBuffer());
  },
  patchTake: (docId, takeId, patch) => json<TakeRecord>(`/documents/${enc(docId)}/takes/${enc(takeId)}`, patchJson(patch)),
  async deleteTake(docId, takeId) {
    await request(`/documents/${enc(docId)}/takes/${enc(takeId)}`, { method: "DELETE" });
  },

  getSpec: (signal) => json<SpecResponse>("/spec", { signal }),
  getDescriptions: (signal) => json<DescriptionsResponse>("/spec/descriptions", { signal }),
  countTokens: (text, signal) => json<TokenCount>("/tokens/count", postJson({ text }, signal)),
  ttsStatus: (signal) => json<TtsStatus>("/tts/status", { signal }),
  suggest: (query, opts, signal) =>
    json<SuggestResponse>("/suggest", postJson({ query, k: opts.k ?? 8, split: opts.split ?? true }, signal)),
  suggestStatus: (signal) => json<SuggestStatus>("/suggest/status", { signal }),
  async compose(query, kind, signal) {
    return (await json<{ proposals: ComposeProposal[] }>("/suggest/compose", postJson({ query, kind }, signal))).proposals;
  },
  async autotag(req, onEvent, signal) {
    const res = await request("/autotag", postJson(req, signal));
    if (!res.body) throw new ApiError("no_body", "ストリームを受け取れませんでした", res.status);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    let finished = false;
    const handle = (ev: { event: string; data: string }) => {
      if (ev.event !== "plan" && ev.event !== "chunk" && ev.event !== "done" && ev.event !== "error") return;
      const data = JSON.parse(ev.data) as Record<string, unknown>;
      if (ev.event === "done" || ev.event === "error") finished = true;
      onEvent({ ...data, type: ev.event } as AutotagEvent);
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const ev of parser.push(decoder.decode(value, { stream: true }))) handle(ev);
    }
    for (const ev of parser.push(decoder.decode())) handle(ev);
    for (const ev of parser.flush()) handle(ev);
    if (!finished) throw new ApiError("stream_closed", "自動タグ付けの接続が途中で切れました", 200);
  },
  async ttsLaunch(signal) {
    try {
      return await json<TtsLaunch>("/tts/launch", { signal });
    } catch (e) {
      if (e instanceof ApiError && e.code === "launch_not_configured") return null;
      throw e;
    }
  },
  ttsLaunchStart: () => json<TtsLaunch>("/tts/launch", { method: "POST" }),
  ttsLaunchStop: () => json<TtsLaunch>("/tts/launch", { method: "DELETE" }),
  async ttsLaunchLog(lines = 200, signal) {
    return (await json<{ lines: string[] }>(`/tts/launch/log?lines=${lines}`, { signal })).lines;
  },
  async ttsVoices(signal) {
    const j = await json<{ voices: string[]; details?: VoiceDetail[] }>("/tts/voices", { signal });
    return j.details ?? j.voices.map((id) => ({ id, name: "", note: "", source: null, registered_at: null }));
  },
  registerVoice(file, filename, body: VoiceRegisterBody) {
    const form = new FormData();
    form.append("file", file, filename);
    if (body.voice_id) form.append("voice_id", body.voice_id);
    form.append("name", body.name);
    form.append("note", body.note);
    form.append("replace", body.replace ? "true" : "false");
    return json<VoiceDetail>("/tts/voices", { method: "POST", body: form });
  },
  registerTakeVoice: (docId, takeId, body) =>
    json<VoiceDetail>(`/documents/${encodeURIComponent(docId)}/takes/${encodeURIComponent(takeId)}/voice`, postJson(body)),
  patchVoice: (voiceId, patch) =>
    json<VoiceDetail>(`/tts/voices/${encodeURIComponent(voiceId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    }),
  async deleteVoice(voiceId) {
    await request(`/tts/voices/${encodeURIComponent(voiceId)}`, { method: "DELETE" });
  },

  async speech(req: SpeechRequest, signal): Promise<SpeechResult> {
    const res = await request("/tts/speech", postJson({ ...req, stream: false }, signal));
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { bytes, seed: parseSeed(res.headers.get("X-Irodori-Seed")) };
  },

  async speechStream(req, onChunk, signal) {
    const res = await request("/tts/speech", postJson({ ...req, stream: true }, signal));
    if (!res.body) throw new ApiError("no_body", "ストリームを受け取れませんでした", res.status);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    const handle = (ev: { event: string; data: string }) => {
      if (ev.event === "audio_chunk") {
        const d = JSON.parse(ev.data) as { index: number; text: string; audio_base64: string; seed?: number | null };
        const chunk: StreamChunk = {
          index: d.index,
          text: d.text,
          bytes: base64ToBytes(d.audio_base64),
          seed: d.seed ?? null,
        };
        onChunk(chunk);
      } else if (ev.event === "error") {
        const d = JSON.parse(ev.data) as { code?: string; message?: string };
        throw new ApiError(d.code ?? "tts_error", d.message ?? "生成中にエラーが起きました", 200);
      }
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const ev of parser.push(decoder.decode(value, { stream: true }))) handle(ev);
    }
    for (const ev of parser.push(decoder.decode())) handle(ev);
    for (const ev of parser.flush()) handle(ev);
  },
};
