import { expect, test } from "@playwright/test";
import {
  mainNav,
  E2E_ADMIN_PASSWORD,
  E2E_ADMIN_USERNAME,
  SAMPLE_JPEG_BUFFER,
  startWebE2eServer,
} from "./helpers/web-e2e-fixture.js";

test.describe("Web UI Multi-User, Token Credits & Admin Browser E2E", () => {
  test("E2E-WEB-MULTI-USER-FLOW: declarative admin login -> gateway ready -> self-service registration -> token credits ledger & adjust -> admin disable", async ({
    page,
  }) => {
    const server = await startWebE2eServer();
    try {
      // 0. Verify PWA manifest.json is served with valid JSON
      const manifestRes = await page.request.get(
        `${server.baseUrl}/manifest.json`,
      );
      expect(manifestRes.status()).toBe(200);
      expect(await manifestRes.json()).toMatchObject({
        short_name: "AgentMeal",
        display: "standalone",
      });

      // 1. Declaratively seeded admin logs in directly
      await page.goto(server.baseUrl);
      await expect(page.getByText("登录 AgentMeal")).toBeVisible();
      await page.getByLabel("用户名").fill(E2E_ADMIN_USERNAME);
      await page.getByLabel("密码", { exact: true }).fill(E2E_ADMIN_PASSWORD);
      await page.getByRole("button", { name: "登录", exact: true }).click();

      await expect(page.getByTestId("app-shell")).toBeVisible();
      await expect(
        mainNav(page).getByRole("button", { name: "管理后台", exact: true }),
      ).toBeVisible();

      // 2. Admin checks LLM Gateway readiness & confirms legacy invite section is removed
      await mainNav(page).getByRole("button", { name: "管理后台", exact: true }).click();
      await expect(page.getByText("管理员轻运维后台")).toBeVisible();
      await expect(page.getByTestId("admin-gateway-status")).toContainText(
        "LLM Gateway 已连接就绪",
      );
      await expect(page.locator("#admin-invites")).toHaveCount(0);

      // Admin logs out
      await page.getByRole("button", { name: "退出" }).first().click();
      await expect(page.getByText("登录 AgentMeal")).toBeVisible();

      // 3. New user self-registers directly with username + password (zero invite code)
      await page.getByRole("button", { name: "注册新账号" }).click();
      await expect(page.getByText("注册 AgentMeal 账号")).toBeVisible();
      await expect(page.locator("#auth-invite-code")).toHaveCount(0);

      await page.getByLabel("用户名").fill("alice_e2e");
      await page.getByLabel("密码", { exact: true }).fill("AlicePass123!");
      await page.getByRole("button", { name: "注册并进入" }).click();

      await expect(page.getByTestId("app-shell")).toBeVisible();
      await expect(
        mainNav(page).getByRole("button", { name: "管理后台", exact: true }),
      ).toBeHidden();

      // 4. Regular user checks initial Account Token Credits & confirms zero provider/key input
      await mainNav(page).getByRole("button", { name: "画像与设置", exact: true }).click();
      const creditsSection = page.getByTestId("profile-credits-section");
      await expect(creditsSection).toBeVisible();
      await expect(page.getByTestId("credits-available")).toHaveText("10,000");
      await expect(page.getByTestId("credits-consumed")).toHaveText("0");
      await expect(creditsSection.getByText("初始赠送")).toBeVisible();
      // Zero personal API key or shared provider configuration form
      await expect(page.locator("#section-provider")).toHaveCount(0);

      // 5. Regular user uploads receipt (presigned MinIO + worker-receipt) & chats (worker-agent)
      await mainNav(page).getByRole("button", { name: "食材库存", exact: true }).click();
      await page.getByRole("button", { name: "拍照/小票录入" }).click();
      await page.locator('input[type="file"]').setInputFiles({
        name: "receipt.jpg",
        mimeType: "image/jpeg",
        buffer: SAMPLE_JPEG_BUFFER,
      });
      await expect(page.getByText("确认入库（2 项）")).toBeVisible({
        timeout: 15_000,
      });
      await page.getByRole("button", { name: /确认入库/ }).click();
      await expect(page.getByText("已确认入库 2 项食材")).toBeVisible();

      await mainNav(page).getByRole("button", { name: "今天吃什么", exact: true }).click();
      await page.locator("textarea").fill("今晚推荐吃什么");
      await page.getByRole("button", { name: "发送" }).click();
      await expect(page.getByText(/番茄滑蛋/).first()).toBeVisible({
        timeout: 15_000,
      });

      // Verify Token Credits were settled (consumed > 0, available < 10,000)
      await mainNav(page).getByRole("button", { name: "画像与设置", exact: true }).click();
      await expect(page.getByTestId("credits-consumed")).not.toHaveText("0");
      await expect(page.getByTestId("credits-available")).not.toHaveText(
        "10,000",
      );
      await expect(
        page.getByTestId("profile-credits-section").getByText("实际结算").first(),
      ).toBeVisible();

      await page.getByRole("button", { name: "退出" }).first().click();
      await expect(page.getByText("登录 AgentMeal")).toBeVisible();

      // 6. Admin logs back in, checks alice_e2e credits & object storage, adjusts credits, then disables alice_e2e
      await page.getByLabel("用户名").fill(E2E_ADMIN_USERNAME);
      await page.getByLabel("密码", { exact: true }).fill(E2E_ADMIN_PASSWORD);
      await page.getByRole("button", { name: "登录", exact: true }).click();
      await mainNav(page).getByRole("button", { name: "管理后台", exact: true }).click();

      const aliceRow = page.getByTestId("admin-user-row-alice_e2e");
      await expect(aliceRow).toBeVisible();
      await expect(aliceRow).toContainText("可用额度：");
      await expect(aliceRow).not.toContainText("原图占用：0 B");

      await aliceRow.getByRole("button", { name: "调额" }).click();
      await aliceRow.getByLabel("alice_e2e 调整额度").fill("500");
      await aliceRow.getByLabel("alice_e2e 调额原因").fill("E2E测试奖励");
      await aliceRow.getByRole("button", { name: "调整额度" }).click();
      await expect(
        page.getByText(/已为「alice_e2e」调整额度 \+500/),
      ).toBeVisible();

      await aliceRow.getByRole("button", { name: "禁用" }).click();
      await expect(aliceRow.getByText("已禁用")).toBeVisible();

      // Confirm disabled alice_e2e cannot log back in
      await page.getByRole("button", { name: "退出" }).first().click();
      await page.getByLabel("用户名").fill("alice_e2e");
      await page.getByLabel("密码", { exact: true }).fill("AlicePass123!");
      await page.getByRole("button", { name: "登录", exact: true }).click();
      await expect(page.getByText(/禁用/)).toBeVisible();
    } finally {
      await server.stop();
    }
  });
});
