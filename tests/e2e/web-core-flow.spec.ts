import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { expect, test } from "@playwright/test";

// Minimal valid JPEG SOI + EOI bytes matching LocalImageStore magic-byte validation
const MINIMAL_JPEG_BUFFER = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01,
  0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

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

test.describe("Web UI Browser E2E", () => {
  test("E2E-WEB-CORE-FLOW: receipt draft confirm -> streaming recommendation & WorkingContext removal -> PendingAction approval deducts stock", async ({
    page,
  }) => {
    const server = await startFixtureServer();
    try {
      await page.goto(server.baseUrl);
      await expect(page.getByText("登录 AgentMeal")).toBeVisible();
      await page.getByLabel("用户名").fill("e2e_admin");
      await page.getByLabel("密码").fill("E2eAdminPassword123!");
      await page.getByRole("button", { name: "登录", exact: true }).click();
      await expect(page.getByText("本地服务已连接")).toBeVisible();

      // 1. Go to Inventory and upload a receipt image
      await page.getByRole("button", { name: "食材库存" }).click();
      await page.getByRole("button", { name: "拍照/小票录入" }).click();
      await expect(page.getByText("小票 / 订单截图识别入库")).toBeVisible();

      await page.locator('input[type="file"]').setInputFiles({
        name: "receipt.jpg",
        mimeType: "image/jpeg",
        buffer: MINIMAL_JPEG_BUFFER,
      });

      // Wait for VLM draft review rows (鸡蛋, 西红柿, 购物袋)
      await expect(page.getByText("确认入库（2 项）")).toBeVisible();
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
      await page.getByRole("button", { name: "今天吃什么" }).click();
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

      await expect(page.getByText("待确认写操作")).toBeVisible();
      const approveButtons = page.getByRole("button", { name: "确认生效" });
      await expect(approveButtons.first()).toBeVisible();

      // Before approval, inventory MUST remain untouched (still 10 个)
      await page.getByRole("button", { name: "食材库存" }).click();
      await expect(page.getByText("10 个")).toBeVisible();

      // Approve inventory_consume card and verify stock deducts to 8 个
      await page.getByRole("button", { name: "今天吃什么" }).click();
      const consumeCard = page.locator("div.rounded-xl", {
        hasText: "库存扣减建议",
      });
      await consumeCard.getByRole("button", { name: "确认生效" }).click();
      await expect(consumeCard.getByText("已生效")).toBeVisible();

      await page.getByRole("button", { name: "食材库存" }).click();
      await expect(page.getByText("8 个")).toBeVisible();
    } finally {
      await server.stop();
    }
  });
});
