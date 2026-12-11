import { ApiError } from "../api";

/** チャンクが失敗した理由（docs/api.md の code ごと）を、何が起きたか・どうするかが分かる日本語にする。 */
export function chunkErrorMessage(code: string, message?: string): string {
  switch (code) {
    case "text_changed":
      return "AI が本文を書き換えたため、結果を捨てました。やり直すと直ることがあります。";
    case "invalid_tags":
      return "AI が返したタグの書式が正しくなかったため、結果を捨てました。";
    case "existing_lost":
      return "AI が既存のタグを消してしまったため、結果を捨てました。";
    case "llm_refusal":
      return "AI にこの部分を断られました。表現が原因のことがあります。";
    case "llm_length":
      return "AI の応答が長すぎて途中で切れました。範囲を狭めてやり直してください。";
    case "llm_error":
      return `AI を呼べませんでした${message ? `：${message}` : ""}`;
    case "llm_unconfigured":
      return "LLM の API キーが設定されていません（環境変数 META_API_KEY）。";
    case "edited":
      return "確認の前にこの部分の本文を編集したため、結果を適用できません。";
    default:
      return message || `失敗しました（${code}）`;
  }
}

/** 全体が始められなかったときの文言。 */
export function startErrorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    switch (e.code) {
      case "llm_unconfigured":
        return "LLM の API キーが設定されていません（環境変数 META_API_KEY）。";
      case "network":
        return e.message;
      case "stream_closed":
        return e.message;
      default:
        return chunkErrorMessage(e.code, e.message);
    }
  }
  return e instanceof Error ? e.message : String(e);
}
