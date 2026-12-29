import { expect, test } from "@playwright/test";
import {
  closeInventoryModal,
  loginAsE2eAdmin,
  openInventoryModal,
  openSettingsModal,
  SAMPLE_PNG_BUFFER,
  startWebE2eServer,
} from "./helpers/web-e2e-fixture.js";

test.describe("Web UI Shopping List Reconciliation & Expiring Webhook E2E (M10)", () => {
  test("E2E-WEB-SHOPPING-AND-REMINDERS: confirms chat shopping proposal, reconciles on presigned receipt confirm, and configures masked webhook reminder", async ({
    page,
  }) => {
    const server = await startWebE2eServer();
    try {
      await loginAsE2eAdmin(page, server.baseUrl);
      await expect(page.getByTestId("app-shell")).toBeVisible();

      // Wait deterministically for initial profile + conversations hydration & skip onboarding
      if (!process.env.AGENTMEAL_E2E_BASE_URL) {
        await page.getByRole("button", { name: "跳过引导" }).click();
        await expect(page.getByText("今天想吃点什么？")).toBeVisible();
      } else {
        await page.waitForLoadState("networkidle");
        const guide = page.getByTestId("onboarding-guide");
        if (await guide.isVisible().catch(() => false)) {
          await guide.getByRole("button", { name: "跳过引导" }).click();
          await expect(guide).toBeHidden();
        }
      }

      // 1. Ask assistant to propose adding items to shopping list -> approve PendingAction card
      const composer = page.locator("textarea");
      await composer.fill("帮我把西红柿和鲜牛奶加入待买清单");
      const sendBtn = page.getByRole("button", { name: "发送" });
      await expect(sendBtn).toBeEnabled();
      await sendBtn.click();

      await expect(page.getByText("加入待买清单建议")).toBeVisible({
        timeout: 15_000,
      });
      await page.getByRole("button", { name: "确认生效" }).click();
      await expect(page.getByText("已更新")).toBeVisible();

      // 2. Open Inventory modal -> switch to 待买清单 tab -> verify 2 pending items
      await openInventoryModal(page);
      await page.getByRole("tab", { name: /待买清单/ }).click();
      await expect(page.getByText("西红柿", { exact: true })).toBeVisible();
      await expect(page.getByText("鲜牛奶", { exact: true })).toBeVisible();

      // 3. Upload receipt containing 西红柿 & 鸡蛋 -> confirm -> verify auto-reconciliation toast + badge
      await page.getByRole("button", { name: "拍照/小票录入" }).first().click();
      const fileInput = page.locator('input[type="file"]').first();
      await fileInput.setInputFiles({
        name: "receipt.png",
        mimeType: "image/png",
        buffer: SAMPLE_PNG_BUFFER,
      });
      await expect(page.getByText("确认入库")).toBeVisible({ timeout: 15_000 });
      await page.getByRole("button", { name: /确认入库/ }).click();

      await expect(
        page.getByText(/已确认入库 \d+ 项食材，并同步划掉 1 项待买清单/),
      ).toBeVisible({ timeout: 10_000 });
      await expect(page.getByText("已由小票自动核销")).toBeVisible();

      // 4. Close Inventory -> open Settings modal ("提醒与隐私" tab) -> configure Webhook reminder -> test send
      await closeInventoryModal(page);
      await openSettingsModal(page, "提醒与隐私");
      await expect(
        page.getByText("临期食材提醒（Webhook 轻推送）"),
      ).toBeVisible();

      await page.getByLabel("启用每日临期提醒").check();
      // Signing secret field is only shown when Feishu channel is selected
      await expect(page.locator("#reminder-signing-secret")).toBeHidden();
      await page.locator("#reminder-channel").selectOption("feishu");
      await expect(page.locator("#reminder-signing-secret")).toBeVisible();
      await page
        .locator("#reminder-webhook-url")
        .fill("https://open.feishu.cn/open-apis/bot/v2/hook/playwright-secret");
      await page
        .locator("#reminder-signing-secret")
        .fill("playwright-feishu-signing-secret");
      await page.getByRole("button", { name: "保存提醒设置" }).click();

      await expect(
        page.getByText(/临期 Webhook 提醒设置已保存/),
      ).toBeVisible();
      // Plaintext URL and signing secret inputs are cleared & masked placeholders are shown
      await expect(page.locator("#reminder-webhook-url")).toHaveValue("");
      await expect(page.locator("#reminder-webhook-url")).toHaveAttribute(
        "placeholder",
        /https:\/\/open\.feishu\.cn\/…/,
      );
      await expect(page.locator("#reminder-signing-secret")).toHaveValue("");
      await expect(page.locator("#reminder-signing-secret")).toHaveAttribute(
        "placeholder",
        /已保存签名校验密钥/,
      );

      await page.getByRole("button", { name: "发送测试提醒" }).click();
      await expect(page.getByText(/测试提醒已发送/)).toBeVisible({
        timeout: 10_000,
      });
      await expect(page.getByText("已送达")).toBeVisible();

      // Clear saved Feishu signing secret via inline toggle
      await page.getByRole("button", { name: "清空已存密钥" }).click();
      await page.getByRole("button", { name: "保存提醒设置" }).click();
      await expect(
        page.getByRole("button", { name: "清空已存密钥" }),
      ).toBeHidden();
      await expect(page.locator("#reminder-signing-secret")).toHaveAttribute(
        "placeholder",
        /开启「签名校验」后复制密钥/,
      );
    } finally {
      await server.stop();
    }
  });
});
