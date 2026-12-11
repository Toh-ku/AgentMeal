import { describe, expect, it } from "vitest";
import {
  InventoryService,
  ReminderService,
  buildChannelWebhookPayload,
} from "../src/index.js";
import {
  FakeClock,
  FakeWebhookSender,
  InMemoryAuditRepository,
  InMemoryDatabase,
  InMemoryInventoryRepository,
  InMemoryReminderSettingsRepository,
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
    const reminderService = new ReminderService(
      reminderRepo,
      secretStore,
      invService,
      webhookSender,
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
});
