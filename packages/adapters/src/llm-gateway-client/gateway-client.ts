import crypto from "node:crypto";
import {
  ApiErrorSchema,
  type ContextCompactionResult,
  type ErrorCode,
} from "@agent-meal/protocol";
import { AppError, getTraceContext, redactString } from "@agent-meal/core";

export const DEFAULT_GATEWAY_TIMEOUT_MS = 90_000;
export const DEFAULT_GATEWAY_VISION_TIMEOUT_MS = 60_000;
export const DEFAULT_GATEWAY_SUMMARIZE_TIMEOUT_MS = 25_000;
export const DEFAULT_GATEWAY_READYZ_TIMEOUT_MS = 3_000;

export interface GatewayClientConfig {
  gatewayUrl: string;
  internalToken: string;
  timeoutMs?: number;
  visionTimeoutMs?: number;
  summarizeTimeoutMs?: number;
  fetchFn?: typeof fetch;
}

export interface GatewayCallMetadata {
  traceId?: string;
  correlationId?: string;
  userId?: string;
  requestId?: string;
}

export interface GatewayUsageSummary {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  ttftMs: number | null;
  durationMs: number;
  costUsd: number;
  creditsCharged: number;
}

export type GatewayChatMessage =
  | { role: "system"; content: string }
  | {
      role: "user";
      content:
        | string
        | Array<
            | { type: "text"; text: string }
            | { type: "image"; data: string; mimeType: string }
          >;
    }
  | {
      role: "assistant";
      content:
        | string
        | Array<
            | { type: "text"; text: string }
            | { type: "thinking"; thinking: string }
            | {
                type: "toolCall";
                id: string;
                name: string;
                arguments: Record<string, unknown>;
              }
          >;
    }
  | {
      role: "toolResult";
      toolCallId: string;
      toolName: string;
      content: string | Array<{ type: "text"; text: string }>;
      isError?: boolean;
    };

export interface GatewayChatToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface GatewayChatStreamRequest {
  systemPrompt?: string;
  messages: GatewayChatMessage[];
  tools?: GatewayChatToolDef[];
  model?: string;
  temperature?: number;
  maxTokens?: number;
  reasoning?:
    | "off"
    | "minimal"
    | "low"
    | "medium"
    | "high"
    | "xhigh"
    | "max";
  samplingParams?: Record<string, unknown>;
}

export type GatewayChatSseEvent =
  | { type: "delta"; delta: string }
  | {
      type: "tool_call";
      id: string;
      name: string;
      arguments: Record<string, unknown>;
    }
  | {
      type: "done";
      provider: string;
      model: string;
      fallbackUsed: boolean;
      stopReason: "stop" | "toolUse" | "length";
      usage: GatewayUsageSummary;
    }
  | {
      type: "error";
      code: string;
      message: string;
      retryable: boolean;
      statusCode: number;
    };

export interface GatewayVisionExtractRequest {
  images: Array<{
    data: string;
    mimeType: "image/jpeg" | "image/png" | "image/webp";
  }>;
  sourceType: "receipt_photo" | "app_order_screenshot";
  systemPrompt?: string;
  userPrompt?: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  samplingParams?: Record<string, unknown>;
}

export interface GatewayVisionExtractResponse {
  data: unknown;
  provider: string;
  model: string;
  fallbackUsed: boolean;
  usage: GatewayUsageSummary;
}

export interface GatewaySummarizeRequest {
  systemPrompt?: string;
  userPrompt?: string;
  messages?: Array<{
    role: "system" | "user" | "assistant";
    content: string;
  }>;
  model?: string;
  temperature?: number;
  maxTokens?: number;
}

export interface GatewaySummarizeResponse {
  result: ContextCompactionResult;
  provider: string;
  model: string;
  fallbackUsed: boolean;
  usage: GatewayUsageSummary;
}

export interface GatewayReadyzResult {
  ok: boolean;
  status: string;
  checks?: Record<string, string>;
}

export interface GatewayCallOptions {
  metadata?: GatewayCallMetadata;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") {
    return reason;
  }
  const err = new Error(
    reason instanceof Error ? reason.message : "Request was aborted",
  );
  err.name = "AbortError";
  return err;
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  );
}

