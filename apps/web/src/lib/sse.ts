import {
  AgentSseEventSchema,
  type AgentSseEvent,
} from "@agent-meal/protocol";

export interface SseParseResult {
  events: AgentSseEvent[];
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
    const errors: string[] = [];

    let delimiterIndex = this.buffer.indexOf("\n\n");
    while (delimiterIndex !== -1) {
      const rawBlock = this.buffer.slice(0, delimiterIndex);
      this.buffer = this.buffer.slice(delimiterIndex + 2);
      this.parseBlock(rawBlock, events, errors);
      delimiterIndex = this.buffer.indexOf("\n\n");
    }

    if (flushTail && this.buffer.trim().length > 0) {
      const tailBlock = this.buffer;
      this.buffer = "";
      this.parseBlock(tailBlock, events, errors);
    }

    return { events, errors };
  }

  private parseBlock(
    rawBlock: string,
    events: AgentSseEvent[],
    errors: string[],
  ): void {
    const lines = rawBlock.split("\n");
    const dataLines: string[] = [];

    for (const line of lines) {
      if (line.length === 0 || line.startsWith(":")) {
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
  }
}
