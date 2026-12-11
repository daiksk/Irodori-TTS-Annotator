import { Prec, StateEffect, StateField, type EditorState, type Range } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { openSuggestAt } from "../suggest/popup";
import { NON_ASCII } from "./completionLogic";
import { markupField } from "./markupState";

// 色分け（F3-3）とタグを隠す表示（F3-5）。

export const setHideTags = StateEffect.define<boolean>();

export const hideTagsField = StateField.define<boolean>({
  create: () => false,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setHideTags)) return e.value;
    return v;
  },
});

/** タグを小さな印に畳む。ホバーで中身を出し、クリックでそのタグを選択する。 */
class TagMark extends WidgetType {
  constructor(
    readonly cls: string,
    readonly raw: string,
  ) {
    super();
  }
  eq(other: TagMark) {
    return other.cls === this.cls && other.raw === this.raw;
  }
  toDOM(view: EditorView) {
    const dom = document.createElement("span");
    dom.className = `cm-tagmark ${this.cls}`;
    dom.dataset.raw = this.raw;
    dom.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const pos = view.posAtDOM(dom);
      view.dispatch({ selection: { anchor: pos, head: pos + this.raw.length } });
      view.focus();
    });
    return dom;
  }
  ignoreEvent() {
    return true;
  }
}

/** 日本語のタグの末尾の電球。クリックで英語の候補を開く（Ctrl+. でも開く）。 */
class BulbWidget extends WidgetType {
  constructor(readonly pos: number) {
    super();
  }
  eq(o: BulbWidget) {
    return o.pos === this.pos;
  }
  toDOM(view: EditorView) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "cm-bulb";
    b.title = "英語のタグ候補を開く（Ctrl+.）";
    b.textContent = "💡";
    b.setAttribute("aria-label", "英語のタグ候補");
    b.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openSuggestAt(view, view.posAtDOM(b) - 1);
    });
    return b;
  }
  ignoreEvent() {
    return true;
  }
}

function build(state: EditorState): DecorationSet {
  const { tokens, scopes, kinds } = state.field(markupField);
  const hide = state.field(hideTagsField);
  const out: Range<Decoration>[] = [];

  const tagDeco = (cls: string, from: number, to: number, raw: string) =>
    hide
      ? Decoration.replace({ widget: new TagMark(cls, raw) }).range(from, to)
      : Decoration.mark({ class: `cm-tag ${cls}` }).range(from, to);

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.type === "free") {
      const ja = NON_ASCII.test(t.raw);
      out.push(tagDeco(`cm-tag-${kinds[i]}${ja ? " cm-tag-ja" : ""}`, t.start, t.end, t.raw));
      if (ja) out.push(Decoration.widget({ widget: new BulbWidget(t.end), side: 1 }).range(t.end));
    } else if (t.type === "open") {
      out.push(tagDeco(`cm-sc-${t.name} cm-sc-open`, t.start, t.end, t.raw));
    } else if (t.type === "close") {
      out.push(tagDeco(`cm-sc-${t.name} cm-sc-close`, t.start, t.end, t.raw));
    } else if (t.type === "bad_scoped") {
      out.push(tagDeco("cm-tag-bad", t.start, t.end, t.raw));
    }
  }

  // 区間の本文：背景の帯（入れ子は半透明の重ね合わせ）と、深さごとに高さを変えた下線
  for (const s of scopes.scopes) {
    const from = tokens[s.open]!.end;
    const to = s.close === null ? state.doc.length : tokens[s.close]!.start;
    if (to > from) {
      out.push(
        Decoration.mark({ class: `cm-sb cm-sb-${s.name} cm-d${Math.min(s.depth, 3)}` }).range(from, to),
      );
    }
  }
  return Decoration.set(out, true);
}

export const tagDecorations = StateField.define<DecorationSet>({
  create: build,
  update(value, tr) {
    const hideChanged = tr.state.field(hideTagsField) !== tr.startState.field(hideTagsField);
    if (!tr.docChanged && !hideChanged && tr.state.field(markupField) === tr.startState.field(markupField)) return value;
    return build(tr.state);
  },
  provide: (f) => [
    // 検査の下線（lint）の内側にタグの色が入ると、タグの帯が 3 つに割れる。タグを外側にする。
    Prec.highest(EditorView.decorations.from(f)),
    // 畳んだタグはカーソルが 1 つの塊として飛び越える（ただし中身の編集はタグを選択してから）。
    EditorView.atomicRanges.of((view) => {
      const set = view.state.field(f);
      return view.state.field(hideTagsField) ? set.update({ filter: (_a, _b, d) => d.spec.widget instanceof TagMark }) : Decoration.none;
    }),
  ],
});
