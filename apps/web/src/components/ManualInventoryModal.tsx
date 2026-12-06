import { useState } from "react";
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
    <div className="modal-backdrop">
      <div className="modal-panel md:max-w-md">
        <div className="modal-handle" />
        <div className="modal-header">
          <h3 className="text-[15px] font-semibold text-ink">
            {isEdit ? "编辑食材" : "手动新增食材"}
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭弹窗"
            className="btn btn-ghost btn-icon -mt-1 -mr-1.5"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="flex min-h-0 flex-1 flex-col">
          <div className="modal-body space-y-4">
            <div>
              <label className="label">食材名称 *</label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：西红柿、鸡胸肉、鲜牛奶"
                className="input"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="label">数量 *</label>
                <input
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
                <label className="label">单位 *</label>
                <input
                  type="text"
                  required
                  value={unit}
                  onChange={(e) => setUnit(e.target.value)}
                  placeholder="个 / g / 盒 / 把"
                  className="input"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="label">存储位置</label>
                <select
                  value={location}
                  onChange={(e) =>
                    setLocation(e.target.value as StorageLocation)
                  }
                  className="input"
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
                <label className="label">分类</label>
                <select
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
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="label">保质期至（可选）</label>
                <input
                  type="date"
                  value={expiresDate}
                  onChange={(e) => setExpiresDate(e.target.value)}
                  className="input"
                />
              </div>
              {isEdit ? (
                <div>
                  <label className="label">状态</label>
                  <select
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
              ) : (
                <div />
              )}
            </div>

            <div>
              <label className="label">备注（可选）</label>
              <input
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="例如：已开封、优先吃"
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
              className="btn btn-secondary"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={saving}
              className="btn btn-primary"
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
