export const PROMO_AND_CHANNEL_PREFIXES: readonly string[] = [
  "山姆会员商店",
  "山姆严选",
  "山姆",
  "盒马鲜生",
  "盒马工坊",
  "盒马日日鲜",
  "盒马",
  "叮咚买菜",
  "叮咚",
  "美团买菜",
  "美团优选",
  "小象超市",
  "朴朴超市",
  "朴朴",
  "永辉超市",
  "永辉",
  "大润发",
  "沃尔玛",
  "麦德龙",
  "胖东来",
  "京东七鲜",
  "七鲜",
  "京东自营",
  "天猫超市",
  "会员专享",
  "会员价",
  "限时特惠",
  "限时特价",
  "限时秒杀",
  "今日特价",
  "爆款直降",
  "特惠",
  "特价",
  "秒杀",
  "促销",
  "直降",
  "热销",
  "自营",
  "严选",
  "甄选",
  "优选",
  "精选",
  "特选",
  "精品",
];

export const DECORATION_PREFIXES: readonly string[] = [
  ...PROMO_AND_CHANNEL_PREFIXES,
  "有机",
  "新鲜",
  "绿色",
  "散装",
  "优质",
  "国产",
  "农家",
  "生态",
  "冷鲜",
  "冰鲜",
  "冷冻",
  "速冻",
  "低温",
  "手工",
  "盒装",
  "袋装",
  "瓶装",
  "罐装",
  "净菜",
  "现摘",
  "鲜活",
  "现杀",
  "原味",
  "无公害",
  "全脂",
  "低脂",
  "脱脂",
  "鲜",
  "土",
];

export const SYNONYM_MAP: Readonly<Record<string, string>> = {
  西红柿: "番茄",
  大西红柿: "番茄",
  粉西红柿: "番茄",
  圣女果: "小番茄",
  樱桃番茄: "小番茄",
  千禧果: "小番茄",
  马铃薯: "土豆",
  洋芋: "土豆",
  黄心土豆: "土豆",
  花椰菜: "菜花",
  松花菜: "菜花",
  卷心菜: "包菜",
  圆白菜: "包菜",
  大头菜: "包菜",
  甘蓝: "包菜",
  土鸡蛋: "鸡蛋",
  鲜鸡蛋: "鸡蛋",
  柴鸡蛋: "鸡蛋",
  草鸡蛋: "鸡蛋",
  笨鸡蛋: "鸡蛋",
  红壳鸡蛋: "鸡蛋",
  白壳鸡蛋: "鸡蛋",
  鲜土鸡蛋: "鸡蛋",
  纯牛奶: "牛奶",
  鲜牛奶: "牛奶",
  全脂牛奶: "牛奶",
  脱脂牛奶: "牛奶",
  鸡胸: "鸡胸肉",
  鸡小胸: "鸡胸肉",
  生姜: "姜",
  老姜: "姜",
  嫩姜: "姜",
  蒜头: "大蒜",
  紫皮大蒜: "大蒜",
  独头蒜: "大蒜",
  上海青: "青菜",
  油菜: "青菜",
  小白菜: "青菜",
  柿子椒: "青椒",
  甜椒: "青椒",
};

const SPEC_UNIT_PATTERN =
  "(?:kg|g|ml|l|斤|两|克|千克|升|毫升|个|枚|颗|根|把|袋|盒|瓶|罐|听|包|份|片|块|条|只|支|杯)";

const TRAILING_QUANTITY_SPEC_REGEX = new RegExp(
  `[\\s/·•,，_-]*(?:约\\s*)?\\d+(?:\\.\\d+)?\\s*${SPEC_UNIT_PATTERN}(?:\\s*[*xX×]\\s*\\d+(?:\\.\\d+)?(?:\\s*${SPEC_UNIT_PATTERN})?)?(?:\\s*\\/\\s*${SPEC_UNIT_PATTERN})?装?\\s*$`,
  "i",
);

const TRAILING_SLASH_UNIT_REGEX = new RegExp(
  `[\\s·•,，_-]*\\/\\s*(?:\\d+(?:\\.\\d+)?\\s*)?${SPEC_UNIT_PATTERN}装?\\s*$`,
  "i",
);

const TRAILING_MULTIPLIER_REGEX = new RegExp(
  `[\\s·•,，_-]*[*xX×]\\s*\\d+(?:\\.\\d+)?(?:\\s*${SPEC_UNIT_PATTERN})?装?\\s*$`,
  "i",
);

const BRACKET_ANNOTATION_REGEX = /[（(【\[][^）)】\]]*[）)】\]]/g;

