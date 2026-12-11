import type { Dictionary, DictEntry } from "../dictionary";

// 辞書にない記述に近い記述（語の重なりと編集距離）。クライアント側の簡易版（F1-6）。

export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

const words = (s: string) => s.split(/[\s-]+/).filter(Boolean);

export function nearScore(query: string, tag: string): number {
  const qw = new Set(words(query));
  const tw = new Set(words(tag));
  let common = 0;
  for (const w of qw) if (tw.has(w)) common++;
  const overlap = common / (qw.size + tw.size - common || 1);
  const dist = editDistance(query, tag);
  const sim = 1 - dist / Math.max(query.length, tag.length);
  return 0.6 * overlap + 0.4 * Math.max(0, sim);
}

/** 上位 n 件（スコアが min 未満は出さない）。同点は tier の小さい方。 */
export function nearTags(query: string, dict: Dictionary, n = 3, min = 0.3): DictEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const scored: { e: DictEntry; s: number }[] = [];
  for (const e of dict.sorted) {
    // 長さが大きく違うものは編集距離を測るまでもない
    if (Math.abs(e.tag.length - q.length) > Math.max(8, q.length)) continue;
    const s = nearScore(q, e.tag);
    if (s >= min) scored.push({ e, s });
  }
  scored.sort((a, b) => b.s - a.s || a.e.tier - b.e.tier);
  return scored.slice(0, n).map((x) => x.e);
}
