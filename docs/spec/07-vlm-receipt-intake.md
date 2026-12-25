# 07. VLM 小票与订单截图识别入库规范

适用 ADR：[0001](../adr/0001-record-architecture-decisions.md)、[0003](../adr/0003-vlm-draft-confirm-ingestion.md)、[0005](../adr/0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md)、[0009](../adr/0009-http-hardening-model-timeouts-and-sse-keepalive.md)、[0013](../adr/0013-atomic-secrets-wal-hot-backup-and-retention-governance.md)、[0018](../adr/0018-client-receipt-precompression-and-multi-image-merge.md)、[0019](../adr/0019-shopping-list-and-receipt-reconciliation.md)、[0027](../adr/0027-provider-agnostic-vision-low-reasoning-and-output-budget.md)、[0032](../adr/0032-operator-based-receipt-intake-pipeline.md)、[0033](../adr/0033-receipt-pipeline-observability-feedback-diff-and-offline-eval.md)、[0035](../adr/0035-adopt-minio-object-storage-and-presigned-direct-upload.md)、[0037](../adr/0037-decompose-stateless-api-async-workers-and-cronjob.md)、[0038](../adr/0038-extract-stateless-llm-gateway-with-usage-ledger.md)、[0039](../adr/0039-replace-daily-count-quota-with-account-token-credits.md)。

AgentMeal 将视觉大模型（VLM）作为**可插拔的多模态小票/生鲜订单解析器**，严禁把模型识别结果直接写入正式库存。本规范定义从客户端预压缩、服务端入口校验与共享配额、VLM 适配与容错解析、草稿人工确认、采购清单联动到原图隐私治理的完整行为契约。

## 1. 设计原则与硬红线

- **外部 VLM 输出一律视为不可信数据：** 必须经三段式 `ReceiptPipeline` 的条目级容错校验与确定性后置算子清洗标准化；识别结果**只能先落为 `pending_review` 状态的 `IntakeDraft`**，经用户逐项核对确认后方可进入正式库存。
- **失败绝不静默丢弃或误入库：** 单条畸形输出支持局部抢救与安全隔离计入 `droppedItemCount`；上游超时、网络错误、顶层结构非法或全量条目不可恢复均 Fail-safe 落为 `failed` 草稿并保留脱敏 `errorSummary`，同时自动回滚本次共享视觉配额，引导用户重试或转手动录入。
- **隐私最小化：** 提取 Prompt 明确丢弃小票中的收货人姓名、手机号、详细地址、支付账号、银行卡尾号与商户订单流水号；所有提取文本经 `ReceiptPiiScrubOp`（在 `redactString()` 基础上强化小票敏感模式脱敏）清洗，确保草稿、管线摘要与审计零隐私泄露；原图支持一键清理、按天数留存清理及孤儿自动清理。
- **客户端预压缩 + 服务端零信任：** 前端预压缩仅用于提速与省流量，服务端仍强制校验包体上限、图片总数、魔数格式与单用户原图存储配额。
- **按购买批次独立入库（FEFO）：** 确认入库时按购买批次新增 `InventoryItem`（各自保留 `purchasedAt`、`expiresAt` 与 `sourceDraftId`），不做跨批次静默合并，确保精准追踪临期。

## 2. 端到端数据流与分层边界

```mermaid
flowchart LR
  UI["apps/web\nReceiptIntakeModal\n+ image-compress.ts\n（<=2048px, JPEG 0.85）"]
  HTTP["apps/server\nPOST /api/v1/intake-drafts/from-image\n11MB 入口 / 10MB 总图 / 魔数 / 配额预留"]
  CORE["packages/core/intake\nIntakeService + ReceiptPipelineRunner\nStage1 前置去重/质量门禁/缓存复用\nStage2 VLM 抽取与条目级容错\nStage3 七算子确定性清洗富化"]
  FS[("LocalImageStore\nreceipts/yyyy-mm/<id>.<ext>")]
  VLM["packages/adapters/pi\nPiVisionIntakeProvider\n多图 image block + 60s 硬超时\n+ extractJsonObject 三级容错"]
  DB[("SQLite agentmeal.db\nreceipt_images / intake_drafts\nintake_draft_items / intake_draft_images\ninventory_items / shopping_list_items / audit_events")]

  UI -->|"multipart/form-data\n1–4 张图"| HTTP
  HTTP --> CORE
  CORE -->|"saveImage / 回滚 purge"| FS
  CORE -->|"未命中缓存时调用 VisionIntakeProvider"| VLM
  VLM -->|"原始 JSON 对象"| CORE
  CORE -->|"条目级容错 + 确定性清洗 + 摘要落库"| DB
  UI -->|"人工核对 POST /confirm"| HTTP
  CORE -->|"单事务写库存 + 核销待买清单 + 纠错 Diff 审计"| DB
```

