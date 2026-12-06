import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig } from "@playwright/test";

function resolveLocalBrowserChannel(): "chrome" | "msedge" | undefined {
  if (process.env.PLAYWRIGHT_CHANNEL === "chrome") return "chrome";
  if (process.env.PLAYWRIGHT_CHANNEL === "msedge") return "msedge";
  if (process.env.CI) return undefined;

  const pwCache = path.join(os.homedir(), "AppData", "Local", "ms-playwright");
  if (
    fs.existsSync(pwCache) &&
    fs.readdirSync(pwCache).some((entry) => entry.startsWith("chromium"))
  ) {
    return undefined;
  }

  if (
    fs.existsSync(
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    )
  ) {
    return "chrome";
  }
  if (
    fs.existsSync(
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    )
  ) {
    return "msedge";
  }
  return undefined;
}

const channel = resolveLocalBrowserChannel();

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: /.*\.spec\.ts/,
  timeout: 45_000,
  expect: {
    timeout: 10_000,
  },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: "list",
  use: {
    headless: true,
    viewport: { width: 1280, height: 800 },
    ...(channel ? { channel } : {}),
  },
});
