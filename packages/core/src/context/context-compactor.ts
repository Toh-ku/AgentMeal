import {
  ContextCompactionResultSchema,
  type ContextSummary,
  type Message,
  type WorkingContext,
} from "@agent-meal/protocol";
import type {
  AuditRepository,
  Clock,
  ContextSummarizer,
  ConversationRepository,
  IdGenerator,
} from "../ports/index.js";
import { redact, redactString } from "../security/redact.js";
import { estimateMessagesTokens } from "./token-estimator.js";

export interface CompactionConfig {
  triggerMessageCount: number;
  triggerTokenThreshold: number;
  keepRecentMessages: number;
}

export const DEFAULT_COMPACTION_CONFIG: CompactionConfig = {
  triggerMessageCount: 16,
  triggerTokenThreshold: 4500,
  keepRecentMessages: 8,
};

export class ContextCompactor {
  private readonly config: CompactionConfig;

  constructor(
    private readonly conversations: ConversationRepository,
    private readonly audit: AuditRepository,
    private readonly summarizer: ContextSummarizer,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    config?: Partial<CompactionConfig>,
  ) {
    this.config = { ...DEFAULT_COMPACTION_CONFIG, ...config };
  }

  async maybeCompact(params: {
    conversationId: string;
    workingContext: WorkingContext;
  }): Promise<{ compacted: boolean; summary: ContextSummary | null }> {
    const allMessages = this.conversations.listMessages(params.conversationId);
    const previousSummary = this.conversations.getLatestContextSummary(
      params.conversationId,
    );

    let uncovered: Message[] = allMessages;
    if (previousSummary) {
      const idx = allMessages.findIndex(
        (m) => m.id === previousSummary.coveredUntilMessageId,
      );
      if (idx >= 0) {
        uncovered = allMessages.slice(idx + 1);
      }
    }

    const tokenCount = estimateMessagesTokens(uncovered);
    const shouldCompact =
      uncovered.length >= this.config.triggerMessageCount ||
      tokenCount > this.config.triggerTokenThreshold;

    if (!shouldCompact) {
      return { compacted: false, summary: previousSummary };
    }

    const compactEnd = uncovered.length - this.config.keepRecentMessages;
    if (compactEnd <= 0) {
      return { compacted: false, summary: previousSummary };
    }

    const messagesToCompact = uncovered.slice(0, compactEnd);
    const coveredUntil = messagesToCompact[messagesToCompact.length - 1]!;
    const nowIso = this.clock.now().toISOString();

    try {
      const rawResult = await this.summarizer.summarize({
        previousSummary,
        messagesToCompact,
        workingContext: params.workingContext,
      });

      const parsed = ContextCompactionResultSchema.safeParse(rawResult);
      if (!parsed.success) {
        this.audit.append({
          id: this.ids.nextId("aud"),
          eventType: "context_compaction.failed",
          actor: "system",
          entityType: "Conversation",
          entityId: params.conversationId,
          payload: redact({
            reason: "schema_validation_failed",
            issues: parsed.error.issues.slice(0, 3).map((i) => i.message),
          }),
          createdAt: nowIso,
        });
        return { compacted: false, summary: previousSummary };
      }

      const nextSummary: ContextSummary = {
        id: this.ids.nextId("sum"),
        conversationId: params.conversationId,
        confirmedDecisions: parsed.data.confirmedDecisions.map(redactString),
        rejectedOptions: parsed.data.rejectedOptions.map(redactString),
        mentionedFacts: parsed.data.mentionedFacts.map(redactString),
        openQuestions: parsed.data.openQuestions.map(redactString),
        coveredUntilMessageId: coveredUntil.id,
        createdAt: nowIso,
      };

      const saved = this.conversations.saveContextSummary(nextSummary);
      this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: "context_compaction.succeeded",
        actor: "system",
        entityType: "ContextSummary",
        entityId: saved.id,
        payload: redact({
          conversationId: params.conversationId,
          compactedCount: messagesToCompact.length,
          coveredUntilMessageId: coveredUntil.id,
        }),
        createdAt: nowIso,
      });

      return { compacted: true, summary: saved };
    } catch (err) {
      this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: "context_compaction.failed",
        actor: "system",
        entityType: "Conversation",
        entityId: params.conversationId,
        payload: redact({
          reason: "summarizer_error",
          message: err instanceof Error ? err.message : String(err),
        }),
        createdAt: nowIso,
      });
      return { compacted: false, summary: previousSummary };
    }
  }
}

export class DeterministicFallbackSummarizer implements ContextSummarizer {
  async summarize(input: {
    previousSummary: ContextSummary | null;
    messagesToCompact: Message[];
    workingContext: WorkingContext;
  }) {
    const confirmed = new Set(input.previousSummary?.confirmedDecisions ?? []);
    const rejected = new Set(input.previousSummary?.rejectedOptions ?? []);
    const facts = new Set(input.previousSummary?.mentionedFacts ?? []);
    const open = new Set(input.previousSummary?.openQuestions ?? []);

    for (const c of input.workingContext.candidates) {
      if (c.status === "selected") confirmed.add(c.title);
      if (c.status === "rejected") rejected.add(c.title);
    }

    for (const msg of input.messagesToCompact) {
      if (msg.role === "user" && msg.content.trim().length > 0) {
        facts.add(redactString(msg.content.trim().slice(0, 80)));
      }
    }

    return {
      confirmedDecisions: [...confirmed].slice(-10),
      rejectedOptions: [...rejected].slice(-10),
      mentionedFacts: [...facts].slice(-12),
      openQuestions: [...open].slice(-5),
    };
  }
}
