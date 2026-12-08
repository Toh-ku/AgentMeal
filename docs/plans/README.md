# 实施计划（Plans）

计划是一份**无需猜测即可按步骤执行**的实施说明书，面向 Coding Agent 与人类开发者。只有当对应的 `docs/spec/` 规范稳定后才编写计划。

**保留历史原则：** 计划文件永远不删除，只在下方总表中更新状态，以便追溯每次变更的上下文与实测结论。

## 命名与格式

- 复制 [TEMPLATE.md](TEMPLATE.md) 创建新计划。
- 文件命名：`NNN-<达成的结果-kebab-case>.md`，名称必须描述**完成后什么成为事实**，而不是笼统的模块名（例如 `001-workspace-builds-and-core-rules-pass.md`）。
- 每一份 `plans/NNN-*.md` 都必须登记在下方总表中（由 CI 自动检查）。

## 状态说明

`TODO`（待执行）｜`IN PROGRESS`（进行中）｜`DONE`（已完成）｜`DONE (manual run pending)`（代码完成，待手工实测）｜`BLOCKED: <原因>`（阻塞）｜`WITHDRAWN`（已撤回）｜`SUPERSEDED BY NNN`（已被替代）。

## 计划总表

| 编号 | 达成结果 | 里程碑 | 规模 | 依赖 | 状态 |
| --- | --- | --- | --- | --- | --- |
| [001](001-workspace-protocol-sqlite-and-intake-core.md) | 搭建 Monorepo 骨架、共享契约、SQLite 存储与小票草稿入库闭环 | M1 | M | M0 基线冻结 | DONE |
| [002](002-pi-sdk-agent-context-and-pending-action-gate.md) | 接入 Pi SDK 与 DeepSeek、落地四层上下文引擎与 PendingAction 确认门禁 | M1 | L | plan 001 | DONE |
| [003](003-responsive-web-ui-for-chat-inventory-and-intake.md) | 搭建响应式 Web 前端（对话推荐、库存小票核对、画像与模型设置） | M2 | L | plan 002 | DONE |
| [004](004-lan-auth-q03-calibration-and-web-e2e.md) | 补齐局域网口令鉴权、关闭 Q03 Token 校准并落地浏览器 E2E（完成 M2） | M2 | M | plan 003, Q03 | DONE |
| [005](005-release-readiness-privacy-purge-logging-and-docs.md) | 补齐原图清理、轮转脱敏日志、离线夹具与完整发布文档（完成 M3） | M3 | M | plan 004 | DONE |
| [006](006-minipc-multi-user-control-plane-tenant-pool-and-quota.md) | 实现 MiniPC 多用户控制面、物理分目录租户池、邀请码认证与共享配额（完成 M4） | M4 | L | 基线 0.2.0, ADR 0006, plan 005 | DONE |
| [007](007-end-user-pwa-admin-console-and-cloudflare-tunnel-guide.md) | 实现免部署终端 PWA、管理员轻运维后台与 Cloudflare Tunnel 部署指南（完成 M5） | M5 | M | plan 006 | DONE |
| [008](008-p0-runtime-http-and-quota-hardening.md) | 落地 P0 生产加固（租户池租约、同会话锁、HTTP/超时/SSE 保活与配额回滚） | M6 | M | ADR 0008–0010, plan 007 | DONE |
| [009](009-p1-llm-summarizer-allergen-disambiguation-and-ops-governance.md) | 落地 P1 质量与运维治理（LLM 滚动摘要、过敏原否定消歧、原子加密密钥与 WAL 热备） | M7 | M | ADR 0011–0013, plan 008 | DONE |
| [010](010-conversational-inventory-proposals-and-quick-depletion.md) | 落地对话式库存加菜/盘点提案与库存页一键快速核销 | M8 | M | ADR 0015, plan 009 | DONE |
| [011](011-atomic-meal-adopt-composite-action-and-batch-confirm.md) | 落地「就做这道菜」单事务复合动作 meal_adopt 与多卡批量确认 | M8 | M | ADR 0016, plan 010 | IN PROGRESS |
