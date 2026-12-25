import { describe, expect, it } from "vitest";
import { computeExpiresAt } from "../src/date-utils.js";
import type { ProfileRepository } from "../src/ports/index.js";
import { REDACTED_PLACEHOLDER } from "../src/security/redact.js";
import { CrossImageOverlapDedupOp } from "../src/intake/pipeline/operators/cross-image-overlap-dedup-op.js";
import { DraftAllergenFlagOp } from "../src/intake/pipeline/operators/draft-allergen-flag-op.js";
import { IngredientCanonicalizeOp } from "../src/intake/pipeline/operators/ingredient-canonicalize-op.js";
import { NonFoodFilterOp } from "../src/intake/pipeline/operators/non-food-filter-op.js";
import {
  ReceiptPiiScrubOp,
  scrubReceiptText,
} from "../src/intake/pipeline/operators/receipt-pii-scrub-op.js";
import { ShelfLifeAndLocationEnrichOp } from "../src/intake/pipeline/operators/shelf-life-location-enrich-op.js";
import {
  UnitAndQuantityCrossCheckOp,
  convertToComparableMeasure,
} from "../src/intake/pipeline/operators/unit-quantity-crosscheck-op.js";
import type {
  ReceiptPipelineContext,
  WorkingDraftItem,
} from "../src/intake/pipeline/types.js";

function makeCtx(
  overrides: Partial<ReceiptPipelineContext> = {},
): ReceiptPipelineContext {
  return {
    sourceType: "receipt_photo",
    nowIso: "2026-12-25T10:00:00.000Z",
    inputImageCount: 1,
    dedupedImageCount: 1,
    cacheHit: false,
    reusedFromDraftId: null,
    duplicateOfDraftId: null,
    reusedDraft: null,
    purchasedAt: "2026-12-25T08:00:00.000Z",
    droppedItemCount: 0,
    ...overrides,
  };
}

function makeItem(overrides: Partial<WorkingDraftItem> = {}): WorkingDraftItem {
  return {
    rawText: "散装有机菠菜 320g",
    name: "菠菜",
    canonicalName: null,
    category: "vegetable",
    quantity: 320,
    unit: "g",
    location: "fridge",
    estimatedShelfLifeDays: 3,
    expiresAt: "2026-12-28T08:00:00.000Z",
    confidence: 0.94,
    selected: true,
    isFood: true,
    allergenWarnings: [],
    operatorNotes: [],
    ...overrides,
  };
}

