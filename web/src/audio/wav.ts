// WAV（16 bit PCM）の書き出し。ストリームで受けたチャンクを 1 本にまとめて保存するのと、モックの音に使う。

export function encodeWav(channels: Float32Array[], sampleRate: number): Uint8Array {
  const nch = channels.length;
  const frames = nch === 0 ? 0 : channels[0]!.length;
  const dataBytes = frames * nch * 2;
  const out = new Uint8Array(44 + dataBytes);
  const v = new DataView(out.buffer);
  const str = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  str(0, "RIFF");
  v.setUint32(4, 36 + dataBytes, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, nch, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * nch * 2, true);
  v.setUint16(32, nch * 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, dataBytes, true);
  let o = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < nch; c++) {
      const s = Math.max(-1, Math.min(1, channels[c]![i]!));
      v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      o += 2;
    }
  }
  return out;
}

/** 同じ形式（チャンネル数）の波形を順につなぐ。 */
export function concatChannels(parts: Float32Array[][]): Float32Array[] {
  if (parts.length === 0) return [];
  const nch = parts[0]!.length;
  const out: Float32Array[] = [];
  for (let c = 0; c < nch; c++) {
    const total = parts.reduce((n, p) => n + (p[c]?.length ?? 0), 0);
    const ch = new Float32Array(total);
    let o = 0;
    for (const p of parts) {
      const src = p[c];
      if (!src) continue;
      ch.set(src, o);
      o += src.length;
    }
    out.push(ch);
  }
  return out;
}
