import { serve } from "@hono/node-server";
import type { Hono } from "hono";

export * from "./app.js";
export * from "./bind-host.js";
export * from "./conversation-coordinator.js";
export * from "./http-utils.js";
export * from "./middleware/idempotency.js";
export * from "./middleware/trace-context.js";
export * from "./secret-cache.js";

export interface StartedHttpServer {
  port: number;
  close: () => void;
}

export function startHttpServer<E extends Record<string, unknown>>(
  app: Hono<E>,
  options: { hostname: string; port: number },
): Promise<StartedHttpServer> {
  return new Promise((resolve) => {
    const httpServer = serve(
      {
        fetch: app.fetch,
        hostname: options.hostname,
        port: options.port,
      },
      (info) => {
        resolve({
          port: info.port,
          close: () => httpServer.close(),
        });
      },
    );
  });
}
