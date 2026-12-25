import { AsyncLocalStorage } from "node:async_hooks";
import type { LogSink } from "../ports/index.js";
import { redact } from "../security/redact.js";

export interface TraceContext {
  traceId: string;
  requestId: string;
  userId?: string;
  service: string;
}

const traceStorage = new AsyncLocalStorage<TraceContext>();

export function runWithTraceContext<T>(ctx: TraceContext, fn: () => T): T {
  return traceStorage.run(ctx, fn);
}

export function getTraceContext(): TraceContext | undefined {
  return traceStorage.getStore();
}

export interface StdoutJsonLogSinkOptions {
  stream?: {
    write(
      chunk: string,
      callback?: (error?: Error | null) => void,
    ): boolean;
  };
  defaultService?: string;
}

export class StdoutJsonLogSink implements LogSink {
  private readonly stream: NonNullable<StdoutJsonLogSinkOptions["stream"]>;
  private readonly defaultService: string;

  constructor(options: StdoutJsonLogSinkOptions = {}) {
    this.stream = options.stream ?? process.stdout;
    this.defaultService = options.defaultService ?? "agent-meal";
  }

  async write(entry: Record<string, unknown>): Promise<void> {
    const trace = getTraceContext();
    const enriched: Record<string, unknown> = {
      timestamp: new Date().toISOString(),
      service: trace?.service ?? this.defaultService,
      ...(trace
        ? {
            traceId: trace.traceId,
            requestId: trace.requestId,
            ...(trace.userId ? { userId: trace.userId } : {}),
          }
        : {}),
      ...entry,
    };

    const line = `${JSON.stringify(redact(enriched))}\n`;
    await new Promise<void>((resolve) => {
      try {
        const flushed = this.stream.write(line, () => resolve());
        if (flushed) {
          resolve();
        }
      } catch {
        resolve();
      }
    });
  }
}
