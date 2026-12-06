# 架构决策记录（ADR）

格式与维护规则见 [ADR 0001](0001-record-architecture-decisions.md)。新增决策时请复制 [TEMPLATE.md](TEMPLATE.md)，并在下方索引表中登记。

状态取值：`Proposed`（提议）｜`Accepted`（已接受）｜`Superseded by NNNN`（已被取代）｜`Rejected`（已拒绝）。

| ADR | 标题 | 状态 |
| --- | --- | --- |
| [0001](0001-record-architecture-decisions.md) | 记录架构决策（ADR 规范） | Accepted |
| [0002](0002-local-first-web-and-ts-monorepo.md) | 采用本地优先 Web 应用形态与 TypeScript 全栈 Monorepo + SQLite | Superseded by 0006 |
| [0003](0003-vlm-draft-confirm-ingestion.md) | 小票与订单截图采用可插拔 VLM 识别加草稿人工确认入库 | Accepted |
| [0004](0004-four-layer-context-and-tool-gate.md) | 采用四层上下文管理架构与写操作确认门禁（PendingAction） | Accepted |
| [0005](0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md) | 直接采用 Pi SDK（`pi-agent-core` + `pi-ai`）驱动 Agent Loop 与多厂商模型适配 | Accepted |
| [0006](0006-single-process-tenant-per-directory-multi-user.md) | 统一为 MiniPC 单进程多用户物理分目录隔离架构（移除单机与 `--lan` 模式） | Accepted |
| [0007](0007-chatgpt-inspired-mobile-first-web-ui-system.md) | 采用参考 ChatGPT 的极简全端 Web 设计系统与移动优先交互规范 | Accepted |
