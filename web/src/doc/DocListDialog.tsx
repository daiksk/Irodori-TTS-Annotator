import { useEffect, useState } from "react";
import type { DocumentSummary } from "../api";
import { getDocsApi, useDocument } from "../store/document";
import { useToast } from "../store/toast";

function when(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function DocListDialog({ onClose }: { onClose: () => void }) {
  const current = useDocument((s) => s.docId);
  const [docs, setDocs] = useState<DocumentSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);

  const load = async () => {
    try {
      // 今の文書の更新日時・文字数が古くならないよう、保存を済ませてから一覧を取る
      const st = useDocument.getState().save;
      if (st === "dirty" || st === "error") await useDocument.getState().flush();
      setDocs(await getDocsApi().listDocuments());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  useEffect(() => {
    void load();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const open = async (id: string) => {
    try {
      await useDocument.getState().open(id);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const remove = async (d: DocumentSummary) => {
    try {
      await useDocument.getState().remove(d.id);
      setConfirming(null);
      useToast.getState().push({ message: `「${d.title}」をゴミ箱に移しました` });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="modal-back" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="文書の一覧">
        <div className="modal-head">
          <h2>文書</h2>
          <button className="btn" onClick={onClose}>
            閉じる
          </button>
        </div>
        {error && <div className="error">{error}</div>}
        {docs === null && !error && (
          <p className="dim">
            <span className="spinner" /> 読み込み中…
          </p>
        )}
        {docs && docs.length === 0 && <p className="dim">文書がありません。</p>}
        {docs && docs.length > 0 && (
          <ul className="doc-list">
            {docs.map((d) => (
              <li key={d.id} className={`doc-item${d.id === current ? " current" : ""}`} data-id={d.id}>
                <button className="doc-open" onClick={() => void open(d.id)} aria-current={d.id === current}>
                  <span className="doc-item-title">{d.title}</span>
                  <span className="doc-item-meta">
                    {when(d.updated_at)} ・ {d.chars.toLocaleString()} 文字 ・ テイク {d.takes}
                    {d.id === current && " ・ 開いています"}
                  </span>
                </button>
                {confirming === d.id ? (
                  <span className="doc-confirm" role="alert">
                    ゴミ箱に移します
                    <button className="btn" onClick={() => setConfirming(null)}>
                      やめる
                    </button>
                    <button className="btn danger" onClick={() => void remove(d)}>
                      削除する
                    </button>
                  </span>
                ) : (
                  <button className="btn" onClick={() => setConfirming(d.id)} aria-label={`「${d.title}」を削除`}>
                    削除
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
