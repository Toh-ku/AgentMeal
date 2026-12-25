import type {
  CreditAccount,
  CreditLedgerType,
  ReceiptJobProgressEvent,
  ReceiptJobStatus,
  ReceiptPipelineStage,
} from "@agent-meal/protocol";

export function getAvailableCredits(
  account: Pick<CreditAccount, "balanceCredits" | "frozenCredits">,
): number {
  return Math.max(0, account.balanceCredits - account.frozenCredits);
}

export function formatCredits(credits: number): string {
  if (!Number.isFinite(credits)) return "0";
  return Math.trunc(credits).toLocaleString("en-US");
}

export function formatCreditDelta(delta: number): string {
  if (!Number.isFinite(delta) || delta === 0) return "0";
  const rounded = Math.trunc(delta);
  return rounded > 0
    ? `+${rounded.toLocaleString("en-US")}`
    : `-${Math.abs(rounded).toLocaleString("en-US")}`;
}

export const CREDIT_LEDGER_TYPE_LABELS: Record<CreditLedgerType, string> = {
  initial_grant: "初始赠送",
  freeze: "预冻结",
  settle: "实际结算",
  refund: "退还冻结",
  admin_adjust: "管理员调额",
};

export function getCreditLedgerBadgeClass(type: CreditLedgerType): string {
  switch (type) {
    case "initial_grant":
    case "refund":
      return "badge-ok";
    case "freeze":
      return "badge-warn";
    case "settle":
      return "badge-info";
    case "admin_adjust":
      return "badge-accent";
  }
}

export const INSUFFICIENT_CREDITS_MESSAGE =
  "账号可用额度不足，无法发起本次 AI 请求。请联系管理员在管理后台调整额度，或前往「画像与设置」查看余额明细。";

export function formatErrorWithCode(
  code: string | undefined,
  message: string,
): string {
  if (code === "INSUFFICIENT_CREDITS") {
    return INSUFFICIENT_CREDITS_MESSAGE;
  }
  if (code === "MODEL_TIMEOUT") {
    return "模型响应超时，请稍后重试（已自动退还本次预冻结额度）。";
  }
  if (code === "VLM_TIMEOUT") {
    return "小票视觉模型响应超时，请稍后重试（已自动退还本次预冻结额度）。";
  }
  if (code === "CONVERSATION_BUSY") {
    return "当前会话仍在生成回复，请稍候完成后再发送。";
  }
  if (code === "RATE_LIMITED") {
    return "请求过于频繁或并发任务已达上限，请稍后再试。";
  }
  return message;
}

export interface ReceiptJobLiveStep {
  stage: ReceiptPipelineStage;
  operator: string;
  status: "running" | "ok" | "skipped" | "degraded" | "failed";
  note?: string;
}

export interface ReceiptJobLiveState {
  phase: "presigning" | "uploading" | "submitting" | "processing";
  jobId: string | null;
  status: ReceiptJobStatus | null;
  currentStage: ReceiptPipelineStage | null;
  currentOperator: string | null;
  steps: ReceiptJobLiveStep[];
  progressPercent: number;
}

export function createInitialReceiptJobLiveState(): ReceiptJobLiveState {
  return {
    phase: "presigning",
    jobId: null,
    status: null,
    currentStage: null,
    currentOperator: null,
    steps: [],
    progressPercent: 10,
  };
}

const STAGE_BASE_PROGRESS: Record<ReceiptPipelineStage, number> = {
  pre_process: 52,
  extract: 74,
  post_process: 90,
};

export function computeReceiptProgressPercent(
  state: Pick<ReceiptJobLiveState, "phase" | "status" | "currentStage" | "steps">,
): number {
  if (state.status === "succeeded") return 100;
  if (state.phase === "presigning") return 12;
  if (state.phase === "uploading") return 28;
  if (state.phase === "submitting") return 40;
  if (state.currentStage) {
    const base = STAGE_BASE_PROGRESS[state.currentStage];
    const completedBonus = Math.min(8, state.steps.filter((s) => s.status !== "running").length * 2);
    return Math.min(96, base + completedBonus);
  }
  if (state.status === "processing") return 48;
  return 42;
}

export function applyReceiptJobProgressEvent(
  prev: ReceiptJobLiveState,
  event: ReceiptJobProgressEvent,
): ReceiptJobLiveState {
  switch (event.type) {
    case "job_status": {
      const next: ReceiptJobLiveState = {
        ...prev,
        phase: "processing",
        jobId: event.jobId,
        status: event.status,
        currentStage: event.stage ?? prev.currentStage,
        currentOperator: event.operator ?? prev.currentOperator,
      };
      return {
        ...next,
        progressPercent: computeReceiptProgressPercent(next),
      };
    }
    case "operator_progress": {
      const existingIdx = prev.steps.findIndex(
        (s) => s.stage === event.stage && s.operator === event.operator,
      );
      const nextSteps = [...prev.steps];
      const nextStep: ReceiptJobLiveStep = {
        stage: event.stage,
        operator: event.operator,
        status: event.status,
        ...(event.note ? { note: event.note } : {}),
      };
      if (existingIdx >= 0) {
        nextSteps[existingIdx] = nextStep;
      } else {
        nextSteps.push(nextStep);
      }
      const next: ReceiptJobLiveState = {
        ...prev,
        phase: "processing",
        jobId: event.jobId,
        status: prev.status ?? "processing",
        currentStage: event.stage,
        currentOperator: event.operator,
        steps: nextSteps,
      };
      return {
        ...next,
        progressPercent: computeReceiptProgressPercent(next),
      };
    }
    case "job_completed": {
      const next: ReceiptJobLiveState = {
        ...prev,
        phase: "processing",
        jobId: event.jobId,
        status: "succeeded",
        progressPercent: 100,
      };
      return next;
    }
    case "job_failed": {
      const next: ReceiptJobLiveState = {
        ...prev,
        phase: "processing",
        jobId: event.jobId,
        status: "failed",
      };
      return {
        ...next,
        progressPercent: computeReceiptProgressPercent(next),
      };
    }
  }
}
