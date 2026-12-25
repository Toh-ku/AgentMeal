import type {
  OperatorExecutionOutput,
  ReceiptOperator,
  ReceiptPipelineContext,
  WorkingDraftItem,
} from "../types.js";

const NON_FOOD_EXACT_OR_SUBSTRING_KEYWORDS: readonly string[] = [
  // Bags & packaging
  "购物袋",
  "环保袋",
  "塑料袋",
  "手提袋",
  "马甲袋",
  "打包袋",
  "保温袋",
  "保温冰袋",
  "保冷袋",
  "冰袋",
  "干冰",
  "泡沫箱",
  "纸箱",
  "快递箱",
  "包装袋",
  "礼盒袋",
  "无纺布袋",
  "编织袋",
  "手提纸袋",
  // Fees, discounts & totals
  "配送费",
  "运费",
  "外送费",
  "跑腿费",
  "包装费",
  "打包费",
  "餐盒费",
  "餐具费",
  "服务费",
  "满减",
  "优惠券",
  "代金券",
  "立减",
  "红包抵扣",
  "积分抵扣",
  "会员折扣",
  "优惠合计",
  "折扣合计",
  "找零",
  "抹零",
  // Household & daily goods
  "抽纸",
  "纸巾",
  "卷纸",
  "卫生纸",
  "厨房纸",
  "湿巾",
  "棉柔巾",
  "垃圾袋",
  "保鲜膜",
  "保鲜袋",
  "铝箔纸",
  "锡纸",
  "一次性餐具",
  "一次性筷子",
  "一次性杯",
  "一次性手套",
  "洗洁精",
  "洗衣液",
  "洗手液",
  "沐浴露",
  "洗发水",
  "护发素",
  "牙膏",
  "牙刷",
  "香皂",
  "肥皂",
  "清洁剂",
  "消毒液",
  "电池",
  "打火机",
  "抹布",
  "百洁布",
  "钢丝球",
];

const NON_FOOD_PATTERNS: readonly RegExp[] = [
  /满\s*\d+(?:\.\d+)?\s*减\s*\d+(?:\.\d+)?/,
  /(?:配送|运费|外送|跑腿|打包|包装|餐盒|餐具|服务|冰袋)费$/,
  /^(?:门店|平台|会员|商品|订单|运费)?(?:优惠|折扣|抵扣|减免)(?:金额|合计)?$/,
  /^(?:大号|中号|小号|特大号|可降解|加厚)?(?:购物|环保|塑料|手提|马甲|打包|保温|包装|垃圾|保鲜)袋$/,
  /一次性(?:碗|盘|勺|叉|餐盒|杯子|吸管|桌布)/,
];

/**
 * Food items whose names contain substrings superficially close to packaging/ice/paper words
 * and MUST NEVER be misclassified as non-food.
 */
const FOOD_WHITELIST_PATTERNS: readonly RegExp[] = [
  /袋装(?:牛奶|纯牛奶|鲜奶|酸奶|大米|面粉|食盐|白糖|红糖|挂面|豆浆|吐司|面包|坚果|水果|蔬菜|食品|零食|米|面)/,
  /(?:盒装|罐装|瓶装|桶装|听装|杯装)[\u4e00-\u9fa5A-Za-z]{1,}/,
  /(?:打包菜|手撕包菜|圆包菜|牛心包菜|小包菜|包菜)/,
  /(?:冰鲜|冰糖|冰激凌|冰淇淋|冰红茶|冰绿茶|冰美式|冰拿铁|冰粉|冰皮|冰棍|棒冰|沙冰|刨冰)/,
  /(?:纸皮核桃|纸皮烧麦|纸皮包子|油纸包鸡|纸杯蛋糕|糯米纸)/,
  /(?:锡纸花甲|锡纸金针菇|锡纸烤鱼|锡纸排骨|锡纸牛肉|锡纸娃娃菜|锡纸豆腐|锡纸粉丝)/,
];

/**
 * Only allow checking `rawText` as a fallback when `name` itself contains a plausible
 * non-food/fee/packaging cue, preventing real foods like `name: "西红柿"` with
 * `rawText: "有机西红柿 500g (满减优惠)"` from being falsely filtered.
 */
const NAME_NON_FOOD_CUE_REGEX =
  /(?:袋|箱|费|券|减|扣|折|零|纸|巾|膜|具|筷|杯|精|液|露|水|膏|刷|皂|剂|池|机|布|球|冰|包装|优惠|杂项|其他|服务)/;

function appendNote(notes: readonly string[], note: string): string[] {
  return notes.includes(note) ? [...notes] : [...notes, note];
}

function matchesFoodWhitelist(text: string): boolean {
  const normalized = text.replace(/\s+/g, "");
  return FOOD_WHITELIST_PATTERNS.some((pattern) => pattern.test(normalized));
}

function matchesNonFoodRule(text: string): boolean {
  const normalized = text.replace(/\s+/g, "");
  if (!normalized) {
    return false;
  }
  if (matchesFoodWhitelist(normalized)) {
    return false;
  }
  for (const keyword of NON_FOOD_EXACT_OR_SUBSTRING_KEYWORDS) {
    if (normalized.includes(keyword)) {
      return true;
    }
  }
  return NON_FOOD_PATTERNS.some((pattern) => pattern.test(normalized));
}

function isNonFoodItem(item: WorkingDraftItem): boolean {
  const name = item.name.trim();
  const rawText = item.rawText.trim();

  if (name) {
    if (matchesFoodWhitelist(name)) {
      return false;
    }
    if (matchesNonFoodRule(name)) {
      return true;
    }
    if (
      NAME_NON_FOOD_CUE_REGEX.test(name) &&
      rawText &&
      matchesNonFoodRule(rawText)
    ) {
      return true;
    }
    return false;
  }

  return rawText ? matchesNonFoodRule(rawText) : false;
}

export class NonFoodFilterOp
  implements ReceiptOperator<WorkingDraftItem[], WorkingDraftItem[]>
{
  readonly name = "NonFoodFilterOp";
  readonly stage = "post_process" as const;
  readonly version = "1.0.0";

  execute(
    input: WorkingDraftItem[],
    _ctx: ReceiptPipelineContext,
  ): OperatorExecutionOutput<WorkingDraftItem[]> {
    let filteredCount = 0;
    let modifiedCount = 0;

    const output: WorkingDraftItem[] = input.map((item) => {
      if (!isNonFoodItem(item)) {
        return {
          ...item,
          allergenWarnings: [...item.allergenWarnings],
          operatorNotes: [...item.operatorNotes],
        };
      }

      const wasFoodOrSelected = item.isFood || item.selected;
      const categoryChanged = item.category !== "non_food";

      if (wasFoodOrSelected) {
        filteredCount += 1;
        modifiedCount += 1;
      } else if (categoryChanged) {
        modifiedCount += 1;
      }

      return {
        ...item,
        isFood: false,
        selected: false,
        category: "non_food",
        allergenWarnings: [...item.allergenWarnings],
        operatorNotes: wasFoodOrSelected
          ? appendNote(item.operatorNotes, "non_food_rule_filtered")
          : [...item.operatorNotes],
      };
    });

    return {
      value: output,
      metrics: {
        inputCount: input.length,
        outputCount: output.length,
        filteredCount,
        modifiedCount,
        status: "ok",
      },
    };
  }
}
