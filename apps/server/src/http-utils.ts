import { SESSION_TTL_SECONDS } from "@agent-meal/core";

export const SESSION_COOKIE_NAME = "agentmeal_session";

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

export function extractSessionToken(headers: Headers): string | null {
  const authHeader = headers.get("authorization");
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    const bearer = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (bearer) return bearer;
  }

  const cookieHeader = headers.get("cookie");
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    if (part.slice(0, eqIdx).trim() === SESSION_COOKIE_NAME) {
      return part.slice(eqIdx + 1).trim() || null;
    }
  }
  return null;
}

export function buildSessionCookieHeader(
  token: string,
  secure: boolean,
): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${token}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearSessionCookieHeader(secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    "Max-Age=0",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}