describe("Stage 3 Operator 1: ReceiptPiiScrubOp", () => {
  const op = new ReceiptPiiScrubOp();

  it("scrubs phones, landlines, bank cards, order serials, and residential addresses", () => {
    expect(scrubReceiptText("会员13900001111 散装菠菜 320g")).toBe(
      `会员${REDACTED_PLACEHOLDER} 散装菠菜 320g`,
    );
    expect(scrubReceiptText("联系手机 138-1234-5678")).toBe(
      `联系手机 ${REDACTED_PLACEHOLDER}`,
    );
    expect(scrubReceiptText("电话 138 1234 5678 / 010-12345678")).toBe(
      `电话 ${REDACTED_PLACEHOLDER} / ${REDACTED_PLACEHOLDER}`,
    );
    expect(scrubReceiptText("客服 0755-88886666")).toBe(
      `客服 ${REDACTED_PLACEHOLDER}`,
    );

    // Bank card numbers (grouped, raw, masked, tail)
    expect(scrubReceiptText("银行卡 6222 0212 3456 7890")).not.toMatch(/\d{4}/);
    expect(scrubReceiptText("卡号 6222-0212-3456-7890-123")).not.toMatch(/\d{4}/);
    expect(scrubReceiptText("支付 6222021234567890123")).not.toMatch(/\d{4}/);
    expect(scrubReceiptText("银行卡尾号5678")).toBe(REDACTED_PLACEHOLDER);
    expect(scrubReceiptText("卡号: ****5678")).toBe(REDACTED_PLACEHOLDER);

    // Order / transaction serials
    expect(scrubReceiptText("订单号: ORD202612250001")).toBe(
      REDACTED_PLACEHOLDER,
    );
    expect(scrubReceiptText("流水号：2026122500123456")).toBe(
      REDACTED_PLACEHOLDER,
    );
    expect(scrubReceiptText("Order #20261225-9988")).toBe(REDACTED_PLACEHOLDER);
    expect(scrubReceiptText("NO.202612250001")).toBe(REDACTED_PLACEHOLDER);
    expect(scrubReceiptText("20261225000123456789")).toBe(REDACTED_PLACEHOLDER);

    // Residential addresses
    const addr1 = scrubReceiptText(
      "北京市朝阳区建国路88号3栋2单元501室 鲜牛奶 950ml",
    );
    expect(addr1).toContain(REDACTED_PLACEHOLDER);
    expect(addr1).not.toContain("建国路88号");
    expect(addr1).toContain("鲜牛奶 950ml");

    const addr2 = scrubReceiptText(
      "收货地址：上海市浦东新区张杨路500弄12号302室",
    );
    expect(addr2).toBe(REDACTED_PLACEHOLDER);

    const addr3 = scrubReceiptText("中山路108号201室");
    expect(addr3).toBe(REDACTED_PLACEHOLDER);
  });

  it("does not corrupt clean food names, weights, or normal English words", () => {
    const cleanSamples = [
      "散装有机菠菜 320g",
      "低温鲜牛奶 950ml*1盒",
      "龙须挂面 400g/袋",
      "新鲜草莓 500g 1号礼盒",
      "老北京酸奶 180g",
      "山东红富士苹果 500g",
      "normalized organic milk",
    ];
    for (const sample of cleanSamples) {
      expect(scrubReceiptText(sample)).toBe(sample);
    }
  });

  it("scrubs rawText, name, and canonicalName and records pii_scrubbed + modifiedCount", () => {
    const items = [
      makeItem({
        rawText: "散装有机菠菜 320g 会员13900001111",
        name: "菠菜",
        canonicalName: "菠菜",
      }),
      makeItem({
        rawText: "精品五花肉 480g",
        name: "五花肉 订单号:ORD202612250001",
        canonicalName: "五花肉 138-1234-5678",
      }),
      makeItem({
        rawText: "龙须挂面 400g/袋",
        name: "挂面",
        canonicalName: "挂面",
      }),
    ];

    const res = op.execute(items, makeCtx());
    expect(res.metrics.inputCount).toBe(3);
    expect(res.metrics.outputCount).toBe(3);
    expect(res.metrics.modifiedCount).toBe(2);
    expect(res.value[0]!.rawText).not.toContain("13900001111");
    expect(res.value[0]!.operatorNotes).toContain("pii_scrubbed");
    expect(res.value[1]!.name).not.toContain("ORD202612250001");
    expect(res.value[1]!.canonicalName).not.toContain("138-1234-5678");
    expect(res.value[1]!.operatorNotes).toContain("pii_scrubbed");
    expect(res.value[2]!.operatorNotes).not.toContain("pii_scrubbed");
  });
});

