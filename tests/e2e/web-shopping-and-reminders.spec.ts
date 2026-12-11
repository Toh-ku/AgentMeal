import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { SAMPLE_PNG_BYTES } from "../../packages/fakes/src/index.js";

interface StartedFixtureServer {
  baseUrl: string;
  stop: () => Promise<void>;
}

async function startFixtureServer(): Promise<StartedFixtureServer> {
  const tsxCli = path.resolve("node_modules/tsx/dist/cli.mjs");
  const serverScript = path.resolve("tests/e2e/helpers/web-e2e-server.ts");

  const child: ChildProcess = spawn(process.execPath, [tsxCli, serverScript], {
    env: {
      ...process.env,
      E2E_PORT: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const port = await new Promise<number>((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => {
      reject(new Error(`Fixture server startup timed out. stderr=${stderr}`));
    }, 15_000);

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      const match = text.match(/READY\s+(\d+)/);
      if (match?.[1]) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Fixture server exited early (${code}): ${stderr}`));
    });
  });

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    stop: async () => {
      if (!child.killed) {
        child.kill();
      }
      await new Promise((r) => setTimeout(r, 200));
    },
  };
}

test.describe("Web UI Shopping List Reconciliation & Expiring Webhook E2E (M10)", () => {
  test("E2E-WEB-SHOPPING-AND-REMINDERS: confirms chat shopping proposal, reconciles on receipt confirm, and configures masked webhook reminder", async ({
    page,
  }) => {
    const server = await startFixtureServer();
    try {
      await page.goto(server.baseUrl);
      await page.getByLabel("用户名").fill("e2e_admin");
      await page.getByLabel("密码").fill("E2eAdminPassword123!");
      await page.getByRole("button", { name: "登录", exact: true }).click();
      await expect(page.getByText("今天吃什么").first()).toBeVisible();

      // Skip onboarding if visible
      const guide = page.getByTestId("onboarding-guide");
      if (await guide.isVisible().catch(() => false)) {
        await guide.getByRole("button", { name: "先逛逛，稍后设置" }).click();
        await expect(guide).toBeHidden();
      }

      // 1. Ask assistant to propose adding items to shopping list -> approve PendingAction card
      const composer = page.locator("textarea");
      await composer.fill("帮我把西红柿和鲜牛奶加入待买清单");
      await page.getByRole("button", { name: "发送" }).click();

      await expect(page.getByText("加入待买清单建议")).toBeVisible({
        timeout: 10_000,
      });
      await page.getByRole("button", { name: "确认生效" }).click();
      await expect(page.getByText("已确认并同步至本地数据")).toBeVisible();

      // 2. Navigate to Inventory -> switch to 待买清单 tab -> verify 2 pending items
      await page.getByRole("button", { name: "食材库存" }).first().click();
      await page.getByRole("tab", { name: /待买清单/ }).click();
      await expect(page.getByText("西红柿")).toBeVisible();
      await expect(page.getByText("鲜牛奶")).toBeVisible();

      // 3. Upload receipt containing 西红柿 & 鸡蛋 -> confirm -> verify auto-reconciliation toast + badge
      await page.getByRole("button", { name: "拍照/小票录入" }).first().click();
      const fileInput = page.locator('input[type="file"]').first();
      await fileInput.setInputFiles({
        name: "receipt.png",
        mimeType: "image/png",
        buffer: Buffer.from(SAMPLE_PNG_BYTES),
      });
      await expect(page.getByText("确认入库")).toBeVisible({ timeout: 10_000 });
      await page.getByRole("button", { name: /确认入库/ }).click();

      await expect(
        page.getByText(/已确认入库 \d+ 项食材，并同步划掉 1 项待买清单/),
      ).toBeVisible({ timeout: 10_000 });
      await expect(page.getByText("已由小票自动核销")).toBeVisible();

      // 4. Navigate to Profile & Settings -> configure Webhook reminder -> test send
      await page.getByRole("button", { name: "画像与设置" }).first().click();
      await expect(
        page.getByText("临期食材提醒（Webhook 轻推送）"),
      ).toBeVisible();

      await page.getByLabel("启用每日临期提醒").check();
      await page.locator("#reminder-channel").selectOption("feishu");
      await page
        .locator("#reminder-webhook-url")
        .fill("https://open.feishu.cn/open-apis/bot/v2/hook/playwright-secret");
      await page.getByRole("button", { name: "保存提醒设置" }).click();

      await expect(
        page.getByText(/临期 Webhook 提醒设置已保存/),
      ).toBeVisible();
      // Plaintext URL input is cleared & masked host placeholder is shown
      await expect(page.locator("#reminder-webhook-url")).toHaveValue("");
      await expect(page.locator("#reminder-webhook-url")).toHaveAttribute(
        "placeholder",
        /https:\/\/open\.feishu\.cn\/…/,
      );

      await page.getByRole("button", { name: "发送测试提醒" }).click();
      await expect(page.getByText(/测试提醒已发送/)).toBeVisible();
      await expect(page.getByText("已送达")).toBeVisible();
    } finally {
      await server.stop();
    }
  });
});
