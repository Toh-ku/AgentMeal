import { describe, expect, it } from "vitest";
import type { AuditEvent, UserStatus } from "@agent-meal/protocol";
import {
  AppError,
  AuthService,
  type Clock,
  type ControlRepository,
  type EmailSender,
  type EmailVerificationPurpose,
  type EmailVerificationStore,
  type IdGenerator,
  type PasswordHasher,
  type SendEmailMessage,
  type StoredSessionRecord,
  type StoredUserRecord,
  type TransactionManager,
  type VerifyEmailCodeResult,
} from "../src/index.js";

function extractSixDigitCode(text: string): string {
  const match = text.match(/\b(\d{6})\b/);
  if (!match) {
    throw new Error(`No 6-digit code found in: ${text}`);
  }
  return match[1]!;
}

function createAuthTestHarness(options?: {
  emailVerificationRequired?: boolean;
  includeEmailInfra?: boolean;
  registrationEnabled?: boolean;
  emailCodeMaxAttempts?: number;
}) {
  let nowMs = Date.parse("2027-01-01T12:00:00.000Z");
  let idSeq = 0;

  const users = new Map<string, StoredUserRecord>();
  const sessions = new Map<string, StoredSessionRecord>();
  const audits: AuditEvent[] = [];
  const sentEmails: SendEmailMessage[] = [];
  let failNextEmailSend = false;

  const cooldowns = new Map<string, number>();
  const challenges = new Map<
    string,
    { codeHash: string; expiresAtMs: number; attempts: number; maxAttempts: number }
  >();

  const clock: Clock = { now: () => new Date(nowMs) };
  const ids: IdGenerator = {
    nextId: (prefix = "id") => `${prefix}_${++idSeq}`,
  };
  const tx: TransactionManager = {
    runInTransaction: (fn) => fn(),
  };
  const hasher: PasswordHasher = {
    async hash(password) {
      return `plain$${password}`;
    },
    async verify(password, storedHash) {
      return storedHash === `plain$${password}`;
    },
  };

  const control: ControlRepository = {
    async countAdmins() {
      return [...users.values()].filter((u) => u.role === "admin").length;
    },
    async createUser(user) {
      users.set(user.id, { ...user });
      return { ...user };
    },
    async findUserById(id) {
      const found = users.get(id);
      return found ? { ...found } : null;
    },
    async findUserByUsername(username) {
      const lower = username.toLowerCase();
      for (const u of users.values()) {
        if (u.username.toLowerCase() === lower) return { ...u };
      }
      return null;
    },
    async findUserByEmail(email) {
      const lower = email.toLowerCase();
      for (const u of users.values()) {
        if (u.email && u.email.toLowerCase() === lower) return { ...u };
      }
      return null;
    },
    async listUsers() {
      return [...users.values()].map((u) => ({ ...u }));
    },
    async updateUser(id, patch: { status?: UserStatus; updatedAt: string }) {
      const u = users.get(id);
      if (!u) return null;
      const next = { ...u, status: patch.status ?? u.status, updatedAt: patch.updatedAt };
      users.set(id, next);
      return { ...next };
    },
    async createSession(session) {
      sessions.set(session.tokenHash, { ...session });
      return { ...session };
    },
    async findSessionByTokenHash(tokenHash) {
      const s = sessions.get(tokenHash);
      return s ? { ...s } : null;
    },
    async revokeSessionByTokenHash(tokenHash, revokedAt) {
      const s = sessions.get(tokenHash);
      if (s && !s.revokedAt) sessions.set(tokenHash, { ...s, revokedAt });
    },
    async revokeAllSessionsForUser(userId, revokedAt) {
      for (const [k, s] of sessions) {
        if (s.userId === userId && !s.revokedAt) {
          sessions.set(k, { ...s, revokedAt });
        }
      }
    },
    async deleteExpiredSessions() {
      return 0;
    },
    async appendAdminAudit(event) {
      audits.push(event);
      return event;
    },
    async listRecentAdminAudits(limit = 50) {
      return audits.slice(-limit).reverse();
    },
  };

  const storeKey = (purpose: EmailVerificationPurpose, email: string) =>
    `${purpose}:${email.toLowerCase()}`;

  const emailVerificationStore: EmailVerificationStore = {
    async acquireCooldown(purpose, normalizedEmail, ttlSeconds) {
      const key = storeKey(purpose, normalizedEmail);
      const exp = cooldowns.get(key);
      if (exp !== undefined && exp > nowMs) {
        return false;
      }
      cooldowns.set(key, nowMs + ttlSeconds * 1000);
      return true;
    },
    async releaseCooldown(purpose, normalizedEmail) {
      cooldowns.delete(storeKey(purpose, normalizedEmail));
    },
    async saveChallenge(purpose, normalizedEmail, codeHash, ttlSeconds, maxAttempts) {
      challenges.set(storeKey(purpose, normalizedEmail), {
        codeHash,
        expiresAtMs: nowMs + ttlSeconds * 1000,
        attempts: 0,
        maxAttempts,
      });
    },
    async verifyAndConsume(purpose, normalizedEmail, codeHash): Promise<VerifyEmailCodeResult> {
      const key = storeKey(purpose, normalizedEmail);
      const entry = challenges.get(key);
      if (!entry || entry.expiresAtMs <= nowMs) {
        challenges.delete(key);
        return { status: "not_found" };
      }
      if (entry.codeHash === codeHash) {
        challenges.delete(key);
        return { status: "verified" };
      }
      entry.attempts += 1;
      if (entry.attempts >= entry.maxAttempts) {
        challenges.delete(key);
        return { status: "locked" };
      }
      return {
        status: "invalid",
        remainingAttempts: entry.maxAttempts - entry.attempts,
      };
    },
  };

  const emailSender: EmailSender = {
    providerName: "test-capture",
    async send(message) {
      if (failNextEmailSend) {
        failNextEmailSend = false;
        throw new Error("Simulated upstream SMTP failure");
      }
      sentEmails.push(message);
    },
  };

  const includeInfra = options?.includeEmailInfra ?? true;
  const auth = new AuthService(control, tx, hasher, clock, ids, undefined, {
    registrationEnabled: options?.registrationEnabled ?? true,
    emailVerificationRequired: options?.emailVerificationRequired ?? true,
    emailVerificationStore: includeInfra ? emailVerificationStore : undefined,
    emailSender: includeInfra ? emailSender : undefined,
    verificationCodeSecret: "test-hmac-secret",
    emailCodeTtlSeconds: 600,
    emailCodeCooldownSeconds: 60,
    emailCodeMaxAttempts: options?.emailCodeMaxAttempts ?? 3,
  });

  return {
    auth,
    audits,
    sentEmails,
    advanceSeconds(sec: number) {
      nowMs += sec * 1000;
    },
    setFailNextEmailSend(v: boolean) {
      failNextEmailSend = v;
    },
  };
}

