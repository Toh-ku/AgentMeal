import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTenantRepositories,
  ScryptPasswordHasher,
  SqliteControlRepository,
  SqliteDatabase,
} from "../src/index.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Unified SqliteDatabase, SqliteControlRepository, and ScryptPasswordHasher", () => {
  it("hashes passwords asynchronously with unique per-user salts and verifies in constant time", async () => {
    const hasher = new ScryptPasswordHasher();
    const h1 = await hasher.hash("MySecretPass123!");
    const h2 = await hasher.hash("MySecretPass123!");

    expect(h1).toMatch(/^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/);
    expect(h1).not.toBe(h2);
    expect(await hasher.verify("MySecretPass123!", h1)).toBe(true);
    expect(await hasher.verify("WrongPass123!", h1)).toBe(false);
    expect(await hasher.verify("MySecretPass123!", "invalid-format")).toBe(
      false,
    );
  });

  it("persists users, sessions, invites, quotas, admin audits, and cross-tenant pushdown summaries in unified agentmeal.db", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-ctrl-db-"));
    tempDirs.push(dir);
    const sqlite = new SqliteDatabase(path.join(dir, "agentmeal.db"));
    const repo = new SqliteControlRepository(sqlite);

    try {
      const user = repo.createUser({
        id: "usr_0123456789abcdef",
        username: "AdminUser",
        passwordHash: "scrypt$salt$hash",
        role: "admin",
        status: "active",
        dailyChatQuota: 30,
        dailyVisionQuota: 10,
        createdAt: "2026-12-06T00:00:00.000Z",
        updatedAt: "2026-12-06T00:00:00.000Z",
      });
      const user2 = repo.createUser({
        id: "usr_fedcba9876543210",
        username: "MemberUser",
        passwordHash: "scrypt$salt$hash",
        role: "user",
        status: "active",
        dailyChatQuota: 30,
        dailyVisionQuota: 10,
        createdAt: "2026-12-06T00:01:00.000Z",
        updatedAt: "2026-12-06T00:01:00.000Z",
      });

      // Case-insensitive username lookup
      expect(repo.findUserByUsername("adminuser")?.id).toBe(user.id);
      expect(repo.countAdmins()).toBe(1);

      const session = repo.createSession({
        id: "sess_1",
        userId: user.id,
        tokenHash: "a".repeat(64),
        createdAt: "2026-12-06T00:00:00.000Z",
        expiresAt: "2026-12-13T00:00:00.000Z",
        revokedAt: null,
      });
      expect(repo.findSessionByTokenHash(session.tokenHash)?.userId).toBe(
        user.id,
      );

      repo.revokeAllSessionsForUser(user.id, "2026-12-06T01:00:00.000Z");
      expect(
        repo.findSessionByTokenHash(session.tokenHash)?.revokedAt,
      ).toBe("2026-12-06T01:00:00.000Z");

      const invite = repo.createInvite({
        id: "inv_1",
        code: "INV-ABCDEF123456",
        createdByUserId: user.id,
        maxUses: 3,
        usedCount: 0,
        expiresAt: null,
        revokedAt: null,
        note: "test",
        createdAt: "2026-12-06T00:00:00.000Z",
      });
      expect(repo.incrementInviteUsedCount(invite.id)?.usedCount).toBe(1);

      const q1 = repo.incrementDailyQuotaUsage(user.id, "2026-12-06", "chat");
      const q2 = repo.incrementDailyQuotaUsage(user.id, "2026-12-06", "vision");
      expect(q1.chatCount).toBe(1);
      expect(q2.chatCount).toBe(1);
      expect(q2.visionCount).toBe(1);

      const q3 = repo.decrementDailyQuotaUsage(user.id, "2026-12-06", "chat");
      expect(q3.chatCount).toBe(0);
      expect(q3.visionCount).toBe(1);
      const q4 = repo.decrementDailyQuotaUsage(user.id, "2026-12-06", "chat");
      expect(q4.chatCount).toBe(0);

      // Expired / old revoked session cleanup
      repo.createSession({
        id: "sess_expired",
        userId: user.id,
        tokenHash: "b".repeat(64),
        createdAt: "2026-12-01T00:00:00.000Z",
        expiresAt: "2026-12-02T00:00:00.000Z",
        revokedAt: null,
      });
      const purged = repo.deleteExpiredSessions("2026-12-05T00:00:00.000Z");
      expect(purged).toBe(1);
      expect(repo.findSessionByTokenHash("b".repeat(64))).toBeNull();
      expect(repo.findSessionByTokenHash(session.tokenHash)).not.toBeNull();

      // Cross-tenant maintenance SQL pushdown summaries
      const repos1 = createTenantRepositories(sqlite, user.id);
      const repos2 = createTenantRepositories(sqlite, user2.id);

      repos1.reminderSettings.save({
        enabled: true,
        channel: "feishu",
        withinDays: 3,
        remindHour: 18,
        timezone: "Asia/Shanghai",
        lastSentLocalDate: null,
        lastAttemptAt: null,
        lastStatus: "never",
        lastError: null,
        nextRetryAt: null,
        dailyFailCount: 0,
        updatedAt: "2026-12-06T00:00:00.000Z",
      });
      repos2.reminderSettings.save({
        enabled: true,
        channel: "feishu",
        withinDays: 3,
        remindHour: 18,
        timezone: "Asia/Shanghai",
        lastSentLocalDate: null,
        lastAttemptAt: "2026-12-06T10:00:00.000Z",
        lastStatus: "failed",
        lastError: "503",
        nextRetryAt: "2026-12-06T10:30:00.000Z",
        dailyFailCount: 1,
        updatedAt: "2026-12-06T10:00:00.000Z",
      });

      // Before 18:00 Asia/Shanghai (09:50Z = 17:50 CST) -> neither user is due
      expect(repo.listDueReminderUserIds("2026-12-06T09:50:00.000Z")).toEqual(
        [],
      );
      expect(repo.listDueReminderUserIds("2026-12-06T10:10:00.000Z")).toEqual([
        user.id,
      ]);
      expect(repo.listDueReminderUserIds("2026-12-06T10:30:00.000Z")).toEqual([
        user.id,
        user2.id,
      ]);

      // Already sent today -> excluded for the rest of the local day
      repos1.reminderSettings.recordDeliveryOutcome({
        lastSentLocalDate: "2026-12-06",
        lastAttemptAt: "2026-12-06T10:35:00.000Z",
        lastStatus: "sent",
        lastError: null,
        nextRetryAt: null,
        dailyFailCount: 0,
        updatedAt: "2026-12-06T10:35:00.000Z",
      });
      // Reached daily retry cap (3) today -> excluded today, due again next day
      repos2.reminderSettings.recordDeliveryOutcome({
        lastAttemptAt: "2026-12-06T11:30:00.000Z",
        lastStatus: "failed",
        lastError: "503",
        nextRetryAt: null,
        dailyFailCount: 3,
        updatedAt: "2026-12-06T11:30:00.000Z",
      });
      expect(repo.listDueReminderUserIds("2026-12-06T12:00:00.000Z")).toEqual(
        [],
      );
      // Next local day at 18:05 Asia/Shanghai (10:05Z) -> both eligible again
      expect(repo.listDueReminderUserIds("2026-12-07T10:05:00.000Z")).toEqual([
        user.id,
        user2.id,
      ]);

      repos1.drafts.createReceiptImage({
        id: "img_old",
        sha256: "c".repeat(64),
        sourceType: "receipt_photo",
        mimeType: "image/jpeg",
        sizeBytes: 2048,
        relativePath: "2026-11/img_old.jpg",
        createdAt: "2026-11-01T00:00:00.000Z",
        purgedAt: null,
      });
      repos2.drafts.createReceiptImage({
        id: "img_new",
        sha256: "d".repeat(64),
        sourceType: "receipt_photo",
        mimeType: "image/jpeg",
        sizeBytes: 1024,
        relativePath: "2026-12/img_new.jpg",
        createdAt: "2026-12-06T00:00:00.000Z",
        purgedAt: null,
      });

      expect(repo.listUsersWithOldReceipts("2026-11-20T00:00:00.000Z")).toEqual([
        user.id,
      ]);
      const storageMap = repo.listReceiptStorageBytesByUser();
      expect(storageMap.get(user.id)).toBe(2048);
      expect(storageMap.get(user2.id)).toBe(1024);

      repo.appendAdminAudit({
        id: "aaud_1",
        eventType: "admin.test",
        actor: "system",
        entityType: "UserAccount",
        entityId: user.id,
        payload: { password: "secret-should-redact" },
        createdAt: "2026-12-06T00:00:00.000Z",
      });
      const audits = repo.listRecentAdminAudits(5);
      expect(JSON.stringify(audits)).not.toContain("secret-should-redact");
      expect(JSON.stringify(audits)).toContain("«redacted»");
    } finally {
      sqlite.close();
    }
  });
});
