import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { InviteCode, UserProfile } from "@agent-meal/protocol";
import {
  FakeClock,
  FakeVisionIntakeProvider,
  SequentialIdGenerator,
  TEST_SECRETS_MASTER_KEY,
} from "@agent-meal/fakes";
import { createServerApp } from "@agent-meal/server";
import { extractCookiePair } from "./helpers/auth-client.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

describe("E2E-ONBOARDING-PROFILE (ADR 0017)", () => {
  it("persists first-run onboarding state per tenant in SQLite with idempotency, reset, and tenant isolation", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-onb-"));
    const clock = new FakeClock("2026-12-09T10:00:00.000Z");
    const ctx = createServerApp({
      dataDir,
      secretsMasterKey: TEST_SECRETS_MASTER_KEY,
      visionProvider: new FakeVisionIntakeProvider(),
      clock,
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    // Bootstrap admin and issue 2-use invite
    const bootRes = await ctx.app.request("/api/v1/auth/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "admin_onb",
        password: "AdminPassword123!",
      }),
    });
    expect(bootRes.status).toBe(201);
    const adminCookie = extractCookiePair(bootRes);

    const invRes = await ctx.app.request("/api/v1/admin/invites", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: adminCookie,
      },
      body: JSON.stringify({ maxUses: 2, note: "onboarding e2e" }),
    });
    expect(invRes.status).toBe(201);
    const { invite } = (await invRes.json()) as { invite: InviteCode };

    // Register two independent users
    const regA = await ctx.app.request("/api/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "alice_onb",
        password: "AlicePassword123!",
        inviteCode: invite.code,
      }),
    });
    expect(regA.status).toBe(201);
    const cookieA = extractCookiePair(regA);

    const regB = await ctx.app.request("/api/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "bob_onb",
        password: "BobPassword123!",
        inviteCode: invite.code,
      }),
    });
    expect(regB.status).toBe(201);
    const cookieB = extractCookiePair(regB);

    // 1. Both users start with onboardingCompletedAt === null
    const profA0 = (await (
      await ctx.app.request("/api/v1/profile", {
        headers: { cookie: cookieA },
      })
    ).json()) as { profile: UserProfile };
    expect(profA0.profile.onboardingCompletedAt).toBeNull();

    const profB0 = (await (
      await ctx.app.request("/api/v1/profile", {
        headers: { cookie: cookieB },
      })
    ).json()) as { profile: UserProfile };
    expect(profB0.profile.onboardingCompletedAt).toBeNull();

    // 2. Alice completes onboarding with allergens, appliances, and staples
    clock.set("2026-12-09T10:00:30.000Z");
    const completeRes = await ctx.app.request("/api/v1/profile", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: cookieA },
      body: JSON.stringify({
        allergens: ["花生"],
        dislikes: ["香菜"],
        defaultServings: 3,
        defaultMaxPrepMinutes: 15,
        appliances: ["空气炸锅", "电饭煲"],
        pantryStaples: [{ name: "盐", available: true }],
        completeOnboarding: true,
      }),
    });
    expect(completeRes.status).toBe(200);
    const profA1 = (await completeRes.json()) as { profile: UserProfile };
    expect(profA1.profile.onboardingCompletedAt).toBe("2026-12-09T10:00:30.000Z");
    expect(profA1.profile.allergens).toEqual(["花生"]);
    expect(profA1.profile.defaultServings).toBe(3);

    // 3. Idempotent re-completion keeps original timestamp
    clock.advanceMinutes(1);
    const repeatRes = await ctx.app.request("/api/v1/profile", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: cookieA },
      body: JSON.stringify({ completeOnboarding: true }),
    });
    expect(repeatRes.status).toBe(200);
    const profA2 = (await repeatRes.json()) as { profile: UserProfile };
    expect(profA2.profile.onboardingCompletedAt).toBe("2026-12-09T10:00:30.000Z");

    // 4. Bob remains unaffected (physical tenant isolation)
    const profB1 = (await (
      await ctx.app.request("/api/v1/profile", {
        headers: { cookie: cookieB },
      })
    ).json()) as { profile: UserProfile };
    expect(profB1.profile.onboardingCompletedAt).toBeNull();
    expect(profB1.profile.allergens).toEqual([]);

    // 5. Alice can reset onboarding to replay the guide without losing saved profile
    const resetRes = await ctx.app.request("/api/v1/profile", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: cookieA },
      body: JSON.stringify({ completeOnboarding: false }),
    });
    expect(resetRes.status).toBe(200);
    const profA3 = (await resetRes.json()) as { profile: UserProfile };
    expect(profA3.profile.onboardingCompletedAt).toBeNull();
    expect(profA3.profile.allergens).toEqual(["花生"]);
  });
});
