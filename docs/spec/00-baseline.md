# 00. 基线（Baseline）

- 基线版本：0.6.0
- 状态：已冻结（Frozen）。已于 2026-12-25 经维护者演进至 0.6.0（在 0.5.6 基础上接受 ADR 0032–0033：小票入库三段式可插拔算子管线引擎、算子级可观测报告、用户纠错 Diff 闭环与离线黄金评测集）；任何对已冻结决策或默认铁律的修改，必须先新增 ADR 并递增基线版本号。
- 日期：2026-12-25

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
| [08-database-schema.md](08-database-schema.md) | 单一 SQLite 数据库 23 张表结构字典、ER 图、复合外键/触发器与维护契约 |
| [glossary.md](glossary.md) | 代码、UI 与文档统一使用的核心术语表 |
| [open-questions.md](open-questions.md) | 阻塞或影响后续设计的未决问题及核实证据 |

已接受及提议中的架构决策见 [../adr/README.md](../adr/README.md)。

## 冻结默认铁律

在没有新 ADR 推翻之前，以下默认约束始终成立：

1. **运行形态与统一部署边界：** 统一为 **单进程多用户自托管架构**（正式移除 v0.1.0 的单机免登录模式与 `--lan` 局域网口令模式）：单进程 `apps/server` 始终绑定本机回环 `127.0.0.1:3000`，由 Cloudflare Tunnel 接管自有域名与公网 HTTPS 终止；所有控制面表、租户业务表与强制静态加密的密文密钥表统一收口至单一 `<DATA_DIR>/agentmeal.db`（通过复合外键 + 应用层作用域仓储工厂 + CI 越权门禁保障多租户逻辑隔离），小票原图扁平存放于 `<DATA_DIR>/receipts/<yyyy-mm>/`（见 [ADR 0006](../adr/0006-single-process-tenant-per-directory-multi-user.md)、[ADR 0021](../adr/0021-unify-single-sqlite-database-and-flat-storage.md)、[ADR 0022](../adr/0022-encrypted-secret-tables-with-key-rotation.md) 与 [03-security.md](03-security.md)）。
2. **安全失败与人工确认门禁：** 外部 VLM / LLM 输出一律视为不可信数据，必须经过严格 Schema 校验；小票/截图识别结果先落为「入库草稿（`IntakeDraft`）」，Agent 发起的库存增补/盘点/扣减、餐食记录、单事务采纳（`meal_adopt`）、采购清单加购（`shopping_list_add`）与画像修改先落为「待确认动作（`PendingAction`）」，未经用户显式确认绝不静默写入正式状态（见 [ADR 0003](../adr/0003-vlm-draft-confirm-ingestion.md)、[ADR 0004](../adr/0004-four-layer-context-and-tool-gate.md)、[ADR 0015](../adr/0015-gate-conversational-inventory-mutations-via-pending-actions.md)、[ADR 0016](../adr/0016-adopt-atomic-meal-adopt-composite-action.md) 与 [ADR 0019](../adr/0019-shopping-list-and-receipt-reconciliation.md)）。
3. **技术栈与运行环境：** 采用 TypeScript 全栈 Monorepo（Node.js >= 22 LTS、pnpm workspace、严格类型模式 `strict: true`），前后端共享 `packages/protocol` 契约与 Zod Schema，主存储使用 SQLite（见 [ADR 0006](../adr/0006-single-process-tenant-per-directory-multi-user.md)）。
4. **核心架构边界：** `packages/core` 核心领域层与上下文管理引擎不依赖任何 Web UI、HTTP 框架、具体 SQLite 驱动或特定厂商模型 SDK，必须可脱离浏览器与真实外网 API 独立运行测试；Agent Loop 与多厂商模型运行时默认基于 Pi SDK（`@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`）封装在 `packages/adapters/pi` 中（见 [ADR 0005](../adr/0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md)）。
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
