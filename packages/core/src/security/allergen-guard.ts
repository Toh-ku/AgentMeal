export interface AllergenMatch {
  allergen: string;
  matchedTerm: string;
}

export interface AllergenCheckResult {
  blocked: boolean;
  matches: AllergenMatch[];
}

const ALLERGEN_ALIAS_GROUPS: ReadonlyArray<readonly string[]> = [
  ["花生", "花生米", "花生酱", "花生油", "peanut", "peanuts"],
  ["牛奶", "纯牛奶", "鲜奶", "奶酪", "芝士", "黄油", "奶油", "淡奶油", "milk", "dairy"],
  ["鸡蛋", "土鸡蛋", "蛋液", "蛋黄", "蛋白", "egg", "eggs"],
  ["虾", "鲜虾", "虾仁", "对虾", "基围虾", "虾皮", "shrimp", "prawn"],
  ["蟹", "螃蟹", "大闸蟹", "蟹肉", "蟹柳", "crab"],
  ["海鲜", "虾", "鲜虾", "虾仁", "蟹", "螃蟹", "贝", "蛤蜊", "生蚝", "鱿鱼", "扇贝", "seafood", "shellfish"],
  ["坚果", "核桃", "杏仁", "腰果", "开心果", "巴旦木", "夏威夷果", "榛子", "tree nut", "nuts"],
  ["大豆", "黄豆", "豆腐", "豆浆", "豆干", "腐竹", "千张", "soy", "tofu"],
  ["麸质", "小麦", "面粉", "面条", "馒头", "面包", "饺子皮", "gluten", "wheat"],
  ["芝麻", "芝麻酱", "白芝麻", "黑芝麻", "香油", "sesame"],
  ["芒果", "mango"],
  ["蚕豆", "胡豆", "fava bean"],
];

function expandAllergenTerms(allergen: string): string[] {
  const normalized = allergen.trim().toLowerCase();
  if (!normalized) return [];
  const terms = new Set<string>([normalized]);
  for (const group of ALLERGEN_ALIAS_GROUPS) {
    const lowerGroup = group.map((t) => t.toLowerCase());
    if (lowerGroup.some((t) => t === normalized || normalized.includes(t))) {
      for (const term of lowerGroup) {
        terms.add(term);
      }
    }
  }
  return [...terms];
}

function collectStrings(value: unknown, out: string[]): void {
  if (value === null || value === undefined) return;
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, out);
    }
    return;
  }
  if (typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectStrings(v, out);
    }
  }
}

export function checkAllergens(
  allergens: readonly string[],
  input: unknown,
): AllergenCheckResult {
  if (!allergens.length) {
    return { blocked: false, matches: [] };
  }

  const fragments: string[] = [];
  collectStrings(input, fragments);
  const haystack = fragments.join("\n").toLowerCase();
  if (!haystack) {
    return { blocked: false, matches: [] };
  }

  const matches: AllergenMatch[] = [];
  for (const allergen of allergens) {
    const terms = expandAllergenTerms(allergen);
    for (const term of terms) {
      if (haystack.includes(term)) {
        matches.push({ allergen, matchedTerm: term });
        break;
      }
    }
  }

  return {
    blocked: matches.length > 0,
    matches,
  };
}
