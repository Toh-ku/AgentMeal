import {
  CreateShoppingListItemInputSchema,
  ListShoppingListQuerySchema,
  UpdateShoppingListItemInputSchema,
  type ClearPurchasedShoppingListOutput,
  type CreateShoppingListItemInput,
  type ListShoppingListQuery,
  type ShoppingListItem,
  type ShoppingListSource,
  type UpdateShoppingListItemInput,
} from "@agent-meal/protocol";
import { AppError } from "../errors.js";
import {
  runInOptionalTx,
  type AuditRepository,
  type Clock,
  type IdGenerator,
  type ShoppingListRepository,
  type TransactionManager,
} from "../ports/index.js";
import {
  matchesShoppingItemName,
  normalizeIngredientName,
} from "../inventory/ingredient-normalizer.js";
import { redact } from "../security/redact.js";

export { matchesShoppingItemName, normalizeIngredientName };

export class ShoppingListService {
  constructor(
    private readonly repo: ShoppingListRepository,
    private readonly audit: AuditRepository,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly tx?: TransactionManager,
  ) {}

  list(rawQuery?: ListShoppingListQuery): ShoppingListItem[] {
    const query = rawQuery ? ListShoppingListQuerySchema.parse(rawQuery) : {};
    return this.repo.list(query);
  }

  getById(id: string): ShoppingListItem {
    const found = this.repo.findById(id);
    if (!found) {
      throw new AppError({
        code: "NOT_FOUND",
        message: `未找到采购清单项: ${id}`,
        statusCode: 404,
      });
    }
    return found;
  }

  findByLinkedDraftId(draftId: string): ShoppingListItem[] {
    return this.repo.findByLinkedDraftId(draftId);
  }

