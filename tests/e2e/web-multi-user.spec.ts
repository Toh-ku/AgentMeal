import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { expect, test } from "@playwright/test";

const MINIMAL_JPEG_BUFFER = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01,
  0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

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

test.describe("Web UI Multi-User & Admin Browser E2E", () => {
  test("E2E-WEB-MULTI-USER-FLOW: admin bootstrap -> shared key & invite -> ?invite= registration -> shared quota tracking -> admin disable", async ({
    page,
  }) => {
    const server = await startCleanServer();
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

      // 1. First-run admin bootstrap
      await page.goto(server.baseUrl);
      await expect(page.getByText("初始化管理员账号")).toBeVisible();
      await page.getByLabel("用户名").fill("boss_admin");
      await page.getByLabel("密码").fill("BossPassword123!");
      await page.getByRole("button", { name: "创建管理员并进入" }).click();

      await expect(page.getByText("本地服务已连接")).toBeVisible();
      await expect(
        page.getByRole("button", { name: "管理后台", exact: true }),
      ).toBeVisible();

      // 2. Admin configures shared DeepSeek key & creates 1-use invite code
      await page.getByRole("button", { name: "管理后台", exact: true }).click();
      await expect(page.getByText("管理员轻运维后台")).toBeVisible();

      await page.locator("#admin-shared-api-key").fill("sk-admin-shared-e2e-8899");
      await page.getByRole("button", { name: "保存共享配置" }).click();
      await expect(
        page.getByText("管理员共享模型配置已加密保存"),
      ).toBeVisible();

      await page.locator("#invite-note").fill("E2E亲友");
      await page.getByRole("button", { name: "生成邀请码" }).click();
      const codeEl = page.locator("code", { hasText: /^INV-/ }).first();
      await expect(codeEl).toBeVisible();
      const inviteCode = (await codeEl.textContent())!.trim();

      // Admin logs out
      await page.getByRole("button", { name: "退出" }).first().click();
      await expect(page.getByText("登录 AgentMeal")).toBeVisible();

      // 3. Invited user opens registration link with ?invite=<code>
      await page.goto(
        `${server.baseUrl}/?invite=${encodeURIComponent(inviteCode)}`,
      );
      await expect(page.getByText("使用邀请码注册")).toBeVisible();
      await expect(page.getByLabel("邀请码")).toHaveValue(inviteCode);

      await page.getByLabel("用户名").fill("alice_e2e");
      await page.getByLabel("密码").fill("AlicePass123!");
      await page.getByRole("button", { name: "注册并进入" }).click();

      await expect(page.getByText("本地服务已连接")).toBeVisible();
      // Invite query param cleaned from URL, and regular user cannot see Admin tab
      expect(page.url()).not.toContain("invite=");
      await expect(
        page.getByRole("button", { name: "管理后台", exact: true }),
      ).toBeHidden();

      // 4. Regular user checks shared quota & confirms zero admin key/mask exposure
      await page.getByRole("button", { name: "画像与设置" }).click();
      await expect(
        page.getByText("正在使用系统共享配额（免填 API Key 即可直接使用）"),
      ).toBeVisible();
      await expect(page.getByText("0 / 30")).toBeVisible();
      await expect(page.getByText("0 / 10")).toBeVisible();
      const settingsBodyText = await page.locator("main").innerText();
      expect(settingsBodyText).not.toContain("8899");
      expect(settingsBodyText).not.toContain("sk-admin-shared");
      // ADR 0025: ordinary users have no personal API key input form
      await expect(page.locator("#section-provider input")).toHaveCount(0);

      // 5. Regular user uploads receipt (consumes 1 vision quota) & chats (consumes 1 chat quota)
      await page.getByRole("button", { name: "食材库存" }).click();
      await page.getByRole("button", { name: "拍照/小票录入" }).click();
      await page.locator('input[type="file"]').setInputFiles({
        name: "receipt.jpg",
        mimeType: "image/jpeg",
        buffer: MINIMAL_JPEG_BUFFER,
      });
      await expect(page.getByText("确认入库（2 项）")).toBeVisible();
      await page.getByRole("button", { name: /确认入库/ }).click();
      await expect(page.getByText("已确认入库 2 项食材")).toBeVisible();

      await page.getByRole("button", { name: "今天吃什么" }).click();
      await page.locator("textarea").fill("今晚推荐吃什么");
      await page.getByRole("button", { name: "发送" }).click();
      await expect(page.getByText(/番茄滑蛋/).first()).toBeVisible();

      // Verify shared quota counters incremented to 1/30 and 1/10
      await page.getByRole("button", { name: "画像与设置" }).click();
      await expect(page.getByText("1 / 30")).toBeVisible();
      await expect(page.getByText("1 / 10")).toBeVisible();

      await page.getByRole("button", { name: "退出" }).first().click();
      await expect(page.getByText("登录 AgentMeal")).toBeVisible();

      // 6. Admin logs back in, checks alice_e2e usage & disk stats, then disables alice_e2e
      await page.getByLabel("用户名").fill("boss_admin");
      await page.getByLabel("密码").fill("BossPassword123!");
      await page.getByRole("button", { name: "登录", exact: true }).click();
      await page.getByRole("button", { name: "管理后台" }).click();

      const aliceRow = page.getByTestId("admin-user-row-alice_e2e");
      await expect(aliceRow).toBeVisible();
      await expect(aliceRow).toContainText("对话 1/30，小票 1/10");
      await expect(aliceRow).not.toContainText("目录占用：0 B");

      await aliceRow.getByRole("button", { name: "禁用" }).click();
      await expect(aliceRow.getByText("已禁用")).toBeVisible();

      // Confirm disabled alice_e2e cannot log back in
      await page.getByRole("button", { name: "退出" }).first().click();
      await page.getByLabel("用户名").fill("alice_e2e");
      await page.getByLabel("密码").fill("AlicePass123!");
      await page.getByRole("button", { name: "登录", exact: true }).click();
      await expect(page.getByText(/禁用/)).toBeVisible();
    } finally {
      await server.stop();
    }
  });
});