function stripTrailingSpecSuffixes(raw: string): string {
  let text = raw.trim();
  let changed = true;
  while (changed) {
    changed = false;
    for (const pattern of [
      TRAILING_QUANTITY_SPEC_REGEX,
      TRAILING_SLASH_UNIT_REGEX,
      TRAILING_MULTIPLIER_REGEX,
    ]) {
      const next = text.replace(pattern, "").trim();
      if (next.length > 0 && next !== text) {
        text = next;
        changed = true;
        break;
      }
    }
  }
  return text;
}

/**
 * Cleans noisy promo tags, store/channel prefixes, and trailing weight/spec
 * suffixes for user-facing display names while preserving natural Chinese
 * food names (e.g. "冷冻水饺", "嫩豆腐", "鲜香菇", "五花肉", "基围虾", "鲜牛奶", "挂面").
 */
export function cleanDisplayIngredientName(rawName: string): string {
  const original = rawName.trim();
  if (!original) {
    return "";
  }

  let text = original;

  // Strip bracketed promo/spec annotations like 【限时特惠】, [特价], （约500g）
  const withoutBrackets = text.replace(BRACKET_ANNOTATION_REGEX, " ").trim();
  if (withoutBrackets.length > 0) {
    text = withoutBrackets;
  } else {
    // Entire string was bracketed (e.g. "【西红柿】"): unwrap outer brackets
    const unwrapped = text.replace(/^[（(【\[]+|[）)】\]]+$/g, "").trim();
    if (unwrapped.length > 0) {
      text = unwrapped;
    }
  }

  // Strip leading store/channel/promo prefixes while preserving meaningful root (>= 2 chars)
  let changed = true;
  while (changed) {
    changed = false;
    text = text.replace(/^[\s·•,，:：/_-]+/, "");
    for (const prefix of PROMO_AND_CHANNEL_PREFIXES) {
      if (text.startsWith(prefix)) {
        const candidate = text.slice(prefix.length).replace(/^[\s·•,，:：/_-]+/, "");
        if (candidate.length >= 2) {
          text = candidate;
          changed = true;
          break;
        }
      }
    }
  }

  // Strip trailing weight/volume/count/multiplier/packaging specs
  text = stripTrailingSpecSuffixes(text);

  // Clean leftover leading/trailing punctuation and collapse whitespace
  text = text
    .replace(/^[\s·•,，:：/_-]+|[\s·•,，:：/_-]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  return text || original;
}

/**
 * Normalizes a Chinese/English ingredient name for deterministic reconciliation
 * between shopping list items and confirmed receipt items.
 */
export function normalizeIngredientName(raw: string): string {
  let text = raw.trim().toLowerCase();
  // Remove bracketed annotations like (约500g), 【优选】, （带皮）
  text = text.replace(BRACKET_ANNOTATION_REGEX, "");
  // Remove trailing quantity/weight/multiplier specs like "500g", "1.5kg", "950ml*2", "12枚装", "/袋"
  text = stripTrailingSpecSuffixes(text);
  // Remove whitespace and common punctuation
  text = text.replace(/[\s·•,，.。/\\_-]+/g, "");

  // Check exact synonym match before stripping prefixes (e.g. "鲜土鸡蛋" -> "鸡蛋")
  if (SYNONYM_MAP[text]) {
    return SYNONYM_MAP[text]!;
  }

  // Iteratively strip marketing/packaging prefixes while preserving meaningful root (>= 2 chars)
  let changed = true;
  while (changed) {
    changed = false;
    for (const prefix of DECORATION_PREFIXES) {
      if (text.startsWith(prefix) && text.length - prefix.length >= 2) {
        text = text.slice(prefix.length);
        changed = true;
        break;
      }
    }
    if (SYNONYM_MAP[text]) {
      return SYNONYM_MAP[text]!;
    }
  }

  return SYNONYM_MAP[text] ?? text;
}

/**
 * Checks whether a confirmed receipt item name satisfies a pending shopping list item.
 * Uses exact normalized match or safe suffix match (e.g. "山东红富士苹果" matches "苹果",
 * while "苹果醋" does NOT match "苹果").
 */
export function matchesShoppingItemName(
  receiptItemName: string,
  shoppingNormalizedName: string,
): boolean {
  const receiptNorm = normalizeIngredientName(receiptItemName);
  const targetNorm = normalizeIngredientName(shoppingNormalizedName);
  if (!receiptNorm || !targetNorm) return false;
  if (receiptNorm === targetNorm) return true;

  if (targetNorm.length >= 2 && receiptNorm.length > targetNorm.length) {
    if (receiptNorm.endsWith(targetNorm)) {
      return true;
    }
  }
  if (receiptNorm.length >= 2 && targetNorm.length > receiptNorm.length) {
    if (targetNorm.endsWith(receiptNorm)) {
      return true;
    }
  }

  return false;
}
