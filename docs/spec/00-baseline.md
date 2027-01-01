# 00. 基线（Baseline）

- 基线版本：1.0.11
- 状态：已冻结（Frozen）。已于 2027-01-01 经维护者演进至 1.0.11（在 1.0.10 基础上接受 ADR 0053，为自助注册接入邮箱 6 位数字验证码校验、可插拔 SMTP/Resend 邮件发送端口与「用户名或邮箱 + 密码」登录）；任何对已冻结决策或默认铁律的修改，必须先新增 ADR 并递增基线版本号。
- 日期：2027-01-01

## 什么是基线

基线是首批实现必须严格遵守的一组规范（`docs/spec/`）与架构决策（`docs/adr/`）。一旦基线进入「已冻结（Frozen）」状态，任何对已冻结决策或默认铁律的修改，都必须先通过一篇新的 ADR，并递增基线版本号。

## 规范目录

| 文档 | 主题 |
| --- | --- |
| [01-product.md](01-product.md) | 问题定义、目标用户、v1 目标、非目标、成功指标与产品原则 |
| [02-architecture.md](02-architecture.md) | 系统分层、进程与模块、依赖规则、核心接口与存储方案 |
| [03-security.md](03-security.md) | 信任边界、密钥与敏感信息、失败降级与审计日志 |
| [04-delivery.md](04-delivery.md) | 计划完成定义、测试策略与 E2E 验收场景表 |
| [05-agent-context.md](05-agent-context.md) | Agent 编排循环、四层上下文管理、Tool 契约与写操作确认门禁 |
| [06-webhook-reminders.md](06-webhook-reminders.md) | 临期食材 Webhook 轻推送架构、通道格式、调度退避与出站 SSRF 防护 |
| [07-vlm-receipt-intake.md](07-vlm-receipt-intake.md) | VLM 小票与订单截图识别、多图合并草稿、确认核销与原图隐私治理 |
| [08-database-schema.md](08-database-schema.md) | PostgreSQL 16 数据库（FORCE RLS + 双角色 + pgvector/FTS）27 张表结构字典、ER 图、复合外键/触发器与维护契约 |
| [glossary.md](glossary.md) | 代码、UI 与文档统一使用的核心术语表 |
| [open-questions.md](open-questions.md) | 阻塞或影响后续设计的未决问题及核实证据 |

已接受及提议中的架构决策见 [../adr/README.md](../adr/README.md)。

## 冻结默认铁律

在没有新 ADR 推翻之前，以下默认约束始终成立：

