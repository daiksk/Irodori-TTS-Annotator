import { create } from "zustand";
import { persist } from "zustand/middleware";
import { ApiError, api, isAbort, type AutotagEvent, type AutotagRequest } from "../api";
import { chunkOffsets, diffChunk, offsetProposals } from "../autotag/diff";
import { startErrorMessage } from "../autotag/messages";
import { addProposals, clearAutotag, getRegion, putRegions, removeRegions } from "../editor/autotagField";
import { getEditorView } from "../editor/viewRef";
import { plainText } from "../markup";
import { useSpec } from "./spec";

export interface AutotagOptions {
  existing: AutotagRequest["existing"];
  density: AutotagRequest["density"];
  use: AutotagRequest["use"];
}

export const EXISTING_LABELS: Record<AutotagOptions["existing"], string> = { keep: "残して追加", replace: "付け直し" };
export const DENSITY_LABELS: Record<AutotagOptions["density"], string> = { low: "控えめ", normal: "標準", high: "多め" };
export const USE_LABELS: Record<AutotagOptions["use"], string> = {
  narration: "ナレーション",
  conversation: "会話",
  acting: "演技",
  intimate: "囁き・近接",
};

export const CONTEXT_CHARS = 600;
const MAX_CHARS = 20000;

export type ChunkStatus = "pending" | "ok" | "failed";

export interface ChunkInfo {
  key: string;
  /** 一覧に出す先頭の抜粋（タグを除いた本文） */
  head: string;
  status: ChunkStatus;
  retrying: boolean;
  /** 出た提案の数 */
  proposals: number;
  error?: { code: string; message: string };
}

interface AutotagState {
  options: AutotagOptions;
  /** 帯を出しているか（実行中、または結果の確認中） */
  open: boolean;
  phase: "idle" | "running" | "finished";
  aborted: boolean;
  startedAt: number;
  /** 終わったときの所要時間（ms）。実行中は null */
  elapsedMs: number | null;
  chunks: ChunkInfo[];
  remaining: number;
  active: number | null;
  /** 全体が始められなかった理由 */
  error: string | null;
  /** 範囲の説明（「選択範囲」「全文」） */
  scope: string;
  setOptions: (patch: Partial<AutotagOptions>) => void;
  start: (scope?: "selection" | "auto") => Promise<void>;
  abort: () => void;
  retry: (key: string) => Promise<void>;
  /** Esc：実行中なら中断し、残りの提案を棄却して帯を閉じる。何かしたら true。 */
  escape: () => boolean;
  dismiss: () => void;
  sync: (s: { count: number; active: number | null }) => void;
}

let controllers = new Set<AbortController>();

export const useAutotag = create<AutotagState>()(
  persist(
    (set, get) => ({
      options: { existing: "keep", density: "normal", use: "narration" },
      open: false,
      phase: "idle",
      aborted: false,
      startedAt: 0,
      elapsedMs: null,
      chunks: [],
      remaining: 0,
      active: null,
      error: null,
      scope: "",

      setOptions: (patch) => set((s) => ({ options: { ...s.options, ...patch } })),

      async start(scope = "auto") {
        const view = getEditorView();
        const rules = useSpec.getState().rules;
        if (!view || !rules || get().phase === "running") return;
        const sel = view.state.selection.main;
        const useSel = sel.from !== sel.to;
        if (scope === "selection" && !useSel) return;
        const from = useSel ? sel.from : 0;
        const to = useSel ? sel.to : view.state.doc.length;
        const text = view.state.doc.sliceString(from, to);
        // 前回の結果が残っていれば捨てる（文書は変えない）
        clearAutotag(view);
        controllers.forEach((c) => c.abort());
        controllers = new Set();
        const base = { open: true, aborted: false, chunks: [], remaining: 0, active: null, elapsedMs: null, scope: useSel ? "選択範囲" : "全文" };
        if (text.trim() === "") {
          set({ ...base, phase: "finished", error: "タグを付ける本文がありません。", elapsedMs: 0 });
          return;
        }
        if (text.length > MAX_CHARS) {
          set({ ...base, phase: "finished", error: `一度に処理できるのは ${MAX_CHARS.toLocaleString()} 文字までです（いまの範囲は ${text.length.toLocaleString()} 文字）。範囲を選んでください。`, elapsedMs: 0 });
          return;
        }
        set({ ...base, phase: "running", startedAt: Date.now(), error: null });
        const ctl = new AbortController();
        controllers.add(ctl);
        try {
          await runRequest(text, from, view.state.doc.sliceString(Math.max(0, from - CONTEXT_CHARS), from), null, ctl.signal, set, get);
        } catch (e) {
          if (!isAbort(e)) set({ error: startErrorMessage(e) });
        } finally {
          controllers.delete(ctl);
          if (get().phase === "running") set({ phase: "finished", elapsedMs: Date.now() - get().startedAt });
        }
      },

      abort() {
        controllers.forEach((c) => c.abort());
        controllers = new Set();
        if (get().phase === "running") set({ phase: "finished", aborted: true, elapsedMs: Date.now() - get().startedAt });
        set((s) => ({ chunks: s.chunks.map((c) => ({ ...c, retrying: false })) }));
      },

      async retry(key) {
        const view = getEditorView();
        const info = get().chunks.find((c) => c.key === key);
        if (!view || !info || info.retrying) return;
        const region = getRegion(view.state, key);
        if (!region) return;
        const text = view.state.doc.sliceString(region.from, region.to);
        const patch = (p: Partial<ChunkInfo>) => set((s) => ({ chunks: s.chunks.map((c) => (c.key === key ? { ...c, ...p } : c)) }));
        if (text.trim() === "") {
          patch({ status: "failed", error: { code: "edited", message: "" } });
          return;
        }
        patch({ retrying: true });
        const ctl = new AbortController();
        controllers.add(ctl);
        try {
          await runRequest(text, region.from, view.state.doc.sliceString(Math.max(0, region.from - CONTEXT_CHARS), region.from), key, ctl.signal, set, get);
        } catch (e) {
          if (!isAbort(e)) patch({ status: "failed", error: { code: "llm_error", message: startErrorMessage(e) } });
        } finally {
          controllers.delete(ctl);
          patch({ retrying: false });
        }
      },

      escape() {
        const { open, remaining } = get();
        if (!open && remaining === 0) return false;
        get().dismiss();
        return true;
      },

      dismiss() {
        controllers.forEach((c) => c.abort());
        controllers = new Set();
        const view = getEditorView();
        if (view) clearAutotag(view);
        set({ open: false, phase: "idle", aborted: false, chunks: [], remaining: 0, active: null, error: null, elapsedMs: null });
      },

      sync: ({ count, active }) => set({ remaining: count, active }),
    }),
    { name: "irodori-annotator:autotag", version: 1, partialize: (s) => ({ options: s.options }) },
  ),
);