describe("Stage 3 Operator 2: NonFoodFilterOp", () => {
  const op = new NonFoodFilterOp();

  it("filters bags, fees, discounts, and household goods when misclassified as food", () => {
    const nonFoodNames = [
      "大号购物袋",
      "环保袋",
      "塑料袋",
      "手提袋",
      "马甲袋",
      "保温冰袋",
      "干冰",
      "泡沫箱",
      "纸箱",
      "礼盒袋",
      "配送费",
      "运费",
      "打包费",
      "餐盒费",
      "满减",
      "满50减10",
      "优惠券",
      "红包抵扣",
      "积分抵扣",
      "会员折扣",
      "找零",
      "抹零",
      "抽纸",
      "卫生纸",
      "湿巾",
      "垃圾袋",
      "保鲜膜",
      "锡纸",
      "一次性餐具",
      "一次性筷子",
      "洗洁精",
      "洗衣液",
      "洗发水",
      "牙膏",
      "电池",
      "钢丝球",
    ];

    const items = nonFoodNames.map((name) =>
      makeItem({
        rawText: `${name} 1个`,
        name,
        category: "other",
        quantity: 1,
        unit: "个",
        isFood: true,
        selected: true,
      }),
    );

    const res = op.execute(items, makeCtx());
    expect(res.metrics.filteredCount).toBe(nonFoodNames.length);
    expect(res.metrics.modifiedCount).toBe(nonFoodNames.length);
    for (const item of res.value) {
      expect(item.isFood).toBe(false);
      expect(item.selected).toBe(false);
      expect(item.category).toBe("non_food");
      expect(item.operatorNotes).toContain("non_food_rule_filtered");
    }
  });

  it("does NOT falsely filter whitelisted food items or foods with promo text in rawText", () => {
    const foodItems = [
      makeItem({ rawText: "蒙牛袋装牛奶 250ml", name: "袋装牛奶" }),
      makeItem({ rawText: "五常袋装大米 5kg", name: "袋装大米" }),
      makeItem({ rawText: "鲜土盒装鸡蛋 12枚", name: "盒装鸡蛋" }),
      makeItem({ rawText: "新鲜打包菜 1颗", name: "打包菜" }),
      makeItem({ rawText: "农家手撕包菜 500g", name: "手撕包菜" }),
      makeItem({ rawText: "圆包菜 600g", name: "包菜" }),
      makeItem({ rawText: "挪威冰鲜三文鱼 250g", name: "冰鲜三文鱼" }),
      makeItem({ rawText: "老冰糖 400g", name: "冰糖" }),
      makeItem({ rawText: "香草冰激凌 1盒", name: "冰激凌" }),
      makeItem({ rawText: "抹茶冰淇淋 1盒", name: "冰淇淋" }),
      makeItem({ rawText: "新疆纸皮核桃 500g", name: "纸皮核桃" }),
      makeItem({ rawText: "秘制油纸包鸡 1只", name: "油纸包鸡" }),
      makeItem({ rawText: "罐装可乐 330ml", name: "罐装可乐" }),
      makeItem({ rawText: "瓶装酸奶 250ml", name: "瓶装酸奶" }),
      makeItem({ rawText: "蒜蓉锡纸花甲 1份", name: "锡纸花甲" }),
      makeItem({
        rawText: "有机西红柿 500g (满减优惠 立减3元)",
        name: "西红柿",
      }),
      makeItem({
        rawText: "三文鱼刺身 200g 赠送保温冰袋",
        name: "三文鱼",
      }),
    ];

    const res = op.execute(foodItems, makeCtx());
    expect(res.metrics.filteredCount).toBe(0);
    expect(res.metrics.modifiedCount).toBe(0);
    for (const item of res.value) {
      expect(item.isFood).toBe(true);
      expect(item.selected).toBe(true);
      expect(item.operatorNotes).not.toContain("non_food_rule_filtered");
    }
  });

  it("keeps already-marked non-food items without double-counting filteredCount", () => {
    const items = [
      makeItem({
        rawText: "大号可降解购物袋",
        name: "购物袋",
        category: "non_food",
        isFood: false,
        selected: false,
      }),
    ];
    const res = op.execute(items, makeCtx());
    expect(res.metrics.filteredCount).toBe(0);
    expect(res.metrics.modifiedCount).toBe(0);
    expect(res.value[0]!.isFood).toBe(false);
    expect(res.value[0]!.selected).toBe(false);
  });
});

describe("Stage 3 Operator 3: IngredientCanonicalizeOp", () => {
  const op = new IngredientCanonicalizeOp();

  it("cleans promo/channel/weight noise while preserving rawText and standard names", () => {
    const items = [
      makeItem({
        rawText: "【限时特惠】山姆有机散装西红柿 500g",
        name: "【限时特惠】山姆有机散装西红柿 500g",
      }),
      makeItem({ rawText: "手工玉米猪肉水饺 500g", name: "冷冻水饺" }),
      makeItem({ rawText: "嫩豆腐 2盒", name: "嫩豆腐" }),
      makeItem({ rawText: "手写散称菌菇", name: "鲜香菇" }),
      makeItem({ rawText: "精品五花肉 480g", name: "五花肉" }),
      makeItem({ rawText: "鲜活基围虾 300g", name: "基围虾" }),
      makeItem({ rawText: "低温鲜牛奶 950ml*1盒", name: "鲜牛奶" }),
      makeItem({ rawText: "龙须挂面 400g/袋", name: "挂面" }),
      makeItem({
        rawText: "大号购物袋",
        name: "购物袋",
        category: "non_food",
        isFood: false,
        selected: false,
      }),
    ];

    const res = op.execute(items, makeCtx());
    expect(res.metrics.modifiedCount).toBe(1);

    // Noisy name cleaned + canonicalized + rawText preserved
    expect(res.value[0]!.name).toBe("有机散装西红柿");
    expect(res.value[0]!.canonicalName).toBe("番茄");
    expect(res.value[0]!.rawText).toBe("【限时特惠】山姆有机散装西红柿 500g");
    expect(res.value[0]!.operatorNotes).toContain("canonicalized_name");

    // Clean standard names preserved untouched
    expect(res.value[1]!.name).toBe("冷冻水饺");
    expect(res.value[2]!.name).toBe("嫩豆腐");
    expect(res.value[3]!.name).toBe("鲜香菇");
    expect(res.value[4]!.name).toBe("五花肉");
    expect(res.value[5]!.name).toBe("基围虾");
    expect(res.value[6]!.name).toBe("鲜牛奶");
    expect(res.value[6]!.canonicalName).toBe("牛奶");
    expect(res.value[7]!.name).toBe("挂面");
    for (let i = 1; i <= 7; i += 1) {
      expect(res.value[i]!.operatorNotes).not.toContain("canonicalized_name");
    }

    // Non-food untouched
    expect(res.value[8]!.canonicalName).toBeNull();
  });
});

