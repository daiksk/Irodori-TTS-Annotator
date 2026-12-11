import { useEffect, useRef } from "react";
import { KindBadge } from "./parts";
import { usePopup } from "./popup";

/** 日本語のタグの候補ポップアップ。エディターのフォーカスは動かさず、開いている間だけキーを横取りする。 */
export function SuggestPopup() {
  const s = usePopup();
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!s.open) return;
    const onKey = (e: KeyboardEvent) => {
      const st = usePopup.getState();
      const handled = () => {
        e.preventDefault();
        e.stopPropagation();
      };
      if (e.key === "Escape") (handled(), st.close());
      else if (e.key === "ArrowDown") (handled(), st.move(1));
      else if (e.key === "ArrowUp") (handled(), st.move(-1));
      else if (e.key === " ") (handled(), st.toggleCursor());
      else if (e.key === "Enter") (handled(), st.apply());
      else if (e.key === "Tab") (handled(), st.move(e.shiftKey ? -1 : 1));
      else if (e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End") st.close();
    };
    const onDown = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node) && !(e.target as HTMLElement).closest?.(".cm-bulb")) usePopup.getState().close();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("mousedown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("mousedown", onDown, true);
    };
  }, [s.open]);

  useEffect(() => {
    box.current?.querySelector(".is-cursor")?.scrollIntoView({ block: "nearest" });
  }, [s.cursor, s.clauses]);

  if (!s.open) return null;
  const left = Math.max(8, Math.min(s.anchor.x, window.innerWidth - 380));
  const top = Math.min(s.anchor.y + 6, window.innerHeight - 200);
  const count = Object.values(s.selected).reduce((n, a) => n + a.length, 0);

  return (
    <div className="popup" ref={box} style={{ left, top }} role="dialog" aria-label="英語タグの候補">
      <div className="popup-head">
        <span>
          <code>{s.raw}</code> の英語候補
        </span>
        <button className="link" onClick={s.close} aria-label="閉じる">
          ✕
        </button>
      </div>
      <div className="popup-body">
        {s.clauses.map((c, ci) => (
          <section key={c.index} className="popup-clause">
            <h4>{c.text}</h4>
            {c.status === "loading" && <p className="dim">検索中…</p>}
            {c.status === "error" && <p className="error">{c.error}</p>}
            {c.status === "ok" && c.candidates.length === 0 && <p className="dim">候補がありません</p>}
            <ul>
              {c.candidates.map((cand, ii) => {
                const on = (s.selected[c.index] ?? []).includes(cand.tag);
                const cur = s.cursor.clause === ci && s.cursor.item === ii;
                return (
                  <li
                    key={cand.tag}
                    className={`cand${cur ? " is-cursor" : ""}${on ? " is-on" : ""}`}
                    onClick={() => {
                      usePopup.setState({ cursor: { clause: ci, item: ii } });
                      s.toggle(c.index, cand.tag);
                    }}
                  >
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
      </div>
      <div className="popup-foot">
        <span className="dim">↑↓ 移動 ・ Space 選択 ・ Enter 置換 ・ Esc 閉じる</span>
        <button className="btn primary" onClick={s.apply}>
          置換{count > 0 ? `（${count}）` : ""}
        </button>
      </div>
    </div>
  );
}
