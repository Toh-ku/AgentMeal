import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { LogSink } from "@agent-meal/core";
import { StdoutJsonLogSink } from "@agent-meal/core";
import {
  GatewayClient,
  HttpWebhookSender,
  KafkaEventBus,
  MinioObjectStorage,
  PgControlRepository,
  PgCreditRepository,
  PgLlmUsageLedgerRepository,
  PgOutboxRepository,
  PgReceiptJobRepository,
  PgTransactionManager,
  RedisDistributedLock,
  RedisEmailVerificationStore,
  RedisIdempotencyStore,
  RedisPubSub,
  RedisSessionCache,
  RedisSlidingWindowRateLimiter,
  ResendEmailSender,
  SecretEnvelopeCipher,
  createPgPools,
  createPgTenantRepositories,
  createRedisClient,
  pingRedis,
  runPgMigrations,
  type PgPools,
} from "@agent-meal/adapters";
import {
  ProviderPool,
  SlidingWindowCircuitBreaker,
  createLlmGatewayApp,
  type GatewayProviderConfig,
} from "@agent-meal/llm-gateway";
import {
  createRedisConversationRunStore,
  createServerApp,
  startHttpServer,
} from "@agent-meal/server";
import { createWorkerAgent } from "@agent-meal/worker-agent";
import { createWorkerAsync } from "@agent-meal/worker-async";
import { createWorkerReceipt } from "@agent-meal/worker-receipt";
import {
  MockLlmServer,
  type MockLlmResponseSpec,
} from "../../../test/helpers/mock-llm-server.js";
import { SANITIZED_SUPERMARKET_RECEIPT_FIXTURE } from "../../../tests/fixtures/receipt-fixtures.js";
import { countToolResultsAfterLastUser } from "./sse.js";

const E2E_SECRETS_MASTER_KEY =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const E2E_INTERNAL_TOKEN = "e2e-web-internal-token-2026";

const E2E_S3_ENDPOINT = process.env.S3_ENDPOINT ?? "http://localhost:9000";
const E2E_S3_ACCESS_KEY = process.env.S3_ACCESS_KEY ?? "agentmeal";
const E2E_S3_SECRET_KEY = process.env.S3_SECRET_KEY ?? "agentmeal_minio_dev";
const E2E_S3_BUCKET = process.env.S3_BUCKET ?? "agentmeal-receipts";

const E2E_KAFKA_BROKERS = (process.env.KAFKA_BROKERS ?? "localhost:9094")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const E2E_REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";

const KNOWN_WEB_E2E_USERNAMES = [
  "e2e_admin",
  "boss_admin",
  "alice_e2e",
  "verified_e2e",
  "guide_admin",
  "newbie_e2e",
];

const MULTI_IMAGE_RECEIPT_FIXTURE = {
  purchasedAt: new Date().toISOString(),
  items: [
    ...SANITIZED_SUPERMARKET_RECEIPT_FIXTURE.items.slice(0, 2),
    {
      rawText: "精品猪排骨 600g",
      name: "猪排骨",
      category: "meat",
      quantity: 600,
      unit: "g",
      location: "freezer" as const,
      estimatedShelfLifeDays: 30,
      confidence: 0.94,
      isFood: true,
    },
    SANITIZED_SUPERMARKET_RECEIPT_FIXTURE.items[2]!,
  ],
};

function extractLatestUserText(
  messages: ReadonlyArray<{ role?: string; content?: unknown }>,
): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role !== "user") continue;
    if (typeof msg.content === "string") return msg.content;
    if (Array.isArray(msg.content)) {
      const text = msg.content
        .map((part) =>
          part && typeof part === "object" && "text" in part
            ? String((part as { text: unknown }).text)
            : "",
        )
        .join("");
      if (text) return text;
    }
  }
  return "";
}

function countImageUrlBlocks(
  messages: ReadonlyArray<{ role?: string; content?: unknown }>,
): number {
  let count = 0;
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (
        part &&
        typeof part === "object" &&
        "type" in part &&
        (part as { type?: unknown }).type === "image_url"
      ) {
        count += 1;
      }
    }
  }
  return count;
}