describe("Stage 3 Operator 4: UnitAndQuantityCrossCheckOp", () => {
  const op = new UnitAndQuantityCrossCheckOp();

  it("converts comparable measures accurately across mass, volume, count, and other", () => {
    expect(convertToComparableMeasure(2, "斤")).toEqual({
      dimension: "mass",
      value: 1000,
      unit: "g",
    });
    expect(convertToComparableMeasure(5, "两")).toEqual({
      dimension: "mass",
      value: 250,
      unit: "g",
    });
    expect(convertToComparableMeasure(1.5, "kg")).toEqual({
      dimension: "mass",
      value: 1500,
      unit: "g",
    });
    expect(convertToComparableMeasure(2, "升")).toEqual({
      dimension: "volume",
      value: 2000,
      unit: "ml",
    });
    expect(convertToComparableMeasure(12, "枚")).toEqual({
      dimension: "count",
      value: 12,
      unit: "个",
    });
    expect(convertToComparableMeasure(1, "打")).toEqual({
      dimension: "count",
      value: 12,
      unit: "个",
    });
  });

  it("normalizes Chinese/variant units on food items", () => {
    const items = [
      makeItem({ rawText: "土豆 2斤", name: "土豆", quantity: 2, unit: "斤" }),
      makeItem({ rawText: "生姜 5两", name: "生姜", quantity: 5, unit: "两" }),
      makeItem({ rawText: "大米 1.5kg", name: "大米", quantity: 1.5, unit: "kg" }),
      makeItem({ rawText: "鸡蛋 1公斤", name: "鸡蛋", quantity: 1, unit: "公斤" }),
      makeItem({ rawText: "大豆油 1.5L", name: "大豆油", quantity: 1.5, unit: "L" }),
      makeItem({ rawText: "鲜牛奶 500毫升", name: "鲜牛奶", quantity: 500, unit: "毫升" }),
      makeItem({ rawText: "菠菜 300克", name: "菠菜", quantity: 300, unit: "克" }),
    ];

    const res = op.execute(items, makeCtx());
    expect(res.value.map((i) => [i.quantity, i.unit])).toEqual([
      [1000, "g"],
      [250, "g"],
      [1500, "g"],
      [1000, "g"],
      [1500, "ml"],
      [500, "ml"],
      [300, "g"],
    ]);
    expect(res.metrics.modifiedCount).toBe(7);
  });

  it("fixes missed multipliers and generic container units using rawText specs", () => {
    const items = [
      makeItem({
        rawText: "低温鲜牛奶 950ml*2",
        name: "鲜牛奶",
        quantity: 950,
        unit: "ml",
      }),
      makeItem({
        rawText: "低温鲜牛奶 950ml×2盒",
        name: "鲜牛奶",
        quantity: 2,
        unit: "盒",
      }),
      makeItem({
        rawText: "纯牛奶 250ml x 6",
        name: "纯牛奶",
        quantity: 1,
        unit: "份",
      }),
      makeItem({
        rawText: "手工水饺 500g*3",
        name: "水饺",
        quantity: 500,
        unit: "g",
      }),
      makeItem({
        rawText: "龙须挂面 500g/袋",
        name: "挂面",
        quantity: 1,
        unit: "袋",
      }),
      makeItem({
        rawText: "龙须挂面 500g/袋",
        name: "挂面",
        quantity: 2,
        unit: "袋",
      }),
    ];

    const res = op.execute(items, makeCtx());
    expect(res.value.map((i) => [i.quantity, i.unit])).toEqual([
      [1900, "ml"],
      [1900, "ml"],
      [1500, "ml"],
      [1500, "g"],
      [500, "g"],
      [1000, "g"],
    ]);
    for (const item of res.value) {
      expect(item.operatorNotes).toContain("unit_quantity_crosscheck_adjusted");
    }
  });

  it("lowers confidence on strong conflicts and preserves exact existing fixture behavior", () => {
    const items = [
      // Strong mismatch (>20% without multiplier)
      makeItem({
        rawText: "精品五花肉 500g",
        name: "五花肉",
        quantity: 100,
        unit: "g",
        confidence: 0.95,
      }),
      // Dimension mismatch (ml vs g)
      makeItem({
        rawText: "鲜牛奶 950ml",
        name: "鲜牛奶",
        quantity: 950,
        unit: "g",
        confidence: 0.92,
      }),
      // Existing fixture cases that MUST stay exact
      makeItem({
        rawText: "散装有机菠菜 320g",
        name: "菠菜",
        quantity: 320,
        unit: "g",
        confidence: 0.94,
      }),
      makeItem({
        rawText: "低温鲜牛奶 950ml*1盒",
        name: "鲜牛奶",
        quantity: 950,
        unit: "ml",
        confidence: 0.97,
      }),
      makeItem({
        rawText: "鲜土鸡蛋 12枚",
        name: "鸡蛋",
        quantity: 12,
        unit: "个",
        confidence: 0.95,
      }),
      makeItem({
        rawText: "嫩豆腐 2盒",
        name: "嫩豆腐",
        quantity: 2,
        unit: "盒",
        confidence: 0.88,
      }),
    ];

    const res = op.execute(items, makeCtx());
    expect(res.value[0]!.confidence).toBeLessThanOrEqual(0.65);
    expect(res.value[0]!.operatorNotes).toContain("unit_quantity_conflict");

    expect(res.value[1]!.confidence).toBeLessThanOrEqual(0.65);
    expect(res.value[1]!.operatorNotes).toContain("unit_quantity_conflict");

    // Existing fixtures completely untouched
    expect([res.value[2]!.quantity, res.value[2]!.unit]).toEqual([320, "g"]);
    expect([res.value[3]!.quantity, res.value[3]!.unit]).toEqual([950, "ml"]);
    expect([res.value[4]!.quantity, res.value[4]!.unit]).toEqual([12, "个"]);
    expect([res.value[5]!.quantity, res.value[5]!.unit]).toEqual([2, "盒"]);
    for (let i = 2; i <= 5; i += 1) {
      expect(res.value[i]!.operatorNotes).toEqual([]);
    }
  });
});

