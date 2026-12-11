import { useEffect } from "react";
import { api, isAbort } from "./api";
import { useDoc } from "./store/doc";
import { useSpec } from "./store/spec";

/** 本文のトークン数を、入力が止まって 500 ms 後に数える。取れなければ「—」。 */
function useTokenCount() {
  const text = useDoc((s) => s.text);
  const setTokens = useDoc((s) => s.setTokens);
  useEffect(() => {
    if (!text.trim()) {
      setTokens({ status: "ok", tokens: 0, limit: useSpec.getState().limits.textTokens });
      return;
    }
    const ctl = new AbortController();
    const timer = setTimeout(async () => {
      setTokens({ status: "loading" });
      try {
        const r = await api.countTokens(text, ctl.signal);
        setTokens({ status: "ok", tokens: r.tokens, limit: r.limit });
      } catch (e) {
        if (!isAbort(e)) setTokens({ status: "unavailable" });
      }
    }, 500);
    return () => {
      clearTimeout(timer);
      ctl.abort();
    };
  }, [text, setTokens]);
}

const cpLength = (s: string) => Array.from(s).length;

export function StatusBar() {
  useTokenCount();
  const text = useDoc((s) => s.text);
  const diag = useDoc((s) => s.diag);
  const tokens = useDoc((s) => s.tokens);
  const limits = useSpec((s) => s.limits);
  const dictStatus = useSpec((s) => s.dictStatus);
  const chars = cpLength(text);

  return (
    <div className="statusbar" role="status">
      <span className={chars > limits.inputChars ? "stat over" : "stat"} title="入力の文字数（上限は TTS サーバーの input）">
        文字 <b>{chars.toLocaleString()}</b> / {limits.inputChars.toLocaleString()}
      </span>
      <span
        className={tokens.status === "ok" && tokens.tokens > tokens.limit ? "stat over" : "stat"}
        title={tokens.status === "unavailable" ? "トークン数を数えられません（トークナイザーが使えない）" : "モデルと同じトークナイザーで数えた本文のトークン数"}
      >
        トークン{" "}
        <b>{tokens.status === "ok" ? tokens.tokens.toLocaleString() : tokens.status === "loading" ? "…" : "—"}</b>
        {tokens.status === "ok" ? ` / ${tokens.limit.toLocaleString()}` : ` / ${limits.textTokens.toLocaleString()}`}
      </span>
      <span className="stat-spacer" />
      <span className={`diag diag-error${diag.error ? " on" : ""}`} title="エラー：モデルが意図どおりに読まない">
        エラー <b>{diag.error}</b>
      </span>
      <span className={`diag diag-warning${diag.warning ? " on" : ""}`} title="警告：効果が意図と違う可能性">
        警告 <b>{diag.warning}</b>
      </span>
      <span className={`diag diag-info${diag.info ? " on" : ""}`} title="情報：推奨から外れる">
        情報 <b>{diag.info}</b>
      </span>
      {dictStatus === "loading" && <span className="stat dim">辞書を読み込み中…</span>}
      {dictStatus === "error" && <span className="stat warn" title="補完・色分けの精度・未収録の検査が使えません">辞書を読めません</span>}
    </div>
  );
}
