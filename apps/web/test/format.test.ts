import { describe, expect, it } from "vitest";
import {
  formatDateShort,
  fromDateInputValue,
  getCategoryLabel,
  getDaysRemaining,
  getSmartDecrementStep,
  offsetLocalDateInputValue,
  toDateInputValue,
} from "../src/lib/format.js";

describe("format UI helpers", () => {
  it("maps English category keys to Chinese labels and preserves Chinese categories", () => {
    expect(getCategoryLabel("egg")).toBe("蛋类");
    expect(getCategoryLabel("dairy")).toBe("乳制品");
    expect(getCategoryLabel("produce")).toBe("蔬果");
    expect(getCategoryLabel("meat")).toBe("肉禽");
    expect(getCategoryLabel("蔬菜")).toBe("蔬菜");
    expect(getCategoryLabel("")).toBe("其他");
  });

  it("computes sensible decrement steps by unit and remaining quantity", () => {
    expect(getSmartDecrementStep("个", 10)).toEqual({ step: 1, label: "-1" });
    expect(getSmartDecrementStep("g", 500)).toEqual({
      step: 100,
      label: "-100 g",
    });
    expect(getSmartDecrementStep("g", 180)).toEqual({
      step: 50,
      label: "-50 g",
    });
    expect(getSmartDecrementStep("ml", 950)).toEqual({
      step: 100,
      label: "-100 ml",
    });
    expect(getSmartDecrementStep("ml", 60)).toEqual({
      step: 50,
      label: "-50 ml",
    });
    expect(getSmartDecrementStep("kg", 1.5)).toEqual({
      step: 0.5,
      label: "-0.5 kg",
    });
    // Clamps cleanly when remaining quantity is smaller than default step
    expect(getSmartDecrementStep("g", 30)).toEqual({
      step: 30,
      label: "-30 g",
    });
  });

  it("round-trips local calendar expiry dates without positive-offset timezone drift", () => {
    const fixedNow = new Date(2026, 11, 29, 10, 30, 0);
    const todayStr = offsetLocalDateInputValue(0, fixedNow);
    const inThreeDaysStr = offsetLocalDateInputValue(3, fixedNow);

    expect(todayStr).toBe("2026-12-29");
    expect(inThreeDaysStr).toBe("2027-01-01");

    const todayIso = fromDateInputValue(todayStr);
    const threeDaysIso = fromDateInputValue(inThreeDaysStr);
    expect(todayIso).not.toBeNull();
    expect(threeDaysIso).not.toBeNull();

    // Even in UTC+8, selecting today must remain today (0 days remaining), never +1 day
    expect(toDateInputValue(todayIso)).toBe("2026-12-29");
    expect(formatDateShort(todayIso)).toBe("2026-12-29");
    expect(getDaysRemaining(todayIso, fixedNow)).toBe(0);
    expect(getDaysRemaining(threeDaysIso, fixedNow)).toBe(3);
    expect(getDaysRemaining("2026-12-28", fixedNow)).toBe(-1);
  });
});
