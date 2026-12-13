# Plan 014: 移除普通用户 BYOK 并落地敏感密钥强制信封加密入库与主密钥轮换（M11 / Phase 2）

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 [plans/README.md](README.md) 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：**
> `git diff --stat 0b00898..HEAD -- packages/protocol packages/core packages/adapters apps/server apps/web`
> 如果上述代码路径已偏离 `0b00898` 导致下方「当前状态」不再准确，立即 **STOP**。

## 基本信息

- 里程碑：M11（v0.5.1 单库重构、统一共享模型与存储治理 — Phase 2）
- 规模：M
- 风险：HIGH（涉及移除用户级 BYOK 接口/UI/契约字段、切换密钥持久化至 SQLite 密文表、实施无主密钥 Fail-closed 写门禁与多代主密钥轮换）
- 依赖：[ADR 0022](../adr/0022-encrypted-secret-tables-with-key-rotation.md)（已 `Accepted`）、[ADR 0025](../adr/0025-remove-user-byok-and-use-admin-shared-provider.md)（已 `Accepted`）、基线 `0.5.1`、[Plan 013](013-single-sqlite-database-flat-storage-and-schema-hardening.md)（已 `DONE`）
- 规划基准：`0b00898`, 2026-12-13

## 为什么做这件事

将 [ADR 0025](../adr/0025-remove-user-byok-and-use-admin-shared-provider.md) 与 [ADR 0022](../adr/0022-encrypted-secret-tables-with-key-rotation.md) 合并为同一阶段顺序落地，可以先做减法、再做加密入库，避免为即将废弃的个人 BYOK 编写冗余加密/缓存/双源分流代码：

1. **移除普通用户个人 API 配置（[ADR 0025](../adr/0025-remove-user-byok-and-use-admin-shared-provider.md)）：** 撤去普通用户写模型配置接口（`PUT /api/v1/settings/provider`）、前端个人 API Key / Provider 表单、`EffectiveSecretStore` 双源分流、`personalProviderSettingsService` 与 `hasPersonalApiKey`；所有用户统一走管理员在控制面配置的共享模型服务与每日配额，普通用户仅查看「AI 服务就绪状态 + 当日剩余配额」。
2. **敏感密钥强制信封加密入库与主密钥轮换（[ADR 0022](../adr/0022-encrypted-secret-tables-with-key-rotation.md)）：** 彻底废弃运行时 `secrets.json` 文件，在单一 `agentmeal.db` 新增两张职责正交的密文表——`system_secrets`（仅管理员共享模型配置）与 `user_secrets`（仅用户可选临期提醒 Webhook 凭据）；写入强制经 32 字节 `AGENTMEAL_SECRETS_MASTER_KEY` 执行 `AES-256-GCM` + 随机 12 字节 IV + AAD + `key_id` 信封加密（无主密钥时 Fail-closed 拒绝写入，绝不明文降级），并支持经 `AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS` 与 `pnpm secrets:rotate` 零停机轮换主密钥。

实现覆盖 [01-product.md](../spec/01-product.md)、[02-architecture.md](../spec/02-architecture.md)、[03-security.md](../spec/03-security.md) 与 [04-delivery.md](../spec/04-delivery.md)。

## 当前状态

基于 `0b00898`（[Plan 013](013-single-sqlite-database-flat-storage-and-schema-hardening.md) 已完成并提交）实测仓库现状：

