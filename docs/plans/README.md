# 实施计划（Plans）

计划是一份**无需猜测即可按步骤执行**的实施说明书，面向 Coding Agent 与人类开发者。只有当对应的 `docs/spec/` 规范稳定后才编写计划。

**保留历史原则：** 计划文件永远不删除，只在下方总表中更新状态，以便追溯每次变更的上下文与实测结论。

## 命名与格式

- 复制 [TEMPLATE.md](TEMPLATE.md) 创建新计划。
- 文件命名：`NNN-<达成的结果-kebab-case>.md`，名称必须描述**完成后什么成为事实**，而不是笼统的模块名（例如 `001-workspace-builds-and-core-rules-pass.md`）。
- 每一份 `plans/NNN-*.md` 都必须登记在下方总表中（由 CI 自动检查）。

## 状态说明

`TODO`（待执行）｜`IN PROGRESS`（进行中）｜`DONE`（已完成）｜`DONE (manual run pending)`（代码完成，待手工实测）｜`BLOCKED: <原因>`（阻塞）｜`WITHDRAWN`（已撤回）｜`SUPERSEDED BY NNN`（已被替代）。

## 执行与提交粒度

- **禁止将整个 Plan 压成单个大提交：** 一份计划通常涵盖计划文档、多个独立子模块、缺陷修复、测试套件与状态收尾，必须按实施步骤或职责边界拆分为**语义清晰、每步独立可编译**的原子提交（例如 `docs(plans)`、`feat(...)`、`fix(...)`、`test(...)` 各自独立提交）。
- **先验证再提交：** 每完成一个独立步骤并通过对应 `Verify` 检查后再提交，确保提交历史清晰可追溯，且便于使用 `git bisect` 定位问题。

## 里程碑

里程碑的产出、对应计划与退出验收标准统一维护在本节（不在 `docs/spec/` 重复维护）。

