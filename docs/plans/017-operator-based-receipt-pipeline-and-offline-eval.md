# Plan 017: 落地三段式小票算子管线引擎、可观测纠错闭环与离线黄金评测集

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 `plans/README.md` 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：** 若仓库已初始化 Git，运行 `git diff --stat <planned-at-sha>..HEAD -- packages/protocol packages/core/src/intake packages/core/src/shopping-list packages/core/src/security packages/adapters/src/sqlite packages/adapters/src/pi packages/fakes apps/server/src apps/web/src`；若当前目录无 `.git` 元数据，则手工核对下方「当前状态」列出的关键文件是否与本计划一致。

## 基本信息

- 里程碑：v0.6.0
- 规模：L
- 风险：MEDIUM
- 依赖：ADR 0032, ADR 0033, ADR 0003, ADR 0012, ADR 0018, ADR 0019, ADR 0021
- 规划基准：当前工作区快照（无 `.git` 仓库元数据），2026-12-25

## 为什么做这件事

将 AgentMeal 的小票与生鲜订单处理链路从“单函数过程式处理 + 高度依赖 VLM Prompt”彻底重构为工业级、可插拔的 **三段式算子数据管线（`ReceiptPipeline` + `ReceiptOperator`）**，并配套落地**算子级可观测报告、人工确认纠错 Diff 飞轮与离线黄金评测集（`pnpm eval:receipt-pipeline`）**。完成后：

- 重复上传同一小票可零 VLM 成本复用结果并免扣/退回共享视觉配额，坏图与同批重复图在前置阶段即被拦截；
- 单条 VLM 脏数据不再导致整张小票报废，支持条目级容错抢救与隔离统计；
- 隐私脱敏、非食品过滤、食材标准名归一、规格/单位换算交叉校验、多图重叠去重、保质期先验纠偏与过敏原前置预警全部具备确定性算子兜底；
- 每次运行产出算子级耗时与过滤/合并指标，每次用户确认入库沉淀预测与人工修改的 Diff（Edit Rate），且可通过 `pnpm eval:receipt-pipeline` 一键回归 25+ 组黄金测试集的质量与红线指标。

本计划落地 [ADR 0032](../adr/0032-operator-based-receipt-intake-pipeline.md) 与 [ADR 0033](../adr/0033-receipt-pipeline-observability-feedback-diff-and-offline-eval.md)，同步演进 `docs/spec/02-architecture.md`、`docs/spec/03-security.md`、`docs/spec/04-delivery.md`、`docs/spec/07-vlm-receipt-intake.md`、`docs/spec/08-database-schema.md` 与 `docs/spec/glossary.md`。

## 当前状态

- `packages/core/src/intake/intake-service.ts`：
  - `createDraftFromImages()`（约 250 行）将配额检查、SHA-256 查重、原图落盘、VLM 调用、整单 `VlmReceiptExtractionSchema.safeParse()`、`redactString`、落库全部耦合在单函数内；
  - 命中已有 `sha256` 仅设置 `duplicateOfDraftId`，依然继续触发外部 VLM 调用；
  - `confirmDraft()` 直接用 `input.items` 覆盖草稿条目，不记录预测值与人工修改值的 Diff。
- `packages/core/src/shopping-list/shopping-list-service.ts`：
  - 已内置 `normalizeIngredientName()` 与 `matchesShoppingItemName()`（含修饰词剔除与中文生鲜同义词表），但未抽离共享给小票入库阶段。
- `packages/core/src/security/redact.ts` & `allergen-guard.ts`：
  - `redactString()` 仅脱敏 API Key、Bearer Token 与 11 位手机号，未覆盖小票高频敏感串（订单号、银行卡尾号、收货地址模式）；
  - `checkAllergens()` 已支持过敏原别名组匹配，尚未接入小票草稿阶段。
- `packages/adapters/src/pi/pi-vision-provider.ts`：
  - 已实现 `extractJsonObject()` 三级 JSON 容错解析与低思考参数，但缺少可重试错误退避重试与与上层条目级局部恢复协作。
