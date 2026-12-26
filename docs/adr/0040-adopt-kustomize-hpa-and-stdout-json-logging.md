# ADR 0040: 采用多服务 Docker 与 Kubernetes（Kustomize + HPA）云原生交付

- 状态：Superseded by 0049
- 日期：2026-12-25
- 影响规范：—
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[ADR 0006](0006-single-process-tenant-per-directory-multi-user.md)、[ADR 0035](0035-adopt-minio-object-storage-and-presigned-direct-upload.md)、[ADR 0037](0037-decompose-stateless-api-async-workers-and-cronjob.md)、[ADR 0038](0038-extract-stateless-llm-gateway-with-usage-ledger.md)

## 背景（Context）

单容器 `apps/server` 与本机文件轮转日志无法满足多服务独立发布、自动故障恢复、无损滚动升级与弹性伸缩要求，需要确立统一的容器镜像、Kubernetes 编排与可观测输出规范。

## 决策（Decision）

- **多服务镜像与统一运行契约：** 为 `api`、`llm-gateway`、`worker-agent`、`worker-receipt`、`worker-async` 提供多目标容器构建；所有 HTTP 服务暴露 `/healthz`（存活）与 `/readyz`（校验 PG/Redis/Kafka/MinIO 连通性）探针，并实现 `SIGTERM` 优雅排空（配合 K8s `preStop`）。
- **K8s 清单采用 Kustomize + 标准 HPA：**
  - 在 `k8s/` 下采用 **Kustomize**（`base/` + `overlays/`）管理 `Deployment`、`Service`、`Ingress`、`CronJob`、`ConfigMap`/`Secret` 模板，不引入 Helm 模板引擎；
  - `Ingress` 显式关闭 SSE 缓冲（`proxy-buffering: off`）并配置 MinIO 同域反代路径；
  - 扩缩容采用 Kubernetes 原生 **CPU/Memory HPA**，首版不引入 KEDA 或自定义指标适配器。
- **容器原生结构化日志：** 移除同步阻塞的本地轮转文件日志（`RotatingFileLogSink`），统一改为异步结构化 JSON 输出至 `stdout`，通过 `AsyncLocalStorage` 注入 `traceId`、`requestId` 与 `userId`，保持全量脱敏红线。

## 备选方案（Alternatives）

- **采用 Helm Chart：** 适合对外分发参数化软件栈，但 Go 模板可读性与维护成本高于原生 Kustomize 叠层。
- **引入 KEDA 按 Kafka Consumer Lag 扩缩容：** 扩缩容更贴合队列积压，但增加集群 CRDs 与运维依赖，可作为后续按需演进项。

## 后果（Consequences）

- **正面收益：** 各服务具备标准化的健康检查、滚动升级与弹性伸缩能力；彻底消除主线程同步写日志文件引起的延迟抖动。
- **代价与约束：** 需维护本地多副本 `docker-compose.yml` 与 `k8s/` 清单同步，并在集群侧依赖容器运行时/日志采集器收集 `stdout` 日志。
