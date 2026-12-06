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

  function updateRow(id: string, patch: Partial<EditableDraftRow>) {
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
    <div className="modal-backdrop">
      <div className="modal-panel">
        <div className="modal-handle" />
        {/* Header */}
        <div className="modal-header">
          <div>
            <h3 className="text-[15px] font-semibold text-ink">
              小票 / 订单截图识别入库
            </h3>
            <p className="mt-0.5 text-xs text-ink-3">
              识别结果仅作为待核对草稿，经你勾选微调并确认后才会写入库存。
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭弹窗"
            className="btn btn-ghost btn-icon -mt-1 -mr-1.5"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="modal-body">
          {!draft ? (
            <div className="space-y-4">
              {/* Source type toggle */}
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => setSourceType("receipt_photo")}
                  className={`flex h-11 cursor-pointer items-center justify-center gap-2 rounded-lg border px-3 text-xs font-medium transition-colors active:scale-[0.99] disabled:opacity-45 md:h-10 ${
                    sourceType === "receipt_photo"
                      ? "border-ink bg-subtle text-ink"
                      : "border-line bg-canvas text-ink-2 hover:border-line-strong hover:text-ink"
                  }`}
                >
                  <Camera className="h-4 w-4" strokeWidth={1.75} />
                  超市/菜场小票
                </button>
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => setSourceType("app_order_screenshot")}
                  className={`flex h-11 cursor-pointer items-center justify-center gap-2 rounded-lg border px-3 text-xs font-medium transition-colors active:scale-[0.99] disabled:opacity-45 md:h-10 ${
                    sourceType === "app_order_screenshot"
                      ? "border-ink bg-subtle text-ink"
                      : "border-line bg-canvas text-ink-2 hover:border-line-strong hover:text-ink"
                  }`}
                >
                  <FileImage className="h-4 w-4" strokeWidth={1.75} />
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
                <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-line-strong bg-subtle px-6 py-12 text-center">
                  <Loader2 className="h-6 w-6 animate-spin text-accent" />
                  <p className="mt-3 text-sm font-medium text-ink">
                    正在调用视觉模型解析小票条目...
                  </p>
                  <p className="mt-1 text-xs text-ink-3">
                    {selectedFile?.name ?? ""} · 通常需要 5–15 秒，请稍候
                  </p>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex w-full cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed border-line-strong bg-subtle px-6 py-12 text-center transition-colors hover:border-ink-3 hover:bg-muted/60"
                >
                  <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-line bg-canvas text-ink">
                    <Upload className="h-5 w-5" strokeWidth={1.75} />
                  </div>
                  <p className="mt-3 text-sm font-medium text-ink">
                    点击拍照或选择图片上传
                  </p>
                  <p className="mt-1 text-xs text-ink-3">
                    支持 JPG / PNG / WebP，最大 10MB
                  </p>
                </button>
              )}

              {errorMsg ? (
                <div className="notice notice-danger flex-col gap-3 text-xs">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{errorMsg}</span>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {selectedFile ? (
                      <button
                        type="button"
                        onClick={() => void runExtraction(selectedFile)}
                        className="btn btn-primary btn-sm"
                      >
                        <RefreshCw className="h-3 w-3" />
                        重试识别
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onSwitchToManual();
                      }}
                      className="btn btn-secondary btn-sm"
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
                <div className="notice notice-warn text-xs">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    检测到这张图片与历史草稿（{draft.duplicateOfDraftId}）内容一致，请核对是否已录入过，避免重复入库。
                  </span>
                </div>
              ) : null}

              {/* Purchase date + summary */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-subtle px-3.5 py-2.5">
                <div className="flex items-center gap-2 text-xs">
                  <label className="font-medium text-ink-2">购买日期：</label>
                  <input
                    type="date"
                    value={purchasedDate}
                    onChange={(e) => setPurchasedDate(e.target.value)}
                    className="input h-7 w-auto px-2 text-xs"
                  />
                </div>
                <span className="text-xs text-ink-2 tabular-nums">
                  共识别 <strong className="text-ink">{rows.length}</strong>{" "}
                  条，已勾选{" "}
                  <strong className="text-accent">{selectedCount}</strong> 条
                </span>
              </div>

              {/* Editable rows */}
              {rows.length === 0 ? (
                <div className="empty py-8 text-xs">
                  未在图片中识别出可用条目，请换一张更清晰的图片或转为手动录入。
                </div>
              ) : (
                <div className="space-y-2.5">
                  {rows.map((row) => (
                    <div
                      key={row.id}
                      className={`rounded-xl border p-3 transition-colors ${
                        row.selected
                          ? "border-line-strong bg-canvas"
                          : "border-line bg-subtle opacity-70"
                      }`}
                    >
                      <div className="mb-2.5 flex items-center justify-between gap-2">
                        <label className="flex min-w-0 cursor-pointer items-center gap-2 text-xs font-medium text-ink-2">
                          <input
                            type="checkbox"
                            checked={row.selected}
                            onChange={(e) =>
                              updateRow(row.id, { selected: e.target.checked })
                            }
                            className="checkbox"
                          />
                          <span className="truncate text-ink-3">
                            原文：{row.rawText}
                          </span>
                        </label>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {!row.isFood ? (
                            <span className="badge">非食品（默认不入库）</span>
                          ) : null}
                          {row.confidence < 0.7 ? (
                            <span className="badge badge-warn">需核对</span>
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
                          className="input col-span-2 h-10 px-3 text-base sm:col-span-2 md:h-8 md:px-2.5 md:text-xs"
                        />
                        <div className="col-span-2 flex gap-2 sm:col-span-1 sm:gap-1.5">
                          <input
                            type="number"
                            step="any"
                            min="0.01"
                            value={row.quantity}
                            onChange={(e) =>
                              updateRow(row.id, { quantity: e.target.value })
                            }
                            className="input h-10 flex-1 px-2.5 text-base tabular-nums sm:w-16 sm:flex-none md:h-8 md:px-2 md:text-xs"
                          />
                          <input
                            type="text"
                            value={row.unit}
                            onChange={(e) =>
                              updateRow(row.id, { unit: e.target.value })
                            }
                            className="input h-10 w-24 px-2.5 text-base sm:w-14 md:h-8 md:px-2 md:text-xs"
                          />
                        </div>
                        <select
                          value={row.location}
                          onChange={(e) =>
                            updateRow(row.id, {
                              location: e.target.value as StorageLocation,
                            })
                          }
                          className="input h-10 px-2.5 text-base md:h-8 md:px-2 md:text-xs"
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
                          className="input h-10 px-2.5 text-base md:h-8 md:px-2 md:text-xs"
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {errorMsg ? (
                <div className="notice notice-danger text-xs">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{errorMsg}</span>
                </div>
              ) : null}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="modal-footer justify-between">
          {draft ? (
            <button
              type="button"
              disabled={confirming}
              onClick={() => {
                setDraft(null);
                setRows([]);
                setErrorMsg(null);
              }}
              className="btn btn-secondary"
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
              className="btn btn-ghost"
            >
              改为手动录入
            </button>
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="btn btn-secondary"
            >
              关闭
            </button>
            {draft ? (
              <button
                type="button"
                disabled={confirming || selectedCount === 0}
                onClick={() => void handleConfirm()}
                className="btn btn-primary"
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
