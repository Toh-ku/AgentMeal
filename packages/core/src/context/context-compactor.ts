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

export type SummarizerSource = "llm" | "deterministic_fallback";

export interface SummarizerOutcome {
  source: SummarizerSource;
  durationMs: number;
  fallbackReason?: string;
}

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
    expectedPreviousCoveredUntilMessageId?: string | null;
  }): Promise<{ compacted: boolean; summary: ContextSummary | null }> {
    const previousSummary = await this.conversations.getLatestContextSummary(
      params.conversationId,
    );
    const currentCoveredUntilId =
      previousSummary?.coveredUntilMessageId ?? null;
    if (
      params.expectedPreviousCoveredUntilMessageId !== undefined &&
      currentCoveredUntilId !== params.expectedPreviousCoveredUntilMessageId
    ) {
      return { compacted: false, summary: previousSummary };
    }

    const uncovered: Message[] = await this.conversations.listMessagesAfter(
      params.conversationId,
      currentCoveredUntilId,
    );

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

    const startedMs = Date.now();
    try {
      const rawResult = await this.summarizer.summarize({
        previousSummary,
        messagesToCompact,
        workingContext: params.workingContext,
      });
      const elapsedMs = Math.max(0, Date.now() - startedMs);

      const parsed = ContextCompactionResultSchema.safeParse(rawResult);
      if (!parsed.success) {
        await this.audit.append({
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

      const outcome =
        this.summarizer instanceof FallbackContextSummarizer
          ? this.summarizer.lastOutcome
          : null;
      const source: SummarizerSource =
        outcome?.source ??
        (this.summarizer instanceof DeterministicFallbackSummarizer
          ? "deterministic_fallback"
          : "llm");

      const saveResult = await this.conversations.saveContextSummary(
        nextSummary,
        {
          expectedPreviousCoveredUntilMessageId:
            params.expectedPreviousCoveredUntilMessageId !== undefined
              ? params.expectedPreviousCoveredUntilMessageId
              : currentCoveredUntilId,
        },
      );
      if (!saveResult.saved) {
        return { compacted: false, summary: saveResult.summary };
      }

      await this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: "context_compaction.succeeded",
        actor: "system",
        entityType: "ContextSummary",
        entityId: saveResult.summary.id,
        payload: redact({
          conversationId: params.conversationId,
          compactedCount: messagesToCompact.length,
          coveredUntilMessageId: coveredUntil.id,
          source,
          durationMs: outcome?.durationMs ?? elapsedMs,
          ...(outcome?.fallbackReason
            ? { fallbackReason: outcome.fallbackReason }
            : {}),
        }),
        createdAt: nowIso,
      });

      return { compacted: true, summary: saveResult.summary };
    } catch (err) {
      await this.audit.append({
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

export class FallbackContextSummarizer implements ContextSummarizer {
  private _lastOutcome: SummarizerOutcome | null = null;

  constructor(
    private readonly primary: ContextSummarizer,
    private readonly fallback: ContextSummarizer = new DeterministicFallbackSummarizer(),
  ) {}

  get lastOutcome(): SummarizerOutcome | null {
    return this._lastOutcome;
  }

  async summarize(input: {
    previousSummary: ContextSummary | null;
    messagesToCompact: Message[];
    workingContext: WorkingContext;
  }) {
    const startedMs = Date.now();
    try {
      const raw = await this.primary.summarize(input);
      const parsed = ContextCompactionResultSchema.safeParse(raw);
      if (parsed.success) {
        const outcome: SummarizerOutcome = {
          source: "llm",
          durationMs: Math.max(0, Date.now() - startedMs),
        };
        this._lastOutcome = outcome;
        return parsed.data;
      }

      const reason = parsed.error.issues
        .slice(0, 2)
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ");
      const degraded = await this.fallback.summarize(input);
      const outcome: SummarizerOutcome = {
        source: "deterministic_fallback",
        durationMs: Math.max(0, Date.now() - startedMs),
        fallbackReason: redactString(`schema_validation_failed: ${reason}`),
      };
      this._lastOutcome = outcome;
      return degraded;
    } catch (err) {
      const degraded = await this.fallback.summarize(input);
      const outcome: SummarizerOutcome = {
        source: "deterministic_fallback",
        durationMs: Math.max(0, Date.now() - startedMs),
        fallbackReason: redactString(
          err instanceof Error ? err.message : String(err),
        ).slice(0, 240),
      };
      this._lastOutcome = outcome;
      return degraded;
    }
  }
}
