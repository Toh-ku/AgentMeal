import type {
  ContextSummary,
  Conversation,
  ListConversationsQuery,
  MealLog,
  MealLogUsedItem,
  Message,
  PendingAction,
  PendingActionStatus,
  WorkingContext,
  WorkingContextCandidate,
} from "@agent-meal/protocol";
import {
  redact,
  type ConversationRepository,
  type MealLogRepository,
  type PendingActionRepository,
} from "@agent-meal/core";
import {
  assertSafeUserId,
  parseJsonColumn,
  type SqliteDatabase,
} from "./database.js";

interface MealLogRow {
  id: string;
  user_id: string;
  meal_date: string;
  meal_slot: MealLog["mealSlot"];
  title: string;
  used_items_json: string;
  notes: string | null;
  created_at: string;
}

function mapMealLogRow(row: MealLogRow): MealLog {
  return {
    id: row.id,
    mealDate: row.meal_date,
    mealSlot: row.meal_slot,
    title: row.title,
    usedItems: parseJsonColumn<MealLogUsedItem[]>(row.used_items_json, []),
    notes: row.notes,
    createdAt: row.created_at,
  };
}

export class SqliteMealLogRepository implements MealLogRepository {
  constructor(
    private readonly sqlite: SqliteDatabase,
    private readonly userId: string,
  ) {
    assertSafeUserId(userId);
  }