- `packages/adapters/src/sqlite/migrations.ts` & `repositories.ts`：
  - 当前最新迁移为 `0003_reminder_sweep_index`；`intake_drafts` 尚无 `pipeline_summary_json` 字段，`intake_draft_items` 尚无 `canonical_name` / `allergen_warnings_json` / `operator_notes_json` 等可选管线富化字段。
- `packages/fakes/src/receipt-fixtures.ts`：
  - 仅含 4 份基础夹具，尚无黄金评测集与量化回归脚本。

## 范围边界

**范围内（In scope）：**

- `docs/`：晋升 ADR 0032–0033 为 `Accepted`、演进基线至 `0.6.0`、同步规范页 `02` / `03` / `04` / `07` / `08` 与 `glossary.md`。
- `packages/protocol`：扩展 `ReceiptPipelineSummarySchema`、`OperatorTraceSchema`、`DraftCorrectionDiffSchema` 与 `IntakeDraft` / `IntakeDraftItem` 向后兼容可选字段（`canonicalName`、`allergenWarnings`、`operatorNotes`、`pipelineSummary`、`cacheHit`）。
- `packages/core`：
  - 抽离共享模块 `packages/core/src/inventory/ingredient-normalizer.ts`（供 `IntakePipeline` 与 `ShoppingListService` 共同复用）；
  - 在 `packages/core/src/intake/pipeline/` 落地标准 `ReceiptPipelineRunner`、`ReceiptOperator` 契约与全套三段式 10 个核心算子；
  - 重构 `IntakeService` 接入 `ReceiptPipelineRunner`，在 `confirmDraft()` 落地 `DraftCorrectionDiff` 计算与 `intake_draft.user_corrections` 审计；
  - 新增纯函数图片头宽高解析工具（JPEG/PNG/WebP 零原生依赖）供 `ImageQualityGateOp` 使用。
- `packages/adapters/sqlite`：新增迁移 `0004_receipt_pipeline_metadata`，扩展 `SqliteIntakeDraftRepository`（含按有序图片指纹查找最近成功草稿、读写管线摘要与条目富化字段）。
- `apps/server`：`TenantScopeManager` 向 `IntakeService` 注入 `ProfileRepository`（供过敏原预警算子读取 `allergens`）；`POST /api/v1/intake-drafts/from-image` 在 `draft.cacheHit === true` 时退回本次共享 `vision` 配额并记录日志。
- `packages/fakes` & `scripts/`：新增 `packages/fakes/src/receipt-golden-dataset.ts`（≥ 25 组黄金评测 Case）与 `scripts/eval-receipt-pipeline.mjs`，在根 `package.json` 注册 `pnpm eval:receipt-pipeline`。
- `apps/web`：在草稿核对界面轻量化展示管线摘要徽章（缓存复用、已拦截非食品数、已合并重复项数）与条目级过敏原标红预警提示。
- 全量单元测试、后端 E2E（`E2E-RECEIPT-PIPELINE-OPERATORS`、`E2E-RECEIPT-CORRECTION-DIFF-AND-EVAL`）与回归验证。

**范围外（Out of scope）：**

- 不引入任何原生 C++/Python 图像或 OCR 二进制依赖（如 Sharp、OpenCV、PaddleOCR）。
- 不引入外部消息队列（Redis/Kafka）或独立可观测服务（Prometheus/Grafana）。
- 不改变「草稿必须经用户人工确认后方能写入正式库存」的安全红线（ADR 0003）。
- 不改变前端客户端预压缩逻辑（ADR 0018 既有行为保持不变）。

## 常用命令

```bash
pnpm check:docs
pnpm check:deps
pnpm typecheck
pnpm test
pnpm eval:receipt-pipeline
pnpm build
pnpm test:e2e:web
pnpm verify:all
```

## 实施步骤

### Step 1: 接受 ADR 0032–0033 并同步基线与术语表

