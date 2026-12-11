import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { classifyDescription } from "./classify";
import { loadRules } from "./testSupport";

const rules = loadRules();

describe("classifyDescription（spec.yaml の語彙規則 1〜3）", () => {
  const table = (
    JSON.parse(
      readFileSync(resolve(__dirname, "../../../tests/fixtures/markup/classify.json"), "utf-8"),
    ) as { cases: { input: string; kind: string; category: string }[] }
  ).cases.map((c) => [c.input, c.kind, c.category] as const);
  for (const [desc, kind, category] of table) {
    it(`${JSON.stringify(desc)} -> (${kind}, ${category})`, () => {
      expect(classifyDescription(desc, rules)).toEqual({ kind, category });
    });
  }
});
