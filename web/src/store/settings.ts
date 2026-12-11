import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { SpeakerSpec } from "../api";

export type SpeakerKind = "default" | "voice" | "caption";

/** null は「サーバーの既定に任せる」（リクエストに入れない）。 */
export interface TtsSettings {
  speakerKind: SpeakerKind;
  voiceId: string;
  voiceCaption: string;
  styleCaption: string;
  seedMode: "random" | "fixed";
  seed: number;
  cfgScaleTag: number | null;
  numSteps: number | null;
  speed: number | null;
}

interface SettingsState extends TtsSettings {
  set: (patch: Partial<TtsSettings>) => void;
}

export const useSettings = create<SettingsState>()(
  persist(
    (set) => ({
      speakerKind: "default",
      voiceId: "",
      voiceCaption: "",
      styleCaption: "",
      seedMode: "random",
      seed: 0,
      cfgScaleTag: null,
      numSteps: null,
      speed: null,
      set: (patch) => set(patch),
    }),
    { name: "irodori-annotator:tts-settings", version: 1 },
  ),
);

export function speakerOf(s: TtsSettings): SpeakerSpec {
  if (s.speakerKind === "voice" && s.voiceId) return { type: "voice", id: s.voiceId };
  if (s.speakerKind === "caption" && s.voiceCaption.trim()) return { type: "caption", voice_caption: s.voiceCaption.trim() };
  return { type: "default" };
}

export function speakerLabel(s: TtsSettings): string {
  const sp = speakerOf(s);
  if (sp.type === "voice") return `声: ${sp.id}`;
  if (sp.type === "caption") return `キャプション: ${sp.voice_caption.slice(0, 16)}`;
  return "既定の声";
}
