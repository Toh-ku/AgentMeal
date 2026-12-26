# ADR 0049: 统一采用 Docker Compose 多服务交付并移除 Kubernetes 清单

- 状态：Accepted
- 日期：2026-12-26
- 影响规范：01, 02, 03, 04
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[ADR 0037](0037-decompose-stateless-api-async-workers-and-cronjob.md)、[ADR 0040](0040-adopt-kustomize-hpa-and-stdout-json-logging.md)、[ADR 0043](0043-extract-one-shot-bootstrap-command.md)、[ADR 0047](0047-simplify-container-bind-host-and-drop-cloudflared.md)

## 背景（Context）

[ADR 0040](0040-adopt-kustomize-hpa-and-stdout-json-logging.md) 引入了多目标 Docker 镜像、健康探针、`stdout` 结构化日志以及 `k8s/`（Kustomize `base/` + `overlays/{local,prod}` + HPA + Ingress + CronJob + Job）两套并行编排清单。当前项目面向轻量化自托管与中小规模分布式部署，维护 `k8s/` 叠层与 CI Kustomize 校验增加了额外运维与同步负担，实际交付与验收均以 Docker Compose 为主路径。

## 决策（Decision）

- **移除 Kubernetes 编排清单与 CI 校验：** 彻底删除 `k8s/` 目录（含 `base/`、`overlays/local/`、`overlays/prod/`），从 `.github/workflows/ci.yml` 移除 `kubectl kustomize` 校验步骤，并从 `README.md` 与规范文档中移除 Kubernetes / Kustomize / HPA / Ingress 部署说明。
- **统一以 Docker Compose 作为标准交付形态：** 由根 `docker-compose.yml` 编排 Nginx 统一入口、无状态多副本 `apps/server`、`apps/llm-gateway`、三类异步 Worker（`worker-agent`/`worker-receipt`/`worker-async`）、一次性 `bootstrap` 初始化服务与 `cron` profile（配合宿主机 `cron` / `systemd timer` 调度定时任务），底层依赖 PostgreSQL 16、Redis、Kafka KRaft 与 MinIO。
- **完整保留容器原生运行契约（取代 ADR 0040）：** 继续保留多目标 `Dockerfile`、`/healthz` 与 `/readyz` 健康检查探针、`SIGTERM` 10 秒优雅排空以及基于 `AsyncLocalStorage` + `StdoutJsonLogSink` 的脱敏结构化 JSON `stdout` 日志，并将 [ADR 0040](0040-adopt-kustomize-hpa-and-stdout-json-logging.md) 状态更新为 `Superseded by 0049`。

## 备选方案（Alternatives）

- **同时维护 `docker-compose.yml` 与 `k8s/` 两套编排：** 每次增删环境变量、服务入口或初始化步骤均须双边同步，增加文档与配置漂移风险。

## 后果（Consequences）

- **正面收益：** 消除 Kustomize / HPA / Ingress 清单维护成本，CI 与文档聚焦单一 Docker Compose 交付路径，同时不损失无状态多副本、异步队列解耦与容器健康/日志契约。
- **代价与约束：** 后续如确需集群级自动弹性扩缩容，需另行通过新 ADR 重新引入编排清单；定时任务由宿主机调度器触发 `docker compose --profile cron run --rm cron` 执行。
