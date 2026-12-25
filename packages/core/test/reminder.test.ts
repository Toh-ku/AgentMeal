import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildChannelWebhookPayload,
  computeFeishuWebhookSignature,
  formatReminderMessage,
} from "../src/index.js";

describe("Reminder payload formatting and Feishu signing", () => {
  it("formats payloads cleanly for all 5 supported webhook channels", () => {
    const items = [
      {
        name: "西红柿",
        quantity: 500,
        unit: "g",
        daysRemaining: 2,
        isExpired: false,
      },
    ];
    for (const channel of [
      "generic_json",
      "feishu",
      "wecom",
      "bark",
      "ntfy",
    ] as const) {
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

  it("formats empty test reminder message safely", () => {
    const msg = formatReminderMessage({
      withinDays: 3,
      items: [],
      isTest: true,
    });
    expect(msg.title).toContain("测试成功");
    expect(msg.body).toContain("3 天内");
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
});