- 单一 `<DATA_DIR>/agentmeal.db`（`0001_unified_schema`，含控制面 5 表 + 租户业务 15 表 + `schema_migrations`）与扁平 `<DATA_DIR>/receipts/<yyyy-mm>/` 已上线，`TenantRuntimePool` 已移除并替换为 `apps/server/src/tenant-scope.ts` 中的 `TenantScopeManager`。
- `apps/server/src/tenant-scope.ts` 仍保留 `EffectiveSecretStore`、`personalProviderSettingsService`、`hasPersonalApiKey` 及过渡期扁平文件 `FileSecretStore(<DATA_DIR>/secrets/<userId>.json)`；`apps/server/src/app.ts` 仍暴露 `PUT /api/v1/settings/provider`；`apps/web/src/views/ProfileSettingsView.tsx` 仍渲染个人 BYOK 表单，`AdminView.tsx` 仍展示「个人 BYOK」标签。
- `packages/protocol/src/api.ts` 中 `QuotaStatusViewSchema.source` 包含 `"personal_key"`，`AdminUserSummarySchema` 包含 `hasPersonalApiKey`。
- 运行时共享密钥与用户 Webhook 凭据暂仍通过 `FileSecretStore` 写入本地 JSON 文件，缺少 `key_id`、AAD 绑定与无主密钥 Fail-closed 写门禁；`.env.example`、`docker-compose.yml` 与测试辅助函数尚未配置 `AGENTMEAL_SECRETS_MASTER_KEY`。

## 范围边界

**范围内（In scope）：**

- **Phase A — 移除普通用户 BYOK（ADR 0025）：**
  - `packages/protocol`：
    - `QuotaStatusViewSchema.source` 收敛为 `z.enum(["shared_quota", "unconfigured"])`（移除 `"personal_key"`）；
    - `AdminUserSummarySchema` 移除 `hasPersonalApiKey`；
    - 新增或精简只读 `UserModelStatusView`（供 `GET /api/v1/settings/provider` 返回 `{ configured: boolean; quota: QuotaStatusView }`，不再向普通用户返回任何 `provider` / `baseUrl` / `chatModel` / `visionModel` / `apiKeyMasked` 字段）。
  - `packages/core`：
    - `QuotaService.getQuotaStatus()` 移除 `hasPersonalKey` 参数；`QUOTA_EXCEEDED` 错误提示改为引导「等待明日重置或联系管理员调高额度」（移除填写个人 API Key 文案）；
    - `TenantStorageInspector.inspectUser()` 与 `AdminService` 移除 `hasPersonalApiKey` 字段。
  - `apps/server`：
    - 移除 `EffectiveSecretStore`、`personalProviderSettingsService`、`hasPersonalApiKey`、`createPersonalSecretStore` 中关于模型凭据的耦合以及路由 `PUT /api/v1/settings/provider`；
    - 所有租户的 `PiAgentRuntime`、`PiVisionIntakeProvider`、`PiContextSummarizer` 统一直接读取 `sharedSecretStore`（管理员共享模型配置），对话与小票识别统一走 `QuotaService` 预留-失败回滚；
    - `GET /api/v1/settings/provider` 改为纯只读状态端点，仅返回服务是否已配置与个人当日配额。
  - `apps/web`：
    - `apps/web/src/views/ProfileSettingsView.tsx`：移除个人 BYOK Provider / Base URL / 模型 / API Key 配置表单，仅保留简洁的「AI 服务状态与今日配额」只读卡片（未配置或配额用尽时引导联系管理员）；
    - `apps/web/src/views/AdminView.tsx`：移除用户列表中的「个人 BYOK」标签列/徽章；
    - `apps/web/src/lib/api.ts`：移除普通用户 `updateProviderSettings` 写调用，更新 `getProviderSettings` 只读类型。
