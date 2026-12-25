export const SANITIZED_SUPERMARKET_RECEIPT_FIXTURE = {
  purchasedAt: "2026-12-06T07:30:00.000Z",
  items: [
    {
      rawText: "鲜土鸡蛋 12枚",
      name: "鸡蛋",
      category: "egg_dairy",
      quantity: 12,
      unit: "个",
      location: "fridge" as const,
      estimatedShelfLifeDays: 14,
      confidence: 0.96,
      isFood: true,
    },
    {
      rawText: "番茄 500g",
      name: "西红柿",
      category: "vegetable",
      quantity: 500,
      unit: "g",
      location: "fridge" as const,
      estimatedShelfLifeDays: 5,
      confidence: 0.93,
      isFood: true,
    },
    {
      rawText: "中号环保购物袋",
      name: "购物袋",
      category: "non_food",
      quantity: 1,
      unit: "个",
      location: "pantry" as const,
      estimatedShelfLifeDays: null,
      confidence: 0.99,
      isFood: false,
    },
  ],
};

export const SAMPLE_PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52,
]);

export const SAMPLE_JPEG_BYTES = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

export const OFFLINE_SUPERMARKET_WEIGHTED_FIXTURE = {
  purchasedAt: "2026-12-06T09:15:00.000Z",
  items: [
    {
      rawText: "散装有机菠菜 320g 会员13900001111",
      name: "菠菜",
      category: "vegetable",
      quantity: 320,
      unit: "g",
      location: "fridge" as const,
      estimatedShelfLifeDays: 3,
      confidence: 0.94,
      isFood: true,
    },
    {
      rawText: "精品五花肉 480g",
      name: "五花肉",
      category: "meat",
      quantity: 480,
      unit: "g",
      location: "fridge" as const,
      estimatedShelfLifeDays: 2,
      confidence: 0.91,
      isFood: true,
    },
    {
      rawText: "手写散称菌菇(模糊)",
      name: "鲜香菇",
      category: "vegetable",
      quantity: 200,
      unit: "g",
      location: "fridge" as const,
      estimatedShelfLifeDays: 4,
      confidence: 0.58,
      isFood: true,
    },
    {
      rawText: "大号可降解购物袋",
      name: "购物袋",
      category: "non_food",
      quantity: 1,
      unit: "个",
      location: "pantry" as const,
      estimatedShelfLifeDays: null,
      confidence: 0.99,
      isFood: false,
    },
  ],
};

export const OFFLINE_APP_ORDER_SCREENSHOT_FIXTURE = {
  purchasedAt: "2026-12-06T10:30:00.000Z",
  items: [
    {
      rawText: "低温鲜牛奶 950ml*1盒",
      name: "鲜牛奶",
      category: "egg_dairy",
      quantity: 950,
      unit: "ml",
      location: "fridge" as const,
      estimatedShelfLifeDays: 7,
      confidence: 0.97,
      isFood: true,
    },
    {
      rawText: "手工玉米猪肉水饺 500g",
      name: "冷冻水饺",
      category: "staple",
      quantity: 500,
      unit: "g",
      location: "freezer" as const,
      estimatedShelfLifeDays: 90,
      confidence: 0.96,
      isFood: true,
    },
    {
      rawText: "龙须挂面 400g/袋",
      name: "挂面",
      category: "staple",
      quantity: 400,
      unit: "g",
      location: "pantry" as const,
      estimatedShelfLifeDays: 180,
      confidence: 0.95,
      isFood: true,
    },
    {
      rawText: "生鲜配送保温冰袋",
      name: "保温冰袋",
      category: "non_food",
      quantity: 1,
      unit: "个",
      location: "pantry" as const,
      estimatedShelfLifeDays: null,
      confidence: 0.99,
      isFood: false,
    },
  ],
};

export const OFFLINE_ALLERGEN_RECEIPT_FIXTURE = {
  purchasedAt: "2026-12-06T11:00:00.000Z",
  items: [
    {
      rawText: "鲜活基围虾 300g",
      name: "基围虾",
      category: "seafood",
      quantity: 300,
      unit: "g",
      location: "fridge" as const,
      estimatedShelfLifeDays: 2,
      confidence: 0.95,
      isFood: true,
    },
    {
      rawText: "压榨浓香花生油 900ml",
      name: "花生油",
      category: "condiment",
      quantity: 900,
      unit: "ml",
      location: "pantry" as const,
      estimatedShelfLifeDays: 365,
      confidence: 0.96,
      isFood: true,
    },
  ],
};

export const OFFLINE_DIRTY_COERCION_FIXTURE = {
  purchasedAt: "",
  items: [
    {
      rawText: "嫩豆腐 2盒",
      name: "嫩豆腐",
      category: "egg_dairy",
      quantity: "2",
      unit: "盒",
      location: "unknown_shelf",
      estimatedShelfLifeDays: "",
      confidence: "0.88",
      isFood: true,
    },
    {
      rawText: "抽纸 1提",
      name: "抽纸",
      category: "non_food",
      quantity: "1",
      unit: "提",
      location: "pantry",
      estimatedShelfLifeDays: null,
      confidence: 0.99,
      isFood: false,
    },
  ],
};
