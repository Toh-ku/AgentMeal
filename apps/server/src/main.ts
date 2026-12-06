import os from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import { createServerApp } from "./app.js";

const dataDir =
  process.env.AGENTMEAL_DATA_DIR ?? path.join(os.homedir(), ".agent-meal");
const port = Number(process.env.PORT ?? "3000");
const hostname = "127.0.0.1";

const server = createServerApp({ dataDir });

serve(
  {
    fetch: server.app.fetch,
    hostname,
    port,
  },
  (info) => {
    console.log(
      `AgentMeal server listening on http://${hostname}:${info.port} (dataDir=${dataDir})`,
    );
  },
);
