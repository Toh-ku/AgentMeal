# 07. VLM 小票与订单截图识别入库规范

适用 ADR：[0001](../adr/0001-record-architecture-decisions.md)、[0003](../adr/0003-vlm-draft-confirm-ingestion.md)、[0005](../adr/0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md)、[0009](../adr/0009-http-hardening-model-timeouts-and-sse-keepalive.md)、[0013](../adr/0013-atomic-secrets-wal-hot-backup-and-retention-governance.md)、[0018](../adr/0018-client-receipt-precompression-and-multi-image-merge.md)、[0019](../adr/0019-shopping-list-and-receipt-reconciliation.md)、[0027](../adr/0027-provider-agnostic-vision-low-reasoning-and-output-budget.md)、[0032](../adr/0032-operator-based-receipt-intake-pipeline.md)、[0033](../adr/0033-receipt-pipeline-observability-feedback-diff-and-offline-eval.md)、[0035](../adr/0035-adopt-minio-object-storage-and-presigned-direct-upload.md)、[0037](../adr/0037-decompose-stateless-api-async-workers-and-cronjob.md)、[0038](../adr/0038-extract-stateless-llm-gateway-with-usage-ledger.md)、[0039](../adr/0039-replace-daily-count-quota-with-account-token-credits.md)。

AgentMeal 将视觉大模型（VLM）作为**可插拔的多模态小票/生鲜订单解析器**，严禁把模型识别结果直接写入正式库存。在 v1.0.0 中，图片上传采用「预签名直传 MinIO → 异步任务队列 → SSE 算子实时进度 → 草稿确认入库 → Token 额度结算/退还」的三步异步闭环，彻底将大二进制流与长耗时 VLM 推理从 Core API 剥离。

## 1. 设计原则与硬红线

- **外部 VLM 输出一律视为不可信数据：** 必须经三段式 `ReceiptPipeline` 的条目级容错校验与确定性后置算子清洗标准化；识别结果**只能先落为 `pending_review` 状态的 `IntakeDraft`**，经用户逐项核对确认后方可进入正式库存。
- **失败绝不静默丢弃或误入库：** 单条畸形输出支持局部抢救与安全隔离计入 `droppedItemCount`；伪造魔数、上游超时、网络错误、顶层结构非法或全量条目不可恢复均 Fail-safe 落为 `failed` 任务与草稿，不写入库存并全额退还本次预冻结视觉额度，引导用户重试或转手动录入。
- **隐私最小化：** 提取 Prompt 明确丢弃收货人姓名、手机号、详细地址、支付账号、银行卡尾号与商户订单流水号；所有提取文本经 `ReceiptPiiScrubOp` 强化清洗；原图存放在 MinIO，支持确认后一键清理、按天数留存清理及 Cron 24h 宽限期孤儿清理。
- **客户端预压缩 + 服务端/Worker 零信任：** 前端预压缩仅用于提速与省流量；Core API 校验元数据与用户原图存储配额，`apps/worker-receipt` 下载 MinIO 对象时仍强制流式校验字节上限与文件头魔数。
- **按购买批次独立入库（FEFO）：** 确认入库时按购买批次新增 `InventoryItem`（各自保留 `purchasedAt`、`expiresAt` 与 `sourceDraftId`），不做跨批次静默合并，确保精准追踪临期。

## 2. 端到端异步数据流与分层边界

```mermaid
flowchart LR
  UI["apps/web\nReceiptIntakeModal\n+ image-compress.ts"]
  PROXY["Nginx / Ingress\n/s3/ -> minio:9000 (保留 Host)"]
  S3[("MinIO\nreceipts/<userId>/yyyy-mm/<id>.<ext>")]
  API["apps/server\n/receipt-uploads/presign\n/receipt-jobs (202)\n/receipt-jobs/:id/stream (SSE)"]
  KAFKA["Kafka\nreceipt.jobs (.dlq)"]
  WR["apps/worker-receipt\n零信任魔数校验 + ReceiptPipelineRunner\n+ CreditService 结算/退还"]
  GW["apps/llm-gateway\n/internal/v1/vision/extract\n+ llm_usage_ledger"]
  REDIS["Redis\nPubSub receipt:job:<id>"]
  PG[("PostgreSQL (FORCE RLS)\nreceipt_jobs / receipt_images\nintake_drafts / inventory_items\ncredit_accounts / credit_ledger")]

  UI -->|"1. POST /presign"| API
  UI -->|"2. 并行直传 PUT"| PROXY
  PROXY --> S3
  UI -->|"3. POST /receipt-jobs (202)"| API
  API -->|"冻结视觉额度 & 写 queued 任务"| PG
  API -->|"投递 ReceiptJobPayload"| KAFKA
  UI <-->|"4. SSE 订阅算子实时进度"| API
  KAFKA --> WR
  WR <-->|"流式拉取 & 魔数校验"| S3
  WR -->|"未命中缓存调用"| GW
  WR -->|"实时发布 operator_progress"| REDIS
  REDIS --> API
  WR -->|"落库 pending_review 草稿 & 结算/退还"| PG
  UI -->|"5. 人工核对 POST /confirm"| API
  API -->|"单事务写库存 + 核销清单 + Diff 审计"| PG
```

