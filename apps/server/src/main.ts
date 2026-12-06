import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createServerApp } from "./app.js";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const defaultWebDistDir = path.resolve(currentDir, "../../web/dist");

const dataDir =
  process.env.AGENTMEAL_DATA_DIR ?? path.join(os.homedir(), ".agent-meal");
const port = Number(process.env.PORT ?? "3000");
const hostname = "127.0.0.1";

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
  bootstrapAdmin:
    adminUsername && adminPassword
      ? { username: adminUsername, password: adminPassword }
      : undefined,
});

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
  },
);

const gracefulShutdown = () => {
  httpServer.close();
  server.close();
  process.exit(0);
};
process.on("SIGINT", gracefulShutdown);
process.on("SIGTERM", gracefulShutdown);
