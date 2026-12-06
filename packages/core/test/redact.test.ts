import { describe, expect, it } from "vitest";
import {
  REDACTED_PLACEHOLDER,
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

  it("masks secrets safely for UI display", () => {
    expect(maskSecret("sk-1234567890abcd")).toBe("sk-***abcd");
    expect(maskSecret("short")).toBe("***");
    expect(maskSecret(null)).toBeNull();
  });
});
