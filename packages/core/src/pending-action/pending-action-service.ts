import {
  DecidePendingActionInputSchema,
  InventoryProposeAddInputSchema,
  InventoryProposeAdjustInputSchema,
  InventoryProposeConsumeInputSchema,
  MealLogProposeRecordInputSchema,
  MealProposeAdoptInputSchema,
  ProfileProposeUpdateInputSchema,
  ShoppingListProposeAddInputSchema,
  type DecidePendingActionInput,
  type DecidePendingActionOutput,
  type PendingAction,
  type PendingActionType,
} from "@agent-meal/protocol";
import { AppError } from "../errors.js";
import type { ConversationService } from "../conversation/conversation-service.js";
import type { InventoryService } from "../inventory/inventory-service.js";
import type { MealLogService } from "../meal-log/meal-log-service.js";
import type {
  AuditRepository,
  Clock,
  IdGenerator,
  InventoryRepository,
  PendingActionRepository,
  TransactionManager,
} from "../ports/index.js";
import type { ProfileService } from "../profile/profile-service.js";
import { checkAllergens } from "../security/allergen-guard.js";
import { redact } from "../security/redact.js";
import type { ShoppingListService } from "../shopping-list/shopping-list-service.js";

const DEFAULT_PENDING_ACTION_TTL_MS = 24 * 60 * 60 * 1000;

export class PendingActionService {
  constructor(
    private readonly repo: PendingActionRepository,
    private readonly inventoryRepo: InventoryRepository,
    private readonly inventoryService: InventoryService,
    private readonly mealLogService: MealLogService,
    private readonly profileService: ProfileService,
    private readonly conversationService: ConversationService,
    private readonly audit: AuditRepository,
    private readonly tx: TransactionManager,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly shoppingListService?: ShoppingListService,
  ) {}

