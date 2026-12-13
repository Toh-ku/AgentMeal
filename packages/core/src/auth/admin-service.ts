import crypto from "node:crypto";
import {
  AdminUpdateUserInputSchema,
  CreateInviteInputSchema,
  type AdminOverview,
  type AdminUpdateUserInput,
  type AdminUserSummary,
  type CreateInviteInput,
  type InviteCode,
  type ProviderSettingsView,
  type UpdateProviderSettingsInput,
  type UserAccount,
} from "@agent-meal/protocol";
import { AppError } from "../errors.js";
import type {
  Clock,
  ControlRepository,
  IdGenerator,
  TenantStorageInspector,
  TransactionManager,
} from "../ports/index.js";
import { redact } from "../security/redact.js";
import type { ProviderSettingsService } from "../settings/provider-settings-service.js";
import {
  resolveSafeTimezone,
  toDateKeyInTimezone,
} from "./quota-service.js";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export class AdminService {
  private readonly timeZone: string;

  constructor(
    private readonly control: ControlRepository,
    private readonly tx: TransactionManager,
    private readonly sharedProviderSettings: ProviderSettingsService,
    private readonly storageInspector: TenantStorageInspector,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly onUserDisabled?: (userId: string) => void,
    timeZone?: string,
  ) {
    this.timeZone = resolveSafeTimezone(timeZone).timeZone;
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

  getOverview(actor: UserAccount): AdminOverview {
    this.assertAdmin(actor);
    const now = this.clock.now();
    const nowMs = now.getTime();
    const today = toDateKeyInTimezone(now, this.timeZone);

    const users = this.control.listUsers();
    const invites = this.control.listInvites();
    const usages = this.control.listDailyQuotaUsageByDate(today);

    let totalStorageBytes = 0;
    for (const user of users) {
      totalStorageBytes += this.storageInspector.inspectUser(user.id).storageBytes;
    }

    const activeInvites = invites.filter(
      (inv) =>
        inv.revokedAt === null &&
        inv.usedCount < inv.maxUses &&
        (!inv.expiresAt || Date.parse(inv.expiresAt) > nowMs),
    ).length;

    let todaySharedChatUsed = 0;
    let todaySharedVisionUsed = 0;
    for (const u of usages) {
      todaySharedChatUsed += u.chatCount;
      todaySharedVisionUsed += u.visionCount;
    }

    const sharedView = this.sharedProviderSettings.getView();

    return {
      totalUsers: users.length,
      activeUsers: users.filter((u) => u.status === "active").length,
      activeInvites,
      totalStorageBytes,
      todaySharedChatUsed,
      todaySharedVisionUsed,
      sharedProviderConfigured: sharedView.apiKeyConfigured,
    };
  }

  createInvite(actor: UserAccount, rawInput: CreateInviteInput): InviteCode {
    this.assertAdmin(actor);
    const input = CreateInviteInputSchema.parse(rawInput);
    const now = this.clock.now();
    const nowIso = now.toISOString();
    const expiresAt =
      input.expiresInDays != null
        ? new Date(now.getTime() + input.expiresInDays * MS_PER_DAY).toISOString()
        : null;

    const code = `INV-${crypto.randomBytes(6).toString("hex").toUpperCase()}`;

    return this.tx.runInTransaction(() => {
      const created = this.control.createInvite({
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

      this.control.appendAdminAudit({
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

  listInvites(actor: UserAccount): InviteCode[] {
    this.assertAdmin(actor);
    return this.control.listInvites();
  }

  revokeInvite(actor: UserAccount, inviteId: string): InviteCode {
    this.assertAdmin(actor);
    const nowIso = this.clock.now().toISOString();
    return this.tx.runInTransaction(() => {
      const updated = this.control.revokeInvite(inviteId, nowIso);
      if (!updated) {
        throw new AppError({
          code: "NOT_FOUND",
          message: `未找到邀请码: ${inviteId}`,
          statusCode: 404,
        });
      }

      this.control.appendAdminAudit({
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

  listUsers(actor: UserAccount): AdminUserSummary[] {
    this.assertAdmin(actor);
    const today = toDateKeyInTimezone(this.clock.now(), this.timeZone);
    const usageMap = new Map(
      this.control
        .listDailyQuotaUsageByDate(today)
        .map((u) => [u.userId, u]),
    );

    return this.control.listUsers().map((user) => {
      const usage = usageMap.get(user.id);
      const storage = this.storageInspector.inspectUser(user.id);
      return {
        id: user.id,
        username: user.username,
        role: user.role,
        status: user.status,
        dailyChatQuota: user.dailyChatQuota,
        dailyVisionQuota: user.dailyVisionQuota,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
        storageBytes: storage.storageBytes,
        todayChatUsed: usage?.chatCount ?? 0,
        todayVisionUsed: usage?.visionCount ?? 0,
        hasPersonalApiKey: storage.hasPersonalApiKey,
      };
    });
  }

  updateUser(
    actor: UserAccount,
    targetUserId: string,
    rawPatch: AdminUpdateUserInput,
  ): AdminUserSummary {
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
    const updated = this.tx.runInTransaction(() => {
      const next = this.control.updateUser(targetUserId, {
        status: patch.status,
        dailyChatQuota: patch.dailyChatQuota,
        dailyVisionQuota: patch.dailyVisionQuota,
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
        this.control.revokeAllSessionsForUser(targetUserId, nowIso);
      }

      this.control.appendAdminAudit({
        id: this.ids.nextId("aaud"),
        eventType: "admin.user_updated",
        actor: "user",
        entityType: "UserAccount",
        entityId: targetUserId,
        payload: redact({
          adminId: actor.id,
          status: next.status,
          dailyChatQuota: next.dailyChatQuota,
          dailyVisionQuota: next.dailyVisionQuota,
        }),
        createdAt: nowIso,
      });

      return next;
    });

    if (patch.status === "disabled") {
      this.onUserDisabled?.(targetUserId);
    }

    const today = toDateKeyInTimezone(this.clock.now(), this.timeZone);
    const usage = this.control.getDailyQuotaUsage(updated.id, today);
    const storage = this.storageInspector.inspectUser(updated.id);

    return {
      id: updated.id,
      username: updated.username,
      role: updated.role,
      status: updated.status,
      dailyChatQuota: updated.dailyChatQuota,
      dailyVisionQuota: updated.dailyVisionQuota,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
      storageBytes: storage.storageBytes,
      todayChatUsed: usage.chatCount,
      todayVisionUsed: usage.visionCount,
      hasPersonalApiKey: storage.hasPersonalApiKey,
    };
  }

  getSharedProviderSettings(actor: UserAccount): ProviderSettingsView {
    this.assertAdmin(actor);
    return this.sharedProviderSettings.getView();
  }

  updateSharedProviderSettings(
    actor: UserAccount,
    rawInput: UpdateProviderSettingsInput,
  ): ProviderSettingsView {
    this.assertAdmin(actor);
    return this.sharedProviderSettings.update(rawInput);
  }
}
