import { describe, expect, it } from "vitest";
import { DEFAULT_BIND_HOST, resolveBindHost } from "../src/bind-host.js";

describe("resolveBindHost", () => {
  it("defaults to loopback 127.0.0.1 when HOST is unset or blank", () => {
    expect(resolveBindHost(undefined)).toBe(DEFAULT_BIND_HOST);
    expect(resolveBindHost("")).toBe("127.0.0.1");
    expect(resolveBindHost("   ")).toBe("127.0.0.1");
  });

  it("allows explicit 0.0.0.0 or IPv6 wildcard for containerized deployments", () => {
    expect(resolveBindHost("0.0.0.0")).toBe("0.0.0.0");
    expect(resolveBindHost(" 0.0.0.0 ")).toBe("0.0.0.0");
    expect(resolveBindHost("::")).toBe("::");
    expect(resolveBindHost("::1")).toBe("::1");
  });

  it("falls back fail-safely to 127.0.0.1 for unexpected host values", () => {
    expect(resolveBindHost("example.com")).toBe("127.0.0.1");
    expect(resolveBindHost("192.168.1.50")).toBe("127.0.0.1");
  });
});
