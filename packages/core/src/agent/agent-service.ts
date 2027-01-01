import {
  SendMessageInputSchema,
  type AgentSseEvent,
  type ExpiringInventoryItem,
  type InventoryItem,
  type Message,
  type PendingAction,
  type WorkingContext,
} from "@agent-meal/protocol";
import { AppError } from "../errors.js";
import { ContextAssembler } from "../context/context-assembler.js";
import {
  DEFAULT_COMPACTION_CONFIG,
  type CompactionConfig,
} from "../context/context-compactor.js";
import { estimateMessagesTokens } from "../context/token-estimator.js";
import type { ConversationService } from "../conversation/conversation-service.js";
import { deriveConversationTitle } from "../conversation/title-generator.js";
import {
  computeDaysRemaining,
  type InventoryService,
} from "../inventory/inventory-service.js";
import type { MealLogService } from "../meal-log/meal-log-service.js";
import type { PendingActionService } from "../pending-action/pending-action-service.js";
import {
  runInOptionalTx,
  type AgentRuntime,
  type AgentTurnOutput,
  type AuditRepository,
  type Clock,
  type ConversationRepository,
  type IdGenerator,
  type OutboxRepository,
  type TransactionManager,
} from "../ports/index.js";
import type { ProfileService } from "../profile/profile-service.js";
import { checkAllergensInReplyText } from "../security/allergen-guard.js";
import { redact, redactString } from "../security/redact.js";
import type { ShoppingListService } from "../shopping-list/shopping-list-service.js";
import { createAgentTools } from "./tool-handlers.js";

const DEFAULT_MAX_TOOL_ROUNDS = 6;

function projectExpiringItems(
  items: readonly InventoryItem[],
  now: Date,
  withinDays = 3,
  limit = 10,
): ExpiringInventoryItem[] {
  const matched: ExpiringInventoryItem[] = [];
  for (const item of items) {
    const daysRemaining = computeDaysRemaining(item.expiresAt, now);
    if (daysRemaining === null || daysRemaining > withinDays) continue;
    matched.push({ ...item, daysRemaining, isExpired: daysRemaining < 0 });
  }
  matched.sort((a, b) => a.daysRemaining - b.daysRemaining);
  return matched.slice(0, limit);
}

export interface SendMessageResult {
  userMessage: Message;
  assistantMessage: Message | null;
  pendingActions: PendingAction[];
  workingContext: WorkingContext;
  compactionQueued: boolean;
  cancelled: boolean;
}

export interface AgentServiceOptions {
  shoppingListService?: ShoppingListService;
  tx?: TransactionManager;
  compactionConfig?: Partial<CompactionConfig>;
}

export class AgentService {
  private readonly assembler = new ContextAssembler();
  private readonly compactionConfig: CompactionConfig;
  private readonly shoppingListService?: ShoppingListService;
  private readonly tx?: TransactionManager;

  constructor(
    private readonly runtime: AgentRuntime,
    private readonly conversationsRepo: ConversationRepository,
    private readonly conversationService: ConversationService,
    private readonly inventoryService: InventoryService,
    private readonly mealLogService: MealLogService,
    private readonly profileService: ProfileService,
    private readonly pendingActionService: PendingActionService,
    private readonly outbox: OutboxRepository | undefined,
    private readonly audit: AuditRepository,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    options?: AgentServiceOptions,
  ) {
    this.shoppingListService = options?.shoppingListService;
    this.tx = options?.tx;
    this.compactionConfig = {
      ...DEFAULT_COMPACTION_CONFIG,
      ...options?.compactionConfig,
    };
  }

  private async guardReplyTextAllergens(
    allergens: readonly string[],
    conversationId: string,
    text: string,
    onEvent?: (event: AgentSseEvent) => Promise<void> | void,
  ): Promise<string> {
    const textCheck = checkAllergensInReplyText(allergens, text);
    if (!textCheck.blocked) return text;

    const matchedSummary = textCheck.matches
      .map((m) => `${m.allergen}(${m.matchedTerm})`)
      .join("、");
    await this.audit.append({
      id: this.ids.nextId("aud"),
      eventType: "allergen.text_warning",
      actor: "system",
      entityType: "Conversation",
      entityId: conversationId,
      payload: redact({
        matches: textCheck.matches,
        matchedClauseIndexes: textCheck.matchedClauseIndexes,
      }),
      createdAt: this.clock.now().toISOString(),
    });
    const warning = `\n\n[安全警告] 检测到回复中提及您的已知过敏原（${matchedSummary}），已拦截相关执行提案，请勿食用或替换该食材。`;
    await onEvent?.({ type: "text_delta", delta: warning });
    return `${text}${warning}`;
  }