describe("Stage 3 Operator 5: CrossImageOverlapDedupOp", () => {
  const op = new CrossImageOverlapDedupOp();

  it("merges multi-image overlap duplicates within 5% tolerance and keeps higher confidence", () => {
    const items = [
      makeItem({
        rawText: "散装有机菠菜 320g",
        name: "菠菜",
        canonicalName: "菠菜",
        quantity: 320,
        unit: "g",
        confidence: 0.82,
        operatorNotes: ["note_a"],
      }),
      makeItem({
        rawText: "菠菜 325g",
        name: "有机菠菜",
        canonicalName: "菠菜",
        quantity: 325,
        unit: "g",
        confidence: 0.95,
        operatorNotes: ["note_b"],
      }),
      makeItem({
        rawText: "鲜牛奶 950ml",
        name: "鲜牛奶",
        canonicalName: "牛奶",
        quantity: 950,
        unit: "ml",
        confidence: 0.9,
      }),
      makeItem({
        rawText: "纯牛奶 0.95L",
        name: "纯牛奶",
        canonicalName: "牛奶",
        quantity: 0.95,
        unit: "L",
        confidence: 0.9,
      }),
    ];

    const res = op.execute(items, makeCtx({ dedupedImageCount: 2 }));
    expect(res.value).toHaveLength(2);
    expect(res.metrics.mergedCount).toBe(2);

    // Higher confidence wins for 菠菜
    expect(res.value[0]!.confidence).toBe(0.95);
    expect(res.value[0]!.operatorNotes).toEqual([
      "note_b",
      "note_a",
      "merged_overlap_duplicate",
    ]);

    // Tie-break keeps earlier item for 牛奶
    expect(res.value[1]!.name).toBe("鲜牛奶");
    expect(res.value[1]!.operatorNotes).toContain("merged_overlap_duplicate");
  });

  it("merges duplicated lines on single image only when rawText similarity is high", () => {
    const items = [
      makeItem({
        rawText: "低温鲜牛奶 950ml*1盒",
        name: "鲜牛奶",
        canonicalName: "牛奶",
        quantity: 950,
        unit: "ml",
        confidence: 0.96,
      }),
      makeItem({
        rawText: "低温鲜牛奶 950ml 1盒",
        name: "鲜牛奶",
        canonicalName: "牛奶",
        quantity: 950,
        unit: "ml",
        confidence: 0.88,
      }),
      // Different rawText on single image should NOT be merged
      makeItem({
        rawText: "品牌A 低温奶 950ml",
        name: "牛奶",
        canonicalName: "牛奶",
        quantity: 950,
        unit: "ml",
        confidence: 0.91,
      }),
    ];

    const res = op.execute(items, makeCtx({ dedupedImageCount: 1 }));
    expect(res.value).toHaveLength(2);
    expect(res.metrics.mergedCount).toBe(1);
    expect(res.value[0]!.operatorNotes).toContain("merged_overlap_duplicate");
  });

  it("NEVER merges distinct package sizes of the same food", () => {
    const items = [
      makeItem({
        rawText: "鲜土鸡蛋 12个",
        name: "鸡蛋",
        canonicalName: "鸡蛋",
        quantity: 12,
        unit: "个",
      }),
      makeItem({
        rawText: "鲜土鸡蛋 30个",
        name: "鸡蛋",
        canonicalName: "鸡蛋",
        quantity: 30,
        unit: "个",
      }),
      makeItem({
        rawText: "鲜牛奶 250ml",
        name: "牛奶",
        canonicalName: "牛奶",
        quantity: 250,
        unit: "ml",
      }),
      makeItem({
        rawText: "鲜牛奶 1000ml",
        name: "牛奶",
        canonicalName: "牛奶",
        quantity: 1000,
        unit: "ml",
      }),
    ];

    const res = op.execute(items, makeCtx({ dedupedImageCount: 2 }));
    expect(res.value).toHaveLength(4);
    expect(res.metrics.mergedCount).toBe(0);
  });
});

