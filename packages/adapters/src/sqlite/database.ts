import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { AppError, type TransactionManager } from "@agent-meal/core";
import { SQLITE_MIGRATIONS } from "./migrations.js";

export const SAFE_USER_ID_REGEX = /^usr_[a-f0-9]{16}$/;

export function assertSafeUserId(userId: string): void {
  if (!SAFE_USER_ID_REGEX.test(userId)) {
    throw new AppError({
      code: "PATH_TRAVERSAL_BLOCKED",
      message: "非法的用户标识格式。",
      statusCode: 403,
    });
  }
}

export function parseJsonColumn<T>(
  raw: string | null | undefined,
  fallback: T,
): T {
  if (raw === null || raw === undefined || raw === "") {
    return fallback;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class SqliteDatabase implements TransactionManager {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  private txDepth = 0;
  private closed = false;
  private readonly stmtCache = new Map<string, StatementSync>();

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    // auto_vacuum must be configured before initial schema creation takes effect
    this.db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA temp_store = MEMORY;");
    this.db.exec("PRAGMA journal_size_limit = 67108864;");
    this.migrate();
  }

  prepareCached(sql: string): StatementSync {
    let stmt = this.stmtCache.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.stmtCache.set(sql, stmt);
    }
    return stmt;
  }

  runIncrementalVacuum(pages = 64): void {
    if (this.closed) return;
    const safePages = Math.max(1, Math.floor(pages));
    this.db.exec(`PRAGMA incremental_vacuum(${safePages});`);
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);

    const appliedRows = this.db
      .prepare("SELECT version FROM schema_migrations")
      .all() as Array<{ version: string }>;
    const applied = new Set(appliedRows.map((r) => r.version));

    for (const migration of SQLITE_MIGRATIONS) {
      if (applied.has(migration.version)) {
        continue;
      }
      this.runInTransaction(() => {
        this.db.exec(migration.sql);
        this.db
          .prepare(
            "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
          )
          .run(migration.version, new Date().toISOString());
      });
    }
  }

  runInTransaction<T>(fn: () => T): T {
    if (this.txDepth === 0) {
      this.db.exec("BEGIN IMMEDIATE");
      this.txDepth += 1;
      try {
        const result = fn();
        this.db.exec("COMMIT");
        return result;
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // SQLite may have already rolled back automatically; preserve original error
        }
        throw err;
      } finally {
        this.txDepth -= 1;
      }
    }

    const spName = `sp_${this.txDepth}`;
    this.db.exec(`SAVEPOINT ${spName}`);
    this.txDepth += 1;
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${spName}`);
      return result;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
        this.db.exec(`RELEASE SAVEPOINT ${spName}`);
      } catch {
        // Ignore rollback cleanup failure so original error is never masked
      }
      throw err;
    } finally {
      this.txDepth -= 1;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stmtCache.clear();
    try {
      this.db.exec("PRAGMA optimize;");
    } catch {
      // ignore if read-only or unavailable
    }
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // ignore if checkpoint cannot acquire exclusive lock
    }
    this.db.close();
  }
}
