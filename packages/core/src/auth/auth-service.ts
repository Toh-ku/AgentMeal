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
import type { CreditService } from "../credits/credit-service.js";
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

export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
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

export class AuthService {
  constructor(
    private readonly control: ControlRepository,
    private readonly tx: TransactionManager,
    private readonly hasher: PasswordHasher,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly creditService?: CreditService,
  ) {}

  async isBootstrapRequired(): Promise<boolean> {
    return (await this.control.countAdmins()) === 0;
  }

  async getAuthStatus(sessionToken: string | null): Promise<AuthStatusView> {
    const bootstrapRequired = await this.isBootstrapRequired();
    const user = sessionToken ? await this.verifySession(sessionToken) : null;
    return {
      authenticated: user !== null,
      bootstrapRequired,
      user,
    };
  }

  async ensureEnvAdmin(
    username: string,
    password: string,
  ): Promise<UserAccount | null> {
    if (!(await this.isBootstrapRequired())) {
      return null;
    }
    const { user } = await this.bootstrapAdmin({ username, password });
    return user;
  }

  async bootstrapAdmin(rawInput: AuthBootstrapAdminInput): Promise<{
    user: UserAccount;
    sessionToken: string;
  }> {
    const input = AuthBootstrapAdminInputSchema.parse(rawInput);

    // Pre-check before expensive async scrypt, then re-verify atomically in tx
    if ((await this.control.countAdmins()) > 0) {
      throw new AppError({
        code: "CONFLICT",
        message: "系统已完成管理员初始化，请直接登录。",
        statusCode: 409,
      });
    }
    if (await this.control.findUserByUsername(input.username)) {
      throw new AppError({
        code: "CONFLICT",
        message: "该用户名已被占用。",
        statusCode: 409,
      });
    }

    const passwordHash = await this.hasher.hash(input.password);

    return this.tx.runInTransaction(async () => {
      if ((await this.control.countAdmins()) > 0) {
        throw new AppError({
          code: "CONFLICT",
          message: "系统已完成管理员初始化，请直接登录。",
          statusCode: 409,
        });
      }

      const existing = await this.control.findUserByUsername(input.username);
      if (existing) {
        throw new AppError({
          code: "CONFLICT",
          message: "该用户名已被占用。",
          statusCode: 409,
        });
      }

      const now = this.clock.now();
      const nowIso = now.toISOString();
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

      const sessionToken = await this.issueSession(created.id, now);
      await this.control.appendAdminAudit({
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

  async registerWithInvite(rawInput: AuthRegisterInput): Promise<{
    user: UserAccount;
    sessionToken: string;
  }> {
    const input = AuthRegisterInputSchema.parse(rawInput);

    // Pre-check before async scrypt so invalid invites fail fast without burning CPU
    if ((await this.control.countAdmins()) === 0) {
      throw new AppError({
        code: "CONFLICT",
        message: "系统尚未初始化管理员，暂不允许普通用户注册。",
        statusCode: 409,
      });
    }
    const preNow = this.clock.now();
    const preInvite = await this.control.findInviteByCode(input.inviteCode);
    if (!preInvite || preInvite.revokedAt !== null) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "邀请码无效或已被吊销。",
        statusCode: 400,
      });
    }
    if (
      preInvite.expiresAt &&
      Date.parse(preInvite.expiresAt) <= preNow.getTime()
    ) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "邀请码已过期，请联系管理员获取新邀请码。",
        statusCode: 400,
      });
    }
    if (preInvite.usedCount >= preInvite.maxUses) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "该邀请码使用次数已用尽。",
        statusCode: 400,
      });
    }
    if (await this.control.findUserByUsername(input.username)) {
      throw new AppError({
        code: "CONFLICT",
        message: "该用户名已被注册，请换一个用户名。",
        statusCode: 409,
      });
    }

    const passwordHash = await this.hasher.hash(input.password);

    return this.tx.runInTransaction(async () => {
      if ((await this.control.countAdmins()) === 0) {
        throw new AppError({
          code: "CONFLICT",
          message: "系统尚未初始化管理员，暂不允许普通用户注册。",
          statusCode: 409,
        });
      }

      const now = this.clock.now();
      const nowIso = now.toISOString();

      const invite = await this.control.findInviteByCode(input.inviteCode);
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

      const existing = await this.control.findUserByUsername(input.username);
      if (existing) {
        throw new AppError({
          code: "CONFLICT",
          message: "该用户名已被注册，请换一个用户名。",
          statusCode: 409,
        });
      }

      await this.control.incrementInviteUsedCount(invite.id);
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
        payload: redact({
          username: created.username,
          inviteId: invite.id,
        }),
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
    const session = await this.control.findSessionByTokenHash(tokenHash);
    if (!session || session.revokedAt !== null) {
      return null;
    }

    const nowMs = this.clock.now().getTime();
    if (Date.parse(session.expiresAt) <= nowMs) {
      return null;
    }

    const user = await this.control.findUserById(session.userId);
    if (!user || user.status !== "active") {
      return null;
    }

    return toPublicUser(user);
  }

  async logout(rawToken: string | null): Promise<void> {
    if (!rawToken?.trim()) return;
    const tokenHash = hashSessionToken(rawToken.trim());
    await this.control.revokeSessionByTokenHash(
      tokenHash,
      this.clock.now().toISOString(),
    );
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
