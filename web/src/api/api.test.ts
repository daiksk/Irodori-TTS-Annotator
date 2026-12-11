import { describe, expect, it } from "vitest";
import { encodeWav, concatChannels } from "../audio/wav";
import { SseParser } from "./sse";

describe("SseParser", () => {
  it("チャンクの切れ目がどこでも同じ結果になる", () => {
    const src = 'event: audio_chunk\ndata: {"index":0}\n\nevent: done\ndata: {}\n\n';
    for (let cut = 0; cut <= src.length; cut++) {
      const p = new SseParser();
      const evs = [...p.push(src.slice(0, cut)), ...p.push(src.slice(cut)), ...p.flush()];
      expect(evs).toEqual([
        { event: "audio_chunk", data: '{"index":0}' },
        { event: "done", data: "{}" },
      ]);
    }
  });
  it("CRLF、コメント、複数行の data", () => {
    const p = new SseParser();
    expect(p.push(": ping\r\n\r\ndata: a\r\ndata: b\r\n\r\n")).toEqual([{ event: "message", data: "a\nb" }]);
  });
  it("空行で終わらない最後のイベントは flush で返る", () => {
    const p = new SseParser();
    expect(p.push("event: done\ndata: {}")).toEqual([]);
    expect(p.flush()).toEqual([{ event: "done", data: "{}" }]);
  });
});

describe("wav", () => {
  it("ヘッダーとサイズ", () => {
    const wav = encodeWav([new Float32Array([0, 1, -1, 0.5])], 24000);
    const v = new DataView(wav.buffer);
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe("WAVE");
    expect(wav.length).toBe(44 + 8);
    expect(v.getUint32(24, true)).toBe(24000);
    expect(v.getInt16(46, true)).toBe(32767);
    expect(v.getInt16(48, true)).toBe(-32768);
  });
  it("波形をつなぐ", () => {
    const out = concatChannels([[new Float32Array([1, 2])], [new Float32Array([3])]]);
    expect(Array.from(out[0]!)).toEqual([1, 2, 3]);
  });
});
