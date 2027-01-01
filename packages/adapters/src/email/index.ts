import type { EmailSender } from "@agent-meal/core";
import {
  DEFAULT_RESEND_BASE_URL,
  DEFAULT_RESEND_TIMEOUT_MS,
  ResendEmailSender,
} from "./resend-email-sender.js";
import {
  DEFAULT_SMTP_TIMEOUT_MS,
  SmtpEmailSender,
} from "./smtp-email-sender.js";

export * from "./smtp-email-sender.js";
export * from "./resend-email-sender.js";

function parseBool(raw: string | undefined): boolean | undefined {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (trimmed === "true" || trimmed === "1" || trimmed === "yes") return true;
  if (trimmed === "false" || trimmed === "0" || trimmed === "no") return false;
  return undefined;
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const val = Number(trimmed);
  return Number.isFinite(val) && val > 0 ? Math.floor(val) : undefined;
}

/**
 * Constructs an `EmailSender` from deployment environment variables (ADR 0053).
 * Returns `undefined` when no valid provider is configured so callers enforce Fail-closed behavior.
 */
export function createEmailSenderFromEnv(
  env: Record<string, string | undefined> = process.env,
): EmailSender | undefined {
  const provider = env.EMAIL_PROVIDER?.trim().toLowerCase() ?? "";
  const from = env.EMAIL_FROM?.trim() ?? "";
  if (!from) {
    return undefined;
  }

  const resendApiKey = env.RESEND_API_KEY?.trim() ?? "";
  const smtpHost = env.SMTP_HOST?.trim() ?? "";

  const resolvedProvider =
    provider || (resendApiKey ? "resend" : smtpHost ? "smtp" : "");

  if (resolvedProvider === "resend") {
    if (!resendApiKey) {
      return undefined;
    }
    return new ResendEmailSender({
      apiKey: resendApiKey,
      from,
      baseUrl: env.RESEND_API_BASE_URL?.trim() || DEFAULT_RESEND_BASE_URL,
      timeoutMs:
        parsePositiveInt(env.EMAIL_TIMEOUT_MS) ?? DEFAULT_RESEND_TIMEOUT_MS,
    });
  }

  if (resolvedProvider === "smtp") {
    if (!smtpHost) {
      return undefined;
    }
    const secure = parseBool(env.SMTP_SECURE);
    const port =
      parsePositiveInt(env.SMTP_PORT) ?? (secure === true ? 465 : 587);
    return new SmtpEmailSender({
      host: smtpHost,
      port,
      secure: secure ?? port === 465,
      user: env.SMTP_USER?.trim() || undefined,
      pass: env.SMTP_PASS,
      from,
      timeoutMs:
        parsePositiveInt(env.EMAIL_TIMEOUT_MS) ?? DEFAULT_SMTP_TIMEOUT_MS,
      requireTls: parseBool(env.SMTP_REQUIRE_TLS) ?? false,
      ignoreTls: parseBool(env.SMTP_IGNORE_TLS) ?? false,
      rejectUnauthorized: parseBool(env.SMTP_TLS_REJECT_UNAUTHORIZED) ?? true,
    });
  }

  return undefined;
}
