import dns from "node:dns/promises";
import {
  AppError,
  assertSafeResolvedIps,
  buildChannelWebhookPayload,
  redactString,
  validateWebhookUrlSyntax,
  type WebhookDispatchRequest,
  type WebhookDispatchResult,
  type WebhookSender,
  type WebhookUrlGuardOptions,
} from "@agent-meal/core";

export const DEFAULT_WEBHOOK_TIMEOUT_MS = 8_000;
const MAX_FEISHU_RESPONSE_BYTES = 4_096;

export type DnsLookupFn = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

export interface HttpWebhookSenderOptions extends WebhookUrlGuardOptions {
  timeoutMs?: number;
  dnsLookup?: DnsLookupFn;
  fetchFn?: typeof fetch;
  now?: () => number;
}

function isIpLiteral(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, "");
  return bare.includes(":") || /^\d+(?:\.\d+)*$/.test(bare);
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const body = response.body;
  if (!body) {
    return "";
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      const slice =
        value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (total >= maxBytes) break;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

function parseFeishuBodyError(rawText: string): string | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("{")) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const code =
      typeof parsed.code === "number"
        ? parsed.code
        : typeof parsed.StatusCode === "number"
          ? parsed.StatusCode
          : 0;
    if (code === 0) {
      return null;
    }
    const detail =
      typeof parsed.msg === "string" && parsed.msg.trim().length > 0
        ? parsed.msg.trim()
        : typeof parsed.StatusMessage === "string" &&
            parsed.StatusMessage.trim().length > 0
          ? parsed.StatusMessage.trim()
          : "推送校验失败";
    return redactString(`飞书机器人返回错误 (${code}): ${detail}`).slice(0, 300);
  } catch {
    return null;
  }
}

export class HttpWebhookSender implements WebhookSender {
  private readonly timeoutMs: number;
  private readonly dnsLookup: DnsLookupFn;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;
  private readonly guardOptions: WebhookUrlGuardOptions;

  constructor(options: HttpWebhookSenderOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
    this.dnsLookup =
      options.dnsLookup ??
      (async (hostname: string) => dns.lookup(hostname, { all: true }));
    this.fetchFn = options.fetchFn ?? fetch;
    this.nowFn = options.now ?? Date.now;
    this.guardOptions = {
      allowInsecureLocalForTest: options.allowInsecureLocalForTest,
    };
  }

  async validateUrl(rawUrl: string): Promise<void> {
    const parsed = validateWebhookUrlSyntax(rawUrl, this.guardOptions);
    if (this.guardOptions.allowInsecureLocalForTest) {
      return;
    }

    const host = parsed.hostname.toLowerCase();
    if (isIpLiteral(host)) {
      assertSafeResolvedIps([host.replace(/^\[|\]$/g, "")], host, this.guardOptions);
      return;
    }

    let records: Array<{ address: string; family: number }>;
    try {
      records = await this.dnsLookup(host);
    } catch {
      throw new AppError({
        code: "SSRF_BLOCKED",
        message: `无法解析 Webhook 目标域名（${host}），已中止请求。`,
        statusCode: 400,
        retryable: true,
      });
    }

    assertSafeResolvedIps(
      records.map((r) => r.address),
      host,
      this.guardOptions,
    );
  }

  async send(request: WebhookDispatchRequest): Promise<WebhookDispatchResult> {
    await this.validateUrl(request.url);

    const formatted = buildChannelWebhookPayload({
      channel: request.channel,
      title: request.title,
      body: request.body,
      items: request.items,
      isTest: request.isTest,
      signingSecret: request.signingSecret,
      timestampSec: Math.floor(this.nowFn() / 1000),
    });

    const headers: Record<string, string> = {
      "Content-Type": formatted.contentType,
      "User-Agent": "AgentMeal-Reminder/0.4",
      ...(formatted.extraHeaders ?? {}),
    };
    if (request.authSecret && request.authSecret.trim().length > 0) {
      headers.Authorization = `Bearer ${request.authSecret.trim()}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`Webhook 请求超时（>${this.timeoutMs}ms）`));
    }, this.timeoutMs);

    const onExternalAbort = () => {
      controller.abort(request.signal?.reason ?? new Error("请求已取消"));
    };
    if (request.signal) {
      if (request.signal.aborted) {
        clearTimeout(timer);
        return { ok: false, errorMessage: "请求已取消" };
      }
      request.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    try {
      const response = await this.fetchFn(request.url, {
        method: "POST",
        headers,
        body: formatted.bodyText,
        redirect: "error",
        signal: controller.signal,
      });

      if (response.status >= 300 && response.status < 400) {
        try {
          await response.body?.cancel();
        } catch {
          // ignore
        }
        throw new AppError({
          code: "SSRF_BLOCKED",
          message: "安全拦截：Webhook 目标返回了 HTTP 重定向，已禁止跟随跳转。",
          statusCode: 400,
          retryable: false,
        });
      }

      if (!response.ok) {
        try {
          await response.body?.cancel();
        } catch {
          // ignore
        }
        return {
          ok: false,
          statusCode: response.status,
          errorMessage: `Webhook 返回 HTTP ${response.status}`,
        };
      }

      // Feishu custom bot returns HTTP 200 with a JSON `code !== 0` payload on
      // signature / keyword errors (e.g. 19021 sign match fail). Inspect only a
      // strictly bounded prefix and cancel the remainder of the stream.
      if (request.channel === "feishu") {
        const responsePreview = await readBoundedResponseText(
          response,
          MAX_FEISHU_RESPONSE_BYTES,
        );
        const feishuError = parseFeishuBodyError(responsePreview);
        if (feishuError) {
          return {
            ok: false,
            statusCode: response.status,
            errorMessage: feishuError,
          };
        }
      } else {
        // Consume/cancel response body safely without buffering unbounded payloads
        try {
          await response.body?.cancel();
        } catch {
          // ignore
        }
      }

      return { ok: true, statusCode: response.status };
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (/redirect/i.test(msg)) {
        throw new AppError({
          code: "SSRF_BLOCKED",
          message: "安全拦截：Webhook 目标返回了 HTTP 重定向，已禁止跟随跳转。",
          statusCode: 400,
          retryable: false,
        });
      }
      return {
        ok: false,
        errorMessage: redactString(msg).slice(0, 300),
      };
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onExternalAbort);
    }
  }
}