- **Phase B — 敏感密钥强制信封加密入库与主密钥轮换（ADR 0022）：**
  - `packages/adapters/src/sqlite/`：
    - 追加迁移 `0002_encrypted_secret_tables`：创建 `system_secrets(id TEXT PRIMARY KEY CHECK (id = 'default'), key_id TEXT NOT NULL, format TEXT NOT NULL CHECK (format = 'v1:aes-256-gcm'), iv TEXT NOT NULL, tag TEXT NOT NULL, ciphertext TEXT NOT NULL, updated_at TEXT NOT NULL)` 与 `user_secrets(user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, key_id TEXT NOT NULL, format TEXT NOT NULL CHECK (format = 'v1:aes-256-gcm'), iv TEXT NOT NULL, tag TEXT NOT NULL, ciphertext TEXT NOT NULL, updated_at TEXT NOT NULL)`；
    - 实现 `SecretEnvelopeCipher`（32 字节 Hex/Base64 主密钥解析、`SHA-256` 派生 12 位不可逆 `key_id` 指纹、支持 `AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS` 历史密钥环、`AES-256-GCM` + 12 字节随机 IV + AAD `agentmeal:secret:v1:<tableName>:<subjectId>`）；
    - 实现 `SqliteSystemSecretStore`（实现 `SecretStore`，含只读 `AGENTMEAL_MODEL_API_KEY` 环境变量回退、受控短周期内存缓存与未配置主密钥 Fail-closed 写门禁）与作用域化的 `SqliteUserWebhookSecretStore`（仅实现 `WebhookSecretStore`，绑定 `userId`，写入与 `reminder_settings` 共享同一 SQLite 事务边界，支持禁用/删户即时失效缓存）；
    - 实现 `reencryptAllSecretsWithCurrentMasterKey()` 批量单事务重加密旧 `key_id` 记录。
  - `apps/server` 与工程运维脚本：
    - 全面停用运行时 `FileSecretStore`（仅保留其只读解析能力或独立 helper 供 Plan 015 读取旧版 v0.4 `secrets.json`），将 `app.ts` / `tenant-scope.ts` 接入 `SqliteSystemSecretStore` 与 `SqliteUserWebhookSecretStore`；
    - `CreateServerAppOptions` 支持显式注入 `secretsMasterKey` / `previousSecretsMasterKeys`（不污染全局 `process.env`）；管理员禁用账号时同步失效该用户的 Webhook 密钥内存缓存；
    - `ReminderService.updateSettings()` 将 `reminder_settings` 写与 `user_secrets` 写包裹在同一 SQLite 事务中，彻底消除跨介质竞争；
    - 新增 `scripts/rotate-master-key.mjs` 并在根 `package.json` 注册 `"secrets:rotate"`；
    - 更新 `.env.example`、`docker-compose.yml`、`scripts/start-local.mjs` 与测试辅助工具（提供缺失主密钥时的清晰生成指引，测试环境显式注入确定性测试主密钥）。
- 同步更新全部受影响的单元测试、后端 E2E 与 Playwright 浏览器 E2E，并新增加密与轮换 E2E 场景。

**范围外（Out of scope）：**

- 不在本计划中引入外部 KMS / Vault。
- 不在本计划中实现旧版 `v0.4.0` 全量数据与历史 `secrets.json` 合库迁移脚本或 `backup`/`restore` v2 重写（留待 [Plan 015](015-consistent-backup-restore-orphan-cleanup-and-legacy-migration.md)）。

## 常用命令

```bash
# 依赖边界、文档治理与严格类型检查
pnpm check:docs
pnpm check:deps
pnpm typecheck

# 专项单测与后端 E2E
pnpm exec vitest run packages/protocol packages/core packages/adapters apps/server
pnpm exec vitest run tests/e2e/invite-auth-quota.test.ts tests/e2e/redaction-boundary.test.ts tests/e2e/expiring-webhook.test.ts

# 前端构建与 Playwright E2E
pnpm build:web
pnpm test:e2e:web

# 全量验收
pnpm verify:all
```

## 实施步骤

### Step 1: 移除普通用户 BYOK（协议、核心、服务端、前端与既有配额测试同步精简）

- 修改 `packages/protocol/src/api.ts` 与 `packages/protocol/test/protocol.test.ts`：
  - `QuotaStatusViewSchema.source` 收敛为 `z.enum(["shared_quota", "unconfigured"])`；
  - `AdminUserSummarySchema` 移除 `hasPersonalApiKey`；
  - 新增 `UserModelStatusViewSchema = z.object({ configured: z.boolean(), quota: QuotaStatusViewSchema })` 作为普通用户 `GET /api/v1/settings/provider` 的唯一只读响应契约。
- 修改 `packages/core/src/auth/quota-service.ts`、`packages/core/src/auth/admin-service.ts`、`packages/core/src/ports/index.ts`：
  - `QuotaService.getQuotaStatus({ user, hasSharedKey })` 移除 `hasPersonalKey`；更新 `QUOTA_EXCEEDED` 提示文案不再提及个人 API Key；
  - `TenantStorageInspector.inspectUser(userId)` 简化为 `{ storageBytes: number }`；`AdminService` 移除 `hasPersonalApiKey` 拼装。
