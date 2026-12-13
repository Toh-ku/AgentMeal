import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const cleanScriptPath = path.resolve(
  currentDir,
  "../../../scripts/clean-v04-data.mjs",
);

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("scripts/clean-v04-data.mjs legacy v0.4 cleanup", () => {
  it("previews legacy v0.4 files in dry-run mode, deletes them with --yes, and strictly preserves v0.5 unified data", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-clean-"));
    tempDirs.push(dataDir);

    // Seed v0.5 unified data (MUST NEVER BE TOUCHED)
    fs.writeFileSync(path.join(dataDir, "agentmeal.db"), "v05-db");
    fs.mkdirSync(path.join(dataDir, "receipts", "2026-12"), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "receipts", "2026-12", "img_keep.jpg"),
      "v05-img",
    );
    fs.mkdirSync(path.join(dataDir, "logs"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "logs", "server.log"), "v05-log");
    fs.mkdirSync(path.join(dataDir, "backups", "20261213T120000Z"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(dataDir, "backups", "20261213T120000Z", "manifest.json"),
      JSON.stringify({ version: 2 }),
    );

    // Seed legacy v0.4 data & caches (TO BE CLEANED)
    fs.writeFileSync(path.join(dataDir, "control.db"), "old-control");
    fs.writeFileSync(path.join(dataDir, "control.db-wal"), "old-wal");
    fs.writeFileSync(path.join(dataDir, "control.db-shm"), "old-shm");
    fs.writeFileSync(path.join(dataDir, "secrets.json"), '{"apiKey":"old"}');
    fs.mkdirSync(path.join(dataDir, "secrets"), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "secrets", "usr_0000000000000001.json"),
      "{}",
    );
    fs.mkdirSync(
      path.join(dataDir, "users", "usr_0000000000000001", "receipts"),
      { recursive: true },
    );
    fs.writeFileSync(
      path.join(dataDir, "users", "usr_0000000000000001", "agentmeal.db"),
      "old-tenant-db",
    );
    fs.writeFileSync(
      path.join(
        dataDir,
        "users",
        "usr_0000000000000001",
        "receipts",
        "old.jpg",
      ),
      "old-receipt",
    );
    fs.mkdirSync(path.join(dataDir, "backups", "20261201T000000Z"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(dataDir, "backups", "20261201T000000Z", "manifest.json"),
      JSON.stringify({ version: 1 }),
    );

    // 1. Default dry-run: lists targets, deletes NOTHING
    const dryOut = execFileSync(
      process.execPath,
      [cleanScriptPath, "--data-dir", dataDir],
      { encoding: "utf8" },
    );
    const dryParsed = JSON.parse(dryOut) as {
      ok: boolean;
      dryRun: boolean;
      deletedCount: number;
      targets: Array<{ relativePath: string; deleted: boolean }>;
    };
    expect(dryParsed.ok).toBe(true);
    expect(dryParsed.dryRun).toBe(true);
    expect(dryParsed.deletedCount).toBe(0);
    expect(dryParsed.targets.map((t) => t.relativePath).sort()).toEqual([
      "control.db",
      "control.db-shm",
      "control.db-wal",
      "secrets",
      "secrets.json",
      "users",
    ]);
    expect(fs.existsSync(path.join(dataDir, "control.db"))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, "users"))).toBe(true);

    // 2. Execute with --yes and --include-legacy-backups
    const execOut = execFileSync(
      process.execPath,
      [
        cleanScriptPath,
        "--data-dir",
        dataDir,
        "--yes",
        "--include-legacy-backups",
      ],
      { encoding: "utf8" },
    );
    const execParsed = JSON.parse(execOut) as {
      ok: boolean;
      dryRun: boolean;
      deletedCount: number;
      targets: Array<{ relativePath: string; deleted: boolean }>;
    };
    expect(execParsed.ok).toBe(true);
    expect(execParsed.dryRun).toBe(false);
    expect(execParsed.deletedCount).toBe(7);

    // Verify all legacy v0.4 artifacts & v1 backup are removed
    expect(fs.existsSync(path.join(dataDir, "control.db"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "control.db-wal"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "control.db-shm"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "users"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "secrets.json"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "secrets"))).toBe(false);
    expect(
      fs.existsSync(path.join(dataDir, "backups", "20261201T000000Z")),
    ).toBe(false);

    // Verify all v0.5 unified data & v2 backup are 100% preserved
    expect(fs.readFileSync(path.join(dataDir, "agentmeal.db"), "utf8")).toBe(
      "v05-db",
    );
    expect(
      fs.readFileSync(
        path.join(dataDir, "receipts", "2026-12", "img_keep.jpg"),
        "utf8",
      ),
    ).toBe("v05-img");
    expect(
      fs.readFileSync(path.join(dataDir, "logs", "server.log"), "utf8"),
    ).toBe("v05-log");
    expect(
      fs.existsSync(
        path.join(dataDir, "backups", "20261213T120000Z", "manifest.json"),
      ),
    ).toBe(true);

    // 3. Re-running on clean directory is an idempotent no-op
    const rerunOut = execFileSync(
      process.execPath,
      [cleanScriptPath, "--data-dir", dataDir, "--yes"],
      { encoding: "utf8" },
    );
    const rerunParsed = JSON.parse(rerunOut) as {
      deletedCount: number;
      targets: unknown[];
    };
    expect(rerunParsed.deletedCount).toBe(0);
    expect(rerunParsed.targets).toEqual([]);
  });
});
