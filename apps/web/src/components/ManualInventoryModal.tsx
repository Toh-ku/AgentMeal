import { useEffect, useState } from "react";
import { AlertTriangle, Loader2, X } from "lucide-react";
import type {
  CreateInventoryItemInput,
  InventoryItem,
  InventoryStatus,
  StorageLocation,
  UpdateInventoryItemInput,
} from "@agent-meal/protocol";
import {
  fromDateInputValue,
  LOCATION_LABELS,
  offsetLocalDateInputValue,
  STATUS_LABELS,
  toDateInputValue,
} from "../lib/format";

interface ManualInventoryModalProps {
  initialItem?: InventoryItem | null;
  onClose: () => void;
  onCreate: (input: CreateInventoryItemInput) => Promise<void>;
  onUpdate: (id: string, input: UpdateInventoryItemInput) => Promise<void>;
}

const CATEGORIES = [
  { value: "vegetable", label: "蔬菜" },
  { value: "fruit", label: "水果" },
  { value: "meat", label: "肉禽" },
  { value: "seafood", label: "海鲜水产" },
  { value: "egg_dairy", label: "蛋奶豆制品" },
  { value: "staple", label: "主食面点" },
  { value: "condiment", label: "调料酱汁" },
  { value: "snack", label: "零食饮品" },
  { value: "other", label: "其他" },
];

const QUICK_UNITS = ["个", "g", "盒", "袋", "瓶", "把", "份"] as const;

const QUICK_SHELF_LIFE_DAYS = [
  { label: "3 天", days: 3 },
  { label: "7 天", days: 7 },
  { label: "14 天", days: 14 },
  { label: "1 个月", days: 30 },
] as const;

