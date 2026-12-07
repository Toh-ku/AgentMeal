# Plan 009: 落地 P1 质量与运维治理（LLM 滚动摘要、过敏原否定消歧、原子加密密钥与 WAL 热备）

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 [plans/README.md](README.md) 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：**
> `git diff --stat e50f252..HEAD -- packages/core/src/context packages/core/src/security packages/core/src/intake packages/adapters/src/pi packages/adapters/src/secrets apps/server/src`
> 如果上述路径已发生变化，导致下方「当前状态」不再准确，立即 **STOP**。

## 基本信息

- 里程碑：M7（v0.2.2 质量与运维治理）
- 规模：M
- 风险：MEDIUM
- 依赖：[ADR 0011](../adr/0011-llm-context-summarizer-with-deterministic-fallback.md)、[ADR 0012](../adr/0012-allergen-text-guard-negation-disambiguation.md)、[ADR 0013](../adr/0013-atomic-secrets-wal-hot-backup-and-retention-governance.md)、[Plan 008](008-p0-runtime-http-and-quota-hardening.md)
- 规划基准：`e50f252`, 2026-12-07

## 为什么做这件事

完成本计划后，AgentMeal 将从“稳定可跑的 Beta”进一步跃升为“长对话记性好、安全提示不误报、断电与备份运维省心”的长期自托管服务：

1. 长对话超过阈值后将由真实轻量 LLM（`PiContextSummarizer`）提炼结构化滚动摘要，超时或故障时无缝降级为确定性规则摘要器，既提升多轮饮食决策记忆质量又不额外消耗用户聊天配额（[ADR 0011](../adr/0011-llm-context-summarizer-with-deterministic-fallback.md)）。
2. 工具层的零容忍过敏原拦截保持 100% 严格不变；纯文本回复层引入分句 + 规避语境消歧，消除「已为您避开花生油」类假阳性警告，同时坚持不确定即 Fail-safe 告警（[ADR 0012](../adr/0012-allergen-text-guard-negation-disambiguation.md)）。
3. 密钥文件改为原子写入并支持可选 `AGENTMEAL_SECRETS_MASTER_KEY`（AES-256-GCM 静态信封加密）；提供基于 SQLite `VACUUM INTO` 的零停机 WAL 一致性热备脚本（`pnpm backup`）；支持按配置天数自动清理超期的已确认/已取消小票原图（[ADR 0013](../adr/0013-atomic-secrets-wal-hot-backup-and-retention-governance.md)）。

## 当前状态

基于 `e50f252` 实测仓库现状：

- `apps/server/src/tenant-pool.ts` 构造 `ContextCompactor` 时默认仅注入 `new DeterministicFallbackSummarizer()`，`packages/adapters/src/pi/` 尚未提供 `PiContextSummarizer`。
- `packages/core/src/security/allergen-guard.ts` 仅提供全文本子串匹配的 `checkAllergens()`，`AgentService.sendMessage()` 直接将其用于自然语言回复，导致明确规避语境也会追加 `[安全警告]`。
- `packages/adapters/src/secrets/file-secret-store.ts` 直接调用 `fs.writeFileSync()` 覆盖明文 `secrets.json`，未做临时文件 + `fsync` + 原子 `rename`，不支持静态加密。
- `scripts/` 尚未提供在线 WAL 一致性热备脚本。
- `packages/core/src/intake/intake-service.ts` 的 `purgeReceiptImages()` 已支持 `olderThanDays` 与 `includeFailed`（但将 `cancelled` 与 `failed` 绑定在同一开关，且审计 `actor` 写死 `"user"`）；`apps/server/src/app.ts` 的 `runMaintenanceSweep()` 目前为同步函数，仅清理空闲租户与过期会话，尚未接入可选小票自动留存清理。

## 范围边界

**范围内（In scope）：**

- [ADR 0011](../adr/0011-llm-context-summarizer-with-deterministic-fallback.md)、[ADR 0012](../adr/0012-allergen-text-guard-negation-disambiguation.md)、[ADR 0013](../adr/0013-atomic-secrets-wal-hot-backup-and-retention-governance.md) 的全部核心逻辑、适配器、运维脚本、测试与规范文档同步。
- 同步更新 `docs/spec/02-architecture.md`、`docs/spec/03-security.md`、`docs/spec/04-delivery.md`、`docs/spec/05-agent-context.md` 与 `README.md`。

**范围外（Out of scope）：**

