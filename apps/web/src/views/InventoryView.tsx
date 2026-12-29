import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Camera,
  Check,
  CheckCircle2,
  Clock,
  Loader2,
  MoreHorizontal,
  PackageOpen,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  ShoppingCart,
  Trash2,
  X,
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
  getCategoryLabel,
  getDaysRemaining,
  getSmartDecrementStep,
  LOCATION_LABELS,
  partitionExpiringItems,
  STATUS_LABELS,
} from "../lib/format";
import { ManualInventoryModal } from "../components/ManualInventoryModal";
import { ReceiptIntakeModal } from "../components/ReceiptIntakeModal";

interface InventoryViewProps {
  onDataMutated: () => void;
  onClose?: () => void;
  onSubModalOpenChange?: (open: boolean) => void;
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

type StatusFilterValue = "in_stock" | "expiring" | "all" | InventoryStatus;

const STATUS_FILTER_OPTIONS: ReadonlyArray<{
  value: StatusFilterValue;
  label: string;
}> = [
  { value: "in_stock", label: "在库" },
  { value: "expiring", label: "仅看临期" },
  { value: "low", label: "偏少" },
  { value: "consumed", label: "已用完" },
  { value: "discarded", label: "已丢弃" },
  { value: "all", label: "全部状态" },
];

export function InventoryView({
  onDataMutated,
  onClose,
  onSubModalOpenChange,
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
  const [statusFilter, setStatusFilter] =
    useState<StatusFilterValue>("in_stock");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");

  const [showReceiptModal, setShowReceiptModal] = useState(false);
  const [showManualModal, setShowManualModal] = useState(false);
  const [editingItem, setEditingItem] = useState<InventoryItem | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // 就地编辑数量状态
  const [inlineQtyId, setInlineQtyId] = useState<string | null>(null);
  const [inlineQtyDraft, setInlineQtyDraft] = useState("");

  useEffect(() => {
    onSubModalOpenChange?.(showReceiptModal || showManualModal);
  }, [showReceiptModal, showManualModal, onSubModalOpenChange]);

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

  useEffect(() => {
    if (!openMenuId) {
      setConfirmDeleteId(null);
      return;
    }
    function handleDocumentClick(e: MouseEvent) {
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-item-menu-root]")) return;
      setOpenMenuId(null);
    }
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpenMenuId(null);
      }
    }
    document.addEventListener("mousedown", handleDocumentClick);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleDocumentClick);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [openMenuId]);

  function showToast(msg: string, undo?: ToastState["undo"]) {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
    }
    setToast({ message: msg, undo });
    toastTimerRef.current = setTimeout(
      () => {
        setToast(null);
        toastTimerRef.current = null;
      },
      undo ? 5000 : 3500,
    );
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
      showToast(`已撤销对「${undo.name}」的改动`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "撤销失败。");
    } finally {
      setBusyId(null);
    }
  }

  const { expiredItems, expiringSoonItems } = useMemo(() => {
    const { expired, expiringSoon } = partitionExpiringItems(items);
    return { expiredItems: expired, expiringSoonItems: expiringSoon };
  }, [items]);

  const inStockCount = useMemo(
    () =>
      items.filter((i) => i.status !== "consumed" && i.status !== "discarded")
        .length,
    [items],
  );

  const expiringAlertCount = expiredItems.length + expiringSoonItems.length;

  const availableCategories = useMemo(() => {
    const set = new Set<string>();
    for (const item of items) {
      if (item.category) set.add(item.category);
    }
    return [...set];
  }, [items]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items
      .filter((item) => {
        if (locationFilter !== "all" && item.location !== locationFilter) {
          return false;
        }
        if (categoryFilter !== "all" && item.category !== categoryFilter) {
          return false;
        }
        if (statusFilter === "in_stock") {
          if (item.status === "consumed" || item.status === "discarded") {
            return false;
          }
        } else if (statusFilter === "expiring") {
          if (item.status === "consumed" || item.status === "discarded") {
            return false;
          }
          const days = getDaysRemaining(item.expiresAt);
          if (days === null || days > 3) return false;
        } else if (statusFilter !== "all" && item.status !== statusFilter) {
          return false;
        }
        if (q.length > 0) {
          const hay =
            `${item.name} ${item.category} ${getCategoryLabel(item.category)} ${item.notes ?? ""}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const da = getDaysRemaining(a.expiresAt) ?? 9999;
        const db = getDaysRemaining(b.expiresAt) ?? 9999;
        return da - db;
      });
  }, [items, locationFilter, categoryFilter, statusFilter, searchQuery]);

  const groupedItems = useMemo(() => {
    const urgent: InventoryItem[] = [];
    const regular: InventoryItem[] = [];
    const inactive: InventoryItem[] = [];

    for (const item of filteredItems) {
      const isInactive =
        item.status === "consumed" || item.status === "discarded";
      if (isInactive) {
        inactive.push(item);
        continue;
      }
      const days = getDaysRemaining(item.expiresAt);
      if (days !== null && days <= 3) {
        urgent.push(item);
      } else {
        regular.push(item);
      }
    }

    return { urgent, regular, inactive };
  }, [filteredItems]);

  const activeGroupCount =
    (groupedItems.urgent.length > 0 ? 1 : 0) +
    (groupedItems.regular.length > 0 ? 1 : 0) +
    (groupedItems.inactive.length > 0 ? 1 : 0);

  const hasActiveFilters =
    locationFilter !== "all" ||
    categoryFilter !== "all" ||
    statusFilter !== "in_stock" ||
    searchQuery.trim().length > 0;

  function resetFilters() {
    setLocationFilter("all");
    setCategoryFilter("all");
    setStatusFilter("in_stock");
    setSearchQuery("");
  }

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

  async function handleSmartDecrement(item: InventoryItem) {
    const { step, label } = getSmartDecrementStep(item.unit, item.quantity);
    if (step <= 0) return;
    setBusyId(item.id);
    setErrorMsg(null);
    try {
      const nextQty = Math.max(0, Number((item.quantity - step).toFixed(2)));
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
          ? `「${item.name}」已用完`
          : `「${item.name}」${label}（剩余 ${nextQty} ${item.unit}）`,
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

  function startInlineQtyEdit(item: InventoryItem) {
    setInlineQtyId(item.id);
    setInlineQtyDraft(String(item.quantity));
  }

  async function commitInlineQtyEdit(item: InventoryItem) {
    const raw = inlineQtyDraft.trim();
    setInlineQtyId(null);
    if (!raw) return;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed === item.quantity) {
      return;
    }
    const nextQty = Number(parsed.toFixed(2));
    const nextStatus: InventoryStatus =
      nextQty === 0
        ? "consumed"
        : item.status === "consumed"
          ? "active"
          : item.status;
    setBusyId(item.id);
    setErrorMsg(null);
    try {
      await api.updateInventoryItem(item.id, {
        quantity: nextQty,
        status: nextStatus,
      });
      await loadInventory();
      onDataMutated();
      showToast(`已将「${item.name}」数量更新为 ${nextQty} ${item.unit}`, {
        itemId: item.id,
        name: item.name,
        previousQuantity: item.quantity,
        previousStatus: item.status,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "修改数量失败。");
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
    setOpenMenuId(null);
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

  async function handleSmartIncrement(item: InventoryItem) {
    const baseQty = item.quantity > 0 ? item.quantity : 1;
    const { step } = getSmartDecrementStep(item.unit, baseQty);
    const incStep = step > 0 ? step : 1;
    setBusyId(item.id);
    setErrorMsg(null);
    try {
      const nextQty = Number((item.quantity + incStep).toFixed(2));
      const nextStatus: InventoryStatus =
        item.status === "consumed" || item.status === "discarded"
          ? "active"
          : item.status;
      await api.updateInventoryItem(item.id, {
        quantity: nextQty,
        status: nextStatus,
      });
      await loadInventory();
      onDataMutated();
      showToast(`「${item.name}」+${incStep} ${item.unit}（当前 ${nextQty} ${item.unit}）`, {
        itemId: item.id,
        name: item.name,
        previousQuantity: item.quantity,
        previousStatus: item.status,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "增加数量失败。");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(item: InventoryItem) {
    setOpenMenuId(null);
    setConfirmDeleteId(null);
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
    setOpenMenuId(null);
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

  function renderInventoryCard(item: InventoryItem) {
    const days = getDaysRemaining(item.expiresAt);
    const isInactive =
      item.status === "consumed" || item.status === "discarded";
    const isExpired = !isInactive && days !== null && days < 0;
    const isExpiringToday = !isInactive && days === 0;
    const isExpiringSoon = !isInactive && days !== null && days > 0 && days <= 3;
    const menuOpen = openMenuId === item.id;
    const editingInlineQty = inlineQtyId === item.id;
    const { label: decLabel } = getSmartDecrementStep(item.unit, item.quantity);

    const freshnessBarClass = isInactive
      ? "bg-transparent"
      : isExpired || isExpiringToday
        ? "bg-danger-strong"
        : isExpiringSoon
          ? "bg-warn"
          : days !== null
            ? "bg-ok/55"
            : "bg-transparent";

    const expiryBadge =
      isInactive || days === null ? null : isExpired ? (
        <span className="badge badge-danger tabular-nums">
          已过期 {Math.abs(days)} 天
        </span>
      ) : isExpiringToday ? (
        <span className="badge badge-danger">今天到期</span>
      ) : isExpiringSoon ? (
        <span className="badge badge-warn tabular-nums">剩 {days} 天</span>
      ) : (
        <span className="text-[11.5px] text-ink-3 tabular-nums">
          剩 {days} 天
        </span>
      );

    const metaParts = [
      LOCATION_LABELS[item.location],
      getCategoryLabel(item.category),
      item.expiresAt ? `至 ${formatDateShort(item.expiresAt)}` : null,
    ].filter(Boolean);

    return (
      <article
        key={item.id}
        className={`group relative flex flex-col justify-between gap-3 rounded-2xl bg-subtle p-4 transition-colors hover:bg-surface/90 ${
          isInactive ? "opacity-65" : ""
        }`}
      >
        {/* Subtle left freshness accent */}
        <span
          aria-hidden="true"
          className={`absolute top-3.5 bottom-3.5 left-0 w-[3px] rounded-r-full ${freshnessBarClass}`}
        />

        {/* Card top: Name + freshness + overflow menu */}
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="truncate text-[15px] font-semibold tracking-[-0.01em] text-ink">
                {item.name}
              </h3>
              {expiryBadge}
              {item.status === "low" ? (
                <span className="badge badge-warn">偏少</span>
              ) : isInactive ? (
                <span className="badge">{STATUS_LABELS[item.status]}</span>
              ) : null}
            </div>
            <p className="mt-1 truncate text-xs text-ink-3">
              {metaParts.join(" · ")}
            </p>
            {item.notes ? (
              <p className="mt-1 line-clamp-1 text-xs text-ink-2">
                {item.notes}
              </p>
            ) : null}
          </div>

          <div
            className="relative -mt-1 -mr-1 shrink-0"
            data-item-menu-root
          >
            <button
              type="button"
              disabled={busyId === item.id}
              aria-label={`更多操作 ${item.name}`}
              aria-expanded={menuOpen}
              aria-haspopup="menu"
              onClick={() =>
                setOpenMenuId((prev) => (prev === item.id ? null : item.id))
              }
              className={`icon-btn icon-btn-sm transition-opacity ${
                menuOpen
                  ? "bg-hover text-ink opacity-100"
                  : "opacity-80 md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100"
              }`}
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>

            {menuOpen ? (
              <div
                role="menu"
                className="popover absolute top-full right-0 mt-1 w-40"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOpenMenuId(null);
                    setEditingItem(item);
                    setShowManualModal(true);
                  }}
                  className="menu-item"
                >
                  <Pencil className="h-3.5 w-3.5 text-ink-2" />
                  编辑详情
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => void handleAddInventoryToShopping(item)}
                  className="menu-item"
                >
                  <ShoppingCart className="h-3.5 w-3.5 text-ink-2" />
                  加入待买
                </button>
                {!isInactive ? (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void handleQuickDiscard(item)}
                    className="menu-item"
                  >
                    <Trash2 className="h-3.5 w-3.5 text-ink-2" />
                    标为丢弃
                  </button>
                ) : null}
                <div className="menu-sep" />
                {confirmDeleteId === item.id ? (
                  <div className="flex items-center justify-between gap-1.5 rounded-xl bg-danger-soft px-2.5 py-1.5 text-xs">
                    <span className="font-medium text-danger-strong">
                      确认删除？
                    </span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => void handleDelete(item)}
                        className="cursor-pointer rounded-md bg-danger-strong px-2 py-0.5 text-[11px] font-medium text-white hover:opacity-90"
                      >
                        删除
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] text-ink-2 hover:bg-canvas"
                      >
                        取消
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => setConfirmDeleteId(item.id)}
                    className="menu-item menu-item-danger"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    删除记录
                  </button>
                )}
              </div>
            ) : null}
          </div>
        </div>

        {/* Card footer: Inline-editable quantity + smart steppers + consume */}
        <div className="flex items-center justify-between gap-2 pt-0.5">
          {editingInlineQty ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void commitInlineQtyEdit(item);
              }}
              className="flex items-center gap-1.5"
            >
              <input
                type="number"
                autoFocus
                min="0"
                step="any"
                aria-label={`修改 ${item.name} 数量`}
                value={inlineQtyDraft}
                onChange={(e) => setInlineQtyDraft(e.target.value)}
                onBlur={() => void commitInlineQtyEdit(item)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    setInlineQtyId(null);
                  }
                }}
                className="h-8 w-20 rounded-lg bg-canvas px-2 text-base font-semibold text-ink tabular-nums ring-1 ring-line-strong outline-none focus:ring-ink/40 md:text-[13px]"
              />
              <span className="text-xs text-ink-2">{item.unit}</span>
            </form>
          ) : (
            <button
              type="button"
              disabled={busyId === item.id}
              title="点击直接修改数量"
              onClick={() => startInlineQtyEdit(item)}
              className="group/qty inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-canvas px-2.5 text-[13.5px] font-semibold text-ink tabular-nums transition-colors hover:bg-hover/80"
            >
              <span>
                {item.quantity} {item.unit}
              </span>
              <Pencil
                className="h-3 w-3 text-ink-3 opacity-50 transition-opacity group-hover/qty:opacity-100"
                aria-hidden="true"
              />
            </button>
          )}

          {!isInactive ? (
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={busyId === item.id}
                aria-label={`${item.name} 快捷增加`}
                title="增加数量"
                onClick={() => void handleSmartIncrement(item)}
                className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-canvas text-xs font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                disabled={busyId === item.id || item.quantity <= 0}
                aria-label={`${item.name} 快捷扣减 ${decLabel}`}
                onClick={() => void handleSmartDecrement(item)}
                className="inline-flex h-8 cursor-pointer items-center rounded-full bg-canvas px-2.5 text-xs font-medium text-ink-2 tabular-nums transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
              >
                {decLabel}
              </button>
              <button
                type="button"
                disabled={busyId === item.id}
                onClick={() => void handleQuickMarkConsumed(item)}
                className="inline-flex h-8 cursor-pointer items-center rounded-full px-2.5 text-xs font-medium text-accent transition-colors hover:bg-accent-soft disabled:opacity-40"
              >
                用完
              </button>
            </div>
          ) : null}
        </div>
      </article>
    );
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-elevated">
      {/* Clean modal header */}
      <div className="modal-header shrink-0 flex-wrap items-center">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5">
            <h2 className="text-[17px] font-semibold tracking-[-0.02em] text-ink">
              食材库存
            </h2>
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-ink-2">
              <span className="tabular-nums">在库 {inStockCount} 项</span>
              <span aria-hidden="true" className="text-ink-3">
                ·
              </span>
              {expiringAlertCount > 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    setActiveTab("inventory");
                    setStatusFilter((prev) =>
                      prev === "expiring" ? "in_stock" : "expiring",
                    );
                  }}
                  className={`inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium transition-colors ${
                    expiredItems.length > 0
                      ? "bg-danger-soft text-danger-strong"
                      : "bg-warn-soft text-warn"
                  }`}
                >
                  {expiredItems.length > 0 ? (
                    <AlertTriangle className="h-3 w-3" />
                  ) : (
                    <Clock className="h-3 w-3" />
                  )}
                  临期 {expiringAlertCount} 项
                </button>
              ) : (
                <span className="text-ink-3">暂无临期</span>
              )}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setShowReceiptModal(true)}
            className="btn btn-primary btn-sm hidden md:inline-flex"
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
            className="btn btn-secondary btn-sm"
          >
            <Plus className="h-3.5 w-3.5" />
            手动添加
          </button>
          {onClose ? (
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭库存"
              className="icon-btn -mr-1.5"
            >
              <X className="h-4 w-4" />
            </button>
          ) : null}
        </div>
      </div>

      {/* Scrollable body */}
      <div className="modal-body pb-24 md:pb-6">
        {/* Toolbar */}
        <div className="mb-5 space-y-3">
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div
              role="tablist"
              aria-label="库存与待买清单切换"
              className="segmented self-start"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "inventory"}
                onClick={() => setActiveTab("inventory")}
                className="segmented-item"
              >
                冰箱库存
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "shopping"}
                onClick={() => setActiveTab("shopping")}
                className="segmented-item"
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

            {activeTab === "inventory" ? (
              <div className="relative w-full sm:max-w-[260px]">
                <Search className="search-icon" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索食材或备注…"
                  aria-label="搜索食材"
                  className="input h-9 rounded-full pr-8 pl-9 text-base md:text-[13.5px]"
                />
                {searchQuery ? (
                  <button
                    type="button"
                    aria-label="清空搜索"
                    onClick={() => setSearchQuery("")}
                    className="icon-btn icon-btn-sm absolute top-1/2 right-1.5 -translate-y-1/2"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          {activeTab === "inventory" ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto">
                {(["all", "fridge", "freezer", "pantry"] as const).map(
                  (loc) => {
                    const active = locationFilter === loc;
                    return (
                      <button
                        key={loc}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setLocationFilter(loc)}
                        className="pill"
                      >
                        {loc === "all" ? "全部位置" : LOCATION_LABELS[loc]}
                      </button>
                    );
                  },
                )}
              </div>

              <div className="flex items-center gap-2">
                <select
                  aria-label="按状态筛选"
                  value={statusFilter}
                  onChange={(e) =>
                    setStatusFilter(e.target.value as StatusFilterValue)
                  }
                  className="h-8 cursor-pointer rounded-full bg-surface px-3 text-xs font-medium text-ink-2 outline-none transition-colors hover:bg-hover hover:text-ink md:h-7"
                >
                  {STATUS_FILTER_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>

                {availableCategories.length > 1 ? (
                  <select
                    aria-label="按分类筛选"
                    value={categoryFilter}
                    onChange={(e) => setCategoryFilter(e.target.value)}
                    className="h-8 cursor-pointer rounded-full bg-surface px-3 text-xs font-medium text-ink-2 outline-none transition-colors hover:bg-hover hover:text-ink md:h-7"
                  >
                    <option value="all">全部分类</option>
                    {availableCategories.map((cat) => (
                      <option key={cat} value={cat}>
                        {getCategoryLabel(cat)}
                      </option>
                    ))}
                  </select>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>

        {/* Toast with 5s Undo */}
        {toast ? (
          <div className="notice notice-ok mb-5 items-center justify-between gap-2 text-xs font-medium animate-fade-in">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>{toast.message}</span>
            </div>
            {toast.undo ? (
              <button
                type="button"
                disabled={busyId === toast.undo.itemId}
                onClick={() => void handleUndoQuickAction()}
                className="btn btn-secondary btn-sm h-7 px-2.5 text-xs"
              >
                <RotateCcw className="h-3 w-3" />
                撤销
              </button>
            ) : null}
          </div>
        ) : null}

        {errorMsg ? (
          <div className="notice notice-danger mb-5 text-xs">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        ) : null}

        {activeTab === "shopping" ? (
          <div className="space-y-6">
            <form
              onSubmit={(e) => void handleManualAddShopping(e)}
              className="surface-card card-pad space-y-3"
            >
              <div className="grid gap-2.5 sm:grid-cols-12">
                <input
                  type="text"
                  required
                  value={newShopName}
                  onChange={(e) => setNewShopName(e.target.value)}
                  placeholder="想买点什么？（如：西红柿、鲜牛奶）"
                  className="input input-on-subtle sm:col-span-5"
                />
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={newShopQty}
                  onChange={(e) => setNewShopQty(e.target.value)}
                  placeholder="数量"
                  className="input input-on-subtle tabular-nums sm:col-span-2"
                />
                <input
                  type="text"
                  value={newShopUnit}
                  onChange={(e) => setNewShopUnit(e.target.value)}
                  placeholder="单位"
                  className="input input-on-subtle sm:col-span-2"
                />
                <input
                  type="text"
                  value={newShopNotes}
                  onChange={(e) => setNewShopNotes(e.target.value)}
                  placeholder="备注（可选）"
                  className="input input-on-subtle sm:col-span-3"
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

            <section className="space-y-2.5">
              <h3 className="px-1 text-xs font-semibold text-ink-2">
                待购买（{pendingShoppingItems.length}）
              </h3>

              {loading ? (
                <div className="list-group">
                  {[0, 1, 2].map((idx) => (
                    <div
                      key={idx}
                      className="flex items-center justify-between gap-3 px-4 py-3.5"
                    >
                      <div className="flex items-center gap-3">
                        <div className="skeleton h-5 w-5 rounded-md" />
                        <div className="skeleton h-4 w-32" />
                      </div>
                      <div className="skeleton h-7 w-7 rounded-md" />
                    </div>
                  ))}
                </div>
              ) : pendingShoppingItems.length === 0 ? (
                <div className="empty">
                  <ShoppingCart className="h-7 w-7 text-ink-3" strokeWidth={1.5} />
                  <p className="font-medium text-ink-2">待买清单是空的</p>
                  <p className="text-xs text-ink-3">
                    对话里让助手帮你加购，或直接在上方添几样。
                  </p>
                </div>
              ) : (
                <div className="list-group">
                  {pendingShoppingItems.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-center justify-between gap-3 px-4 py-3.5 transition-colors hover:bg-surface/70 md:px-5"
                    >
                      <div className="flex min-w-0 items-center gap-3">
                        <input
                          type="checkbox"
                          checked={false}
                          disabled={busyId === item.id}
                          aria-label={`标记 ${item.name} 为已买`}
                          onChange={() => void handleToggleShoppingStatus(item)}
                          className="checkbox shrink-0"
                        />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate text-[14.5px] font-medium text-ink">
                              {item.name}
                            </span>
                            {item.quantity !== null ? (
                              <span className="badge tabular-nums">
                                {item.quantity} {item.unit ?? ""}
                              </span>
                            ) : null}
                            {item.source === "agent_proposal" ? (
                              <span className="badge badge-info">对话建议</span>
                            ) : item.source === "low_stock" ? (
                              <span className="badge badge-warn">补货</span>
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
                        className="icon-btn icon-btn-sm hover:bg-danger-soft hover:text-danger-strong"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {purchasedShoppingItems.length > 0 ? (
              <section className="space-y-2.5">
                <div className="flex items-center justify-between px-1">
                  <h3 className="text-xs font-semibold text-ink-3">
                    已买 / 已核销（{purchasedShoppingItems.length}）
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
                <div className="list-group">
                  {purchasedShoppingItems.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-center justify-between gap-3 px-4 py-3 md:px-5"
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
                              <span className="badge badge-ok">
                                <CheckCircle2 className="h-3 w-3" />
                                已由小票自动核销
                              </span>
                            ) : null}
                          </div>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          disabled={busyId === item.id}
                          onClick={() => void handleToggleShoppingStatus(item)}
                          className="btn btn-ghost btn-sm h-7 px-2 text-xs"
                        >
                          <RotateCcw className="h-3 w-3" />
                          恢复
                        </button>
                        <button
                          type="button"
                          disabled={busyId === item.id}
                          aria-label={`删除已购项 ${item.name}`}
                          onClick={() => void handleDeleteShoppingItem(item)}
                          className="icon-btn icon-btn-sm hover:bg-danger-soft hover:text-danger-strong"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            ) : null}
          </div>
        ) : loading ? (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {[0, 1, 2, 3].map((idx) => (
              <div key={idx} className="surface-card space-y-3 p-4">
                <div className="flex items-center justify-between">
                  <div className="skeleton h-4 w-28" />
                  <div className="skeleton h-5 w-14 rounded-full" />
                </div>
                <div className="skeleton h-3 w-40" />
                <div className="flex items-center justify-between pt-1">
                  <div className="skeleton h-8 w-16 rounded-lg" />
                  <div className="skeleton h-8 w-24 rounded-full" />
                </div>
              </div>
            ))}
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="empty">
            <PackageOpen className="h-7 w-7 text-ink-3" strokeWidth={1.5} />
            <p className="font-medium text-ink-2">
              {hasActiveFilters ? "没有符合条件的食材" : "冰箱还是空的"}
            </p>
            <p className="max-w-xs text-xs text-ink-3">
              {hasActiveFilters
                ? "试试清空搜索或切换筛选条件。"
                : "拍一张超市小票或订单截图，30 秒把食材填进来。"}
            </p>
            {hasActiveFilters ? (
              <button
                type="button"
                onClick={resetFilters}
                className="btn btn-secondary btn-sm mt-2"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                重置筛选
              </button>
            ) : null}
          </div>
        ) : (
          <div className="space-y-6">
            {/* Group 1: Expired & Expiring Soon */}
            {groupedItems.urgent.length > 0 ? (
              <section className="space-y-2.5">
                <div className="flex items-center justify-between px-0.5">
                  <h3 className="flex items-center gap-1.5 text-xs font-semibold text-ink">
                    <AlertTriangle className="h-3.5 w-3.5 text-danger-strong" />
                    优先消耗
                    <span className="badge badge-warn tabular-nums">
                      {groupedItems.urgent.length}
                    </span>
                  </h3>
                  <span className="text-[11.5px] text-ink-3">
                    点击数量可直接修改
                  </span>
                </div>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  {groupedItems.urgent.map(renderInventoryCard)}
                </div>
              </section>
            ) : null}

            {/* Group 2: Regular in-stock items */}
            {groupedItems.regular.length > 0 ? (
              <section className="space-y-2.5">
                {activeGroupCount > 1 ? (
                  <div className="flex items-center justify-between px-0.5">
                    <h3 className="flex items-center gap-1.5 text-xs font-semibold text-ink-2">
                      其他在库
                      <span className="badge tabular-nums">
                        {groupedItems.regular.length}
                      </span>
                    </h3>
                  </div>
                ) : null}
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  {groupedItems.regular.map(renderInventoryCard)}
                </div>
              </section>
            ) : null}

            {/* Group 3: Consumed / Discarded */}
            {groupedItems.inactive.length > 0 ? (
              <section className="space-y-2.5">
                <div className="flex items-center justify-between px-0.5">
                  <h3 className="flex items-center gap-1.5 text-xs font-semibold text-ink-3">
                    已用完 / 已丢弃
                    <span className="badge tabular-nums">
                      {groupedItems.inactive.length}
                    </span>
                  </h3>
                </div>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  {groupedItems.inactive.map(renderInventoryCard)}
                </div>
              </section>
            ) : null}
          </div>
        )}
      </div>

      {/* Mobile thumb-zone floating CTA (only on inventory tab, hidden on shopping list!) */}
      {activeTab === "inventory" ? (
        <button
          type="button"
          onClick={() => setShowReceiptModal(true)}
          className="btn btn-primary absolute right-4 bottom-[calc(1rem+env(safe-area-inset-bottom))] z-30 h-11 px-4 text-[13.5px] shadow-fab md:hidden"
        >
          <Camera className="h-4 w-4" strokeWidth={2} />
          拍照/小票录入
        </button>
      ) : null}

      {showReceiptModal ? (
        <ReceiptIntakeModal
          onClose={() => setShowReceiptModal(false)}
          onSwitchToManual={() => {
            setShowReceiptModal(false);
            setEditingItem(null);
            setShowManualModal(true);
          }}
          onConfirmed={(createdCount, reconciledShoppingCount = 0) => {
            setShowReceiptModal(false);
            void loadInventory();
            onDataMutated();
            const reconciledSuffix =
              reconciledShoppingCount > 0
                ? `，并同步划掉 ${reconciledShoppingCount} 项待买清单`
                : "";
            showToast(
              `已确认入库 ${createdCount} 项食材${reconciledSuffix}`,
            );
          }}
        />
      ) : null}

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
    </div>
  );
}
