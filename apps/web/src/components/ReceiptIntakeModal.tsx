import { useRef, useState } from "react";
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  FileImage,
  Loader2,
  RefreshCw,
  Upload,
  X,
} from "lucide-react";
import type {
  ConfirmIntakeDraftItemInput,
  IntakeDraft,
  ReceiptSourceType,
  StorageLocation,
} from "@agent-meal/protocol";
import { api } from "../lib/api";
import {
  fromDateInputValue,
  LOCATION_LABELS,
  toDateInputValue,
} from "../lib/format";

interface ReceiptIntakeModalProps {
  onClose: () => void;
  onConfirmed: (createdCount: number) => void;
  onSwitchToManual: () => void;
}

interface EditableDraftRow {
  id: string;
  rawText: string;
  name: string;
  category: string;
  quantity: string;
  unit: string;
  location: StorageLocation;
  expiresDate: string;
  confidence: number;
  selected: boolean;
  isFood: boolean;
}

export function ReceiptIntakeModal({
  onClose,
  onConfirmed,
  onSwitchToManual,
}: ReceiptIntakeModalProps) {
  const [sourceType, setSourceType] =
    useState<ReceiptSourceType>("receipt_photo");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [draft, setDraft] = useState<IntakeDraft | null>(null);
  const [purchasedDate, setPurchasedDate] = useState("");
  const [rows, setRows] = useState<EditableDraftRow[]>([]);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  function hydrateDraft(nextDraft: IntakeDraft) {
    setDraft(nextDraft);
    setPurchasedDate(toDateInputValue(nextDraft.purchasedAt));
    setRows(
      nextDraft.items.map((item) => ({
        id: item.id,
        rawText: item.rawText,
        name: item.name,
        category: item.category,
        quantity: String(item.quantity),
        unit: item.unit,
        location: item.location,
        expiresDate: toDateInputValue(item.expiresAt),
        confidence: item.confidence,
        selected: item.selected,
        isFood: item.isFood,
      })),
    );
  }

  async function runExtraction(file: File) {
    setUploading(true);
    setErrorMsg(null);
    try {
      const created = await api.createIntakeDraftFromImage(file, sourceType);
      hydrateDraft(created);
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : "图片识别失败，请重试或转为手动录入。",
      );
    } finally {
      setUploading(false);
    }
  }

  function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setSelectedFile(file);
    void runExtraction(file);
  }

  function updateRow(
    id: string,
    patch: Partial<EditableDraftRow>,
  ) {
    setRows((prev) =>
      prev.map((row) => (row.id === id ? { ...row, ...patch } : row)),
    );
  }

  async function handleConfirm() {
    if (!draft) return;
    const selectedRows = rows.filter((r) => r.selected);
    if (selectedRows.length === 0) {
      setErrorMsg("请至少勾选一项要入库的食材。");
      return;
    }

    const items: ConfirmIntakeDraftItemInput[] = [];
    for (const row of rows) {
      const qty = Number(row.quantity);
      if (row.selected && (!Number.isFinite(qty) || qty <= 0)) {
        setErrorMsg(`「${row.name || row.rawText}」的数量必须大于 0。`);
        return;
      }
      items.push({
        id: row.id,
        name: row.name.trim() || row.rawText,
        category: row.category || "other",
        quantity: Number.isFinite(qty) && qty > 0 ? qty : 1,
        unit: row.unit.trim() || "份",
        location: row.location,
        expiresAt: fromDateInputValue(row.expiresDate),
        selected: row.selected,
      });
    }

    setConfirming(true);
    setErrorMsg(null);
    try {
      const res = await api.confirmIntakeDraft(draft.id, {
        purchasedAt: fromDateInputValue(purchasedDate) ?? undefined,
        items,
      });
      onConfirmed(res.createdItems.length);
      onClose();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "确认入库失败，请稍后重试。",
      );
    } finally {
      setConfirming(false);
    }
  }

  const selectedCount = rows.filter((r) => r.selected).length;

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 p-0 sm:items-center sm:p-4">
      <div className="flex max-h-[92vh] w-full max-w-2xl flex-col rounded-t-2xl bg-white shadow-xl sm:rounded-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-stone-200 px-5 py-4">
          <div>
            <h3 className="text-base font-semibold text-stone-900">
              小票 / 订单截图识别入库
            </h3>
            <p className="text-xs text-stone-500">
              识别结果仅作为待核对草稿，经你勾选微调并确认后才会写入库存。
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭弹窗"
            className="rounded-lg p-1.5 text-stone-400 transition hover:bg-stone-100 hover:text-stone-700"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5">
          {!draft ? (
            <div className="space-y-4">
              {/* Source type toggle */}
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => setSourceType("receipt_photo")}
                  className={`flex min-h-[44px] items-center justify-center gap-2 rounded-xl border px-3 py-2 text-xs font-medium transition ${
                    sourceType === "receipt_photo"
                      ? "border-amber-500 bg-amber-50 text-amber-900"
                      : "border-stone-200 text-stone-600 hover:bg-stone-50"
                  }`}
                >
                  <Camera className="h-4 w-4" />
                  超市/菜场小票
                </button>
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => setSourceType("app_order_screenshot")}
                  className={`flex min-h-[44px] items-center justify-center gap-2 rounded-xl border px-3 py-2 text-xs font-medium transition ${
                    sourceType === "app_order_screenshot"
                      ? "border-amber-500 bg-amber-50 text-amber-900"
                      : "border-stone-200 text-stone-600 hover:bg-stone-50"
                  }`}
                >
                  <FileImage className="h-4 w-4" />
                  买菜 App 订单截图
                </button>
              </div>

              {/* Upload dropzone */}
              <input
                ref={fileInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                onChange={handleFileChange}
                className="hidden"
              />

              {uploading ? (
                <div className="flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-amber-300 bg-amber-50/50 px-6 py-12 text-center">
                  <Loader2 className="h-8 w-8 animate-spin text-amber-600" />
                  <p className="mt-3 text-sm font-medium text-stone-800">
                    正在调用视觉模型解析小票条目...
                  </p>
                  <p className="mt-1 text-xs text-stone-500">
                    {selectedFile?.name ?? ""} · 通常需要 5–15 秒，请稍候
                  </p>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex w-full flex-col items-center justify-center rounded-2xl border-2 border-dashed border-stone-300 bg-stone-50/70 px-6 py-12 text-center transition hover:border-amber-400 hover:bg-amber-50/30"
                >
                  <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-white text-amber-600 shadow-xs">
                    <Upload className="h-6 w-6" />
                  </div>
                  <p className="mt-3 text-sm font-semibold text-stone-800">
                    点击拍照或选择图片上传
                  </p>
                  <p className="mt-1 text-xs text-stone-500">
                    支持 JPG / PNG / WebP，最大 10MB
                  </p>
                </button>
              )}

              {errorMsg ? (
                <div className="space-y-3 rounded-xl border border-rose-200 bg-rose-50 p-3.5 text-xs text-rose-800">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
                    <span>{errorMsg}</span>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {selectedFile ? (
                      <button
                        type="button"
                        onClick={() => void runExtraction(selectedFile)}
                        className="inline-flex min-h-[36px] items-center gap-1 rounded-lg bg-rose-600 px-3 py-1.5 font-medium text-white hover:bg-rose-700"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        重试识别
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onSwitchToManual();
                      }}
                      className="inline-flex min-h-[36px] items-center rounded-lg border border-rose-300 bg-white px-3 py-1.5 font-medium text-rose-800 hover:bg-rose-50"
                    >
                      转为手动录入
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="space-y-4">
              {/* Duplicate receipt warning */}
              {draft.duplicateOfDraftId ? (
                <div className="flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                  <span>
                    检测到这张图片与历史草稿（{draft.duplicateOfDraftId}）内容一致，请核对是否已录入过，避免重复入库。
                  </span>
                </div>
              ) : null}

              {/* Purchase date + summary */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-stone-50 px-3.5 py-2.5">
                <div className="flex items-center gap-2 text-xs">
                  <label className="font-medium text-stone-600">
                    购买日期：
                  </label>
                  <input
                    type="date"
                    value={purchasedDate}
                    onChange={(e) => setPurchasedDate(e.target.value)}
                    className="rounded-lg border border-stone-200 bg-white px-2.5 py-1 text-xs focus:border-amber-500 focus:outline-none"
                  />
                </div>
                <span className="text-xs text-stone-600">
                  共识别 <strong className="text-stone-900">{rows.length}</strong>{" "}
                  条，已勾选{" "}
                  <strong className="text-amber-700">{selectedCount}</strong> 条
                </span>
              </div>

              {/* Editable rows */}
              {rows.length === 0 ? (
                <div className="rounded-xl border border-stone-200 p-6 text-center text-xs text-stone-500">
                  未在图片中识别出可用条目，请换一张更清晰的图片或转为手动录入。
                </div>
              ) : (
                <div className="space-y-2.5">
                  {rows.map((row) => (
                    <div
                      key={row.id}
                      className={`rounded-xl border p-3 transition ${
                        row.selected
                          ? "border-amber-200 bg-white"
                          : "border-stone-200 bg-stone-50/70 opacity-75"
                      }`}
                    >
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <label className="flex items-center gap-2 text-xs font-medium text-stone-700">
                          <input
                            type="checkbox"
                            checked={row.selected}
                            onChange={(e) =>
                              updateRow(row.id, { selected: e.target.checked })
                            }
                            className="h-4 w-4 rounded accent-amber-600"
                          />
                          <span className="truncate text-stone-500">
                            原文：{row.rawText}
                          </span>
                        </label>
                        <div className="flex items-center gap-1.5">
                          {!row.isFood ? (
                            <span className="rounded-full bg-stone-200 px-2 py-0.5 text-[10px] font-medium text-stone-600">
                              非食品（默认不入库）
                            </span>
                          ) : null}
                          {row.confidence < 0.7 ? (
                            <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-medium text-amber-800">
                              需核对
                            </span>
                          ) : null}
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                        <input
                          type="text"
                          value={row.name}
                          onChange={(e) =>
                            updateRow(row.id, { name: e.target.value })
                          }
                          placeholder="食材名"
                          className="col-span-2 rounded-lg border border-stone-200 px-2.5 py-1.5 text-xs focus:border-amber-500 focus:outline-none sm:col-span-2"
                        />
                        <div className="flex gap-1">
                          <input
                            type="number"
                            step="any"
                            min="0.01"
                            value={row.quantity}
                            onChange={(e) =>
                              updateRow(row.id, { quantity: e.target.value })
                            }
                            className="w-16 rounded-lg border border-stone-200 px-2 py-1.5 text-xs focus:border-amber-500 focus:outline-none"
                          />
                          <input
                            type="text"
                            value={row.unit}
                            onChange={(e) =>
                              updateRow(row.id, { unit: e.target.value })
                            }
                            className="w-14 rounded-lg border border-stone-200 px-2 py-1.5 text-xs focus:border-amber-500 focus:outline-none"
                          />
                        </div>
                        <select
                          value={row.location}
                          onChange={(e) =>
                            updateRow(row.id, {
                              location: e.target.value as StorageLocation,
                            })
                          }
                          className="rounded-lg border border-stone-200 bg-white px-2 py-1.5 text-xs focus:border-amber-500 focus:outline-none"
                        >
                          {(
                            Object.keys(LOCATION_LABELS) as StorageLocation[]
                          ).map((loc) => (
                            <option key={loc} value={loc}>
                              {LOCATION_LABELS[loc]}
                            </option>
                          ))}
                        </select>
                        <input
                          type="date"
                          value={row.expiresDate}
                          onChange={(e) =>
                            updateRow(row.id, { expiresDate: e.target.value })
                          }
                          title="保质期"
                          className="rounded-lg border border-stone-200 px-2 py-1.5 text-xs focus:border-amber-500 focus:outline-none"
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {errorMsg ? (
                <div className="flex items-center gap-2 rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-700">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span>{errorMsg}</span>
                </div>
              ) : null}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-2 border-t border-stone-200 px-5 py-3.5">
          {draft ? (
            <button
              type="button"
              disabled={confirming}
              onClick={() => {
                setDraft(null);
                setRows([]);
                setErrorMsg(null);
              }}
              className="min-h-[40px] rounded-xl border border-stone-200 px-3.5 py-2 text-xs font-medium text-stone-700 hover:bg-stone-50"
            >
              重新上传
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                onClose();
                onSwitchToManual();
              }}
              className="text-xs font-medium text-stone-500 hover:text-stone-800"
            >
              改为手动录入
            </button>
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="min-h-[40px] rounded-xl border border-stone-200 px-4 py-2 text-xs font-medium text-stone-700 hover:bg-stone-50"
            >
              关闭
            </button>
            {draft ? (
              <button
                type="button"
                disabled={confirming || selectedCount === 0}
                onClick={() => void handleConfirm()}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-amber-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-amber-700 disabled:bg-stone-300"
              >
                {confirming ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <CheckCircle2 className="h-3.5 w-3.5" />
                )}
                确认入库（{selectedCount} 项）
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
