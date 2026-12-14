import {
  createServerApp,
  type CreateServerAppOptions,
  type ServerAppContext,
  type TenantScope,
} from "@agent-meal/server";
import type { UserAccount } from "@agent-meal/protocol";
import type { AuditRepository } from "@agent-meal/core";
import { TEST_SECRETS_MASTER_KEY } from "@agent-meal/fakes";

export interface AuthenticatedTestServer {
  ctx: ServerAppContext;
  user: UserAccount;
  sessionToken: string;
  tenant: TenantScope;
  dataDir: string;
  auditRepo: AuditRepository;
  request: (input: string, init?: RequestInit) => Response | Promise<Response>;
  close: () => void;
}

export async function createAuthenticatedServer(
  options: CreateServerAppOptions,
): Promise<AuthenticatedTestServer> {
  const ctx = createServerApp({
    ...options,
    secretsMasterKey:
      options.secretsMasterKey !== undefined
        ? options.secretsMasterKey
        : TEST_SECRETS_MASTER_KEY,
  });
  await ctx.ready;
  const { user, sessionToken } = await ctx.authService.bootstrapAdmin({
    username: "test_admin",
    password: "AdminTestPassword123!",
  });
  const tenant = ctx.tenantScope.createScope(user.id);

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
    dataDir: options.dataDir,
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

export async function bootstrapAdminCookie(
  app: ServerAppContext["app"],
  credentials: { username: string; password: string } = {
    username: "admin_test",
    password: "AdminPassword123!",
  },
): Promise<string> {
  const res = await app.request("/api/v1/auth/bootstrap", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(credentials),
  });
  if (res.status !== 201) {
    throw new Error(`Expected 201 from bootstrap, got ${res.status}`);
  }
  return extractCookiePair(res);
}
