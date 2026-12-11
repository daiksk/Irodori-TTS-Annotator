import { describe, expect, it } from "vitest";
import { autoVoiceId, checkVoiceId, idFromName, nameFromFilename, referenceAdvice, speakerDisplay, voiceLabel } from "./voiceId";

describe("checkVoiceId", () => {
  it("使える ID", () => {
    for (const id of ["alice", "a-b_C9", "x".repeat(64)]) expect(checkVoiceId(id)).toBeNull();
  });
  it("使えない文字を知らせる", () => {
    expect(checkVoiceId("あいう")).toContain("使えない文字");
    expect(checkVoiceId("a b")).toContain("（空白）");
    expect(checkVoiceId("a/b")).toContain("/");
  });
  it("空・長すぎ・予約名", () => {
    expect(checkVoiceId("")).toContain("入れて");
    expect(checkVoiceId("x".repeat(65))).toContain("長すぎ");
    expect(checkVoiceId("None")).toContain("予約");
  });
});

describe("名前と ID", () => {
  it("名前が規則に合えば ID にする", () => {
    expect(idFromName("alice")).toBe("alice");
    expect(idFromName(" a-b ")).toBe("a-b");
    expect(idFromName("ひなた")).toBeNull();
    expect(idFromName("none")).toBeNull();
    expect(idFromName("")).toBeNull();
  });
  it("自動の ID は日付と 4 桁で、検査を通る", () => {
    const t = new Date(2026, 11, 10, 9).getTime();
    expect(autoVoiceId(t, () => 0.4821)).toBe("voice_20261210_4821");
    expect(autoVoiceId(t, () => 0)).toBe("voice_20261210_0000");
    expect(checkVoiceId(autoVoiceId())).toBeNull();
  });
  it("ファイル名から名前（拡張子を除く）", () => {
    expect(nameFromFilename("ボイスメモ 1.m4a")).toBe("ボイスメモ 1");
    expect(nameFromFilename("x".repeat(60) + ".wav").length).toBe(40);
  });
});

describe("referenceAdvice", () => {
  it("長さの目安", () => {
    expect(referenceAdvice(null)).toBeNull();
    expect(referenceAdvice(10)).toBeNull();
    expect(referenceAdvice(120)).toBeNull();
    expect(referenceAdvice(121)).toContain("120 秒まで");
    expect(referenceAdvice(2.9)).toContain("短すぎる");
  });
});

describe("voiceLabel", () => {
  it("名前（ID）の形。名前がなければ ID だけ", () => {
    expect(voiceLabel({ id: "voice_20261210_4821", name: "ひなた" })).toBe("ひなた（voice_20261210_4821）");
    expect(voiceLabel({ id: "c", name: "" })).toBe("c");
    expect(voiceLabel({ id: "c" })).toBe("c");
    expect(voiceLabel({ id: "alice", name: "alice" })).toBe("alice");
    expect(voiceLabel({ id: "none" })).toContain("参照音声なし");
  });
});

describe("speakerDisplay", () => {
  const vs = [{ id: "voice_20261210_4821", name: "ひなた" }];
  it("声のテイクは名前つき、一覧にない声は ID だけ、それ以外は保存時のラベル", () => {
    expect(speakerDisplay({ speaker: "声: voice_20261210_4821", speakerSpec: { type: "voice", id: "voice_20261210_4821" } }, vs)).toBe("声: ひなた（voice_20261210_4821）");
    expect(speakerDisplay({ speaker: "声: x", speakerSpec: { type: "voice", id: "x" } }, vs)).toBe("声: x");
    expect(speakerDisplay({ speaker: "既定の声", speakerSpec: { type: "default" } }, vs)).toBe("既定の声");
  });
});
