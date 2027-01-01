import type { Message } from "@agent-meal/protocol";

const STRUCTURAL_CHAR_CODES = new Uint8Array(128);
for (const ch of "{}[]\":,;()<>|/") {
  STRUCTURAL_CHAR_CODES[ch.charCodeAt(0)] = 1;
}

/**
 * Lightweight zero-dependency token estimator calibrated for mixed CJK,
 * English prose, and structured JSON tool payloads (Q03):
 * - CJK ideographs: 1.2 tokens/char (safe upper bound across DeepSeek & cl100k BPE)
 * - CJK punctuation & full-width symbols: 1.0 tokens/char
 * - ASCII digits & JSON structural punctuation: 0.5 tokens/char
 * - Other ASCII / whitespace: 0.28 tokens/char
 */
export function estimateTokens(text: string): number {
  const len = text.length;
  if (len === 0) return 0;

  let score = 0;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x3400 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff)
    ) {
      score += 1.2;
    } else if (
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      score += 1.0;
    } else if (
      (code >= 0x30 && code <= 0x39) ||
      (code < 128 && STRUCTURAL_CHAR_CODES[code] === 1)
    ) {
      score += 0.5;
    } else {
      score += 0.28;
    }
  }

  return Math.ceil(score);
}

export function estimateMessageTokens(message: Message): number {
  const baseOverhead = 8;
  const toolOverhead = message.toolName
    ? estimateTokens(message.toolName) + 4
    : 0;
  return baseOverhead + toolOverhead + estimateTokens(message.content);
}

export function estimateMessagesTokens(messages: readonly Message[]): number {
  let total = 0;
  for (const msg of messages) {
    total += estimateMessageTokens(msg);
  }
  return total;
}