describe("Stage 3 Operator 6: ShelfLifeAndLocationEnrichOp", () => {
  const op = new ShelfLifeAndLocationEnrichOp();
  const purchasedAt = "2026-12-25T08:00:00.000Z";

  it("enriches missing shelf life and computes expiresAt across food priors", () => {
    const items = [
      makeItem({
        name: "菠菜",
        canonicalName: "菠菜",
        estimatedShelfLifeDays: null,
        expiresAt: null,
        location: "fridge",
      }),
      makeItem({
        name: "嫩豆腐",
        canonicalName: "豆腐",
        category: "egg_dairy",
        estimatedShelfLifeDays: null,
        expiresAt: null,
        location: "fridge",
      }),
      makeItem({
        name: "鸡蛋",
        canonicalName: "鸡蛋",
        category: "egg_dairy",
        estimatedShelfLifeDays: null,
        expiresAt: null,
        location: "fridge",
      }),
      makeItem({
        name: "挂面",
        canonicalName: "挂面",
        category: "staple",
        estimatedShelfLifeDays: null,
        expiresAt: null,
        location: "pantry",
      }),
      makeItem({
        name: "花生油",
        canonicalName: "花生油",
        category: "condiment",
        estimatedShelfLifeDays: null,
        expiresAt: null,
        location: "pantry",
      }),
    ];

    const res = op.execute(items, makeCtx({ purchasedAt }));
    expect(res.metrics.modifiedCount).toBe(5);
    expect(res.value[0]!.estimatedShelfLifeDays).toBe(3);
    expect(res.value[0]!.expiresAt).toBe(computeExpiresAt(purchasedAt, 3));
    expect(res.value[1]!.estimatedShelfLifeDays).toBe(4);
    expect(res.value[2]!.estimatedShelfLifeDays).toBe(21);
    expect(res.value[3]!.estimatedShelfLifeDays).toBe(180);
    expect(res.value[4]!.estimatedShelfLifeDays).toBe(365);
    for (const item of res.value) {
      expect(item.operatorNotes).toContain("shelf_life_enriched");
    }
  });

  it("corrects absurd storage locations and out-of-range shelf lives while respecting freezer and UHT milk", () => {
    const items = [
      // Frozen food wrongly placed in pantry -> forced to freezer
      makeItem({
        name: "冷冻水饺",
        canonicalName: "水饺",
        category: "staple",
        location: "pantry",
        estimatedShelfLifeDays: 90,
      }),
      // Fresh meat in pantry + absurd 60 days -> fridge + 3 days
      makeItem({
        name: "五花肉",
        canonicalName: "五花肉",
        category: "meat",
        location: "pantry",
        estimatedShelfLifeDays: 60,
      }),
      // Fresh seafood in pantry -> fridge
      makeItem({
        name: "基围虾",
        canonicalName: "基围虾",
        category: "seafood",
        location: "pantry",
        estimatedShelfLifeDays: 2,
      }),
      // Leafy greens with absurd 30 days -> 3 days
      makeItem({
        name: "生菜",
        canonicalName: "生菜",
        category: "vegetable",
        location: "fridge",
        estimatedShelfLifeDays: 30,
      }),
      // Fresh meat in freezer with 120 days -> ALLOWED (<= 180d)
      makeItem({
        name: "牛肉",
        canonicalName: "牛肉",
        category: "meat",
        location: "freezer",
        estimatedShelfLifeDays: 120,
        expiresAt: computeExpiresAt(purchasedAt, 120),
      }),
      // UHT milk in pantry -> ALLOWED
      makeItem({
        name: "常温纯牛奶",
        canonicalName: "牛奶",
        category: "egg_dairy",
        location: "pantry",
        estimatedShelfLifeDays: 120,
        expiresAt: computeExpiresAt(purchasedAt, 120),
      }),
      // Non-food untouched
      makeItem({
        name: "购物袋",
        category: "non_food",
        isFood: false,
        selected: false,
        location: "pantry",
        estimatedShelfLifeDays: null,
        expiresAt: null,
      }),
    ];

    const res = op.execute(items, makeCtx({ purchasedAt }));
    expect(res.value[0]!.location).toBe("freezer");
    expect(res.value[0]!.operatorNotes).toContain("location_corrected");

    expect(res.value[1]!.location).toBe("fridge");
    expect(res.value[1]!.estimatedShelfLifeDays).toBe(3);
    expect(res.value[1]!.expiresAt).toBe(computeExpiresAt(purchasedAt, 3));
    expect(res.value[1]!.operatorNotes).toContain("location_corrected");
    expect(res.value[1]!.operatorNotes).toContain("shelf_life_corrected");

    expect(res.value[2]!.location).toBe("fridge");
    expect(res.value[2]!.operatorNotes).toContain("location_corrected");

    expect(res.value[3]!.estimatedShelfLifeDays).toBe(3);
    expect(res.value[3]!.operatorNotes).toContain("shelf_life_corrected");

    // Valid freezer meat & UHT pantry milk untouched
    expect(res.value[4]!.location).toBe("freezer");
    expect(res.value[4]!.estimatedShelfLifeDays).toBe(120);
    expect(res.value[4]!.operatorNotes).toEqual([]);

    expect(res.value[5]!.location).toBe("pantry");
    expect(res.value[5]!.estimatedShelfLifeDays).toBe(120);
    expect(res.value[5]!.operatorNotes).toEqual([]);

    // Non-food untouched
    expect(res.value[6]!.estimatedShelfLifeDays).toBeNull();
    expect(res.value[6]!.operatorNotes).toEqual([]);
  });
});

