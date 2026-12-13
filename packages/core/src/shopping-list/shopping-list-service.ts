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
import type {
  AuditRepository,
  Clock,
  IdGenerator,
  ShoppingListRepository,
  TransactionManager,
} from "../ports/index.js";
import { redact } from "../security/redact.js";

const DECORATION_PREFIXES = [
  "有机",
  "新鲜",
  "绿色",
  "散装",
  "精选",
  "优质",
  "国产",
  "农家",
  "生态",
  "冷鲜",
  "冰鲜",
  "冷冻",
  "速冻",
  "盒装",
  "袋装",
  "瓶装",
  "罐装",
  "净菜",
  "现摘",
  "鲜活",
  "现杀",
  "原味",
  "无公害",
  "全脂",
  "低脂",
  "脱脂",
  "鲜",
  "土",
];

const SYNONYM_MAP: Record<string, string> = {
  西红柿: "番茄",
  大西红柿: "番茄",
  粉西红柿: "番茄",
  圣女果: "小番茄",
  樱桃番茄: "小番茄",
  千禧果: "小番茄",
  马铃薯: "土豆",
  洋芋: "土豆",
  黄心土豆: "土豆",
  花椰菜: "菜花",
  松花菜: "菜花",
  卷心菜: "包菜",
  圆白菜: "包菜",
  大头菜: "包菜",
  甘蓝: "包菜",
  土鸡蛋: "鸡蛋",
  鲜鸡蛋: "鸡蛋",
  柴鸡蛋: "鸡蛋",
  草鸡蛋: "鸡蛋",
  笨鸡蛋: "鸡蛋",
  红壳鸡蛋: "鸡蛋",
  白壳鸡蛋: "鸡蛋",
  鲜土鸡蛋: "鸡蛋",
  纯牛奶: "牛奶",
  鲜牛奶: "牛奶",
  全脂牛奶: "牛奶",
  脱脂牛奶: "牛奶",
  鸡胸: "鸡胸肉",
  鸡小胸: "鸡胸肉",
  生姜: "姜",
  老姜: "姜",
  嫩姜: "姜",
  蒜头: "大蒜",
  紫皮大蒜: "大蒜",
  独头蒜: "大蒜",
  上海青: "青菜",
  油菜: "青菜",
  小白菜: "青菜",
  柿子椒: "青椒",
  甜椒: "青椒",
};

/**
 * Normalizes a Chinese/English ingredient name for deterministic reconciliation
 * between shopping list items and confirmed receipt items.
 */
export function normalizeIngredientName(raw: string): string {
  let text = raw.trim().toLowerCase();
  // Remove bracketed annotations like (约500g), 【优选】, （带皮）
  text = text.replace(/[（(【\[][^）)】\]]*[）)】\]]/g, "");
  // Remove trailing quantity/weight specs like "500g", "1.5kg", "12枚装", "2盒"
  text = text.replace(
    /\s*\d+(?:\.\d+)?\s*(?:kg|g|ml|l|斤|两|克|千克|升|毫升|个|枚|颗|根|把|袋|盒|瓶|罐|听|包|份|片|块|条|只|支)装?\s*$/gi,
    "",
  );
  // Remove whitespace and common punctuation
  text = text.replace(/[\s·•,，.。/\\_-]+/g, "");

  // Check exact synonym match before stripping prefixes (e.g. "鲜土鸡蛋" -> "鸡蛋")
  if (SYNONYM_MAP[text]) {
    return SYNONYM_MAP[text]!;
  }

  // Iteratively strip marketing/packaging prefixes while preserving meaningful root (>= 2 chars)
  let changed = true;
  while (changed) {
    changed = false;
    for (const prefix of DECORATION_PREFIXES) {
      if (text.startsWith(prefix) && text.length - prefix.length >= 2) {
        text = text.slice(prefix.length);
        changed = true;
        break;
      }
    }
    if (SYNONYM_MAP[text]) {
      return SYNONYM_MAP[text]!;
    }
  }

  return SYNONYM_MAP[text] ?? text;
}

/**
 * Checks whether a confirmed receipt item name satisfies a pending shopping list item.
 * Uses exact normalized match or safe suffix match (e.g. "山东红富士苹果" matches "苹果",
 * while "苹果醋" does NOT match "苹果").
 */
export function matchesShoppingItemName(
  receiptItemName: string,
  shoppingNormalizedName: string,
): boolean {
  const receiptNorm = normalizeIngredientName(receiptItemName);
  const targetNorm = normalizeIngredientName(shoppingNormalizedName);
  if (!receiptNorm || !targetNorm) return false;
  if (receiptNorm === targetNorm) return true;

  if (targetNorm.length >= 2 && receiptNorm.length > targetNorm.length) {
    if (receiptNorm.endsWith(targetNorm)) {
      return true;
    }
  }
  if (receiptNorm.length >= 2 && targetNorm.length > receiptNorm.length) {
    if (targetNorm.endsWith(receiptNorm)) {
      return true;
    }
  }

  return false;
}

export class ShoppingListService {
  constructor(
    private readonly repo: ShoppingListRepository,
    private readonly audit: AuditRepository,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly tx?: TransactionManager,
  ) {}

  private runInTx<T>(fn: () => T): T {
    return this.tx ? this.tx.runInTransaction(fn) : fn();
  }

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

    return this.runInTx(() => {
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
    return this.runInTx(() =>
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

    return this.runInTx(() => {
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
    this.runInTx(() => {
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
    return this.runInTx(() => {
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
