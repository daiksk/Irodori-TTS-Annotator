import type { AutotagOptions } from "./autotag";
import { useAutotag } from "./autotag";
import { useSettings, type SpeakerKind, type TtsSettings } from "./settings";

// 文書の settings（サーバーは中身を解釈しない JSON）と、画面の設定の相互変換。
// { tts: 生成設定, autotag: 自動タグ付けのオプション }

const SPEAKER_KINDS: SpeakerKind[] = ["default", "voice", "caption"];
const nullableNumber = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function collectSettings(): Record<string, unknown> {
  const s = useSettings.getState();
  const tts: TtsSettings = {
    speakerKind: s.speakerKind,
    voiceId: s.voiceId,
    voiceCaption: s.voiceCaption,
    styleCaption: s.styleCaption,
    seedMode: s.seedMode,
    seed: s.seed,
    cfgScaleTag: s.cfgScaleTag,
    numSteps: s.numSteps,
    speed: s.speed,
  };
  return { tts, autotag: { ...useAutotag.getState().options } };
}

/** 文書の settings を画面に反映する。知らないキーや型の違う値は無視する。 */
export function applySettings(raw: unknown) {
  if (!raw || typeof raw !== "object") return;
  const o = raw as { tts?: Record<string, unknown>; autotag?: Record<string, unknown> };
  if (o.tts && typeof o.tts === "object") {
    const t = o.tts;
    const patch: Partial<TtsSettings> = {};
    if (SPEAKER_KINDS.includes(t.speakerKind as SpeakerKind)) patch.speakerKind = t.speakerKind as SpeakerKind;
    if (typeof t.voiceId === "string") patch.voiceId = t.voiceId;
    if (typeof t.voiceCaption === "string") patch.voiceCaption = t.voiceCaption;
    if (typeof t.styleCaption === "string") patch.styleCaption = t.styleCaption;
    if (t.seedMode === "random" || t.seedMode === "fixed") patch.seedMode = t.seedMode;
    if (typeof t.seed === "number" && Number.isFinite(t.seed)) patch.seed = t.seed;
    for (const k of ["cfgScaleTag", "numSteps", "speed"] as const) if (k in t) patch[k] = nullableNumber(t[k]);
    useSettings.getState().set(patch);
  }
  if (o.autotag && typeof o.autotag === "object") {
    const a = o.autotag;
    const patch: Partial<AutotagOptions> = {};
    if (a.existing === "keep" || a.existing === "replace") patch.existing = a.existing;
    if (a.density === "low" || a.density === "normal" || a.density === "high") patch.density = a.density;
    if (a.use === "narration" || a.use === "conversation" || a.use === "acting" || a.use === "intimate") patch.use = a.use;
    useAutotag.getState().setOptions(patch);
  }
}