describe("Stage 3 Operator 7: DraftAllergenFlagOp", () => {
  const op = new DraftAllergenFlagOp();

  it("skips when no allergens are configured", async () => {
    const items = [makeItem({ name: "花生油", rawText: "压榨花生油 900ml" })];
    const res = await op.execute(items, makeCtx({ allergensOverride: [] }));
    expect(res.metrics.status).toBe("skipped");
    expect(res.metrics.modifiedCount).toBe(0);
    expect(res.value[0]!.allergenWarnings).toEqual([]);
  });

  it("flags allergens via override and profileRepo without silently unchecking selected", async () => {
    const fakeProfileRepo: ProfileRepository = {
      get: async () => ({
        id: "default",
        allergens: ["虾", "花生"],
        dislikes: [],
        tastes: [],
        defaultServings: 2,
        appliances: [],
        pantryStaples: [],
        defaultMaxPrepMinutes: 30,
        onboardingCompletedAt: null,
        updatedAt: "2026-12-25T00:00:00.000Z",
      }),
      save: async () => {
        throw new Error("not used");
      },
    };

    const items = [
      makeItem({
        rawText: "鲜活基围虾 300g",
        name: "基围虾",
        canonicalName: "基围虾",
        category: "seafood",
        selected: true,
      }),
      makeItem({
        rawText: "压榨浓香花生油 900ml",
        name: "花生油",
        canonicalName: "花生油",
        category: "condiment",
        selected: true,
      }),
      makeItem({
        rawText: "散装有机菠菜 320g",
        name: "菠菜",
        canonicalName: "菠菜",
        selected: true,
      }),
      makeItem({
        rawText: "花生图案购物袋",
        name: "购物袋",
        category: "non_food",
        isFood: false,
        selected: false,
      }),
    ];

    const res = await op.execute(items, makeCtx({ profileRepo: fakeProfileRepo }));
    expect(res.metrics.status).toBe("ok");
    expect(res.metrics.modifiedCount).toBe(2);

    // Shrimp & peanut flagged, AND selected stays true (ADR 0032)
    expect(res.value[0]!.allergenWarnings.length).toBeGreaterThan(0);
    expect(res.value[0]!.allergenWarnings[0]).toContain("虾");
    expect(res.value[0]!.selected).toBe(true);
    expect(res.value[0]!.operatorNotes).toContain("allergen_flagged");

    expect(res.value[1]!.allergenWarnings.length).toBeGreaterThan(0);
    expect(res.value[1]!.allergenWarnings[0]).toContain("花生");
    expect(res.value[1]!.selected).toBe(true);
    expect(res.value[1]!.operatorNotes).toContain("allergen_flagged");

    // Non-matching food and non-food untouched
    expect(res.value[2]!.allergenWarnings).toEqual([]);
    expect(res.value[3]!.allergenWarnings).toEqual([]);

    // allergensOverride takes precedence over profileRepo
    const overrideRes = await op.execute(
      [makeItem({ name: "鲜牛奶", rawText: "低温鲜牛奶 950ml" })],
      makeCtx({ profileRepo: fakeProfileRepo, allergensOverride: ["牛奶"] }),
    );
    expect(overrideRes.value[0]!.allergenWarnings.length).toBe(1);
    expect(overrideRes.value[0]!.allergenWarnings[0]).toContain("牛奶");
  });
});

