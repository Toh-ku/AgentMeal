import {
  Agent,
  type AgentMessage,
  type AgentTool,
  type StreamFn,
} from "@earendil-works/pi-agent-core";
import type {
  Api,
  AssistantMessage,
  Message as PiMessage,
  Model,
  UserMessage,
} from "@earendil-works/pi-ai";
import type {
  AgentToolName,
  Message,
  PendingAction,
  WorkingContext,
} from "@agent-meal/protocol";
import {
  AppError,
  checkAllergens,
  redact,
  redactString,
  type AgentRuntime,
  type AgentTurnInput,
  type AgentTurnOutput,
  type AuditRepository,
  type Clock,
  type IdGenerator,
} from "@agent-meal/core";
import {
  createDefaultVirtualModel,
  resolveTimeoutMs,
} from "./model-factory.js";
import {
  AGENT_TOOL_JSON_SCHEMAS,
  AGENT_TOOL_ZOD_SCHEMAS,
} from "./zod-json-schema.js";

const MAX_TOOL_RESULT_CHARS = 8000;
export const DEFAULT_CHAT_TIMEOUT_MS = 90_000;

export interface PiAgentRuntimeOptions {
  streamFn: StreamFn;
  model?: Model<Api>;
  chatTimeoutMs?: number;
  audit?: AuditRepository;
  clock?: Clock;
  ids?: IdGenerator;
}

function toPiHistoryMessages(history: Message[]): AgentMessage[] {
  const out: AgentMessage[] = [];
  for (const msg of history) {
    const ts = Date.parse(msg.createdAt) || Date.now();
    if (msg.role === "user") {
      out.push({
        role: "user",
        content: redactString(msg.content),
        timestamp: ts,
      });
    } else if (msg.role === "assistant") {
      const assistant: AssistantMessage = {
        role: "assistant",
        content: [{ type: "text", text: redactString(msg.content) }],
        api: "openai-completions",
        provider: "llm-gateway",
        model: "gateway-chat",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: ts,
      };
      out.push(assistant);
    }
  }
  return out;
}

function truncateToolText(text: string): string {
  if (text.length <= MAX_TOOL_RESULT_CHARS) {
    return text;
  }
  return `${text.slice(0, MAX_TOOL_RESULT_CHARS)}\n...[结果已截断，请使用更精确的查询条件分页检索]`;
}

export class PiAgentRuntime implements AgentRuntime {
  constructor(private readonly options: PiAgentRuntimeOptions) {}

