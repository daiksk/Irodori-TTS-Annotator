import { StateField } from "@codemirror/state";
import { buildScopes, tagKind, tokenize, type ScopeResult, type TagKind, type Token } from "../markup";
import { envFacet, type EditorEnv } from "./env";

/** 文書の解析結果。入力ごとに全文をやり直す（4,096 文字で 1 ms 未満）。 */
export interface MarkupInfo {
  tokens: Token[];
  scopes: ScopeResult;
  /** free トークンのタグ全体の種類（それ以外は undefined） */
  kinds: (TagKind | undefined)[];
}

export function analyze(text: string, env: EditorEnv): MarkupInfo {
  const tokens = tokenize(text, env.rules);
  const scopes = buildScopes(tokens);
  const lookup = env.dict?.lookup;
  const kinds = tokens.map((t) => (t.type === "free" ? tagKind(t, env.rules, lookup) : undefined));
  return { tokens, scopes, kinds };
}

export const markupField = StateField.define<MarkupInfo>({
  create: (state) => analyze(state.doc.toString(), state.facet(envFacet)),
  update(value, tr) {
    const env = tr.state.facet(envFacet);
    if (!tr.docChanged && env === tr.startState.facet(envFacet)) return value;
    return analyze(tr.state.doc.toString(), env);
  },
});
