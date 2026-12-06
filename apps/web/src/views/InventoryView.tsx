import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Clock,
  Loader2,
  Pencil,
  Plus,
  Search,
  Trash2,
} from "lucide-react";
import type {
  CreateInventoryItemInput,
  InventoryItem,
  InventoryStatus,
  StorageLocation,
  UpdateInventoryItemInput,
} from "@agent-meal/protocol";
import { api } from "../lib/api";
import {
  formatDateShort,
  getDaysRemaining,
  LOCATION_LABELS,
  STATUS_LABELS,
} from "../lib/format";
import { ManualInventoryModal } from "../components/ManualInventoryModal";
import { ReceiptIntakeModal } from "../components/ReceiptIntakeModal";

interface InventoryViewProps {
  onDataMutated: () => void;
}

export function InventoryView({ onDataMutated }: InventoryViewProps) {
  const [items, setItems] = useState<InventoryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const [locationFilter, setLocationFilter] = useState<StorageLocation | "all">(
    "all",
  );
  const [statusFilter, setStatusFilter] = useState<
    "in_stock" | "all" | InventoryStatus
  >("in_stock");
  const [searchQuery, setSearchQuery] = useState("");

  const [showReceiptModal, setShowReceiptModal] = useState(false);
  const [showManualModal, setShowManualModal] = useState(false);
  const [editingItem, setEditingItem] = useState<InventoryItem | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadInventory = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const list = await api.listInventory();
      setItems(list);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "加载库存失败。");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadInventory();
  }, [loadInventory]);

  function showToast(msg: string) {
    setToastMsg(msg);
    setTimeout(() => {
      setToastMsg((cur) => (cur === msg ? null : cur));
    }, 3500);
  }

  const { expiredItems, expiringSoonItems } = useMemo(() => {
    const expired: InventoryItem[] = [];
    const soon: InventoryItem[] = [];
    for (const item of items) {
      if (item.status === "consumed" || item.status === "discarded") continue;
      const days = getDaysRemaining(item.expiresAt);
      if (days === null) continue;
      if (days < 0) expired.push(item);
      else if (days <= 3) soon.push(item);
    }
    return { expiredItems: expired, expiringSoonItems: soon };
  }, [items]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items
      .filter((item) => {
        if (locationFilter !== "all" && item.location !== locationFilter) {
          return false;
        }
        if (statusFilter === "in_stock") {
          if (item.status === "consumed" || item.status === "discarded") {
            return false;
          }
        } else if (statusFilter !== "all" && item.status !== statusFilter) {
          return false;
        }
        if (q.length > 0) {
          const hay =
            `${item.name} ${item.category} ${item.notes ?? ""}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const da = getDaysRemaining(a.expiresAt) ?? 9999;
        const db = getDaysRemaining(b.expiresAt) ?? 9999;
        return da - db;
      });
  }, [items, locationFilter, statusFilter, searchQuery]);

  async function handleCreate(input: CreateInventoryItemInput) {
    await api.createInventoryItem(input);
    await loadInventory();
    onDataMutated();
    showToast(`已添加「${input.name}」`);
  }

  async function handleUpdate(id: string, input: UpdateInventoryItemInput) {
    await api.updateInventoryItem(id, input);
    await loadInventory();
    onDataMutated();
    showToast("食材已更新");
  }

  async function handleQuickMarkConsumed(item: InventoryItem) {
    setBusyId(item.id);
    try {
      await api.updateInventoryItem(item.id, {
        status: "consumed",
        quantity: 0,
      });
      await loadInventory();
      onDataMutated();
      showToast(`已将「${item.name}」标为用完`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "操作失败。");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(item: InventoryItem) {
    setBusyId(item.id);
    try {
      await api.deleteInventoryItem(item.id);
      await loadInventory();
      onDataMutated();
      showToast(`已删除「${item.name}」`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "删除失败。");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="relative h-full overflow-y-auto bg-canvas">
      <div className="page pb-24 md:pb-10">
        {/* Header & primary actions */}
        <div className="page-header">
          <div>
            <h2 className="page-title">食材库存</h2>
            <p className="page-desc">
              按批次记录采购与保质期，临期食材自动排在前面。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowReceiptModal(true)}
              className="btn btn-primary hidden md:inline-flex"
            >
              <Camera className="h-3.5 w-3.5" />
              拍照/小票录入
            </button>
            <button
              type="button"
              onClick={() => {
                setEditingItem(null);
                setShowManualModal(true);
              }}
              className="btn btn-secondary"
            >
              <Plus className="h-3.5 w-3.5" />
              手动添加
            </button>
          </div>
        </div>

        {/* Toast */}
        {toastMsg ? (
          <div className="notice notice-ok mb-5 text-xs font-medium">
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{toastMsg}</span>
          </div>
        ) : null}

        {/* Expiring / expired summary banner */}
        {expiredItems.length > 0 || expiringSoonItems.length > 0 ? (
          <div className="mb-5 grid gap-3 sm:grid-cols-2">
            {expiredItems.length > 0 ? (
              <div className="notice notice-danger flex-col gap-1">
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  已过期 {expiredItems.length} 项（请检查是否可继续食用）
                </div>
                <p className="w-full truncate text-xs opacity-85">
                  {expiredItems.map((i) => i.name).join("、")}
                </p>
              </div>
            ) : null}
            {expiringSoonItems.length > 0 ? (
              <div className="notice notice-warn flex-col gap-1">
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                  <Clock className="h-3.5 w-3.5 shrink-0" />
                  3 天内临期 {expiringSoonItems.length} 项（建议优先消耗）
                </div>
                <p className="w-full truncate text-xs opacity-85">
                  {expiringSoonItems.map((i) => i.name).join("、")}
                </p>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Filters */}
        <div className="mb-5 flex flex-col gap-2.5 md:flex-row md:flex-wrap md:items-center md:gap-2">
          <div className="relative w-full md:min-w-[200px] md:flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-4 h-4 w-4 -translate-y-1/2 text-ink-3 md:left-3.5 md:h-3.5 md:w-3.5" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索食材名或备注..."
              className="input h-10 rounded-full bg-muted pl-10 focus:bg-canvas md:h-9 md:pl-9 md:text-[13.5px]"
            />
          </div>

          <div className="no-scrollbar flex items-center gap-2 overflow-x-auto md:overflow-visible">
            <div className="flex shrink-0 items-center rounded-full bg-muted p-1">
              {(["all", "fridge", "freezer", "pantry"] as const).map((loc) => (
                <button
                  key={loc}
                  type="button"
                  onClick={() => setLocationFilter(loc)}
                  className={`h-8 shrink-0 cursor-pointer rounded-full px-3 text-xs whitespace-nowrap transition-colors md:h-7 md:px-3 ${
                    locationFilter === loc
                      ? "bg-canvas font-medium text-ink shadow-2xs"
                      : "text-ink-2 hover:text-ink"
                  }`}
                >
                  {loc === "all" ? "全部位置" : LOCATION_LABELS[loc]}
                </button>
              ))}
            </div>

            <select
              aria-label="按库存状态筛选"
              value={statusFilter}
              onChange={(e) =>
                setStatusFilter(
                  e.target.value as "in_stock" | "all" | InventoryStatus,
                )
              }
              className="input h-9 w-auto shrink-0 rounded-full bg-canvas py-0 text-xs md:h-9"
            >
              <option value="in_stock">在库（充足/偏少）</option>
              <option value="all">全部状态</option>
              <option value="active">仅充足</option>
              <option value="low">仅偏少</option>
              <option value="consumed">已用完</option>
              <option value="discarded">已丢弃</option>
            </select>
          </div>
        </div>

        {errorMsg ? (
          <div className="notice notice-danger mb-5 text-xs">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        ) : null}

        {/* Inventory list */}
        {loading ? (
          <div className="flex items-center justify-center py-16 text-[13px] text-ink-3">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            正在读取库存...
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="empty">
            <p className="font-medium text-ink-2">
              {items.length === 0
                ? "冰箱还是空的"
                : "当前筛选条件下没有匹配的食材"}
            </p>
            <p className="text-xs text-ink-3">
              {items.length === 0
                ? "上传一张买菜小票或订单截图，几秒就能批量入库。"
                : "试试切换存储位置或清空搜索词。"}
            </p>
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            {filteredItems.map((item) => {
              const days = getDaysRemaining(item.expiresAt);
              const isInactive =
                item.status === "consumed" || item.status === "discarded";
              const expiryBadge =
                isInactive || days === null ? null : days < 0 ? (
                  <span className="badge badge-danger tabular-nums">
                    已过期 {Math.abs(days)} 天
                  </span>
                ) : days === 0 ? (
                  <span className="badge badge-danger">今天到期</span>
                ) : days <= 3 ? (
                  <span className="badge badge-warn tabular-nums">
                    剩 {days} 天
                  </span>
                ) : (
                  <span className="badge tabular-nums">剩 {days} 天</span>
                );

              return (
                <div
                  key={item.id}
                  className={`card flex flex-col justify-between p-4 transition-colors ${
                    !isInactive && days !== null && days < 0
                      ? "border-danger-strong/30"
                      : !isInactive && days !== null && days <= 3
                        ? "border-warn/35"
                        : "hover:border-line-strong"
                  }`}
                >
                  <div>
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <h3 className="truncate text-sm font-semibold text-ink">
                          {item.name}
                        </h3>
                        <p className="mt-0.5 text-xs text-ink-3">
                          {LOCATION_LABELS[item.location]} ·{" "}
                          {STATUS_LABELS[item.status]} · 购于{" "}
                          {formatDateShort(item.purchasedAt)}
                        </p>
                      </div>
                      <span className="shrink-0 rounded-md bg-muted px-2 py-1 text-xs font-semibold text-ink tabular-nums">
                        {item.quantity} {item.unit}
                      </span>
                    </div>

                    <div className="mt-2.5 flex flex-wrap items-center gap-2">
                      {expiryBadge}
                      {item.expiresAt ? (
                        <span className="text-[11px] text-ink-3 tabular-nums">
                          保质期 {formatDateShort(item.expiresAt)}
                        </span>
                      ) : null}
                    </div>

                    {item.notes ? (
                      <p className="mt-2.5 rounded-md bg-subtle px-2.5 py-1.5 text-xs text-ink-2">
                        {item.notes}
                      </p>
                    ) : null}
                  </div>

                  <div className="mt-3.5 flex items-center justify-end gap-1 border-t border-line pt-2.5">
                    {!isInactive ? (
                      <button
                        type="button"
                        disabled={busyId === item.id}
                        onClick={() => void handleQuickMarkConsumed(item)}
                        className="btn btn-ghost btn-sm text-accent hover:bg-accent-soft hover:text-accent"
                      >
                        标为用完
                      </button>
                    ) : null}
                    <button
                      type="button"
                      disabled={busyId === item.id}
                      onClick={() => {
                        setEditingItem(item);
                        setShowManualModal(true);
                      }}
                      className="btn btn-ghost btn-sm"
                    >
                      <Pencil className="h-3 w-3" />
                      编辑
                    </button>
                    <button
                      type="button"
                      disabled={busyId === item.id}
                      onClick={() => void handleDelete(item)}
                      className="btn btn-ghost btn-sm text-danger-strong hover:bg-danger-soft hover:text-danger-strong"
                    >
                      <Trash2 className="h-3 w-3" />
                      删除
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Mobile thumb-zone primary action */}
      <button
        type="button"
        onClick={() => setShowReceiptModal(true)}
        className="btn btn-primary fixed right-4 bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-30 h-12 rounded-full px-5 text-sm shadow-lg md:hidden"
      >
        <Camera className="h-4 w-4" />
        拍照/小票录入
      </button>

      {showManualModal ? (
        <ManualInventoryModal
          initialItem={editingItem}
          onClose={() => {
            setShowManualModal(false);
            setEditingItem(null);
          }}
          onCreate={handleCreate}
          onUpdate={handleUpdate}
        />
      ) : null}

      {showReceiptModal ? (
        <ReceiptIntakeModal
          onClose={() => setShowReceiptModal(false)}
          onConfirmed={(count) => {
            void loadInventory();
            onDataMutated();
            showToast(`已确认入库 ${count} 项食材`);
          }}
          onSwitchToManual={() => {
            setEditingItem(null);
            setShowManualModal(true);
          }}
        />
      ) : null}
    </div>
  );
}
