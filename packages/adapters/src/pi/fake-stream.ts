import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type JsonObject,
  type Model,
  type ToolCall,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";

export interface ScriptedToolCall {
  id: string;
  name: string;
  arguments: JsonObject;
}

export interface ScriptedAssistantTurn {
  text?: string;
  textChunks?: string[];
  toolCalls?: ScriptedToolCall[];
  errorMessage?: string;
}

export type FakeTurnPlanner = (
  context: TranscriptContext,
  callIndex: number,
) => ScriptedAssistantTurn;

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

export function createFakePiStreamFn(
  turnsOrPlanner: ScriptedAssistantTurn[] | FakeTurnPlanner,
): { streamFn: StreamFn; capturedContexts: TranscriptContext[] } {
  let callIndex = 0;
  const capturedContexts: TranscriptContext[] = [];

  const streamFn: StreamFn = (
    model: Model<Api>,
    context: TranscriptContext,
  ) => {
    capturedContexts.push(context);
    const turn =
      typeof turnsOrPlanner === "function"
        ? turnsOrPlanner(context, callIndex)
        : (turnsOrPlanner[callIndex] ?? { text: "好的，已为您处理完成。" });
    callIndex += 1;

    const stream = createAssistantMessageEventStream();

    queueMicrotask(() => {
      const now = Date.now();
      if (turn.errorMessage) {
        const errMsg: AssistantMessage = {
          role: "assistant",
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: ZERO_USAGE,
          stopReason: "error",
          errorMessage: turn.errorMessage,
          timestamp: now,
        };
        stream.push({ type: "error", reason: "error", error: errMsg });
        return;
      }

      const content: AssistantMessage["content"] = [];
      const partial: AssistantMessage = {
        role: "assistant",
        content,
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: ZERO_USAGE,
        stopReason: "pending",
        timestamp: now,
      };
      stream.push({ type: "start", partial });

      const chunks =
        turn.textChunks ?? (turn.text !== undefined ? [turn.text] : []);
      if (chunks.length > 0) {
        const textIndex = content.length;
        content.push({ type: "text", text: "" });
        stream.push({
          type: "text_start",
          contentIndex: textIndex,
          partial,
        });
        let fullText = "";
        for (const chunk of chunks) {
          fullText += chunk;
          (content[textIndex] as { type: "text"; text: string }).text =
            fullText;
          stream.push({
            type: "text_delta",
            contentIndex: textIndex,
            delta: chunk,
            partial,
          });
        }
        stream.push({
          type: "text_end",
          contentIndex: textIndex,
          content: fullText,
          partial,
        });
      }

      const toolCalls = turn.toolCalls ?? [];
      for (const tc of toolCalls) {
        const tcIndex = content.length;
        const block: ToolCall = {
          type: "toolCall",
          id: tc.id,
          name: tc.name,
          arguments: tc.arguments,
        };
        content.push(block);
        stream.push({
          type: "toolcall_start",
          contentIndex: tcIndex,
          partial,
        });
        stream.push({
          type: "toolcall_end",
          contentIndex: tcIndex,
          toolCall: block,
          partial,
        });
      }

      const stopReason = toolCalls.length > 0 ? "toolUse" : "stop";
      const finalMsg: AssistantMessage = {
        ...partial,
        stopReason,
      };
      stream.push({
        type: "done",
        reason: stopReason,
        message: finalMsg,
      });
    });

    return stream;
  };

  return { streamFn, capturedContexts };
}
