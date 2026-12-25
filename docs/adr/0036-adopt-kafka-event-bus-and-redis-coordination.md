# ADR 0036: 采用 Kafka 承担异步事件总线与任务队列，Redis 专注低延迟协同

- 状态：Accepted
- 日期：2026-12-25
- 影响规范：02, 03, 06
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[ADR 0008](0008-tenant-pool-refcount-conversation-lock-and-graceful-shutdown.md)、[ADR 0037](0037-decompose-stateless-api-async-workers-and-cronjob.md)

## 背景（Context）

原单进程架构将同会话并发锁（`Set`）、滑窗限流器与活跃对话事件缓冲全部驻留进程内存，无法跨副本共享。在重构为多服务分布式架构时，需要明确可靠异步消息传输与低延迟状态协同的中间件边界。

## 决策（Decision）

- **Kafka（KRaft 模式）作为唯一可靠事件总线与任务队列：**
  - 放弃 Redis Streams / BullMQ 兼任消息队列方案，采用无 Zookeeper 的 Kafka KRaft 模式承载所有持久化异步流与任务队列，包括对话指令与事件流、小票识别任务队列、Transactional Outbox 领域事件及对应死信 Topic（DLQ）；
  - 按 `conversationId` / `jobId` / `userId` 分区保证单实体事件顺序，支持 Consumer Group 水平扩容与消费位移持久化；
  - 在 `packages/core/src/ports/` 保留队列与事件流抽象端口，业务层禁止直接依赖 Kafka 客户端。
- **Redis 专注低延迟非持久化协同：**
  - 承担分布式会话锁（唯一 `ownerToken` + 自动续期租约 + Lua 校验释放）、Lua 原子滑窗限流、写接口 `Idempotency-Key` 幂等键、热点缓存，以及密钥失效广播与 SSE 低延迟实时通知（Pub/Sub）；
  - 彻底移除 `apps/server` 进程内内存限流器与内存会话锁。
- **取代关系：** 实施生效后取代 [ADR 0008](0008-tenant-pool-refcount-conversation-lock-and-graceful-shutdown.md)（进程内并发锁部分）。

## 备选方案（Alternatives）

- **仅用 Redis Streams / BullMQ 兼任消息队列：** 中间件数量更少，但持久化回溯、分区有序消费、高吞吐解耦与死信治理能力弱于 Kafka，且内存状态层与消息队列耦合。
- **仅用 PostgreSQL 表轮询替代消息队列：** 避免引入 Kafka，但高频对话事件流与多 Worker 消费会对主库产生持续轮询压力与尾延迟。

## 后果（Consequences）

- **正面收益：** 事件总线与缓存锁层职责正交；对话流与异步任务具备标准分区有序性、持久化回放与 Consumer Group 弹性扩容能力。
- **代价与约束：** 基础设施新增 Kafka 运维与本地 Docker 内存开销；需严格定义 Topic 命名、分区键、消费幂等与 DLQ 告警策略。
