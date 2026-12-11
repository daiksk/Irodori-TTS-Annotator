import { classifyDescription, asciiLower } from "./classify";
import type {
  Classification,
  Description,
  Scope,
  ScopeResult,
  SpecRules,
  TagKind,
  Token,
} from "./types";

const DEFAULT_TAG_PATTERN = "\\[[^\\[\\]]*\\]|<[^<>]*>";

interface Compiled {
  tagRe: RegExp;
  scoped: Set<string>;
}

const cache = new WeakMap<SpecRules, Compiled>();

function compile(rules: SpecRules): Compiled {
  let c = cache.get(rules);
  if (!c) {
    c = { tagRe: new RegExp(rules.tagPattern ?? DEFAULT_TAG_PATTERN, "g"), scoped: new Set(rules.scopedTags) };
    cache.set(rules, c);
  }
  return c;
}

/** 字句に分ける（markup.md §1）。全トークンの raw をつなぐと入力に戻る。 */
export function tokenize(text: string, rules: SpecRules): Token[] {
  const { tagRe, scoped } = compile(rules);
  const tokens: Token[] = [];
  let pos = 0;
  tagRe.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(text)) !== null) {
    const raw = m[0];
    if (raw.length === 0) {
      tagRe.lastIndex++; // 空に当たるパターンへの保険
      continue;
    }
    if (m.index > pos) tokens.push({ type: "text", raw: text.slice(pos, m.index), start: pos, end: m.index });
    const end = m.index + raw.length;
    if (raw.charCodeAt(0) === 0x5b /* [ */) {
      tokens.push({ type: "free", raw, start: m.index, end });
    } else if (raw.charCodeAt(1) === 0x2f /* / */) {
      const name = raw.slice(2, -1);
      tokens.push(
        scoped.has(name)
          ? { type: "close", raw, start: m.index, end, name }
          : { type: "bad_scoped", raw, start: m.index, end },
      );
    } else {
      const name = raw.slice(1, -1);
      tokens.push(
        scoped.has(name)
          ? { type: "open", raw, start: m.index, end, name }
          : { type: "bad_scoped", raw, start: m.index, end },
      );
    }
    pos = end;
  }
  if (pos < text.length) tokens.push({ type: "text", raw: text.slice(pos), start: pos, end: text.length });
  return tokens;
}

/** free トークンの中身をカンマで区切った記述。空の記述も残す。 */
export function parseDescriptions(token: Token): Description[] {
  const inner = token.raw.slice(1, -1);
  const base = token.start + 1;
  const out: Description[] = [];
  let from = 0;
  for (;;) {
    const comma = inner.indexOf(",", from);
    const to = comma < 0 ? inner.length : comma;
    const seg = inner.slice(from, to);
    const trimmed = seg.trim();
    let start: number;
    if (trimmed === "") {
      start = base + from;
    } else {
      start = base + from + (seg.length - seg.trimStart().length);
    }
    out.push({
      text: trimmed,
      start,
      end: start + trimmed.length,
      rawStart: base + from,
      rawEnd: base + to,
    });
    if (comma < 0) break;
    from = comma + 1;
  }
  return out;
}

export type DescriptionLookup = (description: string) => Classification | undefined;

/** 辞書にあればその値、なければ語彙規則で推定する。 */
export function describe(text: string, rules: SpecRules, lookup?: DescriptionLookup): Classification {
  if (lookup) {
    const hit = lookup(asciiLower(text.trim()));
    if (hit) return hit;
  }
  return classifyDescription(text, rules);
}

// eslint-disable-next-line no-control-regex
const NON_ASCII = /[^\x00-\x7f]/;

export function hasNonAscii(s: string): boolean {
  return NON_ASCII.test(s);
}

/** free トークン全体の種類。英語でないタグは unknown。空の記述は数えない。 */
export function tagKind(token: Token, rules: SpecRules, lookup?: DescriptionLookup): TagKind {
  if (hasNonAscii(token.raw)) return "unknown";
  let event = false;
  for (const d of parseDescriptions(token)) {
    if (d.text === "") continue;
    const { kind } = describe(d.text, rules, lookup);
    if (kind === "delivery") return "delivery";
    if (kind === "event") event = true;
  }
  return event ? "event" : "pause";
}

/** 区間の対応づけ（markup.md §2）。 */
export function buildScopes(tokens: Token[]): ScopeResult {
  const scopes: Scope[] = [];
  const unmatchedCloses: number[] = [];
  const crossingCloses: number[] = [];
  // 開いたままの区間：名前ごと、および全体（内側ほど後ろ）。閉じたものは全体側から遅れて取り除く。
  const byName = new Map<string, number[]>();
  const stack: number[] = [];
  const closed: boolean[] = [];
  let openCount = 0;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.type === "open") {
      const idx = scopes.length;
      scopes.push({ name: t.name!, open: i, close: null, depth: openCount });
      closed.push(false);
      stack.push(idx);
      let list = byName.get(t.name!);
      if (!list) byName.set(t.name!, (list = []));
      list.push(idx);
      openCount++;
    } else if (t.type === "close") {
      const list = byName.get(t.name!);
      if (!list || list.length === 0) {
        unmatchedCloses.push(i);
        continue;
      }
      const idx = list.pop()!;
      while (stack.length > 0 && closed[stack[stack.length - 1]!]) stack.pop();
      if (stack[stack.length - 1] !== idx) crossingCloses.push(i);
      closed[idx] = true;
      scopes[idx]!.close = i;
      openCount--;
    }
  }
  return { scopes, unmatchedCloses, crossingCloses };
}

/** タグをすべて除いた本文。 */
export function plainText(text: string, rules: SpecRules): string {
  let out = "";
  for (const t of tokenize(text, rules)) if (t.type === "text") out += t.raw;
  return out;
}

/** 本文から空白を除いた文字数（コードポイント数。Python の len と同じ）。 */
export function spokenLength(text: string, rules: SpecRules): number {
  let n = 0;
  for (const t of tokenize(text, rules)) {
    if (t.type !== "text") continue;
    for (const ch of t.raw) if (!/\s/.test(ch)) n++;
  }
  return n;
}
