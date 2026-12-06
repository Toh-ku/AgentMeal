import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createServerApp } from "./app.js";
import { parseLanCliOptions } from "./lan-auth.js";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const defaultWebDistDir = path.resolve(currentDir, "../../web/dist");

const dataDir =
  process.env.AGENTMEAL_DATA_DIR ?? path.join(os.homedir(), ".agent-meal");
const port = Number(process.env.PORT ?? "3000");
const lan = parseLanCliOptions(process.argv.slice(2), process.env);

const configuredWebDistDir =
  process.env.AGENTMEAL_WEB_DIST_DIR ??
  (fs.existsSync(path.join(defaultWebDistDir, "index.html"))
    ? defaultWebDistDir
    : undefined);

const server = createServerApp({
  dataDir,
  webDistDir: configuredWebDistDir,
  lanAuth: lan.lanMode
    ? { enabled: true, passphrase: lan.passphrase }
    : undefined,
});

serve(
  {
    fetch: server.app.fetch,
    hostname: lan.hostname,
    port,
  },
  (info) => {
    const webNotice = configuredWebDistDir
      ? `, webDistDir=${configuredWebDistDir}`
      : "";
    console.log(
      `AgentMeal server listening on http://${lan.hostname}:${info.port} (dataDir=${dataDir}${webNotice})`,
    );
    if (lan.lanMode) {
      if (lan.generatedPassphrase) {
        console.log(
          `[LAN 模式已开启] 本次随机访问口令（仅控制台显示一次，不写入日志）: ${lan.passphrase}`,
        );
      } else {
        console.log(
          "[LAN 模式已开启] 已启用 AGENTMEAL_LAN_PASSPHRASE 访问口令保护。",
        );
      }
    }
  },
);
