// 声の ID の検査と候補づくり（バックエンドの検査と同じ規則：ASCII の英数字・_・-、1〜64 文字、予約名は不可）。

export const VOICE_ID_MAX = 64;
export const NOTE_MAX = 200;
const RESERVED = new Set(["none", "no_ref", "no-ref", "null", "text-only"]);

/** 使えない ID ならその理由、使えるなら null。入力しながら呼ぶ。 */
export function checkVoiceId(id: string): string | null {
  if (id === "") return "声の ID を入れてください";
  const bad = Array.from(new Set(Array.from(id).filter((c) => !/[A-Za-z0-9_-]/.test(c))));
  if (bad.length) {
    return `使えない文字があります：${bad.map((c) => (c === " " ? "（空白）" : c === "　" ? "（全角空白）" : c)).join(" ")}　（半角の英数字・_・- だけ）`;
  }
  if (Array.from(id).length > VOICE_ID_MAX) return `長すぎます（${VOICE_ID_MAX} 文字まで）`;
  if (RESERVED.has(id.toLowerCase())) return `「${id}」は予約された名前なので使えません`;
  return null;
}

export const MIN_REFERENCE_SEC = 3;
export const MAX_REFERENCE_SEC = 120;

/** 参照音声の長さの目安。注意がなければ null。 */
export function referenceAdvice(sec: number | null): string | null {
  if (sec === null || !Number.isFinite(sec)) return null;
  if (sec > MAX_REFERENCE_SEC) return `参照音声は合計 ${MAX_REFERENCE_SEC} 秒まで使われます（この音声は ${Math.round(sec)} 秒あります）`;
  if (sec < MIN_REFERENCE_SEC) return "短すぎると声が安定しません（3 秒以上を目安に）";
  return null;
}

/** ブラウザーで音声ファイルの長さ（秒）を調べる。調べられなければ null。 */
export async function audioFileDuration(file: Blob): Promise<number | null> {
  try {
    const Ctx: typeof OfflineAudioContext | undefined =
      typeof OfflineAudioContext !== "undefined"
        ? OfflineAudioContext
        : (globalThis as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext;
    if (!Ctx) return null;
    const ctx = new Ctx(1, 1, 44100);
    const buf = await ctx.decodeAudioData(await file.arrayBuffer());
    return Number.isFinite(buf.duration) ? buf.duration : null;
  } catch {
    return null;
  }
}

export const NAME_MAX = 40;

/** 名前が ID の規則に合えばそのまま、合わなければ null。 */
export function idFromName(name: string): string | null {
  const n = name.trim();
  return n && !checkVoiceId(n) ? n : null;
}

/** 自動の ID：`voice_<YYYYMMDD>_<4 桁の乱数>` */
export function autoVoiceId(now: number = Date.now(), rand: () => number = Math.random): string {
  const d = new Date(now);
  const p = (n: number) => String(n).padStart(2, "0");
  return `voice_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${String(Math.floor(rand() * 10000)).padStart(4, "0")}`;
}

/** ファイル名から名前の初期値（拡張子を除く）。 */
export function nameFromFilename(filename: string): string {
  return Array.from(filename.replace(/\.[^.]*$/, "").trim()).slice(0, NAME_MAX).join("");
}

/** 表示名：`ひなた（voice_20261210_4821）`。名前がない・ID と同じなら ID だけ。 */
export function voiceLabel(v: { id: string; name?: string }): string {
  if (v.id === "none") return "none（参照音声なし。声は毎回変わる）";
  const name = (v.name ?? "").trim();
  return name && name !== v.id ? `${name}（${v.id}）` : v.id;
}

/** テイクの話者の表示。登録済みの声は `声: ひなた（voice_20261210_4821）`、それ以外は保存時のラベル。 */
export function speakerDisplay(
  take: { speaker: string; speakerSpec: { type: string; id?: string } },
  voices: { id: string; name?: string }[],
): string {
  if (take.speakerSpec.type !== "voice" || !take.speakerSpec.id) return take.speaker;
  const id = take.speakerSpec.id;
  return `声: ${voiceLabel(voices.find((v) => v.id === id) ?? { id })}`;
}
