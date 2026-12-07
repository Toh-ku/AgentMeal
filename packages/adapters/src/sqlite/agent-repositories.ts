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
import type { SqliteDatabase } from "./database.js";

interface MealLogRow {
  id: string;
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
    usedItems: JSON.parse(row.used_items_json) as MealLogUsedItem[],
    notes: row.notes,
    createdAt: row.created_at,
  };
}

export class SqliteMealLogRepository implements MealLogRepository {
  constructor(private readonly sqlite: SqliteDatabase) {}

  create(log: MealLog): MealLog {
    this.sqlite.db
      .prepare(
        `INSERT INTO meal_logs (
          id, meal_date, meal_slot, title, used_items_json, notes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        log.id,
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
    const row = this.sqlite.db
      .prepare("SELECT * FROM meal_logs WHERE id = ?")
      .get(id) as MealLogRow | undefined;
    return row ? mapMealLogRow(row) : null;
  }

  listRecent(params: { sinceIso?: string; limit?: number } = {}): MealLog[] {
    const limit = params.limit ?? 20;
    const rows = params.sinceIso
      ? (this.sqlite.db
          .prepare(
            "SELECT * FROM meal_logs WHERE meal_date >= ? ORDER BY meal_date DESC, created_at DESC LIMIT ?",
          )
          .all(params.sinceIso, limit) as unknown as MealLogRow[])
      : (this.sqlite.db
          .prepare(
            "SELECT * FROM meal_logs ORDER BY meal_date DESC, created_at DESC LIMIT ?",
          )
          .all(limit) as unknown as MealLogRow[]);
    return rows.map(mapMealLogRow);
  }

  delete(id: string): boolean {
    const res = this.sqlite.db
      .prepare("DELETE FROM meal_logs WHERE id = ?")
      .run(id);
    return Number(res.changes) > 0;
  }
}

interface ConversationRow {
  id: string;
  title: string;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: string;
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
  conversation_id: string;
  confirmed_decisions_json: string;
  rejected_options_json: string;
  mentioned_facts_json: string;
  open_questions_json: string;
  covered_until_message_id: string;
  created_at: string;
}

export class SqliteConversationRepository implements ConversationRepository {
  constructor(private readonly sqlite: SqliteDatabase) {}

  createConversation(conversation: Conversation): Conversation {
    this.sqlite.db
      .prepare(
        `INSERT INTO conversations (id, title, archived_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        conversation.id,
        conversation.title,
        conversation.archivedAt,
        conversation.createdAt,
        conversation.updatedAt,
      );
    return structuredClone(conversation);
  }

  findConversationById(id: string): Conversation | null {
    const row = this.sqlite.db
      .prepare("SELECT * FROM conversations WHERE id = ?")
      .get(id) as ConversationRow | undefined;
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
    const limit = query.limit ?? 50;

    let where = "WHERE archived_at IS NULL";
    if (query.archivedOnly) {
      where = "WHERE archived_at IS NOT NULL";
    } else if (query.includeArchived) {
      where = "";
    }

    const rows = this.sqlite.db
      .prepare(
        `SELECT * FROM conversations ${where} ORDER BY updated_at DESC, id DESC LIMIT ?`,
      )
      .all(limit) as unknown as ConversationRow[];
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      archivedAt: row.archived_at ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  updateConversation(conversation: Conversation): Conversation {
    this.sqlite.db
      .prepare(
        "UPDATE conversations SET title = ?, archived_at = ?, updated_at = ? WHERE id = ?",
      )
      .run(
        conversation.title,
        conversation.archivedAt,
        conversation.updatedAt,
        conversation.id,
      );
    return structuredClone(conversation);
  }

  deleteConversation(id: string): boolean {
    const res = this.sqlite.db
      .prepare("DELETE FROM conversations WHERE id = ?")
      .run(id);
    return Number(res.changes) > 0;
  }

  appendMessage(message: Message): Message {
    const safeMetadata = message.metadata ? redact(message.metadata) : null;
    this.sqlite.db
      .prepare(
        `INSERT INTO messages (
          id, conversation_id, role, content, tool_name, tool_call_id, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.id,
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
    const rows = this.sqlite.db
      .prepare(
        "SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC",
      )
      .all(conversationId) as unknown as MessageRow[];
    return rows.map((row) => ({
      id: row.id,
      conversationId: row.conversation_id,
      role: row.role,
      content: row.content,
      toolName: row.tool_name,
      toolCallId: row.tool_call_id,
      metadata: row.metadata_json
        ? (JSON.parse(row.metadata_json) as Record<string, unknown>)
        : null,
      createdAt: row.created_at,
    }));
  }

  getWorkingContext(conversationId: string): WorkingContext | null {
    const row = this.sqlite.db
      .prepare("SELECT * FROM working_contexts WHERE conversation_id = ?")
      .get(conversationId) as WorkingContextRow | undefined;
    if (!row) return null;
    return {
      conversationId: row.conversation_id,
      mealSlot: row.meal_slot,
      servings: row.servings,
      maxPrepMinutes: row.max_prep_minutes,
      cravings: JSON.parse(row.cravings_json) as string[],
      exclusions: JSON.parse(row.exclusions_json) as string[],
      prioritizeIngredients: JSON.parse(
        row.prioritize_ingredients_json,
      ) as string[],
      candidates: JSON.parse(row.candidates_json) as WorkingContextCandidate[],
      updatedAt: row.updated_at,
    };
  }

  saveWorkingContext(context: WorkingContext): WorkingContext {
    this.sqlite.db
      .prepare(
        `INSERT INTO working_contexts (
          conversation_id, meal_slot, servings, max_prep_minutes,
          cravings_json, exclusions_json, prioritize_ingredients_json,
          candidates_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          meal_slot = excluded.meal_slot,
          servings = excluded.servings,
          max_prep_minutes = excluded.max_prep_minutes,
          cravings_json = excluded.cravings_json,
          exclusions_json = excluded.exclusions_json,
          prioritize_ingredients_json = excluded.prioritize_ingredients_json,
          candidates_json = excluded.candidates_json,
          updated_at = excluded.updated_at`,
      )
      .run(
        context.conversationId,
        context.mealSlot,
        context.servings,
        context.maxPrepMinutes,
        JSON.stringify(context.cravings),
        JSON.stringify(context.exclusions),
        JSON.stringify(context.prioritizeIngredients),
        JSON.stringify(context.candidates),
        context.updatedAt,
      );
    return structuredClone(context);
  }

  getLatestContextSummary(conversationId: string): ContextSummary | null {
    const row = this.sqlite.db
      .prepare(
        "SELECT * FROM context_summaries WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
      )
      .get(conversationId) as ContextSummaryRow | undefined;
    if (!row) return null;
    return {
      id: row.id,
      conversationId: row.conversation_id,
      confirmedDecisions: JSON.parse(row.confirmed_decisions_json) as string[],
      rejectedOptions: JSON.parse(row.rejected_options_json) as string[],
      mentionedFacts: JSON.parse(row.mentioned_facts_json) as string[],
      openQuestions: JSON.parse(row.open_questions_json) as string[],
      coveredUntilMessageId: row.covered_until_message_id,
      createdAt: row.created_at,
    };
  }

  saveContextSummary(summary: ContextSummary): ContextSummary {
    this.sqlite.db
      .prepare(
        `INSERT INTO context_summaries (
          id, conversation_id, confirmed_decisions_json, rejected_options_json,
          mentioned_facts_json, open_questions_json, covered_until_message_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        summary.id,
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
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    result: row.result_json
      ? (JSON.parse(row.result_json) as Record<string, unknown>)
      : null,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at,
  };
}

export class SqlitePendingActionRepository implements PendingActionRepository {
  constructor(private readonly sqlite: SqliteDatabase) {}

  create(action: PendingAction): PendingAction {
    this.sqlite.db
      .prepare(
        `INSERT INTO pending_actions (
          id, conversation_id, action_type, status, title,
          payload_json, result_json, created_at, expires_at, decided_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        action.id,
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
    const row = this.sqlite.db
      .prepare("SELECT * FROM pending_actions WHERE id = ?")
      .get(id) as PendingActionRow | undefined;
    return row ? mapPendingActionRow(row) : null;
  }

  listByConversation(
    conversationId: string,
    status?: PendingActionStatus,
  ): PendingAction[] {
    const rows = status
      ? (this.sqlite.db
          .prepare(
            "SELECT * FROM pending_actions WHERE conversation_id = ? AND status = ? ORDER BY created_at ASC, rowid ASC",
          )
          .all(conversationId, status) as unknown as PendingActionRow[])
      : (this.sqlite.db
          .prepare(
            "SELECT * FROM pending_actions WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC",
          )
          .all(conversationId) as unknown as PendingActionRow[]);
    return rows.map(mapPendingActionRow);
  }

  update(action: PendingAction): PendingAction {
    this.sqlite.db
      .prepare(
        `UPDATE pending_actions
         SET status = ?, title = ?, payload_json = ?, result_json = ?, decided_at = ?
         WHERE id = ?`,
      )
      .run(
        action.status,
        action.title,
        JSON.stringify(redact(action.payload)),
        action.result ? JSON.stringify(redact(action.result)) : null,
        action.decidedAt,
        action.id,
      );
    return structuredClone(action);
  }
}
