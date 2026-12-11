import { z } from "zod";
import {
  InventoryItemSchema,
  InventoryStatusSchema,
  MealLogSchema,
  MealLogUsedItemSchema,
  MealSlotSchema,
  PantryStapleSchema,
  PendingActionSchema,
  ShoppingListItemSchema,
  ShoppingListStatusSchema,
  StorageLocationSchema,
  UserProfileSchema,
  WorkingContextCandidateSchema,
  WorkingContextSchema,
} from "./entities.js";

export const InventorySearchInputSchema = z.object({
  query: z.string().max(120).optional(),
  category: z.string().max(60).optional(),
  location: StorageLocationSchema.optional(),
  status: InventoryStatusSchema.optional(),
  limit: z.number().int().min(1).max(50).default(20),
});
export type InventorySearchInput = z.infer<typeof InventorySearchInputSchema>;

export const InventorySearchOutputSchema = z.object({
  items: z.array(InventoryItemSchema),
  total: z.number().int().min(0),
  truncated: z.boolean(),
});
export type InventorySearchOutput = z.infer<typeof InventorySearchOutputSchema>;

export const InventoryListExpiringInputSchema = z.object({
  withinDays: z.number().int().min(0).max(90).default(3),
  includeExpired: z.boolean().default(true),
  limit: z.number().int().min(1).max(50).default(20),
});
export type InventoryListExpiringInput = z.infer<
  typeof InventoryListExpiringInputSchema
>;

export const ExpiringInventoryItemSchema = InventoryItemSchema.extend({
  daysRemaining: z.number().int(),
  isExpired: z.boolean(),
});
export type ExpiringInventoryItem = z.infer<typeof ExpiringInventoryItemSchema>;

export const InventoryListExpiringOutputSchema = z.object({
  items: z.array(ExpiringInventoryItemSchema),
});
export type InventoryListExpiringOutput = z.infer<
  typeof InventoryListExpiringOutputSchema
>;

export const MealLogRecentInputSchema = z.object({
  days: z.number().int().min(1).max(60).default(5),
  limit: z.number().int().min(1).max(50).default(20),
});
export type MealLogRecentInput = z.infer<typeof MealLogRecentInputSchema>;

export const MealLogRecentOutputSchema = z.object({
  logs: z.array(MealLogSchema),
});
export type MealLogRecentOutput = z.infer<typeof MealLogRecentOutputSchema>;

export const ProfileGetInputSchema = z.object({});
export type ProfileGetInput = z.infer<typeof ProfileGetInputSchema>;

export const ProfileGetOutputSchema = z.object({
  profile: UserProfileSchema,
});
export type ProfileGetOutput = z.infer<typeof ProfileGetOutputSchema>;

export const ShoppingListGetInputSchema = z.object({
  status: ShoppingListStatusSchema.default("pending"),
  limit: z.number().int().min(1).max(100).default(50),
});
export type ShoppingListGetInput = z.infer<typeof ShoppingListGetInputSchema>;

export const ShoppingListGetOutputSchema = z.object({
  items: z.array(ShoppingListItemSchema),
  total: z.number().int().min(0),
});
export type ShoppingListGetOutput = z.infer<typeof ShoppingListGetOutputSchema>;

export const ShoppingListProposeAddItemSchema = z.object({
  name: z.string().trim().min(1).max(120),
  category: z.string().trim().min(1).max(60).default("other"),
  quantity: z.number().finite().positive().nullable().optional(),
  unit: z.string().trim().min(1).max(32).nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
});
export type ShoppingListProposeAddItem = z.infer<
  typeof ShoppingListProposeAddItemSchema
>;

export const ShoppingListProposeAddInputSchema = z.object({
  items: z.array(ShoppingListProposeAddItemSchema).min(1).max(50),
  reason: z.string().trim().min(1).max(200).optional(),
});
export type ShoppingListProposeAddInput = z.infer<
  typeof ShoppingListProposeAddInputSchema
>;

export const WorkingContextPatchInputSchema = z.object({
  mealSlot: MealSlotSchema.optional(),
  servings: z.number().int().min(1).max(20).nullable().optional(),
  maxPrepMinutes: z.number().int().min(5).max(240).nullable().optional(),
  addCravings: z.array(z.string().min(1).max(80)).optional(),
  removeCravings: z.array(z.string().min(1).max(80)).optional(),
  addExclusions: z.array(z.string().min(1).max(80)).optional(),
  removeExclusions: z.array(z.string().min(1).max(80)).optional(),
  prioritizeIngredients: z.array(z.string().min(1).max(80)).optional(),
  upsertCandidates: z.array(WorkingContextCandidateSchema).optional(),
});
export type WorkingContextPatchInput = z.infer<
  typeof WorkingContextPatchInputSchema
>;

export const WorkingContextPatchOutputSchema = z.object({
  workingContext: WorkingContextSchema,
});
export type WorkingContextPatchOutput = z.infer<
  typeof WorkingContextPatchOutputSchema
>;

