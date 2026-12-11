import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AppError, type StoredProviderSettings } from "@agent-meal/core";
import { FileSecretStore, parseMasterKey } from "../src/index.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("FileSecretStore atomic write and optional AES-256-GCM encryption", () => {
  const sampleSettings: StoredProviderSettings = {
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com",
    chatModel: "deepseek-chat",
    visionModel: "deepseek-flash",
    apiKey: "sk-live-secret-abcdef123456",
    visionProvider: null,
    visionBaseUrl: null,
    visionApiKey: null,
    updatedAt: "2026-12-07T00:00:00.000Z",
  };

  it("writes plaintext atomically without leftover .tmp files when masterKey is unset", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-sec-plain-"));
    tempDirs.push(dir);

    const store = new FileSecretStore(dir, {
      allowEnvFallback: false,
      masterKey: null,
    });
    store.saveProviderSettings(sampleSettings);

    const entries = fs.readdirSync(dir);
    expect(entries).toEqual(["secrets.json"]);
    expect(store.getProviderSettings()).toEqual(sampleSettings);
  });

  it("encrypts at rest with AES-256-GCM, migrates plaintext on save, and fails safely on wrong/missing key", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-sec-enc-"));
    tempDirs.push(dir);

    const hexKey = crypto.randomBytes(32).toString("hex");
    const b64Key = crypto.randomBytes(32).toString("base64");
    expect(parseMasterKey(hexKey)?.byteLength).toBe(32);
    expect(parseMasterKey(b64Key)?.byteLength).toBe(32);
    expect(() => parseMasterKey("too-short-invalid")).toThrow(AppError);

    // 1. Start with legacy plaintext file
    const plainStore = new FileSecretStore(dir, {
      allowEnvFallback: false,
      masterKey: null,
    });
    plainStore.saveProviderSettings(sampleSettings);

    // 2. Encrypted store can read legacy plaintext and upgrades it on next save
    const encStore = new FileSecretStore(dir, {
      allowEnvFallback: false,
      masterKey: hexKey,
    });
    expect(encStore.getProviderSettings()).toEqual(sampleSettings);

    encStore.saveProviderSettings(sampleSettings);
    const rawDisk = fs.readFileSync(path.join(dir, "secrets.json"), "utf8");
    expect(rawDisk).toContain("v1:aes-256-gcm");
    expect(rawDisk).not.toContain("sk-live-secret-abcdef123456");
    expect(encStore.getProviderSettings()).toEqual(sampleSettings);
    expect(fs.readdirSync(dir)).toEqual(["secrets.json"]);

    // 3. Missing master key fails safely
    expect(() => plainStore.getProviderSettings()).toThrow(AppError);

    // 4. Wrong master key fails safely
    const wrongStore = new FileSecretStore(dir, {
      allowEnvFallback: false,
      masterKey: b64Key,
    });
    expect(() => wrongStore.getProviderSettings()).toThrow(AppError);
  });

  it("co-locates encrypted webhook secrets alongside provider settings without overwriting each other", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-sec-hook-"));
    tempDirs.push(dir);
    const hexKey = crypto.randomBytes(32).toString("hex");

    const store = new FileSecretStore(dir, {
      allowEnvFallback: false,
      masterKey: hexKey,
    });

    store.saveProviderSettings(sampleSettings);
    store.saveWebhookSecrets({
      webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/secret-999",
      authSecret: "webhook-bearer-secret",
      updatedAt: "2026-12-11T00:00:00.000Z",
    });

    const rawDisk = fs.readFileSync(path.join(dir, "secrets.json"), "utf8");
    expect(rawDisk).toContain("v1:aes-256-gcm");
    expect(rawDisk).not.toContain("secret-999");
    expect(rawDisk).not.toContain("webhook-bearer-secret");

    expect(store.getProviderSettings()?.apiKey).toBe(sampleSettings.apiKey);
    expect(store.getWebhookSecrets()).toEqual({
      webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/secret-999",
      authSecret: "webhook-bearer-secret",
      updatedAt: "2026-12-11T00:00:00.000Z",
    });

    // Updating provider settings must preserve webhook secrets
    store.saveProviderSettings({ ...sampleSettings, chatModel: "deepseek-v4" });
    expect(store.getWebhookSecrets()?.webhookUrl).toBe(
      "https://open.feishu.cn/open-apis/bot/v2/hook/secret-999",
    );
  });
});
