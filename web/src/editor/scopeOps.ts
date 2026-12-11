import { buildScopes, tokenize, type Scope, type SpecRules, type Token } from "../markup";
import { snapToTokens } from "../generation/context";

// 区間タグの操作（囲む・外す・種類を変える）。CodeMirror に依存しない純粋な関数で、
// 戻り値の changes は元の文書の座標（CodeMirror の ChangeSpec としてそのまま 1 トランザクションに渡せる）。

export interface Change {
  from: number;
  to?: number;
  insert: string;
}

export interface EditPlan {
  changes: Change[];
  /** 変更後の座標での選択。なければ CodeMirror の自動の写像に任せる。 */
  selection?: { anchor: number; head: number };
}

/** 選択範囲を `<name>…</name>` で囲む。空の選択なら空の対を入れて中にカーソルを置く。 */
export function wrapRange(text: string, from: number, to: number, name: string, rules: SpecRules): EditPlan {
  if (from > to) [from, to] = [to, from];
  const tokens = tokenize(text, rules);
  [from, to] = snapToTokens(tokens, from, to);
  while (from < to && /\s/.test(text[from]!)) from++;
  while (to > from && /\s/.test(text[to - 1]!)) to--;
  const open = `<${name}>`;
  const close = `</${name}>`;
  if (from === to) {
    return {
      changes: [{ from, insert: open + close }],
      selection: { anchor: from + open.length, head: from + open.length },
    };
  }
  return {
    changes: [
      { from, insert: open },
      { from: to, insert: close },
    ],
    selection: { anchor: from + open.length, head: to + open.length },
  };
}

interface Located {
  scope: Scope;
  open: Token;
  close: Token | null;
}

function locate(tokens: Token[], scope: Scope): Located {
  return { scope, open: tokens[scope.open]!, close: scope.close === null ? null : tokens[scope.close]! };
}

/** 範囲 [from, to] を含む区間のうち最も内側のもの。 */
export function innermostScope(text: string, tokens: Token[], from: number, to: number): Located | null {
  const { scopes } = buildScopes(tokens);
  let best: Located | null = null;
  for (const s of scopes) {
    const l = locate(tokens, s);
    const end = l.close ? l.close.end : text.length;
    // カーソルだけのときは、開きタグの直後から閉じタグの直前までを「中」とする。
    const inside =
      from === to ? l.open.end <= from && from <= (l.close ? l.close.start : text.length) : l.open.start <= from && to <= end;
    if (inside) {
      if (!best || s.open > best.scope.open) best = l;
    }
  }
  return best;
}

/**
 * 選択が区間の開き・閉じタグそのもの（または、カーソルがタグの中）のとき、そのタグの区間を返す。
 * それ以外は null。
 */
export function scopeOfTagSelection(text: string, tokens: Token[], from: number, to: number): Located | null {
  if (from > to) [from, to] = [to, from];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.type !== "open" && t.type !== "close") continue;
    const hit = from === to ? t.start < from && from < t.end : t.start <= from && to <= t.end;
    if (!hit) continue;
    const { scopes } = buildScopes(tokens);
    const s = scopes.find((sc) => sc.open === i || sc.close === i);
    return s ? locate(tokens, s) : null;
  }
  return null;
}

/** カーソル（選択）を含む最も内側の区間の開き・閉じを消す。区間がなければ null。 */
export function unwrapInnermost(text: string, from: number, to: number, rules: SpecRules): EditPlan | null {
  if (from > to) [from, to] = [to, from];
  const tokens = tokenize(text, rules);
  const l = scopeOfTagSelection(text, tokens, from, to) ?? innermostScope(text, tokens, from, to);
  if (!l) return null;
  const changes: Change[] = [{ from: l.open.start, to: l.open.end, insert: "" }];
  if (l.close) changes.push({ from: l.close.start, to: l.close.end, insert: "" });
  return { changes };
}

/** タグの上（またはそのタグの区間）の種類を変える。 */
export function retagScope(text: string, from: number, to: number, name: string, rules: SpecRules): EditPlan | null {
  if (from > to) [from, to] = [to, from];
  const tokens = tokenize(text, rules);
  const l = scopeOfTagSelection(text, tokens, from, to) ?? innermostScope(text, tokens, from, to);
  if (!l) return null;
  const changes: Change[] = [{ from: l.open.start, to: l.open.end, insert: `<${name}>` }];
  if (l.close) changes.push({ from: l.close.start, to: l.close.end, insert: `</${name}>` });
  return { changes };
}

export type ToolbarMode = { mode: "wrap" } | { mode: "retag"; name: string } | null;

/** 浮動ツールバーの状態：選択があれば囲む、区間タグを選んでいれば種類の変更、なければ出さない。 */
export function toolbarMode(text: string, from: number, to: number, rules: SpecRules): ToolbarMode {
  if (from > to) [from, to] = [to, from];
  const tokens = tokenize(text, rules);
  const l = scopeOfTagSelection(text, tokens, from, to);
  if (l) return { mode: "retag", name: l.scope.name };
  return from < to ? { mode: "wrap" } : null;
}
