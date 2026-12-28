import { expect, test } from "@playwright/test";
import {
  mainNav,
  loginAsE2eAdmin,
  SAMPLE_JPEG_BUFFER,
  startWebE2eServer,
} from "./helpers/web-e2e-fixture.js";

test.describe("Web UI Browser E2E", () => {
  test("E2E-WEB-CORE-FLOW: receipt draft confirm -> streaming recommendation & WorkingContext removal -> PendingAction approval deducts stock", async ({
    page,
  }) => {
    const server = await startWebE2eServer();
    try {
      await loginAsE2eAdmin(page, server.baseUrl);
      await expect(page.getByTestId("app-shell")).toBeVisible();

      // 1. Go to Inventory and upload a receipt image
      await mainNav(page).getByRole("button", { name: "食材库存", exact: true }).click();
      await page.getByRole("button", { name: "拍照/小票录入" }).click();
      await expect(page.getByText("小票 / 订单截图识别入库")).toBeVisible();

      await page.locator('input[type="file"]').setInputFiles({
        name: "receipt.jpg",
        mimeType: "image/jpeg",
        buffer: SAMPLE_JPEG_BUFFER,
      });

      // Wait for async VLM draft review rows (鸡蛋, 西红柿, 购物袋)
      await expect(page.getByText("确认入库（2 项）")).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByText("非食品（默认不入库）")).toBeVisible();

      // Adjust 鸡蛋 quantity from 12 to 10
      const eggRow = page.locator("div.rounded-xl.border", {
        hasText: "鲜土鸡蛋",
      });
      await eggRow.locator('input[type="number"]').fill("10");

      await page.getByRole("button", { name: /确认入库/ }).click();
      await expect(page.getByText("已确认入库 2 项食材")).toBeVisible();

      // Verify both items appear in inventory with updated quantity
      await expect(page.getByRole("heading", { name: "鸡蛋" })).toBeVisible();
      await expect(page.getByText("10 个")).toBeVisible();
      await expect(page.getByRole("heading", { name: "西红柿" })).toBeVisible();
      await expect(page.getByText("500 g")).toBeVisible();

      // 2. Switch to Chat and request a recommendation
      await mainNav(page).getByRole("button", { name: "今天吃什么", exact: true }).click();
      const textarea = page.locator("textarea");
      await textarea.fill("今晚2人20分钟内推荐吃什么，不要辣");
      await page.getByRole("button", { name: "发送" }).click();

      // Verify recommendation content and WorkingContext chips
      await expect(page.getByText(/番茄滑蛋/).first()).toBeVisible();
      await expect(page.getByText("晚餐")).toBeVisible();
      await expect(page.getByText("2 人份")).toBeVisible();
      await expect(page.getByText("≤ 20 分钟")).toBeVisible();
      await expect(page.getByText("排除：辣")).toBeVisible();

      // Remove one WorkingContext chip and verify persistence across reload
      await page.getByRole("button", { name: "移除约束 排除：辣" }).click();
      await expect(page.getByText("排除：辣")).toBeHidden();

      await page.reload();
      await expect(page.getByText("≤ 20 分钟")).toBeVisible();
      await expect(page.getByText("排除：辣")).toBeHidden();

      // 3. Adopt the dish -> generate PendingAction cards
      await page
        .locator("textarea")
        .fill("就做番茄滑蛋吧，帮我扣减2个鸡蛋并记录晚餐");
      await page.getByRole("button", { name: "发送" }).click();

      await expect(page.getByText("请确认以下更新")).toBeVisible();
      const approveButtons = page.getByRole("button", { name: "确认生效" });
      await expect(approveButtons.first()).toBeVisible();

      // Before approval, inventory MUST remain untouched (still 10 个)
      await mainNav(page).getByRole("button", { name: "食材库存", exact: true }).click();
      await expect(page.getByText("10 个")).toBeVisible();

      // Approve inventory_consume card and verify stock deducts to 8 个
      await mainNav(page).getByRole("button", { name: "今天吃什么", exact: true }).click();
      const consumeCard = page.locator("div.rounded-xl", {
        hasText: "库存扣减建议",
      });
      await consumeCard.getByRole("button", { name: "确认生效" }).click();
      await expect(consumeCard.getByText("已生效")).toBeVisible();

      await mainNav(page).getByRole("button", { name: "食材库存", exact: true }).click();
      await expect(page.getByText("8 个")).toBeVisible();
    } finally {
      await server.stop();
    }
  });
});
