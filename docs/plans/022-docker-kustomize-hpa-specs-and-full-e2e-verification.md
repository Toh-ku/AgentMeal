# Plan 022: 交付多服务 Docker、Kubernetes（Kustomize + HPA）编排与 v1.0.0 全量文档/E2E 闭环

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 `plans/README.md` 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：** `git diff --stat b499dcb..HEAD -- Dockerfile docker-compose.yml k8s docs/spec .github/workflows`
> 如果前置 Plan 018–021 尚未完成，立即 **STOP**。

## 基本信息

- 里程碑：M12（v1.0.0 云原生分布式架构）
- 规模：M
- 风险：MEDIUM
- 依赖：plan 018, plan 019, plan 020, plan 021, ADR 0040, ADR 0041
- 规划基准：`b499dcb`, 2026-12-25

## 为什么做这件事

完成云原生分布式架构的容器化交付、Kubernetes 编排验收与文档/CI 闭环（Phase 5）。完成后：

- 单个多目标 `Dockerfile` 可分别产出精简的 `api`、`llm-gateway`、`worker-agent`、`worker-receipt`、`worker-async`、`cron` 与 `web` 镜像；
- 根目录 `docker-compose.yml` 一键拉起完整本地多副本分布式环境（Nginx + 2x API + Workers + Gateway + PG + Redis + Kafka + MinIO）；
- `k8s/` 提供完整的 Kustomize（`base/` + `overlays/local/` + `overlays/prod/`）清单，包含探针、`preStop` 优雅排空、`Ingress`（SSE 禁用缓冲 + MinIO `/s3/` 反代）、`CronJob` 与标准 CPU/Memory `HPA`；
- `docs/spec/01`–`08`、`glossary.md`、`README.md`、Playwright 浏览器 E2E 与 `.github/workflows/ci.yml` 全面同步至 v1.0.0 分布式架构，形成可交付、可复现的完整闭环。

本计划落地 [ADR 0040](../adr/0040-adopt-kustomize-hpa-and-stdout-json-logging.md) 与 [ADR 0041](../adr/0041-remove-fakes-and-test-against-real-containers.md)。

## 当前状态

- `Dockerfile` 与 `docker-compose.yml` 仍为单容器单进程 SQLite 构建与启动配置。
- 仓库尚无 `k8s/` Kustomize 目录与清单。
- `docs/spec/01`–`08` 顶部「适用 ADR」已对齐 1.0.0，但正文架构图、数据库表字典、E2E 场景表与 `README.md` 仍需随代码落地同步更新。

## 范围边界

**范围内（In scope）：**

- 重构 `Dockerfile` 为多阶段多目标构建（targets：`api`、`llm-gateway`、`worker-agent`、`worker-receipt`、`worker-async`、`cron`、`web`）。
- 重写 `docker-compose.yml` 为完整本地多副本分布式编排（含 Nginx 负载均衡与 `/s3/` 反代、2 个 `api` 副本、全部 Worker、Gateway、四大基础设施）。
- 新增 `k8s/` 目录（Kustomize 架构）：
  - `k8s/base/`：各服务 `Deployment`（含 `livenessProbe`/`readinessProbe`、`preStop` 与 `terminationGracePeriodSeconds`）、`Service`、`Ingress`（`proxy-buffering: off` + `/s3/` 反代）、`CronJob`（3 类定时任务）、CPU/Memory `HPA`、`ConfigMap`、`Secret` 样例模板；
  - `k8s/overlays/local/`（面向 `kind`/`k3d`/Docker Desktop K8s 单集群验收）与 `k8s/overlays/prod/`（多副本资源限额与外部托管底座占位）。
- 同步更新 `docs/spec/01`–`08`、`docs/spec/glossary.md`、`README.md` 与 `docs/plans/README.md`（更新 E2E 场景表映射至真实容器集成与 Playwright 浏览器 E2E 文件）。
- 更新 Playwright 浏览器 E2E（针对多副本 Docker Compose 栈运行登录、预签名上传小票、跨副本续流与 PendingAction 确认）与 `.github/workflows/ci.yml`。

**范围外（Out of scope）：**

- 不引入 Helm Chart 或 KEDA 自定义指标扩缩容。
- 不在本计划中构建 EvalOps 离线黄金评测 Runner（按维护者要求独立推进）。

## 常用命令

```bash
docker compose build
docker compose up -d
kubectl kustomize k8s/overlays/local
node scripts/check-docs.mjs
node scripts/check-deps.mjs
node scripts/typecheck-all.mjs
pnpm verify:all
```

## 实施步骤

### Step 1: 编写多目标 `Dockerfile` 与完整多副本 `docker-compose.yml`

1. 重写 `Dockerfile`：公共依赖安装与 TypeScript 构建阶段 + 7 个极简运行时目标阶段（非 root 用户运行、无多余开发依赖）；
2. 重写 `docker-compose.yml` 与 `infra/nginx/nginx.conf`（开启 SSE `proxy_buffering off`、上游 `api-1`/`api-2` 负载均衡、`/s3/` 同域反代 MinIO、前端静态资源托管）。