- `packages/core/intake` 仅依赖异步抽象端口 `ObjectStorage`、`VisionIntakeProvider`、`IntakeDraftRepository`、`InventoryRepository`、`ProfileRepository` 与 `ShoppingListService`，不依赖 `@aws-sdk/client-s3`、具体模型 SDK 或原生图像库。

## 3. 客户端预压缩与多图合并交互

由 `apps/web/src/lib/image-compress.ts` 与 `ReceiptIntakeModal.tsx` 实现，零原生/后端二进制依赖：

| 参数 / 行为 | 规格值 | 说明 |
| --- | --- | --- |
| 长边上限 `RECEIPT_MAX_DIMENSION` | `2048px` | 等比缩放，不改变原图纵横比 |
| 跳过阈值 `RECEIPT_SKIP_COMPRESS_MAX_BYTES` | `600 KB` | 长边 `<= 2048px` 且体积 `<= 600 KB` 时直接跳过重编码 |
| 输出质量 `RECEIPT_JPEG_QUALITY` | `0.85` | `<canvas>` 铺白底后输出 JPEG；若压缩后体积反增则保留原图 |
| 异常回退 | 透明回退原图 | 浏览器不支持 `createImageBitmap` 或解码失败时直接上传原图，不阻断流程 |
| 多图上限 `MAX_RECEIPT_IMAGES_PER_DRAFT` | `4 张` | 选 1 张时自动预压缩并直传识别；多选或续拍 2–4 张时进入排序队列，点击「合并识别」一次性预签名直传与创建任务 |

## 4. 三步预签名直传、异步任务与额度结算

所有 API 端点均须携带有效会话 Cookie，写操作须通过同源校验。

| 端点 | 方法与入参 | 行为与约束 |
| --- | --- | --- |
| `/api/v1/receipt-uploads/presign` | `POST JSON`（`ReceiptUploadPresignRequestSchema`：`files[1..4]`、`sourceType`） | 校验文件名、允许 MIME（`image/jpeg` / `image/png` / `image/webp`）、单文件 `<= 10 MB` 及 `unpurgedBytes + sum(sizeBytes) <= maxUserReceiptBytes`（默认 `200 MB`，超限 `413 PAYLOAD_TOO_LARGE`）；生成 `objectKey = receipts/<userId>/<yyyy-mm>/<uuid>.<ext>`，使用仅含 Origin 的 `signerClient` 绑定 `ContentType` 与精确 `ContentLength` 签发预签名 URL，并将路径拼接 `/s3/` 前缀返回（`headers` 仅含 `{ "Content-Type" }`） |
| 浏览器直传 `PUT /s3/<bucket>/<objectKey>` | 浏览器直接 `fetch` `PUT` 二进制文件 | Nginx / K8s Ingress 将 `/s3/(.*)` 重写为 `/$1` 转发至 MinIO 并保留 `Host` 头，满足浏览器 `CSP connect-src 'self'`；大图片字节流完全绕过 Core API |
| `/api/v1/receipt-jobs` | `POST JSON`（`CreateReceiptJobInputSchema`：`objectKeys[1..4]`、`sourceType`，支持 `Idempotency-Key`） | 严格正则校验每个 `objectKey` 归属当前 `userId` 且无 `..` 穿越（越权返回 `403 FORBIDDEN`）；调用 `ObjectStorage.headObject()` 核实对象存在、非空且总大小与单用户配额未超限（`413`）；调用 `CreditService.freezeForVision(userId, jobId)` 预冻结 `100` Credits（余额不足返回 `402 INSUFFICIENT_CREDITS`）；落库 `receipt_jobs`（`queued`）并向 Kafka `receipt.jobs` 投递后返回 `202 Accepted { jobId, status, job }`（投递失败即标记失败并全额退还冻结额度） |
| `/api/v1/receipt-jobs/:id`、`.../stream` | `GET` / `GET SSE` | 查询任务状态或订阅算子实时进度（API 先订阅 Redis `receipt:job:<jobId>` 再读 PG 初始态防竞态），流式推送 `job_status`、`operator_progress`、`job_completed`、`job_failed` |
| `/api/v1/intake-drafts/:id` | `GET` | 按当前租户（PG `FORCE RLS`）返回指定草稿及全部条目与关联图片 ID 列表（跨租户返回 `404`） |
| `/api/v1/intake-drafts/:id/confirm` | `POST JSON`（`ConfirmIntakeDraftInputSchema`） | 单事务确认入库并自动核销采购清单，返回 `{ draft, createdItems, reconciledShoppingItems, alreadyConfirmed }` |
| `/api/v1/privacy/receipts`、`.../purge` | `GET` / `POST` | 查询未清理原图统计，或物理删除 MinIO 非 `pending_review` 原图并标记 `purged_at` |

