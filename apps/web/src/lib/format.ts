import type {
  InventoryItem,
  InventoryStatus,
  MealSlot,
  PantryStaple,
  PendingActionStatus,
  PendingActionType,
  ReminderChannel,
  StorageLocation,
} from "@agent-meal/protocol";

export const LOCATION_LABELS: Record<StorageLocation, string> = {
  fridge: "冷藏",
  freezer: "冷冻",
  pantry: "常温/干货",
};

const CATEGORY_LABELS: Record<string, string> = {
  vegetable: "蔬菜",
  vegetables: "蔬菜",
  fruit: "水果",
  fruits: "水果",
  produce: "蔬果",
  meat: "肉禽",
  poultry: "禽肉",
  seafood: "水产",
  egg: "蛋类",
  eggs: "蛋类",
  dairy: "乳制品",
  protein: "肉蛋",
  tofu: "豆制品",
  soy: "豆制品",
  grain: "主食",
  grains: "主食",
  staple: "主食",
  bakery: "烘焙",
  condiment: "调味",
  seasoning: "调味",
  sauce: "酱料",
  oil: "粮油",
  drink: "饮品",
  beverage: "饮品",
  snack: "零食",
  frozen: "速冻",
  mushroom: "菌菇",
  nut: "坚果",
  other: "其他",
};

export function getCategoryLabel(category: string | null | undefined): string {
  if (!category) return "其他";
  const trimmed = category.trim();
  if (!trimmed) return "其他";
  return CATEGORY_LABELS[trimmed.toLowerCase()] ?? trimmed;
}

/**
 * 按单位返回符合日常直觉的快速扣减步长（例如 500g 减 50g、950ml 减 100ml、10个 减 1）。
 */
export function getSmartDecrementStep(
  unit: string,
  currentQty: number,
): { step: number; label: string } {
  const normalized = unit.trim().toLowerCase();
  let step = 1;
  let showUnit = false;

  if (normalized === "ml" || normalized === "毫升") {
    step = currentQty >= 200 ? 100 : 50;
    showUnit = true;
  } else if (normalized === "g" || normalized === "克") {
    step = currentQty >= 400 ? 100 : 50;
    showUnit = true;
  } else if (
    normalized === "kg" ||
    normalized === "千克" ||
    normalized === "公斤" ||
    normalized === "l" ||
    normalized === "升"
  ) {
    step = 0.5;
    showUnit = true;
  } else if (normalized === "斤") {
    step = 0.5;
    showUnit = true;
  }

  const clamped = Math.min(step, currentQty);
  const formattedStep = Number(clamped.toFixed(2));
  const label = showUnit
    ? `-${formattedStep} ${unit.trim()}`
    : `-${formattedStep}`;
  return { step: formattedStep, label };
}

export const STATUS_LABELS: Record<InventoryStatus, string> = {
  active: "充足",
  low: "偏少",
  consumed: "已用完",
  discarded: "已丢弃",
};

export const MEAL_SLOT_LABELS: Record<MealSlot, string> = {
  breakfast: "早餐",
  lunch: "午餐",
  dinner: "晚餐",
  snack: "加餐",
  unspecified: "未指定餐次",
};

const TOOL_LABELS: Record<string, string> = {
  inventory_search: "搜索库存",
  inventory_list_expiring: "查询临期食材",
  meal_log_recent: "查阅近期餐史",
  profile_get: "读取饮食画像",
  shopping_list_get: "查阅待买清单",
  working_context_patch: "更新当餐约束",
  inventory_propose_add: "起草食材入库",
  inventory_propose_adjust: "起草库存盘点",
  inventory_propose_consume: "起草库存扣减",
  meal_log_propose_record: "起草餐食记录",
  meal_propose_adopt: "起草采纳与库存扣减",
  profile_propose_update: "起草画像变更",
  shopping_list_propose_add: "起草加入待买清单",
};

export const PENDING_ACTION_TYPE_LABELS: Record<PendingActionType, string> = {
  inventory_add: "食材入库建议",
  inventory_adjust: "库存盘点建议",
  inventory_consume: "库存扣减建议",
  meal_log_record: "餐食记录建议",
  meal_adopt: "采纳菜品并更新库存",
  profile_update: "饮食画像变更建议",
  shopping_list_add: "加入待买清单建议",
};

export const REMINDER_CHANNEL_LABELS: Record<ReminderChannel, string> = {
  generic_json: "通用 Webhook (JSON)",
  feishu: "飞书机器人",
  wecom: "企业微信机器人",
  bark: "Bark (iOS)",
  ntfy: "ntfy",
};

export const PENDING_ACTION_STATUS_LABELS: Record<PendingActionStatus, string> = {
  pending: "待确认",
  approved: "已生效",
  rejected: "已取消",
  expired: "已过期",
};

export function getToolLabel(toolName: string): string {
  return TOOL_LABELS[toolName] ?? toolName;
}

