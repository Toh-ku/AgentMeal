import {
  SendMessageInputSchema,
  type AgentSseEvent,
  type Message,
  type PendingAction,
  type WorkingContext,
} from "@agent-meal/protocol";
import { AppError } from "../errors.js";
import { ContextAssembler } from "../context/context-assembler.js";
import type { ContextCompactor } from "../context/context-compactor.js";
import type { ConversationService } from "../conversation/conversation-service.js";
import { deriveConversationTitle } from "../conversation/title-generator.js";
import type { InventoryService } from "../inventory/inventory-service.js";
import type { MealLogService } from "../meal-log/meal-log-service.js";
import type { PendingActionService } from "../pending-action/pending-action-service.js";
import type {
  AgentRuntime,
  AuditRepository,
  Clock,
  ConversationRepository,
  IdGenerator,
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
  compacted: boolean;
  cancelled: boolean;
}

export class AgentService {
  private readonly assembler = new ContextAssembler();
  private readonly fallbackActiveConversations = new Set<string>();

  constructor(
    private readonly runtime: AgentRuntime,
    private readonly conversationsRepo: ConversationRepository,
    private readonly conversationService: ConversationService,
    private readonly inventoryService: InventoryService,
    private readonly mealLogService: MealLogService,
    private readonly profileService: ProfileService,
    private readonly pendingActionService: PendingActionService,
    private readonly compactor: ContextCompactor,
    private readonly audit: AuditRepository,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly shoppingListService?: ShoppingListService,
    private readonly lockOptions?: {
      activeConversations: Set<string>;
      keyPrefix?: string;
    },
  ) {}

  private get activeConversations(): Set<string> {
    return (
      this.lockOptions?.activeConversations ?? this.fallbackActiveConversations
    );
  }

  private lockKey(conversationId: string): string {
    return this.lockOptions?.keyPrefix
      ? `${this.lockOptions.keyPrefix}:${conversationId}`
      : conversationId;
  }

  isConversationBusy(conversationId: string): boolean {
    return this.activeConversations.has(this.lockKey(conversationId));
  }

  async sendMessage(
    conversationId: string,
    rawContent: string,
    options?: {
      onEvent?: (event: AgentSseEvent) => void;
      signal?: AbortSignal;
      maxToolRounds?: number;
    },
  ): Promise<SendMessageResult> {
    const { content } = SendMessageInputSchema.parse({ content: rawContent });

    const lockKey = this.lockKey(conversationId);
    if (this.activeConversations.has(lockKey)) {
      throw new AppError({
        code: "CONVERSATION_BUSY",
        message: "当前会话正在生成回复，请等待本轮完成后再发送。",
        statusCode: 409,
        retryable: true,
      });
    }

    this.activeConversations.add(lockKey);
    try {
      const conversation =
        this.conversationsRepo.findConversationById(conversationId);
      if (!conversation) {
        throw new AppError({
          code: "NOT_FOUND",
          message: `未找到对话会话: ${conversationId}`,
          statusCode: 404,
        });
      }
      const workingContext =
        this.conversationService.getWorkingContext(conversationId);
      const latestSummary =
        this.conversationsRepo.getLatestContextSummary(conversationId);
      const uncoveredMessages = this.conversationsRepo.listMessagesAfter(
        conversationId,
        latestSummary?.coveredUntilMessageId ?? null,
      );
      const profile = this.profileService.get();
      const expiringItems = this.inventoryService.listExpiring({
        withinDays: 3,
        includeExpired: true,
        limit: 10,
      });
      const activeInventoryItems = [
        ...this.inventoryService.list({ status: "active" }),
        ...this.inventoryService.list({ status: "low" }),
      ];
      const recentMeals = this.mealLogService.listRecent({
        days: 5,
        limit: 10,
      });

      const userNow = this.clock.now();
      const userNowIso = userNow.toISOString();
      const userMessage = this.conversationsRepo.appendMessage({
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

      for (const tm of turnResult.toolMessages) {
        this.conversationsRepo.appendMessage({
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

      const latestWorkingContext =
        turnResult.latestWorkingContext ??
        this.conversationService.getWorkingContext(conversationId);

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
            this.audit.append({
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
            options?.onEvent?.({ type: "text_delta", delta: warning });
          }

          const assistantNowIso = this.clock.now().toISOString();
          const assistantMessage = this.conversationsRepo.appendMessage({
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

          const nextTitle = deriveConversationTitle({
            currentTitle: conversation.title,
            userMessage: userMessage.content,
            workingContext: latestWorkingContext,
          });

          this.conversationsRepo.updateConversation({
            ...conversation,
            title: nextTitle,
            archivedAt: null,
            updatedAt: assistantNowIso,
          });

          options?.onEvent?.({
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
            compacted: false,
            cancelled: true,
          };
        }

        options?.onEvent?.({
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
          compacted: false,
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
        this.audit.append({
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
        options?.onEvent?.({ type: "text_delta", delta: warning });
      }

      const assistantNowIso = this.clock.now().toISOString();
      const assistantMessage = this.conversationsRepo.appendMessage({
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

      const nextTitle = deriveConversationTitle({
        currentTitle: conversation.title,
        userMessage: userMessage.content,
        workingContext: latestWorkingContext,
      });

      this.conversationsRepo.updateConversation({
        ...conversation,
        title: nextTitle,
        archivedAt: null,
        updatedAt: assistantNowIso,
      });

      const compaction = await this.compactor.maybeCompact({
        conversationId,
        workingContext: latestWorkingContext,
      });

      options?.onEvent?.({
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
        compacted: compaction.compacted,
        cancelled: false,
      };
    } finally {
      this.activeConversations.delete(lockKey);
    }
  }
}