将 `docs/adr/0032-operator-based-receipt-intake-pipeline.md` 与 `docs/adr/0033-receipt-pipeline-observability-feedback-diff-and-offline-eval.md` 状态更新为 `Accepted`，同步更新：
- `docs/adr/README.md`；
- `docs/spec/00-baseline.md`（基线版本升级至 `0.6.0`，版本历史登记 0032–0033）；
- `docs/spec/02-architecture.md`、`docs/spec/03-security.md`、`docs/spec/04-delivery.md`、`docs/spec/07-vlm-receipt-intake.md`、`docs/spec/08-database-schema.md` 顶部「适用 ADR」及对应章节；
- `docs/spec/glossary.md`（补入术语：`ReceiptPipeline`、`ReceiptOperator`、`ReceiptPipelineSummary`、`DraftCorrectionDiff`）。

**Verify:** `pnpm check:docs` → 输出 `Docs and governance check passed.`，退出码 0。

### Step 2: 扩展 `packages/protocol` 契约与单测

在 `packages/protocol/src/entities.ts` 与 `packages/protocol/src/api.ts` 新增并导出：
- `ReceiptPipelineStageSchema`（`"pre_process" | "extract" | "post_process"`）；
- `OperatorTraceSchema`（`name`、`stage`、`version`、`durationMs`、`inputCount`、`outputCount`、`filteredCount`、`mergedCount`、`modifiedCount`、`status`、`note?`）；
- `ReceiptPipelineSummarySchema`（`pipelineVersion`、`totalDurationMs`、`cacheHit`、`reusedFromDraftId`、`inputImageCount`、`dedupedImageCount`、`droppedItemCount`、`operators: OperatorTrace[]`）；
- `DraftCorrectionFieldCountsSchema` 与 `DraftCorrectionDiffSchema`（`totalItems`、`modifiedItems`、`editRate`、`unselectedCount`、`reselectedCount`、`addedItemCount`、`fieldEdits`）；
- 向后兼容扩展 `IntakeDraftItemSchema`（可选 `canonicalName?: string | null`、`allergenWarnings?: string[]`、`operatorNotes?: string[]`）与 `IntakeDraftSchema`（可选 `cacheHit?: boolean`、`pipelineSummary?: ReceiptPipelineSummary | null`）。
- 在 `packages/protocol/test/protocol.test.ts` 补充新 Schema 校验与默认值兼容性单测。

**Verify:** `pnpm typecheck` 与 `pnpm test packages/protocol/test/protocol.test.ts` → 全部通过，退出码 0。

### Step 3: 抽离共享食材归一化模块并搭建 `ReceiptPipeline` 核心引擎

1. 将 `packages/core/src/shopping-list/shopping-list-service.ts` 中的 `normalizeIngredientName`、`matchesShoppingItemName` 与修饰词/同义词词表抽离至 `packages/core/src/inventory/ingredient-normalizer.ts`，保持 `ShoppingListService` 原有导出与单测 100% 兼容。
2. 在 `packages/core/src/intake/pipeline/` 新增：
   - `types.ts`：`ReceiptOperator`、`ReceiptPipelineContext`、`PreProcessImage`、`ExtractedReceiptCandidate`、`WorkingDraftItem`、`ReceiptPipelineResult` 类型定义；
   - `image-header.ts`：纯 TS 零依赖解析 JPEG / PNG / WebP 头部宽高的工具函数（无法解析时返回 `null`，绝不抛未捕获异常）；
   - `runner.ts`：`ReceiptPipelineRunner` 编排器，按 Stage 1 → Stage 2 → Stage 3 顺序执行注册算子，统一用 `performance.now()` / `clock` 记录每个算子的 `OperatorTrace`，支持可选禁用/替换单个算子以便单测与消融评测。

**Verify:** `pnpm typecheck` 与 `pnpm test packages/core/test/shopping-list.test.ts` → 全部通过，退出码 0。

### Step 4: 实现 Stage 1 前置算子组与 Stage 2 抽取容错算子

