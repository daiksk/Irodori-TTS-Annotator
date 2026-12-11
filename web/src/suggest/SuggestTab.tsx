import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, isAbort, type ComposeProposal, type SuggestCandidate, type SuggestResponse, type SuggestStatus } from "../api";
import { insertAtCursor } from "../editor/commands";
import { getEditorView } from "../editor/viewRef";
import { composeErrorMessage } from "./errors";
import { KindBadge } from "./parts";
import { composeTags } from "./tags";

function useSuggestStatus() {
  const [status, setStatus] = useState<SuggestStatus | null>(null);
  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const s = await api.suggestStatus();
        if (stop) return;
        setStatus(s);
        if (s.state !== "ready" && s.state !== "unavailable") timer = setTimeout(poll, 4000);
      } catch {
        if (!stop) setStatus(null);
      }
    };
    void poll();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, []);
  return status;
}

export function SuggestTab() {
  const status = useSuggestStatus();
  const [query, setQuery] = useState("");
  const [res, setRes] = useState<SuggestResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<Map<string, SuggestCandidate>>(new Map());
  const [proposals, setProposals] = useState<ComposeProposal[] | null>(null);
  const [composing, setComposing] = useState(false);
  const [composeError, setComposeError] = useState<string | null>(null);
  const composeCtl = useRef<AbortController | null>(null);

  // 入力停止 300 ms で /suggest（split:true）。古い要求は捨てる。
  useEffect(() => {
    const q = query.trim();
    setPicked(new Map());
    setProposals(null);
    setComposeError(null);
    if (!q) {
      setRes(null);
      setError(null);
      setLoading(false);
      return;
    }
    const ctl = new AbortController();
    setLoading(true);
    const t = setTimeout(async () => {
      try {
        const r = await api.suggest(q, { k: 8, split: true }, ctl.signal);
        setRes(r);
        setError(null);
        setLoading(false);
      } catch (e) {
        if (isAbort(e)) return;
        setError(e instanceof Error ? e.message : String(e));
        setLoading(false);
      }
    }, 300);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [query]);

  const toggle = useCallback((c: SuggestCandidate) => {
    setPicked((m) => {
      const n = new Map(m);
      if (n.has(c.tag)) n.delete(c.tag);
      else n.set(c.tag, c);
      return n;
    });
  }, []);

  const tags = useMemo(() => composeTags([...picked.values()]), [picked]);
  const insert = (text: string) => {
    const v = getEditorView();
    if (v && text) insertAtCursor(v, text);
  };

  const compose = async () => {
    composeCtl.current?.abort();
    const ctl = (composeCtl.current = new AbortController());
    setComposing(true);
    setComposeError(null);
    setProposals(null);
    try {
      const p = await api.compose(query.trim(), null, ctl.signal);
      setProposals(p);
    } catch (e) {
      if (!isAbort(e)) setComposeError(composeErrorMessage(e));
    } finally {
      if (composeCtl.current === ctl) setComposing(false);
    }
  };

  const preparing = status && status.engine === "bm25" && (status.state === "loading" || status.state === "building_index");

  return (
    <div className="gen suggest">
      <label className="field">
        <span className="field-label">日本語で、声の出し方や音を書く</span>
        <textarea
          rows={3}
          value={query}
          maxLength={200}
          placeholder="例：少し震えながら照れくさそうに、小さくため息"
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      {preparing && <p className="notice">意味検索を準備中です（語句の一致だけで検索しています）</p>}
      {status && status.state === "unavailable" && <p className="notice">意味検索は使えません（語句の一致だけで検索しています）</p>}

      {error && <div className="error">{error}</div>}
      {loading && <p className="dim">検索中…</p>}

      {res && !loading &&
        res.clauses.map((c, ci) => (
          <section key={ci} className="popup-clause">
            <h4>{c.text}</h4>
            {c.candidates.length === 0 && <p className="dim">候補がありません</p>}
            <ul>
              {c.candidates.map((cand) => {
                const on = picked.has(cand.tag);
                return (
                  <li key={cand.tag} className={on ? "cand is-on" : "cand"} onClick={() => toggle(cand)}>
                    <input type="checkbox" readOnly checked={on} tabIndex={-1} />
                    <span className="cand-tag">{cand.tag}</span>
                    <span className="cand-ja">{cand.ja}</span>
                    <span className="cand-tier" title="tier（小さいほど頻出）">
                      T{cand.tier}
                    </span>
                    <KindBadge kind={cand.kind} />
                  </li>
                );
              })}
            </ul>
          </section>
        ))}

      {res && (
        <div className="preview">
          <div className="field-label">挿入するタグ</div>
          {tags.length === 0 ? (
            <p className="dim">候補にチェックを入れると、ここに組み立てます。</p>
          ) : (
            <div className="preview-tags">
              {tags.map((t) => (
                <code key={t}>{t}</code>
              ))}
            </div>
          )}
          <button className="btn primary" disabled={tags.length === 0} onClick={() => insert(tags.join(""))}>
            カーソル位置に挿入
          </button>
        </div>
      )}

      <div className="compose">
        <button className="btn" disabled={!query.trim() || composing} onClick={() => void compose()} title="LLM に、候補から記述を選んでタグを組み立てさせる">
          {composing ? "組み立て中…" : "LLM で組み立て"}
        </button>
        {composeError && <div className="error">{composeError}</div>}
        {proposals && proposals.length === 0 && <p className="dim">案が返りませんでした。</p>}
        {proposals?.map((p, i) => (
          <div key={i} className="proposal">
            <code>{p.tag}</code>
            <div className="proposal-desc">
              {p.descriptions.map((d) => (
                <span key={d.text} className={d.known ? "pd" : "pd unknown"} title={d.known ? d.ja : "辞書にない記述"}>
                  {d.text}
                  {d.ja ? <small> {d.ja}</small> : null}
                  {!d.known && <small> 辞書にない</small>}
                </span>
              ))}
            </div>
            {p.note && <p className="dim">{p.note}</p>}
            <button className="btn" onClick={() => insert(p.tag)}>
              カーソル位置に挿入
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
