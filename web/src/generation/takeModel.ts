import type { SpeakerSpec, TakeMeta, TakeRecord, TakeTarget } from "../api";
import { plainText, type SpecRules } from "../markup";

export type Target = "full" | "selection" | "cursor";
export type TakeSync = "synced" | "saving" | "failed";

export interface Take {
  /** サーバーの id。保存前は "l1" のような手元の id */
  id: string;
  /** 一覧の表示用。保存して id が変わっても変わらない */
  key: string;
  createdAt: number;
  target: Target;
  /** 実際に送った本文（引き継ぎを含む） */
  sent: string;
  carried: string | null;
  /** 一覧に出す冒頭（タグを除いた本文） */
  preview: string;
  speaker: string;
  speakerSpec: SpeakerSpec;
  styleCaption: string | null;
  seed: number | null;
  cfgScaleTag: number | null;
  numSteps: number | null;
  speed: number | null;
  streamed: boolean;
  duration: number | null;
  starred: boolean;
  note: string;
  /** 音声。生成した手元のものか、再生・書き出しのときに取りに行ったもの。まだなら null */
  bytes: Uint8Array | null;
  sync: TakeSync;
  syncError?: string;
}

const TO_SERVER: Record<Target, TakeTarget> = { full: "whole", selection: "selection", cursor: "sentence" };
const FROM_SERVER: Record<TakeTarget, Target> = { whole: "full", selection: "selection", sentence: "cursor" };

export function previewOf(sent: string, rules: SpecRules | null): string {
  const plain = (rules ? plainText(sent, rules) : sent).replace(/\s+/g, " ").trim();
  const chars = Array.from(plain);
  return chars.length > 24 ? chars.slice(0, 24).join("") + "…" : plain;
}

export function speakerLabelOf(sp: SpeakerSpec): string {
  if (sp.type === "voice") return `声: ${sp.id}`;
  if (sp.type === "caption") return `キャプション: ${sp.voice_caption.slice(0, 16)}`;
  return "既定の声";
}

export function takeFromRecord(r: TakeRecord, rules: SpecRules | null): Take {
  const t = Date.parse(r.created_at);
  const speaker = (r.speaker ?? { type: "default" }) as SpeakerSpec;
  return {
    id: r.id,
    key: r.id,
    createdAt: Number.isFinite(t) ? t : Date.now(),
    target: FROM_SERVER[r.target] ?? "full",
    sent: r.text,
    carried: r.carried ?? null,
    preview: previewOf(r.text, rules),
    speaker: speakerLabelOf(speaker),
    speakerSpec: speaker,
    styleCaption: r.style_caption ?? null,
    seed: r.seed ?? null,
    cfgScaleTag: r.cfg_scale_tag ?? null,
    numSteps: r.num_steps ?? null,
    speed: r.speed ?? null,
    streamed: !!r.streamed,
    duration: r.duration ?? null,
    starred: !!r.starred,
    note: r.note ?? "",
    bytes: null,
    sync: "synced",
  };
}

export function metaOfTake(t: Take): TakeMeta {
  return {
    target: TO_SERVER[t.target],
    text: t.sent,
    carried: t.carried,
    speaker: t.speakerSpec,
    style_caption: t.styleCaption,
    seed: t.seed,
    cfg_scale_tag: t.cfgScaleTag,
    num_steps: t.numSteps,
    speed: t.speed,
    streamed: t.streamed,
  };
}

/** 新しい順（createdAt の降順）に差し込む。 */
export function insertByTime(list: Take[], t: Take): Take[] {
  const i = list.findIndex((x) => x.createdAt < t.createdAt);
  return i < 0 ? [...list, t] : [...list.slice(0, i), t, ...list.slice(i)];
}

export function takeFileName(t: Take): string {
  const d = new Date(t.createdAt);
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `take_${stamp}_${t.id.slice(0, 6)}.wav`;
}
