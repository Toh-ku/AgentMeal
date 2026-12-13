import type { AuditEvent, InviteCode, UserStatus } from "@agent-meal/protocol";
import {
  redact,
  type ControlRepository,
  type DailyQuotaUsage,
  type PasswordHasher,
  type StoredSessionRecord,
  type StoredUserRecord,
  type TransactionManager,
} from "@agent-meal/core";

export class InMemoryControlDatabase implements TransactionManager {
  readonly users = new Map<string, StoredUserRecord>();
  readonly sessions = new Map<string, StoredSessionRecord>();
  readonly invites = new Map<string, InviteCode>();
  readonly quotaUsage = new Map<string, DailyQuotaUsage>();
  readonly adminAudits: AuditEvent[] = [];

  runInTransaction<T>(fn: () => T): T {
    const uSnap = structuredClone(this.users);
    const sSnap = structuredClone(this.sessions);
    const iSnap = structuredClone(this.invites);
    const qSnap = structuredClone(this.quotaUsage);
    const aSnap = structuredClone(this.adminAudits);
    try {
      return fn();
    } catch (err) {
      this.users.clear();
      for (const [k, v] of uSnap) this.users.set(k, v);
      this.sessions.clear();
      for (const [k, v] of sSnap) this.sessions.set(k, v);
      this.invites.clear();
      for (const [k, v] of iSnap) this.invites.set(k, v);
      this.quotaUsage.clear();
      for (const [k, v] of qSnap) this.quotaUsage.set(k, v);
      this.adminAudits.length = 0;
      this.adminAudits.push(...aSnap);
      throw err;
    }
  }
}

export class InMemoryControlRepository implements ControlRepository {
  constructor(private readonly db: InMemoryControlDatabase) {}

  countUsers(): number {
    return this.db.users.size;
  }

  countAdmins(): number {
    let cnt = 0;
    for (const u of this.db.users.values()) {
      if (u.role === "admin") cnt += 1;
    }
    return cnt;
  }

  createUser(user: StoredUserRecord): StoredUserRecord {
    const copy = structuredClone(user);
    this.db.users.set(copy.id, copy);
    return structuredClone(copy);
  }

  findUserById(id: string): StoredUserRecord | null {
    const found = this.db.users.get(id);
    return found ? structuredClone(found) : null;
  }

  findUserByUsername(username: string): StoredUserRecord | null {
    const target = username.toLowerCase();
    for (const u of this.db.users.values()) {
      if (u.username.toLowerCase() === target) {
        return structuredClone(u);
      }
    }
    return null;
  }

