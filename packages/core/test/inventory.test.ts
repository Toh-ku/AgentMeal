import { describe, expect, it } from "vitest";
import {
  InventoryService,
  clampQuantity,
  computeDaysRemaining,
} from "../src/inventory/inventory-service.js";
import {
  FakeClock,
  InMemoryAuditRepository,
  InMemoryDatabase,
  InMemoryInventoryRepository,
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
});
