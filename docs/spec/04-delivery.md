# 04. 交付、测试与验收规范

适用 ADR：[0001](../adr/0001-record-architecture-decisions.md)、[0007](../adr/0007-chatgpt-inspired-mobile-first-web-ui-system.md)、[0028](../adr/0028-streamdown-markdown-and-collapsible-tool-activity-ui.md)、[0033](../adr/0033-receipt-pipeline-observability-feedback-diff-and-offline-eval.md)、[0034](../adr/0034-adopt-postgresql-with-rls-and-async-ports.md)、[0035](../adr/0035-adopt-minio-object-storage-and-presigned-direct-upload.md)、[0037](../adr/0037-decompose-stateless-api-async-workers-and-cronjob.md)、[0039](../adr/0039-replace-daily-count-quota-with-account-token-credits.md)、[0041](../adr/0041-remove-fakes-and-test-against-real-containers.md)、[0042](../adr/0042-self-service-registration-and-declarative-admin.md)、[0043](../adr/0043-extract-one-shot-bootstrap-command.md)、[0045](../adr/0045-remove-static-web-hosting-from-api.md)、[0047](../adr/0047-simplify-container-bind-host-and-drop-cloudflared.md)、[0049](../adr/0049-standardize-docker-compose-delivery-and-drop-kubernetes.md)、[0050](../adr/0050-semantic-dual-theme-and-no-fouc-boot.md)、[0052](../adr/0052-minimal-chat-shell-modal-settings-and-drop-archive.md)、[0053](../adr/0053-email-verification-for-registration.md)。

