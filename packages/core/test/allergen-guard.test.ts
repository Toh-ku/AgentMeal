import { describe, expect, it } from "vitest";
import { checkAllergens } from "../src/security/allergen-guard.js";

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
});
