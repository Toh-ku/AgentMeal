import { describe, expect, it } from "vitest";
import {
  getCategoryLabel,
  getSmartDecrementStep,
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
});