function isSummarizeRequest(
  messages: ReadonlyArray<{ role?: string; content?: unknown }>,
): boolean {
  const first = messages[0];
  if (!first || first.role !== "system") return false;
  const text = typeof first.content === "string" ? first.content : "";
  return text.includes("滚动上下文摘要压缩助手") || text.includes("confirmedDecisions");
}

function findLatestToolItemId(
  messages: ReadonlyArray<{ role?: string; content?: unknown }>,
  itemName: string,
): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role !== "tool" && msg?.role !== "toolResult") continue;
    const raw = Array.isArray(msg.content)
      ? msg.content
          .map((p) =>
            p && typeof p === "object" && "text" in p
              ? String((p as { text: unknown }).text)
              : "",
          )
          .join("")
      : typeof msg.content === "string"
        ? msg.content
        : "";
    try {
      const parsed = JSON.parse(raw) as {
        items?: Array<{ id?: string; name?: string }>;
      };
      const match = parsed.items?.find((it) => it.name === itemName);
      if (match?.id) return match.id;
    } catch {
      // ignore non-json
    }
  }
  return null;
}

function buildScriptedLlmSpec(body: Record<string, unknown>): MockLlmResponseSpec {
  const msgs = Array.isArray(body.messages)
    ? (body.messages as ReadonlyArray<{ role?: string; content?: unknown }>)
    : [];

  const imageCount = countImageUrlBlocks(msgs);
  if (imageCount >= 2) {
    return {
      json: MULTI_IMAGE_RECEIPT_FIXTURE,
      usage: { prompt_tokens: 300, completion_tokens: 180 },
    };
  }
  if (imageCount === 1) {
    return {
      json: {
        ...SANITIZED_SUPERMARKET_RECEIPT_FIXTURE,
        purchasedAt: new Date().toISOString(),
      },
      usage: { prompt_tokens: 220, completion_tokens: 140 },
    };
  }

  if (isSummarizeRequest(msgs)) {
    return {
      json: {
        confirmedDecisions: [],
        rejectedOptions: [],
        mentionedFacts: [],
        openQuestions: [],
      },
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    };
  }

  const userText = extractLatestUserText(msgs);
  // Normalize OpenAI `role: "tool"` into `role: "toolResult"` for shared helper
  const normalizedMsgs = msgs.map((m) =>
    m.role === "tool" ? { ...m, role: "toolResult" } : m,
  );
  const toolResultsAfterUser = countToolResultsAfterLastUser(normalizedMsgs);

  if (userText.includes("慢速测试停止")) {
    return {
      textChunks: [
        "停止前已输出前半段。",
        "这段延迟输出应该被停止拦截。",
        "尾巴内容不应出现。",
      ],
      chunkDelayMs: 900,
      usage: { prompt_tokens: 180, completion_tokens: 60 },
    };
  }

  if (userText.includes("慢速")) {
    const tag = userText.includes("规划A方案")
      ? "方案A专属结论"
      : userText.includes("重载续流")
        ? "重载续流完整结论"
        : "附带15分钟快手步骤";
    return {
      textChunks: [
        "第一阶段：正在分析冰箱库存。",
        "第二阶段：推荐番茄滑蛋。",
        `第三阶段：${tag}。`,
      ],
      chunkDelayMs: 450,
      usage: { prompt_tokens: 200, completion_tokens: 80 },
    };
  }

  if (userText.includes("待买") || userText.includes("加购")) {
    if (toolResultsAfterUser === 0) {
      return {
        toolCalls: [
          {
            id: "tc_shop_propose",
            name: "shopping_list_propose_add",
            arguments: {
              items: [
                { name: "西红柿", quantity: 500, unit: "g" },
                { name: "鲜牛奶", quantity: 1, unit: "盒" },
              ],
              reason: "今晚晚餐与明天早餐补货",
            },
          },
        ],
        usage: { prompt_tokens: 180, completion_tokens: 60 },
      };
    }
    return {
      text: "已为你生成加入待买清单的待确认卡片（西红柿、鲜牛奶），点击确认后即会写入待买清单。",
      usage: { prompt_tokens: 240, completion_tokens: 50 },
    };
  }

  if (userText.includes("就做") || userText.includes("采纳")) {
    if (toolResultsAfterUser === 0) {
      return {
        toolCalls: [
          {
            id: "tc_adopt_search",
            name: "inventory_search",
            arguments: { query: "鸡蛋" },
          },
        ],
        usage: { prompt_tokens: 180, completion_tokens: 40 },
      };
    }
    if (toolResultsAfterUser === 1) {
      const eggId = findLatestToolItemId(msgs, "鸡蛋") ?? "inv_unknown";
      return {
        toolCalls: [
          {
            id: "tc_adopt_consume",
            name: "inventory_propose_consume",
            arguments: {
              mealTitle: "番茄滑蛋",
              items: [
                {
                  itemId: eggId,
                  deltaQty: 2,
                  reason: "做番茄滑蛋消耗 2 个鸡蛋",
                },
              ],
            },
          },
          {
            id: "tc_adopt_meal",
            name: "meal_log_propose_record",
            arguments: {
              mealDate: new Date().toISOString(),
              mealSlot: "dinner",
              title: "番茄滑蛋",
              usedItems: [
                { itemId: eggId, name: "鸡蛋", quantity: 2, unit: "个" },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 260, completion_tokens: 90 },
      };
    }
    return {
      text: "已为你生成「扣减鸡蛋 2 个」和「记录晚餐：番茄滑蛋」的待确认卡片，请点击确认生效。",
      usage: { prompt_tokens: 300, completion_tokens: 60 },
    };
  }

  if (toolResultsAfterUser === 0) {
    return {
      toolCalls: [
        {
          id: "tc_rec_expiring",
          name: "inventory_list_expiring",
          arguments: { withinDays: 3, includeExpired: true },
        },
        {
          id: "tc_rec_wc",
          name: "working_context_patch",
          arguments: {
            mealSlot: "dinner",
            servings: 2,
            maxPrepMinutes: 20,
            addExclusions: ["辣"],
          },
        },
      ],
      usage: { prompt_tokens: 180, completion_tokens: 70 },
    };
  }

  return {
    text: "已结合库存与临期情况，推荐今晚 2 人做 **番茄滑蛋**（约 15 分钟，清淡不辣），可优先消耗临期西红柿与库存鸡蛋。",
    usage: { prompt_tokens: 280, completion_tokens: 70 },
  };
}

function createSilentOrStderrLogSink(service: string): LogSink {
  return new StdoutJsonLogSink({
    defaultService: service,
    stream: {
      write(_chunk: string, cb?: () => void) {
        cb?.();
        return true;
      },
    },
  });
}

async function startDynamicMockDispatcher(
  mockLlm: MockLlmServer,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  let slotSeq = 0;
  const mockOrigin = new URL(mockLlm.baseUrl);

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks);
      let parsedBody: Record<string, unknown> = {};
      try {
        if (rawBody.length > 0) {
          parsedBody = JSON.parse(rawBody.toString("utf8")) as Record<
            string,
            unknown
          >;
        }
      } catch {
        // leave empty
      }

      const urlPath = req.url ?? "/primary/v1/chat/completions";
      let forwardPath = urlPath;
      if (urlPath.endsWith("/chat/completions") && req.method === "POST") {
        slotSeq += 1;
        const slotProvider = `slot_${slotSeq}`;
        mockLlm.queueResponse(slotProvider, buildScriptedLlmSpec(parsedBody));
        forwardPath = `/${slotProvider}/v1/chat/completions`;
      }

      const headers = { ...req.headers };
      headers["content-length"] = String(rawBody.byteLength);
      delete headers["transfer-encoding"];

      const upstreamReq = http.request(
        {
          hostname: mockOrigin.hostname,
          port: Number(mockOrigin.port),
          path: forwardPath,
          method: req.method,
          headers,
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode ?? 200, upstreamRes.headers);
          upstreamRes.pipe(res);
        },
      );

      res.on("close", () => {
        if (!res.writableFinished) {
          upstreamReq.destroy();
        }
      });
      upstreamReq.on("error", (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "application/json" });
        }
        if (!res.writableEnded) {
          res.end(JSON.stringify({ error: { message: err.message } }));
        }
      });

      upstreamReq.end(rawBody);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

