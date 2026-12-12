import { useEffect, useLayoutEffect, useRef } from "react";
import { visibleArea } from "../editor/tooltipSpace";
import { KindBadge } from "./parts";
import { popupView, usePopup } from "./popup";

/** タグとポップアップの間隔（px）。 */
const GAP = 6;
/** 上下どちらにも入りきらないとき、タグに重ねてでも確保する高さ（px）。 */
const MIN_HEIGHT = 180;

/**
 * ポップアップをタグの下（入りきらなければ上）に置き、見えている範囲（キーボードの裏と下端のバーを除く）に
 * 収める。収まらない分は高さを縮め、中身をスクロールさせる。
 */
function place(el: HTMLElement) {
  const st = usePopup.getState();
  const c = popupView()?.coordsAtPos(st.from);
  const a = c ? { left: c.left, top: c.top, bottom: c.bottom } : { left: st.anchor.x, top: st.anchor.y, bottom: st.anchor.y };
  const area = visibleArea();
  // 縮めずに置いたときの高さ。max-height を外して測ると中のスクロール位置が先頭に戻るので、中身から計算する。
  const cap = Math.min(window.innerHeight * 0.7, 520); // CSS の max-height と同じ上限
  const rect = el.getBoundingClientRect();
  const body = el.querySelector<HTMLElement>(".popup-body");
  const natural = Math.min(body ? rect.height - body.clientHeight + body.scrollHeight : rect.height, cap);
  const width = rect.width;
  const below = area.bottom - (a.bottom + GAP);
  const above = a.top - GAP - area.top;
  let top: number;
  let maxHeight: number;
  if (natural <= below || (below >= MIN_HEIGHT && below >= above)) {
    top = a.bottom + GAP;
    maxHeight = below;
  } else if (above >= MIN_HEIGHT || above > below) {
    maxHeight = Math.max(above, 0);
    top = a.top - GAP - Math.min(natural, maxHeight);
  } else {
    // 上下どちらも狭い（キーボードが出ていて画面が低いなど）：見えている範囲の下端に寄せる
    maxHeight = Math.max(Math.min(area.bottom - area.top, natural), 0);
    top = area.bottom - Math.min(natural, maxHeight);
  }
  // タグが見えている範囲の外にあっても、ポップアップ自体は範囲内に収める
  maxHeight = Math.max(Math.min(maxHeight, cap, area.bottom - area.top), 0);
  top = Math.min(Math.max(top, area.top), area.bottom - Math.min(natural, maxHeight));
  el.style.top = `${top}px`;
  el.style.maxHeight = `${maxHeight}px`;
  el.style.left = `${Math.max(area.left, Math.min(a.left, area.right - width))}px`;
}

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

  // 開いたとき・候補が届いて高さが変わったときに置き直す。キーボードの開閉やスクロールでも追従する。
  useLayoutEffect(() => {
    if (s.open && box.current) place(box.current);
  }, [s.open, s.clauses]);
  useEffect(() => {
    if (!s.open) return;
    const relayout = () => box.current && place(box.current);
    // ポップアップの中のスクロール（候補の一覧）では置き直さない
    const onScroll = (e: Event) => {
      if (!(e.target instanceof Node && box.current?.contains(e.target))) relayout();
    };
    const vv = window.visualViewport;
    window.addEventListener("resize", relayout);
    window.addEventListener("scroll", onScroll, true);
    vv?.addEventListener("resize", relayout);
    vv?.addEventListener("scroll", relayout);
    return () => {
      window.removeEventListener("resize", relayout);
      window.removeEventListener("scroll", onScroll, true);
      vv?.removeEventListener("resize", relayout);
      vv?.removeEventListener("scroll", relayout);
    };
  }, [s.open]);

  useEffect(() => {
    box.current?.querySelector(".is-cursor")?.scrollIntoView({ block: "nearest" });
  }, [s.cursor, s.clauses]);

  if (!s.open) return null;
  const count = Object.values(s.selected).reduce((n, a) => n + a.length, 0);

  return (
    <div className="popup" ref={box} role="dialog" aria-label="英語タグの候補">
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
