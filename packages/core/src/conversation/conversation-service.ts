import {
  CreateConversationInputSchema,
  ListConversationsQuerySchema,
  PatchWorkingContextInputSchema,
  UpdateConversationInputSchema,
  type ContextSummary,
  type Conversation,
  type CreateConversationInput,
  type ListConversationsQuery,
  type Message,
  type PatchWorkingContextInput,
  type PendingAction,
  type UpdateConversationInput,
  type WorkingContext,
} from "@agent-meal/protocol";
import { AppError } from "../errors.js";
import type {
  Clock,
  ConversationRepository,
  IdGenerator,
  PendingActionRepository,
  TransactionManager,
} from "../ports/index.js";
import { redactString } from "../security/redact.js";
import { DEFAULT_CONVERSATION_TITLE } from "./title-generator.js";

function dedupeStrings(items: string[]): string[] {
  return [...new Set(items.map((s) => s.trim()).filter((s) => s.length > 0))];
}

export function createEmptyWorkingContext(
  conversationId: string,
  nowIso: string,
): WorkingContext {
  return {
    conversationId,
    mealSlot: "unspecified",
    servings: null,
    maxPrepMinutes: null,
    cravings: [],
    exclusions: [],
    prioritizeIngredients: [],
    candidates: [],
    updatedAt: nowIso,
  };
}

export class ConversationService {
  constructor(
    private readonly conversations: ConversationRepository,
    private readonly pendingActions: PendingActionRepository,
    private readonly tx: TransactionManager,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
  ) {}

  async createConversation(rawInput: CreateConversationInput = {}): Promise<{
    conversation: Conversation;
    workingContext: WorkingContext;
  }> {
    const input = CreateConversationInputSchema.parse(rawInput);
    const nowIso = this.clock.now().toISOString();
    const id = this.ids.nextId("conv");

    return this.tx.runInTransaction(async () => {
      const conversation = await this.conversations.createConversation({
        id,
        title: input.title ? redactString(input.title) : DEFAULT_CONVERSATION_TITLE,
        archivedAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      const workingContext = await this.conversations.saveWorkingContext(
        createEmptyWorkingContext(id, nowIso),
      );
      return { conversation, workingContext };
    });
  }

  async listConversations(
    options: ListConversationsQuery = {},
  ): Promise<Conversation[]> {
    const query = ListConversationsQuerySchema.parse(options);
    return this.conversations.listConversations(query);
  }

  async updateConversation(
    id: string,
    rawInput: UpdateConversationInput,
  ): Promise<Conversation> {
    const input = UpdateConversationInputSchema.parse(rawInput);
    const existing = await this.conversations.findConversationById(id);
    if (!existing) {
      throw new AppError({
        code: "NOT_FOUND",
        message: `未找到对话会话: ${id}`,
        statusCode: 404,
      });
    }

    const nowIso = this.clock.now().toISOString();
    const nextArchivedAt =
      input.archived === undefined
        ? existing.archivedAt
        : input.archived
          ? existing.archivedAt ?? nowIso
          : null;

    const updated: Conversation = {
      ...existing,
      title: input.title !== undefined ? redactString(input.title) : existing.title,
      archivedAt: nextArchivedAt,
      updatedAt: nowIso,
    };

    return this.conversations.updateConversation(updated);
  }

  async deleteConversation(id: string): Promise<void> {
    const deleted = await this.conversations.deleteConversation(id);
    if (!deleted) {
      throw new AppError({
        code: "NOT_FOUND",
        message: `未找到对话会话: ${id}`,
        statusCode: 404,
      });
    }
  }

  async getConversationDetail(id: string): Promise<{
    conversation: Conversation;
    messages: Message[];
    workingContext: WorkingContext;
    latestSummary: ContextSummary | null;
    pendingActions: PendingAction[];
  }> {
    const conversation = await this.conversations.findConversationById(id);
    if (!conversation) {
      throw new AppError({
        code: "NOT_FOUND",
        message: `未找到对话会话: ${id}`,
        statusCode: 404,
      });
    }
    const nowIso = this.clock.now().toISOString();
    const workingContext =
      (await this.conversations.getWorkingContext(id)) ??
      (await this.conversations.saveWorkingContext(
        createEmptyWorkingContext(id, nowIso),
      ));
    const [messages, latestSummary, pendingActions] = await Promise.all([
      this.conversations.listMessages(id),
      this.conversations.getLatestContextSummary(id),
      this.pendingActions.listByConversation(id),
    ]);
    return {
      conversation,
      messages,
      workingContext,
      latestSummary,
      pendingActions,
    };
  }

  async getWorkingContext(conversationId: string): Promise<WorkingContext> {
    const conversation =
      await this.conversations.findConversationById(conversationId);
    if (!conversation) {
      throw new AppError({
        code: "NOT_FOUND",
        message: `未找到对话会话: ${conversationId}`,
        statusCode: 404,
      });
    }
    return (
      (await this.conversations.getWorkingContext(conversationId)) ??
      (await this.conversations.saveWorkingContext(
        createEmptyWorkingContext(
          conversationId,
          this.clock.now().toISOString(),
        ),
      ))
    );
  }

  async patchWorkingContext(
    conversationId: string,
    rawPatch: PatchWorkingContextInput,
  ): Promise<WorkingContext> {
    const patch = PatchWorkingContextInputSchema.parse(rawPatch);
    const existing = await this.getWorkingContext(conversationId);
    const nowIso = this.clock.now().toISOString();

    if (patch.clearAll) {
      return this.conversations.saveWorkingContext(
        createEmptyWorkingContext(conversationId, nowIso),
      );
    }

    const removeCravings = new Set(patch.removeCravings ?? []);
    const cravings = dedupeStrings([
      ...existing.cravings.filter((c) => !removeCravings.has(c)),
      ...(patch.addCravings ?? []),
    ]);

    const removeExclusions = new Set(patch.removeExclusions ?? []);
    const exclusions = dedupeStrings([
      ...existing.exclusions.filter((e) => !removeExclusions.has(e)),
      ...(patch.addExclusions ?? []),
    ]);

    const candidateMap = new Map(existing.candidates.map((c) => [c.id, c]));
    for (const candidate of patch.upsertCandidates ?? []) {
      candidateMap.set(candidate.id, candidate);
    }

    const next: WorkingContext = {
      conversationId,
      mealSlot: patch.mealSlot ?? existing.mealSlot,
      servings:
        patch.servings !== undefined ? patch.servings : existing.servings,
      maxPrepMinutes:
        patch.maxPrepMinutes !== undefined
          ? patch.maxPrepMinutes
          : existing.maxPrepMinutes,
      cravings,
      exclusions,
      prioritizeIngredients:
        patch.prioritizeIngredients !== undefined
          ? dedupeStrings(patch.prioritizeIngredients)
          : existing.prioritizeIngredients,
      candidates: [...candidateMap.values()],
      updatedAt: nowIso,
    };

    return this.conversations.saveWorkingContext(next);
  }
}