**Verify:** `docker compose build` 且 `docker compose up -d` → 全部容器启动并进入 `healthy` 状态。

### Step 2: 编写 `k8s/` Kustomize 清单（`base/` + `overlays/`）

创建完整 `k8s/base/`、`k8s/overlays/local/`、`k8s/overlays/prod/` 清单：
- 为 `api`、`llm-gateway`、`worker-agent`、`worker-receipt`、`worker-async` 配置 `Deployment`、`Service`、`resources.requests/limits`、`livenessProbe` (`/healthz`)、`readinessProbe` (`/readyz`) 与 `preStop` 优雅排空；
- 为 `api`、`llm-gateway`、`worker-agent`、`worker-receipt` 配置标准 CPU/Memory `HorizontalPodAutoscaler`；
- 配置 `Ingress`（Nginx Ingress 注解关闭 SSE 缓冲并映射 `/s3/`）与 3 个 `CronJob`（设 `concurrencyPolicy: Forbid`）。

**Verify:** `kubectl kustomize k8s/overlays/local` 与 `kubectl kustomize k8s/overlays/prod` → 渲染出合法 YAML 且无错误，退出码 0；若本地存在 K8s 集群（`kind`/`k3d`/Docker Desktop K8s），完成部署并校验所有 Pod Ready 与滚动升级无中断。

### Step 3: 同步更新全部 `docs/spec/`、`README.md` 与 CI 工作流

1. 全面更新 `docs/spec/01-product.md`、`02-architecture.md`、`03-security.md`、`04-delivery.md`（E2E 场景表）、`05-agent-context.md`、`06-webhook-reminders.md`、`07-vlm-receipt-intake.md`、`08-database-schema.md`（PostgreSQL 全表字典 + RLS + 索引 + ER 图）与 `glossary.md`；
2. 更新 `README.md` 快速启动（Docker Compose 多副本启动与 K8s Kustomize 部署步骤）；
3. 更新 `.github/workflows/ci.yml`：CI 中分别运行零依赖静态检查与纯函数单测、容器化基础设施集成测试及多副本 Playwright E2E。

**Verify:** `node scripts/check-docs.mjs` 与 `node scripts/check-deps.mjs` → 全部通过，退出码 0。

### Step 4: 执行多副本 Playwright E2E 与全量验收

针对 `docker compose up -d` 拉起的多副本完整栈运行：
- Playwright 浏览器端到端验收（注册登录、预签名直传小票 + 进度条 + 确认入库、对话流式推荐 + 切 Tab/断流续接 + PendingAction 确认、账号额度扣减与管理员后台调额）；
- 运行全量检查命令核实所有门禁全绿。

**Verify:** `pnpm verify:all`（含 `check:docs`、`check:deps`、`typecheck`、纯函数单测、容器集成测试、多副本 E2E 与 Playwright E2E）→ 全部通过，退出码 0。

## 测试计划

- 端到端容器测试：覆盖 `docs/spec/04-delivery.md` 全部核心闭环与分布式新增场景（`E2E-DIST-SSE-FAILOVER`、`E2E-DIST-PRESIGN-UPLOAD`、`E2E-DIST-RLS-ISOLATION`、`E2E-DIST-GATEWAY-FALLBACK`、`E2E-DIST-OUTBOX-CRON`）。
- 浏览器 E2E：`apps/web/e2e/` 在多副本 Nginx + 2x API + Workers + Gateway 栈下全绿。
- K8s 清单校验：`kubectl kustomize` 双 overlay 渲染通过 + 本地 K8s 集群探针与滚动升级验收。

## 完成标准（Done criteria）

- [ ] 多目标 `Dockerfile`、本地多副本 `docker-compose.yml` 与 `k8s/` Kustomize 清单全部验收通过
- [ ] `docs/spec/01`–`08`、`glossary.md`、`README.md` 与 CI 工作流已与 v1.0.0 代码完全对齐
- [ ] 全部静态检查、纯函数单测、真实容器集成测试与 Playwright 浏览器 E2E 实测通过
- [ ] 已在 `docs/plans/README.md` 将 M12 与 Plan 022 更新为 `DONE`

## STOP 条件

- 本地环境未安装 Docker 或 K8s 集群导致无法实测容器或集群验收时，必须如实标明未实测项并向维护者汇报，严禁宣称通过。
- `node scripts/check-docs.mjs` 报错或 `04-delivery.md` 中存在悬空测试文件路径。
- 同一项检查在尝试修复两次后依然失败。

## 维护备注（Maintenance notes）

- 本计划完成后，AgentMeal 正式完成从 v0.6.0 单进程 SQLite 架构到 v1.0.0 云原生分布式多服务架构的全部迁移，后续可独立接入自动化 EvalOps 门禁。
