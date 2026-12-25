import {
  InventoryListExpiringInputSchema,
  InventoryProposeAddInputSchema,
  InventoryProposeAdjustInputSchema,
  InventoryProposeConsumeInputSchema,
  InventorySearchInputSchema,
  MealLogProposeRecordInputSchema,
  MealLogRecentInputSchema,
  MealProposeAdoptInputSchema,
  ProfileGetInputSchema,
  ProfileProposeUpdateInputSchema,
  ShoppingListGetInputSchema,
  ShoppingListProposeAddInputSchema,
  WorkingContextPatchInputSchema,
} from "@agent-meal/protocol";
import type { ConversationService } from "../conversation/conversation-service.js";
import type { InventoryService } from "../inventory/inventory-service.js";
import type { MealLogService } from "../meal-log/meal-log-service.js";
import type { PendingActionService } from "../pending-action/pending-action-service.js";
import type { AgentToolDefinition } from "../ports/index.js";
import type { ProfileService } from "../profile/profile-service.js";
import type { ShoppingListService } from "../shopping-list/shopping-list-service.js";

export interface AgentToolDeps {
  inventoryService: InventoryService;
  mealLogService: MealLogService;
  profileService: ProfileService;
  conversationService: ConversationService;
  pendingActionService: PendingActionService;
  shoppingListService?: ShoppingListService;
}

