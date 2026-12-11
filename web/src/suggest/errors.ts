import { ApiError } from "../api";

/** compose の LLM エラーを、種類ごとに分かりやすい日本語にする。 */
export function composeErrorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    switch (e.code) {
      case "llm_refusal":
        return "この内容は LLM に断られました。表現を変えて試してください。";
      case "llm_length":
        return "LLM の応答が長すぎて途中で切れました。指示を短くして試してください。";
      case "llm_unconfigured":
        return "LLM の API キーが設定されていません（環境変数 META_API_KEY）。";
      case "llm_error":
        return `LLM を呼べませんでした：${e.message}`;
      case "network":
        return e.message;
      default:
        return e.message;
    }
  }
  return e instanceof Error ? e.message : String(e);
}
