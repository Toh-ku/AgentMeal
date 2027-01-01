# 架构决策记录（ADR）

格式与维护规则见 [ADR 0001](0001-record-architecture-decisions.md)。新增决策时请复制 [TEMPLATE.md](TEMPLATE.md)，并在下方索引表中登记。

状态取值：`Proposed`（提议）｜`Accepted`（已接受）｜`Superseded by NNNN`（已被取代）｜`Rejected`（已拒绝）。

「影响规范」列填写受该决策约束的 `docs/spec/01`–`08` 规范编号（未生效或已废弃填 `—`）；`pnpm check:docs` 会自动校验该列与各规范页顶部「适用 ADR」双向一致，并检查所有 `Accepted` / `Rejected` ADR 均已登记在 [00-baseline.md](../spec/00-baseline.md#版本历史)。

| ADR | 标题 | 影响规范 | 状态 |
| --- | --- | --- | --- |
| [0001](0001-record-architecture-decisions.md) | 记录架构决策（ADR 规范） | 01, 02, 03, 04, 05, 06, 07, 08 | Accepted |
| [0002](0002-local-first-web-and-ts-monorepo.md) | 采用本地优先 Web 应用形态与 TypeScript 全栈 Monorepo + SQLite | — | Superseded by 0006 |
| [0003](0003-vlm-draft-confirm-ingestion.md) | 小票与订单截图采用可插拔 VLM 识别加草稿人工确认入库 | 01, 02, 03, 07 | Accepted |
| [0004](0004-four-layer-context-and-tool-gate.md) | 采用四层上下文管理架构与写操作确认门禁（PendingAction） | 01, 02, 03, 05 | Accepted |
| [0005](0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md) | 直接采用 Pi SDK（`pi-agent-core` + `pi-ai`）驱动 Agent Loop 与多厂商模型适配 | 02, 05, 07 | Accepted |
| [0006](0006-single-process-tenant-per-directory-multi-user.md) | 统一为单进程多用户物理分目录隔离架构（移除单机与 `--lan` 模式） | — | Superseded by 0037 |
| [0007](0007-chatgpt-inspired-mobile-first-web-ui-system.md) | 采用参考 ChatGPT 的极简全端 Web 设计系统与移动优先交互规范 | 01, 04 | Accepted |
| [0008](0008-tenant-pool-refcount-conversation-lock-and-graceful-shutdown.md) | 租户池引用计数保护、同会话串行锁与优雅停机机制 | — | Superseded by 0037 |
| [0009](0009-http-hardening-model-timeouts-and-sse-keepalive.md) | HTTP 入口防护、上游模型超时与 SSE 串行保活策略 | 02, 03, 07 | Accepted |
| [0010](0010-quota-reservation-rollback-and-timezone-reset.md) | 共享配额预留-提交-失败回滚与本地时区切日策略 | — | Superseded by 0039 |
| [0011](0011-llm-context-summarizer-with-deterministic-fallback.md) | 启用 LLM 滚动摘要压缩器并保留确定性降级路径 | 05 | Accepted |
| [0012](0012-allergen-text-guard-negation-disambiguation.md) | 过敏原文本层否定语境消歧与流式安全提示规范 | 03, 05 | Accepted |
| [0013](0013-atomic-secrets-wal-hot-backup-and-retention-governance.md) | 原子化密钥存储、WAL 一致性热备与数据生命周期治理 | — | Superseded by 0034 |
| [0014](0014-account-self-service-client-compression-and-proactive-extensions.md) | 账号自助运维、客户端小票预压缩与主动提醒演进边界 | — | Rejected |
| [0015](0015-gate-conversational-inventory-mutations-via-pending-actions.md) | 对话式库存增补与盘点统一纳入 PendingAction 确认门禁 | 03, 05 | Accepted |
| [0016](0016-adopt-atomic-meal-adopt-composite-action.md) | 采纳菜品并扣库存采用单事务复合动作 meal_adopt | 03, 05 | Accepted |
| [0017](0017-first-run-user-onboarding-in-profile.md) | 首次使用新手引导采用租户画像持久化与非阻塞三步内联向导 | 01, 02, 03 | Accepted |
| [0018](0018-client-receipt-precompression-and-multi-image-merge.md) | 客户端小票预压缩与服务端多图合并入库草稿 | 01, 02, 03, 07 | Accepted |
| [0019](0019-shopping-list-and-receipt-reconciliation.md) | 采购清单与小票入库自动核销联动 | 01, 02, 03, 05, 07 | Accepted |
| [0020](0020-expiring-webhook-reminder-and-ssrf-guard.md) | 临期食材可选 Webhook 轻推送与出站 SSRF 防护 | 01, 02, 03, 06 | Accepted |
| [0021](0021-unify-single-sqlite-database-and-flat-storage.md) | 合并为单一 SQLite 数据库与扁平化附件目录 | — | Superseded by 0034 |
| [0022](0022-encrypted-secret-tables-with-key-rotation.md) | 敏感密钥强制信封加密入库并支持主密钥轮换 | 02, 03, 06, 08 | Accepted |
| [0023](0023-sqlite-schema-integrity-query-pushdown-and-async-hasher.md) | SQLite 约束与索引重构、查询下推及事务/认证非阻塞加固 | — | Superseded by 0034 |
| [0024](0024-consistent-backup-restore-and-receipt-storage-governance.md) | 一致性完整热备恢复、孤儿原图清理与租户存储配额治理 | — | Superseded by 0034 |
| [0025](0025-remove-user-byok-and-use-admin-shared-provider.md) | 取消普通用户个人模型 API 配置，统一使用管理员共享模型配置 | — | Superseded by 0039 |
| [0026](0026-webhook-gateway-boundary-and-lightweight-reminder-sweep.md) | 单库架构下临期 Webhook 凭据网关边界与轻量巡检重构 | — | Superseded by 0037 |
| [0027](0027-provider-agnostic-vision-low-reasoning-and-output-budget.md) | 视觉小票识别采用跨厂商通用低思考策略、精简提示词与 16384 输出上限 | 07 | Accepted |
| [0028](0028-streamdown-markdown-and-collapsible-tool-activity-ui.md) | 前端对话消息采用 Streamdown 流式渲染与折叠式工具活动条 | 01, 04 | Accepted |
| [0029](0029-natural-conversational-persona-and-pacing-in-l1-policy.md) | 核心 L1 提示词分离「沟通风格与节奏」与「后台安全规则」 | 05 | Accepted |
| [0030](0030-tail-inventory-snapshot-and-tool-scoping-for-low-ttft.md) | 尾部动态在库清单注入与工具收敛优先并行策略 | 05 | Accepted |
| [0031](0031-detached-conversation-runs-sse-reattach-and-per-conversation-web-store.md) | 对话后台解耦运行、SSE 断线续流与前端按会话流状态管理 | — | Superseded by 0037 |
| [0032](0032-operator-based-receipt-intake-pipeline.md) | 小票入库采用三段式可插拔算子管线引擎（ReceiptPipeline） | 02, 03, 07 | Accepted |
| [0033](0033-receipt-pipeline-observability-feedback-diff-and-offline-eval.md) | 小票管线引入算子级可观测报告、用户纠错 Diff 闭环与离线黄金评测集 | 03, 04, 07 | Accepted |
| [0034](0034-adopt-postgresql-with-rls-and-async-ports.md) | 采用 PostgreSQL（RLS + 双角色 + 异步连接池）取代 SQLite | 02, 03, 04, 08 | Accepted |
| [0035](0035-adopt-minio-object-storage-and-presigned-direct-upload.md) | 采用 MinIO 对象存储与同域反代预签名直传取代本地磁盘附件 | 02, 03, 04, 07 | Accepted |
| [0036](0036-adopt-kafka-event-bus-and-redis-coordination.md) | 采用 Kafka 承担异步事件总线与任务队列，Redis 专注低延迟协同 | 02, 03, 06 | Accepted |
| [0037](0037-decompose-stateless-api-async-workers-and-cronjob.md) | 拆解为无状态 Core API、独立异步 Worker 群组与 K8s CronJob | 01, 02, 03, 04, 05, 06, 07 | Accepted |
| [0038](0038-extract-stateless-llm-gateway-with-usage-ledger.md) | 拆分独立无状态 LLM Gateway 统一收口模型路由、熔断与成本账本 | 02, 03, 05, 07, 08 | Accepted |
| [0039](0039-replace-daily-count-quota-with-account-token-credits.md) | 以平台账号额度（Token 积分）取代共享每日次数配额 | 01, 02, 03, 04, 07, 08 | Accepted |
| [0040](0040-adopt-kustomize-hpa-and-stdout-json-logging.md) | 采用多服务 Docker 与 Kubernetes（Kustomize + HPA）云原生交付 | — | Superseded by 0049 |
| [0041](0041-remove-fakes-and-test-against-real-containers.md) | 移除 `packages/fakes` 并采用纯函数单测加真实容器集成测试体系 | 02, 04 | Accepted |
| [0042](0042-self-service-registration-and-declarative-admin.md) | 取缔邀请码与网页初始化管理员，采用自助注册加声明式管理员初始化 | 01, 02, 03, 04, 08 | Accepted |
| [0043](0043-extract-one-shot-bootstrap-command.md) | 抽离独立一次性 `bootstrap` 初始化入口，消除 `api-1` 特权与启动期 DDL | 02, 04 | Accepted |
| [0044](0044-remove-unused-system-secrets-store.md) | 移除无写入口的 `system_secrets` 表与 `PgSystemSecretStore` | 02, 03, 08 | Accepted |
| [0045](0045-remove-static-web-hosting-from-api.md) | 从 `apps/server` 剥离 Node 静态前端托管，统一由边缘层提供 SPA | 02, 04 | Accepted |
| [0046](0046-split-api-routes-and-drop-webhook-memory-cache.md) | 按领域拆分 `apps/server` 单体路由并移除 Webhook 进程内缓存链路 | 02, 03, 06 | Accepted |
| [0047](0047-simplify-container-bind-host-and-drop-cloudflared.md) | 容器默认监听 `0.0.0.0` 并移除 `docker-compose.yml` 的 `cloudflared` 侧车 | 02, 03, 04 | Accepted |
| [0048](0048-redis-session-cache-and-supersede-adr-0013.md) | 采用 Redis 活跃会话读缓存（即时失效）并理顺历史 ADR 0013 状态 | 02, 03 | Accepted |
| [0049](0049-standardize-docker-compose-delivery-and-drop-kubernetes.md) | 统一采用 Docker Compose 多服务交付并移除 Kubernetes 清单 | 01, 02, 03, 04 | Accepted |
| [0050](0050-semantic-dual-theme-and-no-fouc-boot.md) | 语义双主题 Token 体系、三态深色模式与 CSP 兼容首帧防闪白 | 01, 04 | Accepted |
| [0051](0051-collapsible-chat-history-sidebar-and-settings-shell.md) | 升级 ChatGPT 风格应用外壳、侧栏内嵌会话历史与全站交互布局 | — | Superseded by 0052 |
| [0052](0052-minimal-chat-shell-modal-settings-and-drop-archive.md) | 采用极简单主舞台对话外壳、账号入口收口弹窗与移除会话归档状态 | 01, 04, 08 | Accepted |
| [0053](0053-email-verification-for-registration.md) | 注册接入邮箱验证码校验与可插拔邮件发送端口 | 01, 02, 03, 04, 08 | Accepted |