1. **运行形态与分布式基础设施边界：** 全面采用 **云原生无状态多副本分布式架构**，拆解为无状态 `apps/server`（Core API）、独立异步 Worker 群组（`apps/worker-agent`、`apps/worker-receipt`、`apps/worker-async`）、独立无状态 `apps/llm-gateway` 与独立 `apps/cron` 定时/初始化 CLI，经 Nginx 反向代理对外提供 HTTPS 与 SSE 服务；主库采用 PostgreSQL（`FORCE RLS` + 双角色隔离 + 复合外键 + 预装 `pgvector`/FTS），凭证原图采用 MinIO 对象存储与同域反代预签名直传，异步事件总线与任务队列采用 Kafka（KRaft），分布式锁/限流/幂等/会话缓存与实时通知采用 Redis（见 [ADR 0034](../adr/0034-adopt-postgresql-with-rls-and-async-ports.md)–[0039](../adr/0039-replace-daily-count-quota-with-account-token-credits.md)、[ADR 0049](../adr/0049-standardize-docker-compose-delivery-and-drop-kubernetes.md) 与 [03-security.md](03-security.md)）。
2. **安全失败与人工确认门禁：** 外部 VLM / LLM 输出一律视为不可信数据，必须经过严格 Schema 校验；小票/截图识别结果先落为「入库草稿（`IntakeDraft`）」，Agent 发起的库存增补/盘点/扣减、餐食记录、单事务采纳（`meal_adopt`）、采购清单加购（`shopping_list_add`）与画像修改先落为「待确认动作（`PendingAction`）」，未经用户显式确认绝不静默写入正式状态（见 [ADR 0003](../adr/0003-vlm-draft-confirm-ingestion.md)、[ADR 0004](../adr/0004-four-layer-context-and-tool-gate.md)、[ADR 0015](../adr/0015-gate-conversational-inventory-mutations-via-pending-actions.md)、[ADR 0016](../adr/0016-adopt-atomic-meal-adopt-composite-action.md) 与 [ADR 0019](../adr/0019-shopping-list-and-receipt-reconciliation.md)）。
3. **技术栈、交付与测试策略：** 采用 TypeScript 全栈 Monorepo（Node.js >= 22 LTS、pnpm workspace、严格类型模式 `strict: true`），前后端共享 `packages/protocol` 契约与 Zod Schema；以多目标 Docker 镜像与 `docker-compose.yml` 多服务编排作为标准交付形态；移除 `packages/fakes`，采用零依赖纯函数单测加 Docker 真实基础设施集成/多副本 E2E 测试体系（见 [ADR 0034](../adr/0034-adopt-postgresql-with-rls-and-async-ports.md)、[ADR 0041](../adr/0041-remove-fakes-and-test-against-real-containers.md) 与 [ADR 0049](../adr/0049-standardize-docker-compose-delivery-and-drop-kubernetes.md)）。
4. **核心架构边界：** `packages/core` 核心领域层与上下文管理引擎全面采用异步端口（`Promise<T>`），不依赖任何 Web UI、HTTP 框架、数据库/队列/对象存储驱动（`pg`、`ioredis`、Kafka/S3 SDK）或特定厂商模型 SDK；Agent Loop 运行在 `apps/worker-agent`（基于 Pi SDK），所有上游模型调用统一收口至独立 `apps/llm-gateway` 并以账号额度（Token 积分）账本治理（见 [ADR 0005](../adr/0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md)、[ADR 0034](../adr/0034-adopt-postgresql-with-rls-and-async-ports.md)、[ADR 0038](../adr/0038-extract-stateless-llm-gateway-with-usage-ledger.md) 与 [ADR 0039](../adr/0039-replace-daily-count-quota-with-account-token-credits.md)）。
5. **上下文驱动而非纯问答：** Agent 必须通过四层上下文管理（静态红线、持久化记忆摘要、当餐工作记忆、滑动窗口 + 滚动压缩 + 按需 Tool 取数）运作，严禁将全量数据库内容硬塞入 Prompt（见 [05-agent-context.md](05-agent-context.md)）。
6. **文档与协作约定：** 遵循 [ADR 0001](../adr/0001-record-architecture-decisions.md) 与 [AGENTS.md](../../AGENTS.md)，核心契约、规范、测试与代码在同一次提交中同步演进。

## 版本历史

