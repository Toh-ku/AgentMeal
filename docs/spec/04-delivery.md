# 04. 交付、测试与验收规范

适用 ADR：[0001](../adr/0001-record-architecture-decisions.md)、[0006](../adr/0006-single-process-tenant-per-directory-multi-user.md)、[0007](../adr/0007-chatgpt-inspired-mobile-first-web-ui-system.md)、[0021](../adr/0021-unify-single-sqlite-database-and-flat-storage.md)、[0023](../adr/0023-sqlite-schema-integrity-query-pushdown-and-async-hasher.md)、[0024](../adr/0024-consistent-backup-restore-and-receipt-storage-governance.md)、[0025](../adr/0025-remove-user-byok-and-use-admin-shared-provider.md)、[0028](../adr/0028-streamdown-markdown-and-collapsible-tool-activity-ui.md)、[0031](../adr/0031-detached-conversation-runs-sse-reattach-and-per-conversation-web-store.md)、[0033](../adr/0033-receipt-pipeline-observability-feedback-diff-and-offline-eval.md)。

> 里程碑进度、核心产出与退出验收标准统一维护在 [`../plans/README.md`](../plans/README.md#里程碑)，本页只保留完成定义、测试策略与 E2E 验收场景契约。

## 1. 单份计划的完成定义（Definition of Done）

- 代码通过仓库的全部静态检查（TypeScript 严格类型检查 `tsc --noEmit`、Lint、格式检查）以及计划列出的所有单元测试与 E2E 测试。
- 凡涉及系统行为、协议契约或架构边界变化，对应的 `docs/spec/`、`docs/adr/` 与 `packages/protocol` 已在同一次提交中同步更新。
- 新增的用户可见或协议可见行为，已补充到下方「E2E 验收场景表」并落地对应自动化测试。
- `docs/plans/README.md` 中该计划的状态已更新。

## 2. 测试策略

- **E2E 优先：** 使用真实 `packages/core` + 真实 `packages/adapters/pi`（真实 `@earendil-works/pi-agent-core` 循环）+ 真实临时 SQLite 数据库 + 真实 `apps/server` HTTP/SSE 路由，仅向 `pi-agent-core` 注入确定性 `createFakePiStreamFn`（及小票解析 `FakeVisionIntakeProvider`）替换外部网络调用，完整验证主闭环与边界条件。
- **适配器契约测试：** 所有 `Repository` 实现（内存 Fake 与真实 SQLite）以及 Pi 模型适配器必须通过同一套契约测试套件，确保接口行为一致。
- **单元测试：** 聚焦纯逻辑与边界条件：
  - 四层上下文拼装器（Token 预算裁剪优先级、过敏原/忌口永不裁剪）；
  - 滚动摘要压缩触发条件与失败回退逻辑；
  - 小票识别管线算子（同批自去重、纯 JS 图片头质量校验、缓存复用、条目级局部容错、PII 强化脱敏、非食品过滤及防误杀、食材标准名归一、规格单位交叉换算、多图重叠去重、保质期纠偏与过敏原前置预警）；
  - 临期天数计算与库存下限防负数钳制；
  - 过敏原确定性拦截与敏感信息统一脱敏器。
- **离线黄金评测集与质量门禁（`pnpm eval:receipt-pipeline`）：** 在 `packages/fakes/src/receipt-golden-dataset.ts` 维护不少于 **25 组**脱敏小票与长尾脏数据黄金评测集，通过 `scripts/eval-receipt-pipeline.mjs` 离线驱动真实 `ReceiptPipelineRunner` 全套算子并输出量化指标表，强制校验质量门槛：隐私零泄露率（`=== 0%`）、过敏原预警召回率（`=== 100%`）、非食品拦截召回率（`>= 95%`）、食品误杀率（`<= 2%`）、单位/数量标准化准确率（`>= 90%`）、多图重叠去重 F1（`>= 90%`）、条目局部恢复率与 P95 处理延迟；任一门槛不达标返回非零退出码。
- **离线录制与真实冒烟：** 准备脱敏后的超市小票与生鲜 App 订单截图解析夹具（JSON fixtures）用于 CI 回归；涉及真实 VLM/LLM API 行为的变更，在 PR 中记录真实环境手工冒烟清单与结果。

## 3. E2E 验收场景表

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
| `E2E-WEB-CORE-FLOW` | 浏览器访问 Web UI → 完成「上传小票确认入库 → 流式对话获取推荐（Streamdown 渲染与折叠式工具活动条）→ 查看/移除工作记忆标签 → 流式结束后点击待确认卡片扣减库存」完整闭环 | M2 / v0.5.4 | `tests/e2e/web-core-flow.spec.ts` |
| `E2E-RECEIPT-PURGE` | 同时存在待核对草稿与已确认草稿 → 触发原图清理 → 待核对原图受保护，已确认原图磁盘文件被删除且 `purged_at` 与审计事件落库，重复清理幂等 | M3 | `tests/e2e/intake-draft.test.ts` |
| `E2E-OFFLINE-FIXTURES` | 离线驱动脱敏商超称重小票、生鲜 App 订单截图、脏数据强转与含过敏原夹具 → 伪隐私信息被脱敏清洗、存储位置与非食品过滤正确、过敏原提案被确定性拦截 | M3 | `tests/e2e/offline-fixtures.test.ts` |
| `E2E-MULTI-USER-ISOLATION` | 多用户模式下用户 A 与用户 B 各自注册登录 → A 写入过敏原、库存与小票原图 → B 仅见空库存、无法跨租户访问 A 的草稿/会话/原图，全系统仅生成单一 `agentmeal.db` 与扁平 `receipts/` 目录（无 `users/` 与 `control.db`） | M4 / M11 | `tests/e2e/multi-user-isolation.test.ts` |
| `E2E-INVITE-AUTH-QUOTA` | 管理员生成限次邀请码并配置共享模型 Key → 用户凭码注册并登录（无效/超次/过期邀请码被拒、暴力登录触发 `429`）→ 共享配额超限时被拦截且本地库存仍可用，普通用户无权写模型配置（`PUT /api/v1/settings/provider` 不可用且零共享 Key 暴露）→ 管理员上调用户每日配额后恢复调用 | M4 / M11 | `tests/e2e/invite-auth-quota.test.ts` |
| `E2E-ADMIN-OPS` | 管理员调用 `/api/v1/admin/*`（普通用户调用返回 `403`）→ 查看用户列表与磁盘占用、调整用户配额、禁用账号后该用户会话立即失效 | M4 | `tests/e2e/admin-ops.test.ts` |
| `E2E-WEB-MULTI-USER-FLOW` | 浏览器访问多用户 Web UI → 管理员登录生成邀请码 → 新用户凭邀请码注册登录完成入库与推荐并查看剩余配额 → 管理员后台查看用量与禁用测试用户 | M5 | `tests/e2e/web-multi-user.spec.ts` |
| `E2E-CONVERSATION-MGMT` | 创建默认标题对话并发送消息 → 标题按对话内容自动回写且 SSE `done` 返回新标题；支持手动重命名（后续消息不覆盖）、归档/取消归档列表过滤与级联删除对话 | M5 | `tests/e2e/conversation-management.test.ts` |
| `E2E-TENANT-REFCOUNT-EVICT` | 慢对话进行中跨用户并发访问单库 → 在途请求计数器准确追踪且 SQLite 不中断；停机排空期间新 API 返回 `503` 而健康检查保持 `200`，维护巡检清理过期会话 | M6 / M11 | `tests/e2e/production-hardening.test.ts` |
| `E2E-CONVERSATION-BUSY-LOCK` | 同一会话并发发送两条消息 → 第二条立即返回 `409 CONVERSATION_BUSY`，不额外扣减配额且不污染对话历史 | M6 | `tests/e2e/production-hardening.test.ts` |
| `E2E-HTTP-BODY-LIMIT-AND-ORIGIN` | 超限 JSON（>1MB）与超限上传（>11MB）返回 `413 PAYLOAD_TOO_LARGE`；跨站 `Origin` 与 `Sec-Fetch-Site: cross-site` 写请求返回 `403 FORBIDDEN`；全站携带安全响应头 | M6 | `tests/e2e/production-hardening.test.ts` |
| `E2E-QUOTA-ROLLBACK-AND-TIMEZONE` | 非法图片不扣视觉配额、上游报错/超时自动回滚预留配额、产出部分内容后中断不回滚；按 `Asia/Shanghai` 零点准确重置每日配额 | M6 | `tests/e2e/production-hardening.test.ts` |
| `E2E-MODEL-TIMEOUT-AND-SSE-KEEPALIVE` | 慢响应期间 SSE 定期下发 `: ping` 保活帧且正常完成；挂死上游触达服务端 `chatTimeoutMs` 后返回 `MODEL_TIMEOUT` 并回滚共享配额 | M6 | `tests/e2e/production-hardening.test.ts` |
| `E2E-LLM-CONTEXT-SUMMARIZER` | 长对话达到压缩阈值 → 优先调用 `PiContextSummarizer` 持久化结构化 `ContextSummary`（审计 `source: "llm"` 且不额外扣减用户聊天配额）；摘要超时或失败时无缝降级为 `deterministic_fallback` 且不中断主对话 | M7 | `tests/e2e/p1-quality-and-ops.test.ts` |
| `E2E-ALLERGEN-TEXT-DISAMBIGUATION` | 过敏原含「花生」→ 助手回复「已为您避开花生油」不再触发误报警告；助手正向推荐「加花生米」仍严格追加 `[安全警告]` 并记录 `allergen.text_warning`（含命中子句索引） | M7 | `tests/e2e/p1-quality-and-ops.test.ts` |
| `E2E-RECEIPT-RETENTION-SWEEP` | 启用 `receiptRetentionDays: 30` 后执行维护巡检 → 超过 30 天的 `confirmed` 原图自动物理清理（`actor: "system"`），30 天内及所有 `pending_review` / `failed` 原图受保护不被删 | M7 | `tests/e2e/p1-quality-and-ops.test.ts` |
| `E2E-CONVERSATIONAL-INVENTORY-ADD-ADJUST` | 对话口述无小票加菜与盘点报损 → 依次生成 `inventory_add` / `inventory_adjust` `PendingAction`（确认前库存零变化）→ 经 `overridePayload` 微调确认后事务入库并支持幂等，盘点校量与报损准确落库 | M8 | `tests/e2e/conversational-inventory.test.ts` |
| `E2E-MEAL-ADOPT-COMPOSITE` | 用户采纳推荐菜品 → 生成单张 `meal_adopt` 组合待确认卡 → 经 `overridePayload` 微调后在单次 SQLite 事务内原子写入餐史、扣减关联库存并保持幂等；含过敏原的 `meal_adopt` 提案被确定性硬拦截 | M8 | `tests/e2e/meal-adopt.test.ts` |
| `E2E-ONBOARDING-PROFILE` | 新注册用户的 `UserProfile.onboardingCompletedAt` 默认为 `null` → 经 `PUT /api/v1/profile` 提交画像与 `completeOnboarding: true` 后持久化且幂等，跨租户逻辑隔离互不影响，支持 `completeOnboarding: false` 重置重看 | M9 | `tests/e2e/onboarding.test.ts` |
| `E2E-WEB-ONBOARDING` | 邀请码新用户首次登录进入首页 → 自动展示非阻塞 3 步新手引导 → 勾选过敏原/忌口/人数/厨具/调料并点击「保存并去拍小票」直达小票上传弹窗 → 刷新不再重弹、画像已生效，并支持在设置页重新打开与跳过持久化 | M9 | `tests/e2e/web-onboarding.spec.ts` |
| `E2E-INTAKE-MULTI-IMAGE` | 一次上传 3 张分段小票 → 合并生成单份 `IntakeDraft`（含全部 3 张 `receiptImageIds`）→ 超 4 张被拒（`400`）→ 待核对期间 3 张原图全部受保护，确认入库后清理动作一并物理删除全部 3 张原图 | M9 | `tests/e2e/intake-draft.test.ts` |
| `E2E-WEB-MULTI-IMAGE-INTAKE` | 浏览器端多选 2 张超大 PNG 小票 → 触发客户端 `<canvas>` 预压缩（缩至 `2048px` 并显著减小体积）→ 排队调序并合并识别生成单份草稿（展示已合并与压缩徽章）→ 确认后合并食材全部入库 | M9 | `tests/e2e/web-intake-multi-image.spec.ts` |
| `E2E-SHOPPING-LIST-RECONCILE` | 手动及对话 `shopping_list_propose_add` 确认加入待买清单（含过敏原食材提案被确定性拦截）→ 上传小票确认入库（同义词「有机番茄」核销清单「西红柿」）→ 待买项原子标为 `purchased` 并关联 `linkedDraftId`，重复确认幂等，支持恢复 `pending` | M10 | `tests/e2e/shopping-list.test.ts` |
| `E2E-EXPIRING-WEBHOOK-REMINDER` | 配置临期 Webhook（含可选 Bearer 密钥与飞书可选签名校验密钥 `signingSecret`）并触发测试发送（含滑窗限流与飞书 `timestamp`/`sign` 签名及非零 `code` 拦截）与定时巡检 → 存在临期食材时送达脱敏摘要并写审计，同日二次巡检幂等不重复发送，无临期时不发送；`GET` 响应、SQLite 与日志均不泄露明文 Webhook URL/Secret | M10 | `tests/e2e/expiring-webhook.test.ts` |
| `E2E-WEBHOOK-SSRF-BLOCK` | 尝试保存或发送指向 `http://`、`127.0.0.1`、`10.x`、`192.168.x`、`169.254.169.254`、`[::1]`、DNS 解析为私网 IP 或 3xx 重定向的 Webhook URL → 全部 Fail-safe 阻断返回 `SSRF_BLOCKED` 且不发出实际内网请求 | M10 | `tests/e2e/expiring-webhook.test.ts` |
| `E2E-WEB-SHOPPING-AND-REMINDERS` | 浏览器端在对话中确认加入待买清单卡片 → 切换待买清单查看 → 上传小票确认后自动划掉待买项并展示提示与核销徽章 → 设置页配置临期 Webhook（飞书通道按需展示并支持配置/清空签名校验密钥、掩码回显）并触发测试推送 | M10 | `tests/e2e/web-shopping-and-reminders.spec.ts` |
| `E2E-SINGLE-DB-TENANT-ISOLATION` | 单库 `agentmeal.db` + 扁平 `receipts/` 下用户 A 写入全部 15 张租户表数据 → B 持 A 的任意资源 ID 调用读写删/确认/对话接口全返回 `404` 且零副作用，不生成 `users/` 与 `control.db`；数据库复合外键拒绝跨租户子记录插入 | M11 | `tests/e2e/multi-user-isolation.test.ts` |
| `E2E-SQLITE-HARDENING-AND-TX-INTEGRITY` | ① 过期或命中过敏原的 `PendingAction` 调用 `decide()` 后虽返回 `409`/`422`，但库内 `status = "expired"` 与 `allergen.blocked` 审计已持久化不回滚；② 餐史跨日 `YYYY-MM-DD` 边界查询（`days=0`）无漏查；③ 临期 Webhook 连续失败触发指数退避与每日 3 次上限，并发修改提醒配置不被异步回调覆盖；④ 维护巡检重入防叠与停机排空安全等待关库 | M11 | `tests/e2e/production-hardening.test.ts` |
| `E2E-ENCRYPTED-SECRETS-AND-ROTATION` | 缺失 `AGENTMEAL_SECRETS_MASTER_KEY` 时管理员模型配置与用户 Webhook 写入均 Fail-closed 返回 `500` 且原子回滚零落库；配置 `KEY_V1` 后密文写入 `system_secrets`/`user_secrets`、零 `secrets.json` 与零明文入库；跨用户复制密文触发 AAD 校验失败；运行 `scripts/rotate-master-key.mjs` 轮换至 `KEY_V2`（二次运行幂等），移除 `KEY_V1` 重启后仍可正常解密使用 | M11 | `tests/e2e/redaction-boundary.test.ts` |
| `E2E-ORPHAN-RECEIPT-AND-STORAGE-QUOTA` | 多图上传中途失败立即回滚前序已落盘原图与记录（零孤儿残留）；单用户未清理原图超配额上限返回 `413 PAYLOAD_TOO_LARGE` 且清理后恢复上传；后台维护巡检仅清理超 24h 宽限期的无主原图与空月目录（24h 内新图受保护）、翻转过期 `pending_actions` 并按保留天数裁剪历史审计与配额表 | M11 | `tests/e2e/p1-quality-and-ops.test.ts` |
| `E2E-BACKUP-RESTORE` | 单库 `agentmeal.db`（含密文 `system_secrets`）与未清理 `receipts/` 执行 `backup-data.mjs` v2（生成 SHA-256 清单并按 `--keep-last` 轮转旧备份）→ 篡改备份原图时 `restore-data.mjs` 前置校验拒恢 → `--force` 覆盖非空目标目录前自动转移 `.pre-restore-*` 回退副本 → 重启服务验证库存、密文凭据与原图 100% 还原 | M11 | `apps/server/test/backup-data.test.ts` |
| `E2E-DETACHED-CHAT-RUN-REATTACH` | 流式对话途中客户端主动断开 SSE → 后台 `ConversationRun` 继续完成落库并支持 `GET /stream?afterSeq=` 无损续流；支持多会话并行与单用户并发上限（`429`）、运行中删除返回 `409 CONVERSATION_BUSY`；显式 `POST /cancel` 在已产出正文时保留截断落库（不回滚配额）、无正文时不写助手消息并回滚共享配额 | v0.5.6 | `tests/e2e/detached-chat-run.test.ts` |
| `E2E-WEB-CHAT-PERSISTENCE` | 浏览器发起慢速流式对话 → 生成期间切去「食材库存」再切回不断流；生成期间切换历史会话与新建对话并行发消息互不串台；刷新页面后自动续接流式回复直至完成，并支持显式停止单会话生成 | v0.5.6 | `tests/e2e/web-chat-persistence.spec.ts` |
| `E2E-RECEIPT-PIPELINE-OPERATORS` | 上传 `< 64px` 坏图返回 `400`（零 VLM 调用、零配额消耗、零磁盘落盘）→ 上传含同批重复图的多图小票触发自去重、PII 强化脱敏、促销名清洗、`950ml*2` 单位数量纠偏、多图重叠去重、非食品确定性过滤、草稿阶段过敏原预警、畸形条目局部抢救与彻底损坏条目隔离、`pipelineSummary` 持久化及 `intake_draft.pipeline_executed` 脱敏审计 → 再次上传同序哈希小票命中缓存（零新增 VLM 调用并退回本次共享视觉配额） | v0.6.0 | `tests/e2e/receipt-pipeline.test.ts` |
| `E2E-RECEIPT-CORRECTION-DIFF-AND-EVAL` | 用户核对入库草稿时修改食材名称与数量并取消勾选 1 条后确认入库 → 校验 `intake_draft.user_corrections` 审计精准记录 `totalItems`、`modifiedItems`、`editRate`、`unselectedCount` 与 `fieldEdits`；重复提交确认保持幂等且不重复写入纠错审计事件 | v0.6.0 | `tests/e2e/receipt-pipeline.test.ts` |
