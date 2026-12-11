import { describe, expect, it } from "vitest";
import { loadRules } from "../markup/testSupport";
import { buildGenerationInput, describeCarried, wholeInput } from "./context";
import { sentenceAt, splitSentences } from "./sentence";
import { explainError } from "../store/generation";

const rules = loadRules();
const seg = (text: string) => splitSentences(text, rules).map((r) => text.slice(r.start, r.end));

describe("splitSentences", () => {
  it("。！？!? と改行で切る", () => {
    expect(seg("一つ目。二つ目!三つ目？\n四つ目")).toEqual(["一つ目。", "二つ目!", "三つ目？", "四つ目"]);
  });
  it("連続する終端と閉じ括弧は文に含める", () => {
    expect(seg("「はい。」と言った。")).toEqual(["「はい。」", "と言った。"]);
    expect(seg("えっ!?本当?")).toEqual(["えっ!?", "本当?"]);
  });
  it("タグの中の文字では切らず、直後のタグは次の文に付く", () => {
    expect(seg("[a!]一。[soft inhalation]二。")).toEqual(["[a!]一。", "[soft inhalation]二。"]);
  });
  it("空行と前後の空白は含めない", () => {
    expect(seg("  一。\n\n  二。  ")).toEqual(["一。", "二。"]);
  });
});

describe("sentenceAt", () => {
  const text = "一つ目。二つ目。\n\n三つ目";
  it("カーソルのある文を返す", () => {
    const r = sentenceAt(text, 5, rules)!;
    expect(text.slice(r.start, r.end)).toBe("二つ目。");
  });
  it("文の直後ではその文", () => {
    const r = sentenceAt(text, 4, rules)!;
    expect(text.slice(r.start, r.end)).toBe("一つ目。");
  });
  it("空白行では直前の文", () => {
    const r = sentenceAt(text, 9, rules)!;
    expect(text.slice(r.start, r.end)).toBe("二つ目。");
  });
  it("本文がなければ null", () => {
    expect(sentenceAt("  \n ", 1, rules)).toBeNull();
  });
});

describe("buildGenerationInput", () => {
  const text = "[calm]一つ目。<soft>[tender, breathy]二つ目。三つ目。</soft>四つ目。";
  const at = (s: string) => {
    const i = text.indexOf(s);
    return [i, i + s.length] as const;
  };

  it("直近の話し方タグを足す", () => {
    const [f, t] = at("四つ目。");
    const r = buildGenerationInput(text, f, t, rules);
    expect(r.text).toBe("[tender, breathy]四つ目。");
    expect(r.carried.tag).toBe("[tender, breathy]");
  });

  it("区間の中の文は開き直して閉じる（話し方タグは先頭に足す）", () => {
    const [f, t] = at("三つ目。");
    const r = buildGenerationInput(text, f, t, rules);
    expect(r.text).toBe("<soft>[tender, breathy]三つ目。</soft>");
    expect(r.carried.reopened).toEqual(["soft"]);
    expect(r.carried.closed).toEqual(["soft"]);
  });

  it("範囲が話し方タグで始まるなら足さない", () => {
    const [f, t] = at("[tender, breathy]二つ目。");
    const r = buildGenerationInput(text, f, t, rules);
    expect(r.text).toBe("<soft>[tender, breathy]二つ目。</soft>");
    expect(r.carried.tag).toBeNull();
  });

  it("手前に話し方タグがなければ足さない", () => {
    const r = buildGenerationInput("一つ目。二つ目。", 4, 8, rules);
    expect(r.text).toBe("二つ目。");
    expect(describeCarried(r.carried)).toBeNull();
  });

  it("入れ子は外側から開き、内側から閉じる", () => {
    const t = "[calm]<soft>あ<slow>いう</slow>え</soft>";
    const f = t.indexOf("いう");
    const r = buildGenerationInput(t, f, f + 2, rules);
    expect(r.text).toBe("<soft><slow>[calm]いう</slow></soft>");
  });

  it("範囲の中で閉じる区間は足さず、範囲の外で閉じる区間は末尾で閉じる", () => {
    const t = "[calm]<soft>あ。い。</soft>う。";
    const f = t.indexOf("い。");
    const r = buildGenerationInput(t, f, t.length, rules);
    expect(r.text).toBe("<soft>[calm]い。</soft>う。");
    expect(r.carried.closed).toEqual([]);
    const r2 = buildGenerationInput(t, 0, t.indexOf("い"), rules);
    expect(r2.text).toBe("[calm]<soft>あ。</soft>");
    expect(r2.carried.closed).toEqual(["soft"]);
  });

  it("端がタグの途中ならタグの外側へ広げる", () => {
    const t = "[calm]あ。<soft>い。</soft>";
    const r = buildGenerationInput(t, t.indexOf("soft"), t.length, rules);
    expect(r.text).toBe("[calm]<soft>い。</soft>");
  });

  it("辞書の分類を lookup で上書きできる", () => {
    const t = "[zzz]あ。い。";
    const lookup = (d: string) => (d === "zzz" ? { kind: "event" as const, category: "other" } : undefined);
    expect(buildGenerationInput(t, t.indexOf("い"), t.length, rules, lookup).carried.tag).toBeNull();
    expect(buildGenerationInput(t, t.indexOf("い"), t.length, rules).carried.tag).toBe("[zzz]");
  });

  it("全文は引き継ぎなし", () => {
    expect(wholeInput("x").carried).toEqual({ tag: null, reopened: [], closed: [] });
  });
});


describe("explainError", () => {
  it("既定の声がないエラーに案内を足す", () => {
    expect(explainError("…'No voice was provided and IRODORI_DEFAULT_VOICE is not set.'")).toMatch(/登録済みの声/);
  });
  it("ほかのエラーはそのまま", () => {
    expect(explainError("接続できません")).toBe("接続できません");
  });
});

describe("文脈の引き継ぎ：区間の閉じタグと先頭の音のタグ", () => {
  const rules = loadRules();
  const t =
    "[calm, measured narration]駅前の時計台は。[brief pause]<slow>時計は、指していた。</slow>" +
    "[long pause][serious, composed narrative tone]そしてその朝、いなくなった。";
  it("閉じた区間の後ろの文では区間を開き直さず、先頭の音のタグの後ろの話し方タグを使う", () => {
    const s = sentenceAt(t, t.length, rules)!;
    const g = buildGenerationInput(t, s.start, s.end, rules);
    expect(g.text).toBe("[long pause][serious, composed narrative tone]そしてその朝、いなくなった。");
    expect(g.carried).toEqual({ tag: null, reopened: [], closed: [] });
  });
  it("区間の中の文は区間を開き直し、手前の話し方タグを足す", () => {
    const s = sentenceAt(t, t.indexOf("時計は") + 1, rules)!;
    const g = buildGenerationInput(t, s.start, s.end, rules);
    expect(g.text).toBe("[calm, measured narration][brief pause]<slow>時計は、指していた。</slow>");
  });
});
