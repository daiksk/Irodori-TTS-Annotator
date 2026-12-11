import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { useEffect, useRef } from "react";
import { useDoc } from "../store/doc";
import { useDocument } from "../store/document";
import { useAutotag } from "../store/autotag";
import { useGeneration } from "../store/generation";
import { useSpec } from "../store/spec";
import { useUi } from "../store/ui";
import { setHideTags } from "./decorations";
import { envCompartment, envExtension, createExtensions } from "./setup";
import { setEditorView } from "./viewRef";

/** CodeMirror 6 のエディター。spec が読み込めたあとにだけ置く。 */
export function Editor() {
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const rules = useSpec((s) => s.rules)!;
  const dict = useSpec((s) => s.dict);
  const scoped = useSpec((s) => s.scoped);
  const hideTags = useUi((s) => s.hideTags);
  const initial = useRef({ rules, dict, scoped });

  useEffect(() => {
    const doc = useDoc.getState().text;
    const view = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc,
        extensions: createExtensions(initial.current, {
          onDoc(text, sel) {
            useDoc.getState().setDoc(text, sel);
            useDocument.getState().touch();
          },
          onSelection: (sel) => useDoc.getState().setSel(sel),
          onLint: (c) => useDoc.getState().setDiag(c),
          onGenerateCursor: () => void useGeneration.getState().generate("cursor"),
          onAutotag: (s) => useAutotag.getState().sync(s),
          onAutotagEscape: () => useAutotag.getState().escape(),
        }),
      }),
    });
    viewRef.current = view;
    setEditorView(view);
    const m = view.state.selection.main;
    useDoc.getState().setDoc(doc, { from: m.from, to: m.to, head: m.head });
    view.focus();
    return () => {
      setEditorView(null);
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  // 辞書が届いたら環境を差し替える（色分け・補完・検査が更新される）
  useEffect(() => {
    viewRef.current?.dispatch({ effects: envCompartment.reconfigure(envExtension({ rules, dict, scoped })) });
  }, [rules, dict, scoped]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: setHideTags.of(hideTags) });
  }, [hideTags]);

  return <div className="editor-host" ref={host} />;
}