## 5. 异步 Worker 识别、Prompt 约束与三段式算子管线

### 5.1 `apps/worker-receipt` 与 `GatewayVisionIntakeProvider`

- **幂等抢占与零信任校验：** `apps/worker-receipt` 消费 Kafka `receipt.jobs`（支持最多 3 次重试与 `receipt.jobs.dlq` 死信队列），先执行 `ReceiptJobRepository.claimForProcessing(jobId)`（`WHERE status = 'queued'`）；随后逐个拉取 MinIO 对象字节并执行流式 `10 MB` 拦截与魔数校验（`FF D8 FF` JPEG、`89 50 4E 47 0D 0A 1A 0A` PNG、`RIFF....WEBP` WebP），失败即标记 `failed` 并全额退还冻结额度。
- **网关调用与跨厂商低思考策略：** `GatewayVisionIntakeProvider` 携 `X-Correlation-Id: <jobId>` 调用 `apps/llm-gateway` `POST /internal/v1/vision/extract`（`temperature: 0.1`、`maxTokens: 16384`、多图独立 `image_url` block、跨厂商低思考强度提示与 `response_format: { type: "json_object" }`，硬超时默认 `60s`）。Gateway 内部负责主备模型熔断降级并将真实 Token 与 Credits 计入 `llm_usage_ledger`。
- **Token 额度按真实用量结算 / 退还：**
  - 命中 `ReceiptCacheLookupOp` 缓存复用（`draft.cacheHit === true`）、或管线失败（`failed` / 超时 / 魔数非法）时，调用 `CreditService.refundOnFailureOrCacheHit()` 全额释放预冻结额度，零扣费；
  - 正常识别落库 `pending_review` 草稿时，查询 `llmUsageRepo.sumCreditsByCorrelationId(jobId)` 得到真实消耗，调用 `CreditService.settleFromUsage()` 多退少补。

### 5.2 系统 Prompt 强制规则

1. 仅输出严格合法 JSON 对象，禁止额外解释文本；保持极简思考并直接输出结果。
2. 严格丢弃收货人姓名、手机号、详细地址、支付账号、银行卡尾号与商户订单流水号。
3. 购物袋、配送费、满减优惠、纸巾等非食品项若列出必须标记 `isFood: false`（草稿前端默认不勾选）。
4. 无法确定保质期时 `estimatedShelfLifeDays` 填 `null`。
5. 多张分段图片按序合并提取，并自动去除相邻图片衔接处重叠拍摄的重复条目。

### 5.3 三段式可插拔算子管线（`ReceiptPipeline` + `ReceiptOperator`）

`ReceiptPipelineRunner` 顺序执行三段共 10 个纯 TypeScript 算子（通过 `onProgress` 回调实时推送 `operator_progress` 至 Redis Pub/Sub）：

#### Stage 1 — 前置门禁与去重算子组（`pre_process`）

