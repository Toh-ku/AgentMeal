export const REDACTED_PLACEHOLDER = "«redacted»" as const;

const SENSITIVE_KEY_PATTERN =
  /(key|token|secret|password|authorization|phone|mobile|address|cookie|webhookurl|webhook_url|verificationcode|verification_code|smtppass|smtp_pass|emailpass|email_pass|otp)/i;

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /\b(sk-[A-Za-z0-9_-]{8,})\b/g,
  /\b(AIza[0-9A-Za-z_-]{16,})\b/g,
  /\b(Bearer\s+[A-Za-z0-9._~+/-]{8,})\b/gi,
  /(?<!\d)(1[3-9]\d{9})(?!\d)/g,
  /([?&](?:key|token|secret|access_token|auth)=)[^&\s]+/gi,
];

export function redactString(input: string): string {
  let result = input;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    result = result.replace(pattern, (match, prefix?: string) => {
      if (prefix && (prefix.startsWith("?") || prefix.startsWith("&"))) {
        return `${prefix}${REDACTED_PLACEHOLDER}`;
      }
      return REDACTED_PLACEHOLDER;
    });
  }
  return result;
}

export function maskSecret(secret: string | null | undefined): string | null {
  if (!secret || secret.trim().length === 0) {
    return null;
  }
  const trimmed = secret.trim();
  if (trimmed.length <= 8) {
    return "***";
  }
  const prefix = trimmed.slice(0, 3);
  const suffix = trimmed.slice(-4);
  return `${prefix}***${suffix}`;
}

export function maskEmail(email: string | null | undefined): string | null {
  if (!email || email.trim().length === 0) {
    return null;
  }
  const trimmed = email.trim().toLowerCase();
  const atIdx = trimmed.indexOf("@");
  if (atIdx <= 0 || atIdx === trimmed.length - 1) {
    return "***";
  }
  const local = trimmed.slice(0, atIdx);
  const domain = trimmed.slice(atIdx + 1);
  if (local.length <= 2) {
    return `${local[0] ?? "*"}***@${domain}`;
  }
  return `${local.slice(0, 2)}***@${domain}`;
}

export function redact<T>(value: T): T {
  const seen = new WeakSet<object>();

  const visit = (node: unknown): unknown => {
    if (node === null || node === undefined) {
      return node;
    }
    if (typeof node === "string") {
      return redactString(node);
    }
    if (typeof node !== "object") {
      return node;
    }
    if (node instanceof Date) {
      return node.toISOString();
    }
    if (node instanceof Error) {
      return {
        name: node.name,
        message: redactString(node.message),
      };
    }
    if (seen.has(node)) {
      return "[Circular]";
    }
    seen.add(node);

    if (Array.isArray(node)) {
      return node.map((item) => visit(item));
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = v === null || v === undefined ? v : REDACTED_PLACEHOLDER;
      } else {
        out[k] = visit(v);
      }
    }
    return out;
  };

  return visit(value) as T;
}
