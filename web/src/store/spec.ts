import { create } from "zustand";
import { api, type ScopedTagSpec } from "../api";
import { Dictionary, dictionaryFromColumns } from "../dictionary";
import { rulesFromSpec, type SpecRules } from "../markup";

interface SpecState {
  status: "idle" | "loading" | "ready" | "error";
  error: string | null;
  rules: SpecRules | null;
  scoped: ScopedTagSpec[];
  limits: { inputChars: number; textTokens: number };
  dict: Dictionary | null;
  dictStatus: "idle" | "loading" | "ready" | "error";
  load: () => Promise<void>;
}

export const useSpec = create<SpecState>((set, get) => ({
  status: "idle",
  error: null,
  rules: null,
  scoped: [],
  limits: { inputChars: 4096, textTokens: 1024 },
  dict: null,
  dictStatus: "idle",

  async load() {
    if (get().status === "loading") return;
    set({ status: "loading", error: null });
    try {
      const spec = await api.getSpec();
      const rules = rulesFromSpec(spec);
      set({
        status: "ready",
        rules,
        scoped: spec.scoped_tags,
        limits: { inputChars: spec.limits.input_chars, textTokens: spec.limits.text_tokens },
      });
    } catch (e) {
      set({ status: "error", error: e instanceof Error ? e.message : String(e) });
      return;
    }
    // 辞書は大きい。エディターは先に使えるようにして、届いたら補完・検査に足す。
    set({ dictStatus: "loading" });
    try {
      set({ dict: dictionaryFromColumns(await api.getDescriptions()), dictStatus: "ready" });
    } catch {
      set({ dictStatus: "error" });
    }
  },
}));
