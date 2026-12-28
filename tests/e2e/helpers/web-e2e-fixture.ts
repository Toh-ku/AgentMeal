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

/**
 * Desktop primary navigation (sidebar). Scoping tab clicks here avoids
 * collisions with conversation titles in the history sidebar, which can
 * reuse labels such as "今天吃什么".
 */
export function mainNav(page: Page) {
  return page.getByRole("navigation", { name: "主导航" });
}

export interface StartedFixtureServer {
  baseUrl: string;
  stop: () => Promise<void>;
}

export async function startWebE2eServer(): Promise<StartedFixtureServer> {
  const externalBaseUrl = process.env.AGENTMEAL_E2E_BASE_URL?.trim();
  if (externalBaseUrl) {
    return {
      baseUrl: externalBaseUrl.replace(/\/+$/, ""),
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
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const port = await new Promise<number>((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => {
      reject(new Error(`Fixture server startup timed out. stderr=${stderr}`));
    }, 30_000);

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
