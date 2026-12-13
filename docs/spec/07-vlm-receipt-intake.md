# 07. VLM 小票与订单截图识别入库规范

适用 ADR：[0001](../adr/0001-record-architecture-decisions.md)、[0003](../adr/0003-vlm-draft-confirm-ingestion.md)、[0005](../adr/0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md)、[0009](../adr/0009-http-hardening-model-timeouts-and-sse-keepalive.md)、[0010](../adr/0010-quota-reservation-rollback-and-timezone-reset.md)、[0013](../adr/0013-atomic-secrets-wal-hot-backup-and-retention-governance.md)、[0018](../adr/0018-client-receipt-precompression-and-multi-image-merge.md)、[0019](../adr/0019-shopping-list-and-receipt-reconciliation.md)、[0021](../adr/0021-unify-single-sqlite-database-and-flat-storage.md)、[0024](../adr/0024-consistent-backup-restore-and-receipt-storage-governance.md)、[0025](../adr/0025-remove-user-byok-and-use-admin-shared-provider.md)。

AgentMeal 将视觉大模型（VLM）作为**可插拔的多模态小票/生鲜订单解析器**，严禁把模型识别结果直接写入正式库存。本规范定义从客户端预压缩、服务端入口校验与共享配额、VLM 适配与容错解析、草稿人工确认、采购清单联动到原图隐私治理的完整行为契约。

## 1. 设计原则与硬红线

- **外部 VLM 输出一律视为不可信数据：** 必须经过 `VlmReceiptExtractionSchema` 严格校验与字段标准化；识别结果**只能先落为 `pending_review` 状态的 `IntakeDraft`**，经用户逐项核对确认后方可进入正式库存。
- **失败绝不静默丢弃或误入库：** 上游超时、网络错误或非法 JSON 均落为 `failed` 草稿并保留脱敏 `errorSummary`，同时自动回滚本次共享视觉配额，引导用户重试或转手动录入。
- **隐私最小化：** 提取 Prompt 明确丢弃小票中的收货人姓名、手机号、详细地址、支付账号、银行卡尾号与商户订单流水号；所有提取文本经 `redactString()` 脱敏；原图支持一键清理、按天数留存清理及孤儿自动清理。
- **客户端预压缩 + 服务端零信任：** 前端预压缩仅用于提速与省流量，服务端仍强制校验包体上限、图片总数、魔数格式与单用户原图存储配额。
- **按购买批次独立入库（FEFO）：** 确认入库时按购买批次新增 `InventoryItem`（各自保留 `purchasedAt`、`expiresAt` 与 `sourceDraftId`），不做跨批次静默合并，确保精准追踪临期。

## 2. 端到端数据流与分层边界

```mermaid
flowchart LR
  UI["apps/web\nReceiptIntakeModal\n+ image-compress.ts\n（<=2048px, JPEG 0.85）"]
  HTTP["apps/server\nPOST /api/v1/intake-drafts/from-image\n11MB 入口 / 10MB 总图 / 魔数 / 配额预留"]
  CORE["packages/core/intake\nIntakeService\n200MB 存储配额 / SHA-256 查重 / 事务编排"]
  FS[("LocalImageStore\nreceipts/yyyy-mm/<id>.<ext>")]
  VLM["packages/adapters/pi\nPiVisionIntakeProvider\n多图 image block + 60s 硬超时\n+ extractJsonObject 三级容错"]
  DB[("SQLite agentmeal.db\nreceipt_images / intake_drafts\nintake_draft_items / intake_draft_images\ninventory_items / shopping_list_items")]

  UI -->|"multipart/form-data\n1–4 张图"| HTTP
  HTTP --> CORE
  CORE -->|"saveImage / 回滚 purge"| FS
  CORE -->|"VisionIntakeProvider"| VLM
  VLM -->|"原始 JSON 对象"| CORE
  CORE -->|"Zod 校验 + 脱敏落库"| DB
  UI -->|"人工核对 POST /confirm"| HTTP
  CORE -->|"单事务写库存 + 核销待买清单"| DB
```