- `packages/core/intake` 仅依赖抽象端口 `VisionIntakeProvider`、`ImageStore`、`IntakeDraftRepository`、`InventoryRepository`、`ProfileRepository`（可选，供过敏原前置预警）与 `ShoppingListService`，不依赖具体模型 SDK、文件系统或原生图像库；离线单测、黄金评测集与 E2E 注入 `FakeVisionProvider` + 离线夹具。

## 3. 客户端预压缩与多图合并交互

由 `apps/web/src/lib/image-compress.ts` 与 `ReceiptIntakeModal.tsx` 实现，零原生/后端二进制依赖：

| 参数 / 行为 | 规格值 | 说明 |
| --- | --- | --- |
| 长边上限 `RECEIPT_MAX_DIMENSION` | `2048px` | 等比缩放，不改变原图纵横比 |
| 跳过阈值 `RECEIPT_SKIP_COMPRESS_MAX_BYTES` | `600 KB` | 长边 `<= 2048px` 且体积 `<= 600 KB` 时直接跳过重编码 |
| 输出质量 `RECEIPT_JPEG_QUALITY` | `0.85` | `<canvas>` 铺白底后输出 JPEG；若压缩后体积反增则保留原图 |
| 异常回退 | 透明回退原图 | 浏览器不支持 `createImageBitmap` 或解码失败时直接上传原图，不阻断流程 |
| 多图上限 `MAX_RECEIPT_IMAGES_PER_DRAFT` | `4 张` | 选 1 张时自动预压缩并直发；多选或续拍 2–4 张时进入排序队列，点击「合并识别」一次性提交 |

## 4. HTTP 接口、入口校验与共享配额

所有端点均须携带有效会话 Cookie，写操作须通过同源校验。

| 端点 | 方法与入参 | 行为与约束 |
| --- | --- | --- |
| `/api/v1/intake-drafts/from-image` | `POST multipart/form-data`（兼容 `file` 与多张 `files`，可选 `sourceType`: `receipt_photo \| app_order_screenshot`） | 入口总请求体上限 `11 MB`（超限 `413`）；图片张数 `1–4` 张；单张及合并总大小上限 `10 MB`（`413`）；逐张魔数校验（`FF D8 FF` JPEG、`89 50 4E 47 0D 0A 1A 0A` PNG、`RIFF....WEBP` WebP，非法返回 `415 UNSUPPORTED_MEDIA_TYPE`）；校验管理员共享模型已配置后预留 **1 次**共享 `vision` 配额（无论 1–4 张均仅扣 1 次）；若经 `ReceiptCacheLookupOp` 命中同租户历史可复用草稿（`draft.cacheHit === true`），自动退回本次共享视觉配额并记 `QUOTA_REFUNDED`（原因 `receipt_cache_hit`）；识别抛错、超时或返回 `failed` 草稿时自动回滚配额并记 `QUOTA_REFUNDED` 日志；成功返回 `201 { draft }` |
| `/api/v1/intake-drafts/:id` | `GET` | 按当前租户返回指定草稿及全部条目与关联图片 ID 列表（`404 NOT_FOUND` 隔离跨租户访问） |
| `/api/v1/intake-drafts/:id/confirm` | `POST JSON`（`ConfirmIntakeDraftInputSchema`） | 单事务确认入库并自动核销采购清单，返回 `{ draft, createdItems, reconciledShoppingItems, alreadyConfirmed }` |
| `/api/v1/privacy/receipts` | `GET` | 返回当前租户原图统计 `ReceiptStorageStats`（`unpurgedCount`、`unpurgedBytes`、`purgedCount`、`purgeableCount`、`purgeableBytes`） |
| `/api/v1/privacy/receipts/purge` | `POST JSON`（`PurgeReceiptsInputSchema`：`olderThanDays?`, `includeFailed=true`） | 物理删除已确认（及可选失败/取消）草稿关联原图并标记 `purged_at`，保护 `pending_review` 草稿原图不被误删 |

## 5. VLM 适配、Prompt 约束与结构化解析

### 5.1 `PiVisionIntakeProvider` 运行参数

