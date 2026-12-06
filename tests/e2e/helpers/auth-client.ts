import {
  createServerApp,
  type CreateServerAppOptions,
  type ServerAppContext,
  type TenantRuntime,
} from "@agent-meal/server";
import type { UserAccount } from "@agent-meal/protocol";
import type { AuditRepository } from "@agent-meal/core";

export interface AuthenticatedTestServer {
  ctx: ServerAppContext;
  user: UserAccount;
  sessionToken: string;
  tenant: TenantRuntime;
  tenantDir: string;
  auditRepo: AuditRepository;
  request: (input: string, init?: RequestInit) => Response | Promise<Response>;
  close: () => void;
}

export function createAuthenticatedServer(
  options: CreateServerAppOptions,
): AuthenticatedTestServer {
  const ctx = createServerApp(options);
  const { user, sessionToken } = ctx.authService.bootstrapAdmin({
    username: "test_admin",
    password: "AdminTestPassword123!",
  });
  const tenant = ctx.tenantPool.get(user.id);

  const request = (input: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has("authorization") && !headers.has("cookie")) {
      headers.set("authorization", `Bearer ${sessionToken}`);
    }
    return ctx.app.request(input, { ...init, headers });
  };

  return {
    ctx,
    user,
    sessionToken,
    tenant,
    tenantDir: tenant.tenantDir,
    auditRepo: tenant.auditRepo,
    request,
    close: () => ctx.close(),
  };
}

export function extractCookiePair(res: Response): string {
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) {
    throw new Error("Expected Set-Cookie header on auth response");
  }
  return setCookie.split(";")[0]!;
}