function defaultErrorCodeForStatus(
  status: number,
  timeoutCode: ErrorCode,
): ErrorCode {
  if (status === 400) return "VALIDATION_ERROR";
  if (status === 401) return "UNAUTHORIZED";
  if (status === 403) return "FORBIDDEN";
  if (status === 404) return "NOT_FOUND";
  if (status === 409) return "CONFLICT";
  if (status === 429) return "RATE_LIMITED";
  if (status === 504) return timeoutCode;
  if (status === 503) return "SERVICE_UNAVAILABLE";
  return "INTERNAL_ERROR";
}

async function parseErrorResponse(
  response: Response,
  timeoutCode: ErrorCode,
): Promise<AppError> {
  let rawBody = "";
  try {
    rawBody = await response.text();
  } catch {
    rawBody = "";
  }

  if (rawBody.trim().startsWith("{")) {
    try {
      const parsedJson = JSON.parse(rawBody) as unknown;
      const apiErr = ApiErrorSchema.safeParse(parsedJson);
      if (apiErr.success) {
        return new AppError({
          code: apiErr.data.error.code,
          message: apiErr.data.error.message,
          statusCode: response.status,
          retryable: apiErr.data.error.retryable,
          details: apiErr.data.error.details,
        });
      }
    } catch {
      // fall through to generic AppError
    }
  }

  const fallbackCode = defaultErrorCodeForStatus(response.status, timeoutCode);
  return new AppError({
    code: fallbackCode,
    message:
      redactString(rawBody.trim()).slice(0, 300) ||
      `LLM Gateway 请求失败 (HTTP ${response.status})`,
    statusCode: response.status,
    retryable:
      response.status === 429 ||
      response.status === 502 ||
      response.status === 503 ||
      response.status === 504,
  });
}

