import {
  SendMessageInputSchema,
  type AgentSseEvent,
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
import type { InventoryService } from "../inventory/inventory-service.js";
import type { MealLogService } from "../meal-log/meal-log-service.js";
import type { PendingActionService } from "../pending-action/pending-action-service.js";
import {
  runInOptionalTx,
  type AgentRuntime,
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

    const [
      workingContext,
      latestSummary,
      profile,
      expiringItems,
      activeItems,
      lowItems,
      recentMeals,
    ] = await Promise.all([
      this.conversationService.getWorkingContext(conversationId),
      this.conversationsRepo.getLatestContextSummary(conversationId),
      this.profileService.get(),
      this.inventoryService.listExpiring({
        withinDays: 3,
        includeExpired: true,
        limit: 10,
      }),
      this.inventoryService.list({ status: "active" }),
      this.inventoryService.list({ status: "low" }),
      this.mealLogService.listRecent({ days: 5, limit: 10 }),
    ]);

    const uncoveredMessages = await this.conversationsRepo.listMessagesAfter(
      conversationId,
      latestSummary?.coveredUntilMessageId ?? null,
    );
    const activeInventoryItems = [...activeItems, ...lowItems];

    const userNow = this.clock.now();
    const userNowIso = userNow.toISOString();
    const userMessage = await this.conversationsRepo.appendMessage({
      id: this.ids.nextId("msg"),
      conversationId,
      role: "user",
      content: redactString(content),
      toolName: null,
      toolCallId: null,
      metadata: null,
      createdAt: userNowIso,
    });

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
        let finalPartialText = partialText;
        const textCheck = checkAllergensInReplyText(
          profile.allergens,
          finalPartialText,
        );
        if (textCheck.blocked) {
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
          finalPartialText = `${finalPartialText}${warning}`;
          await options?.onEvent?.({ type: "text_delta", delta: warning });
        }

        const assistantNowIso = this.clock.now().toISOString();
        const nextTitle = deriveConversationTitle({
          currentTitle: conversation.title,
          userMessage: userMessage.content,
          workingContext: latestWorkingContext,
        });

        const assistantMessage = await runInOptionalTx(this.tx, async () => {
          for (const tm of turnResult.toolMessages) {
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
            });
          }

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
            archivedAt: null,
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
        await runInOptionalTx(this.tx, async () => {
          for (const tm of turnResult.toolMessages) {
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
            });
          }
        });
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

    let finalAssistantText = redactString(turnResult.assistantText);
    const textCheck = checkAllergensInReplyText(
      profile.allergens,
      finalAssistantText,
    );
    if (textCheck.blocked) {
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
      finalAssistantText = `${finalAssistantText}${warning}`;
      await options?.onEvent?.({ type: "text_delta", delta: warning });
    }

    const assistantNowIso = this.clock.now().toISOString();
    const nextTitle = deriveConversationTitle({
      currentTitle: conversation.title,
      userMessage: userMessage.content,
      workingContext: latestWorkingContext,
    });

    const { assistantMessage, compactionQueued } = await runInOptionalTx(
      this.tx,
      async () => {
        const persistedToolMsgs: Message[] = [];
        for (const tm of turnResult.toolMessages) {
          const savedTool = await this.conversationsRepo.appendMessage({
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
          });
          persistedToolMsgs.push(savedTool);
        }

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
          archivedAt: null,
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
