import { describe, expect, it } from "vitest";
import {
  ShoppingListService,
  matchesShoppingItemName,
  normalizeIngredientName,
} from "../src/index.js";
import {
  FakeClock,
  InMemoryAuditRepository,
  InMemoryDatabase,
  InMemoryShoppingListRepository,
  SequentialIdGenerator,
} from "@agent-meal/fakes";

describe("Shopping list normalization, reconciliation, and CRUD", () => {
  it("normalizes Chinese produce prefixes, quantities, and synonyms deterministically", () => {
    expect(normalizeIngredientName("有机西红柿 500g")).toBe("番茄");
    expect(normalizeIngredientName("新鲜大西红柿（散装）")).toBe("番茄");
    expect(normalizeIngredientName("鲜土鸡蛋 12枚装")).toBe("鸡蛋");
    expect(normalizeIngredientName("农家马铃薯 1kg")).toBe("土豆");
    expect(normalizeIngredientName("全脂纯牛奶 1L")).toBe("牛奶");
    expect(normalizeIngredientName("冷鲜鸡胸 400g")).toBe("鸡胸肉");
  });

  it("matches receipt items accurately without false positives", () => {
    expect(matchesShoppingItemName("番茄 500g", "西红柿")).toBe(true);
    expect(matchesShoppingItemName("山东红富士苹果", "苹果")).toBe(true);
    expect(matchesShoppingItemName("鲜土鸡蛋 12枚", "鸡蛋")).toBe(true);
    // Must not falsely match vinegar/oil with raw fruit/nut
    expect(matchesShoppingItemName("苹果醋 500ml", "苹果")).toBe(false);
    expect(matchesShoppingItemName("花生油 1L", "花生")).toBe(false);
    expect(matchesShoppingItemName("西蓝花", "西红柿")).toBe(false);
  });

  it("deduplicates pending items by normalizedName, reconciles on receipt confirm, and allows restore", () => {
    const db = new InMemoryDatabase();
    const repo = new InMemoryShoppingListRepository(db);
    const audit = new InMemoryAuditRepository(db);
    const clock = new FakeClock("2026-12-11T08:00:00.000Z");
    const ids = new SequentialIdGenerator();
    const service = new ShoppingListService(repo, audit, clock, ids);

    const first = service.add({
      name: "西红柿",
      category: "vegetable",
      quantity: 500,
      unit: "g",
      source: "manual",
    });
    expect(first.merged).toBe(false);
    expect(first.item.normalizedName).toBe("番茄");

    // Adding synonym merges into existing pending item instead of creating duplicate
    const second = service.add({
      name: "有机番茄",
      category: "vegetable",
      quantity: 600,
      unit: "g",
      source: "agent_proposal",
      notes: "做番茄滑蛋",
    });
    expect(second.merged).toBe(true);
    expect(second.item.id).toBe(first.item.id);
    expect(second.item.quantity).toBe(600);
    expect(service.list({ status: "pending" })).toHaveLength(1);

    const milk = service.add({
      name: "鲜牛奶",
      category: "egg_dairy",
      quantity: 1,
      unit: "盒",
      source: "low_stock",
    });
    expect(milk.merged).toBe(false);

    // Reconcile against confirmed receipt containing "番茄" and "鸡蛋"
    const reconciled = service.reconcileWithReceiptItems(
      "draft_001",
      ["番茄 500g", "鲜土鸡蛋 12枚"],
      "2026-12-11T09:00:00.000Z",
    );
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]?.id).toBe(first.item.id);
    expect(reconciled[0]?.status).toBe("purchased");
    expect(reconciled[0]?.linkedDraftId).toBe("draft_001");

    // Milk remains pending
    const remainingPending = service.list({ status: "pending" });
    expect(remainingPending.map((i) => i.name)).toEqual(["鲜牛奶"]);

    // Restore reconciled item back to pending clears purchasedAt and linkedDraftId
    const restored = service.update(first.item.id, { status: "pending" });
    expect(restored.status).toBe("pending");
    expect(restored.linkedDraftId).toBeNull();
    expect(restored.purchasedAt).toBeNull();
  });
});
