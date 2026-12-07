import type { WorkingContext } from "@agent-meal/protocol";
import { redactString } from "../security/redact.js";

export const DEFAULT_CONVERSATION_TITLE = "今天吃什么";

const MAX_AUTO_TITLE_LENGTH = 24;
const LEADING_FILLER_RE =
  /^(?:你好|您好|哈喽|嗨|请问一下|请问|麻烦|帮我看看|帮我想想|帮我|帮忙|我想问一下|我想问)[，,、:：\s]*/;
const TRAILING_PUNCT_RE = /[？?！!。.,，、；;：:\s]+$/;
const CLAUSE_BREAK_RE = /[？?！!。.,，；;]/;
const GENERIC_QUERY_RE =
  /^(?:今天吃什么|今晚吃什么|中午吃什么|早上吃什么|吃什么|推荐一下|推荐个菜|有什么推荐)$/;

function cleanLeadingFiller(text: string): string {
  let current = text;
  for (let i = 0; i < 2; i += 1) {
    const next = current.replace(LEADING_FILLER_RE, "").trim();
    if (next.length >= 4 && next !== current) {
      current = next;
    } else {
      break;
    }
  }
  return current;
}

function truncateCleanly(text: string, maxLength = MAX_AUTO_TITLE_LENGTH): string {
  if (text.length <= maxLength) {
    return text;
  }

  let bestBreak = -1;
  for (let i = 10; i <= maxLength; i += 1) {
    const ch = text[i];
    if (ch && CLAUSE_BREAK_RE.test(ch)) {
      bestBreak = i;
    }
  }

  if (bestBreak >= 10) {
    return text.slice(0, bestBreak).replace(TRAILING_PUNCT_RE, "").trim();
  }

  return `${text.slice(0, maxLength - 1).replace(TRAILING_PUNCT_RE, "").trim()}…`;
}

function pickWorkingContextHighlight(
  workingContext?: WorkingContext,
): string | null {
  if (!workingContext) return null;

  const selectedCandidate = workingContext.candidates.find(
    (c) => c.status === "selected",
  );
  if (selectedCandidate?.title.trim()) {
    return selectedCandidate.title.trim();
  }

  const proposedCandidate = workingContext.candidates.find(
    (c) => c.status === "proposed",
  );
  if (proposedCandidate?.title.trim()) {
    return proposedCandidate.title.trim();
  }

  if (workingContext.prioritizeIngredients.length > 0) {
    return workingContext.prioritizeIngredients.slice(0, 2).join("、");
  }

  if (workingContext.cravings.length > 0) {
    return workingContext.cravings.slice(0, 2).join("、");
  }

  return null;
}

export function deriveConversationTitle(params: {
  currentTitle: string;
  userMessage: string;
  workingContext?: WorkingContext;
}): string {
  if (params.currentTitle.trim() !== DEFAULT_CONVERSATION_TITLE) {
    return params.currentTitle;
  }

  const normalized = redactString(params.userMessage)
    .replace(/\s+/g, " ")
    .trim();
  const stripped = cleanLeadingFiller(normalized)
    .replace(TRAILING_PUNCT_RE, "")
    .trim();

  if (!stripped) {
    return DEFAULT_CONVERSATION_TITLE;
  }

  if (GENERIC_QUERY_RE.test(stripped)) {
    const highlight = pickWorkingContextHighlight(params.workingContext);
    if (highlight) {
      return truncateCleanly(`${stripped} · ${redactString(highlight)}`);
    }
    return stripped;
  }

  return truncateCleanly(stripped) || DEFAULT_CONVERSATION_TITLE;
}
