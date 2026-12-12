import type { EditorView } from "@codemirror/view";
import { create } from "zustand";
import { api, isAbort, type SuggestCandidate } from "../api";
import { envFacet } from "../editor/env";
import { tokenize, type Token } from "../markup";
import { japaneseClauses, replaceInTag } from "./tags";

// 日本語のタグの置換ポップアップ（F2-1）の状態。表示は SuggestPopup.tsx。
//
// 送り方：日本語の記述ごとに /suggest を split:false（k=8）で並べて呼ぶ。利用者がカンマで分けた単位がすでに
// 1 つの意味のまとまりなので、サーバー側の節の分割（split:true）で二重に割らない。

export interface PopupClause {
  index: number;
  text: string;
  status: "loading" | "ok" | "error";
  error?: string;
  candidates: SuggestCandidate[];
}

interface PopupState {
  open: boolean;
  from: number;
  to: number;
  raw: string;
  anchor: { x: number; y: number };
  clauses: PopupClause[];
  /** 記述の番号 → 選んだ英語の記述 */
  selected: Record<number, string[]>;
  cursor: { clause: number; item: number };
  close: () => void;
  toggle: (clause: number, tag: string) => void;
  move: (delta: number) => void;
  toggleCursor: () => void;
  apply: () => void;
}

let ctl: AbortController | null = null;
let viewRef: EditorView | null = null;

/** ポップアップを開いたエディター（位置の計算に使う）。 */
export function popupView(): EditorView | null {
  return viewRef;
}

export const usePopup = create<PopupState>((set, get) => ({
  open: false,
  from: 0,
  to: 0,
  raw: "",
  anchor: { x: 0, y: 0 },
  clauses: [],
  selected: {},
  cursor: { clause: 0, item: 0 },

  close() {
    ctl?.abort();
    ctl = null;
    const v = viewRef;
    set({ open: false, clauses: [], selected: {} });
    v?.focus();
  },

  toggle(clause, tag) {
    const cur = get().selected[clause] ?? [];
    const next = cur.includes(tag) ? cur.filter((t) => t !== tag) : [...cur, tag];
    set({ selected: { ...get().selected, [clause]: next } });
  },

  move(delta) {
    const { clauses, cursor } = get();
    const flat: { clause: number; item: number }[] = [];
    clauses.forEach((c, ci) => c.candidates.forEach((_, ii) => flat.push({ clause: ci, item: ii })));
    if (flat.length === 0) return;
    let pos = flat.findIndex((f) => f.clause === cursor.clause && f.item === cursor.item);
    if (pos < 0) pos = 0;
    set({ cursor: flat[(pos + delta + flat.length) % flat.length]! });
  },

  toggleCursor() {
    const { clauses, cursor } = get();
    const c = clauses[cursor.clause];
    const cand = c?.candidates[cursor.item];
    if (c && cand) get().toggle(c.index, cand.tag);
  },

  apply() {
    const s = get();
    const view = viewRef;
    if (!view) return;
    let selected = s.selected;
    if (!Object.values(selected).some((a) => a.length > 0)) {
      // 何も選んでいなければ、カーソルのある候補を 1 つ選んだことにする
      const c = s.clauses[s.cursor.clause];
      const cand = c?.candidates[s.cursor.item];
      if (!c || !cand) return;
      selected = { [c.index]: [cand.tag] };
    }
    if (view.state.doc.sliceString(s.from, s.to) !== s.raw) return s.close(); // 開いている間に書き換えられた
    const token: Token = { type: "free", raw: s.raw, start: s.from, end: s.to };
    const change = replaceInTag(token, new Map(Object.entries(selected).map(([k, v]) => [Number(k), v])));
    if (!change) return s.close();
    view.dispatch({
      changes: change,
      selection: { anchor: change.from + change.insert.length },
      userEvent: "input.suggest", // 1 回の取り消しで戻る
      scrollIntoView: true,
    });
    s.close();
  },
}));

function findJapaneseTag(view: EditorView, pos: number): Token | null {
  const { rules } = view.state.facet(envFacet);
  for (const t of tokenize(view.state.doc.toString(), rules)) {
    if (t.type === "free" && t.start <= pos && pos <= t.end && japaneseClauses(t).length > 0) return t;
  }
  return null;
}

/** pos（カーソル）にある日本語のタグの候補ポップアップを開く。開けなければ false。 */
export function openSuggestAt(view: EditorView, pos: number): boolean {
  const token = findJapaneseTag(view, pos);
  if (!token) return false;
  const clauses = japaneseClauses(token);
  const coords = view.coordsAtPos(token.start);
  ctl?.abort();
  ctl = new AbortController();
  const signal = ctl.signal;
  viewRef = view;
  usePopup.setState({
    open: true,
    from: token.start,
    to: token.end,
    raw: token.raw,
    anchor: { x: coords?.left ?? 100, y: coords?.bottom ?? 100 },
    clauses: clauses.map((c) => ({ index: c.index, text: c.text, status: "loading", candidates: [] })),
    selected: {},
    cursor: { clause: 0, item: 0 },
  });
  clauses.forEach((c, ci) => {
    api
      .suggest(c.text, { k: 8, split: false }, signal)
      .then((res) => {
        const cands = res.clauses[0]?.candidates ?? res.combined;
        patch(ci, { status: "ok", candidates: cands });
      })
      .catch((e) => {
        if (!isAbort(e)) patch(ci, { status: "error", error: e instanceof Error ? e.message : String(e) });
      });
  });
  return true;
}

function patch(ci: number, p: Partial<PopupClause>) {
  usePopup.setState((s) => ({ clauses: s.clauses.map((c, i) => (i === ci ? { ...c, ...p } : c)) }));
}
