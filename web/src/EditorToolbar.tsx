import { AutotagButton } from "./autotag/AutotagButton";
import { unwrapSelection, wrapSelection } from "./editor/commands";
import { getEditorView } from "./editor/viewRef";
import { useSpec } from "./store/spec";
import { useUi } from "./store/ui";

/** エディターの上の帯：区間タグの 7 種（クリックで囲む）、外す、タグを隠す。 */
export function EditorToolbar() {
  const scoped = useSpec((s) => s.scoped);
  const hide = useUi((s) => s.hideTags);
  const setHide = useUi((s) => s.setHideTags);
  const act = (f: (v: NonNullable<ReturnType<typeof getEditorView>>) => void) => () => {
    const v = getEditorView();
    if (v) f(v);
  };
  return (
    <div className="toolbar">
      <div className="toolbar-group" role="group" aria-label="区間タグで囲む">
        <span className="toolbar-label">区間</span>
        {scoped.map((s, i) => (
          <button
            key={s.name}
            type="button"
            className={`chip cm-sc-${s.name}`}
            title={`<${s.name}> ${s.ja}（${s.span}）\n選択範囲を囲む　Alt+${i + 1}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={act((v) => wrapSelection(v, s.name))}
          >
            {s.name}
            <kbd>{i + 1}</kbd>
          </button>
        ))}
        <button
          type="button"
          className="chip chip-plain"
          title="カーソルを含む最も内側の区間の開き・閉じを消す　Alt+0"
          onMouseDown={(e) => e.preventDefault()}
          onClick={act((v) => unwrapSelection(v))}
        >
          外す<kbd>0</kbd>
        </button>
      </div>
      <span className="toolbar-spacer" />
      <AutotagButton />
      <label className="switch" title="タグを小さな印に畳む。ホバーで中身を表示、クリックで選択。">
        <input type="checkbox" checked={hide} onChange={(e) => {
            setHide(e.target.checked);
            getEditorView()?.focus();
          }} />
        <span>タグを隠す</span>
      </label>
    </div>
  );
}
