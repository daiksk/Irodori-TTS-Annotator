import { useEffect, useRef, useState } from "react";
import { getEditorView } from "../editor/viewRef";
import { useDoc } from "../store/doc";
import {
  DENSITY_LABELS,
  EXISTING_LABELS,
  USE_LABELS,
  useAutotag,
  type AutotagOptions,
} from "../store/autotag";

function Segmented<K extends string>({ label, value, labels, onChange }: { label: string; value: K; labels: Record<K, string>; onChange: (v: K) => void }) {
  return (
    <div className="seg-row">
      <span className="seg-label">{label}</span>
      <div className="segmented" role="radiogroup" aria-label={label}>
        {(Object.keys(labels) as K[]).map((k) => (
          <button key={k} type="button" role="radio" aria-checked={value === k} className={value === k ? "seg on" : "seg"} onClick={() => onChange(k)}>
            {labels[k]}
          </button>
        ))}
      </div>
    </div>
  );
}

/** エディター上部の「自動タグ付け」ボタンと、オプションのポップオーバー。 */
export function AutotagButton() {
  const options = useAutotag((s) => s.options);
  const setOptions = useAutotag((s) => s.setOptions);
  const phase = useAutotag((s) => s.phase);
  const sel = useDoc((s) => s.sel);
  const hasSel = sel.from !== sel.to;
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        e.stopPropagation();
        getEditorView()?.focus();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const set = <K extends keyof AutotagOptions>(k: K) => (v: AutotagOptions[K]) => setOptions({ [k]: v });
  const summary = `${EXISTING_LABELS[options.existing]}・${DENSITY_LABELS[options.density]}・${USE_LABELS[options.use]}`;

  return (
    <div className="autotag-btn" ref={root}>
      <button
        type="button"
        className="btn primary autotag-run"
        disabled={phase === "running"}
        title={`${hasSel ? "選択範囲" : "全文"}に、AI がタグを付ける提案を作る（文書は採用するまで変わりません）\n${summary}`}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          setOpen(false);
          void useAutotag.getState().start("auto");
          getEditorView()?.focus();
        }}
      >
        自動タグ付け<span className="autotag-scope">{hasSel ? "（選択範囲）" : "（全文）"}</span>
      </button>
      <button
        type="button"
        className="btn autotag-opt"
        aria-haspopup="dialog"
        aria-expanded={open}
        title="自動タグ付けのオプション"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((v) => !v)}
      >
        <span aria-hidden="true">▾</span>
        <span className="sr-only">オプション</span>
      </button>
      {open && (
        <div className="autotag-menu" role="dialog" aria-label="自動タグ付けのオプション">
          <Segmented label="既存のタグ" value={options.existing} labels={EXISTING_LABELS} onChange={set("existing")} />
          <Segmented label="密度" value={options.density} labels={DENSITY_LABELS} onChange={set("density")} />
          <Segmented label="用途" value={options.use} labels={USE_LABELS} onChange={set("use")} />
          <p className="autotag-menu-note">
            {options.existing === "replace" ? "既存のタグは、新しいタグとの差分として「削除」の提案になります。" : "既存のタグはそのまま残し、足すタグだけを提案します。"}
            設定は保存されます。
          </p>
        </div>
      )}
    </div>
  );
}
