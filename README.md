# AgentMeal

**拍小票管库存，聊两句定三餐——懂你冰箱和口味的本地优先饮食决策 Agent。**

## 当前阶段

项目已完成 **M0（基线 `0.1.0` 已冻结，ADR 0001–0005 已接受）**，当前进入 **M1（核心闭环与后端骨架）** 实施阶段。

## 核心能力（v1 规划）

- **低摩擦食材入库：** 上传超市小票照片或生鲜/买菜 App 订单截图，经可插拔多模态模型（VLM）提取食材清单生成入库草稿（`IntakeDraft`），用户勾选微调并确认后写入本地 SQLite 库存。
- **四层上下文管理 Agent（非纯问答系统）：**
  - **L1 静态规则与红线：** 过敏原绝对保护、禁编库存、写前确认；
  - **L2 持久化记忆：** 跨会话记住过敏原、忌口、口味、厨具、人数、常备调料，并轻量注入临期食材与近 5 天餐史；
  - **L3 当餐工作记忆（`WorkingContext`）：** 多轮对话中结构化维护耗时上限、临时排除项与候选/已拒菜品；
  - **L4 滚动摘要与按需 Tool 取数：** 长对话自动压缩为结构化 `ContextSummary`，全量库存与餐史由 Agent 通过 Tool 按需检索。
- **安全可控的状态闭环：** 采纳推荐后，Agent 通过提案类 Tool 生成 `PendingAction` 卡片，用户确认后事务扣减库存并写入餐食记录（`MealLog`）。

## 文档导航

| 文档 | 说明 |
| --- | --- |
| [docs/spec/00-baseline.md](docs/spec/00-baseline.md) | 基线版本、冻结默认铁律与规范目录 |
| [docs/spec/01-product.md](docs/spec/01-product.md) | 产品定位、目标用户、v1 目标与非目标 |
| [docs/spec/02-architecture.md](docs/spec/02-architecture.md) | TypeScript 全栈 Monorepo 分层、接口协议与 SQLite 存储 |
| [docs/spec/03-security.md](docs/spec/03-security.md) | 信任边界、隐私脱敏、密钥隔离与失败降级 |
| [docs/spec/04-delivery.md](docs/spec/04-delivery.md) | 里程碑、测试策略与 E2E 验收场景表 |
| [docs/spec/05-agent-context.md](docs/spec/05-agent-context.md) | 四层上下文管理、Tool 契约、压缩策略与 `PendingAction` 状态机 |
| [docs/spec/glossary.md](docs/spec/glossary.md) | 全局统一术语表 |
| [docs/spec/open-questions.md](docs/spec/open-questions.md) | 待核实的未决问题 |
| [docs/adr/README.md](docs/adr/README.md) | 架构决策记录（ADR 0001–0005） |
| [docs/references.md](docs/references.md) | 参考与复用开源项目登记（含 Pi SDK） |
| [AGENTS.md](AGENTS.md) | 面向人类与 Coding Agent 的协作规范与红线 |

## 许可证

详见 [LICENSE](LICENSE)。
