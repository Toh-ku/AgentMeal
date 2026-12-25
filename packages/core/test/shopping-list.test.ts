import { describe, expect, it } from "vitest";
import {
  matchesShoppingItemName,
  normalizeIngredientName,
} from "../src/index.js";

describe("Shopping list normalization and receipt matching", () => {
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
});
