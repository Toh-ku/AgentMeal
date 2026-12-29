import { useEffect, useState } from "react";
import {
  ArrowRight,
  CheckCircle2,
  ChefHat,
  ChevronDown,
  ChevronUp,
  ClipboardCheck,
  Clock,
  Loader2,
  PackageMinus,
  PackagePlus,
  ShieldAlert,
  ShoppingCart,
  SlidersHorizontal,
  UserCog,
  UtensilsCrossed,
  XCircle,
} from "lucide-react";
import type {
  InventoryStatus,
  PendingAction,
  StorageLocation,
} from "@agent-meal/protocol";
import {
  LOCATION_LABELS,
  MEAL_SLOT_LABELS,
  PENDING_ACTION_STATUS_LABELS,
  PENDING_ACTION_TYPE_LABELS,
  STATUS_LABELS,
} from "../lib/format";

interface PendingActionCardProps {
  action: PendingAction;
  onDecide: (
    id: string,
    decision: "approve" | "reject",
    overridePayload?: Record<string, unknown>,
  ) => Promise<void>;
  onOverrideChange?: (
    actionId: string,
    overridePayload: Record<string, unknown> | undefined,
  ) => void;
}

interface EditableAddRow {
  raw: Record<string, unknown>;
  name: string;
  quantity: string;
  unit: string;
  location: StorageLocation;
  estimatedShelfLifeDays: number | null;
}

interface EditableAdjustRow {
  raw: Record<string, unknown>;
  itemId: string;
  itemName: string;
  currentQuantity: number | null;
  unit: string;
  setQuantity: string;
  status: InventoryStatus | "";
  reason: string;
}

interface EditableAdoptConsumeRow {
  raw: Record<string, unknown>;
  itemId: string;
  itemName: string;
  deltaQty: string;
  markConsumed: boolean;
  unitNote: string | null;
  reason: string;
  included: boolean;
}

interface EditableShoppingRow {
  raw: Record<string, unknown>;
  name: string;
  quantity: string;
  unit: string;
  notes: string;
  included: boolean;
}

const PROFILE_FIELD_LABELS: Record<string, string> = {
  allergens: "过敏原（安全红线）",
  dislikes: "忌口",
  tastes: "口味偏好",
  defaultServings: "默认人数",
  appliances: "可用厨具",
  pantryStaples: "常备调料",
  defaultMaxPrepMinutes: "默认耗时上限（分钟）",
};

function parseShoppingRows(
  payload: Record<string, unknown>,
): EditableShoppingRow[] {
  const items = Array.isArray(payload.items) ? payload.items : [];
  return items.map((entry, idx) => {
    const rec =
      entry && typeof entry === "object"
        ? (entry as Record<string, unknown>)
        : {};
    return {
      raw: rec,
      name: typeof rec.name === "string" ? rec.name : `待买食材 #${idx + 1}`,
      quantity:
        typeof rec.quantity === "number" && Number.isFinite(rec.quantity)
          ? String(rec.quantity)
          : "",
      unit: typeof rec.unit === "string" ? rec.unit : "",
      notes: typeof rec.notes === "string" ? rec.notes : "",
      included: true,
    };
  });
}

function parseAdoptConsumeRows(
  payload: Record<string, unknown>,
): EditableAdoptConsumeRow[] {
  const items = Array.isArray(payload.consumeItems) ? payload.consumeItems : [];
  return items.map((entry, idx) => {
    const rec =
      entry && typeof entry === "object"
        ? (entry as Record<string, unknown>)
        : {};
    const itemId =
      typeof rec.itemId === "string" ? rec.itemId : `#${idx + 1}`;
    const reason = typeof rec.reason === "string" ? rec.reason : "";
    return {
      raw: rec,
      itemId,
      itemName:
        typeof rec.itemName === "string" ? rec.itemName : reason || itemId,
      deltaQty:
        typeof rec.deltaQty === "number" && Number.isFinite(rec.deltaQty)
          ? String(rec.deltaQty)
          : "",
      markConsumed: rec.markConsumed === true,
      unitNote: typeof rec.unitNote === "string" ? rec.unitNote : null,
      reason,
      included: true,
    };
  });
}

function parseAddRows(payload: Record<string, unknown>): EditableAddRow[] {
  const items = Array.isArray(payload.items) ? payload.items : [];
  return items.map((entry, idx) => {
    const rec =
      entry && typeof entry === "object"
        ? (entry as Record<string, unknown>)
        : {};
    const loc = rec.location;
    const location: StorageLocation =
      loc === "fridge" || loc === "freezer" || loc === "pantry"
        ? loc
        : "fridge";
    return {
      raw: rec,
      name: typeof rec.name === "string" ? rec.name : `食材 #${idx + 1}`,
      quantity:
        typeof rec.quantity === "number" && Number.isFinite(rec.quantity)
          ? String(rec.quantity)
          : "1",
      unit: typeof rec.unit === "string" ? rec.unit : "份",
      location,
      estimatedShelfLifeDays:
        typeof rec.estimatedShelfLifeDays === "number"
          ? rec.estimatedShelfLifeDays
          : null,
    };
  });
}