- 修改 `apps/server/src/tenant-scope.ts` 与 `apps/server/src/app.ts`：
  - 删除 `EffectiveSecretStore`、`personalProviderSettingsService` 与 `hasPersonalApiKey`；
  - 租户内 `PiAgentRuntime`、`PiVisionIntakeProvider`、`PiContextSummarizer` 直接使用 `sharedSecretStore`；
  - 对话与小票识别路由不再判断个人 Key 旁路，统一校验共享 Key 就绪并通过 `quotaService.reserveSharedQuota` 预留配额；
  - 移除 `PUT /api/v1/settings/provider` 路由；`GET /api/v1/settings/provider` 仅返回 `{ settings: { configured, quota } }`。
- 修改 `apps/web/src/lib/api.ts`、`apps/web/src/views/ProfileSettingsView.tsx`、`apps/web/src/views/AdminView.tsx`：
  - 彻底移除普通用户端个人模型 Provider / API Key 配置表单与 `updateProviderSettings()`；
  - 设置页仅保留简洁的「AI 服务状态与今日配额」只读状态卡片（未配置或配额耗尽时提示联系管理员）；
  - 管理员后台用户表移除「个人 BYOK」标签。
- 同步更新 `packages/core/test/auth-and-quota.test.ts`、`apps/server/test/tenant-scope.test.ts`、`tests/e2e/invite-auth-quota.test.ts`、`tests/e2e/redaction-boundary.test.ts` 与 `tests/e2e/web-multi-user.spec.ts`（确保验证 `PUT /api/v1/settings/provider` 返回 `404`、超配额后经管理员调高配额恢复调用、普通用户界面不出现 API Key 输入框）。

**Verify:** `pnpm check:deps`、`pnpm typecheck` 与 `pnpm exec vitest run packages/protocol packages/core apps/server tests/e2e/invite-auth-quota.test.ts` → 全部通过。

### Step 2: 新增 `0002_encrypted_secret_tables` 迁移与 `SecretEnvelopeCipher` 加密核心

- 在 `packages/adapters/src/sqlite/migrations.ts` 追加迁移 `0002_encrypted_secret_tables`：
  - 创建 `system_secrets`（`id TEXT PRIMARY KEY CHECK (id = 'default')`）与 `user_secrets`（`user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE`），两张表均仅包含密文信封列（`key_id`、`format`、`iv`、`tag`、`ciphertext`、`updated_at`），绝无明文列。
- 在 `packages/adapters/src/sqlite/secret-cipher.ts`（放在 `sqlite/` 内部避免触发 `check-deps` 同级适配器互导禁令）实现纯加密原语 `SecretEnvelopeCipher`：
  - 严格解析当前主密钥（`AGENTMEAL_SECRETS_MASTER_KEY`，32 字节 Hex 或 Base64）与可选历史主密钥环（`AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS`，逗号分隔）；
  - 以 `SHA-256(key).slice(0, 12)` 派生不可逆短 `key_id`；
  - 加密时随机生成 12 字节 IV，调用 `cipher.setAAD(Buffer.from(aad, "utf8"))` 绑定 `agentmeal:secret:v1:<tableName>:<subjectId>`；
  - 解密时按 `key_id` 优先匹配当前主密钥、再回退历史密钥环，校验 AAD 与认证标签；发生密文篡改、跨用户行复制或主密钥不匹配时抛出脱敏可读 `AppError`。
- 新增 `packages/adapters/test/sqlite-secret-store.test.ts` 覆盖正常加解密、AAD 跨行/跨用户替换拦截、密文篡改拦截、多代主密钥解密与轮换重加密、非法主密钥格式拒绝。

**Verify:** `pnpm check:deps`、`pnpm typecheck` 与 `pnpm exec vitest run packages/adapters/test/sqlite-secret-store.test.ts` → 全部通过。

