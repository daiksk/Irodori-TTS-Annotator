import { concatChannels, encodeWav } from "./wav";

// Web Audio での再生。ストリームのチャンクは decode → 前のチャンクの終わりに合わせて予約し、隙間なくつなぐ。

export class AudioPlayer {
  private ctx: AudioContext | null = null;
  private sources = new Set<AudioBufferSourceNode>();
  private nextTime = 0;
  private pending = 0;
  private streaming = false;
  private chain: Promise<unknown> = Promise.resolve();
  private generation = 0;
  private listeners = new Set<(playing: boolean) => void>();
  private last = false;
  /** playBuffer で鳴らしている音の、再生位置を求めるための記録 */
  private clock: { startCtx: number; offset: number; duration: number } | null = null;

  get playing(): boolean {
    return this.sources.size > 0 || this.pending > 0 || this.streaming;
  }

  subscribe(fn: (playing: boolean) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify() {
    const p = this.playing;
    if (p === this.last) return;
    this.last = p;
    for (const fn of this.listeners) fn(p);
  }

  private context(): AudioContext {
    if (!this.ctx) this.ctx = new AudioContext();
    if (this.ctx.state === "suspended") void this.ctx.resume();
    return this.ctx;
  }

  async decode(bytes: Uint8Array): Promise<AudioBuffer> {
    // decodeAudioData は渡した ArrayBuffer を使い切るので、複製を渡す。
    return this.context().decodeAudioData(bytes.slice().buffer);
  }

  private schedule(buf: AudioBuffer) {
    const ctx = this.context();
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    const when = Math.max(ctx.currentTime + 0.03, this.nextTime);
    src.start(when);
    this.nextTime = when + buf.duration;
    this.sources.add(src);
    src.onended = () => {
      this.sources.delete(src);
      this.notify();
    };
  }

  /** 新しい再生を始める（前の再生は止める）。ストリームを流すときは endStream までを 1 つの再生とする。 */
  begin(streaming: boolean) {
    this.stop();
    this.streaming = streaming;
    this.nextTime = 0;
    this.notify();
  }

  endStream() {
    this.streaming = false;
    this.notify();
  }

  /** 復号済みの音を offset 秒目から鳴らす（前の再生は止める）。聞き比べで、同じ位置から続けるために使う。 */
  playBuffer(buf: AudioBuffer, offset = 0) {
    this.begin(false);
    const ctx = this.context();
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    const off = Math.min(Math.max(0, offset), Math.max(0, buf.duration - 0.01));
    const when = ctx.currentTime + 0.02;
    src.start(when, off);
    this.clock = { startCtx: when, offset: off, duration: buf.duration };
    this.sources.add(src);
    src.onended = () => {
      this.sources.delete(src);
      this.notify();
    };
    this.notify();
  }

  /** playBuffer で鳴らしている音の、いまの再生位置（秒）。鳴っていなければ null。 */
  position(): number | null {
    if (!this.clock || this.sources.size === 0 || !this.ctx) return null;
    const t = this.clock.offset + Math.max(0, this.ctx.currentTime - this.clock.startCtx);
    return Math.min(t, this.clock.duration);
  }

  /** 復号してキューの末尾に足す。復号は到着順に直列で行う。 */
  enqueue(bytes: Uint8Array): Promise<AudioBuffer> {
    const gen = this.generation;
    this.pending++;
    this.notify();
    const job = this.chain.then(async () => {
      try {
        const buf = await this.decode(bytes);
        if (gen === this.generation) this.schedule(buf);
        return buf;
      } finally {
        this.pending--;
        this.notify();
      }
    });
    this.chain = job.catch(() => undefined);
    return job;
  }

  stop() {
    this.generation++;
    for (const s of this.sources) {
      s.onended = null;
      try {
        s.stop();
      } catch {
        // すでに止まっている
      }
      s.disconnect();
    }
    this.sources.clear();
    this.clock = null;
    this.streaming = false;
    this.nextTime = 0;
    this.notify();
  }
}

export const player = new AudioPlayer();

export function bufferChannels(buf: AudioBuffer): Float32Array[] {
  const out: Float32Array[] = [];
  for (let c = 0; c < buf.numberOfChannels; c++) out.push(buf.getChannelData(c).slice());
  return out;
}

/** 復号済みのチャンクを 1 本の WAV にする。 */
export function mergeBuffers(bufs: AudioBuffer[]): { bytes: Uint8Array; duration: number } | null {
  if (bufs.length === 0) return null;
  const rate = bufs[0]!.sampleRate;
  const channels = concatChannels(bufs.map(bufferChannels));
  return { bytes: encodeWav(channels, rate), duration: (channels[0]?.length ?? 0) / rate };
}
