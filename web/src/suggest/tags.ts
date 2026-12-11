import { asciiLower, parseDescriptions, type Token } from "../markup";
import { NON_ASCII } from "../editor/completionLogic";
import type { SuggestCandidate } from "../api";

// 英語タグの提案まわりの純粋な部分：タグの組み立て、日本語の節の取り出し、置換。

export type Kind = SuggestCandidate["kind"];

/** 選んだ記述から挿入するタグを作る。音・間（event / pause）と話し方（delivery）は別のタグにし、`[音][話し方]` の順に並べる。 */
export function composeTags(selected: { tag: string; kind: Kind }[]): string[] {
  const seen = new Set<string>();
  const sounds: string[] = [];
  const delivery: string[] = [];
  for (const s of selected) {
    const t = s.tag.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    (s.kind === "delivery" ? delivery : sounds).push(t);
  }
  const out: string[] = [];
  if (sounds.length) out.push(`[${sounds.join(", ")}]`);
  if (delivery.length) out.push(`[${delivery.join(", ")}]`);
  return out;
}

export interface JaClause {
  /** 記述の番号（parseDescriptions の並び） */
  index: number;
  text: string;
}

/** タグの記述のうち、日本語など英語でないもの。F2-1 では、これを 1 つずつ節として /suggest に送る。 */
export function japaneseClauses(token: Token): JaClause[] {
  return parseDescriptions(token)
    .map((d, index) => ({ index, text: d.text }))
    .filter((c) => c.text !== "" && NON_ASCII.test(c.text));
}

/**
 * タグ全体を置き換える変更を作る。choices は記述の番号 → 選んだ英語の記述（複数可）。
 * 選ばなかった記述はそのまま残し、重複（大文字小文字を無視）は除く。空になったら null。
 */
export function replaceInTag(token: Token, choices: Map<number, string[]>): { from: number; to: number; insert: string } | null {
  const parts: string[] = [];
  const seen = new Set<string>();
  const add = (s: string) => {
    const t = s.trim();
    const key = asciiLower(t);
    if (!t || seen.has(key)) return;
    seen.add(key);
    parts.push(t);
  };
  for (const [i, d] of parseDescriptions(token).entries()) {
    const picked = choices.get(i);
    if (picked && picked.length) picked.forEach(add);
    else add(d.text);
  }
  if (parts.length === 0) return null;
  return { from: token.start, to: token.end, insert: `[${parts.join(", ")}]` };
}
