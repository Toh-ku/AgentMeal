import { AppError, estimateTokens, type LogSink } from "@agent-meal/core";
import type { LlmUsageOperation } from "@agent-meal/protocol";
import type { PgSystemSecretStore } from "@agent-meal/adapters";
import { z } from "zod";
import { SlidingWindowCircuitBreaker } from "./circuit-breaker.js";

export const LLM_PROVIDERS_INVALIDATION_CHANNEL =
  "secrets:llm-providers:invalidate";

export const GatewayProviderApiSchema = z.enum([
  "openai-completions",
  "anthropic-messages",
]);
export type GatewayProviderApi = z.infer<typeof GatewayProviderApiSchema>;

export const GatewayProviderConfigSchema = z.object({
  id: z.string().min(1),
  priority: z.number().int().default(0),
  enabled: z.boolean().default(true),
  api: GatewayProviderApiSchema.default("openai-completions"),
  baseUrl: z.string().url(),
  apiKey: z.string().default(""),
  chatModel: z.string().min(1).default("deepseek-chat"),
  visionModel: z.string().min(1).optional(),
  summarizeModel: z.string().min(1).optional(),
  embeddingModel: z.string().min(1).default("text-embedding-3-small"),
  operations: z
    .array(z.enum(["chat", "vision", "summarize", "embedding"]))
    .optional(),
  timeoutMs: z.number().int().positive().default(60_000),
  headers: z.record(z.string()).optional(),
});
export type GatewayProviderConfig = z.infer<typeof GatewayProviderConfigSchema>;

const ProviderListSchema = z.array(GatewayProviderConfigSchema);

export interface GatewayChatMessage {
  role: "system" | "user" | "assistant" | "toolResult";
  content:
    | string
    | Array<
        | { type: "text"; text: string }
        | { type: "image"; data: string; mimeType: string }
        | { type: "thinking"; thinking: string }
        | {
            type: "toolCall";
            id: string;
            name: string;
            arguments: Record<string, unknown>;
          }
      >;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  toolsAdded?: GatewayToolSpec[];
}

export interface GatewayToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ChatCompletionParams {
  operation: "chat" | "vision" | "summarize";
  systemPrompt?: string;
  messages: GatewayChatMessage[];
  tools?: GatewayToolSpec[];
  model?: string;
  temperature?: number;
  maxTokens?: number;
  reasoning?: string;
  samplingParams?: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface StreamedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface NormalizedUpstreamUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
}

export interface ProviderExecutionResult<T> {
  value: T;
  provider: string;
  model: string;
  fallbackUsed: boolean;
  usage: NormalizedUpstreamUsage;
  ttftMs: number | null;
  durationMs: number;
}

export class UpstreamProviderError extends Error {
  readonly statusCode: number;
  readonly code: "RATE_LIMITED" | "MODEL_TIMEOUT" | "SERVICE_UNAVAILABLE" | "INTERNAL_ERROR" | "VALIDATION_ERROR";
  readonly retryable: boolean;
  readonly tripCircuit: boolean;

  constructor(params: {
    message: string;
    statusCode: number;
    code:
      | "RATE_LIMITED"
      | "MODEL_TIMEOUT"
      | "SERVICE_UNAVAILABLE"
      | "INTERNAL_ERROR"
      | "VALIDATION_ERROR";
    retryable: boolean;
    tripCircuit: boolean;
  }) {
    super(params.message);
    this.name = "UpstreamProviderError";
    this.statusCode = params.statusCode;
    this.code = params.code;
    this.retryable = params.retryable;
    this.tripCircuit = params.tripCircuit;
  }
}

export function resolveOpenAiEndpoint(
  baseUrl: string,
  suffix: "/chat/completions" | "/embeddings",
): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (/\/v\d+(?:alpha|beta)?$/i.test(trimmed)) {
    return `${trimmed}${suffix}`;
  }
  return `${trimmed}/v1${suffix}`;
}

export function resolveModelForOperation(
  provider: GatewayProviderConfig,
  operation: LlmUsageOperation,
  requestedModel?: string,
): string {
  if (requestedModel && requestedModel.trim()) {
    return requestedModel.trim();
  }
  switch (operation) {
    case "vision":
      return provider.visionModel ?? provider.chatModel;
    case "summarize":
      return provider.summarizeModel ?? provider.chatModel;
    case "embedding":
      return provider.embeddingModel;
    case "chat":
      return provider.chatModel;
  }
}

