# ADR 0041: 移除 `packages/fakes` 并采用纯函数单测加真实容器集成测试体系

- 状态：Accepted
- 日期：2026-12-25
- 影响规范：02, 04
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[ADR 0034](0034-adopt-postgresql-with-rls-and-async-ports.md)、[ADR 0035](0035-adopt-minio-object-storage-and-presigned-direct-upload.md)、[ADR 0036](0036-adopt-kafka-event-bus-and-redis-coordination.md)、[ADR 0040](0040-adopt-kustomize-hpa-and-stdout-json-logging.md)

## 背景（Context）

`packages/fakes` 维护了全套内存假仓储与测试替身。迁移至 PostgreSQL（RLS + 复合外键 + Outbox）、Kafka、Redis 与 MinIO 后，内存假仓储既无法真实验证数据库隔离、分布式锁、Kafka 重平衡与预签名上传等关键分布式行为，又会带来高昂的双重实现维护成本。

## 决策（Decision）

- **彻底移除 `packages/fakes`：** 不再维护任何内存模拟仓储、模拟队列或模拟对象存储实现。
- **收敛为两层测试体系：**
  1. **纯函数单元测试（零外部依赖）：** 聚焦纯确定性领域逻辑（脱敏、过敏原校验、单位换算、临期计算、Token 估算、小票纯函数后置算子等），毫秒级执行；
  2. **真实容器集成与多副本 E2E 测试：** 通过 Docker Compose 启动真实 PostgreSQL、Redis、Kafka 与 MinIO，直接验证 RLS 越权隔离、事务回滚、Outbox 投递、预签名直传与跨实例 SSE 断线续流。
- **外部模型隔离边界：** 仅在系统最外层（LLM Gateway 上游 HTTP 端点）提供轻量确定性 Mock LLM HTTP Server，用于本地与 CI 离线稳定回归。

## 备选方案（Alternatives）

- **将 `packages/fakes` 同步改写为异步内存替身并保留：** 单测启动快，但维护成本翻倍且无法暴露真实 PG RLS、Lua 限流与 Kafka 消费语义缺陷。

## 后果（Consequences）

- **正面收益：** 消除测试替身与真实基础设施的行为漂移，大幅提升分布式关键路径的测试保真度，并减少大量样板维护代码。
- **代价与约束：** 完整服务层与 E2E 测试依赖本地/CI Docker 环境（PG + Redis + Kafka + MinIO），需做好测试库隔离与快速清理以控制执行耗时。
