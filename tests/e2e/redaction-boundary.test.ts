import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FakeClock,
  FakeVisionIntakeProvider,
  SAMPLE_JPEG_BYTES,
  SequentialIdGenerator,
} from "@agent-meal/fakes";
import { createAuthenticatedServer } from "./helpers/auth-client.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

describe("E2E-REDACTION-BOUNDARY", () => {
  it("never leaks plaintext API keys in HTTP responses, SQLite audit_events, or server logs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-e2e-redact-"));
    const secretKey = "sk-deepseek-supersecret-99887766";
    const capturedLogs: string[] = [];

    const vision = new FakeVisionIntakeProvider(() => {
      throw new Error(`Provider failed using Bearer ${secretKey} and ${secretKey}`);
    });

    const ctx = await createAuthenticatedServer({
      dataDir: dir,
      visionProvider: vision,
      clock: new FakeClock("2026-12-06T08:00:00.000Z"),
      ids: new SequentialIdGenerator(),
      logSink: {
        write: (entry) => capturedLogs.push(JSON.stringify(entry)),
      },
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const putRes = await ctx.request("/api/v1/settings/provider", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "deepseek",
        chatModel: "deepseek-chat",
        visionModel: "deepseek-flash",
        apiKey: secretKey,
      }),
    });
    expect(putRes.status).toBe(200);
    const putText = await putRes.text();
    expect(putText).not.toContain(secretKey);
    expect(putText).toContain("sk-***7766");

    const getRes = await ctx.request("/api/v1/settings/provider");
    expect(getRes.status).toBe(200);
    const getText = await getRes.text();
    expect(getText).not.toContain(secretKey);
    expect(getText).toContain("sk-***7766");

    // Trigger an error whose message contains the secret key
    const form = new FormData();
    const copy = new Uint8Array(SAMPLE_JPEG_BYTES.byteLength);
    copy.set(SAMPLE_JPEG_BYTES);
    form.append("file", new File([copy], "receipt.jpg", { type: "image/jpeg" }));
    const failRes = await ctx.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: form,
    });
    expect(failRes.status).toBe(502);
    const failText = await failRes.text();
    expect(failText).not.toContain(secretKey);

    // Check audit_events rows in SQLite
    const auditEvents = ctx.auditRepo.listRecent(50);
    const auditSerialized = JSON.stringify(auditEvents);
    expect(auditSerialized).not.toContain(secretKey);

    // Check raw SQLite database file does not contain plaintext key
    const rawDbText = fs.readFileSync(ctx.tenant.dbPath).toString("latin1");
    expect(rawDbText).not.toContain(secretKey);

    // Check captured logs do not contain plaintext key
    expect(capturedLogs.join("\n")).not.toContain(secretKey);
  });
});
