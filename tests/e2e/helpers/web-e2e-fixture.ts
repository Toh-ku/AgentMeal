import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import {
  SAMPLE_JPEG_BYTES,
  SAMPLE_PNG_BYTES,
} from "../../fixtures/receipt-fixtures.js";

export const E2E_ADMIN_USERNAME = "e2e_admin";
export const E2E_ADMIN_PASSWORD = "E2eAdminPassword123!";
export const SAMPLE_JPEG_BUFFER = Buffer.from(SAMPLE_JPEG_BYTES);
export const SAMPLE_PNG_BUFFER = Buffer.from(SAMPLE_PNG_BYTES);

export async function openAccountMenu(page: Page): Promise<void> {
  const trigger = page.getByTestId("account-menu-trigger");
  if ((await trigger.getAttribute("aria-expanded")) !== "true") {
    await trigger.click();
  }
  await expect(
    page.getByRole("menu", { name: "账号与功能菜单" }),
  ).toBeVisible();
}

export async function openInventoryModal(page: Page): Promise<void> {
  await openAccountMenu(page);
  await page.getByRole("menuitem", { name: /^食材库存/ }).click();
  await expect(page.getByRole("dialog", { name: "食材库存" })).toBeVisible();
}

export async function closeInventoryModal(page: Page): Promise<void> {
  await page.getByRole("button", { name: "关闭库存" }).click();
  await expect(page.getByRole("dialog", { name: "食材库存" })).toBeHidden();
}

export async function openSettingsModal(
  page: Page,
  tabName?: "饮食画像" | "餐食记录" | "账号与通用" | "提醒与隐私",
): Promise<void> {
  await openAccountMenu(page);
  await page.getByRole("menuitem", { name: "系统设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "系统设置" });
  await expect(dialog).toBeVisible();
  if (tabName) {
    await dialog.getByRole("tab", { name: tabName, exact: true }).click();
  }
}

export async function closeSettingsModal(page: Page): Promise<void> {
  await page.getByRole("button", { name: "关闭设置" }).click();
  await expect(page.getByRole("dialog", { name: "系统设置" })).toBeHidden();
}

export async function openAdminModal(page: Page): Promise<void> {
  await openAccountMenu(page);
  await page.getByRole("menuitem", { name: "管理后台", exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "管理员轻运维后台" }),
  ).toBeVisible();
}

export async function closeAdminModal(page: Page): Promise<void> {
  await page.getByRole("button", { name: "关闭管理后台" }).click();
  await expect(
    page.getByRole("dialog", { name: "管理员轻运维后台" }),
  ).toBeHidden();
}

export async function logoutViaAccountMenu(page: Page): Promise<void> {
  await openAccountMenu(page);
  await page.getByRole("menuitem", { name: "退出登录", exact: true }).click();
}

export interface StartedFixtureServer {
  baseUrl: string;
  emailMockBaseUrl: string | null;
  stop: () => Promise<void>;
}

export interface StartWebE2eServerOptions {
  emailVerificationRequired?: boolean;
}

export async function startWebE2eServer(
  options: StartWebE2eServerOptions = {},
): Promise<StartedFixtureServer> {
  const externalBaseUrl = process.env.AGENTMEAL_E2E_BASE_URL?.trim();
  if (externalBaseUrl) {
    return {
      baseUrl: externalBaseUrl.replace(/\/+$/, ""),
      emailMockBaseUrl: null,
      stop: async () => {},
    };
  }

  const tsxCli = path.resolve("node_modules/tsx/dist/cli.mjs");
  const serverScript = path.resolve("tests/e2e/helpers/web-e2e-server.ts");

  const child: ChildProcess = spawn(
    process.execPath,
    [tsxCli, "--tsconfig", path.resolve("tsconfig.tests.json"), serverScript],
    {
    env: {
      ...process.env,
      E2E_PORT: "0",
      ...(options.emailVerificationRequired
        ? { E2E_EMAIL_VERIFICATION: "1" }
        : {}),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const { port, emailPort } = await new Promise<{
    port: number;
    emailPort: number | null;
  }>((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => {
      reject(new Error(`Fixture server startup timed out. stderr=${stderr}`));
    }, 30_000);

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      const match = text.match(/READY\s+(\d+)(?:\s+(\d+))?/);
      if (match?.[1]) {
        clearTimeout(timer);
        resolve({
          port: Number(match[1]),
          emailPort: match[2] ? Number(match[2]) : null,
        });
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
    emailMockBaseUrl: emailPort ? `http://127.0.0.1:${emailPort}` : null,
    stop: async () => {
      if (child.exitCode !== null || child.killed) return;

      const exitPromise = new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
      });

      try {
        child.stdin?.write("STOP\n");
        child.stdin?.end();
      } catch {
        // ignore broken pipe
      }

      await Promise.race([
        exitPromise,
        new Promise<void>((resolve) => {
          setTimeout(() => {
            if (child.exitCode === null && !child.killed) {
              child.kill();
            }
            resolve();
          }, 8_000);
        }),
      ]);
    },
  };
}

export async function loginAsE2eAdmin(
  page: Page,
  baseUrl: string,
): Promise<void> {
  await page.goto(baseUrl);
  await expect(page.getByText("登录 AgentMeal")).toBeVisible();
  await page.getByLabel("用户名").fill(E2E_ADMIN_USERNAME);
  await page.getByLabel("密码", { exact: true }).fill(E2E_ADMIN_PASSWORD);
  await page.getByRole("button", { name: "登录", exact: true }).click();
}