  propose(params: {
    conversationId: string;
    actionType: PendingActionType;
    title: string;
    payload: Record<string, unknown>;
  }): PendingAction {
    const now = this.clock.now();
    const nowIso = now.toISOString();

    if (
      params.actionType === "inventory_consume" ||
      params.actionType === "meal_log_record" ||
      params.actionType === "meal_adopt" ||
      params.actionType === "shopping_list_add"
    ) {
      this.assertAllergenSafe(
        params.actionType,
        params.title,
        params.payload,
        params.conversationId,
      );
    }

    const action: PendingAction = {
      id: this.ids.nextId("pa"),
      conversationId: params.conversationId,
      actionType: params.actionType,
      status: "pending",
      title: params.title,
      payload: redact(params.payload),
      result: null,
      createdAt: nowIso,
      expiresAt: new Date(
        now.getTime() + DEFAULT_PENDING_ACTION_TTL_MS,
      ).toISOString(),
      decidedAt: null,
    };

    return this.tx.runInTransaction(() => {
      const created = this.repo.create(action);
      this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: "pending_action.created",
        actor: "agent",
        entityType: "PendingAction",
        entityId: created.id,
        payload: redact({
          conversationId: created.conversationId,
          actionType: created.actionType,
          title: created.title,
        }),
        createdAt: nowIso,
      });
      return created;
    });
  }

  getById(id: string): PendingAction {
    const found = this.repo.findById(id);
    if (!found) {
      throw new AppError({
        code: "NOT_FOUND",
        message: `未找到待确认动作: ${id}`,
        statusCode: 404,
      });
    }
    return found;
  }

  decide(
    id: string,
    rawInput: DecidePendingActionInput,
  ): DecidePendingActionOutput {
    const input = DecidePendingActionInputSchema.parse(rawInput);

    // Return a discriminated outcome so expired status transitions and
    // allergen.blocked audit events commit atomically before throwing (ADR 0023).
    const txOutcome = this.tx.runInTransaction<
      | { kind: "ok"; output: DecidePendingActionOutput }
      | { kind: "throw"; error: AppError }
    >(() => {
      const existing = this.getById(id);

      if (existing.status === "approved" || existing.status === "rejected") {
        return {
          kind: "ok",
          output: {
            pendingAction: existing,
            alreadyDecided: true,
            appliedResult: existing.result,
          },
        };
      }

      const now = this.clock.now();
      const nowIso = now.toISOString();

      if (
        existing.status === "expired" ||
        now.getTime() > Date.parse(existing.expiresAt)
      ) {
        if (existing.status !== "expired") {
          this.repo.update({
            ...existing,
            status: "expired",
            decidedAt: nowIso,
          });
          this.audit.append({
            id: this.ids.nextId("aud"),
            eventType: "pending_action.expired",
            actor: "system",
            entityType: "PendingAction",
            entityId: existing.id,
            payload: redact({
              conversationId: existing.conversationId,
              actionType: existing.actionType,
              title: existing.title,
            }),
            createdAt: nowIso,
          });
        }
        return {
          kind: "throw",
          error: new AppError({
            code: "CONFLICT",
            message: "该待确认动作已过期，请重新发起确认。",
            statusCode: 409,
          }),
        };
      }

      if (input.decision === "reject") {
        const rejected = this.repo.update({
          ...existing,
          status: "rejected",
          result: { rejected: true },
          decidedAt: nowIso,
        });

        this.audit.append({
          id: this.ids.nextId("aud"),
          eventType: "pending_action.rejected",
          actor: "user",
          entityType: "PendingAction",
          entityId: rejected.id,
          payload: redact({
            conversationId: rejected.conversationId,
            actionType: rejected.actionType,
            title: rejected.title,
          }),
          createdAt: nowIso,
        });

        const dishTitle =
          typeof existing.payload.title === "string"
            ? existing.payload.title
            : typeof existing.payload.mealTitle === "string"
              ? existing.payload.mealTitle
              : null;
        if (dishTitle) {
          this.conversationService.patchWorkingContext(
            existing.conversationId,
            {
              addExclusions: [dishTitle],
            },
          );
        }

        return {
          kind: "ok",
          output: {
            pendingAction: rejected,
            alreadyDecided: false,
            appliedResult: rejected.result,
          },
        };
      }

      const effectivePayload = input.overridePayload
        ? { ...existing.payload, ...input.overridePayload }
        : existing.payload;

      if (
        existing.actionType === "inventory_consume" ||
        existing.actionType === "meal_log_record" ||
        existing.actionType === "meal_adopt" ||
        existing.actionType === "shopping_list_add"
      ) {
        const allergenError = this.checkAllergenSafeForCommit(
          existing.actionType,
          existing.title,
          effectivePayload,
          existing.conversationId,
        );
        if (allergenError) {
          return { kind: "throw", error: allergenError };
        }
      }

      let appliedResult: Record<string, unknown>;
      if (existing.actionType === "inventory_add") {
        const parsed = InventoryProposeAddInputSchema.parse(effectivePayload);
        const createdItems = parsed.items.map((entry) => {
          const purchasedIso = entry.purchasedAt ?? nowIso;
          let expiresAt = entry.expiresAt ?? null;
          if (
            expiresAt === null &&
            entry.estimatedShelfLifeDays &&
            entry.estimatedShelfLifeDays > 0
          ) {
            const baseMs = Date.parse(purchasedIso);
            if (!Number.isNaN(baseMs)) {
              expiresAt = new Date(
                baseMs + entry.estimatedShelfLifeDays * 24 * 60 * 60 * 1000,
              ).toISOString();
            }
          }
          const created = this.inventoryService.create({
            name: entry.name,
            category: entry.category,
            quantity: entry.quantity,
            unit: entry.unit,
            location: entry.location,
            purchasedAt: purchasedIso,
            expiresAt,
            notes: entry.notes ?? null,
          });
          return {
            itemId: created.id,
            name: created.name,
            quantity: created.quantity,
            unit: created.unit,
            location: created.location,
            expiresAt: created.expiresAt,
          };
        });
        appliedResult = { createdItems };
      } else if (existing.actionType === "inventory_adjust") {
        const parsed = InventoryProposeAdjustInputSchema.parse(effectivePayload);
        const adjustedItems: Array<Record<string, unknown>> = [];
        const skippedItems: Array<{ itemId: string; reason: string }> = [];

        for (const entry of parsed.items) {
          const target = this.inventoryRepo.findById(entry.itemId);
          if (!target) {
            skippedItems.push({
              itemId: entry.itemId,
              reason: "目标库存批次不存在或已被删除",
            });
            continue;
          }

          const nextQuantity =
            entry.setQuantity !== undefined
              ? Math.max(0, entry.setQuantity)
              : entry.status === "consumed" || entry.status === "discarded"
                ? 0
                : target.quantity;
          const nextStatus =
            entry.status ??
            (nextQuantity === 0 ? "consumed" : target.status === "consumed" || target.status === "discarded" ? "active" : target.status);

          const updated = this.inventoryService.update(target.id, {
            quantity: nextQuantity,
            status: nextStatus,
            ...(entry.notes !== undefined ? { notes: entry.notes } : {}),
          });
          adjustedItems.push({
            itemId: updated.id,
            name: updated.name,
            quantity: updated.quantity,
            unit: updated.unit,
            status: updated.status,
          });
        }
        appliedResult = { adjustedItems, skippedItems };
      } else if (existing.actionType === "inventory_consume") {
        const parsed =
          InventoryProposeConsumeInputSchema.parse(effectivePayload);
        const consumedItems = parsed.items.map((entry) => {
          const outcome = this.inventoryService.consume({
            id: entry.itemId,
            deltaQty: entry.deltaQty,
            markConsumed: entry.markConsumed,
          });
          return {
            itemId: outcome.item.id,
            name: outcome.item.name,
            actualDelta: outcome.actualDelta,
            remainingQty: outcome.item.quantity,
            status: outcome.item.status,
          };
        });
        appliedResult = { consumedItems };
      } else if (existing.actionType === "meal_log_record") {
        const parsed = MealLogProposeRecordInputSchema.parse(effectivePayload);
        const mealLog = this.mealLogService.create(
          {
            mealDate: parsed.mealDate,
            mealSlot: parsed.mealSlot,
            title: parsed.title,
            usedItems: parsed.usedItems,
            notes: parsed.notes ?? null,
          },
          "user",
        );
        appliedResult = { mealLog };
      } else if (existing.actionType === "meal_adopt") {
        const parsed = MealProposeAdoptInputSchema.parse(effectivePayload);
        const mealLog = this.mealLogService.create(
          {
            mealDate: parsed.mealDate,
            mealSlot: parsed.mealSlot,
            title: parsed.title,
            usedItems: parsed.usedItems,
            notes: parsed.notes ?? null,
          },
          "user",
        );

        const consumedItems: Array<Record<string, unknown>> = [];
        const skippedItems: Array<{ itemId: string; reason: string }> = [];

        for (const entry of parsed.consumeItems) {
          const existingItem = this.inventoryRepo.findById(entry.itemId);
          if (!existingItem) {
            skippedItems.push({
              itemId: entry.itemId,
              reason: "目标库存批次不存在或已被删除",
            });
            continue;
          }
          const outcome = this.inventoryService.consume({
            id: entry.itemId,
            deltaQty: entry.deltaQty,
            markConsumed: entry.markConsumed,
          });
          consumedItems.push({
            itemId: outcome.item.id,
            name: outcome.item.name,
            actualDelta: outcome.actualDelta,
            remainingQty: outcome.item.quantity,
            status: outcome.item.status,
          });
        }

        const wc = this.conversationService.getWorkingContext(
          existing.conversationId,
        );
        const matchedCandidate = wc.candidates.find(
          (c) => c.title === parsed.title,
        );
        if (matchedCandidate && matchedCandidate.status !== "selected") {
          this.conversationService.patchWorkingContext(existing.conversationId, {
            upsertCandidates: [{ ...matchedCandidate, status: "selected" }],
          });
        }

        appliedResult = { mealLog, consumedItems, skippedItems };
      } else if (existing.actionType === "shopping_list_add") {
        if (!this.shoppingListService) {
          throw new AppError({
            code: "INTERNAL_ERROR",
            message: "采购清单服务未挂载，无法执行待买清单加入操作。",
            statusCode: 500,
          });
        }
        const parsed = ShoppingListProposeAddInputSchema.parse(effectivePayload);
        const results = this.shoppingListService.addMany(
          parsed.items,
          "agent_proposal",
          "user",
        );
        appliedResult = {
          items: results.map((r) => ({
            itemId: r.item.id,
            name: r.item.name,
            quantity: r.item.quantity,
            unit: r.item.unit,
            merged: r.merged,
          })),
        };
      } else {
        const parsed = ProfileProposeUpdateInputSchema.parse(effectivePayload);
        const profile = this.profileService.update(parsed.patch);
        appliedResult = { profile };
      }

      const approved = this.repo.update({
        ...existing,
        status: "approved",
        payload: redact(effectivePayload),
        result: redact(appliedResult),
        decidedAt: nowIso,
      });

      this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: "pending_action.approved",
        actor: "user",
        entityType: "PendingAction",
        entityId: approved.id,
        payload: redact({
          conversationId: approved.conversationId,
          actionType: approved.actionType,
          title: approved.title,
          result: appliedResult,
        }),
        createdAt: nowIso,
      });

      return {
        kind: "ok",
        output: {
          pendingAction: approved,
          alreadyDecided: false,
          appliedResult: approved.result,
        },
      };
    });

    if (txOutcome.kind === "throw") {
      throw txOutcome.error;
    }
    return txOutcome.output;
  }

  private assertAllergenSafe(
    actionType:
      | "inventory_consume"
      | "meal_log_record"
      | "meal_adopt"
      | "shopping_list_add",
    title: string,
    payload: Record<string, unknown>,
    conversationId: string,
  ): void {
    const err = this.checkAllergenSafeForCommit(
      actionType,
      title,
      payload,
      conversationId,
    );
    if (err) {
      throw err;
    }
  }

  private checkAllergenSafeForCommit(
    actionType:
      | "inventory_consume"
      | "meal_log_record"
      | "meal_adopt"
      | "shopping_list_add",
    title: string,
    payload: Record<string, unknown>,
    conversationId: string,
  ): AppError | null {
    const profile = this.profileService.get();
    if (profile.allergens.length === 0) return null;

    const resolvedNames: string[] = [];
    const candidateItemArrays: unknown[] = [];
    if (actionType === "inventory_consume" && Array.isArray(payload.items)) {
      candidateItemArrays.push(payload.items);
    }
    if (actionType === "meal_adopt" && Array.isArray(payload.consumeItems)) {
      candidateItemArrays.push(payload.consumeItems);
    }
    for (const list of candidateItemArrays) {
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (
          entry &&
          typeof entry === "object" &&
          typeof (entry as { itemId?: unknown }).itemId === "string"
        ) {
          const item = this.inventoryRepo.findById(
            (entry as { itemId: string }).itemId,
          );
          if (item) {
            resolvedNames.push(item.name);
          }
        }
      }
    }

    const check = checkAllergens(profile.allergens, {
      title,
      payload,
      resolvedNames,
    });
    if (check.blocked) {
      const matchedSummary = check.matches
        .map((m) => `${m.allergen}(命中:${m.matchedTerm})`)
        .join("、");
      this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: "allergen.blocked",
        actor: "system",
        entityType: "Conversation",
        entityId: conversationId,
        payload: redact({
          actionType,
          title,
          matches: check.matches,
        }),
        createdAt: this.clock.now().toISOString(),
      });
      return new AppError({
        code: "ALLERGEN_BLOCKED",
        message: `安全拦截：该操作命中已知过敏原（${matchedSummary}），已拒绝生成或执行。`,
        statusCode: 422,
        retryable: false,
        details: { matches: check.matches },
      });
    }
    return null;
  }
}
