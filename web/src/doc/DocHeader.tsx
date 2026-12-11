import { useEffect, useRef, useState } from "react";
import { isMock } from "../api";
import { useDocument, type SaveState } from "../store/document";
import { useGeneration } from "../store/generation";
import { useToast } from "../store/toast";
import { DocListDialog } from "./DocListDialog";
import { exportStarred, exportText } from "./exporters";

const SAVE_LABEL: Record<SaveState, string> = {
  saved: "保存済み",
  saving: "保存中…",
  dirty: "未保存",
  offline: "オフライン",
  conflict: "競合",
  error: "保存できません",
};
const SAVE_HINT: Record<SaveState, string> = {
  saved: "この文書はサーバーに保存されています",
  saving: "サーバーに保存しています",
  dirty: "変更があります。1 秒ほどで自動保存します",
  offline: "サーバーに届きません。この端末に退避していて、届くようになったら保存します",
  conflict: "別のタブで更新されています。上の帯から選んでください",
  error: "保存できませんでした",
};

export function SaveIndicator() {
  const save = useDocument((s) => s.save);
  const err = useDocument((s) => s.saveError);
  return (
    <span className="save-state" data-state={save} role="status" title={err ? `${SAVE_HINT[save]}：${err}` : SAVE_HINT[save]}>
      <i className="save-dot" aria-hidden="true" />
      {SAVE_LABEL[save]}
    </span>
  );
}

function Title() {
  const title = useDocument((s) => s.title);
  const setTitle = useDocument((s) => s.setTitle);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(title);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing) input.current?.select();
  }, [editing]);
  const commit = () => {
    setEditing(false);
    setTitle(draft);
  };
  if (editing) {
    return (
      <input
        ref={input}
        className="doc-title-input"
        value={draft}
        maxLength={80}
        aria-label="文書名"
        autoFocus
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
          if (e.key === "Escape") setEditing(false);
        }}
      />
    );
  }
  return (
    <button
      className="doc-title"
      title="クリックで名前を変える"
      onClick={() => {
        setDraft(title);
        setEditing(true);
      }}
    >
      {title}
    </button>
  );
}

function DocMenu({ onList }: { onList: () => void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const starCount = useGeneration((s) => s.takes.filter((t) => t.starred).length);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: Event) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        e.stopPropagation();
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);
  const item = (label: string, run: () => void | Promise<void>, opts: { disabled?: boolean; title?: string } = {}) => (
    <button
      role="menuitem"
      className="menu-item"
      disabled={opts.disabled}
      title={opts.title}
      onClick={() => {
        setOpen(false);
        Promise.resolve(run()).catch((e) => useToast.getState().push({ message: e instanceof Error ? e.message : String(e) }));
      }}
    >
      {label}
    </button>
  );
  return (
    <div className="doc-menu" ref={root}>
      <button className="btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        文書 <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="menu" role="menu" aria-label="文書">
          {item("新規", () => useDocument.getState().createNew())}
          {item("一覧から開く…", onList)}
          <hr />
          {item("テキストを書き出す（タグ付き）", () => exportText(true))}
          {item("テキストを書き出す（タグなし）", () => exportText(false))}
          {item(`星付きのテイクをまとめて書き出す${starCount ? `（${starCount}）` : ""}`, exportStarred, {
            disabled: starCount === 0,
            title: "WAV を 1 つずつダウンロードします（zip にはしません）",
          })}
        </div>
      )}
    </div>
  );
}

export function DocHeader() {
  const [list, setList] = useState(false);
  return (
    <>
      <Title />
      <SaveIndicator />
      <span className="topbar-spacer" />
      {isMock && <span className="badge warn">モック</span>}
      <DocMenu onList={() => setList(true)} />
      {list && <DocListDialog onClose={() => setList(false)} />}
    </>
  );
}
