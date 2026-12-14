import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import { SAMPLE_JPEG_BYTES } from "../../../packages/fakes/src/index.js";

export const E2E_ADMIN_USERNAME = "e2e_admin";
export const E2E_ADMIN_PASSWORD = "E2eAdminPassword123!";
export const SAMPLE_JPEG_BUFFER = Buffer.from(SAMPLE_JPEG_BYTES);

export interface StartedFixtureServer {
  baseUrl: string;
  stop: () => Promise<void>;
}

export async function startWebE2eServer(options?: {
  skipBootstrap?: boolean;
}): Promise<StartedFixtureServer> {
  const tsxCli = path.resolve("node_modules/tsx/dist/cli.mjs");
  const serverScript = path.resolve("tests/e2e/helpers/web-e2e-server.ts");

  const child: ChildProcess = spawn(process.execPath, [tsxCli, serverScript], {
    env: {
      ...process.env,
      E2E_PORT: "0",
      ...(options?.skipBootstrap ? { E2E_SKIP_BOOTSTRAP: "1" } : {}),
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

export async function loginAsE2eAdmin(
  page: Page,
  baseUrl: string,
): Promise<void> {
  await page.goto(baseUrl);
  await expect(page.getByText("登录 AgentMeal")).toBeVisible();
  await page.getByLabel("用户名").fill(E2E_ADMIN_USERNAME);
  await page.getByLabel("密码").fill(E2E_ADMIN_PASSWORD);
  await page.getByRole("button", { name: "登录", exact: true }).click();
}
