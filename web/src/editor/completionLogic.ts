import type { Dictionary, DictEntry } from "../dictionary";

// 補完の候補の選び方（純粋な部分）。

export interface DescriptionContext {
  /** 置き換える範囲：カーソルのある記述の先頭（前の空白は含まない）からカーソルまで */
  from: number;
  to: number;
  /** 入力済みの文字（小文字） */
  query: string;
}

/**
 * カーソルが `[...]` の中（まだ `]` で閉じていない位置まで）にあるとき、
 * 直前のカンマ（なければ `[`）からカーソルまでを返す。
 */
export function descriptionContext(text: string, pos: number): DescriptionContext | null {
  const open = text.lastIndexOf("[", pos - 1);
  if (open < 0) return null;
  const between = text.slice(open + 1, pos);
  if (between.includes("]") || between.includes("[")) return null;
  const comma = between.lastIndexOf(",");
  let start = open + 1 + (comma < 0 ? 0 : comma + 1);
  while (start < pos && /\s/.test(text[start]!)) start++;
  return { from: start, to: pos, query: text.slice(start, pos).toLowerCase() };
}

// eslint-disable-next-line no-control-regex
export const NON_ASCII = /[^\x00-\x7f]/;

export type DescriptionCandidates =
  | { kind: "entries"; from: number; to: number; entries: DictEntry[] }
  /** 日本語を打っている。M2 で意味検索（/api/v1/suggest など）をつなぐ。今は候補を出さない。 */
  | { kind: "semantic"; from: number; to: number; query: string };

export function descriptionCandidates(
  text: string,
  pos: number,
  dict: Dictionary,
  limit = 60,
): DescriptionCandidates | null {
  const ctx = descriptionContext(text, pos);
  if (!ctx) return null;
  if (NON_ASCII.test(ctx.query)) return { kind: "semantic", from: ctx.from, to: ctx.to, query: ctx.query };
  return { kind: "entries", from: ctx.from, to: ctx.to, entries: dict.complete(ctx.query, limit) };
}

export interface ScopedContext {
  /** `<` の位置からカーソルまで */
  from: number;
  to: number;
  /** `<` と `/` を除いた入力済みの名前 */
  query: string;
}

/** カーソルの直前が `<` か `<so` のような入力途中の区間タグなら、その範囲。 */
export function scopedTagContext(text: string, pos: number): ScopedContext | null {
  const m = /<\/?([a-z]*)$/.exec(text.slice(Math.max(0, pos - 16), pos));
  if (!m) return null;
  return { from: pos - m[0].length, to: pos, query: m[1]! };
}

export function matchScopedTags<T extends { name: string }>(scoped: T[], query: string): T[] {
  return scoped.filter((s) => s.name.startsWith(query));
}
