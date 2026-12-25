import type { StorageLocation } from "@agent-meal/protocol";
import { computeExpiresAt } from "../../../date-utils.js";
import type {
  OperatorExecutionOutput,
  ReceiptOperator,
  ReceiptPipelineContext,
  WorkingDraftItem,
} from "../types.js";

interface ShelfLifePrior {
  defaultDays: number;
  minReasonableDays: number;
  maxReasonableDays: number;
  defaultLocation: StorageLocation;
  allowedLocations: readonly StorageLocation[];
  freezerDefaultDays?: number;
  freezerMaxDays?: number;
}

interface KeywordPriorRule {
  pattern: RegExp;
  prior: ShelfLifePrior;
}

/**
 * Ordered prior-knowledge rules: more specific modifiers (frozen, condiments/oils,
 * dry goods) are checked before generic meat/seafood/vegetable rules so items like
 * "冷冻水饺", "花生油", "蚝油", or "干香菇" match their exact storage/shelf-life prior.
 */
const KEYWORD_PRIOR_RULES: readonly KeywordPriorRule[] = [
  // Frozen foods (must not be left in pantry)
  {
    pattern:
      /(?:冷冻|速冻|水饺|汤圆|手抓饼|冰淇淋|冰激凌|雪糕|棒冰|冰棍|冻虾|冻鱼|冻肉)/,
    prior: {
      defaultDays: 90,
      minReasonableDays: 7,
      maxReasonableDays: 365,
      defaultLocation: "freezer",
      allowedLocations: ["freezer"],
    },
  },
  // Condiments & oils (checked before seafood/peanuts so 蚝油/花生油 match here)
  {
    pattern:
      /(?:花生油|菜籽油|大豆油|玉米油|橄榄油|调和油|香油|芝麻油|食用油|植物油|酱油|生抽|老抽|蚝油|鱼露|陈醋|米醋|白醋|苹果醋|料酒|食盐|海盐|白糖|冰糖|红糖|砂糖|豆瓣酱|甜面酱|番茄酱|辣椒酱|老干妈|芝麻酱|花生酱|沙拉酱|火锅底料|鸡精|味精|十三香|胡椒粉|调味|调料|淀粉|生粉|(?<![奶牛猪鸡鸭鱼])油$|[盐糖醋]$)/,
    prior: {
      defaultDays: 365,
      minReasonableDays: 30,
      maxReasonableDays: 1095,
      defaultLocation: "pantry",
      allowedLocations: ["pantry", "fridge"],
    },
  },
  // Dry goods & staples (checked before mushrooms/tofu/nuts so 干香菇/干木耳/腐竹 match here)
  {
    pattern:
      /(?:挂面|面条|意面|意大利面|方便面|粉丝|粉条|米线|米粉|大米|香米|糯米|黑米|糙米|小米|面粉|燕麦|麦片|杂粮|红豆|绿豆|黑豆|干货|干香菇|干木耳|银耳|紫菜|海带干|虾皮|红枣|枸杞|核桃|杏仁|腰果|开心果|巴旦木)/,
    prior: {
      defaultDays: 180,
      minReasonableDays: 14,
      maxReasonableDays: 730,
      defaultLocation: "pantry",
      allowedLocations: ["pantry", "fridge", "freezer"],
    },
  },
  // Leafy greens
  {
    pattern:
      /(?:菠菜|生菜|青菜|油麦菜|空心菜|香菜|小白菜|芹菜|韭菜|茼蒿|苋菜|菜心|娃娃菜|鸡毛菜|上海青|油菜|蒜苗|小葱|香葱)/,
    prior: {
      defaultDays: 3,
      minReasonableDays: 1,
      maxReasonableDays: 14,
      defaultLocation: "fridge",
      allowedLocations: ["fridge"],
    },
  },
  // Fresh mushrooms
  {
    pattern: /(?:香菇|金针菇|杏鲍菇|平菇|菌菇|口蘑|茶树菇|海鲜菇|蟹味菇|白玉菇|秀珍菇)/,
    prior: {
      defaultDays: 4,
      minReasonableDays: 1,
      maxReasonableDays: 14,
      defaultLocation: "fridge",
      allowedLocations: ["fridge"],
    },
  },
  // Fresh tofu & soy
  {
    pattern: /(?:豆腐|豆干|千张|豆芽|百叶|素鸡|油豆腐)/,
    prior: {
      defaultDays: 4,
      minReasonableDays: 1,
      maxReasonableDays: 14,
      defaultLocation: "fridge",
      allowedLocations: ["fridge"],
    },
  },
  // Pantry-tolerant root vegetables
  {
    pattern: /(?:土豆|马铃薯|洋葱|南瓜|红薯|紫薯|山药|芋头|大蒜|蒜头|生姜|老姜|嫩姜)/,
    prior: {
      defaultDays: 14,
      minReasonableDays: 2,
      maxReasonableDays: 60,
      defaultLocation: "pantry",
      allowedLocations: ["fridge", "pantry"],
    },
  },
  // Other root & hard vegetables
  {
    pattern:
      /(?:番茄|西红柿|小番茄|圣女果|胡萝卜|白萝卜|萝卜|包菜|卷心菜|圆白菜|花菜|菜花|西兰花|青椒|彩椒|辣椒|黄瓜|茄子|冬瓜|丝瓜|苦瓜|西葫芦|莲藕|玉米|豆角|四季豆|毛豆|豌豆|大白菜|白菜)/,
    prior: {
      defaultDays: 7,
      minReasonableDays: 2,
      maxReasonableDays: 30,
      defaultLocation: "fridge",
      allowedLocations: ["fridge", "pantry"],
    },
  },
  // Fresh seafood (fridge 2d, never pantry; freezer up to 120d)
  {
    pattern:
      /(?:基围虾|对虾|鲜虾|虾仁|虾|三文鱼|鳕鱼|鲈鱼|带鱼|黄鱼|鲫鱼|草鱼|鱼|螃蟹|大闸蟹|蟹|蛤蜊|花甲|生蚝|牡蛎|扇贝|鲍鱼|贝|鱿鱼|墨鱼|章鱼)/,
    prior: {
      defaultDays: 2,
      minReasonableDays: 1,
      maxReasonableDays: 7,
      defaultLocation: "fridge",
      allowedLocations: ["fridge", "freezer"],
      freezerDefaultDays: 60,
      freezerMaxDays: 120,
    },
  },
  // Fresh meat (fridge 3d, max 14d, never pantry; freezer up to 180d)
  {
    pattern:
      /(?:猪肉|五花肉|排骨|里脊|梅花肉|肉馅|肉丝|牛肉|牛腩|牛排|肥牛|羊肉|羊排|肥羊|鸡肉|鸡胸肉|鸡胸|鸡腿|鸡翅|鸡爪|鸭肉|鸭腿|鹅肉|培根|火腿)/,
    prior: {
      defaultDays: 3,
      minReasonableDays: 1,
      maxReasonableDays: 14,
      defaultLocation: "fridge",
      allowedLocations: ["fridge", "freezer"],
      freezerDefaultDays: 90,
      freezerMaxDays: 180,
    },
  },
  // UHT / ambient milk (pantry or fridge allowed)
  {
    pattern: /(?:常温奶|常温纯牛奶|纯牛奶)/,
    prior: {
      defaultDays: 7,
      minReasonableDays: 1,
      maxReasonableDays: 180,
      defaultLocation: "fridge",
      allowedLocations: ["fridge", "pantry"],
    },
  },
  // Fresh milk & yogurt
  {
    pattern: /(?:鲜牛奶|鲜奶|低温奶|巴氏奶|酸奶|乳酸菌)/,
    prior: {
      defaultDays: 7,
      minReasonableDays: 1,
      maxReasonableDays: 30,
      defaultLocation: "fridge",
      allowedLocations: ["fridge"],
    },
  },
  // Generic milk / cheese / butter
  {
    pattern: /(?:牛奶|奶酪|芝士|黄油|淡奶油|奶油)/,
    prior: {
      defaultDays: 7,
      minReasonableDays: 1,
      maxReasonableDays: 180,
      defaultLocation: "fridge",
      allowedLocations: ["fridge", "pantry"],
    },
  },
  // Eggs
  {
    pattern: /(?:鸡蛋|鸭蛋|鹌鹑蛋|鹅蛋|皮蛋|咸鸭蛋)/,
    prior: {
      defaultDays: 21,
      minReasonableDays: 3,
      maxReasonableDays: 60,
      defaultLocation: "fridge",
      allowedLocations: ["fridge", "pantry"],
    },
  },
  // Soft / perishable fruits
  {
    pattern: /(?:草莓|蓝莓|树莓|樱桃|车厘子|葡萄|提子|香蕉|芒果|西瓜|桃|猕猴桃|荔枝)/,
    prior: {
      defaultDays: 5,
      minReasonableDays: 1,
      maxReasonableDays: 21,
      defaultLocation: "fridge",
      allowedLocations: ["fridge", "pantry"],
    },
  },
  // Hard fruits
  {
    pattern: /(?:苹果|梨|橙|橘|桔|柑|柚|柠檬|石榴|百香果|牛油果)/,
    prior: {
      defaultDays: 7,
      minReasonableDays: 2,
      maxReasonableDays: 45,
      defaultLocation: "fridge",
      allowedLocations: ["fridge", "pantry"],
    },
  },
];

