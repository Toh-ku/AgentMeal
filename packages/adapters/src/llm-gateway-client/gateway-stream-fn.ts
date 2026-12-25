import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type JsonObject,
  type Message as PiMessage,
  type Model,
  type SimpleStreamOptions,
  type TextContent,
  type Tool,
  type ToolCall,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { redactString } from "@agent-meal/core";
import {
  type GatewayCallMetadata,
  type GatewayChatMessage,
  type GatewayChatStreamRequest,
  type GatewayChatToolDef,
  type GatewayClient,
} from "./gateway-client.js";

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
  },
};

function renderSystemMessageText(msg: Extract<PiMessage, { role: "system" }>): string {
  const base =
    typeof msg.content === "string"
      ? msg.content
      : msg.content.map((b) => b.text).join("\n");
  if (!msg.sections) {
    return base;
  }
  const sectionParts = Object.entries(msg.sections)
    .filter(([, value]) => typeof value === "string" && value.length > 0)
    .map(([, value]) => value as string);
  return sectionParts.length > 0
    ? [base, ...sectionParts].filter(Boolean).join("\n\n")
    : base;
}

function buildGatewayRequest(
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
): GatewayChatStreamRequest {
  const messages: GatewayChatMessage[] = [];
  const activeTools = new Map<string, Tool>();

  for (const msg of context.messages) {
    if (msg.role === "system") {
      if (msg.toolsAdded) {
        for (const t of msg.toolsAdded) {
          activeTools.set(t.name, t);
        }
      }
      if (msg.toolsRemoved) {
        for (const ref of msg.toolsRemoved) {
          activeTools.delete(ref.name);
        }
      }
      const text = renderSystemMessageText(msg);
      if (text.trim().length > 0) {
        messages.push({ role: "system", content: text });
      }
    } else if (msg.role === "user") {
      if (typeof msg.content === "string") {
        messages.push({ role: "user", content: msg.content });
      } else {
        messages.push({
          role: "user",
          content: msg.content.map((block) =>
            block.type === "text"
              ? { type: "text" as const, text: block.text }
              : {
                  type: "image" as const,
                  data: block.data,
                  mimeType: block.mimeType,
                },
          ),
        });
      }
    } else if (msg.role === "assistant") {
      messages.push({
        role: "assistant",
        content: msg.content.map((block) => {
          if (block.type === "text") {
            return { type: "text" as const, text: block.text };
          }
          if (block.type === "thinking") {
            return { type: "thinking" as const, thinking: block.thinking };
          }
          return {
            type: "toolCall" as const,
            id: block.id,
            name: block.name,
            arguments: block.arguments as Record<string, unknown>,
          };
        }),
      });
    } else if (msg.role === "toolResult") {
      const textBlocks = msg.content
        .filter((b): b is TextContent => b.type === "text")
        .map((b) => ({ type: "text" as const, text: b.text }));
      messages.push({
        role: "toolResult",
        toolCallId: msg.toolCallId,
        toolName: msg.toolName,
        content: textBlocks,
        isError: msg.isError,
      });
    }
  }

  const tools: GatewayChatToolDef[] = [...activeTools.values()].map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters as Record<string, unknown>,
  }));

  return {
    messages,
    ...(tools.length > 0 ? { tools } : {}),
    ...(model.id && model.id !== "gateway-chat" && model.id !== "gateway-vision"
      ? { model: model.id }
      : {}),
    ...(options?.temperature !== undefined
      ? { temperature: options.temperature }
      : {}),
    ...(options?.maxTokens !== undefined
      ? { maxTokens: options.maxTokens }
      : {}),
    ...(options?.reasoning !== undefined
      ? { reasoning: options.reasoning }
      : {}),
    ...(options?.samplingParams !== undefined
      ? { samplingParams: options.samplingParams }
      : {}),
  };
}

