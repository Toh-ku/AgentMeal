import { serve } from "@hono/node-server";
import { StdoutJsonLogSink, redact } from "@agent-meal/core";
import { createWorkerReceipt } from "./worker.js";

const port = Number(
  process.env.PORT ?? process.env.WORKER_RECEIPT_PORT ?? "4012",
);
const hostname = process.env.HOST?.trim() || "0.0.0.0";
const logSink = new StdoutJsonLogSink({ defaultService: "worker-receipt" });

const worker = createWorkerReceipt({ logSink });

await worker.start();

const httpServer = serve(
  {
    fetch: worker.app.fetch,
    hostname,
    port,
  },
  (info) => {
    void logSink.write({
      level: "info",
      code: "WORKER_RECEIPT_STARTED",
      message: `AgentMeal worker-receipt listening on http://${hostname}:${info.port}`,
    });
  },
);

let shuttingDown = false;
const gracefulShutdown = async (signal: string, exitCode = 0) => {
  if (shuttingDown) return;
  shuttingDown = true;

  await logSink.write({
    level: "info",
    code: "WORKER_RECEIPT_SHUTDOWN_START",
    message: `收到退出信号 ${signal}，开始优雅排空在途小票识别任务`,
  });

  const closeHttp = new Promise<void>((resolve) => {
    httpServer.close(() => resolve());
  });

  await Promise.all([closeHttp, worker.beginShutdown(10_000)]);
  await worker.close();
  process.exit(exitCode);
};

process.on("SIGINT", () => {
  void gracefulShutdown("SIGINT", 0);
});
process.on("SIGTERM", () => {
  void gracefulShutdown("SIGTERM", 0);
});
process.on("unhandledRejection", (reason) => {
  void logSink.write({
    level: "error",
    code: "UNHANDLED_REJECTION",
    error: redact(reason),
  });
});
process.on("uncaughtException", (err) => {
  void logSink.write({
    level: "error",
    code: "UNCAUGHT_EXCEPTION",
    error: redact(err),
  });
  void gracefulShutdown("uncaughtException", 1);
});
