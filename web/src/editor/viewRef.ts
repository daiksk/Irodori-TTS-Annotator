import type { EditorView } from "@codemirror/view";

// 画面の外（上部の区間タグのボタンなど）からエディターを操作するための参照。
let current: EditorView | null = null;
export const setEditorView = (v: EditorView | null) => {
  current = v;
};
export const getEditorView = () => current;
