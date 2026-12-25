import crypto from "node:crypto";
import {
  AdminUpdateUserInputSchema,
  CreateInviteInputSchema,
  type AdminOverview,
  type AdminUpdateUserInput,
  type AdminUserSummary,
  type CreateInviteInput,
  type InviteCode,
  type UserAccount,
} from "@agent-meal/protocol";
import { MS_PER_DAY } from "../date-utils.js";
import { AppError } from "../errors.js";
import type {
  Clock,
  ControlRepository,
  CreditRepository,
  IdGenerator,
  TransactionManager,
} from "../ports/index.js";
import { redact } from "../security/redact.js";

export interface AdminServiceOptions {
  onUserDisabled?: (userId: string) => Promise<void> | void;
  isLlmGatewayConfigured?: () => Promise<boolean> | boolean;
}

export class AdminService {
  private readonly onUserDisabled?: (userId: string) => Promise<void> | void;
  private readonly isLlmGatewayConfigured?: () => Promise<boolean> | boolean;

  constructor(
    private readonly control: ControlRepository,
    private readonly tx: TransactionManager,
    private readonly creditRepo: CreditRepository,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    options?: AdminServiceOptions,
  ) {
    this.onUserDisabled = options?.onUserDisabled;
    this.isLlmGatewayConfigured = options?.isLlmGatewayConfigured;
  }

  private assertAdmin(actor: UserAccount): void {
    if (actor.role !== "admin") {
      throw new AppError({
        code: "FORBIDDEN",
        message: "仅管理员可执行该操作。",
        statusCode: 403,
      });
    }
  }

  async getOverview(actor: UserAccount): Promise<AdminOverview> {
    this.assertAdmin(actor);
    const now = this.clock.now();
    const nowMs = now.getTime();

    const [users, invites, storageByUser, totalCreditsConsumed] =
      await Promise.all([
        this.control.listUsers(),
        this.control.listInvites(),
        this.control.listReceiptStorageBytesByUser?.() ??
          Promise.resolve(new Map<string, number>()),
        this.creditRepo.sumTotalConsumedCredits(),
      ]);

    let totalStorageBytes = 0;
    for (const user of users) {
      totalStorageBytes += storageByUser.get(user.id) ?? 0;
    }

    const activeInvites = invites.filter(
      (inv) =>
        inv.revokedAt === null &&
        inv.usedCount < inv.maxUses &&
        (!inv.expiresAt || Date.parse(inv.expiresAt) > nowMs),
    ).length;

    const llmGatewayConfigured = this.isLlmGatewayConfigured
      ? await this.isLlmGatewayConfigured()
      : false;

    return {
      totalUsers: users.length,
      activeUsers: users.filter((u) => u.status === "active").length,
      activeInvites,
      totalStorageBytes,
      totalCreditsConsumed,
      llmGatewayConfigured,
    };
  }

  async createInvite(
    actor: UserAccount,
    rawInput: CreateInviteInput,
  ): Promise<InviteCode> {
    this.assertAdmin(actor);
    const input = CreateInviteInputSchema.parse(rawInput);
    const now = this.clock.now();
    const nowIso = now.toISOString();
    const expiresAt =
      input.expiresInDays != null
        ? new Date(now.getTime() + input.expiresInDays * MS_PER_DAY).toISOString()
        : null;

    const code = `INV-${crypto.randomBytes(6).toString("hex").toUpperCase()}`;

    return this.tx.runInTransaction(async () => {
      const created = await this.control.createInvite({
        id: this.ids.nextId("inv"),
        code,
        createdByUserId: actor.id,
        maxUses: input.maxUses,
        usedCount: 0,
        expiresAt,
        revokedAt: null,
        note: input.note ?? null,
        createdAt: nowIso,
      });

      await this.control.appendAdminAudit({
        id: this.ids.nextId("aaud"),
        eventType: "admin.invite_created",
        actor: "user",
        entityType: "InviteCode",
        entityId: created.id,
        payload: redact({
          adminId: actor.id,
          maxUses: created.maxUses,
          expiresAt: created.expiresAt,
        }),
        createdAt: nowIso,
      });

      return created;
    });
  }

