import { describe, expect, it } from "vitest";
import { Dictionary, type DictEntry } from "../dictionary";
import { loadRules } from "../markup/testSupport";
import {
  descriptionCandidates,
  descriptionContext,
  matchScopedTags,
  scopedTagContext,
} from "./completionLogic";
import { retagScope, toolbarMode, unwrapInnermost, wrapRange, type Change } from "./scopeOps";

const rules = loadRules();

/** changes を元の座標で適用する（CodeMirror と同じ意味）。 */
function apply(text: string, changes: Change[]): string {
  let out = "";
  let pos = 0;
  for (const c of [...changes].sort((a, b) => a.from - b.from)) {
    out += text.slice(pos, c.from) + c.insert;
    pos = c.to ?? c.from;
  }
  return out + text.slice(pos);
}

describe("wrapRange", () => {
  it("選択範囲を囲む", () => {
    const p = wrapRange("今日は晴れ", 3, 5, "emphasis", rules);
    expect(apply("今日は晴れ", p.changes)).toBe("今日は<emphasis>晴れ</emphasis>");
    expect(p.selection).toEqual({ anchor: 3 + "<emphasis>".length, head: 5 + "<emphasis>".length });
  });
  it("前後の空白は囲まない", () => {
    const t = "あ  いう \nえ";
    expect(apply(t, wrapRange(t, 1, 8, "soft", rules).changes)).toBe("あ  <soft>いう \nえ</soft>");
  });
  it("端がタグの途中ならタグごと囲む", () => {
    const t = "[calm]あい";
    expect(apply(t, wrapRange(t, 3, 8, "slow", rules).changes)).toBe("<slow>[calm]あい</slow>");
  });
  it("空の選択は空の対を入れる", () => {
    const p = wrapRange("ab", 1, 1, "soft", rules);
    expect(apply("ab", p.changes)).toBe("a<soft></soft>b");
    expect(p.selection).toEqual({ anchor: 7, head: 7 });
  });
});

describe("unwrapInnermost", () => {
  const t = "a<soft>b<slow>cd</slow>e</soft>f";
  it("カーソルを含む最も内側の区間を外す", () => {
    expect(apply(t, unwrapInnermost(t, t.indexOf("cd") + 1, t.indexOf("cd") + 1, rules)!.changes)).toBe(
      "a<soft>bcde</soft>f".replace("bcde", "bcd" + "e"),
    );
  });
  it("外側の本文では外側を外す", () => {
    const i = t.indexOf("e");
    expect(apply(t, unwrapInnermost(t, i, i, rules)!.changes)).toBe("ab<slow>cd</slow>ef");
  });
  it("区間の外では null", () => {
    expect(unwrapInnermost(t, 0, 0, rules)).toBeNull();
  });
  it("閉じない区間は開きだけ消す", () => {
    expect(apply("a<soft>bc", unwrapInnermost("a<soft>bc", 8, 8, rules)!.changes)).toBe("abc");
  });
  it("開きタグを選んでいれば、その区間を外す", () => {
    const i = t.indexOf("<slow>");
    expect(apply(t, unwrapInnermost(t, i, i + 6, rules)!.changes)).toBe("a<soft>bcde</soft>f");
  });
});

describe("retagScope", () => {
  const t = "a<soft>b<slow>cd</slow>e</soft>f";
  it("開きタグの上で種類を変える（閉じも変わる）", () => {
    const i = t.indexOf("<slow>");
    expect(apply(t, retagScope(t, i + 2, i + 2, "fast", rules)!.changes)).toBe("a<soft>b<fast>cd</fast>e</soft>f");
  });
  it("閉じタグを選んでも同じ区間が変わる", () => {
    const i = t.indexOf("</soft>");
    expect(apply(t, retagScope(t, i, i + 7, "whisper", rules)!.changes)).toBe(
      "a<whisper>b<slow>cd</slow>e</whisper>f",
    );
  });
});

describe("toolbarMode", () => {
  const t = "a<soft>bc</soft>";
  it("本文の選択は囲む", () => expect(toolbarMode(t, 7, 9, rules)).toEqual({ mode: "wrap" }));
  it("カーソルだけなら出さない", () => expect(toolbarMode(t, 8, 8, rules)).toBeNull());
  it("タグの選択は種類の変更", () => expect(toolbarMode(t, 1, 7, rules)).toEqual({ mode: "retag", name: "soft" }));
  it("タグの中のカーソルも種類の変更", () => expect(toolbarMode(t, 3, 3, rules)).toEqual({ mode: "retag", name: "soft" }));
});

const entry = (tag: string, tier: number, ja = ""): DictEntry => ({ tag, tier, kind: "delivery", category: "voice", ja });
const dict = new Dictionary([
  entry("soft", 1),
  entry("soft breathy sigh", 3),
  entry("softly spoken", 2),
  entry("soft gasp", 2),
  entry("calm", 1),
  entry("sad", 1),
]);

describe("descriptionContext", () => {
  it("`[` の直後", () => {
    expect(descriptionContext("あ[so", 5)).toEqual({ from: 2, to: 5, query: "so" });
  });
  it("直前のカンマから（空白は除く）", () => {
    expect(descriptionContext("[calm,  SO", 10)).toEqual({ from: 8, to: 10, query: "so" });
  });
  it("閉じたタグの後や、`[` がなければ null", () => {
    expect(descriptionContext("[calm]so", 8)).toBeNull();
    expect(descriptionContext("so", 2)).toBeNull();
  });
  it("カーソルがタグの途中でも、カーソルまでを見る", () => {
    expect(descriptionContext("[calm, so]", 8)).toEqual({ from: 7, to: 8, query: "s" });
  });
});

describe("descriptionCandidates", () => {
  it("前方一致で tier → 長さ → アルファベット", () => {
    const r = descriptionCandidates("[so", 3, dict)!;
    expect(r.kind).toBe("entries");
    if (r.kind === "entries") expect(r.entries.map((e) => e.tag)).toEqual(["soft", "soft gasp", "softly spoken", "soft breathy sigh"]);
  });
  it("空の入力は tier の小さい順に出す", () => {
    const r = descriptionCandidates("[", 1, dict)!;
    if (r.kind === "entries") expect(r.entries.map((e) => e.tag).slice(0, 3)).toEqual(["sad", "calm", "soft"]);
  });
  it("日本語は意味検索の口（今は候補なし）", () => {
    expect(descriptionCandidates("[やさ", 3, dict)).toMatchObject({ kind: "semantic", query: "やさ" });
  });
  it("limit で打ち切る", () => {
    const r = descriptionCandidates("[s", 2, dict, 2)!;
    if (r.kind === "entries") expect(r.entries).toHaveLength(2);
  });
});

describe("scopedTagContext", () => {
  it("`<` と入力途中の名前", () => {
    expect(scopedTagContext("あ<", 2)).toEqual({ from: 1, to: 2, query: "" });
    expect(scopedTagContext("あ<so", 4)).toEqual({ from: 1, to: 4, query: "so" });
    expect(scopedTagContext("あ</so", 5)).toEqual({ from: 1, to: 5, query: "so" });
    expect(scopedTagContext("あ<soft>", 8)).toBeNull();
  });
  it("前方一致で 7 種を絞る", () => {
    const names = ["soft", "whisper", "slow", "fast", "forceful", "emphasis", "stress"].map((name) => ({ name }));
    expect(matchScopedTags(names, "s").map((n) => n.name)).toEqual(["soft", "slow", "stress"]);
    expect(matchScopedTags(names, "")).toHaveLength(7);
  });
});