| 编号 | 名称 | 核心产出 | 对应计划 | 退出验收标准（Exit criteria） | 状态 |
| --- | --- | --- | --- | --- | --- |
| **M0** | 规范冻结 | 完成 `docs/spec/00–05`、`glossary`、`open-questions` 与首批 ADR（`0002–0005`） | — | 基线 `0.1.0` 经维护者评审并标记为「已冻结」 | DONE |
| **M1** | 核心闭环与后端骨架 | 搭建 TS Monorepo（`protocol`、`core`、`adapters`、`fakes`、`apps/server`）；跑通 SQLite 迁移、小票草稿入库、库存 CRUD、四层上下文拼装与 Agent Tool Loop + `PendingAction` 门禁 | 001, 002 | M1 全部自动化 E2E 与单元测试通过，并完成一次真实 VLM/LLM API 手工冒烟验证 | DONE |
| **M2** | Web 交互与上下文完善 | 完成 `apps/web` 三大核心视图（对话+Tool/确认卡片+工作记忆标签、库存+小票上传核对流、画像与餐史管理）；补齐长对话滚动压缩、临期提醒、过敏原二次拦截与局域网可选口令模式 | 003, 004 | M1 + M2 全部 E2E 场景通过，桌面与移动端视口手工走查通过 | DONE |
| **M3** | 发布就绪（v1 完成） | 补齐一键本地构建与启动脚本、原图清理与备份指南、可观测性脱敏日志、完整 `README.md` 与离线回归夹具 | 005 | 在干净环境按 `README.md` 5 分钟内完整跑通端到端主流程 | DONE |
| **M4** | 单机多用户内核与认证配额（v2） | 移除单机免登录与 `--lan` 模式；实现 `control.db`、首位管理员初始化、邀请码注册、`scrypt` 认证与滑窗限流、`TenantRuntimePool` 物理分目录隔离、共享 Key + 每日配额（可选 BYOK 覆盖）与后端多租户 E2E | 006 | 全部既有核心闭环 E2E 迁移适配通过，且多用户物理隔离、邀请码准入、配额拦截、BYOK 覆盖与管理员接口 E2E 全绿 | DONE |
| **M5** | 终端免部署 PWA 与管理员轻运维（v2） | 实现前端登录/邀请码注册页、个人配额展示、管理员轻运维后台（邀请码/用户/磁盘/配额/共享 Key）、PWA `manifest.json`、浏览器多用户 E2E 与 Cloudflare Tunnel 自托管部署指南 | 007 | 终端用户浏览器多用户闭环 Playwright E2E 通过，并在单机 + Cloudflare Tunnel 架构指南下可完整自托管运行 | DONE |
| **M6** | P0 生产加固（v0.2.1） | 落地 ADR 0008–0010：租户池引用计数租约、同会话并发锁（`409`）、停机排空与定时回收、HTTP 包体上限/安全头/同源校验、模型硬超时、SSE 串行保活、共享配额预留-失败回滚与 IANA 时区切日 | 008 | 全量既有单元/E2E/Playwright 回归通过，且新增 5 项生产加固 E2E 场景全绿 | DONE |
| **M7** | P1 质量与运维治理（v0.2.2） | 落地 ADR 0011–0013：`PiContextSummarizer` 真 LLM 滚动摘要与确定性降级、过敏原回复文本层否定语境消歧、原子化加密密钥存储、零停机 WAL 一致性热备脚本（`pnpm backup`）与可选小票自动留存清理 | 009 | 全量既有单元/E2E/Playwright 回归通过，且新增 3 项 P1 质量与运维 E2E 及热备/加密单测全绿 | DONE |
| **M8** | 饮食闭环体验升级（v0.3.0） | 落地 ADR 0015–0016：对话式加菜/盘点提案（`inventory_propose_add` / `inventory_propose_adjust`）、库存一键 `-1`/用完/扔了与 5 秒撤销、单事务复合确认动作 `meal_adopt`（`meal_propose_adopt`）与多卡批量确认 | 010, 011 | 对话管库存、组合确认卡原子事务与全量单元/E2E/Playwright 回归全绿 | DONE |
| **M9** | 新手引导、多图入库与 Docker 部署（v0.3.1） | 落地 ADR 0017–0018 与 Docker 一键部署：租户画像持久化 3 步新手引导、客户端小票预压缩与多图合并草稿、Docker Compose + 可选 Tunnel 容器部署 | 未走计划，直接实现 | 新增 4 项新手引导与多图入库 E2E（含 Playwright）与 Docker 冒烟检查全绿 | DONE |
| **M10** | 采购清单核销联动与临期 Webhook 轻推送（v0.4.0） | 落地 ADR 0019–0020：采购清单 CRUD、对话加购 `PendingAction` 门禁（含过敏原拦截）、小票入库单事务自动核销、可选临期 Webhook 每日轻推送与出站 SSRF 防护 | 012 | 新增 4 项采购清单核销、临期推送、SSRF 拦截与浏览器 E2E 场景及 `pnpm verify:all` 全绿 | DONE |
| **M11** | 单库 SQLite 重构、统一共享模型、密文密钥入库、Webhook 网关边界与灾备治理（v0.5.0–v0.5.2） | 落地 ADR 0021–0026：取消 `users/<userId>/` 目录与 `TenantRuntimePool` 合并为单一 `agentmeal.db` + 扁平 `receipts/`；复合外键 + 作用域仓储防串户；取消普通用户 BYOK 统一使用管理员共享模型与配额；`system_secrets`/`user_secrets` 强制信封加密入库与主密钥轮换；全表约束、查询下推、事务边界修复与异步 `scrypt`；一致热备（含原图）+ `restore` + 孤儿清理/配额；临期 Webhook 凭据网关边界与轻量有界并发巡检 | 013, 014, 015 | 新增单库越权隔离、事务/查询加固、统一共享模型、密文密钥轮换、热备恢复与孤儿配额 E2E 及 `pnpm verify:all` 全绿 | DONE |
| **v0.5.3–v0.5.5** | 视觉低思考收敛、对话渲染体验与低 TTFT 上下文优化 | 落地 ADR 0027–0030：跨厂商通用视觉低思考与 `16384` 输出上限（对话 `16384` / 摘要 `2048`）、前端 Streamdown 流式渲染与折叠式工具活动条（流式结束后展示新 `PendingAction` 卡片）、L1 去工程化提示词、尾部动态在库清单注入与工具收敛优先并行策略 | 未走计划，直接实现 | 全量单测、E2E 与前端构建回归全绿 | DONE |
| **v0.5.6** | 对话后台解耦运行、断线续流与非阻塞切换体验 | 落地 ADR 0031：服务端 `ConversationRunManager` 解耦推理与 SSE 连接、按序号断线续流（`/stream`）、显式取消（`/cancel`）与单用户并发上限（3），前端按 `conversationId` 维护全局流状态并解除切 Tab / 切会话 / 刷新中断 | 016 | 新增后端断线续流与浏览器非阻塞切换 E2E 及 `pnpm verify:all` 全绿 | DONE |
| **v0.6.0** | 三段式小票算子管线引擎、纠错闭环与离线黄金评测集 | 落地 ADR 0032–0033：在 `packages/core` 建立标准 `ReceiptPipeline` + `ReceiptOperator` 三段式引擎（前置去重/质量门禁/缓存复用 + 条目级容错抽取 + 7 个确定性后置清洗富化算子）、算子级可观测报告、`confirmDraft` 用户纠错 Diff 闭环与 `pnpm eval:receipt-pipeline` 离线黄金评测门禁 | 017 | 离线黄金评测集（≥ 25 Case）全部门槛通过、新增管线与纠错闭环 E2E 及 `pnpm verify:all` 全绿 | DONE |
| **M12（v1.0.0）** | 云原生分布式多服务架构重构 | 落地 ADR 0034–0041：全面异步化核心端口并移除 SQLite 与 `packages/fakes`；接入 PostgreSQL（`FORCE RLS` + 双角色 + 预装 `pgvector`/FTS）、MinIO（同域反代预签名直传）、Kafka（KRaft 事件总线/队列/DLQ）与 Redis（锁/Lua 限流/幂等/PubSub）；拆分无状态 Core API、独立 `worker-agent`/`worker-receipt`/`worker-async`/CronJob 与独立无状态 `llm-gateway`（账号 Token 额度账本）；交付多目标 Docker 与 K8s Kustomize + CPU/Memory HPA 及真实容器多副本 E2E 闭环 | 018, 019, 020, 021, 022 | 多副本 API 强杀不断流、预签名直传零二进制穿透、PG RLS 强隔离、Gateway 熔断降级与账本结算、Outbox/CronJob 防重入、Kustomize 清单与全量真实容器/Playwright E2E 全绿 | DONE |