const EDGE_MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function tryServeEdgeStatic(
  webDistDir: string,
  reqUrl: string,
  res: http.ServerResponse,
): boolean {
  const pathname = reqUrl.split("?")[0] ?? "/";
  const distRoot = fs.realpathSync(path.resolve(webDistDir));
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Bad path");
    return true;
  }
  if (decodedPath.includes("..") || decodedPath.includes("\\") || decodedPath.includes("\0")) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return true;
  }
  const relPath =
    decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
  const candidate = path.resolve(distRoot, relPath);
  if (candidate !== distRoot && !candidate.startsWith(`${distRoot}${path.sep}`)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return true;
  }
  let fileToServe: string | null = null;
  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    fileToServe = fs.realpathSync(candidate);
  } else if (!relPath.startsWith("assets/")) {
    const indexFile = path.join(distRoot, "index.html");
    if (fs.existsSync(indexFile) && fs.statSync(indexFile).isFile()) {
      fileToServe = indexFile;
    }
  }
  if (!fileToServe) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return true;
  }
  const ext = path.extname(fileToServe).toLowerCase();
  const contentType = EDGE_MIME_TYPES[ext] ?? "application/octet-stream";
  const body = fs.readFileSync(fileToServe);
  res.writeHead(200, {
    "Content-Type": contentType,
    "Cache-Control": relPath.startsWith("assets/")
      ? "public, max-age=31536000, immutable"
      : "no-cache",
  });
  res.end(body);
  return true;
}

