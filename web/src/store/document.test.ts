import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// zustand の persist が使う localStorage（Node にはない）
vi.hoisted(() => {
  const m = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
});

import { ApiError, type DocsApi } from "../api";
import { createMemoryDocsApi } from "../api/memoryDocs";
import { INITIAL_TEXT, useDoc } from "./doc";
import {
  KEY_LAST,
  KEY_LEGACY,
  SAVE_DELAY,
  RETRY_DELAY,
  chooseStartup,
  draftKey,
  resetDocumentForTests,
  setDocsApi,
  useDocument,
  type SaveState,
} from "./document";
import { memoryStorage, readItem, setStorage, writeItem } from "./storage";
import { useSettings } from "./settings";

const sel = { from: 0, to: 0, head: 0 };
const edit = (text: string) => {
  useDoc.getState().setDoc(text, sel);
  useDocument.getState().touch();
};
const summary = (id: string, updated: string) => ({ id, title: id, updated_at: updated, chars: 0, takes: 0 });

let api: DocsApi & { reset(): void };
let calls: string[];

/** 呼び出しを記録する */
function spy(base: DocsApi): DocsApi & { reset(): void } {
  const wrap = <K extends keyof DocsApi>(k: K) =>
    (async (...args: unknown[]) => {
      calls.push(k);
      return (base[k] as (...a: unknown[]) => unknown)(...args);
    }) as DocsApi[K];
  return {
    reset: () => (base as unknown as { reset(): void }).reset(),
    listDocuments: wrap("listDocuments"),
    createDocument: wrap("createDocument"),
    getDocument: wrap("getDocument"),
    putDocument: wrap("putDocument"),
    deleteDocument: wrap("deleteDocument"),
    listTakes: wrap("listTakes"),
    postTake: wrap("postTake"),
    getTakeAudio: wrap("getTakeAudio"),
    patchTake: wrap("patchTake"),
    deleteTake: wrap("deleteTake"),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  setStorage(memoryStorage());
  calls = [];
  api = spy(createMemoryDocsApi());
  setDocsApi(api);
  resetDocumentForTests();
  useDoc.getState().setDoc("", sel);
});
afterEach(() => {
  vi.useRealTimers();
  setStorage(undefined);
});

describe("chooseStartup", () => {
  it("前回の文書があればそれ", () => {
    expect(chooseStartup([summary("a", "2026-01-02"), summary("b", "2026-01-01")], "b", "旧")).toEqual({ kind: "open", id: "b" });
  });
  it("前回がなければ（または消えていれば）最新の文書", () => {
    const list = [summary("a", "2026-01-01"), summary("b", "2026-01-03"), summary("c", "2026-01-02")];
    expect(chooseStartup(list, null, null)).toEqual({ kind: "open", id: "b" });
    expect(chooseStartup(list, "zzz", null)).toEqual({ kind: "open", id: "b" });
  });
  it("文書が 1 つもなく、以前の本文があれば移行する", () => {
    expect(chooseStartup([], "x", "本文")).toEqual({ kind: "create", text: "本文", migrated: true });
  });
  it("何もなければ見本の本文で新規", () => {
    expect(chooseStartup([], null, null)).toEqual({ kind: "create", text: INITIAL_TEXT, migrated: false });
  });
});