function parseAdjustRows(payload: Record<string, unknown>): EditableAdjustRow[] {
  const items = Array.isArray(payload.items) ? payload.items : [];
  return items.map((entry, idx) => {
    const rec =
      entry && typeof entry === "object"
        ? (entry as Record<string, unknown>)
        : {};
    const st = rec.status;
    const status: InventoryStatus | "" =
      st === "active" ||
      st === "low" ||
      st === "consumed" ||
      st === "discarded"
        ? st
        : "";
    return {
      raw: rec,
      itemId: typeof rec.itemId === "string" ? rec.itemId : `#${idx + 1}`,
      itemName:
        typeof rec.itemName === "string"
          ? rec.itemName
          : typeof rec.itemId === "string"
            ? rec.itemId
            : `食材 #${idx + 1}`,
      currentQuantity:
        typeof rec.currentQuantity === "number" &&
        Number.isFinite(rec.currentQuantity)
          ? rec.currentQuantity
          : null,
      unit: typeof rec.unit === "string" ? rec.unit : "",
      setQuantity:
        typeof rec.setQuantity === "number" && Number.isFinite(rec.setQuantity)
          ? String(rec.setQuantity)
          : "",
      status,
      reason: typeof rec.reason === "string" ? rec.reason : "",
    };
  });
}

function extractSafetyWarnings(payload: Record<string, unknown>): string[] {
  const warnings: string[] = [];
  if (Array.isArray(payload.allergenWarnings)) {
    for (const item of payload.allergenWarnings) {
      if (typeof item === "string" && item.trim()) {
        warnings.push(item.trim());
      }
    }
  }
  if (typeof payload.allergenWarning === "string" && payload.allergenWarning.trim()) {
    warnings.push(payload.allergenWarning.trim());
  }
  if (typeof payload.riskWarning === "string" && payload.riskWarning.trim()) {
    warnings.push(payload.riskWarning.trim());
  }
  return warnings;
}

