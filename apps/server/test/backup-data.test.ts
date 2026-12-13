import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createServerApp } from "../src/app.js";

const TEST_MASTER_KEY =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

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
  it("creates verified VACUUM INTO snapshot of unified live WAL agentmeal.db and omits secrets by default", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-bk-src-"));
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-bk-out-"));
    tempDirs.push(dataDir, outDir);

    const ctx = createServerApp({
      dataDir,
      secretsMasterKey: TEST_MASTER_KEY,
    });
    try {
      const { user } = await ctx.authService.bootstrapAdmin({
        username: "admin_backup",
        password: "AdminPassword123!",
      });

      // Write shared secret (encrypted in SQLite system_secrets, zero secrets.json files)
      const sharedSecret = "sk-secret-encrypted-in-sqlite-9988";
      ctx.adminService.updateSharedProviderSettings(user, {
        provider: "deepseek",
        chatModel: "deepseek-chat",
        visionModel: "deepseek-flash",
        apiKey: sharedSecret,
      });
      expect(fs.existsSync(path.join(dataDir, "secrets.json"))).toBe(false);
      expect(fs.existsSync(path.join(dataDir, "secrets"))).toBe(false);

      // Write tenant inventory data while keeping WAL handle open & active
      await ctx.tenantScope.withTenant(user.id, (tenant) => {
        tenant.inventoryService.create({
          name: "有机鸡蛋",
          category: "egg_dairy",
          quantity: 10,
          unit: "个",
          location: "fridge",
        });
      });

      // Execute hot backup CLI while database remains open in WAL mode
      execFileSync(
        process.execPath,
        [backupScriptPath, "--data-dir", dataDir, "--out", outDir],
        { stdio: "pipe" },
      );

      // Verify manifest and absence of secrets by default
      expect(fs.existsSync(path.join(outDir, "secrets.json"))).toBe(false);
      expect(fs.existsSync(path.join(outDir, "secrets"))).toBe(false);
      const manifest = JSON.parse(
        fs.readFileSync(path.join(outDir, "manifest.json"), "utf8"),
      ) as {
        integrityOk: boolean;
        secretsIncluded: boolean;
        databases: Array<{ kind: string; relativePath: string }>;
      };
      expect(manifest.integrityOk).toBe(true);
      expect(manifest.secretsIncluded).toBe(false);
      expect(manifest.databases).toHaveLength(1);
      expect(manifest.databases[0]?.relativePath).toBe("agentmeal.db");

      // Verify unified agentmeal.db snapshot contains BOTH admin user AND WAL-written inventory item
      const snap = new DatabaseSync(path.join(outDir, "agentmeal.db"), {
        readOnly: true,
      });
      try {
        const userRow = snap
          .prepare("SELECT username FROM users WHERE id = ?")
          .get(user.id) as { username: string } | undefined;
        expect(userRow?.username).toBe("admin_backup");

        const itemRow = snap
          .prepare(
            "SELECT name, quantity FROM inventory_items WHERE user_id = ?",
          )
          .get(user.id) as { name: string; quantity: number } | undefined;
        expect(itemRow).toEqual({ name: "有机鸡蛋", quantity: 10 });

        const secretRow = snap
          .prepare("SELECT format, key_id, ciphertext FROM system_secrets WHERE id = 'default'")
          .get() as { format: string; key_id: string; ciphertext: string } | undefined;
        expect(secretRow?.format).toBe("v1:aes-256-gcm");
        expect(secretRow?.ciphertext).toBeTruthy();
      } finally {
        snap.close();
      }

      // Raw backed-up DB must never contain plaintext API key
      const rawSnap = fs
        .readFileSync(path.join(outDir, "agentmeal.db"))
        .toString("latin1");
      expect(rawSnap).not.toContain(sharedSecret);
    } finally {
      ctx.close();
    }
  });
});