### Step 3: 实现 `SqliteSystemSecretStore` / `SqliteUserWebhookSecretStore`、切换服务端接线与补齐轮换脚本

- 在 `packages/adapters/src/sqlite/secret-repositories.ts` 实现两类密文仓储（并在 `packages/adapters/src/sqlite/tenant-repositories.ts` 与 `packages/adapters/src/index.ts` 导出）：
  - `SqliteSystemSecretStore`（实现 `SecretStore`）：读写 `system_secrets`，内置短周期受控内存缓存（默认 TTL `60s`）与写入即时失效；读路径保留 `AGENTMEAL_MODEL_API_KEY` 只读环境变量回退；写路径未配置有效主密钥时严格 **Fail-closed** 抛出可读 `AppError`，绝不落明文。
  - `SqliteUserWebhookSecretStore`（仅实现 `WebhookSecretStore`，强绑定 `assertSafeUserId(userId)`）：读写 `user_secrets`，共享受控内存缓存，支持 `invalidateUser(userId)`；写路径未配置有效主密钥时严格 **Fail-closed** 拒绝写入。
  - `reencryptAllSecretsWithCurrentMasterKey(sqlite, cipher)`：在单次 SQLite 事务内扫描 `system_secrets` 与 `user_secrets` 中 `key_id !== currentKeyId` 的记录，使用旧主密钥解密并以当前主密钥重新加密写回，返回脱敏计数统计。
- 修改 `packages/core/src/reminder/reminder-service.ts`：将 `secretStore.saveWebhookSecrets()` 移入与 `repo.save()` 同一 `runInTx()` 事务中，彻底根治提醒配置与 Webhook 凭据跨介质覆盖。
- 修改 `apps/server/src/app.ts` 与 `apps/server/src/tenant-scope.ts`：
  - 将运行时密钥存储全面切换为 `SqliteSystemSecretStore` 与 `SqliteUserWebhookSecretStore`，不再在运行时创建或读写任何 `secrets.json` 或 `<DATA_DIR>/secrets/` 目录；
  - `CreateServerAppOptions` 新增可选 `secretsMasterKey?: string | null` 与 `previousSecretsMasterKeys?: string[]`（默认读取 `process.env.AGENTMEAL_SECRETS_MASTER_KEY` / `AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS`）；
  - 管理员禁用用户时同步调用 `userSecretCache.invalidateUser(disabledUserId)`。
- 新增 `scripts/rotate-master-key.mjs` 并在根 `package.json` 注册 `"secrets:rotate": "node scripts/rotate-master-key.mjs"`；更新 `.env.example`、`docker-compose.yml` 与 `scripts/start-local.mjs`（缺失主密钥时输出清晰的 32 字节密钥生成命令指引）。
- 更新 `tests/e2e/helpers/auth-client.ts`、`tests/e2e/helpers/web-e2e-server.ts`、`apps/server/test/backup-data.test.ts` 及全部依赖写共享 Key / Webhook 的后端 E2E，注入确定性测试主密钥；在 `tests/e2e/redaction-boundary.test.ts` 落地 `E2E-ENCRYPTED-SECRETS-AND-ROTATION`。

**Verify:** `pnpm check:deps`、`pnpm typecheck` 与 `pnpm test` → 全量单元测试与后端 E2E 全部通过。

### Step 4: 前端构建、Playwright E2E 回归、文档登记与全量验收

- 运行 `pnpm build:web` 与 `pnpm test:e2e:web`，确认全部 5 项 Playwright 浏览器 E2E（含移除 BYOK 后的多用户流程、新手引导、采购清单与临期 Webhook 密文保存/测试）全部通过。
- 在 [docs/spec/04-delivery.md](../spec/04-delivery.md) 登记本计划新增的 `E2E-ENCRYPTED-SECRETS-AND-ROTATION` 场景。
- 在 [docs/plans/README.md](README.md) 将 `Plan 014` 状态更新为 `DONE`。
- 运行 `pnpm verify:all` 执行全量验收。

**Verify:** `pnpm verify:all` → `check:docs`、`check:deps`、`typecheck`、`vitest`、`build:web`、`playwright` 全部通过（退出码 0）。