export function createAgentTools(deps: AgentToolDeps): AgentToolDefinition[] {
  return [
    {
      name: "inventory_search",
      description:
        "按关键词、分类、存储位置或状态分页检索食材库存；仅当本轮尾部在库快照标记已截断或需按特定条件筛选时按需调用，快照完整时无需重复调用。",
      permissionLevel: "read",
      async execute(rawArgs) {
        const input = InventorySearchInputSchema.parse(rawArgs ?? {});
        const all = await deps.inventoryService.list({
          query: input.query,
          category: input.category,
          location: input.location,
          status: input.status,
        });
        const sliced = all.slice(0, input.limit);
        return {
          content: {
            items: sliced,
            total: all.length,
            truncated: all.length > sliced.length,
          },
        };
      },
    },
    {
      name: "inventory_list_expiring",
      description:
        "查询指定天数内临期或已过期食材；L2 与尾部在库快照已包含常规临期信息，仅需自定义天数范围时按需调用。",
      permissionLevel: "read",
      async execute(rawArgs) {
        const input = InventoryListExpiringInputSchema.parse(rawArgs ?? {});
        const items = await deps.inventoryService.listExpiring({
          withinDays: input.withinDays,
          includeExpired: input.includeExpired,
          limit: input.limit,
        });
        return { content: { items } };
      },
    },
    {
      name: "meal_log_recent",
      description:
        "查询近 N 天的餐食记录（菜名、食材与备注）；L2 已含近 5 天餐史，仅需查询更长时间范围或备注详情时按需调用。",
      permissionLevel: "read",
      async execute(rawArgs) {
        const input = MealLogRecentInputSchema.parse(rawArgs ?? {});
        const logs = await deps.mealLogService.listRecent({
          days: input.days,
          limit: input.limit,
        });
        return { content: { logs } };
      },
    },
    {
      name: "profile_get",
      description:
        "读取完整用户画像（过敏原、忌口、口味、人数、厨具与全部常备调料）；L2 已注入核心画像，仅需核查被截断的常备调料全量时按需调用。",
      permissionLevel: "read",
      async execute(rawArgs) {
        ProfileGetInputSchema.parse(rawArgs ?? {});
        const profile = await deps.profileService.get();
        return { content: { profile } };
      },
    },
    {
      name: "shopping_list_get",
      description:
        "查询用户当前的采购待买清单（默认 status=pending），帮助了解已计划购买的食材并避免重复加购。",
      permissionLevel: "read",
      async execute(rawArgs) {
        const input = ShoppingListGetInputSchema.parse(rawArgs ?? {});
        if (!deps.shoppingListService) {
          return { content: { items: [], total: 0 } };
        }
        const all = await deps.shoppingListService.list({ status: input.status });
        const sliced = all.slice(0, input.limit);
        return { content: { items: sliced, total: all.length } };
      },
    },
    {
      name: "working_context_patch",
      description:
        "增量更新当前会话的当餐工作记忆（餐次、人数、耗时上限、想吃方向、临时排除项与候选/已拒菜品状态）。",
      permissionLevel: "session_write",
      async execute(rawArgs, ctx) {
        const input = WorkingContextPatchInputSchema.parse(rawArgs ?? {});
        const workingContext = await deps.conversationService.patchWorkingContext(
          ctx.conversationId,
          input,
        );
        return {
          content: { workingContext },
          workingContext,
        };
      },
    },
    {
      name: "inventory_propose_add",
      description:
        "当用户口述刚买了或家里现有食材（无小票场景）时，提议批量新增食材库存批次。不会直接写入库存，而是生成待用户确认的 PendingAction 卡片。",
      permissionLevel: "mutate_proposal",
      async execute(rawArgs, ctx) {
        const input = InventoryProposeAddInputSchema.parse(rawArgs ?? {});
        const namesPreview = input.items
          .slice(0, 3)
          .map((i) => i.name)
          .join("、");
        const title =
          input.items.length > 3
            ? `入库 ${input.items.length} 项食材：${namesPreview}等`
            : `入库食材：${namesPreview}`;
        const pendingAction = await deps.pendingActionService.propose({
          conversationId: ctx.conversationId,
          actionType: "inventory_add",
          title,
          payload: input as unknown as Record<string, unknown>,
        });
        return {
          content: {
            pendingAction,
            requiresUserConfirmation: true,
          },
          createdPendingAction: pendingAction,
        };
      },
    },
    {
      name: "inventory_propose_adjust",
      description:
        "当用户盘点库存余量、告知某食材已用完或变质扔掉时，先通过 inventory_search 核实 itemId，再提议批量校正库存数量或状态（active/low/consumed/discarded）。不会直接写库，而是生成待用户确认的 PendingAction 卡片。",
      permissionLevel: "mutate_proposal",
      async execute(rawArgs, ctx) {
        const input = InventoryProposeAdjustInputSchema.parse(rawArgs ?? {});
        const title = input.summary
          ? `盘点库存：${input.summary}`
          : `盘点/调整 ${input.items.length} 项食材库存`;
        const pendingAction = await deps.pendingActionService.propose({
          conversationId: ctx.conversationId,
          actionType: "inventory_adjust",
          title,
          payload: input as unknown as Record<string, unknown>,
        });
        return {
          content: {
            pendingAction,
            requiresUserConfirmation: true,
          },
          createdPendingAction: pendingAction,
        };
      },
    },
    {
      name: "inventory_propose_consume",
      description:
        "当用户决定做某道菜时，提议扣减对应食材库存。不会直接修改库存，而是生成待用户确认的 PendingAction 卡片。",
      permissionLevel: "mutate_proposal",
      async execute(rawArgs, ctx) {
        const input = InventoryProposeConsumeInputSchema.parse(rawArgs ?? {});
        const title = input.mealTitle
          ? `扣减库存：${input.mealTitle}`
          : `扣减 ${input.items.length} 项食材库存`;
        const pendingAction = await deps.pendingActionService.propose({
          conversationId: ctx.conversationId,
          actionType: "inventory_consume",
          title,
          payload: input as unknown as Record<string, unknown>,
        });
        return {
          content: {
            pendingAction,
            requiresUserConfirmation: true,
          },
          createdPendingAction: pendingAction,
        };
      },
    },
    {
      name: "meal_log_propose_record",
      description:
        "提议记录用户采纳的一顿餐食。不会直接写入餐史，而是生成待用户确认的 PendingAction 卡片。",
      permissionLevel: "mutate_proposal",
      async execute(rawArgs, ctx) {
        const input = MealLogProposeRecordInputSchema.parse(rawArgs ?? {});
        const pendingAction = await deps.pendingActionService.propose({
          conversationId: ctx.conversationId,
          actionType: "meal_log_record",
          title: `记录餐食：${input.title}`,
          payload: input as unknown as Record<string, unknown>,
        });
        return {
          content: {
            pendingAction,
            requiresUserConfirmation: true,
          },
          createdPendingAction: pendingAction,
        };
      },
    },
    {
      name: "meal_propose_adopt",
      description:
        "当用户决定采纳某道现做菜品时优先调用：一次生成组合待确认卡片，在用户确认后于单次事务中原子写入餐食记录并扣减关联库存批次。不会直接写库，受过敏原硬拦截保护。",
      permissionLevel: "mutate_proposal",
      async execute(rawArgs, ctx) {
        const input = MealProposeAdoptInputSchema.parse(rawArgs ?? {});
        const title =
          input.consumeItems.length > 0
            ? `采纳并更新库存：${input.title}`
            : `采纳菜品：${input.title}`;
        const pendingAction = await deps.pendingActionService.propose({
          conversationId: ctx.conversationId,
          actionType: "meal_adopt",
          title,
          payload: input as unknown as Record<string, unknown>,
        });
        return {
          content: {
            pendingAction,
            requiresUserConfirmation: true,
          },
          createdPendingAction: pendingAction,
        };
      },
    },
    {
      name: "profile_propose_update",
      description:
        "当用户表达长期偏好、厨具或过敏原变化时，提议更新长期用户画像。不会直接修改画像，而是生成待确认的 PendingAction 卡片。",
      permissionLevel: "mutate_proposal",
      async execute(rawArgs, ctx) {
        const input = ProfileProposeUpdateInputSchema.parse(rawArgs ?? {});
        const pendingAction = await deps.pendingActionService.propose({
          conversationId: ctx.conversationId,
          actionType: "profile_update",
          title: `更新长期画像：${input.reason}`,
          payload: input as unknown as Record<string, unknown>,
        });
        return {
          content: {
            pendingAction,
            requiresUserConfirmation: true,
          },
          createdPendingAction: pendingAction,
        };
      },
    },
    {
      name: "shopping_list_propose_add",
      description:
        "当推荐菜品缺少配料或用户说某食材快没了需要补货时，提议批量加入采购待买清单。不会直接写库，而是生成待用户确认的 PendingAction 卡片（受过敏原硬拦截保护）。",
      permissionLevel: "mutate_proposal",
      async execute(rawArgs, ctx) {
        const input = ShoppingListProposeAddInputSchema.parse(rawArgs ?? {});
        const preview = input.items
          .slice(0, 3)
          .map((i) => i.name)
          .join("、");
        const title =
          input.items.length > 3
            ? `加入待买清单（${input.items.length} 项）：${preview}等`
            : `加入待买清单：${preview}`;
        const pendingAction = await deps.pendingActionService.propose({
          conversationId: ctx.conversationId,
          actionType: "shopping_list_add",
          title,
          payload: input as unknown as Record<string, unknown>,
        });
        return {
          content: {
            pendingAction,
            requiresUserConfirmation: true,
          },
          createdPendingAction: pendingAction,
        };
      },
    },
  ];
}
