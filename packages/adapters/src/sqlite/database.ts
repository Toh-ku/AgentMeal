import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TransactionManager } from "@agent-meal/core";
import { SQLITE_MIGRATIONS } from "./migrations.js";

export class SqliteDatabase implements TransactionManager {
  readonly db: DatabaseSync;
  private txDepth = 0;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.migrate();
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
        this.db.exec("ROLLBACK");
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
      this.db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
      this.db.exec(`RELEASE SAVEPOINT ${spName}`);
      throw err;
    } finally {
      this.txDepth -= 1;
    }
  }

  close(): void {
    this.db.close();
  }
}
