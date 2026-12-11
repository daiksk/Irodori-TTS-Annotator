import { linter, type Action, type Diagnostic as CmDiagnostic } from "@codemirror/lint";
import type { EditorView } from "@codemirror/view";
import { lint as lintText, type Diagnostic } from "../markup";
import type { Dictionary } from "../dictionary";
import { nearTags } from "../suggest/near";
import { NON_ASCII } from "./completionLogic";
import { envFacet } from "./env";

export interface LintCounts {
  error: number;
  warning: number;
  info: number;
}

const SEVERITY_LABEL = { error: "エラー", warning: "警告", info: "情報" } as const;

function toCm(d: Diagnostic, text: string, limit: number, dict: Dictionary | null): CmDiagnostic {
  const docLength = text.length;
  let from = d.from;
  const to = Math.min(d.to, docLength);
  // 文字数超過は、超えた部分だけに下線を引く
  if (d.code === "too_long") from = Math.min(Math.max(0, limit), to);
  const actions: Action[] = [];
  const fix = d.fix;
  if (fix && fix.length > 0) {
    actions.push({
      name: fixLabel(d),
      apply(view: EditorView) {
        // 1 回の取り消しで戻せるよう、1 トランザクションにまとめる（座標は元の文書のもの）。
        view.dispatch({
          changes: fix.map((f) => ({ from: f.from, to: f.to, insert: f.insert })),
          userEvent: "input.lint-fix",
        });
      },
    });
  }
  // 辞書にない記述：近い記述（語の重なりと編集距離で上位 3 件）への置換
  if (d.code === "unknown_description" && dict) {
    const desc = text.slice(d.from, d.to);
    if (!NON_ASCII.test(desc)) {
      for (const e of nearTags(desc, dict, 3)) {
        actions.push({
          name: `→ ${e.tag}`,
          apply(view: EditorView) {
            view.dispatch({ changes: { from: d.from, to: d.to, insert: e.tag }, userEvent: "input.lint-fix" });
          },
        });
      }
    }
  }
  return { from, to: Math.max(from, to), severity: d.severity, message: d.message, source: SEVERITY_LABEL[d.severity], actions };
}

function fixLabel(d: Diagnostic): string {
  switch (d.code) {
    case "unclosed_scope":
      return "末尾に閉じる";
    case "unmatched_close":
    case "empty_scope":
    case "empty_description":
      return "削除する";
    case "uppercase":
      return "小文字にする";
    case "bad_scoped":
      return d.fix?.[0]?.insert ? "正しいタグに直す" : "削除する";
    default:
      return "修正する";
  }
}

/** 検査（F3-4）。unknown_description は辞書を読めているときだけ出す。 */
export function lintExtension(onCounts: (c: LintCounts) => void) {
  return linter(
    (view) => {
      const env = view.state.facet(envFacet);
      const dict = env.dict;
      const text = view.state.doc.toString();
      const diags = lintText(text, env.rules, dict ? { isKnownDescription: (d) => dict.has(d) } : {});
      const counts: LintCounts = { error: 0, warning: 0, info: 0 };
      for (const d of diags) counts[d.severity]++;
      onCounts(counts);
      return diags.map((d) => toCm(d, text, env.rules.limits.inputChars, dict));
    },
    {
      delay: 250,
      needsRefresh: (u) => u.startState.facet(envFacet) !== u.state.facet(envFacet),
    },
  );
}
