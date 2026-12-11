import { buildScopes, plainText, tokenize, type SpecRules, type Token } from "../markup";

// 自動タグ付けの差分。チャンクの source（元の本文、タグ込み）と tagged（タグを付けた本文）から、
// source の位置に対する編集の提案を作る。DOM にも CodeMirror にも依存しない。

/** source の [from, to) を insert で置き換える（座標は編集前の文字列のもの）。 */
export interface Edit {
  from: number;
  to: number;
  insert: string;
  /** 消える元のタグ（from === to なら空） */
  old: string;
}

/**
 * 1 回の採否の単位。
 * insert：タグの挿入、remove：既存タグの削除、replace：既存タグの削除と新しいタグの挿入。
 * 区間タグの開き・閉じは組にして 1 つの提案に入れる（片方だけ採用できない）。edits は from の昇順。
 */
export interface Proposal {
  kind: "insert" | "remove" | "replace";
  edits: Edit[];
}

interface Tag {
  tok: Token;
  /** このタグより前にある本文の長さ（UTF-16） */
  plain: number;
  /** タグ列の中での番号ではなく、トークン列の中での番号 */
  index: number;
}

function tagsOf(tokens: Token[]): Tag[] {
  const out: Tag[] = [];
  let plain = 0;
  tokens.forEach((tok, index) => {
    if (tok.type === "text") plain += tok.raw.length;
    else out.push({ tok, plain, index });
  });
  return out;
}

/** 本文の長さ plain の位置に対応する source の添字（その位置にタグがないときだけ使う）。 */
function sourcePos(tokens: Token[], plain: number): number {
  let cum = 0;
  for (const t of tokens) {
    if (t.type !== "text") continue;
    if (plain <= cum + t.raw.length) return t.start + (plain - cum);
    cum += t.raw.length;
  }
  return tokens.length > 0 ? tokens[tokens.length - 1]!.end : 0;
}

/** 同じ並びを保つ最長の対応（raw が等しいもの）。 */
function lcs(s: Tag[], t: Tag[]): [number, number][] {
  const n = s.length;
  const m = t.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = s[i]!.tok.raw === t[j]!.tok.raw ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const out: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (s[i]!.tok.raw === t[j]!.tok.raw) {
      out.push([i++, j++]);
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++;
    else j++;
  }
  return out;
}

interface Pending {
  edit: Edit;
  sTag?: Tag;
  tTag?: Tag;
  order: number;
}

/**
 * チャンクの差分を提案の列にする。タグを除いた本文が一致しなければ null。
 * 位置は source のもの。呼び出し側がチャンクの開始位置を足す（offsetProposals）。
 */
