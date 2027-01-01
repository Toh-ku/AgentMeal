import { describe, expect, it } from "vitest";
import {
  REDACTED_PLACEHOLDER,
  maskEmail,
  maskSecret,
  redact,
  redactString,
} from "../src/security/redact.js";

describe("security/redact", () => {
  it("redacts sensitive keys recursively without losing non-sensitive fields", () => {
    const input = {
      provider: "deepseek",
      apiKey: "sk-1234567890abcdef",
      nested: {
        authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
        phone: "13800138000",
        address: "上海市浦东新区XX路100号",
        safeField: "鸡蛋",
      },
    };

    const output = redact(input);
    expect(output.provider).toBe("deepseek");
    expect(output.apiKey).toBe(REDACTED_PLACEHOLDER);
    expect(output.nested.authorization).toBe(REDACTED_PLACEHOLDER);
    expect(output.nested.phone).toBe(REDACTED_PLACEHOLDER);
    expect(output.nested.address).toBe(REDACTED_PLACEHOLDER);
    expect(output.nested.safeField).toBe("鸡蛋");
  });

  it("redacts inline secrets and mobile numbers inside free text", () => {
    const text =
      "failed with sk-deepseek987654321 and AIzaSyD1234567890abcdefg, phone 13912345678";
    const cleaned = redactString(text);
    expect(cleaned).not.toContain("sk-deepseek987654321");
    expect(cleaned).not.toContain("AIzaSyD1234567890abcdefg");
    expect(cleaned).not.toContain("13912345678");
    expect(cleaned).toContain(REDACTED_PLACEHOLDER);
  });

  it("masks secrets and emails safely for UI and audit display", () => {
    expect(maskSecret("sk-1234567890abcd")).toBe("sk-***abcd");
    expect(maskSecret("short")).toBe("***");
    expect(maskSecret(null)).toBeNull();

    expect(maskEmail("alice@example.com")).toBe("al***@example.com");
    expect(maskEmail("ab@example.com")).toBe("a***@example.com");
    expect(maskEmail("  Bob.Chen@Mail.CN ")).toBe("bo***@mail.cn");
    expect(maskEmail(null)).toBeNull();

    const redacted = redact({
      verificationCode: "123456",
      smtpPass: "my-smtp-secret",
      otp: "654321",
    });
    expect(redacted.verificationCode).toBe(REDACTED_PLACEHOLDER);
    expect(redacted.smtpPass).toBe(REDACTED_PLACEHOLDER);
    expect(redacted.otp).toBe(REDACTED_PLACEHOLDER);
  });

  it("handles circular references, Error instances, and Date serialization safely", () => {
    const circular: Record<string, unknown> = {
      safe: "鸡蛋",
      apiKey: "sk-secret12345678",
    };
    circular.self = circular;

    const err = new Error("request failed for Bearer my-secret-jwt-token");
    const createdAt = new Date("2026-12-25T10:00:00.000Z");

    const output = redact({
      circular,
      err,
      createdAt,
    }) as unknown as {
      circular: { safe: string; apiKey: string; self: string };
      err: { name: string; message: string };
      createdAt: string;
    };

    expect(output.circular.safe).toBe("鸡蛋");
    expect(output.circular.apiKey).toBe(REDACTED_PLACEHOLDER);
    expect(output.circular.self).toBe("[Circular]");
    expect(output.err.name).toBe("Error");
    expect(output.err.message).not.toContain("my-secret-jwt-token");
    expect(output.err.message).toContain(REDACTED_PLACEHOLDER);
    expect(output.createdAt).toBe("2026-12-25T10:00:00.000Z");
  });
});