在 `packages/core/src/intake/pipeline/operators/` 实现：
1. `batch-self-dedup-op.ts`（`BatchSelfDedupOp`）：计算每张图片 `sha256`，剔除同批上传中重复图片并记录 `filteredCount`。
2. `image-quality-gate-op.ts`（`ImageQualityGateOp`）：校验空字节、合法图片头格式（JPEG/PNG/WebP）以及解析到的宽高下限（默认 `minWidth = 64`、`minHeight = 64`；极小占位测试图可通过构造参数或测试模式放行，且保持既有单测/E2E 兼容）；不合格时抛出可读 `AppError("VALIDATION_ERROR", 400)` 阻断后续落盘与 VLM 调用。
3. `receipt-cache-lookup-op.ts`（`ReceiptCacheLookupOp`）：基于有序 `sha256` 列表查询当前租户最近一条可复用的非失败草稿（`pending_review` 或 `confirmed`）；命中时标记 `cacheHit = true`、`reusedFromDraftId`，跳过 Stage 2 外部 VLM 调用并直接复用已提取条目进入安全核对草稿创建。
4. `vlm-extract-and-repair-op.ts`（`VlmExtractAndRepairOp`）：
   - 包装 `VisionIntakeProvider.extractReceipt()`，对瞬态可重试错误（如网络重置、HTTP 429/502/503/504，非 `AbortError`）执行有界指数退避重试（默认最多重试 1 次，可配置，严格响应 `signal` 中止）；
   - 将整单 `VlmReceiptExtractionSchema.safeParse()` 升级为**条目级校验与局部抢救**：
     - 顶层必须为包含 `items` 数组的对象，否则安全失败抛 `VLM_EXTRACTION_FAILED`；
     - 逐条校验 `VlmExtractedItemSchema`：单条失败时尝试从 `rawText` / `name` 做最小字段修复（回退 `quantity=1`、`unit="份"`、`location="fridge"`、`confidence=0.4` 并记 `operatorNotes: ["repaired_from_malformed_item"]`）；若既无 `rawText` 也无 `name` 则安全隔离并累加 `droppedItemCount`；
     - 若原 `items` 非空但全部条目均彻底不可恢复，仍按 Fail-safe 落为 `failed` 草稿。

**Verify:** 新增 `packages/core/test/receipt-pipeline-stage1-2.test.ts` 并运行 `pnpm test packages/core/test/receipt-pipeline-stage1-2.test.ts` → 全部通过，退出码 0。

### Step 5: 实现 Stage 3 全套确定性后置清洗/归一/去重/富化算子链

