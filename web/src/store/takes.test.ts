import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  const m = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
});

import { ApiError, type TakeMeta } from "../api";
import { createMemoryDocsApi } from "../api/memoryDocs";
import { encodeWav } from "../audio/wav";
import { diffTokens } from "../generation/textDiff";
import { metaOfTake, previewOf, takeFromRecord, type Take } from "../generation/takeModel";
import { resetDocumentForTests, setDocsApi, useDocument } from "./document";
import { UNDO_MS, useGeneration } from "./generation";
import { memoryStorage, setStorage } from "./storage";
import { useToast } from "./toast";

const wav = () => encodeWav([new Float32Array(2400)], 24000); // 0.1 秒
const meta = (text: string): TakeMeta => ({
  target: "whole",
  text,
  carried: null,
  speaker: { type: "default" },
  style_caption: null,
  seed: 1,
  cfg_scale_tag: null,
  num_steps: null,
  speed: null,
  streamed: false,
});

let api: ReturnType<typeof createMemoryDocsApi>;
let docId: string;

function localTake(over: Partial<Take> = {}): Take {
  return {
    id: "l1",
    key: "l1",
    createdAt: Date.now(),
    target: "full",
    sent: "[calm]こんにちは",
    carried: null,
    preview: "こんにちは",
    speaker: "既定の声",
    speakerSpec: { type: "default" },
    styleCaption: null,
    seed: 5,
    cfgScaleTag: null,
    numSteps: null,
    speed: null,
    streamed: false,
    duration: 0.1,
    starred: false,
    note: "",
    bytes: wav(),
    sync: "saving",
    ...over,
  };
}

beforeEach(async () => {
  vi.useFakeTimers();
  setStorage(memoryStorage());
  api = createMemoryDocsApi();
  setDocsApi(api);
  resetDocumentForTests();
  useGeneration.setState({ takes: [], compare: { a: null, b: null }, onlyStarred: false });
  useToast.setState({ toasts: [] });
  await useDocument.getState().init();
  docId = useDocument.getState().docId!;
});
afterEach(() => {
  vi.useRealTimers();
  setStorage(undefined);
});

describe("takeModel", () => {
  it("サーバーの形と手元の形を行き来できる", async () => {
    const rec = await api.postTake(docId, wav(), { ...meta("[calm]本文"), target: "sentence", carried: "[calm]" });
    const t = takeFromRecord(rec, null);
    expect(t.target).toBe("cursor");
    expect(t.sync).toBe("synced");
    expect(t.bytes).toBeNull();
    expect(t.duration).toBeCloseTo(0.1, 2);
    expect(metaOfTake(t).target).toBe("sentence");
    expect(metaOfTake(t).text).toBe("[calm]本文");
  });
  it("一覧の冒頭は 24 文字まで", () => {
    expect(previewOf("あ".repeat(30), null)).toBe("あ".repeat(24) + "…");
  });
});

describe("textDiff", () => {
  it("タグを 1 つのまとまりとして比べる", () => {
    const ops = diffTokens("[calm]おはよう。[pause]", "[calm]おはよう。[soft inhalation]");
    expect(ops.map((o) => o.kind)).toEqual(["same", "del", "add"]);
    expect(ops[1]!.text).toBe("[pause]");
    expect(ops[2]!.text).toBe("[soft inhalation]");
  });
  it("同じなら same だけ", () => {
    expect(diffTokens("あいう", "あいう")).toEqual([{ kind: "same", text: "あいう" }]);
    expect(diffTokens("", "")).toEqual([]);
  });
  it("挿入と削除", () => {
    expect(diffTokens("あいう", "あXいう")).toEqual([
      { kind: "same", text: "あ" },
      { kind: "add", text: "X" },
      { kind: "same", text: "いう" },
    ]);
  });
});

