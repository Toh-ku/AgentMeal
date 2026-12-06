import {
  CreateMealLogInputSchema,
  type CreateMealLogInput,
  type MealLog,
} from "@agent-meal/protocol";
import { AppError } from "../errors.js";
import type {
  AuditRepository,
  Clock,
  IdGenerator,
  MealLogRepository,
} from "../ports/index.js";
import { redact } from "../security/redact.js";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export class MealLogService {
  constructor(
    private readonly repo: MealLogRepository,
    private readonly audit: AuditRepository,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
  ) {}

  create(
    rawInput: CreateMealLogInput,
    actor: "user" | "agent" = "user",
  ): MealLog {
    const input = CreateMealLogInputSchema.parse(rawInput);
    const nowIso = this.clock.now().toISOString();
    const log: MealLog = {
      id: this.ids.nextId("meal"),
      mealDate: input.mealDate ?? nowIso,
      mealSlot: input.mealSlot,
      title: input.title,
      usedItems: input.usedItems,
      notes: input.notes ?? null,
      createdAt: nowIso,
    };
    const created = this.repo.create(log);
    this.audit.append({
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
  }

  listRecent(params: { days?: number; limit?: number } = {}): MealLog[] {
    const limit = params.limit ?? 20;
    const sinceIso =
      params.days !== undefined
        ? new Date(
            this.clock.now().getTime() - params.days * MS_PER_DAY,
          ).toISOString()
        : undefined;
    return this.repo.listRecent({ sinceIso, limit });
  }

  delete(id: string): void {
    const existing = this.repo.findById(id);
    if (!existing) {
      throw new AppError({
        code: "NOT_FOUND",
        message: `未找到餐食记录: ${id}`,
        statusCode: 404,
      });
    }
    this.repo.delete(id);
    this.audit.append({
      id: this.ids.nextId("aud"),
      eventType: "meal_log.deleted",
      actor: "user",
      entityType: "MealLog",
      entityId: existing.id,
      payload: redact({ title: existing.title }),
      createdAt: this.clock.now().toISOString(),
    });
  }
}