async function startReverseProxyServer(params: {
  port: number;
  getApiTargets: () => string[];
  s3Endpoint: string;
  webDistDir: string;
}): Promise<{
  port: number;
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const s3Url = new URL(params.s3Endpoint);
  let rrIdx = 0;

  const server = http.createServer((req, res) => {
    const reqUrl = req.url ?? "/";

    if (
      (req.method === "GET" || req.method === "HEAD") &&
      !reqUrl.startsWith("/api/") &&
      reqUrl !== "/api" &&
      !reqUrl.startsWith("/s3/") &&
      reqUrl !== "/s3" &&
      reqUrl !== "/healthz" &&
      reqUrl !== "/readyz"
    ) {
      if (tryServeEdgeStatic(params.webDistDir, reqUrl, res)) {
        return;
      }
    }

    if (reqUrl === "/s3" || reqUrl.startsWith("/s3/")) {
      const targetPath = reqUrl === "/s3" ? "/" : reqUrl.slice(3);
      const upstreamReq = http.request(
        {
          hostname: s3Url.hostname,
          port: Number(s3Url.port || (s3Url.protocol === "https:" ? 443 : 80)),
          path: targetPath,
          method: req.method,
          headers: req.headers,
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
          upstreamRes.pipe(res);
        },
      );
      res.on("close", () => {
        if (!res.writableFinished) {
          upstreamReq.destroy();
        }
      });
      upstreamReq.on("error", (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "text/plain" });
        }
        if (!res.writableEnded) {
          res.end(`S3 proxy error: ${err.message}`);
        }
      });
      req.pipe(upstreamReq);
      return;
    }

    const targets = params.getApiTargets();
    const targetUrl = new URL(targets[rrIdx % targets.length]!);
    rrIdx += 1;

    const headers: http.OutgoingHttpHeaders = {
      ...req.headers,
      "x-forwarded-for": "127.0.0.1",
      "x-forwarded-proto": "http",
    };
    if (req.headers.host) {
      headers["x-forwarded-host"] = req.headers.host;
    }

    const upstreamReq = http.request(
      {
        hostname: targetUrl.hostname,
        port: Number(targetUrl.port),
        path: reqUrl,
        method: req.method,
        headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        res.flushHeaders?.();
        upstreamRes.pipe(res);
      },
    );

    res.on("close", () => {
      if (!res.writableFinished) {
        upstreamReq.destroy();
      }
    });
    upstreamReq.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain" });
      }
      if (!res.writableEnded) {
        res.end(`API proxy error: ${err.message}`);
      }
    });

    req.pipe(upstreamReq);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(params.port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

async function cleanupUsersInPgAndMinio(
  pgPools: PgPools,
  objectStorage: MinioObjectStorage,
  userIds: string[],
): Promise<void> {
  if (userIds.length === 0) return;

  for (const userId of userIds) {
    const prefixObjs = await objectStorage
      .listObjects(`receipts/${userId}/`)
      .catch(() => []);
    await Promise.allSettled(
      prefixObjs.map((obj) => objectStorage.deleteObject(obj.objectKey)),
    );
  }

  await pgPools.systemPool.query(
    `DELETE FROM outbox_events WHERE user_id = ANY($1::text[])`,
    [userIds],
  );
  await pgPools.systemPool.query(
    `DELETE FROM users WHERE id = ANY($1::text[])`,
    [userIds],
  );
}

async function cleanupLeftoverWebE2eUsers(
  pgPools: PgPools,
  objectStorage: MinioObjectStorage,
): Promise<void> {
  const existing = await pgPools.systemPool.query<{ id: string }>(
    `SELECT id FROM users WHERE username = ANY($1::text[]) OR username LIKE 'e2e_dist_%'`,
    [KNOWN_WEB_E2E_USERNAMES],
  );
  await cleanupUsersInPgAndMinio(
    pgPools,
    objectStorage,
    existing.rows.map((r) => r.id),
  );
  await pgPools.systemPool.query(
    `DELETE FROM outbox_events
     WHERE published_at IS NULL
       AND (user_id IS NULL OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = outbox_events.user_id))`,
  );
}

async function main() {
  const webDistDir = path.resolve("apps/web/dist");
  if (!fs.existsSync(path.join(webDistDir, "index.html"))) {
    throw new Error(
      `apps/web/dist/index.html is missing. Run "pnpm build" before running Playwright E2E.`,
    );
  }

  const stackId = crypto.randomBytes(4).toString("hex");

  const mockLlm = new MockLlmServer();
  await mockLlm.start(0);
  const dynamicMock = await startDynamicMockDispatcher(mockLlm);

  const emailVerificationRequired =
    process.env.E2E_EMAIL_VERIFICATION === "1";
  const capturedEmails: Array<{
    to: string[];
    subject: string;
    text: string;
  }> = [];
  const mockEmailServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && reqUrl.pathname === "/emails") {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk.toString("utf8");
      });
      req.on("end", () => {
        try {
          const parsed = JSON.parse(raw) as {
            to?: string[];
            subject?: string;
            text?: string;
          };
          capturedEmails.push({
            to: Array.isArray(parsed.to) ? parsed.to : [],
            subject: String(parsed.subject ?? ""),
            text: String(parsed.text ?? ""),
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: `email_${capturedEmails.length}` }));
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
        }
      });
      return;
    }
    if (req.method === "GET" && reqUrl.pathname === "/__e2e/emails") {
      const toFilter = reqUrl.searchParams.get("to")?.trim().toLowerCase();
      const matched = toFilter
        ? capturedEmails.filter((e) =>
            e.to.some((addr) => addr.toLowerCase() === toFilter),
          )
        : capturedEmails;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ emails: matched }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) =>
    mockEmailServer.listen(0, "127.0.0.1", resolve),
  );
  const mockEmailPort = (mockEmailServer.address() as AddressInfo).port;
  const mockEmailSender = new ResendEmailSender({
    apiKey: "re_e2e_mock_key",
    from: "AgentMeal <noreply@agentmeal.test>",
    baseUrl: `http://127.0.0.1:${mockEmailPort}`,
  });

  const pgPools = createPgPools({ maxConnections: 5 });
  await pgPools.ping();
  await runPgMigrations(pgPools.systemPool);

  const bootstrapS3 = new MinioObjectStorage({
    endpoint: E2E_S3_ENDPOINT,
    publicEndpoint: "http://127.0.0.1:8080/s3",
    accessKeyId: E2E_S3_ACCESS_KEY,
    secretAccessKey: E2E_S3_SECRET_KEY,
    bucket: E2E_S3_BUCKET,
  });
  await bootstrapS3.ensureBucket();
  await cleanupLeftoverWebE2eUsers(pgPools, bootstrapS3);

  const initialUsersRes = await pgPools.systemPool.query<{ id: string }>(
    `SELECT id FROM users`,
  );
  const preExistingUserIds = new Set(initialUsersRes.rows.map((r) => r.id));

  const adminKafka = new KafkaEventBus({
    brokers: E2E_KAFKA_BROKERS,
    clientId: `web-e2e-admin-${stackId}`,
  });
  await adminKafka.ensureTopics();
  await adminKafka.close();

  // Start reverse proxy first so S3_PUBLIC_ENDPOINT matches browser same-origin `/s3/`
  const apiTargets: string[] = [];
  const proxy = await startReverseProxyServer({
    port: Number(process.env.E2E_PORT ?? "0"),
    getApiTargets: () => apiTargets,
    s3Endpoint: E2E_S3_ENDPOINT,
    webDistDir,
  });
  const s3Config = {
    endpoint: E2E_S3_ENDPOINT,
    publicEndpoint: `${proxy.baseUrl}/s3`,
    accessKeyId: E2E_S3_ACCESS_KEY,
    secretAccessKey: E2E_S3_SECRET_KEY,
    bucket: E2E_S3_BUCKET,
  };

  // 1. Start apps/llm-gateway
  const gwPgPools = createPgPools({ maxConnections: 5 });
  const gwTx = new PgTransactionManager(gwPgPools);
  const gwRedis = createRedisClient({ url: E2E_REDIS_URL });
  const gwUsageLedger = new PgLlmUsageLedgerRepository(gwTx);
  const gwProviders: GatewayProviderConfig[] = [
    {
      id: "primary",
      priority: 0,
      enabled: true,
      api: "openai-completions",
      baseUrl: `${dynamicMock.baseUrl}/primary/v1`,
      apiKey: "sk-e2e-primary-secret-key",
      chatModel: "deepseek-chat",
      visionModel: "deepseek-flash",
      summarizeModel: "deepseek-chat",
      embeddingModel: "text-embedding-3-small",
      timeoutMs: 15_000,
    },
  ];
  const providerPool = new ProviderPool({
    providers: gwProviders,
    circuitBreaker: new SlidingWindowCircuitBreaker(),
    logSink: createSilentOrStderrLogSink("llm-gateway"),
  });
  const gatewayCtx = createLlmGatewayApp({
    internalToken: E2E_INTERNAL_TOKEN,
    providerPool,
    usageLedger: gwUsageLedger,
    requestRateLimiter: new RedisSlidingWindowRateLimiter(gwRedis, {
      keyPrefix: `webe2e:${stackId}:gw:req:`,
    }),
    redis: gwRedis,
    checkPostgres: async () => {
      await gwPgPools.systemPool.query("SELECT 1");
      return true;
    },
    checkRedis: () => pingRedis(gwRedis),
    logSink: createSilentOrStderrLogSink("llm-gateway"),
  });
  const gwHttp = await startHttpServer(gatewayCtx.app as never, {
    hostname: "127.0.0.1",
    port: 0,
  });
  const gatewayUrl = `http://127.0.0.1:${gwHttp.port}`;

  // Deterministic offline HttpWebhookSender (SSRF + DNS rules active, network fetch stubbed)
  const offlineWebhookSender = new HttpWebhookSender({
    dnsLookup: async (hostname) => {
      if (hostname === "open.feishu.cn") {
        return [{ address: "93.184.216.34", family: 4 }];
      }
      return dns.lookup(hostname, { all: true });
    },
    fetchFn: async () =>
      new Response(JSON.stringify({ code: 0, msg: "success" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  });

  // 2. Start 2 stateless apps/server replicas (api-1 & api-2)
  const createApiReplica = async (
    name: "api-1" | "api-2",
    seedAdmin?: { username: string; password: string },
  ) => {
    const apiPgPools = createPgPools({ maxConnections: 5 });
    const apiTx = new PgTransactionManager(apiPgPools);
    const apiRedis = createRedisClient({ url: E2E_REDIS_URL });
    const apiPubSub = new RedisPubSub({ url: E2E_REDIS_URL });
    const apiKafka = new KafkaEventBus({
      brokers: E2E_KAFKA_BROKERS,
      clientId: `web-e2e-${name}-${stackId}`,
    });
    const apiS3 = new MinioObjectStorage(s3Config);
    const apiCipher = new SecretEnvelopeCipher({
      masterKey: E2E_SECRETS_MASTER_KEY,
    });
    const apiGateway = new GatewayClient({
      gatewayUrl,
      internalToken: E2E_INTERNAL_TOKEN,
    });

    const ctx = createServerApp({
      trustProxy: true,
      sseKeepaliveMs: 1_000,
      secretsMasterKey: E2E_SECRETS_MASTER_KEY,
      emailVerificationRequired,
      emailVerificationStore: new RedisEmailVerificationStore(apiRedis),
      emailSender: mockEmailSender,
      seedAdmin,
      pgPools: apiPgPools,
      txManager: apiTx,
      controlRepo: new PgControlRepository(apiTx),
      creditRepo: new PgCreditRepository(apiTx),
      outboxRepo: new PgOutboxRepository(apiTx),
      receiptJobRepo: new PgReceiptJobRepository(apiTx),
      llmUsageRepo: new PgLlmUsageLedgerRepository(apiTx),
      tenantReposFactory: (userId) =>
        createPgTenantRepositories(apiTx, userId, {
          pubSub: apiPubSub,
          cipher: apiCipher,
        }),
      objectStorage: apiS3,
      eventBus: apiKafka,
      distributedLock: new RedisDistributedLock(apiRedis),
      rateLimiter: new RedisSlidingWindowRateLimiter(apiRedis),
      idempotencyStore: new RedisIdempotencyStore(apiRedis),
      sessionCache: new RedisSessionCache(apiRedis),
      pubSub: apiPubSub,
      conversationRunStore: createRedisConversationRunStore(apiRedis),
      gatewayClient: apiGateway,
      webhookSender: offlineWebhookSender,
      logSink: createSilentOrStderrLogSink(name),
      checkPostgres: async () => {
        await apiPgPools.ping();
        return true;
      },
      checkRedis: () => pingRedis(apiRedis),
      checkKafka: () => apiKafka.checkHealth(),
      checkS3: () => apiS3.checkHealth(),
      onClose: async () => {
        await apiPubSub.close().catch(() => {});
        await apiRedis.quit().catch(() => {});
        await apiKafka.close().catch(() => {});
        await apiPgPools.close().catch(() => {});
      },
    });

    await ctx.ready;
    const httpHandle = await startHttpServer(ctx.app as never, {
      hostname: "127.0.0.1",
      port: 0,
    });

    return {
      url: `http://127.0.0.1:${httpHandle.port}`,
      close: async () => {
        httpHandle.close();
        await ctx.close();
      },
    };
  };

  // Declaratively seed env admin via api-1 before api-2 starts
  const api1 = await createApiReplica("api-1", {
    username: "e2e_admin",
    password: "E2eAdminPassword123!",
  });
  const api2 = await createApiReplica("api-2");
  apiTargets.push(api1.url, api2.url);

  // 3. Start worker-agent, worker-receipt, worker-async
  const waPgPools = createPgPools({ maxConnections: 5 });
  const waRedis = createRedisClient({ url: E2E_REDIS_URL });
  const waPubSub = new RedisPubSub({ url: E2E_REDIS_URL });
  const waKafka = new KafkaEventBus({
    brokers: E2E_KAFKA_BROKERS,
    clientId: `web-e2e-worker-agent-${stackId}`,
    fromBeginning: false,
    retryBaseDelayMs: 50,
    retryMaxDelayMs: 300,
  });
  const workerAgent = createWorkerAgent({
    pgPools: waPgPools,
    redis: waRedis,
    redisPubSub: waPubSub,
    kafkaBus: waKafka,
    gatewayClient: new GatewayClient({
      gatewayUrl,
      internalToken: E2E_INTERNAL_TOKEN,
    }),
    logSink: createSilentOrStderrLogSink("worker-agent"),
    groupId: `worker-agent-webe2e-${stackId}`,
    ensureKafkaTopics: false,
  });

  const wrPgPools = createPgPools({ maxConnections: 5 });
  const wrRedis = createRedisClient({ url: E2E_REDIS_URL });
  const wrPubSub = new RedisPubSub({ url: E2E_REDIS_URL });
  const wrKafka = new KafkaEventBus({
    brokers: E2E_KAFKA_BROKERS,
    clientId: `web-e2e-worker-receipt-${stackId}`,
    fromBeginning: false,
    retryBaseDelayMs: 50,
    retryMaxDelayMs: 300,
  });
  const workerReceipt = createWorkerReceipt({
    pgPools: wrPgPools,
    redis: wrRedis,
    redisPubSub: wrPubSub,
    kafkaBus: wrKafka,
    objectStorage: new MinioObjectStorage(s3Config),
    gatewayClient: new GatewayClient({
      gatewayUrl,
      internalToken: E2E_INTERNAL_TOKEN,
    }),
    logSink: createSilentOrStderrLogSink("worker-receipt"),
    groupId: `worker-receipt-webe2e-${stackId}`,
    ensureKafkaTopics: false,
  });

  const wasPgPools = createPgPools({ maxConnections: 5 });
  const wasRedis = createRedisClient({ url: E2E_REDIS_URL });
  const wasPubSub = new RedisPubSub({ url: E2E_REDIS_URL });
  const wasKafka = new KafkaEventBus({
    brokers: E2E_KAFKA_BROKERS,
    clientId: `web-e2e-worker-async-${stackId}`,
    fromBeginning: false,
    retryBaseDelayMs: 50,
    retryMaxDelayMs: 300,
  });
  const workerAsync = createWorkerAsync({
    pgPools: wasPgPools,
    redis: wasRedis,
    redisPubSub: wasPubSub,
    kafkaBus: wasKafka,
    gatewayClient: new GatewayClient({
      gatewayUrl,
      internalToken: E2E_INTERNAL_TOKEN,
    }),
    webhookSender: offlineWebhookSender,
    secretsMasterKey: E2E_SECRETS_MASTER_KEY,
    outboxPollIntervalMs: 200,
    logSink: createSilentOrStderrLogSink("worker-async"),
    groupId: `worker-async-webe2e-${stackId}`,
    ensureKafkaTopics: false,
  });

  await Promise.all([
    workerAgent.start(),
    workerReceipt.start(),
    workerAsync.start(),
  ]);

  // Allow kafkajs newly-joined consumers (fromBeginning: false) to settle LIST_OFFSETS
  await new Promise((resolve) => setTimeout(resolve, 600));

  console.log(`READY ${proxy.port} ${mockEmailPort}`);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;

    await proxy.close().catch(() => {});
    await Promise.allSettled([api1.close(), api2.close()]);

    await Promise.allSettled([
      workerAgent.beginShutdown(2_000).then(() => workerAgent.close()),
      workerReceipt.beginShutdown(2_000).then(() => workerReceipt.close()),
      workerAsync.beginShutdown(2_000).then(() => workerAsync.close()),
    ]);
    await Promise.allSettled([
      waKafka.close(),
      waPubSub.close(),
      waRedis.quit(),
      waPgPools.close(),
      wrKafka.close(),
      wrPubSub.close(),
      wrRedis.quit(),
      wrPgPools.close(),
      wasKafka.close(),
      wasPubSub.close(),
      wasRedis.quit(),
      wasPgPools.close(),
    ]);

    gwHttp.close();
    await gatewayCtx.beginShutdown(1_000).catch(() => {});
    await gwRedis.quit().catch(() => {});
    await gwPgPools.close().catch(() => {});
    await dynamicMock.close().catch(() => {});
    await new Promise<void>((resolve) => mockEmailServer.close(() => resolve()));
    await mockLlm.stop().catch(() => {});

    // Delete all users created during this E2E run + their MinIO objects
    const allUsers = await pgPools.systemPool
      .query<{ id: string }>(`SELECT id FROM users`)
      .catch(() => ({ rows: [] as Array<{ id: string }> }));
    const createdUserIds = allUsers.rows
      .map((r) => r.id)
      .filter((id) => !preExistingUserIds.has(id));
    await cleanupUsersInPgAndMinio(pgPools, bootstrapS3, createdUserIds).catch(
      () => {},
    );
    await pgPools.close().catch(() => {});

    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    if (chunk.includes("STOP")) {
      void shutdown();
    }
  });
  process.stdin.on("end", () => {
    void shutdown();
  });
}

void main();
