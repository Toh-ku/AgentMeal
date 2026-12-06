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
          const hay = `${item.name} ${item.category} ${item.notes ?? ""}`.toLowerCase();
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
    <div className="flex h-full flex-col overflow-y-auto bg-[#FAF8F5]">
      <div className="mx-auto w-full max-w-4xl space-y-4 p-4 sm:p-6">
        {/* Header & primary actions */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-bold text-stone-900">食材库存</h2>
            <p className="text-xs text-stone-500">
              按批次记录采购与保质期，临期食材自动排在前面。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowReceiptModal(true)}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-amber-600 px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition hover:bg-amber-700"
            >
              <Camera className="h-4 w-4" />
              拍照/小票录入
            </button>
            <button
              type="button"
              onClick={() => {
                setEditingItem(null);
                setShowManualModal(true);
              }}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-stone-200 bg-white px-3.5 py-2 text-xs font-medium text-stone-700 transition hover:bg-stone-50"
            >
              <Plus className="h-4 w-4" />
              手动添加
            </button>
          </div>
        </div>

        {/* Toast */}
        {toastMsg ? (
          <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs font-medium text-emerald-800">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>{toastMsg}</span>
          </div>
        ) : null}

        {/* Expiring / expired summary banner */}
        {expiredItems.length > 0 || expiringSoonItems.length > 0 ? (
          <div className="grid gap-2.5 sm:grid-cols-2">
            {expiredItems.length > 0 ? (
              <div className="rounded-2xl border border-rose-200 bg-rose-50/90 p-3.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-rose-800">
                  <AlertTriangle className="h-4 w-4 text-rose-600" />
                  已过期 {expiredItems.length} 项（请检查是否可继续食用）
                </div>
                <p className="mt-1.5 truncate text-xs text-rose-700">
                  {expiredItems.map((i) => i.name).join("、")}
                </p>
              </div>
            ) : null}
            {expiringSoonItems.length > 0 ? (
              <div className="rounded-2xl border border-amber-200 bg-amber-50/90 p-3.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-900">
                  <Clock className="h-4 w-4 text-amber-600" />
                  3 天内临期 {expiringSoonItems.length} 项（建议优先消耗）
                </div>
                <p className="mt-1.5 truncate text-xs text-amber-800">
                  {expiringSoonItems.map((i) => i.name).join("、")}
                </p>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Filters */}
        <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-stone-200/80 bg-white p-3">
          <div className="relative min-w-[180px] flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-stone-400" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索食材名或备注..."
              className="w-full rounded-xl border border-stone-200 bg-stone-50 py-1.5 pr-3 pl-9 text-xs focus:border-amber-500 focus:bg-white focus:outline-none"
            />
          </div>

          <div className="flex flex-wrap gap-1">
            {(["all", "fridge", "freezer", "pantry"] as const).map((loc) => (
              <button
                key={loc}
                type="button"
                onClick={() => setLocationFilter(loc)}
                className={`rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                  locationFilter === loc
                    ? "bg-amber-100 text-amber-900"
                    : "text-stone-600 hover:bg-stone-100"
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
            className="rounded-lg border border-stone-200 bg-white px-2.5 py-1.5 text-xs text-stone-700 focus:border-amber-500 focus:outline-none"
          >
            <option value="in_stock">在库（充足/偏少）</option>
            <option value="all">全部状态</option>
            <option value="active">仅充足</option>
            <option value="low">仅偏少</option>
            <option value="consumed">已用完</option>
            <option value="discarded">已丢弃</option>
          </select>
        </div>

        {errorMsg ? (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-800">
            {errorMsg}
          </div>
        ) : null}

        {/* Inventory list */}
        {loading ? (
          <div className="flex items-center justify-center py-12 text-sm text-stone-500">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            正在读取库存...
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="rounded-2xl border border-stone-200 bg-white p-10 text-center">
            <p className="text-sm font-medium text-stone-700">
              {items.length === 0
                ? "冰箱还是空的"
                : "当前筛选条件下没有匹配的食材"}
            </p>
            <p className="mt-1 text-xs text-stone-500">
              {items.length === 0
                ? "上传一张买菜小票或订单截图，几秒就能批量入库。"
                : "试试切换存储位置或清空搜索词。"}
            </p>
          </div>
        ) : (
          <div className="grid gap-2.5 sm:grid-cols-2">
            {filteredItems.map((item) => {
              const days = getDaysRemaining(item.expiresAt);
              const isInactive =
                item.status === "consumed" || item.status === "discarded";
              const expiryBadge =
                isInactive || days === null ? null : days < 0 ? (
                  <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[11px] font-semibold text-rose-700">
                    已过期 {Math.abs(days)} 天
                  </span>
                ) : days === 0 ? (
                  <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[11px] font-semibold text-rose-700">
                    今天到期
                  </span>
                ) : days <= 3 ? (
                  <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-800">
                    剩 {days} 天
                  </span>
                ) : (
                  <span className="rounded-full bg-stone-100 px-2 py-0.5 text-[11px] text-stone-600">
                    剩 {days} 天
                  </span>
                );

              return (
                <div
                  key={item.id}
                  className={`flex flex-col justify-between rounded-2xl border bg-white p-4 shadow-2xs transition ${
                    !isInactive && days !== null && days < 0
                      ? "border-rose-200"
                      : !isInactive && days !== null && days <= 3
                        ? "border-amber-200"
                        : "border-stone-200/80"
                  }`}
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <h3 className="text-sm font-semibold text-stone-900">
                          {item.name}
                        </h3>
                        <p className="mt-0.5 text-xs text-stone-500">
                          {LOCATION_LABELS[item.location]} ·{" "}
                          {STATUS_LABELS[item.status]} · 购于{" "}
                          {formatDateShort(item.purchasedAt)}
                        </p>
                      </div>
                      <span className="shrink-0 rounded-lg bg-stone-100 px-2.5 py-1 text-xs font-bold text-stone-800">
                        {item.quantity} {item.unit}
                      </span>
                    </div>

                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                      {expiryBadge}
                      {item.expiresAt ? (
                        <span className="text-[11px] text-stone-400">
                          保质期 {formatDateShort(item.expiresAt)}
                        </span>
                      ) : null}
                    </div>

                    {item.notes ? (
                      <p className="mt-2 rounded-lg bg-stone-50 px-2.5 py-1.5 text-xs text-stone-600">
                        {item.notes}
                      </p>
                    ) : null}
                  </div>

                  <div className="mt-3 flex items-center justify-end gap-1.5 border-t border-stone-100 pt-2.5">
                    {!isInactive ? (
                      <button
                        type="button"
                        disabled={busyId === item.id}
                        onClick={() => void handleQuickMarkConsumed(item)}
                        className="rounded-lg px-2.5 py-1.5 text-xs font-medium text-emerald-700 transition hover:bg-emerald-50 disabled:opacity-40"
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
                      className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-stone-600 transition hover:bg-stone-100"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                      编辑
                    </button>
                    <button
                      type="button"
                      disabled={busyId === item.id}
                      onClick={() => void handleDelete(item)}
                      className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-rose-600 transition hover:bg-rose-50 disabled:opacity-40"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      删除
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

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
