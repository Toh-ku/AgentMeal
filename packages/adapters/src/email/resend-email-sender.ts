import { AppError, type EmailSender, type SendEmailMessage } from "@agent-meal/core";

export const DEFAULT_RESEND_BASE_URL = "https://api.resend.com";
export const DEFAULT_RESEND_TIMEOUT_MS = 8_000;

export interface ResendEmailSenderConfig {
  apiKey: string;
  from: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Zero-dependency HTTP EmailSender adapter for Resend API (`POST /emails`).
 */
export class ResendEmailSender implements EmailSender {
  readonly providerName = "resend";
  private readonly apiKey: string;
  private readonly from: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: ResendEmailSenderConfig) {
    this.apiKey = config.apiKey.trim();
    this.from = config.from.trim();
    this.baseUrl = (config.baseUrl?.trim() || DEFAULT_RESEND_BASE_URL).replace(
      /\/+$/,
      "",
    );
    this.timeoutMs = Math.max(
      1_000,
      Math.floor(config.timeoutMs ?? DEFAULT_RESEND_TIMEOUT_MS),
    );
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async send(message: SendEmailMessage): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();

    const onOuterAbort = () => controller.abort();
    if (message.signal) {
      if (message.signal.aborted) {
        clearTimeout(timer);
        throw new AppError({
          code: "EMAIL_DELIVERY_FAILED",
          message: "邮件发送已取消。",
          statusCode: 503,
          retryable: true,
        });
      }
      message.signal.addEventListener("abort", onOuterAbort, { once: true });
    }

    try {
      const res = await this.fetchImpl(`${this.baseUrl}/emails`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: this.from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          ...(message.html ? { html: message.html } : {}),
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const retryable = res.status === 429 || res.status >= 500;
        throw new AppError({
          code: "EMAIL_DELIVERY_FAILED",
          message: `邮件服务返回错误 (HTTP ${res.status})，请稍后重试。`,
          statusCode: 503,
          retryable,
        });
      }
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      throw new AppError({
        code: "EMAIL_DELIVERY_FAILED",
        message: "邮件服务请求失败或超时，请稍后重试。",
        statusCode: 503,
        retryable: true,
      });
    } finally {
      clearTimeout(timer);
      if (message.signal) {
        message.signal.removeEventListener("abort", onOuterAbort);
      }
    }
  }
}
