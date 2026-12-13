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

const SAMPLE_JPEG_BYTES = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const backupScriptPath = path.resolve(
  currentDir,
  "../../../scripts/backup-data.mjs",
);
const restoreScriptPath = path.resolve(
  currentDir,
  "../../../scripts/restore-data.mjs",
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

describe("E2E-BACKUP-RESTORE: scripts/backup-data.mjs (v2) & scripts/restore-data.mjs", () => {
  it("backs up unified live WAL agentmeal.db + unpurged receipts with SHA-256 manifest, rotates old backups, blocks tampered restores, and restores full state + encrypted secrets", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-bk-src-"));
    const backupsRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "agentmeal-bk-root-"),
    );
    const outDir = path.join(backupsRoot, "20261213T120000Z");
    const restoreTarget = fs.mkdtempSync(
      path.join(os.tmpdir(), "agentmeal-bk-restore-"),
    );
    tempDirs.push(dataDir, backupsRoot, restoreTarget);

    // Pre-seed 2 older timestamped backups + 1 unrelated folder to verify --keep-last 2 rotation safety
    const oldestBackup = path.join(backupsRoot, "20261211T000000Z");
    const middleBackup = path.join(backupsRoot, "20261212T000000Z");
    const unrelatedDir = path.join(backupsRoot, "keep-me-manual");
    fs.mkdirSync(oldestBackup, { recursive: true });
    fs.mkdirSync(middleBackup, { recursive: true });
    fs.mkdirSync(unrelatedDir, { recursive: true });

    const sharedSecret = "sk-secret-encrypted-in-sqlite-9988";
    let adminUserId = "";
    let receiptRelativePath = "";

    const ctx = createServerApp({
      dataDir,
      secretsMasterKey: TEST_MASTER_KEY,
      visionProvider: {
        extractReceipt: async () => ({
          purchasedAt: "2026-12-13T08:00:00.000Z",
          items: [
            {
              rawText: "鲜牛奶 1L",
              name: "鲜牛奶",
              category: "egg_dairy",
              quantity: 1,
              unit: "盒",
              location: "fridge",
              estimatedShelfLifeDays: 7,
              confidence: 0.95,
              isFood: true,
            },
          ],
        }),
      },
    });
    try {
      const { user } = await ctx.authService.bootstrapAdmin({
        username: "admin_backup",
        password: "AdminPassword123!",
      });
      adminUserId = user.id;

      ctx.adminService.updateSharedProviderSettings(user, {
        provider: "deepseek",
        chatModel: "deepseek-chat",
        visionModel: "deepseek-flash",
        apiKey: sharedSecret,
      });
      expect(fs.existsSync(path.join(dataDir, "secrets.json"))).toBe(false);
      expect(fs.existsSync(path.join(dataDir, "secrets"))).toBe(false);

      // Write inventory + upload a receipt image while keeping WAL open
      await ctx.tenantScope.withTenant(user.id, async (tenant) => {
        tenant.inventoryService.create({
          name: "有机鸡蛋",
          category: "egg_dairy",
          quantity: 10,
          unit: "个",
          location: "fridge",
        });
        const draft = await tenant.intakeService.createDraftFromImage({
          bytes: SAMPLE_JPEG_BYTES,
          declaredMimeType: "image/jpeg",
          sourceType: "receipt_photo",
        });
        const imgRow = ctx.sqlite
          .prepareCached("SELECT relative_path FROM receipt_images WHERE id = ?")
          .get(draft.receiptImageId) as { relative_path: string };
        receiptRelativePath = imgRow.relative_path;
      });

      // 1. Run v2 hot backup with --keep-last 2
      execFileSync(
        process.execPath,
        [
          backupScriptPath,
          "--data-dir",
          dataDir,
          "--out",
          outDir,
          "--keep-last",
          "2",
        ],
        { stdio: "pipe" },
      );

      // Verify rotation pruned oldest timestamp dir ONLY and preserved middle + unrelated folder
      expect(fs.existsSync(oldestBackup)).toBe(false);
      expect(fs.existsSync(middleBackup)).toBe(true);
      expect(fs.existsSync(outDir)).toBe(true);
      expect(fs.existsSync(unrelatedDir)).toBe(true);

      // Verify manifest v2 contents
      const manifest = JSON.parse(
        fs.readFileSync(path.join(outDir, "manifest.json"), "utf8"),
      ) as {
        version: number;
        integrityOk: boolean;
        receiptsIncluded: boolean;
        receiptCount: number;
        totalReceiptBytes: number;
        database: { relativePath: string; sha256: string; sizeBytes: number };
        receipts: Array<{ relativePath: string; sha256: string }>;
        prunedBackups: string[];
      };
      expect(manifest.version).toBe(2);
      expect(manifest.integrityOk).toBe(true);
      expect(manifest.receiptsIncluded).toBe(true);
      expect(manifest.receiptCount).toBe(1);
      expect(manifest.totalReceiptBytes).toBe(SAMPLE_JPEG_BYTES.byteLength);
      expect(manifest.database.relativePath).toBe("agentmeal.db");
      expect(manifest.receipts[0]?.relativePath).toBe(receiptRelativePath);
      expect(manifest.prunedBackups).toEqual(["20261211T000000Z"]);

      // Verify encrypted system_secrets and zero plaintext bytes in snapshot DB
      const rawSnap = fs
        .readFileSync(path.join(outDir, "agentmeal.db"))
        .toString("latin1");
      expect(rawSnap).not.toContain(sharedSecret);

      const snap = new DatabaseSync(path.join(outDir, "agentmeal.db"), {
        readOnly: true,
      });
      try {
        const secretRow = snap
          .prepare(
            "SELECT format, key_id, ciphertext FROM system_secrets WHERE id = 'default'",
          )
          .get() as { format: string; key_id: string; ciphertext: string } | undefined;
        expect(secretRow?.format).toBe("v1:aes-256-gcm");
        expect(secretRow?.ciphertext).toBeTruthy();
      } finally {
        snap.close();
      }

      // 2. Also verify --without-receipts option
      const noReceiptOut = path.join(backupsRoot, "no-receipts-test");
      execFileSync(
        process.execPath,
        [
          backupScriptPath,
          "--data-dir",
          dataDir,
          "--out",
          noReceiptOut,
          "--without-receipts",
        ],
        { stdio: "pipe" },
      );
      const noReceiptManifest = JSON.parse(
        fs.readFileSync(path.join(noReceiptOut, "manifest.json"), "utf8"),
      ) as { receiptsIncluded: boolean; receiptCount: number };
      expect(noReceiptManifest.receiptsIncluded).toBe(false);
      expect(noReceiptManifest.receiptCount).toBe(0);
      expect(fs.existsSync(path.join(noReceiptOut, "receipts"))).toBe(false);
    } finally {
      ctx.close();
    }

    // 3. Tampered receipt inside backup package MUST abort restore BEFORE touching target
    const tamperedBackup = path.join(backupsRoot, "tampered-copy");
    fs.cpSync(outDir, tamperedBackup, { recursive: true });
    fs.writeFileSync(
      path.join(tamperedBackup, "receipts", receiptRelativePath),
      Uint8Array.from([0x00, 0x00, 0x00]),
    );
    expect(() =>
      execFileSync(
        process.execPath,
        [
          restoreScriptPath,
          "--from",
          tamperedBackup,
          "--data-dir",
          restoreTarget,
        ],
        { stdio: "pipe" },
      ),
    ).toThrow();
    expect(fs.existsSync(path.join(restoreTarget, "agentmeal.db"))).toBe(false);

    // 4. Seed dirty target dir -> restore without --force MUST fail; with --force creates rollback & restores cleanly
    fs.writeFileSync(path.join(restoreTarget, "agentmeal.db"), "dirty-db");
    expect(() =>
      execFileSync(
        process.execPath,
        [restoreScriptPath, "--from", outDir, "--data-dir", restoreTarget],
        { stdio: "pipe" },
      ),
    ).toThrow();

    const restoreStdout = execFileSync(
      process.execPath,
      [
        restoreScriptPath,
        "--from",
        outDir,
        "--data-dir",
        restoreTarget,
        "--force",
      ],
      { encoding: "utf8" },
    );
    const restoreResult = JSON.parse(restoreStdout) as {
      ok: boolean;
      rollbackDir: string | null;
      restoredReceipts: number;
    };
    expect(restoreResult.ok).toBe(true);
    expect(restoreResult.restoredReceipts).toBe(1);
    expect(restoreResult.rollbackDir).toBeTruthy();
    if (restoreResult.rollbackDir) {
      tempDirs.push(restoreResult.rollbackDir);
      expect(
        fs.readFileSync(
          path.join(restoreResult.rollbackDir, "agentmeal.db"),
          "utf8",
        ),
      ).toBe("dirty-db");
    }

    // 5. Boot server against restored target -> verify inventory, encrypted shared provider, and receipt file!
    const restoredCtx = createServerApp({
      dataDir: restoreTarget,
      secretsMasterKey: TEST_MASTER_KEY,
    });
    try {
      const login = await restoredCtx.authService.login({
        username: "admin_backup",
        password: "AdminPassword123!",
      });
      expect(login.user.id).toBe(adminUserId);

      const sharedView = restoredCtx.adminService.getSharedProviderSettings(
        login.user,
      );
      expect(sharedView.apiKeyConfigured).toBe(true);
      expect(sharedView.apiKeyMasked).toBe("sk-***9988");

      const items = restoredCtx.tenantScope
        .createScope(adminUserId)
        .inventoryService.list();
      expect(items).toHaveLength(1);
      expect(items[0]?.name).toBe("有机鸡蛋");

      const restoredReceiptFile = path.join(
        restoreTarget,
        "receipts",
        receiptRelativePath,
      );
      expect(fs.existsSync(restoredReceiptFile)).toBe(true);
      expect(new Uint8Array(fs.readFileSync(restoredReceiptFile))).toEqual(
        SAMPLE_JPEG_BYTES,
      );
    } finally {
      restoredCtx.close();
    }
  });
});