export function estimateChatRequestInputTokens(
  systemPrompt: string | undefined,
  messages: readonly GatewayChatMessage[],
  tools?: readonly GatewayToolSpec[],
): number {
  let total = systemPrompt ? estimateTokens(systemPrompt) : 0;
  for (const msg of messages) {
    total += 6;
    if (typeof msg.content === "string") {
      total += estimateTokens(msg.content);
    } else {
      for (const block of msg.content) {
        if (block.type === "text") {
          total += estimateTokens(block.text);
        } else if (block.type === "thinking") {
          total += estimateTokens(block.thinking);
        } else if (block.type === "toolCall") {
          total += estimateTokens(block.name) + estimateTokens(JSON.stringify(block.arguments));
        } else if (block.type === "image") {
          total += 256;
        }
      }
    }
  }
  if (tools && tools.length > 0) {
    total += estimateTokens(JSON.stringify(tools));
  }
  return Math.max(1, total);
}

function normalizeToolsFromMessages(
  messages: readonly GatewayChatMessage[],
  explicitTools?: readonly GatewayToolSpec[],
): GatewayToolSpec[] {
  if (explicitTools && explicitTools.length > 0) {
    return [...explicitTools];
  }
  const merged = new Map<string, GatewayToolSpec>();
  for (const msg of messages) {
    if (msg.role === "system" && msg.toolsAdded) {
      for (const tool of msg.toolsAdded) {
        merged.set(tool.name, tool);
      }
    }
  }
  return [...merged.values()];
}

function toOpenAiChatMessages(
  systemPrompt: string | undefined,
  messages: readonly GatewayChatMessage[],
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  if (systemPrompt && systemPrompt.trim()) {
    const hasLeadingSystem = messages[0]?.role === "system";
    if (!hasLeadingSystem) {
      out.push({ role: "system", content: systemPrompt });
    }
  }

  for (const msg of messages) {
    if (msg.role === "system") {
      const text =
        typeof msg.content === "string"
          ? msg.content
          : msg.content
              .filter((b): b is { type: "text"; text: string } => b.type === "text")
              .map((b) => b.text)
              .join("\n");
      if (text.trim()) {
        out.push({ role: "system", content: text });
      }
      continue;
    }

    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        out.push({ role: "user", content: msg.content });
      } else {
        const parts = msg.content.flatMap<Record<string, unknown>>((part) => {
          if (part.type === "text") {
            return [{ type: "text", text: part.text }];
          }
          if (part.type === "image") {
            return [
              {
                type: "image_url",
                image_url: {
                  url: `data:${part.mimeType};base64,${part.data}`,
                },
              },
            ];
          }
          return [];
        });
        out.push({ role: "user", content: parts });
      }
      continue;
    }

    if (msg.role === "assistant") {
      if (typeof msg.content === "string") {
        out.push({ role: "assistant", content: msg.content });
      } else {
        const text = msg.content
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text)
          .join("");
        const toolCalls = msg.content
          .filter(
            (
              b,
            ): b is {
              type: "toolCall";
              id: string;
              name: string;
              arguments: Record<string, unknown>;
            } => b.type === "toolCall",
          )
          .map((tc) => ({
            id: tc.id,
            type: "function",
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.arguments ?? {}),
            },
          }));
        out.push({
          role: "assistant",
          content: toolCalls.length > 0 && !text ? null : text,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        });
      }
      continue;
    }

    if (msg.role === "toolResult") {
      const contentText =
        typeof msg.content === "string"
          ? msg.content
          : msg.content
              .filter((b): b is { type: "text"; text: string } => b.type === "text")
              .map((b) => b.text)
              .join("\n");
      out.push({
        role: "tool",
        tool_call_id: msg.toolCallId ?? "",
        content: contentText,
      });
    }
  }

  return out;
}

