import { create } from "zustand";

// 新しい文書の本文（独自の例。話し方・音・区間タグ・強調を一通り含む）。
export const INITIAL_TEXT = `[calm narration]駅までの坂道には、春になると桜の花びらが積もる。[quick inhale]その景色を見るたびに、私は少しだけ立ち止まる。

<soft>[gentle, warm]よく頑張ったね。[soft breathy sigh]今日はもう、ゆっくり休んで。</soft>

[bright and energetic]聞いて聞いて、<emphasis>やっと</emphasis>合格したんだ!`;

export interface DiagCounts {
  error: number;
  warning: number;
  info: number;
}

export type TokenCountState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ok"; tokens: number; limit: number }
  | { status: "unavailable" };

interface DocState {
  text: string;
  sel: { from: number; to: number; head: number };
  diag: DiagCounts;
  tokens: TokenCountState;
  setDoc: (text: string, sel: { from: number; to: number; head: number }) => void;
  setSel: (sel: { from: number; to: number; head: number }) => void;
  setDiag: (d: DiagCounts) => void;
  setTokens: (t: TokenCountState) => void;
}

export const useDoc = create<DocState>((set) => ({
  text: "",
  sel: { from: 0, to: 0, head: 0 },
  diag: { error: 0, warning: 0, info: 0 },
  tokens: { status: "idle" },
  setDoc: (text, sel) => set({ text, sel }),
  setSel: (sel) => set({ sel }),
  setDiag: (diag) => set({ diag }),
  setTokens: (tokens) => set({ tokens }),
}));