describe("テイクの保存と操作", () => {
  it("生成したテイクは手元の音声のまま保存され、id がサーバーのものに替わる", async () => {
    const bytes = wav();
    useGeneration.setState({ takes: [localTake({ bytes })] });
    const p = useGeneration.getState().retrySave("l1");
    expect(useGeneration.getState().takes[0]!.sync).toBe("saving");
    await p;
    const t = useGeneration.getState().takes[0]!;
    expect(t.sync).toBe("synced");
    expect(t.id).not.toBe("l1");
    expect(t.key).toBe("l1"); // 一覧の表示キーは変わらない
    expect(t.bytes).toBe(bytes);
    expect((await api.listTakes(docId)).length).toBe(1);
  });

  it("保存に失敗したら印を付け、再送できる", async () => {
    const post = api.postTake;
    api.postTake = async () => {
      throw new ApiError("network", "届きません", 0);
    };
    useGeneration.setState({ takes: [localTake()] });
    await useGeneration.getState().retrySave("l1");
    expect(useGeneration.getState().takes[0]!.sync).toBe("failed");
    expect(useGeneration.getState().takes[0]!.syncError).toBe("届きません");
    api.postTake = post;
    await useGeneration.getState().retrySave("l1");
    expect(useGeneration.getState().takes[0]!.sync).toBe("synced");
  });

  it("文書を開くとテイクの一覧を読み込む（音声は取りに行かない）。星・メモが保存される", async () => {
    const rec = await api.postTake(docId, wav(), meta("a"));
    await useGeneration.getState().loadTakes(docId);
    let t = useGeneration.getState().takes[0]!;
    expect(t.id).toBe(rec.id);
    expect(t.bytes).toBeNull();
    await useGeneration.getState().toggleStar(t.id);
    await useGeneration.getState().setNote(t.id, "いい感じ");
    t = useGeneration.getState().takes[0]!;
    expect([t.starred, t.note]).toEqual([true, "いい感じ"]);
    const stored = (await api.listTakes(docId))[0]!;
    expect([stored.starred, stored.note]).toEqual([true, "いい感じ"]);
    // 音声は必要になったとき
    const bytes = await useGeneration.getState().ensureBytes(t.id);
    expect(bytes!.length).toBeGreaterThan(44);
    expect(useGeneration.getState().takes[0]!.bytes).not.toBeNull();
  });

  it("削除は 5 秒のあいだ取り消せて、そのあいだ実際には消さない", async () => {
    const rec = await api.postTake(docId, wav(), meta("a"));
    await useGeneration.getState().loadTakes(docId);
    useGeneration.getState().requestDelete(rec.id);
    expect(useGeneration.getState().takes).toHaveLength(0);
    expect(await api.listTakes(docId)).toHaveLength(1);
    expect(useToast.getState().toasts[0]!.action!.label).toBe("元に戻す");
    await vi.advanceTimersByTimeAsync(UNDO_MS - 100);
    useToast.getState().toasts[0]!.action!.run();
    expect(useGeneration.getState().takes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(UNDO_MS * 2);
    expect(await api.listTakes(docId)).toHaveLength(1); // 取り消したので消えない

    useGeneration.getState().requestDelete(rec.id);
    await vi.advanceTimersByTimeAsync(UNDO_MS + 50);
    expect(await api.listTakes(docId)).toHaveLength(0);
  });

  it("文書を切り替えると、待っていた削除をすぐ実行して別の文書のテイクを読み込む", async () => {
    const rec = await api.postTake(docId, wav(), meta("a"));
    await useGeneration.getState().loadTakes(docId);
    useGeneration.getState().requestDelete(rec.id);
    await useDocument.getState().createNew();
    await vi.advanceTimersByTimeAsync(10);
    expect(await api.listTakes(docId)).toHaveLength(0);
    expect(useGeneration.getState().takes).toHaveLength(0);
  });

  it("聞き比べに 2 つ選べる。同じものをもう一度選ぶと外れる", () => {
    useGeneration.setState({ takes: [localTake({ id: "a", key: "a", sync: "synced" }), localTake({ id: "b", key: "b", sync: "synced" })] });
    const g = useGeneration.getState();
    g.setCompare("a", "a");
    g.setCompare("b", "b");
    expect(useGeneration.getState().compare).toEqual({ a: "a", b: "b" });
    g.setCompare("a", "a");
    expect(useGeneration.getState().compare.a).toBeNull();
  });
});
