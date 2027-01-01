export interface AllergenMatch {
  allergen: string;
  matchedTerm: string;
}

export interface AllergenCheckResult {
  blocked: boolean;
  matches: AllergenMatch[];
}

export interface ReplyAllergenCheckResult {
  blocked: boolean;
  matches: AllergenMatch[];
  negatedMatches: AllergenMatch[];
  matchedClauseIndexes: number[];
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
].map((group) => group.map((t) => t.toLowerCase()));

const EXPANDED_TERMS_CACHE = new Map<string, readonly string[]>();

function expandAllergenTerms(allergen: string): readonly string[] {
  const normalized = allergen.trim().toLowerCase();
  if (!normalized) return [];
  const cached = EXPANDED_TERMS_CACHE.get(normalized);
  if (cached) return cached;

  const terms = new Set<string>([normalized]);
  for (const lowerGroup of ALLERGEN_ALIAS_GROUPS) {
    if (lowerGroup.some((t) => t === normalized || normalized.includes(t))) {
      for (const term of lowerGroup) {
        terms.add(term);
      }
    }
  }
  const sorted = [...terms].sort((a, b) => b.length - a.length);
  if (EXPANDED_TERMS_CACHE.size < 256) {
    EXPANDED_TERMS_CACHE.set(normalized, sorted);
  }
  return sorted;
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

const CLAUSE_SPLIT_REGEX = /[。！？!?\n；;，,]+/;

const PREFIX_NEGATION_REGEX =
  /(?:不含|没有放|没放|不放|不加|未加|未含|无添加|避开|避免|去掉|去除|剔除|排除|禁用|禁止|切勿|请勿|勿食|勿用|不能吃|不要吃|不可食用|不要放|不要加|不要用|不用|忌食|忌吃|忌|严禁|对|without\s+|avoid(?:ing)?\s+|no\s+|free\s+of\s+|allergic\s+to\s+)/gi;

const BLOCKED_TRANSITION_REGEX =
  /(?:但|但是|不过|可是|而是|改为|改放|改用|换成|换用|替换成|替换为|建议|推荐|可以吃|来做|加点|放点|搭配|配|炒|拌|焖|炖|烤|煎|煮|撒|淋|蘸|\bbut\b|\binstead\b|\buse\b|\badd\b|\btry\b)/i;

const SUFFIX_NEGATION_REGEX =
  /^(?:等)?(?:类|制品|食材|油|酱|粉)?(?:过敏|过敏原|禁忌|忌口|需避开|已避开|已去除|已去掉|已剔除|已排除|已替换|替换为|替换成|换成|改用|不可食用|不能吃|不要吃|勿食|勿用|-free\b|\s+free\b|\s+allergy\b|\s+allergen\b)/i;

function isOccurrenceSafelyNegated(
  clauseLower: string,
  index: number,
  termLength: number,
): boolean {
  const suffix = clauseLower.slice(index + termLength, index + termLength + 16).trimStart();
  if (SUFFIX_NEGATION_REGEX.test(suffix)) {
    return true;
  }

  const windowStart = Math.max(0, index - 20);
  const prefixWindow = clauseLower.slice(windowStart, index);
  let lastNegEnd = -1;
  let lastNegMatch = "";
  PREFIX_NEGATION_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PREFIX_NEGATION_REGEX.exec(prefixWindow)) !== null) {
    lastNegEnd = match.index + match[0].length;
    lastNegMatch = match[0];
  }

  if (lastNegEnd === -1) {
    return false;
  }

  const between = prefixWindow.slice(lastNegEnd);
  // "对..." only counts as safe negation when followed by an allergy suffix (handled above)
  if (lastNegMatch === "对") {
    return false;
  }
  if (between.length > 14) {
    return false;
  }
  if (BLOCKED_TRANSITION_REGEX.test(between)) {
    return false;
  }

  return true;
}

/**
 * Deterministic clause-level allergen check for assistant natural-language replies (ADR 0012).
 * Tool calls and PendingAction gates MUST continue using strict zero-exemption `checkAllergens()`.
 */
export function checkAllergensInReplyText(
  allergens: readonly string[],
  replyText: string,
): ReplyAllergenCheckResult {
  if (!allergens.length || !replyText.trim()) {
    return {
      blocked: false,
      matches: [],
      negatedMatches: [],
      matchedClauseIndexes: [],
    };
  }

  const clauses = replyText
    .split(CLAUSE_SPLIT_REGEX)
    .map((c) => c.trim())
    .filter((c) => c.length > 0);

  const riskyByAllergen = new Map<string, AllergenMatch>();
  const negatedByAllergen = new Map<string, AllergenMatch>();
  const matchedClauseIndexSet = new Set<number>();

  const expandedPerAllergen = allergens.map((allergen) => ({
    allergen,
    terms: expandAllergenTerms(allergen),
  }));

  for (let clauseIdx = 0; clauseIdx < clauses.length; clauseIdx += 1) {
    const clauseLower = clauses[clauseIdx]!.toLowerCase();

    for (const { allergen, terms } of expandedPerAllergen) {
      const coveredSpans: Array<{ start: number; end: number }> = [];

      for (const term of terms) {
        let searchFrom = 0;
        while (searchFrom < clauseLower.length) {
          const idx = clauseLower.indexOf(term, searchFrom);
          if (idx === -1) break;
          const end = idx + term.length;

          const alreadyCovered = coveredSpans.some(
            (span) => idx >= span.start && end <= span.end,
          );
          if (alreadyCovered) {
            searchFrom = idx + 1;
            continue;
          }

          coveredSpans.push({ start: idx, end });
          const safe = isOccurrenceSafelyNegated(clauseLower, idx, term.length);
          if (safe) {
            if (!negatedByAllergen.has(allergen)) {
              negatedByAllergen.set(allergen, { allergen, matchedTerm: term });
            }
          } else {
            if (!riskyByAllergen.has(allergen)) {
              riskyByAllergen.set(allergen, { allergen, matchedTerm: term });
            }
            matchedClauseIndexSet.add(clauseIdx);
          }

          searchFrom = end;
        }
      }
    }
  }

  const matches = [...riskyByAllergen.values()];
  const negatedMatches = [...negatedByAllergen.values()].filter(
    (m) => !riskyByAllergen.has(m.allergen),
  );

  return {
    blocked: matches.length > 0,
    matches,
    negatedMatches,
    matchedClauseIndexes: [...matchedClauseIndexSet].sort((a, b) => a - b),
  };
}