  create(log: MealLog): MealLog {
    this.sqlite
      .prepareCached(
        `INSERT INTO meal_logs (
          id, user_id, meal_date, meal_slot, title, used_items_json, notes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        log.id,
        this.userId,
        log.mealDate,
        log.mealSlot,
        log.title,
        JSON.stringify(log.usedItems),
        log.notes,
        log.createdAt,
      );
    return structuredClone(log);
  }

  findById(id: string): MealLog | null {
    const row = this.sqlite
      .prepareCached("SELECT * FROM meal_logs WHERE user_id = ? AND id = ?")
      .get(this.userId, id) as MealLogRow | undefined;
    return row ? mapMealLogRow(row) : null;
  }

  listRecent(params: { sinceIso?: string; limit?: number } = {}): MealLog[] {
    const limit = Math.max(1, Math.min(200, Math.floor(params.limit ?? 20)));
    const rows = params.sinceIso
      ? (this.sqlite
          .prepareCached(
            "SELECT * FROM meal_logs WHERE user_id = ? AND meal_date >= ? ORDER BY meal_date DESC, created_at DESC LIMIT ?",
          )
          .all(this.userId, params.sinceIso, limit) as unknown as MealLogRow[])
      : (this.sqlite
          .prepareCached(
            "SELECT * FROM meal_logs WHERE user_id = ? ORDER BY meal_date DESC, created_at DESC LIMIT ?",
          )
          .all(this.userId, limit) as unknown as MealLogRow[]);
    return rows.map(mapMealLogRow);
  }

  delete(id: string): boolean {
    const res = this.sqlite
      .prepareCached("DELETE FROM meal_logs WHERE user_id = ? AND id = ?")
      .run(this.userId, id);
    return Number(res.changes) > 0;
  }
}

interface ConversationRow {
  id: string;
  user_id: string;
  title: string;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: string;
  user_id: string;
  conversation_id: string;
  role: Message["role"];
  content: string;
  tool_name: string | null;
  tool_call_id: string | null;
  metadata_json: string | null;
  created_at: string;
}

interface WorkingContextRow {
  conversation_id: string;
  user_id: string;
  meal_slot: WorkingContext["mealSlot"];
  servings: number | null;
  max_prep_minutes: number | null;
  cravings_json: string;
  exclusions_json: string;
  prioritize_ingredients_json: string;
  candidates_json: string;
  updated_at: string;
}

interface ContextSummaryRow {
  id: string;
  user_id: string;
  conversation_id: string;
  confirmed_decisions_json: string;
  rejected_options_json: string;
  mentioned_facts_json: string;
  open_questions_json: string;
  covered_until_message_id: string;
  created_at: string;
}

function mapMessageRow(row: MessageRow): Message {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    role: row.role,
    content: row.content,
    toolName: row.tool_name,
    toolCallId: row.tool_call_id,
    metadata: row.metadata_json
      ? parseJsonColumn<Record<string, unknown> | null>(row.metadata_json, null)
      : null,
    createdAt: row.created_at,
  };
}

export class SqliteConversationRepository implements ConversationRepository {
  constructor(
    private readonly sqlite: SqliteDatabase,
    private readonly userId: string,
  ) {
    assertSafeUserId(userId);
  }

  createConversation(conversation: Conversation): Conversation {
    this.sqlite
      .prepareCached(
        `INSERT INTO conversations (id, user_id, title, archived_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        conversation.id,
        this.userId,
        conversation.title,
        conversation.archivedAt,
        conversation.createdAt,
        conversation.updatedAt,
      );
    return structuredClone(conversation);
  }

  findConversationById(id: string): Conversation | null {
    const row = this.sqlite
      .prepareCached("SELECT * FROM conversations WHERE user_id = ? AND id = ?")
      .get(this.userId, id) as ConversationRow | undefined;
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      archivedAt: row.archived_at ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listConversations(
    options: number | ListConversationsQuery = 50,
  ): Conversation[] {
    const query: ListConversationsQuery =
      typeof options === "number" ? { limit: options } : options;
    const limit = Math.max(1, Math.min(200, Math.floor(query.limit ?? 50)));

    let sql: string;
    if (query.archivedOnly) {
      sql =
        "SELECT * FROM conversations WHERE user_id = ? AND archived_at IS NOT NULL ORDER BY updated_at DESC, id DESC LIMIT ?";
    } else if (query.includeArchived) {
      sql =
        "SELECT * FROM conversations WHERE user_id = ? ORDER BY updated_at DESC, id DESC LIMIT ?";
    } else {
      sql =
        "SELECT * FROM conversations WHERE user_id = ? AND archived_at IS NULL ORDER BY updated_at DESC, id DESC LIMIT ?";
    }

    const rows = this.sqlite
      .prepareCached(sql)
      .all(this.userId, limit) as unknown as ConversationRow[];
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      archivedAt: row.archived_at ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  updateConversation(conversation: Conversation): Conversation {
    this.sqlite
      .prepareCached(
        "UPDATE conversations SET title = ?, archived_at = ?, updated_at = ? WHERE user_id = ? AND id = ?",
      )
      .run(
        conversation.title,
        conversation.archivedAt,
        conversation.updatedAt,
        this.userId,
        conversation.id,
      );
    return structuredClone(conversation);
  }

  deleteConversation(id: string): boolean {
    const res = this.sqlite
      .prepareCached("DELETE FROM conversations WHERE user_id = ? AND id = ?")
      .run(this.userId, id);
    return Number(res.changes) > 0;
  }

  appendMessage(message: Message): Message {
    const safeMetadata = message.metadata ? redact(message.metadata) : null;
    this.sqlite
      .prepareCached(
        `INSERT INTO messages (
          id, user_id, conversation_id, role, content, tool_name, tool_call_id, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.id,
        this.userId,
        message.conversationId,
        message.role,
        message.content,
        message.toolName,
        message.toolCallId,
        safeMetadata ? JSON.stringify(safeMetadata) : null,
        message.createdAt,
      );
    return {
      ...structuredClone(message),
      metadata: safeMetadata,
    };
  }

  listMessages(conversationId: string): Message[] {
    const rows = this.sqlite
      .prepareCached(
        "SELECT * FROM messages WHERE user_id = ? AND conversation_id = ? ORDER BY created_at ASC, rowid ASC",
      )
      .all(this.userId, conversationId) as unknown as MessageRow[];
    return rows.map(mapMessageRow);
  }

  listMessagesAfter(
    conversationId: string,
    afterMessageId: string | null,
  ): Message[] {
    if (!afterMessageId) {
      return this.listMessages(conversationId);
    }

    const anchor = this.sqlite
      .prepareCached(
        "SELECT created_at, rowid FROM messages WHERE user_id = ? AND conversation_id = ? AND id = ?",
      )
      .get(this.userId, conversationId, afterMessageId) as
      | { created_at: string; rowid: number }
      | undefined;

    if (!anchor) {
      return this.listMessages(conversationId);
    }

    const rows = this.sqlite
      .prepareCached(
        `SELECT * FROM messages
         WHERE user_id = ?
           AND conversation_id = ?
           AND (created_at > ? OR (created_at = ? AND rowid > ?))
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(
        this.userId,
        conversationId,
        anchor.created_at,
        anchor.created_at,
        anchor.rowid,
      ) as unknown as MessageRow[];
    return rows.map(mapMessageRow);
  }

  getWorkingContext(conversationId: string): WorkingContext | null {
    const row = this.sqlite
      .prepareCached(
        "SELECT * FROM working_contexts WHERE user_id = ? AND conversation_id = ?",
      )
      .get(this.userId, conversationId) as WorkingContextRow | undefined;
    if (!row) return null;
    return {
      conversationId: row.conversation_id,
      mealSlot: row.meal_slot,
      servings: row.servings,
      maxPrepMinutes: row.max_prep_minutes,
      cravings: parseJsonColumn<string[]>(row.cravings_json, []),
      exclusions: parseJsonColumn<string[]>(row.exclusions_json, []),
      prioritizeIngredients: parseJsonColumn<string[]>(
        row.prioritize_ingredients_json,
        [],
      ),
      candidates: parseJsonColumn<WorkingContextCandidate[]>(
        row.candidates_json,
        [],
      ),
      updatedAt: row.updated_at,
    };
  }

  saveWorkingContext(context: WorkingContext): WorkingContext {
    const res = this.sqlite
      .prepareCached(
        `INSERT INTO working_contexts (
          conversation_id, user_id, meal_slot, servings, max_prep_minutes,
          cravings_json, exclusions_json, prioritize_ingredients_json,
          candidates_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          meal_slot = excluded.meal_slot,
          servings = excluded.servings,
          max_prep_minutes = excluded.max_prep_minutes,
          cravings_json = excluded.cravings_json,
          exclusions_json = excluded.exclusions_json,
          prioritize_ingredients_json = excluded.prioritize_ingredients_json,
          candidates_json = excluded.candidates_json,
          updated_at = excluded.updated_at
        WHERE working_contexts.user_id = excluded.user_id`,
      )
      .run(
        context.conversationId,
        this.userId,
        context.mealSlot,
        context.servings,
        context.maxPrepMinutes,
        JSON.stringify(context.cravings),
        JSON.stringify(context.exclusions),
        JSON.stringify(context.prioritizeIngredients),
        JSON.stringify(context.candidates),
        context.updatedAt,
      );
    if (Number(res.changes) === 0) {
      throw new Error(
        "FOREIGN KEY constraint failed: cross-tenant working_contexts upsert",
      );
    }
    return structuredClone(context);
  }

  getLatestContextSummary(conversationId: string): ContextSummary | null {
    const row = this.sqlite
      .prepareCached(
        "SELECT * FROM context_summaries WHERE user_id = ? AND conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
      )
      .get(this.userId, conversationId) as ContextSummaryRow | undefined;
    if (!row) return null;
    return {
      id: row.id,
      conversationId: row.conversation_id,
      confirmedDecisions: parseJsonColumn<string[]>(
        row.confirmed_decisions_json,
        [],
      ),
      rejectedOptions: parseJsonColumn<string[]>(row.rejected_options_json, []),
      mentionedFacts: parseJsonColumn<string[]>(row.mentioned_facts_json, []),
      openQuestions: parseJsonColumn<string[]>(row.open_questions_json, []),
      coveredUntilMessageId: row.covered_until_message_id,
      createdAt: row.created_at,
    };
  }

  saveContextSummary(summary: ContextSummary): ContextSummary {
    this.sqlite
      .prepareCached(
        `INSERT INTO context_summaries (
          id, user_id, conversation_id, confirmed_decisions_json, rejected_options_json,
          mentioned_facts_json, open_questions_json, covered_until_message_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        summary.id,
        this.userId,
        summary.conversationId,
        JSON.stringify(summary.confirmedDecisions),
        JSON.stringify(summary.rejectedOptions),
        JSON.stringify(summary.mentionedFacts),
        JSON.stringify(summary.openQuestions),
        summary.coveredUntilMessageId,
        summary.createdAt,
      );
    return structuredClone(summary);
  }
}

interface PendingActionRow {
  id: string;
  user_id: string;
  conversation_id: string;
  action_type: PendingAction["actionType"];
  status: PendingAction["status"];
  title: string;
  payload_json: string;
  result_json: string | null;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
}

function mapPendingActionRow(row: PendingActionRow): PendingAction {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    actionType: row.action_type,
    status: row.status,
    title: row.title,
    payload: parseJsonColumn<Record<string, unknown>>(row.payload_json, {}),
    result: row.result_json
      ? parseJsonColumn<Record<string, unknown> | null>(row.result_json, null)
      : null,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at,
  };
}

export class SqlitePendingActionRepository implements PendingActionRepository {
  constructor(
    private readonly sqlite: SqliteDatabase,
    private readonly userId: string,
  ) {
    assertSafeUserId(userId);
  }

  create(action: PendingAction): PendingAction {
    this.sqlite
      .prepareCached(
        `INSERT INTO pending_actions (
          id, user_id, conversation_id, action_type, status, title,
          payload_json, result_json, created_at, expires_at, decided_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        action.id,
        this.userId,
        action.conversationId,
        action.actionType,
        action.status,
        action.title,
        JSON.stringify(redact(action.payload)),
        action.result ? JSON.stringify(redact(action.result)) : null,
        action.createdAt,
        action.expiresAt,
        action.decidedAt,
      );
    return structuredClone(action);
  }

  findById(id: string): PendingAction | null {
    const row = this.sqlite
      .prepareCached(
        "SELECT * FROM pending_actions WHERE user_id = ? AND id = ?",
      )
      .get(this.userId, id) as PendingActionRow | undefined;
    return row ? mapPendingActionRow(row) : null;
  }

  listByConversation(
    conversationId: string,
    status?: PendingActionStatus,
  ): PendingAction[] {
    const rows = status
      ? (this.sqlite
          .prepareCached(
            "SELECT * FROM pending_actions WHERE user_id = ? AND conversation_id = ? AND status = ? ORDER BY created_at ASC, rowid ASC",
          )
          .all(
            this.userId,
            conversationId,
            status,
          ) as unknown as PendingActionRow[])
      : (this.sqlite
          .prepareCached(
            "SELECT * FROM pending_actions WHERE user_id = ? AND conversation_id = ? ORDER BY created_at ASC, rowid ASC",
          )
          .all(this.userId, conversationId) as unknown as PendingActionRow[]);
    return rows.map(mapPendingActionRow);
  }

  update(action: PendingAction): PendingAction {
    this.sqlite
      .prepareCached(
        `UPDATE pending_actions
         SET status = ?, title = ?, payload_json = ?, result_json = ?, decided_at = ?
         WHERE user_id = ? AND id = ?`,
      )
      .run(
        action.status,
        action.title,
        JSON.stringify(redact(action.payload)),
        action.result ? JSON.stringify(redact(action.result)) : null,
        action.decidedAt,
        this.userId,
        action.id,
      );
    return structuredClone(action);
  }
}