describe("AuthService email verification (ADR 0053)", () => {
  it("completes OTP registration, stores verified email, masks audit email, and allows username or email login", async () => {
    const h = createAuthTestHarness();

    const sendRes = await h.auth.sendRegistrationEmailCode({
      email: "  Alice@Example.COM ",
    });
    expect(sendRes).toEqual({
      sent: true,
      expiresInSeconds: 600,
      cooldownSeconds: 60,
    });
    expect(h.sentEmails).toHaveLength(1);
    expect(h.sentEmails[0]!.to).toBe("alice@example.com");
    const code = extractSixDigitCode(h.sentEmails[0]!.text);

    const registered = await h.auth.register({
      username: "alice_verified",
      email: "ALICE@example.com",
      verificationCode: code,
      password: "StrongPassword123!",
    });
    expect(registered.user.username).toBe("alice_verified");
    expect(registered.user.email).toBe("alice@example.com");
    expect(registered.user.emailVerifiedAt).toBe("2027-01-01T12:00:00.000Z");

    // Audit records masked email, never raw OTP
    const sentAudit = h.audits.find((a) => a.eventType === "auth.email_code_sent");
    expect(sentAudit?.payload).toMatchObject({ email: "al***@example.com" });

    // Login by username works
    const loginByUser = await h.auth.login({
      username: "alice_verified",
      password: "StrongPassword123!",
    });
    expect(loginByUser.user.id).toBe(registered.user.id);

    // Login by email (case-insensitive) works
    const loginByEmail = await h.auth.login({
      username: "ALICE@Example.com",
      password: "StrongPassword123!",
    });
    expect(loginByEmail.user.id).toBe(registered.user.id);

    // Reusing email fails with 409 CONFLICT
    await expect(
      h.auth.sendRegistrationEmailCode({ email: "alice@example.com" }),
    ).rejects.toMatchObject({ code: "CONFLICT", statusCode: 409 });
  });

  it("enforces resend cooldown and rolls back cooldown on email delivery failure", async () => {
    const h = createAuthTestHarness();

    h.setFailNextEmailSend(true);
    await expect(
      h.auth.sendRegistrationEmailCode({ email: "retry@example.com" }),
    ).rejects.toMatchObject({ code: "EMAIL_DELIVERY_FAILED", statusCode: 503 });

    // Cooldown was rolled back -> immediate retry succeeds
    const ok = await h.auth.sendRegistrationEmailCode({
      email: "retry@example.com",
    });
    expect(ok.sent).toBe(true);

    // Immediate resend hits cooldown (429)
    await expect(
      h.auth.sendRegistrationEmailCode({ email: "retry@example.com" }),
    ).rejects.toMatchObject({ code: "RATE_LIMITED", statusCode: 429 });

    // After 60 seconds cooldown expires -> resend succeeds
    h.advanceSeconds(61);
    const resent = await h.auth.sendRegistrationEmailCode({
      email: "retry@example.com",
    });
    expect(resent.sent).toBe(true);
  });

  it("tracks wrong OTP attempts, locks after maxAttempts, and preserves OTP on username conflict", async () => {
    const h = createAuthTestHarness({ emailCodeMaxAttempts: 3 });

    // Seed an existing username via ensureSeedAdmin (works with email: null even when verification is required)
    const admin = await h.auth.ensureSeedAdmin("taken_name", "AdminPass123!");
    expect(admin?.email).toBeNull();
    expect(admin?.emailVerifiedAt).toBeNull();

    await h.auth.sendRegistrationEmailCode({ email: "bob@example.com" });
    const realCode = extractSixDigitCode(h.sentEmails[0]!.text);
    const wrongCode = realCode === "000000" ? "111111" : "000000";

    // Username conflict must NOT consume the valid OTP
    await expect(
      h.auth.register({
        username: "taken_name",
        email: "bob@example.com",
        verificationCode: realCode,
        password: "Password123!",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT", statusCode: 409 });

    // Wrong code attempt 1 & 2 decrement remainingAttempts
    await expect(
      h.auth.register({
        username: "bob_new",
        email: "bob@example.com",
        verificationCode: wrongCode,
        password: "Password123!",
      }),
    ).rejects.toMatchObject({
      code: "EMAIL_VERIFICATION_INVALID",
      statusCode: 400,
      details: { remainingAttempts: 2 },
    });

    // Real code still works before lock
    const ok = await h.auth.register({
      username: "bob_new",
      email: "bob@example.com",
      verificationCode: realCode,
      password: "Password123!",
    });
    expect(ok.user.email).toBe("bob@example.com");

    // Lock test on a fresh email
    await h.auth.sendRegistrationEmailCode({ email: "lock@example.com" });
    for (let i = 0; i < 3; i += 1) {
      await expect(
        h.auth.register({
          username: "lock_user",
          email: "lock@example.com",
          verificationCode: "999999",
          password: "Password123!",
        }),
      ).rejects.toBeInstanceOf(AppError);
    }
    const lockCode = extractSixDigitCode(h.sentEmails[1]!.text);
    await expect(
      h.auth.register({
        username: "lock_user",
        email: "lock@example.com",
        verificationCode: lockCode,
        password: "Password123!",
      }),
    ).rejects.toMatchObject({
      code: "EMAIL_VERIFICATION_INVALID",
      statusCode: 400,
    });
  });

  it("fails closed with 503 when email verification is enabled without configured sender/store", async () => {
    const h = createAuthTestHarness({
      emailVerificationRequired: true,
      includeEmailInfra: false,
    });

    // Declarative seed admin still works without email infrastructure
    const admin = await h.auth.ensureSeedAdmin("ops_admin", "AdminPass123!");
    expect(admin?.role).toBe("admin");

    await expect(
      h.auth.sendRegistrationEmailCode({ email: "user@example.com" }),
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE", statusCode: 503 });

    await expect(
      h.auth.register({
        username: "blocked_user",
        email: "user@example.com",
        verificationCode: "123456",
        password: "Password123!",
      }),
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE", statusCode: 503 });
  });

  it("allows direct username+password registration when emailVerificationRequired is false", async () => {
    const h = createAuthTestHarness({
      emailVerificationRequired: false,
      includeEmailInfra: false,
    });

    const status = await h.auth.getAuthStatus(null);
    expect(status.emailVerificationRequired).toBe(false);

    await expect(
      h.auth.sendRegistrationEmailCode({ email: "any@example.com" }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400 });

    const reg = await h.auth.register({
      username: "direct_user",
      password: "Password123!",
    });
    expect(reg.user.email).toBeNull();
    expect(reg.user.emailVerifiedAt).toBeNull();
  });
});
