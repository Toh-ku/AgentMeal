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
  chunkDelayMs?: number;
  toolCalls?: ScriptedToolCall[];
  errorMessage?: string;
  delayMs?: number;
  hang?: boolean;
  failAfterText?: string;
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
    options,
  ) => {
    capturedContexts.push(context);
    const turn =
      typeof turnsOrPlanner === "function"
        ? turnsOrPlanner(context, callIndex)
        : (turnsOrPlanner[callIndex] ?? { text: "好的，已为您处理完成。" });
    callIndex += 1;

    const stream = createAssistantMessageEventStream();
    const signal = options?.signal;
    let settled = false;
    const timers: Array<ReturnType<typeof setTimeout>> = [];

    const cleanupTimers = () => {
      for (const t of timers) {
        clearTimeout(t);
      }
      timers.length = 0;
    };

    const emitAborted = (partial?: AssistantMessage) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      const base: AssistantMessage = partial
        ? { ...partial, stopReason: "aborted", errorMessage: "Request was aborted" }
        : {
            role: "assistant",
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: ZERO_USAGE,
            stopReason: "aborted",
            errorMessage: "Request was aborted",
            timestamp: Date.now(),
          };
      stream.push({ type: "error", reason: "aborted", error: base });
    };

    let currentPartial: AssistantMessage | undefined;
    const onAbort = () => emitAborted(currentPartial);
    if (signal) {
      if (signal.aborted) {
        queueMicrotask(() => emitAborted());
        return stream;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (turn.hang) {
      return stream;
    }

    const finishWith = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      signal?.removeEventListener("abort", onAbort);
      fn();
    };

    const emitTurn = () => {
      if (settled || signal?.aborted) {
        emitAborted(currentPartial);
        return;
      }
      const now = Date.now();
      if (turn.errorMessage && !turn.failAfterText) {
        finishWith(() => {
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
        });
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
      currentPartial = partial;
      stream.push({ type: "start", partial });

      if (turn.failAfterText) {
        finishWith(() => {
          const textIndex = content.length;
          content.push({ type: "text", text: turn.failAfterText! });
          stream.push({
            type: "text_start",
            contentIndex: textIndex,
            partial,
          });
          stream.push({
            type: "text_delta",
            contentIndex: textIndex,
            delta: turn.failAfterText!,
            partial,
          });
          stream.push({
            type: "error",
            reason: "error",
            error: {
              ...partial,
              stopReason: "error",
              errorMessage: turn.errorMessage ?? "mid-stream error",
            },
          });
        });
        return;
      }

      const emitTailAndDone = () => {
        if (settled || signal?.aborted) {
          emitAborted(partial);
          return;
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
        finishWith(() => {
          stream.push({
            type: "done",
            reason: stopReason,
            message: finalMsg,
          });
        });
      };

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

        if (turn.chunkDelayMs && turn.chunkDelayMs > 0) {
          let idx = 0;
          const step = () => {
            if (settled || signal?.aborted) {
              emitAborted(partial);
              return;
            }
            const chunk = chunks[idx];
            if (chunk === undefined) {
              stream.push({
                type: "text_end",
                contentIndex: textIndex,
                content: fullText,
                partial,
              });
              emitTailAndDone();
              return;
            }
            fullText += chunk;
            (content[textIndex] as { type: "text"; text: string }).text =
              fullText;
            stream.push({
              type: "text_delta",
              contentIndex: textIndex,
              delta: chunk,
              partial,
            });
            idx += 1;
            const timer = setTimeout(step, turn.chunkDelayMs);
            timer.unref?.();
            timers.push(timer);
          };
          step();
          return;
        }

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

      emitTailAndDone();
    };

    if (turn.delayMs && turn.delayMs > 0) {
      const timer = setTimeout(emitTurn, turn.delayMs);
      timer.unref?.();
      timers.push(timer);
    } else {
      queueMicrotask(emitTurn);
    }

    return stream;
  };

  return { streamFn, capturedContexts };
}
