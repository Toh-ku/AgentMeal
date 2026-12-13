import { describe, expect, it } from "vitest";
import {
  InventoryService,
  clampQuantity,
  computeDaysRemaining,
} from "../src/inventory/inventory-service.js";
import { MealLogService } from "../src/meal-log/meal-log-service.js";
import {
  FakeClock,
  InMemoryAuditRepository,
  InMemoryDatabase,
  InMemoryInventoryRepository,
  InMemoryMealLogRepository,
  SequentialIdGenerator,
} from "@agent-meal/fakes";

describe("InventoryService", () => {
  it("computes days remaining accurately and handles expiry filtering", () => {
    const now = new Date("2026-12-06T10:00:00.000Z");
    expect(computeDaysRemaining("2026-12-08T00:00:00.000Z", now)).toBe(2);
    expect(computeDaysRemaining("2026-12-05T00:00:00.000Z", now)).toBe(-1);
    expect(computeDaysRemaining(null, now)).toBeNull();
  });

  it("clamps quantities at 0 and marks consumed when depleted", () => {
    expect(clampQuantity(-5)).toBe(0);
    expect(clampQuantity(2.3456)).toBe(2.346);

    const db = new InMemoryDatabase();
    const service = new InventoryService(
      new InMemoryInventoryRepository(db),
      new InMemoryAuditRepository(db),
      new FakeClock("2026-12-06T08:00:00.000Z"),
      new SequentialIdGenerator(),
    );

    const item = service.create({
      name: "鸡蛋",
      category: "egg_dairy",
      quantity: 4,
      unit: "个",
      location: "fridge",
      expiresAt: "2026-12-08T00:00:00.000Z",
    });

    const consumed = service.consume({ id: item.id, deltaQty: 10 });
    expect(consumed.item.quantity).toBe(0);
    expect(consumed.item.status).toBe("consumed");
    expect(consumed.actualDelta).toBe(4);
  });

  it("stores separate batches independently for same-name ingredients", () => {
    const db = new InMemoryDatabase();
    const service = new InventoryService(
      new InMemoryInventoryRepository(db),
      new InMemoryAuditRepository(db),
      new FakeClock("2026-12-06T08:00:00.000Z"),
      new SequentialIdGenerator(),
    );

    const batch1 = service.create({
      name: "鸡蛋",
      category: "egg_dairy",
      quantity: 4,
      unit: "个",
      location: "fridge",
      expiresAt: "2026-12-07T00:00:00.000Z",
    });
    const batch2 = service.create({
      name: "鸡蛋",
      category: "egg_dairy",
      quantity: 1,
      unit: "盒",
      location: "fridge",
      expiresAt: "2026-12-20T00:00:00.000Z",
    });

    expect(batch1.id).not.toBe(batch2.id);
    const expiring = service.listExpiring({ withinDays: 3 });
    expect(expiring).toHaveLength(1);
    expect(expiring[0]?.id).toBe(batch1.id);
  });

  it("normalizes expiresAt to UTC ISO and filters expired items cleanly", () => {
    const db = new InMemoryDatabase();
    const clock = new FakeClock("2026-12-06T08:00:00.000Z");
    const service = new InventoryService(
      new InMemoryInventoryRepository(db),
      new InMemoryAuditRepository(db),
      clock,
      new SequentialIdGenerator(),
      db,
    );

    const expired = service.create({
      name: "过期酸奶",
      category: "egg_dairy",
      quantity: 1,
      unit: "杯",
      location: "fridge",
      expiresAt: "2026-12-05T08:00:00+08:00",
    });
    const upcoming = service.create({
      name: "嫩豆腐",
      category: "egg_dairy",
      quantity: 1,
      unit: "盒",
      location: "fridge",
      expiresAt: "2026-12-08T08:00:00+08:00",
    });

    expect(expired.expiresAt).toBe("2026-12-05T00:00:00.000Z");
    expect(upcoming.expiresAt).toBe("2026-12-08T00:00:00.000Z");

    const withExpired = service.listExpiring({
      withinDays: 3,
      includeExpired: true,
    });
    expect(withExpired.map((i) => i.id)).toEqual([expired.id, upcoming.id]);

    const withoutExpired = service.listExpiring({
      withinDays: 3,
      includeExpired: false,
    });
    expect(withoutExpired.map((i) => i.id)).toEqual([upcoming.id]);
  });

  it("normalizes mealDate to YYYY-MM-DD so same-day boundary queries never miss records", () => {
    const db = new InMemoryDatabase();
    const clock = new FakeClock("2026-12-06T20:00:00.000Z");
    const mealLogs = new MealLogService(
      new InMemoryMealLogRepository(db),
      new InMemoryAuditRepository(db),
      clock,
      new SequentialIdGenerator(),
      db,
    );

    const created = mealLogs.create({
      mealDate: "2026-12-06T12:30:00.000Z",
      mealSlot: "lunch",
      title: "番茄炒蛋",
      usedItems: [],
    });

    expect(created.mealDate).toBe("2026-12-06");
    // days=0 asks for records on or after today (YYYY-MM-DD); previously failed when comparing against full ISO timestamp
    const todayLogs = mealLogs.listRecent({ days: 0 });
    expect(todayLogs.map((m) => m.id)).toEqual([created.id]);
  });
});
