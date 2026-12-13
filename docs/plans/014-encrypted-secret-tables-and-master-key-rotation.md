# Plan 014: 落地敏感密钥强制信封加密入库与主密钥轮换（M11 / Phase 2）

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 [plans/README.md](README.md) 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：**
> `git diff --stat 0f8c3f8..HEAD -- packages/core/src/ports packages/core/src/settings packages/core/src/reminder packages/adapters/src/secrets packages/adapters/src/sqlite apps/server/src`
> 如果相关路径尚未完成 [Plan 013](013-single-sqlite-database-flat-storage-and-schema-hardening.md) 或出现未预期冲突，立即 **STOP**。

## 基本信息

- 里程碑：M11（v0.5.0 单库重构与存储治理 — Phase 2）
- 规模：M
- 风险：HIGH（触及核心密钥安全边界、修改持久化介质、实施无主密钥 Fail-closed 拒绝写入及支持多代主密钥轮换）
- 依赖：[ADR 0022](../adr/0022-encrypted-secret-tables-with-key-rotation.md)（已 `Accepted`）、[Plan 013](013-single-sqlite-database-flat-storage-and-schema-hardening.md)（须先 `DONE`）
- 规划基准：`0f8c3f8`, 2026-12-13

## 为什么做这件事

完成本计划后，AgentMeal 将彻底废弃分散且在 Windows 下权限不可控的 `secrets.json` 文件存储，将管理员共享模型 Key、用户个人 BYOK Key 与临期 Webhook 凭据统一纳入单一 `agentmeal.db` 的密文表（`system_secrets` / `user_secrets`）：

1. **强制静态加密（Fail-closed）：** 必须配置 32 字节 `AGENTMEAL_SECRETS_MASTER_KEY`，经 `AES-256-GCM` + 随机 12 字节 IV + 表/主体绑定 AAD 生成密文信封落库；未配主密钥时拒绝写入密钥表，绝不明文降级（仅保留 `AGENTMEAL_MODEL_API_KEY` 只读环境变量回退）。
2. **主密钥轮换与原子一致：** 信封内置 `key_id` 指纹，支持经 `AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS` 零停机解密旧密文并在线重加密；同时纳入单库事务边界（删除用户自动级联清理 `user_secrets`，提醒配置与 Webhook 凭证更新零跨介质割裂），配套受控短周期内存缓存消除重复解密开销。

实现覆盖 [02-architecture.md](../spec/02-architecture.md) 与 [03-security.md](../spec/03-security.md)。

## 当前状态

基于 [Plan 013](013-single-sqlite-database-flat-storage-and-schema-hardening.md) 完成后的预期基线（实施前须核对 Plan 013 维护备注）：

- 单一 `<DATA_DIR>/agentmeal.db` 已上线并完成 `0001_unified_schema`（控制面 5 表 + 租户业务 15 表），`TenantRuntimePool` 已移除。
- 密钥读写暂仍经 `packages/adapters/src/secrets/file-secret-store.ts`（`FileSecretStore`）写本地 JSON 文件，信封格式缺少 `key_id` 与 AAD 绑定，无内存缓存，未配置主密钥时会降级落明文。
- `.env.example`、`docker-compose.yml`、`scripts/start-local.mjs` 与测试辅助函数尚未默认配置/引导 `AGENTMEAL_SECRETS_MASTER_KEY`。

## 范围边界

**范围内（In scope）：**