describe("Stage 3 full 7-operator chain composition", () => {
  it("cleans, filters, canonicalizes, cross-checks, deduplicates, enriches, and flags end-to-end", async () => {
    const operators = [
      new ReceiptPiiScrubOp(),
      new NonFoodFilterOp(),
      new IngredientCanonicalizeOp(),
      new UnitAndQuantityCrossCheckOp(),
      new CrossImageOverlapDedupOp(),
      new ShelfLifeAndLocationEnrichOp(),
      new DraftAllergenFlagOp(),
    ];

    const ctx = makeCtx({
      dedupedImageCount: 2,
      allergensOverride: ["牛奶", "虾"],
    });

    let items: WorkingDraftItem[] = [
      makeItem({
        rawText: "【限时特惠】山姆有机散装西红柿 500g 会员138-1234-5678",
        name: "【限时特惠】山姆有机散装西红柿 500g",
        quantity: 1,
        unit: "袋",
        estimatedShelfLifeDays: null,
        expiresAt: null,
        confidence: 0.91,
      }),
      makeItem({
        rawText: "西红柿 0.5kg 北京市朝阳区建国路88号3栋501室",
        name: "西红柿",
        quantity: 0.5,
        unit: "kg",
        estimatedShelfLifeDays: null,
        expiresAt: null,
        confidence: 0.85,
      }),
      makeItem({
        rawText: "低温鲜牛奶 950ml*2 订单号:ORD202612250001",
        name: "鲜牛奶",
        category: "egg_dairy",
        quantity: 950,
        unit: "ml",
        location: "pantry",
        estimatedShelfLifeDays: null,
        expiresAt: null,
        confidence: 0.96,
      }),
      makeItem({
        rawText: "生鲜配送保温冰袋",
        name: "保温冰袋",
        category: "other",
        quantity: 1,
        unit: "个",
        location: "pantry",
        isFood: true,
        selected: true,
      }),
    ];

    for (const op of operators) {
      const result = await op.execute(items, ctx);
      items = result.value;
    }

    // Two overlapping tomato entries merged into 1
    expect(items).toHaveLength(3);

    const tomato = items[0]!;
    expect(tomato.canonicalName).toBe("番茄");
    expect(tomato.name).toBe("有机散装西红柿");
    expect(tomato.quantity).toBe(500);
    expect(tomato.unit).toBe("g");
    expect(tomato.rawText).not.toContain("138-1234-5678");
    expect(tomato.estimatedShelfLifeDays).toBe(7);
    expect(tomato.expiresAt).not.toBeNull();
    expect(tomato.operatorNotes).toContain("pii_scrubbed");
    expect(tomato.operatorNotes).toContain("canonicalized_name");
    expect(tomato.operatorNotes).toContain("unit_quantity_crosscheck_adjusted");
    expect(tomato.operatorNotes).toContain("merged_overlap_duplicate");
    expect(tomato.operatorNotes).toContain("shelf_life_enriched");

    const milk = items[1]!;
    expect(milk.quantity).toBe(1900);
    expect(milk.unit).toBe("ml");
    expect(milk.location).toBe("fridge");
    expect(milk.estimatedShelfLifeDays).toBe(7);
    expect(milk.rawText).not.toContain("ORD202612250001");
    expect(milk.allergenWarnings.length).toBeGreaterThan(0);
    expect(milk.selected).toBe(true);

    const icePack = items[2]!;
    expect(icePack.isFood).toBe(false);
    expect(icePack.selected).toBe(false);
    expect(icePack.category).toBe("non_food");
    expect(icePack.operatorNotes).toContain("non_food_rule_filtered");
  });
});
