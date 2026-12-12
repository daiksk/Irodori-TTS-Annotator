import { completionKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { lintKeymap } from "@codemirror/lint";
import { search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap, placeholder, drawSelection } from "@codemirror/view";
import { deleteEmptyBrackets, bracketInput } from "./brackets";
import { scopeKeymap } from "./commands";
import { completionExtension, scopedInputHandler } from "./completion";
import { hideTagsField, tagDecorations } from "./decorations";
import { envFacet, type EditorEnv } from "./env";
import { lintExtension, type LintCounts } from "./lintExt";
import { markupField } from "./markupState";
import { openSuggestAt } from "../suggest/popup";
import { scopeToolbar } from "./toolbar";
import { autotagExtension } from "./autotagField";
import { tooltipSpaceExtension } from "./tooltipSpace";

export const envCompartment = new Compartment();

export interface EditorCallbacks {
  onDoc: (text: string, sel: { from: number; to: number; head: number }) => void;
  onSelection: (sel: { from: number; to: number; head: number }) => void;
  onLint: (c: LintCounts) => void;
  /** Ctrl+Enter：カーソルのある文（選択があれば選択範囲）を生成 */
  onGenerateCursor: () => void;
  /** 自動タグ付けの提案の件数・選択中の提案が変わった */
  onAutotag: (s: { count: number; active: number | null }) => void;
  /** Esc：自動タグ付けの確認中なら中断して閉じ、true を返す */
  onAutotagEscape: () => boolean;
}

export function envExtension(env: EditorEnv): Extension {
  return envFacet.of(env);
}

export function createExtensions(env: EditorEnv, cb: EditorCallbacks): Extension[] {
  return [
    envCompartment.of(envExtension(env)),
    markupField,
    hideTagsField,
    tagDecorations,
    history(),
    drawSelection(),
    EditorView.lineWrapping,
    EditorState.allowMultipleSelections.of(false),
    bracketInput,
    scopedInputHandler,
    tooltipSpaceExtension(),
    completionExtension(),
    lintExtension(cb.onLint),
    scopeToolbar,
    autotagExtension({ onChange: cb.onAutotag, onEscape: cb.onAutotagEscape }),
    search({ top: true }),
    keymap.of([
      { key: "Mod-Enter", preventDefault: true, run: () => (cb.onGenerateCursor(), true) },
      { key: "Mod-.", preventDefault: true, run: (v) => openSuggestAt(v, v.state.selection.main.head) },
      { key: "Backspace", run: deleteEmptyBrackets },
      ...scopeKeymap(),
      ...completionKeymap,
      ...lintKeymap,
      ...searchKeymap,
      ...historyKeymap,
      ...defaultKeymap,
    ]),
    placeholder("ここに本文を書く。[ でタグ、< で区間タグ。"),
    EditorView.contentAttributes.of({ spellcheck: "false", lang: "ja", "aria-label": "本文" }),
    EditorView.updateListener.of((u) => {
      const m = u.state.selection.main;
      const sel = { from: m.from, to: m.to, head: m.head };
      if (u.docChanged) cb.onDoc(u.state.doc.toString(), sel);
      else if (u.selectionSet) cb.onSelection(sel);
    }),
  ];
}