- `packages/adapters/src/sqlite/`：
  - 新增迁移 `0002_encrypted_secret_tables`：创建 `system_secrets(id TEXT PRIMARY KEY CHECK (id = 'default'), key_id TEXT NOT NULL, format TEXT NOT NULL, iv TEXT NOT NULL, tag TEXT NOT NULL, ciphertext TEXT NOT NULL, updated_at TEXT NOT NULL)` 与 `user_secrets(user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, key_id TEXT NOT NULL, format TEXT NOT NULL, iv TEXT NOT NULL, tag TEXT NOT NULL, ciphertext TEXT NOT NULL, updated_at TEXT NOT NULL)`；
  - 实现 `SecretEnvelopeCipher`（32 字节 Hex/Base64 主密钥解析、派生不可逆短 `key_id` 指纹、支持 `AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS` 密钥环、`AES-256-GCM` 加密/解密与 AAD `agentmeal:secret:v1:<tableName>:<subjectId>` 强绑定）；
  - 实现 `SqliteSystemSecretStore` 与作用域化的 `SqliteUserSecretStore`（实现 `SecretStore` / `WebhookSecretStore` 端口，内置按 `scopeKey` 的短周期受控内存缓存、写入/删户/禁用即时失效、未配置主密钥写路径 Fail-closed 抛可读 `AppError`，支持只读 `AGENTMEAL_MODEL_API_KEY` 环境变量回退）；
  - 提供 `reencryptAllSecretsWithCurrentMasterKey()` 能力与命令行脚本（如 `pnpm secrets:rotate`），支持将由旧主密钥加密的行批量在线重加密为当前主密钥并输出脱敏统计。
- `packages/core`：
  - 新增可选只读检查方法 `hasPersonalApiKey` / `hasPersonalSecretUserIds()`（供管理后台 `listUsers()` 从 `user_secrets` 单 SQL 查明是否存在个人密钥，无需逐户解密！）；
  - 修复 `EffectiveSecretStore` 分流语义：分别正确处理 chat/vision 个人密钥覆盖，避免只填 `visionApiKey` 时静默失效；
  - 管理员禁用用户时同步触发失效该用户的密钥内存缓存。
- `apps/server` 与工程配置：
  - 将 `apps/server/src/app.ts` 与 `tenant-scope.ts` 中的 `FileSecretStore` 全面替换为 `SqliteSystemSecretStore` + `SqliteUserSecretStore`；
  - 移除或标记退役仅用于运行时的 `FileSecretStore` 写路径（仅保留只读解析旧 `secrets.json` 的辅助函数供 [Plan 015](015-consistent-backup-restore-orphan-cleanup-and-legacy-migration.md) 存量数据迁移脚本使用）；
  - 更新 `.env.example`、`docker-compose.yml`、测试辅助 `tests/e2e/helpers/` 与 `scripts/start-local.mjs`（提供缺失主密钥时的清晰生成指引 `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`，测试环境显式注入确定性测试主密钥）。
- 单元测试与 E2E 测试全覆盖。

**范围外（Out of scope）：**

- 不在本计划中引入外部 KMS / Vault。
- 不在本计划中实现旧版 `v0.4.0` 全量数据合并导入脚本（旧 `secrets.json` 导入并入 [Plan 015](015-consistent-backup-restore-orphan-cleanup-and-legacy-migration.md) 的统一升级脚本）。

## 常用命令

```bash
# 依赖边界与类型检查
pnpm check:docs
pnpm check:deps
pnpm typecheck

# 密钥加密与轮换专项测试
pnpm exec vitest run packages/adapters/test/sqlite-secret-store.test.ts tests/e2e/redaction-boundary.test.ts tests/e2e/expiring-webhook.test.ts

# 全量验收
pnpm verify:all
```

## 实施步骤

### Step 1: 新增 `0002_encrypted_secret_tables` 迁移与 `SecretEnvelopeCipher` 加密核心

- 在 `packages/adapters/src/sqlite/migrations.ts` 追加迁移 `0002_encrypted_secret_tables`，创建 `system_secrets` 与 `user_secrets` 表（确保两张表仅存密文信封列，无任何明文列，`user_secrets` 外键级联删除）。
- 在 `packages/adapters/src/secrets/secret-envelope-cipher.ts` 实现纯加密原语：
  - 校验当前 `AGENTMEAL_SECRETS_MASTER_KEY`（严格 32 字节 Hex 或 Base64）与可选 `AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS`；
  - 使用 `SHA-256(key).slice(0, 12)` 派生不可逆 `key_id`（严禁含主密钥片段）；
  - 加密时随机生成 12 字节 IV，调用 `cipher.setAAD(Buffer.from(aad, "utf8"))` 绑定表名与主体 ID（如 `system_secrets:default` / `user_secrets:usr_xxx`）；
  - 解密时按 `key_id` 定位匹配主密钥（当前优先、历史回退），验证 AAD 与认证标签；若密文被跨行挪用、篡改或主密钥不匹配，抛出可读且脱敏的 `AppError`。
