import { plainText } from "../markup";
import { useDoc } from "../store/doc";
import { useDocument } from "../store/document";
import { useGeneration } from "../store/generation";
import { useSpec } from "../store/spec";
import { useToast } from "../store/toast";
import { downloadBlob, safeFileName } from "../util/download";

const TEXT = "text/plain;charset=utf-8";

/** 本文をテキストファイルに書き出す。withTags=false ならタグを除いた読み上げの本文だけ。 */
export function exportText(withTags: boolean) {
  const { title } = useDocument.getState();
  const text = useDoc.getState().text;
  const rules = useSpec.getState().rules;
  const body = withTags || !rules ? text : plainText(text, rules);
  downloadBlob(body, `${safeFileName(title)}${withTags ? "" : "_タグなし"}.txt`, TEXT);
}

/** 星付きのテイクの WAV を順にダウンロードする。 */
export async function exportStarred() {
  const n = await useGeneration.getState().downloadStarred();
  useToast.getState().push({ message: n > 0 ? `星付きのテイク ${n} 件を書き出しました` : "星付きのテイクがありません" });
}
