import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileSecretStore,
  SqliteControlRepository,
  SqliteDatabase,
} from "@agent-meal/adapters";
import {
  SqliteTenantStorageInspector,
  TenantScopeManager,
} from "../src/tenant-scope.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("TenantScopeManager single-DB scoping and graceful drain", () => {
  function setup() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-scope-"));
    tempDirs.push(dataDir);
    const sqlite = new SqliteDatabase(path.join(dataDir, "agentmeal.db"));
    const controlRepo = new SqliteControlRepository(sqlite);
    const userA = "usr_0000000000000001";
    const userB = "usr_0000000000000002";

    for (const [id, username] of [
      [userA, "alice"],
      [userB, "bob"],
    ] as const) {
      controlRepo.createUser({
        id,
        username,
        passwordHash: "scrypt$00000000000000000000000000000000$00",
        role: "user",
        status: "active",
        dailyChatQuota: 30,
        dailyVisionQuota: 10,
        createdAt: "2026-12-07T00:00:00.000Z",
        updatedAt: "2026-12-07T00:00:00.000Z",
      });
    }

    const clock = { now: () => new Date("2026-12-07T00:00:00.000Z") };
    let seq = 0;
    const ids = { nextId: (prefix = "id") => `${prefix}_${++seq}` };
    const sharedSecretStore = new FileSecretStore(dataDir, {
      allowEnvFallback: false,
    });
    const manager = new TenantScopeManager({
      dataDir,
      sqlite,
      sharedSecretStore,
      clock,
      ids,
    });
    const inspector = new SqliteTenantStorageInspector(sqlite, dataDir);
    return { dataDir, sqlite, manager, inspector, userA, userB };
  }

  it("tracks in-flight request leases across tenants, drains waitForIdle cleanly, and creates zero users/<userId>/ directories", async () => {
    const { dataDir, sqlite, manager, inspector, userA, userB } = setup();

    try {
      const leaseA = manager.acquire(userA);
      const leaseB = manager.acquire(userB);
      expect(manager.getInFlightCount()).toBe(2);

      const itemA = leaseA.tenant.inventoryService.create({
        name: "鸡蛋",
        category: "egg_dairy",
        quantity: 6,
        unit: "个",
        location: "fridge",
      });
      expect(itemA.name).toBe("鸡蛋");
      // Scoped isolation on shared DB
      expect(leaseB.tenant.inventoryService.list()).toHaveLength(0);

      // Zero legacy users/ directory created
      expect(fs.existsSync(path.join(dataDir, "users"))).toBe(false);
      expect(fs.existsSync(path.join(dataDir, "control.db"))).toBe(false);
      expect(fs.existsSync(path.join(dataDir, "agentmeal.db"))).toBe(true);

      // Personal secret saved into flat secrets/<userId>.json (transitional until Plan 014)
      leaseA.tenant.personalProviderSettingsService.update({
        provider: "deepseek",
        chatModel: "deepseek-chat",
        visionModel: "deepseek-flash",
        apiKey: "sk-personal-test-key-123456",
      });
      expect(fs.existsSync(path.join(dataDir, "users"))).toBe(false);
      expect(inspector.inspectUser(userA)).toEqual({
        storageBytes: 0,
        hasPersonalApiKey: true,
      });
      expect(inspector.inspectUser(userB)).toEqual({
        storageBytes: 0,
        hasPersonalApiKey: false,
      });

      // waitForIdle waits until all leases release
      expect(await manager.waitForIdle(20)).toBe(false);
      let idleDone = false;
      const idlePromise = manager.waitForIdle(2_000).then((ok) => {
        idleDone = ok;
        return ok;
      });
      leaseA.release();
      // Idempotent double release does not underflow
      leaseA.release();
      await Promise.resolve();
      expect(manager.getInFlightCount()).toBe(1);
      expect(idleDone).toBe(false);

      leaseB.release();
      expect(await idlePromise).toBe(true);
      expect(manager.getInFlightCount()).toBe(0);
    } finally {
      sqlite.close();
    }
  });
});
