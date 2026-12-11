import { create } from "zustand";
import { ApiError, api, type DocsApi, type DocumentFull, type DocumentSummary } from "../api";
import { INITIAL_TEXT, useDoc } from "./doc";
import { applySettings, collectSettings } from "./docSettings";
import { readItem, removeItem, writeItem } from "./storage";
import { useAutotag } from "./autotag";
import { useSettings } from "./settings";

// 文書（本文・題名・設定）の読み込みと自動保存。
// 本文と設定を変えて 1 秒後に PUT する（base_revision つき）。届かないあいだは localStorage に退避し、届いたら保存する。
// 409（別のタブが先に保存）のときは止めて、向こうの版を読み込むか、こちらの版で上書きするかを選ばせる。

export const SAVE_DELAY = 1000;
export const DRAFT_DELAY = 300;
export const RETRY_DELAY = 5000;

export const KEY_LAST = "irodori-annotator:last-doc";
/** 以前の版が本文だけを入れていたキー。サーバーに文書がないときの移行元、サーバーに届かないときの退避先を兼ねる。 */
export const KEY_LEGACY = "irodori-annotator:doc";
export const draftKey = (id: string) => `irodori-annotator:draft:${id}`;

export type SaveState = "saved" | "saving" | "dirty" | "offline" | "conflict" | "error";

let docsApi: DocsApi = api;
export function setDocsApi(a: DocsApi) {
  docsApi = a;
}
export function getDocsApi(): DocsApi {
  return docsApi;
}

export type Startup = { kind: "open"; id: string } | { kind: "create"; text: string; migrated: boolean };

/** 起動時にどの文書を開くか。前回の文書 → 最新の文書 → 以前の本文の移行 → 新規（見本の本文）。 */
export function chooseStartup(list: DocumentSummary[], lastId: string | null, legacyText: string | null): Startup {
  if (lastId && list.some((d) => d.id === lastId)) return { kind: "open", id: lastId };
  if (list.length > 0) {
    const newest = [...list].sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0))[0]!;
    return { kind: "open", id: newest.id };
  }
  if (legacyText !== null) return { kind: "create", text: legacyText, migrated: true };
  return { kind: "create", text: INITIAL_TEXT, migrated: false };
}

interface Draft {
  base_revision: number;
  title: string;
  text: string;
  settings: Record<string, unknown>;
}

interface DocumentState {
  boot: "idle" | "loading" | "ready";
  /** サーバーに届かず、まだ文書を作れていないあいだは null（ローカルだけで編集している） */
  docId: string | null;
  title: string;
  revision: number;
  /** 文書を読み込み直すたびに増える。エディターはこれで作り直す */
  epoch: number;
  save: SaveState;
  saveError: string | null;
  conflict: DocumentFull | null;
  init: () => Promise<void>;
  /** 本文・題名・設定が変わった */
  touch: () => void;
  setTitle: (t: string) => void;
  flush: () => Promise<void>;
  createNew: () => Promise<void>;
  open: (id: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
  loadTheirs: () => void;
  overwriteMine: () => Promise<void>;
}

let version = 0;
let applying = false;
let inflight: Promise<void> | null = null;
let initPromise: Promise<void> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let draftTimer: ReturnType<typeof setTimeout> | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let listenersInstalled = false;

function clearTimers() {
  clearTimeout(saveTimer);
  clearTimeout(draftTimer);
  clearTimeout(retryTimer);
}

function readDraft(id: string): Draft | null {
  const raw = readItem(draftKey(id));
  if (!raw) return null;
  try {
    const d = JSON.parse(raw) as Draft;
    return typeof d.text === "string" && typeof d.base_revision === "number" ? d : null;
  } catch {
    return null;
  }
}

function writeDraftNow() {
  const s = useDocument.getState();
  if (s.boot !== "ready") return;
  const text = useDoc.getState().text;
  if (s.docId === null) {
    writeItem(KEY_LEGACY, text);
    return;
  }
  const d: Draft = { base_revision: s.revision, title: s.title, text, settings: collectSettings() };
  writeItem(draftKey(s.docId), JSON.stringify(d));
}

function isOfflineError(e: unknown): boolean {
  if (e instanceof ApiError) return e.status === 0 || e.status >= 500;
  return true;
}

export const useDocument = create<DocumentState>((set, get) => {
  /** 文書を画面に載せる。エディターは epoch の変化で作り直される。 */
  function present(doc: DocumentFull, over?: { text?: string; title?: string; revision?: number; settings?: Record<string, unknown> }) {
    useAutotag.getState().dismiss();
    applying = true;
    try {
      useDoc.getState().setDoc(over?.text ?? doc.text, { from: 0, to: 0, head: 0 });
      applySettings(over?.settings ?? doc.settings);
    } finally {
      applying = false;
    }
    clearTimers();
    version++;
    set((s) => ({
      docId: doc.id,
      title: over?.title ?? doc.title,
      revision: over?.revision ?? doc.revision,
      epoch: s.epoch + 1,
      save: "saved",
      saveError: null,
      conflict: null,
    }));
    writeItem(KEY_LAST, doc.id);
  }

  /** 前回の保存が済んでいない退避があれば、本文に戻して保存し直す。 */
  function presentWithDraft(doc: DocumentFull) {
    const d = readDraft(doc.id);
    if (d && d.base_revision <= doc.revision && (d.text !== doc.text || d.title !== doc.title)) {
      present(doc, { text: d.text, title: d.title, revision: d.base_revision, settings: d.settings });
      get().touch(); // base_revision が古ければ 409 になり、衝突の選択肢が出る
    } else {
      if (d) removeItem(draftKey(doc.id));
      present(doc);
    }
  }

  function schedule(delay = SAVE_DELAY) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => void get().flush(), delay);
  }