const TOOL_LIVE_LABELS: Record<string, string> = {
  inventory_search: "翻翻冰箱里有什么…",
  inventory_list_expiring: "看看哪些食材快到期…",
  meal_log_recent: "回想一下最近吃过什么…",
  profile_get: "核对一下忌口和口味…",
  shopping_list_get: "看看待买清单…",
  working_context_patch: "记下这顿的要求…",
  inventory_propose_add: "整理要入库的食材…",
  inventory_propose_adjust: "核对要调整的库存…",
  inventory_propose_consume: "估算食材消耗量…",
  meal_log_propose_record: "整理这顿的餐食记录…",
  meal_propose_adopt: "整理采纳与库存扣减方案…",
  profile_propose_update: "整理画像偏好更新…",
  shopping_list_propose_add: "整理要加购的食材…",
};

export function getToolLiveLabel(toolName: string): string {
  return TOOL_LIVE_LABELS[toolName] ?? "正在处理中…";
}

export function summarizeToolTraces(toolNames: string[]): string {
  const unique = new Set(toolNames);
  const checkedInventory =
    unique.has("inventory_search") || unique.has("inventory_list_expiring");
  const checkedMeals = unique.has("meal_log_recent");
  const checkedShopping = unique.has("shopping_list_get");
  const proposedAction = [...unique].some((name) => name.includes("_propose_"));

  const parts: string[] = [];
  if (checkedInventory && checkedMeals) {
    parts.push("已核对冰箱与餐史");
  } else if (checkedInventory) {
    parts.push("已查看冰箱库存");
  } else if (checkedMeals) {
    parts.push("已回顾近期餐史");
  }
  if (checkedShopping) {
    parts.push("已查看待买清单");
  }
  if (proposedAction) {
    parts.push("已准备确认项");
  }

  const summary = parts.length > 0 ? parts.join("、") : "已完成核对";
  return toolNames.length > 1
    ? `${summary}（${toolNames.length} 步）`
    : summary;
}

const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseLocalCalendarDate(value: string): Date | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const dateOnly = DATE_ONLY_PATTERN.exec(trimmed);
  if (dateOnly) {
    const y = Number(dateOnly[1]);
    const m = Number(dateOnly[2]);
    const d = Number(dateOnly[3]);
    return new Date(y, m - 1, d);
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
}

export function getDaysRemaining(
  expiresAt: string | null,
  now: Date = new Date(),
): number | null {
  if (!expiresAt) return null;
  const targetDay = parseLocalCalendarDate(expiresAt);
  if (!targetDay) return null;
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  return Math.round((targetDay.getTime() - startOfToday) / 86_400_000);
}

export function formatDateShort(iso: string | null | undefined): string {
  if (!iso) return "—";
  const trimmed = iso.trim();
  if (DATE_ONLY_PATTERN.test(trimmed)) return trimmed;
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return trimmed.slice(0, 10);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function formatTimeShort(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const h = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${h}:${min}`;
}

export function toDateInputValue(iso: string | null | undefined): string {
  if (!iso) return "";
  const trimmed = iso.trim();
  if (DATE_ONLY_PATTERN.test(trimmed)) return trimmed;
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return "";
  return formatDateShort(trimmed);
}

export function offsetLocalDateInputValue(
  daysFromToday: number,
  now: Date = new Date(),
): string {
  const target = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + daysFromToday,
  );
  const y = target.getFullYear();
  const m = String(target.getMonth() + 1).padStart(2, "0");
  const d = String(target.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function formatBytes(bytes: number, kbDigits = 1): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(kbDigits)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function partitionExpiringItems(
  items: InventoryItem[],
  withinDays = 3,
): { expired: InventoryItem[]; expiringSoon: InventoryItem[] } {
  const expired: InventoryItem[] = [];
  const expiringSoon: InventoryItem[] = [];
  for (const item of items) {
    if (item.status === "consumed" || item.status === "discarded") continue;
    const days = getDaysRemaining(item.expiresAt);
    if (days === null) continue;
    if (days < 0) expired.push(item);
    else if (days <= withinDays) expiringSoon.push(item);
  }
  return { expired, expiringSoon };
}

export const COMMON_APPLIANCES: readonly string[] = [
  "燃气灶",
  "电饭煲",
  "空气炸锅",
  "微波炉",
  "烤箱",
  "电磁炉",
  "电压力锅",
  "破壁机",
];

export const COMMON_STAPLES: readonly string[] = [
  "盐",
  "食用油",
  "生抽",
  "老抽",
  "蚝油",
  "料酒",
  "醋",
  "白糖",
  "淀粉",
  "蒜",
  "姜",
  "葱",
];

export function togglePantryStaple(
  list: PantryStaple[],
  name: string,
): PantryStaple[] {
  const existing = list.find((s) => s.name === name);
  if (existing) {
    return list.map((s) =>
      s.name === name ? { ...s, available: !s.available } : s,
    );
  }
  return [...list, { name, available: true }];
}

export function fromDateInputValue(dateStr: string): string | null {
  const trimmed = dateStr.trim();
  if (!trimmed) return null;
  const match = DATE_ONLY_PATTERN.exec(trimmed);
  if (match) {
    const y = Number(match[1]);
    const m = Number(match[2]);
    const d = Number(match[3]);
    // 使用本地时区当日 23:59:59 转 UTC ISO，避免东八区等正偏移时区在解析时多算一天
    return new Date(y, m - 1, d, 23, 59, 59, 0).toISOString();
  }
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}