在 `packages/core/src/intake/pipeline/operators/` 逐一实现纯函数算子，并在 `packages/core/src/intake/pipeline/default-pipeline.ts` 组装默认完整管线：
1. `receipt-pii-scrub-op.ts`（`ReceiptPiiScrubOp`）：在 `redactString()` 基础上追加脱敏小票高频敏感信息（16–19 位银行卡号/尾号标记、长订单流水号如 `订单号[:：]?\s*[A-Za-z0-9-]{8,}`、中文详细门牌地址模式如 `XX路XX号XX室/栋/单元`），确保 `rawText` 与 `name` 零隐私泄露。
2. `non-food-filter-op.ts`（`NonFoodFilterOp`）：内置确定性非食品关键词与正则表（购物袋、环保袋、塑料袋、保温袋、冰袋、配送费、运费、包装费、打包费、满减、优惠券、立减、积分抵扣、纸巾、抽纸、湿巾、垃圾袋、一次性餐具、保鲜膜、洗洁精等），命中时强制设 `isFood = false`、`selected = false`、追加 `operatorNotes: ["non_food_rule_filtered"]`，同时注意白名单防误杀（如“袋装牛奶”“盒装鸡蛋”“打包菜”不误杀）。
3. `ingredient-canonicalize-op.ts`（`IngredientCanonicalizeOp`）：调用共享 `normalizeIngredientName()` 计算 `canonicalName`；若原 `name` 含冗余促销前后缀（如 `"【限时特惠】山姆有机散装西红柿 500g"`），将展示名同步清洗为更简洁的标准名（保留完整 `rawText` 供用户核对）。
4. `unit-quantity-crosscheck-op.ts`（`UnitAndQuantityCrossCheckOp`）：从 `rawText` 解析规格与倍数（如 `950ml*2`、`500g/袋`、`1.5kg`、`2斤`、`5两`），执行确定性单位规范化（`斤→500g`、`两→50g`、`kg→g`（或保留 `kg` 供内部比较基准）、`L→ml`），当 VLM 漏掉倍数或把净重误标为 `1 袋` 时自动修正或降低 `confidence` 并写入 `operatorNotes`。
5. `cross-image-overlap-dedup-op.ts`（`CrossImageOverlapDedupOp`）：基于 `canonicalName` + 换算后标准量纲（±5% 容差或完全相同规格）+ 原文相似度检测多图衔接处的重复食品条目，自动合并并保留高置信度条目、递增 `mergedCount` 与 `operatorNotes: ["merged_overlap_duplicate"]`（仅对同批次明显重叠条目合并，不同规格的同类商品如“鸡蛋 12枚”与“鸡蛋 30枚”不误合并）。
6. `shelf-life-location-enrich-op.ts`（`ShelfLifeAndLocationEnrichOp`）：内置常见生鲜品类/食材先验知识表（绿叶菜 3 天/冷藏、猪肉禽肉 2–3 天/冷藏、海鲜 2 天/冷藏、鲜奶 7 天/冷藏、鸡蛋 21 天/冷藏、冷冻水饺 90 天/冷冻、干货挂面/调味品 180–365 天/常温等）：缺失 `estimatedShelfLifeDays` 时自动补全，出现明显离谱值（如鲜肉 > 14 天冷藏、冷冻食品放常温）时纠偏并记录 `operatorNotes`。
7. `draft-allergen-flag-op.ts`（`DraftAllergenFlagOp`）：读取当前租户 `UserProfile.allergens`，对每个食品条目的 `name` / `canonicalName` / `rawText` 调用 `checkAllergens()`，命中时填充 `allergenWarnings` 数组并写入 `operatorNotes`。

**Verify:** 新增 `packages/core/test/receipt-pipeline-stage3.test.ts`（逐算子正向、边界与防误杀单测），运行 `pnpm test packages/core/test/receipt-pipeline-stage3.test.ts` → 全部通过，退出码 0。

### Step 6: 重构 `IntakeService`、SQLite 持久化与服务端配额联动

1. `packages/adapters/src/sqlite/migrations.ts`：新增迁移 `0004_receipt_pipeline_metadata`：
   - `intake_drafts` 新增列 `cache_hit INTEGER NOT NULL DEFAULT 0 CHECK (cache_hit IN (0, 1))`、`pipeline_summary_json TEXT`；
   - `intake_draft_items` 新增列 `canonical_name TEXT`、`allergen_warnings_json TEXT`、`operator_notes_json TEXT`。
2. `packages/core/src/ports/index.ts` & `packages/adapters/src/sqlite/repositories.ts` & `packages/fakes/src/index.ts`：
   - `IntakeDraftRepository` 增补 `findReusableDraftByImageHashes(sha256List: string[]): IntakeDraft | null`；
   - 同步更新 `SqliteIntakeDraftRepository` 与 `InMemoryIntakeDraftRepository` 的读写映射，通过仓储契约测试。
3. `packages/core/src/intake/intake-service.ts`：
   - 构造函数接收可选 `profileRepo?: ProfileRepository` 与可插拔 `pipelineRunner?: ReceiptPipelineRunner`（默认构建完整三段式管线）；
   - 重构 `createDraftFromImages()` 委托 `ReceiptPipelineRunner` 执行，落盘 `pipelineSummary`、`cacheHit` 与扩展条目字段，并追加脱敏审计事件 `intake_draft.pipeline_executed`；
   - 在 `confirmDraft()` 事务内新增 `computeDraftCorrectionDiff(existing.items, updatedItems)`，写入脱敏审计事件 `intake_draft.user_corrections`（含 `editRate` 与各字段修正计数）。