- **凭据来源：** 按 [ADR 0025](../adr/0025-remove-user-byok-and-use-admin-shared-provider.md) 统一读取管理员 `system_secrets`（支持独立 `visionProvider` / `visionBaseUrl` / `visionApiKey` / `visionModel`，未单设时回退共享对话 Provider，或只读环境变量 `AGENTMEAL_MODEL_API_KEY`）。
- **多图编码：** 将 1–4 张图片按用户顺序编码为 Base64 并作为多个独立 `image` block 放入同一轮 `user` 消息，避免垂直拼图导致的分辨率糊化。
- **采样与超时控制：** `temperature: 0.1`、`maxTokens: 16384`；硬超时默认 `60,000ms`（可由 `AGENTMEAL_VISION_TIMEOUT_MS` 覆盖）并组合外部请求 `AbortSignal`。
- **跨厂商通用低思考策略（[ADR 0027](../adr/0027-provider-agnostic-vision-low-reasoning-and-output-budget.md)）：** 不按厂商硬编码私有字段；统一通过 Pi SDK 协议能力传递低思考强度（原生协议经 `reasoning: "low"`，`model.api === "openai-completions"` 统一附带 `response_format: { type: "json_object" }` 与 `reasoning_effort: "low"`），防止思考过程耗尽输出预算截断 JSON（见 [open-questions.md](open-questions.md) `Q02`）。

### 5.2 系统 Prompt 强制规则

1. 仅输出严格合法 JSON 对象，禁止额外解释文本；明确要求将小票识别作为直接图文提取任务处理，保持极简思考并直接输出结果，不展开冗长推理或逐项反复验算。
2. 严格丢弃收货人姓名、手机号、详细地址、支付账号、银行卡尾号与商户订单流水号。
3. 购物袋、配送费、满减优惠、纸巾等非食品项若列出必须标记 `isFood: false`（草稿前端默认不勾选）。
4. 无法确定保质期时 `estimatedShelfLifeDays` 填 `null`。
5. 多张分段图片按序合并提取，并自动去除相邻图片衔接处重叠拍摄的重复条目。

### 5.3 三段式可插拔算子管线（`ReceiptPipeline` + `ReceiptOperator`）

按 [ADR 0032](../adr/0032-operator-based-receipt-intake-pipeline.md)，`packages/core/src/intake/pipeline/` 抽象统一算子契约 `ReceiptOperator<TIn, TOut>`（声明 `name`、`stage`、`version` 与 `execute(input, ctx)`）及编排器 `ReceiptPipelineRunner`，按顺序执行三段共 10 个核心算子，并保持纯 TypeScript 零原生依赖：

#### Stage 1 — 前置门禁与去重算子组（`pre_process`）

| 算子 | 职责与行为 |
| --- | --- |
| `BatchSelfDedupOp` | 按字节计算每张图 `sha256`，自动剔除同一次多图上传中的重复图片并记入 `filteredCount`，避免重复落盘与浪费视觉 Token |
| `ImageQualityGateOp` | 校验空字节、合法图片格式与纯 JS 零依赖解析的 JPEG/PNG/WebP 头部宽高，前置拦截损坏或过小（默认 `< 64px`）的无效图片并抛 `VALIDATION_ERROR`（`400`），阻断落盘与模型调用 |
| `ReceiptCacheLookupOp` | 基于有序 `sha256` 指纹查询当前租户最近一条可复用的非失败草稿（`pending_review` 或 `confirmed`）；命中时标记 `cacheHit = true`、`reusedFromDraftId`，跳过 Stage 2 外部 VLM 调用并直接复用已提取条目生成新 `pending_review` 草稿，服务端据此免扣/退回共享视觉配额 |

#### Stage 2 — 抽取与条目级容错算子（`extract`）

| 算子 | 职责与行为 |
| --- | --- |
| `VlmExtractAndRepairOp` | ① 对可重试上游瞬态错误（网络重置、HTTP 429/502/503/504，排除 `AbortError`）执行有界指数退避重试，严格响应外部 `AbortSignal` 与总超时；② 原始文本先经 `extractJsonObject(rawText)` 三级容错提取（剥离代码围栏 → 首尾花括号截取 → 修复尾逗号与漏逗号 `}{`）；③ **条目级校验与局部抢救**：顶层须为含 `items` 数组的对象（否则 Fail-safe 抛 `VLM_EXTRACTION_FAILED`）；逐条校验 `VlmExtractedItemSchema`，合法条目放行，字段残缺条目尝试从 `rawText` / `name` 做最小字段修复（回退 `quantity = 1`、`unit = "份"`、`location = "fridge"`、`confidence = 0.4` 并记 `operatorNotes: ["repaired_from_malformed_item"]`），既无 `rawText` 也无 `name` 的彻底损坏条目安全隔离并计入 `droppedItemCount`；仅当原 `items` 非空且全部条目均不可恢复时仍按 Fail-safe 落为 `failed` 草稿 |

