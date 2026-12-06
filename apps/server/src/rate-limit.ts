import { AppError } from "@agent-meal/core";

export interface RateLimitConfig {
  windowMs: number;
  maxRequests: number;
}

export const DEFAULT_AUTH_RATE_LIMIT: RateLimitConfig = {
  windowMs: 60_000, // 1 minute
  maxRequests: 15,
};

export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly maxRequests: number;

  constructor(config: Partial<RateLimitConfig> = {}) {
    this.windowMs = Math.max(1_000, config.windowMs ?? DEFAULT_AUTH_RATE_LIMIT.windowMs);
    this.maxRequests = Math.max(1, config.maxRequests ?? DEFAULT_AUTH_RATE_LIMIT.maxRequests);
  }

  consume(key: string, nowMs: number = Date.now()): void {
    const cutoff = nowMs - this.windowMs;
    const prev = this.hits.get(key) ?? [];
    const recent = prev.filter((ts) => ts > cutoff);

    if (recent.length >= this.maxRequests) {
      this.hits.set(key, recent);
      throw new AppError({
        code: "RATE_LIMITED",
        message: "尝试过于频繁，请稍后再试。",
        statusCode: 429,
        retryable: true,
      });
    }

    recent.push(nowMs);
    this.hits.set(key, recent);

    if (this.hits.size > 5_000) {
      for (const [k, timestamps] of this.hits) {
        const active = timestamps.filter((ts) => ts > cutoff);
        if (active.length === 0) {
          this.hits.delete(k);
        } else {
          this.hits.set(k, active);
        }
      }
    }
  }
}

export function resolveClientIp(headers: Headers, trustProxy: boolean): string {
  if (trustProxy) {
    const cfIp = headers.get("cf-connecting-ip")?.trim();
    if (cfIp) return cfIp;

    const xff = headers.get("x-forwarded-for");
    if (xff) {
      const first = xff.split(",")[0]?.trim();
      if (first) return first;
    }
  }
  return "127.0.0.1";
}

export function isHttpsRequest(
  url: string,
  headers: Headers,
  trustProxy: boolean,
): boolean {
  if (url.startsWith("https://")) return true;
  if (trustProxy) {
    const proto = headers
      .get("x-forwarded-proto")
      ?.split(",")[0]
      ?.trim()
      .toLowerCase();
    if (proto === "https") return true;
  }
  return false;
}