describe("起動", () => {
  it("以前の localStorage の本文を最初の文書に移し、元のキーを消す", async () => {
    writeItem(KEY_LEGACY, "[calm]むかしの本文");
    await useDocument.getState().init();
    const s = useDocument.getState();
    expect(s.boot).toBe("ready");
    expect(useDoc.getState().text).toBe("[calm]むかしの本文");
    expect(s.docId).not.toBeNull();
    expect((await api.getDocument(s.docId!)).text).toBe("[calm]むかしの本文");
    expect(readItem(KEY_LEGACY)).toBeNull();
    expect(readItem(KEY_LAST)).toBe(s.docId);
    expect(s.save).toBe("saved");
  });

  it("文書があれば移行しない。前回の文書を開く", async () => {
    const a = await api.createDocument({ title: "A", text: "えー", settings: {} });
    await api.createDocument({ title: "B", text: "びー", settings: {} });
    writeItem(KEY_LEGACY, "移行しない");
    writeItem(KEY_LAST, a.id);
    await useDocument.getState().init();
    expect(useDocument.getState().docId).toBe(a.id);
    expect(useDoc.getState().text).toBe("えー");
    expect((await api.listDocuments()).length).toBe(2);
  });

  it("前回の記録がなければ最新の文書", async () => {
    await api.createDocument({ title: "A", text: "えー", settings: {} });
    vi.setSystemTime(Date.now() + 1000);
    const b = await api.createDocument({ title: "B", text: "びー", settings: {} });
    await useDocument.getState().init();
    expect(useDocument.getState().docId).toBe(b.id);
  });

  it("文書の settings が画面の設定に反映される", async () => {
    await api.createDocument({ title: "A", text: "x", settings: { tts: { speakerKind: "voice", voiceId: "bob", seedMode: "fixed", seed: 7, speed: 1.5 } } });
    await useDocument.getState().init();
    const st = useSettings.getState();
    expect([st.speakerKind, st.voiceId, st.seedMode, st.seed, st.speed]).toEqual(["voice", "bob", "fixed", 7, 1.5]);
    expect(useDocument.getState().save).toBe("saved"); // 反映は変更として扱わない
  });

  it("サーバーに届かなければローカルの退避で編集を続け、オフラインと出す", async () => {
    writeItem(KEY_LEGACY, "退避していた本文");
    api.listDocuments = async () => {
      throw new ApiError("network", "届きません", 0);
    };
    await useDocument.getState().init();
    const s = useDocument.getState();
    expect(s.boot).toBe("ready");
    expect(s.docId).toBeNull();
    expect(s.save).toBe("offline");
    expect(useDoc.getState().text).toBe("退避していた本文");
  });

  it("届くようになったら、ローカルで編集した本文が新しい文書として保存される", async () => {
    const real = api.listDocuments;
    let down = true;
    api.listDocuments = async (...a) => {
      if (down) throw new ApiError("network", "届きません", 0);
      return real(...a);
    };
    const create = api.createDocument;
    api.createDocument = async (...a) => {
      if (down) throw new ApiError("network", "届きません", 0);
      return create(...a);
    };
    await useDocument.getState().init();
    edit("オフライン中に書いた");
    expect(readItem(KEY_LEGACY)).toBeNull(); // 退避は 300ms 後
    await vi.advanceTimersByTimeAsync(SAVE_DELAY + 10);
    expect(useDocument.getState().save).toBe("offline");
    expect(readItem(KEY_LEGACY)).toBe("オフライン中に書いた");
    down = false;
    await vi.advanceTimersByTimeAsync(RETRY_DELAY + 10);
    const s = useDocument.getState();
    expect(s.save).toBe("saved");
    expect((await api.getDocument(s.docId!)).text).toBe("オフライン中に書いた");
    expect(readItem(KEY_LEGACY)).toBeNull();
  });
});