function parseRawUsage(
  rawUsage: unknown,
  fallbackInputTokens: number,
  fallbackOutputText: string,
): NormalizedUpstreamUsage {
  if (rawUsage && typeof rawUsage === "object") {
    const u = rawUsage as Record<string, unknown>;
    const promptTokens =
      typeof u.prompt_tokens === "number"
        ? Math.max(0, Math.trunc(u.prompt_tokens))
        : typeof u.input_tokens === "number"
          ? Math.max(0, Math.trunc(u.input_tokens))
          : null;
    const completionTokens =
      typeof u.completion_tokens === "number"
        ? Math.max(0, Math.trunc(u.completion_tokens))
        : typeof u.output_tokens === "number"
          ? Math.max(0, Math.trunc(u.output_tokens))
          : null;
    const details =
      u.prompt_tokens_details && typeof u.prompt_tokens_details === "object"
        ? (u.prompt_tokens_details as Record<string, unknown>)
        : undefined;
    const cacheReadTokens =
      typeof details?.cached_tokens === "number"
        ? Math.max(0, Math.trunc(details.cached_tokens))
        : typeof u.cache_read_input_tokens === "number"
          ? Math.max(0, Math.trunc(u.cache_read_input_tokens))
          : 0;

    if (promptTokens !== null && completionTokens !== null) {
      return {
        inputTokens: promptTokens,
        outputTokens: completionTokens,
        cacheReadTokens,
        totalTokens: promptTokens + completionTokens,
      };
    }
  }

  const estOutput = fallbackOutputText
    ? Math.max(1, estimateTokens(fallbackOutputText))
    : 0;
  return {
    inputTokens: fallbackInputTokens,
    outputTokens: estOutput,
    cacheReadTokens: 0,
    totalTokens: fallbackInputTokens + estOutput,
  };
}