#### Stage 3 — 确定性后置清洗、去重与富化算子链（`post_process`）

| 序号 | 算子 | 职责与行为 |
| --- | --- | --- |
| 1 | `ReceiptPiiScrubOp` | 在 `redactString()` 基础上补齐小票高频敏感信息脱敏（16–19 位银行卡号/尾号标记、长订单流水号、中文详细门牌地址模式与会员手机号），保障 `rawText` 与 `name` 零隐私泄露 |
| 2 | `NonFoodFilterOp` | 基于确定性非食品词典与正则（购物袋、环保袋、保温冰袋、配送费、包装费、满减/优惠券、抽纸/湿巾/垃圾袋/一次性餐具等）二次拦截，强制置 `isFood = false`、`selected = false` 并记 `operatorNotes: ["non_food_rule_filtered"]`；内置白名单防止误杀「袋装牛奶」「盒装鸡蛋」「打包菜」等正常食品 |
| 3 | `IngredientCanonicalizeOp` | 调用抽离至 `packages/core/src/inventory/ingredient-normalizer.ts` 的共享 `normalizeIngredientName()` 计算 `canonicalName`（与采购清单核销共用同一口径），同步去除冗余促销前后缀并完整保留 `rawText` 溯源 |
| 4 | `UnitAndQuantityCrossCheckOp` | 从 `rawText` 解析常见规格与倍数表达（如 `950ml*2`、`500g/袋`、`1.5kg`、`2斤`、`5两`），执行标准单位换算（`斤→500g`、`两→50g`、`kg→g`、`L→ml`），与 VLM 提取结果交叉校验，发现漏倍数或净重误标时自动修正或降置信度并记录 `operatorNotes` |
| 5 | `CrossImageOverlapDedupOp` | 在多图或长小票场景下，基于 `canonicalName`、换算后标准量纲（含小容差）与原文相似度对相邻图片衔接处的重复食品条目执行确定性合并，保留高置信度项、累计 `mergedCount` 并记 `operatorNotes: ["merged_overlap_duplicate"]`（不同规格同类商品不误合并） |
| 6 | `ShelfLifeAndLocationEnrichOp` | 基于常见生鲜品类先验知识表（绿叶菜、畜禽肉、海鲜、乳蛋、冷冻品、干货调味品等）补全缺失的 `estimatedShelfLifeDays` 与 `location`，对明显离谱估值（如鲜肉冷藏超长期或冷冻品放常温）纠偏并记录 `operatorNotes` |
| 7 | `DraftAllergenFlagOp` | 读取当前租户 `UserProfile.allergens` 并复用 `checkAllergens()` 对食品条目的 `name` / `canonicalName` / `rawText` 执行确定性匹配，命中时填充 `allergenWarnings` 数组并写入 `operatorNotes`，供人工核对页标红预警（不静默删改用户凭证） |

### 5.4 算子级可观测报告、用户纠错 Diff 与离线黄金评测

按 [ADR 0033](../adr/0033-receipt-pipeline-observability-feedback-diff-and-offline-eval.md)，管线配套三项工程闭环：

