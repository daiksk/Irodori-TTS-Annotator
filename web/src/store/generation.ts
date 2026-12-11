import { create } from "zustand";
import { api, isAbort, type SpeechRequest, type TtsLaunch, type VoiceDetail } from "../api";
import { mergeBuffers, player } from "../audio/player";
import { buildGenerationInput, describeCarried, wholeInput, type GenerationInput } from "../generation/context";
import { sentenceAt } from "../generation/sentence";
import { insertByTime, metaOfTake, previewOf, speakerLabelOf, takeFileName, takeFromRecord, type Take, type Target } from "../generation/takeModel";
import { downloadBlob } from "../util/download";
import { useDoc } from "./doc";
import { getDocsApi, useDocument } from "./document";
import { speakerOf, useSettings } from "./settings";
import { useSpec } from "./spec";
import { useToast } from "./toast";

export type { Take, Target };

export const STREAM_THRESHOLD = 150;
/** テイクの削除を取り消せる時間（ms）。この間は実際には消さない。 */
export const UNDO_MS = 5000;

export interface LastRequest {
  target: Target;
  sent: string;
  carried: string | null;
  streamed: boolean;
}

interface GenState {
  phase: "idle" | "generating";
  playing: boolean;
  playingTakeId: string | null;
  /** 音声を取りに行っているテイク */
  loadingTakeId: string | null;
  error: string | null;
  last: LastRequest | null;
  lastSeed: number | null;
  takes: Take[];
  takesLoading: boolean;
  takesError: string | null;
  onlyStarred: boolean;
  compare: { a: string | null; b: string | null };
  abPlaying: "A" | "B" | null;
  server: { reachable: boolean | null; message?: string; baseUrl?: string };
  voices: VoiceDetail[];
  /** TTS サーバーの起動・停止の状態。`[tts.launch]` がなければ null。 */
  launch: TtsLaunch | null;
  launchError: string | null;
  generate: (target: Target) => Promise<void>;
  stop: () => void;
  playTake: (id: string) => Promise<void>;
  refreshServer: () => Promise<void>;
  /** 声の一覧だけを取り直す（登録・削除のあと） */
  refreshVoices: () => Promise<void>;
  refreshLaunch: () => Promise<void>;
  startServer: () => Promise<void>;
  stopServer: () => Promise<void>;
  loadTakes: (docId: string) => Promise<void>;
  retrySave: (id: string) => Promise<void>;
  toggleStar: (id: string) => Promise<void>;
  setNote: (id: string, note: string) => Promise<void>;
  requestDelete: (id: string) => void;
  setOnlyStarred: (v: boolean) => void;
  setCompare: (slot: "a" | "b", id: string | null) => void;
  playAB: (which: "A" | "B") => Promise<void>;
  ensureBytes: (id: string) => Promise<Uint8Array | null>;
  downloadTake: (id: string) => Promise<void>;
  downloadStarred: () => Promise<number>;
}

let controller: AbortController | null = null;
let nextId = 1;
let loadSeq = 0;
const fetching = new Map<string, Promise<Uint8Array | null>>();
const decoded = new Map<string, Promise<AudioBuffer>>();

/** 対象の範囲と、送る本文（引き継ぎ込み）。範囲がなければ null。 */
export function resolveInput(target: Target): GenerationInput | null {
  const { rules, dict } = useSpec.getState();
  const { text, sel } = useDoc.getState();
  if (!rules) return null;
  if (target === "full") return text.trim() ? wholeInput(text) : null;
  let from = sel.from;
  let to = sel.to;
  if (target === "selection" || from !== to) {
    if (from === to) return null;
  } else {
    const r = sentenceAt(text, sel.head, rules);
    if (!r) return null;
    from = r.start;
    to = r.end;
  }
  const slice = text.slice(from, to);
  if (!slice.trim()) return null;
  return buildGenerationInput(text, from, to, rules, dict?.lookup);
}

const pendingDeletes = new Map<string, { timer: ReturnType<typeof setTimeout>; take: Take; docId: string }>();