## 测试计划

拟新增或强化的 E2E 场景（随代码提交同步更新 [04-delivery.md](../spec/04-delivery.md)）及核心单测：

| 场景 ID | 验证内容 | 测试文件 |
| --- | --- | --- |
| `E2E-INVITE-AUTH-QUOTA`（更新） | 验证普通用户统一使用管理员共享模型与每日配额、`PUT /api/v1/settings/provider` 已移除不可写、只读 `GET` 仅返回 `configured` 与 `quota` 零密钥暴露、超配额后由管理员调高配额恢复调用 | `tests/e2e/invite-auth-quota.test.ts` |
| `E2E-ENCRYPTED-SECRETS-AND-ROTATION`（新增） | ① 未配置主密钥时保存管理员共享 Key 或用户 Webhook 返回 Fail-closed 错误且库中零落盘；② 配置 `MASTER_KEY_V1` 保存共享 Key 与 Webhook 凭据后，验证 `<DATA_DIR>` 无任何 `secrets.json` / `secrets/` 且 `agentmeal.db` 原始字节中零明文凭据；③ 将 `user_secrets` 密文行跨用户复制到其他用户时 AAD 校验阻断；④ 切换 `MASTER_KEY_V2` + `PREVIOUS=MASTER_KEY_V1` 并执行 `reencryptAllSecretsWithCurrentMasterKey()` 后，移除 `PREVIOUS` 依然正常对话与发信 | `tests/e2e/redaction-boundary.test.ts` |

单元测试：`packages/adapters/test/sqlite-secret-store.test.ts`、`packages/adapters/test/repository-contract.test.ts`、`packages/core/test/auth-and-quota.test.ts`、`packages/protocol/test/protocol.test.ts`、`apps/server/test/tenant-scope.test.ts`。

## 完成标准（Done criteria）

- [ ] `pnpm verify:all`（`check:docs`、`check:deps`、`typecheck`、`vitest`、`build:web`、`playwright`）全部实际运行并通过
- [ ] 普通用户个人 BYOK 配置表单、`PUT /api/v1/settings/provider`、`EffectiveSecretStore` 与 `hasPersonalApiKey` 已彻底移除，所有用户统一走管理员共享模型与每日配额
- [ ] 运行时不再创建或读写任何 `secrets.json` / `<DATA_DIR>/secrets/`，管理员共享模型与用户 Webhook 凭据分别以 AES-256-GCM + AAD + `key_id` 密文信封存入 `system_secrets` 与 `user_secrets`
- [ ] 未配置主密钥时写路径严格 Fail-closed，`pnpm secrets:rotate` 主密钥轮换实测通过
- [ ] 已更新 [04-delivery.md](../spec/04-delivery.md) 与 [docs/plans/README.md](README.md)（标记 `Plan 014` 为 `DONE`）

## STOP 条件

- 发现适配器目录结构违反 `pnpm check:deps`（例如 `sqlite` 适配器跨目录导入 `secrets` 同级适配器），立即停下调整职责边界，严禁放宽 `check-deps.mjs`。
- 发现任何测试路径、日志、HTTP 响应或 `agentmeal.db` 原始文件中残留明文 API Key / Webhook Secret，立即停下修复。
- 同一项检查在尝试修复两次后依然失败。

## 维护备注（Maintenance notes）

- 保留旧版 `FileSecretStore` 的只读解码能力（`packages/adapters/src/secrets/file-secret-store.ts`）供 [Plan 015](015-consistent-backup-restore-orphan-cleanup-and-legacy-migration.md) 的 v0.4 → v0.5 离线升级脚本读取历史根目录与用户 `secrets.json`（按 ADR 0025，升级脚本仅迁移根目录共享模型配置至 `system_secrets` 与各用户的 `webhook` 凭据至 `user_secrets`，安全忽略已废弃的个人 BYOK 字段）。
- `apps/server/test/backup-data.test.ts` 在本计划完成后将不再需要检查 `secrets.json` 文件存在性，而改为断言备份出的 `agentmeal.db` 中仅含密文信封、不含明文 Key。