- **算子级可观测报告（`ReceiptPipelineSummary`）：** `ReceiptPipelineRunner` 每次执行完毕产出脱敏的 `ReceiptPipelineSummary`（含 `pipelineVersion`、`totalDurationMs`、`cacheHit`、`reusedFromDraftId`、`inputImageCount`、`dedupedImageCount`、`droppedItemCount` 及逐算子 `OperatorTrace`：`name`、`stage`、`version`、`durationMs`、`inputCount`、`outputCount`、`filteredCount`、`mergedCount`、`modifiedCount`、`status`、`note?`）。该摘要持久化于 `IntakeDraft.pipelineSummary`（`intake_drafts.pipeline_summary_json`）并写入 `intake_draft.pipeline_executed` 审计事件，前端核对弹窗可据此轻量化展示「已复用缓存」「自动过滤非食品数」「自动合并重叠项数」「局部恢复异常项数」与可折叠耗时明细。摘要严禁包含原图字节或未脱敏敏感文本。
- **用户纠错 Diff 闭环（`DraftCorrectionDiff`）：** 在 `IntakeService.confirmDraft()` 同一次 SQLite 事务内，将用户最终提交条目与管线原始生成的 `existing.items` 按 `id` 逐项比对，计算结构化 `DraftCorrectionDiff`（含 `totalItems`、`modifiedItems`、`editRate`、`unselectedCount`、`reselectedCount`、`addedItemCount` 与按字段聚合的 `fieldEdits`：`name`、`category`、`quantity`、`unit`、`location`、`expiresAt`），将脱敏后的统计摘要写入审计事件 `intake_draft.user_corrections`；重复幂等确认不重复写入纠错事件。
- **离线黄金评测集与 CLI 门禁（`pnpm eval:receipt-pipeline`）：** 在 `packages/fakes/src/receipt-golden-dataset.ts` 维护不少于 **25 组**脱敏小票评测 Case（覆盖商超称重、多图重叠、复合规格、斤两换算、易误杀食品白名单、非食品混杂、隐私混杂、畸形条目局部恢复、极端保质期与过敏原命中/未命中），由 `scripts/eval-receipt-pipeline.mjs` 离线驱动真实 `ReceiptPipelineRunner` 输出量化报告并强制校验门槛：PII 泄露率 `=== 0%`、过敏原预警召回率 `=== 100%`、非食品召回率 `>= 95%`、食品误杀率 `<= 2%`、单位标准化准确率 `>= 90%`、多图去重 F1 `>= 90%` 及 P95 处理延迟。

## 6. 草稿生命周期、重复检测与采购核销

### 6.1 数据表与关系（单一 `agentmeal.db`）

