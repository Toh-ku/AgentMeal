import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  InventoryService,
  ReminderService,
  buildChannelWebhookPayload,
  computeFeishuWebhookSignature,
} from "../src/index.js";
import {
  FakeClock,
  FakeWebhookSender,
  InMemoryAuditRepository,
  InMemoryDatabase,
  InMemoryInventoryRepository,
  InMemoryReminderSettingsRepository,
  InMemoryReminderWebhookGateway,
  InMemoryWebhookSecretStore,
  SequentialIdGenerator,
} from "@agent-meal/fakes";

describe("ReminderService scheduling, idempotency, and channel formatting", () => {
  function setup(initialIso: string) {
    const db = new InMemoryDatabase();
    const clock = new FakeClock(initialIso);
    const ids = new SequentialIdGenerator();
    const audit = new InMemoryAuditRepository(db);
    const invRepo = new InMemoryInventoryRepository(db);
    const invService = new InventoryService(invRepo, audit, clock, ids);
    const reminderRepo = new InMemoryReminderSettingsRepository(db);
    const secretStore = new InMemoryWebhookSecretStore();
    const webhookSender = new FakeWebhookSender();
    const webhookGateway = new InMemoryReminderWebhookGateway(
      secretStore,
      webhookSender,
    );
    const reminderService = new ReminderService(
      reminderRepo,
      webhookGateway,
      invService,
      audit,
      clock,
      ids,
    );
    return { clock, invService, reminderService, secretStore, webhookSender, audit };
  }

  it("formats payloads cleanly for all 5 supported webhook channels", () => {
    const items = [
      { name: "西红柿", quantity: 500, unit: "g", daysRemaining: 2, isExpired: false },
    ];
    for (const channel of ["generic_json", "feishu", "wecom", "bark", "ntfy"] as const) {
      const out = buildChannelWebhookPayload({
        channel,
        title: "AgentMeal 临期提醒",
        body: "• 西红柿（500g，剩 2 天）",
        items,
        isTest: false,
      });
      expect(out.bodyText).toContain("西红柿");
      if (channel === "ntfy") {
        expect(out.extraHeaders?.["X-Title"]).toBe("AgentMeal 临期提醒");
      } else {
        expect(() => JSON.parse(out.bodyText)).not.toThrow();
      }
    }
  });

  it("adds Feishu timestamp and HmacSHA256 Base64 sign only when channel is feishu and signingSecret is configured", () => {
    const timestamp = "1599360473";
    const secret = "feishu-bot-signing-secret";
    const expectedSign = crypto
      .createHmac("sha256", `${timestamp}\n${secret}`)
      .update("")
      .digest("base64");

    expect(computeFeishuWebhookSignature(timestamp, secret)).toBe(expectedSign);

    const signedFeishu = buildChannelWebhookPayload({
      channel: "feishu",
      title: "AgentMeal 临期提醒",
      body: "• 西红柿（500g，剩 2 天）",
      items: [],
      isTest: false,
      signingSecret: `  ${secret}  `,
      timestampSec: timestamp,
    });
    const parsedSigned = JSON.parse(signedFeishu.bodyText) as Record<
      string,
      unknown
    >;
    expect(parsedSigned.timestamp).toBe(timestamp);
    expect(parsedSigned.sign).toBe(expectedSign);
    expect(parsedSigned.msg_type).toBe("text");

    const unsignedFeishu = buildChannelWebhookPayload({
      channel: "feishu",
      title: "AgentMeal 临期提醒",
      body: "• 西红柿（500g，剩 2 天）",
      items: [],
      isTest: false,
      signingSecret: null,
      timestampSec: timestamp,
    });
    const parsedUnsigned = JSON.parse(unsignedFeishu.bodyText) as Record<
      string,
      unknown
    >;
    expect(parsedUnsigned.timestamp).toBeUndefined();
    expect(parsedUnsigned.sign).toBeUndefined();

    // Non-feishu channels ignore signingSecret
    const wecom = buildChannelWebhookPayload({
      channel: "wecom",
      title: "AgentMeal 临期提醒",
      body: "• 西红柿（500g，剩 2 天）",
      items: [],
      isTest: false,
      signingSecret: secret,
      timestampSec: timestamp,
    });
    const parsedWecom = JSON.parse(wecom.bodyText) as Record<string, unknown>;
    expect(parsedWecom.timestamp).toBeUndefined();
    expect(parsedWecom.sign).toBeUndefined();
  });

  it("sends once per local day when expiring items exist, skips when empty, and masks secrets", async () => {
    // 2026-12-11T09:30:00Z = 17:30 Asia/Shanghai (before remindHour=18)
    const { clock, invService, reminderService, webhookSender } = setup(
      "2026-12-11T09:30:00.000Z",
    );

    const view = await reminderService.updateSettings({
      enabled: true,
      channel: "feishu",
      withinDays: 3,
      remindHour: 18,
      timezone: "Asia/Shanghai",
      webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/secret-token",
      authSecret: "my-bearer-token-999",
    });

    expect(view.webhookUrlConfigured).toBe(true);
    expect(view.webhookUrlMasked).toBe("https://open.feishu.cn/…");
    expect(view.authSecretConfigured).toBe(true);
    expect(JSON.stringify(view)).not.toContain("secret-token");
    expect(JSON.stringify(view)).not.toContain("my-bearer-token-999");

    // Before 18:00 local time -> does not send
    const early = await reminderService.runScheduledCheck();
    expect(early.action).toBe("before_hour");
    expect(webhookSender.sentRequests).toHaveLength(0);

    // Advance to 18:10 Asia/Shanghai (10:10Z), fridge still empty -> skipped_empty
    clock.set("2026-12-11T10:10:00.000Z");
    const empty = await reminderService.runScheduledCheck();
    expect(empty.action).toBe("skipped_empty");
    expect(webhookSender.sentRequests).toHaveLength(0);

    // Add an expiring tomato (2 days left) -> sends once
    invService.create({
      name: "西红柿",
      category: "vegetable",
      quantity: 500,
      unit: "g",
      location: "fridge",
      expiresAt: "2026-12-13T10:00:00.000Z",
    });

    const firstSend = await reminderService.runScheduledCheck();
    expect(firstSend.action).toBe("sent");
    expect(firstSend.expiringCount).toBe(1);
    expect(webhookSender.sentRequests).toHaveLength(1);
    expect(webhookSender.sentRequests[0]?.body).toContain("西红柿");

    // Second sweep on the same day -> idempotent already_sent_today
    clock.set("2026-12-11T11:00:00.000Z");
    const secondSend = await reminderService.runScheduledCheck();
    expect(secondSend.action).toBe("already_sent_today");
    expect(webhookSender.sentRequests).toHaveLength(1);

    // Next day at 18:05 Asia/Shanghai -> sends again
    clock.set("2026-12-12T10:05:00.000Z");
    const nextDay = await reminderService.runScheduledCheck();
    expect(nextDay.action).toBe("sent");
    expect(webhookSender.sentRequests).toHaveLength(2);
  });

  it("applies exponential retry backoff on failures and stops after 3 attempts per day", async () => {
    const { clock, invService, reminderService, webhookSender } = setup(
      "2026-12-11T10:00:00.000Z", // 18:00 Asia/Shanghai
    );

    await reminderService.updateSettings({
      enabled: true,
      channel: "generic_json",
      withinDays: 3,
      remindHour: 18,
      timezone: "Asia/Shanghai",
      webhookUrl: "https://hooks.example.com/notify",
    });

    invService.create({
      name: "鲜牛奶",
      category: "egg_dairy",
      quantity: 1,
      unit: "盒",
      location: "fridge",
      expiresAt: "2026-12-12T10:00:00.000Z",
    });

    webhookSender.nextResult = {
      ok: false,
      statusCode: 503,
      errorMessage: "upstream unavailable",
    };

    // Attempt 1 fails -> backoff 15m
    const f1 = await reminderService.runScheduledCheck();
    expect(f1.action).toBe("failed");
    expect(webhookSender.sentRequests).toHaveLength(1);

    // 10m later -> skipped due to backoff
    clock.advanceMinutes(10);
    const b1 = await reminderService.runScheduledCheck();
    expect(b1.action).toBe("backoff");
    expect(webhookSender.sentRequests).toHaveLength(1);

    // 5m later (total +15m) -> Attempt 2 fails -> backoff 60m
    clock.advanceMinutes(5);
    const f2 = await reminderService.runScheduledCheck();
    expect(f2.action).toBe("failed");
    expect(webhookSender.sentRequests).toHaveLength(2);

    // 30m later -> still in 60m backoff
    clock.advanceMinutes(30);
    const b2 = await reminderService.runScheduledCheck();
    expect(b2.action).toBe("backoff");
    expect(webhookSender.sentRequests).toHaveLength(2);

    // +30m (total +60m) -> Attempt 3 fails -> daily cap reached
    clock.advanceMinutes(30);
    const f3 = await reminderService.runScheduledCheck();
    expect(f3.action).toBe("failed");
    expect(webhookSender.sentRequests).toHaveLength(3);

    // 2 hours later same local day -> still capped
    clock.advanceMinutes(120);
    const b3 = await reminderService.runScheduledCheck();
    expect(b3.action).toBe("backoff");
    expect(webhookSender.sentRequests).toHaveLength(3);

    // Next local day -> resets backoff and succeeds
    webhookSender.nextResult = { ok: true, statusCode: 200 };
    clock.set("2026-12-12T10:05:00.000Z");
    const okNext = await reminderService.runScheduledCheck();
    expect(okNext.action).toBe("sent");
    expect(webhookSender.sentRequests).toHaveLength(4);
  });

  it("preserves concurrent user config updates during async webhook dispatch (no Lost Update)", async () => {
    const { invService, reminderService, webhookSender } = setup(
      "2026-12-11T10:00:00.000Z",
    );

    await reminderService.updateSettings({
      enabled: true,
      channel: "generic_json",
      withinDays: 3,
      remindHour: 18,
      timezone: "Asia/Shanghai",
      webhookUrl: "https://hooks.example.com/notify",
    });

    invService.create({
      name: "豆腐",
      category: "egg_dairy",
      quantity: 1,
      unit: "盒",
      location: "fridge",
      expiresAt: "2026-12-12T10:00:00.000Z",
    });

    // Simulate user updating settings while webhook HTTP request is in-flight
    const origSend = webhookSender.send.bind(webhookSender);
    webhookSender.send = async (req) => {
      await reminderService.updateSettings({
        remindHour: 20,
        withinDays: 5,
      });
      return origSend(req);
    };

    const res = await reminderService.runScheduledCheck();
    expect(res.action).toBe("sent");

    const after = reminderService.getSettingsView();
    expect(after.lastStatus).toBe("sent");
    expect(after.lastSentLocalDate).toBe("2026-12-11");
    expect(after.remindHour).toBe(20);
    expect(after.withinDays).toBe(5);
  });

  it("clears stored credentials safely and keeps audit events free of plaintext secrets", async () => {
    const { reminderService, secretStore, audit } = setup(
      "2026-12-11T10:00:00.000Z",
    );

    const saved = await reminderService.updateSettings({
      enabled: true,
      channel: "feishu",
      webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/top-secret-key",
      authSecret: "bearer-super-secret",
      signingSecret: "feishu-signing-super-secret",
    });
    expect(saved.signingSecretConfigured).toBe(true);
    expect(JSON.stringify(saved)).not.toContain("feishu-signing-super-secret");

    const cleared = await reminderService.updateSettings({
      enabled: false,
      clearWebhookUrl: true,
      clearAuthSecret: true,
      clearSigningSecret: true,
    });

    expect(cleared.webhookUrlConfigured).toBe(false);
    expect(cleared.webhookUrlMasked).toBeNull();
    expect(cleared.authSecretConfigured).toBe(false);
    expect(cleared.signingSecretConfigured).toBe(false);
    expect(secretStore.getWebhookSecrets()?.webhookUrl).toBeNull();
    expect(secretStore.getWebhookSecrets()?.authSecret).toBeNull();
    expect(secretStore.getWebhookSecrets()?.signingSecret).toBeNull();

    const auditJson = JSON.stringify(audit.listRecent(10));
    expect(auditJson).not.toContain("top-secret-key");
    expect(auditJson).not.toContain("bearer-super-secret");
    expect(auditJson).not.toContain("feishu-signing-super-secret");
  });
});
