import type {
  ContextSummary,
  Conversation,
  ListConversationsQuery,
  Message,
  WorkingContext,
  WorkingContextCandidate,
} from "@agent-meal/protocol";
import {
  AppError,
  type ConversationRepository,
  type SaveContextSummaryResult,
} from "@agent-meal/core";
import {
  parseJsonColumn,
  toIsoString,
  toNullableInt,
  toNullableIsoString,
} from "./mappers.js";
import { assertSafeUserId } from "./pools.js";
import type { PgTransactionManager } from "./transaction-manager.js";

interface ConversationRow {
  id: string;
  user_id: string;
  title: string;
  archived_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface MessageRow {
  id: string;
  user_id: string;
  conversation_id: string;
  role: Message["role"];
  content: string;
  tool_name: string | null;
  tool_call_id: string | null;
  metadata_json: unknown;
  seq_no: string | number;
  created_at: Date | string;
}

interface WorkingContextRow {
  conversation_id: string;
  user_id: string;
  meal_slot: WorkingContext["mealSlot"];
  servings: number | null;
  max_prep_minutes: number | null;
  cravings_json: unknown;
  exclusions_json: unknown;
  prioritize_ingredients_json: unknown;
  candidates_json: unknown;
  updated_at: Date | string;
}

interface ContextSummaryRow {
  id: string;
  user_id: string;
  conversation_id: string;
  confirmed_decisions_json: unknown;
  rejected_options_json: unknown;
  mentioned_facts_json: unknown;
  open_questions_json: unknown;
  covered_until_message_id: string;
  seq_no: string | number;
  created_at: Date | string;
}

function mapConversationRow(row: ConversationRow): Conversation {
  return {
    id: row.id,
    title: row.title,
    archivedAt: toNullableIsoString(row.archived_at),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapMessageRow(row: MessageRow): Message {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    role: row.role,
    content: row.content,
    toolName: row.tool_name,
    toolCallId: row.tool_call_id,
    metadata: parseJsonColumn<Record<string, unknown> | null>(
      row.metadata_json,
      null,
    ),
    createdAt: toIsoString(row.created_at),
  };
}

function mapWorkingContextRow(row: WorkingContextRow): WorkingContext {
  return {
    conversationId: row.conversation_id,
    mealSlot: row.meal_slot,
    servings: toNullableInt(row.servings),
    maxPrepMinutes: toNullableInt(row.max_prep_minutes),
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
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapContextSummaryRow(row: ContextSummaryRow): ContextSummary {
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
    createdAt: toIsoString(row.created_at),
  };
}

export class PgConversationRepository implements ConversationRepository {
  private readonly userId: string;

  constructor(
    private readonly txManager: PgTransactionManager,
    userId: string,
  ) {
    this.userId = assertSafeUserId(userId);
  }

  async createConversation(conversation: Conversation): Promise<Conversation> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query<ConversationRow>(
        `INSERT INTO conversations (
           id, user_id, title, archived_at, created_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, user_id, title, archived_at, created_at, updated_at`,
        [
          conversation.id,
          this.userId,
          conversation.title,
          conversation.archivedAt,
          conversation.createdAt,
          conversation.updatedAt,
        ],
      );
      return mapConversationRow(res.rows[0]!);
    });
  }

