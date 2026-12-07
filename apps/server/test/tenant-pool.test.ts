import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileSecretStore } from "@agent-meal/adapters";
import { TenantRuntimePool } from "../src/tenant-pool.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("TenantRuntimePool reference counting and deferred close", () => {
  function createPool(options?: {
    maxActiveTenants?: number;
    idleTimeoutMs?: number;
  }) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-pool-"));
    tempDirs.push(dataDir);
    let currentIso = "2026-12-07T00:00:00.000Z";
    const clock = {
      now: () => new Date(currentIso),
      set: (iso: string) => {
        currentIso = iso;
      },
    };
    let seq = 0;
    const ids = {
      nextId: (prefix = "id") => `${prefix}_${++seq}`,
    };
    const sharedSecretStore = new FileSecretStore(dataDir, {
      allowEnvFallback: false,
    });
    const pool = new TenantRuntimePool({
      dataDir,
      sharedSecretStore,
      maxActiveTenants: options?.maxActiveTenants ?? 2,
      idleTimeoutMs: options?.idleTimeoutMs ?? 5_000,
      clock,
      ids,
    });
    return { pool, clock };
  }

  it("defers closing SQLite on evict until in-flight leases are released", async () => {
    const { pool } = createPool();
    const userA = "usr_0000000000000001";

    try {
      const lease = pool.acquire(userA);
      expect(pool.activeCount).toBe(1);
      expect(pool.getInFlightCount()).toBe(1);

      // Evicting while leased detaches entry without closing SQLite
      expect(pool.evict(userA)).toBe(true);
      expect(pool.activeCount).toBe(0);
      expect(pool.detachedCount).toBe(1);
      expect(pool.getInFlightCount()).toBe(1);

      // SQLite remains usable by the in-flight request
      const created = lease.tenant.inventoryService.create({
        name: "鸡蛋",
        category: "egg_dairy",
        quantity: 6,
        unit: "个",
        location: "fridge",
      });
      expect(created.name).toBe("鸡蛋");

      // waitForIdle waits until release()
      let resolvedIdle = false;
      const idlePromise = pool.waitForIdle(2_000).then((ok) => {
        resolvedIdle = ok;
        return ok;
      });
      await Promise.resolve();
      expect(resolvedIdle).toBe(false);

      lease.release();
      // Idempotent double release
      lease.release();

      expect(await idlePromise).toBe(true);
      expect(pool.detachedCount).toBe(0);
      expect(pool.getInFlightCount()).toBe(0);
    } finally {
      pool.closeAll();
    }
  });

  it("does not evict an in-flight tenant on LRU pressure or idle timeout", async () => {
    const { pool, clock } = createPool({
      maxActiveTenants: 1,
      idleTimeoutMs: 5_000,
    });
    const userA = "usr_000000000000000a";
    const userB = "usr_000000000000000b";

    try {
      const leaseA = pool.acquire(userA);

      // Advance clock past idleTimeoutMs while A is still in-flight
      clock.set("2026-12-07T00:01:00.000Z");
      expect(pool.evictIdle()).toBe(0);
      expect(pool.activeCount).toBe(1);

      // Second tenant arrives while maxActiveTenants=1: allows temporary soft overflow instead of closing A
      const leaseB = pool.acquire(userB);
      expect(pool.activeCount).toBe(2);
      expect(pool.getInFlightCount()).toBe(2);

      // Both A and B remain fully operational
      expect(leaseA.tenant.inventoryService.list()).toEqual([]);
      expect(leaseB.tenant.inventoryService.list()).toEqual([]);

      // waitForIdle times out cleanly while still in-flight
      expect(await pool.waitForIdle(20)).toBe(false);

      // Releasing A triggers reclaiming oldest idle entry back toward soft limit
      leaseA.release();
      expect(pool.activeCount).toBe(1);

      leaseB.release();
      expect(await pool.waitForIdle(500)).toBe(true);
    } finally {
      pool.closeAll();
    }
  });
});
