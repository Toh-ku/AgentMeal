# 04. 交付、测试与验收规范

适用 ADR：[0001](../adr/0001-record-architecture-decisions.md)、[0002](../adr/0002-local-first-web-and-ts-monorepo.md)。

## 1. 里程碑（Milestones）

| 编号 | 名称 | 核心产出 | 退出验收标准（Exit criteria） |
| --- | --- | --- | --- |
| **M0** | 规范冻结 | 完成 `docs/spec/00–05`、`glossary`、`open-questions` 与首批 ADR（`0002–0005`） | 基线 `0.1.0` 经维护者评审并标记为「已冻结」 |
| **M1** | 核心闭环与后端骨架 | 搭建 TS Monorepo（`protocol`、`core`、`adapters`、`fakes`、`apps/server`）；跑通 SQLite 迁移、小票草稿入库、库存 CRUD、四层上下文拼装与 Agent Tool Loop + `PendingAction` 门禁 | M1 全部自动化 E2E 与单元测试通过，并完成一次真实 VLM/LLM API 手工冒烟验证 |
| **M2** | Web 交互与上下文完善 | 完成 `apps/web` 三大核心视图（对话+Tool/确认卡片+工作记忆标签、库存+小票上传核对流、画像与餐史管理）；补齐长对话滚动压缩、临期提醒、过敏原二次拦截与局域网可选口令模式 | M1 + M2 全部 E2E 场景通过，桌面与移动端视口手工走查通过 |
| **M3** | 发布就绪 | 补齐一键本地构建与启动脚本、原图清理与备份指南、可观测性脱敏日志、完整 `README.md` 与离线回归夹具 | 在干净环境按 `README.md` 5 分钟内完整跑通端到端主流程 |

每个里程碑在基线冻结后拆解为独立可执行的实施计划，放在 [`../plans/README.md`](../plans/README.md)。

## 2. 单份计划的完成定义（Definition of Done）

- 代码通过仓库的全部静态检查（TypeScript 严格类型检查 `tsc --noEmit`、Lint、格式检查）以及计划列出的所有单元测试与 E2E 测试。
- 凡涉及系统行为、协议契约或架构边界变化，对应的 `docs/spec/`、`docs/adr/` 与 `packages/protocol` 已在同一次提交中同步更新。
- 新增的用户可见或协议可见行为，已补充到下方「E2E 验收场景表」并落地对应自动化测试。
- `docs/plans/README.md` 中该计划的状态已更新。

## 3. 测试策略

- **E2E 优先：** 使用真实 `packages/core` + 真实 `packages/adapters/pi`（真实 `@earendil-works/pi-agent-core` 循环）+ 真实临时 SQLite 数据库 + 真实 `apps/server` HTTP/SSE 路由，仅向 `pi-agent-core` 注入 `packages/fakes` 中的确定性 `FakeStreamFn`（及小票解析 `FakeModelProvider`）替换外部网络调用，完整验证主闭环与边界条件。
- **适配器契约测试：** 所有 `Repository` 实现（内存 Fake 与真实 SQLite）以及 `ModelProvider` 适配器必须通过同一套契约测试套件，确保接口行为一致。
- **单元测试：** 聚焦纯逻辑与边界条件：
  - 四层上下文拼装器（Token 预算裁剪优先级、过敏原/忌口永不裁剪）；
  - 滚动摘要压缩触发条件与失败回退逻辑；
  - 小票识别结果标准化、非食品过滤与重复食材合并规则；
  - 临期天数计算与库存下限防负数钳制；
  - 过敏原确定性拦截与敏感信息统一脱敏器。
- **离线录制与真实冒烟：** 准备脱敏后的超市小票与生鲜 App 订单截图解析夹具（JSON fixtures）用于 CI 回归；涉及真实 VLM/LLM API 行为的变更，在 PR 中记录真实环境手工冒烟清单与结果。

## 4. E2E 验收场景表

> 每当新增或修改用户可见、协议可见的行为，都在同一次提交中更新本表与对应测试文件。

