import { useState } from "react";
import {
  CheckCircle2,
  ClipboardCheck,
  Loader2,
  PackageMinus,
  ShieldAlert,
  UserCog,
  UtensilsCrossed,
  XCircle,
} from "lucide-react";
import type { PendingAction } from "@agent-meal/protocol";
import {
  MEAL_SLOT_LABELS,
  PENDING_ACTION_STATUS_LABELS,
  PENDING_ACTION_TYPE_LABELS,
} from "../lib/format";

interface PendingActionCardProps {
  action: PendingAction;
  onDecide: (id: string, decision: "approve" | "reject") => Promise<void>;
}

function renderPayloadDetails(action: PendingAction) {
  const payload = action.payload;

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
            const reason = typeof item.reason === "string" ? item.reason : "";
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

  if (action.actionType === "meal_log_record") {
    const title = typeof payload.title === "string" ? payload.title : action.title;
    const mealDate =
      typeof payload.mealDate === "string" ? payload.mealDate.slice(0, 10) : "";
    const mealSlot =
      typeof payload.mealSlot === "string" && payload.mealSlot in MEAL_SLOT_LABELS
        ? MEAL_SLOT_LABELS[payload.mealSlot as keyof typeof MEAL_SLOT_LABELS]
        : "未指定餐次";
    const usedItems = Array.isArray(payload.usedItems) ? payload.usedItems : [];
    return (
      <div className="space-y-2 text-xs text-ink-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="badge text-ink">{title}</span>
          {mealDate ? <span className="badge tabular-nums">{mealDate}</span> : null}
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

export function PendingActionCard({
  action,
  onDecide,
}: PendingActionCardProps) {
  const [submitting, setSubmitting] = useState<"approve" | "reject" | null>(
    null,
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const icon =
    action.actionType === "inventory_consume" ? (
      <PackageMinus className="h-4 w-4 text-ink-2" strokeWidth={1.75} />
    ) : action.actionType === "meal_log_record" ? (
      <UtensilsCrossed className="h-4 w-4 text-accent" strokeWidth={1.75} />
    ) : (
      <UserCog className="h-4 w-4 text-info" strokeWidth={1.75} />
    );

  const statusBadgeClass =
    action.status === "pending"
      ? "badge badge-warn"
      : action.status === "approved"
        ? "badge badge-ok"
        : "badge";

  async function handle(decision: "approve" | "reject") {
    setErrorMsg(null);
    setSubmitting(decision);
    try {
      await onDecide(action.id, decision);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "提交确认失败，请重试。",
      );
    } finally {
      setSubmitting(null);
    }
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

      <div className="mb-3.5">{renderPayloadDetails(action)}</div>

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
            disabled={submitting !== null}
            onClick={() => void handle("approve")}
            className="btn btn-primary flex-1"
          >
            {submitting === "approve" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <ClipboardCheck className="h-3.5 w-3.5" />
            )}
            确认生效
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
        <div className="flex items-center gap-1.5 text-xs text-ok">
          <CheckCircle2 className="h-3.5 w-3.5" />
          <span>已确认并写入本地数据库</span>
        </div>
      ) : (
        <div className="flex items-center gap-1.5 text-xs text-ink-3">
          <XCircle className="h-3.5 w-3.5" />
          <span>
            {action.status === "rejected"
              ? "已取消，未修改本地数据"
              : "建议已过期，未生效"}
          </span>
        </div>
      )}
    </div>
  );
}