- `packages/core/intake` 仅依赖抽象端口 `VisionIntakeProvider`、`ImageStore`、`IntakeDraftRepository`、`InventoryRepository` 与 `ShoppingListService`，不依赖具体模型 SDK 或文件系统实现；离线单测与 E2E 注入 `FakeVisionProvider` + 离线夹具。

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
| `/api/v1/intake-drafts/from-image` | `POST multipart/form-data`（兼容 `file` 与多张 `files`，可选 `sourceType`: `receipt_photo \| app_order_screenshot`） | 入口总请求体上限 `11 MB`（超限 `413`）；图片张数 `1–4` 张；单张及合并总大小上限 `10 MB`（`413`）；逐张魔数校验（`FF D8 FF` JPEG、`89 50 4E 47 0D 0A 1A 0A` PNG、`RIFF....WEBP` WebP，非法返回 `415 UNSUPPORTED_MEDIA_TYPE`）；校验管理员共享模型已配置后预留 **1 次**共享 `vision` 配额（无论 1–4 张均仅扣 1 次）；识别抛错、超时或返回 `failed` 草稿时自动回滚配额并记 `QUOTA_REFUNDED` 日志；成功返回 `201 { draft }` |
| `/api/v1/intake-drafts/:id` | `GET` | 按当前租户返回指定草稿及全部条目与关联图片 ID 列表（`404 NOT_FOUND` 隔离跨租户访问） |
| `/api/v1/intake-drafts/:id/confirm` | `POST JSON`（`ConfirmIntakeDraftInputSchema`） | 单事务确认入库并自动核销采购清单，返回 `{ draft, createdItems, reconciledShoppingItems, alreadyConfirmed }` |
| `/api/v1/privacy/receipts` | `GET` | 返回当前租户原图统计 `ReceiptStorageStats`（`unpurgedCount`、`unpurgedBytes`、`purgedCount`、`purgeableCount`、`purgeableBytes`） |
| `/api/v1/privacy/receipts/purge` | `POST JSON`（`PurgeReceiptsInputSchema`：`olderThanDays?`, `includeFailed=true`） | 物理删除已确认（及可选失败/取消）草稿关联原图并标记 `purged_at`，保护 `pending_review` 草稿原图不被误删 |

## 5. VLM 适配、Prompt 约束与结构化解析

### 5.1 `PiVisionIntakeProvider` 运行参数

- **凭据来源：** 按 [ADR 0025](../adr/0025-remove-user-byok-and-use-admin-shared-provider.md) 统一读取管理员 `system_secrets`（支持独立 `visionProvider` / `visionBaseUrl` / `visionApiKey` / `visionModel`，未单设时回退共享对话 Provider，或只读环境变量 `AGENTMEAL_MODEL_API_KEY`）。
- **多图编码：** 将 1–4 张图片按用户顺序编码为 Base64 并作为多个独立 `image` block 放入同一轮 `user` 消息，避免垂直拼图导致的分辨率糊化。
- **采样与超时控制：** `temperature: 0.1`、`maxTokens: 8192`；硬超时默认 `60,000ms`（可由 `AGENTMEAL_VISION_TIMEOUT_MS` 覆盖）并组合外部请求 `AbortSignal`。
- **Provider 兼容参数：** 当 `model.api === "openai-completions"` 时自动附带 `response_format: { type: "json_object" }`；针对 DeepSeek 视觉模型额外传入 `thinking: { type: "enabled" }` 与 `reasoning_effort: "low"`，防止高思考强度耗尽输出 Token 截断 JSON（见 [open-questions.md](open-questions.md) `Q02`）。

### 5.2 系统 Prompt 强制规则

1. 仅输出严格合法 JSON 对象，禁止额外解释文本。
2. 严格丢弃收货人姓名、手机号、详细地址、支付账号、银行卡尾号与商户订单流水号。
3. 购物袋、配送费、满减优惠、纸巾等非食品项若列出必须标记 `isFood: false`（草稿前端默认不勾选）。
4. 无法确定保质期时 `estimatedShelfLifeDays` 填 `null`。
5. 多张分段图片按序合并提取，并自动去除相邻图片衔接处重叠拍摄的重复条目。

### 5.3 三级容错 JSON 提取与 Zod 校验

- **`extractJsonObject(rawText)`：** 依次尝试：① 剥离 Markdown 代码围栏后直接 `JSON.parse`；② 截取首 `{` 到末 `}` 子串解析；③ 修复尾逗号（`,}` / `,]`）与相邻对象漏逗号（`}{` → `},{`）后解析；仍失败则抛错进入安全降级。
- **`VlmReceiptExtractionSchema` 标准化：**
  - `purchasedAt`：空串归一化为 `null`，最终由 `normalizeUtcIso()` 归一化为 UTC ISO-8601（缺失回退当前时间）。
  - 单条 `items[]`：`rawText` 与 `name` 经 `redactString()` 脱敏；`category` 默认 `"other"`；`quantity` 经 `clampQuantity()` 归一化（非法/非正回退 `1`）；`unit` 默认 `"份"`；`location` 非法值安全回退 `"fridge"`；`estimatedShelfLifeDays` 限制 `1–1095` 天并按 `purchasedAt + days` 计算 `expiresAt`；`confidence` 限定 `[0, 1]` 默认 `0.8`；`selected` 初始等于 `isFood`。

