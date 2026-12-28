import { expect, test } from "@playwright/test";
import {
  mainNav,
  loginAsE2eAdmin,
  startWebE2eServer,
} from "./helpers/web-e2e-fixture.js";

test.describe("Web UI Chat Persistence & Non-Blocking Navigation E2E (ADR 0031)", () => {
  test("E2E-WEB-CHAT-PERSISTENCE: keeps chat running across tab switches, conversation switches, page reload, and supports explicit stop", async ({
    page,
  }) => {
    const server = await startWebE2eServer();
    try {
      await loginAsE2eAdmin(page, server.baseUrl);
      await expect(page.getByTestId("app-shell")).toBeVisible();

      await page.getByRole("button", { name: "跳过引导" }).click();
      await expect(page.getByText("今天想吃点什么？")).toBeVisible();

      // 1. Tab switch mid-stream: chat continues in background without pausing
      await page.locator("textarea").fill("慢速推荐晚餐");
      await page.getByRole("button", { name: "发送" }).click();

      // Wait for first chunk to arrive
      await expect(page.getByText(/第一阶段：正在分析冰箱库存/).first()).toBeVisible();

      // Switch to Inventory tab while streaming
      await mainNav(page).getByRole("button", { name: "食材库存", exact: true }).click();
      await expect(page.getByRole("button", { name: "拍照/小票录入" })).toBeVisible();

      // Switch back to Chat tab and verify full response finishes cleanly
      await mainNav(page).getByRole("button", { name: "今天吃什么", exact: true }).click();
      await expect(page.getByText(/附带15分钟快手步骤/).first()).toBeVisible({
        timeout: 10_000,
      });

      // 2. Switch conversation / create new conversation mid-stream without cross-talk
      await page.locator("textarea").fill("慢速规划A方案");
      await page.getByRole("button", { name: "发送" }).click();
      await expect(page.getByText(/第一阶段：正在分析冰箱库存/).last()).toBeVisible();

      // New conversation button must stay enabled during streaming!
      const newConvBtn = page.getByRole("button", { name: "新对话" });
      await expect(newConvBtn).toBeEnabled();
      await newConvBtn.click();

      // Conversation B is clean and ready for immediate parallel messaging
      await expect(page.getByText("今天想吃点什么？")).toBeVisible();
      await page.locator("textarea").fill("今晚2人20分钟内推荐吃什么，不要辣");
      await page.getByRole("button", { name: "发送" }).click();
      await expect(page.getByText(/已结合库存与临期情况/).first()).toBeVisible({
        timeout: 10_000,
      });
      // Conv A's exclusive conclusion must NOT leak into Conv B
      await expect(page.getByText(/方案A专属结论/)).toHaveCount(0);

      // Switch back to Conv A via conversation selector and verify it finished in background
      await page.getByRole("button", { name: "选择对话会话" }).click();
      const options = page.getByRole("option");
      await expect(options).toHaveCount(2);
      // Select the non-selected conversation (Conv A)
      await page
        .locator('[role="option"][aria-selected="false"] button')
        .first()
        .click();
      await expect(page.getByText(/方案A专属结论/).first()).toBeVisible({
        timeout: 10_000,
      });

      // 3. Reload page mid-stream -> automatically reattaches and receives full answer
      await page.locator("textarea").fill("慢速重载续流");
      await page.getByRole("button", { name: "发送" }).click();
      await expect(page.getByText(/第一阶段：正在分析冰箱库存/).last()).toBeVisible();

      await page.reload();
      await expect(page.getByText(/重载续流完整结论/).first()).toBeVisible({
        timeout: 10_000,
      });

      // 4. Explicit Stop button preserves partial output and prevents later chunks
      await page.locator("textarea").fill("慢速测试停止");
      await page.getByRole("button", { name: "发送" }).click();
      await expect(page.getByText(/停止前已输出前半段/).first()).toBeVisible();

      await page.getByRole("button", { name: "停止" }).click();
      await expect(page.getByRole("button", { name: "发送" })).toBeVisible({
        timeout: 5_000,
      });
      await expect(page.getByText(/停止前已输出前半段/).first()).toBeVisible();
      await expect(page.getByText(/这段延迟输出应该被停止拦截/)).toHaveCount(0);

      // Reload confirms partial text was persisted cleanly
      await page.reload();
      await expect(page.getByText(/停止前已输出前半段/).first()).toBeVisible();
      await expect(page.getByText(/这段延迟输出应该被停止拦截/)).toHaveCount(0);
    } finally {
      await server.stop();
    }
  });
});
