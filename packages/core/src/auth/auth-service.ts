import crypto from "node:crypto";
import {
  AuthLoginInputSchema,
  AuthRegisterInputSchema,
  AuthSendEmailCodeInputSchema,
  type AuthLoginInput,
  type AuthRegisterInput,
  type AuthSendEmailCodeInput,
  type AuthSendEmailCodeOutput,
  type AuthStatusView,
  type UserAccount,
} from "@agent-meal/protocol";
import type { CreditService } from "../credits/credit-service.js";
import { AppError } from "../errors.js";
import type {
  Clock,
  ControlRepository,
  EmailSender,
  EmailVerificationPurpose,
  EmailVerificationStore,
  IdGenerator,
  PasswordHasher,
  SessionCache,
  StoredUserRecord,
  TransactionManager,
} from "../ports/index.js";
import { maskEmail, redact } from "../security/redact.js";

export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
export const DEFAULT_SESSION_CACHE_TTL_SECONDS = 300; // 5 minutes
export const DEFAULT_EMAIL_CODE_TTL_SECONDS = 10 * 60; // 10 minutes
export const DEFAULT_EMAIL_CODE_COOLDOWN_SECONDS = 60; // 60 seconds
export const DEFAULT_EMAIL_CODE_MAX_ATTEMPTS = 5;
const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;
const DEFAULT_OTP_HMAC_DOMAIN = "agentmeal:email-otp:v1";

// Valid scrypt-formatted dummy hash executed when username/email does not exist to
// equalize login response timing and mitigate account enumeration (ADR 0023).
const DUMMY_PASSWORD_HASH = `scrypt$${"00".repeat(16)}$${"00".repeat(64)}`;

