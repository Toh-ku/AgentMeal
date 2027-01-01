import { AsyncLocalStorage } from "node:async_hooks";
import type { PoolClient } from "pg";
import { AppError, type TransactionManager } from "@agent-meal/core";
import { assertSafeUserId, type PgPools } from "./pools.js";

interface PgTxContext {
  client: PoolClient;
  role: "system" | "tenant";
  userId?: string;
  depth: number;
  readOnly: boolean;
}

export class PgTransactionManager implements TransactionManager {
  private readonly als = new AsyncLocalStorage<PgTxContext>();

  constructor(private readonly pools: PgPools) {}

  getPools(): PgPools {
    return this.pools;
  }

  forTenant(userId: string): TransactionManager {
    const safeUserId = assertSafeUserId(userId);
    return {
      runInTransaction: <T>(fn: () => Promise<T>) =>
        this.runAsTenant(safeUserId, fn),
    };
  }

  async runInTransaction<T>(fn: () => Promise<T>): Promise<T> {
    const active = this.als.getStore();
    if (active) {
      return this.runSavepoint(active, fn);
    }

    const client = await this.pools.systemPool.connect();
    try {
      await client.query("BEGIN");
      const result = await this.als.run(
        { client, role: "system", depth: 0, readOnly: false },
        fn,
      );
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async runAsTenant<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const safeUserId = assertSafeUserId(userId);
    const active = this.als.getStore();
    if (active) {
      if (active.role !== "tenant" || active.userId !== safeUserId) {
        throw new AppError({
          code: "FORBIDDEN",
          message: "禁止在当前事务上下文中跨租户或跨角色切换。",
          statusCode: 403,
          retryable: false,
        });
      }
      return this.runSavepoint(active, fn);
    }

    const client = await this.pools.tenantPool.connect();
    try {
      await Promise.all([
        client.query("BEGIN"),
        client.query("SELECT set_config('app.current_user_id', $1, true)", [
          safeUserId,
        ]),
      ]);
      const result = await this.als.run(
        {
          client,
          role: "tenant",
          userId: safeUserId,
          depth: 0,
          readOnly: false,
        },
        fn,
      );
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async withTenantRead<T>(
    userId: string,
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const safeUserId = assertSafeUserId(userId);
    const active = this.als.getStore();
    if (active) {
      if (active.role !== "tenant" || active.userId !== safeUserId) {
        throw new AppError({
          code: "FORBIDDEN",
          message: "禁止在当前事务上下文中读取其他租户数据。",
          statusCode: 403,
          retryable: false,
        });
      }
      return fn(active.client);
    }

    const client = await this.pools.tenantPool.connect();
    try {
      await Promise.all([
        client.query("BEGIN READ ONLY"),
        client.query("SELECT set_config('app.current_user_id', $1, true)", [
          safeUserId,
        ]),
      ]);
      const result = await this.als.run(
        {
          client,
          role: "tenant",
          userId: safeUserId,
          depth: 0,
          readOnly: true,
        },
        () => fn(client),
      );
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async withTenantWrite<T>(
    userId: string,
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const safeUserId = assertSafeUserId(userId);
    const active = this.als.getStore();
    if (active) {
      if (active.role !== "tenant" || active.userId !== safeUserId) {
        throw new AppError({
          code: "FORBIDDEN",
          message: "禁止在当前事务上下文中写入其他租户数据。",
          statusCode: 403,
          retryable: false,
        });
      }
      if (active.readOnly) {
        throw new AppError({
          code: "INTERNAL_ERROR",
          message: "只读事务上下文中禁止执行写操作。",
          statusCode: 500,
          retryable: false,
        });
      }
      return fn(active.client);
    }

    const client = await this.pools.tenantPool.connect();
    try {
      await Promise.all([
        client.query("BEGIN"),
        client.query("SELECT set_config('app.current_user_id', $1, true)", [
          safeUserId,
        ]),
      ]);
      const result = await this.als.run(
        {
          client,
          role: "tenant",
          userId: safeUserId,
          depth: 0,
          readOnly: false,
        },
        () => fn(client),
      );
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async withSystemClient<T>(
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const active = this.als.getStore();
    if (active && active.role === "system") {
      return fn(active.client);
    }
    const client = await this.pools.systemPool.connect();
    try {
      return await fn(client);
    } finally {
      client.release();
    }
  }

  async withSystemTransaction<T>(
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const active = this.als.getStore();
    if (active && active.role === "system") {
      return this.runSavepoint(active, () => fn(active.client));
    }

    const client = await this.pools.systemPool.connect();
    try {
      await client.query("BEGIN");
      const result = await this.als.run(
        { client, role: "system", depth: 0, readOnly: false },
        () => fn(client),
      );
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async withAmbientOrSystemWrite<T>(
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const active = this.als.getStore();
    if (active && !active.readOnly) {
      return fn(active.client);
    }
    const client = await this.pools.systemPool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  private async runSavepoint<T>(
    active: PgTxContext,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (active.readOnly) {
      throw new AppError({
        code: "INTERNAL_ERROR",
        message: "只读事务上下文中禁止开启写保存点。",
        statusCode: 500,
        retryable: false,
      });
    }
    const nextDepth = active.depth + 1;
    const spName = `sp_${nextDepth}`;
    await active.client.query(`SAVEPOINT ${spName}`);
    try {
      const result = await this.als.run(
        { ...active, depth: nextDepth },
        fn,
      );
      await active.client.query(`RELEASE SAVEPOINT ${spName}`);
      return result;
    } catch (err) {
      await active.client.query(`ROLLBACK TO SAVEPOINT ${spName}`).catch(() => {});
      throw err;
    }
  }
}
