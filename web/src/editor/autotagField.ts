import { completionStatus } from "@codemirror/autocomplete";
import { isolateHistory } from "@codemirror/commands";
import { MapMode, Prec, StateEffect, StateField, Transaction, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, keymap, type DecorationSet } from "@codemirror/view";
import type { Edit, Proposal } from "../autotag/diff";
import { asciiLower, parseDescriptions, tagKind, tokenize } from "../markup";
import { envFacet } from "./env";
import { NON_ASCII } from "./completionLogic";

// 自動タグ付けの提案（F1-5）。提案は文書に入れず、装飾で仮表示する。採用したときだけ文書を変える。
// 位置は CodeMirror の変更の写像で追従させ、提案の位置が削られたらその提案は捨てる。

export interface Item {
  id: number;
  /** 作った順（同じ位置に並ぶ挿入の前後関係に使う） */
  seq: number;
  kind: Proposal["kind"];
  /** 文書上の位置（from の昇順） */
  edits: Edit[];
}

/** チャンクの範囲。送った本文の位置を、編集に追従させて持つ（やり直しに使う）。 */
export interface Region {
  key: string;
  from: number;
  to: number;
}

export interface AutotagState {
  items: Item[];
  active: number | null;
  regions: Region[];
}

const addItems = StateEffect.define<Item[]>();
const removeItems = StateEffect.define<number[]>();
const setActive = StateEffect.define<number | null>();
const setRegions = StateEffect.define<Region[]>();
const dropRegions = StateEffect.define<string[]>();
const clearAll = StateEffect.define<null>();

let counter = 0;

function mapState(v: AutotagState, tr: Transaction): AutotagState {
  const ch = tr.changes;
  const doc = tr.state.doc;
  // 同じ位置に挿入が並ぶとき、いま採用された提案より後の順のものはその後ろに、前のものは前に残す
  const accepted = new Map<number, number[]>();
  for (const e of tr.effects) {
    if (!e.is(removeItems)) continue;
    for (const id of e.value) {
      const it = v.items.find((x) => x.id === id);
      if (it) for (const ed of it.edits) if (ed.insert) accepted.set(ed.to, [...(accepted.get(ed.to) ?? []), it.seq]);
    }
  }
  const items: Item[] = [];
  outer: for (const it of v.items) {
    const edits: Edit[] = [];
    for (const e of it.edits) {
      if (e.from === e.to) {
        const seqs = accepted.get(e.from);
        const assoc = seqs && seqs.some((s) => s > it.seq) ? -1 : 1;
        const p = ch.mapPos(e.from, assoc, MapMode.TrackDel);
        if (p === null) continue outer;
        edits.push({ ...e, from: p, to: p });
      } else {
        const f = ch.mapPos(e.from, 1);
        const t = ch.mapPos(e.to, -1);
        if (t - f !== e.to - e.from || doc.sliceString(f, t) !== e.old) continue outer;
        edits.push({ ...e, from: f, to: t });
      }
    }
    items.push({ ...it, edits });
  }
  const regions = v.regions.map((r) => {
    const from = ch.mapPos(r.from, 1);
    return { key: r.key, from, to: Math.max(from, ch.mapPos(r.to, -1)) };
  });
  const active = v.active !== null && items.some((i) => i.id === v.active) ? v.active : null;
  return { items, active, regions };
}

export const autotagField = StateField.define<AutotagState>({
  create: () => ({ items: [], active: null, regions: [] }),
  update(value, tr) {
    let v = value;
    if (tr.docChanged && (v.items.length > 0 || v.regions.length > 0)) v = mapState(v, tr);
    let activeSet = false;
    for (const e of tr.effects) {
      if (e.is(addItems)) {
        v = { ...v, items: [...v.items, ...e.value] };
      } else if (e.is(removeItems)) {
        const ids = new Set(e.value);
        v = { ...v, items: v.items.filter((i) => !ids.has(i.id)), active: v.active !== null && ids.has(v.active) ? null : v.active };
      } else if (e.is(setActive)) {
        v = { ...v, active: e.value };
        activeSet = true;
      } else if (e.is(setRegions)) {
        const keys = new Set(e.value.map((r) => r.key));
        v = { ...v, regions: [...v.regions.filter((r) => !keys.has(r.key)), ...e.value] };
      } else if (e.is(dropRegions)) {
        const keys = new Set(e.value);
        v = { ...v, regions: v.regions.filter((r) => !keys.has(r.key)) };
      } else if (e.is(clearAll)) {
        v = { items: [], active: null, regions: [] };
        activeSet = true;
      }
    }
    // 利用者が自分で選択や編集を動かしたら、「いま選んでいる提案」は外す（Enter・Delete が通常の編集に戻る）
    if (!activeSet && v.active !== null && (tr.docChanged || tr.selection)) v = { ...v, active: null };
    return v;
  },
});

