# ADR 0043: 抽离独立一次性 `bootstrap` 初始化入口，消除 `api-1` 特权与启动期 DDL

- 状态：Accepted
- 日期：2026-12-25
- 影响规范：02, 04
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[ADR 0034](0034-adopt-postgresql-with-rls-and-async-ports.md)、[ADR 0037](0037-decompose-stateless-api-async-workers-and-cronjob.md)、[ADR 0040](0040-adopt-kustomize-hpa-and-stdout-json-logging.md)、[ADR 0042](0042-self-service-registration-and-declarative-admin.md)

## 背景（Context）

当前 `apps/server` 与 `apps/llm-gateway` 启动时通过 `RUN_MIGRATIONS=1`、`INIT_INFRA=1` 与 `seedAdmin` 兼职执行 PostgreSQL 迁移、MinIO 建桶、Kafka 建 Topic 与管理员初始化，导致 `docker-compose.yml` 中 `api-1` 与 `api-2` 不对等且所有 Worker 强依赖 `api-1`。在 K8s 多副本滚动更新与 HPA 扩容下，业务 Pod 启动期做基础设施初始化存在竞态风险且拖慢就绪探针。

## 决策（Decision）

- **统一收口至 `apps/cron` 的 `bootstrap` 子命令：** 复用现有 `apps/cron` 与 `target: cron` 镜像，新增一次性幂等子命令 `bootstrap`，按序执行 PostgreSQL 迁移、MinIO Bucket 初始化、Kafka Topic 初始化与可选声明式管理员初始化（读取 `AGENTMEAL_ADMIN_USERNAME` / `AGENTMEAL_ADMIN_PASSWORD`）。
- **业务服务移除启动期初始化逻辑：** 从 `apps/server/src/main.ts` 与 `apps/llm-gateway/src/main.ts` 移除 `RUN_MIGRATIONS`、`INIT_INFRA` 与启动期 `seedAdmin` 调用，使所有 `api` 副本 100% 无状态、对等且快速就绪。
- **编排层前置一次性任务：** `docker-compose.yml` 新增 `bootstrap` 一次性服务（`restart: "no"`），各无状态服务与 Worker 仅依赖 `bootstrap: service_completed_successfully`；`k8s/base/` 新增独立 `Job`（`agentmeal-bootstrap`）承担集群初始化。

## 备选方案（Alternatives）

- **新建独立 `apps/bootstrap` 工作区与第 8 个 Docker 镜像目标：** 职责虽分离，但与 `apps/cron` 依赖集合完全重合，会增加多余包与镜像构建耗时。
- **保留 `api-1` 启动期迁移加 PostgreSQL Advisory Lock：** 虽防并发 DDL 冲突，但仍破坏多副本对等性并要求业务 API 容器承担初始化职责。

## 后果（Consequences）

- **正面收益：** `api-1`/`api-2` 及 K8s `Deployment` 副本彻底对等、启动更快，初始化与运行态职责清晰解耦。
- **代价与约束：** 首次部署或升级 DDL 时需先运行 `bootstrap` 任务（Docker Compose 自动编排，K8s 执行 `agentmeal-bootstrap` Job）。