export function createGatewayStreamFn(
  client: GatewayClient,
  getContextMetadata?: () => GatewayCallMetadata | undefined,
): StreamFn {
  return (
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ) => {
    const stream = createAssistantMessageEventStream();
    const externalSignal = options?.signal;
    const requestController = new AbortController();

    let settled = false;
    let started = false;
    let textBlockIndex: number | null = null;
    let textEnded = false;

    const content: AssistantMessage["content"] = [];
    const partial: AssistantMessage = {
      role: "assistant",
      content,
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: ZERO_USAGE,
      stopReason: "pending",
      timestamp: Date.now(),
    };

    const ensureStarted = () => {
      if (!started) {
        started = true;
        stream.push({ type: "start", partial });
      }
    };

    const closeOpenTextBlock = () => {
      if (textBlockIndex !== null && !textEnded) {
        const block = content[textBlockIndex] as TextContent | undefined;
        stream.push({
          type: "text_end",
          contentIndex: textBlockIndex,
          content: block?.text ?? "",
          partial,
        });
        textEnded = true;
      }
    };

    const onExternalAbort = () => {
      requestController.abort(externalSignal?.reason);
      if (settled) return;
      settled = true;
      stream.push({
        type: "error",
        reason: "aborted",
        error: {
          ...partial,
          stopReason: "aborted",
          errorMessage: "Request was aborted",
        },
      });
    };

    if (externalSignal) {
      if (externalSignal.aborted) {
        queueMicrotask(onExternalAbort);
        return stream;
      }
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const request = buildGatewayRequest(model, context, options);
    const metadata = getContextMetadata?.();

    void (async () => {
      try {
        for await (const evt of client.streamChat(request, {
          metadata,
          signal: requestController.signal,
          timeoutMs: options?.timeoutMs,
        })) {
          if (settled || requestController.signal.aborted) {
            return;
          }

          if (evt.type === "delta") {
            ensureStarted();
            if (textBlockIndex === null || textEnded) {
              textBlockIndex = content.length;
              textEnded = false;
              content.push({ type: "text", text: "" });
              stream.push({
                type: "text_start",
                contentIndex: textBlockIndex,
                partial,
              });
            }
            const textBlock = content[textBlockIndex] as TextContent;
            textBlock.text += evt.delta;
            stream.push({
              type: "text_delta",
              contentIndex: textBlockIndex,
              delta: evt.delta,
              partial,
            });
          } else if (evt.type === "tool_call") {
            ensureStarted();
            closeOpenTextBlock();
            const tcIndex = content.length;
            const toolCall: ToolCall = {
              type: "toolCall",
              id: evt.id,
              name: evt.name,
              arguments: evt.arguments as JsonObject,
            };
            content.push(toolCall);
            stream.push({
              type: "toolcall_start",
              contentIndex: tcIndex,
              partial,
            });
            stream.push({
              type: "toolcall_end",
              contentIndex: tcIndex,
              toolCall,
              partial,
            });
          } else if (evt.type === "done") {
            ensureStarted();
            closeOpenTextBlock();
            const mappedUsage: Usage = {
              input: evt.usage.inputTokens,
              output: evt.usage.outputTokens,
              cacheRead: evt.usage.cacheReadTokens,
              cacheWrite: 0,
              totalTokens: evt.usage.totalTokens,
              cost: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                total: evt.usage.costUsd,
                totalFromProvider: true,
              },
            };
            const finalMsg: AssistantMessage = {
              ...partial,
              provider: evt.provider || model.provider,
              model: evt.model || model.id,
              usage: mappedUsage,
              stopReason: evt.stopReason,
            };
            settled = true;
            stream.push({
              type: "done",
              reason: evt.stopReason,
              message: finalMsg,
            });
            return;
          } else if (evt.type === "error") {
            settled = true;
            stream.push({
              type: "error",
              reason: "error",
              error: {
                ...partial,
                stopReason: "error",
                errorMessage: redactString(evt.message),
              },
            });
            return;
          }
        }

        if (!settled) {
          if (externalSignal?.aborted || requestController.signal.aborted) {
            settled = true;
            stream.push({
              type: "error",
              reason: "aborted",
              error: {
                ...partial,
                stopReason: "aborted",
                errorMessage: "Request was aborted",
              },
            });
            return;
          }
          ensureStarted();
          closeOpenTextBlock();
          const hasToolCalls = content.some((b) => b.type === "toolCall");
          const stopReason = hasToolCalls ? "toolUse" : "stop";
          settled = true;
          stream.push({
            type: "done",
            reason: stopReason,
            message: {
              ...partial,
              stopReason,
            },
          });
        }
      } catch (err) {
        if (settled) {
          return;
        }
        settled = true;
        const aborted =
          Boolean(externalSignal?.aborted) ||
          (err instanceof Error && err.name === "AbortError");
        if (aborted) {
          stream.push({
            type: "error",
            reason: "aborted",
            error: {
              ...partial,
              stopReason: "aborted",
              errorMessage: "Request was aborted",
            },
          });
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          stream.push({
            type: "error",
            reason: "error",
            error: {
              ...partial,
              stopReason: "error",
              errorMessage: redactString(msg),
            },
          });
        }
      } finally {
        externalSignal?.removeEventListener("abort", onExternalAbort);
      }
    })();

    return stream;
  };
}