## 计划总表

| 编号 | 达成结果 | 里程碑 | 规模 | 依赖 | 状态 |
| --- | --- | --- | --- | --- | --- |
| [001](001-workspace-protocol-sqlite-and-intake-core.md) | 搭建 Monorepo 骨架、共享契约、SQLite 存储与小票草稿入库闭环 | M1 | M | M0 基线冻结 | DONE |
| [002](002-pi-sdk-agent-context-and-pending-action-gate.md) | 接入 Pi SDK 与 DeepSeek、落地四层上下文引擎与 PendingAction 确认门禁 | M1 | L | plan 001 | DONE |
| [003](003-responsive-web-ui-for-chat-inventory-and-intake.md) | 搭建响应式 Web 前端（对话推荐、库存小票核对、画像与模型设置） | M2 | L | plan 002 | DONE |
| [004](004-lan-auth-q03-calibration-and-web-e2e.md) | 补齐局域网口令鉴权、关闭 Q03 Token 校准并落地浏览器 E2E（完成 M2） | M2 | M | plan 003, Q03 | DONE |
| [005](005-release-readiness-privacy-purge-logging-and-docs.md) | 补齐原图清理、轮转脱敏日志、离线夹具与完整发布文档（完成 M3） | M3 | M | plan 004 | DONE |
| [006](006-minipc-multi-user-control-plane-tenant-pool-and-quota.md) | 实现服务器多用户控制面、物理分目录租户池、邀请码认证与共享配额（完成 M4） | M4 | L | 基线 0.2.0, ADR 0006, plan 005 | DONE |
| [007](007-end-user-pwa-admin-console-and-cloudflare-tunnel-guide.md) | 实现免部署终端 PWA、管理员轻运维后台与 Cloudflare Tunnel 部署指南（完成 M5） | M5 | M | plan 006 | DONE |
| [008](008-p0-runtime-http-and-quota-hardening.md) | 落地 P0 生产加固（租户池租约、同会话锁、HTTP/超时/SSE 保活与配额回滚） | M6 | M | ADR 0008–0010, plan 007 | DONE |
| [009](009-p1-llm-summarizer-allergen-disambiguation-and-ops-governance.md) | 落地 P1 质量与运维治理（LLM 滚动摘要、过敏原否定消歧、原子加密密钥与 WAL 热备） | M7 | M | ADR 0011–0013, plan 008 | DONE |
| [010](010-conversational-inventory-proposals-and-quick-depletion.md) | 落地对话式库存加菜/盘点提案与库存页一键快速核销 | M8 | M | ADR 0015, plan 009 | DONE |
| [011](011-atomic-meal-adopt-composite-action-and-batch-confirm.md) | 落地「就做这道菜」单事务复合动作 meal_adopt 与多卡批量确认 | M8 | M | ADR 0016, plan 010 | DONE |
| [012](012-shopping-list-reconciliation-and-expiring-webhook.md) | 落地采购清单自动核销联动与临期 Webhook 轻推送（含 SSRF 防护） | M10 | L | ADR 0019, ADR 0020, 基线 0.4.0 | DONE |
| [013](013-single-sqlite-database-flat-storage-and-schema-hardening.md) | 落地单一 SQLite 数据库、扁平化附件存储与约束/查询/认证加固 | M11 | L | ADR 0021, ADR 0023, 基线 0.5.0 | DONE |
| [014](014-encrypted-secret-tables-and-master-key-rotation.md) | 移除普通用户 BYOK 并落地敏感密钥强制信封加密入库与主密钥轮换 | M11 | M | ADR 0022, ADR 0025, 基线 0.5.1, plan 013 | DONE |
| [015](015-consistent-backup-restore-orphan-cleanup-and-legacy-migration.md) | 落地一致性热备恢复、孤儿原图/配额治理与 v0.4 遗留数据清理脚本 | M11 | M | ADR 0024, plan 013, plan 014 | DONE |
| [016](016-detached-conversation-runs-and-non-blocking-chat-navigation.md) | 落地对话后台解耦运行、SSE 断线续流与非阻塞切换体验 | v0.5.6 | M | ADR 0031, ADR 0008–0010 | DONE |
| [017](017-operator-based-receipt-pipeline-and-offline-eval.md) | 落地三段式小票算子管线引擎、可观测纠错闭环与离线黄金评测集 | v0.6.0 | L | ADR 0032, ADR 0033, ADR 0003, ADR 0018, ADR 0019 | DONE |
| [018](018-async-core-ports-and-distributed-contracts.md) | 完成核心端口异步化、v1 分布式契约扩展与单进程遗留清理 | M12（v1.0.0） | L | 基线 1.0.0, ADR 0034–0041 | DONE |
| [019](019-postgres-rls-minio-redis-kafka-adapters.md) | 落地 PostgreSQL（RLS）、MinIO、Kafka 与 Redis 基础设施适配器及容器集成测试 | M12（v1.0.0） | L | plan 018, ADR 0034–0036, ADR 0041 | DONE |
| [020](020-stateless-llm-gateway-and-account-token-credits.md) | 落地独立无状态 LLM Gateway、账号 Token 额度账本与 Mock LLM 测试服 | M12（v1.0.0） | M | plan 018, plan 019, ADR 0038, ADR 0039, ADR 0041 | DONE |
| [021](021-stateless-api-workers-cronjob-and-web-async-ui.md) | 拆解无状态 Core API、三大独立异步 Worker、CronJob 与前端异步交互 | M12（v1.0.0） | L | plan 018–020, ADR 0035–0037, ADR 0039, ADR 0040 | DONE |
| [022](022-docker-kustomize-hpa-specs-and-full-e2e-verification.md) | 交付多服务 Docker、Kubernetes（Kustomize + HPA）编排与 v1.0.0 全量文档/E2E 闭环 | M12（v1.0.0） | M | plan 018–021, ADR 0040, ADR 0041 | DONE |
| [023](023-self-service-registration-and-declarative-admin.md) | 落地自助注册（用户名 + 密码）与声明式管理员初始化（移除邀请码与网页抢注） | v1.0.1 | M | ADR 0042 | DONE |
| [024](024-web-ui-redesign-dual-theme-and-sidebar-shell.md) | 全量重设计 Web UI 交互布局与浅色/深色双主题系统 | v1.0.9 | L | ADR 0007, ADR 0028, ADR 0050, ADR 0051 | DONE |
| [025](025-registration-email-verification.md) | 注册接入邮箱 6 位验证码校验、可插拔 SMTP/Resend 发信端口与用户名/邮箱双标识登录 | v1.0.11 | M | ADR 0042, ADR 0048, ADR 0053 | DONE |