type SetState = (p: Partial<AutotagState> | ((s: AutotagState) => Partial<AutotagState>)) => void;

/**
 * 1 回の要求。retryKey が null なら全体の実行、そうでなければそのチャンクだけのやり直し。
 * base は text の文書上の開始位置。
 */
async function runRequest(
  text: string,
  base: number,
  contextBefore: string,
  retryKey: string | null,
  signal: AbortSignal,
  set: SetState,
  get: () => AutotagState,
): Promise<void> {
  const rules = useSpec.getState().rules!;
  const { options } = get();
  const req: AutotagRequest = { text, context_before: contextBefore, existing: options.existing, density: options.density, use: options.use, profile: null };
  let offsets: number[] | null = null;
  let sources: string[] = [];
  /** やり直しのときの、分割されたチャンクの結果（すべて ok なら元のチャンクも ok） */
  const subResults = new Map<number, { ok: boolean; error?: { code: string; message: string }; count: number }>();

  const patch = (key: string, p: Partial<ChunkInfo>) => set((s) => ({ chunks: s.chunks.map((c) => (c.key === key ? { ...c, ...p } : c)) }));
  const keyOf = (index: number) => (retryKey === null ? String(index) : `${retryKey}:${index}`);

  const finishSub = (index: number, ok: boolean, count: number, error?: { code: string; message: string }) => {
    if (retryKey === null) return;
    subResults.set(index, { ok, error, count });
    if (subResults.size < sources.length) return;
    const bad = [...subResults.values()].find((r) => !r.ok);
    const total = [...subResults.values()].reduce((n, r) => n + r.count, 0);
    patch(retryKey, bad ? { status: "failed", error: bad.error } : { status: "ok", error: undefined, proposals: total });
    const v = getEditorView();
    if (v) removeRegions(v, sources.map((_, i) => keyOf(i)));
  };

  const onEvent = (ev: AutotagEvent) => {
    const view = getEditorView();
    if (!view) return;
    if (ev.type === "plan") {
      sources = ev.chunks.map((c) => c.source);
      offsets = chunkOffsets(sources, text);
      if (!offsets) throw new Error("サーバーが返した分割が、送った本文と一致しません");
      const regions = sources.map((s, i) => ({ key: keyOf(i), from: base + offsets![i]!, to: base + offsets![i]! + s.length }));
      putRegions(view, regions);
      if (retryKey === null) {
        set({
          chunks: sources.map((s, i) => ({ key: String(i), head: Array.from(plainText(s, rules).trim()).slice(0, 18).join(""), status: "pending", retrying: false, proposals: 0 })),
        });
      }
    } else if (ev.type === "chunk") {
      if (!offsets) return;
      const key = keyOf(ev.index);
      const source = sources[ev.index];
      if (source === undefined) return;
      const fail = (code: string, message: string) => {
        if (retryKey === null) patch(key, { status: "failed", error: { code, message } });
        finishSub(ev.index, false, 0, { code, message });
      };
      if (ev.status === "failed") return fail(ev.error.code, ev.error.message);
      const view2 = view;
      const region = getRegion(view2.state, key);
      // 待っている間に本文が編集されたら、古い位置に提案を出さない
      if (!region || view2.state.doc.sliceString(region.from, region.to) !== source) return fail("edited", "");
      const local = diffChunk(source, ev.tagged, rules);
      if (!local) return fail("text_changed", "");
      const n = addProposals(view2, offsetProposals(local, region.from));
      if (retryKey === null) patch(key, { status: "ok", error: undefined, proposals: n });
      finishSub(ev.index, true, n);
    } else if (ev.type === "done") {
      if (retryKey === null) set({ phase: "finished", elapsedMs: Date.now() - get().startedAt });
    } else if (ev.type === "error") {
      throw new ApiError(ev.code, ev.message);
    }
  };
  await api.autotag(req, onEvent, signal);
}
