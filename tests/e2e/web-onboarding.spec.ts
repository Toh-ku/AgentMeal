import { expect, test } from "@playwright/test";
import {
  openSettingsModal,
  startWebE2eServer,
} from "./helpers/web-e2e-fixture.js";

test.describe("Web UI First-Run Onboarding E2E (ADR 0017)", () => {
  test("E2E-WEB-ONBOARDING: guides new user through 3-step setup, opens receipt modal, persists across reload, and supports replay + skip", async ({
    page,
  }) => {
    const server = await startWebE2eServer();
    try {
      // 1. New user self-registers directly with username + password and lands on the 3-step onboarding guide
      await page.goto(server.baseUrl);
      await expect(page.getByText("登录 AgentMeal")).toBeVisible();
      await page.getByRole("button", { name: "注册新账号" }).click();
      await expect(page.getByText("注册 AgentMeal 账号")).toBeVisible();
      await page.getByLabel("用户名").fill("newbie_e2e");
      await page.getByLabel("密码", { exact: true }).fill("NewbiePass123!");
      await page.getByRole("button", { name: "注册并进入" }).click();

      const guide = page.getByTestId("onboarding-guide");
      await expect(guide).toBeVisible();
      await expect(guide.getByText("欢迎，newbie_e2e")).toBeVisible();

      // Step 1: Safety constraints & servings
      await guide.getByRole("button", { name: "花生", exact: true }).click();
      await guide.getByRole("button", { name: "香菜", exact: true }).click();
      await guide.getByRole("button", { name: "3 人", exact: true }).click();
      await guide.getByRole("button", { name: "15 分钟", exact: true }).click();
      await guide.getByRole("button", { name: "下一步" }).click();

      // Step 2: Appliances & pantry staples
      await guide.getByRole("button", { name: "空气炸锅", exact: true }).click();
      await guide.getByRole("button", { name: "一键全选基础调料" }).click();
      await guide.getByRole("button", { name: "下一步" }).click();

      // Step 3: Overview summary -> Save & jump to receipt upload
      await expect(guide.getByText(/过敏原：花生/)).toBeVisible();
      await expect(guide.getByText(/3 人份/)).toBeVisible();
      await guide.getByRole("button", { name: "保存并去拍小票" }).click();

      // Should open Inventory modal with ReceiptIntakeModal automatically opened
      await expect(page.getByText("小票 / 订单截图识别入库")).toBeVisible();
      await page.getByRole("button", { name: "关闭弹窗" }).click();

      // 3. Reload -> onboarding should NOT reappear; standard welcome screen shows instead
      await page.reload();
      await expect(page.getByText("今天想吃点什么？")).toBeVisible();
      await expect(page.getByTestId("onboarding-guide")).toBeHidden();

      // 4. Settings modal reflects saved onboarding data and allows replaying the guide
      await openSettingsModal(page, "饮食画像");
      await expect(page.getByRole("button", { name: "移除 花生" })).toBeVisible();
      await expect(page.getByRole("button", { name: "移除 香菜" })).toBeVisible();
      await expect(
        page.getByRole("button", { name: "空气炸锅", exact: true }),
      ).toHaveAttribute("aria-pressed", "true");

      await page
        .getByRole("dialog", { name: "系统设置" })
        .getByRole("tab", { name: "账号与通用", exact: true })
        .click();
      await page.getByRole("button", { name: "重新查看新手引导" }).click();
      await expect(page.getByTestId("onboarding-guide")).toBeVisible();

      // 5. Skip guide -> persists across reload
      await page.getByRole("button", { name: "跳过引导" }).click();
      await expect(page.getByTestId("onboarding-guide")).toBeHidden();
      await expect(page.getByText("今天想吃点什么？")).toBeVisible();

      await page.reload();
      await expect(page.getByTestId("onboarding-guide")).toBeHidden();
      await expect(page.getByText("今天想吃点什么？")).toBeVisible();
    } finally {
      await server.stop();
    }
  });
});
