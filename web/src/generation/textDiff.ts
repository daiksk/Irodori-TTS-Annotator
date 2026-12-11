// テイクに送った本文と、エディターの今の本文を比べる簡単な差分。
// タグ（[...] と <...>）は 1 つのまとまり、それ以外は 1 文字ずつ。共通の前後を除いてから最長共通部分列で求める。

export type DiffOp = { kind: "same" | "del" | "add"; text: string };

const TOKEN_RE = /\[[^\]\n]*\]|<\/?[^<>\n]*>|[\s\S]/gu;
const MAX_CELLS = 4_000_000;

export function diffTokens(a: string, b: string): DiffOp[] {
  const A = a.match(TOKEN_RE) ?? [];
  const B = b.match(TOKEN_RE) ?? [];
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0;
  while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
  const am = A.slice(pre, A.length - suf);
  const bm = B.slice(pre, B.length - suf);
  const ops: DiffOp[] = [];
  const push = (kind: DiffOp["kind"], text: string) => {
    if (!text) return;
    const last = ops[ops.length - 1];
    if (last && last.kind === kind) last.text += text;
    else ops.push({ kind, text });
  };
  push("same", A.slice(0, pre).join(""));
  if (am.length * bm.length > MAX_CELLS) {
    push("del", am.join(""));
    push("add", bm.join(""));
  } else if (am.length === 0 || bm.length === 0) {
    push("del", am.join(""));
    push("add", bm.join(""));
  } else {
    const n = am.length;
    const m = bm.length;
    const w = m + 1;
    const dp = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * w + j] = am[i] === bm[j] ? dp[(i + 1) * w + j + 1]! + 1 : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (am[i] === bm[j]) {
        push("same", am[i]!);
        i++;
        j++;
      } else if (dp[(i + 1) * w + j]! >= dp[i * w + j + 1]!) {
        push("del", am[i++]!);
      } else {
        push("add", bm[j++]!);
      }
    }
    push("del", am.slice(i).join(""));
    push("add", bm.slice(j).join(""));
  }
  push("same", A.slice(A.length - suf).join(""));
  return ops;
}
