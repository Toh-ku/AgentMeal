# 未决问题（Open Questions）

每个问题都必须注明它阻塞哪份规范或哪份实施计划。

**关闭规则：** 只有拿到真实依据后才能关闭问题——在「状态」栏写明结论、**验证证据**（文档链接、实测命令输出或测试记录）以及日期；若结论改变了既有设计，必须同步新增一篇 ADR 并附上链接。

| 编号 | 问题描述 | 阻塞项 | 状态 |
| --- | --- | --- | --- |
| Q01 | Windows 与 macOS 环境下 SQLite 驱动优先选用 `better-sqlite3`（原生 addon，成熟但需编译/预构建二进制）还是 Node 22 内置 `node:sqlite`（零编译但需确认当前环境稳定度与 Drizzle/迁移兼容）？ | M1 / `02-architecture.md` / 计划 001 | **Closed（2026-12-06）**：选用 Node 内置 `node:sqlite`（`DatabaseSync`）+ 原生版本化 SQL 迁移脚本（无需原生编译，避免 Windows 编译链依赖）。实测证据：本机 Windows + Node `v24.20.0` 执行 `node:sqlite` 验证脚本输出 `{"node":"v24.20.0","mode":{"journal_mode":"wal"},"fk":{"foreign_keys":1},"fkFailed":true,"countAfterRollback":1}`，WAL 模式、外键强校验与事务回滚均正常。 |
| Q02 | `@earendil-works/pi-agent-core` 与 `@earendil-works/pi-ai` 当前最新稳定版本的包导出签名（含 `beforeToolCall` / `afterToolCall` / `transformContext` / `convertToLlm` / `streamFn`）、Zod → JSON Schema 工具参数桥接方式，以及经 `pi-ai` 对接首选 Provider **DeepSeek**（纯文本对话/Tool Calling 模型 + 视觉模型如 `deepseek-flash` 独立配置）做小票结构化 JSON 提取时的实测兼容表现如何？ | M1 / `02-architecture.md` / `05-agent-context.md` / 计划 002 | **Closed（2026-12-06）**：实测验证全部通过。① npm 稳定版为 `@earendil-works/pi-agent-core@1.8.0` 与 `@earendil-works/pi-ai@1.8.0`（MIT），`Agent` 生命周期钩子与 JSON Schema 工具桥接与 ADR 0005 完全一致；② 真实 DeepSeek `deepseek-chat` 要求工具名严格满足 `^[a-zA-Z0-9_-]+$`（已将全部 8 个 Tool 规范名为 `snake_case`）；③ 真实 DeepSeek `deepseek-flash`（`DeepSeek-V4.1-Flash`，支持 `["text","image"]`）默认开启高思考强度（`effort: "high"`），未调整时会把 `max_tokens` 消耗在 `reasoning_content` 导致 `text` 截断或为空；经实测在视觉请求传最低思考档位 `thinking: { type: "enabled" }` + `reasoning_effort: "low"` + `response_format: { type: "json_object" }`（`maxTokens: 8192`）后，既稳定返回合法 JSON，又显著提升小票细粒度字段（称重克数、品名与置信度校准）的识别准确度；④ 端到端冒烟 `scripts/smoke-deepseek.ts` 全链路通过（`[2/3] status=201` 识别 18 项并过滤非食品 → `[2.5/3] status=200` 确认入库 → `[3/3] SSE` 完成真实 Tool Calling、库存核实推荐与 `WorkingContext` 持久化）。 |
| Q03 | 中英文混合对话与中文食材列表的轻量级本地 Token 估算算法（不引入重型 WASM tokenizer）误差范围如何，默认压缩阈值（16 条消息 / 4,500 tokens）是否需要调优？ | M2 / `05-agent-context.md` | Open |
| Q04 | 小票草稿确认入库时，若新食材与库存已有食材同名但单位不同（例如库里是「鸡蛋 4 个」，新小票是「鸡蛋 1 盒 / 500g」），应默认新建独立批次条目（按保质期区分）还是提供单位换算合并选项？ | M1 / `01-product.md` / `02-architecture.md` | **Closed（2026-12-06）**：维护者决策采用**按购买批次独立存一条 `InventoryItem`**，各自记录购买时间与保质期，避免跨单位换算歧义并支持临期优先消耗（已同步更新 `02-architecture.md` 与 `glossary.md`）。 |
