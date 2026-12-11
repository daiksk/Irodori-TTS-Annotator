import { describe, expect, it } from "vitest";
import { Dictionary, type DictEntry } from "../dictionary";
import { parseDescriptions, tokenize } from "../markup";
import { loadRules } from "../markup/testSupport";
import { composeTags, japaneseClauses, replaceInTag } from "./tags";
import { editDistance, nearTags } from "./near";

const rules = loadRules();
const tok = (s: string) => tokenize(s, rules)[0]!;

describe("composeTags", () => {
  const c = (tag: string, kind: "delivery" | "event" | "pause") => ({ tag, kind });
  it("話し方だけ", () => expect(composeTags([c("shy", "delivery"), c("trembling", "delivery")])).toEqual(["[shy, trembling]"]));
  it("音と話し方は 2 つに分け、音を先にする", () =>
    expect(composeTags([c("shy", "delivery"), c("soft sigh", "event"), c("brief pause", "pause")])).toEqual([
      "[soft sigh, brief pause]",
      "[shy]",
    ]));
  it("重複と空は除く", () => expect(composeTags([c("shy", "delivery"), c(" shy ", "delivery"), c("", "event")])).toEqual(["[shy]"]));
  it("空なら空", () => expect(composeTags([])).toEqual([]));
});

describe("japaneseClauses / replaceInTag", () => {
  const t = tok("[恥ずかしそうに, soft, 小さくため息]");
  it("英語でない記述だけを番号つきで取り出す", () => {
    expect(japaneseClauses(t)).toEqual([
      { index: 0, text: "恥ずかしそうに" },
      { index: 2, text: "小さくため息" },
    ]);
    expect(parseDescriptions(t)).toHaveLength(3);
  });
  it("選んだ記述で置き換え、選ばなかったものは残す", () => {
    const r = replaceInTag(t, new Map([[0, ["shy", "bashful"]], [2, ["soft sigh"]]]))!;
    expect(r).toEqual({ from: 0, to: t.end, insert: "[shy, bashful, soft, soft sigh]" });
  });
  it("一部だけ選ぶと残りは日本語のまま", () => {
    expect(replaceInTag(t, new Map([[0, ["shy"]]]))!.insert).toBe("[shy, soft, 小さくため息]");
  });
  it("重複は大文字小文字を無視して除く", () => {
    expect(replaceInTag(t, new Map([[0, ["Soft"]]]))!.insert).toBe("[Soft, 小さくため息]");
  });
  it("空のタグは null", () => expect(replaceInTag(tok("[]"), new Map())).toBeNull());
});

const e = (tag: string, tier = 2): DictEntry => ({ tag, tier, kind: "delivery", category: "voice", ja: "" });
describe("nearTags", () => {
  const dict = new Dictionary([e("soft breathy sigh", 3), e("soft sigh", 1), e("loud shout"), e("tender"), e("tenderly", 3), e("breathy")]);
  it("編集距離", () => {
    expect(editDistance("kitten", "sitting")).toBe(3);
    expect(editDistance("", "ab")).toBe(2);
  });
  it("つづりの違いに近い記述を返す", () => expect(nearTags("tendr", dict)[0]!.tag).toBe("tender"));
  it("語の重なりで近いものを上位に", () => {
    const r = nearTags("soft sighs", dict).map((x) => x.tag);
    expect(r[0]).toBe("soft sigh");
    expect(r).not.toContain("loud shout");
  });
  it("上位 n 件まで、遠すぎるものは出さない", () => {
    expect(nearTags("soft sigh", dict, 1)).toHaveLength(1);
    expect(nearTags("zzzzzzzz", dict)).toEqual([]);
  });
});
