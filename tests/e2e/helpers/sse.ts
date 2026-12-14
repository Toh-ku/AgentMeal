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

export function countToolResultsAfterLastUser(
  messages: ReadonlyArray<{ role?: string }>,
): number {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  return messages
    .slice(lastUserIdx + 1)
    .filter((m) => m.role === "toolResult").length;
}
