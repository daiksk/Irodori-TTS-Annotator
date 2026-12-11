import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useDoc } from "../store/doc";
import { STREAM_THRESHOLD, useGeneration } from "../store/generation";
import { useUi } from "../store/ui";


/** 閉じているときもシートの上に出る、生成ボタンと再生中の表示。 */
function MiniControls() {
  const phase = useGeneration((s) => s.phase);
  const playing = useGeneration((s) => s.playing);
  const server = useGeneration((s) => s.server);
  const generate = useGeneration((s) => s.generate);
  const stop = useGeneration((s) => s.stop);
  const hasText = useDoc((s) => s.text.trim().length > 0);
  const busy = phase === "generating";
  const blocked = busy || server.reachable !== true || !hasText;
  return (
    <>
      <span className="sheet-status" role="status">
        {playing ? (
          <>
            <i className="eq" aria-hidden="true" /> 再生中
          </>
        ) : server.reachable === false ? (
          "TTS に届きません"
        ) : null}
      </span>
      {(busy || playing) && (
        <button className="btn danger sheet-stop" onClick={stop}>
          停止
        </button>
      )}
      <button
        className="btn primary sheet-gen"
        disabled={blocked}
        title={server.reachable !== true ? "TTS サーバーに届いていません" : `全文を生成（${STREAM_THRESHOLD} 字を超えるときはストリーム）`}
        onClick={() => void generate("full")}
      >
        {busy ? (
          <>
            <span className="spinner" /> 生成中…
          </>
        ) : (
          "全文を生成"
        )}
      </button>
    </>
  );
}

/** ソフトキーボードが出ているか（visualViewport が画面より明らかに低いとき）。 */
function useKeyboardOpen() {
  const [kb, setKb] = useState(false);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => setKb(window.innerHeight - vv.height > 150);
    update();
    vv.addEventListener("resize", update);
    return () => vv.removeEventListener("resize", update);
  }, []);
  return kb;
}

const TAB_LABEL = { generate: "生成", suggest: "提案" } as const;

/**
 * 幅が狭いときの右パネル：下から出るシート。ドラッグやスワイプでは開閉せず、タップだけで開閉する
 * （画面下端からのスワイプは OS のホーム操作と重なるため）。
 * 閉じる操作：「閉じる ▼」、シートの外のタップ、戻る操作（開くとき履歴に 1 件積み、popstate で閉じる）。
 */
export function Sheet({ children }: { children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const pushed = useRef(false); // このシートが積んだ履歴があるか
  const tab = useUi((s) => s.tab);
  const keyboard = useKeyboardOpen();

  const openSheet = useCallback(() => {
    if (!pushed.current) {
      history.pushState({ ...(history.state ?? {}), sheet: true }, "");
      pushed.current = true;
    }
    setOpen(true);
  }, []);
  const close = useCallback(() => {
    if (pushed.current) history.back(); // popstate で閉じる（履歴を残さない）
    else setOpen(false);
  }, []);

  useEffect(() => {
    const onPop = () => {
      pushed.current = false; // 戻る操作で積んだ履歴は消えている
      setOpen(false);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, close]);

  return (
    <>
      <div className={`sheet-bar${open || keyboard ? " hidden" : ""}`} inert={open || keyboard}>
        <button className="btn sheet-open" aria-expanded={open} onClick={openSheet}>
          パネル（{TAB_LABEL[tab]}）▲
        </button>
        <MiniControls />
      </div>
      {open && <div className="sheet-backdrop" onClick={close} aria-hidden="true" />}
      <aside className={`sheet${open ? " open" : ""}`} aria-label="生成パネル" inert={!open}>
        <div className="sheet-content">{children(close)}</div>
      </aside>
    </>
  );
}