- 编写单元测试覆盖正常加解密、AAD 跨用户替换拦截、密文篡改拦截、多代主密钥解密与轮换重加密、非法主密钥格式拒绝。

**Verify:** `pnpm typecheck` 与 `pnpm exec vitest run packages/adapters/test/sqlite-secret-store.test.ts` → 全部通过。

### Step 2: 实现 `SqliteSystemSecretStore` / `SqliteUserSecretStore` 与内存缓存

- 在 `packages/adapters/src/sqlite/secret-repositories.ts` 实现基于 `SqliteDatabase` 与 `SecretEnvelopeCipher` 的密钥仓储（遵守 `check:deps` 同级适配器互不依赖红线：若 cipher 纯逻辑放 `packages/core/src/security/` 或同处 `sqlite/` 需保证 `pnpm check:deps` 通过——优先将无外部依赖的 `SecretEnvelopeCipher` 放于 `packages/adapters/src/sqlite/` 内部或通过 `apps/server` 注入，避免 `sqlite` 直接跨目录导入 `secrets`）：
  - **Fail-closed 写门禁**：未配置有效当前主密钥时，调用 `saveProviderSettings()` 或 `saveWebhookSecrets()` 直接抛出状态码 `500`/`400` 的明确 `AppError`（提示配置 `AGENTMEAL_SECRETS_MASTER_KEY`），绝不写入明文；
  - 读路径支持 `AGENTMEAL_MODEL_API_KEY` 只读环境变量回退（仅 `system_secrets` 生效）；
  - 内置短周期受控内存缓存（如 TTL `60s`），写操作、删户或外部调用 `invalidate(userId)` 时立刻清除缓存；
  - 实现 `reencryptAllSecrets()`：扫描 `system_secrets` 与 `user_secrets` 中 `key_id !== currentKeyId` 的行，在单次 SQLite 事务内解密并用当前主密钥重新加密写回。
- 修正个人/共享组合凭据解析逻辑，确保仅配置 `visionApiKey` 时按 `vision` 路径正确生效而不被静默忽略。

**Verify:** `pnpm check:deps` 与 `pnpm exec vitest run packages/adapters` → 零依赖违规且全部通过。

### Step 3: 切换 `apps/server` 接线、停用运行时 `secrets.json` 与补齐轮换命令

- 更新 `apps/server/src/app.ts` 与 `apps/server/src/tenant-scope.ts`：
  - 将共享密钥与用户个人密钥统一接入 `SqliteSystemSecretStore` / `SqliteUserSecretStore`；
  - `CreateServerAppOptions` 支持注入 `secretsMasterKey` / `previousSecretsMasterKeys`（方便测试确定性控制而不污染全局 `process.env`）；
  - 管理后台 `listUsers()` 直接从 `user_secrets` 查是否含个人密钥（或缓存元数据），彻底消除文件读取；
  - 管理员禁用账号时同步调用 `secretCache.invalidate(targetUserId)`；
  - `ReminderService.updateSettings()` 写入 `reminder_settings` 与 `user_secrets` 在事务中原子提交，彻底根治跨介质覆盖。