  async function settle() {
    if (inflight) await inflight;
    const st = get().save;
    if (st === "dirty" || st === "error") await get().flush();
  }

  /**
   * 別の文書に移る処理。サーバーとのやりとりの間に編集があったら、それを今の文書に保存し直してから切り替える
   * （切り替えで捨ててしまわない）。
   */
  async function switchTo<T>(fetchNext: () => Promise<T>, show: (next: T) => void) {
    for (let i = 0; ; i++) {
      await settle();
      const v = version;
      const next = await fetchNext();
      if (v === version || i >= 3) {
        show(next);
        return;
      }
    }
  }

  function fail(e: unknown) {
    if (e instanceof ApiError && e.status === 409 && e.current) {
      set({ save: "conflict", conflict: e.current });
      return;
    }
    if (isOfflineError(e)) {
      set({ save: "offline", saveError: null });
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => void reconnect(), RETRY_DELAY);
      return;
    }
    set({ save: "error", saveError: e instanceof Error ? e.message : String(e) });
  }

  /** 届かなかったあとの再試行。起動時に文書を作れなかった（ローカルだけの）状態で何も編集していなければ、読み込み直す。 */
  async function reconnect() {
    const s = get();
    if (s.save !== "offline") return;
    if (s.docId === null && version === 0) {
      initPromise = null;
      set({ boot: "idle" });
      await get().init();
      return;
    }
    await get().flush();
  }

  return {
    boot: "idle",
    docId: null,
    title: "無題",
    revision: 0,
    epoch: 0,
    save: "saved",
    saveError: null,
    conflict: null,

    init() {
      if (initPromise) return initPromise;
      initPromise = (async () => {
        set({ boot: "loading" });
        installListeners();
        try {
          const list = await docsApi.listDocuments();
          const choice = chooseStartup(list, readItem(KEY_LAST), readItem(KEY_LEGACY));
          if (choice.kind === "open") {
            const doc = await docsApi.getDocument(choice.id);
            set({ boot: "ready" });
            presentWithDraft(doc);
          } else {
            const doc = await docsApi.createDocument({ title: "無題", text: choice.text, settings: collectSettings() });
            if (choice.migrated) removeItem(KEY_LEGACY);
            set({ boot: "ready" });
            present(doc);
          }
        } catch (e) {
          // サーバーに届かない。ローカルの退避で編集を続け、届いたら保存する。
          const text = readItem(KEY_LEGACY) ?? INITIAL_TEXT;
          applying = true;
          useDoc.getState().setDoc(text, { from: 0, to: 0, head: 0 });
          applying = false;
          set((s) => ({ boot: "ready", docId: null, title: "無題", revision: 0, epoch: s.epoch + 1 }));
          fail(e);
        }
      })();
      return initPromise;
    },

    touch() {
      if (applying || get().boot !== "ready") return;
      version++;
      const st = get().save;
      if (st === "saved" || st === "error") set({ save: "dirty", saveError: null });
      clearTimeout(draftTimer);
      draftTimer = setTimeout(writeDraftNow, DRAFT_DELAY);
      if (st !== "conflict") schedule();
    },

    setTitle(t) {
      const title = t.trim() || "無題";
      if (title === get().title) return;
      set({ title });
      get().touch();
    },

    async flush() {
      clearTimeout(saveTimer);
      clearTimeout(draftTimer);
      clearTimeout(retryTimer);
      if (get().boot !== "ready" || get().save === "conflict") return;
      if (inflight) return inflight;
      const v = version;
      const st = get();
      const snap = { title: st.title, text: useDoc.getState().text, settings: collectSettings() };
      writeDraftNow();
      set({ save: "saving", saveError: null });
      inflight = (async () => {
        try {
          let doc: DocumentFull;
          if (st.docId === null) {
            doc = await docsApi.createDocument(snap);
            set({ docId: doc.id });
            writeItem(KEY_LAST, doc.id);
            removeItem(KEY_LEGACY);
          } else {
            doc = await docsApi.putDocument(st.docId, { ...snap, base_revision: st.revision });
          }
          set({ revision: doc.revision });
          if (version === v) {
            set({ save: "saved" });
            removeItem(draftKey(doc.id));
          } else {
            set({ save: "dirty" });
            writeDraftNow();
            schedule(DRAFT_DELAY);
          }
        } catch (e) {
          fail(e);
        } finally {
          inflight = null;
        }
      })();
      return inflight;
    },

    async createNew() {
      let created: DocumentFull | null = null;
      await switchTo(
        async () => created ?? (created = await docsApi.createDocument({ title: "無題", text: "", settings: collectSettings() })),
        present,
      );
    },

    async open(id) {
      if (id === get().docId) return;
      await switchTo(() => docsApi.getDocument(id), presentWithDraft);
    },

    async remove(id) {
      const current = id === get().docId;
      if (current) {
        clearTimers();
        if (inflight) await inflight;
      }
      await docsApi.deleteDocument(id);
      removeItem(draftKey(id));
      if (!current) return;
      const list = await docsApi.listDocuments();
      const next = chooseStartup(list, null, null);
      if (next.kind === "open") {
        presentWithDraft(await docsApi.getDocument(next.id));
      } else {
        present(await docsApi.createDocument({ title: "無題", text: "", settings: collectSettings() }));
      }
    },

    loadTheirs() {
      const c = get().conflict;
      if (!c) return;
      removeItem(draftKey(c.id));
      present(c);
    },

    async overwriteMine() {
      const c = get().conflict;
      if (!c) return;
      set({ revision: c.revision, conflict: null, save: "dirty" });
      await get().flush();
    },
  };
});

function installListeners() {
  if (listenersInstalled) return;
  listenersInstalled = true;
  useSettings.subscribe(() => useDocument.getState().touch());
  useAutotag.subscribe((s, p) => {
    if (s.options !== p.options) useDocument.getState().touch();
  });
  if (typeof window !== "undefined") {
    window.addEventListener("online", () => {
      if (useDocument.getState().save === "offline") void useDocument.getState().flush();
    });
    window.addEventListener("beforeunload", () => {
      const st = useDocument.getState().save;
      if (st === "dirty" || st === "offline" || st === "saving" || st === "error") writeDraftNow();
    });
  }
}

/** テスト用：モジュール内の状態を初期に戻す。 */
export function resetDocumentForTests() {
  clearTimers();
  version = 0;
  applying = false;
  inflight = null;
  initPromise = null;
  useDocument.setState({ boot: "idle", docId: null, title: "無題", revision: 0, epoch: 0, save: "saved", saveError: null, conflict: null });
}
