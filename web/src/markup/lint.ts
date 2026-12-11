import { asciiLower } from "./classify";
import { buildScopes, hasNonAscii, parseDescriptions, tokenize } from "./parse";
import type {
  Diagnostic,
  DiagnosticCode,
  Fix,
  LintOptions,
  Severity,
  SpecRules,
  Token,
} from "./types";

// 検査（markup.md §3）。入力ごとに走るので、正規表現は使い回し、文書に対して O(n) で動かす。

const afterCache = new WeakMap<SpecRules, Set<string>>();

function afterChars(rules: SpecRules): Set<string> {
  let s = afterCache.get(rules);
  if (!s) {
    s = new Set(Array.from(rules.placement.afterChars));
    afterCache.set(rules, s);
  }
  return s;
}

const UPPER = /[A-Z]/;
const STRAY = /[[\]]/g;
const NON_SPACE = /\S/;

/** コードポイント数（Python の len と同じ）。 */
function codePointLength(s: string): number {
  let n = s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n--;
        i++;
      }
    }
  }
  return n;
}

function firstChar(s: string): string {
  const cp = s.codePointAt(0);
  return cp === undefined ? "" : String.fromCodePoint(cp);
}

function lastChar(s: string): string {
  const n = s.length;
  if (n >= 2) {
    const lo = s.charCodeAt(n - 1);
    const hi = s.charCodeAt(n - 2);
    if (lo >= 0xdc00 && lo <= 0xdfff && hi >= 0xd800 && hi <= 0xdbff) return s.slice(n - 2);
  }
  return s.slice(n - 1);
}

const SEVERITY: Record<DiagnosticCode, Severity> = {
  unclosed_scope: "warning",
  unmatched_close: "error",
  crossing_scope: "warning",
  empty_scope: "warning",
  bad_scoped: "error",
  non_english: "error",
  uppercase: "info",
  empty_description: "warning",
  stray_bracket: "warning",
  mid_word: "info",
  unknown_description: "info",
  too_long: "error",
};

/** bad_scoped を 7 種のどれかに直せるなら直した文字列を返す（大文字・空白の違いだけを直す）。 */
function repairScoped(raw: string, rules: SpecRules): string | null {
  let inner = asciiLower(raw.slice(1, -1).trim());
  let slash = false;
  if (inner.startsWith("/")) {
    slash = true;
    inner = inner.slice(1).trim();
  }
  if (!rules.scopedTags.includes(inner)) return null;
  return slash ? `</${inner}>` : `<${inner}>`;
}

export function lint(text: string, rules: SpecRules, opts: LintOptions = {}): Diagnostic[] {
  const tokens = tokenize(text, rules);
  const { scopes, unmatchedCloses, crossingCloses } = buildScopes(tokens);
  const out: Diagnostic[] = [];
  const after = afterChars(rules);

  const push = (
    code: DiagnosticCode,
    tokenIndex: number,
    message: string,
    from: number,
    to: number,
    fix?: Fix[],
  ) => {
    const d: Diagnostic = { code, severity: SEVERITY[code], tokenIndex, message, from, to };
    if (fix) d.fix = fix;
    out.push(d);
  };

  // 本文の文字（空白以外）を持つ text トークンの累計。empty_scope の判定に使う。
  const solid = new Array<number>(tokens.length + 1);
  solid[0] = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    solid[i + 1] = solid[i]! + (t.type === "text" && NON_SPACE.test(t.raw) ? 1 : 0);
  }

  // 字句ごとの検査
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.type === "text") {
      STRAY.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = STRAY.exec(t.raw)) !== null) {
        const at = t.start + m.index;
        push("stray_bracket", i, `対応しない「${m[0]}」があります`, at, at + 1);
      }
    } else if (t.type === "bad_scoped") {
      const fixed = repairScoped(t.raw, rules);
      push(
        "bad_scoped",
        i,
        "区間タグとして読めないタグです",
        t.start,
        t.end,
        [{ from: t.start, to: t.end, insert: fixed ?? "" }],
      );
    } else if (t.type === "free") {
      lintFree(tokens, i, rules, after, opts, push);
    }
  }

  // 区間の検査
  for (const i of unmatchedCloses) {
    const t = tokens[i]!;
    push("unmatched_close", i, `対応する開きタグがない閉じタグです（${t.raw}）`, t.start, t.end, [
      { from: t.start, to: t.end, insert: "" },
    ]);
  }
  for (const i of crossingCloses) {
    const t = tokens[i]!;
    push("crossing_scope", i, `区間が交差しています（${t.raw}）`, t.start, t.end);
  }
  const unclosed: { index: number; name: string }[] = [];
  for (const s of scopes) {
    const open = tokens[s.open]!;
    const stop = s.close ?? tokens.length;
    const empty = solid[stop]! - solid[s.open + 1]! === 0;
    if (s.close === null) unclosed.push({ index: s.open, name: s.name });
    if (empty) {
      const fix: Fix[] = [{ from: open.start, to: open.end, insert: "" }];
      if (s.close !== null) {
        const c = tokens[s.close]!;
        fix.push({ from: c.start, to: c.end, insert: "" });
      }
      push(
        "empty_scope",
        s.open,
        `<${s.name}> の中に本文がありません`,
        open.start,
        s.close === null ? open.end : tokens[s.close]!.end,
        fix,
      );
    }
    if (s.close === null) {
      // 空の区間は empty_scope の fix が開きタグを消すので、閉じタグの追加は付けない。
      push(
        "unclosed_scope",
        s.open,
        `<${s.name}> が閉じていません`,
        open.start,
        open.end,
        empty ? undefined : [{ from: text.length, to: text.length, insert: `</${s.name}>` }],
      );
    }
  }

  if (codePointLength(text) > rules.limits.inputChars) {
    push(
      "too_long",
      0,
      `入力が ${rules.limits.inputChars} 文字を超えています`,
      0,
      text.length,
    );
  }

  // token_index 順、同じなら code 順（安定ソート）。
  out.sort((a, b) =>
    a.tokenIndex !== b.tokenIndex ? a.tokenIndex - b.tokenIndex : a.code < b.code ? -1 : a.code > b.code ? 1 : 0,
  );
  return out;
}