describe("自動保存", () => {
  beforeEach(async () => {
    await api.createDocument({ title: "A", text: "元", settings: {} });
    await useDocument.getState().init();
    calls = [];
  });

  it("変更から 1 秒後に 1 回だけ PUT する。状態は 未保存 → 保存中 → 保存済み", async () => {
    const states: SaveState[] = [useDocument.getState().save];
    useDocument.subscribe((s) => {
      if (states[states.length - 1] !== s.save) states.push(s.save);
    });
    edit("a");
    await vi.advanceTimersByTimeAsync(500);
    edit("ab");
    await vi.advanceTimersByTimeAsync(500);
    edit("abc");
    expect(useDocument.getState().save).toBe("dirty");
    await vi.advanceTimersByTimeAsync(SAVE_DELAY - 10);
    expect(calls.filter((c) => c === "putDocument")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(20);
    expect(calls.filter((c) => c === "putDocument")).toHaveLength(1);
    expect(states).toEqual(["saved", "dirty", "saving", "saved"]);
    const s = useDocument.getState();
    expect(s.revision).toBe(2);
    expect((await api.getDocument(s.docId!)).text).toBe("abc");
    expect(readItem(draftKey(s.docId!))).toBeNull(); // 退避は保存で消える
  });

  it("保存中に変更があれば、済んだあとにもう一度保存する", async () => {
    let release!: () => void;
    const put = api.putDocument;
    let first = true;
    api.putDocument = async (...a) => {
      if (first) {
        first = false;
        await new Promise<void>((r) => (release = r));
      }
      return put(...a);
    };
    edit("1");
    await vi.advanceTimersByTimeAsync(SAVE_DELAY + 10);
    expect(useDocument.getState().save).toBe("saving");
    edit("12");
    expect(useDocument.getState().save).toBe("saving");
    release();
    await vi.advanceTimersByTimeAsync(10);
    expect(useDocument.getState().save).toBe("dirty");
    await vi.advanceTimersByTimeAsync(SAVE_DELAY + 10);
    const s = useDocument.getState();
    expect(s.save).toBe("saved");
    expect((await api.getDocument(s.docId!)).text).toBe("12");
  });

  it("題名の変更も保存される。空にすると「無題」", async () => {
    useDocument.getState().setTitle("  新しい名前 ");
    await vi.advanceTimersByTimeAsync(SAVE_DELAY + 10);
    expect((await api.getDocument(useDocument.getState().docId!)).title).toBe("新しい名前");
    useDocument.getState().setTitle("   ");
    expect(useDocument.getState().title).toBe("無題");
  });

  it("サーバーに届かないあいだはオフラインと出して退避し、届いたら保存する", async () => {
    const put = api.putDocument;
    let down = true;
    api.putDocument = async (...a) => {
      if (down) throw new ApiError("network", "届きません", 0);
      return put(...a);
    };
    edit("退避する");
    await vi.advanceTimersByTimeAsync(SAVE_DELAY + 10);
    const id = useDocument.getState().docId!;
    expect(useDocument.getState().save).toBe("offline");
    expect(JSON.parse(readItem(draftKey(id))!).text).toBe("退避する");
    down = false;
    await vi.advanceTimersByTimeAsync(RETRY_DELAY + 10);
    expect(useDocument.getState().save).toBe("saved");
    expect((await api.getDocument(id)).text).toBe("退避する");
    expect(readItem(draftKey(id))).toBeNull();
  });

  it("400 などは再試行せず、保存できない理由を出す", async () => {
    api.putDocument = async () => {
      throw new ApiError("too_long", "本文が長すぎます", 400);
    };
    edit("x");
    await vi.advanceTimersByTimeAsync(SAVE_DELAY + 10);
    expect(useDocument.getState().save).toBe("error");
    expect(useDocument.getState().saveError).toBe("本文が長すぎます");
    calls = [];
    await vi.advanceTimersByTimeAsync(RETRY_DELAY * 2);
    expect(calls).toEqual([]);
  });

  it("前回の退避が残っていれば、開いたときに本文へ戻して保存する", async () => {
    const id = useDocument.getState().docId!;
    writeItem(draftKey(id), JSON.stringify({ base_revision: 1, title: "A", text: "落ちる前の本文", settings: {} }));
    resetDocumentForTests();
    await useDocument.getState().init();
    expect(useDoc.getState().text).toBe("落ちる前の本文");
    await vi.advanceTimersByTimeAsync(SAVE_DELAY + 10);
    expect(useDocument.getState().save).toBe("saved");
    expect((await api.getDocument(id)).text).toBe("落ちる前の本文");
  });
});

describe("409（別のタブが先に保存）", () => {
  beforeEach(async () => {
    await api.createDocument({ title: "A", text: "元", settings: {} });
    await useDocument.getState().init();
  });

  it("止めて選ばせる。「こちらの版で上書き」は current.revision で送り直す", async () => {
    const id = useDocument.getState().docId!;
    const other = await api.getDocument(id);
    await api.putDocument(id, { text: "向こうの版", base_revision: other.revision }); // 別のタブ
    edit("こちらの版");
    await vi.advanceTimersByTimeAsync(SAVE_DELAY + 10);
    const s = useDocument.getState();
    expect(s.save).toBe("conflict");
    expect(s.conflict?.text).toBe("向こうの版");
    // 衝突中は自動保存しない
    calls = [];
    edit("こちらの版 2");
    await vi.advanceTimersByTimeAsync(SAVE_DELAY * 3);
    expect(calls).toEqual([]);
    await useDocument.getState().overwriteMine();
    expect(useDocument.getState().save).toBe("saved");
    expect(useDocument.getState().conflict).toBeNull();
    expect((await api.getDocument(id)).text).toBe("こちらの版 2");
  });

  it("「向こうの版を読み込む」で本文・版が入れ替わり、エディターが作り直される", async () => {
    const id = useDocument.getState().docId!;
    const other = await api.getDocument(id);
    const theirs = await api.putDocument(id, { text: "向こうの版", base_revision: other.revision });
    edit("こちら");
    await vi.advanceTimersByTimeAsync(SAVE_DELAY + 10);
    const epoch = useDocument.getState().epoch;
    useDocument.getState().loadTheirs();
    const s = useDocument.getState();
    expect(useDoc.getState().text).toBe("向こうの版");
    expect(s.revision).toBe(theirs.revision);
    expect(s.epoch).toBe(epoch + 1);
    expect(s.save).toBe("saved");
    expect(s.conflict).toBeNull();
    expect(readItem(draftKey(id))).toBeNull();
  });

  it("モックの「衝突」という題名は、最初の保存で 409 になり、上書きで通る", async () => {
    useDocument.getState().setTitle("衝突");
    await vi.advanceTimersByTimeAsync(SAVE_DELAY + 10);
    expect(useDocument.getState().save).toBe("conflict");
    await useDocument.getState().overwriteMine();
    expect(useDocument.getState().save).toBe("saved");
  });
});

describe("文書の切り替え", () => {
  it("新規・開く・削除（開いている文書を消すと別の文書に移る）", async () => {
    await useDocument.getState().init();
    const first = useDocument.getState().docId!;
    edit("最初の文書");
    await useDocument.getState().createNew(); // 切り替え前に保存される
    const second = useDocument.getState().docId!;
    expect(second).not.toBe(first);
    expect(useDoc.getState().text).toBe("");
    expect((await api.getDocument(first)).text).toBe("最初の文書");
    await useDocument.getState().open(first);
    expect(useDoc.getState().text).toBe("最初の文書");
    await useDocument.getState().remove(first);
    expect(useDocument.getState().docId).toBe(second);
    await useDocument.getState().remove(second);
    expect(useDocument.getState().docId).not.toBe(second); // 0 件になったら新規を作る
    expect((await api.listDocuments()).length).toBe(1);
  });

  it("起動時に作った文書から「新規」へ：切り替え中の編集も保存され、新しい文書でも編集が保存される", async () => {
    await useDocument.getState().init(); // 空なので見本の本文で作成
    const first = useDocument.getState().docId!;
    const create = api.createDocument;
    let release!: () => void;
    api.createDocument = async (...a) => {
      await new Promise<void>((r) => (release = r));
      return create(...a);
    };
    const p = useDocument.getState().createNew();
    await vi.advanceTimersByTimeAsync(10);
    edit("切り替え中に打った"); // サーバーの応答待ちの間
    useDocument.getState().setTitle("途中の題名");
    release();
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(10);
    release?.();
    await p;
    const stored = await api.getDocument(first);
    expect(stored.text).toBe("切り替え中に打った");
    expect(stored.title).toBe("途中の題名");
    const second = useDocument.getState().docId!;
    expect(second).not.toBe(first);
    api.createDocument = create;
    // 新しい文書での編集は PUT される
    calls = [];
    edit("新しい文書の本文");
    useDocument.getState().setTitle("新しい題名");
    await vi.advanceTimersByTimeAsync(SAVE_DELAY + 10);
    expect(calls).toContain("putDocument");
    const d = await api.getDocument(second);
    expect([d.text, d.title]).toEqual(["新しい文書の本文", "新しい題名"]);
    expect(useDocument.getState().save).toBe("saved");
  });
});
