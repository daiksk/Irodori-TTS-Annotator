import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { rulesFromSpec } from "./spec";
import type { SpecRules } from "./types";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

export function loadRules(): SpecRules {
  const yaml = readFileSync(`${repoRoot}specs/irodori-v5/spec.yaml`, "utf8");
  return rulesFromSpec(parse(yaml));
}

export interface FixtureCase {
  name: string;
  input: string;
  /** unknown_description 用の辞書（小文字）。あるときだけ isKnownDescription を渡す。 */
  known?: string[];
  tokens?: [string, string][];
  descriptions?: string[][];
  tag_kinds?: string[];
  scopes?: [string, number, number | null, number][];
  diagnostics?: [string, number][];
  fixed?: string;
  plain_text?: string;
}

export function loadFixture(file: string): FixtureCase[] {
  const json = readFileSync(`${repoRoot}tests/fixtures/markup/${file}.json`, "utf8");
  return (JSON.parse(json) as { cases: FixtureCase[] }).cases;
}