| 算子 | 职责与行为 |
| --- | --- |
| `BatchSelfDedupOp` | 按字节计算每张图 `sha256`，剔除同批多图上传中的重复图片并记入 `filteredCount` |
| `ImageQualityGateOp` | 校验空字节、合法图片格式与纯 JS 零依赖解析的 JPEG/PNG/WebP 头部宽高，前置拦截损坏或过小（默认 `< 64px`）的无效图片并抛 `VALIDATION_ERROR`（`400`） |
| `ReceiptCacheLookupOp` | 基于有序 `sha256` 指纹异步查询当前租户最近一条可复用的非失败草稿（`pending_review` 或 `confirmed`）；命中时标记 `cacheHit = true`、`reusedFromDraftId`，跳过 Stage 2 外部 VLM 调用并复用条目，随后全额退还冻结额度 |

#### Stage 2 — 抽取与条目级容错算子（`extract`）

| 算子 | 职责与行为 |
| --- | --- |
| `VlmExtractAndRepairOp` | ① 对瞬态上游错误执行有界指数退避重试；② 原始文本经 `extractJsonObject(rawText)` 三级容错提取；③ **条目级校验与局部抢救**：顶层须为含 `items` 数组的对象（否则 Fail-safe 抛 `VLM_EXTRACTION_FAILED`）；逐条校验 `VlmExtractedItemSchema`，残缺条目尝试从 `rawText` / `name` 做最小字段修复（回退 `quantity = 1`、`unit = "份"`、`location = "fridge"`、`confidence = 0.4` 并记 `repaired_from_malformed_item`），彻底损坏条目安全隔离并计入 `droppedItemCount`；仅当原 `items` 非空且全部不可恢复时才按 `failed` 失败 |

#### Stage 3 — 确定性后置清洗、去重与富化算子链（`post_process`）

| 序号 | 算子 | 职责与行为 |
| --- | --- | --- |
| 1 | `ReceiptPiiScrubOp` | 在 `redactString()` 基础上拦截 16–19 位银行卡号/尾号、长订单流水号、中文详细门牌地址模式与会员手机号 |
| 2 | `NonFoodFilterOp` | 基于非食品词典与白名单防误杀规则（如不误杀「袋装牛奶」「盒装鸡蛋」「打包菜」），将购物袋/冰袋/配送费/抽纸等强制置 `isFood = false`、`selected = false` |
| 3 | `IngredientCanonicalizeOp` | 调用 `packages/core/src/inventory/ingredient-normalizer.ts` 计算 `canonicalName`（与采购清单核销共用同一口径） |
| 4 | `UnitAndQuantityCrossCheckOp` | 从 `rawText` 解析常见规格与倍数（如 `950ml*2`、`2斤`、`5两`），执行标准单位换算并与 VLM 结果交叉纠偏 |
| 5 | `CrossImageOverlapDedupOp` | 基于 `canonicalName`、标准量纲与原文相似度合并多图衔接处重复条目，保留高置信度项并累计 `mergedCount` |
| 6 | `ShelfLifeAndLocationEnrichOp` | 基于生鲜品类先验表补全与纠偏 `estimatedShelfLifeDays` 和 `location` |
| 7 | `DraftAllergenFlagOp` | 异步读取 `UserProfile.allergens` 并复用 `checkAllergens()` 为命中条目附加 `allergenWarnings` 预警数组 |

### 5.4 算子级可观测报告、用户纠错 Diff 与离线黄金评测

- **算子级可观测报告（`ReceiptPipelineSummary`）：** 持久化于 `intake_drafts.pipeline_summary_json` 并写入 `intake_draft.pipeline_executed` 审计，前端弹窗据此展示缓存复用退费、过滤非食品数、合并重叠项数、局部恢复数及折叠耗时明细。
- **用户纠错 Diff 闭环（`DraftCorrectionDiff`）：** 在 `IntakeService.confirmDraft()` 同一次 PG 事务内比对用户最终提交与管线原始生成条目，将脱敏纠错指标写入 `intake_draft.user_corrections` 审计；重复幂等确认不重复写审计。
- **离线黄金评测集与 CLI 门禁（`pnpm eval:receipt-pipeline`）：** 在 `tests/fixtures/receipt-golden-dataset.ts` 维护 ≥ 25 组脱敏小票与长尾脏场景评测集，由 `scripts/eval-receipt-pipeline.mjs` 离线驱动真实 `ReceiptPipelineRunner` 校验 PII 泄露率 `=== 0%`、过敏原召回率 `=== 100%`、非食品召回率 `>= 95%`、食品误杀率 `<= 2%`、单位准确率 `>= 90%`、多图去重 F1 `>= 90%` 与 P95 延迟。

