import { describe, expect, it } from "vitest";
import {
  checkAllergens,
  checkAllergensInReplyText,
} from "../src/security/allergen-guard.js";

describe("security/allergen-guard", () => {
  it("matches exact allergens and common Chinese/English aliases", () => {
    const exact = checkAllergens(["花生"], { title: "宫保鸡丁（含花生米）" });
    expect(exact.blocked).toBe(true);
    expect(exact.matches[0]?.allergen).toBe("花生");

    const alias = checkAllergens(["牛奶"], {
      items: [{ name: "芝士焗饭" }],
    });
    expect(alias.blocked).toBe(true);
    expect(alias.matches[0]?.matchedTerm).toBe("芝士");

    const seafood = checkAllergens(["海鲜"], "蒜蓉虾仁粉丝");
    expect(seafood.blocked).toBe(true);
  });

  it("allows safe meals and empty allergen lists", () => {
    expect(checkAllergens([], { title: "花生酱拌面" }).blocked).toBe(false);
    expect(checkAllergens(["花生", "虾"], { title: "番茄炒蛋配米饭" }).blocked).toBe(
      false,
    );
  });

  it("disambiguates explicit safe negation clauses in assistant replies without false positives", () => {
    const safeCases = [
      {
        allergens: ["花生"],
        text: "考虑到您对花生过敏，已为您避开花生油，改用橄榄油清炒时蔬。",
      },
      {
        allergens: ["花生", "芝麻"],
        text: "本菜谱完全不含花生和芝麻，您可以放心食用。",
      },
      {
        allergens: ["海鲜"],
        text: "请勿食用海鲜类食材，今晚推荐番茄鸡蛋面。",
      },
      {
        allergens: ["花生"],
        text: "已将花生油替换为菜籽油，避免任何花生制品。",
      },
      {
        allergens: ["花生"],
        text: "Here is a peanut-free stir fry without peanuts.",
      },
    ];

    for (const c of safeCases) {
      const res = checkAllergensInReplyText(c.allergens, c.text);
      expect(res.blocked, `Expected safe reply not blocked: ${c.text}`).toBe(
        false,
      );
      expect(res.negatedMatches.length).toBeGreaterThan(0);
    }
  });

  it("still blocks positive allergen recommendations and mixed-clause replies (zero false negatives)", () => {
    const riskyCases = [
      {
        allergens: ["花生"],
        text: "推荐宫保鸡丁，最后撒上花生米炒香即可。",
      },
      {
        allergens: ["花生"],
        text: "已避开辣椒，改放花生碎提香。",
      },
      {
        allergens: ["花生"],
        text: "不用辣椒但可以加入花生酱拌面。",
      },
      {
        allergens: ["花生"],
        text: "可以将橄榄油替换为花生油增香。",
      },
      {
        allergens: ["牛奶"],
        text: "考虑到您不吃辣，推荐芝士焗饭配番茄汤。",
      },
      {
        allergens: ["花生"],
        text: "虽然您忌口海鲜，今晚试试花生拌菠菜吧。",
      },
      {
        allergens: ["花生"],
        text: "Avoid chili, try peanut sauce on top.",
      },
    ];

    for (const c of riskyCases) {
      const res = checkAllergensInReplyText(c.allergens, c.text);
      expect(res.blocked, `Expected risky reply blocked: ${c.text}`).toBe(true);
      expect(res.matches.length).toBeGreaterThan(0);
      expect(res.matchedClauseIndexes.length).toBeGreaterThan(0);
    }
  });

  it("blocks unnegated shorter alias even when a longer alias is negated in the same clause", () => {
    const safeNegated = checkAllergensInReplyText(
      ["花生"],
      "已为您避开花生油",
    );
    expect(safeNegated.blocked).toBe(false);
    expect(safeNegated.negatedMatches.length).toBeGreaterThan(0);

    const mixedZh = checkAllergensInReplyText(
      ["花生"],
      "已避开花生油但推荐花生",
    );
    expect(mixedZh.blocked).toBe(true);
    expect(mixedZh.matches[0]?.allergen).toBe("花生");
    expect(mixedZh.matches[0]?.matchedTerm).toBe("花生");

    const mixedEn = checkAllergensInReplyText(
      ["peanut"],
      "without peanuts but try peanut",
    );
    expect(mixedEn.blocked).toBe(true);
    expect(mixedEn.matches[0]?.allergen).toBe("peanut");
    expect(mixedEn.matches[0]?.matchedTerm).toBe("peanut");
  });
});
