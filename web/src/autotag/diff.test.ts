import { describe, expect, it } from "vitest";
import { loadRules } from "../markup/testSupport";
import { applyEdits, chunkOffsets, diffChunk, offsetProposals, type Proposal } from "./diff";

const rules = loadRules();
const diff = (s: string, t: string) => diffChunk(s, t, rules)!;
const all = (ps: Proposal[]) => ps.flatMap((p) => p.edits);

describe("diffChunk：残して追加（keep）", () => {
  it("タグのない本文に挿入する", () => {
    const s = "今日は、晴れ。";
    const t = "[calm]今日は、[soft inhalation]晴れ。";
    const ps = diff(s, t);
    expect(ps.map((p) => p.kind)).toEqual(["insert", "insert"]);
    expect(ps.map((p) => p.edits[0]!.from)).toEqual([0, 4]);
    expect(applyEdits(s, all(ps))).toBe(t);
  });
  it("既存タグは動かさず、その前に挿入する", () => {
    const s = "[calm]今日は晴れ。";
    const t = "[gentle][calm]今日は晴れ。";
    const ps = diff(s, t);
    expect(ps).toHaveLength(1);
    expect(ps[0]!.edits[0]).toMatchObject({ from: 0, to: 0, insert: "[gentle]" });
    expect(applyEdits(s, all(ps))).toBe(t);
  });
  it("既存タグの後ろに挿入する", () => {
    const s = "[calm]今日は晴れ。";
    const t = "[calm][soft sigh]今日は晴れ。";
    const ps = diff(s, t);
    expect(ps[0]!.edits[0]).toMatchObject({ from: 6, to: 6, insert: "[soft sigh]" });
    expect(applyEdits(s, all(ps))).toBe(t);
  });
  it("既存タグの前後に 1 つずつ", () => {
    const s = "あ[pause]い";
    const t = "あ[brief pause][pause][soft sigh]い";
    const ps = diff(s, t);
    expect(ps).toHaveLength(2);
    expect(ps[0]!.edits[0]!.from).toBe(1);
    expect(ps[1]!.edits[0]!.from).toBe(1 + "[pause]".length);
    expect(applyEdits(s, all(ps))).toBe(t);
  });
  it("変更がなければ提案なし", () => {
    expect(diff("[calm]あ。", "[calm]あ。")).toEqual([]);
  });
  it("末尾への挿入", () => {
    const s = "あい";
    const t = "あい[soft sigh]";
    const ps = diff(s, t);
    expect(ps[0]!.edits[0]).toMatchObject({ from: 2, to: 2, insert: "[soft sigh]" });
  });
  it("空の本文でも落ちない", () => {
    expect(diff("", "")).toEqual([]);
  });
});

describe("diffChunk：付け直し（replace）", () => {
  it("既存タグを消して新しいタグを付ける（同じ位置は置換の 1 提案）", () => {
    const s = "[old]今日は晴れ。";
    const t = "[new]今日は晴れ。";
    const ps = diff(s, t);
    expect(ps).toHaveLength(1);
    expect(ps[0]!.kind).toBe("replace");
    expect(ps[0]!.edits[0]).toEqual({ from: 0, to: 5, insert: "[new]", old: "[old]" });
    expect(applyEdits(s, all(ps))).toBe(t);
  });
  it("新しいタグがなければ削除だけ", () => {
    const s = "あ[old]い";
    const ps = diff(s, "あい");
    expect(ps).toEqual([{ kind: "remove", edits: [{ from: 1, to: 6, insert: "", old: "[old]" }] }]);
  });
  it("同じタグは残し、違うものだけ提案する", () => {
    const s = "[a]あ[b]い";
    const t = "[a]あ[c]い";
    const ps = diff(s, t);
    expect(ps).toHaveLength(1);
    expect(ps[0]!.kind).toBe("replace");
    expect(applyEdits(s, all(ps))).toBe(t);
  });
  it("新しいタグが多ければ、置換の後ろに挿入が続く", () => {
    const s = "[x]あ";
    const t = "[y][z]あ";
    const ps = diff(s, t);
    expect(ps.map((p) => p.kind)).toEqual(["replace", "insert"]);
    expect(applyEdits(s, all(ps))).toBe(t);
  });
});

