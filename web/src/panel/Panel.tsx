import { useUi } from "../store/ui";
import { SuggestTab } from "../suggest/SuggestTab";
import { GenerateTab } from "./GenerateTab";

export function Panel({ onClose }: { onClose?: () => void }) {
  const tab = useUi((s) => s.tab);
  const setTab = useUi((s) => s.setTab);
  return (
    <aside className="panel" aria-label="生成パネル">
      <div className="tabs" role="tablist">
        <button role="tab" aria-selected={tab === "generate"} className={tab === "generate" ? "tab on" : "tab"} onClick={() => setTab("generate")}>
          生成
        </button>
        <button role="tab" aria-selected={tab === "suggest"} className={tab === "suggest" ? "tab on" : "tab"} onClick={() => setTab("suggest")}>
          提案
        </button>
        {onClose && (
          <button className="btn sheet-close" onClick={onClose}>
            閉じる ▼
          </button>
        )}
      </div>
      <div className="panel-body">
        {tab === "generate" ? (
          <GenerateTab />
        ) : (
          <SuggestTab />
        )}
      </div>
    </aside>
  );
}
