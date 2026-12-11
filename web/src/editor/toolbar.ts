import { StateField, type EditorState } from "@codemirror/state";
import { showTooltip, type EditorView, type Tooltip } from "@codemirror/view";
import { useAutotag } from "../store/autotag";
import { retagSelection, unwrapSelection, wrapSelection } from "./commands";
import { envFacet } from "./env";
import { toolbarMode } from "./scopeOps";

// 選択範囲の近くに出る浮動ツールバー：本文の選択なら 7 種で囲む、区間タグを選んでいれば種類を変える。「外す」は共通。

function mode(state: EditorState) {
  const { from, to } = state.selection.main;
  return toolbarMode(state.doc.toString(), from, to, state.facet(envFacet).rules);
}

function render(dom: HTMLElement, view: EditorView) {
  const m = mode(view.state);
  const env = view.state.facet(envFacet);
  dom.replaceChildren();
  dom.classList.toggle("is-dim", placement(view.state).dim);
  if (!m) return;
  const label = document.createElement("span");
  label.className = "cm-scopebar-label";
  label.textContent = m.mode === "wrap" ? "囲む" : "種類";
  dom.append(label);
  env.scoped.forEach((s, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `cm-scopebar-btn cm-sc-${s.name}`;
    b.title = `<${s.name}> ${s.ja}（${s.span}）${m.mode === "wrap" ? `　Alt+${i + 1}` : ""}`;
    b.textContent = s.name;
    if (m.mode === "retag" && m.name === s.name) b.classList.add("is-current");
    // フォーカスと選択を保つため mousedown を止めて、click で実行する
    b.addEventListener("mousedown", (e) => e.preventDefault());
    b.addEventListener("click", () => (m.mode === "wrap" ? wrapSelection(view, s.name) : retagSelection(view, s.name)));
    dom.append(b);
  });
  const un = document.createElement("button");
  un.type = "button";
  un.className = "cm-scopebar-btn cm-scopebar-unwrap";
  un.title = "カーソルを含む最も内側の区間の開き・閉じを消す（Alt+0）";
  un.textContent = "外す";
  un.addEventListener("mousedown", (e) => e.preventDefault());
  un.addEventListener("click", () => unwrapSelection(view));
  dom.append(un);
  if (m.mode === "wrap") {
    const auto = document.createElement("button");
    auto.type = "button";
    auto.className = "cm-scopebar-btn cm-scopebar-auto";
    auto.title = "選択した範囲に、AI がタグを付ける提案を作る";
    auto.textContent = "この範囲を自動タグ付け";
    auto.disabled = useAutotag.getState().phase === "running";
    auto.addEventListener("mousedown", (e) => e.preventDefault());
    auto.addEventListener("click", () => void useAutotag.getState().start("selection"));
    dom.append(auto);
  }
}

function create(view: EditorView) {
  const dom = document.createElement("div");
  dom.className = "cm-scopebar";
  render(dom, view);
  return {
    dom,
    update(u: { view: EditorView }) {
      render(dom, u.view);
    },
  };
}

/**
 * 本文を隠さない側を選ぶ。選択の上の行が空（または先頭）なら上、下の行が空（または末尾）なら下。
 * どちらも本文があるときは上に出し、マウスを載せるまで薄くして下の文字を読めるようにする。
 */
function placement(state: EditorState): { above: boolean; dim: boolean } {
  const { from, to } = state.selection.main;
  const first = state.doc.lineAt(from);
  const last = state.doc.lineAt(to);
  const blankAbove = first.number === 1 || state.doc.line(first.number - 1).text.trim() === "";
  const blankBelow = last.number === state.doc.lines || state.doc.line(last.number + 1).text.trim() === "";
  if (blankAbove) return { above: true, dim: false };
  if (blankBelow) return { above: false, dim: false };
  return { above: true, dim: true };
}

function tooltips(state: EditorState): readonly Tooltip[] {
  if (!mode(state)) return [];
  const { from, to } = state.selection.main;
  const p = placement(state);
  return [{ pos: p.above ? from : to, above: p.above, strictSide: true, arrow: false, create }];
}

export const scopeToolbar = StateField.define<readonly Tooltip[]>({
  create: tooltips,
  update(v, tr) {
    if (!tr.docChanged && !tr.selection) return v;
    return tooltips(tr.state);
  },
  provide: (f) => showTooltip.computeN([f], (s) => s.field(f)),
});