  add(
    rawInput: CreateShoppingListItemInput,
    actor: "user" | "agent" = "user",
  ): { item: ShoppingListItem; merged: boolean } {
    const input = CreateShoppingListItemInputSchema.parse(rawInput);
    const nowIso = this.clock.now().toISOString();
    const normalizedName =
      normalizeIngredientName(input.name) || input.name.trim().toLowerCase();

    return runInOptionalTx(this.tx, () => {
      const existingPending =
        this.repo.findPendingByNormalizedName(normalizedName);

      if (existingPending) {
        const mergedItem = this.repo.update({
          ...existingPending,
          quantity: input.quantity ?? existingPending.quantity,
          unit: input.unit ?? existingPending.unit,
          category:
            existingPending.category === "other" && input.category !== "other"
              ? input.category
              : existingPending.category,
          notes: input.notes ?? existingPending.notes,
          updatedAt: nowIso,
        });

        this.audit.append({
          id: this.ids.nextId("aud"),
          eventType: "shopping_list.merged",
          actor,
          entityType: "ShoppingListItem",
          entityId: mergedItem.id,
          payload: redact({
            name: mergedItem.name,
            normalizedName: mergedItem.normalizedName,
            source: input.source,
          }),
          createdAt: nowIso,
        });

        return { item: mergedItem, merged: true };
      }

      const created = this.repo.create({
        id: this.ids.nextId("shop"),
        name: input.name,
        normalizedName,
        category: input.category,
        quantity: input.quantity ?? null,
        unit: input.unit ?? null,
        status: "pending",
        source: input.source,
        notes: input.notes ?? null,
        linkedDraftId: null,
        createdAt: nowIso,
        updatedAt: nowIso,
        purchasedAt: null,
      });

      this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: "shopping_list.created",
        actor,
        entityType: "ShoppingListItem",
        entityId: created.id,
        payload: redact({
          name: created.name,
          normalizedName: created.normalizedName,
          quantity: created.quantity,
          unit: created.unit,
          source: created.source,
        }),
        createdAt: nowIso,
      });

      return { item: created, merged: false };
    });
  }

  addMany(
    entries: Array<{
      name: string;
      category?: string;
      quantity?: number | null;
      unit?: string | null;
      notes?: string | null;
    }>,
    source: ShoppingListSource,
    actor: "user" | "agent" = "user",
  ): Array<{ item: ShoppingListItem; merged: boolean }> {
    return runInOptionalTx(this.tx, () =>
      entries.map((entry) =>
        this.add(
          {
            name: entry.name,
            category: entry.category ?? "other",
            quantity: entry.quantity ?? null,
            unit: entry.unit ?? null,
            source,
            notes: entry.notes ?? null,
          },
          actor,
        ),
      ),
    );
  }

  update(id: string, rawInput: UpdateShoppingListItemInput): ShoppingListItem {
    const input = UpdateShoppingListItemInputSchema.parse(rawInput);
    const nowIso = this.clock.now().toISOString();

    return runInOptionalTx(this.tx, () => {
      const existing = this.getById(id);
      const nextName = input.name ?? existing.name;
      const nextNormalized =
        input.name !== undefined
          ? normalizeIngredientName(input.name) ||
            input.name.trim().toLowerCase()
          : existing.normalizedName;
      const nextStatus = input.status ?? existing.status;

      let nextPurchasedAt = existing.purchasedAt;
      let nextLinkedDraftId = existing.linkedDraftId;
      if (nextStatus === "purchased" && existing.status !== "purchased") {
        nextPurchasedAt = nowIso;
      } else if (nextStatus === "pending" && existing.status !== "pending") {
        nextPurchasedAt = null;
        nextLinkedDraftId = null;
      }

      const updated = this.repo.update({
        ...existing,
        name: nextName,
        normalizedName: nextNormalized,
        category: input.category ?? existing.category,
        quantity:
          input.quantity !== undefined ? input.quantity : existing.quantity,
        unit: input.unit !== undefined ? input.unit : existing.unit,
        status: nextStatus,
        notes: input.notes !== undefined ? input.notes : existing.notes,
        purchasedAt: nextPurchasedAt,
        linkedDraftId: nextLinkedDraftId,
        updatedAt: nowIso,
      });

      this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: "shopping_list.updated",
        actor: "user",
        entityType: "ShoppingListItem",
        entityId: updated.id,
        payload: redact({
          fromStatus: existing.status,
          toStatus: updated.status,
          name: updated.name,
        }),
        createdAt: nowIso,
      });

      return updated;
    });
  }

  remove(id: string): void {
    runInOptionalTx(this.tx, () => {
      const existing = this.getById(id);
      this.repo.delete(id);
      this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: "shopping_list.deleted",
        actor: "user",
        entityType: "ShoppingListItem",
        entityId: id,
        payload: redact({ name: existing.name }),
        createdAt: this.clock.now().toISOString(),
      });
    });
  }

  clearPurchased(): ClearPurchasedShoppingListOutput {
    return runInOptionalTx(this.tx, () => {
      const deletedCount = this.repo.deletePurchased();
      if (deletedCount > 0) {
        this.audit.append({
          id: this.ids.nextId("aud"),
          eventType: "shopping_list.cleared_purchased",
          actor: "user",
          entityType: "ShoppingListItem",
          entityId: null,
          payload: { deletedCount },
          createdAt: this.clock.now().toISOString(),
        });
      }
      return { deletedCount };
    });
  }

  /**
   * Reconciles pending shopping list items against confirmed receipt item names.
   * Caller must invoke inside the same SQLite transaction as draft confirmation.
   */
  reconcileWithReceiptItems(
    draftId: string,
    confirmedItemNames: string[],
    nowIso: string,
  ): ShoppingListItem[] {
    if (confirmedItemNames.length === 0) {
      return [];
    }

    const pendingItems = this.repo.list({ status: "pending" });
    if (pendingItems.length === 0) {
      return [];
    }

    const reconciled: ShoppingListItem[] = [];
    for (const shopItem of pendingItems) {
      const matched = confirmedItemNames.some((receiptName) =>
        matchesShoppingItemName(receiptName, shopItem.normalizedName),
      );
      if (!matched) continue;

      const updated = this.repo.update({
        ...shopItem,
        status: "purchased",
        linkedDraftId: draftId,
        purchasedAt: nowIso,
        updatedAt: nowIso,
      });
      reconciled.push(updated);
    }

    if (reconciled.length > 0) {
      this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: "shopping_list.reconciled",
        actor: "system",
        entityType: "IntakeDraft",
        entityId: draftId,
        payload: redact({
          reconciledCount: reconciled.length,
          reconciledItemIds: reconciled.map((i) => i.id),
          reconciledNames: reconciled.map((i) => i.name),
        }),
        createdAt: nowIso,
      });
    }

    return reconciled;
  }
}
