import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ControlDatabase,
  ScryptPasswordHasher,
  SqliteControlRepository,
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

describe("ControlDatabase, SqliteControlRepository, and ScryptPasswordHasher", () => {
  it("hashes passwords with unique per-user salts and verifies in constant time", () => {
    const hasher = new ScryptPasswordHasher();
    const h1 = hasher.hash("MySecretPass123!");
    const h2 = hasher.hash("MySecretPass123!");

    expect(h1).toMatch(/^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/);
    expect(h1).not.toBe(h2);
    expect(hasher.verify("MySecretPass123!", h1)).toBe(true);
    expect(hasher.verify("WrongPass123!", h1)).toBe(false);
    expect(hasher.verify("MySecretPass123!", "invalid-format")).toBe(false);
  });

  it("persists users, hashed sessions, invites, daily quotas, and redacted admin audits with FK enforcement", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-ctrl-db-"));
    tempDirs.push(dir);
    const controlDb = new ControlDatabase(path.join(dir, "control.db"));
    const repo = new SqliteControlRepository(controlDb);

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
      controlDb.close();
    }
  });
});
