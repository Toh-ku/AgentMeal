import type { Message } from "@agent-meal/protocol";

const CJK_CHAR_REGEX = /[\u3400-\u9fff\uf900-\ufaff]/g;

export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjkMatches = text.match(CJK_CHAR_REGEX);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkCount = Math.max(0, text.length - cjkCount);
  return Math.ceil(cjkCount * 1.5 + nonCjkCount * 0.28);
}

export function estimateMessageTokens(message: Message): number {
  const baseOverhead = 8;
  const toolOverhead = message.toolName ? estimateTokens(message.toolName) + 4 : 0;
  return baseOverhead + toolOverhead + estimateTokens(message.content);
}

export function estimateMessagesTokens(messages: readonly Message[]): number {
  let total = 0;
  for (const msg of messages) {
    total += estimateMessageTokens(msg);
  }
  return total;
}
