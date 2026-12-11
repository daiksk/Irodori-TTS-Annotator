import { describe, expect, it } from "vitest";
import { applyFixes, lint } from "./lint";
import { spokenLength, tagKind, tokenize } from "./parse";
import { rulesFromSpec } from "./spec";
import { loadRules } from "./testSupport";

const rules = loadRules();

describe("rulesFromSpec", () => {
  it("spec.yaml の値を読む", () => {
    expect(rules.scopedTags).toEqual(["soft", "whisper", "slow", "fast", "forceful", "emphasis", "stress"]);
    expect(rules.limits.inputChars).toBe(4096);
    expect(rules.placement.afterChars).toContain("、");
    expect(rules.vocabulary.eventHeads.laugh).toContain("giggle");
  });
  it("足りないキーはエラー", () => {
    expect(() => rulesFromSpec({})).toThrow();
  });
});

describe("diagnostics の位置と重大度", () => {
  it("fix は UTF-16 の添字で、重大度は表のとおり", () => {
    const text = "😀<Soft>あ";
    const d = lint(text, rules);
    expect(d.map((x) => [x.code, x.severity])).toEqual([["bad_scoped", "error"]]);
    expect(d[0]!.from).toBe(2);
    expect(d[0]!.fix).toEqual([{ from: 2, to: 8, insert: "<soft>" }]);
  });

  it("tagKind は辞書の参照関数を優先する", () => {
    const [t] = tokenize("[shy]", rules);
    expect(tagKind(t!, rules)).toBe("delivery");
    expect(tagKind(t!, rules, () => ({ kind: "event", category: "laugh" }))).toBe("event");
  });

  it("spokenLength は空白を除いたコードポイント数", () => {
    expect(spokenLength("[pause] あ 😀\n い<soft>u</soft>", rules)).toBe(4);
  });
});

describe("applyFixes", () => {
  it("fix がなければそのまま返す", () => {
    expect(applyFixes("[calm]あ", lint("[calm]あ", rules))).toBe("[calm]あ");
  });
  it("重なる fix は前の指摘を採り、後のものを捨てる", () => {
    const text = "[Calm,,]あ";
    const d = lint(text, rules);
    expect(applyFixes(text, d)).toBe("[Calm]あ");
  });
  it("修正を繰り返し当てると、直せる指摘は消える（修正が新しい指摘を生むことがある）", () => {
    let text = "[Calm,]あ<Soft>い</soft>う</slow><fast>え";
    for (let i = 0; i < 4; i++) text = applyFixes(text, lint(text, rules));
    expect(lint(text, rules).filter((x) => x.fix)).toEqual([]);
  });
});

describe("速度", () => {
  it("4,096 文字の文書で tokenize + lint は緩い上限（20 ms）以内", () => {
    const unit = "[calm, soft]こんにちは、<emphasis>今日</emphasis>は[soft inhalation]いい天気ですね。\n<soft>ゆっくり</soft>[pause]";
    const text = unit.repeat(Math.ceil(4096 / unit.length)).slice(0, 4096);
    // ウォームアップ
    for (let i = 0; i < 20; i++) lint(text, rules);
    const runs = 50;
    const t0 = performance.now();
    for (let i = 0; i < runs; i++) {
      tokenize(text, rules);
      lint(text, rules);
    }
    const mean = (performance.now() - t0) / runs;
    console.log(`tokenize + lint (4096 文字): 平均 ${mean.toFixed(3)} ms`);
    expect(mean).toBeLessThan(20);
  });
});
