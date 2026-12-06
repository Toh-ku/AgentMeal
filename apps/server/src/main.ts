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

const server = createServerApp({
  dataDir,
  webDistDir: configuredWebDistDir,
});

serve(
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
  },
);
