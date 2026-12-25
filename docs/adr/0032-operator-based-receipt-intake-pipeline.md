# ADR 0032: 小票入库采用三段式可插拔算子管线引擎（ReceiptPipeline）

- 状态：Accepted
- 日期：2026-12-25
- 影响规范：02, 03, 07
- 关联：[docs/spec/02-architecture.md](../spec/02-architecture.md)、[docs/spec/03-security.md](../spec/03-security.md)、[docs/spec/07-vlm-receipt-intake.md](../spec/07-vlm-receipt-intake.md)、[ADR 0003](0003-vlm-draft-confirm-ingestion.md)、[ADR 0012](0012-allergen-text-guard-negation-disambiguation.md)、[ADR 0018](0018-client-receipt-precompression-and-multi-image-merge.md)、[ADR 0019](0019-shopping-list-and-receipt-reconciliation.md)、[ADR 0033](0033-receipt-pipeline-observability-feedback-diff-and-offline-eval.md)

## 背景（Context）

当前 `IntakeService.createDraftFromImages()` 将原图存储配额校验、SHA-256 查重、VLM 调用、整单 Zod 校验、脱敏与草稿落库全部耦合在单一过程式方法中，且存在五项结构性短板：

1. **过度依赖 VLM Prompt 承担确定性治理：** 非食品过滤（购物袋/配送费/满减/纸巾）、多图衔接处重复条目合并、规格单位解析与保质期估算高度依赖大模型临场发挥，结果不稳定且难以单测回归。
2. **缺少条目级容错机制：** `VlmReceiptExtractionSchema.safeParse()` 采用整单“全有或全无”校验，20 条商品中只要 1 条字段异常即导致整张小票落为 `failed`，浪费视觉配额与等待时间。
3. **重复上传仍重复烧配额：** 现有 SHA-256 查重仅标记 `duplicateOfDraftId` 提示，仍会继续发起外部 VLM 调用；多图合并队列中用户误选两张相同图片也会重复传入模型。
4. **领域规则割裂未复用：** `ShoppingListService` 已沉淀成熟的中文生鲜名称归一化器（`normalizeIngredientName`），`allergen-guard` 已具备过敏原别名匹配能力，但二者均未前置接入小票入库阶段。
5. **扩展成本高：** 新增清洗或富化规则需要直接侵入 `IntakeService` 主流程，缺乏统一算子边界与阶段编排能力。

## 决策（Decision）

- **在 `packages/core/src/intake/pipeline/` 建立标准 `ReceiptPipeline` + `ReceiptOperator` 引擎：**
  - 抽象统一算子契约 `ReceiptOperator<TIn, TOut>`（声明 `name`、`stage`、`version` 与纯异步/同步 `execute(input, ctx)` 方法），由 `ReceiptPipelineRunner` 按声明顺序执行并统一采集各算子耗时与统计计数。
  - 保持 `packages/core` 零原生依赖与端口隔离红线（不依赖 Sharp、HTTP 框架、SQLite 驱动或具体模型 SDK）。
