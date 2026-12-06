# 00. 基线（Baseline）

- 基线版本：0.1.0
- 状态：已冻结（Frozen）。已于 2026-12-06 经维护者评审冻结；任何对已冻结决策或默认铁律的修改，必须先新增 ADR 并递增基线版本号。
- 日期：2026-12-06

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

## 冻结默认铁律（0.1.0）

在没有新 ADR 推翻之前，以下默认约束始终成立：

1. **运行形态与部署边界：** v1 为单人 / 单家庭使用的本地优先（Local-first）Web 应用，数据持久化保存在本地 SQLite 与本地附件目录，不依赖中心云端账号服务端；服务端默认绑定本机回环地址（`127.0.0.1`），局域网手机访问需显式开启并经口令鉴权（见 [ADR 0002](../adr/0002-local-first-web-and-ts-monorepo.md) 与 [03-security.md](03-security.md)）。
2. **安全失败与人工确认门禁：** 外部 VLM / LLM 输出一律视为不可信数据，必须经过严格 Schema 校验；小票/截图识别结果先落为「入库草稿（`IntakeDraft`）」，Agent 发起的库存扣减、餐食记录与画像修改先落为「待确认动作（`PendingAction`）」，未经用户显式确认绝不静默写入正式状态（见 [ADR 0003](../adr/0003-vlm-draft-confirm-ingestion.md) 与 [ADR 0004](../adr/0004-four-layer-context-and-tool-gate.md)）。
3. **技术栈与运行环境：** 采用 TypeScript 全栈 Monorepo（Node.js >= 22 LTS、pnpm workspace、严格类型模式 `strict: true`），前后端共享 `packages/protocol` 契约与 Zod Schema，本地主存储使用 SQLite（见 [ADR 0002](../adr/0002-local-first-web-and-ts-monorepo.md)）。
4. **核心架构边界：** `packages/core` 核心领域层与上下文管理引擎不依赖任何 Web UI、HTTP 框架、具体 SQLite 驱动或特定厂商模型 SDK，必须可脱离浏览器与真实外网 API 独立运行测试；Agent Loop 与多厂商模型运行时默认基于 Pi SDK（`@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`）封装在 `packages/adapters/pi` 中（见 [ADR 0005](../adr/0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md)）。
5. **上下文驱动而非纯问答：** Agent 必须通过四层上下文管理（静态红线、持久化记忆摘要、当餐工作记忆、滑动窗口 + 滚动压缩 + 按需 Tool 取数）运作，严禁将全量数据库内容硬塞入 Prompt（见 [05-agent-context.md](05-agent-context.md)）。
6. **文档与协作约定：** 遵循 [ADR 0001](../adr/0001-record-architecture-decisions.md) 与 [AGENTS.md](../../AGENTS.md)，核心契约、规范、测试与代码在同一次提交中同步演进。

## 版本历史

| 版本 | 日期 | 变更摘要 |
| --- | --- | --- |
| 0.1.0 | 2026-12-06 | 冻结 AgentMeal v1 基线（00–05 规范、术语表、未决问题与 ADR 0001–0005；明确 DeepSeek 首选 Provider 与按购买批次独立入库策略） |
