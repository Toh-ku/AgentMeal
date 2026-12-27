import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileImage,
  Images,
  Loader2,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  MAX_RECEIPT_IMAGES_PER_DRAFT,
  type ConfirmIntakeDraftItemInput,
  type IntakeDraft,
  type ReceiptJobProgressEvent,
  type ReceiptSourceType,
  type ReceiptUploadFileSpec,
  type StorageLocation,
} from "@agent-meal/protocol";
import { api, ApiClientError } from "../lib/api";
import {
  applyReceiptJobProgressEvent,
  createInitialReceiptJobLiveState,
  formatErrorWithCode,
  INSUFFICIENT_CREDITS_MESSAGE,
  type ReceiptJobLiveState,
} from "../lib/credits";
import {
  fromDateInputValue,
  LOCATION_LABELS,
  toDateInputValue,
} from "../lib/format";
import {
  compressReceiptImage,
  formatBytesShort,
  type CompressedReceiptImage,
} from "../lib/image-compress";
import {
  deriveReceiptPipelineOverview,
  formatPipelineDurationMs,
  getOperatorStatusClass,
  PIPELINE_STAGE_LABELS,
  REPAIRED_MALFORMED_ITEM_NOTE,
} from "../lib/receipt-pipeline-ui";

interface ReceiptIntakeModalProps {
  onClose: () => void;
  onConfirmed: (createdCount: number, reconciledShoppingCount?: number) => void;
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
  canonicalName?: string | null;
  allergenWarnings?: string[];
  operatorNotes?: string[];
}

interface QueuedReceiptImage {
  localId: string;
  prepared: CompressedReceiptImage;
  previewUrl: string;
}

interface CompressionSummary {
  imageCount: number;
  originalBytes: number;
  finalBytes: number;
  anyCompressed: boolean;
}

const MODAL_STEPS = [
  { id: 1, label: "上传图片" },
  { id: 2, label: "识别进度" },
  { id: 3, label: "核对入库" },
] as const;

let localImageSeq = 0;

function resolveUploadContentType(
  file: File,
): ReceiptUploadFileSpec["contentType"] {
  const raw = file.type.toLowerCase();
  if (raw === "image/png") return "image/png";
  if (raw === "image/webp") return "image/webp";
  if (raw === "image/jpeg" || raw === "image/jpg") return "image/jpeg";
  const lowerName = file.name.toLowerCase();
  if (lowerName.endsWith(".png")) return "image/png";
  if (lowerName.endsWith(".webp")) return "image/webp";
  return "image/jpeg";
}

function generateIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `receipt_${crypto.randomUUID()}`;
  }
  return `receipt_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function createPreviewUrl(file: File): string {
  if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    return URL.createObjectURL(file);
  }
  return "";
}

function revokePreviewUrl(url: string) {
  if (
    url &&
    typeof URL !== "undefined" &&
    typeof URL.revokeObjectURL === "function"
  ) {
    URL.revokeObjectURL(url);
  }
}

export function ReceiptIntakeModal({
  onClose,
  onConfirmed,
  onSwitchToManual,
}: ReceiptIntakeModalProps) {
  const [sourceType, setSourceType] =
    useState<ReceiptSourceType>("receipt_photo");
  const [multiMode, setMultiMode] = useState(false);
  const [queuedImages, setQueuedImages] = useState<QueuedReceiptImage[]>([]);
  const [preparing, setPreparing] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [insufficientCredits, setInsufficientCredits] = useState(false);

  const [lastUploadedFiles, setLastUploadedFiles] = useState<File[]>([]);
  const [compressionSummary, setCompressionSummary] =
    useState<CompressionSummary | null>(null);
  const [jobProgress, setJobProgress] = useState<ReceiptJobLiveState | null>(
    null,
  );

  const [draft, setDraft] = useState<IntakeDraft | null>(null);
  const [purchasedDate, setPurchasedDate] = useState("");
  const [rows, setRows] = useState<EditableDraftRow[]>([]);
  const [showNonFood, setShowNonFood] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const queuedRef = useRef<QueuedReceiptImage[]>([]);
  const jobAbortRef = useRef<AbortController | null>(null);
  queuedRef.current = queuedImages;

  useEffect(() => {
    return () => {
      jobAbortRef.current?.abort();
      for (const item of queuedRef.current) {
        revokePreviewUrl(item.previewUrl);
      }
    };
  }, []);

  function clearQueue() {
    for (const item of queuedRef.current) {
      revokePreviewUrl(item.previewUrl);
    }
    setQueuedImages([]);
  }

  function hydrateDraft(nextDraft: IntakeDraft) {
    setDraft(nextDraft);
    setPurchasedDate(toDateInputValue(nextDraft.purchasedAt));
    setShowNonFood(false);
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
        canonicalName: item.canonicalName ?? null,
        allergenWarnings: item.allergenWarnings
          ? [...item.allergenWarnings]
          : undefined,
        operatorNotes: item.operatorNotes ? [...item.operatorNotes] : undefined,
      })),
    );
  }

  async function runExtraction(
    files: File[],
    summary?: CompressionSummary | null,
  ) {
    if (files.length === 0) return;
    jobAbortRef.current?.abort();
    const controller = new AbortController();
    jobAbortRef.current = controller;

    setUploading(true);
    setErrorMsg(null);
    setInsufficientCredits(false);
    setLastUploadedFiles(files);
    if (summary !== undefined) {
      setCompressionSummary(summary);
    }
    setJobProgress(createInitialReceiptJobLiveState());

    try {
      const presignReq: ReceiptUploadFileSpec[] = files.map((file, idx) => ({
        filename: file.name || `receipt_${idx + 1}.jpg`,
        contentType: resolveUploadContentType(file),
        sizeBytes: file.size,
      }));

      // Step 1: Request presigned MinIO/S3 PUT URLs
      const presigned = await api.presignReceiptUploads({
        files: presignReq,
        sourceType,
      });
      if (controller.signal.aborted) return;

      if (presigned.targets.length !== files.length) {
        throw new Error("预签名返回目标数量与上传图片数量不一致。");
      }

      // Step 2: Parallel direct PUT to object storage (no backend proxy / no cookies)
      setJobProgress((prev) => {
        const base = prev ?? createInitialReceiptJobLiveState();
        return {
          ...base,
          phase: "uploading",
          progressPercent: 28,
        };
      });

      await Promise.all(
        presigned.targets.map((target, idx) =>
          api.uploadPresignedFile(target, files[idx]!, controller.signal),
        ),
      );
      if (controller.signal.aborted) return;

      // Step 3: Submit async receipt job (202 Accepted)
      setJobProgress((prev) => {
        const base = prev ?? createInitialReceiptJobLiveState();
        return {
          ...base,
          phase: "submitting",
          progressPercent: 40,
        };
      });

      const jobRes = await api.createReceiptJob(
        {
          objectKeys: presigned.targets.map((t) => t.objectKey),
          sourceType,
        },
        generateIdempotencyKey(),
      );
      if (controller.signal.aborted) return;

      setJobProgress((prev) => {
        const base = prev ?? createInitialReceiptJobLiveState();
        return {
          ...base,
          phase: "processing",
          jobId: jobRes.jobId,
          status: jobRes.status,
          progressPercent: 45,
        };
      });

      // Step 4: Subscribe SSE progress stream
      let completedDraftId: string | null = jobRes.job.draftId ?? null;
      let failedEvent: Extract<
        ReceiptJobProgressEvent,
        { type: "job_failed" }
      > | null = null;

      if (jobRes.status !== "succeeded" && jobRes.status !== "failed") {
        await api.streamReceiptJobProgress(
          jobRes.jobId,
          (ev) => {
            setJobProgress((prev) =>
              applyReceiptJobProgressEvent(
                prev ?? createInitialReceiptJobLiveState(),
                ev,
              ),
            );
            if (ev.type === "job_completed") {
              completedDraftId = ev.draftId;
            } else if (ev.type === "job_failed") {
              failedEvent = ev;
            }
          },
          controller.signal,
        );
      }

      if (controller.signal.aborted) return;

      if (failedEvent) {
        const f = failedEvent as Extract<
          ReceiptJobProgressEvent,
          { type: "job_failed" }
        >;
        if (f.code === "INSUFFICIENT_CREDITS") {
          setInsufficientCredits(true);
        }
        throw new Error(formatErrorWithCode(f.code, f.message));
      }

      // Fallback polling if SSE stream closed before terminal event
      if (!completedDraftId) {
        for (let attempt = 0; attempt < 20; attempt += 1) {
          if (controller.signal.aborted) return;
          const job = await api.getReceiptJob(jobRes.jobId);
          setJobProgress((prev) => {
            const base = prev ?? createInitialReceiptJobLiveState();
            return {
              ...base,
              phase: "processing",
              jobId: job.id,
              status: job.status,
              currentStage: job.currentStage,
              currentOperator: job.currentOperator,
            };
          });
          if (job.status === "succeeded" && job.draftId) {
            completedDraftId = job.draftId;
            break;
          }
          if (job.status === "failed") {
            const code = job.errorCode ?? undefined;
            if (code === "INSUFFICIENT_CREDITS") {
              setInsufficientCredits(true);
            }
            throw new Error(
              formatErrorWithCode(
                code,
                job.errorMessage ?? "小票识别任务失败，请重试或转为手动录入。",
              ),
            );
          }
          await sleep(800);
        }
      }

      if (!completedDraftId) {
        throw new Error("小票识别处理超时，请稍后重试或转为手动录入。");
      }

      // Step 5: Fetch pending_review IntakeDraft and open review UI
      const created = await api.getIntakeDraft(completedDraftId);
      if (controller.signal.aborted) return;
      hydrateDraft(created);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      if (err instanceof ApiClientError) {
        if (err.code === "INSUFFICIENT_CREDITS" || err.status === 402) {
          setInsufficientCredits(true);
          setErrorMsg(INSUFFICIENT_CREDITS_MESSAGE);
        } else {
          setErrorMsg(formatErrorWithCode(err.code, err.message));
        }
      } else {
        setErrorMsg(
          err instanceof Error
            ? err.message
            : "图片识别失败，请重试或转为手动录入。",
        );
      }
    } finally {
      if (jobAbortRef.current === controller) {
        jobAbortRef.current = null;
      }
      setUploading(false);
    }
  }

  async function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const picked = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (picked.length === 0) return;

    setErrorMsg(null);

    // Single-image fast path: when not in multi-image mode and picking 1 file, compress & extract immediately
    if (!multiMode && queuedImages.length === 0 && picked.length === 1) {
      const single = picked[0]!;
      setPreparing(true);
      let prepared: CompressedReceiptImage;
      try {
        prepared = await compressReceiptImage(single);
      } finally {
        setPreparing(false);
      }
      const summary: CompressionSummary = {
        imageCount: 1,
        originalBytes: prepared.originalBytes,
        finalBytes: prepared.finalBytes,
        anyCompressed: prepared.compressed,
      };
      await runExtraction([prepared.file], summary);
      return;
    }

    // Multi-image merge queue path (either multi-selected 2+ files or adding sequentially in multiMode)
    if (!multiMode) {
      setMultiMode(true);
    }

    const remainingSlots = MAX_RECEIPT_IMAGES_PER_DRAFT - queuedImages.length;
    if (remainingSlots <= 0) {
      setErrorMsg(
        `单次最多合并 ${MAX_RECEIPT_IMAGES_PER_DRAFT} 张图片，请先移除不需要的图片或直接合并识别。`,
      );
      return;
    }

    const toProcess = picked.slice(0, remainingSlots);
    if (picked.length > remainingSlots) {
      setErrorMsg(
        `单次最多合并 ${MAX_RECEIPT_IMAGES_PER_DRAFT} 张图片，已保留前 ${remainingSlots} 张。`,
      );
    }

    setPreparing(true);
    try {
      const preparedItems: QueuedReceiptImage[] = [];
      for (const file of toProcess) {
        const prepared = await compressReceiptImage(file);
        localImageSeq += 1;
        preparedItems.push({
          localId: `qimg_${localImageSeq}`,
          prepared,
          previewUrl: createPreviewUrl(prepared.file),
        });
      }
      setQueuedImages((prev) => [...prev, ...preparedItems]);
    } finally {
      setPreparing(false);
    }
  }

  function removeQueuedImage(localId: string) {
    setQueuedImages((prev) => {
      const target = prev.find((i) => i.localId === localId);
      if (target) revokePreviewUrl(target.previewUrl);
      return prev.filter((i) => i.localId !== localId);
    });
  }

  function moveQueuedImage(index: number, direction: -1 | 1) {
    setQueuedImages((prev) => {
      const nextIndex = index + direction;
      if (nextIndex < 0 || nextIndex >= prev.length) return prev;
      const copy = [...prev];
      const [moved] = copy.splice(index, 1);
      if (!moved) return prev;
      copy.splice(nextIndex, 0, moved);
      return copy;
    });
  }

  async function handleStartMultiExtraction() {
    if (queuedImages.length === 0) return;
    const files = queuedImages.map((q) => q.prepared.file);
    const summary: CompressionSummary = {
      imageCount: queuedImages.length,
      originalBytes: queuedImages.reduce(
        (sum, q) => sum + q.prepared.originalBytes,
        0,
      ),
      finalBytes: queuedImages.reduce(
        (sum, q) => sum + q.prepared.finalBytes,
        0,
      ),
      anyCompressed: queuedImages.some((q) => q.prepared.compressed),
    };
    await runExtraction(files, summary);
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
      onConfirmed(
        res.createdItems.length,
        res.reconciledShoppingItems?.length ?? 0,
      );
      onClose();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "确认入库失败，请稍后重试。",
      );
    } finally {
      setConfirming(false);
    }
  }

  const foodRows = rows.filter((r) => r.isFood);
  const nonFoodRows = rows.filter((r) => !r.isFood);
  const selectedCount = rows.filter((r) => r.selected).length;
  const selectedNonFoodCount = nonFoodRows.filter((r) => r.selected).length;
  const busy = preparing || uploading;
  const currentStep = draft ? 3 : busy ? 2 : 1;

  const queueTotalOriginal = queuedImages.reduce(
    (sum, q) => sum + q.prepared.originalBytes,
    0,
  );
  const queueTotalFinal = queuedImages.reduce(
    (sum, q) => sum + q.prepared.finalBytes,
    0,
  );
  const draftImageCount = draft?.receiptImageIds?.length ?? 1;
  const pipelineOverview = draft ? deriveReceiptPipelineOverview(draft) : null;

  function renderDraftRow(row: EditableDraftRow) {
    const hasAllergenWarning = Boolean(
      row.allergenWarnings && row.allergenWarnings.length > 0,
    );
    const isRepairedItem = Boolean(
      row.operatorNotes?.includes(REPAIRED_MALFORMED_ITEM_NOTE),
    );
    return (
      <div
        key={row.id}
        className={`rounded-xl border p-3 transition-colors ${
          row.selected
            ? hasAllergenWarning
              ? "border-danger-strong/40 bg-danger-soft/30"
              : "border-line-strong bg-canvas"
            : "border-line bg-subtle/80 opacity-75"
        }`}
      >
        <div className="mb-2 flex items-center justify-between gap-2">
          <label className="flex min-w-0 cursor-pointer items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={row.selected}
              onChange={(e) =>
                updateRow(row.id, { selected: e.target.checked })
              }
              className="checkbox"
            />
            <span className="truncate text-ink-3">原文：{row.rawText}</span>
          </label>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
            {!row.isFood ? <span className="badge">非食品</span> : null}
            {isRepairedItem ? (
              <span className="badge badge-warn">已局部修复</span>
            ) : null}
            {row.confidence < 0.7 ? (
              <span className="badge badge-warn">需核对</span>
            ) : null}
          </div>
        </div>

        {hasAllergenWarning ? (
          <div className="mb-2 flex flex-wrap items-center gap-1.5">
            <span
              data-testid="draft-item-allergen-warning"
              className="badge badge-danger h-auto py-0.5 whitespace-normal"
            >
              <AlertTriangle className="h-3 w-3 shrink-0" />
              过敏原预警：{row.allergenWarnings!.join("、")}
            </span>
          </div>
        ) : null}

        <div className="grid grid-cols-12 gap-2">
          <input
            type="text"
            value={row.name}
            onChange={(e) => updateRow(row.id, { name: e.target.value })}
            placeholder="食材名"
            aria-label="食材名"
            className="input col-span-12 h-10 px-3 text-base sm:col-span-4 md:h-8 md:px-2.5 md:text-xs"
          />
          <input
            type="number"
            step="any"
            min="0.01"
            value={row.quantity}
            onChange={(e) => updateRow(row.id, { quantity: e.target.value })}
            aria-label="数量"
            className="input col-span-5 h-10 px-2.5 text-base tabular-nums sm:col-span-2 md:h-8 md:px-2 md:text-xs"
          />
          <input
            type="text"
            value={row.unit}
            onChange={(e) => updateRow(row.id, { unit: e.target.value })}
            placeholder="单位"
            aria-label="单位"
            className="input col-span-7 h-10 px-2.5 text-base sm:col-span-2 md:h-8 md:px-2 md:text-xs"
          />
          <select
            value={row.location}
            onChange={(e) =>
              updateRow(row.id, {
                location: e.target.value as StorageLocation,
              })
            }
            aria-label="存储位置"
            className="input col-span-6 h-10 px-2.5 text-base sm:col-span-2 md:h-8 md:px-2 md:text-xs"
          >
            {(Object.keys(LOCATION_LABELS) as StorageLocation[]).map((loc) => (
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
            aria-label="保质期"
            className="input col-span-6 h-10 px-2.5 text-base sm:col-span-2 md:h-8 md:px-2 md:text-xs"
          />
        </div>
      </div>
    );
  }

  return (
    <div className="modal-backdrop">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="receipt-modal-title"
        className="modal-panel"
      >
        <div className="modal-handle" />

        {/* Header */}
        <div className="modal-header">
          <div>
            <h3
              id="receipt-modal-title"
              className="text-[15px] font-semibold text-ink"
            >
              小票 / 订单截图识别入库
            </h3>
            <p className="mt-0.5 text-xs text-ink-3">
              先生成待核对草稿，确认后再写入库存。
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

        {/* 3-Step Indicator */}
        <div className="border-b border-line bg-subtle/60 px-5 py-2.5">
          <ol className="flex items-center gap-2 text-xs">
            {MODAL_STEPS.map((step, idx) => {
              const completed = currentStep > step.id;
              const active = currentStep === step.id;
              return (
                <li
                  key={step.id}
                  className="flex min-w-0 items-center gap-1.5"
                >
                  <span
                    className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums transition-colors ${
                      completed
                        ? "bg-ok-soft text-ok"
                        : active
                          ? "bg-ink text-on-ink"
                          : "bg-muted text-ink-3"
                    }`}
                  >
                    {completed ? <Check className="h-3 w-3" /> : step.id}
                  </span>
                  <span
                    className={`truncate ${
                      active
                        ? "font-semibold text-ink"
                        : completed
                          ? "text-ink-2"
                          : "text-ink-3"
                    }`}
                  >
                    {step.label}
                  </span>
                  {idx < MODAL_STEPS.length - 1 ? (
                    <ChevronRight className="mx-0.5 h-3.5 w-3.5 shrink-0 text-ink-3/60" />
                  ) : null}
                </li>
              );
            })}
          </ol>
        </div>

        {/* Body */}
        <div className="modal-body">
          {!draft ? (
            <div className="space-y-4">
              {/* Source type + mode bar */}
              <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                <div
                  role="group"
                  aria-label="图片来源"
                  className="segmented grid w-full grid-cols-2 sm:inline-flex sm:w-auto"
                >
                  <button
                    type="button"
                    disabled={busy}
                    aria-pressed={sourceType === "receipt_photo"}
                    onClick={() => setSourceType("receipt_photo")}
                    className="segmented-item"
                  >
                    <Camera className="h-3.5 w-3.5" />
                    超市/菜场小票
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    aria-pressed={sourceType === "app_order_screenshot"}
                    onClick={() => setSourceType("app_order_screenshot")}
                    className="segmented-item"
                  >
                    <FileImage className="h-3.5 w-3.5" />
                    买菜 App 订单截图
                  </button>
                </div>

                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    if (multiMode) {
                      clearQueue();
                      setMultiMode(false);
                    } else {
                      setMultiMode(true);
                    }
                    setErrorMsg(null);
                  }}
                  className="inline-flex cursor-pointer items-center gap-1.5 self-start text-xs font-medium text-ink-2 transition-colors hover:text-ink disabled:opacity-45 sm:self-auto"
                >
                  <Images className="h-3.5 w-3.5 text-accent" />
                  {multiMode ? "切回单图直传" : "超长小票多图合并"}
                </button>
              </div>

              {/* Hidden file input (supports single & multiple selection) */}
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept="image/jpeg,image/png,image/webp"
                onChange={(e) => void handleFileChange(e)}
                className="hidden"
              />

              {preparing ? (
                <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-line-strong bg-subtle px-6 py-12 text-center">
                  <Loader2 className="h-6 w-6 animate-spin text-accent" />
                  <p className="mt-3 text-sm font-medium text-ink">
                    正在本地压缩优化图片...
                  </p>
                  <p className="mt-1 text-xs text-ink-3">
                    自动等比缩放并保留热敏小字清晰度
                  </p>
                </div>
              ) : uploading ? (
                <div
                  data-testid="receipt-job-progress"
                  className="space-y-4 rounded-2xl border border-line bg-subtle/70 p-5"
                >
                  <div className="flex items-start gap-3">
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
                      <Loader2 className="h-4 w-4 animate-spin" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium text-ink">
                        {jobProgress?.phase === "presigning"
                          ? "正在准备上传凭证..."
                          : jobProgress?.phase === "uploading"
                            ? `正在上传 ${lastUploadedFiles.length} 张图片...`
                            : jobProgress?.phase === "submitting"
                              ? "正在提交识别任务..."
                              : jobProgress?.currentStage
                                ? `正在执行${PIPELINE_STAGE_LABELS[jobProgress.currentStage]}阶段${jobProgress.currentOperator ? `（${jobProgress.currentOperator}）` : ""}...`
                                : lastUploadedFiles.length > 1
                                  ? `正在联合识别 ${lastUploadedFiles.length} 张分段图片...`
                                  : "正在调用视觉模型解析小票..."}
                      </p>
                      <p className="mt-0.5 text-xs text-ink-3">
                        {compressionSummary?.anyCompressed
                          ? `已压缩 ${formatBytesShort(compressionSummary.originalBytes)} → ${formatBytesShort(compressionSummary.finalBytes)} · `
                          : ""}
                        {lastUploadedFiles.length === 1 &&
                        lastUploadedFiles[0]?.name
                          ? `${lastUploadedFiles[0].name} · `
                          : ""}
                        完成后自动进入草稿核对
                      </p>
                    </div>
                    <span className="shrink-0 text-xs font-semibold text-ink tabular-nums">
                      {jobProgress?.progressPercent ?? 10}%
                    </span>
                  </div>

                  {/* Live pipeline progress bar */}
                  <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-accent transition-all duration-300"
                      style={{
                        width: `${jobProgress?.progressPercent ?? 10}%`,
                      }}
                    />
                  </div>

                  {/* Live operator steps */}
                  {jobProgress && jobProgress.steps.length > 0 ? (
                    <ul className="divide-y divide-line rounded-xl border border-line bg-canvas">
                      {jobProgress.steps.map((step, idx) => (
                        <li
                          key={`${step.stage}-${step.operator}-${idx}`}
                          className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[11px]"
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="font-mono font-medium text-ink">
                              {step.operator}
                            </span>
                            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-ink-3">
                              {PIPELINE_STAGE_LABELS[step.stage]}
                            </span>
                            {step.note ? (
                              <span className="truncate text-ink-3">
                                · {step.note}
                              </span>
                            ) : null}
                          </div>
                          <span
                            className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                              step.status === "running"
                                ? "bg-accent-soft text-accent"
                                : getOperatorStatusClass(step.status)
                            }`}
                          >
                            {step.status === "running" ? "进行中" : step.status}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : multiMode ? (
                <div className="space-y-3" data-testid="multi-image-queue">
                  {queuedImages.length === 0 ? (
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="flex w-full cursor-pointer flex-col items-center justify-center rounded-2xl border border-dashed border-line-strong bg-subtle/60 px-6 py-10 text-center transition-colors hover:border-ink/40 hover:bg-muted/60"
                    >
                      <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-line bg-canvas text-ink">
                        <Images className="h-5 w-5" strokeWidth={1.75} />
                      </div>
                      <p className="mt-3 text-sm font-medium text-ink">
                        添加分段小票或长订单截图
                      </p>
                      <p className="mt-1 text-xs text-ink-3">
                        最多 {MAX_RECEIPT_IMAGES_PER_DRAFT} 张 · 自动合并去重
                      </p>
                    </button>
                  ) : (
                    <>
                      <div className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-canvas">
                        {queuedImages.map((item, idx) => (
                          <div
                            key={item.localId}
                            data-testid={`queued-receipt-image-${idx}`}
                            className="flex items-center gap-3 px-3 py-2.5 transition-colors hover:bg-subtle/60"
                          >
                            <div className="relative h-12 w-10 shrink-0 overflow-hidden rounded-lg border border-line bg-subtle">
                              {item.previewUrl ? (
                                <img
                                  src={item.previewUrl}
                                  alt={`第 ${idx + 1} 张小票`}
                                  className="h-full w-full object-cover"
                                />
                              ) : (
                                <div className="flex h-full w-full items-center justify-center text-ink-3">
                                  <FileImage className="h-4 w-4" />
                                </div>
                              )}
                              <span className="absolute top-0.5 left-0.5 rounded bg-ink/85 px-1 text-[10px] font-semibold text-on-ink tabular-nums">
                                {idx + 1}
                              </span>
                            </div>

                            <div className="min-w-0 flex-1">
                              <p className="truncate text-xs font-medium text-ink">
                                {item.prepared.file.name}
                              </p>
                              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-3 tabular-nums">
                                {item.prepared.compressed ? (
                                  <span className="badge badge-ok h-4 px-1.5 text-[10px]">
                                    已压缩{" "}
                                    {formatBytesShort(
                                      item.prepared.originalBytes,
                                    )}{" "}
                                    →{" "}
                                    {formatBytesShort(item.prepared.finalBytes)}
                                  </span>
                                ) : (
                                  <span>
                                    {formatBytesShort(item.prepared.finalBytes)}
                                  </span>
                                )}
                                {item.prepared.width && item.prepared.height ? (
                                  <span>
                                    {item.prepared.width}×{item.prepared.height}
                                  </span>
                                ) : null}
                              </div>
                            </div>

                            <div className="flex shrink-0 items-center gap-0.5">
                              <button
                                type="button"
                                disabled={idx === 0}
                                aria-label={`上移第 ${idx + 1} 张`}
                                onClick={() => moveQueuedImage(idx, -1)}
                                className="icon-btn icon-btn-sm"
                              >
                                <ArrowUp className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={idx === queuedImages.length - 1}
                                aria-label={`下移第 ${idx + 1} 张`}
                                onClick={() => moveQueuedImage(idx, 1)}
                                className="icon-btn icon-btn-sm"
                              >
                                <ArrowDown className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                aria-label={`移除第 ${idx + 1} 张`}
                                onClick={() => removeQueuedImage(item.localId)}
                                className="icon-btn icon-btn-sm text-ink-3 hover:bg-danger-soft hover:text-danger-strong"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-subtle px-3.5 py-2.5 text-xs">
                        <span className="text-ink-2 tabular-nums">
                          已选{" "}
                          <strong className="text-ink">
                            {queuedImages.length} /{" "}
                            {MAX_RECEIPT_IMAGES_PER_DRAFT}
                          </strong>{" "}
                          张 · 预计上传{" "}
                          <strong className="text-ink">
                            {formatBytesShort(queueTotalFinal)}
                          </strong>
                          {queueTotalFinal < queueTotalOriginal
                            ? `（原 ${formatBytesShort(queueTotalOriginal)}）`
                            : ""}
                        </span>

                        <div className="flex items-center gap-2">
                          {queuedImages.length <
                          MAX_RECEIPT_IMAGES_PER_DRAFT ? (
                            <button
                              type="button"
                              onClick={() => fileInputRef.current?.click()}
                              className="btn btn-secondary btn-sm"
                            >
                              <Plus className="h-3.5 w-3.5" />
                              继续添加
                            </button>
                          ) : null}
                          <button
                            type="button"
                            onClick={() => void handleStartMultiExtraction()}
                            className="btn btn-primary btn-sm"
                          >
                            <Sparkles className="h-3.5 w-3.5" />
                            合并识别（{queuedImages.length} 张）
                          </button>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex w-full cursor-pointer flex-col items-center justify-center rounded-2xl border border-dashed border-line-strong bg-subtle/60 px-6 py-12 text-center transition-colors hover:border-ink/40 hover:bg-muted/60"
                >
                  <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-line bg-canvas text-ink">
                    <Upload className="h-5 w-5" strokeWidth={1.75} />
                  </div>
                  <p className="mt-3 text-sm font-medium text-ink">
                    点击拍照或选择小票图片
                  </p>
                  <p className="mt-1 text-xs text-ink-3">
                    JPG / PNG / WebP · 支持多选最多{" "}
                    {MAX_RECEIPT_IMAGES_PER_DRAFT} 张，上传前自动优化体积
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
                    {!insufficientCredits && lastUploadedFiles.length > 0 ? (
                      <button
                        type="button"
                        onClick={() => void runExtraction(lastUploadedFiles)}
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
                    检测到图片与历史草稿（{draft.duplicateOfDraftId}
                    ）内容一致，请核对是否已录入过，避免重复入库。
                  </span>
                </div>
              ) : null}

              {/* Multi-image & compression summary badges */}
              {draftImageCount > 1 || compressionSummary?.anyCompressed ? (
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  {draftImageCount > 1 ? (
                    <span className="badge badge-info">
                      <Images className="h-3 w-3" />
                      已合并识别 {draftImageCount} 张分段图片
                    </span>
                  ) : null}
                  {compressionSummary?.anyCompressed ? (
                    <span className="badge badge-ok tabular-nums">
                      上传前已压缩：
                      {formatBytesShort(compressionSummary.originalBytes)} →{" "}
                      {formatBytesShort(compressionSummary.finalBytes)}
                    </span>
                  ) : null}
                </div>
              ) : null}

              {/* Purchase date + summary bar */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-subtle px-3.5 py-2.5">
                <div className="flex items-center gap-2 text-xs">
                  <label
                    htmlFor="draft-purchased-date"
                    className="font-medium text-ink-2"
                  >
                    购买日期
                  </label>
                  <input
                    id="draft-purchased-date"
                    type="date"
                    value={purchasedDate}
                    onChange={(e) => setPurchasedDate(e.target.value)}
                    className="input h-8 w-auto px-2.5 text-xs"
                  />
                </div>
                <span className="text-xs text-ink-2 tabular-nums">
                  共识别 <strong className="text-ink">{rows.length}</strong>{" "}
                  条 · 已选{" "}
                  <strong className="text-accent">{selectedCount}</strong> 项
                </span>
              </div>

              {/* Pipeline summary bar (compact & collapsible) */}
              {pipelineOverview ? (
                <div
                  data-testid="receipt-pipeline-summary"
                  className="rounded-xl bg-subtle/70 px-3.5 py-2.5 text-xs"
                >
                  {pipelineOverview.hasAnyBadge ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {pipelineOverview.cacheHit ? (
                        <span
                          data-testid="pipeline-badge-cache-hit"
                          className="badge badge-ok"
                        >
                          已复用缓存（已退还冻结额度）
                        </span>
                      ) : null}
                      {pipelineOverview.nonFoodFilteredCount > 0 ? (
                        <span
                          data-testid="pipeline-badge-non-food-filtered"
                          className="badge"
                        >
                          自动过滤 {pipelineOverview.nonFoodFilteredCount}{" "}
                          条非食品
                        </span>
                      ) : null}
                      {pipelineOverview.mergedOverlapCount > 0 ? (
                        <span
                          data-testid="pipeline-badge-merged"
                          className="badge badge-info"
                        >
                          自动合并 {pipelineOverview.mergedOverlapCount}{" "}
                          条重叠项
                        </span>
                      ) : null}
                      {pipelineOverview.repairedItemCount > 0 ? (
                        <span
                          data-testid="pipeline-badge-repaired"
                          className="badge badge-warn"
                        >
                          局部恢复 {pipelineOverview.repairedItemCount} 条异常项
                        </span>
                      ) : null}
                      {pipelineOverview.droppedItemCount > 0 ? (
                        <span
                          data-testid="pipeline-badge-dropped"
                          className="badge badge-warn"
                        >
                          隔离 {pipelineOverview.droppedItemCount} 条损坏项
                        </span>
                      ) : null}
                    </div>
                  ) : null}

                  {draft.pipelineSummary ? (
                    <details
                      data-testid="pipeline-trace-details"
                      className={`group ${pipelineOverview.hasAnyBadge ? "mt-2 border-t border-line pt-2" : ""}`}
                    >
                      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-[11px] text-ink-3 transition-colors select-none hover:text-ink-2 [&::-webkit-details-marker]:hidden">
                        <span className="inline-flex items-center gap-1 font-medium">
                          <ChevronRight className="h-3 w-3 shrink-0 transition-transform group-open:rotate-90" />
                          管线处理详情（{pipelineOverview.operators.length} 步）
                        </span>
                        <span className="tabular-nums">
                          总耗时{" "}
                          {formatPipelineDurationMs(
                            pipelineOverview.totalDurationMs,
                          )}
                        </span>
                      </summary>

                      <div className="mt-2 space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-3 tabular-nums">
                          <span>
                            版本 {draft.pipelineSummary.pipelineVersion}
                          </span>
                          <span>
                            图片 {draft.pipelineSummary.inputImageCount} →{" "}
                            {draft.pipelineSummary.dedupedImageCount}
                            {draft.pipelineSummary.droppedItemCount > 0
                              ? ` · 隔离 ${draft.pipelineSummary.droppedItemCount}`
                              : ""}
                          </span>
                        </div>

                        {pipelineOverview.operators.length > 0 ? (
                          <ul className="divide-y divide-line rounded-lg border border-line bg-canvas">
                            {pipelineOverview.operators.map((op, idx) => (
                              <li
                                key={`${op.stage}-${op.name}-${idx}`}
                                className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-2.5 py-1.5 text-[11px]"
                              >
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <span className="font-mono font-medium text-ink">
                                    {op.name}
                                  </span>
                                  <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-ink-3">
                                    {PIPELINE_STAGE_LABELS[op.stage]} ·{" "}
                                    {op.stage}
                                  </span>
                                </div>
                                <div className="flex shrink-0 items-center gap-2 text-ink-2 tabular-nums">
                                  <span>
                                    {op.inputCount} → {op.outputCount}
                                  </span>
                                  <span className="text-ink-3">
                                    {formatPipelineDurationMs(op.durationMs)}
                                  </span>
                                  <span
                                    className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${getOperatorStatusClass(op.status)}`}
                                  >
                                    {op.status}
                                  </span>
                                </div>
                              </li>
                            ))}
                          </ul>
                        ) : null}
                      </div>
                    </details>
                  ) : null}
                </div>
              ) : null}

              {/* Editable rows */}
              {rows.length === 0 ? (
                <div className="empty py-8 text-xs">
                  未在图片中识别出可用条目，请换一张更清晰的图片或转为手动录入。
                </div>
              ) : (
                <div className="space-y-3">
                  {/* Food rows */}
                  {foodRows.length > 0 ? (
                    <div className="space-y-2.5">
                      {foodRows.map((row) => renderDraftRow(row))}
                    </div>
                  ) : null}

                  {/* Collapsible Non-Food section */}
                  {nonFoodRows.length > 0 ? (
                    <div className="rounded-2xl bg-subtle/80 p-2.5">
                      <button
                        type="button"
                        aria-expanded={showNonFood}
                        onClick={() => setShowNonFood((prev) => !prev)}
                        className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted/70"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          {showNonFood ? (
                            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-3" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-ink-3" />
                          )}
                          <span className="font-medium text-ink-2">
                            非食品（默认不入库）
                          </span>
                          <span className="badge tabular-nums">
                            {nonFoodRows.length} 项
                          </span>
                          {selectedNonFoodCount > 0 ? (
                            <span className="badge badge-accent tabular-nums">
                              已选 {selectedNonFoodCount} 项
                            </span>
                          ) : null}
                        </div>
                        <span className="shrink-0 text-[11px] text-ink-3">
                          {showNonFood ? "收起" : "展开查看"}
                        </span>
                      </button>

                      {showNonFood ? (
                        <div className="mt-2.5 space-y-2">
                          {nonFoodRows.map((row) => renderDraftRow(row))}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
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
                jobAbortRef.current?.abort();
                setDraft(null);
                setRows([]);
                setShowNonFood(false);
                setErrorMsg(null);
                setInsufficientCredits(false);
                setJobProgress(null);
                setCompressionSummary(null);
                clearQueue();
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
