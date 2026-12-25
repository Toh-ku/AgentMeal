# ADR 0033: 小票管线引入算子级可观测报告、用户纠错 Diff 闭环与离线黄金评测集

- 状态：Accepted
- 日期：2026-12-25
- 影响规范：03, 04, 07
- 关联：[docs/spec/03-security.md](../spec/03-security.md)、[docs/spec/04-delivery.md](../spec/04-delivery.md)、[docs/spec/07-vlm-receipt-intake.md](../spec/07-vlm-receipt-intake.md)、[ADR 0003](0003-vlm-draft-confirm-ingestion.md)、[ADR 0032](0032-operator-based-receipt-intake-pipeline.md)

## 背景（Context）

引入 [ADR 0032](0032-operator-based-receipt-intake-pipeline.md) 的三段式算子管线后，小票入库链路包含 10 余个前后置算子与外部 VLM 调用。若缺乏配套的观测、反馈度量与离线回归体系，管线演进将面临三类工程盲区：

1. **黑盒运行难排障：** 当某张小票识别变慢、漏掉某条食材或误杀某条商品时，无法定位是上游 VLM 漏提、条目容错丢弃、非食品规则误杀还是多图去重误合并所致。
2. **浪费天然的人工核对标注信号：** AgentMeal 强制要求用户人工核对并确认 `IntakeDraft`，但当前 `confirmDraft()` 直接用用户提交值覆写草稿条目，丢弃了“管线预测值 vs 用户最终确认值”的差异，无法量化每次改 Prompt 或新增算子是否真的降低了用户手动修改率（Edit Rate）。
3. **缺少量化回归基线：** 现有 `packages/fakes/src/receipt-fixtures.ts` 仅含 4 份基础夹具用于断言，不足以覆盖商超称重、多图重叠、复合单位、隐私混杂与极端保质期等长尾脏数据，也缺乏一键输出准确率、拦截率与延迟指标的评测门禁。

## 决策（Decision）

- **算子级可观测报告（`ReceiptPipelineSummary`）：**
  - `ReceiptPipelineRunner` 每次执行完毕生成脱敏的 `ReceiptPipelineSummary`（含 `pipelineVersion`、`totalDurationMs`、`cacheHit`、`droppedItemCount` 与逐算子 `OperatorTrace`：`name`、`stage`、`version`、`durationMs`、`inputCount`、`outputCount`、`filteredCount`、`mergedCount`、`modifiedCount`、`status`）。
  - 该摘要以脱敏载荷写入审计事件 `intake_draft.pipeline_executed`，并在 `IntakeDraft.pipelineSummary`（可选字段）中持久化与随草稿接口返回，供排障与前端轻量化展示（如“已自动过滤 2 条非食品、合并 1 条重叠项”）；摘要严禁包含原图字节或未脱敏敏感文本。
- **人类纠错反馈闭环（`DraftCorrectionDiff`）：**
  - 在 `IntakeService.confirmDraft()` 同一次 SQLite 事务内，将用户最终提交的条目列表与管线原始生成的 `existing.items` 按 `id` 逐项比对，计算结构化 `DraftCorrectionDiff`（包含总条目数、被修改条目数、`editRate`、取消勾选数、重新勾选数以及按字段维度聚合的修正计数：`name`、`category`、`quantity`、`unit`、`location`、`expiresAt`）。
  - 将脱敏后的纠错摘要写入审计事件 `intake_draft.user_corrections`（仅记录脱敏后的结构化统计与安全字段变更摘要），为后续算子规则优化提供量化依据。
- **离线黄金评测集与 CLI 回归门禁（`pnpm eval:receipt-pipeline`）：**
  - 在 `packages/fakes/src/receipt-golden-dataset.ts` 建立不少于 **25 组**覆盖典型与长尾脏场景的脱敏小票黄金评测集（含模拟原始 VLM 输出、多图元数据、用户过敏原配置与人工标注 Ground Truth），严禁包含任何真实用户个人隐私。
  - 新增可执行脚本 `scripts/eval-receipt-pipeline.mjs` 并注册根命令 `pnpm eval:receipt-pipeline`，离线驱动真实 `ReceiptPipelineRunner` 全套算子，输出结构化指标报告并强制校验核心质量门槛：
    - 非食品拦截召回率（Non-food Recall）与食品误杀率（Food False-Positive Drop Rate）；
    - 多图重叠去重准确率（Overlap Dedup F1）；
    - 单位/数量标准化准确率（Unit/Quantity Normalization Accuracy）；
    - 隐私零泄露率（PII Leakage Rate，硬红线 `=== 0%`）；
    - 过敏原预警召回率（Allergen Flag Recall，硬红线 `=== 100%`）；
    - 条目级容错恢复率（Partial Recovery Rate）与单次管线 P95 处理延迟。

## 备选方案（Alternatives）

- **引入独立外部可观测平台（如 Prometheus / OpenTelemetry Collector / Langfuse）：** 违背项目单进程本地自托管与零重型外部服务依赖定位；基于现有 SQLite `audit_events` + 草稿内嵌 JSON 摘要即可满足单机部署与排障需求，且保留后续导出能力。
- **新建专用 `receipt_pipeline_runs` 与 `receipt_corrections` 独立分析表：** 增加迁移与清理治理复杂度；现阶段利用 `intake_drafts.pipeline_summary_json`（单列）加结构化 `audit_events` 已覆盖查询与留存裁剪需求，待未来需要跨租户 BI 聚合报表时再按需独立建表。
- **仅靠常规 Vitest 断言测试，不设独立离线 Eval 脚本：** 单测只给二元 Pass/Fail，难以直观呈现“改完某个正则后非食品拦截率从 92% 升到 98% 但误杀率上升了 1%”这类权衡指标，不利于数据管线持续调优。

## 后果（Consequences）

- **正面收益：** 小票数据管线具备工业级可观测性、可量化的人机协同纠错指标（Edit Rate）以及零外网成本的离线黄金评测门禁，任何算子改动都能即时看到准确率、拦截率、隐私零泄露与耗时变化。
- **代价与约束：** 需维护 `intake_drafts` 新增的可选摘要列（SQLite 迁移）与 25+ 组黄金评测数据集；评测脚本需纳入日常开发验证流，避免算子迭代产生静默退化。
