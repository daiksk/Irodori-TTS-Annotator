import { useDocument } from "../store/document";
import { useToast } from "../store/toast";

/** 409：別のタブが先に保存した。向こうの版を読むか、こちらの版で上書きするかを選ばせる。 */
export function ConflictBar() {
  const conflict = useDocument((s) => s.conflict);
  if (!conflict) return null;
  return (
    <div className="conflict-bar" role="alert">
      <span className="conflict-text">
        <b>別のタブで更新されました。</b>
        <span className="dim"> 向こうの版は {new Date(conflict.updated_at).toLocaleString("ja-JP")} に保存されています。</span>
      </span>
      <button
        className="btn danger"
        title="向こうの変更は失われます"
        onClick={() => void useDocument.getState().overwriteMine().catch((e) => useToast.getState().push({ message: String(e) }))}
      >
        こちらの版で上書き
      </button>
      <button className="btn primary" onClick={() => useDocument.getState().loadTheirs()}>
        向こうの版を読み込む
      </button>
    </div>
  );
}
