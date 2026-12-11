/** Blob をファイルとして保存する（HTTP でも動く方法）。 */
export function downloadBlob(data: BlobPart, name: string, type: string) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/** ファイル名に使えない文字を除く。空になったら fallback。 */
export function safeFileName(name: string, fallback = "document"): string {
  const s = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim().slice(0, 80);
  return s || fallback;
}
