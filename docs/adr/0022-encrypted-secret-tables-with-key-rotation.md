# ADR 0022: 敏感密钥强制信封加密入库并支持主密钥轮换

- 状态：Accepted
- 日期：2026-12-13
- 影响规范：02, 03, 06, 08
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[docs/spec/02-architecture.md](../spec/02-architecture.md)、[docs/spec/03-security.md](../spec/03-security.md)、[ADR 0013](0013-atomic-secrets-wal-hot-backup-and-retention-governance.md)、[ADR 0020](0020-expiring-webhook-reminder-and-ssrf-guard.md)、[ADR 0021](0021-unify-single-sqlite-database-and-flat-storage.md)、[ADR 0025](0025-remove-user-byok-and-use-admin-shared-provider.md)

## 背景（Context）

此前 [ADR 0013](0013-atomic-secrets-wal-hot-backup-and-retention-governance.md) 与 [ADR 0020](0020-expiring-webhook-reminder-and-ssrf-guard.md) 将管理员共享模型 Key、用户个人 BYOK Key 及临期 Webhook URL/Secret 分散保存在 `<DATA_DIR>/secrets.json` 与 `<DATA_DIR>/users/<userId>/secrets.json` 中，并采用可选的 `AGENTMEAL_SECRETS_MASTER_KEY` 静态加密。在实际审查与向 [ADR 0021](0021-unify-single-sqlite-database-and-flat-storage.md) 单库扁平结构演进过程中，该文件方案暴露出四处缺陷：

1. **目录碎片与跨介质状态割裂：** 在取消 `users/<userId>/` 目录后，继续按用户保留独立 `secrets.json` 会破坏扁平存储边界；且配置项（如 `reminder_settings` 存在 SQLite）与凭证（Webhook URL 存在 JSON 文件）跨介质存放，在异步校验期间并发修改易发生覆盖丢失（Lost Update），删除/禁用账号或备份时也需双边协调。
2. **Windows 权限与覆盖语义差距：** `fs.openSync(..., 0o600)` 在 Windows 平台并不设置 NTFS 用户独占 ACL，且 `fs.renameSync` 在目标文件被并发读取或安全软件扫描占用时易报 `EPERM`/`EBUSY`。
3. **可选明文降级风险：** 未配置 `AGENTMEAL_SECRETS_MASTER_KEY` 时默认落明文 JSON；即使后来补配主密钥，历史明文文件也不会自动重加密。
4. **缺乏主密钥轮换与内存缓存：** 密文信封不含 `key_id`，更换主密钥无法在线平滑过渡；每次查询模型设置或管理后台列表都会同步读盘并重复执行 AES 解密。

## 决策（Decision）

- **废弃分散的 `secrets.json`，改为单一数据库内的加密密钥表：**
  - 在单一 `agentmeal.db` 中新增两张专用密文表：
    - `system_secrets`（`id TEXT PRIMARY KEY CHECK (id = 'default')`）：存放管理员共享模型 Provider 配置与 API Key 的密文信封；
    - `user_secrets`（`user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE`）：存放各用户可选的临期 Webhook URL/Secret 密文信封（按 [ADR 0025](0025-remove-user-byok-and-use-admin-shared-provider.md) 移除个人 BYOK 后，不再存放模型凭据），纳入 [ADR 0021](0021-unify-single-sqlite-database-and-flat-storage.md) 作用域隔离与跨租户越权测试覆盖。
  - 两张表仅存密文信封结构列：`key_id`、`format`（`v1:aes-256-gcm`）、`iv`、`tag`、`ciphertext`、`updated_at`，**表内绝不定义任何明文 Key、URL 或 Secret 列**。
- **强制静态信封加密（Fail-closed，禁止明文降级）：**
  - 密钥写入前必须经环境变量 `AGENTMEAL_SECRETS_MASTER_KEY`（32 字节 Hex/Base64）执行 `AES-256-GCM` 加密，每条记录使用独立随机 12 字节 IV 与认证标签，并绑定关联数据 AAD（如表名与主体 ID，防密文跨行或跨用户挪用替换）；
  - **未配置有效 `AGENTMEAL_SECRETS_MASTER_KEY` 时，禁止向 `system_secrets` / `user_secrets` 写入或降级保存明文**（明确返回可操作配置错误；仍允许通过环境变量 `AGENTMEAL_MODEL_API_KEY` 提供只读全局共享回退 Key 以支持纯只读启动）；
  - 严格保留既有访问边界：`packages/core` 领域实体、审计事件、日志与前端永不接触明文密钥，明文仅在适配器层临时解密供 `ModelProvider` 与 `WebhookSender` 使用。
- **原生支持主密钥轮换（Key Rotation）与受控内存缓存：**
  - 通过主密钥派生稳定短指纹作为 `key_id`（不暴露主密钥本身），并支持配置可选环境变量 `AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS`（逗号分隔的历史主密钥列表）；
  - 读取时按 `key_id` 匹配当前或历史主密钥解密；服务提供重加密迁移能力（或在下次更新/启动检查时自动以当前主密钥重加密落库），实现零停机平滑轮换主密钥；
  - 适配器层为解密后的凭据维护短周期受控内存缓存，写入、删除或禁用用户时立即失效，避免每次对话与管理列表重复解密。
- **存量迁移与规范联动：**
  - 随存量合库脚本一并将既有 `<DATA_DIR>/secrets.json` 与 `users/<userId>/secrets.json` 加密导入 `system_secrets` / `user_secrets`；
  - 本 ADR 生效时同步修订 [03-security.md](../spec/03-security.md) 中原先针对明文 SQLite 的“密钥不入库”条款（更新为「严禁明文入库，仅允许经外部主密钥加密的 AES-256-GCM 密文信封入库」），将状态改为 `Accepted`、`影响规范` 更新为 `02, 03`，并更新 [ADR 0013](0013-atomic-secrets-wal-hot-backup-and-retention-governance.md) 的演进关联。

## 备选方案（Alternatives）

- **合库后仍保留唯一的根目录 `<DATA_DIR>/secrets.json` 文件存放全站与所有用户密钥：** 虽可继续让未配主密钥的本地开发零门槛写入，但仍无法解决文件与 SQLite 双介质非原子一致、Windows 下 `0o600` 权限失效、并发写入锁竞争与热备需额外同步密钥文件的问题。
- **接入外部 KMS / HashiCorp Vault / 操作系统钥匙串：** 外部 KMS 违背单机零外部基础设施定位；无头 Linux 服务器上的系统钥匙串依赖桌面会话解锁，自动化重启不可靠。

## 后果（Consequences）

- **正面收益：**
  - 密钥生命周期与用户账号、提醒设置纳入同一 SQLite 事务边界（删除用户级联清理密钥、修改配置与凭证不再跨介质割裂）；
  - 彻底消除 Windows 文件权限与原子重命名兼容性问题，热备 `agentmeal.db` 时因为仅含密文且主密钥位于环境变量，备份文件天然不泄露明文 API Key；
  - 引入 `key_id` 与 AAD 认证绑定，具备生产级主密钥轮换与防密文跨租户替换能力。
- **代价与约束：**
  - **强制主密钥运维责任：** 部署环境必须配置并妥善备份 `AGENTMEAL_SECRETS_MASTER_KEY`；若遗失该主密钥，库内已保存的模型 Key 与 Webhook 配置将无法解密（需重新填写，但不影响库存、餐史与对话业务数据）；
  - **本地开发门槛微增：** 需在 `.env.example` 与本地启动脚本中提供一键生成 32 字节随机主密钥的指引，避免新手首次启动受阻。
