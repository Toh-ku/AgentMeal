import { describe, expect, it } from "vitest";
import {
  AdminService,
  AppError,
  AuthService,
  ProviderSettingsService,
  QuotaService,
} from "../src/index.js";
import {
  FakeClock,
  FakePasswordHasher,
  InMemoryAuditRepository,
  InMemoryControlDatabase,
  InMemoryControlRepository,
  InMemoryDatabase,
  InMemorySecretStore,
  SequentialIdGenerator,
} from "@agent-meal/fakes";

describe("AuthService, QuotaService, and AdminService", () => {
  function setup() {
    const controlDb = new InMemoryControlDatabase();
    const controlRepo = new InMemoryControlRepository(controlDb);
    const clock = new FakeClock("2026-12-06T10:00:00.000Z");
    const ids = new SequentialIdGenerator();
    const hasher = new FakePasswordHasher();

    const sharedSecrets = new InMemorySecretStore();
    const auditDb = new InMemoryDatabase();
    const sharedProviderSettings = new ProviderSettingsService(
      sharedSecrets,
      new InMemoryAuditRepository(auditDb),
      clock,
      ids,
    );

    const disabledCalls: string[] = [];
    const auth = new AuthService(controlRepo, controlDb, hasher, clock, ids);
    const quota = new QuotaService(controlRepo, controlDb, clock);
    const admin = new AdminService(
      controlRepo,
      controlDb,
      sharedProviderSettings,
      {
        inspectUser: () => ({ storageBytes: 2048, hasPersonalApiKey: false }),
      },
      clock,
      ids,
      (uid) => disabledCalls.push(uid),
    );

    return { auth, quota, admin, clock, disabledCalls, hasher };
  }

  it("enforces admin bootstrap first, invite-only registration, session verification, and disable revocation", async () => {
    const { auth, admin, disabledCalls, hasher } = setup();

    expect(auth.isBootstrapRequired()).toBe(true);
    await expect(
      auth.registerWithInvite({
        username: "early_user",
        password: "Password123!",
        inviteCode: "INV-000000",
      }),
    ).rejects.toThrow(AppError);

    const { user: adminUser, sessionToken: adminToken } =
      await auth.bootstrapAdmin({
        username: "admin_main",
        password: "AdminPassword123!",
      });
    expect(adminUser.role).toBe("admin");
    expect(adminUser.id).toMatch(/^usr_[a-f0-9]{16}$/);
    expect(auth.verifySession(adminToken)?.id).toBe(adminUser.id);

    // Second bootstrap forbidden
    await expect(
      auth.bootstrapAdmin({
        username: "admin_2",
        password: "AdminPassword123!",
      }),
    ).rejects.toThrow(AppError);

    // Non-existent user still invokes hasher.verify to avoid username enumeration timing leak
    const verifyCallsBefore = hasher.verifyCalls;
    await expect(
      auth.login({ username: "ghost_user", password: "SomePassword123!" }),
    ).rejects.toThrow(/用户名或密码错误/);
    expect(hasher.verifyCalls).toBe(verifyCallsBefore + 1);

    // Create 1-use invite code
    const invite = admin.createInvite(adminUser, {
      maxUses: 1,
      expiresInDays: 7,
      note: "朋友邀请",
    });

    const { user: alice, sessionToken: aliceToken } =
      await auth.registerWithInvite({
        username: "alice_01",
        password: "AlicePassword123!",
        inviteCode: invite.code,
      });
    expect(alice.role).toBe("user");
    expect(auth.verifySession(aliceToken)?.username).toBe("alice_01");

    // Exhausted invite rejected
    await expect(
      auth.registerWithInvite({
        username: "bob_01",
        password: "BobPassword123!",
        inviteCode: invite.code,
      }),
    ).rejects.toThrow(/已用尽/);

    // Non-admin cannot call admin methods
    expect(() => admin.listUsers(alice)).toThrow(/仅管理员/);

    // Disabling alice revokes session immediately and fires eviction callback
    admin.updateUser(adminUser, alice.id, { status: "disabled" });
    expect(disabledCalls).toEqual([alice.id]);
    expect(auth.verifySession(aliceToken)).toBeNull();
    await expect(
      auth.login({ username: "alice_01", password: "AlicePassword123!" }),
    ).rejects.toThrow(/禁用/);
  });

  it("tracks and enforces daily shared chat/vision quotas atomically", async () => {
    const { auth, admin, quota, clock } = setup();
    const { user: adminUser } = await auth.bootstrapAdmin({
      username: "admin_q",
      password: "AdminPassword123!",
    });
    const invite = admin.createInvite(adminUser, { maxUses: 1 });
    const { user: bob } = await auth.registerWithInvite({
      username: "bob_quota",
      password: "BobPassword123!",
      inviteCode: invite.code,
    });

    const updatedBob = admin.updateUser(adminUser, bob.id, {
      dailyChatQuota: 2,
      dailyVisionQuota: 1,
    });

    quota.consumeSharedQuota(updatedBob, "chat");
    quota.consumeSharedQuota(updatedBob, "chat");
    expect(() => quota.consumeSharedQuota(updatedBob, "chat")).toThrow(
      /配额已用完/,
    );

    quota.consumeSharedQuota(updatedBob, "vision");
    expect(() => quota.consumeSharedQuota(updatedBob, "vision")).toThrow(
      /配额已用完/,
    );

    const statusToday = quota.getQuotaStatus({
      user: updatedBob,
      hasPersonalKey: false,
      hasSharedKey: true,
    });
    expect(statusToday.dailyChatUsed).toBe(2);
    expect(statusToday.dailyVisionUsed).toBe(1);
    expect(statusToday.source).toBe("shared_quota");
    expect(statusToday.timezone).toBe("Asia/Shanghai");

    // Next Asia/Shanghai day resets quota cleanly (2026-12-07T01:00Z = 09:00 CST)
    clock.set("2026-12-07T01:00:00.000Z");
    expect(() => quota.consumeSharedQuota(updatedBob, "chat")).not.toThrow();
  });

  it("supports reserve/refund with zero floor, Asia/Shanghai midnight rollover, and invalid timezone UTC fallback", async () => {
    const controlDb = new InMemoryControlDatabase();
    const controlRepo = new InMemoryControlRepository(controlDb);
    // 2026-12-06T15:30:00.000Z is 2026-12-06 23:30 in Asia/Shanghai
    const clock = new FakeClock("2026-12-06T15:30:00.000Z");
    const ids = new SequentialIdGenerator();
    const auth = new AuthService(
      controlRepo,
      controlDb,
      new FakePasswordHasher(),
      clock,
      ids,
    );
    const quota = new QuotaService(controlRepo, controlDb, clock, {
      timeZone: "Asia/Shanghai",
    });

    const { user: adminUser } = await auth.bootstrapAdmin({
      username: "admin_tz",
      password: "AdminPassword123!",
    });

    const limitedAdmin = { ...adminUser, dailyChatQuota: 1, dailyVisionQuota: 1 };
    const reservation = quota.reserveSharedQuota(limitedAdmin, "chat");
    expect(reservation.usageDate).toBe("2026-12-06");
    expect(() => quota.reserveSharedQuota(limitedAdmin, "chat")).toThrow(
      /配额已用完/,
    );

    // Refund brings count back to 0 and clamps at 0 on duplicate refund
    const afterRefund = quota.refundSharedQuota(reservation);
    expect(afterRefund.chatCount).toBe(0);
    const afterDoubleRefund = quota.refundSharedQuota(reservation);
    expect(afterDoubleRefund.chatCount).toBe(0);

    // Reserve again succeeds on same day
    quota.reserveSharedQuota(limitedAdmin, "chat");

    // 2026-12-06T16:05:00.000Z is 2026-12-07 00:05 in Asia/Shanghai (still Dec 6 in UTC!)
    clock.set("2026-12-06T16:05:00.000Z");
    const nextDayReservation = quota.reserveSharedQuota(limitedAdmin, "chat");
    expect(nextDayReservation.usageDate).toBe("2026-12-07");

    // Invalid timezone safely falls back to UTC and invokes callback
    const fallbacks: string[] = [];
    const invalidTzQuota = new QuotaService(controlRepo, controlDb, clock, {
      timeZone: "Mars/Olympus_Mons",
      onTimezoneFallback: (raw) => fallbacks.push(raw),
    });
    expect(invalidTzQuota.timeZone).toBe("UTC");
    expect(fallbacks).toEqual(["Mars/Olympus_Mons"]);
    expect(invalidTzQuota.getUsageDate()).toBe("2026-12-06");
  });
});
