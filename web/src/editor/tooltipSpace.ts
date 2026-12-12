import { EditorView, ViewPlugin, repositionTooltips, tooltips, type Rect } from "@codemirror/view";

// ツールチップ（補完の候補・浮動ツールバーなど）を置ける範囲。
// CodeMirror の既定はウィンドウ全体（documentElement の高さ）なので、スマホではソフトキーボードの裏や
// 下端の固定バー（.sheet-bar）の下に候補が出て見えなくなる。実際に見えている範囲（visualViewport）から
// 固定バーを除き、端から少し離した範囲に収める。収まらないときは CodeMirror が上下を入れ替え、高さを縮める。

/** 画面の端から離す幅（px）。 */
const MARGIN = 6;

/**
 * 画面のうち実際に見えていて、ものを重ねてよい範囲（クライアント座標）。
 * ソフトキーボードの裏と下端の固定バーを除き、端から MARGIN 離す。日本語タグの候補ポップアップでも使う。
 */
export function visibleArea(doc: Document = document): Rect {
  const win = doc.defaultView ?? window;
  const root = doc.documentElement;
  const vv = win.visualViewport;
  let top = 0;
  let left = 0;
  let right = root.clientWidth;
  let bottom = root.clientHeight;
  if (vv) {
    // getBoundingClientRect はレイアウトビューポート基準。visualViewport.offset* も同じ基準。
    top = Math.max(top, vv.offsetTop);
    left = Math.max(left, vv.offsetLeft);
    right = Math.min(right, vv.offsetLeft + vv.width);
    bottom = Math.min(bottom, vv.offsetTop + vv.height);
  }
  // 下端の固定バー（スマホのシートのバー）には重ねない。隠れているときは高さが 0。
  const bar = doc.querySelector(".sheet-bar");
  if (bar) {
    const r = bar.getBoundingClientRect();
    if (r.height > 0 && r.top > top && r.top < bottom) bottom = r.top;
  }
  return { top: top + MARGIN, left: left + MARGIN, right: right - MARGIN, bottom: bottom - MARGIN };
}

function visibleSpace(view: EditorView): Rect {
  return visibleArea(view.dom.ownerDocument);
}

/** ソフトキーボードの開閉やピンチ拡大（visualViewport の変化）で、ツールチップを置き直す。 */
const followVisualViewport = ViewPlugin.define((view) => {
  const vv = (view.dom.ownerDocument.defaultView ?? window).visualViewport;
  const onChange = () => repositionTooltips(view);
  vv?.addEventListener("resize", onChange);
  vv?.addEventListener("scroll", onChange);
  return {
    destroy() {
      vv?.removeEventListener("resize", onChange);
      vv?.removeEventListener("scroll", onChange);
    },
  };
});

export function tooltipSpaceExtension() {
  return [tooltips({ tooltipSpace: visibleSpace }), followVisualViewport];
}