  listUsers(): StoredUserRecord[] {
    return [...this.db.users.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map((u) => structuredClone(u));
  }

  updateUser(
    id: string,
    patch: {
      status?: UserStatus;
      dailyChatQuota?: number;
      dailyVisionQuota?: number;
      updatedAt: string;
    },
  ): StoredUserRecord | null {
    const existing = this.db.users.get(id);
    if (!existing) return null;
    const updated: StoredUserRecord = {
      ...existing,
      status: patch.status ?? existing.status,
      dailyChatQuota: patch.dailyChatQuota ?? existing.dailyChatQuota,
      dailyVisionQuota: patch.dailyVisionQuota ?? existing.dailyVisionQuota,
      updatedAt: patch.updatedAt,
    };
    this.db.users.set(id, updated);
    return structuredClone(updated);
  }

  createSession(session: StoredSessionRecord): StoredSessionRecord {
    const copy = structuredClone(session);
    this.db.sessions.set(copy.tokenHash, copy);
    return structuredClone(copy);
  }

  findSessionByTokenHash(tokenHash: string): StoredSessionRecord | null {
    const found = this.db.sessions.get(tokenHash);
    return found ? structuredClone(found) : null;
  }

  revokeSessionByTokenHash(tokenHash: string, revokedAt: string): void {
    const found = this.db.sessions.get(tokenHash);
    if (found && found.revokedAt === null) {
      this.db.sessions.set(tokenHash, { ...found, revokedAt });
    }
  }

  revokeAllSessionsForUser(userId: string, revokedAt: string): void {
    for (const [k, s] of this.db.sessions) {
      if (s.userId === userId && s.revokedAt === null) {
        this.db.sessions.set(k, { ...s, revokedAt });
      }
    }
  }

  deleteExpiredSessions(cutoffIso: string): number {
    let deleted = 0;
    for (const [k, s] of this.db.sessions) {
      if (
        s.expiresAt < cutoffIso ||
        (s.revokedAt !== null && s.revokedAt < cutoffIso)
      ) {
        this.db.sessions.delete(k);
        deleted += 1;
      }
    }
    return deleted;
  }

  createInvite(invite: InviteCode): InviteCode {
    const copy = structuredClone(invite);
    this.db.invites.set(copy.id, copy);
    return structuredClone(copy);
  }

  findInviteByCode(code: string): InviteCode | null {
    for (const inv of this.db.invites.values()) {
      if (inv.code === code) return structuredClone(inv);
    }
    return null;
  }

  findInviteById(id: string): InviteCode | null {
    const found = this.db.invites.get(id);
    return found ? structuredClone(found) : null;
  }

  listInvites(): InviteCode[] {
    return [...this.db.invites.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      .map((i) => structuredClone(i));
  }

  revokeInvite(id: string, revokedAt: string): InviteCode | null {
    const found = this.db.invites.get(id);
    if (!found) return null;
    const updated: InviteCode = {
      ...found,
      revokedAt: found.revokedAt ?? revokedAt,
    };
    this.db.invites.set(id, updated);
    return structuredClone(updated);
  }

  incrementInviteUsedCount(id: string): InviteCode | null {
    const found = this.db.invites.get(id);
    if (!found) return null;
    const updated: InviteCode = { ...found, usedCount: found.usedCount + 1 };
    this.db.invites.set(id, updated);
    return structuredClone(updated);
  }

  getDailyQuotaUsage(userId: string, usageDate: string): DailyQuotaUsage {
    const key = `${userId}:${usageDate}`;
    const found = this.db.quotaUsage.get(key);
    return found
      ? structuredClone(found)
      : { userId, usageDate, chatCount: 0, visionCount: 0 };
  }

  listDailyQuotaUsageByDate(usageDate: string): DailyQuotaUsage[] {
    return [...this.db.quotaUsage.values()]
      .filter((u) => u.usageDate === usageDate)
      .map((u) => structuredClone(u));
  }

  incrementDailyQuotaUsage(
    userId: string,
    usageDate: string,
    kind: "chat" | "vision",
  ): DailyQuotaUsage {
    const key = `${userId}:${usageDate}`;
    const current = this.getDailyQuotaUsage(userId, usageDate);
    const next: DailyQuotaUsage = {
      ...current,
      chatCount: current.chatCount + (kind === "chat" ? 1 : 0),
      visionCount: current.visionCount + (kind === "vision" ? 1 : 0),
    };
    this.db.quotaUsage.set(key, next);
    return structuredClone(next);
  }

  decrementDailyQuotaUsage(
    userId: string,
    usageDate: string,
    kind: "chat" | "vision",
  ): DailyQuotaUsage {
    const key = `${userId}:${usageDate}`;
    const current = this.getDailyQuotaUsage(userId, usageDate);
    const next: DailyQuotaUsage = {
      ...current,
      chatCount:
        kind === "chat" ? Math.max(0, current.chatCount - 1) : current.chatCount,
      visionCount:
        kind === "vision"
          ? Math.max(0, current.visionCount - 1)
          : current.visionCount,
    };
    this.db.quotaUsage.set(key, next);
    return structuredClone(next);
  }

  appendAdminAudit(event: AuditEvent): AuditEvent {
    const safe = { ...structuredClone(event), payload: redact(event.payload) };
    this.db.adminAudits.push(safe);
    return structuredClone(safe);
  }

  listRecentAdminAudits(limit = 50): AuditEvent[] {
    return this.db.adminAudits
      .slice(-limit)
      .reverse()
      .map((a) => structuredClone(a));
  }
}

export class FakePasswordHasher implements PasswordHasher {
  verifyCalls = 0;

  async hash(password: string): Promise<string> {
    return `fake$${password}`;
  }

  async verify(password: string, storedHash: string): Promise<boolean> {
    this.verifyCalls += 1;
    return storedHash === `fake$${password}`;
  }
}
