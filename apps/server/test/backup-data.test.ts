import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createServerApp } from "../src/app.js";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const backupScriptPath = path.resolve(
  currentDir,
  "../../../scripts/backup-data.mjs",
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

describe("scripts/backup-data.mjs WAL-consistent hot backup", () => {
  it("creates verified VACUUM INTO snapshots of live WAL databases and omits secrets by default", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-bk-src-"));
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-bk-out-"));
    tempDirs.push(dataDir, outDir);

    const ctx = createServerApp({ dataDir });
    try {
      const { user } = ctx.authService.bootstrapAdmin({
        username: "admin_backup",
        password: "AdminPassword123!",
      });

      // Write shared secret (must NOT be copied by default)
      ctx.adminService.updateSharedProviderSettings(user, {
        provider: "deepseek",
        chatModel: "deepseek-chat",
        visionModel: "deepseek-flash",
        apiKey: "sk-secret-never-backup-by-default",
      });

      // Write tenant inventory data while keeping WAL handle open & active
      await ctx.tenantPool.withTenant(user.id, (tenant) => {
        tenant.inventoryService.create({
          name: "有机鸡蛋",
          category: "egg_dairy",
          quantity: 10,
          unit: "个",
          location: "fridge",
        });
      });

      // Execute hot backup CLI while databases remain open in WAL mode
      execFileSync(
        process.execPath,
        [backupScriptPath, "--data-dir", dataDir, "--out", outDir],
        { stdio: "pipe" },
      );

      // Verify manifest and absence of secrets.json by default
      expect(fs.existsSync(path.join(outDir, "secrets.json"))).toBe(false);
      const manifest = JSON.parse(
        fs.readFileSync(path.join(outDir, "manifest.json"), "utf8"),
      ) as {
        integrityOk: boolean;
        secretsIncluded: boolean;
        databases: Array<{ kind: string; relativePath: string }>;
      };
      expect(manifest.integrityOk).toBe(true);
      expect(manifest.secretsIncluded).toBe(false);
      expect(manifest.databases).toHaveLength(2);

      // Verify control.db snapshot contains admin user
      const controlSnap = new DatabaseSync(path.join(outDir, "control.db"), {
        readOnly: true,
      });
      try {
        const row = controlSnap
          .prepare("SELECT username FROM users WHERE id = ?")
          .get(user.id) as { username: string } | undefined;
        expect(row?.username).toBe("admin_backup");
      } finally {
        controlSnap.close();
      }

      // Verify tenant snapshot contains live WAL-written inventory item
      const tenantSnap = new DatabaseSync(
        path.join(outDir, "users", user.id, "agentmeal.db"),
        { readOnly: true },
      );
      try {
        const row = tenantSnap
          .prepare("SELECT name, quantity FROM inventory_items")
          .get() as { name: string; quantity: number } | undefined;
        expect(row).toEqual({ name: "有机鸡蛋", quantity: 10 });
      } finally {
        tenantSnap.close();
      }
    } finally {
      ctx.close();
    }
  });
});