// ---------- 仮表示 ----------

class PreviewWidget extends WidgetType {
  constructor(
    readonly id: number,
    readonly text: string,
    readonly cls: string,
    readonly active: boolean,
  ) {
    super();
  }
  eq(o: PreviewWidget) {
    return o.id === this.id && o.text === this.text && o.cls === this.cls && o.active === this.active;
  }
  toDOM(view: EditorView) {
    const dom = document.createElement("span");
    dom.className = `cm-ap ${this.cls}${this.active ? " is-active" : ""}${this.text ? "" : " cm-ap-ctl"}`;
    dom.dataset.id = String(this.id);
    dom.setAttribute("role", "mark");
    dom.setAttribute("aria-label", this.text ? `提案：${this.text} を入れる` : "提案：消す");
    if (this.text) {
      const t = document.createElement("span");
      t.className = "cm-ap-text";
      t.dataset.tag = this.text; // 文字は CSS で描く（本文として読み取られない）
      dom.append(t);
    }
    const btns = document.createElement("span");
    btns.className = "cm-ap-btns";
    const mk = (cls: string, title: string, accept: boolean) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = cls;
      b.title = title;
      b.setAttribute("aria-label", title);
      b.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      b.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        resolveItems(view, [this.id], accept);
        view.focus();
      });
      return b;
    };
    btns.append(mk("cm-ap-ok", "採用（Enter）", true), mk("cm-ap-no", "棄却（Delete）", false));
    dom.append(btns);
    dom.addEventListener("mousedown", (e) => {
      if ((e.target as HTMLElement).closest(".cm-ap-btns")) return;
      e.preventDefault();
      activate(view, this.id);
      view.focus();
    });
    return dom;
  }
  ignoreEvent() {
    return true;
  }
}

function previewClass(raw: string, state: EditorState): string {
  const env = state.facet(envFacet);
  const tok = tokenize(raw, env.rules)[0];
  if (!tok) return "";
  if (tok.type === "open" || tok.type === "close") return `cm-ap-sc cm-sc-${tok.name}`;
  if (tok.type === "bad_scoped") return "cm-ap-bad";
  const kind = tagKind(tok, env.rules, env.dict?.lookup);
  let unknown = NON_ASCII.test(raw);
  if (!unknown && env.dict) {
    for (const d of parseDescriptions(tok)) if (d.text !== "" && !env.dict.has(asciiLower(d.text))) unknown = true;
  }
  return `cm-ap-${kind}${unknown ? " cm-ap-unk" : ""}`;
}

function build(state: EditorState): DecorationSet {
  const { items, active } = state.field(autotagField);
  if (items.length === 0) return Decoration.none;
  const out: Range<Decoration>[] = [];
  for (const it of items) {
    const isActive = it.id === active;
    for (const e of it.edits) {
      if (e.to > e.from) out.push(Decoration.mark({ class: `cm-ap-del${isActive ? " is-active" : ""}` }).range(e.from, e.to));
      if (e.insert) {
        out.push(Decoration.widget({ widget: new PreviewWidget(it.id, e.insert, previewClass(e.insert, state), isActive), side: 1 }).range(e.to));
      } else {
        out.push(Decoration.widget({ widget: new PreviewWidget(it.id, "", "cm-ap-remove", isActive), side: 1 }).range(e.to));
      }
    }
  }
  return Decoration.set(out, true);
}

// ---------- 操作 ----------

const byPosition = (a: Item, b: Item) => a.edits[0]!.from - b.edits[0]!.from || a.seq - b.seq;

export function sortedItems(state: EditorState): Item[] {
  return [...state.field(autotagField).items].sort(byPosition);
}

export function autotagSnapshot(state: EditorState): { count: number; active: number | null } {
  const s = state.field(autotagField);
  return { count: s.items.length, active: s.active };
}

function reveal(view: EditorView, id: number | null) {
  if (id === null) return;
  const it = view.state.field(autotagField).items.find((i) => i.id === id);
  if (it) view.dispatch({ effects: EditorView.scrollIntoView(it.edits[0]!.to, { y: "nearest", yMargin: 60 }) });
}

export function activate(view: EditorView, id: number) {
  const it = view.state.field(autotagField).items.find((i) => i.id === id);
  if (!it) return;
  view.dispatch({
    selection: { anchor: it.edits[0]!.to },
    effects: [setActive.of(id), EditorView.scrollIntoView(it.edits[0]!.to, { y: "nearest", yMargin: 60 })],
  });
}

