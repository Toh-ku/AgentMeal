import type { MiddlewareHandler } from "hono";
import { runWithTraceContext, type IdGenerator } from "@agent-meal/core";

export function createTraceContextMiddleware(
  ids: IdGenerator,
  serviceName = "server",
): MiddlewareHandler {
  return async (c, next) => {
    const traceId = c.req.header("x-trace-id")?.trim() || ids.nextId("trc");
    const requestId =
      c.req.header("x-request-id")?.trim() || ids.nextId("req");
    c.header("X-Trace-Id", traceId);
    c.header("X-Request-Id", requestId);

    await runWithTraceContext(
      {
        traceId,
        requestId,
        service: serviceName,
      },
      () => next(),
    );
  };
}
