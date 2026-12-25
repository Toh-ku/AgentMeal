import { describe, expect, it } from "vitest";
import {
  AppError,
  assertSafeResolvedIps,
  isPrivateOrReservedIp,
  maskWebhookUrl,
  redact,
  redactString,
  validateWebhookUrlSyntax,
} from "../src/index.js";

describe("WebhookUrlGuard SSRF protection and URL masking", () => {
  it("blocks non-HTTPS schemes, embedded credentials, and local hostnames", () => {
    const blockedUrls = [
      "http://open.feishu.cn/open-apis/bot/v2/hook/abc",
      "file:///etc/passwd",
      "ftp://example.com/hook",
      "https://user:pass@open.feishu.cn/hook",
      "https://localhost/hook",
      "https://sub.localhost/hook",
      "https://printer.local/hook",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://127.0.0.1/hook",
      "https://10.0.0.5/hook",
      "https://172.16.1.2/hook",
      "https://192.168.1.100/hook",
      "https://169.254.169.254/latest/meta-data/",
      "https://[::1]/hook",
      "https://[fe80::1]/hook",
      "https://[fc00::1]/hook",
      "https://[::ffff:127.0.0.1]/hook",
      "https://[::ffff:169.254.169.254]/hook",
      "https://0.0.0.0/hook",
      "https://[::]/hook",
      "https://224.0.0.1/hook",
      "https://198.18.0.1/hook",
      "https://service.internal/hook",
      "https://nas.home.arpa/hook",
      "https://router.lan/hook",
      "https://2130706433/hook",
      "https://0x7f.0.0.1/hook",
    ];

    for (const url of blockedUrls) {
      let caught: unknown;
      try {
        validateWebhookUrlSyntax(url);
      } catch (err) {
        caught = err;
      }
      expect(caught, `expected SSRF_BLOCKED for ${url}`).toBeInstanceOf(AppError);
      expect((caught as AppError).code, `wrong code for ${url}`).toBe("SSRF_BLOCKED");
    }

    expect(isPrivateOrReservedIp("0.0.0.0")).toBe(true);
    expect(isPrivateOrReservedIp("::")).toBe(true);
    expect(isPrivateOrReservedIp("224.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("198.18.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("fe80::1%eth0")).toBe(true);
  });

  it("allows valid public HTTPS webhook URLs and identifies private vs public IPs", () => {
    const parsed = validateWebhookUrlSyntax(
      "https://open.feishu.cn/open-apis/bot/v2/hook/secret-token-123",
    );
    expect(parsed.hostname).toBe("open.feishu.cn");

    expect(isPrivateOrReservedIp("8.8.8.8")).toBe(false);
    expect(isPrivateOrReservedIp("1.1.1.1")).toBe(false);
    expect(isPrivateOrReservedIp("2606:4700:4700::1111")).toBe(false);

    expect(isPrivateOrReservedIp("127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("10.255.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("100.64.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("172.31.255.254")).toBe(true);
    expect(isPrivateOrReservedIp("192.168.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("169.254.169.254")).toBe(true);
    expect(isPrivateOrReservedIp("::1")).toBe(true);
    expect(isPrivateOrReservedIp("fd12:3456:789a::1")).toBe(true);
    expect(isPrivateOrReservedIp("::ffff:10.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("::ffff:7f00:1")).toBe(true);

    expect(() =>
      assertSafeResolvedIps(["93.184.216.34", "127.0.0.1"], "mixed.example.com"),
    ).toThrow(AppError);
    expect(() => assertSafeResolvedIps([], "empty.example.com")).toThrow(AppError);
    expect(() =>
      assertSafeResolvedIps(["93.184.216.34"], "public.example.com"),
    ).not.toThrow();
  });

  it("masks webhook URLs and redacts query tokens and webhookUrl keys", () => {
    expect(
      maskWebhookUrl("https://open.feishu.cn/open-apis/bot/v2/hook/secret-xyz"),
    ).toBe("https://open.feishu.cn/…");
    expect(
      redactString("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=my-secret-key"),
    ).toBe("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=«redacted»");
    const redactedObj = redact({
      webhookUrl: "https://open.feishu.cn/hook/topsecret",
      channel: "feishu",
    });
    expect(redactedObj.webhookUrl).toBe("«redacted»");
    expect(redactedObj.channel).toBe("feishu");
  });
});