export function ManualInventoryModal({
  initialItem,
  onClose,
  onCreate,
  onUpdate,
}: ManualInventoryModalProps) {
  const isEdit = Boolean(initialItem);

  const [name, setName] = useState(initialItem?.name ?? "");
  const [category, setCategory] = useState(initialItem?.category ?? "vegetable");
  const [quantity, setQuantity] = useState(
    initialItem ? String(initialItem.quantity) : "1",
  );
  const [unit, setUnit] = useState(initialItem?.unit ?? "份");
  const [location, setLocation] = useState<StorageLocation>(
    initialItem?.location ?? "fridge",
  );
  const [status, setStatus] = useState<InventoryStatus>(
    initialItem?.status ?? "active",
  );
  const [expiresDate, setExpiresDate] = useState(
    toDateInputValue(initialItem?.expiresAt),
  );
  const [notes, setNotes] = useState(initialItem?.notes ?? "");
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && !saving) {
        onClose();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, saving]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmedName = name.trim();
    const parsedQty = Number(quantity);
    if (!trimmedName) {
      setErrorMsg("请填写食材名称。");
      return;
    }
    if (!Number.isFinite(parsedQty) || parsedQty < 0) {
      setErrorMsg("数量必须是非负数字。");
      return;
    }
    if (!unit.trim()) {
      setErrorMsg("请填写单位（如 个、g、盒、把）。");
      return;
    }

    setSaving(true);
    setErrorMsg(null);
    try {
      const expiresAt = fromDateInputValue(expiresDate);
      if (isEdit && initialItem) {
        await onUpdate(initialItem.id, {
          name: trimmedName,
          category,
          quantity: parsedQty,
          unit: unit.trim(),
          location,
          status,
          expiresAt,
          notes: notes.trim() || null,
        });
      } else {
        await onCreate({
          name: trimmedName,
          category,
          quantity: parsedQty,
          unit: unit.trim(),
          location,
          expiresAt,
          notes: notes.trim() || null,
        });
      }
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "保存失败，请重试。");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="manual-inventory-title"
        className="modal-panel md:max-w-lg"
      >
        <div className="modal-handle" />
        <div className="modal-header">
          <div>
            <h3
              id="manual-inventory-title"
              className="text-[15px] font-semibold text-ink"
            >
              {isEdit ? "编辑食材" : "手动新增食材"}
            </h3>
            <p className="mt-0.5 text-xs text-ink-3">
              填写名称、数量与存储位置，保质期用于自动临期提醒。
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭弹窗"
            className="icon-btn -mt-1 -mr-1.5"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="modal-body space-y-5">
            {/* Group 1: Basic Info */}
            <fieldset className="space-y-3.5">
              <legend className="text-[11px] font-semibold tracking-wider text-ink-3 uppercase">
                基本信息
              </legend>
              <div>
                <label htmlFor="manual-item-name" className="label">
                  食材名称 *
                </label>
                <input
                  id="manual-item-name"
                  type="text"
                  required
                  autoFocus={!isEdit}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如：西红柿、鸡胸肉、鲜牛奶"
                  className="input"
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="manual-item-qty" className="label">
                    数量 *
                  </label>
                  <input
                    id="manual-item-qty"
                    type="number"
                    step="any"
                    min="0"
                    required
                    value={quantity}
                    onChange={(e) => setQuantity(e.target.value)}
                    className="input tabular-nums"
                  />
                </div>
                <div>
                  <label htmlFor="manual-item-unit" className="label">
                    单位 *
                  </label>
                  <input
                    id="manual-item-unit"
                    type="text"
                    required
                    value={unit}
                    onChange={(e) => setUnit(e.target.value)}
                    placeholder="个 / g / 盒 / 把"
                    className="input"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <span className="mr-0.5 text-[11px] text-ink-3">常用单位</span>
                {QUICK_UNITS.map((u) => {
                  const active = unit.trim() === u;
                  return (
                    <button
                      key={u}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setUnit(u)}
                      className="pill h-7 px-2.5 text-xs"
                    >
                      {u}
                    </button>
                  );
                })}
              </div>
            </fieldset>

            <div className="divider" />

            {/* Group 2: Storage & Shelf life */}
            <fieldset className="space-y-3.5">
              <legend className="text-[11px] font-semibold tracking-wider text-ink-3 uppercase">
                存储与保质期
              </legend>

              <div>
                <span className="label">存储位置</span>
                <div
                  role="group"
                  aria-label="存储位置"
                  className="segmented grid w-full grid-cols-3"
                >
                  {(Object.keys(LOCATION_LABELS) as StorageLocation[]).map(
                    (loc) => (
                      <button
                        key={loc}
                        type="button"
                        aria-pressed={location === loc}
                        onClick={() => setLocation(loc)}
                        className="segmented-item w-full"
                      >
                        {LOCATION_LABELS[loc]}
                      </button>
                    ),
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="manual-item-category" className="label">
                    分类
                  </label>
                  <select
                    id="manual-item-category"
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                    className="input"
                  >
                    {CATEGORIES.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="manual-item-expires" className="label">
                    保质期至（可选）
                  </label>
                  <input
                    id="manual-item-expires"
                    type="date"
                    value={expiresDate}
                    onChange={(e) => setExpiresDate(e.target.value)}
                    className="input"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <span className="mr-0.5 text-[11px] text-ink-3">快捷保质期</span>
                {QUICK_SHELF_LIFE_DAYS.map((preset) => {
                  const presetDate = offsetLocalDateInputValue(preset.days);
                  const active = expiresDate === presetDate;
                  return (
                    <button
                      key={preset.days}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setExpiresDate(presetDate)}
                      className="pill h-7 px-2.5 text-xs"
                    >
                      {preset.label}
                    </button>
                  );
                })}
                {expiresDate ? (
                  <button
                    type="button"
                    onClick={() => setExpiresDate("")}
                    className="cursor-pointer rounded-full px-2 py-1 text-xs text-ink-3 transition-colors hover:bg-surface hover:text-ink"
                  >
                    清空
                  </button>
                ) : null}
              </div>

              {isEdit ? (
                <div>
                  <label htmlFor="manual-item-status" className="label">
                    库存状态
                  </label>
                  <select
                    id="manual-item-status"
                    value={status}
                    onChange={(e) =>
                      setStatus(e.target.value as InventoryStatus)
                    }
                    className="input"
                  >
                    {(Object.keys(STATUS_LABELS) as InventoryStatus[]).map(
                      (st) => (
                        <option key={st} value={st}>
                          {STATUS_LABELS[st]}
                        </option>
                      ),
                    )}
                  </select>
                </div>
              ) : null}
            </fieldset>

            <div className="divider" />

            {/* Group 3: Notes */}
            <div>
              <label htmlFor="manual-item-notes" className="label">
                备注（可选）
              </label>
              <input
                id="manual-item-notes"
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="例如：已开封、优先吃、冷冻分装"
                className="input"
              />
            </div>

            {errorMsg ? (
              <div className="notice notice-danger text-xs">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{errorMsg}</span>
              </div>
            ) : null}
          </div>

          <div className="modal-footer">
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="btn btn-secondary"
            >
              取消
            </button>
            <button type="submit" disabled={saving} className="btn btn-primary">
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              {isEdit ? "保存修改" : "确认添加"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