- 用户自助改密、管理员重置密码、个人数据导出、手机端图片预压缩、Webhook 主动提醒与 PWA Service Worker（[ADR 0014](../adr/0014-account-self-service-client-compression-and-proactive-extensions.md)），留待 Plan 010 实施。

## 常用命令

```bash
# 依赖边界与全工程严格类型检查
node scripts/check-deps.mjs
node scripts/typecheck-all.mjs

# 单元测试与全量测试
pnpm exec vitest run packages/core/test/allergen-guard.test.ts packages/core/test/context-compactor.test.ts
pnpm exec vitest run

# 在线 WAL 一致性热备命令
pnpm backup

# 前端构建与 Playwright 浏览器 E2E
node apps/web/node_modules/vite/bin/vite.js build apps/web
pnpm exec playwright test
```

## 实施步骤

### Step 1: 实现 `PiContextSummarizer` 与组合降级摘要器（ADR 0011）

1. **核心层组合降级包装器（`packages/core/src/context/context-compactor.ts`）：**
   - 新增 `SummarizerSource = "llm" | "deterministic_fallback"` 与 `FallbackContextSummarizer`（实现 `ContextSummarizer`）：
     - 构造接收 `(primary: ContextSummarizer, fallback: ContextSummarizer, onOutcome?: (info: { source: SummarizerSource; durationMs: number; fallbackReason?: string }) => void)`；
     - 优先调用 `primary.summarize(input)`，经 `ContextCompactionResultSchema.safeParse()` 校验通过即返回并上报 `source: "llm"`；
     - 若 `primary` 抛错或返回非法结构，自动调用 `fallback.summarize(input)` 并上报 `source: "deterministic_fallback"` 与脱敏后的 `fallbackReason`，绝不向上抛错阻断主对话。
   - 增强 `ContextCompactor` 审计载荷：若摘要器暴露最近一次运行来源/耗时（或通过回调），在 `context_compaction.succeeded` 的脱敏载荷中记录 `source` 与 `durationMs`；并确保不会触发额外的共享配额扣减。
2. **适配器层 LLM 摘要器（`packages/adapters/src/pi/pi-context-summarizer.ts` & `packages/adapters/src/index.ts`）：**
   - 新增 `PiContextSummarizer` 实现 `ContextSummarizer`：
     - 选项：`{ streamFn?: StreamFn; timeoutMs?: number }`，超时默认读取 `AGENTMEAL_SUMMARIZER_TIMEOUT_MS` 或 `25_000 ms`。
     - 使用 `resolvePiModelConfig(secretStore, "chat")` 解析租户有效模型与 API Key；若无可用 `apiKey` 且未注入测试 `streamFn`，直接抛出无密钥错误以便上层降级为确定性摘要器。
     - 将 `previousSummary`、`workingContext` 与待压缩 `messagesToCompact` 经 `redactString()` 脱敏后拼入严格 JSON 提取 Prompt；调用 `dispatchPiStreamSimple`（`temperature: 0.1`、`maxTokens: 1024`，OpenAI 兼容接口附带 `response_format: { type: "json_object" }`，绑定硬超时 `AbortController` + `Promise.race`）。
     - 通过复用 `extractJsonObject()` 提取 JSON 并由 `ContextCompactionResultSchema.parse()` 校验返回。
   - 在 `packages/adapters/src/index.ts` 导出 `PiContextSummarizer` 与 `DEFAULT_SUMMARIZER_TIMEOUT_MS`。
3. **服务端装配边界（`apps/server/src/tenant-pool.ts` & `apps/server/src/app.ts`）：**
   - `TenantRuntimePoolOptions` 与 `CreateServerAppOptions` 新增可选 `summarizerTimeoutMs?: number` 与 `summarizerStreamFn?: PiAgentRuntimeOptions["streamFn"]`。
   - 当未显式注入 `options.contextSummarizer` 时：
     - 若处于生产路径（未注入测试 `piStreamFn`）或显式提供了 `summarizerStreamFn`，默认装配 `FallbackContextSummarizer(PiContextSummarizer, DeterministicFallbackSummarizer)`；
     - 若仅注入了主对话测试 `piStreamFn`（而未提供 `summarizerStreamFn`），则避免错误消费主对话测试脚本轮次，安全回退为 `DeterministicFallbackSummarizer`。
4. **单元测试：**
   - 新增 `packages/adapters/test/pi-context-summarizer.test.ts`（验证合法 JSON 摘要输出、脱敏输入、超长截断、超时抛错与 `FallbackContextSummarizer` 自动降级）。
   - 更新 `packages/core/test/context-compactor.test.ts` 验证 `FallbackContextSummarizer` 的主/备路径与 `source` 审计字段。

