import { describe, expect, it } from "vitest";
import {
  applyReceiptJobProgressEvent,
  CREDIT_LEDGER_TYPE_LABELS,
  createInitialReceiptJobLiveState,
  formatCreditDelta,
  formatCredits,
  formatErrorWithCode,
  getAvailableCredits,
  getCreditLedgerBadgeClass,
  INSUFFICIENT_CREDITS_MESSAGE,
} from "../src/lib/credits.js";

describe("credit formatting and error helpers", () => {
  it("computes available credits clamped at 0", () => {
    expect(
      getAvailableCredits({ balanceCredits: 10000, frozenCredits: 150 }),
    ).toBe(9850);
    expect(
      getAvailableCredits({ balanceCredits: 100, frozenCredits: 200 }),
    ).toBe(0);
  });

  it("formats credit totals and signed deltas", () => {
    expect(formatCredits(10000)).toBe("10,000");
    expect(formatCredits(0)).toBe("0");
    expect(formatCreditDelta(1000)).toBe("+1,000");
    expect(formatCreditDelta(-42)).toBe("-42");
    expect(formatCreditDelta(0)).toBe("0");
  });

  it("provides ledger type labels and badge classes", () => {
    expect(CREDIT_LEDGER_TYPE_LABELS.initial_grant).toBe("初始赠送");
    expect(CREDIT_LEDGER_TYPE_LABELS.freeze).toBe("预冻结");
    expect(CREDIT_LEDGER_TYPE_LABELS.settle).toBe("实际结算");
    expect(CREDIT_LEDGER_TYPE_LABELS.refund).toBe("退还冻结");
    expect(CREDIT_LEDGER_TYPE_LABELS.admin_adjust).toBe("管理员调额");

    expect(getCreditLedgerBadgeClass("initial_grant")).toBe("badge-ok");
    expect(getCreditLedgerBadgeClass("refund")).toBe("badge-ok");
    expect(getCreditLedgerBadgeClass("freeze")).toBe("badge-warn");
    expect(getCreditLedgerBadgeClass("settle")).toBe("badge-info");
    expect(getCreditLedgerBadgeClass("admin_adjust")).toBe("badge-accent");
  });

  it("maps INSUFFICIENT_CREDITS and timeout codes to clear user messages", () => {
    expect(formatErrorWithCode("INSUFFICIENT_CREDITS", "raw")).toBe(
      INSUFFICIENT_CREDITS_MESSAGE,
    );
    expect(formatErrorWithCode("MODEL_TIMEOUT", "raw")).toContain(
      "已自动退还本次预冻结额度",
    );
    expect(formatErrorWithCode("VLM_TIMEOUT", "raw")).toContain(
      "已自动退还本次预冻结额度",
    );
    expect(formatErrorWithCode("CONVERSATION_BUSY", "raw")).toContain("仍在生成");
    expect(formatErrorWithCode("RATE_LIMITED", "raw")).toContain("过于频繁");
    expect(formatErrorWithCode("UNKNOWN_ERROR", "原始错误")).toBe("原始错误");
  });
});

describe("receipt job live progress reducer", () => {
  it("tracks stage progression, updates existing operators in place, and reaches 100% on completion", () => {
    let state = createInitialReceiptJobLiveState();
    expect(state.phase).toBe("presigning");
    expect(state.progressPercent).toBe(10);

    state = applyReceiptJobProgressEvent(state, {
      type: "job_status",
      jobId: "job_1",
      status: "processing",
      stage: "pre_process",
      operator: "ReceiptImageCheckOp",
    });
    expect(state.phase).toBe("processing");
    expect(state.jobId).toBe("job_1");
    expect(state.currentStage).toBe("pre_process");
    expect(state.progressPercent).toBeGreaterThanOrEqual(50);

    state = applyReceiptJobProgressEvent(state, {
      type: "operator_progress",
      jobId: "job_1",
      stage: "extract",
      operator: "VisionExtractOp",
      status: "running",
    });
    expect(state.steps).toHaveLength(1);
    expect(state.steps[0]?.status).toBe("running");

    state = applyReceiptJobProgressEvent(state, {
      type: "operator_progress",
      jobId: "job_1",
      stage: "extract",
      operator: "VisionExtractOp",
      status: "ok",
      note: "提取 4 条食材",
    });
    expect(state.steps).toHaveLength(1);
    expect(state.steps[0]).toEqual({
      stage: "extract",
      operator: "VisionExtractOp",
      status: "ok",
      note: "提取 4 条食材",
    });

    state = applyReceiptJobProgressEvent(state, {
      type: "job_completed",
      jobId: "job_1",
      draftId: "draft_1",
      cacheHit: false,
    });
    expect(state.status).toBe("succeeded");
    expect(state.progressPercent).toBe(100);
  });

  it("marks status as failed on job_failed", () => {
    let state = createInitialReceiptJobLiveState();
    state = applyReceiptJobProgressEvent(state, {
      type: "job_failed",
      jobId: "job_2",
      code: "VLM_EXTRACTION_FAILED",
      message: "图片无法识别",
      retryable: true,
    });
    expect(state.status).toBe("failed");
  });
});
