import { serve } from "@hono/node-server";
import type { Hono } from "hono";

export * from "./app.js";
export * from "./lan-auth.js";
export * from "./rotating-log-sink.js";

export interface StartedHttpServer {
  port: number;
  close: () => void;
}

export function startHttpServer(
  app: Hono,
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