describe("diffChunk：区間タグは組にする", () => {
  it("開きと閉じの挿入は 1 つの提案", () => {
    const s = "おかえり。ただいま。";
    const t = "<soft>おかえり。</soft>ただいま。";
    const ps = diff(s, t);
    expect(ps).toHaveLength(1);
    expect(ps[0]!.kind).toBe("insert");
    expect(ps[0]!.edits.map((e) => [e.from, e.insert])).toEqual([
      [0, "<soft>"],
      [5, "</soft>"],
    ]);
    expect(applyEdits(s, all(ps))).toBe(t);
  });
  it("離れた区間は別々の提案", () => {
    const s = "あいう。えおか。";
    const t = "<soft>あいう。</soft><slow>えおか。</slow>";
    expect(diff(s, t)).toHaveLength(2);
  });
  it("入れ子も組ごとに", () => {
    const s = "あいうえお";
    const t = "<soft>あ<slow>いう</slow>えお</soft>";
    const ps = diff(s, t);
    expect(ps).toHaveLength(2);
    expect(ps.every((p) => p.edits.length === 2)).toBe(true);
    expect(applyEdits(s, all(ps))).toBe(t);
  });
  it("区間の付け替えは開き・閉じの置換を 1 つにまとめる", () => {
    const s = "<soft>あい</soft>";
    const t = "<slow>あい</slow>";
    const ps = diff(s, t);
    expect(ps).toHaveLength(1);
    expect(ps[0]!.kind).toBe("replace");
    expect(ps[0]!.edits).toHaveLength(2);
    expect(applyEdits(s, all(ps))).toBe(t);
  });
  it("区間の削除は組で remove", () => {
    const ps = diff("<soft>あい</soft>", "あい");
    expect(ps).toHaveLength(1);
    expect(ps[0]!.kind).toBe("remove");
    expect(ps[0]!.edits).toHaveLength(2);
  });
  it("既存の区間の中に free タグだけ足すときは区間を巻き込まない", () => {
    const s = "<soft>あい</soft>";
    const t = "<soft>あ[pause]い</soft>";
    const ps = diff(s, t);
    expect(ps).toHaveLength(1);
    expect(ps[0]!.edits).toHaveLength(1);
  });
});

describe("位置", () => {
  it("サロゲートペアの後ろでも UTF-16 の位置で出す", () => {
    const s = "😀あ。";
    const t = "😀あ[soft sigh]。";
    const ps = diff(s, t);
    expect(ps[0]!.edits[0]!.from).toBe(3);
    expect(applyEdits(s, all(ps))).toBe(t);
  });
  it("サロゲートペアの前に挿入", () => {
    const s = "😀あ";
    const t = "[calm]😀あ";
    expect(diff(s, t)[0]!.edits[0]!.from).toBe(0);
  });
  it("チャンクの開始位置を足す", () => {
    const sources = ["一つ目。\n", "二つ目。"];
    const text = sources.join("");
    const offs = chunkOffsets(sources, text)!;
    expect(offs).toEqual([0, 5]);
    const ps = offsetProposals(diff(sources[1]!, "[calm]二つ目。"), offs[1]!);
    expect(ps[0]!.edits[0]!.from).toBe(5);
    expect(applyEdits(text, all(ps))).toBe("一つ目。\n[calm]二つ目。");
  });
  it("つないで text に戻らなければ null", () => {
    expect(chunkOffsets(["あ", "い"], "あう")).toBeNull();
  });
  it("本文が違えば null", () => {
    expect(diffChunk("あい", "[calm]あう", rules)).toBeNull();
  });
});
