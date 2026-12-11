import { getEditorView } from "../editor/viewRef";
import { useAutotag } from "../store/autotag";

/** エディターの本文を text に置き換える。1 回の取り消し（Ctrl+Z）で元に戻せる。 */
export function replaceEditorText(text: string): boolean {
  const view = getEditorView();
  if (!view) return false;
  useAutotag.getState().dismiss();
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: text },
    selection: { anchor: text.length },
    userEvent: "input.restore",
    scrollIntoView: true,
  });
  return true;
}
