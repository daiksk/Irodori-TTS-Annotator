import { create } from "zustand";
import { persist } from "zustand/middleware";

interface UiState {
  hideTags: boolean;
  tab: "generate" | "suggest";
  setHideTags: (v: boolean) => void;
  setTab: (t: "generate" | "suggest") => void;
}

export const useUi = create<UiState>()(
  persist(
    (set) => ({
      hideTags: false,
      tab: "generate",
      setHideTags: (hideTags) => set({ hideTags }),
      setTab: (tab) => set({ tab }),
    }),
    { name: "irodori-annotator:ui", version: 1 },
  ),
);
