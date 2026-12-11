import { autocompletion, startCompletion, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { StateEffect, StateField } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { api, isAbort } from "../api";
import { descriptionCandidates, matchScopedTags, scopedTagContext } from "./completionLogic";
import { envFacet } from "./env";

// 補完（F3-2）：`[` の中は辞書の記述、`<` は区間タグ 7 種。
// `[` を打ったら `]` も入れる（brackets.ts）。`<` を打つときに選択範囲があれば、確定でその範囲を囲む。

/** `<` を打ったときに選択範囲があった場合：`<` の位置と、囲む範囲の末尾。 */
interface PendingWrap {
  lt: number;
  end: number;
}
const setPendingWrap = StateEffect.define<PendingWrap | null>();

export const pendingWrapField = StateField.define<PendingWrap | null>({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setPendingWrap)) return e.value;
    if (!v) return null;
    const lt = tr.changes.mapPos(v.lt, -1);
    const end = tr.changes.mapPos(v.end, 1);
    const head = tr.state.selection.main.head;
    // `<` と入力途中の名前がカーソルの手前に残っている間だけ有効
    if (head < lt + 1 || !/^<[a-z]*$/.test(tr.state.doc.sliceString(lt, head)) || end < head) return null;
    return { lt, end };
  },
});

function applyScoped(name: string) {
  return (view: EditorView, _c: Completion, from: number, to: number) => {
    const open = `<${name}>`;
    const close = `</${name}>`;
    const pending = view.state.field(pendingWrapField);
    if (pending && pending.lt === from) {
      view.dispatch({
        changes: [
          { from, to, insert: open },
          { from: pending.end, insert: close },
        ],
        selection: { anchor: from + open.length, head: pending.end + open.length },
        effects: setPendingWrap.of(null),
        userEvent: "input.complete",
      });
      return;
    }
    view.dispatch({
      changes: { from, to, insert: open + close },
      selection: { anchor: from + open.length },
      userEvent: "input.complete",
    });
  };
}

/** 日本語を打っているときの意味検索（F3-2）。1 つの記述として /suggest（split:false、k=10）を呼ぶ。 */
async function semanticCandidates(ctx: CompletionContext, query: string): Promise<Completion[] | null> {
  // IME の変換中は問い合わせない（確定すると入力イベントでもう一度ここに来る）
  if (ctx.view?.composing) return null;
  // 入力停止 150 ms のデバウンス。新しい入力で ctx が打ち切られたら、要求を出さずに捨てる。
  await new Promise<void>((resolve) => setTimeout(resolve, 150));
  if (ctx.aborted) return null;
  const ctl = new AbortController();
  ctx.addEventListener("abort", () => ctl.abort(), { onDocChange: true });
  try {
    const res = await api.suggest(query, { k: 10, split: false }, ctl.signal);
    const cands = res.clauses[0]?.candidates ?? res.combined;
    return cands.map((c, i) => ({ label: c.tag, detail: c.ja, type: c.kind, boost: 100 - i }));
  } catch (e) {
    if (!isAbort(e)) console.warn("suggest に失敗しました", e);
    return null;
  }
}

async function source(ctx: CompletionContext): Promise<CompletionResult | null> {
  const env = ctx.state.facet(envFacet);
  const text = ctx.state.doc.toString();

  const sc = scopedTagContext(text, ctx.pos);
  if (sc) {
    const options: Completion[] = matchScopedTags(env.scoped, sc.query).map((s, i) => ({
      label: s.name,
      displayLabel: `<${s.name}>`,
      detail: s.ja,
      type: "scope",
      boost: 10 - i,
      apply: applyScoped(s.name),
    }));
    if (options.length === 0) return null;
    return { from: sc.from, to: sc.to, options, filter: false };
  }

  if (!env.dict) return null;
  const c = descriptionCandidates(text, ctx.pos, env.dict);
  if (!c) return null;
  if (c.kind === "semantic") {
    const options = await semanticCandidates(ctx, c.query);
    return options && options.length ? { from: c.from, to: c.to, options, filter: false } : null;
  }
  if (c.entries.length === 0) return null;
  // 並びは辞書側で決めている（tier → 長さ → アルファベット）ので、CodeMirror の並べ替えは切る。
  return {
    from: c.from,
    to: c.to,
    filter: false,
    options: c.entries.map((e) => ({
      label: e.tag,
      detail: e.ja,
      type: e.kind,
      boost: 0,
    })),
  };
}

export function completionExtension() {
  return [
    pendingWrapField,
    autocompletion({
      override: [source],
      activateOnTyping: true,
      icons: true,
      maxRenderedOptions: 60,
      addToOptions: [
        {
          // 右側に日本語訳と種類を小さく出す
          position: 90,
          render(completion) {
            const wrap = document.createElement("span");
            wrap.className = "cm-cand-meta";
            if (completion.detail) {
              const ja = document.createElement("span");
              ja.className = "cm-cand-ja";
              ja.textContent = completion.detail;
              wrap.append(ja);
            }
            const kind = document.createElement("span");
            kind.className = `cm-cand-kind cm-cand-kind-${completion.type}`;
            kind.textContent = completion.type === "scope" ? "区間" : (completion.type ?? "");
            wrap.append(kind);
            return wrap;
          },
        },
      ],
    }),
  ];
}

/** `<` を打ったとき、選択範囲があれば `<` を選択範囲の手前に入れて補完を開く（確定で囲む）。 */
export const scopedInputHandler = EditorView.inputHandler.of((view, from, to, text) => {
  if (text !== "<" || from === to) return false;
  view.dispatch({
    changes: { from, insert: "<" },
    selection: { anchor: from + 1 },
    effects: setPendingWrap.of({ lt: from, end: to + 1 }),
    userEvent: "input.type",
  });
  startCompletion(view);
  return true;
});