export function PendingActionCard({
  action,
  onDecide,
  onOverrideChange,
}: PendingActionCardProps) {
  const [submitting, setSubmitting] = useState<"approve" | "reject" | null>(
    null,
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);

  const [addRows, setAddRows] = useState<EditableAddRow[]>(() =>
    action.actionType === "inventory_add" ? parseAddRows(action.payload) : [],
  );
  const [adjustRows, setAdjustRows] = useState<EditableAdjustRow[]>(() =>
    action.actionType === "inventory_adjust"
      ? parseAdjustRows(action.payload)
      : [],
  );
  const [adoptConsumeRows, setAdoptConsumeRows] = useState<
    EditableAdoptConsumeRow[]
  >(() =>
    action.actionType === "meal_adopt"
      ? parseAdoptConsumeRows(action.payload)
      : [],
  );
  const [shoppingRows, setShoppingRows] = useState<EditableShoppingRow[]>(() =>
    action.actionType === "shopping_list_add"
      ? parseShoppingRows(action.payload)
      : [],
  );

  useEffect(() => {
    if (action.actionType === "inventory_add") {
      setAddRows(parseAddRows(action.payload));
    } else if (action.actionType === "inventory_adjust") {
      setAdjustRows(parseAdjustRows(action.payload));
    } else if (action.actionType === "meal_adopt") {
      setAdoptConsumeRows(parseAdoptConsumeRows(action.payload));
    } else if (action.actionType === "shopping_list_add") {
      setShoppingRows(parseShoppingRows(action.payload));
    }
  }, [action.id, action.actionType, action.payload]);

  const typeLabel = PENDING_ACTION_TYPE_LABELS[action.actionType];
  const statusLabel = PENDING_ACTION_STATUS_LABELS[action.status];
  const safetyWarnings = extractSafetyWarnings(action.payload);
  const isPending = action.status === "pending";

  const icon =
    action.actionType === "inventory_add" ? (
      <PackagePlus className="h-4 w-4 text-accent" strokeWidth={1.75} />
    ) : action.actionType === "inventory_adjust" ? (
      <SlidersHorizontal className="h-4 w-4 text-ink-2" strokeWidth={1.75} />
    ) : action.actionType === "inventory_consume" ? (
      <PackageMinus className="h-4 w-4 text-danger" strokeWidth={1.75} />
    ) : action.actionType === "meal_adopt" ? (
      <ChefHat className="h-4 w-4 text-accent" strokeWidth={1.75} />
    ) : action.actionType === "meal_log_record" ? (
      <UtensilsCrossed className="h-4 w-4 text-accent" strokeWidth={1.75} />
    ) : action.actionType === "shopping_list_add" ? (
      <ShoppingCart className="h-4 w-4 text-accent" strokeWidth={1.75} />
    ) : (
      <UserCog className="h-4 w-4 text-info" strokeWidth={1.75} />
    );

  const statusBadgeClass =
    action.status === "pending"
      ? "badge badge-warn"
      : action.status === "approved"
        ? "badge badge-ok"
        : "badge";

  function buildOverridePayload(): Record<string, unknown> | undefined {
    if (action.actionType === "inventory_add" && addRows.length > 0) {
      return {
        items: addRows.map((row) => {
          const parsedQty = Number(row.quantity);
          return {
            ...row.raw,
            name: row.name,
            quantity:
              Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 1,
            unit: row.unit,
            location: row.location,
          };
        }),
      };
    }

    if (action.actionType === "inventory_adjust" && adjustRows.length > 0) {
      return {
        items: adjustRows.map((row) => {
          const next: Record<string, unknown> = {
            ...row.raw,
            itemId: row.itemId,
            reason: row.reason || "用户盘点确认",
          };
          if (row.setQuantity.trim().length > 0) {
            const parsedQty = Number(row.setQuantity);
            if (Number.isFinite(parsedQty) && parsedQty >= 0) {
              next.setQuantity = parsedQty;
            }
          } else {
            delete next.setQuantity;
          }
          if (row.status) {
            next.status = row.status;
          } else {
            delete next.status;
          }
          return next;
        }),
      };
    }

    if (action.actionType === "meal_adopt") {
      return {
        consumeItems: adoptConsumeRows
          .filter((row) => row.included)
          .map((row) => {
            const next: Record<string, unknown> = {
              ...row.raw,
              itemId: row.itemId,
              reason: row.reason || "采纳菜品扣减库存",
            };
            if (!row.markConsumed && row.deltaQty.trim().length > 0) {
              const parsedQty = Number(row.deltaQty);
              if (Number.isFinite(parsedQty) && parsedQty > 0) {
                next.deltaQty = parsedQty;
              }
            }
            return next;
          }),
      };
    }

    if (action.actionType === "shopping_list_add" && shoppingRows.length > 0) {
      const selected = shoppingRows.filter((r) => r.included && r.name.trim());
      return {
        items: selected.map((row) => {
          const parsedQty = Number(row.quantity);
          return {
            ...row.raw,
            name: row.name.trim(),
            quantity:
              row.quantity.trim() && Number.isFinite(parsedQty) && parsedQty > 0
                ? parsedQty
                : null,
            unit: row.unit.trim() || null,
            notes: row.notes.trim() || null,
          };
        }),
      };
    }

    return undefined;
  }

  useEffect(() => {
    if (!onOverrideChange) return;
    if (!isPending) {
      onOverrideChange(action.id, undefined);
      return;
    }
    onOverrideChange(action.id, buildOverridePayload());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    action.id,
    action.actionType,
    isPending,
    addRows,
    adjustRows,
    adoptConsumeRows,
    shoppingRows,
    onOverrideChange,
  ]);

  async function handle(decision: "approve" | "reject") {
    setErrorMsg(null);
    setSubmitting(decision);
    try {
      const overridePayload =
        decision === "approve" ? buildOverridePayload() : undefined;
      await onDecide(action.id, decision, overridePayload);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "提交确认失败，请重试。",
      );
    } finally {
      setSubmitting(null);
    }
  }

  function getCompactSummary(): string | null {
    const payload = action.payload;
    if (action.actionType === "inventory_add" && addRows.length > 0) {
      return addRows
        .slice(0, 3)
        .map((r) => `${r.name} +${r.quantity}${r.unit}`)
        .join("、") + (addRows.length > 3 ? ` 等 ${addRows.length} 项` : "");
    }
    if (action.actionType === "inventory_adjust" && adjustRows.length > 0) {
      return adjustRows
        .slice(0, 3)
        .map((r) => r.itemName)
        .join("、") + (adjustRows.length > 3 ? ` 等 ${adjustRows.length} 项` : "");
    }
    if (action.actionType === "inventory_consume") {
      const items = Array.isArray(payload.items) ? payload.items : [];
      if (items.length === 0) return null;
      return items
        .slice(0, 3)
        .map((raw, idx) => {
          const rec =
            raw && typeof raw === "object"
              ? (raw as Record<string, unknown>)
              : {};
          const label =
            typeof rec.itemName === "string"
              ? rec.itemName
              : typeof rec.reason === "string" && rec.reason
                ? rec.reason
                : typeof rec.itemId === "string"
                  ? rec.itemId
                  : `#${idx + 1}`;
          const delta =
            typeof rec.deltaQty === "number" ? ` -${rec.deltaQty}` : "";
          return `${label}${delta}`;
        })
        .join("、");
    }
    if (action.actionType === "shopping_list_add" && shoppingRows.length > 0) {
      const selected = shoppingRows.filter((r) => r.included);
      return selected
        .slice(0, 4)
        .map((r) => r.name)
        .join("、") + (selected.length > 4 ? ` 等 ${selected.length} 项` : "");
    }
    if (action.actionType === "meal_adopt") {
      const title =
        typeof payload.title === "string" ? payload.title : action.title;
      const count = adoptConsumeRows.filter((r) => r.included).length;
      return count > 0 ? `${title} · 扣减 ${count} 项库存` : title;
    }
    if (action.actionType === "meal_log_record") {
      return typeof payload.title === "string" ? payload.title : null;
    }
    return null;
  }

  function getSelectionHint(): string {
    if (action.actionType === "shopping_list_add") {
      const count = shoppingRows.filter((r) => r.included).length;
      return `已选 ${count} / ${shoppingRows.length} 项`;
    }
    if (action.actionType === "meal_adopt" && adoptConsumeRows.length > 0) {
      const count = adoptConsumeRows.filter((r) => r.included).length;
      return `同步扣减 ${count} 项库存`;
    }
    if (action.actionType === "inventory_add") {
      return `共 ${addRows.length} 项待入库`;
    }
    if (action.actionType === "inventory_adjust") {
      return `共 ${adjustRows.length} 项盘点调整`;
    }
    return "确认后将同步更新";
  }

  function renderDetails() {
    const payload = action.payload;

    if (action.actionType === "inventory_add") {
      const reason =
        typeof payload.reason === "string" ? payload.reason : null;
      return (
        <div className="space-y-2.5 text-xs text-ink-2">
          {reason ? (
            <p className="text-xs leading-relaxed text-ink-2">{reason}</p>
          ) : null}
          <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-subtle/40">
            {addRows.map((row, idx) => (
              <li
                key={idx}
                className="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="font-medium text-ink">{row.name}</span>
                  {row.estimatedShelfLifeDays ? (
                    <span className="badge tabular-nums">
                      约 {row.estimatedShelfLifeDays} 天
                    </span>
                  ) : null}
                </div>
                {isPending ? (
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-medium text-ok">+</span>
                    <input
                      type="number"
                      min="0.1"
                      step="any"
                      aria-label={`${row.name} 数量`}
                      value={row.quantity}
                      onChange={(e) => {
                        const val = e.target.value;
                        setAddRows((prev) =>
                          prev.map((r, i) =>
                            i === idx ? { ...r, quantity: val } : r,
                          ),
                        );
                      }}
                      className="h-9 w-16 rounded-lg border border-line-strong/80 bg-canvas px-2 text-right text-base text-ink tabular-nums outline-none focus:border-ink/40 focus:ring-2 focus:ring-ink/8 md:h-8 md:text-xs"
                    />
                    <span className="text-xs text-ink-2">{row.unit}</span>
                    <select
                      aria-label={`${row.name} 存储位置`}
                      value={row.location}
                      onChange={(e) => {
                        const loc = e.target.value as StorageLocation;
                        setAddRows((prev) =>
                          prev.map((r, i) =>
                            i === idx ? { ...r, location: loc } : r,
                          ),
                        );
                      }}
                      className="h-9 rounded-lg border border-line-strong/80 bg-canvas px-2 text-base text-ink outline-none focus:border-ink/40 focus:ring-2 focus:ring-ink/8 md:h-8 md:text-xs"
                    >
                      <option value="fridge">{LOCATION_LABELS.fridge}</option>
                      <option value="freezer">{LOCATION_LABELS.freezer}</option>
                      <option value="pantry">{LOCATION_LABELS.pantry}</option>
                    </select>
                  </div>
                ) : (
                  <span className="font-medium text-ink tabular-nums">
                    +{row.quantity} {row.unit}
                    <span className="ml-1.5 font-normal text-ink-3">
                      · {LOCATION_LABELS[row.location]}
                    </span>
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      );
    }

    if (action.actionType === "inventory_adjust") {
      const summary =
        typeof payload.summary === "string" ? payload.summary : null;
      return (
        <div className="space-y-2.5 text-xs text-ink-2">
          {summary ? (
            <p className="text-xs leading-relaxed text-ink-2">{summary}</p>
          ) : null}
          <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-subtle/40">
            {adjustRows.map((row, idx) => (
              <li
                key={idx}
                className="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5"
              >
                <div className="min-w-0">
                  <div className="font-medium text-ink">{row.itemName}</div>
                  {row.reason ? (
                    <div className="mt-0.5 text-[11px] text-ink-3">
                      {row.reason}
                    </div>
                  ) : null}
                </div>
                {isPending ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {row.currentQuantity !== null ? (
                      <span className="inline-flex items-center gap-1 text-xs text-ink-3 tabular-nums">
                        {row.currentQuantity}
                        {row.unit}
                        <ArrowRight className="h-3 w-3" />
                      </span>
                    ) : null}
                    <input
                      type="number"
                      min="0"
                      step="any"
                      placeholder="余量"
                      aria-label={`${row.itemName} 目标余量`}
                      value={row.setQuantity}
                      onChange={(e) => {
                        const val = e.target.value;
                        setAdjustRows((prev) =>
                          prev.map((r, i) =>
                            i === idx ? { ...r, setQuantity: val } : r,
                          ),
                        );
                      }}
                      className="h-9 w-16 rounded-lg border border-line-strong/80 bg-canvas px-2 text-right text-base text-ink tabular-nums outline-none focus:border-ink/40 focus:ring-2 focus:ring-ink/8 md:h-8 md:text-xs"
                    />
                    <select
                      aria-label={`${row.itemName} 状态`}
                      value={row.status}
                      onChange={(e) => {
                        const st = e.target.value as InventoryStatus | "";
                        setAdjustRows((prev) =>
                          prev.map((r, i) =>
                            i === idx ? { ...r, status: st } : r,
                          ),
                        );
                      }}
                      className="h-9 rounded-lg border border-line-strong/80 bg-canvas px-2 text-base text-ink outline-none focus:border-ink/40 focus:ring-2 focus:ring-ink/8 md:h-8 md:text-xs"
                    >
                      <option value="">保持/自动</option>
                      <option value="active">{STATUS_LABELS.active}</option>
                      <option value="low">{STATUS_LABELS.low}</option>
                      <option value="consumed">{STATUS_LABELS.consumed}</option>
                      <option value="discarded">
                        {STATUS_LABELS.discarded}
                      </option>
                    </select>
                  </div>
                ) : (
                  <span className="inline-flex items-center gap-1.5 font-medium text-ink tabular-nums">
                    {row.currentQuantity !== null && row.setQuantity !== "" ? (
                      <>
                        <span className="font-normal text-ink-3">
                          {row.currentQuantity}
                          {row.unit}
                        </span>
                        <ArrowRight className="h-3 w-3 text-ink-3" />
                        <span>
                          {row.setQuantity}
                          {row.unit}
                        </span>
                      </>
                    ) : row.setQuantity !== "" ? (
                      <span>改为 {row.setQuantity}</span>
                    ) : null}
                    {row.status ? (
                      <span className="badge">{STATUS_LABELS[row.status]}</span>
                    ) : null}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      );
    }

    if (action.actionType === "inventory_consume") {
      const items = Array.isArray(payload.items) ? payload.items : [];
      const mealTitle =
        typeof payload.mealTitle === "string" ? payload.mealTitle : null;
      return (
        <div className="space-y-2.5 text-xs text-ink-2">
          {mealTitle ? (
            <div className="flex items-center gap-1.5">
              <span className="text-ink-3">关联菜品</span>
              <span className="badge badge-accent">{mealTitle}</span>
            </div>
          ) : null}
          <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-subtle/40">
            {items.map((raw, idx) => {
              const item =
                raw && typeof raw === "object"
                  ? (raw as Record<string, unknown>)
                  : {};
              const itemId =
                typeof item.itemId === "string" ? item.itemId : `#${idx + 1}`;
              const itemName =
                typeof item.itemName === "string" ? item.itemName : null;
              const deltaQty =
                typeof item.deltaQty === "number" ? item.deltaQty : null;
              const currentQty =
                typeof item.currentQuantity === "number"
                  ? item.currentQuantity
                  : null;
              const unit = typeof item.unit === "string" ? item.unit : "";
              const markConsumed = item.markConsumed === true;
              const reason =
                typeof item.reason === "string" ? item.reason : "";
              const afterQty =
                currentQty !== null && deltaQty !== null
                  ? Math.max(0, Number((currentQty - deltaQty).toFixed(2)))
                  : null;

              return (
                <li
                  key={idx}
                  className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5"
                >
                  <div className="min-w-0">
                    <span className="font-medium text-ink">
                      {itemName || reason || itemId}
                    </span>
                    {itemName && reason ? (
                      <span className="ml-2 text-[11px] text-ink-3">
                        {reason}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-1.5 tabular-nums">
                    {afterQty !== null && currentQty !== null ? (
                      <span className="inline-flex items-center gap-1 text-xs">
                        <span className="text-ink-3">
                          {currentQty}
                          {unit}
                        </span>
                        <ArrowRight className="h-3 w-3 text-ink-3" />
                        <span className="font-semibold text-ink">
                          {afterQty}
                          {unit}
                        </span>
                        <span className="badge badge-danger ml-1">
                          -{deltaQty}
                          {unit}
                        </span>
                      </span>
                    ) : markConsumed ? (
                      <span className="badge badge-warn">标记已用完</span>
                    ) : deltaQty !== null ? (
                      <span className="badge badge-danger">
                        扣减 {deltaQty}
                        {unit}
                      </span>
                    ) : (
                      <span className="badge">扣减库存</span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      );
    }

    if (action.actionType === "meal_adopt") {
      const title =
        typeof payload.title === "string" ? payload.title : action.title;
      const mealDate =
        typeof payload.mealDate === "string"
          ? payload.mealDate.slice(0, 10)
          : "";
      const mealSlot =
        typeof payload.mealSlot === "string" &&
        payload.mealSlot in MEAL_SLOT_LABELS
          ? MEAL_SLOT_LABELS[
              payload.mealSlot as keyof typeof MEAL_SLOT_LABELS
            ]
          : "未指定餐次";
      const notes = typeof payload.notes === "string" ? payload.notes : null;

      return (
        <div className="space-y-3 text-xs text-ink-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="badge badge-accent">{title}</span>
            {mealDate ? (
              <span className="badge tabular-nums">{mealDate}</span>
            ) : null}
            <span className="badge">{mealSlot}</span>
          </div>
          {notes ? (
            <p className="text-xs leading-relaxed text-ink-2">{notes}</p>
          ) : null}

          {adoptConsumeRows.length > 0 ? (
            <div className="space-y-1.5">
              <p className="text-[11px] font-medium text-ink-3">
                同步扣减库存（可取消勾选或微调扣减量）
              </p>
              <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-subtle/40">
                {adoptConsumeRows.map((row, idx) => (
                  <li
                    key={idx}
                    className={`flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5 transition-opacity ${
                      row.included ? "" : "opacity-50"
                    }`}
                  >
                    <label className="flex min-w-0 cursor-pointer items-center gap-2.5">
                      {isPending ? (
                        <input
                          type="checkbox"
                          checked={row.included}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setAdoptConsumeRows((prev) =>
                              prev.map((r, i) =>
                                i === idx ? { ...r, included: checked } : r,
                              ),
                            );
                          }}
                          className="checkbox"
                        />
                      ) : null}
                      <span className="min-w-0">
                        <span
                          className={`font-medium text-ink ${
                            row.included ? "" : "line-through"
                          }`}
                        >
                          {row.itemName}
                        </span>
                        {row.unitNote ? (
                          <span className="ml-1.5 text-[11px] text-ink-3">
                            （{row.unitNote}）
                          </span>
                        ) : null}
                      </span>
                    </label>

                    {isPending && row.included && !row.markConsumed ? (
                      <div className="flex items-center gap-1.5">
                        <span className="text-[11px] text-ink-3">扣减</span>
                        <input
                          type="number"
                          min="0.1"
                          step="any"
                          aria-label={`${row.itemName} 扣减数量`}
                          value={row.deltaQty}
                          onChange={(e) => {
                            const val = e.target.value;
                            setAdoptConsumeRows((prev) =>
                              prev.map((r, i) =>
                                i === idx ? { ...r, deltaQty: val } : r,
                              ),
                            );
                          }}
                          className="h-9 w-16 rounded-lg border border-line-strong/80 bg-canvas px-2 text-right text-base text-ink tabular-nums outline-none focus:border-ink/40 focus:ring-2 focus:ring-ink/8 md:h-8 md:text-xs"
                        />
                      </div>
                    ) : (
                      <span className="text-ink-2 tabular-nums">
                        {!row.included ? (
                          <span className="text-ink-3">本次不扣减</span>
                        ) : row.markConsumed ? (
                          <span className="badge badge-warn">标记用完</span>
                        ) : row.deltaQty ? (
                          <span className="badge badge-danger">
                            扣减 {row.deltaQty}
                          </span>
                        ) : (
                          "扣减库存"
                        )}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="text-xs text-ink-3">
              仅记录本餐餐史（无关联扣减库存项）
            </p>
          )}
        </div>
      );
    }

    if (action.actionType === "meal_log_record") {
      const title =
        typeof payload.title === "string" ? payload.title : action.title;
      const mealDate =
        typeof payload.mealDate === "string"
          ? payload.mealDate.slice(0, 10)
          : "";
      const mealSlot =
        typeof payload.mealSlot === "string" &&
        payload.mealSlot in MEAL_SLOT_LABELS
          ? MEAL_SLOT_LABELS[
              payload.mealSlot as keyof typeof MEAL_SLOT_LABELS
            ]
          : "未指定餐次";
      const usedItems = Array.isArray(payload.usedItems)
        ? payload.usedItems
        : [];
      const notes = typeof payload.notes === "string" ? payload.notes : null;

      return (
        <div className="space-y-2.5 text-xs text-ink-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="badge badge-accent">{title}</span>
            {mealDate ? (
              <span className="badge tabular-nums">{mealDate}</span>
            ) : null}
            <span className="badge">{mealSlot}</span>
          </div>
          {notes ? (
            <p className="text-xs leading-relaxed text-ink-2">{notes}</p>
          ) : null}
          {usedItems.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-ink-3">涉及食材：</span>
              {usedItems.map((u, idx) => {
                if (!u || typeof u !== "object") return null;
                const rec = u as Record<string, unknown>;
                const name = typeof rec.name === "string" ? rec.name : "";
                if (!name) return null;
                const qty =
                  typeof rec.quantity === "number" ? ` ${rec.quantity}` : "";
                const unit = typeof rec.unit === "string" ? rec.unit : "";
                return (
                  <span
                    key={idx}
                    className="inline-flex items-center rounded-md bg-muted px-2 py-0.5 text-[11px] font-medium text-ink tabular-nums"
                  >
                    {name}
                    {qty}
                    {unit}
                  </span>
                );
              })}
            </div>
          ) : null}
        </div>
      );
    }

    if (action.actionType === "shopping_list_add") {
      const reason =
        typeof payload.reason === "string" ? payload.reason : null;
      return (
        <div className="space-y-2.5 text-xs text-ink-2">
          {reason ? (
            <p className="text-xs leading-relaxed text-ink-2">{reason}</p>
          ) : null}
          <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-subtle/40">
            {shoppingRows.map((row, idx) => (
              <li
                key={idx}
                className={`flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5 transition-opacity ${
                  row.included ? "" : "opacity-50"
                }`}
              >
                <label className="flex min-w-0 cursor-pointer items-center gap-2.5">
                  {isPending ? (
                    <input
                      type="checkbox"
                      checked={row.included}
                      onChange={(e) =>
                        setShoppingRows((prev) =>
                          prev.map((r, i) =>
                            i === idx
                              ? { ...r, included: e.target.checked }
                              : r,
                          ),
                        )
                      }
                      className="checkbox"
                    />
                  ) : null}
                  <span className="min-w-0">
                    <span
                      className={`font-medium text-ink ${
                        row.included ? "" : "line-through"
                      }`}
                    >
                      {row.name}
                    </span>
                    {row.notes ? (
                      <span className="ml-1.5 text-[11px] text-ink-3">
                        ({row.notes})
                      </span>
                    ) : null}
                  </span>
                </label>
                {isPending ? (
                  <div className="flex items-center gap-1.5">
                    <input
                      type="number"
                      min="0"
                      step="any"
                      placeholder="数量"
                      aria-label={`${row.name} 数量`}
                      value={row.quantity}
                      onChange={(e) =>
                        setShoppingRows((prev) =>
                          prev.map((r, i) =>
                            i === idx ? { ...r, quantity: e.target.value } : r,
                          ),
                        )
                      }
                      className="h-9 w-16 rounded-lg border border-line-strong/80 bg-canvas px-2 text-right text-base text-ink tabular-nums outline-none focus:border-ink/40 focus:ring-2 focus:ring-ink/8 md:h-8 md:text-xs"
                    />
                    <input
                      type="text"
                      placeholder="单位"
                      aria-label={`${row.name} 单位`}
                      value={row.unit}
                      onChange={(e) =>
                        setShoppingRows((prev) =>
                          prev.map((r, i) =>
                            i === idx ? { ...r, unit: e.target.value } : r,
                          ),
                        )
                      }
                      className="h-9 w-14 rounded-lg border border-line-strong/80 bg-canvas px-2 text-base text-ink outline-none focus:border-ink/40 focus:ring-2 focus:ring-ink/8 md:h-8 md:text-xs"
                    />
                  </div>
                ) : (
                  <span className="font-medium text-ink tabular-nums">
                    {row.quantity ? `${row.quantity}${row.unit}` : "待买"}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      );
    }

    // profile_update
    const patch =
      payload.patch && typeof payload.patch === "object"
        ? (payload.patch as Record<string, unknown>)
        : {};
    const reason = typeof payload.reason === "string" ? payload.reason : null;
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    const allergenEntry = entries.find(([k]) => k === "allergens");
    const otherEntries = entries.filter(([k]) => k !== "allergens");

    function formatPatchValue(key: string, value: unknown): string {
      if (key === "pantryStaples" && Array.isArray(value)) {
        return (
          value
            .map((s) =>
              s && typeof s === "object" && "name" in s
                ? String((s as { name: unknown }).name)
                : "",
            )
            .filter(Boolean)
            .join("、") || "（清空）"
        );
      }
      if (Array.isArray(value)) {
        return value.map(String).join("、") || "（清空）";
      }
      return String(value ?? "不限");
    }

    return (
      <div className="space-y-2.5 text-xs text-ink-2">
        {reason ? (
          <p className="text-xs leading-relaxed text-ink-2">{reason}</p>
        ) : null}

        {allergenEntry ? (
          <div className="notice notice-danger py-2.5 text-xs">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0 space-y-0.5">
              <div className="font-semibold">
                {PROFILE_FIELD_LABELS.allergens}变更（请仔细核对）
              </div>
              <div>{formatPatchValue("allergens", allergenEntry[1])}</div>
            </div>
          </div>
        ) : null}

        {otherEntries.length > 0 ? (
          <dl className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-subtle/40">
            {otherEntries.map(([k, v]) => (
              <div
                key={k}
                className="flex flex-wrap items-baseline justify-between gap-2 px-3.5 py-2"
              >
                <dt className="font-medium text-ink">
                  {PROFILE_FIELD_LABELS[k] ?? k}
                </dt>
                <dd className="text-ink-2">{formatPatchValue(k, v)}</dd>
              </div>
            ))}
          </dl>
        ) : null}
      </div>
    );
  }

  // Compact settled state (approved / rejected / expired)
  if (!isPending) {
    const compactSummary = getCompactSummary();
    return (
      <div className="overflow-hidden rounded-xl bg-subtle/85 transition-colors animate-fade-in">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-canvas">
              {icon}
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                {action.title && action.title !== typeLabel ? (
                  <>
                    <span className="text-[11px] font-medium text-ink-3">
                      {typeLabel}
                    </span>
                    <span className="text-ink-3">·</span>
                    <span className="truncate text-xs font-semibold text-ink">
                      {action.title}
                    </span>
                  </>
                ) : (
                  <span className="truncate text-xs font-semibold text-ink">
                    {typeLabel}
                  </span>
                )}
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                {action.status === "approved" ? (
                  <span className="inline-flex items-center gap-1 font-medium text-ok">
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                    已更新
                  </span>
                ) : action.status === "rejected" ? (
                  <span className="inline-flex items-center gap-1 text-ink-3">
                    <XCircle className="h-3.5 w-3.5 shrink-0" />
                    已取消，未做改动
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-ink-3">
                    <Clock className="h-3.5 w-3.5 shrink-0" />
                    已过期，未做改动
                  </span>
                )}
                {compactSummary ? (
                  <span className="truncate text-[11px] text-ink-3">
                    · {compactSummary}
                  </span>
                ) : null}
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <span className={statusBadgeClass}>{statusLabel}</span>
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              aria-expanded={expanded}
              className="icon-btn icon-btn-sm"
              aria-label={expanded ? "收起明细" : "展开明细"}
              title={expanded ? "收起明细" : "展开明细"}
            >
              {expanded ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
        </div>

        {expanded ? (
          <div className="border-t border-line/70 px-4 py-3">
            {renderDetails()}
          </div>
        ) : null}
      </div>
    );
  }

  // Active pending confirmation card (soft surface confirmation slip)
  return (
    <div className="overflow-hidden rounded-xl bg-subtle animate-fade-in">
      {/* Header */}
      <div className="flex items-start justify-between gap-3 px-4 pt-3.5 pb-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-canvas">
            {icon}
          </div>
          <div className="min-w-0">
            {action.title && action.title !== typeLabel ? (
              <>
                <p className="text-[11px] font-medium text-ink-3">
                  {typeLabel}
                </p>
                <h4 className="truncate text-[14px] font-semibold text-ink">
                  {action.title}
                </h4>
              </>
            ) : (
              <h4 className="truncate text-[14px] font-semibold text-ink">
                {typeLabel}
              </h4>
            )}
          </div>
        </div>
        <span className={statusBadgeClass}>{statusLabel}</span>
      </div>

      {/* Body */}
      <div className="space-y-3 px-4 py-2">
        {safetyWarnings.length > 0 ? (
          <div className="notice notice-danger py-2.5 text-xs">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0 space-y-0.5">
              <div className="font-semibold">安全 / 过敏原提示</div>
              <ul className="space-y-0.5">
                {safetyWarnings.map((w, idx) => (
                  <li key={idx}>{w}</li>
                ))}
              </ul>
            </div>
          </div>
        ) : null}

        {renderDetails()}

        {errorMsg ? (
          <div className="notice notice-danger py-2.5 text-xs">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        ) : null}
      </div>

      {/* Action bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-2 pb-3.5">
        <span className="hidden text-xs text-ink-3 sm:inline">
          {getSelectionHint()}
        </span>
        <div className="flex w-full items-center justify-end gap-2 sm:w-auto">
          <button
            type="button"
            disabled={submitting !== null}
            onClick={() => void handle("reject")}
            className="btn btn-ghost flex-1 sm:flex-initial"
          >
            {submitting === "reject" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : null}
            取消
          </button>
          <button
            type="button"
            disabled={
              submitting !== null ||
              (action.actionType === "shopping_list_add" &&
                shoppingRows.every((r) => !r.included))
            }
            onClick={() => void handle("approve")}
            className="btn btn-primary flex-1 sm:flex-initial"
          >
            {submitting === "approve" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <ClipboardCheck className="h-3.5 w-3.5" />
            )}
            {action.actionType === "meal_adopt"
              ? adoptConsumeRows.some((r) => r.included)
                ? "采纳并更新库存"
                : "确认采纳"
              : "确认生效"}
          </button>
        </div>
      </div>
    </div>
  );
}
