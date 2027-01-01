import crypto from "node:crypto";
import {
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  extractSessionToken,
  isHttpsRequest,
  resolveClientIp,
} from "../http-utils.js";
import type { ServerHonoApp, ServerRouteDeps } from "./types.js";

function hashRateLimitKey(raw: string): string {
  return crypto
    .createHash("sha256")
    .update(raw.trim().toLowerCase(), "utf8")
    .digest("hex")
    .slice(0, 32);
}

export function registerAuthRoutes(
  app: ServerHonoApp,
  deps: ServerRouteDeps,
): void {
  const {
    authService,
    authRateLimitCfg,
    emailCodeRateLimitCfg,
    enforceRateLimit,
    trustProxy,
  } = deps;

  app.get("/api/v1/auth/status", async (c) => {
    const token = extractSessionToken(c.req.raw.headers);
    return c.json(await authService.getAuthStatus(token));
  });

  app.post("/api/v1/auth/register/email-code", async (c) => {
    const ip = resolveClientIp(c.req.raw.headers, trustProxy);
    await enforceRateLimit(`auth:email_code_ip:${ip}`, emailCodeRateLimitCfg);
    const body = (await c.req.json()) as { email?: unknown };
    if (typeof body.email === "string" && body.email.trim().length > 0) {
      await enforceRateLimit(
        `auth:email_code_addr:${hashRateLimitKey(body.email)}`,
        emailCodeRateLimitCfg,
      );
    }
    const result = await authService.sendRegistrationEmailCode(
      body as { email: string },
      c.req.raw.signal,
    );
    return c.json(result, 200);
  });

  app.post("/api/v1/auth/register", async (c) => {
    const ip = resolveClientIp(c.req.raw.headers, trustProxy);
    await enforceRateLimit(`auth:register:${ip}`, authRateLimitCfg);
    const body = await c.req.json();
    const { user, sessionToken } = await authService.register(body);
    const secure = isHttpsRequest(c.req.url, c.req.raw.headers, trustProxy);
    c.header("Set-Cookie", buildSessionCookieHeader(sessionToken, secure));
    return c.json(
      {
        authenticated: true,
        registrationEnabled: authService.isRegistrationEnabled(),
        emailVerificationRequired: authService.isEmailVerificationRequired(),
        user,
      },
      201,
    );
  });

  app.post("/api/v1/auth/login", async (c) => {
    const ip = resolveClientIp(c.req.raw.headers, trustProxy);
    await enforceRateLimit(`auth:login_ip:${ip}`, authRateLimitCfg);
    const body = (await c.req.json()) as { username?: unknown };
    if (typeof body.username === "string" && body.username.trim().length > 0) {
      await enforceRateLimit(
        `auth:login_user:${body.username.trim().toLowerCase()}`,
        authRateLimitCfg,
      );
    }
    const { user, sessionToken } = await authService.login(
      body as { username: string; password: string },
    );
    const secure = isHttpsRequest(c.req.url, c.req.raw.headers, trustProxy);
    c.header("Set-Cookie", buildSessionCookieHeader(sessionToken, secure));
    return c.json({
      authenticated: true,
      registrationEnabled: authService.isRegistrationEnabled(),
      emailVerificationRequired: authService.isEmailVerificationRequired(),
      user,
    });
  });

  app.post("/api/v1/auth/logout", async (c) => {
    const token = extractSessionToken(c.req.raw.headers);
    await authService.logout(token);
    const secure = isHttpsRequest(c.req.url, c.req.raw.headers, trustProxy);
    c.header("Set-Cookie", buildClearSessionCookieHeader(secure));
    return c.json({
      authenticated: false,
      registrationEnabled: authService.isRegistrationEnabled(),
      emailVerificationRequired: authService.isEmailVerificationRequired(),
      user: null,
    });
  });
}
