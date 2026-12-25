import { describe, expect, it } from "vitest";
import {
  StdoutJsonLogSink,
  getTraceContext,
  runWithTraceContext,
} from "../src/observability/trace-context.js";
import { REDACTED_PLACEHOLDER } from "../src/security/redact.js";

describe("TraceContext and StdoutJsonLogSink", () => {
  it("propagates trace context across async boundaries and isolates nested scopes", async () => {
    expect(getTraceContext()).toBeUndefined();

    const observed = await runWithTraceContext(
      {
        traceId: "trace_root",
        requestId: "req_1",
        userId: "usr_0123456789abcdef",
        service: "apps/server",
      },
      async () => {
        await Promise.resolve();
        const outer = getTraceContext();
        const inner = await runWithTraceContext(
          {
            traceId: "trace_root",
            requestId: "req_2",
            service: "apps/worker-agent",
          },
          async () => {
            await Promise.resolve();
            return getTraceContext();
          },
        );
        const restored = getTraceContext();
        return { outer, inner, restored };
      },
    );

    expect(observed.outer?.requestId).toBe("req_1");
    expect(observed.inner?.requestId).toBe("req_2");
    expect(observed.inner?.service).toBe("apps/worker-agent");
    expect(observed.restored?.requestId).toBe("req_1");
    expect(getTraceContext()).toBeUndefined();
  });

  it("enriches structured JSON logs with TraceContext and redacts sensitive fields", async () => {
    const lines: string[] = [];
    const sink = new StdoutJsonLogSink({
      defaultService: "apps/server",
      stream: {
        write(chunk: string, cb?: (error?: Error | null) => void) {
          lines.push(chunk);
          cb?.(null);
          return true;
        },
      },
    });

    await runWithTraceContext(
      {
        traceId: "trace_abc",
        requestId: "req_xyz",
        userId: "usr_0123456789abcdef",
        service: "apps/worker-receipt",
      },
      async () => {
        await sink.write({
          level: "info",
          event: "receipt.processed",
          apiKey: "sk-secret1234567890",
          note: "Bearer supersecret-token-value",
        });
      },
    );

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!.trim()) as Record<string, unknown>;
    expect(parsed.traceId).toBe("trace_abc");
    expect(parsed.requestId).toBe("req_xyz");
    expect(parsed.userId).toBe("usr_0123456789abcdef");
    expect(parsed.service).toBe("apps/worker-receipt");
    expect(parsed.apiKey).toBe(REDACTED_PLACEHOLDER);
    expect(parsed.note).toBe(REDACTED_PLACEHOLDER);
  });
});
