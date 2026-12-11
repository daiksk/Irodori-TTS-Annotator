import type { Classification, SpecRules } from "./types";

// spec.yaml の語彙規則 1〜3 だけを実装する。辞書の参照は呼び出し側（parse.tagKind など）の仕事。

interface Compiled {
  eventHeads: Map<string, string>;
  voiceHeads: Set<string>;
  narrationWords: Set<string>;
}

const cache = new WeakMap<SpecRules, Compiled>();

function compile(rules: SpecRules): Compiled {
  let c = cache.get(rules);
  if (c) return c;
  const eventHeads = new Map<string, string>();
  for (const [category, words] of Object.entries(rules.vocabulary.eventHeads)) {
    // 同じ語が複数の分類にあれば、先に書かれた分類を採る。
    for (const w of words) if (!eventHeads.has(w)) eventHeads.set(w, category);
  }
  c = {
    eventHeads,
    voiceHeads: new Set(rules.vocabulary.voiceHeads),
    narrationWords: new Set(rules.vocabulary.narrationWords),
  };
  cache.set(rules, c);
  return c;
}

/** ASCII の大文字だけを小文字にする（Python 側と挙動を揃えるため、Unicode の大文字小文字変換は使わない）。 */
export function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

const NON_WORD = /[^A-Za-z0-9-]/g;

export function classifyDescription(desc: string, rules: SpecRules): Classification {
  const { eventHeads, voiceHeads, narrationWords } = compile(rules);
  // 規則 1：小文字にし、" of " があればその前だけを見る。
  let s = asciiLower(desc.trim());
  const of = s.indexOf(" of ");
  if (of >= 0) s = s.slice(0, of);
  // 語の区切りは空白。各語から英字・数字・ハイフン以外を除く。
  const words: string[] = [];
  for (const w of s.split(/\s+/)) {
    const cleaned = w.replace(NON_WORD, "");
    if (cleaned !== "") words.push(cleaned);
  }
  const head = words.length > 0 ? words[words.length - 1]! : "";
  // 規則 2：見出し語が event_heads にあれば event か pause。
  const category = eventHeads.get(head);
  if (category !== undefined) {
    return { kind: category === "pause" ? "pause" : "event", category };
  }
  // 規則 3：それ以外は delivery。
  if (words.some((w) => narrationWords.has(w))) return { kind: "delivery", category: "narration" };
  if (voiceHeads.has(head)) return { kind: "delivery", category: "voice" };
  return { kind: "delivery", category: "emotion" };
}