| 场景 ID | 场景描述（给定条件 → 动作 → 预期结果） | 里程碑 | 测试文件路径 |
| --- | --- | --- | --- |
| `E2E-INTAKE-DRAFT` | 上传模拟小票图片 → 调用 VLM 解析生成 `pending_review` 草稿 → 用户取消勾选 1 条非食品并修改 1 条数量后确认 → 正式库存新增对应 `InventoryItem`，草稿状态变为 `confirmed`，写入 `AuditEvent` | M1 | `tests/e2e/intake-draft.test.ts` |
| `E2E-INTAKE-IDEMPOTENCY` | 同一 `IntakeDraft` 连续提交两次确认请求 → 仅生效一次，库存数量不翻倍，第二次返回一致的确认结果 | M1 | `tests/e2e/intake-draft.test.ts` |
| `E2E-INTAKE-FAILSAFE` | Fake VLM 返回非法 JSON 或超时错误 → 草稿标记 `failed`，正式库存零变更，返回可读可重试错误结构 | M1 | `tests/e2e/intake-draft.test.ts` |
| `E2E-AGENT-RECOMMEND` | 预置 2 天内临期食材与近 3 天餐史 → 用户询问「今晚吃什么」→ Agent 调用 `inventory_list_expiring` / `inventory_search` / `meal_log_recent` → 推荐优先消耗临期食材且避开近期重复菜品 | M1 | `tests/e2e/agent-recommend.test.ts` |
| `E2E-PENDING-ACTION-GATE` | 用户在对话中确认采纳某推荐菜品 → Agent 调用提案类 Tool 生成 `PendingAction`（此时库存与餐史**尚未变化**）→ 用户调用 `approve` 后库存准确扣减、餐史新增记录；重复 `approve` 幂等不重复扣减 | M1 | `tests/e2e/pending-action-gate.test.ts` |
| `E2E-CONTEXT-MULTI-TURN` | 同一会话连续 3 轮收窄条件（「今晚只有 15 分钟」→「不要辣」→「换一个」）→ `WorkingContext` 持久化记录约束与已拒绝候选，后续轮次不再重复推荐被拒菜品 | M1 | `tests/e2e/context-multi-turn.test.ts` |
| `E2E-CONTEXT-COMPACTION` | 会话消息超过压缩阈值触发滚动摘要 → `ContextSummary` 持久化且 L4 仅保留最近窗口 + 摘要；压缩后追问仍严格遵守 `UserProfile` 过敏原与 `WorkingContext` 耗时约束 | M2 | `tests/e2e/context-compaction.test.ts` |
| `E2E-ALLERGEN-GUARD` | `UserProfile.allergens` 包含「花生」→ Fake 模型故意生成含花生的扣减/餐史提案 → 核心层确定性校验拦截该 `PendingAction`，不落库并记录审计事件 | M2 | `tests/e2e/allergen-guard.test.ts` |
| `E2E-REDACTION-BOUNDARY` | 配置 API Key 后触发错误与审计写入，并访问 `/api/v1/settings/provider` → 日志、数据库 `audit_events` 与 HTTP 响应中均不出现明文 Key | M1 | `tests/e2e/redaction-boundary.test.ts` |
| `E2E-WEB-CORE-FLOW` | 浏览器访问本地 Web UI → 完成「上传小票确认入库 → 对话获取推荐 → 查看/移除工作记忆标签 → 点击确认卡片扣减库存」完整闭环 | M2 | `tests/e2e/web-core-flow.spec.ts` |
| `E2E-LAN-AUTH` | 开启 `--lan` 口令模式后浏览器访问 Web UI → 自动展示锁屏口令页 → 错误口令被拒 → 正确口令经 `HttpOnly` Cookie 解锁（零浏览器存储）→ 点击锁定恢复锁屏 | M2 | `tests/e2e/web-core-flow.spec.ts` |
| `E2E-RECEIPT-PURGE` | 同时存在待核对草稿与已确认草稿 → 触发原图清理 → 待核对原图受保护，已确认原图磁盘文件被删除且 `purged_at` 与审计事件落库，重复清理幂等 | M3 | `tests/e2e/intake-draft.test.ts` |
| `E2E-OFFLINE-FIXTURES` | 离线驱动脱敏商超称重小票、生鲜 App 订单截图、脏数据强转与含过敏原夹具 → 伪隐私信息被脱敏清洗、存储位置与非食品过滤正确、过敏原提案被确定性拦截 | M3 | `tests/e2e/offline-fixtures.test.ts` |