`receipt_images`、`intake_drafts`、`intake_draft_images` 与 `intake_draft_items` 的完整列定义、复合外键与索引见 [08-database-schema.md](08-database-schema.md#41-小票与入库草稿域4-张)。

### 6.2 缓存命中复用、疑似重复检测与事务确认

- **SHA-256 查重与缓存复用：** `BatchSelfDedupOp` 先剔除同批重复图；`ReceiptCacheLookupOp` 基于有序 `sha256` 指纹优先查询当前租户最近一条可复用非失败草稿，精确命中时零 VLM 调用复用条目并标记 `cacheHit: true` / `reusedFromDraftId`（同时设置 `duplicateOfDraftId` 并由服务端退回本次共享视觉配额）；若仅部分图片命中历史草稿则保留 `duplicateOfDraftId` 提示疑似重复上传，由用户核对决定。
- **原图落盘回滚：** 多图循环保存中任意一张失败时，立即尽力回滚已写入的 `receipt_images` 行与磁盘文件，避免产生半截脏记录。
- **幂等确认（`confirmDraft`）：**
  - 已处于 `confirmed` 的草稿再次调用直接返回原有 `createdItems`、`reconciledShoppingItems` 与 `alreadyConfirmed: true`，绝不重复建库存，也不重复写入 `intake_draft.user_corrections` 审计；
  - 非 `pending_review`（如 `failed` / `cancelled`）返回 `409 CONFLICT`；
  - 单次 SQLite 事务内完成：① 过滤 `selected && quantity > 0` 条目按批次批量新建 `InventoryItem`（`sourceDraftId = draft.id`）；② 调用 `ShoppingListService.reconcileWithReceiptItems()` 匹配并核销 `pending` 待买项（标为 `purchased` 并写 `linkedDraftId`）；③ 计算用户最终提交值与管线原始输出之间的 `DraftCorrectionDiff` 并写入脱敏审计事件 `intake_draft.user_corrections`；④ 更新草稿状态为 `confirmed`；⑤ 写入 `intake_draft.confirmed` 审计事件。

## 7. 原图存储配额与隐私清理治理

- **扁平化存储路径：** `LocalImageStore` 将原图存于 `<DATA_DIR>/receipts/<yyyy-mm>/<imageId>.<ext>`，严格校验 `imageId` 字符白名单与路径归一化，阻断目录穿越（`PATH_TRAVERSAL_BLOCKED`）。
- **单用户原图配额：** 入库前校验 `unpurgedBytes + incomingTotalBytes <= maxUserReceiptBytes`（默认 `200 MB`，可由 `AGENTMEAL_MAX_USER_RECEIPT_BYTES` 配置），超限返回 `413 PAYLOAD_TOO_LARGE` 并引导一键清理。
- **三重清理机制：**
  1. **用户手动一键清理：** `POST /api/v1/privacy/receipts/purge` 清理非 `pending_review` 原图并删除空月份目录，记 `receipt_images.purged` 审计。
  2. **按天数自动留存清理：** 配置 `AGENTMEAL_RECEIPT_RETENTION_DAYS > 0` 时，后台 5 分钟巡检自动清理超期已确认/失败/取消原图。
  3. **24 小时孤儿原图与磁盘游离文件清理：** 后台巡检自动清理超过 `24 小时`未绑定任何草稿的数据库孤儿 `receipt_images`（记 `receipt_images.orphans_purged` 审计），以及磁盘上无数据库引用的游离图片文件，并移除空月份目录。

## 8. 失败降级矩阵与验收测试

| 故障场景 | HTTP / 错误码 | 系统行为与降级 |
| --- | --- | --- |
| 超过 4 张、空文件或总大小 `> 10 MB` / 请求体 `> 11 MB` | `400` / `413 PAYLOAD_TOO_LARGE` | 入口直接拦截，不落盘、不扣配额 |
| 非 JPEG/PNG/WebP 魔数 | `415 UNSUPPORTED_MEDIA_TYPE` | 入口直接拦截，不落盘、不扣配额 |
| 超出单用户 `200 MB` 原图存储配额 | `413 PAYLOAD_TOO_LARGE` | 拒绝落盘并提示先清理历史原图，配额回滚 |
| 管理员未配置共享模型 Key / 当日视觉配额用尽 | `400` / `429 QUOTA_EXCEEDED` | 明确提示联系管理员或等待次日重置，手动入库仍可用 |
| 损坏或分辨率过小（`< 64px`）图片 | `400 VALIDATION_ERROR` | `ImageQualityGateOp` 前置拦截，不落盘、不调用 VLM、不扣配额 |
| VLM 超时（`> 60s`）或上游异常 | `502 VLM_TIMEOUT` / `VLM_EXTRACTION_FAILED` | 瞬态错误有界重试后仍失败时落盘 `failed` 草稿（含脱敏摘要与 `draftId`）、写 `intake_draft.failed` 审计、自动回滚共享视觉配额 |
| VLM 返回非法 JSON 或全量条目不可恢复 | `502 VLM_EXTRACTION_FAILED` | 单条畸形尝试局部抢救/隔离；顶层非法或全量不可恢复时安全拦截并落盘 `failed` 草稿、写审计、回滚共享视觉配额，绝不写库存 |

| 测试层级 | 覆盖范围 | 测试文件 / 命令 |
| --- | --- | --- |
| 前端与适配器单测 | 客户端预压缩缩放/白底/回退、魔数校验/路径穿越、`PiVisionIntakeProvider` JSON 容错/多图/跨厂商低思考参数/超时 | `apps/web/test/image-compress.test.ts`、`packages/adapters/test/image-store.test.ts`、`packages/adapters/test/pi-vision-provider.test.ts` |
| 核心逻辑与算子单测 | 草稿创建/确认/幂等/失败降级、纠错 Diff、原图存储配额、24h 孤儿清理与手动/留存清理；Stage 1–3 全套算子正向、边界与防误杀验证 | `packages/core/test/intake.test.ts`、`packages/core/test/receipt-pipeline-stage1-2.test.ts`、`packages/core/test/receipt-pipeline-stage3.test.ts` |
| 离线黄金评测门禁 | ≥ 25 组脱敏小票与长尾脏场景全量回归，校验 PII 零泄露、过敏原 100% 召回、非食品召回、误杀率、去重 F1、单位准确率与 P95 延迟 | `pnpm eval:receipt-pipeline`（`packages/fakes/src/receipt-golden-dataset.ts` + `scripts/eval-receipt-pipeline.mjs`） |
| 端到端与离线夹具 E2E | 权威场景 ID（含 `E2E-INTAKE-DRAFT`、`E2E-RECEIPT-PURGE`、`E2E-OFFLINE-FIXTURES`、`E2E-INTAKE-MULTI-IMAGE`、`E2E-ORPHAN-RECEIPT-AND-STORAGE-QUOTA`、`E2E-WEB-CORE-FLOW`、`E2E-WEB-MULTI-IMAGE-INTAKE` 等）与测试文件路径统一维护于 [04-delivery.md#3-e2e-验收场景表](04-delivery.md#3-e2e-验收场景表) | 见 `04-delivery.md` |