const CATEGORY_FALLBACK_PRIORS: Readonly<Record<string, ShelfLifePrior>> = {
  vegetable: {
    defaultDays: 5,
    minReasonableDays: 1,
    maxReasonableDays: 30,
    defaultLocation: "fridge",
    allowedLocations: ["fridge", "pantry"],
  },
  fruit: {
    defaultDays: 6,
    minReasonableDays: 1,
    maxReasonableDays: 30,
    defaultLocation: "fridge",
    allowedLocations: ["fridge", "pantry"],
  },
  meat: {
    defaultDays: 3,
    minReasonableDays: 1,
    maxReasonableDays: 14,
    defaultLocation: "fridge",
    allowedLocations: ["fridge", "freezer"],
    freezerDefaultDays: 90,
    freezerMaxDays: 180,
  },
  seafood: {
    defaultDays: 2,
    minReasonableDays: 1,
    maxReasonableDays: 7,
    defaultLocation: "fridge",
    allowedLocations: ["fridge", "freezer"],
    freezerDefaultDays: 60,
    freezerMaxDays: 120,
  },
  egg_dairy: {
    defaultDays: 7,
    minReasonableDays: 1,
    maxReasonableDays: 60,
    defaultLocation: "fridge",
    allowedLocations: ["fridge", "pantry"],
  },
  staple: {
    defaultDays: 180,
    minReasonableDays: 3,
    maxReasonableDays: 730,
    defaultLocation: "pantry",
    allowedLocations: ["pantry", "fridge", "freezer"],
  },
  condiment: {
    defaultDays: 365,
    minReasonableDays: 14,
    maxReasonableDays: 1095,
    defaultLocation: "pantry",
    allowedLocations: ["pantry", "fridge"],
  },
  beverage: {
    defaultDays: 90,
    minReasonableDays: 1,
    maxReasonableDays: 540,
    defaultLocation: "pantry",
    allowedLocations: ["pantry", "fridge"],
  },
  snack: {
    defaultDays: 90,
    minReasonableDays: 3,
    maxReasonableDays: 365,
    defaultLocation: "pantry",
    allowedLocations: ["pantry", "fridge"],
  },
};

