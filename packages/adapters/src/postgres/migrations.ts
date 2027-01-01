import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";

const MIGRATION_LOCK_KEY = 4_815_162_342;

const MIGRATION_FILES = [
  "0001_init.sql",
  "0002_rls_policies.sql",
  "0003_drop_conversation_archive.sql",
  "0004_user_email_verification.sql",
] as const;

export interface MigrationRunResult {
  applied: string[];
  skipped: string[];
}

function resolveMigrationsDir(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.join(currentDir, "migrations");
}

export async function runPgMigrations(
  systemPool: Pool,
): Promise<MigrationRunResult> {
  const migrationsDir = resolveMigrationsDir();
  const client = await systemPool.connect();
  const applied: string[] = [];
  const skipped: string[] = [];

  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL
      );
    `);

    const existingRows = await client.query<{ version: string }>(
      "SELECT version FROM schema_migrations",
    );
    const alreadyApplied = new Set(existingRows.rows.map((r) => r.version));

    for (const filename of MIGRATION_FILES) {
      const version = filename.replace(/\.sql$/, "");
      if (alreadyApplied.has(version)) {
        skipped.push(version);
        continue;
      }

      const sql = fs.readFileSync(path.join(migrationsDir, filename), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2)",
          [version, new Date().toISOString()],
        );
        await client.query("COMMIT");
        applied.push(version);
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      }
    }

    return { applied, skipped };
  } finally {
    await client
      .query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY])
      .catch(() => {});
    client.release();
  }
}