  private async persistToolMessages(
    conversationId: string,
    toolMessages: AgentTurnOutput["toolMessages"],
  ): Promise<Message[]> {
    const saved: Message[] = [];
    for (const tm of toolMessages) {
      saved.push(
        await this.conversationsRepo.appendMessage({
          id: this.ids.nextId("msg"),
          conversationId,
          role: "tool",
          content: redactString(
            typeof tm.result === "string"
              ? tm.result
              : JSON.stringify(tm.result),
          ),
          toolName: tm.toolName,
          toolCallId: tm.toolCallId,
          metadata: { isError: tm.isError },
          createdAt: this.clock.now().toISOString(),
        }),
      );
    }
    return saved;
  }

  async sendMessage(
    conversationId: string,
    rawContent: string,
    options?: {
      userId?: string | null;
      onEvent?: (event: AgentSseEvent) => Promise<void> | void;
      signal?: AbortSignal;
      maxToolRounds?: number;
    },
  ): Promise<SendMessageResult> {
    const { content } = SendMessageInputSchema.parse({ content: rawContent });

    const conversation =
      await this.conversationsRepo.findConversationById(conversationId);
    if (!conversation) {
      throw new AppError({
        code: "NOT_FOUND",
        message: `未找到对话会话: ${conversationId}`,
        statusCode: 404,
      });
    }

    // Derive expiringItems in-memory from active+low inventory instead of issuing a 3rd PG query.
    const [
      workingContext,
      latestSummary,
      profile,
      activeItems,
      lowItems,
      recentMeals,
    ] = await Promise.all([
      this.conversationService.getWorkingContext(conversationId),
      this.conversationsRepo.getLatestContextSummary(conversationId),
      this.profileService.get(),
      this.inventoryService.list({ status: "active" }),
      this.inventoryService.list({ status: "low" }),
      this.mealLogService.listRecent({ days: 5, limit: 10 }),
    ]);

    const userNow = this.clock.now();
    const userNowIso = userNow.toISOString();
    const activeInventoryItems = [...activeItems, ...lowItems];
    const expiringItems = projectExpiringItems(activeInventoryItems, userNow, 3, 10);

    const userMessageId = this.ids.nextId("msg");
    const [rawUncoveredMessages, userMessage] = await Promise.all([
      this.conversationsRepo.listMessagesAfter(
        conversationId,
        latestSummary?.coveredUntilMessageId ?? null,
      ),
      this.conversationsRepo.appendMessage({
        id: userMessageId,
        conversationId,
        role: "user",
        content: redactString(content),
        toolName: null,
        toolCallId: null,
        metadata: null,
        createdAt: userNowIso,
      }),
    ]);
    const uncoveredMessages = rawUncoveredMessages.filter(
      (m) => m.id !== userMessageId,
    );

    const assembled = this.assembler.assemble({
      profile,
      expiringItems,
      activeInventoryItems,
      now: userNow,
      recentMeals,
      workingContext,
      latestSummary,
      messages: uncoveredMessages,
    });

    const tools = createAgentTools({
      inventoryService: this.inventoryService,
      mealLogService: this.mealLogService,
      profileService: this.profileService,
      conversationService: this.conversationService,
      pendingActionService: this.pendingActionService,
      shoppingListService: this.shoppingListService,
    });

    const turnResult = await this.runtime.runTurn({
      conversationId,
      systemPrompt: assembled.systemPrompt,
      historyMessages: assembled.historyMessages,
      userMessage,
      tailStateContext: assembled.tailInventorySnapshot,
      tools,
      maxToolRounds: options?.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS,
      allergens: profile.allergens,
      onEvent: options?.onEvent,
      signal: options?.signal,
    });

    const latestWorkingContext =
      turnResult.latestWorkingContext ??
      (await this.conversationService.getWorkingContext(conversationId));

    if (turnResult.aborted) {
      const partialText = redactString(turnResult.assistantText).trim();
      if (partialText.length > 0) {
        const finalPartialText = await this.guardReplyTextAllergens(
          profile.allergens,
          conversationId,
          partialText,
          options?.onEvent,
        );
        const assistantNowIso = this.clock.now().toISOString();
        const nextTitle = deriveConversationTitle({
          currentTitle: conversation.title,
          userMessage: userMessage.content,
          workingContext: latestWorkingContext,
        });

        const assistantMessage = await runInOptionalTx(this.tx, async () => {
          await this.persistToolMessages(conversationId, turnResult.toolMessages);
          const msg = await this.conversationsRepo.appendMessage({
            id: this.ids.nextId("msg"),
            conversationId,
            role: "assistant",
            content: finalPartialText,
            toolName: null,
            toolCallId: null,
            metadata: {
              ...(turnResult.allergenBlockedReasons.length > 0
                ? { allergenBlockedReasons: turnResult.allergenBlockedReasons }
                : {}),
              cancelled: true,
            },
            createdAt: assistantNowIso,
          });
          await this.conversationsRepo.updateConversation({
            ...conversation,
            title: nextTitle,
            updatedAt: assistantNowIso,
          });
          return msg;
        });

        await options?.onEvent?.({
          type: "cancelled",
          conversationId,
          assistantMessageId: assistantMessage.id,
          content: assistantMessage.content,
          pendingActions: turnResult.createdPendingActions,
          workingContext: latestWorkingContext,
          conversationTitle: nextTitle,
        });

        return {
          userMessage,
          assistantMessage,
          pendingActions: turnResult.createdPendingActions,
          workingContext: latestWorkingContext,
          compactionQueued: false,
          cancelled: true,
        };
      }

      if (turnResult.toolMessages.length > 0) {
        await runInOptionalTx(this.tx, () =>
          this.persistToolMessages(conversationId, turnResult.toolMessages),
        );
      }

      await options?.onEvent?.({
        type: "cancelled",
        conversationId,
        assistantMessageId: null,
        content: "",
        pendingActions: turnResult.createdPendingActions,
        workingContext: latestWorkingContext,
      });

      return {
        userMessage,
        assistantMessage: null,
        pendingActions: turnResult.createdPendingActions,
        workingContext: latestWorkingContext,
        compactionQueued: false,
        cancelled: true,
      };
    }

    const finalAssistantText = await this.guardReplyTextAllergens(
      profile.allergens,
      conversationId,
      redactString(turnResult.assistantText),
      options?.onEvent,
    );

    const assistantNowIso = this.clock.now().toISOString();
    const nextTitle = deriveConversationTitle({
      currentTitle: conversation.title,
      userMessage: userMessage.content,
      workingContext: latestWorkingContext,
    });

    const { assistantMessage, compactionQueued } = await runInOptionalTx(
      this.tx,
      async () => {
        const persistedToolMsgs = await this.persistToolMessages(
          conversationId,
          turnResult.toolMessages,
        );
        const msg = await this.conversationsRepo.appendMessage({
          id: this.ids.nextId("msg"),
          conversationId,
          role: "assistant",
          content: finalAssistantText,
          toolName: null,
          toolCallId: null,
          metadata:
            turnResult.allergenBlockedReasons.length > 0
              ? { allergenBlockedReasons: turnResult.allergenBlockedReasons }
              : null,
          createdAt: assistantNowIso,
        });

        await this.conversationsRepo.updateConversation({
          ...conversation,
          title: nextTitle,
          updatedAt: assistantNowIso,
        });

        const totalUncovered: Message[] = [
          ...uncoveredMessages,
          userMessage,
          ...persistedToolMsgs,
          msg,
        ];
        const totalTokens = estimateMessagesTokens(totalUncovered);
        const shouldEnqueueCompaction =
          Boolean(this.outbox) &&
          (totalUncovered.length >= this.compactionConfig.triggerMessageCount ||
            totalTokens > this.compactionConfig.triggerTokenThreshold) &&
          totalUncovered.length - this.compactionConfig.keepRecentMessages > 0;

        if (shouldEnqueueCompaction && this.outbox) {
          await this.outbox.append({
            id: this.ids.nextId("out"),
            aggregateType: "Conversation",
            aggregateId: conversationId,
            eventType: "context.compaction_requested",
            userId: options?.userId ?? null,
            payload: {
              conversationId,
              expectedPreviousCoveredUntilMessageId:
                latestSummary?.coveredUntilMessageId ?? null,
              workingContext: latestWorkingContext,
            },
            createdAt: assistantNowIso,
          });
        }

        return {
          assistantMessage: msg,
          compactionQueued: shouldEnqueueCompaction,
        };
      },
    );

    await options?.onEvent?.({
      type: "done",
      conversationId,
      assistantMessageId: assistantMessage.id,
      content: assistantMessage.content,
      pendingActions: turnResult.createdPendingActions,
      workingContext: latestWorkingContext,
      conversationTitle: nextTitle,
    });

    return {
      userMessage,
      assistantMessage,
      pendingActions: turnResult.createdPendingActions,
      workingContext: latestWorkingContext,
      compactionQueued,
      cancelled: false,
    };
  }
}
