import { tagKind, tokenize, type SpecRules, type Token } from "../markup";
import type { DescriptionLookup } from "../markup/parse";

// 文脈の引き継ぎ：選択範囲や 1 文だけを生成するとき、エディター上と同じ演出で聞けるように
//   1. 手前にある直近の話し方タグ（delivery の [...]）を先頭に足す
//   2. 範囲を囲んでいる区間タグを先頭で開き直し、末尾で閉じる
// 範囲が最初から話し方タグで始まるときは 1 を足さない。

export interface Carried {
  /** 先頭に足した話し方タグ（`[calm]` のような原文） */
  tag: string | null;
  /** 先頭で開き直した区間タグの名前（外側から） */
  reopened: string[];
  /** 末尾で閉じた区間タグの名前（内側から） */
  closed: string[];
}

export interface GenerationInput {
  text: string;
  carried: Carried;
}

/** 範囲の端がタグの途中なら、タグの外側へ広げる。 */
export function snapToTokens(tokens: Token[], from: number, to: number): [number, number] {
  for (const t of tokens) {
    if (t.type === "text") continue;
    if (t.start < from && from < t.end) from = t.start;
    if (t.start < to && to < t.end) to = t.end;
  }
  return [from, to];
}

function applyToken(stack: string[], t: Token) {
  if (t.type === "open") stack.push(t.name!);
  else if (t.type === "close") {
    const i = stack.lastIndexOf(t.name!);
    if (i >= 0) stack.splice(i, 1);
  }
}

export function buildGenerationInput(
  text: string,
  from: number,
  to: number,
  rules: SpecRules,
  lookup?: DescriptionLookup,
): GenerationInput {
  const tokens = tokenize(text, rules);
  [from, to] = snapToTokens(tokens, from, to);
  // 範囲の先頭の閉じタグは手前の区間の終わり、末尾の開きタグは後ろの区間の始まりなので、範囲から外す
  // （「。</slow>[pause]次の文」の文を切り出すと、先頭に </slow> が付いてくる）。
  for (const t of tokens) {
    if (t.start < from) continue;
    if (t.start === from && t.type === "close") from = t.end;
    else if (t.start === from && t.type === "text" && t.raw.trim() === "") from = t.end;
    else if (t.start > from) break;
  }
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i]!;
    if (t.end > to) continue;
    if (t.end === to && t.type === "open" && t.start >= from) to = t.start;
    else if (t.end < to) break;
  }
  const body = text.slice(from, to);

  // 範囲の手前で開いたままの区間
  const stack: string[] = [];
  for (const t of tokens) if (t.end <= from) applyToken(stack, t);
  const reopened = [...stack];

  // 範囲の先頭が話し方タグか（先頭の空白と開きタグは飛ばす）
  let startsWithDelivery = false;
  for (const t of tokens) {
    if (t.end <= from || t.start >= to) continue;
    if (t.type === "text" && t.raw.trim() === "") continue;
    if (t.type === "open") continue;
    if (t.type === "free") {
      const kind = tagKind(t, rules, lookup);
      if (kind === "delivery") {
        startsWithDelivery = true;
        break;
      }
      continue; // 先頭の音・間のタグ（[long pause][serious tone]…）の後ろの話し方タグも見る
    }
    break;
  }
  let tag: string | null = null;
  if (!startsWithDelivery) {
    for (let i = tokens.length - 1; i >= 0; i--) {
      const t = tokens[i]!;
      if (t.end <= from && t.type === "free" && tagKind(t, rules, lookup) === "delivery") {
        tag = t.raw;
        break;
      }
    }
  }

  // 範囲の中を進めて、末尾で開いたままの区間を閉じる
  const inner = [...stack];
  for (const t of tokens) if (t.start >= from && t.end <= to) applyToken(inner, t);
  const closed = [...inner].reverse();

  const prefix = reopened.map((n) => `<${n}>`).join("") + (tag ?? "");
  const suffix = closed.map((n) => `</${n}>`).join("");
  return { text: prefix + body + suffix, carried: { tag, reopened, closed } };
}

/** 全文は引き継ぎなし。 */
export function wholeInput(text: string): GenerationInput {
  return { text, carried: { tag: null, reopened: [], closed: [] } };
}

/** 生成パネルに出す「何を足したか」の短い説明。足していなければ null。 */
export function describeCarried(c: Carried): string | null {
  const parts: string[] = [];
  if (c.tag) parts.push(`話し方 ${c.tag} を先頭に足した`);
  if (c.reopened.length) parts.push(`${c.reopened.map((n) => `<${n}>`).join("")} を開き直した`);
  if (c.closed.length) parts.push(`${c.closed.map((n) => `</${n}>`).join("")} を末尾で閉じた`);
  return parts.length ? parts.join("、") : null;
}
