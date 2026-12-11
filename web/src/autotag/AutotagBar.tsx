import { useEffect, useState } from "react";
import { resolveActive, resolveAll, stepActive } from "../editor/autotagField";
import { getEditorView } from "../editor/viewRef";
import { useAutotag } from "../store/autotag";
import { chunkErrorMessage } from "./messages";

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} 秒`;

/** 実行中は経過時間を 200 ms ごとに更新する。 */
function useElapsed(): number {
  const phase = useAutotag((s) => s.phase);
  const startedAt = useAutotag((s) => s.startedAt);
  const final = useAutotag((s) => s.elapsedMs);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (phase !== "running") return;
    const t = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(t);
  }, [phase]);
  if (final !== null) return final;
  return phase === "running" ? Math.max(0, now - startedAt) : 0;
}

/** エディターの上に出る帯：進捗、結果の取捨、失敗したチャンク。 */
export function AutotagBar() {
  const s = useAutotag();
  const elapsed = useElapsed();
  const failed = s.chunks.filter((c) => c.status === "failed");
  const doneCount = s.chunks.filter((c) => c.status !== "pending").length;
  const produced = s.chunks.reduce((n, c) => n + c.proposals, 0);
  const running = s.phase === "running";
  const idle = s.phase === "finished" && s.remaining === 0 && failed.length === 0 && !s.error && !s.chunks.some((c) => c.retrying);

  // 全部確認し終えて失敗もなければ、少し見せてから閉じる（0 件になったら確認を終える）
  useEffect(() => {
    if (!s.open || !idle) return;
    const t = setTimeout(() => useAutotag.getState().dismiss(), 2500);
    return () => clearTimeout(t);
  }, [s.open, idle]);

  if (!s.open) return null;

  const act = (f: () => void) => () => {
    f();
    getEditorView()?.focus();
  };
  const all = (accept: boolean) =>
    act(() => {
      const v = getEditorView();
      if (v) resolveAll(v, accept);
    });

  const step = (dir: 1 | -1) =>
    act(() => {
      const v = getEditorView();
      if (v) stepActive(v, dir);
    });
  const resolveCurrent = (accept: boolean) =>
    act(() => {
      const v = getEditorView();
      if (v) resolveActive(v, accept);
    });

  let status: string;
  if (s.error) status = s.error;
  else if (running) status = s.chunks.length === 0 ? "AI に送っています…" : `チャンク ${doneCount} / ${s.chunks.length} 完了`;
  else if (s.aborted) status = "中断しました";
  else if (idle) status = produced > 0 ? "すべて確認しました" : "付けるタグの提案はありませんでした";
  else status = `${s.scope}：完了（${doneCount - failed.length} / ${s.chunks.length} チャンク）`;

  return (
    <div className={`autotag-bar${s.error ? " has-error" : ""}`} data-phase={s.phase} role="region" aria-label="自動タグ付けの結果">
      <div className="autotag-row">
        <span className="autotag-status" role="status">
          {status}
        </span>
        {s.chunks.length > 0 && (
          <span className="autotag-cells" aria-hidden="true">
            {s.chunks.map((c) => (
              <i key={c.key} className={`cell ${c.status}${c.retrying ? " retrying" : ""}`} title={c.head} />
            ))}
          </span>
        )}
        <span className="autotag-time">{s.phase === "idle" ? "" : seconds(elapsed)}</span>
        <span className="autotag-spacer" />
        {(running || s.remaining > 0) && (
          <span className="autotag-remaining">
            提案 <b>{s.remaining}</b> 件
          </span>
        )}
        {running && (
          <button type="button" className="btn" onMouseDown={(e) => e.preventDefault()} onClick={act(() => useAutotag.getState().abort())}>
            中断
          </button>
        )}
        {!running && (
          <button type="button" className="btn" onMouseDown={(e) => e.preventDefault()} onClick={act(() => useAutotag.getState().dismiss())} title="残りの提案を棄却して閉じる（Esc）">
            {s.remaining > 0 ? "終了" : "閉じる"}
          </button>
        )}
        {s.remaining > 0 && (
          <>
            <button type="button" className="btn" onMouseDown={(e) => e.preventDefault()} onClick={all(false)}>
              すべて棄却
            </button>
            <button type="button" className="btn primary" onMouseDown={(e) => e.preventDefault()} onClick={all(true)} title="すべて採用（1 回の取り消しで全部戻せる）">
              すべて採用
            </button>
          </>
        )}
      </div>
      {s.remaining > 0 && (
        <div className="autotag-steps" role="group" aria-label="提案を 1 件ずつ確認">
          <button type="button" className="btn step" onMouseDown={(e) => e.preventDefault()} onClick={step(-1)} title="前の提案を選ぶ">
            ◀ 前へ
          </button>
          <button type="button" className="btn step" disabled={s.active === null} onMouseDown={(e) => e.preventDefault()} onClick={resolveCurrent(false)} title={s.active === null ? "「次へ」で提案を選んでください" : "選んでいる提案を棄却"}>
            棄却
          </button>
          <button type="button" className="btn primary step" disabled={s.active === null} onMouseDown={(e) => e.preventDefault()} onClick={resolveCurrent(true)} title={s.active === null ? "「次へ」で提案を選んでください" : "選んでいる提案を採用"}>
            採用
          </button>
          <button type="button" className="btn step" onMouseDown={(e) => e.preventDefault()} onClick={step(1)} title="次の提案を選ぶ">
            次へ ▶
          </button>
        </div>
      )}
      {s.remaining > 0 && (
        <div className="autotag-hint">
          <kbd>Tab</kbd> / <kbd>Shift+Tab</kbd> で提案を移動　<kbd>Enter</kbd> 採用　<kbd>Delete</kbd> 棄却　<kbd>Esc</kbd> 残りを棄却して終了。緑の仮タグにマウスを置くと採否のボタンが出ます。
        </div>
      )}
      {failed.length > 0 && (
        <ul className="autotag-fails">
          {failed.map((c) => (
            <li key={c.key} className="autotag-fail">
              <span className="fail-head">
                チャンク {Number(c.key) + 1}「{c.head}…」
              </span>
              <span className="fail-why">{chunkErrorMessage(c.error?.code ?? "", c.error?.message)}</span>
              <button type="button" className="btn" disabled={c.retrying} onMouseDown={(e) => e.preventDefault()} onClick={act(() => void useAutotag.getState().retry(c.key))}>
                {c.retrying ? "やり直し中…" : "このチャンクだけやり直す"}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