function createTimeoutController(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): {
  signal: AbortSignal;
  didTimeout: () => boolean;
  cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`LLM Gateway timeout after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason ?? createAbortError());
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      controller.abort(externalSignal.reason ?? createAbortError());
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    },
  };
}

function parseSseEventBlock(
  eventName: string,
  dataStr: string,
): GatewayChatSseEvent | null {
  const trimmedData = dataStr.trim();
  if (!trimmedData) {
    return null;
  }

  const parsed = JSON.parse(trimmedData) as Record<string, unknown>;
  switch (eventName) {
    case "delta":
      return {
        type: "delta",
        delta: typeof parsed.delta === "string" ? parsed.delta : "",
      };
    case "tool_call":
      return {
        type: "tool_call",
        id: String(parsed.id ?? ""),
        name: String(parsed.name ?? ""),
        arguments:
          typeof parsed.arguments === "object" &&
          parsed.arguments !== null &&
          !Array.isArray(parsed.arguments)
            ? (parsed.arguments as Record<string, unknown>)
            : {},
      };
    case "done": {
      const stopReason =
        parsed.stopReason === "toolUse" || parsed.stopReason === "length"
          ? parsed.stopReason
          : "stop";
      const usageRaw =
        typeof parsed.usage === "object" && parsed.usage !== null
          ? (parsed.usage as Record<string, unknown>)
          : {};
      return {
        type: "done",
        provider: typeof parsed.provider === "string" ? parsed.provider : "",
        model: typeof parsed.model === "string" ? parsed.model : "",
        fallbackUsed: Boolean(parsed.fallbackUsed),
        stopReason,
        usage: {
          inputTokens: Number(usageRaw.inputTokens ?? 0),
          outputTokens: Number(usageRaw.outputTokens ?? 0),
          cacheReadTokens: Number(usageRaw.cacheReadTokens ?? 0),
          totalTokens: Number(usageRaw.totalTokens ?? 0),
          ttftMs:
            typeof usageRaw.ttftMs === "number" ? usageRaw.ttftMs : null,
          durationMs: Number(usageRaw.durationMs ?? 0),
          costUsd: Number(usageRaw.costUsd ?? 0),
          creditsCharged: Number(usageRaw.creditsCharged ?? 0),
        },
      };
    }
    case "error":
      return {
        type: "error",
        code: typeof parsed.code === "string" ? parsed.code : "INTERNAL_ERROR",
        message:
          typeof parsed.message === "string"
            ? parsed.message
            : "LLM Gateway stream error",
        retryable: Boolean(parsed.retryable),
        statusCode:
          typeof parsed.statusCode === "number" ? parsed.statusCode : 502,
      };
    default:
      return null;
  }
}

function resolveTimeoutMs(
  override: number | undefined,
  envVar: string | undefined,
  fallback: number,
): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  const parsed = envVar ? Number(envVar.trim()) : Number.NaN;
  if (Number.isFinite(parsed) && parsed > 0) {
    return Math.floor(parsed);
  }
  return fallback;
}

export class GatewayClient {
  private readonly baseUrl: string;
  private readonly internalToken: string;
  private readonly defaultTimeoutMs: number;
  private readonly visionTimeoutMs: number;
  private readonly summarizeTimeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(config: GatewayClientConfig) {
    this.baseUrl = config.gatewayUrl.replace(/\/+$/, "");
    this.internalToken = config.internalToken;
    this.defaultTimeoutMs = resolveTimeoutMs(
      config.timeoutMs,
      process.env.AGENTMEAL_CHAT_TIMEOUT_MS,
      DEFAULT_GATEWAY_TIMEOUT_MS,
    );
    this.visionTimeoutMs = resolveTimeoutMs(
      config.visionTimeoutMs,
      process.env.AGENTMEAL_VISION_TIMEOUT_MS,
      DEFAULT_GATEWAY_VISION_TIMEOUT_MS,
    );
    this.summarizeTimeoutMs = resolveTimeoutMs(
      config.summarizeTimeoutMs,
      process.env.AGENTMEAL_SUMMARIZER_TIMEOUT_MS,
      DEFAULT_GATEWAY_SUMMARIZE_TIMEOUT_MS,
    );
    this.fetchFn = config.fetchFn ?? fetch;
  }

  private buildHeaders(metadata?: GatewayCallMetadata): Record<string, string> {
    const trace = getTraceContext();
    const traceId = metadata?.traceId ?? trace?.traceId ?? crypto.randomUUID();
    const requestId = metadata?.requestId ?? crypto.randomUUID();
    const userId = metadata?.userId ?? trace?.userId;
    const correlationId = metadata?.correlationId;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Internal-Token": this.internalToken,
      "X-Trace-Id": traceId,
      "X-Request-Id": requestId,
    };
    if (correlationId && correlationId.trim().length > 0) {
      headers["X-Correlation-Id"] = correlationId.trim();
    }
    if (userId && userId.trim().length > 0) {
      headers["X-User-Id"] = userId.trim();
    }
    return headers;
  }

  private async postJson<TResponse>(
    path: string,
    body: unknown,
    timeoutMs: number,
    timeoutCode: ErrorCode,
    timeoutMessage: string,
    options?: GatewayCallOptions,
  ): Promise<TResponse> {
    const effectiveTimeout = options?.timeoutMs ?? timeoutMs;
    const { signal, didTimeout, cleanup } = createTimeoutController(
      effectiveTimeout,
      options?.signal,
    );

    try {
      const response = await this.fetchFn(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: this.buildHeaders(options?.metadata),
        body: JSON.stringify(body),
        signal,
      });

      if (!response.ok) {
        throw await parseErrorResponse(response, timeoutCode);
      }

      return (await response.json()) as TResponse;
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      if (didTimeout()) {
        throw new AppError({
          code: timeoutCode,
          message: timeoutMessage,
          statusCode: 504,
          retryable: true,
        });
      }
      if (options?.signal?.aborted || isAbortError(err)) {
        throw createAbortError(options?.signal?.reason);
      }
      throw new AppError({
        code: "SERVICE_UNAVAILABLE",
        message: redactString(
          err instanceof Error ? err.message : String(err),
        ).slice(0, 300),
        statusCode: 503,
        retryable: true,
      });
    } finally {
      cleanup();
    }
  }

  async *streamChat(
    request: GatewayChatStreamRequest,
    options?: GatewayCallOptions,
  ): AsyncGenerator<GatewayChatSseEvent> {
    const effectiveTimeout = options?.timeoutMs ?? this.defaultTimeoutMs;
    const { signal, didTimeout, cleanup } = createTimeoutController(
      effectiveTimeout,
      options?.signal,
    );

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

    try {
      const response = await this.fetchFn(
        `${this.baseUrl}/internal/v1/chat/stream`,
        {
          method: "POST",
          headers: {
            ...this.buildHeaders(options?.metadata),
            Accept: "text/event-stream",
          },
          body: JSON.stringify(request),
          signal,
        },
      );

      if (!response.ok) {
        throw await parseErrorResponse(response, "MODEL_TIMEOUT");
      }

      if (!response.body) {
        throw new AppError({
          code: "INTERNAL_ERROR",
          message: "LLM Gateway 未返回 SSE 响应流。",
          statusCode: 502,
          retryable: true,
        });
      }

      reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: false });
      let lineBuffer = "";
      let eventName = "message";
      let dataLines: string[] = [];

      const flushEvent = (): GatewayChatSseEvent | null => {
        if (dataLines.length === 0) {
          eventName = "message";
          return null;
        }
        const payload = dataLines.join("\n");
        const name = eventName;
        eventName = "message";
        dataLines = [];
        return parseSseEventBlock(name, payload);
      };

      const processLine = (rawLine: string): GatewayChatSseEvent | null => {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (line === "") {
          return flushEvent();
        }
        if (line.startsWith(":")) {
          return null;
        }
        const colonIdx = line.indexOf(":");
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
        let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
        if (value.startsWith(" ")) {
          value = value.slice(1);
        }
        if (field === "event") {
          eventName = value;
        } else if (field === "data") {
          dataLines.push(value);
        }
        return null;
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (!value || value.byteLength === 0) {
          continue;
        }

        lineBuffer += decoder.decode(value, { stream: true });
        let newlineIdx = lineBuffer.indexOf("\n");
        while (newlineIdx !== -1) {
          const line = lineBuffer.slice(0, newlineIdx);
          lineBuffer = lineBuffer.slice(newlineIdx + 1);
          const evt = processLine(line);
          if (evt) {
            yield evt;
          }
          newlineIdx = lineBuffer.indexOf("\n");
        }
      }

      lineBuffer += decoder.decode();
      if (lineBuffer.length > 0) {
        const evt = processLine(lineBuffer);
        if (evt) {
          yield evt;
        }
      }
      const trailing = flushEvent();
      if (trailing) {
        yield trailing;
      }
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      if (didTimeout()) {
        throw new AppError({
          code: "MODEL_TIMEOUT",
          message: "模型流式响应超时，请稍后重试。",
          statusCode: 504,
          retryable: true,
        });
      }
      if (options?.signal?.aborted || isAbortError(err)) {
        throw createAbortError(options?.signal?.reason);
      }
      throw new AppError({
        code: "SERVICE_UNAVAILABLE",
        message: redactString(
          err instanceof Error ? err.message : String(err),
        ).slice(0, 300),
        statusCode: 503,
        retryable: true,
      });
    } finally {
      if (reader) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
      cleanup();
    }
  }

  async extractVision(
    request: GatewayVisionExtractRequest,
    options?: GatewayCallOptions,
  ): Promise<GatewayVisionExtractResponse> {
    return this.postJson<GatewayVisionExtractResponse>(
      "/internal/v1/vision/extract",
      request,
      this.visionTimeoutMs,
      "VLM_TIMEOUT",
      "视觉模型识别超时 (timeout)",
      options,
    );
  }

  async summarize(
    request: GatewaySummarizeRequest,
    options?: GatewayCallOptions,
  ): Promise<GatewaySummarizeResponse> {
    return this.postJson<GatewaySummarizeResponse>(
      "/internal/v1/summarize",
      request,
      this.summarizeTimeoutMs,
      "MODEL_TIMEOUT",
      "上下文摘要压缩超时 (timeout)",
      options,
    );
  }

  async checkReady(options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<GatewayReadyzResult> {
    const { signal, cleanup } = createTimeoutController(
      options?.timeoutMs ?? DEFAULT_GATEWAY_READYZ_TIMEOUT_MS,
      options?.signal,
    );

    try {
      const response = await this.fetchFn(`${this.baseUrl}/readyz`, {
        method: "GET",
        signal,
      });
      const body = (await response.json().catch(() => null)) as {
        ok?: boolean;
        status?: string;
        checks?: Record<string, string>;
      } | null;

      return {
        ok: response.ok && Boolean(body?.ok ?? true),
        status:
          typeof body?.status === "string"
            ? body.status
            : response.ok
              ? "ready"
              : "not_ready",
        ...(body?.checks ? { checks: body.checks } : {}),
      };
    } catch {
      return {
        ok: false,
        status: "unreachable",
      };
    } finally {
      cleanup();
    }
  }
}
