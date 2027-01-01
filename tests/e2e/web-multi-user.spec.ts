import { expect, test } from "@playwright/test";
import {
  closeAdminModal,
  closeInventoryModal,
  closeSettingsModal,
  E2E_ADMIN_PASSWORD,
  E2E_ADMIN_USERNAME,
  logoutViaAccountMenu,
  openAccountMenu,
  openAdminModal,
  openInventoryModal,
  openSettingsModal,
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

      // 2. Admin checks LLM Gateway readiness via Account Menu -> 管理后台
      await openAdminModal(page);
      await expect(page.getByText("管理员轻运维后台")).toBeVisible();
      await expect(page.getByTestId("admin-gateway-status")).toContainText(
        "LLM Gateway 已连接就绪",
      );
      await expect(page.locator("#admin-invites")).toHaveCount(0);
      await closeAdminModal(page);

      // Admin logs out via account menu
      await logoutViaAccountMenu(page);
      await expect(page.getByText("登录 AgentMeal")).toBeVisible();

      // 3. New user self-registers directly with username + password (zero invite code)
      await page.getByRole("button", { name: "注册新账号" }).click();
      await expect(page.getByText("注册 AgentMeal 账号")).toBeVisible();
      await expect(page.locator("#auth-invite-code")).toHaveCount(0);

      await page.getByLabel("用户名").fill("alice_e2e");
      await page.getByLabel("密码", { exact: true }).fill("AlicePass123!");
      await page.getByRole("button", { name: "注册并进入" }).click();

      await expect(page.getByTestId("app-shell")).toBeVisible();
      await openAccountMenu(page);
      await expect(
        page.getByRole("menuitem", { name: "管理后台", exact: true }),
      ).toBeHidden();
      // Close menu before next helper or click 系统设置 directly
      await page.getByRole("menuitem", { name: "系统设置", exact: true }).click();
      await expect(page.getByRole("dialog", { name: "系统设置" })).toBeVisible();

      // 4. Regular user checks initial Account Token Credits & confirms zero provider/key input
      await page
        .getByRole("dialog", { name: "系统设置" })
        .getByRole("tab", { name: "账号与通用", exact: true })
        .click();
      const creditsSection = page.getByTestId("profile-credits-section");
      await expect(creditsSection).toBeVisible();
      await expect(page.getByTestId("credits-available")).toHaveText("10,000");
      await expect(page.getByTestId("credits-consumed")).toHaveText("0");
      await expect(creditsSection.getByText("初始赠送")).toBeVisible();
      await expect(page.locator("#section-provider")).toHaveCount(0);
      await closeSettingsModal(page);

      // 5. Regular user uploads receipt (presigned MinIO + worker-receipt) & chats (worker-agent)
      await openInventoryModal(page);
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
      await closeInventoryModal(page);

      // Skip onboarding if still shown before chatting
      const skipBtn = page.getByRole("button", { name: "跳过引导" });
      if (await skipBtn.isVisible().catch(() => false)) {
        await skipBtn.click();
      }

      await page.locator("textarea").fill("今晚推荐吃什么");
      await page.getByRole("button", { name: "发送" }).click();
      await expect(page.getByText(/番茄滑蛋/).first()).toBeVisible({
        timeout: 15_000,
      });

      // Verify Token Credits were settled (consumed > 0, available < 10,000)
      await openSettingsModal(page, "账号与通用");
      await expect(page.getByTestId("credits-consumed")).not.toHaveText("0");
      await expect(page.getByTestId("credits-available")).not.toHaveText(
        "10,000",
      );
      await expect(
        page.getByTestId("profile-credits-section").getByText("实际结算").first(),
      ).toBeVisible();
      await closeSettingsModal(page);

      await logoutViaAccountMenu(page);
      await expect(page.getByText("登录 AgentMeal")).toBeVisible();

      // 6. Admin logs back in, checks alice_e2e credits & object storage, adjusts credits, then disables alice_e2e
      await page.getByLabel("用户名").fill(E2E_ADMIN_USERNAME);
      await page.getByLabel("密码", { exact: true }).fill(E2E_ADMIN_PASSWORD);
      await page.getByRole("button", { name: "登录", exact: true }).click();
      await openAdminModal(page);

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
      await closeAdminModal(page);

      // Confirm disabled alice_e2e cannot log back in
      await logoutViaAccountMenu(page);
      await page.getByLabel("用户名").fill("alice_e2e");
      await page.getByLabel("密码", { exact: true }).fill("AlicePass123!");
      await page.getByRole("button", { name: "登录", exact: true }).click();
      await expect(page.getByText(/禁用/)).toBeVisible();
    } finally {
      await server.stop();
    }
  });

  test("E2E-WEB-EMAIL-VERIFICATION: sends 6-digit OTP -> rejects wrong code -> verifies and registers -> logs in with email -> admin views email", async ({
    page,
  }) => {
    const server = await startWebE2eServer({ emailVerificationRequired: true });
    try {
      await page.goto(server.baseUrl);
      await expect(page.getByText("登录 AgentMeal")).toBeVisible();
      await page.getByRole("button", { name: "注册新账号" }).click();
      await expect(page.getByText("注册 AgentMeal 账号")).toBeVisible();

      const email = "verified_e2e@example.com";
      await page.getByLabel("用户名", { exact: true }).fill("verified_e2e");
      await page.getByLabel("邮箱", { exact: true }).fill(email);
      await page.getByRole("button", { name: "获取验证码" }).click();

      await expect(page.getByText(/验证码已发送至邮箱/)).toBeVisible();
      await expect(page.getByRole("button", { name: /\d+s 后重发/ })).toBeDisabled();

      expect(server.emailMockBaseUrl).toBeTruthy();
      const emailRes = await page.request.get(
        `${server.emailMockBaseUrl}/__e2e/emails?to=${encodeURIComponent(email)}`,
      );
      expect(emailRes.status()).toBe(200);
      const emailPayload = (await emailRes.json()) as {
        emails: Array<{ text: string }>;
      };
      expect(emailPayload.emails).toHaveLength(1);
      const otpMatch = emailPayload.emails[0]!.text.match(/\b(\d{6})\b/);
      expect(otpMatch).not.toBeNull();
      const otp = otpMatch![1]!;
      const wrongOtp = otp === "000000" ? "111111" : "000000";

      // Wrong OTP shows validation error
      await page.getByLabel("邮箱验证码", { exact: true }).fill(wrongOtp);
      await page.getByLabel("密码", { exact: true }).fill("VerifiedPass123!");
      await page.getByRole("button", { name: "注册并进入" }).click();
      await expect(page.getByText(/验证码错误/)).toBeVisible();

      // Correct OTP registers and enters app
      await page.getByLabel("邮箱验证码", { exact: true }).fill(otp);
      await page.getByRole("button", { name: "注册并进入" }).click();
      await expect(page.getByTestId("app-shell")).toBeVisible();

      // Logout and log back in with verified email + password
      await logoutViaAccountMenu(page);
      await expect(page.getByText("登录 AgentMeal")).toBeVisible();
      await page.getByLabel("用户名或邮箱").fill(email.toUpperCase());
      await page.getByLabel("密码", { exact: true }).fill("VerifiedPass123!");
      await page.getByRole("button", { name: "登录", exact: true }).click();
      await expect(page.getByTestId("app-shell")).toBeVisible();

      // Admin sees verified email in AdminView
      await logoutViaAccountMenu(page);
      await page.getByLabel("用户名或邮箱").fill(E2E_ADMIN_USERNAME);
      await page.getByLabel("密码", { exact: true }).fill(E2E_ADMIN_PASSWORD);
      await page.getByRole("button", { name: "登录", exact: true }).click();
      await openAdminModal(page);
      const verifiedRow = page.getByTestId("admin-user-row-verified_e2e");
      await expect(verifiedRow).toBeVisible();
      await expect(verifiedRow).toContainText(email);
      await closeAdminModal(page);
    } finally {
      await server.stop();
    }
  });
});