export const useGeneration = create<GenState>((set, get) => {
  const patchTake = (id: string, patch: Partial<Take>) => set((s) => ({ takes: s.takes.map((t) => (t.id === id ? { ...t, ...patch } : t)) }));
  /** 起動・停止の状態を反映する。起動が済んだ・止まったら、TTS の状態と声の一覧を取り直す。 */
  const applyLaunch = (next: TtsLaunch | null) => {
    const prev = get().launch;
    set({ launch: next });
    if (prev && next && prev.state !== next.state && ["running", "stopped", "failed"].includes(next.state)) {
      void get().refreshServer();
    }
  };
  const find = (id: string) => get().takes.find((t) => t.id === id);

  async function commitDelete(id: string) {
    const p = pendingDeletes.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    pendingDeletes.delete(id);
    try {
      await getDocsApi().deleteTake(p.docId, id);
    } catch (e) {
      if (useDocument.getState().docId === p.docId) set((s) => ({ takes: insertByTime(s.takes, p.take) }));
      useToast.getState().push({ message: `テイクを削除できませんでした：${e instanceof Error ? e.message : String(e)}`, ttl: 6000 });
    }
  }

  return {
    phase: "idle",
    playing: false,
    playingTakeId: null,
    loadingTakeId: null,
    error: null,
    last: null,
    lastSeed: null,
    takes: [],
    takesLoading: false,
    takesError: null,
    onlyStarred: false,
    compare: { a: null, b: null },
    abPlaying: null,
    server: { reachable: null },
    voices: [],
    launch: null,
    launchError: null,

    async refreshLaunch() {
      let next: TtsLaunch | null;
      try {
        next = await api.ttsLaunch();
      } catch {
        return; // 一時的な失敗は表示を変えない（次の確認で直る）
      }
      applyLaunch(next);
    },

    async startServer() {
      set({ launchError: null });
      try {
        applyLaunch(await api.ttsLaunchStart());
      } catch (e) {
        set({ launchError: e instanceof Error ? e.message : String(e) });
      }
    },

    async stopServer() {
      set({ launchError: null });
      try {
        applyLaunch(await api.ttsLaunchStop());
      } catch (e) {
        set({ launchError: e instanceof Error ? e.message : String(e) });
      }
    },

    async refreshVoices() {
      try {
        set({ voices: await api.ttsVoices() });
      } catch {
        // 声の一覧が取れなくても生成はできる
      }
    },

    async refreshServer() {
      try {
        const st = await api.ttsStatus();
        set({ server: { reachable: st.reachable, message: st.message, baseUrl: st.base_url } });
        if (st.reachable) await get().refreshVoices();
      } catch (e) {
        set({ server: { reachable: false, message: e instanceof Error ? e.message : String(e) } });
      }
    },

    async generate(target) {
      if (get().phase === "generating") return;
      const input = resolveInput(target);
      if (!input || !input.text.trim()) {
        set({ error: target === "selection" ? "選択範囲がありません" : "生成する本文がありません" });
        return;
      }
      const s = useSettings.getState();
      const stream = Array.from(input.text).length > STREAM_THRESHOLD;
      // ランダムでも seed はここで選んで送る。サーバーに任せると 64 ビットの seed が返り、
      // JavaScript の数値では丸められて再現できなくなる。
      const usedSeed = s.seedMode === "fixed" ? s.seed : randomSeed();
      const req: SpeechRequest = {
        text: input.text,
        speaker: speakerOf(s),
        stream,
        ...(s.styleCaption.trim() ? { style_caption: s.styleCaption.trim() } : {}),
        seed: usedSeed,
        ...(s.cfgScaleTag !== null ? { cfg_scale_tag: s.cfgScaleTag } : {}),
        ...(s.numSteps !== null ? { num_steps: s.numSteps } : {}),
        ...(s.speed !== null ? { speed: s.speed } : {}),
      };
      controller = new AbortController();
      const signal = controller.signal;
      const carried = describeCarried(input.carried);
      set({
        phase: "generating",
        error: null,
        last: { target, sent: input.text, carried, streamed: stream },
      });

      let bytes: Uint8Array | null = null;
      let duration: number | null = null;
      try {
        if (stream) {
          player.begin(true);
          const bufs: Promise<AudioBuffer>[] = [];
          try {
            await api.speechStream(
              req,
              (chunk) => {
                bufs.push(player.enqueue(chunk.bytes));
              },
              signal,
            );
          } finally {
            player.endStream();
          }
          const merged = mergeBuffers(await Promise.all(bufs));
          if (merged) {
            bytes = merged.bytes;
            duration = merged.duration;
          }
        } else {
          const res = await api.speech(req, signal);
          bytes = res.bytes;
          player.begin(false);
          const buf = await player.enqueue(res.bytes);
          duration = buf.duration;
        }
        if (bytes) {
          const take: Take = {
            id: `l${nextId}`,
            key: `l${nextId++}`,
            createdAt: Date.now(),
            target,
            sent: input.text,
            carried,
            preview: previewOf(input.text, useSpec.getState().rules),
            speaker: speakerLabelOf(req.speaker),
            speakerSpec: req.speaker,
            styleCaption: req.style_caption ?? null,
            seed: usedSeed,
            cfgScaleTag: req.cfg_scale_tag ?? null,
            numSteps: req.num_steps ?? null,
            speed: req.speed ?? null,
            streamed: stream,
            duration,
            starred: false,
            note: "",
            bytes,
            sync: "saving",
          };
          set((st) => ({ takes: [take, ...st.takes], lastSeed: usedSeed, playingTakeId: player.playing ? take.id : null }));
          void get().retrySave(take.id);
        } else {
          set({ error: "音声が返りませんでした" });
        }
      } catch (e) {
        if (!isAbort(e)) {
          player.stop();
          set({ error: explainError(e instanceof Error ? e.message : String(e)) });
        }
      } finally {
        controller = null;
        set({ phase: "idle" });
      }
    },

    stop() {
      controller?.abort();
      player.stop();
      set({ playingTakeId: null, abPlaying: null });
    },

    /** テイクを今の文書に保存する（保存に失敗したテイクの再送も同じ）。保存中も手元の音声で再生できる。 */
    async retrySave(id) {
      const take = find(id);
      if (!take || !take.bytes || take.sync === "synced") return;
      const docId = useDocument.getState().docId;
      if (!docId) {
        patchTake(id, { sync: "failed", syncError: "文書がまだ保存されていません（サーバーに届いていません）" });
        return;
      }
      patchTake(id, { sync: "saving", syncError: undefined });
      try {
        const rec = await getDocsApi().postTake(docId, take.bytes, metaOfTake(take));
        if (useDocument.getState().docId !== docId) return; // 保存中に別の文書へ移った
        const saved: Take = { ...take, ...takeFromRecord(rec, useSpec.getState().rules), preview: take.preview, bytes: take.bytes, key: take.key };
        if (!find(id)) {
          // 保存中に消された
          void getDocsApi().deleteTake(docId, rec.id).catch(() => undefined);
          return;
        }
        set((s) => ({
          takes: s.takes.map((t) => (t.id === id ? saved : t)),
          playingTakeId: s.playingTakeId === id ? saved.id : s.playingTakeId,
          compare: { a: s.compare.a === id ? saved.id : s.compare.a, b: s.compare.b === id ? saved.id : s.compare.b },
        }));
        const buf = decoded.get(id);
        if (buf) {
          decoded.set(saved.id, buf);
          decoded.delete(id);
        }
      } catch (e) {
        if (useDocument.getState().docId === docId && find(id)) patchTake(id, { sync: "failed", syncError: e instanceof Error ? e.message : String(e) });
      }
    },

    async loadTakes(docId) {
      const seq = ++loadSeq;
      set({ takes: [], takesLoading: true, takesError: null });
      try {
        const recs = await getDocsApi().listTakes(docId);
        if (seq !== loadSeq) return;
        const rules = useSpec.getState().rules;
        set({ takes: recs.map((r) => takeFromRecord(r, rules)), takesLoading: false });
      } catch (e) {
        if (seq !== loadSeq) return;
        set({ takesLoading: false, takesError: e instanceof Error ? e.message : String(e) });
      }
    },

    async toggleStar(id) {
      const take = find(id);
      const docId = useDocument.getState().docId;
      if (!take || take.sync !== "synced" || !docId) return;
      const starred = !take.starred;
      patchTake(id, { starred });
      try {
        await getDocsApi().patchTake(docId, id, { starred });
      } catch (e) {
        patchTake(id, { starred: !starred });
        useToast.getState().push({ message: `星を保存できませんでした：${e instanceof Error ? e.message : String(e)}` });
      }
    },

    async setNote(id, note) {
      const take = find(id);
      const docId = useDocument.getState().docId;
      if (!take || take.sync !== "synced" || !docId || take.note === note) return;
      const before = take.note;
      patchTake(id, { note });
      try {
        await getDocsApi().patchTake(docId, id, { note });
      } catch (e) {
        patchTake(id, { note: before });
        useToast.getState().push({ message: `メモを保存できませんでした：${e instanceof Error ? e.message : String(e)}` });
      }
    },

    requestDelete(id) {
      const take = find(id);
      const docId = useDocument.getState().docId;
      if (!take || take.sync === "saving") return;
      if (get().playingTakeId === id) get().stop();
      set((s) => ({
        takes: s.takes.filter((t) => t.id !== id),
        compare: { a: s.compare.a === id ? null : s.compare.a, b: s.compare.b === id ? null : s.compare.b },
      }));
      if (take.sync === "failed" || !docId) return; // サーバーにない（手元だけの）テイクはそのまま消す
      const timer = setTimeout(() => void commitDelete(id), UNDO_MS);
      pendingDeletes.set(id, { timer, take, docId });
      useToast.getState().push({
        message: "テイクを削除しました",
        ttl: UNDO_MS,
        action: {
          label: "元に戻す",
          run: () => {
            const p = pendingDeletes.get(id);
            if (!p) return;
            clearTimeout(p.timer);
            pendingDeletes.delete(id);
            if (useDocument.getState().docId === p.docId) set((s) => ({ takes: insertByTime(s.takes, p.take) }));
          },
        },
      });
    },

    setOnlyStarred: (onlyStarred) => set({ onlyStarred }),

    setCompare(slot, id) {
      set((s) => ({ compare: { ...s.compare, [slot]: s.compare[slot] === id ? null : id } }));
      const picked = get().compare[slot];
      if (picked) void bufferFor(picked).catch(() => undefined); // 切り替えですぐ鳴らせるよう先に復号しておく
    },

    async playAB(which) {
      const { compare, abPlaying } = get();
      const id = which === "A" ? compare.a : compare.b;
      if (!id) return;
      if (abPlaying === which && player.playing) {
        player.stop();
        set({ abPlaying: null, playingTakeId: null });
        return;
      }
      set({ error: null, loadingTakeId: id });
      try {
        const buf = await bufferFor(id);
        // 別のほうを鳴らしていたなら、その位置から続ける
        const pos = get().abPlaying && get().abPlaying !== which && player.playing ? player.position() : null;
        player.playBuffer(buf, pos !== null && pos < buf.duration ? pos : 0);
        set({ abPlaying: which, playingTakeId: id, loadingTakeId: null });
      } catch (e) {
        set({ loadingTakeId: null, error: e instanceof Error ? e.message : String(e) });
      }
    },

    async ensureBytes(id) {
      const take = find(id);
      if (!take) return null;
      if (take.bytes) return take.bytes;
      const docId = useDocument.getState().docId;
      if (!docId) return null;
      let p = fetching.get(id);
      if (!p) {
        p = getDocsApi()
          .getTakeAudio(docId, id)
          .then((b) => {
            patchTake(id, { bytes: b });
            return b;
          })
          .finally(() => fetching.delete(id));
        fetching.set(id, p);
      }
      return p;
    },

    async playTake(id) {
      const take = find(id);
      if (!take) return;
      if (get().playingTakeId === id && get().playing) {
        player.stop();
        set({ playingTakeId: null, abPlaying: null });
        return;
      }
      set({ error: null, loadingTakeId: id });
      try {
        const bytes = await get().ensureBytes(id);
        if (!bytes) throw new Error("音声を取得できません");
        player.begin(false);
        set({ playingTakeId: id, abPlaying: null, loadingTakeId: null });
        await player.enqueue(bytes);
      } catch (e) {
        set({ playingTakeId: null, loadingTakeId: null, error: e instanceof Error ? e.message : String(e) });
      }
    },

    async downloadTake(id) {
      const take = find(id);
      if (!take) return;
      try {
        const bytes = await get().ensureBytes(id);
        if (!bytes) throw new Error("音声を取得できません");
        downloadBlob(new Uint8Array(bytes), takeFileName(take), "audio/wav");
      } catch (e) {
        useToast.getState().push({ message: `書き出せませんでした：${e instanceof Error ? e.message : String(e)}` });
      }
    },

    /** 星付きのテイクの WAV を、古い順に 1 つずつダウンロードする（zip にはしない）。書き出した数を返す。 */
    async downloadStarred() {
      const list = get().takes.filter((t) => t.starred).reverse();
      let n = 0;
      for (const t of list) {
        const bytes = await get().ensureBytes(t.id).catch(() => null);
        if (!bytes) continue;
        downloadBlob(new Uint8Array(bytes), takeFileName(t), "audio/wav");
        n++;
        await new Promise((r) => setTimeout(r, 350)); // ブラウザーが続けざまのダウンロードを止めないように
      }
      return n;
    },
  };
});

