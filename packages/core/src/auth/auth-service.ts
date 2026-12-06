import crypto from "node:crypto";
import {
  AuthBootstrapAdminInputSchema,
  AuthLoginInputSchema,
  AuthRegisterInputSchema,
  type AuthBootstrapAdminInput,
  type AuthLoginInput,
  type AuthRegisterInput,
  type AuthStatusView,
  type UserAccount,
} from "@agent-meal/protocol";
import { AppError } from "../errors.js";
import type {
  Clock,
  ControlRepository,
  IdGenerator,
  PasswordHasher,
  StoredUserRecord,
  TransactionManager,
} from "../ports/index.js";
import { redact } from "../security/redact.js";

export const DEFAULT_DAILY_CHAT_QUOTA = 30;
export const DEFAULT_DAILY_VISION_QUOTA = 10;
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;

function toPublicUser(record: StoredUserRecord): UserAccount {
  return {
    id: record.id,
    username: record.username,
    role: record.role,
    status: record.status,
    dailyChatQuota: record.dailyChatQuota,
    dailyVisionQuota: record.dailyVisionQuota,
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

export class AuthService {
  constructor(
    private readonly control: ControlRepository,
    private readonly tx: TransactionManager,
    private readonly hasher: PasswordHasher,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
  ) {}

  isBootstrapRequired(): boolean {
    return this.control.countAdmins() === 0;
  }

  getAuthStatus(sessionToken: string | null): AuthStatusView {
    const bootstrapRequired = this.isBootstrapRequired();
    const user = sessionToken ? this.verifySession(sessionToken) : null;
    return {
      authenticated: user !== null,
      bootstrapRequired,
      user,
    };
  }

  ensureEnvAdmin(username: string, password: string): UserAccount | null {
    if (!this.isBootstrapRequired()) {
      return null;
    }
    const { user } = this.bootstrapAdmin({ username, password });
    return user;
  }

  bootstrapAdmin(rawInput: AuthBootstrapAdminInput): {
    user: UserAccount;
    sessionToken: string;
  } {
    const input = AuthBootstrapAdminInputSchema.parse(rawInput);

    return this.tx.runInTransaction(() => {
      if (this.control.countAdmins() > 0) {
        throw new AppError({
          code: "CONFLICT",
          message: "系统已完成管理员初始化，请直接登录。",
          statusCode: 409,
        });
      }

      const existing = this.control.findUserByUsername(input.username);
      if (existing) {
        throw new AppError({
          code: "CONFLICT",
          message: "该用户名已被占用。",
          statusCode: 409,
        });
      }

      const now = this.clock.now();
      const nowIso = now.toISOString();
      const created = this.control.createUser({
        id: generateUserId(),
        username: input.username,
        role: "admin",
        status: "active",
        dailyChatQuota: DEFAULT_DAILY_CHAT_QUOTA,
        dailyVisionQuota: DEFAULT_DAILY_VISION_QUOTA,
        passwordHash: this.hasher.hash(input.password),
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const sessionToken = this.issueSession(created.id, now);
      this.control.appendAdminAudit({
        id: this.ids.nextId("aaud"),
        eventType: "admin.bootstrapped",
        actor: "system",
        entityType: "UserAccount",
        entityId: created.id,
        payload: redact({ username: created.username }),
        createdAt: nowIso,
      });

      return { user: toPublicUser(created), sessionToken };
    });
  }

  registerWithInvite(rawInput: AuthRegisterInput): {
    user: UserAccount;
    sessionToken: string;
  } {
    const input = AuthRegisterInputSchema.parse(rawInput);

    return this.tx.runInTransaction(() => {
      if (this.control.countAdmins() === 0) {
        throw new AppError({
          code: "CONFLICT",
          message: "系统尚未初始化管理员，暂不允许普通用户注册。",
          statusCode: 409,
        });
      }

      const now = this.clock.now();
      const nowIso = now.toISOString();

      const invite = this.control.findInviteByCode(input.inviteCode);
      if (!invite || invite.revokedAt !== null) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: "邀请码无效或已被吊销。",
          statusCode: 400,
        });
      }

      if (invite.expiresAt && Date.parse(invite.expiresAt) <= now.getTime()) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: "邀请码已过期，请联系管理员获取新邀请码。",
          statusCode: 400,
        });
      }

      if (invite.usedCount >= invite.maxUses) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: "该邀请码使用次数已用尽。",
          statusCode: 400,
        });
      }

      const existing = this.control.findUserByUsername(input.username);
      if (existing) {
        throw new AppError({
          code: "CONFLICT",
          message: "该用户名已被注册，请换一个用户名。",
          statusCode: 409,
        });
      }

      this.control.incrementInviteUsedCount(invite.id);
      const created = this.control.createUser({
        id: generateUserId(),
        username: input.username,
        role: "user",
        status: "active",
        dailyChatQuota: DEFAULT_DAILY_CHAT_QUOTA,
        dailyVisionQuota: DEFAULT_DAILY_VISION_QUOTA,
        passwordHash: this.hasher.hash(input.password),
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const sessionToken = this.issueSession(created.id, now);
      this.control.appendAdminAudit({
        id: this.ids.nextId("aaud"),
        eventType: "auth.registered",
        actor: "user",
        entityType: "UserAccount",
        entityId: created.id,
        payload: redact({
          username: created.username,
          inviteId: invite.id,
        }),
        createdAt: nowIso,
      });

      return { user: toPublicUser(created), sessionToken };
    });
  }

  login(rawInput: AuthLoginInput): {
    user: UserAccount;
    sessionToken: string;
  } {
    const input = AuthLoginInputSchema.parse(rawInput);
    const now = this.clock.now();
    const nowIso = now.toISOString();

    const record = this.control.findUserByUsername(input.username);
    if (!record || !this.hasher.verify(input.password, record.passwordHash)) {
      this.control.appendAdminAudit({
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

    const sessionToken = this.issueSession(record.id, now);
    this.control.appendAdminAudit({
      id: this.ids.nextId("aaud"),
      eventType: "auth.login_succeeded",
      actor: "user",
      entityType: "UserAccount",
      entityId: record.id,
      payload: redact({ username: record.username }),
      createdAt: nowIso,
    });

    return { user: toPublicUser(record), sessionToken };
  }

  verifySession(rawToken: string): UserAccount | null {
    const trimmed = rawToken.trim();
    if (!trimmed) return null;
    const tokenHash = hashSessionToken(trimmed);
    const session = this.control.findSessionByTokenHash(tokenHash);
    if (!session || session.revokedAt !== null) {
      return null;
    }

    const nowMs = this.clock.now().getTime();
    if (Date.parse(session.expiresAt) <= nowMs) {
      return null;
    }

    const user = this.control.findUserById(session.userId);
    if (!user || user.status !== "active") {
      return null;
    }

    return toPublicUser(user);
  }

  logout(rawToken: string | null): void {
    if (!rawToken?.trim()) return;
    const tokenHash = hashSessionToken(rawToken.trim());
    this.control.revokeSessionByTokenHash(
      tokenHash,
      this.clock.now().toISOString(),
    );
  }

  private issueSession(userId: string, now: Date): string {
    const rawToken = crypto.randomBytes(32).toString("hex");
    const tokenHash = hashSessionToken(rawToken);
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();

    this.control.createSession({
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