## 6. 草稿生命周期、重复检测与采购核销

### 6.1 数据表与关系（单一 `agentmeal.db`）

| 表名 | 职责与隔离 |
| --- | --- |
| `receipt_images` | 记录每张原图元数据（`sha256`、`source_type`、`mime_type`、`size_bytes`、`relative_path`、`purged_at`），带 `(user_id, id)` 复合约束 |
| `intake_drafts` | 草稿主表（`status`: `pending_review \| confirmed \| failed \| cancelled`、`receipt_image_id` 首图兼容列、`duplicate_of_draft_id`、`purchased_at`、`error_summary`、`confirmed_at`） |
| `intake_draft_images` | 多图合并关联表 `(draft_id, receipt_image_id, sort_order)`，复合外键锁定同租户归属 |
| `intake_draft_items` | 草稿候选条目子表（`raw_text`、`name`、`category`、`quantity`、`unit`、`location`、`expires_at`、`confidence`、`selected`、`is_food`） |

### 6.2 疑似重复检测与事务确认

- **SHA-256 查重：** 落盘前逐张计算 `sha256`，若命中当前租户已存在图片及草稿，自动填充 `duplicateOfDraftId` 提示用户疑似重复上传（不强行阻断，由用户核对决定）。
- **原图落盘回滚：** 多图循环保存中任意一张失败时，立即尽力回滚已写入的 `receipt_images` 行与磁盘文件，避免产生半截脏记录。
- **幂等确认（`confirmDraft`）：**
  - 已处于 `confirmed` 的草稿再次调用直接返回原有 `createdItems`、`reconciledShoppingItems` 与 `alreadyConfirmed: true`，绝不重复建库存；
  - 非 `pending_review`（如 `failed` / `cancelled`）返回 `409 CONFLICT`；
  - 单次 SQLite 事务内完成：① 过滤 `selected && quantity > 0` 条目按批次批量新建 `InventoryItem`（`sourceDraftId = draft.id`）；② 调用 `ShoppingListService.reconcileWithReceiptItems()` 匹配并核销 `pending` 待买项（标为 `purchased` 并写 `linkedDraftId`）；③ 更新草稿状态为 `confirmed`；④ 写入 `intake_draft.confirmed` 审计事件。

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
| VLM 超时（`> 60s`）或上游异常 | `502 VLM_TIMEOUT` / `VLM_EXTRACTION_FAILED` | 落盘 `failed` 草稿（含脱敏摘要与 `draftId`）、写 `intake_draft.failed` 审计、自动回滚共享视觉配额 |
| VLM 返回非法 JSON 或不符 Zod Schema | `502 VLM_EXTRACTION_FAILED` | 安全拦截并落盘 `failed` 草稿、写审计、回滚共享视觉配额，绝不写库存 |

| 测试层级 | 覆盖范围 | 测试文件 |
| --- | --- | --- |
| 前端与适配器单测 | 客户端预压缩缩放/白底/回退、魔数校验/路径穿越、`PiVisionIntakeProvider` JSON 容错/多图/DeepSeek 参数/超时 | `apps/web/test/image-compress.test.ts`、`packages/adapters/test/image-store.test.ts`、`packages/adapters/test/pi-vision-provider.test.ts` |
| 核心逻辑单测 | 草稿创建/确认/幂等/失败降级、原图存储配额、24h 孤儿清理与手动/留存清理 | `packages/core/test/intake.test.ts` |
| 端到端与离线夹具 E2E | `E2E-RECEIPT-INTAKE`、`E2E-RECEIPT-PRIVACY-PURGE`、`E2E-OFFLINE-RECEIPT-FIXTURES`、`E2E-MULTI-IMAGE-RECEIPT-INTAKE`、`E2E-SHOPPING-LIST-RECONCILE`、`E2E-ORPHAN-RECEIPT-AND-QUOTA`、`E2E-WEB-RECEIPT-INTAKE`、`E2E-WEB-MULTI-IMAGE-INTAKE` | `tests/e2e/intake-draft.test.ts`、`tests/e2e/offline-fixtures.test.ts`、`tests/e2e/shopping-list.test.ts`、`tests/e2e/p1-quality-and-ops.test.ts`、`tests/e2e/web-flow.spec.ts`、`tests/e2e/web-shopping-and-reminders.spec.ts` |
