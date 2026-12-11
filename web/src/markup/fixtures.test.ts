import { describe, expect, it } from "vitest";
import { lint, applyFixes } from "./lint";
import { buildScopes, parseDescriptions, plainText, tagKind, tokenize } from "./parse";
import { loadFixture, loadRules } from "./testSupport";

// tests/fixtures/markup/*.json は Python 版と共有する。位置は持たず、raw の並びで比べる。
const rules = loadRules();
const files = ["tokens", "scopes", "lint", "examples"];

for (const file of files) {
  const cases = loadFixture(file);
  describe(`共通テストケース ${file}.json`, () => {
    it("ケースが入っている", () => {
      expect(cases.length).toBeGreaterThan(0);
    });

    for (const c of cases) {
      it(c.name, () => {
        const tokens = tokenize(c.input, rules);
        // 全トークンの raw をつなぐと入力に戻る
        expect(tokens.map((t) => t.raw).join("")).toBe(c.input);

        if (c.tokens) expect(tokens.map((t) => [t.type, t.raw])).toEqual(c.tokens);
        const frees = tokens.filter((t) => t.type === "free");
        if (c.descriptions) {
          expect(frees.map((t) => parseDescriptions(t).map((d) => d.text))).toEqual(c.descriptions);
        }
        if (c.tag_kinds) expect(frees.map((t) => tagKind(t, rules))).toEqual(c.tag_kinds);
        if (c.scopes) {
          expect(buildScopes(tokens).scopes.map((s) => [s.name, s.open, s.close, s.depth])).toEqual(c.scopes);
        }
        if (c.plain_text !== undefined) expect(plainText(c.input, rules)).toBe(c.plain_text);

        if (c.diagnostics || c.fixed !== undefined) {
          const known = c.known ? new Set(c.known) : undefined;
          const diags = lint(c.input, rules, known ? { isKnownDescription: (d) => known.has(d) } : {});
          if (c.diagnostics) expect(diags.map((d) => [d.code, d.tokenIndex])).toEqual(c.diagnostics);
          if (c.fixed !== undefined) expect(applyFixes(c.input, diags)).toBe(c.fixed);
          else expect(diags.some((d) => d.fix)).toBe(false);
        }
      });
    }
  });
}

describe("共通テストケースの網羅", () => {
  it("合計 80 件以上ある", () => {
    const total = files.reduce((n, f) => n + loadFixture(f).length, 0);
    expect(total).toBeGreaterThanOrEqual(80);
  });

  it("lint.json に全 code が最低 1 件ある", () => {
    const codes = new Set(loadFixture("lint").flatMap((c) => (c.diagnostics ?? []).map((d) => d[0])));
    for (const code of [
      "unclosed_scope", "unmatched_close", "crossing_scope", "empty_scope", "bad_scoped", "non_english",
      "uppercase", "empty_description", "stray_bracket", "mid_word", "unknown_description", "too_long",
    ]) {
      expect(codes.has(code), code).toBe(true);
    }
  });

  it("examples.json は 30 件以上", () => {
    expect(loadFixture("examples").length).toBeGreaterThanOrEqual(30);
  });
});
