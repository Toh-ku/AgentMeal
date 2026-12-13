import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ReminderSettingsView,
  TestReminderOutput,
} from "@agent-meal/protocol";
import { HttpWebhookSender } from "@agent-meal/adapters";
import {
  FakeClock,
  FakeVisionIntakeProvider,
  FakeWebhookSender,
  SequentialIdGenerator,
  TEST_SECRETS_MASTER_KEY,
} from "@agent-meal/fakes";
import { createServerApp } from "@agent-meal/server";
import { extractCookiePair } from "./helpers/auth-client.js";

async function bootstrapAdminCookie(
  app: ReturnType<typeof createServerApp>["app"],
): Promise<string> {
  const res = await app.request("/api/v1/auth/bootstrap", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      username: "admin_test",
      password: "AdminPassword123!",
    }),
  });
  expect(res.status).toBe(201);
  return extractCookiePair(res);
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

describe("E2E-EXPIRING-WEBHOOK-REMINDER & E2E-WEBHOOK-SSRF-BLOCK (ADR 0020)", () => {
  it("E2E-EXPIRING-WEBHOOK-REMINDER: stores webhook secrets safely, supports test send + rate limit, and runs daily idempotent sweep", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-rem-"));
    const clock = new FakeClock("2026-12-11T09:00:00.000Z"); // 17:00 Asia/Shanghai
    const webhookSender = new FakeWebhookSender();
    const loggedLines: string[] = [];

    const ctx = createServerApp({
      dataDir,
      secretsMasterKey: TEST_SECRETS_MASTER_KEY,
      visionProvider: new FakeVisionIntakeProvider(),
      webhookSender,
      reminderTestRateLimit: { maxRequests: 2, windowMs: 60_000 },
      clock,
      ids: new SequentialIdGenerator(),
      logSink: {
        write(entry) {
          loggedLines.push(JSON.stringify(entry));
        },
      },
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const cookie = await bootstrapAdminCookie(ctx.app);
    const secretUrl =
      "https://open.feishu.cn/open-apis/bot/v2/hook/super-secret-hook-token-888";
    const secretBearer = "bearer-top-secret-xyz-777";

    // 1. Save reminder settings with HTTPS webhook URL & Bearer auth secret
    const putRes = await ctx.app.request("/api/v1/settings/reminders", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        enabled: true,
        channel: "feishu",
        withinDays: 3,
        remindHour: 18,
        timezone: "Asia/Shanghai",
        webhookUrl: secretUrl,
        authSecret: secretBearer,
      }),
    });
    expect(putRes.status).toBe(200);
    const { settings } = (await putRes.json()) as {
      settings: ReminderSettingsView;
    };
    expect(settings.enabled).toBe(true);
    expect(settings.webhookUrlConfigured).toBe(true);
    expect(settings.webhookUrlMasked).toBe("https://open.feishu.cn/…");
    expect(settings.authSecretConfigured).toBe(true);

    // GET never leaks plaintext URL or Bearer secret
    const getRes = await ctx.app.request("/api/v1/settings/reminders", {
      headers: { cookie },
    });
    const getRaw = await getRes.text();
    expect(getRaw).not.toContain("super-secret-hook-token-888");
    expect(getRaw).not.toContain(secretBearer);

    // 2. Manual test send succeeds on empty fridge and respects rate limit
    const test1 = await ctx.app.request("/api/v1/settings/reminders/test", {
      method: "POST",
      headers: { cookie },
    });
    expect(test1.status).toBe(200);
    const testOut = (await test1.json()) as TestReminderOutput;
    expect(testOut.delivered).toBe(true);
    expect(testOut.expiringCount).toBe(0);
    expect(webhookSender.sentRequests).toHaveLength(1);
    expect(webhookSender.sentRequests[0]?.authSecret).toBe(secretBearer);

    const test2 = await ctx.app.request("/api/v1/settings/reminders/test", {
      method: "POST",
      headers: { cookie },
    });
    expect(test2.status).toBe(200);

    const test3 = await ctx.app.request("/api/v1/settings/reminders/test", {
      method: "POST",
      headers: { cookie },
    });
    expect(test3.status).toBe(429);

    // 3. Scheduled sweep before remindHour (17:00 local) sends 0 reminders
    const sweepEarly = await ctx.runMaintenanceSweep();
    expect(sweepEarly.remindersSent).toBe(0);

    // 4. Advance to 18:15 Asia/Shanghai with empty fridge -> skipped_empty (0 sent)
    clock.set("2026-12-11T10:15:00.000Z");
    const sweepEmpty = await ctx.runMaintenanceSweep();
    expect(sweepEmpty.remindersSent).toBe(0);

    // 5. Add an expiring item -> sweep sends exactly 1 reminder
    const invRes = await ctx.app.request("/api/v1/inventory", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "西红柿",
        category: "vegetable",
        quantity: 500,
        unit: "g",
        location: "fridge",
        expiresAt: "2026-12-13T10:00:00.000Z",
      }),
    });
    expect(invRes.status).toBe(201);

    const sweep1 = await ctx.runMaintenanceSweep();
    expect(sweep1.remindersSent).toBe(1);
    expect(webhookSender.sentRequests.at(-1)?.body).toContain("西红柿");

    // 6. Second sweep on the same day is idempotent -> 0 sent
    clock.set("2026-12-11T11:30:00.000Z");
    const sweep2 = await ctx.runMaintenanceSweep();
    expect(sweep2.remindersSent).toBe(0);

    // 7. Verify unified SQLite database & server logs never contain plaintext webhook URL or secret
    const unifiedDbRaw = fs.readFileSync(path.join(dataDir, "agentmeal.db"));
    expect(
      unifiedDbRaw.includes(Buffer.from("super-secret-hook-token-888")),
    ).toBe(false);
    expect(unifiedDbRaw.includes(Buffer.from(secretBearer))).toBe(false);
    expect(loggedLines.join("\n")).not.toContain("super-secret-hook-token-888");
    expect(loggedLines.join("\n")).not.toContain(secretBearer);
  });

  it("E2E-WEBHOOK-SSRF-BLOCK: rejects private IPs, HTTP, cloud metadata, DNS-to-private, and 3xx redirects", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-ssrf-"));
    let fetchInvoked = 0;

    const guardedSender = new HttpWebhookSender({
      dnsLookup: async (hostname) => {
        if (hostname === "rebind.private.example") {
          return [{ address: "10.0.0.8", family: 4 }];
        }
        return [{ address: "93.184.216.34", family: 4 }];
      },
      fetchFn: (async () => {
        fetchInvoked += 1;
        return new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        });
      }) as typeof fetch,
    });

    const ctx = createServerApp({
      dataDir,
      secretsMasterKey: TEST_SECRETS_MASTER_KEY,
      visionProvider: new FakeVisionIntakeProvider(),
      webhookSender: guardedSender,
      clock: new FakeClock("2026-12-11T10:00:00.000Z"),
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const cookie = await bootstrapAdminCookie(ctx.app);

    const maliciousUrls = [
      "http://open.feishu.cn/hook/abc",
      "https://127.0.0.1/hook",
      "https://10.0.0.2/hook",
      "https://192.168.1.1/hook",
      "https://169.254.169.254/latest/meta-data/",
      "https://[::1]/hook",
      "https://rebind.private.example/hook",
    ];

    for (const badUrl of maliciousUrls) {
      const res = await ctx.app.request("/api/v1/settings/reminders", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          enabled: true,
          channel: "generic_json",
          webhookUrl: badUrl,
        }),
      });
      expect(res.status, `expected 400 for ${badUrl}`).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code, `expected SSRF_BLOCKED for ${badUrl}`).toBe(
        "SSRF_BLOCKED",
      );
    }
    expect(fetchInvoked).toBe(0);

    // Public HTTPS URL saves, but 302 redirect on send is blocked with SSRF_BLOCKED
    const saveOk = await ctx.app.request("/api/v1/settings/reminders", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        enabled: true,
        channel: "generic_json",
        webhookUrl: "https://hooks.public.example/redirect-trap",
      }),
    });
    expect(saveOk.status).toBe(200);

    const testRedirect = await ctx.app.request("/api/v1/settings/reminders/test", {
      method: "POST",
      headers: { cookie },
    });
    expect(testRedirect.status).toBe(400);
    const redirectErr = (await testRedirect.json()) as {
      error: { code: string };
    };
    expect(redirectErr.error.code).toBe("SSRF_BLOCKED");
  });
});
