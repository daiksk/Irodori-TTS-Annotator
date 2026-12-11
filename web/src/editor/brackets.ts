import { EditorSelection } from "@codemirror/state";
import { EditorView, type Command } from "@codemirror/view";

// `[` を打ったら `]` も入れてカーソルを中に置く。`]` を打つと、すぐ後ろの `]` を飛び越える。
// Backspace で空の `[]` は対ごと消す。（closeBrackets は語の直前では閉じ括弧を入れないので自前。）

export const bracketInput = EditorView.inputHandler.of((view, from, to, text) => {
  if (text === "[" && from === to) {
    view.dispatch({
      changes: { from, insert: "[]" },
      selection: { anchor: from + 1 },
      userEvent: "input.type",
      scrollIntoView: true,
    });
    return true;
  }
  if (text === "]" && from === to && view.state.doc.sliceString(from, from + 1) === "]") {
    view.dispatch({ selection: { anchor: from + 1 }, userEvent: "select" });
    return true;
  }
  return false;
});

export const deleteEmptyBrackets: Command = (view) => {
  const sel = view.state.selection;
  if (sel.ranges.length !== 1 || !sel.main.empty) return false;
  const p = sel.main.head;
  if (view.state.doc.sliceString(p - 1, p + 1) !== "[]") return false;
  view.dispatch({
    changes: { from: p - 1, to: p + 1 },
    selection: EditorSelection.cursor(p - 1),
    userEvent: "delete.backward",
  });
  return true;
};
