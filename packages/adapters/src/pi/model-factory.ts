import type {
  Api,
  Model,
  SimpleStreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";

export const DEFAULT_CHAT_MAX_TOKENS = 16_384;
export const DEFAULT_VISION_MAX_TOKENS = 16_384;

export interface VirtualModelOverrides {
  id?: string;
  name?: string;
  api?: Api;
  provider?: string;
  maxTokens?: number;
  contextWindow?: number;
}

/**
 * Builds virtual model metadata for the Pi Agent loop when all upstream LLM
 * traffic is routed through `apps/llm-gateway` via an injected `StreamFn`.
 * No upstream vendor API keys or provider URLs live in `packages/adapters`.
 */
export function createDefaultVirtualModel(
  mode: "chat" | "vision",
  overrides?: VirtualModelOverrides,
): Model<Api> {
  const id =
    overrides?.id ?? (mode === "vision" ? "gateway-vision" : "gateway-chat");
  return {
    id,
    name: overrides?.name ?? id,
    api: overrides?.api ?? "openai-completions",
    provider: overrides?.provider ?? "llm-gateway",
    baseUrl: "http://llm-gateway.internal",
    input: mode === "vision" ? ["text", "image"] : ["text"],
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: overrides?.contextWindow ?? 65536,
    maxTokens:
      overrides?.maxTokens ??
      (mode === "vision" ? DEFAULT_VISION_MAX_TOKENS : DEFAULT_CHAT_MAX_TOKENS),
  };
}

export function resolveTimeoutMs(
  override: number | undefined,
  envVar: string | undefined,
  fallback: number,
): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  const parsed = envVar ? Number(envVar) : Number.NaN;
  if (Number.isFinite(parsed) && parsed > 0) {
    return Math.floor(parsed);
  }
  return fallback;
}

export async function runSinglePiStream(params: {
  model: Model<Api>;
  context: TranscriptContext;
  streamFn: StreamFn;
  temperature: number;
  maxTokens: number;
  reasoning?: SimpleStreamOptions["reasoning"];
  samplingParams?: Record<string, unknown>;
  timeoutMs: number;
  timeoutMessage: string;
  failureMessage: string;
  emptyTextMessage: (stopReason: string, blockTypes: string) => string;
  signal?: AbortSignal;
}): Promise<string> {
  const timeoutController = new AbortController();
  let timedOut = false;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort();
      reject(new Error(params.timeoutMessage));
    }, params.timeoutMs);
    timeoutTimer.unref?.();
  });

  const combinedSignal = params.signal
    ? AbortSignal.any([params.signal, timeoutController.signal])
    : timeoutController.signal;

  const streamOptions: SimpleStreamOptions = {
    temperature: params.temperature,
    maxTokens: params.maxTokens,
    signal: combinedSignal,
    ...(params.reasoning ? { reasoning: params.reasoning } : {}),
    ...(params.samplingParams ? { samplingParams: params.samplingParams } : {}),
  };

  const stream = await Promise.resolve(
    params.streamFn(params.model, params.context, streamOptions),
  );

  let finalMsg;
  try {
    finalMsg = await Promise.race([stream.result(), timeoutPromise]);
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
  }

  if (timedOut) {
    throw new Error(params.timeoutMessage);
  }
  if (finalMsg.stopReason === "error" || finalMsg.stopReason === "aborted") {
    throw new Error(finalMsg.errorMessage ?? params.failureMessage);
  }

  const rawText = finalMsg.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");

  if (!rawText.trim()) {
    const blockTypes = finalMsg.content.map((b) => b.type).join(",") || "none";
    throw new Error(params.emptyTextMessage(finalMsg.stopReason, blockTypes));
  }

  return rawText;
}