  async runTurn(input: AgentTurnInput): Promise<AgentTurnOutput> {
    if (!this.options.streamFn) {
      throw new AppError({
        code: "SERVICE_UNAVAILABLE",
        message: "PiAgentRuntime 缺少注入的 StreamFn（必须经 LLM Gateway 调用模型）。",
        statusCode: 503,
        retryable: false,
      });
    }

    const model = this.options.model ?? createDefaultVirtualModel("chat");
    const baseStreamFn = this.options.streamFn;
    const chatTimeoutMs = resolveTimeoutMs(
      this.options.chatTimeoutMs,
      process.env.AGENTMEAL_CHAT_TIMEOUT_MS,
      DEFAULT_CHAT_TIMEOUT_MS,
    );

    const timeoutController = new AbortController();
    let timedOut = false;

    const streamFn: StreamFn = (reqModel, context, streamOptions) => {
      const signals: AbortSignal[] = [timeoutController.signal];
      if (input.signal) signals.push(input.signal);
      if (streamOptions?.signal) signals.push(streamOptions.signal);
      const combinedSignal =
        signals.length === 1 ? signals[0] : AbortSignal.any(signals);
      return baseStreamFn(reqModel, context, {
        ...streamOptions,
        signal: combinedSignal,
      });
    };

    const createdPendingActions: PendingAction[] = [];
    const toolMessages: AgentTurnOutput["toolMessages"] = [];
    const allergenBlockedReasons: string[] = [];
    let latestWorkingContext: WorkingContext | undefined;

    const toolRetryCounts = new Map<string, number>();
    const seenAssistantToolTurns = new Set<AssistantMessage>();
    let toolRoundsUsed = 0;

    const piTools: AgentTool<Record<string, unknown>>[] = input.tools.map(
      (toolDef) => ({
        name: toolDef.name,
        label: toolDef.name,
        description: toolDef.description,
        parameters: AGENT_TOOL_JSON_SCHEMAS[toolDef.name],
        execute: async (_toolCallId, params) => {
          try {
            const res = await toolDef.execute(params, {
              conversationId: input.conversationId,
            });
            if (res.workingContext) {
              latestWorkingContext = res.workingContext;
              input.onEvent?.({
                type: "working_context_updated",
                workingContext: res.workingContext,
              });
            }
            if (res.createdPendingAction) {
              createdPendingActions.push(res.createdPendingAction);
              input.onEvent?.({
                type: "pending_action_created",
                pendingAction: res.createdPendingAction,
              });
            }
            const serialized = redactString(JSON.stringify(res.content));
            return {
              content: [{ type: "text", text: truncateToolText(serialized) }],
              details: redact(res.content),
              isError: res.isError ?? false,
            };
          } catch (err) {
            const msg =
              err instanceof Error ? redactString(err.message) : String(err);
            if (err instanceof AppError && err.code === "ALLERGEN_BLOCKED") {
              allergenBlockedReasons.push(msg);
            }
            return {
              content: [{ type: "text", text: msg }],
              details: { error: msg },
              isError: true,
            };
          }
        },
      }),
    );

    const agent = new Agent({
      initialState: {
        systemPrompt: redactString(input.systemPrompt),
        model,
        tools: piTools,
        messages: toPiHistoryMessages(input.historyMessages),
      },
      streamFn,
      toolExecution: "sequential",
      transformContext: async (messages) => {
        if (messages.length <= 60) {
          return messages;
        }
        const leadingSystem = messages[0]?.role === "system" ? [messages[0]] : [];
        return [...leadingSystem, ...messages.slice(-50)];
      },
      convertToLlm: (messages) => {
        const result: PiMessage[] = [];
        for (const msg of messages) {
          if (
            msg.role === "system" ||
            msg.role === "user" ||
            msg.role === "assistant" ||
            msg.role === "toolResult"
          ) {
            if (msg.role === "user" && typeof msg.content === "string") {
              const cleaned: UserMessage = {
                ...msg,
                content: redactString(msg.content),
              };
              result.push(cleaned);
            } else {
              result.push(msg);
            }
          }
        }
        return result;
      },
      beforeToolCall: async (ctx) => {
        if (!seenAssistantToolTurns.has(ctx.assistantMessage)) {
          seenAssistantToolTurns.add(ctx.assistantMessage);
          toolRoundsUsed += 1;
        }

        if (toolRoundsUsed > input.maxToolRounds) {
          return {
            block: true,
            reason: `已达到单回合最大工具调用轮次（${input.maxToolRounds} 轮），请基于已获取信息直接回复用户。`,
            terminate: true,
          };
        }

        const toolName = ctx.toolCall.name as AgentToolName;
        const zodSchema = AGENT_TOOL_ZOD_SCHEMAS[toolName];
        if (!zodSchema) {
          return {
            block: true,
            reason: `未知工具名称: ${ctx.toolCall.name}`,
          };
        }

        const parsed = zodSchema.safeParse(ctx.toolCall.arguments);
        if (!parsed.success) {
          const prevFails = toolRetryCounts.get(toolName) ?? 0;
          toolRetryCounts.set(toolName, prevFails + 1);
          const issues = parsed.error.issues
            .slice(0, 3)
            .map((i) => `${i.path.join(".")}: ${i.message}`)
            .join("; ");
          if (prevFails >= 1) {
            return {
              block: true,
              reason: `工具 ${toolName} 参数连续校验失败，已安全中止该工具调用。错误: ${issues}`,
              terminate: false,
            };
          }
          return {
            block: true,
            reason: `工具 ${toolName} 参数校验失败（允许自修复重试 1 次）：${issues}`,
          };
        }

        if (
          input.allergens.length > 0 &&
          (toolName === "inventory_propose_consume" ||
            toolName === "meal_log_propose_record" ||
            toolName === "meal_propose_adopt" ||
            toolName === "shopping_list_propose_add")
        ) {
          const allergenCheck = checkAllergens(
            input.allergens,
            ctx.toolCall.arguments,
          );
          if (allergenCheck.blocked) {
            const matched = allergenCheck.matches
              .map((m) => `${m.allergen}(命中:${m.matchedTerm})`)
              .join("、");
            const reason = `安全拦截：提案命中用户过敏原（${matched}），严禁生成待确认动作。`;
            allergenBlockedReasons.push(reason);
            await this.options.audit?.append({
              id: this.options.ids?.nextId("aud") ?? `aud_${Date.now()}`,
              eventType: "allergen.blocked",
              actor: "system",
              entityType: "Conversation",
              entityId: input.conversationId,
              payload: redact({
                stage: "beforeToolCall",
                toolName,
                matches: allergenCheck.matches,
              }),
              createdAt: (
                this.options.clock?.now() ?? new Date()
              ).toISOString(),
            });
            return { block: true, reason };
          }
        }

        return undefined;
      },
      afterToolCall: async (ctx) => {
        const textBlock = ctx.result.content.find((b) => b.type === "text");
        const rawText =
          textBlock && textBlock.type === "text" ? textBlock.text : "";
        const truncated = truncateToolText(redactString(rawText));

        toolMessages.push({
          toolCallId: ctx.toolCall.id,
          toolName: ctx.toolCall.name,
          result: ctx.result.details ?? truncated,
          isError: ctx.isError,
        });

        await this.options.audit?.append({
          id: this.options.ids?.nextId("aud") ?? `aud_${Date.now()}`,
          eventType: "agent.tool_executed",
          actor: "agent",
          entityType: "Conversation",
          entityId: input.conversationId,
          payload: redact({
            toolName: ctx.toolCall.name,
            isError: ctx.isError,
          }),
          createdAt: (this.options.clock?.now() ?? new Date()).toISOString(),
        });

        if (truncated !== rawText) {
          return {
            content: [{ type: "text", text: truncated }],
          };
        }
        return undefined;
      },
    });

    const initialMessageCount = agent.state.messages.length;
    const assistantTextParts: string[] = [];
    let runtimeError: string | null = null;
    let clientAborted = false;
    let sawAbortedStop = false;

    agent.subscribe((event) => {
      if (
        event.type === "message_update" &&
        event.assistantMessageEvent.type === "text_delta"
      ) {
        const delta = event.assistantMessageEvent.delta;
        assistantTextParts.push(delta);
        input.onEvent?.({ type: "text_delta", delta });
      } else if (event.type === "tool_execution_start") {
        input.onEvent?.({
          type: "tool_start",
          toolCallId: event.toolCallId,
          toolName: event.toolName,
        });
      } else if (event.type === "tool_execution_end") {
        input.onEvent?.({
          type: "tool_end",
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          isError: event.isError,
        });
      } else if (
        event.type === "message_end" &&
        event.message.role === "assistant" &&
        event.message.stopReason === "aborted"
      ) {
        sawAbortedStop = true;
      } else if (
        event.type === "message_end" &&
        event.message.role === "assistant" &&
        event.message.stopReason === "error"
      ) {
        runtimeError = event.message.errorMessage ?? "模型调用失败";
      }
    });

    const onClientAbort = () => {
      clientAborted = true;
      agent.abort();
    };
    if (input.signal) {
      if (input.signal.aborted) {
        clientAborted = true;
        agent.abort();
      } else {
        input.signal.addEventListener("abort", onClientAbort, { once: true });
      }
    }

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        timeoutController.abort();
        agent.abort();
        reject(
          new AppError({
            code: "MODEL_TIMEOUT",
            message: "模型响应超时，请稍后重试。",
            statusCode: 504,
            retryable: true,
          }),
        );
      }, chatTimeoutMs);
      timeoutTimer.unref?.();
    });

    const userPromptText = input.tailStateContext
      ? `${redactString(input.tailStateContext)}\n\n用户消息：${redactString(input.userMessage.content)}`
      : redactString(input.userMessage.content);

    try {
      await Promise.race([
        agent.prompt(userPromptText),
        timeoutPromise,
      ]);
    } catch (err) {
      if (!timedOut && (clientAborted || input.signal?.aborted)) {
        // Explicit cancellation may cause the underlying stream to reject with AbortError
      } else {
        throw err;
      }
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      input.signal?.removeEventListener("abort", onClientAbort);
    }

    if (timedOut) {
      throw new AppError({
        code: "MODEL_TIMEOUT",
        message: "模型响应超时，请稍后重试。",
        statusCode: 504,
        retryable: true,
      });
    }

    const aborted =
      clientAborted || sawAbortedStop || Boolean(input.signal?.aborted);

    if (!aborted && runtimeError) {
      throw new AppError({
        code: "INTERNAL_ERROR",
        message: `模型对话调用失败：${redactString(runtimeError)}`,
        statusCode: 502,
        retryable: true,
      });
    }

    let finalText = assistantTextParts.join("").trim();
    if (!finalText) {
      for (
        let i = agent.state.messages.length - 1;
        i >= initialMessageCount;
        i -= 1
      ) {
        const m = agent.state.messages[i];
        if (m && m.role === "assistant") {
          finalText = m.content
            .filter((c) => c.type === "text")
            .map((c) => c.text)
            .join("")
            .trim();
          if (finalText) break;
        }
      }
    }
    if (!aborted && !finalText) {
      finalText = "已根据您当前的冰箱库存完成检查，如需继续调整请告诉我。";
    }

    return {
      assistantText: finalText,
      toolMessages,
      createdPendingActions,
      latestWorkingContext,
      allergenBlockedReasons,
      ...(aborted ? { aborted: true } : {}),
    };
  }
}
