import {
  CreateInventoryItemInputSchema,
  ListInventoryQuerySchema,
  UpdateInventoryItemInputSchema,
  type CreateInventoryItemInput,
  type ExpiringInventoryItem,
  type InventoryItem,
  type ListInventoryQuery,
  type UpdateInventoryItemInput,
} from "@agent-meal/protocol";
import { normalizeNullableUtcIso, normalizeUtcIso } from "../date-utils.js";
import { AppError } from "../errors.js";
import type {
  AuditRepository,
  Clock,
  IdGenerator,
  InventoryRepository,
  TransactionManager,
} from "../ports/index.js";
import { redact } from "../security/redact.js";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function clampQuantity(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.round(value * 1000) / 1000;
}

export function computeDaysRemaining(
  expiresAt: string | null,
  now: Date,
): number | null {
  if (!expiresAt) {
    return null;
  }
  const expTime = Date.parse(expiresAt);
  if (Number.isNaN(expTime)) {
    return null;
  }
  const startOfToday = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  const expDate = new Date(expTime);
  const startOfExp = Date.UTC(
    expDate.getUTCFullYear(),
    expDate.getUTCMonth(),
    expDate.getUTCDate(),
  );
  return Math.floor((startOfExp - startOfToday) / MS_PER_DAY);
}

export class InventoryService {
  constructor(
    private readonly repo: InventoryRepository,
    private readonly audit: AuditRepository,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly tx?: TransactionManager,
  ) {}

  private runInTx<T>(fn: () => T): T {
    return this.tx ? this.tx.runInTransaction(fn) : fn();
  }

  list(rawQuery?: ListInventoryQuery): InventoryItem[] {
    const query = rawQuery ? ListInventoryQuerySchema.parse(rawQuery) : {};
    const items = this.repo.list(query);
    if (query.expiringWithinDays === undefined) {
      return items;
    }
    const now = this.clock.now();
    return items.filter((item) => {
      if (item.status === "consumed" || item.status === "discarded") {
        return false;
      }
      const days = computeDaysRemaining(item.expiresAt, now);
      return days !== null && days <= query.expiringWithinDays!;
    });
  }

  listExpiring(params: {
    withinDays: number;
    includeExpired?: boolean;
    limit?: number;
  }): ExpiringInventoryItem[] {
    const now = this.clock.now();
    const includeExpired = params.includeExpired ?? true;
    const limit = params.limit ?? 20;

    // Push expiry range & status filter down to SQL index (user_id, status, expires_at)
    const startOfTodayMs = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
    );
    const maxExpiresAtIso = new Date(
      startOfTodayMs + (params.withinDays + 1) * MS_PER_DAY - 1,
    ).toISOString();
    const minExpiresAtIso = includeExpired
      ? undefined
      : new Date(startOfTodayMs).toISOString();

    const candidates = this.repo.listExpiring({
      maxExpiresAtIso,
      includeExpired,
      minExpiresAtIso,
      limit,
    });

    const matched: ExpiringInventoryItem[] = [];
    for (const item of candidates) {
      const daysRemaining = computeDaysRemaining(item.expiresAt, now);
      if (daysRemaining === null) continue;
      if (daysRemaining > params.withinDays) continue;
      if (!includeExpired && daysRemaining < 0) continue;
      matched.push({
        ...item,
        daysRemaining,
        isExpired: daysRemaining < 0,
      });
    }

    matched.sort((a, b) => a.daysRemaining - b.daysRemaining);
    return matched.slice(0, limit);
  }

  getById(id: string): InventoryItem {
    const item = this.repo.findById(id);
    if (!item) {
      throw new AppError({
        code: "NOT_FOUND",
        message: `未找到食材库存条目: ${id}`,
        statusCode: 404,
      });
    }
    return item;
  }

  create(rawInput: CreateInventoryItemInput): InventoryItem {
    const input = CreateInventoryItemInputSchema.parse(rawInput);
    const nowIso = this.clock.now().toISOString();
    const qty = clampQuantity(input.quantity);
    const item: InventoryItem = {
      id: this.ids.nextId("inv"),
      name: input.name,
      category: input.category,
      quantity: qty,
      unit: input.unit,
      location: input.location,
      purchasedAt: normalizeUtcIso(input.purchasedAt, nowIso),
      expiresAt: normalizeNullableUtcIso(input.expiresAt),
      sourceDraftId: null,
      status: qty === 0 ? "consumed" : "active",
      notes: input.notes ?? null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    return this.runInTx(() => {
      const created = this.repo.create(item);
      this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: "inventory.created",
        actor: "user",
        entityType: "InventoryItem",
        entityId: created.id,
        payload: redact({
          name: created.name,
          quantity: created.quantity,
          unit: created.unit,
        }),
        createdAt: nowIso,
      });
      return created;
    });
  }

  update(id: string, rawInput: UpdateInventoryItemInput): InventoryItem {
    const input = UpdateInventoryItemInputSchema.parse(rawInput);
    const nowIso = this.clock.now().toISOString();

    return this.runInTx(() => {
      const existing = this.getById(id);
      const nextQty =
        input.quantity !== undefined
          ? clampQuantity(input.quantity)
          : existing.quantity;
      const nextStatus =
        input.status ?? (nextQty === 0 ? "consumed" : existing.status);

      const updated = this.repo.update({
        ...existing,
        name: input.name ?? existing.name,
        category: input.category ?? existing.category,
        quantity: nextQty,
        unit: input.unit ?? existing.unit,
        location: input.location ?? existing.location,
        expiresAt:
          input.expiresAt !== undefined
            ? normalizeNullableUtcIso(input.expiresAt)
            : existing.expiresAt,
        status: nextStatus,
        notes: input.notes !== undefined ? input.notes : existing.notes,
        updatedAt: nowIso,
      });

      this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: "inventory.updated",
        actor: "user",
        entityType: "InventoryItem",
        entityId: updated.id,
        payload: redact({
          previousQty: existing.quantity,
          nextQty: updated.quantity,
          status: updated.status,
        }),
        createdAt: nowIso,
      });
      return updated;
    });
  }

  consume(params: {
    id: string;
    deltaQty?: number;
    markConsumed?: boolean;
  }): { item: InventoryItem; actualDelta: number } {
    const existing = this.getById(params.id);
    const nowIso = this.clock.now().toISOString();
    let nextQty = existing.quantity;
    if (params.markConsumed) {
      nextQty = 0;
    } else if (params.deltaQty !== undefined) {
      nextQty = clampQuantity(existing.quantity - Math.max(0, params.deltaQty));
    }
    const actualDelta = clampQuantity(existing.quantity - nextQty);
    const nextStatus = nextQty === 0 ? "consumed" : existing.status;

    const updated = this.repo.update({
      ...existing,
      quantity: nextQty,
      status: nextStatus,
      updatedAt: nowIso,
    });

    return { item: updated, actualDelta };
  }

  delete(id: string): void {
    this.runInTx(() => {
      const existing = this.getById(id);
      const deleted = this.repo.delete(id);
      if (!deleted) {
        throw new AppError({
          code: "NOT_FOUND",
          message: `未找到食材库存条目: ${id}`,
          statusCode: 404,
        });
      }
      this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: "inventory.deleted",
        actor: "user",
        entityType: "InventoryItem",
        entityId: existing.id,
        payload: redact({ name: existing.name }),
        createdAt: this.clock.now().toISOString(),
      });
    });
  }
}
