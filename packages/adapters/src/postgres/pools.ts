import { Pool, type PoolConfig } from "pg";
import { AppError } from "@agent-meal/core";

export interface PgPoolsConfig {
  systemConnectionString?: string;
  tenantConnectionString?: string;
  maxConnections?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
}

const SAFE_USER_ID_RE = /^usr_[a-f0-9]{16}$/;

export function assertSafeUserId(userId: string): string {
  if (!SAFE_USER_ID_RE.test(userId)) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: `非法的租户用户标识: ${userId}`,
      statusCode: 400,
      retryable: false,
    });
  }
  return userId;
}

export function resolvePgSystemConnectionString(override?: string): string {
  return (
    override ??
    process.env.DATABASE_SYSTEM_URL ??
    process.env.DATABASE_URL ??
    "postgresql://agentmeal_system:agentmeal_system_dev@localhost:5432/agentmeal"
  );
}

export function resolvePgTenantConnectionString(override?: string): string {
  return (
    override ??
    process.env.DATABASE_TENANT_URL ??
    "postgresql://agentmeal_tenant:agentmeal_tenant_dev@localhost:5432/agentmeal"
  );
}

export class PgPools {
  readonly systemPool: Pool;
  readonly tenantPool: Pool;
  private closed = false;

  constructor(config: PgPoolsConfig = {}) {
    const shared: Partial<PoolConfig> = {
      max: config.maxConnections ?? 20,
      idleTimeoutMillis: config.idleTimeoutMillis ?? 30_000,
      connectionTimeoutMillis: config.connectionTimeoutMillis ?? 5_000,
    };

    this.systemPool = new Pool({
      ...shared,
      connectionString: resolvePgSystemConnectionString(
        config.systemConnectionString,
      ),
    });

    this.tenantPool = new Pool({
      ...shared,
      connectionString: resolvePgTenantConnectionString(
        config.tenantConnectionString,
      ),
    });
  }

  async ping(): Promise<void> {
    await Promise.all([
      this.systemPool.query("SELECT 1"),
      this.tenantPool.query("SELECT 1"),
    ]);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await Promise.all([this.systemPool.end(), this.tenantPool.end()]);
  }
}

export function createPgPools(config: PgPoolsConfig = {}): PgPools {
  return new PgPools(config);
}
