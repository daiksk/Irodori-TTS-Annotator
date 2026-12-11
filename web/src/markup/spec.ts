import type { SpecRules } from "./types";

// spec.yaml を読み込んだオブジェクト（snake_case）から SpecRules を作る。
// バックエンドも同じ構造を JSON で返す。

type Obj = Record<string, unknown>;

function obj(v: unknown, path: string): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new Error(`spec: ${path} がオブジェクトではありません`);
  }
  return v as Obj;
}

function strList(v: unknown, path: string): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    throw new Error(`spec: ${path} が文字列の配列ではありません`);
  }
  return v as string[];
}

export function rulesFromSpec(spec: unknown): SpecRules {
  const root = obj(spec, "spec");
  const scoped = root.scoped_tags;
  if (!Array.isArray(scoped)) throw new Error("spec: scoped_tags がありません");
  const scopedTags = scoped.map((t, i) => {
    const name = obj(t, `scoped_tags[${i}]`).name;
    if (typeof name !== "string") throw new Error(`spec: scoped_tags[${i}].name がありません`);
    return name;
  });

  const vocab = obj(root.vocabulary, "vocabulary");
  const heads = obj(vocab.event_heads, "vocabulary.event_heads");
  const eventHeads: Record<string, string[]> = {};
  for (const [category, words] of Object.entries(heads)) {
    eventHeads[category] = strList(words, `vocabulary.event_heads.${category}`);
  }

  const placement = obj(root.placement, "placement");
  if (typeof placement.after_chars !== "string") throw new Error("spec: placement.after_chars がありません");
  const limits = obj(root.limits, "limits");
  if (typeof limits.input_chars !== "number") throw new Error("spec: limits.input_chars がありません");

  return {
    scopedTags,
    vocabulary: {
      eventHeads,
      voiceHeads: strList(vocab.voice_heads, "vocabulary.voice_heads"),
      narrationWords: strList(vocab.narration_words, "vocabulary.narration_words"),
    },
    placement: { afterChars: placement.after_chars },
    limits: { inputChars: limits.input_chars },
    tagPattern: typeof root.tag_pattern === "string" ? root.tag_pattern : undefined,
  };
}