> 里程碑进度、核心产出与退出验收标准统一维护在 [`../plans/README.md`](../plans/README.md#里程碑)，本页只保留完成定义、测试策略与 E2E 验收场景契约。

## 1. 单份计划的完成定义（Definition of Done）

- 代码通过仓库的全部静态检查（TypeScript 严格类型检查 `tsc --noEmit`、依赖边界检查 `pnpm check:deps`、文档一致性检查 `pnpm check:docs`）以及计划列出的所有单元测试、容器集成测试、分布式多副本 E2E 与 Playwright 浏览器 E2E 测试。
- 凡涉及系统行为、协议契约或架构边界变化，对应的 `docs/spec/`、`docs/adr/` 与 `packages/protocol` 已在同一次提交中同步更新。
- 新增的用户可见或协议可见行为，已补充到下方「E2E 验收场景表」并落地对应自动化测试。
- `docs/plans/README.md` 中该计划的状态已更新。

## 2. 测试策略

- **多副本容器 E2E 优先：** 使用真实 `packages/core` + 真实 `packages/adapters`（真实 PostgreSQL 16 RLS、Redis、Kafka KRaft、MinIO + Nginx `/s3/`）+ 真实 `apps/llm-gateway` + 2 个无状态 `apps/server` 副本 + 独立 `worker-agent`/`worker-receipt`/`worker-async`/`cron`，仅以协议级 `MockLlmServer`（`test/helpers/mock-llm-server.ts`）替换外部上游 LLM API，完整验证分布式闭环、故障切换与边界条件。
- **适配器容器集成测试：** `packages/adapters/test/integration/`（`postgres-rls.test.ts`、`minio-presign.test.ts`、`redis-coordination.test.ts`、`kafka-bus.test.ts`）针对真实容器运行双角色 RLS、MinIO 预签名代理、Redis Lua 协调与 Kafka 分区/DLQ 集成测试。
- **单元测试：** 聚焦纯逻辑与边界条件（零 `@agent-meal/fakes`）：
  - 四层上下文拼装器（Token 预算裁剪优先级、过敏原/忌口永不裁剪）；
  - 滚动摘要压缩触发条件与失败回退逻辑；
  - 小票识别管线算子（同批自去重、纯 JS 图片头质量校验、缓存复用、条目级局部容错、PII 强化脱敏、非食品过滤及防误杀、食材标准名归一、规格单位交叉换算、多图重叠去重、保质期纠偏与过敏原前置预警）；
  - 临期天数计算、Webhook SSRF 守卫与账户 Token 额度冻结/结算/退还/管理员调额数学结算。
- **离线黄金评测集与质量门禁（`pnpm eval:receipt-pipeline`）：** 在 `tests/fixtures/receipt-golden-dataset.ts` 维护不少于 **25 组**脱敏小票与长尾脏数据黄金评测集，通过 `scripts/eval-receipt-pipeline.mjs` 离线驱动真实 `ReceiptPipelineRunner` 全套算子并输出量化指标表，强制校验质量门槛：隐私零泄露率（`=== 0%`）、过敏原预警召回率（`=== 100%`）、非食品拦截召回率（`>= 95%`）、食品误杀率（`<= 2%`）、单位/数量标准化准确率（`>= 90%`）、多图重叠去重 F1（`>= 90%`）、条目局部恢复率与 P95 处理延迟；任一门槛不达标返回非零退出码。
- **Playwright 浏览器端到端验收（`pnpm test:e2e:web`）：** 默认在本地自动拉起完整多副本分布式栈（`MockLlmServer` + `llm-gateway` + `api-1`/`api-2` 经本地轮询与 `/s3/` 反代 + 三类 Worker + `apps/web/dist` + 真实 PG/Redis/Kafka/MinIO），也支持通过设置 `AGENTMEAL_E2E_BASE_URL`（如 `http://127.0.0.1:8080`）直接针对 `docker compose up -d` 全栈执行真实浏览器验收。

## 3. E2E 验收场景表

> 每当新增或修改用户可见、协议可见的行为，都在同一次提交中更新本表与对应测试文件。

| 场景 ID | 场景描述（给定条件 → 动作 → 预期结果） | 里程碑 | 测试文件路径 |
| --- | --- | --- | --- |
| `E2E-DIST-SSE-FAILOVER` | 向 `api-1` 发起长流式对话并在读取首批 `text_delta` 后强杀 `api-1` → 客户端切换 `api-2` 携带 `afterSeq` 重连 `/stream` → 零丢字、零重复收齐剩余分片与 `done` 并完成额度结算 | M12 | `tests/e2e/distributed/multi-replica-sse-failover.test.ts` |
| `E2E-DIST-PRESIGN-UPLOAD` | 申请 `/receipt-uploads/presign` → 直传 Nginx `/s3/`（零二进制穿透 API）→ 提交 `/receipt-jobs`（`202` 冻结额度）→ SSE 推送算子进度并落库 `pending_review` 草稿 → 确认入库并自动核销待买清单；伪造魔数与哈希缓存命中均全额退还冻结额度 | M12 | `tests/e2e/distributed/presigned-receipt-async-flow.test.ts` |
| `E2E-DIST-RLS-ISOLATION` | 多租户双角色 PostgreSQL `FORCE RLS` 隔离：用户 B 越权访问用户 A 的库存/会话/任务/草稿全返回 `404`、借用 A 的 `objectKey` 提交任务返回 `403`，直连 `tenantPool` 不带 `WHERE` 查询仅返回 0 行 | M12 | `tests/e2e/distributed/presigned-receipt-async-flow.test.ts` |
| `E2E-DIST-GATEWAY-FALLBACK` | `llm-gateway` 主模型连续返回 `429`/`500` 时自动熔断并无缝切换备用提供商完成推理，且在 `llm_usage_ledger` 准确记录 `fallback_used=true` 与真实 Token/Credits 消耗 | M12 | `tests/e2e/distributed/outbox-cron-and-coordination.test.ts` |
| `E2E-DIST-OUTBOX-CRON` | `worker-async` 基于 `FOR UPDATE SKIP LOCKED` 转发 `context.compaction_requested`（乐观锁防并发覆盖、`summarize` 记 `credits_charged=0`）与 `reminder.expiring_due`（SSRF 拦截 + 零重复投递）；`apps/cron` 遵循 Redis 互斥防重入、24h MinIO 孤儿宽限期与超时任务退费 | M12 | `tests/e2e/distributed/outbox-cron-and-coordination.test.ts` |
| `E2E-INTAKE-DRAFT` | 预签名上传小票并经 `worker-receipt` 生成 `pending_review` 草稿 → 用户筛选取消非食品并修改数量后确认 → 正式库存新增对应 `InventoryItem`，草稿状态变为 `confirmed` | M1 / M12 | `tests/e2e/distributed/presigned-receipt-async-flow.test.ts` |
| `E2E-INTAKE-IDEMPOTENCY` | 同一 `IntakeDraft` 连续提交两次确认请求 → 仅生效一次，库存数量不翻倍，第二次返回 `alreadyConfirmed: true` | M1 / M12 | `tests/e2e/distributed/presigned-receipt-async-flow.test.ts` |
| `E2E-INTAKE-FAILSAFE` | 上传伪造图片魔数或无效载荷 → `worker-receipt` 安全拦截标记任务 `failed`、正式库存零变更并全额退还预冻结额度 | M1 / M12 | `tests/e2e/distributed/presigned-receipt-async-flow.test.ts` |
| `E2E-PENDING-ACTION-GATE` | 用户在对话中采纳推荐菜品 → Agent 调用 `meal_propose_adopt` 生成 `PendingAction`（确认前库存与餐史**零变更**）→ 用户调用 `approve` 后原子扣减库存与写入餐史；重复 `approve` 幂等 | M1 / M12 | `tests/e2e/distributed/multi-replica-sse-failover.test.ts` |
| `E2E-ALLERGEN-GUARD` | `UserProfile.allergens` 包含「花生」→ 模型生成含花生的 `meal_propose_adopt` 提案 → 核心层确定性校验拦截该 `PendingAction`，不落库并写入 `allergen.blocked` 审计事件 | M2 / M12 | `tests/e2e/distributed/multi-replica-sse-failover.test.ts` |
| `E2E-CONTEXT-COMPACTION` | 会话消息达到压缩阈值 → `AgentService` 在事务内写入 `context.compaction_requested` Outbox 事件 → `worker-async` 经 `llm-gateway` 异步生成 `ContextSummary` 落库且不扣用户额度，并发过期压缩请求被乐观锁安全跳过 | M2 / M12 | `tests/e2e/distributed/outbox-cron-and-coordination.test.ts` |
| `E2E-SHOPPING-LIST-RECONCILE` | 添加待买清单项（「番茄」）→ 小票识别草稿确认入库（「西红柿」）→ 待买项原子标为 `purchased` 并关联 `linkedDraftId`，重复确认幂等 | M10 / M12 | `tests/e2e/distributed/presigned-receipt-async-flow.test.ts` |
| `E2E-EXPIRING-WEBHOOK-REMINDER` | 配置临期 Webhook 并存在临期食材 → `cron` 写入 `reminder.expiring_due` Outbox → `worker-async` 投递脱敏摘要并写审计，同日二次巡检幂等不重复发送 | M10 / M12 | `tests/e2e/distributed/outbox-cron-and-coordination.test.ts` |
| `E2E-WEBHOOK-SSRF-BLOCK` | 尝试配置指向 `http://`、`127.0.0.1`、`10.x`、`169.254.169.254` 的 Webhook URL → 全部 Fail-safe 阻断返回 `SSRF_BLOCKED` 且不发出内网请求 | M10 / M12 | `tests/e2e/distributed/outbox-cron-and-coordination.test.ts` |
| `E2E-CONVERSATION-BUSY-LOCK` | 同一会话并发发送两条消息 → 第二条立即返回 `409 CONVERSATION_BUSY`；显式 `POST /cancel` 在产出正文前取消流并全额退还预冻结额度 | M6 / M12 | `tests/e2e/distributed/multi-replica-sse-failover.test.ts` |
| `E2E-SELF-AUTH-QUOTA` | 用户通过注册邮箱 6 位验证码（或显式关闭邮箱验证时凭用户名密码）自助注册获得初始 Token 额度并支持用户名/邮箱登录 → 额度耗尽返回 `402 INSUFFICIENT_CREDITS` → 声明式管理员调高额度后恢复对话与小票识别（关闭注册开关返回 `403`，开启邮箱验证未配发信通道 Fail-closed 返回 `503`） | M4 / M12 / v1.0.1 / v1.0.11 | `tests/e2e/distributed/presigned-receipt-async-flow.test.ts` |
| `E2E-RATE-LIMIT-AND-IDEMPOTENCY` | 跨 API 副本触发 `RedisSlidingWindowRateLimiter` 返回 `429 RATE_LIMITED`（含 `Retry-After`）；`Idempotency-Key` 同载荷跨副本重放且改载荷返回 `409 IDEMPOTENCY_CONFLICT` | M12 | `tests/e2e/distributed/outbox-cron-and-coordination.test.ts` |
| `E2E-WEB-CORE-FLOW` | 浏览器访问分布式 Web UI → 完成「预签名直传小票 + 进度条 + 确认入库 → 多副本流式对话获取推荐 → 查看/移除工作记忆标签 → 点击待确认卡片扣减库存」完整闭环 | M2 / M12 | `tests/e2e/web-core-flow.spec.ts` |
| `E2E-WEB-MULTI-USER-FLOW` | 浏览器访问分布式 Web UI → 声明式管理员登录查看 LLM Gateway 就绪状态 → 新用户直接自助注册登录完成入库与推荐并查看 Token 额度与流水 → 管理员后台调额与禁用测试用户 | M5 / M12 / v1.0.1 | `tests/e2e/web-multi-user.spec.ts` |
| `E2E-WEB-EMAIL-VERIFICATION` | 浏览器访问启用邮箱验证的分布式 Web UI → 填用户名与邮箱点击「获取验证码」校验倒计时 → 错误验证码提示剩余次数 → 正确 6 位验证码完成注册登录 → 登出后凭邮箱 + 密码重新登录 → 管理员后台可见已核验邮箱 | v1.0.11 | `tests/e2e/web-multi-user.spec.ts` |
| `E2E-WEB-ONBOARDING` | 新用户自助注册并首次登录进入首页 → 自动展示非阻塞 3 步新手引导 → 勾选过敏原/忌口/人数/厨具/调料并点击「保存并去拍小票」直达小票上传弹窗 → 刷新不再重弹、画像已生效，并支持在设置页重新打开与跳过持久化 | M9 / M12 / v1.0.1 | `tests/e2e/web-onboarding.spec.ts` |
| `E2E-WEB-MULTI-IMAGE-INTAKE` | 浏览器端多选 2 张超大 PNG 小票 → 触发客户端 `<canvas>` 预压缩（缩至 `2048px` 并显著减小体积）→ 排队调序并经预签名直传与异步合并识别生成单份草稿 → 确认后合并食材全部入库 | M9 / M12 | `tests/e2e/web-intake-multi-image.spec.ts` |
| `E2E-WEB-SHOPPING-AND-REMINDERS` | 浏览器端在对话中确认加入待买清单卡片 → 切换待买清单查看 → 预签名上传小票确认后自动划掉待买项并展示提示与核销徽章 → 设置页配置临期 Webhook（飞书通道按需展示并支持配置/清空签名校验密钥、掩码回显）并触发测试推送 | M10 / M12 | `tests/e2e/web-shopping-and-reminders.spec.ts` |
| `E2E-WEB-CHAT-PERSISTENCE` | 浏览器发起慢速流式对话 → 生成期间切去「食材库存」再切回不断流；生成期间切换历史会话与新建对话并行发消息互不串台；刷新页面后自动按 `afterSeq` 续接流式回复直至完成，并支持显式停止单会话生成 | v0.5.6 / M12 | `tests/e2e/web-chat-persistence.spec.ts` |
