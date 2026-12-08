# 00. 基线（Baseline）

- 基线版本：0.3.0
- 状态：已冻结（Frozen）。已于 2026-12-08 经维护者演进至 0.3.0（累计完成 M0–M8）；任何对已冻结决策或默认铁律的修改，必须先新增 ADR 并递增基线版本号。
- 日期：2026-12-08

## 什么是基线

基线是首批实现必须严格遵守的一组规范（`docs/spec/`）与架构决策（`docs/adr/`）。一旦基线进入「已冻结（Frozen）」状态，任何对已冻结决策或默认铁律的修改，都必须先通过一篇新的 ADR，并递增基线版本号。

## 规范目录

| 文档 | 主题 |
| --- | --- |
| [01-product.md](01-product.md) | 问题定义、目标用户、v1 目标、非目标、成功指标与产品原则 |
| [02-architecture.md](02-architecture.md) | 系统分层、进程与模块、依赖规则、核心接口与存储方案 |
| [03-security.md](03-security.md) | 信任边界、密钥与敏感信息、失败降级与审计日志 |
| [04-delivery.md](04-delivery.md) | 里程碑、计划完成定义、测试策略与 E2E 验收场景表 |
| [05-agent-context.md](05-agent-context.md) | Agent 编排循环、四层上下文管理、Tool 契约与写操作确认门禁 |
| [glossary.md](glossary.md) | 代码、UI 与文档统一使用的核心术语表 |
| [open-questions.md](open-questions.md) | 阻塞或影响后续设计的未决问题及核实证据 |

已接受及提议中的架构决策见 [../adr/README.md](../adr/README.md)。

## 冻结默认铁律（0.3.0 演进）

在没有新 ADR 推翻之前，以下默认约束始终成立：

1. **运行形态与统一部署边界：** 统一为 **MiniPC 单进程多用户自托管架构**（正式移除 v0.1.0 的单机免登录模式与 `--lan` 局域网口令模式）：单进程 `apps/server` 始终绑定本机回环 `127.0.0.1:3000`，由 Cloudflare Tunnel 接管自有域名与公网 HTTPS 终止；通过中心控制面 `control.db` 管理账号、会话、邀请码与共享配额，每位用户独占物理隔离目录 `<DATA_DIR>/users/<userId>/`（见 [ADR 0006](../adr/0006-single-process-tenant-per-directory-multi-user.md) 与 [03-security.md](03-security.md)）。
2. **安全失败与人工确认门禁：** 外部 VLM / LLM 输出一律视为不可信数据，必须经过严格 Schema 校验；小票/截图识别结果先落为「入库草稿（`IntakeDraft`）」，Agent 发起的库存增补/盘点/扣减、餐食记录、单事务采纳（`meal_adopt`）与画像修改先落为「待确认动作（`PendingAction`）」，未经用户显式确认绝不静默写入正式状态（见 [ADR 0003](../adr/0003-vlm-draft-confirm-ingestion.md)、[ADR 0004](../adr/0004-four-layer-context-and-tool-gate.md)、[ADR 0015](../adr/0015-gate-conversational-inventory-mutations-via-pending-actions.md) 与 [ADR 0016](../adr/0016-adopt-atomic-meal-adopt-composite-action.md)）。
3. **技术栈与运行环境：** 采用 TypeScript 全栈 Monorepo（Node.js >= 22 LTS、pnpm workspace、严格类型模式 `strict: true`），前后端共享 `packages/protocol` 契约与 Zod Schema，主存储使用 SQLite（见 [ADR 0006](../adr/0006-single-process-tenant-per-directory-multi-user.md)）。
4. **核心架构边界：** `packages/core` 核心领域层与上下文管理引擎不依赖任何 Web UI、HTTP 框架、具体 SQLite 驱动或特定厂商模型 SDK，必须可脱离浏览器与真实外网 API 独立运行测试；Agent Loop 与多厂商模型运行时默认基于 Pi SDK（`@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`）封装在 `packages/adapters/pi` 中（见 [ADR 0005](../adr/0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md)）。
5. **上下文驱动而非纯问答：** Agent 必须通过四层上下文管理（静态红线、持久化记忆摘要、当餐工作记忆、滑动窗口 + 滚动压缩 + 按需 Tool 取数）运作，严禁将全量数据库内容硬塞入 Prompt（见 [05-agent-context.md](05-agent-context.md)）。
6. **文档与协作约定：** 遵循 [ADR 0001](../adr/0001-record-architecture-decisions.md) 与 [AGENTS.md](../../AGENTS.md)，核心契约、规范、测试与代码在同一次提交中同步演进。

## 版本历史

| 版本 | 日期 | 变更摘要 |
| --- | --- | --- |
| 0.1.0 | 2026-12-06 | 冻结 AgentMeal v1 基线（00–05 规范、术语表、未决问题与 ADR 0001–0005；明确 DeepSeek 首选 Provider 与按购买批次独立入库策略），已完成 M0–M3 交付 |
| 0.2.0 | 2026-12-06 | 冻结 AgentMeal v2 基线（接受 ADR 0006–0007，将 ADR 0002 标记为 `Superseded by 0006`）：彻底移除单机免登录与 `--lan` 模式，统一为 MiniPC 单进程多用户物理分目录隔离、邀请码注册、管理员共享 Key + 每日配额（可选 BYOK）、Cloudflare Tunnel 公网接入、PWA 终端体验与管理员轻运维面板，已完成 M4–M5 交付 |
| 0.2.1 | 2026-12-07 | 落地 M6 P0 生产加固（接受 ADR 0008–0010）：租户池引用计数租约、同会话串行锁（`409`）、优雅停机排空、HTTP 包体/安全头/同源防护、上游硬超时与 SSE 保活、共享配额预留-失败回滚与 IANA 时区切日 |
| 0.2.2 | 2026-12-07 | 落地 M7 P1 质量与运维治理（接受 ADR 0011–0013）：LLM 滚动摘要压缩器（含确定性降级）、过敏原回复文本层否定语境消歧、原子化加密密钥存储、零停机 WAL 热备脚本（`pnpm backup`）与可选小票留存自动清理 |
| 0.3.0 | 2026-12-08 | 落地 M8 饮食闭环体验升级（接受 ADR 0015–0016，拒绝 ADR 0014）：对话式库存加菜/盘点提案（`inventory_add` / `inventory_adjust`）、库存一键快速核销与 5 秒撤销、单事务复合确认动作 `meal_adopt` 与多卡批量确认 |
