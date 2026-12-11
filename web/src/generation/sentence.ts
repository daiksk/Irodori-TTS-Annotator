import { tokenize, type SpecRules } from "../markup";

// 文の切り出し。境界は「。！？!?」（と直後の閉じ括弧）と改行。タグの中の文字は境界にしない。
// 文の直後のタグ（`。[soft inhalation]ゆっくり…`）は次の文の先頭に付く。

const TERMINATORS = new Set(Array.from("。！？!?"));
const CLOSERS = new Set(Array.from("」』）)】〕”\""));

export interface Range {
  start: number;
  end: number;
}

export function splitSentences(text: string, rules: SpecRules): Range[] {
  const segs: Range[] = [];
  let start = 0;
  const push = (s: number, e: number) => {
    while (s < e && /\s/.test(text[s]!)) s++;
    while (e > s && /\s/.test(text[e - 1]!)) e--;
    if (e > s) segs.push({ start: s, end: e });
  };
  for (const t of tokenize(text, rules)) {
    if (t.type !== "text") continue;
    let i = t.start;
    while (i < t.end) {
      const ch = text[i]!;
      if (ch === "\n") {
        push(start, i);
        start = i + 1;
        i++;
      } else if (TERMINATORS.has(ch)) {
        let j = i + 1;
        while (j < t.end && (TERMINATORS.has(text[j]!) || CLOSERS.has(text[j]!))) j++;
        push(start, j);
        start = j;
        i = j;
      } else {
        i++;
      }
    }
  }
  push(start, text.length);
  return segs;
}

/** カーソルのある文。カーソルが文の直後にあるときはその文、空白行にあるときは直前の文。 */
export function sentenceAt(text: string, pos: number, rules: SpecRules): Range | null {
  const segs = splitSentences(text, rules);
  if (segs.length === 0) return null;
  for (const s of segs) if (s.start <= pos && pos <= s.end) return s;
  let prev: Range | null = null;
  for (const s of segs) {
    if (s.end < pos) prev = s;
    else return prev ?? s;
  }
  return prev;
}