**Verify:** `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs` 与 `pnpm exec vitest run packages/core/test/context-compactor.test.ts packages/adapters/test/pi-context-summarizer.test.ts` → 全部退出码 0。

### Step 2: 实现过敏原回复文本层否定语境消歧（ADR 0012）

1. **过敏原校验增强（`packages/core/src/security/allergen-guard.ts`）：**
   - **严格保留既有 `checkAllergens()` 零容忍逻辑不变**，继续专用于 `PiAgentRuntime.beforeToolCall` 与 `PendingAction` 写门禁。
   - 新增 `ReplyAllergenCheckResult` 与 `checkAllergensInReplyText(allergens: readonly string[], replyText: string): ReplyAllergenCheckResult`：
     - 按中文/英文句末标点、分号与换行（`[。！？!?\n；;]`）将回复拆分为子句列表；
     - 在每个命中过敏原词表的子句内，采用确定性规则识别明确规避语境（例如「不含 / 无 / 不放 / 不加 / 没有放 / 避开 / 避免 / 去掉 / 去除 / 剔除 / 禁用 / 禁止 / 切勿 / 请勿 / 勿食 / 勿用 / 不能吃 / 不要吃 / 不可食用 / 对……过敏 / 过敏原 / 替换掉 / 替代 / 换成 / 改用」等规避模式），且校验同一子句内**不存在**针对该过敏原的正向烹调/食用推荐动词（如「加入 / 放入 / 搭配 / 推荐 / 使用 / 炒 / 拌 / 焖 / 炖 / 烤 / 煎 / 煮 + 过敏原」且该正向动作未被否定修饰）；
     - 仅明确落入规避语境的命中归入 `negatedMatches`，其余任何命中（含跨句不确定或混合句中的风险部分）一律按 Fail-safe 归入 `matches` 并置 `blocked = true`，同时记录 `matchedClauseIndexes`。
2. **接入 `AgentService`（`packages/core/src/agent/agent-service.ts`）：**
   - 回复文本后置校验改为调用 `checkAllergensInReplyText(profile.allergens, finalAssistantText)`；
   - 仅在 `textCheck.blocked` 为 `true` 时写入 `allergen.text_warning` 审计（载荷附带 `matches` 与 `matchedClauseIndexes`）并追加 `[安全警告]`；安全规避提及不再误报。
3. **正负例回归单元测试（`packages/core/test/allergen-guard.test.ts`）：**
   - 覆盖明确安全规避负例（不触发 `blocked`）、正向推荐正例（必须拦截）、同句混杂“避开 A 但推荐 B / 避开辣但加入花生”正例（必须拦截）及英文否定句（`peanut-free` / `without peanuts`）。

**Verify:** `node scripts/typecheck-all.mjs` 与 `pnpm exec vitest run packages/core/test/allergen-guard.test.ts tests/e2e/allergen-guard.test.ts` → 全部退出码 0。

### Step 3: 原子化密钥存储（可选 AES-256-GCM）、WAL 一致性热备脚本与小票自动留存治理（ADR 0013）

1. **原子写入与可选信封加密（`packages/adapters/src/secrets/file-secret-store.ts`）：**
   - `FileSecretStoreOptions` 新增可选 `masterKey?: string`（默认读取 `process.env.AGENTMEAL_SECRETS_MASTER_KEY`）；支持 64 位 Hex 或 32 字节 Base64 解析为 32 字节 AES-256 密钥（格式非法时抛出明确 `AppError` 拒绝启动/保存）。
   - `saveProviderSettings()` 写入同目录临时文件 `secrets.json.<pid>.<hex>.tmp`（`mode: 0o600`）→ `fs.fsyncSync(fd)` → `fs.closeSync(fd)` → `fs.renameSync(tmpPath, filePath)`，异常路径尽力清理 `.tmp`。
   - 启用主密钥时落盘 `{ format: "v1:aes-256-gcm", iv, tag, ciphertext }` 加密信封；未启用时保持明文 JSON `0600` 向后兼容；读取时自动识别 `v1:aes-256-gcm` 信封并校验认证标签（缺失主密钥或密钥错误时 Fail-safe 抛出明确 `AppError`，不静默覆盖）。
   - 新增单测 `packages/adapters/test/file-secret-store.test.ts`。
