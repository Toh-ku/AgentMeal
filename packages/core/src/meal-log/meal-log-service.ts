import {
  CreateMealLogInputSchema,
  type CreateMealLogInput,
  type MealLog,
} from "@agent-meal/protocol";
import {
  MS_PER_DAY,
  formatCalendarDateUtc,
  normalizeCalendarDate,
} from "../date-utils.js";
import { AppError } from "../errors.js";
import {
  runInOptionalTx,
  type AuditRepository,
  type Clock,
  type IdGenerator,
  type MealLogRepository,
  type TransactionManager,
} from "../ports/index.js";
import { redact } from "../security/redact.js";

export class MealLogService {
  constructor(
    private readonly repo: MealLogRepository,
    private readonly audit: AuditRepository,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly tx?: TransactionManager,
  ) {}

  async create(
    rawInput: CreateMealLogInput,
    actor: "user" | "agent" = "user",
  ): Promise<MealLog> {
    const input = CreateMealLogInputSchema.parse(rawInput);
    const now = this.clock.now();
    const nowIso = now.toISOString();
    const mealDate = normalizeCalendarDate(input.mealDate, now);
    const log: MealLog = {
      id: this.ids.nextId("meal"),
      mealDate,
      mealSlot: input.mealSlot,
      title: input.title,
      usedItems: input.usedItems,
      notes: input.notes ?? null,
      createdAt: nowIso,
    };
    return runInOptionalTx(this.tx, async () => {
      const created = await this.repo.create(log);
      await this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: "meal_log.created",
        actor,
        entityType: "MealLog",
        entityId: created.id,
        payload: redact({
          title: created.title,
          mealSlot: created.mealSlot,
          usedItemCount: created.usedItems.length,
        }),
        createdAt: nowIso,
      });
      return created;
    });
  }

  async listRecent(
    params: { days?: number; limit?: number } = {},
  ): Promise<MealLog[]> {
    const limit = params.limit ?? 20;
    const sinceIso =
      params.days !== undefined
        ? formatCalendarDateUtc(
            new Date(this.clock.now().getTime() - params.days * MS_PER_DAY),
          )
        : undefined;
    return this.repo.listRecent({ sinceIso, limit });
  }

  async delete(id: string): Promise<void> {
    await runInOptionalTx(this.tx, async () => {
      const existing = await this.repo.findById(id);
      if (!existing) {
        throw new AppError({
          code: "NOT_FOUND",
          message: `未找到餐食记录: ${id}`,
          statusCode: 404,
        });
      }
      await this.repo.delete(id);
      await this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: "meal_log.deleted",
        actor: "user",
        entityType: "MealLog",
        entityId: existing.id,
        payload: redact({ title: existing.title }),
        createdAt: this.clock.now().toISOString(),
      });
    });
  }
}
