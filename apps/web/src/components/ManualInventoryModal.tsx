import { useState } from "react";
import { Loader2, X } from "lucide-react";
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
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-0 sm:items-center sm:p-4">
      <div className="w-full max-w-md rounded-t-2xl bg-white p-5 shadow-xl sm:rounded-2xl">
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-base font-semibold text-stone-900">
            {isEdit ? "编辑食材" : "手动新增食材"}
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭弹窗"
            className="rounded-lg p-1.5 text-stone-400 transition hover:bg-stone-100 hover:text-stone-700"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5">
          <div>
            <label className="mb-1 block text-xs font-medium text-stone-700">
              食材名称 *
            </label>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：西红柿、鸡胸肉、鲜牛奶"
              className="w-full rounded-xl border border-stone-200 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-stone-700">
                数量 *
              </label>
              <input
                type="number"
                step="any"
                min="0"
                required
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
                className="w-full rounded-xl border border-stone-200 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-stone-700">
                单位 *
              </label>
              <input
                type="text"
                required
                value={unit}
                onChange={(e) => setUnit(e.target.value)}
                placeholder="个 / g / 盒 / 把"
                className="w-full rounded-xl border border-stone-200 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-stone-700">
                存储位置
              </label>
              <select
                value={location}
                onChange={(e) => setLocation(e.target.value as StorageLocation)}
                className="w-full rounded-xl border border-stone-200 bg-white px-3 py-2 text-sm focus:border-amber-500 focus:outline-none"
              >
                {(Object.keys(LOCATION_LABELS) as StorageLocation[]).map(
                  (loc) => (
                    <option key={loc} value={loc}>
                      {LOCATION_LABELS[loc]}
                    </option>
                  ),
                )}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-stone-700">
                分类
              </label>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                className="w-full rounded-xl border border-stone-200 bg-white px-3 py-2 text-sm focus:border-amber-500 focus:outline-none"
              >
                {CATEGORIES.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-stone-700">
                保质期至（可选）
              </label>
              <input
                type="date"
                value={expiresDate}
                onChange={(e) => setExpiresDate(e.target.value)}
                className="w-full rounded-xl border border-stone-200 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none"
              />
            </div>
            {isEdit ? (
              <div>
                <label className="mb-1 block text-xs font-medium text-stone-700">
                  状态
                </label>
                <select
                  value={status}
                  onChange={(e) => setStatus(e.target.value as InventoryStatus)}
                  className="w-full rounded-xl border border-stone-200 bg-white px-3 py-2 text-sm focus:border-amber-500 focus:outline-none"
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
            ) : (
              <div />
            )}
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-stone-700">
              备注（可选）
            </label>
            <input
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="例如：已开封、优先吃"
              className="w-full rounded-xl border border-stone-200 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none"
            />
          </div>

          {errorMsg ? (
            <p className="rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700">
              {errorMsg}
            </p>
          ) : null}

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="min-h-[40px] rounded-xl border border-stone-200 px-4 py-2 text-xs font-medium text-stone-700 transition hover:bg-stone-50"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-amber-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-amber-700 disabled:opacity-50"
            >
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              {isEdit ? "保存修改" : "确认添加"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
