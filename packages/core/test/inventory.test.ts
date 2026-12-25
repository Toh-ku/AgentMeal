import { describe, expect, it } from "vitest";
import {
  clampQuantity,
  computeDaysRemaining,
} from "../src/inventory/inventory-service.js";
import {
  formatCalendarDateUtc,
  normalizeCalendarDate,
  normalizeNullableUtcIso,
  normalizeUtcIso,
} from "../src/date-utils.js";

describe("Inventory & date pure helpers", () => {
  it("computes days remaining accurately and handles expiry filtering", () => {
    const now = new Date("2026-12-06T10:00:00.000Z");
    expect(computeDaysRemaining("2026-12-08T00:00:00.000Z", now)).toBe(2);
    expect(computeDaysRemaining("2026-12-05T00:00:00.000Z", now)).toBe(-1);
    expect(computeDaysRemaining(null, now)).toBeNull();
  });

  it("clamps quantities cleanly at 0 with 3 decimal precision", () => {
    expect(clampQuantity(-5)).toBe(0);
    expect(clampQuantity(Number.NaN)).toBe(0);
    expect(clampQuantity(2.3456)).toBe(2.346);
  });

  it("normalizes UTC ISO timestamps and YYYY-MM-DD calendar dates", () => {
    expect(normalizeNullableUtcIso("2026-12-05T08:00:00+08:00")).toBe(
      "2026-12-05T00:00:00.000Z",
    );
    expect(normalizeUtcIso("", "2026-12-06T00:00:00.000Z")).toBe(
      "2026-12-06T00:00:00.000Z",
    );
    const fallback = new Date("2026-12-06T20:00:00.000Z");
    expect(normalizeCalendarDate("2026-12-06T12:30:00.000Z", fallback)).toBe(
      "2026-12-06",
    );
    expect(formatCalendarDateUtc(fallback)).toBe("2026-12-06");
  });
});
