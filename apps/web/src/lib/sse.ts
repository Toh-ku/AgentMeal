import {
  AgentSseEventSchema,
  type AgentSseEvent,
} from "@agent-meal/protocol";

export interface SseFrame {
  id: number | null;
  event: AgentSseEvent;
}

export interface SseParseResult {
  events: AgentSseEvent[];
  frames: SseFrame[];
  errors: string[];
}

export class SseStreamParser {
  private readonly decoder = new TextDecoder("utf-8");
  private buffer = "";

  push(chunk: Uint8Array | string): SseParseResult {
    const text =
      typeof chunk === "string"
        ? chunk
        : this.decoder.decode(chunk, { stream: true });
    this.buffer += text.replace(/\r\n/g, "\n");
    return this.drain(false);
  }

  flush(): SseParseResult {
    const tail = this.decoder.decode();
    if (tail.length > 0) {
      this.buffer += tail.replace(/\r\n/g, "\n");
    }
    return this.drain(true);
  }

  private drain(flushTail: boolean): SseParseResult {
    const events: AgentSseEvent[] = [];
    const frames: SseFrame[] = [];
    const errors: string[] = [];

    let delimiterIndex = this.buffer.indexOf("\n\n");
    while (delimiterIndex !== -1) {
      const rawBlock = this.buffer.slice(0, delimiterIndex);
      this.buffer = this.buffer.slice(delimiterIndex + 2);
      this.parseBlock(rawBlock, events, frames, errors);
      delimiterIndex = this.buffer.indexOf("\n\n");
    }

    if (flushTail && this.buffer.trim().length > 0) {
      const tailBlock = this.buffer;
      this.buffer = "";
      this.parseBlock(tailBlock, events, frames, errors);
    }

    return { events, frames, errors };
  }

  private parseBlock(
    rawBlock: string,
    events: AgentSseEvent[],
    frames: SseFrame[],
    errors: string[],
  ): void {
    const lines = rawBlock.split("\n");
    const dataLines: string[] = [];
    let frameId: number | null = null;

    for (const line of lines) {
      if (line.length === 0 || line.startsWith(":")) {
        continue;
      }
      if (line.startsWith("id:")) {
        const rawId = line.slice(3).trim();
        const parsedId = Number(rawId);
        if (rawId.length > 0 && Number.isInteger(parsedId) && parsedId >= 0) {
          frameId = parsedId;
        }
        continue;
      }
      if (line.startsWith("data:")) {
        const value = line.slice(5);
        dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
      }
    }

    if (dataLines.length === 0) {
      return;
    }

    const rawJson = dataLines.join("\n").trim();
    if (rawJson.length === 0) {
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawJson);
    } catch {
      errors.push(`无法解析 SSE 事件 JSON: ${rawJson.slice(0, 120)}`);
      return;
    }

    const checked = AgentSseEventSchema.safeParse(parsedJson);
    if (!checked.success) {
      errors.push(
        `SSE 事件格式校验失败: ${checked.error.issues[0]?.message ?? "unknown"}`,
      );
      return;
    }

    events.push(checked.data);
    frames.push({ id: frameId, event: checked.data });
  }
}