function toPublicUser(record: StoredUserRecord): UserAccount {
  return {
    id: record.id,
    username: record.username,
    email: record.email ?? null,
    emailVerifiedAt: record.emailVerifiedAt ?? null,
    role: record.role,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function hashSessionToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export function hashEmailVerificationCode(
  purpose: EmailVerificationPurpose,
  normalizedEmail: string,
  code: string,
  secret?: string | null,
): string {
  const key =
    secret && secret.trim().length > 0
      ? secret.trim()
      : DEFAULT_OTP_HMAC_DOMAIN;
  return crypto
    .createHmac("sha256", key)
    .update(`${purpose}:${normalizedEmail.trim().toLowerCase()}:${code.trim()}`, "utf8")
    .digest("hex");
}

function generateSixDigitCode(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
}

function generateUserId(): string {
  return `usr_${crypto.randomBytes(8).toString("hex")}`;
}

function buildRegistrationVerificationEmail(
  code: string,
  ttlSeconds: number,
): { subject: string; text: string; html: string } {
  const minutes = Math.max(1, Math.round(ttlSeconds / 60));
  const subject = `【AgentMeal】注册邮箱验证码：${code}`;
  const text = [
    "你好，",
    "",
    `你正在注册 AgentMeal 账号，邮箱验证码为：${code}`,
    "",
    `验证码将在 ${minutes} 分钟后失效，请勿向他人泄露。如非本人操作，请忽略此邮件。`,
  ].join("\n");
  const html = [
    `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#111827;">`,
    `<h2 style="margin:0 0 12px;font-size:18px;">AgentMeal 注册邮箱验证</h2>`,
    `<p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#374151;">你正在注册 AgentMeal 账号，请输入以下 6 位验证码完成验证：</p>`,
    `<div style="margin:20px 0;padding:16px 20px;background:#f3f4f6;border-radius:12px;text-align:center;font-size:28px;font-weight:700;letter-spacing:6px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">${code}</div>`,
    `<p style="margin:0;font-size:12px;line-height:1.6;color:#6b7280;">验证码将在 ${minutes} 分钟后失效，请勿向他人泄露。如非本人操作，请忽略此邮件。</p>`,
    `</div>`,
  ].join("");
  return { subject, text, html };
}

export interface AuthServiceOptions {
  registrationEnabled?: boolean;
  emailVerificationRequired?: boolean;
  emailVerificationStore?: EmailVerificationStore;
  emailSender?: EmailSender;
  verificationCodeSecret?: string | null;
  emailCodeTtlSeconds?: number;
  emailCodeCooldownSeconds?: number;
  emailCodeMaxAttempts?: number;
  sessionCache?: SessionCache;
  sessionCacheTtlSeconds?: number;
}

export class AuthService {
  private readonly registrationEnabled: boolean;
  private readonly emailVerificationRequired: boolean;
  private readonly emailVerificationStore?: EmailVerificationStore;
  private readonly emailSender?: EmailSender;
  private readonly verificationCodeSecret?: string | null;
  private readonly emailCodeTtlSeconds: number;
  private readonly emailCodeCooldownSeconds: number;
  private readonly emailCodeMaxAttempts: number;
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
    this.emailVerificationRequired =
      options?.emailVerificationRequired ?? false;
    this.emailVerificationStore = options?.emailVerificationStore;
    this.emailSender = options?.emailSender;
    this.verificationCodeSecret = options?.verificationCodeSecret;
    this.emailCodeTtlSeconds = Math.max(
      60,
      Math.floor(
        options?.emailCodeTtlSeconds ?? DEFAULT_EMAIL_CODE_TTL_SECONDS,
      ),
    );
    this.emailCodeCooldownSeconds = Math.max(
      1,
      Math.floor(
        options?.emailCodeCooldownSeconds ??
          DEFAULT_EMAIL_CODE_COOLDOWN_SECONDS,
      ),
    );
    this.emailCodeMaxAttempts = Math.max(
      1,
      Math.floor(
        options?.emailCodeMaxAttempts ?? DEFAULT_EMAIL_CODE_MAX_ATTEMPTS,
      ),
    );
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

  isEmailVerificationRequired(): boolean {
    return this.emailVerificationRequired;
  }

  async getAuthStatus(sessionToken: string | null): Promise<AuthStatusView> {
    const user = sessionToken ? await this.verifySession(sessionToken) : null;
    return {
      authenticated: user !== null,
      registrationEnabled: this.registrationEnabled,
      emailVerificationRequired: this.emailVerificationRequired,
      user,
    };
  }

  /**
   * Declarative idempotent admin seeding from environment variables (ADR 0042).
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
        email: null,
        emailVerifiedAt: null,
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

  async sendRegistrationEmailCode(
    rawInput: AuthSendEmailCodeInput,
    signal?: AbortSignal,
  ): Promise<AuthSendEmailCodeOutput> {
    if (!this.registrationEnabled) {
      throw new AppError({
        code: "FORBIDDEN",
        message: "当前系统已暂停新用户注册，请联系管理员。",
        statusCode: 403,
      });
    }

    if (!this.emailVerificationRequired) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "当前系统未启用邮箱验证，可直接注册。",
        statusCode: 400,
      });
    }

    if (!this.emailSender || !this.emailVerificationStore) {
      throw new AppError({
        code: "SERVICE_UNAVAILABLE",
        message: "邮件验证服务尚未配置，请联系管理员。",
        statusCode: 503,
        retryable: false,
      });
    }

    const input = AuthSendEmailCodeInputSchema.parse(rawInput);

    if (await this.control.findUserByEmail(input.email)) {
      throw new AppError({
        code: "CONFLICT",
        message: "该邮箱已被注册，请直接登录或更换其他邮箱。",
        statusCode: 409,
      });
    }

    const acquired = await this.emailVerificationStore.acquireCooldown(
      "register",
      input.email,
      this.emailCodeCooldownSeconds,
    );
    if (!acquired) {
      throw new AppError({
        code: "RATE_LIMITED",
        message: `验证码发送过于频繁，请 ${this.emailCodeCooldownSeconds} 秒后再试。`,
        statusCode: 429,
        retryable: true,
        details: { cooldownSeconds: this.emailCodeCooldownSeconds },
      });
    }

    const code = generateSixDigitCode();
    const codeHash = hashEmailVerificationCode(
      "register",
      input.email,
      code,
      this.verificationCodeSecret,
    );

    try {
      await this.emailVerificationStore.saveChallenge(
        "register",
        input.email,
        codeHash,
        this.emailCodeTtlSeconds,
        this.emailCodeMaxAttempts,
      );

      const emailPayload = buildRegistrationVerificationEmail(
        code,
        this.emailCodeTtlSeconds,
      );
      await this.emailSender.send({
        to: input.email,
        subject: emailPayload.subject,
        text: emailPayload.text,
        html: emailPayload.html,
        signal,
      });
    } catch (err) {
      await this.emailVerificationStore
        .releaseCooldown("register", input.email)
        .catch(() => {});
      if (err instanceof AppError) {
        throw err;
      }
      throw new AppError({
        code: "EMAIL_DELIVERY_FAILED",
        message: "验证码邮件发送失败，请稍后重试或检查邮箱地址。",
        statusCode: 503,
        retryable: true,
      });
    }

    await this.control.appendAdminAudit({
      id: this.ids.nextId("aaud"),
      eventType: "auth.email_code_sent",
      actor: "user",
      entityType: "EmailVerification",
      entityId: null,
      payload: redact({
        email: maskEmail(input.email),
        provider: this.emailSender.providerName,
      }),
      createdAt: this.clock.now().toISOString(),
    });

    return {
      sent: true,
      expiresInSeconds: this.emailCodeTtlSeconds,
      cooldownSeconds: this.emailCodeCooldownSeconds,
    };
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

    if (this.emailVerificationRequired) {
      if (!this.emailSender || !this.emailVerificationStore) {
        throw new AppError({
          code: "SERVICE_UNAVAILABLE",
          message: "邮件验证服务尚未配置，暂时无法注册，请联系管理员。",
          statusCode: 503,
          retryable: false,
        });
      }
      if (!input.email || !input.verificationCode) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: "注册需要填写邮箱并输入 6 位邮箱验证码。",
          statusCode: 400,
        });
      }
    }

    // Pre-check uniqueness before expensive async scrypt and before consuming OTP
    if (await this.control.findUserByUsername(input.username)) {
      throw new AppError({
        code: "CONFLICT",
        message: "该用户名已被注册，请换一个用户名。",
        statusCode: 409,
      });
    }
    if (input.email && (await this.control.findUserByEmail(input.email))) {
      throw new AppError({
        code: "CONFLICT",
        message: "该邮箱已被注册，请直接登录或更换其他邮箱。",
        statusCode: 409,
      });
    }

    const passwordHash = await this.hasher.hash(input.password);

    if (this.emailVerificationRequired) {
      const codeHash = hashEmailVerificationCode(
        "register",
        input.email!,
        input.verificationCode!,
        this.verificationCodeSecret,
      );
      const verifyResult = await this.emailVerificationStore!.verifyAndConsume(
        "register",
        input.email!,
        codeHash,
      );
      if (verifyResult.status === "not_found") {
        throw new AppError({
          code: "EMAIL_VERIFICATION_INVALID",
          message: "验证码不存在或已过期，请重新获取。",
          statusCode: 400,
        });
      }
      if (verifyResult.status === "locked") {
        throw new AppError({
          code: "EMAIL_VERIFICATION_INVALID",
          message: "验证码错误次数过多已失效，请重新获取。",
          statusCode: 400,
        });
      }
      if (verifyResult.status === "invalid") {
        throw new AppError({
          code: "EMAIL_VERIFICATION_INVALID",
          message: `验证码错误，还可尝试 ${verifyResult.remainingAttempts} 次。`,
          statusCode: 400,
          details: { remainingAttempts: verifyResult.remainingAttempts },
        });
      }
    }

    return this.tx.runInTransaction(async () => {
      const existing = await this.control.findUserByUsername(input.username);
      if (existing) {
        throw new AppError({
          code: "CONFLICT",
          message: "该用户名已被注册，请换一个用户名。",
          statusCode: 409,
        });
      }
      if (input.email && (await this.control.findUserByEmail(input.email))) {
        throw new AppError({
          code: "CONFLICT",
          message: "该邮箱已被注册，请直接登录或更换其他邮箱。",
          statusCode: 409,
        });
      }

      const now = this.clock.now();
      const nowIso = now.toISOString();
      const created = await this.control.createUser({
        id: generateUserId(),
        username: input.username,
        email: input.email ?? null,
        emailVerifiedAt:
          input.email && this.emailVerificationRequired ? nowIso : null,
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
          email: maskEmail(created.email),
          emailVerified: created.emailVerifiedAt !== null,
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
    const isEmailIdentifier = input.username.includes("@");
    const record = isEmailIdentifier
      ? await this.control.findUserByEmail(input.username.toLowerCase())
      : await this.control.findUserByUsername(input.username);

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
        payload: redact({
          identifier: isEmailIdentifier
            ? maskEmail(input.username)
            : input.username,
        }),
        createdAt: nowIso,
      });
      throw new AppError({
        code: "UNAUTHORIZED",
        message: "用户名、邮箱或密码错误。",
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