  async listInvites(actor: UserAccount): Promise<InviteCode[]> {
    this.assertAdmin(actor);
    return this.control.listInvites();
  }

  async revokeInvite(
    actor: UserAccount,
    inviteId: string,
  ): Promise<InviteCode> {
    this.assertAdmin(actor);
    const nowIso = this.clock.now().toISOString();
    return this.tx.runInTransaction(async () => {
      const updated = await this.control.revokeInvite(inviteId, nowIso);
      if (!updated) {
        throw new AppError({
          code: "NOT_FOUND",
          message: `未找到邀请码: ${inviteId}`,
          statusCode: 404,
        });
      }

      await this.control.appendAdminAudit({
        id: this.ids.nextId("aaud"),
        eventType: "admin.invite_revoked",
        actor: "user",
        entityType: "InviteCode",
        entityId: inviteId,
        payload: redact({ adminId: actor.id }),
        createdAt: nowIso,
      });
      return updated;
    });
  }

  async listUsers(actor: UserAccount): Promise<AdminUserSummary[]> {
    this.assertAdmin(actor);
    const [users, storageByUser] = await Promise.all([
      this.control.listUsers(),
      this.control.listReceiptStorageBytesByUser?.() ??
        Promise.resolve(new Map<string, number>()),
    ]);

    const accounts = await Promise.all(
      users.map((user) => this.creditRepo.getAccount(user.id)),
    );

    return users.map((user, idx) => {
      const account = accounts[idx];
      return {
        id: user.id,
        username: user.username,
        role: user.role,
        status: user.status,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
        storageBytes: storageByUser.get(user.id) ?? 0,
        balanceCredits: account?.balanceCredits ?? 0,
        frozenCredits: account?.frozenCredits ?? 0,
      };
    });
  }

  async updateUser(
    actor: UserAccount,
    targetUserId: string,
    rawPatch: AdminUpdateUserInput,
  ): Promise<AdminUserSummary> {
    this.assertAdmin(actor);
    const patch = AdminUpdateUserInputSchema.parse(rawPatch);

    if (actor.id === targetUserId && patch.status === "disabled") {
      throw new AppError({
        code: "CONFLICT",
        message: "不能禁用当前登录的管理员账号。",
        statusCode: 409,
      });
    }

    const nowIso = this.clock.now().toISOString();
    const updated = await this.tx.runInTransaction(async () => {
      const next = await this.control.updateUser(targetUserId, {
        status: patch.status,
        updatedAt: nowIso,
      });
      if (!next) {
        throw new AppError({
          code: "NOT_FOUND",
          message: `未找到用户: ${targetUserId}`,
          statusCode: 404,
        });
      }

      if (patch.status === "disabled") {
        await this.control.revokeAllSessionsForUser(targetUserId, nowIso);
      }

      await this.control.appendAdminAudit({
        id: this.ids.nextId("aaud"),
        eventType: "admin.user_updated",
        actor: "user",
        entityType: "UserAccount",
        entityId: targetUserId,
        payload: redact({
          adminId: actor.id,
          status: next.status,
        }),
        createdAt: nowIso,
      });

      return next;
    });

    if (patch.status === "disabled") {
      await this.onUserDisabled?.(targetUserId);
    }

    const [account, storageByUser] = await Promise.all([
      this.creditRepo.getAccount(updated.id),
      this.control.listReceiptStorageBytesByUser?.() ??
        Promise.resolve(new Map<string, number>()),
    ]);

    return {
      id: updated.id,
      username: updated.username,
      role: updated.role,
      status: updated.status,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
      storageBytes: storageByUser.get(updated.id) ?? 0,
      balanceCredits: account?.balanceCredits ?? 0,
      frozenCredits: account?.frozenCredits ?? 0,
    };
  }
}
