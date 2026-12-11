import { ApiError, type DocsApi, type DocumentFull, type DocumentSummary, type TakeMeta, type TakeRecord } from "./types";

// メモリー上の文書とテイクの API。`dev:mock` と単体テストで使う。
// 文書は storage（localStorage）にも残す。テイクの音声はメモリーだけ。
// タイトルが「衝突」の文書は、最初の保存で別のタブが先に更新したことにして 409 を返す（衝突の画面を試すため）。

export const CONFLICT_TITLE = "衝突";

interface StorageLike {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
}

interface Stored extends DocumentFull {
  /** 「衝突」を一度起こしたか */
  conflicted?: boolean;
}

interface Options {
  storage?: StorageLike | null;
  key?: string;
  now?: () => Date;
}

function hex12(): string {
  let s = "";
  for (let i = 0; i < 12; i++) s += Math.floor(Math.random() * 16).toString(16);
  return s;
}

/** WAV の見出しから長さ（秒）を求める。読めなければ null。 */
export function wavDuration(wav: Uint8Array): number | null {
  if (wav.length < 44) return null;
  const v = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const byteRate = v.getUint32(28, true);
  if (!byteRate) return null;
  return (wav.length - 44) / byteRate;
}

export function createMemoryDocsApi(opts: Options = {}): DocsApi & { reset(): void } {
  const key = opts.key ?? "irodori-annotator:mock-docs";
  const now = opts.now ?? (() => new Date());
  const docs = new Map<string, Stored>();
  const takes = new Map<string, { rec: TakeRecord; wav: Uint8Array }[]>();

  try {
    const raw = opts.storage?.getItem(key);
    if (raw) for (const d of JSON.parse(raw) as Stored[]) docs.set(d.id, d);
  } catch {
    // 壊れていたら空から始める
  }
  const persist = () => {
    try {
      opts.storage?.setItem(key, JSON.stringify([...docs.values()]));
    } catch {
      // 容量超過など
    }
  };
  const stamp = () => now().toISOString();
  const need = (id: string): Stored => {
    const d = docs.get(id);
    if (!d) throw new ApiError("not_found", "文書が見つかりません", 404);
    return d;
  };
  const takesOf = (id: string) => {
    need(id);
    let list = takes.get(id);
    if (!list) takes.set(id, (list = []));
    return list;
  };
  const strip = ({ conflicted: _c, ...d }: Stored): DocumentFull => ({ ...d });

  return {
    reset() {
      docs.clear();
      takes.clear();
      persist();
    },
    async listDocuments() {
      const out: DocumentSummary[] = [...docs.values()]
        .sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0))
        .map((d) => ({ id: d.id, title: d.title, updated_at: d.updated_at, chars: Array.from(d.text).length, takes: takes.get(d.id)?.length ?? 0 }));
      return out;
    },
    async createDocument(body) {
      const t = stamp();
      const d: Stored = { id: hex12(), title: body.title, text: body.text, settings: body.settings ?? {}, created_at: t, updated_at: t, revision: 1 };
      docs.set(d.id, d);
      persist();
      return strip(d);
    },
    async getDocument(id) {
      return strip(need(id));
    },
    async putDocument(id, body) {
      const d = need(id);
      const title = body.title ?? d.title;
      if (Array.from(body.text).length > 20000) throw new ApiError("too_long", "本文が長すぎます（20,000 文字まで）", 400);
      if (title === CONFLICT_TITLE && !d.conflicted) {
        // 別のタブが先に保存したことにする
        d.conflicted = true;
        d.text = d.text + "\n（別のタブで追記）";
        d.revision += 1;
        d.updated_at = stamp();
        persist();
        const err = new ApiError("conflict", "別のタブで更新されています", 409);
        err.current = strip(d);
        throw err;
      }
      if (body.base_revision !== d.revision) {
        const err = new ApiError("conflict", "別のタブで更新されています", 409);
        err.current = strip(d);
        throw err;
      }
      if (title !== CONFLICT_TITLE) d.conflicted = false;
      d.title = title;
      d.text = body.text;
      if (body.settings !== undefined) d.settings = body.settings;
      d.revision += 1;
      d.updated_at = stamp();
      persist();
      return strip(d);
    },
    async deleteDocument(id) {
      need(id);
      docs.delete(id);
      takes.delete(id);
      persist();
    },
    async listTakes(docId) {
      return [...takesOf(docId)].reverse().map((t) => ({ ...t.rec }));
    },
    async postTake(docId, wav, meta: TakeMeta) {
      const list = takesOf(docId);
      const rec: TakeRecord = { ...meta, id: hex12(), created_at: stamp(), duration: wavDuration(wav), starred: false, note: "" };
      list.push({ rec, wav: wav.slice() });
      return { ...rec };
    },
    async getTakeAudio(docId, takeId) {
      const t = takesOf(docId).find((x) => x.rec.id === takeId);
      if (!t) throw new ApiError("not_found", "テイクが見つかりません", 404);
      return t.wav.slice();
    },
    async patchTake(docId, takeId, patch) {
      const t = takesOf(docId).find((x) => x.rec.id === takeId);
      if (!t) throw new ApiError("not_found", "テイクが見つかりません", 404);
      if (patch.starred !== undefined) t.rec.starred = patch.starred;
      if (patch.note !== undefined) t.rec.note = patch.note;
      return { ...t.rec };
    },
    async deleteTake(docId, takeId) {
      const list = takesOf(docId);
      const i = list.findIndex((x) => x.rec.id === takeId);
      if (i < 0) throw new ApiError("not_found", "テイクが見つかりません", 404);
      list.splice(i, 1);
    },
  };
}
