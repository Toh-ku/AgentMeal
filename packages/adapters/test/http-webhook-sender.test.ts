import { describe, expect, it } from "vitest";
import {
  AppError,
  computeFeishuWebhookSignature,
  type StoredWebhookSecrets,
  type WebhookSecretStore,
} from "@agent-meal/core";
import { HttpWebhookSender, StoredWebhookGateway } from "../src/index.js";

describe("HttpWebhookSender DNS SSRF guard and redirect blocking", () => {
  it("blocks domains whose DNS resolves to private/loopback/metadata IPs", async () => {
    let fetchCalled = false;
    const sender = new HttpWebhookSender({
      dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
      fetchFn: (async () => {
        fetchCalled = true;
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    });

    await expect(
      sender.validateUrl("https://rebind.evil.example/hook"),
    ).rejects.toMatchObject({ code: "SSRF_BLOCKED" });

    await expect(
      sender.send({
        url: "https://rebind.evil.example/hook",
        channel: "generic_json",
        title: "test",
        body: "body",
        items: [],
        authSecret: null,
        isTest: true,
      }),
    ).rejects.toMatchObject({ code: "SSRF_BLOCKED" });

    expect(fetchCalled).toBe(false);
  });

  it("blocks HTTP 3xx redirects instead of following them", async () => {
    const sender = new HttpWebhookSender({
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchFn: (async (_url, init) => {
        expect(init?.redirect).toBe("error");
        return new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        });
      }) as typeof fetch,
    });

    let caught: unknown;
    try {
      await sender.send({
        url: "https://hooks.example.com/redirect",
        channel: "generic_json",
        title: "test",
        body: "body",
        items: [],
        authSecret: null,
        isTest: true,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe("SSRF_BLOCKED");
  });

  it("delivers formatted payload with optional Bearer header for safe public HTTPS targets", async () => {
    let capturedHeaders: Record<string, string> = {};
    let capturedBody = "";

    const sender = new HttpWebhookSender({
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchFn: (async (_url, init) => {
        capturedHeaders = (init?.headers as Record<string, string>) ?? {};
        capturedBody = String(init?.body ?? "");
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    });

    const result = await sender.send({
      url: "https://open.feishu.cn/open-apis/bot/v2/hook/test-123",
      channel: "feishu",
      title: "临期提醒",
      body: "• 西红柿（剩 2 天）",
      items: [
        { name: "西红柿", quantity: 500, unit: "g", daysRemaining: 2, isExpired: false },
      ],
      authSecret: "top-secret-bearer",
      isTest: false,
    });

    expect(result.ok).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(capturedHeaders.Authorization).toBe("Bearer top-secret-bearer");
    expect(JSON.parse(capturedBody)).toMatchObject({
      msg_type: "text",
    });
  });

  it("attaches Feishu timestamp and HmacSHA256 sign when signingSecret is provided and detects HTTP 200 Feishu error codes", async () => {
    const fixedNowMs = 1_700_000_000_500;
    const expectedTs = "1700000000";
    const signingSecret = "feishu-secret-key-xyz";
    let capturedBody = "";
    let nextBody = JSON.stringify({ code: 0, msg: "success", data: {} });

    const sender = new HttpWebhookSender({
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      now: () => fixedNowMs,
      fetchFn: (async (_url, init) => {
        capturedBody = String(init?.body ?? "");
        return new Response(nextBody, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });

    const okResult = await sender.send({
      url: "https://open.feishu.cn/open-apis/bot/v2/hook/test-sign",
      channel: "feishu",
      title: "临期提醒",
      body: "• 西红柿（剩 2 天）",
      items: [],
      authSecret: null,
      signingSecret,
      isTest: true,
    });

    expect(okResult.ok).toBe(true);
    const parsed = JSON.parse(capturedBody) as Record<string, unknown>;
    expect(parsed.timestamp).toBe(expectedTs);
    expect(parsed.sign).toBe(
      computeFeishuWebhookSignature(expectedTs, signingSecret),
    );
    expect(parsed.msg_type).toBe("text");

    // Feishu returns HTTP 200 with code 19021 when signature verification fails
    nextBody = JSON.stringify({
      code: 19021,
      msg: "sign match fail or timestamp is not within one hour from current time",
    });
    const failedResult = await sender.send({
      url: "https://open.feishu.cn/open-apis/bot/v2/hook/test-sign",
      channel: "feishu",
      title: "临期提醒",
      body: "• 西红柿（剩 2 天）",
      items: [],
      authSecret: null,
      signingSecret: "wrong-secret",
      isTest: true,
    });
    expect(failedResult.ok).toBe(false);
    expect(failedResult.statusCode).toBe(200);
    expect(failedResult.errorMessage).toContain("19021");
    expect(failedResult.errorMessage).toContain("sign match fail");
  });

  it("StoredWebhookGateway encapsulates secret storage and returns only masked summaries", async () => {
    let stored: StoredWebhookSecrets | null = null;
    const secretStore: WebhookSecretStore = {
      getWebhookSecrets: async () => (stored ? { ...stored } : null),
      saveWebhookSecrets: async (next) => {
        stored = { ...next };
      },
    };
    let capturedUrl = "";
    let capturedAuth = "";
    let capturedBody = "";
    const sender = new HttpWebhookSender({
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      now: () => 1_700_000_000_000,
      fetchFn: (async (url, init) => {
        capturedUrl = String(url);
        capturedAuth =
          (init?.headers as Record<string, string> | undefined)?.Authorization ??
          "";
        capturedBody = String(init?.body ?? "");
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    });

    const gateway = new StoredWebhookGateway(secretStore, sender);
    expect(await gateway.getSummary()).toEqual({
      webhookUrlConfigured: false,
      webhookUrlMasked: null,
      authSecretConfigured: false,
      signingSecretConfigured: false,
    });

    const summary = await gateway.updateCredentials({
      webhookUrl: "https://hooks.example.com/secret-path-xyz",
      authSecret: "bearer-hidden-token",
      signingSecret: "feishu-hidden-signing-secret",
      updatedAt: "2026-12-13T00:00:00.000Z",
    });
    expect(summary).toEqual({
      webhookUrlConfigured: true,
      webhookUrlMasked: "https://hooks.example.com/…",
      authSecretConfigured: true,
      signingSecretConfigured: true,
    });
    expect(JSON.stringify(summary)).not.toContain("secret-path-xyz");
    expect(JSON.stringify(summary)).not.toContain("bearer-hidden-token");
    expect(JSON.stringify(summary)).not.toContain("feishu-hidden-signing-secret");

    const dispatch = await gateway.dispatch({
      channel: "feishu",
      title: "临期提醒",
      body: "西红柿快过期",
      items: [],
      isTest: true,
    });
    expect(dispatch.ok).toBe(true);
    expect(capturedUrl).toBe("https://hooks.example.com/secret-path-xyz");
    expect(capturedAuth).toBe("Bearer bearer-hidden-token");
    const parsedBody = JSON.parse(capturedBody) as Record<string, unknown>;
    expect(parsedBody.timestamp).toBe("1700000000");
    expect(parsedBody.sign).toBe(
      computeFeishuWebhookSignature("1700000000", "feishu-hidden-signing-secret"),
    );
  });
});