/** 次（dir=1）・前（dir=-1）の提案へ。選んでいる提案がなければカーソルの次・前から。 */
export function stepActive(view: EditorView, dir: 1 | -1): boolean {
  const list = sortedItems(view.state);
  const n = list.length;
  if (n === 0) return false;
  const { active } = view.state.field(autotagField);
  let idx: number;
  const cur = active === null ? -1 : list.findIndex((i) => i.id === active);
  if (cur >= 0) {
    idx = (cur + dir + n) % n;
  } else {
    const head = view.state.selection.main.head;
    if (dir > 0) {
      idx = list.findIndex((i) => i.edits[0]!.from >= head);
      if (idx < 0) idx = 0;
    } else {
      idx = -1;
      list.forEach((i, k) => {
        if (i.edits[0]!.from < head) idx = k;
      });
      if (idx < 0) idx = n - 1;
    }
  }
  activate(view, list[idx]!.id);
  return true;
}

/** 採用（accept）か棄却。採用は 1 トランザクション・1 回の取り消しで戻せる。 */
export function resolveItems(view: EditorView, ids: number[], accept: boolean): boolean {
  const st = view.state.field(autotagField);
  const picked = st.items.filter((i) => ids.includes(i.id));
  if (picked.length === 0) return false;
  const idSet = new Set(picked.map((i) => i.id));
  // いま選んでいる提案を片づけたら、次の提案を選ぶ（Enter・Delete を続けて押せる）
  let next: number | null = st.active;
  if (st.active !== null && idSet.has(st.active)) {
    const list = sortedItems(view.state);
    const at = list.findIndex((i) => i.id === st.active);
    next = null;
    for (let k = 1; k <= list.length; k++) {
      const c = list[(at + k) % list.length]!;
      if (!idSet.has(c.id)) {
        next = c.id;
        break;
      }
    }
  }
  const effects = [removeItems.of([...idSet]), setActive.of(next)];
  if (accept) {
    view.dispatch({
      changes: picked.flatMap((i) => i.edits.map((e) => ({ from: e.from, to: e.to, insert: e.insert }))),
      effects,
      annotations: [Transaction.userEvent.of("input.autotag"), isolateHistory.of("full")],
    });
  } else {
    view.dispatch({ effects });
  }
  reveal(view, next);
  return true;
}

export function resolveActive(view: EditorView, accept: boolean): boolean {
  const { active } = view.state.field(autotagField);
  if (active === null) return false;
  return resolveItems(view, [active], accept);
}

export function resolveAll(view: EditorView, accept: boolean): boolean {
  return resolveItems(view, view.state.field(autotagField).items.map((i) => i.id), accept);
}

// ---------- 外から使う入口（store/autotag.ts） ----------

export function addProposals(view: EditorView, proposals: Proposal[]): number {
  const items: Item[] = proposals.map((p) => {
    const n = ++counter;
    return { id: n, seq: n, kind: p.kind, edits: p.edits };
  });
  if (items.length > 0) view.dispatch({ effects: addItems.of(items) });
  return items.length;
}

export function putRegions(view: EditorView, regions: Region[]) {
  view.dispatch({ effects: setRegions.of(regions) });
}

export function removeRegions(view: EditorView, keys: string[]) {
  view.dispatch({ effects: dropRegions.of(keys) });
}

export function getRegion(state: EditorState, key: string): Region | undefined {
  return state.field(autotagField).regions.find((r) => r.key === key);
}

/** 提案と範囲をすべて捨てる（文書は変えない）。 */
export function clearAutotag(view: EditorView) {
  const s = view.state.field(autotagField);
  if (s.items.length === 0 && s.regions.length === 0) return;
  view.dispatch({ effects: clearAll.of(null) });
}

export function autotagExtension(opts: { onChange: (s: { count: number; active: number | null }) => void; onEscape: () => boolean }): Extension {
  return [
    autotagField,
    EditorView.decorations.compute([autotagField, envFacet], build),
    EditorView.updateListener.of((u) => {
      if (u.state.field(autotagField) !== u.startState.field(autotagField)) opts.onChange(autotagSnapshot(u.state));
    }),
    Prec.high(
      keymap.of([
        { key: "Tab", run: (v) => stepActive(v, 1) },
        { key: "Shift-Tab", run: (v) => stepActive(v, -1) },
        { key: "Enter", run: (v) => resolveActive(v, true) },
        { key: "Delete", run: (v) => resolveActive(v, false) },
        { key: "Backspace", run: (v) => resolveActive(v, false) },
        { key: "Escape", run: (v) => (completionStatus(v.state) !== null ? false : opts.onEscape()) },
      ]),
    ),
  ];
}