2. **WAL 一致性在线热备脚本（`scripts/backup-data.mjs` & `package.json`）：**
   - 新增 `scripts/backup-data.mjs` 并在根目录 `package.json` 注册 `"backup": "node scripts/backup-data.mjs"`。
   - 支持 CLI 参数：`--data-dir <path>`、`--out <path>`、`--include-secrets`（默认 `false`）。
   - 导出可被测试直接调用的 `runHotBackup(options)` 逻辑（脚本直接运行时自动执行 CLI）：
     - 使用 `node:sqlite` 的 `DatabaseSync` 打开 `control.db` 及 `<dataDir>/users/*/agentmeal.db`，执行 `VACUUM INTO '<target_db_path>'` 生成独立快照（绝不直接 `cp` 活跃 `.db`）；
     - 逐个以只读模式打开快照并执行 `PRAGMA integrity_check`，断言结果为 `ok`；
     - 输出 `manifest.json`（含 `createdAt`、`databases` 清单、字节数、`integrityOk` 与 `secretsIncluded`）。
   - 新增测试 `apps/server/test/backup-data.test.ts` 验证带未 checkpoint WAL 数据的在线热备一致性、完整性校验与默认跳过 `secrets.json`。
3. **小票原图自动留存清理（`packages/core/src/intake/intake-service.ts`、`apps/server/src/app.ts`、`apps/server/src/main.ts`）：**
   - `IntakeService.purgeReceiptImages()` 扩展内部可选参数 `options?: { actor?: "user" | "system"; includeCancelled?: boolean }`（对外协议 `PurgeReceiptsInputSchema` 保持完全兼容）：当 `includeCancelled: true` 且 `includeFailed: false` 时，精准清理超期的 `confirmed` 与 `cancelled` 原图，**绝对保护 `pending_review` 与 `failed` 待排查原图**；审计日志如实记录 `actor`。
   - `CreateServerAppOptions` 新增 `receiptRetentionDays?: number`（默认解析 `AGENTMEAL_RECEIPT_RETENTION_DAYS`，未配置或 `<= 0` 时禁用自动删图）。
   - `ServerAppContext.runMaintenanceSweep()` 升级为 `async`（返回 `Promise<{ evictedTenants: number; purgedSessions: number; purgedReceipts: number }>`）：在 `receiptRetentionDays > 0` 时遍历 `controlRepo.listUsers()`，通过 `tenantPool.withTenant(user.id, ...)` 安全清理超期已确认/已取消原图，并同步更新 `apps/server/src/main.ts` 定时器调用。

**Verify:** `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs` 与 `pnpm exec vitest run packages/adapters/test/file-secret-store.test.ts apps/server/test/backup-data.test.ts packages/core/test/intake.test.ts` → 全部退出码 0。

### Step 4: P1 集成 E2E、文档与规范同步及全量验收

1. **新增集成 E2E 套件（`tests/e2e/p1-quality-and-ops.test.ts`）：**
   - `E2E-LLM-CONTEXT-SUMMARIZER`：验证长对话触发压缩时优先执行 `PiContextSummarizer` 落库结构化摘要（`source: "llm"` 审计且不扣用户聊天配额）；摘要模型超时/返回非法 JSON 时无缝降级为 `DeterministicFallbackSummarizer`（`source: "deterministic_fallback"`）且不中断主对话。
   - `E2E-ALLERGEN-TEXT-DISAMBIGUATION`：过敏原含「花生」时，助手安全说明「已为您避开花生油」不再触发误报警告；助手真正推荐「加花生米」时仍严格触发 `allergen.text_warning` 与 `[安全警告]`；工具层含花生提案维持 100% 硬拦截。
   - `E2E-RECEIPT-RETENTION-SWEEP`：启用 `receiptRetentionDays: 30` 并推进时钟 31 天后执行 `runMaintenanceSweep()`，验证超期 `confirmed` 原图被系统自动清理（`actor: "system"`），而新近 `confirmed` 与超期 `pending_review` / `failed` 原图全部受保护。