export const InventoryProposeAddItemSchema = z.object({
  name: z.string().trim().min(1).max(120),
  category: z.string().trim().min(1).max(60).default("other"),
  quantity: z.number().finite().positive(),
  unit: z.string().trim().min(1).max(32),
  location: StorageLocationSchema.default("fridge"),
  purchasedAt: z.string().min(1).optional(),
  estimatedShelfLifeDays: z.number().int().min(1).max(1095).nullable().optional(),
  expiresAt: z.string().min(1).nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
});
export type InventoryProposeAddItem = z.infer<
  typeof InventoryProposeAddItemSchema
>;

export const InventoryProposeAddInputSchema = z.object({
  items: z.array(InventoryProposeAddItemSchema).min(1).max(50),
  reason: z.string().trim().min(1).max(200).optional(),
});
export type InventoryProposeAddInput = z.infer<
  typeof InventoryProposeAddInputSchema
>;

export const InventoryProposeAdjustItemSchema = z.object({
  itemId: z.string().min(1),
  itemName: z.string().trim().min(1).max(120).optional(),
  setQuantity: z.number().finite().min(0).optional(),
  status: InventoryStatusSchema.optional(),
  notes: z.string().max(500).nullable().optional(),
  reason: z.string().trim().min(1).max(200),
});
export type InventoryProposeAdjustItem = z.infer<
  typeof InventoryProposeAdjustItemSchema
>;

export const InventoryProposeAdjustInputSchema = z.object({
  items: z.array(InventoryProposeAdjustItemSchema).min(1).max(50),
  summary: z.string().trim().min(1).max(200).optional(),
});
export type InventoryProposeAdjustInput = z.infer<
  typeof InventoryProposeAdjustInputSchema
>;

export const InventoryProposeConsumeInputSchema = z.object({
  items: z
    .array(
      z.object({
        itemId: z.string().min(1),
        deltaQty: z.number().finite().positive().optional(),
        markConsumed: z.boolean().optional(),
        reason: z.string().min(1).max(200),
      }),
    )
    .min(1),
  mealTitle: z.string().min(1).max(160).optional(),
});
export type InventoryProposeConsumeInput = z.infer<
  typeof InventoryProposeConsumeInputSchema
>;

export const MealLogProposeRecordInputSchema = z.object({
  mealDate: z.string().min(1),
  mealSlot: MealSlotSchema,
  title: z.string().min(1).max(160),
  usedItems: z.array(MealLogUsedItemSchema),
  notes: z.string().max(500).optional(),
});
export type MealLogProposeRecordInput = z.infer<
  typeof MealLogProposeRecordInputSchema
>;

export const MealAdoptConsumeItemSchema = z.object({
  itemId: z.string().min(1),
  itemName: z.string().trim().min(1).max(120).optional(),
  deltaQty: z.number().finite().positive().optional(),
  markConsumed: z.boolean().optional(),
  unitNote: z.string().trim().max(120).optional(),
  reason: z.string().trim().min(1).max(200),
});
export type MealAdoptConsumeItem = z.infer<typeof MealAdoptConsumeItemSchema>;

export const MealProposeAdoptInputSchema = z.object({
  mealDate: z.string().min(1),
  mealSlot: MealSlotSchema,
  title: z.string().trim().min(1).max(160),
  usedItems: z.array(MealLogUsedItemSchema).default([]),
  consumeItems: z.array(MealAdoptConsumeItemSchema).default([]),
  notes: z.string().max(500).optional(),
});
export type MealProposeAdoptInput = z.infer<typeof MealProposeAdoptInputSchema>;

export const ProfileProposeUpdateInputSchema = z.object({
  patch: z.object({
    allergens: z.array(z.string().min(1).max(60)).optional(),
    dislikes: z.array(z.string().min(1).max(60)).optional(),
    tastes: z.array(z.string().min(1).max(60)).optional(),
    defaultServings: z.number().int().min(1).max(20).optional(),
    appliances: z.array(z.string().min(1).max(60)).optional(),
    pantryStaples: z.array(PantryStapleSchema).optional(),
    defaultMaxPrepMinutes: z.number().int().min(5).max(240).nullable().optional(),
  }),
  reason: z.string().min(1).max(200),
});
export type ProfileProposeUpdateInput = z.infer<
  typeof ProfileProposeUpdateInputSchema
>;

export const PendingActionProposalOutputSchema = z.object({
  pendingAction: PendingActionSchema,
  requiresUserConfirmation: z.literal(true),
});
export type PendingActionProposalOutput = z.infer<
  typeof PendingActionProposalOutputSchema
>;

export const AGENT_TOOL_NAMES = [
  "inventory_search",
  "inventory_list_expiring",
  "meal_log_recent",
  "profile_get",
  "shopping_list_get",
  "working_context_patch",
  "inventory_propose_add",
  "inventory_propose_adjust",
  "inventory_propose_consume",
  "meal_log_propose_record",
  "meal_propose_adopt",
  "profile_propose_update",
  "shopping_list_propose_add",
] as const;

export type AgentToolName = (typeof AGENT_TOOL_NAMES)[number];
