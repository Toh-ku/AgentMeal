import { z } from "zod";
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
  type AgentToolName,
} from "@agent-meal/protocol";

function unwrapDefaultOrOptional(schema: z.ZodTypeAny): {
  inner: z.ZodTypeAny;
  optional: boolean;
  nullable: boolean;
  defaultValue?: unknown;
} {
  let current: z.ZodTypeAny = schema;
  let optional = false;
  let nullable = false;
  let defaultValue: unknown = undefined;

  while (true) {
    if (current instanceof z.ZodOptional) {
      optional = true;
      current = current.unwrap();
    } else if (current instanceof z.ZodDefault) {
      optional = true;
      defaultValue = current._def.defaultValue();
      current = current._def.innerType;
    } else if (current instanceof z.ZodNullable) {
      nullable = true;
      current = current.unwrap();
    } else {
      break;
    }
  }

  return { inner: current, optional, nullable, defaultValue };
}

export function zodToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const { inner, nullable, defaultValue } = unwrapDefaultOrOptional(schema);
  let json: Record<string, unknown>;

  if (inner instanceof z.ZodObject) {
    const shape = inner.shape as Record<string, z.ZodTypeAny>;
    const properties: Record<string, unknown> = {};
    const required: string[] = [];

    for (const [key, fieldSchema] of Object.entries(shape)) {
      const unwrapped = unwrapDefaultOrOptional(fieldSchema);
      properties[key] = zodToJsonSchema(fieldSchema);
      if (!unwrapped.optional) {
        required.push(key);
      }
    }

    json = {
      type: "object",
      properties,
      additionalProperties: false,
      ...(required.length > 0 ? { required } : {}),
    };
  } else if (inner instanceof z.ZodString) {
    json = { type: "string" };
  } else if (inner instanceof z.ZodNumber) {
    const isInt = inner._def.checks.some((c) => c.kind === "int");
    json = { type: isInt ? "integer" : "number" };
  } else if (inner instanceof z.ZodBoolean) {
    json = { type: "boolean" };
  } else if (inner instanceof z.ZodEnum) {
    json = { type: "string", enum: inner.options };
  } else if (inner instanceof z.ZodLiteral) {
    json = { const: inner.value };
  } else if (inner instanceof z.ZodArray) {
    json = {
      type: "array",
      items: zodToJsonSchema(inner.element),
    };
  } else if (inner instanceof z.ZodRecord) {
    json = { type: "object", additionalProperties: true };
  } else {
    json = {};
  }

  if (nullable) {
    if (typeof json.type === "string") {
      json = { ...json, type: [json.type, "null"] };
    } else {
      json = { anyOf: [json, { type: "null" }] };
    }
  }

  if (defaultValue !== undefined) {
    json = { ...json, default: defaultValue };
  }

  return json;
}

export const AGENT_TOOL_ZOD_SCHEMAS: Record<AgentToolName, z.ZodTypeAny> = {
  inventory_search: InventorySearchInputSchema,
  inventory_list_expiring: InventoryListExpiringInputSchema,
  meal_log_recent: MealLogRecentInputSchema,
  profile_get: ProfileGetInputSchema,
  shopping_list_get: ShoppingListGetInputSchema,
  working_context_patch: WorkingContextPatchInputSchema,
  inventory_propose_add: InventoryProposeAddInputSchema,
  inventory_propose_adjust: InventoryProposeAdjustInputSchema,
  inventory_propose_consume: InventoryProposeConsumeInputSchema,
  meal_log_propose_record: MealLogProposeRecordInputSchema,
  meal_propose_adopt: MealProposeAdoptInputSchema,
  profile_propose_update: ProfileProposeUpdateInputSchema,
  shopping_list_propose_add: ShoppingListProposeAddInputSchema,
};

export const AGENT_TOOL_JSON_SCHEMAS: Record<
  AgentToolName,
  Record<string, unknown>
> = {
  inventory_search: zodToJsonSchema(InventorySearchInputSchema),
  inventory_list_expiring: zodToJsonSchema(InventoryListExpiringInputSchema),
  meal_log_recent: zodToJsonSchema(MealLogRecentInputSchema),
  profile_get: zodToJsonSchema(ProfileGetInputSchema),
  shopping_list_get: zodToJsonSchema(ShoppingListGetInputSchema),
  working_context_patch: zodToJsonSchema(WorkingContextPatchInputSchema),
  inventory_propose_add: zodToJsonSchema(InventoryProposeAddInputSchema),
  inventory_propose_adjust: zodToJsonSchema(InventoryProposeAdjustInputSchema),
  inventory_propose_consume: zodToJsonSchema(
    InventoryProposeConsumeInputSchema,
  ),
  meal_log_propose_record: zodToJsonSchema(MealLogProposeRecordInputSchema),
  meal_propose_adopt: zodToJsonSchema(MealProposeAdoptInputSchema),
  profile_propose_update: zodToJsonSchema(ProfileProposeUpdateInputSchema),
  shopping_list_propose_add: zodToJsonSchema(ShoppingListProposeAddInputSchema),
};
