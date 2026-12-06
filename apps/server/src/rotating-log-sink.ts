import fs from "node:fs";
import path from "node:path";
import { redact } from "@agent-meal/core";

export interface LogSink {
  write(entry: Record<string, unknown>): void;
}

export interface RotatingFileLogSinkOptions {
  maxFileBytes?: number;
  maxFiles?: number;
}

export const DEFAULT_MAX_LOG_BYTES = 10 * 1024 * 1024; // 10MB
export const DEFAULT_MAX_LOG_FILES = 5;

export class RotatingFileLogSink implements LogSink {
  private readonly logPath: string;
  private readonly maxFileBytes: number;
  private readonly maxFiles: number;

  constructor(dataDir: string, options: RotatingFileLogSinkOptions = {}) {
    this.logPath = path.resolve(dataDir, "logs", "server.log");
    this.maxFileBytes = Math.max(
      128,
      options.maxFileBytes ?? DEFAULT_MAX_LOG_BYTES,
    );
    this.maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MAX_LOG_FILES);
  }

  write(entry: Record<string, unknown>): void {
    const safe = redact(entry);
    const line = `${JSON.stringify(safe)}\n`;
    const incomingBytes = Buffer.byteLength(line, "utf8");

    fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
    this.rotateIfNeeded(incomingBytes);
    fs.appendFileSync(this.logPath, line, "utf8");
  }

  private rotateIfNeeded(incomingBytes: number): void {
    if (!fs.existsSync(this.logPath)) return;
    const currentSize = fs.statSync(this.logPath).size;
    if (currentSize + incomingBytes <= this.maxFileBytes) return;

    const oldest = `${this.logPath}.${this.maxFiles}`;
    if (fs.existsSync(oldest)) {
      fs.rmSync(oldest, { force: true });
    }

    for (let idx = this.maxFiles - 1; idx >= 1; idx -= 1) {
      const src = `${this.logPath}.${idx}`;
      const dst = `${this.logPath}.${idx + 1}`;
      if (fs.existsSync(src)) {
        fs.renameSync(src, dst);
      }
    }

    fs.renameSync(this.logPath, `${this.logPath}.1`);
  }
}
