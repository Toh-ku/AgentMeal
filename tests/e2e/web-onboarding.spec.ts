import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { expect, test } from "@playwright/test";

interface StartedFixtureServer {
  baseUrl: string;
  stop: () => Promise<void>;
}

async function startCleanServer(): Promise<StartedFixtureServer> {
  const tsxCli = path.resolve("node_modules/tsx/dist/cli.mjs");
  const serverScript = path.resolve("tests/e2e/helpers/web-e2e-server.ts");

  const child: ChildProcess = spawn(process.execPath, [tsxCli, serverScript], {
    env: {
      ...process.env,
      E2E_PORT: "0",
      E2E_SKIP_BOOTSTRAP: "1",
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

test.describe("Web UI First-Run Onboarding E2E (ADR 0017)", () => {
  test("E2E-WEB-ONBOARDING: guides new user through 3-step setup, opens receipt modal, persists across reload, and supports replay + skip", async ({
    page,
  }) => {
    const server = await startCleanServer();
    try {
      // 1. Bootstrap admin -> generate invite code -> logout
      await page.goto(server.baseUrl);
      await expect(page.getByText("初始化管理员账号")).toBeVisible();
      await page.getByLabel("用户名").fill("guide_admin");
      await page.getByLabel("密码").fill("GuideAdminPass123!");
      await page.getByRole("button", { name: "创建管理员并进入" }).click();

      // Admin sees non-blocking onboarding guide AND can still click Admin tab directly
      await expect(page.getByTestId("onboarding-guide")).toBeVisible();
      await page.getByRole("button", { name: "管理后台", exact: true }).click();
      await page.locator("#invite-note").fill("Onboarding用户");
      await page.getByRole("button", { name: "生成邀请码" }).click();
      const codeEl = page.locator("code", { hasText: /^INV-/ }).first();
      await expect(codeEl).toBeVisible();
      const inviteCode = (await codeEl.textContent())!.trim();

      await page.getByRole("button", { name: "退出" }).first().click();
      await expect(page.getByText("登录 AgentMeal")).toBeVisible();

      // 2. New user registers via invite link and lands on the 3-step onboarding guide
      await page.goto(
        `${server.baseUrl}/?invite=${encodeURIComponent(inviteCode)}`,
      );
      await page.getByLabel("用户名").fill("newbie_e2e");
      await page.getByLabel("密码").fill("NewbiePass123!");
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

      // Should land on Inventory view with ReceiptIntakeModal automatically opened
      await expect(page.getByText("小票 / 订单截图识别入库")).toBeVisible();
      await page.getByRole("button", { name: "关闭弹窗" }).click();

      // 3. Reload -> onboarding should NOT reappear; standard welcome screen shows instead
      await page.reload();
      await expect(page.getByText("今天想吃点什么？")).toBeVisible();
      await expect(page.getByTestId("onboarding-guide")).toBeHidden();

      // 4. Profile & Settings reflects saved onboarding data and allows replaying the guide
      await page.getByRole("button", { name: "画像与设置" }).click();
      await expect(page.getByRole("button", { name: "移除 花生" })).toBeVisible();
      await expect(page.getByRole("button", { name: "移除 香菜" })).toBeVisible();
      await expect(
        page.getByRole("button", { name: "空气炸锅", exact: true }),
      ).toHaveAttribute("aria-pressed", "true");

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
