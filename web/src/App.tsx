import { useEffect } from "react";
import { AutotagBar } from "./autotag/AutotagBar";
import { ConflictBar } from "./doc/ConflictBar";
import { DocHeader } from "./doc/DocHeader";
import { Toaster } from "./doc/Toaster";
import { Editor } from "./editor/Editor";
import { EditorToolbar } from "./EditorToolbar";
import { Panel } from "./panel/Panel";
import { Sheet } from "./panel/Sheet";
import { StatusBar } from "./StatusBar";
import { SuggestPopup } from "./suggest/SuggestPopup";
import { useDocument } from "./store/document";
import { useSpec } from "./store/spec";
import { useNarrow } from "./util/useMedia";

export default function App() {
  const status = useSpec((s) => s.status);
  const error = useSpec((s) => s.error);
  const load = useSpec((s) => s.load);
  const boot = useDocument((s) => s.boot);
  const epoch = useDocument((s) => s.epoch);
  const narrow = useNarrow();
  useEffect(() => {
    void load();
    void useDocument.getState().init();
  }, [load]);

  if (status === "error") {
    return (
      <div className="boot">
        <h1>Irodori-TTS Annotator</h1>
        <p className="error">バックエンドに接続できません：{error}</p>
        <p className="dim">
          バックエンド（FastAPI）を起動してから再読み込みしてください。バックエンドなしで UI だけ試すには <code>npm run dev:mock</code>。
        </p>
        <button className="btn" onClick={() => void load()}>
          再接続
        </button>
      </div>
    );
  }
  if (status !== "ready" || boot !== "ready") {
    return (
      <div className="boot">
        <h1>Irodori-TTS Annotator</h1>
        <p className="dim">{status !== "ready" ? "仕様を読み込み中…" : "文書を読み込み中…"}</p>
      </div>
    );
  }
  return (
    <div className={`app${narrow ? " narrow" : ""}`}>
      <header className="topbar">
        <h1>Irodori-TTS Annotator</h1>
        <DocHeader />
      </header>
      <ConflictBar />
      <main className="layout">
        <section className="editor-pane">
          <EditorToolbar />
          <AutotagBar />
          {/* 文書を読み込み直すたびに作り直す（取り消し履歴を別の文書に持ち越さない） */}
          <Editor key={epoch} />
          <StatusBar />
        </section>
        {narrow ? (
          <Sheet>{(close) => <Panel onClose={close} />}</Sheet>
        ) : (
          <Panel />
        )}
      </main>
      <SuggestPopup />
      <Toaster />
    </div>
  );
}