- 新增 `scripts/rotate-master-key.mjs` 并在根目录 `package.json` 注册 `secrets:rotate` 命令。
- 更新 `.env.example`、`docker-compose.yml` 与 `scripts/start-local.mjs` 的主密钥配置与首次启动提示。
- 更新既有 E2E 测试辅助工具注入测试主密钥，补充新的 E2E 断言：验证 `agentmeal.db` 二进制/表行中**绝不出现任何明文 API Key 或 Webhook URL/Secret**，验证未配主密钥 Fail-closed 拒绝保存，验证主密钥轮换后既有密钥仍可正常对话与发信。

**Verify:** `pnpm test` → 全量单元测试与后端 E2E 通过。

### Step 4: 前端构建、Playwright E2E 回归与状态收口

- 运行 `pnpm build:web` 与 `pnpm test:e2e:web`，验证设置页配置个人 BYOK Key、管理员配置共享 Key 与临期 Webhook 保存/测试流程在密文入库下全部正常。
- 在 [docs/spec/04-delivery.md](../spec/04-delivery.md) 登记本计划新增的 1 项密钥加密与轮换 E2E 场景。
- 在 [docs/plans/README.md](README.md) 将 `Plan 014` 状态更新为 `DONE`。

**Verify:** `pnpm verify:all` → 全部检查与测试退出码 0。

## 测试计划

拟新增 1 个 E2E 场景（同步登记至 [04-delivery.md](../spec/04-delivery.md)）及核心单测：

| 场景 ID | 验证内容 | 测试文件 |
| --- | --- | --- |
| `E2E-ENCRYPTED-SECRETS-AND-ROTATION` | 未配置主密钥时保存 Provider Key / Webhook 返回 Fail-closed 错误且库中零落盘；配置 `MASTER_KEY_V1` 保存共享 Key、个人 BYOK Key 与 Webhook 凭据后，检查 `<DATA_DIR>` 无任何 `secrets.json` 文件且 `agentmeal.db` 原始字节中不含任何明文凭据；将 `user_secrets` 密文行复制到其他用户记录时 AAD 校验阻断；切换 `MASTER_KEY_V2` + `PREVIOUS=MASTER_KEY_V1` 并执行 `reencryptAllSecrets()` 后，旧 Key 仍可读、重加密后移除 `PREVIOUS` 依然正常工作 | `tests/e2e/redaction-boundary.test.ts` |

单元测试：`packages/adapters/test/sqlite-secret-store.test.ts`、`packages/adapters/test/repository-contract.test.ts`。

## 完成标准（Done criteria）

- [ ] `pnpm verify:all` 全部实际运行并通过
- [ ] 运行时完全不再创建或读写任何 `secrets.json`，全部敏感凭据仅以 AES-256-GCM + AAD + `key_id` 密文信封存入 `system_secrets` / `user_secrets`
- [ ] 未配置主密钥时写路径严格 Fail-closed，主密钥轮换脚本实测通过
- [ ] 已更新 [04-delivery.md](../spec/04-delivery.md) 与 [docs/plans/README.md](README.md)（标记 `Plan 014` 为 `DONE`）

## STOP 条件

- 发现适配器目录结构违反 `pnpm check:deps`（例如 `sqlite` 适配器直接导入 `secrets` 同级适配器），立即停下调整职责边界，严禁放宽 `check-deps.mjs` 依赖禁令。
- 发现任何测试路径、日志或 `agentmeal.db` 原始文件中残留明文 API Key / Webhook Secret，立即停下修复。
- 同一项检查在尝试修复两次后依然失败。

## 维护备注（Maintenance notes）

- 保留旧版 `FileSecretStore` 的只读解码逻辑（或提取为独立只读 helper）供 [Plan 015](015-consistent-backup-restore-orphan-cleanup-and-legacy-migration.md) 的 v0.4 → v0.5 存量升级脚本读取历史 `secrets.json`（兼容老明文与老无 `key_id` 密文）。
- 注意 `scripts/check-deps.mjs` 禁止 `packages/adapters/src/sqlite` 与 `packages/adapters/src/secrets` 互导，因此密文表仓储与信封加解密工具应统一归属合理边界（或通过接口注入由 `apps/server` 组装）。
