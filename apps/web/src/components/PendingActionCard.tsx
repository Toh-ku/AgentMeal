import { useEffect, useState } from "react";
import {
  CheckCircle2,
  ChefHat,
  ClipboardCheck,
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
        typeof rec.itemName === "string"
          ? rec.itemName
          : reason || itemId,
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
      setQuantity:
        typeof rec.setQuantity === "number" && Number.isFinite(rec.setQuantity)
          ? String(rec.setQuantity)
          : "",
      status,
      reason: typeof rec.reason === "string" ? rec.reason : "",
    };
  });
}

export function PendingActionCard({
  action,
  onDecide,
}: PendingActionCardProps) {
  const [submitting, setSubmitting] = useState<"approve" | "reject" | null>(
    null,
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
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

  const icon =
    action.actionType === "inventory_add" ? (
      <PackagePlus className="h-4 w-4 text-accent" strokeWidth={1.75} />
    ) : action.actionType === "inventory_adjust" ? (
      <SlidersHorizontal className="h-4 w-4 text-ink-2" strokeWidth={1.75} />
    ) : action.actionType === "inventory_consume" ? (
      <PackageMinus className="h-4 w-4 text-ink-2" strokeWidth={1.75} />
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

  function renderDetails() {
    const payload = action.payload;

    if (action.actionType === "inventory_add") {
      const reason =
        typeof payload.reason === "string" ? payload.reason : null;
      return (
        <div className="space-y-2 text-xs text-ink-2">
          {reason ? <p>来源说明：{reason}</p> : null}
          <ul className="space-y-1.5">
            {addRows.map((row, idx) => (
              <li
                key={idx}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-subtle px-3 py-2"
              >
                <div className="min-w-0">
                  <span className="font-medium text-ink">{row.name}</span>
                  {row.estimatedShelfLifeDays ? (
                    <span className="ml-2 text-[11px] text-ink-3 tabular-nums">
                      约 {row.estimatedShelfLifeDays} 天保质期
                    </span>
                  ) : null}
                </div>
                {action.status === "pending" ? (
                  <div className="flex items-center gap-1.5">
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
                      className="h-8 w-16 rounded-md border border-line bg-canvas px-2 text-right text-base text-ink tabular-nums md:text-xs"
                    />
                    <span className="text-ink-2">{row.unit}</span>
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
                      className="h-8 rounded-md border border-line bg-canvas px-1.5 text-base text-ink md:text-xs"
                    >
                      <option value="fridge">{LOCATION_LABELS.fridge}</option>
                      <option value="freezer">{LOCATION_LABELS.freezer}</option>
                      <option value="pantry">{LOCATION_LABELS.pantry}</option>
                    </select>
                  </div>
                ) : (
                  <span className="text-ink-2 tabular-nums">
                    +{row.quantity} {row.unit} · {LOCATION_LABELS[row.location]}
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
        <div className="space-y-2 text-xs text-ink-2">
          {summary ? <p>盘点说明：{summary}</p> : null}
          <ul className="space-y-1.5">
            {adjustRows.map((row, idx) => (
              <li
                key={idx}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-subtle px-3 py-2"
              >
                <div className="min-w-0">
                  <span className="font-medium text-ink">{row.itemName}</span>
                  {row.reason ? (
                    <span className="ml-2 text-[11px] text-ink-3">
                      {row.reason}
                    </span>
                  ) : null}
                </div>
                {action.status === "pending" ? (
                  <div className="flex items-center gap-1.5">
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
                      className="h-8 w-16 rounded-md border border-line bg-canvas px-2 text-right text-base text-ink tabular-nums md:text-xs"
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
                      className="h-8 rounded-md border border-line bg-canvas px-1.5 text-base text-ink md:text-xs"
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
                  <span className="text-ink-2 tabular-nums">
                    {row.setQuantity !== "" ? `改为 ${row.setQuantity}` : ""}
                    {row.status
                      ? `${row.setQuantity !== "" ? " · " : ""}${STATUS_LABELS[row.status]}`
                      : ""}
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
        <div className="space-y-1.5 text-xs text-ink-2">
          {mealTitle ? (
            <p>
              关联菜品：<span className="font-medium text-ink">{mealTitle}</span>
            </p>
          ) : null}
          <ul className="space-y-1">
            {items.map((raw, idx) => {
              const item =
                raw && typeof raw === "object"
                  ? (raw as Record<string, unknown>)
                  : {};
              const itemId =
                typeof item.itemId === "string" ? item.itemId : `#${idx + 1}`;
              const deltaQty =
                typeof item.deltaQty === "number" ? item.deltaQty : null;
              const markConsumed = item.markConsumed === true;
              const reason =
                typeof item.reason === "string" ? item.reason : "";
              return (
                <li
                  key={idx}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-subtle px-3 py-1.5"
                >
                  <span className="font-medium text-ink">
                    {reason || itemId}
                  </span>
                  <span className="text-ink-2 tabular-nums">
                    {markConsumed
                      ? "标记已用完"
                      : deltaQty !== null
                        ? `扣减 ${deltaQty}`
                        : "扣减库存"}
                  </span>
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
        <div className="space-y-2.5 text-xs text-ink-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="badge badge-accent text-accent">{title}</span>
            {mealDate ? (
              <span className="badge tabular-nums">{mealDate}</span>
            ) : null}
            <span className="badge">{mealSlot}</span>
          </div>
          {notes ? <p className="text-ink-2">{notes}</p> : null}

          {adoptConsumeRows.length > 0 ? (
            <div className="space-y-1.5">
              <p className="text-[11px] font-medium text-ink-3">
                同步扣减库存（可取消勾选或微调扣减量）：
              </p>
              <ul className="space-y-1.5">
                {adoptConsumeRows.map((row, idx) => (
                  <li
                    key={idx}
                    className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 ${
                      row.included
                        ? "border-line bg-subtle"
                        : "border-line/60 bg-canvas opacity-55"
                    }`}
                  >
                    <label className="flex min-w-0 cursor-pointer items-center gap-2">
                      {action.status === "pending" ? (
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
                          className="h-4 w-4 accent-[var(--color-accent)]"
                        />
                      ) : null}
                      <span className="min-w-0">
                        <span className="font-medium text-ink">
                          {row.itemName}
                        </span>
                        {row.unitNote ? (
                          <span className="ml-1.5 text-[11px] text-ink-3">
                            （{row.unitNote}）
                          </span>
                        ) : null}
                      </span>
                    </label>

                    {action.status === "pending" &&
                    row.included &&
                    !row.markConsumed ? (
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
                          className="h-8 w-16 rounded-md border border-line bg-canvas px-2 text-right text-base text-ink tabular-nums md:text-xs"
                        />
                      </div>
                    ) : (
                      <span className="text-ink-2 tabular-nums">
                        {!row.included
                          ? "本次不扣减"
                          : row.markConsumed
                            ? "标记用完"
                            : row.deltaQty
                              ? `扣减 ${row.deltaQty}`
                              : "扣减库存"}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="text-[11px] text-ink-3">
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
      return (
        <div className="space-y-2 text-xs text-ink-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="badge text-ink">{title}</span>
            {mealDate ? (
              <span className="badge tabular-nums">{mealDate}</span>
            ) : null}
            <span className="badge">{mealSlot}</span>
          </div>
          {usedItems.length > 0 ? (
            <p className="text-ink-2">
              涉及食材：
              {usedItems
                .map((u) => {
                  if (!u || typeof u !== "object") return "";
                  const rec = u as Record<string, unknown>;
                  const name = typeof rec.name === "string" ? rec.name : "";
                  const qty =
                    typeof rec.quantity === "number" ? ` ${rec.quantity}` : "";
                  const unit = typeof rec.unit === "string" ? rec.unit : "";
                  return `${name}${qty}${unit}`;
                })
                .filter(Boolean)
                .join("、")}
            </p>
          ) : null}
        </div>
      );
    }

    if (action.actionType === "shopping_list_add") {
      const reason =
        typeof payload.reason === "string" ? payload.reason : null;
      return (
        <div className="space-y-2 text-xs text-ink-2">
          {reason ? <p>加购原因：{reason}</p> : null}
          <ul className="space-y-1.5">
            {shoppingRows.map((row, idx) => (
              <li
                key={idx}
                className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 ${
                  row.included
                    ? "border-line bg-subtle"
                    : "border-line/60 bg-canvas opacity-55"
                }`}
              >
                <label className="flex min-w-0 items-center gap-2">
                  {action.status === "pending" ? (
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
                      className="h-3.5 w-3.5 accent-accent"
                    />
                  ) : null}
                  <span className="font-medium text-ink">{row.name}</span>
                  {row.notes ? (
                    <span className="text-[11px] text-ink-3">({row.notes})</span>
                  ) : null}
                </label>
                {action.status === "pending" ? (
                  <div className="flex items-center gap-1.5">
                    <input
                      type="number"
                      min="0"
                      step="any"
                      placeholder="数量"
                      value={row.quantity}
                      onChange={(e) =>
                        setShoppingRows((prev) =>
                          prev.map((r, i) =>
                            i === idx ? { ...r, quantity: e.target.value } : r,
                          ),
                        )
                      }
                      className="input h-7 w-16 px-2 text-xs tabular-nums"
                    />
                    <input
                      type="text"
                      placeholder="单位"
                      value={row.unit}
                      onChange={(e) =>
                        setShoppingRows((prev) =>
                          prev.map((r, i) =>
                            i === idx ? { ...r, unit: e.target.value } : r,
                          ),
                        )
                      }
                      className="input h-7 w-14 px-2 text-xs"
                    />
                  </div>
                ) : (
                  <span className="text-ink-2 tabular-nums">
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
    const fieldLabels: Record<string, string> = {
      allergens: "过敏原（安全红线）",
      dislikes: "忌口",
      tastes: "口味偏好",
      defaultServings: "默认人数",
      appliances: "可用厨具",
      pantryStaples: "常备调料",
      defaultMaxPrepMinutes: "默认耗时上限（分钟）",
    };

    return (
      <div className="space-y-1.5 text-xs text-ink-2">
        {reason ? <p>原因：{reason}</p> : null}
        <div className="space-y-1">
          {entries.map(([k, v]) => {
            let display: string;
            if (k === "pantryStaples" && Array.isArray(v)) {
              display = v
                .map((s) =>
                  s && typeof s === "object" && "name" in s
                    ? `${String((s as { name: unknown }).name)}`
                    : "",
                )
                .filter(Boolean)
                .join("、");
            } else if (Array.isArray(v)) {
              display = v.map(String).join("、") || "（清空）";
            } else {
              display = String(v ?? "不限");
            }
            return (
              <div
                key={k}
                className={`rounded-md border px-3 py-1.5 ${
                  k === "allergens"
                    ? "border-danger-strong/20 bg-danger-soft text-danger-strong"
                    : "border-line bg-subtle text-ink-2"
                }`}
              >
                <span className="font-medium text-ink">
                  {fieldLabels[k] ?? k}：
                </span>
                <span>{display}</span>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div
      className={`rounded-xl border bg-canvas p-4 ${
        action.status === "pending"
          ? "border-line-strong shadow-[0_2px_10px_rgba(0,0,0,0.04)]"
          : "border-line"
      }`}
    >
      <div className="mb-3 flex items-start justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-line bg-subtle">
            {icon}
          </div>
          <div>
            <p className="text-[11px] font-medium text-ink-3">
              {PENDING_ACTION_TYPE_LABELS[action.actionType]}
            </p>
            <h4 className="text-[13px] font-semibold text-ink">
              {action.title}
            </h4>
          </div>
        </div>
        <span className={statusBadgeClass}>
          {PENDING_ACTION_STATUS_LABELS[action.status]}
        </span>
      </div>

      <div className="mb-3.5">{renderDetails()}</div>

      {errorMsg ? (
        <div className="notice notice-danger mb-3 py-2 text-xs">
          <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      ) : null}

      {action.status === "pending" ? (
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={
              submitting !== null ||
              (action.actionType === "shopping_list_add" &&
                shoppingRows.every((r) => !r.included))
            }
            onClick={() => void handle("approve")}
            className="btn btn-primary flex-1"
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
          <button
            type="button"
            disabled={submitting !== null}
            onClick={() => void handle("reject")}
            className="btn btn-secondary"
          >
            {submitting === "reject" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <XCircle className="h-3.5 w-3.5" />
            )}
            取消
          </button>
        </div>
      ) : action.status === "approved" ? (
        <div className="flex items-center gap-1.5 text-xs font-medium text-ok">
          <CheckCircle2 className="h-3.5 w-3.5" />
          已确认并同步至本地数据
        </div>
      ) : null}
    </div>
  );
}
