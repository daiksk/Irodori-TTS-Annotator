// text/event-stream の逐次パーサー。チャンクの切れ目がどこでも正しく読む。

export interface SseEvent {
  event: string;
  data: string;
}

export class SseParser {
  private buf = "";

  /** 受け取った文字列を足し、完結したイベントを返す。 */
  push(chunk: string): SseEvent[] {
    this.buf += chunk;
    const out: SseEvent[] = [];
    for (;;) {
      const m = /\r\n\r\n|\n\n|\r\r/.exec(this.buf);
      if (!m) break;
      const block = this.buf.slice(0, m.index);
      this.buf = this.buf.slice(m.index + m[0].length);
      const ev = parseBlock(block);
      if (ev) out.push(ev);
    }
    return out;
  }

  /** 末尾に残った（空行で終わらない）イベントを返す。 */
  flush(): SseEvent[] {
    const rest = this.buf;
    this.buf = "";
    const ev = rest.trim() ? parseBlock(rest) : null;
    return ev ? [ev] : [];
  }
}

function parseBlock(block: string): SseEvent | null {
  let event = "message";
  const data: string[] = [];
  let any = false;
  for (const line of block.split(/\r\n|\n|\r/)) {
    if (line === "" || line.startsWith(":")) continue;
    const i = line.indexOf(":");
    const field = i < 0 ? line : line.slice(0, i);
    let value = i < 0 ? "" : line.slice(i + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") {
      data.push(value);
      any = true;
    }
  }
  return any ? { event, data: data.join("\n") } : null;
}