4. `apps/server/src/tenant-scope.ts` & `apps/server/src/app.ts`：
   - `TenantScopeManager` 将 `repos.profile` 注入 `IntakeService`；
   - `POST /api/v1/intake-drafts/from-image` 若返回 `draft.cacheHit === true`，自动调用 `quotaService.refundSharedQuota(reservation)` 并记录 `QUOTA_REFUNDED`（原因 `receipt_cache_hit`），实现重复小票零配额消耗。

**Verify:** `pnpm typecheck` 与 `pnpm test packages/core/test/intake.test.ts packages/adapters/test/repository-contract.test.ts tests/e2e/intake-draft.test.ts tests/e2e/offline-fixtures.test.ts` → 全部通过，退出码 0。

### Step 7: 构建离线黄金评测集与 `pnpm eval:receipt-pipeline` CLI 门禁

1. 新增 `packages/fakes/src/receipt-golden-dataset.ts`：编写 **≥ 25 组**脱敏小票评测 Case（覆盖：商超称重、多图衔接重叠、复合规格倍数、中文斤两换算、易误杀食品名如“袋装牛奶/打包菜”、各类非食品混杂、含地址/卡号/流水号/手机号隐私样本、部分条目 JSON 畸形局部恢复、缺失与离谱保质期、花生/海鲜/牛奶过敏原命中与未命中、空白/极端边界），每条 Case 标注确定性 `expected` Ground Truth。
2. 新增 `scripts/eval-receipt-pipeline.mjs`，并在根 `package.json` 添加 `"eval:receipt-pipeline": "tsx scripts/eval-receipt-pipeline.mjs"`：
   - 离线驱动真实 `ReceiptPipelineRunner` 跑完全部黄金 Case；
   - 终端打印清晰指标表（总 Case 数、非食品拦截召回率、食品误杀率、多图去重 F1、单位/数量标准化准确率、条目局部恢复率、过敏原预警召回率、PII 泄露率、P50/P95 延迟）及失败 Case 诊断明细；
   - 校验默认质量门槛（PII 泄露率 `=== 0%`、过敏原预警召回率 `=== 100%`、非食品召回率 `>= 95%`、食品误杀率 `<= 2%`、单位标准化准确率 `>= 90%`、去重 F1 `>= 90%`），任一不达标返回非零退出码。

**Verify:** `pnpm eval:receipt-pipeline` → 输出完整指标报表且全部门槛 `PASS`，退出码 0。

### Step 8: 前端 `apps/web` 草稿核对页轻量化呈现管线结果

更新 `apps/web/src/components/ReceiptIntakeModal.tsx`（及相关类型引用）：
- 当 `draft.pipelineSummary` 存在时，在草稿顶部以克制徽章展示关键处理结果（如 `已复用缓存（未扣配额）`、`自动过滤 N 条非食品`、`自动合并 N 条重叠项`、`局部恢复 N 条异常项`），可折叠查看各算子耗时明细；
- 当某条目 `allergenWarnings` 非空时，在草稿行内展示醒目的过敏原风险标签，辅助用户人工核对。

**Verify:** `pnpm typecheck` 与 `pnpm build` → 编译与打包零错误，退出码 0。

### Step 9: 补齐新增 E2E 场景、文档对齐与全量回归验收

1. 新增 `tests/e2e/receipt-pipeline.test.ts`，覆盖以下两项新场景并登记到 `docs/spec/04-delivery.md`：
   - `E2E-RECEIPT-PIPELINE-OPERATORS`：端到端验证同批重复图自去重、坏图拦截（零配额消耗）、同一小票二次上传命中缓存零 VLM 调用且退回共享视觉配额、条目级局部容错、非食品确定性过滤、多图重叠合并、单位换算、过敏原前置预警与 `pipelineSummary` 落库及审计事件 `intake_draft.pipeline_executed`；
   - `E2E-RECEIPT-CORRECTION-DIFF-AND-EVAL`：用户核对草稿时修改名称、数量、取消勾选 1 条并确认入库 → 校验 `intake_draft.user_corrections` 审计精准记录 `editRate` 与各字段修改计数，重复确认幂等且不重复写入纠错事件。
