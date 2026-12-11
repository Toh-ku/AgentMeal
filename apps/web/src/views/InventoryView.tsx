import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Camera,
  Check,
  CheckCircle2,
  Clock,
  Loader2,
  Minus,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  ShoppingCart,
  Trash2,
} from "lucide-react";
import type {
  CreateInventoryItemInput,
  InventoryItem,
  InventoryStatus,
  ShoppingListItem,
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
  autoOpenReceiptModal?: boolean;
  onAutoOpenReceiptConsumed?: () => void;
}

interface ToastState {
  message: string;
  undo?: {
    itemId: string;
    name: string;
    previousQuantity: number;
    previousStatus: InventoryStatus;
  };
}

export function InventoryView({
  onDataMutated,
  autoOpenReceiptModal = false,
  onAutoOpenReceiptConsumed,
}: InventoryViewProps) {
  const [items, setItems] = useState<InventoryItem[]>([]);
  const [shoppingItems, setShoppingItems] = useState<ShoppingListItem[]>([]);
  const [activeTab, setActiveTab] = useState<"inventory" | "shopping">(
    "inventory",
  );
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [newShopName, setNewShopName] = useState("");
  const [newShopQty, setNewShopQty] = useState("");
  const [newShopUnit, setNewShopUnit] = useState("");
  const [newShopNotes, setNewShopNotes] = useState("");
  const [addingShop, setAddingShop] = useState(false);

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
      const [list, shopping] = await Promise.all([
        api.listInventory(),
        api.listShoppingList(),
      ]);
      setItems(list);
      setShoppingItems(shopping);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "加载库存失败。");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadInventory();
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, [loadInventory]);

  useEffect(() => {
    if (autoOpenReceiptModal) {
      setShowReceiptModal(true);
      onAutoOpenReceiptConsumed?.();
    }
  }, [autoOpenReceiptModal, onAutoOpenReceiptConsumed]);

  function showToast(msg: string, undo?: ToastState["undo"]) {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
    }
    setToast({ message: msg, undo });
    toastTimerRef.current = setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, undo ? 5000 : 3500);
  }

  async function handleUndoQuickAction() {
    const undo = toast?.undo;
    if (!undo) return;
    setBusyId(undo.itemId);
    setErrorMsg(null);
    try {
      await api.updateInventoryItem(undo.itemId, {
        quantity: undo.previousQuantity,
        status: undo.previousStatus,
      });
      await loadInventory();
      onDataMutated();
      showToast(`已撤销对「${undo.name}」的快捷操作`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "撤销失败。");
    } finally {
      setBusyId(null);
    }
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

  async function handleQuickDecrement(item: InventoryItem) {
    setBusyId(item.id);
    setErrorMsg(null);
    try {
      const nextQty = Math.max(0, Number((item.quantity - 1).toFixed(2)));
      const nextStatus: InventoryStatus =
        nextQty === 0 ? "consumed" : item.status;
      await api.updateInventoryItem(item.id, {
        quantity: nextQty,
        status: nextStatus,
      });
      await loadInventory();
      onDataMutated();
      showToast(
        nextQty === 0
          ? `「${item.name}」已减至 0 并标为用完`
          : `已将「${item.name}」减 1（剩余 ${nextQty} ${item.unit}）`,
        {
          itemId: item.id,
          name: item.name,
          previousQuantity: item.quantity,
          previousStatus: item.status,
        },
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "扣减失败。");
    } finally {
      setBusyId(null);
    }
  }

  async function handleQuickMarkConsumed(item: InventoryItem) {
    setBusyId(item.id);
    setErrorMsg(null);
    try {
      await api.updateInventoryItem(item.id, {
        status: "consumed",
        quantity: 0,
      });
      await loadInventory();
      onDataMutated();
      showToast(`已将「${item.name}」标为用完`, {
        itemId: item.id,
        name: item.name,
        previousQuantity: item.quantity,
        previousStatus: item.status,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "操作失败。");
    } finally {
      setBusyId(null);
    }
  }

  async function handleQuickDiscard(item: InventoryItem) {
    setBusyId(item.id);
    setErrorMsg(null);
    try {
      await api.updateInventoryItem(item.id, {
        status: "discarded",
        quantity: 0,
      });
      await loadInventory();
      onDataMutated();
      showToast(`已将「${item.name}」标为扔掉`, {
        itemId: item.id,
        name: item.name,
        previousQuantity: item.quantity,
        previousStatus: item.status,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "报损失败。");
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

  async function handleAddInventoryToShopping(item: InventoryItem) {
    setBusyId(item.id);
    setErrorMsg(null);
    try {
      const res = await api.addShoppingListItem({
        name: item.name,
        category: item.category,
        quantity: item.quantity > 0 ? item.quantity : null,
        unit: item.unit || null,
        source: "low_stock",
      });
      await loadInventory();
      showToast(
        res.merged
          ? `「${item.name}」已在待买清单中，已更新数量`
          : `已将「${item.name}」加入待买清单`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "加入待买清单失败。");
    } finally {
      setBusyId(null);
    }
  }

  async function handleManualAddShopping(e: React.FormEvent) {
    e.preventDefault();
    const name = newShopName.trim();
    if (!name) return;
    setAddingShop(true);
    setErrorMsg(null);
    try {
      const qtyNum = Number(newShopQty);
      const res = await api.addShoppingListItem({
        name,
        category: "other",
        quantity:
          newShopQty.trim() && Number.isFinite(qtyNum) && qtyNum > 0
            ? qtyNum
            : null,
        unit: newShopUnit.trim() || null,
        source: "manual",
        notes: newShopNotes.trim() || null,
      });
      setNewShopName("");
      setNewShopQty("");
      setNewShopUnit("");
      setNewShopNotes("");
      await loadInventory();
      showToast(
        res.merged
          ? `已合并更新待买项「${res.item.name}」`
          : `已添加「${res.item.name}」到待买清单`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "添加待买项失败。");
    } finally {
      setAddingShop(false);
    }
  }

  async function handleToggleShoppingStatus(item: ShoppingListItem) {
    setBusyId(item.id);
    setErrorMsg(null);
    try {
      const nextStatus = item.status === "pending" ? "purchased" : "pending";
      await api.updateShoppingListItem(item.id, { status: nextStatus });
      await loadInventory();
      showToast(
        nextStatus === "purchased"
          ? `已勾选「${item.name}」为已买`
          : `已恢复「${item.name}」为待买`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "更新待买状态失败。");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDeleteShoppingItem(item: ShoppingListItem) {
    setBusyId(item.id);
    setErrorMsg(null);
    try {
      await api.deleteShoppingListItem(item.id);
      await loadInventory();
      showToast(`已移除待买项「${item.name}」`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "删除待买项失败。");
    } finally {
      setBusyId(null);
    }
  }

  async function handleClearPurchased() {
    setBusyId("clear_purchased");
    setErrorMsg(null);
    try {
      const res = await api.clearPurchasedShoppingList();
      await loadInventory();
      showToast(
        res.deletedCount > 0
          ? `已清空 ${res.deletedCount} 项已购清单`
          : "暂无已购记录可清空",
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "清空已购记录失败。");
    } finally {
      setBusyId(null);
    }
  }

  const pendingShoppingItems = useMemo(
    () => shoppingItems.filter((i) => i.status === "pending"),
    [shoppingItems],
  );
  const purchasedShoppingItems = useMemo(
    () => shoppingItems.filter((i) => i.status === "purchased"),
    [shoppingItems],
  );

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

        {/* Sub-view tabs: Inventory vs Shopping List */}
        <div className="mb-5 flex items-center justify-between gap-2">
          <div
            role="tablist"
            aria-label="库存与待买清单切换"
            className="inline-flex items-center rounded-full bg-muted p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "inventory"}
              onClick={() => setActiveTab("inventory")}
              className={`h-8 cursor-pointer rounded-full px-4 text-xs transition-colors ${
                activeTab === "inventory"
                  ? "bg-canvas font-semibold text-ink shadow-2xs"
                  : "text-ink-2 hover:text-ink"
              }`}
            >
              冰箱库存
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "shopping"}
              onClick={() => setActiveTab("shopping")}
              className={`inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-4 text-xs transition-colors ${
                activeTab === "shopping"
                  ? "bg-canvas font-semibold text-ink shadow-2xs"
                  : "text-ink-2 hover:text-ink"
              }`}
            >
              <ShoppingCart className="h-3.5 w-3.5" />
              待买清单
              {pendingShoppingItems.length > 0 ? (
                <span className="rounded-full bg-accent-soft px-1.5 py-0.5 text-[10px] font-semibold text-accent tabular-nums">
                  {pendingShoppingItems.length}
                </span>
              ) : null}
            </button>
          </div>
        </div>

        {/* Toast (with 5s Undo for quick depletion) */}
        {toast ? (
          <div className="notice notice-ok mb-5 items-center justify-between gap-2 text-xs font-medium">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              <span>{toast.message}</span>
            </div>
            {toast.undo ? (
              <button
                type="button"
                disabled={busyId === toast.undo.itemId}
                onClick={() => void handleUndoQuickAction()}
                className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-current/25 bg-canvas px-2.5 py-1 text-xs font-semibold text-ink transition-colors hover:bg-subtle disabled:opacity-50"
              >
                <RotateCcw className="h-3 w-3" />
                撤销
              </button>
            ) : null}
          </div>
        ) : null}

        {activeTab === "shopping" ? (
          <div className="space-y-5">
            {errorMsg ? (
              <div className="notice notice-danger text-xs">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{errorMsg}</span>
              </div>
            ) : null}

            {/* Quick add shopping item form */}
            <form
              onSubmit={(e) => void handleManualAddShopping(e)}
              className="card card-pad space-y-3"
            >
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-ink">
                    添加到待买清单
                  </h3>
                  <p className="mt-0.5 text-xs text-ink-3">
                    下次买菜拍小票确认入库时，已买到的清单项会自动核销划掉。
                  </p>
                </div>
              </div>
              <div className="grid gap-2 sm:grid-cols-12">
                <input
                  type="text"
                  value={newShopName}
                  onChange={(e) => setNewShopName(e.target.value)}
                  placeholder="食材名称（如：西红柿、牛奶）"
                  className="input h-9 text-sm sm:col-span-5"
                />
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={newShopQty}
                  onChange={(e) => setNewShopQty(e.target.value)}
                  placeholder="数量（可选）"
                  className="input h-9 text-sm tabular-nums sm:col-span-2"
                />
                <input
                  type="text"
                  value={newShopUnit}
                  onChange={(e) => setNewShopUnit(e.target.value)}
                  placeholder="单位（如 盒/g）"
                  className="input h-9 text-sm sm:col-span-2"
                />
                <input
                  type="text"
                  value={newShopNotes}
                  onChange={(e) => setNewShopNotes(e.target.value)}
                  placeholder="备注（可选）"
                  className="input h-9 text-sm sm:col-span-3"
                />
              </div>
              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={addingShop || !newShopName.trim()}
                  className="btn btn-primary btn-sm"
                >
                  {addingShop ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Plus className="h-3.5 w-3.5" />
                  )}
                  加入待买清单
                </button>
              </div>
            </form>

            {/* Pending shopping items */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-ink-2">
                  待购买（{pendingShoppingItems.length}）
                </h3>
              </div>
              {pendingShoppingItems.length === 0 ? (
                <div className="empty">
                  <p className="font-medium text-ink-2">待买清单是空的</p>
                  <p className="text-xs text-ink-3">
                    可在上方手动记下想买的食材，或在库存页点击「加入待买」、对话中让助手提议加购。
                  </p>
                </div>
              ) : (
                <div className="space-y-2">
                  {pendingShoppingItems.map((item) => (
                    <div
                      key={item.id}
                      className="card flex items-center justify-between gap-3 px-4 py-3"
                    >
                      <div className="flex min-w-0 items-center gap-3">
                        <button
                          type="button"
                          disabled={busyId === item.id}
                          aria-label={`勾选 ${item.name} 为已买`}
                          onClick={() => void handleToggleShoppingStatus(item)}
                          className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-md border border-line-strong bg-canvas text-transparent transition-colors hover:border-accent"
                        >
                          <Check className="h-3.5 w-3.5" />
                        </button>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate text-sm font-medium text-ink">
                              {item.name}
                            </span>
                            {item.quantity !== null ? (
                              <span className="rounded bg-muted px-1.5 py-0.5 text-xs font-medium text-ink-2 tabular-nums">
                                {item.quantity}
                                {item.unit ?? ""}
                              </span>
                            ) : item.unit ? (
                              <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-ink-2">
                                {item.unit}
                              </span>
                            ) : null}
                            {item.source === "agent_proposal" ? (
                              <span className="badge text-[10px]">
                                对话加购
                              </span>
                            ) : item.source === "low_stock" ? (
                              <span className="badge badge-warn text-[10px]">
                                库存补货
                              </span>
                            ) : null}
                          </div>
                          {item.notes ? (
                            <p className="mt-0.5 text-xs text-ink-3">
                              {item.notes}
                            </p>
                          ) : null}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={busyId === item.id}
                        aria-label={`删除待买项 ${item.name}`}
                        onClick={() => void handleDeleteShoppingItem(item)}
                        className="btn btn-ghost btn-sm h-8 px-2 text-ink-3 hover:bg-danger-soft hover:text-danger-strong"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Purchased / reconciled shopping items */}
            {purchasedShoppingItems.length > 0 ? (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold text-ink-3">
                    已购买 / 已核销（{purchasedShoppingItems.length}）
                  </h3>
                  <button
                    type="button"
                    disabled={busyId === "clear_purchased"}
                    onClick={() => void handleClearPurchased()}
                    className="btn btn-ghost btn-sm h-7 px-2.5 text-xs text-ink-3 hover:text-ink"
                  >
                    清空已购
                  </button>
                </div>
                <div className="space-y-2">
                  {purchasedShoppingItems.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-center justify-between gap-3 rounded-xl border border-line bg-subtle/70 px-4 py-2.5"
                    >
                      <div className="flex min-w-0 items-center gap-3">
                        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-accent text-white">
                          <Check className="h-3.5 w-3.5" />
                        </span>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate text-sm text-ink-3 line-through">
                              {item.name}
                            </span>
                            {item.linkedDraftId ? (
                              <span className="badge badge-ok text-[10px]">
                                已由小票自动核销
                              </span>
                            ) : null}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={busyId === item.id}
                          onClick={() => void handleToggleShoppingStatus(item)}
                          className="btn btn-ghost btn-sm h-7 px-2 text-xs text-ink-2"
                        >
                          <RotateCcw className="h-3 w-3" />
                          恢复待买
                        </button>
                        <button
                          type="button"
                          disabled={busyId === item.id}
                          aria-label={`删除已购项 ${item.name}`}
                          onClick={() => void handleDeleteShoppingItem(item)}
                          className="btn btn-ghost btn-sm h-7 px-2 text-ink-3 hover:text-danger-strong"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        ) : (
          <>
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

                  <div className="mt-3.5 flex flex-wrap items-center justify-between gap-1.5 border-t border-line pt-2.5">
                    {!isInactive ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={busyId === item.id}
                          aria-label={`将 ${item.name} 减 1`}
                          onClick={() => void handleQuickDecrement(item)}
                          className="btn btn-secondary btn-sm h-8 px-2.5 tabular-nums"
                        >
                          <Minus className="h-3 w-3" />1
                        </button>
                        <button
                          type="button"
                          disabled={busyId === item.id}
                          onClick={() => void handleQuickMarkConsumed(item)}
                          className="btn btn-ghost btn-sm h-8 px-2.5 text-accent hover:bg-accent-soft hover:text-accent"
                        >
                          用完
                        </button>
                        <button
                          type="button"
                          disabled={busyId === item.id}
                          onClick={() => void handleQuickDiscard(item)}
                          className="btn btn-ghost btn-sm h-8 px-2.5 text-ink-2 hover:bg-muted hover:text-ink"
                        >
                          扔了
                        </button>
                      </div>
                    ) : (
                      <span />
                    )}
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={busyId === item.id}
                        aria-label={`将 ${item.name} 加入待买清单`}
                        onClick={() => void handleAddInventoryToShopping(item)}
                        className="btn btn-ghost btn-sm h-8 px-2.5 text-ink-2 hover:text-ink"
                      >
                        <ShoppingCart className="h-3 w-3" />
                        待买
                      </button>
                      <button
                        type="button"
                        disabled={busyId === item.id}
                        onClick={() => {
                          setEditingItem(item);
                          setShowManualModal(true);
                        }}
                        className="btn btn-ghost btn-sm h-8 px-2.5"
                      >
                        <Pencil className="h-3 w-3" />
                        编辑
                      </button>
                      <button
                        type="button"
                        disabled={busyId === item.id}
                        onClick={() => void handleDelete(item)}
                        className="btn btn-ghost btn-sm h-8 px-2.5 text-danger-strong hover:bg-danger-soft hover:text-danger-strong"
                      >
                        <Trash2 className="h-3 w-3" />
                        删除
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
          </>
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
          onConfirmed={(count, reconciledCount = 0) => {
            void loadInventory();
            onDataMutated();
            showToast(
              reconciledCount > 0
                ? `已确认入库 ${count} 项食材，并同步划掉 ${reconciledCount} 项待买清单`
                : `已确认入库 ${count} 项食材`,
            );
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
