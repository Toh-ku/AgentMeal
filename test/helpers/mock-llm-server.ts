import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Socket } from "node:net";

export interface MockToolCallSpec {
  id: string;
  name: string;
  arguments: Record<string, unknown> | string;
  /** Optional chunk size for streaming tool call arguments */
  argChunkSize?: number;
}

export interface MockUsageSpec {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
}

export interface MockLlmResponseSpec {
  /** Full text response (for non-streaming or single-chunk streaming) */
  text?: string;
  /** Chunked text deltas for SSE streaming */
  textChunks?: string[];
  /** Delay between SSE chunks in ms */
  chunkDelayMs?: number;
  /** Scripted tool calls */
  toolCalls?: MockToolCallSpec[];
  /** Convenience object serialized to JSON string as assistant content */
  json?: unknown;
  /** Embeddings vectors for /v1/embeddings */
  embeddings?: number[][];
  /** Model name echoed in response */
  model?: string;
  /** Finish reason override */
  finishReason?: "stop" | "tool_calls" | "length";
  /** Explicit usage object */
  usage?: MockUsageSpec;
  /** When true, omits usage block completely to test gateway token estimation fallback */
  omitUsage?: boolean;
  /** Artificial delay before sending headers/first chunk */
  delayMs?: number;
}

export interface MockLlmFaultSpec {
  /** HTTP error status (e.g., 429, 500, 502, 503) */
  statusCode?: number;
  /** Optional JSON error body or string */
  body?: unknown;
  /** Extra HTTP response headers (e.g. Retry-After) */
  headers?: Record<string, string>;
  /** Artificial delay before sending response (ms) */
  delayMs?: number;
  /** Hang forever until client aborts or server closes */
  hang?: boolean;
  /** Number of requests this fault applies to (default: unlimited until cleared) */
  remainingCount?: number;
}

export interface RecordedMockLlmRequest {
  provider: string;
  endpoint: "chat/completions" | "embeddings";
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
  receivedAt: string;
}

interface ProviderState {
  queue: MockLlmResponseSpec[];
  fault: MockLlmFaultSpec | null;
  defaultResponse: MockLlmResponseSpec | null;
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function writeJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  res.end(payload);
}

