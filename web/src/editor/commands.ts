import type { EditorView, KeyBinding } from "@codemirror/view";
import { envFacet } from "./env";
import { retagScope, unwrapInnermost, wrapRange, type EditPlan } from "./scopeOps";

// 区間タグの操作（F3-1）。どれも 1 回のディスパッチ＝1 回の取り消し。

function run(view: EditorView, plan: EditPlan | null): boolean {
  if (!plan) return false;
  view.dispatch({
    changes: plan.changes,
    selection: plan.selection,
    userEvent: "input.scope",
    scrollIntoView: true,
  });
  view.focus();
  return true;
}

export function wrapSelection(view: EditorView, name: string): boolean {
  const { from, to } = view.state.selection.main;
  const { rules } = view.state.facet(envFacet);
  return run(view, wrapRange(view.state.doc.toString(), from, to, name, rules));
}

export function unwrapSelection(view: EditorView): boolean {
  const { from, to } = view.state.selection.main;
  const { rules } = view.state.facet(envFacet);
  return run(view, unwrapInnermost(view.state.doc.toString(), from, to, rules));
}

export function retagSelection(view: EditorView, name: string): boolean {
  const { from, to } = view.state.selection.main;
  const { rules } = view.state.facet(envFacet);
  return run(view, retagScope(view.state.doc.toString(), from, to, name, rules));
}

/** Alt+1〜Alt+7（spec の scoped_tags の順）で囲む。Alt+0 で外す。 */
export function scopeKeymap(): KeyBinding[] {
  const keys: KeyBinding[] = [{ key: "Alt-0", run: unwrapSelection, preventDefault: true }];
  for (let i = 1; i <= 7; i++) {
    keys.push({
      key: `Alt-${i}`,
      preventDefault: true,
      run(view) {
        const name = view.state.facet(envFacet).scoped[i - 1]?.name;
        return name ? wrapSelection(view, name) : false;
      },
    });
  }
  return keys;
}

/** カーソル位置に本文を挿入し、カーソルを挿入の後ろに置く（1 回の取り消しで戻る）。 */
export function insertAtCursor(view: EditorView, text: string): void {
  const { head } = view.state.selection.main;
  view.dispatch({
    changes: { from: head, insert: text },
    selection: { anchor: head + text.length },
    userEvent: "input.suggest",
    scrollIntoView: true,
  });
  view.focus();
}
