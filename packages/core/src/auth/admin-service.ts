import {
  AdminUpdateUserInputSchema,
  type AdminOverview,
  type AdminUpdateUserInput,
  type AdminUserSummary,
  type UserAccount,
} from "@agent-meal/protocol";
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

    const [users, storageByUser, totalCreditsConsumed] = await Promise.all([
      this.control.listUsers(),
      this.control.listReceiptStorageBytesByUser?.() ??
        Promise.resolve(new Map<string, number>()),
      this.creditRepo.sumTotalConsumedCredits(),
    ]);

    let totalStorageBytes = 0;
    for (const user of users) {
      totalStorageBytes += storageByUser.get(user.id) ?? 0;
    }

    const llmGatewayConfigured = this.isLlmGatewayConfigured
      ? await this.isLlmGatewayConfigured()
      : false;

    return {
      totalUsers: users.length,
      activeUsers: users.filter((u) => u.status === "active").length,
      totalStorageBytes,
      totalCreditsConsumed,
      llmGatewayConfigured,
    };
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
        email: user.email,
        emailVerifiedAt: user.emailVerifiedAt,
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
      email: updated.email,
      emailVerifiedAt: updated.emailVerifiedAt,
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
