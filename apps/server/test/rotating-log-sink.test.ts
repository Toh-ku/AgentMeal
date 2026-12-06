import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RotatingFileLogSink } from "../src/rotating-log-sink.js";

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

describe("RotatingFileLogSink", () => {
  it("rotates logs at maxFileBytes, caps archive count at maxFiles, and redacts sensitive fields across all files", () => {
    const dataDir = makeTempDir("agentmeal-rotlog-");
    const sink = new RotatingFileLogSink(dataDir, {
      maxFileBytes: 220,
      maxFiles: 3,
    });

    const secretKey = "sk-live-secret-key-9876543210";
    const phone = "13812345678";

    for (let i = 0; i < 15; i += 1) {
      sink.write({
        level: "info",
        seq: i,
        apiKey: secretKey,
        authorization: `Bearer ${secretKey}`,
        phone,
        message: `structured-log-entry-${i}-payload-padding`,
      });
    }

    const logsDir = path.join(dataDir, "logs");
    const files = fs.readdirSync(logsDir).sort();

    // Active server.log + at most 3 rotated archives (server.log.1 .. server.log.3)
    expect(files).toContain("server.log");
    expect(files).toContain("server.log.1");
    expect(files).toContain("server.log.3");
    expect(files).not.toContain("server.log.4");
    expect(files.length).toBeLessThanOrEqual(4);

    // Verify every file contains valid redacted JSONL and zero plaintext secrets/phones
    for (const file of files) {
      const raw = fs.readFileSync(path.join(logsDir, file), "utf8");
      expect(raw).not.toContain(secretKey);
      expect(raw).not.toContain(phone);
      expect(raw).toContain("«redacted»");
      for (const line of raw.trim().split("\n")) {
        expect(() => JSON.parse(line)).not.toThrow();
      }
    }
  });
});
