import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { redact } from "@agent-meal/core";
import { createServerApp } from "./app.js";
import { resolveBindHost } from "./bind-host.js";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const defaultWebDistDir = path.resolve(currentDir, "../../web/dist");

const dataDir =
  process.env.AGENTMEAL_DATA_DIR ?? path.join(os.homedir(), ".agent-meal");
const port = Number(process.env.PORT ?? "3000");
const hostname = resolveBindHost(process.env.HOST);

const configuredWebDistDir =
  process.env.AGENTMEAL_WEB_DIST_DIR ??
  (fs.existsSync(path.join(defaultWebDistDir, "index.html"))
    ? defaultWebDistDir
    : undefined);

const adminUsername = process.env.AGENTMEAL_ADMIN_USERNAME?.trim();
const adminPassword = process.env.AGENTMEAL_ADMIN_PASSWORD;

const server = createServerApp({
  dataDir,
  webDistDir: configuredWebDistDir,
  trustProxy: process.env.AGENTMEAL_TRUST_PROXY === "1",
  quotaTimeZone: process.env.AGENTMEAL_TIMEZONE,
  bootstrapAdmin:
    adminUsername && adminPassword
      ? { username: adminUsername, password: adminPassword }
      : undefined,
});

await server.ready;

const httpServer = serve(
  {
    fetch: server.app.fetch,
    hostname,
    port,
  },
  (info) => {
    const webNotice = configuredWebDistDir
      ? `, webDistDir=${configuredWebDistDir}`
      : "";
    console.log(
      `AgentMeal server listening on http://${hostname}:${info.port} (dataDir=${dataDir}${webNotice})`,
    );
    if (server.authService.isBootstrapRequired()) {
      console.log(
        "[首次启动] 尚未初始化管理员账号，请在浏览器打开首页完成管理员创建，或通过 AGENTMEAL_ADMIN_USERNAME / AGENTMEAL_ADMIN_PASSWORD 环境变量自动初始化。",
      );
    }
    if (!server.hasSecretsMasterKey) {
      console.warn(
        "[安全提示] 未配置 AGENTMEAL_SECRETS_MASTER_KEY，写入管理员模型配置或用户 Webhook 凭据将被安全拒绝。请执行 `node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"` 生成 64 位十六进制主密钥并写入环境变量。",
      );
    }
  },
);

const MAINTENANCE_INTERVAL_MS = 5 * 60 * 1000;
const maintenanceTimer = setInterval(() => {
  void server.runMaintenanceSweep().catch((err) => {
    server.logSink.write({
      level: "error",
      timestamp: new Date().toISOString(),
      code: "MAINTENANCE_SWEEP_ERROR",
      error: redact(err),
    });
  });
}, MAINTENANCE_INTERVAL_MS);
maintenanceTimer.unref();

let shuttingDown = false;
const gracefulShutdown = async (signal: string, exitCode = 0) => {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(maintenanceTimer);

  server.logSink.write({
    level: "info",
    timestamp: new Date().toISOString(),
    code: "SERVER_SHUTDOWN_START",
    message: `收到退出信号 ${signal}，开始优雅排空在途请求`,
  });

  const closeHttp = new Promise<void>((resolve) => {
    httpServer.close(() => resolve());
  });

  await Promise.all([closeHttp, server.beginShutdown(10_000)]);
  process.exit(exitCode);
};

process.on("SIGINT", () => {
  void gracefulShutdown("SIGINT", 0);
});
process.on("SIGTERM", () => {
  void gracefulShutdown("SIGTERM", 0);
});
process.on("unhandledRejection", (reason) => {
  server.logSink.write({
    level: "error",
    timestamp: new Date().toISOString(),
    code: "UNHANDLED_REJECTION",
    error: redact(reason),
  });
});
process.on("uncaughtException", (err) => {
  server.logSink.write({
    level: "error",
    timestamp: new Date().toISOString(),
    code: "UNCAUGHT_EXCEPTION",
    error: redact(err),
  });
  void gracefulShutdown("uncaughtException", 1);
});
