# ADR 0048: 采用 Redis 活跃会话读缓存（即时失效）并理顺历史 ADR 0013 状态

- 状态：Accepted
- 日期：2026-12-25
- 影响规范：02, 03
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[ADR 0013](0013-atomic-secrets-wal-hot-backup-and-retention-governance.md)、[ADR 0034](0034-adopt-postgresql-with-rls-and-async-ports.md)、[ADR 0036](0036-adopt-kafka-event-bus-and-redis-coordination.md)

## 背景（Context）

1. 当前每次受保护的 HTTP/SSE 请求在会话鉴权阶段均经 `agentmeal_system` 连接池查询 PostgreSQL `sessions` 与 `users` 表，增加了控制面数据库读压力。
2. 历史 [ADR 0013](0013-atomic-secrets-wal-hot-backup-and-retention-governance.md)（`secrets.json` 原子写与 SQLite WAL `VACUUM INTO` 热备）仍挂着 `Accepted` 状态，其 SQLite 与文件密钥决策已完全过时，但生命周期自动清理原则已由 [ADR 0037](0037-decompose-stateless-api-async-workers-and-cronjob.md)（K8s `CronJob`）承接。

## 决策（Decision）

- **在 `packages/core` 抽象 `SessionCache` 端口并落地 `RedisSessionCache`：**
  - `AuthService.verifySession()` 优先读取 Redis 活跃会话缓存（键 `session:<tokenHash>`，存储最小脱敏 `UserAccount` + `expiresAt`，短 TTL 默认 `300s` 且不超过会话真实剩余有效期），未命中时回源 PostgreSQL `sessions` + `users` 并回填缓存；
  - 登出（`logout`）时立即删除对应 `session:<tokenHash>`；管理员禁用账号（`updateUser(status: "disabled")`）时通过用户维度集合索引（`user:sessions:<userId>`）立即批量清除该用户全部活跃会话缓存，确保跨副本秒级吊销生效；
  - Redis 缓存读取/写入异常时安全降级回源 PostgreSQL（Fail-safe，不影响鉴权可用性与安全性）。
- **理顺历史文档债：** 实施生效后将 [ADR 0013](0013-atomic-secrets-wal-hot-backup-and-retention-governance.md) 状态更新为 `Superseded by 0034`（其数据留存与原图清理治理原则继续在 `03-security.md`、`07-vlm-receipt-intake.md` 与 `apps/cron` 中执行）。

## 备选方案（Alternatives）

- **将 Redis 作为唯一会话存储（删除 PG `sessions` 表）：** 失去数据库审计追溯与 Redis 重启后的会话持久恢复能力。
- **继续每次请求直查 PostgreSQL：** 简单但高频并发请求持续消耗 `systemPool` 连接与主库 I/O。

## 后果（Consequences）

- **正面收益：** 热请求会话鉴权毫秒级命中 Redis，大幅降低 PostgreSQL `systemPool` 读压力，同时保持登出与封号即时失效与 Redis 故障安全回源；消除文档中过时的 SQLite WAL 热备 ADR 残留。
- **代价与约束：** 需维护 `session:<tokenHash>` 与 `user:sessions:<userId>` 双向缓存键并在登出/封号路径保持严格同步清理。