  async findConversationById(id: string): Promise<Conversation | null> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const res = await client.query<ConversationRow>(
        `SELECT id, user_id, title, archived_at, created_at, updated_at
         FROM conversations
         WHERE user_id = $1 AND id = $2`,
        [this.userId, id],
      );
      return res.rows[0] ? mapConversationRow(res.rows[0]) : null;
    });
  }

  async listConversations(
    options?: ListConversationsQuery,
  ): Promise<Conversation[]> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const clauses: string[] = ["user_id = $1"];
      const params: unknown[] = [this.userId];

      if (options?.archivedOnly) {
        clauses.push("archived_at IS NOT NULL");
      } else if (!options?.includeArchived) {
        clauses.push("archived_at IS NULL");
      }

      let limitClause = "";
      if (options?.limit !== undefined) {
        params.push(Math.max(1, options.limit));
        limitClause = `LIMIT $${params.length}`;
      }

      const res = await client.query<ConversationRow>(
        `SELECT id, user_id, title, archived_at, created_at, updated_at
         FROM conversations
         WHERE ${clauses.join(" AND ")}
         ORDER BY updated_at DESC, id DESC
         ${limitClause}`,
        params,
      );
      return res.rows.map(mapConversationRow);
    });
  }

  async updateConversation(conversation: Conversation): Promise<Conversation> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query<ConversationRow>(
        `UPDATE conversations
         SET title = $3,
             archived_at = $4,
             updated_at = $5
         WHERE user_id = $1 AND id = $2
         RETURNING id, user_id, title, archived_at, created_at, updated_at`,
        [
          this.userId,
          conversation.id,
          conversation.title,
          conversation.archivedAt,
          conversation.updatedAt,
        ],
      );
      if (!res.rows[0]) {
        throw new Error(
          `Conversation not found for update: ${conversation.id}`,
        );
      }
      return mapConversationRow(res.rows[0]);
    });
  }

  async deleteConversation(id: string): Promise<boolean> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query(
        `DELETE FROM conversations WHERE user_id = $1 AND id = $2`,
        [this.userId, id],
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  async appendMessage(message: Message): Promise<Message> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query<MessageRow>(
        `INSERT INTO messages (
           id, user_id, conversation_id, role, content, tool_name,
           tool_call_id, metadata_json, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
         RETURNING id, user_id, conversation_id, role, content, tool_name,
                   tool_call_id, metadata_json, seq_no, created_at`,
        [
          message.id,
          this.userId,
          message.conversationId,
          message.role,
          message.content,
          message.toolName,
          message.toolCallId,
          message.metadata !== null ? JSON.stringify(message.metadata) : null,
          message.createdAt,
        ],
      );
      return mapMessageRow(res.rows[0]!);
    });
  }

  async listMessages(conversationId: string): Promise<Message[]> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const res = await client.query<MessageRow>(
        `SELECT id, user_id, conversation_id, role, content, tool_name,
                tool_call_id, metadata_json, seq_no, created_at
         FROM messages
         WHERE user_id = $1 AND conversation_id = $2
         ORDER BY created_at ASC, seq_no ASC`,
        [this.userId, conversationId],
      );
      return res.rows.map(mapMessageRow);
    });
  }

  async listMessagesAfter(
    conversationId: string,
    afterMessageId: string | null,
  ): Promise<Message[]> {
    if (!afterMessageId) {
      return this.listMessages(conversationId);
    }

    return this.txManager.withTenantRead(this.userId, async (client) => {
      const anchorRes = await client.query<{
        created_at: Date | string;
        seq_no: string | number;
      }>(
        `SELECT created_at, seq_no
         FROM messages
         WHERE user_id = $1 AND conversation_id = $2 AND id = $3`,
        [this.userId, conversationId, afterMessageId],
      );

      if (!anchorRes.rows[0]) {
        const allRes = await client.query<MessageRow>(
          `SELECT id, user_id, conversation_id, role, content, tool_name,
                  tool_call_id, metadata_json, seq_no, created_at
           FROM messages
           WHERE user_id = $1 AND conversation_id = $2
           ORDER BY created_at ASC, seq_no ASC`,
          [this.userId, conversationId],
        );
        return allRes.rows.map(mapMessageRow);
      }

      const anchor = anchorRes.rows[0];
      const res = await client.query<MessageRow>(
        `SELECT id, user_id, conversation_id, role, content, tool_name,
                tool_call_id, metadata_json, seq_no, created_at
         FROM messages
         WHERE user_id = $1
           AND conversation_id = $2
           AND (
             created_at > $3
             OR (created_at = $3 AND seq_no > $4)
           )
         ORDER BY created_at ASC, seq_no ASC`,
        [this.userId, conversationId, anchor.created_at, anchor.seq_no],
      );
      return res.rows.map(mapMessageRow);
    });
  }

  async getWorkingContext(
    conversationId: string,
  ): Promise<WorkingContext | null> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const res = await client.query<WorkingContextRow>(
        `SELECT conversation_id, user_id, meal_slot, servings, max_prep_minutes,
                cravings_json, exclusions_json, prioritize_ingredients_json,
                candidates_json, updated_at
         FROM working_contexts
         WHERE user_id = $1 AND conversation_id = $2`,
        [this.userId, conversationId],
      );
      return res.rows[0] ? mapWorkingContextRow(res.rows[0]) : null;
    });
  }

  async saveWorkingContext(context: WorkingContext): Promise<WorkingContext> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query<WorkingContextRow>(
        `INSERT INTO working_contexts (
           conversation_id, user_id, meal_slot, servings, max_prep_minutes,
           cravings_json, exclusions_json, prioritize_ingredients_json,
           candidates_json, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb, $10)
         ON CONFLICT (conversation_id) DO UPDATE SET
           meal_slot = EXCLUDED.meal_slot,
           servings = EXCLUDED.servings,
           max_prep_minutes = EXCLUDED.max_prep_minutes,
           cravings_json = EXCLUDED.cravings_json,
           exclusions_json = EXCLUDED.exclusions_json,
           prioritize_ingredients_json = EXCLUDED.prioritize_ingredients_json,
           candidates_json = EXCLUDED.candidates_json,
           updated_at = EXCLUDED.updated_at
         RETURNING conversation_id, user_id, meal_slot, servings, max_prep_minutes,
                   cravings_json, exclusions_json, prioritize_ingredients_json,
                   candidates_json, updated_at`,
        [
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
        ],
      );
      return mapWorkingContextRow(res.rows[0]!);
    });
  }

  async getLatestContextSummary(
    conversationId: string,
  ): Promise<ContextSummary | null> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const res = await client.query<ContextSummaryRow>(
        `SELECT id, user_id, conversation_id, confirmed_decisions_json,
                rejected_options_json, mentioned_facts_json, open_questions_json,
                covered_until_message_id, seq_no, created_at
         FROM context_summaries
         WHERE user_id = $1 AND conversation_id = $2
         ORDER BY created_at DESC, seq_no DESC
         LIMIT 1`,
        [this.userId, conversationId],
      );
      return res.rows[0] ? mapContextSummaryRow(res.rows[0]) : null;
    });
  }

  async saveContextSummary(
    summary: ContextSummary,
    options?: { expectedPreviousCoveredUntilMessageId?: string | null },
  ): Promise<SaveContextSummaryResult> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const lockRes = await client.query<{ id: string }>(
        `SELECT id
         FROM conversations
         WHERE user_id = $1 AND id = $2
         FOR UPDATE`,
        [this.userId, summary.conversationId],
      );
      if (!lockRes.rows[0]) {
        throw new AppError({
          code: "NOT_FOUND",
          message: `未找到对话会话: ${summary.conversationId}`,
          statusCode: 404,
        });
      }

      const latestRes = await client.query<ContextSummaryRow>(
        `SELECT id, user_id, conversation_id, confirmed_decisions_json,
                rejected_options_json, mentioned_facts_json, open_questions_json,
                covered_until_message_id, seq_no, created_at
         FROM context_summaries
         WHERE user_id = $1 AND conversation_id = $2
         ORDER BY created_at DESC, seq_no DESC
         LIMIT 1`,
        [this.userId, summary.conversationId],
      );
      const latest = latestRes.rows[0] ?? null;
      const currentCovered = latest ? latest.covered_until_message_id : null;

      if (
        options?.expectedPreviousCoveredUntilMessageId !== undefined &&
        currentCovered !== options.expectedPreviousCoveredUntilMessageId
      ) {
        return {
          saved: false,
          summary: latest ? mapContextSummaryRow(latest) : summary,
        };
      }

      const insertRes = await client.query<ContextSummaryRow>(
        `INSERT INTO context_summaries (
           id, user_id, conversation_id, confirmed_decisions_json,
           rejected_options_json, mentioned_facts_json, open_questions_json,
           covered_until_message_id, created_at
         )
         VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9)
         ON CONFLICT (conversation_id, covered_until_message_id) DO NOTHING
         RETURNING id, user_id, conversation_id, confirmed_decisions_json,
                   rejected_options_json, mentioned_facts_json, open_questions_json,
                   covered_until_message_id, seq_no, created_at`,
        [
          summary.id,
          this.userId,
          summary.conversationId,
          JSON.stringify(summary.confirmedDecisions),
          JSON.stringify(summary.rejectedOptions),
          JSON.stringify(summary.mentionedFacts),
          JSON.stringify(summary.openQuestions),
          summary.coveredUntilMessageId,
          summary.createdAt,
        ],
      );

      if (!insertRes.rows[0]) {
        const existingRes = await client.query<ContextSummaryRow>(
          `SELECT id, user_id, conversation_id, confirmed_decisions_json,
                  rejected_options_json, mentioned_facts_json, open_questions_json,
                  covered_until_message_id, seq_no, created_at
           FROM context_summaries
           WHERE user_id = $1
             AND conversation_id = $2
             AND covered_until_message_id = $3`,
          [
            this.userId,
            summary.conversationId,
            summary.coveredUntilMessageId,
          ],
        );
        return {
          saved: false,
          summary: existingRes.rows[0]
            ? mapContextSummaryRow(existingRes.rows[0])
            : latest
              ? mapContextSummaryRow(latest)
              : summary,
        };
      }

      return {
        saved: true,
        summary: mapContextSummaryRow(insertRes.rows[0]),
      };
    });
  }
}