2. **同步更新既有测试（如 `tests/e2e/production-hardening.test.ts` 中 `await ctx.runMaintenanceSweep()` 调用）。**
3. **规范与文档同步（同提交）：**
   - 更新 [docs/spec/02-architecture.md](../spec/02-architecture.md)（补充在线热备、原子密钥加密与自动原图留存）。
   - 更新 [docs/spec/03-security.md](../spec/03-security.md)（补充 `AGENTMEAL_SECRETS_MASTER_KEY`、过敏原双层校验语义与自动原图清理保护边界）。
   - 更新 [docs/spec/05-agent-context.md](../spec/05-agent-context.md)（补充 `PiContextSummarizer` 优先 + 确定性降级策略与超时约束）。
   - 更新 [docs/spec/04-delivery.md](../spec/04-delivery.md)（新增 M7 里程碑与上述 3 条 `E2E-*` 场景）。
   - 更新 [README.md](../../README.md)（新增 `AGENTMEAL_SECRETS_MASTER_KEY`、`AGENTMEAL_SUMMARIZER_TIMEOUT_MS`、`AGENTMEAL_RECEIPT_RETENTION_DAYS` 与 `pnpm backup` 在线 WAL 热备指南）。
   - 更新 [docs/plans/README.md](README.md) 将 Plan 009 标记为 `DONE`，勾选本计划完成标准。
4. **全量验证：**
   - 执行 `check-deps`、`typecheck-all`、全量 `vitest run`、`vite build apps/web`、`playwright test` 与全仓 Markdown 链接检查。

**Verify:** `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs`、`pnpm exec vitest run`、`node apps/web/node_modules/vite/bin/vite.js build apps/web`、`pnpm exec playwright test` → 全部退出码 0。

## 测试计划

- **单元测试：**
  - `packages/adapters/test/pi-context-summarizer.test.ts`（新增：`PiContextSummarizer` 正常提取、脱敏、超时与降级）
  - `packages/core/test/context-compactor.test.ts`（扩展：`FallbackContextSummarizer` 审计 `source` 与降级）
  - `packages/core/test/allergen-guard.test.ts`（扩展：文本层否定语境正负例与混合句回归矩阵）
  - `packages/adapters/test/file-secret-store.test.ts`（新增：原子写入、明文兼容、AES-256-GCM 加解密与错密钥 Fail-safe）
  - `apps/server/test/backup-data.test.ts`（新增：WAL 活跃写入下 `VACUUM INTO` 在线热备与 `integrity_check`）
- **后端 E2E（新增 `tests/e2e/p1-quality-and-ops.test.ts`）：**
  - `E2E-LLM-CONTEXT-SUMMARIZER`
  - `E2E-ALLERGEN-TEXT-DISAMBIGUATION`
  - `E2E-RECEIPT-RETENTION-SWEEP`
- **既有全量回归：**
  - 全部 33 个既有 Vitest 测试文件 + 2 个 Playwright 浏览器 E2E 测试。

## 完成标准（Done criteria）

- [ ] `node scripts/check-deps.mjs` 与 `node scripts/typecheck-all.mjs` 全部通过
- [ ] 全量 Vitest（含新增单元测试与 `p1-quality-and-ops.test.ts`）通过
- [ ] `apps/web` Vite 生产构建 0 warning，且 Playwright 双浏览器 E2E 全绿
- [ ] `docs/spec/02-architecture.md`、`03-security.md`、`04-delivery.md`、`05-agent-context.md` 与 `README.md` 已同步更新且全仓 Markdown 0 断链
- [ ] 已在 [docs/plans/README.md](README.md) 将 Plan 009 状态更新为 `DONE`

## STOP 条件

- 发现 `docs/spec/` 中记录的某项事实与实际情况不符（先记录到 [docs/spec/open-questions.md](../spec/open-questions.md) 并停下汇报）。
- 某个步骤被迫修改本计划未提及的 `packages/protocol` 对外契约或破坏性更改既有 API 签名。
- 同一项检查在尝试修复两次后依然失败。
- `node:sqlite` 在当前 Windows / Node 24 环境下对 `VACUUM INTO` 存在路径转义或文件锁异常且无法在两次尝试内可靠解决。
- 过敏原文本层消歧规则导致任何正向含过敏原推荐出现漏报（安全红线不可妥协）。

## 维护备注（Maintenance notes）

- 执行时保持“每 Step 一笔原子提交”纪律，切勿把多个 Step 混入单次提交。
- 在 `FileSecretStore` 的 Windows 原子替换场景中，若目标文件已存在，`fs.renameSync` 在同卷覆盖通常可用；如遇瞬时占用需妥善清理临时文件，绝不破坏已有 `secrets.json`。
- `scripts/backup-data.mjs` 仅依赖 Node.js 22+ 内置模块（`node:sqlite`、`node:fs`、`node:path`），确保在 MiniPC 上无需额外安装 `sqlite3` 系统命令行工具即可零依赖执行热备。
