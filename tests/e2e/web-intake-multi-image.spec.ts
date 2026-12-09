import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { expect, test } from "@playwright/test";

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

test.describe("Web UI Client Pre-Compression & Multi-Image Receipt Merge E2E (ADR 0018)", () => {
  test("E2E-WEB-MULTI-IMAGE-INTAKE: compresses oversized PNG on client, queues & reorders 2 receipt segments, merges into one draft, and confirms into inventory", async ({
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

      // Generate two real oversized PNG buffers inside the browser so createImageBitmap/canvas truly runs
      const [part1Base64, part2Base64] = await page.evaluate(async () => {
        async function makeNoisyPng(width: number, height: number, seed: number) {
          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext("2d")!;
          const imgData = ctx.createImageData(width, height);
          const data = imgData.data;
          let x = seed;
          for (let i = 0; i < data.length; i += 4) {
            x = (x * 1664525 + 1013904223) >>> 0;
            data[i] = x & 255;
            data[i + 1] = (x >>> 8) & 255;
            data[i + 2] = (x >>> 16) & 255;
            data[i + 3] = 255;
          }
          ctx.putImageData(imgData, 0, 0);
          const blob = await new Promise<Blob>((resolve) =>
            canvas.toBlob((b) => resolve(b!), "image/png"),
          );
          const buf = new Uint8Array(await blob.arrayBuffer());
          let bin = "";
          for (let i = 0; i < buf.length; i += 0x8000) {
            bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
          }
          return btoa(bin);
        }

        return [
          await makeNoisyPng(2400, 1200, 12345),
          await makeNoisyPng(2200, 1100, 67890),
        ];
      });

      const part1Buffer = Buffer.from(part1Base64, "base64");
      const part2Buffer = Buffer.from(part2Base64, "base64");
      expect(part1Buffer.byteLength).toBeGreaterThan(700 * 1024);

      // Open receipt intake modal and multi-select both images
      await page.getByRole("button", { name: "食材库存" }).click();
      await page.getByRole("button", { name: "拍照/小票录入" }).click();
      await expect(page.getByText("小票 / 订单截图识别入库")).toBeVisible();

      await page.locator('input[type="file"]').setInputFiles([
        {
          name: "long-receipt-top.png",
          mimeType: "image/png",
          buffer: part1Buffer,
        },
        {
          name: "long-receipt-bottom.png",
          mimeType: "image/png",
          buffer: part2Buffer,
        },
      ]);

      // Multi-image queue appears automatically with client-side compression feedback & 2048px cap
      const queue = page.getByTestId("multi-image-queue");
      await expect(queue).toBeVisible();
      await expect(queue.getByText(/已压缩/)).toHaveCount(2);
      await expect(queue.getByText("2048×1024")).toHaveCount(2);
      await expect(queue.getByText("long-receipt-top.jpg")).toBeVisible();
      await expect(queue.getByText("long-receipt-bottom.jpg")).toBeVisible();

      // Reorder second image up to first
      await queue.getByRole("button", { name: "上移第 2 张" }).click();
      await expect(page.getByTestId("queued-receipt-image-0")).toContainText(
        "long-receipt-bottom.jpg",
      );

      // Submit merged extraction
      await queue.getByRole("button", { name: "合并识别（2 张）" }).click();

      // Verify merged draft badge, compression badge, and combined items (鸡蛋, 西红柿, 猪排骨)
      await expect(page.getByText("已合并识别 2 张分段图片")).toBeVisible();
      await expect(page.getByText(/上传前已压缩/)).toBeVisible();
      await expect(page.getByText("确认入库（3 项）")).toBeVisible();

      await page.getByRole("button", { name: /确认入库/ }).click();
      await expect(page.getByText("已确认入库 3 项食材")).toBeVisible();

      await expect(page.getByRole("heading", { name: "鸡蛋" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "西红柿" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "猪排骨" })).toBeVisible();
    } finally {
      await server.stop();
    }
  });
});