type Push = (
  code: DiagnosticCode,
  tokenIndex: number,
  message: string,
  from: number,
  to: number,
  fix?: Fix[],
) => void;

function lintFree(
  tokens: Token[],
  i: number,
  rules: SpecRules,
  after: Set<string>,
  opts: LintOptions,
  push: Push,
): void {
  const t = tokens[i]!;
  const inner = t.raw.slice(1, -1);

  if (hasNonAscii(inner)) {
    push("non_english", i, "タグは英語で書いてください", t.start, t.end);
  }
  if (UPPER.test(inner)) {
    let lowered = "";
    lowered = t.raw.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
    push("uppercase", i, "タグは小文字で書くのが推奨です", t.start, t.end, [
      { from: t.start, to: t.end, insert: lowered },
    ]);
  }

  const descs = parseDescriptions(t);
  if (descs.some((d) => d.text === "")) {
    // 空の記述を除いた形（元の空白は残してカンマでつなぐ）。全部空ならタグごと削除。
    const keep = descs.filter((d) => d.text !== "");
    const insert = keep.length === 0 ? "" : `[${keep.map((d) => t.raw.slice(d.rawStart - t.start, d.rawEnd - t.start)).join(",")}]`;
    push("empty_description", i, "空の記述があります", t.start, t.end, [{ from: t.start, to: t.end, insert }]);
  }

  // 置き場所：直前が本文の文字で、直後も本文の文字なら語中。
  const prev = i > 0 ? tokens[i - 1]! : undefined;
  const next = i + 1 < tokens.length ? tokens[i + 1] : undefined;
  if (prev && prev.type === "text" && next && next.type === "text") {
    if (!after.has(lastChar(prev.raw)) && !after.has(firstChar(next.raw))) {
      push("mid_word", i, "語の途中にタグがあります", t.start, t.end);
    }
  }

  if (opts.isKnownDescription) {
    for (const d of descs) {
      if (d.text === "") continue;
      if (!opts.isKnownDescription(asciiLower(d.text))) {
        push("unknown_description", i, `辞書にない記述です（${d.text}）`, d.start, d.end);
      }
    }
  }
}

function overlaps(a: Fix, b: Fix): boolean {
  return a.from < b.to && b.from < a.to;
}

/**
 * 修正を当てる。指摘は与えられた順に採否を決め、すでに採った修正と範囲が重なるものは
 * （その指摘の修正ごと）捨てる。位置が同じ挿入は、後の指摘のものが前に入る
 * （unclosed_scope の閉じタグが内側から並ぶ）。
 */
export function applyFixes(text: string, diagnostics: Diagnostic[]): string {
  const accepted: { fix: Fix; order: number }[] = [];
  let order = 0;
  for (const d of diagnostics) {
    if (!d.fix || d.fix.length === 0) continue;
    const ok = d.fix.every((f) => accepted.every((a) => !overlaps(f, a.fix)) && d.fix!.every((g) => g === f || !overlaps(f, g)));
    if (!ok) continue;
    for (const f of d.fix) accepted.push({ fix: f, order: order++ });
  }
  accepted.sort((a, b) =>
    a.fix.from !== b.fix.from
      ? a.fix.from - b.fix.from
      : a.fix.to !== b.fix.to
        ? a.fix.to - b.fix.to
        : b.order - a.order,
  );
  let out = "";
  let cursor = 0;
  for (const { fix } of accepted) {
    out += text.slice(cursor, fix.from) + fix.insert;
    cursor = fix.to;
  }
  return out + text.slice(cursor);
}