2. 更新 `docs/plans/README.md` 将 Plan 017 与里程碑 `v0.6.0` 状态标记为 `DONE`。
3. 依次运行全量检查与验收命令。

**Verify:** `pnpm eval:receipt-pipeline` 与 `pnpm verify:all` → 全部通过，退出码 0。

## 测试计划

- **协议单测：** `packages/protocol/test/protocol.test.ts`（新增管线摘要、算子追踪与纠错 Diff Schema 测试）。
- **核心单元测试：**
  - `packages/core/test/receipt-pipeline-stage1-2.test.ts`（前置去重、纯 JS 图像头解析与质量门禁、缓存命中复用、VLM 退避重试与条目级局部恢复）；
  - `packages/core/test/receipt-pipeline-stage3.test.ts`（PII 强化脱敏、非食品过滤及白名单防误杀、食材归一、单位规格交叉校验、多图重叠去重、保质期纠偏与过敏原预警）；
  - `packages/core/test/intake.test.ts` 与 `packages/core/test/shopping-list.test.ts`（回归验证兼容性与纠错 Diff 统计）。
- **适配器契约测试：** `packages/adapters/test/repository-contract.test.ts`（验证迁移 `0004`、`findReusableDraftByImageHashes` 与扩展字段持久化）。
- **离线黄金评测回归：** `pnpm eval:receipt-pipeline`（≥ 25 组黄金 Case + 质量门槛检查）。
- **新增后端 E2E：** `tests/e2e/receipt-pipeline.test.ts`（`E2E-RECEIPT-PIPELINE-OPERATORS`、`E2E-RECEIPT-CORRECTION-DIFF-AND-EVAL`）。
- **全量既有 E2E 与浏览器回归：** `pnpm verify:all`（含 `E2E-INTAKE-DRAFT`、`E2E-INTAKE-MULTI-IMAGE`、`E2E-OFFLINE-FIXTURES`、`E2E-WEB-CORE-FLOW`、`E2E-WEB-MULTI-IMAGE-INTAKE`、`E2E-SHOPPING-LIST-RECONCILE` 等）。

## 完成标准（Done criteria）

- [x] `pnpm check:docs`、`pnpm check:deps`、`pnpm typecheck`、`pnpm test`、`pnpm eval:receipt-pipeline`、`pnpm build`、`pnpm test:e2e:web` 均实际运行并通过
- [x] ADR 0032–0033 已转为 `Accepted`，`docs/adr/README.md`、`docs/spec/00-baseline.md`（`0.6.0`）、`docs/spec/02` / `03` / `04` / `07` / `08` 与 `docs/spec/glossary.md` 已同步更新
- [x] `docs/spec/04-delivery.md` 已登记新增 E2E 场景并与测试文件一致
- [x] `docs/plans/README.md` 已更新本计划与里程碑状态

## STOP 条件

- 发现 `docs/spec/` 中记录的某项事实与仓库代码实现不符，且影响本次迁移或接口契约。
- `ImageQualityGateOp` 的默认分辨率校验破坏既有单测/E2E 中使用的最小 1×1 测试 PNG/JPEG 夹具时，需明确区分「测试夹具最小尺寸兼容策略」与「生产质量门禁阈值」，不可随意删改既有测试断言。
- `pnpm check:deps` 报错违反模块依赖方向禁令（如 `packages/core` 引入适配器或外部 SDK 依赖）。
- 同一项检查在尝试修复两次后依然失败。

## 维护备注（Maintenance notes）

- `ReceiptPipeline` 采用纯 TypeScript 进程内流水线，各算子接口与统计模型严格对标工业级数据工程范式（分阶段执行、算子可插拔、可观测追踪、人工反馈飞轮、离线黄金集门禁），未来如需引入本地 OCR + 文本 LLM 二段抽取或异步任务队列，只需新增 Stage 2 抽取算子实现，无需改动 Stage 1 与 Stage 3 算子链。