function appendNote(notes: readonly string[], note: string): string[] {
  return notes.includes(note) ? [...notes] : [...notes, note];
}

function resolveShelfLifePrior(item: WorkingDraftItem): ShelfLifePrior | null {
  // Check item.name first so storage-sensitive modifiers (e.g. "冷冻牛肉", "鲜牛奶", "常温纯牛奶")
  // match before generic canonical roots ("牛肉", "牛奶"); then fall back to canonicalName.
  const candidates = [item.name, item.canonicalName].filter(
    (s): s is string => typeof s === "string" && s.trim().length > 0,
  );
  for (const text of candidates) {
    for (const rule of KEYWORD_PRIOR_RULES) {
      if (rule.pattern.test(text)) {
        return rule.prior;
      }
    }
  }
  const categoryKey = item.category.trim().toLowerCase();
  return CATEGORY_FALLBACK_PRIORS[categoryKey] ?? null;
}

export class ShelfLifeAndLocationEnrichOp
  implements ReceiptOperator<WorkingDraftItem[], WorkingDraftItem[]>
{
  readonly name = "ShelfLifeAndLocationEnrichOp";
  readonly stage = "post_process" as const;
  readonly version = "1.0.0";

  execute(
    input: WorkingDraftItem[],
    ctx: ReceiptPipelineContext,
  ): OperatorExecutionOutput<WorkingDraftItem[]> {
    const baseIso = ctx.purchasedAt ?? ctx.nowIso;
    let modifiedCount = 0;

    const output: WorkingDraftItem[] = input.map((item) => {
      if (!item.isFood) {
        return {
          ...item,
          allergenWarnings: [...item.allergenWarnings],
          operatorNotes: [...item.operatorNotes],
        };
      }

      const prior = resolveShelfLifePrior(item);
      if (!prior) {
        return {
          ...item,
          allergenWarnings: [...item.allergenWarnings],
          operatorNotes: [...item.operatorNotes],
        };
      }

      let nextLocation = item.location;
      let nextDays = item.estimatedShelfLifeDays;
      let nextExpiresAt = item.expiresAt;
      let nextNotes = [...item.operatorNotes];
      let changed = false;

      // 1. Validate / correct absurd storage locations (e.g. frozen in pantry, fresh meat/seafood in pantry)
      if (!prior.allowedLocations.includes(nextLocation)) {
        nextLocation = prior.defaultLocation;
        nextNotes = appendNote(nextNotes, "location_corrected");
        changed = true;
      }

      // Compute location-aware bounds (e.g. fresh meat/seafood stored in freezer)
      const effectiveDefaultDays =
        nextLocation === "freezer" && prior.freezerDefaultDays !== undefined
          ? prior.freezerDefaultDays
          : prior.defaultDays;
      const effectiveMaxDays =
        nextLocation === "freezer" && prior.freezerMaxDays !== undefined
          ? prior.freezerMaxDays
          : prior.maxReasonableDays;

      // 2. Fill missing shelf life or correct absurd out-of-range values
      if (nextDays === null || nextDays === undefined) {
        nextDays = effectiveDefaultDays;
        nextExpiresAt = computeExpiresAt(baseIso, nextDays);
        nextNotes = appendNote(nextNotes, "shelf_life_enriched");
        changed = true;
      } else if (
        !Number.isFinite(nextDays) ||
        nextDays <= 0 ||
        nextDays < prior.minReasonableDays ||
        nextDays > effectiveMaxDays
      ) {
        nextDays = effectiveDefaultDays;
        nextExpiresAt = computeExpiresAt(baseIso, nextDays);
        nextNotes = appendNote(nextNotes, "shelf_life_corrected");
        changed = true;
      } else if (nextExpiresAt === null) {
        nextExpiresAt = computeExpiresAt(baseIso, nextDays);
        changed = true;
      }

      if (changed) {
        modifiedCount += 1;
      }

      return {
        ...item,
        location: nextLocation,
        estimatedShelfLifeDays: nextDays,
        expiresAt: nextExpiresAt,
        allergenWarnings: [...item.allergenWarnings],
        operatorNotes: nextNotes,
      };
    });

    return {
      value: output,
      metrics: {
        inputCount: input.length,
        outputCount: output.length,
        modifiedCount,
        status: "ok",
      },
    };
  }
}
