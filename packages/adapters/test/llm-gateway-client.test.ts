import http from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { normalizeContext } from "@earendil-works/pi-ai";
import type { Message, WorkingContext } from "@agent-meal/protocol";
import { AppError, runWithTraceContext } from "@agent-meal/core";
import {
  SAMPLE_JPEG_BYTES,
  SAMPLE_PNG_BYTES,
} from "../../../tests/fixtures/receipt-fixtures.js";
import {
  GatewayClient,
  GatewayContextSummarizer,
  GatewayVisionIntakeProvider,
  PiAgentRuntime,
  createDefaultVirtualModel,
  createGatewayStreamFn,
} from "../src/index.js";

interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

describe("llm-gateway-client adapters against local mock gateway HTTP server", () => {
  const INTERNAL_TOKEN = "test-internal-gateway-token-xyz";
  let server: http.Server;
  let gatewayUrl = "";
  let recordedRequests: RecordedRequest[] = [];
  let nextChatHandler: (
    req: RecordedRequest,
    res: http.ServerResponse,
    rawReq: http.IncomingMessage,
  ) => void;
  let nextVisionHandler: (
    req: RecordedRequest,
    res: http.ServerResponse,
  ) => void;
  let nextSummarizeHandler: (
    req: RecordedRequest,
    res: http.ServerResponse,
  ) => void;
  let nextReadyzHandler: (res: http.ServerResponse) => void;

  const readJsonBody = async (req: http.IncomingMessage): Promise<unknown> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString("utf8");
    return text.length > 0 ? JSON.parse(text) : undefined;
  };

  beforeAll(async () => {
    server = http.createServer(async (req, res) => {
      const url = req.url ?? "/";
      if (req.method === "GET" && url === "/readyz") {
        nextReadyzHandler(res);
        return;
      }

      const token = req.headers["x-internal-token"];
      if (token !== INTERNAL_TOKEN) {
        res.writeHead(token ? 403 : 401, {
          "content-type": "application/json",
        });
        res.end(
          JSON.stringify({
            error: {
              code: token ? "FORBIDDEN" : "UNAUTHORIZED",
              message: "Invalid internal token",
              retryable: false,
            },
          }),
        );
        return;
      }

      const body = await readJsonBody(req);
      const record: RecordedRequest = {
        method: req.method ?? "GET",
        url,
        headers: req.headers,
        body,
      };
      recordedRequests.push(record);

      if (req.method === "POST" && url === "/internal/v1/chat/stream") {
        nextChatHandler(record, res, req);
        return;
      }
      if (req.method === "POST" && url === "/internal/v1/vision/extract") {
        nextVisionHandler(record, res);
        return;
      }
      if (req.method === "POST" && url === "/internal/v1/summarize") {
        nextSummarizeHandler(record, res);
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            code: "NOT_FOUND",
            message: "Route not found",
            retryable: false,
          },
        }),
      );
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected numeric port");
    }
    gatewayUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  beforeEach(() => {
    recordedRequests = [];
    nextReadyzHandler = (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          status: "ready",
          checks: { postgres: "ok", redis: "ok" },
        }),
      );
    };
    nextChatHandler = (_req, res) => {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      res.write('event: delta\ndata: {"delta":"你好"}\n\n');
      res.write(
        'event: done\ndata: {"provider":"mock","model":"mock-chat","fallbackUsed":false,"stopReason":"stop","usage":{"inputTokens":10,"outputTokens":2,"cacheReadTokens":0,"totalTokens":12,"ttftMs":5,"durationMs":20,"costUsd":0.0001,"creditsCharged":1}}\n\n',
      );
      res.end();
    };
    nextVisionHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: {
            purchasedAt: "2026-12-25",
            items: [
              {
                rawText: "西红柿 500g",
                name: "西红柿",
                category: "vegetable",
                quantity: 500,
                unit: "g",
                location: "fridge",
                estimatedShelfLifeDays: 5,
                confidence: 0.95,
                isFood: true,
              },
            ],
          },
          provider: "mock",
          model: "mock-vision",
          fallbackUsed: false,
          usage: {
            inputTokens: 100,
            outputTokens: 40,
            cacheReadTokens: 0,
            totalTokens: 140,
            ttftMs: 12,
            durationMs: 45,
            costUsd: 0.002,
            creditsCharged: 20,
          },
        }),
      );
    };
    nextSummarizeHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          result: {
            confirmedDecisions: ["做番茄炒蛋"],
            rejectedOptions: ["麻婆豆腐"],
            mentionedFacts: ["只有20分钟"],
            openQuestions: [],
          },
          provider: "mock",
          model: "mock-chat",
          fallbackUsed: false,
          usage: {
            inputTokens: 80,
            outputTokens: 25,
            cacheReadTokens: 0,
            totalTokens: 105,
            ttftMs: 8,
            durationMs: 30,
            costUsd: 0.0005,
            creditsCharged: 0,
          },
        }),
      );
    };
  });

  it("streams text deltas and tool calls via createGatewayStreamFn and completes a multi-round PiAgentRuntime turn with forwarded headers", async () => {
    let callNum = 0;
    nextChatHandler = (_req, res) => {
      callNum += 1;
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
      });
      if (callNum === 1) {
        // Split multibyte UTF-8 & CRLF across chunks to verify SSE decoder resilience
        const frame =
          'event: delta\r\ndata: {"delta":"我来帮"}\r\n\r\n' +
          'event: delta\r\ndata: {"delta":"你查一下。"}\r\n\r\n' +
          'event: tool_call\r\ndata: {"id":"call_1","name":"inventory_search","arguments":{"query":"鸡蛋"}}\r\n\r\n' +
          'event: done\r\ndata: {"provider":"mock-primary","model":"mock-chat","fallbackUsed":false,"stopReason":"toolUse","usage":{"inputTokens":20,"outputTokens":10,"cacheReadTokens":0,"totalTokens":30,"ttftMs":5,"durationMs":15,"costUsd":0.0002,"creditsCharged":2}}\r\n\r\n';
        const buf = Buffer.from(frame, "utf8");
        res.write(buf.subarray(0, 27));
        res.write(buf.subarray(27, 65));
        res.write(buf.subarray(65));
        res.end();
        return;
      }

      res.write('event: delta\ndata: {"delta":"冰箱里还有 6 个鸡蛋。"}\n\n');
      res.write(
        'event: done\ndata: {"provider":"mock-primary","model":"mock-chat","fallbackUsed":false,"stopReason":"stop","usage":{"inputTokens":40,"outputTokens":12,"cacheReadTokens":10,"totalTokens":52,"ttftMs":4,"durationMs":18,"costUsd":0.0003,"creditsCharged":3}}\n\n',
      );
      res.end();
    };

    const client = new GatewayClient({
      gatewayUrl,
      internalToken: INTERNAL_TOKEN,
    });
    const streamFn = createGatewayStreamFn(client, () => ({
      correlationId: "run_123",
      userId: "usr_42",
    }));

    const runtime = new PiAgentRuntime({ streamFn });
    const deltas: string[] = [];

    const output = await runWithTraceContext(
      {
        traceId: "trace-abc",
        requestId: "req-outer",
        userId: "usr_42",
        service: "worker-agent",
      },
      () =>
        runtime.runTurn({
          conversationId: "conv_gw_1",
          systemPrompt: "你是厨房助手",
          historyMessages: [],
          userMessage: {
            id: "msg_1",
            conversationId: "conv_gw_1",
            role: "user",
            content: "看看冰箱里还有没有鸡蛋",
            toolName: null,
            toolCallId: null,
            metadata: null,
            createdAt: "2026-12-25T08:00:00.000Z",
          },
          tools: [
            {
              name: "inventory_search",
              description: "搜索库存",
              permissionLevel: "read",
              execute: () => ({
                content: {
                  items: [{ id: "inv_1", name: "鸡蛋", quantity: 6, unit: "个" }],
                  total: 1,
                },
              }),
            },
          ],
          maxToolRounds: 4,
          allergens: [],
          onEvent: (evt) => {
            if (evt.type === "text_delta") {
              deltas.push(evt.delta);
            }
          },
        }),
    );

    expect(output.toolMessages).toHaveLength(1);
    expect(output.toolMessages[0]?.toolName).toBe("inventory_search");
    expect(output.assistantText).toContain("冰箱里还有 6 个鸡蛋。");
    expect(deltas.join("")).toContain("我来帮你查一下。");
    expect(deltas.join("")).toContain("冰箱里还有 6 个鸡蛋。");

    expect(recordedRequests).toHaveLength(2);
    const req1 = recordedRequests[0]!;
    const req2 = recordedRequests[1]!;

    expect(req1.headers["x-internal-token"]).toBe(INTERNAL_TOKEN);
    expect(req1.headers["x-trace-id"]).toBe("trace-abc");
    expect(req1.headers["x-correlation-id"]).toBe("run_123");
    expect(req1.headers["x-user-id"]).toBe("usr_42");
    expect(typeof req1.headers["x-request-id"]).toBe("string");
    expect(typeof req2.headers["x-request-id"]).toBe("string");
    expect(req1.headers["x-request-id"]).not.toBe(req2.headers["x-request-id"]);

    const body1 = req1.body as {
      tools?: Array<{ name: string }>;
      messages: unknown[];
    };
    expect(body1.tools?.map((t) => t.name)).toEqual(["inventory_search"]);
    expect(body1.messages.length).toBeGreaterThanOrEqual(2);
  });

  it("handles SSE error events, HTTP error responses, and AbortSignal cancellation cleanly on StreamFn", async () => {
    const client = new GatewayClient({
      gatewayUrl,
      internalToken: INTERNAL_TOKEN,
    });
    const streamFn = createGatewayStreamFn(client);
    const model = createDefaultVirtualModel("chat");
    const context = normalizeContext({
      systemPrompt: "test",
      messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
    });

    // 1. SSE error event after partial delta
    nextChatHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('event: delta\ndata: {"delta":"partial"}\n\n');
      res.write(
        'event: error\ndata: {"code":"RATE_LIMITED","message":"Upstream 429","retryable":true,"statusCode":429}\n\n',
      );
      res.end();
    };
    const streamErr = await streamFn(model, context);
    const errMsg = await streamErr.result();
    expect(errMsg.stopReason).toBe("error");
    expect(errMsg.errorMessage).toContain("Upstream 429");

    // 2. Non-2xx HTTP response (401 with bad token)
    const badTokenClient = new GatewayClient({
      gatewayUrl,
      internalToken: "wrong-token",
    });
    const badStreamFn = createGatewayStreamFn(badTokenClient);
    const badStream = await badStreamFn(model, context);
    const badMsg = await badStream.result();
    expect(badMsg.stopReason).toBe("error");
    expect(badMsg.errorMessage).toContain("Invalid internal token");

    // 3. AbortSignal propagation cancels active SSE request
    let serverSawClose = false;
    nextChatHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('event: delta\ndata: {"delta":"开始..."}\n\n');
      res.on("close", () => {
        if (!res.writableEnded) {
          serverSawClose = true;
          res.end();
        }
      });
    };
    const controller = new AbortController();
    const abortStream = await streamFn(model, context, {
      signal: controller.signal,
    });
    await new Promise((r) => setTimeout(r, 30));
    controller.abort();
    const abortedMsg = await abortStream.result();
    expect(abortedMsg.stopReason).toBe("aborted");
    await new Promise((r) => setTimeout(r, 50));
    expect(serverSawClose).toBe(true);
  });

  it("calls GatewayVisionIntakeProvider with forwarded headers and returns extracted receipt JSON", async () => {
    const client = new GatewayClient({
      gatewayUrl,
      internalToken: INTERNAL_TOKEN,
    });
    const vision = new GatewayVisionIntakeProvider(client, {
      getMetadata: () => ({
        traceId: "trace-vision-1",
        correlationId: "job_777",
        userId: "usr_9",
      }),
    });

    const extracted = (await vision.extractReceipt({
      bytes: SAMPLE_JPEG_BYTES,
      mimeType: "image/jpeg",
      images: [
        { bytes: SAMPLE_JPEG_BYTES, mimeType: "image/jpeg" },
        { bytes: SAMPLE_PNG_BYTES, mimeType: "image/png" },
      ],
      sourceType: "receipt_photo",
    })) as { items: Array<{ name: string }> };

    expect(extracted.items[0]?.name).toBe("西红柿");
    expect(recordedRequests).toHaveLength(1);
    const req = recordedRequests[0]!;
    expect(req.url).toBe("/internal/v1/vision/extract");
    expect(req.headers["x-internal-token"]).toBe(INTERNAL_TOKEN);
    expect(req.headers["x-trace-id"]).toBe("trace-vision-1");
    expect(req.headers["x-correlation-id"]).toBe("job_777");
    expect(req.headers["x-user-id"]).toBe("usr_9");
    expect(typeof req.headers["x-request-id"]).toBe("string");

    const body = req.body as {
      images: Array<{ mimeType: string }>;
      sourceType: string;
    };
    expect(body.images).toHaveLength(2);
    expect(body.sourceType).toBe("receipt_photo");

    // Propagates AppError on upstream failure
    nextVisionHandler = (_req, res) => {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            code: "VLM_EXTRACTION_FAILED",
            message: "Upstream VLM failed",
            retryable: true,
          },
        }),
      );
    };
    await expect(
      vision.extractReceipt({
        bytes: SAMPLE_JPEG_BYTES,
        mimeType: "image/jpeg",
        sourceType: "receipt_photo",
      }),
    ).rejects.toMatchObject({
      code: "VLM_EXTRACTION_FAILED",
      statusCode: 502,
      retryable: true,
    });
  });

  it("calls GatewayContextSummarizer, redacts sensitive transcript text, and parses summary schema", async () => {
    const client = new GatewayClient({
      gatewayUrl,
      internalToken: INTERNAL_TOKEN,
    });
    const summarizer = new GatewayContextSummarizer(client, {
      getMetadata: () => ({
        traceId: "trace-sum-1",
        correlationId: "outbox_55",
        userId: "usr_88",
      }),
    });

    const workingContext: WorkingContext = {
      conversationId: "conv_sum",
      mealSlot: "dinner",
      servings: 2,
      maxPrepMinutes: 20,
      cravings: ["清淡"],
      exclusions: ["辣"],
      prioritizeIngredients: ["西红柿"],
      candidates: [],
      updatedAt: "2026-12-25T08:00:00.000Z",
    };
    const messages: Message[] = [
      {
        id: "m1",
        conversationId: "conv_sum",
        role: "user",
        content: "只有20分钟，sk-secret-token-should-be-redacted",
        toolName: null,
        toolCallId: null,
        metadata: null,
        createdAt: "2026-12-25T08:00:00.000Z",
      },
    ];

    const summary = await summarizer.summarize({
      previousSummary: null,
      messagesToCompact: messages,
      workingContext,
    });

    expect(summary.confirmedDecisions).toEqual(["做番茄炒蛋"]);
    expect(summary.rejectedOptions).toEqual(["麻婆豆腐"]);
    expect(recordedRequests).toHaveLength(1);
    const req = recordedRequests[0]!;
    expect(req.headers["x-trace-id"]).toBe("trace-sum-1");
    expect(req.headers["x-correlation-id"]).toBe("outbox_55");
    expect(req.headers["x-user-id"]).toBe("usr_88");
    const serializedBody = JSON.stringify(req.body);
    expect(serializedBody).not.toContain("sk-secret-token-should-be-redacted");
    expect(serializedBody).toContain("«redacted»");
  });

  it("checks Gateway readiness via GET /readyz and reports healthy, not_ready, and unreachable states", async () => {
    const client = new GatewayClient({
      gatewayUrl,
      internalToken: INTERNAL_TOKEN,
    });

    expect(await client.checkReady()).toEqual({
      ok: true,
      status: "ready",
      checks: { postgres: "ok", redis: "ok" },
    });

    nextReadyzHandler = (res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: false,
          status: "not_ready",
          checks: { postgres: "ok", redis: "error" },
        }),
      );
    };

    expect(await client.checkReady()).toEqual({
      ok: false,
      status: "not_ready",
      checks: { postgres: "ok", redis: "error" },
    });

    const unreachableClient = new GatewayClient({
      gatewayUrl: "http://127.0.0.1:1",
      internalToken: INTERNAL_TOKEN,
      timeoutMs: 300,
    });
    const unreachable = await unreachableClient.checkReady({ timeoutMs: 300 });
    expect(unreachable).toEqual({
      ok: false,
      status: "unreachable",
    });
  });

  it("throws 504 MODEL_TIMEOUT AppError when non-streaming Gateway request exceeds timeoutMs", async () => {
    nextSummarizeHandler = () => {
      // intentionally hang
    };

    const client = new GatewayClient({
      gatewayUrl,
      internalToken: INTERNAL_TOKEN,
      summarizeTimeoutMs: 50,
    });

    let caught: unknown;
    try {
      await client.summarize({ userPrompt: "hello" });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe("MODEL_TIMEOUT");
    expect((caught as AppError).statusCode).toBe(504);
  });

  it("resolves default timeouts from AGENTMEAL_*_TIMEOUT_MS env vars when config overrides are omitted", async () => {
    const prevChat = process.env.AGENTMEAL_CHAT_TIMEOUT_MS;
    const prevVision = process.env.AGENTMEAL_VISION_TIMEOUT_MS;
    const prevSum = process.env.AGENTMEAL_SUMMARIZER_TIMEOUT_MS;

    process.env.AGENTMEAL_CHAT_TIMEOUT_MS = "40";
    process.env.AGENTMEAL_VISION_TIMEOUT_MS = "45";
    process.env.AGENTMEAL_SUMMARIZER_TIMEOUT_MS = "50";

    try {
      const client = new GatewayClient({
        gatewayUrl,
        internalToken: INTERNAL_TOKEN,
      });

      nextChatHandler = () => {
        // intentionally hang
      };
      nextVisionHandler = () => {
        // intentionally hang
      };
      nextSummarizeHandler = () => {
        // intentionally hang
      };

      const chatIter = client.streamChat({
        messages: [{ role: "user", content: "hi" }],
      });
      await expect(chatIter.next()).rejects.toMatchObject({
        code: "MODEL_TIMEOUT",
        statusCode: 504,
      });

      await expect(
        client.extractVision({
          images: [{ data: "AA==", mimeType: "image/jpeg" }],
          sourceType: "receipt_photo",
        }),
      ).rejects.toMatchObject({
        code: "VLM_TIMEOUT",
        statusCode: 504,
      });

      await expect(
        client.summarize({ userPrompt: "hello" }),
      ).rejects.toMatchObject({
        code: "MODEL_TIMEOUT",
        statusCode: 504,
      });
    } finally {
      if (prevChat === undefined) delete process.env.AGENTMEAL_CHAT_TIMEOUT_MS;
      else process.env.AGENTMEAL_CHAT_TIMEOUT_MS = prevChat;
      if (prevVision === undefined) delete process.env.AGENTMEAL_VISION_TIMEOUT_MS;
      else process.env.AGENTMEAL_VISION_TIMEOUT_MS = prevVision;
      if (prevSum === undefined) delete process.env.AGENTMEAL_SUMMARIZER_TIMEOUT_MS;
      else process.env.AGENTMEAL_SUMMARIZER_TIMEOUT_MS = prevSum;
    }
  });
});