## 6. 原图存储配额、24h 宽限期与超时回收

- **对象键规范：** `receipts/<userId>/<yyyy-mm>/<imageId>.<ext>`，单用户未清理原图配额默认 `200 MB`（`AGENTMEAL_MAX_USER_RECEIPT_BYTES`）。
- **三重清理与超时守护：**
  1. **用户手动一键清理：** `POST /api/v1/privacy/receipts/purge` 删除 MinIO 非 `pending_review` 对象并更新 `purged_at`。
  2. **按天数留存清理（`apps/cron cleanup-orphan-objects`）：** 配置 `AGENTMEAL_RECEIPT_RETENTION_DAYS > 0` 时，自动清理超期的已确认/失败/取消原图。
  3. **24 小时孤儿宽限期与僵死任务超时回收（`apps/cron cleanup-orphan-objects`）：** 清理超过 `24 小时`未绑定任何草稿的数据库 `receipt_images` 与 MinIO 上无数据库引用的游离对象（24h `lastModifiedAt` 宽限期保护正在进行的预签名直传）；同时回收在 `queued`/`processing` 停留超过 `RECEIPT_JOB_STALE_TIMEOUT_MS`（默认 `5m`）的僵死 `receipt_jobs`，标记 `MODEL_TIMEOUT` 失败、发 SSE `job_failed` 并全额退还冻结额度。

## 7. 失败降级矩阵与验收测试

| 故障场景 | HTTP / 错误码 | 系统行为与降级 |
| --- | --- | --- |
| 超过 4 张、空文件或单图 `> 10 MB` / 超单用户 `200 MB` 配额 | `400` / `413 PAYLOAD_TOO_LARGE` | `/presign` 或 `/receipt-jobs` 直接拦截，不冻结额度 |
| 伪造 `objectKey` 跨用户访问或路径穿越 | `403 FORBIDDEN` | `/receipt-jobs` 直接拦截，不触碰 MinIO |
| 可用 Token 额度不足（`< 100` Credits） | `402 INSUFFICIENT_CREDITS` | `/receipt-jobs` 拒绝创建任务，引导管理员调额或手动录入 |
| 伪造非 JPEG/PNG/WebP 魔数或损坏图片（`< 64px`） | `415 UNSUPPORTED_MEDIA_TYPE` / `400 VALIDATION_ERROR` | `worker-receipt` 安全拦截标记任务 `failed` 并全额退还冻结额度 |
| VLM 超时、网关故障或返回非法/全量损坏 JSON | `502 VLM_TIMEOUT` / `VLM_EXTRACTION_FAILED` | 网关熔断降级 & Worker 重试后仍失败则落盘 `failed` 任务与草稿，全额退还冻结额度 |

| 测试层级 | 覆盖范围 | 测试文件 / 命令 |
| --- | --- | --- |
| 前端与适配器测试 | 客户端预压缩、Credits 进度状态机、MinIO 预签名直传 `/s3/` 与魔数拦截、`GatewayVisionIntakeProvider` | `apps/web/test/image-compress.test.ts`、`apps/web/test/credits-and-receipt-job.test.ts`、`apps/web/test/receipt-pipeline-ui.test.ts`、`packages/adapters/test/integration/minio-presign.test.ts`、`packages/adapters/test/pi-vision-provider.test.ts` |
| 核心逻辑与算子单测 | Stage 1–3 全套算子、纠错 Diff、Credit 冻结/结算/退还 | `packages/core/test/receipt-pipeline-stage1-2.test.ts`、`packages/core/test/receipt-pipeline-stage3.test.ts`、`packages/core/test/correction-diff.test.ts`、`packages/core/test/credit-service.test.ts` |
| 离线黄金评测门禁 | ≥ 25 组脱敏小票与长尾脏场景全量回归门禁 | `pnpm eval:receipt-pipeline`（`tests/fixtures/receipt-golden-dataset.ts` + `scripts/eval-receipt-pipeline.mjs`） |
| 分布式容器 E2E 与浏览器 E2E | 权威场景 ID 与测试文件路径统一维护于 [04-delivery.md#3-e2e-验收场景表](04-delivery.md#3-e2e-验收场景表) | `tests/e2e/distributed/presigned-receipt-async-flow.test.ts`、`tests/e2e/web-core-flow.spec.ts`、`tests/e2e/web-intake-multi-image.spec.ts` |