- **将小票处理重构为标准三段式管线：**
  1. **Stage 1 — 前置门禁与去重算子组（低成本 CPU，优先省配额）：**
     - `BatchSelfDedupOp`：按字节 SHA-256 剔除同一次多图上传中的重复图片；
     - `ImageQualityGateOp`：执行魔数、最小字节数与基础尺寸头校验（纯 JS 解析 JPEG/PNG/WebP 头部宽高，零原生依赖），前置拦截明显损坏或过小（如 `< 64px`）的无效图片；
     - `ReceiptCacheLookupOp`：当上传图片组（有序 SHA-256 指纹）精确命中当前租户已成功解析的非失败草稿时，支持零 VLM 调用复用已提取条目（仍生成新 `pending_review` 草稿或标记 `cacheHit: true`，服务端据此免扣/退回共享视觉配额）。
  2. **Stage 2 — 抽取与条目级容错算子（昂贵外部调用，带重试与局部恢复）：**
     - `VlmExtractAndRepairOp`：对可重试上游错误（瞬态网络/429/5xx）执行有界指数退避重试（尊重外部 `AbortSignal` 与总超时）；对原始输出先经 `extractJsonObject` 容错解析，再改为**条目级校验与抢救**——合法条目放行，字段残缺条目尝试从 `rawText` 修复并降置信度，彻底损坏的单个条目隔离记入 `droppedItems` 统计而不整单报废（仅当无任何有效结构或全部条目不可恢复时才 Fail-safe 落为 `failed`）。
  3. **Stage 3 — 确定性后置清洗、去重与富化算子链（纯函数、100% 可单测）：**
     - `ReceiptPiiScrubOp`：在既有 `redactString` 基础上补齐小票高频敏感模式脱敏（商户订单流水号、银行卡尾号/长卡号、收货地址门牌模式、会员手机号）；
     - `NonFoodFilterOp`：基于确定性非食品词典与正则（购物袋、保温冰袋、配送费、包装费、满减/优惠券、抽纸/垃圾袋/餐具等）二次拦截，强制置 `isFood = false`、`selected = false`；
     - `IngredientCanonicalizeOp`：将 `ShoppingListService` 中的 `normalizeIngredientName` 抽离为 `packages/core` 共享模块，为每条草稿项计算标准名（保留 `rawText` 溯源），统一小票入库与采购清单核销口径；
     - `UnitAndQuantityCrossCheckOp`：从 `rawText` 解析常见规格与倍数表达（如 `950ml*2`、`500g`、`1斤`、`0.5kg`），与 VLM 提取结果交叉校验并做标准单位换算（如 `斤→500g`、`两→50g`、`kg→g`、`L→ml`），冲突时修正或降置信度提示复核；
     - `CrossImageOverlapDedupOp`：在多图或长小票场景下，基于标准食材名、换算净重/数量与原文相似度对重复条目执行确定性合并（保留高置信度项并累计来源标记）；
     - `ShelfLifeAndLocationEnrichOp`：依据生鲜品类先验知识表对缺失或明显离谱的 `estimatedShelfLifeDays` 与 `location` 执行兜底补全与区间纠偏；
     - `DraftAllergenFlagOp`：读取当前租户 `UserProfile.allergens` 并复用 `checkAllergens()`，在草稿阶段为命中过敏原的条目附加 `allergenWarnings` 预警标记（人工核对页高亮提示，不静默删改用户凭证）。
- **不可妥协安全边界不变：** 所有管线输出仍一律落为 `pending_review` 状态 `IntakeDraft` 经人工确认后单事务写入 `InventoryItem`，绝不绕过 [ADR 0003](0003-vlm-draft-confirm-ingestion.md) 人工确认门禁。

## 备选方案（Alternatives）

- **仅在 `IntakeService` 内部增加若干后置清洗辅助函数：** 实现最快，但前置去重/缓存复用、条目级容错与后置清洗仍割裂在过程式代码中，无法统一采集算子级指标（耗时、过滤率、变更溯源），也不利于后续扩展新的识别源（如本地 OCR + 文本 LLM 二段适配器）。
- **继续通过扩充 VLM System Prompt 解决所有数据质量问题：** 会增加输入 Token 成本与推理不稳定度（违背 [ADR 0027](0027-provider-agnostic-vision-low-reasoning-and-output-budget.md) 精简低思考原则），且无法对规则类逻辑提供确定性单测与零成本回归保证。
- **在服务端引入 Sharp / OpenCV 做图像质量与感知哈希分析：** 引入平台原生二进制依赖，破坏仓库纯 TS + Node 内置极简部署与跨平台构建原则。

## 后果（Consequences）

- **正面收益：** 小票处理升级为高内聚、可插拔、全链路可单测的标准数据管线；重复上传零模型成本、单条脏输出不致整单失败、多图去重与单位/非食品/隐私/过敏原治理具备确定性兜底；同时直接支撑 [ADR 0033](0033-receipt-pipeline-observability-feedback-diff-and-offline-eval.md) 的算子级可观测性与离线评测体系。
- **代价与约束：** `packages/core/src/intake/` 模块目录与单测规模增加；`IntakeDraftItem` 与 `IntakeDraft` 契约需向后兼容地扩展可选字段，并同步更新 SQLite 持久化列/迁移与前端草稿核对展示；先验保质期表与非食品词典需随真实场景反馈持续维护。
