import crypto from "node:crypto";
import {
  AuthLoginInputSchema,
  AuthRegisterInputSchema,
  type AuthLoginInput,
  type AuthRegisterInput,
  type AuthStatusView,
  type UserAccount,
} from "@agent-meal/protocol";
import type { CreditService } from "../credits/credit-service.js";
import { AppError } from "../errors.js";
import type {
  Clock,
  ControlRepository,
  IdGenerator,
  PasswordHasher,
  SessionCache,
  StoredUserRecord,
  TransactionManager,
} from "../ports/index.js";
import { redact } from "../security/redact.js";

export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
export const DEFAULT_SESSION_CACHE_TTL_SECONDS = 300; // 5 minutes
const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;

// Valid scrypt-formatted dummy hash executed when username does not exist to
// equalize login response timing and mitigate username enumeration (ADR 0023).
const DUMMY_PASSWORD_HASH = `scrypt$${"00".repeat(16)}$${"00".repeat(64)}`;

function toPublicUser(record: StoredUserRecord): UserAccount {
  return {
    id: record.id,
    username: record.username,
    role: record.role,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function hashSessionToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

function generateUserId(): string {
  return `usr_${crypto.randomBytes(8).toString("hex")}`;
}

export interface AuthServiceOptions {
  registrationEnabled?: boolean;
  sessionCache?: SessionCache;
  sessionCacheTtlSeconds?: number;
}

export class AuthService {
  private readonly registrationEnabled: boolean;
  private readonly sessionCache?: SessionCache;
  private readonly sessionCacheTtlSeconds: number;

  constructor(
    private readonly control: ControlRepository,
    private readonly tx: TransactionManager,
    private readonly hasher: PasswordHasher,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly creditService?: CreditService,
    options?: AuthServiceOptions,
  ) {
    this.registrationEnabled = options?.registrationEnabled ?? true;
    this.sessionCache = options?.sessionCache;
    this.sessionCacheTtlSeconds = Math.max(
      1,
      Math.floor(
        options?.sessionCacheTtlSeconds ?? DEFAULT_SESSION_CACHE_TTL_SECONDS,
      ),
    );
  }

  isRegistrationEnabled(): boolean {
    return this.registrationEnabled;
  }

  async getAuthStatus(sessionToken: string | null): Promise<AuthStatusView> {
    const user = sessionToken ? await this.verifySession(sessionToken) : null;
    return {
      authenticated: user !== null,
      registrationEnabled: this.registrationEnabled,
      user,
    };
  }

  /**
   * Declarative idempotent admin seeding from environment / K8s Secret (ADR 0042).
   * Only creates an admin account when no admin exists yet and the username is free.
   */
  async ensureSeedAdmin(
    username: string,
    password: string,
  ): Promise<UserAccount | null> {
    const input = AuthRegisterInputSchema.parse({ username, password });
    if ((await this.control.countAdmins()) > 0) {
      return null;
    }
    if (await this.control.findUserByUsername(input.username)) {
      return null;
    }

    const passwordHash = await this.hasher.hash(input.password);

    return this.tx.runInTransaction(async () => {
      if ((await this.control.countAdmins()) > 0) {
        return null;
      }
      if (await this.control.findUserByUsername(input.username)) {
        return null;
      }

      const nowIso = this.clock.now().toISOString();
      const created = await this.control.createUser({
        id: generateUserId(),
        username: input.username,
        role: "admin",
        status: "active",
        passwordHash,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      if (this.creditService) {
        await this.creditService.grantInitialCredits(created.id);
      }

      await this.control.appendAdminAudit({
        id: this.ids.nextId("aaud"),
        eventType: "admin.seeded",
        actor: "system",
        entityType: "UserAccount",
        entityId: created.id,
        payload: redact({ username: created.username }),
        createdAt: nowIso,
      });

      return toPublicUser(created);
    });
  }

  async register(rawInput: AuthRegisterInput): Promise<{
    user: UserAccount;
    sessionToken: string;
  }> {
    if (!this.registrationEnabled) {
      throw new AppError({
        code: "FORBIDDEN",
        message: "当前系统已暂停新用户注册，请联系管理员。",
        statusCode: 403,
      });
    }

    const input = AuthRegisterInputSchema.parse(rawInput);

    // Pre-check before expensive async scrypt so duplicate usernames fail fast
    if (await this.control.findUserByUsername(input.username)) {
      throw new AppError({
        code: "CONFLICT",
        message: "该用户名已被注册，请换一个用户名。",
        statusCode: 409,
      });
    }

    const passwordHash = await this.hasher.hash(input.password);

    return this.tx.runInTransaction(async () => {
      const existing = await this.control.findUserByUsername(input.username);
      if (existing) {
        throw new AppError({
          code: "CONFLICT",
          message: "该用户名已被注册，请换一个用户名。",
          statusCode: 409,
        });
      }

      const now = this.clock.now();
      const nowIso = now.toISOString();
      const created = await this.control.createUser({
        id: generateUserId(),
        username: input.username,
        role: "user",
        status: "active",
        passwordHash,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      if (this.creditService) {
        await this.creditService.grantInitialCredits(created.id);
      }

      const sessionToken = await this.issueSession(created.id, now);
      await this.control.appendAdminAudit({
        id: this.ids.nextId("aaud"),
        eventType: "auth.registered",
        actor: "user",
        entityType: "UserAccount",
        entityId: created.id,
        payload: redact({ username: created.username }),
        createdAt: nowIso,
      });

      return { user: toPublicUser(created), sessionToken };
    });
  }

  async login(rawInput: AuthLoginInput): Promise<{
    user: UserAccount;
    sessionToken: string;
  }> {
    const input = AuthLoginInputSchema.parse(rawInput);
    const record = await this.control.findUserByUsername(input.username);

    // Always run hasher.verify even when user is absent to equalize timing
    const passwordOk = await this.hasher.verify(
      input.password,
      record ? record.passwordHash : DUMMY_PASSWORD_HASH,
    );

    const now = this.clock.now();
    const nowIso = now.toISOString();

    if (!record || !passwordOk) {
      await this.control.appendAdminAudit({
        id: this.ids.nextId("aaud"),
        eventType: "auth.login_failed",
        actor: "user",
        entityType: "UserAccount",
        entityId: record?.id ?? null,
        payload: redact({ username: input.username }),
        createdAt: nowIso,
      });
      throw new AppError({
        code: "UNAUTHORIZED",
        message: "用户名或密码错误。",
        statusCode: 401,
      });
    }

    if (record.status !== "active") {
      throw new AppError({
        code: "FORBIDDEN",
        message: "该账号已被管理员禁用，请联系管理员。",
        statusCode: 403,
      });
    }

    const sessionToken = await this.tx.runInTransaction(async () => {
      const token = await this.issueSession(record.id, now);
      await this.control.appendAdminAudit({
        id: this.ids.nextId("aaud"),
        eventType: "auth.login_succeeded",
        actor: "user",
        entityType: "UserAccount",
        entityId: record.id,
        payload: redact({ username: record.username }),
        createdAt: nowIso,
      });
      return token;
    });

    return { user: toPublicUser(record), sessionToken };
  }

  async verifySession(rawToken: string): Promise<UserAccount | null> {
    const trimmed = rawToken.trim();
    if (!trimmed) return null;
    const tokenHash = hashSessionToken(trimmed);
    const nowMs = this.clock.now().getTime();

    if (this.sessionCache) {
      let cached: { user: UserAccount; expiresAt: string } | null = null;
      try {
        cached = await this.sessionCache.get(tokenHash);
      } catch {
        // Fail-safe: fall back to PostgreSQL on Redis cache errors
        cached = null;
      }
      if (cached) {
        if (
          cached.user.status === "active" &&
          Date.parse(cached.expiresAt) > nowMs
        ) {
          return cached.user;
        }
        await this.sessionCache
          .delete(tokenHash, cached.user.id)
          .catch(() => {});
        return null;
      }
    }

    const session = await this.control.findSessionByTokenHash(tokenHash);
    if (!session || session.revokedAt !== null) {
      return null;
    }

    const expiresAtMs = Date.parse(session.expiresAt);
    if (expiresAtMs <= nowMs) {
      return null;
    }

    const user = await this.control.findUserById(session.userId);
    if (!user || user.status !== "active") {
      return null;
    }

    const publicUser = toPublicUser(user);
    if (this.sessionCache) {
      const remainingSeconds = Math.floor((expiresAtMs - nowMs) / 1000);
      const ttlSeconds = Math.min(
        this.sessionCacheTtlSeconds,
        remainingSeconds,
      );
      if (ttlSeconds > 0) {
        await this.sessionCache
          .set(
            tokenHash,
            { user: publicUser, expiresAt: session.expiresAt },
            ttlSeconds,
          )
          .catch(() => {});
      }
    }

    return publicUser;
  }

  async logout(rawToken: string | null): Promise<void> {
    if (!rawToken?.trim()) return;
    const tokenHash = hashSessionToken(rawToken.trim());
    let cachedUserId: string | undefined;
    if (this.sessionCache) {
      const cached = await this.sessionCache
        .get(tokenHash)
        .catch(() => null);
      cachedUserId = cached?.user.id;
    }
    await this.control.revokeSessionByTokenHash(
      tokenHash,
      this.clock.now().toISOString(),
    );
    if (this.sessionCache) {
      await this.sessionCache
        .delete(tokenHash, cachedUserId)
        .catch(() => {});
    }
  }

  async invalidateUserSessions(userId: string): Promise<void> {
    if (!this.sessionCache) return;
    await this.sessionCache.deleteAllForUser(userId).catch(() => {});
  }

  private async issueSession(userId: string, now: Date): Promise<string> {
    const rawToken = crypto.randomBytes(32).toString("hex");
    const tokenHash = hashSessionToken(rawToken);
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();

    await this.control.createSession({
      id: this.ids.nextId("sess"),
      userId,
      tokenHash,
      createdAt,
      expiresAt,
      revokedAt: null,
    });

    return rawToken;
  }
}