function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class MockLlmServer {
  private server: http.Server | null = null;
  private readonly sockets = new Set<Socket>();
  private readonly providers = new Map<string, ProviderState>();
  private readonly requests: RecordedMockLlmRequest[] = [];

  get baseUrl(): string {
    if (!this.server) {
      throw new Error("MockLlmServer is not started");
    }
    const addr = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${addr.port}`;
  }

  providerBaseUrl(provider: string = "primary"): string {
    return `${this.baseUrl}/${provider}/v1`;
  }

  private getProviderState(provider: string): ProviderState {
    let state = this.providers.get(provider);
    if (!state) {
      state = { queue: [], fault: null, defaultResponse: null };
      this.providers.set(provider, state);
    }
    return state;
  }

  queueResponse(provider: string, spec: MockLlmResponseSpec): this {
    this.getProviderState(provider).queue.push(spec);
    return this;
  }

  queueResponses(provider: string, specs: MockLlmResponseSpec[]): this {
    const state = this.getProviderState(provider);
    state.queue.push(...specs);
    return this;
  }

  setDefaultResponse(provider: string, spec: MockLlmResponseSpec | null): this {
    this.getProviderState(provider).defaultResponse = spec;
    return this;
  }

  injectFault(provider: string, fault: MockLlmFaultSpec | null): this {
    this.getProviderState(provider).fault = fault ? { ...fault } : null;
    return this;
  }

  clearFault(provider: string): this {
    this.getProviderState(provider).fault = null;
    return this;
  }

  reset(): void {
    this.providers.clear();
    this.requests.length = 0;
  }

  getRequests(provider?: string): RecordedMockLlmRequest[] {
    if (!provider) return [...this.requests];
    return this.requests.filter((r) => r.provider === provider);
  }

  clearRequests(): void {
    this.requests.length = 0;
  }

  async start(port: number = 0): Promise<string> {
    if (this.server) {
      return this.baseUrl;
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    this.server = server;
    return this.baseUrl;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;

    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";

    if (url.pathname === "/healthz") {
      writeJson(res, 200, { ok: true });
      return;
    }

    if (url.pathname.startsWith("/_control/")) {
      await this.handleControlRoute(method, url.pathname, req, res);
      return;
    }

    const parsedRoute = this.parseProviderRoute(url.pathname);
    if (!parsedRoute || method !== "POST") {
      writeJson(res, 404, { error: { message: `Not found: ${method} ${url.pathname}` } });
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch {
      writeJson(res, 400, { error: { message: "Invalid JSON request body" } });
      return;
    }

    this.requests.push({
      provider: parsedRoute.provider,
      endpoint: parsedRoute.endpoint,
      method,
      path: url.pathname,
      headers: { ...req.headers },
      body,
      receivedAt: new Date().toISOString(),
    });

    const abortController = new AbortController();
    req.on("close", () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    const state = this.getProviderState(parsedRoute.provider);
    const fault = state.fault;
    if (fault) {
      if (fault.remainingCount !== undefined) {
        fault.remainingCount -= 1;
        if (fault.remainingCount <= 0) {
          state.fault = null;
        }
      }

      if (fault.hang) {
        await new Promise<void>((resolve) => {
          if (abortController.signal.aborted) {
            resolve();
            return;
          }
          abortController.signal.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
        return;
      }

      if (fault.delayMs && fault.delayMs > 0) {
        const ok = await sleep(fault.delayMs, abortController.signal);
        if (!ok) return;
      }

      if (fault.statusCode && fault.statusCode >= 400) {
        const errBody = fault.body ?? {
          error: {
            message: `Injected upstream error ${fault.statusCode} for ${parsedRoute.provider}`,
            type: "mock_fault",
            code: String(fault.statusCode),
          },
        };
        writeJson(res, fault.statusCode, errBody, fault.headers);
        return;
      }
    }

    const spec =
      state.queue.shift() ??
      state.defaultResponse ?? {
        text: `Mock response from ${parsedRoute.provider}`,
      };

    if (spec.delayMs && spec.delayMs > 0) {
      const ok = await sleep(spec.delayMs, abortController.signal);
      if (!ok) return;
    }

    if (abortController.signal.aborted) return;

    if (parsedRoute.endpoint === "embeddings") {
      this.sendEmbeddingsResponse(res, body, parsedRoute.provider, spec);
      return;
    }

    const streamRequested = body.stream === true;
    if (streamRequested) {
      await this.sendChatStreamResponse(
        res,
        body,
        parsedRoute.provider,
        spec,
        abortController.signal,
      );
    } else {
      this.sendChatJsonResponse(res, body, parsedRoute.provider, spec);
    }
  }

  private async handleControlRoute(
    method: string,
    pathname: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (method === "GET" && pathname === "/_control/requests") {
      writeJson(res, 200, { requests: this.getRequests() });
      return;
    }

    if (method === "POST" && pathname === "/_control/reset") {
      this.reset();
      writeJson(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && pathname === "/_control/queue") {
      const body = await readJsonBody(req);
      const provider = typeof body.provider === "string" ? body.provider : "primary";
      if (Array.isArray(body.responses)) {
        this.queueResponses(provider, body.responses as MockLlmResponseSpec[]);
      } else if (body.response && typeof body.response === "object") {
        this.queueResponse(provider, body.response as MockLlmResponseSpec);
      }
      writeJson(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && pathname === "/_control/fault") {
      const body = await readJsonBody(req);
      const provider = typeof body.provider === "string" ? body.provider : "primary";
      const fault = (body.fault ?? null) as MockLlmFaultSpec | null;
      this.injectFault(provider, fault);
      writeJson(res, 200, { ok: true });
      return;
    }

    writeJson(res, 404, { error: { message: `Unknown control route: ${pathname}` } });
  }

  private parseProviderRoute(pathname: string): {
    provider: string;
    endpoint: "chat/completions" | "embeddings";
  } | null {
    if (pathname === "/v1/chat/completions") {
      return { provider: "primary", endpoint: "chat/completions" };
    }
    if (pathname === "/v1/embeddings") {
      return { provider: "primary", endpoint: "embeddings" };
    }
    const match = pathname.match(/^\/([a-zA-Z0-9_-]+)\/v1\/(chat\/completions|embeddings)$/);
    if (!match) return null;
    return {
      provider: match[1]!,
      endpoint: match[2] as "chat/completions" | "embeddings",
    };
  }

  private resolveResponseText(spec: MockLlmResponseSpec): string {
    if (spec.json !== undefined) {
      return JSON.stringify(spec.json);
    }
    if (spec.text !== undefined) {
      return spec.text;
    }
    if (spec.textChunks && spec.textChunks.length > 0) {
      return spec.textChunks.join("");
    }
    return "";
  }

  private resolveUsage(spec: MockLlmResponseSpec, text: string): MockUsageSpec | undefined {
    if (spec.omitUsage) return undefined;
    if (spec.usage) {
      return {
        prompt_tokens: spec.usage.prompt_tokens,
        completion_tokens: spec.usage.completion_tokens,
        total_tokens:
          spec.usage.total_tokens ??
          spec.usage.prompt_tokens + spec.usage.completion_tokens,
        ...(spec.usage.prompt_tokens_details
          ? { prompt_tokens_details: spec.usage.prompt_tokens_details }
          : {}),
      };
    }
    const completionTokens = Math.max(1, Math.ceil(text.length / 3));
    return {
      prompt_tokens: 120,
      completion_tokens: completionTokens,
      total_tokens: 120 + completionTokens,
      prompt_tokens_details: { cached_tokens: 0 },
    };
  }

  private sendEmbeddingsResponse(
    res: http.ServerResponse,
    body: Record<string, unknown>,
    provider: string,
    spec: MockLlmResponseSpec,
  ): void {
    const model =
      spec.model ??
      (typeof body.model === "string" ? body.model : `${provider}-embedding`);
    const inputs = Array.isArray(body.input)
      ? body.input
      : [typeof body.input === "string" ? body.input : ""];
    const vectors =
      spec.embeddings ??
      inputs.map((_, idx) => [0.1 + idx * 0.01, 0.2, 0.3, 0.4]);

    const usage = spec.omitUsage
      ? undefined
      : (spec.usage ?? {
          prompt_tokens: inputs.reduce(
            (sum, item) => sum + Math.max(1, String(item).length),
            0,
          ),
          completion_tokens: 0,
          total_tokens: inputs.reduce(
            (sum, item) => sum + Math.max(1, String(item).length),
            0,
          ),
        });

    writeJson(res, 200, {
      object: "list",
      model,
      data: vectors.map((embedding, index) => ({
        object: "embedding",
        index,
        embedding,
      })),
      ...(usage ? { usage } : {}),
    });
  }

  private sendChatJsonResponse(
    res: http.ServerResponse,
    body: Record<string, unknown>,
    provider: string,
    spec: MockLlmResponseSpec,
  ): void {
    const model =
      spec.model ?? (typeof body.model === "string" ? body.model : `${provider}-model`);
    const text = this.resolveResponseText(spec);
    const toolCalls = spec.toolCalls?.map((tc) => ({
      id: tc.id,
      type: "function" as const,
      function: {
        name: tc.name,
        arguments:
          typeof tc.arguments === "string"
            ? tc.arguments
            : JSON.stringify(tc.arguments),
      },
    }));

    const finishReason =
      spec.finishReason ?? (toolCalls && toolCalls.length > 0 ? "tool_calls" : "stop");
    const usage = this.resolveUsage(spec, text);

    writeJson(res, 200, {
      id: `chatcmpl_${Date.now()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: toolCalls && toolCalls.length > 0 && !text ? null : text,
            ...(toolCalls && toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: finishReason,
        },
      ],
      ...(usage ? { usage } : {}),
    });
  }

  private async sendChatStreamResponse(
    res: http.ServerResponse,
    body: Record<string, unknown>,
    provider: string,
    spec: MockLlmResponseSpec,
    signal: AbortSignal,
  ): Promise<void> {
    const model =
      spec.model ?? (typeof body.model === "string" ? body.model : `${provider}-model`);
    const id = `chatcmpl_${Date.now()}`;
    const created = Math.floor(Date.now() / 1000);

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    const writeChunk = (payload: unknown) => {
      if (signal.aborted || res.writableEnded) return;
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    const textChunks =
      spec.textChunks && spec.textChunks.length > 0
        ? spec.textChunks
        : spec.json !== undefined
          ? [JSON.stringify(spec.json)]
          : spec.text !== undefined
            ? [spec.text]
            : [];

    for (const chunk of textChunks) {
      if (signal.aborted) return;
      writeChunk({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: chunk },
            finish_reason: null,
          },
        ],
      });
      if (spec.chunkDelayMs && spec.chunkDelayMs > 0) {
        const ok = await sleep(spec.chunkDelayMs, signal);
        if (!ok) return;
      }
    }

    if (spec.toolCalls && spec.toolCalls.length > 0) {
      for (let tcIndex = 0; tcIndex < spec.toolCalls.length; tcIndex += 1) {
        const tc = spec.toolCalls[tcIndex]!;
        const argsStr =
          typeof tc.arguments === "string"
            ? tc.arguments
            : JSON.stringify(tc.arguments);
        const chunkSize = tc.argChunkSize && tc.argChunkSize > 0
          ? tc.argChunkSize
          : Math.max(1, argsStr.length);

        const firstPart = argsStr.slice(0, chunkSize);
        writeChunk({
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: tcIndex,
                    id: tc.id,
                    type: "function",
                    function: {
                      name: tc.name,
                      arguments: firstPart,
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });

        for (let offset = chunkSize; offset < argsStr.length; offset += chunkSize) {
          if (spec.chunkDelayMs && spec.chunkDelayMs > 0) {
            const ok = await sleep(spec.chunkDelayMs, signal);
            if (!ok) return;
          }
          if (signal.aborted) return;
          writeChunk({
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: tcIndex,
                      function: {
                        arguments: argsStr.slice(offset, offset + chunkSize),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          });
        }
      }
    }

    if (signal.aborted) return;

    const finishReason =
      spec.finishReason ??
      (spec.toolCalls && spec.toolCalls.length > 0 ? "tool_calls" : "stop");

    writeChunk({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: finishReason,
        },
      ],
    });

    const fullText = textChunks.join("");
    const usage = this.resolveUsage(spec, fullText);
    if (usage) {
      writeChunk({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [],
        usage,
      });
    }

    if (!signal.aborted && !res.writableEnded) {
      res.write("data: [DONE]\n\n");
      res.end();
    }
  }
}
