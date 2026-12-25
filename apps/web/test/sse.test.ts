import { describe, expect, it } from "vitest";
import { ReceiptJobSseParser, SseStreamParser } from "../src/lib/sse.js";

describe("SseStreamParser", () => {
  it("reconstructs split JSON frames and multi-byte UTF-8 Chinese characters across chunks", () => {
    const parser = new SseStreamParser();
    const encoder = new TextEncoder();

    const frame =
      'event: text_delta\r\ndata: {"type":"text_delta","delta":"今晚推荐番茄炒蛋"}\r\n\r\n';
    const bytes = encoder.encode(frame);

    // Deliberately split right in the middle of a 3-byte UTF-8 Chinese character
    const splitA = bytes.slice(0, 46);
    const splitB = bytes.slice(46, 52);
    const splitC = bytes.slice(52);

    const r1 = parser.push(splitA);
    const r2 = parser.push(splitB);
    const r3 = parser.push(splitC);
    const r4 = parser.flush();

    const allEvents = [...r1.events, ...r2.events, ...r3.events, ...r4.events];
    expect(allEvents).toEqual([
      { type: "text_delta", delta: "今晚推荐番茄炒蛋" },
    ]);
    expect([...r1.errors, ...r2.errors, ...r3.errors, ...r4.errors]).toEqual([]);
  });

  it("parses back-to-back tool, pending action, done, and error events in one chunk", () => {
    const parser = new SseStreamParser();
    const now = "2026-12-06T10:00:00.000Z";
    const workingContext = {
      conversationId: "conv_1",
      mealSlot: "dinner",
      servings: 2,
      maxPrepMinutes: 20,
      cravings: ["清淡"],
      exclusions: ["辣"],
      prioritizeIngredients: ["番茄"],
      candidates: [],
      updatedAt: now,
    };
    const pendingAction = {
      id: "pa_1",
      conversationId: "conv_1",
      actionType: "inventory_consume",
      status: "pending",
      title: "扣减番茄 2 个",
      payload: { items: [{ itemId: "item_1", deltaQty: 2, reason: "番茄炒蛋" }] },
      result: null,
      createdAt: now,
      expiresAt: "2026-12-07T10:00:00.000Z",
      decidedAt: null,
    };

    const payload = [
      ": keepalive comment",
      "",
      'event: tool_start',
      'data: {"type":"tool_start","toolCallId":"tc_1","toolName":"inventory_list_expiring"}',
      "",
      'event: tool_end',
      'data: {"type":"tool_end","toolCallId":"tc_1","toolName":"inventory_list_expiring","isError":false}',
      "",
      'event: pending_action_created',
      `data: ${JSON.stringify({ type: "pending_action_created", pendingAction })}`,
      "",
      'event: done',
      `data: ${JSON.stringify({
        type: "done",
        conversationId: "conv_1",
        assistantMessageId: "msg_1",
        content: "已为你推荐番茄炒蛋。",
        pendingActions: [pendingAction],
        workingContext,
      })}`,
      "",
      'event: error',
      'data: {"type":"error","code":"VLM_TIMEOUT","message":"请求超时","retryable":true}',
      "",
    ].join("\n");

    const res = parser.push(payload);
    const tail = parser.flush();
    const events = [...res.events, ...tail.events];

    expect(res.errors).toEqual([]);
    expect(events.map((e) => e.type)).toEqual([
      "tool_start",
      "tool_end",
      "pending_action_created",
      "done",
      "error",
    ]);
  });

  it("reports malformed JSON or schema violations safely without crashing", () => {
    const parser = new SseStreamParser();
    const res = parser.push(
      'data: {broken json\n\ndata: {"type":"unknown_event"}\n\ndata: {"type":"text_delta","delta":"ok"}\n\n',
    );
    expect(res.errors).toHaveLength(2);
    expect(res.events).toEqual([{ type: "text_delta", delta: "ok" }]);
  });

  it("extracts monotonic SSE frame ids and parses cancelled events", () => {
    const parser = new SseStreamParser();
    const now = "2026-12-22T10:00:00.000Z";
    const workingContext = {
      conversationId: "conv_1",
      mealSlot: "dinner",
      servings: 2,
      maxPrepMinutes: null,
      cravings: [],
      exclusions: [],
      prioritizeIngredients: [],
      candidates: [],
      updatedAt: now,
    };
    const payload = [
      "id: 7",
      "event: text_delta",
      'data: {"type":"text_delta","delta":"番茄"}',
      "",
      "id: 8",
      "event: cancelled",
      `data: ${JSON.stringify({
        type: "cancelled",
        conversationId: "conv_1",
        assistantMessageId: "msg_partial_1",
        content: "番茄",
        pendingActions: [],
        workingContext,
      })}`,
      "",
    ].join("\n");

    const res = parser.push(payload);
    const tail = parser.flush();
    const frames = [...res.frames, ...tail.frames];

    expect(res.errors).toEqual([]);
    expect(frames.map((f) => [f.id, f.event.type])).toEqual([
      [7, "text_delta"],
      [8, "cancelled"],
    ]);
  });
});

describe("ReceiptJobSseParser", () => {
  it("parses job_status, operator_progress, job_completed and job_failed frames across split UTF-8 chunks", () => {
    const parser = new ReceiptJobSseParser();
    const encoder = new TextEncoder();

    const payload = [
      ": keepalive",
      "",
      "event: job_status",
      'data: {"type":"job_status","jobId":"job_1","status":"processing","stage":"pre_process","operator":"ReceiptImageCheckOp"}',
      "",
      "event: operator_progress",
      'data: {"type":"operator_progress","jobId":"job_1","stage":"extract","operator":"VisionExtractOp","status":"ok","note":"已提取 3 条明细"}',
      "",
      "event: job_completed",
      'data: {"type":"job_completed","jobId":"job_1","draftId":"draft_1","cacheHit":false}',
      "",
    ].join("\n");

    const bytes = encoder.encode(payload);
    const mid = Math.floor(bytes.length / 2);
    const r1 = parser.push(bytes.slice(0, mid));
    const r2 = parser.push(bytes.slice(mid));
    const r3 = parser.flush();

    const events = [...r1.events, ...r2.events, ...r3.events];
    expect([...r1.errors, ...r2.errors, ...r3.errors]).toEqual([]);
    expect(events).toEqual([
      {
        type: "job_status",
        jobId: "job_1",
        status: "processing",
        stage: "pre_process",
        operator: "ReceiptImageCheckOp",
      },
      {
        type: "operator_progress",
        jobId: "job_1",
        stage: "extract",
        operator: "VisionExtractOp",
        status: "ok",
        note: "已提取 3 条明细",
      },
      {
        type: "job_completed",
        jobId: "job_1",
        draftId: "draft_1",
        cacheHit: false,
      },
    ]);
  });

  it("parses job_failed events and rejects malformed frames safely", () => {
    const parser = new ReceiptJobSseParser();
    const res = parser.push(
      [
        'data: {"type":"unknown"}',
        "",
        'data: {"type":"job_failed","jobId":"job_2","code":"INSUFFICIENT_CREDITS","message":"额度不足","retryable":false}',
        "",
        "",
      ].join("\n"),
    );
    expect(res.errors).toHaveLength(1);
    expect(res.events).toEqual([
      {
        type: "job_failed",
        jobId: "job_2",
        code: "INSUFFICIENT_CREDITS",
        message: "额度不足",
        retryable: false,
      },
    ]);
  });
});