/** 復号済みの音（聞き比べ用）。同じテイクは 1 回だけ復号する。 */
function bufferFor(id: string): Promise<AudioBuffer> {
  let p = decoded.get(id);
  if (!p) {
    p = (async () => {
      const bytes = await useGeneration.getState().ensureBytes(id);
      if (!bytes) throw new Error("音声を取得できません");
      return player.decode(bytes);
    })();
    p.catch(() => decoded.delete(id));
    decoded.set(id, p);
  }
  return p;
}

player.subscribe((playing) => {
  useGeneration.setState(playing ? { playing } : { playing, playingTakeId: null, abPlaying: null });
});

/** 文書を開き直したら、そのテイクを読み込む。 */
let lastDocId: string | null = useDocument.getState().docId;
useDocument.subscribe((s) => {
  if (s.docId === lastDocId) return;
  const prev = lastDocId;
  lastDocId = s.docId;
  const g = useGeneration.getState();
  if (prev === null && g.takes.length > 0) {
    // サーバーに届かず手元だけで作っていた文書が、保存できた。たまっていたテイクを送る。
    for (const t of g.takes) if (t.sync !== "synced") void g.retrySave(t.id);
    return;
  }
  for (const id of [...pendingDeletes.keys()]) void commitDeleteNow(id);
  g.stop();
  decoded.clear();
  fetching.clear();
  useGeneration.setState({ takes: [], compare: { a: null, b: null }, onlyStarred: false });
  if (s.docId) void g.loadTakes(s.docId);
});

async function commitDeleteNow(id: string) {
  const p = pendingDeletes.get(id);
  if (!p) return;
  clearTimeout(p.timer);
  pendingDeletes.delete(id);
  await getDocsApi().deleteTake(p.docId, id).catch(() => undefined);
}

/** TTS サーバーのよくあるエラーに、どうすればよいかを添える。 */
export function explainError(message: string): string {
  if (message.includes("IRODORI_DEFAULT_VOICE")) {
    return (
      message +
      "\nTTS サーバーに既定の声がありません。話者で「登録済みの声」（none は参照音声なし）か「Voice キャプション」を選んでください。"
    );
  }
  return message;
}

/** 0〜2^31-1 の seed（JavaScript の数値で正確に表せ、TTS サーバーの seed の範囲にも収まる）。 */
export function randomSeed(): number {
  return Math.floor(Math.random() * 2 ** 31);
}
