import { Facet } from "@codemirror/state";
import type { ScopedTagSpec } from "../api";
import type { Dictionary } from "../dictionary";
import type { SpecRules } from "../markup";

/** エディター拡張が共有する環境。辞書は後から届くので、Compartment で差し替える。 */
export interface EditorEnv {
  rules: SpecRules;
  dict: Dictionary | null;
  scoped: ScopedTagSpec[];
}

// 値は Editor が必ず 1 つ与える（Facet.define は空の入力で combine を試すので、ここでは投げない）。
export const envFacet = Facet.define<EditorEnv, EditorEnv>({
  combine: (values) => values[values.length - 1] as EditorEnv,
});
