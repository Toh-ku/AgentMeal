import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createServerApp } from "../src/app.js";
import { createInMemoryServerDeps } from "./helpers.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("apps/server static webDistDir hosting", () => {
  it("serves index.html, static assets, SPA fallback, preserves /api/v1/*, and blocks path traversal", async () => {
    const webDistDir = makeTempDir("agentmeal-static-dist-");
    fs.mkdirSync(path.join(webDistDir, "assets"), { recursive: true });
    fs.writeFileSync(
      path.join(webDistDir, "index.html"),
      "<!doctype html><html><body>AgentMeal SPA</body></html>",
      "utf8",
    );
    fs.writeFileSync(
      path.join(webDistDir, "assets", "app.js"),
      "console.log('agentmeal');",
      "utf8",
    );

    const infra = createInMemoryServerDeps({ webDistDir });
    const ctx = createServerApp(infra.options);
    try {
      const rootRes = await ctx.app.request("/");
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get("content-type")).toContain("text/html");
      expect(rootRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(rootRes.headers.get("x-frame-options")).toBe("DENY");
      expect(rootRes.headers.get("referrer-policy")).toBe("same-origin");
      expect(rootRes.headers.get("content-security-policy")).toContain(
        "frame-ancestors 'none'",
      );
      expect(rootRes.headers.get("content-security-policy")).toContain(
        "connect-src 'self'",
      );
      expect(await rootRes.text()).toContain("AgentMeal SPA");

      const assetRes = await ctx.app.request("/assets/app.js");
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get("content-type")).toContain("text/javascript");
      expect(await assetRes.text()).toContain("agentmeal");

      const spaRes = await ctx.app.request("/inventory");
      expect(spaRes.status).toBe(200);
      expect(await spaRes.text()).toContain("AgentMeal SPA");

      const missingAssetRes = await ctx.app.request("/assets/missing.js");
      expect(missingAssetRes.status).toBe(404);

      const healthRes = await ctx.app.request("/api/v1/health");
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toMatchObject({ status: "ok" });

      const healthzRes = await ctx.app.request("/healthz");
      expect(healthzRes.status).toBe(200);
      expect(await healthzRes.json()).toMatchObject({ ok: true, status: "healthy" });

      const readyzRes = await ctx.app.request("/readyz");
      expect(readyzRes.status).toBe(200);
      expect(await readyzRes.json()).toMatchObject({
        ok: true,
        status: "ready",
        checks: { postgres: "ok", redis: "ok", kafka: "ok", s3: "ok" },
      });

      const unknownV1ApiRes = await ctx.app.request("/api/v1/nonexistent");
      expect(unknownV1ApiRes.status).toBe(401);
      expect(await unknownV1ApiRes.json()).toMatchObject({
        error: { code: "UNAUTHORIZED" },
      });

      const unknownApiRes = await ctx.app.request("/api/nonexistent");
      expect(unknownApiRes.status).toBe(404);
      expect(await unknownApiRes.json()).toMatchObject({
        error: { code: "NOT_FOUND" },
      });

      const traversalRes = await ctx.app.request("/%2e%2e%2fsecrets.json");
      expect(traversalRes.status).toBe(403);
      expect(await traversalRes.json()).toMatchObject({
        error: { code: "PATH_TRAVERSAL_BLOCKED" },
      });

      const backslashTraversalRes = await ctx.app.request(
        "/assets/%2e%2e%5csecrets.json",
      );
      expect(backslashTraversalRes.status).toBe(403);
      expect(await backslashTraversalRes.json()).toMatchObject({
        error: { code: "PATH_TRAVERSAL_BLOCKED" },
      });
    } finally {
      await ctx.close();
    }
  });
});
