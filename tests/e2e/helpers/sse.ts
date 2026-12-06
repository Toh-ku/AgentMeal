import type { AgentSseEvent } from "@agent-meal/protocol";

export function parseSseEvents(rawBody: string): AgentSseEvent[] {
  const events: AgentSseEvent[] = [];
  const blocks = rawBody.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    const dataLines = lines
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim());
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n");
    events.push(JSON.parse(payload) as AgentSseEvent);
  }
  return events;
}