本表只记录「版本 → 里程碑 → ADR 状态变化」。各里程碑的产出、退出标准与对应计划见 [../plans/README.md](../plans/README.md#里程碑)，不在此重复。

每篇 `Accepted` 或 `Rejected` 的 ADR 都必须出现在本表「ADR 变化」列中（由 `pnpm check:docs` 自动检查）。

| 版本 | 日期 | 里程碑 | ADR 变化 |
| --- | --- | --- | --- |
| 0.1.0 | 2026-12-06 | M0–M3（v1 单机版） | 接受 0001–0005 |
| 0.2.0 | 2026-12-06 | M4–M5（v2 多用户自托管） | 接受 0006–0007；0002 改为 `Superseded by 0006` |
| 0.2.1 | 2026-12-07 | M6（P0 生产加固） | 接受 0008–0010 |
| 0.2.2 | 2026-12-07 | M7（P1 质量与运维治理） | 接受 0011–0013 |
| 0.3.0 | 2026-12-08 | M8（饮食闭环体验升级） | 接受 0015–0016；拒绝 0014 |
| 0.3.1 | 2026-12-09 | M9（新手引导与多图入库） | 接受 0017–0018 |
| 0.4.0 | 2026-12-11 | M10（采购清单核销联动与临期 Webhook 轻推送） | 接受 0019–0020 |
| 0.5.0 | 2026-12-13 | M11（单库 SQLite 重构、密文密钥入库、查询/事务加固与灾备治理） | 接受 0021–0024 |
| 0.5.1 | 2026-12-13 | M11（取消普通用户个人模型 API 配置，统一管理员共享模型配置） | 接受 0025 |
| 0.5.2 | 2026-12-13 | M11 演进（单库 Webhook 凭据网关边界与轻量有界并发巡检重构） | 接受 0026 |
| 0.5.3 | 2026-12-15 | 视觉小票识别跨厂商通用低思考策略与 16384 输出上限 | 接受 0027 |
| 0.5.4 | 2026-12-15 | 对话体验升级：Streamdown 流式渲染、折叠工具活动条与 L1 去工程化提示词 | 接受 0028–0029 |
| 0.5.5 | 2026-12-15 | 尾部动态在库清单注入与工具收敛优先并行策略 | 接受 0030 |
| 0.5.6 | 2026-12-22 | 对话后台解耦运行、SSE 断线续流与前端按会话流状态管理 | 接受 0031 |
| 0.6.0 | 2026-12-25 | 小票三段式算子管线引擎、算子级可观测、用户纠错 Diff 与离线黄金评测集 | 接受 0032–0033 |
| 1.0.0 | 2026-12-25 | 云原生分布式架构基线（PG RLS + MinIO + Kafka/Redis + 独立 Workers & LLM Gateway + 账号额度 + Kustomize/HPA + 真实容器测试） | 接受 0034–0041；0006/0008/0026/0031 改为 `Superseded by 0037`；0021/0023/0024 改为 `Superseded by 0034`；0010/0025 改为 `Superseded by 0039` |
| 1.0.1 | 2026-12-25 | 取缔邀请码注册与公网网页抢注管理员，采用开放自助注册（用户名 + 密码）加声明式管理员初始化 | 接受 0042 |
| 1.0.2 | 2026-12-25 | 抽离独立一次性 `cron bootstrap` 初始化入口（迁移/建桶/建 Topic/管理员种子）与 K8s `Job` | 接受 0043 |
| 1.0.3 | 2026-12-25 | 移除无写入口的 `system_secrets` 表与 `PgSystemSecretStore`，模型池唯一由部署配置托管 | 接受 0044 |
| 1.0.4 | 2026-12-25 | 从 `apps/server` 剥离 Node 静态前端托管，统一由 Nginx 边缘层托管 SPA | 接受 0045 |
| 1.0.5 | 2026-12-25 | 按领域拆分 `apps/server` 单体路由并移除 Webhook 进程内缓存与 Pub/Sub 失效链路 | 接受 0046 |
| 1.0.6 | 2026-12-25 | 容器服务默认监听 `0.0.0.0` 并移除 `docker-compose.yml` 的 `cloudflared` 侧车 | 接受 0047 |
| 1.0.7 | 2026-12-25 | 引入 Redis 活跃会话读缓存（即时失效）并理顺历史 ADR 0013 状态 | 接受 0048；0013 改为 `Superseded by 0034` |
| 1.0.8 | 2026-12-26 | 统一采用 Docker Compose 多服务交付并移除 Kubernetes / Kustomize / HPA 清单 | 接受 0049；0040 改为 `Superseded by 0049` |
| 1.0.9 | 2026-12-27 | 全量重设计 Web UI 交互布局（可折叠会话历史侧栏、双栏设置页与全站组件升级）及浅色/深色双主题 | 接受 0050–0051 |
| 1.0.10 | 2026-12-29 | 极简单主舞台对话外壳（侧栏底部账号入口弹窗化库存/设置/后台）、全栈移除会话归档状态并修复交互缺陷 | 接受 0052；0051 改为 `Superseded by 0052` |
| 1.0.11 | 2027-01-01 | 自助注册接入邮箱 6 位验证码校验、可插拔 SMTP/Resend 邮件发送端口与用户名/邮箱双标识账密登录 | 接受 0053 |