export function diffChunk(source: string, tagged: string, rules: SpecRules): Proposal[] | null {
  if (plainText(source, rules) !== plainText(tagged, rules)) return null;
  const sTokens = tokenize(source, rules);
  const tTokens = tokenize(tagged, rules);
  const sTags = tagsOf(sTokens);
  const tTags = tagsOf(tTokens);

  // 本文の同じ位置に並ぶタグの組（plain 順）
  const groups = new Map<number, { s: Tag[]; t: Tag[] }>();
  const group = (p: number) => {
    let g = groups.get(p);
    if (!g) groups.set(p, (g = { s: [], t: [] }));
    return g;
  };
  for (const tag of sTags) group(tag.plain).s.push(tag);
  for (const tag of tTags) group(tag.plain).t.push(tag);

  const pending: Pending[] = [];
  let order = 0;
  for (const p of [...groups.keys()].sort((a, b) => a - b)) {
    const { s, t } = groups.get(p)!;
    const anchors = lcs(s, t);
    anchors.push([s.length, t.length]);
    let sPrev = -1;
    let tPrev = -1;
    for (const [i, j] of anchors) {
      const gs = s.slice(sPrev + 1, i);
      const gt = t.slice(tPrev + 1, j);
      const gapEnd = i < s.length ? s[i]!.tok.start : s.length > 0 ? s[s.length - 1]!.tok.end : sourcePos(sTokens, p);
      const both = Math.min(gs.length, gt.length);
      for (let q = 0; q < both; q++) {
        const a = gs[q]!;
        const b = gt[q]!;
        pending.push({ edit: { from: a.tok.start, to: a.tok.end, insert: b.tok.raw, old: a.tok.raw }, sTag: a, tTag: b, order: order++ });
      }
      for (let q = both; q < gs.length; q++) {
        const a = gs[q]!;
        pending.push({ edit: { from: a.tok.start, to: a.tok.end, insert: "", old: a.tok.raw }, sTag: a, order: order++ });
      }
      for (let q = both; q < gt.length; q++) {
        const b = gt[q]!;
        pending.push({ edit: { from: gapEnd, to: gapEnd, insert: b.tok.raw, old: "" }, tTag: b, order: order++ });
      }
      sPrev = i;
      tPrev = j;
    }
  }

  // 区間タグの開き・閉じを組にする（同じ区間に属する編集を 1 つの提案にまとめる）
  const parent = pending.map((_, i) => i);
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x]!)));
  const sScope = scopeOf(sTokens);
  const tScope = scopeOf(tTokens);
  const seen = new Map<string, number>();
  pending.forEach((pd, i) => {
    const keys: string[] = [];
    if (pd.sTag && sScope.has(pd.sTag.index)) keys.push(`s${sScope.get(pd.sTag.index)}`);
    if (pd.tTag && tScope.has(pd.tTag.index)) keys.push(`t${tScope.get(pd.tTag.index)}`);
    for (const k of keys) {
      const prev = seen.get(k);
      if (prev === undefined) seen.set(k, i);
      else parent[find(i)] = find(prev);
    }
  });
  const byRoot = new Map<number, Pending[]>();
  pending.forEach((pd, i) => {
    const r = find(i);
    let list = byRoot.get(r);
    if (!list) byRoot.set(r, (list = []));
    list.push(pd);
  });

  const proposals = [...byRoot.values()].map((list) => {
    const edits = list.map((l) => l.edit).sort((a, b) => a.from - b.from || a.to - b.to);
    const kind: Proposal["kind"] = edits.every((e) => e.old === "")
      ? "insert"
      : edits.every((e) => e.insert === "")
        ? "remove"
        : "replace";
    return { proposal: { kind, edits }, order: Math.min(...list.map((l) => l.order)) };
  });
  proposals.sort((a, b) => a.proposal.edits[0]!.from - b.proposal.edits[0]!.from || a.order - b.order);
  return proposals.map((p) => p.proposal);
}

/** トークン番号 → 区間の番号（開き・閉じの両方）。 */
function scopeOf(tokens: Token[]): Map<number, number> {
  const out = new Map<number, number>();
  buildScopes(tokens).scopes.forEach((sc, i) => {
    out.set(sc.open, i);
    if (sc.close !== null) out.set(sc.close, i);
  });
  return out;
}

/** 提案の位置に base を足す（チャンクの開始位置 → 文書上の位置）。 */
export function offsetProposals(ps: Proposal[], base: number): Proposal[] {
  return ps.map((p) => ({ kind: p.kind, edits: p.edits.map((e) => ({ ...e, from: e.from + base, to: e.to + base })) }));
}

/** plan の各チャンクの source の開始位置（つないだ長さ）。つないだものが text と違えば null。 */
export function chunkOffsets(sources: string[], text: string): number[] | null {
  const out: number[] = [];
  let pos = 0;
  for (const s of sources) {
    out.push(pos);
    pos += s.length;
  }
  return sources.join("") === text ? out : null;
}

/** 提案を採用した結果の文字列（テストと確認用）。edits は元の座標。 */
export function applyEdits(text: string, edits: Edit[]): string {
  let out = "";
  let pos = 0;
  for (const e of [...edits].sort((a, b) => a.from - b.from)) {
    out += text.slice(pos, e.from) + e.insert;
    pos = e.to;
  }
  return out + text.slice(pos);
}