function parseToolArguments(rawArgs: string): Record<string, unknown> {
  const trimmed = rawArgs.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function classifyUpstreamHttpError(
  status: number,
  bodyText: string,
  providerId: string,
): UpstreamProviderError {
  const snippet = bodyText.slice(0, 240);
  if (status === 429) {
    return new UpstreamProviderError({
      message: `上游模型服务 ${providerId} 限流 (429): ${snippet}`,
      statusCode: 429,
      code: "RATE_LIMITED",
      retryable: true,
      tripCircuit: true,
    });
  }
  if (status === 408 || status === 504) {
    return new UpstreamProviderError({
      message: `上游模型服务 ${providerId} 超时 (${status}): ${snippet}`,
      statusCode: 504,
      code: "MODEL_TIMEOUT",
      retryable: true,
      tripCircuit: true,
    });
  }
  if (status === 401 || status === 403 || status >= 500) {
    return new UpstreamProviderError({
      message: `上游模型服务 ${providerId} 错误 (${status}): ${snippet}`,
      statusCode: status >= 500 ? 502 : status,
      code: "SERVICE_UNAVAILABLE",
      retryable: status >= 500,
      tripCircuit: true,
    });
  }
  return new UpstreamProviderError({
    message: `上游模型请求被拒绝 (${status}): ${snippet}`,
    statusCode: 400,
    code: "VALIDATION_ERROR",
    retryable: false,
    tripCircuit: false,
  });
}

export function loadProvidersFromEnv(): GatewayProviderConfig[] {
  const jsonRaw = process.env.LLM_GATEWAY_PROVIDERS_JSON?.trim();
  if (jsonRaw) {
    const parsed = ProviderListSchema.parse(JSON.parse(jsonRaw));
    return parsed.sort((a, b) => a.priority - b.priority);
  }

  const baseUrl = process.env.LLM_GATEWAY_BASE_URL?.trim();
  const apiKey = process.env.LLM_GATEWAY_API_KEY?.trim() ?? "";
  if (baseUrl) {
    return [
      GatewayProviderConfigSchema.parse({
        id: "primary",
        priority: 0,
        enabled: true,
        api: "openai-completions",
        baseUrl,
        apiKey,
        chatModel: process.env.LLM_GATEWAY_CHAT_MODEL?.trim() || "deepseek-chat",
        visionModel:
          process.env.LLM_GATEWAY_VISION_MODEL?.trim() || "deepseek-flash",
        embeddingModel:
          process.env.LLM_GATEWAY_EMBEDDING_MODEL?.trim() ||
          "text-embedding-3-small",
      }),
    ];
  }

  return [];
}

export interface ProviderPoolOptions {
  providers?: GatewayProviderConfig[];
  secretStore?: PgSystemSecretStore;
  circuitBreaker?: SlidingWindowCircuitBreaker;
  logSink?: LogSink;
  fetchFn?: typeof globalThis.fetch;
}

export class ProviderPool {
  private providers: GatewayProviderConfig[];
  private readonly explicitProviders: boolean;
  private readonly secretStore?: PgSystemSecretStore;
  readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly logSink?: LogSink;
  private readonly fetchFn: typeof globalThis.fetch;

  constructor(options: ProviderPoolOptions = {}) {
    this.explicitProviders = options.providers !== undefined;
    this.providers = (options.providers ?? loadProvidersFromEnv())
      .map((p) => GatewayProviderConfigSchema.parse(p))
      .sort((a, b) => a.priority - b.priority);
    this.secretStore = options.secretStore;
    this.circuitBreaker =
      options.circuitBreaker ?? new SlidingWindowCircuitBreaker();
    this.logSink = options.logSink;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  getProviders(): GatewayProviderConfig[] {
    return [...this.providers];
  }

  setProviders(providers: GatewayProviderConfig[]): void {
    this.providers = providers
      .map((p) => GatewayProviderConfigSchema.parse(p))
      .sort((a, b) => a.priority - b.priority);
  }

  async reloadFromSecretStore(): Promise<boolean> {
    if (this.explicitProviders || !this.secretStore) {
      return false;
    }
    try {
      const secretData = await this.secretStore.getJson<
        GatewayProviderConfig[] | { providers?: GatewayProviderConfig[] }
      >();
      const rawList = Array.isArray(secretData)
        ? secretData
        : secretData?.providers;
      if (rawList && rawList.length > 0) {
        this.setProviders(rawList);
        return true;
      }
    } catch (err) {
      await this.logSink?.write({
        level: "warn",
        code: "PROVIDER_POOL_SECRET_RELOAD_FAILED",
        message: err instanceof Error ? err.message : String(err),
      });
    }
    return false;
  }

  private selectOrderedProviders(operation: LlmUsageOperation): GatewayProviderConfig[] {
    return this.providers
      .filter(
        (p) =>
          p.enabled &&
          (!p.operations || p.operations.includes(operation)),
      )
      .sort((a, b) => a.priority - b.priority);
  }

  private async executeWithFallback<T>(
    operation: LlmUsageOperation,
    requestedModel: string | undefined,
    runner: (
      provider: GatewayProviderConfig,
      model: string,
      signal: AbortSignal,
    ) => Promise<{
      value: T;
      usage: NormalizedUpstreamUsage;
      ttftMs: number | null;
      durationMs: number;
      emittedOutput: boolean;
    }>,
    callerSignal?: AbortSignal,
  ): Promise<ProviderExecutionResult<T>> {
    const ordered = this.selectOrderedProviders(operation);
    if (ordered.length === 0) {
      throw new AppError({
        code: "SERVICE_UNAVAILABLE",
        message: `未配置支持 ${operation} 的可用模型提供商。`,
        statusCode: 503,
        retryable: false,
      });
    }

    const primaryProviderId = ordered[0]!.id;
    let lastError: unknown = null;
    let attemptedCount = 0;

    for (let idx = 0; idx < ordered.length; idx += 1) {
      const provider = ordered[idx]!;
      if (callerSignal?.aborted) {
        throw new AppError({
          code: "INTERNAL_ERROR",
          message: "请求已取消。",
          statusCode: 499,
          retryable: false,
        });
      }

      const ticket = this.circuitBreaker.tryAcquire(provider.id);
      if (!ticket.allowed) {
        continue;
      }

      attemptedCount += 1;
      const model = resolveModelForOperation(provider, operation, requestedModel);
      const timeoutController = new AbortController();
      let timedOut = false;
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        timeoutController.abort();
      }, provider.timeoutMs);
      timeoutTimer.unref?.();

      const combinedSignal = callerSignal
        ? AbortSignal.any([callerSignal, timeoutController.signal])
        : timeoutController.signal;

      let emittedOutput = false;
      try {
        const res = await runner(provider, model, combinedSignal);
        emittedOutput = res.emittedOutput;
        this.circuitBreaker.recordSuccess(provider.id, ticket.isHalfOpenProbe);
        return {
          value: res.value,
          provider: provider.id,
          model,
          fallbackUsed: provider.id !== primaryProviderId || idx > 0,
          usage: res.usage,
          ttftMs: res.ttftMs,
          durationMs: res.durationMs,
        };
      } catch (err) {
        if (callerSignal?.aborted && !timedOut) {
          this.circuitBreaker.releaseProbe(provider.id, ticket.isHalfOpenProbe);
          throw err;
        }

        const classified = timedOut
          ? new UpstreamProviderError({
              message: `上游模型服务 ${provider.id} 超时 (${provider.timeoutMs}ms)`,
              statusCode: 504,
              code: "MODEL_TIMEOUT",
              retryable: true,
              tripCircuit: true,
            })
          : err instanceof UpstreamProviderError
            ? err
            : new UpstreamProviderError({
                message: err instanceof Error ? err.message : String(err),
                statusCode: 502,
                code: "SERVICE_UNAVAILABLE",
                retryable: true,
                tripCircuit: true,
              });

        if (classified.tripCircuit) {
          this.circuitBreaker.recordFailure(
            provider.id,
            classified.message,
            ticket.isHalfOpenProbe,
          );
        } else {
          this.circuitBreaker.releaseProbe(provider.id, ticket.isHalfOpenProbe);
        }

        await this.logSink?.write({
          level: "warn",
          code: "LLM_PROVIDER_ATTEMPT_FAILED",
          provider: provider.id,
          model,
          operation,
          statusCode: classified.statusCode,
          errorCode: classified.code,
          message: classified.message,
          emittedOutput,
        });

        lastError = classified;

        // If partial SSE output was already sent to client, do not seamlessly stitch another provider
        if (emittedOutput || !classified.tripCircuit) {
          throw classified;
        }
      } finally {
        clearTimeout(timeoutTimer);
      }
    }

    if (attemptedCount === 0) {
      throw new AppError({
        code: "SERVICE_UNAVAILABLE",
        message: "所有上游模型提供商均处于熔断打开状态，请稍后重试。",
        statusCode: 503,
        retryable: true,
      });
    }

    if (lastError instanceof UpstreamProviderError) {
      throw new AppError({
        code: lastError.code,
        message: lastError.message,
        statusCode: lastError.statusCode,
        retryable: lastError.retryable,
      });
    }

    throw new AppError({
      code: "SERVICE_UNAVAILABLE",
      message: "所有上游模型提供商调用失败。",
      statusCode: 502,
      retryable: true,
    });
  }

  async streamChat(
    params: ChatCompletionParams,
    callbacks: {
      onDelta: (delta: string) => Promise<void> | void;
      onToolCall: (toolCall: StreamedToolCall) => Promise<void> | void;
    },
  ): Promise<
    ProviderExecutionResult<{
      text: string;
      toolCalls: StreamedToolCall[];
      stopReason: "stop" | "toolUse" | "length";
    }>
  > {
    const tools = normalizeToolsFromMessages(params.messages, params.tools);
    const estInputTokens = estimateChatRequestInputTokens(
      params.systemPrompt,
      params.messages,
      tools,
    );
    const openAiMessages = toOpenAiChatMessages(
      params.systemPrompt,
      params.messages,
    );

    return this.executeWithFallback(
      params.operation,
      params.model,
      async (provider, model, signal) => {
        const startedAt = performance.now();
        let ttftMs: number | null = null;
        let emittedOutput = false;

        const url = resolveOpenAiEndpoint(provider.baseUrl, "/chat/completions");
        const requestBody: Record<string, unknown> = {
          model,
          messages: openAiMessages,
          stream: true,
          stream_options: { include_usage: true },
          ...(params.temperature !== undefined
            ? { temperature: params.temperature }
            : {}),
          ...(params.maxTokens !== undefined
            ? { max_tokens: params.maxTokens }
            : {}),
          ...(tools.length > 0
            ? {
                tools: tools.map((t) => ({
                  type: "function",
                  function: {
                    name: t.name,
                    description: t.description,
                    parameters: t.parameters,
                  },
                })),
              }
            : {}),
          ...(params.samplingParams ?? {}),
        };

        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          ...(provider.headers ?? {}),
        };
        if (provider.apiKey) {
          headers.Authorization = `Bearer ${provider.apiKey}`;
        }

        const resp = await this.fetchFn(url, {
          method: "POST",
          headers,
          body: JSON.stringify(requestBody),
          signal,
        });

        if (!resp.ok) {
          const errText = await resp.text().catch(() => "");
          throw classifyUpstreamHttpError(resp.status, errText, provider.id);
        }

        if (!resp.body) {
          throw new UpstreamProviderError({
            message: `上游模型服务 ${provider.id} 未返回响应体。`,
            statusCode: 502,
            code: "SERVICE_UNAVAILABLE",
            retryable: true,
            tripCircuit: true,
          });
        }

        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let fullText = "";
        let finishReason: string | null = null;
        let rawUsage: unknown = undefined;

        const toolAccMap = new Map<
          number,
          { id: string; name: string; argumentsRaw: string }
        >();

        const processLine = async (line: string) => {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith("data:")) return;
          const dataStr = trimmed.slice(5).trim();
          if (!dataStr || dataStr === "[DONE]") return;

          let chunk: Record<string, unknown>;
          try {
            chunk = JSON.parse(dataStr) as Record<string, unknown>;
          } catch {
            return;
          }

          if (chunk.usage !== undefined && chunk.usage !== null) {
            rawUsage = chunk.usage;
          }

          const choices = Array.isArray(chunk.choices)
            ? (chunk.choices as Array<Record<string, unknown>>)
            : [];
          const choice = choices[0];
          if (!choice) return;

          if (typeof choice.finish_reason === "string") {
            finishReason = choice.finish_reason;
          }

          const delta = choice.delta as Record<string, unknown> | undefined;
          if (!delta) return;

          if (typeof delta.content === "string" && delta.content.length > 0) {
            if (ttftMs === null) {
              ttftMs = Math.max(0, Math.round(performance.now() - startedAt));
            }
            emittedOutput = true;
            fullText += delta.content;
            await callbacks.onDelta(delta.content);
          }

          if (Array.isArray(delta.tool_calls)) {
            for (const rawTc of delta.tool_calls as Array<
              Record<string, unknown>
            >) {
              if (ttftMs === null) {
                ttftMs = Math.max(0, Math.round(performance.now() - startedAt));
              }
              const index =
                typeof rawTc.index === "number" ? rawTc.index : 0;
              const existing = toolAccMap.get(index) ?? {
                id: `call_${index}`,
                name: "",
                argumentsRaw: "",
              };
              if (typeof rawTc.id === "string" && rawTc.id) {
                existing.id = rawTc.id;
              }
              const fn = rawTc.function as Record<string, unknown> | undefined;
              if (fn) {
                if (typeof fn.name === "string" && fn.name) {
                  existing.name = fn.name;
                }
                if (typeof fn.arguments === "string") {
                  existing.argumentsRaw += fn.arguments;
                }
              }
              toolAccMap.set(index, existing);
            }
          }
        };

        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let nlIndex = buffer.indexOf("\n");
            while (nlIndex >= 0) {
              const line = buffer.slice(0, nlIndex);
              buffer = buffer.slice(nlIndex + 1);
              await processLine(line);
              nlIndex = buffer.indexOf("\n");
            }
          }
          buffer += decoder.decode();
          if (buffer.trim()) {
            for (const line of buffer.split("\n")) {
              await processLine(line);
            }
          }
        } finally {
          reader.releaseLock();
        }

        const toolCalls: StreamedToolCall[] = [];
        const sortedIndices = [...toolAccMap.keys()].sort((a, b) => a - b);
        for (const idx of sortedIndices) {
          const acc = toolAccMap.get(idx)!;
          if (!acc.name) continue;
          const parsedTc: StreamedToolCall = {
            id: acc.id,
            name: acc.name,
            arguments: parseToolArguments(acc.argumentsRaw),
          };
          toolCalls.push(parsedTc);
          emittedOutput = true;
          await callbacks.onToolCall(parsedTc);
        }

        const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
        const fallbackOutputText =
          fullText +
          toolCalls
            .map((tc) => `${tc.name}${JSON.stringify(tc.arguments)}`)
            .join("");

        const usage = parseRawUsage(rawUsage, estInputTokens, fallbackOutputText);
        const stopReason: "stop" | "toolUse" | "length" =
          finishReason === "tool_calls" || toolCalls.length > 0
            ? "toolUse"
            : finishReason === "length"
              ? "length"
              : "stop";

        return {
          value: {
            text: fullText,
            toolCalls,
            stopReason,
          },
          usage,
          ttftMs,
          durationMs,
          emittedOutput,
        };
      },
      params.signal,
    );
  }

  async completeChatText(
    params: ChatCompletionParams,
  ): Promise<ProviderExecutionResult<{ text: string }>> {
    const estInputTokens = estimateChatRequestInputTokens(
      params.systemPrompt,
      params.messages,
      params.tools,
    );
    const openAiMessages = toOpenAiChatMessages(
      params.systemPrompt,
      params.messages,
    );

    return this.executeWithFallback(
      params.operation,
      params.model,
      async (provider, model, signal) => {
        const startedAt = performance.now();
        const url = resolveOpenAiEndpoint(provider.baseUrl, "/chat/completions");

        const requestBody: Record<string, unknown> = {
          model,
          messages: openAiMessages,
          stream: false,
          ...(params.temperature !== undefined
            ? { temperature: params.temperature }
            : {}),
          ...(params.maxTokens !== undefined
            ? { max_tokens: params.maxTokens }
            : {}),
          ...(params.samplingParams ?? {}),
        };

        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          ...(provider.headers ?? {}),
        };
        if (provider.apiKey) {
          headers.Authorization = `Bearer ${provider.apiKey}`;
        }

        const resp = await this.fetchFn(url, {
          method: "POST",
          headers,
          body: JSON.stringify(requestBody),
          signal,
        });

        if (!resp.ok) {
          const errText = await resp.text().catch(() => "");
          throw classifyUpstreamHttpError(resp.status, errText, provider.id);
        }

        const payload = (await resp.json()) as Record<string, unknown>;
        const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
        const choices = Array.isArray(payload.choices)
          ? (payload.choices as Array<Record<string, unknown>>)
          : [];
        const msg = choices[0]?.message as Record<string, unknown> | undefined;
        const text = typeof msg?.content === "string" ? msg.content : "";

        const usage = parseRawUsage(payload.usage, estInputTokens, text);

        return {
          value: { text },
          usage,
          ttftMs: durationMs,
          durationMs,
          emittedOutput: false,
        };
      },
      params.signal,
    );
  }

  async createEmbeddings(params: {
    input: string | string[];
    model?: string;
    dimensions?: number;
    signal?: AbortSignal;
  }): Promise<ProviderExecutionResult<{ embeddings: number[][] }>> {
    const inputs = Array.isArray(params.input) ? params.input : [params.input];
    const estInputTokens = Math.max(
      1,
      inputs.reduce((sum, item) => sum + estimateTokens(item), 0),
    );

    return this.executeWithFallback(
      "embedding",
      params.model,
      async (provider, model, signal) => {
        const startedAt = performance.now();
        const url = resolveOpenAiEndpoint(provider.baseUrl, "/embeddings");

        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          ...(provider.headers ?? {}),
        };
        if (provider.apiKey) {
          headers.Authorization = `Bearer ${provider.apiKey}`;
        }

        const resp = await this.fetchFn(url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model,
            input: params.input,
            ...(params.dimensions !== undefined
              ? { dimensions: params.dimensions }
              : {}),
          }),
          signal,
        });

        if (!resp.ok) {
          const errText = await resp.text().catch(() => "");
          throw classifyUpstreamHttpError(resp.status, errText, provider.id);
        }

        const payload = (await resp.json()) as Record<string, unknown>;
        const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
        const data = Array.isArray(payload.data)
          ? (payload.data as Array<Record<string, unknown>>)
          : [];
        const embeddings = data
          .sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0))
          .map((item) =>
            Array.isArray(item.embedding)
              ? (item.embedding as number[])
              : [],
          );

        const usage = parseRawUsage(payload.usage, estInputTokens, "");

        return {
          value: { embeddings },
          usage: {
            ...usage,
            outputTokens: 0,
            totalTokens: usage.inputTokens,
          },
          ttftMs: durationMs,
          durationMs,
          emittedOutput: false,
        };
      },
      params.signal,
    );
  }
}
