import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createServerApp } from "../src/app.js";
import { parseLanCliOptions } from "../src/lan-auth.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("apps/server --lan passphrase authentication", () => {
  it("allows unauthenticated local requests when lanAuth is not enabled", async () => {
    const dataDir = makeTempDir("agentmeal-local-");
    const ctx = createServerApp({ dataDir });
    try {
      const statusRes = await ctx.app.request("/api/v1/auth/status");
      expect(statusRes.status).toBe(200);
      expect(await statusRes.json()).toEqual({
        lanMode: false,
        authRequired: false,
        authenticated: true,
      });

      const invRes = await ctx.app.request("/api/v1/inventory");
      expect(invRes.status).toBe(200);
    } finally {
      ctx.close();
    }
  });

  it("fails safe and refuses startup when --lan passphrase is missing or shorter than 8 chars", () => {
    const dataDir = makeTempDir("agentmeal-lan-weak-");
    expect(() =>
      createServerApp({
        dataDir,
        lanAuth: { enabled: true, passphrase: "short" },
      }),
    ).toThrow(/至少 8 位/);

    expect(() =>
      parseLanCliOptions(["--lan"], { AGENTMEAL_LAN_PASSPHRASE: "   " }),
    ).toThrow(/至少 8 位/);

    const auto = parseLanCliOptions(["--lan"], {});
    expect(auto.lanMode).toBe(true);
    expect(auto.hostname).toBe("0.0.0.0");
    expect(auto.generatedPassphrase).toBe(true);
    expect(auto.passphrase.length).toBeGreaterThanOrEqual(16);
  });

  it("protects /api/v1/* via Bearer token or HttpOnly Cookie and never leaks passphrase to logs or audit DB", async () => {
    const dataDir = makeTempDir("agentmeal-lan-auth-");
    const secretPassphrase = "KitchenSecretPass2026!";
    const logEntries: Record<string, unknown>[] = [];
    const ctx = createServerApp({
      dataDir,
      lanAuth: { enabled: true, passphrase: secretPassphrase },
      logSink: { write: (entry) => logEntries.push(entry) },
    });

    try {
      // Health and auth status stay reachable
      const healthRes = await ctx.app.request("/api/v1/health");
      expect(healthRes.status).toBe(200);

      const statusBefore = await ctx.app.request("/api/v1/auth/status");
      expect(statusBefore.status).toBe(200);
      expect(await statusBefore.json()).toEqual({
        lanMode: true,
        authRequired: true,
        authenticated: false,
      });

      // Protected business route blocked without credentials
      const blockedRes = await ctx.app.request("/api/v1/inventory");
      expect(blockedRes.status).toBe(401);
      expect(await blockedRes.json()).toMatchObject({
        error: { code: "UNAUTHORIZED" },
      });

      // Wrong Bearer token blocked
      const badBearer = await ctx.app.request("/api/v1/inventory", {
        headers: { Authorization: "Bearer wrong-passphrase" },
      });
      expect(badBearer.status).toBe(401);

      // Correct Bearer token allowed
      const okBearer = await ctx.app.request("/api/v1/inventory", {
        headers: { Authorization: `Bearer ${secretPassphrase}` },
      });
      expect(okBearer.status).toBe(200);

      // Wrong login passphrase fails without setting cookie
      const badLogin = await ctx.app.request("/api/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passphrase: "wrong-password-123" }),
      });
      expect(badLogin.status).toBe(401);
      expect(badLogin.headers.get("set-cookie")).toBeNull();

      // Correct login passphrase sets HttpOnly; SameSite=Strict cookie
      const okLogin = await ctx.app.request("/api/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passphrase: secretPassphrase }),
      });
      expect(okLogin.status).toBe(200);
      const setCookie = okLogin.headers.get("set-cookie");
      expect(setCookie).toBeTruthy();
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Strict");
      const cookiePair = setCookie!.split(";")[0]!;

      // Authenticated status and business route work with cookie
      const statusAfter = await ctx.app.request("/api/v1/auth/status", {
        headers: { Cookie: cookiePair },
      });
      expect(await statusAfter.json()).toEqual({
        lanMode: true,
        authRequired: true,
        authenticated: true,
      });

      const okCookieInv = await ctx.app.request("/api/v1/inventory", {
        headers: { Cookie: cookiePair },
      });
      expect(okCookieInv.status).toBe(200);

      // Logout clears cookie
      const logoutRes = await ctx.app.request("/api/v1/auth/logout", {
        method: "POST",
        headers: { Cookie: cookiePair },
      });
      expect(logoutRes.status).toBe(200);
      expect(logoutRes.headers.get("set-cookie")).toContain("Max-Age=0");

      // Zero plaintext passphrase leakage in logs and audit DB
      const logsJson = JSON.stringify(logEntries);
      expect(logsJson).not.toContain(secretPassphrase);

      const audits = ctx.auditRepo.listRecent(20);
      expect(audits.some((e) => e.eventType === "auth.login_failed")).toBe(true);
      expect(audits.some((e) => e.eventType === "auth.login_succeeded")).toBe(
        true,
      );
      expect(JSON.stringify(audits)).not.toContain(secretPassphrase);
    } finally {
      ctx.close();
    }
  });
});
