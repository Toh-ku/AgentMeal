# ADR 0013: 原子化密钥存储、WAL 一致性热备与数据生命周期治理

- 状态：Accepted
- 日期：2026-12-07
- 关联：[docs/spec/02-architecture.md](../spec/02-architecture.md)、[docs/spec/03-security.md](../spec/03-security.md)、[ADR 0006](0006-single-process-tenant-per-directory-multi-user.md)

## 背景（Context）

MiniPC 属于个人常开家庭服务器，客观上面临意外断电、磁盘空间逐步累积与定期备份迁移需求。审查现有存储与运维实现后，发现三处长期运行隐患：

1. **密钥文件非原子覆盖写且缺乏可选静态加密：** `packages/adapters/src/secrets/file-secret-store.ts` 直接调用 `fs.writeFileSync()` 覆写 `secrets.json`。若写入中途进程被杀或 MiniPC 断电，可能留下截断损坏的 JSON，导致管理员共享 Key 或用户个人 BYOK 启动解析失败；同时文件当前以明文存储（仅靠 POSIX `0600` 权限），管理员在异地备份 `<DATA_DIR>` 时易连带泄露明文 API Key。
2. **缺少 WAL 模式 SQLite 一致性热备手段：** `control.db` 与全部 `users/<userId>/agentmeal.db` 均开启 `PRAGMA journal_mode = WAL`。直接执行目录 `cp` / `rsync` 拷贝运行中的 `.db` 文件，可能与 `-wal` / `-shm` 不同步而产生损坏备份。
3. **小票原图与控制面会话缺少自动化留存治理：** 目前仅支持用户手动点击清理小票原图；长期运行后，已确认草稿关联的原始图片文件与历史过期 `sessions` 会不断堆积，占满 MiniPC 磁盘并增加隐私暴露窗口。

## 决策（Decision）

- **原子化密钥写入与可选信封加密：**
  - `FileSecretStore.saveProviderSettings()` 统一改为「写入同目录随机临时文件（`mode: 0o600`）→ `fsync` 落盘 → 原子 `fs.renameSync` 替换目标文件」，避免半写入损坏。
  - 支持可选环境变量 `AGENTMEAL_SECRETS_MASTER_KEY`（32 字节 Base64/Hex 主密钥）：配置后，写入 `secrets.json` 时以 `AES-256-GCM`（含随机 12 字节 IV 与认证标签，带版本信封头 `v1:aes-256-gcm`）加密持久化，读取时自动解密；未配置时保持现有明文 `0600` 格式向后兼容（并允许将既有明文平滑迁移加密）。备份目录时不打包环境变量即可避免备份包泄露明文 API Key。
- **内置 WAL 一致性热备工具脚本：**
  - 在 `scripts/` 提供一键热备与校验脚本（如 `scripts/backup-data.mjs`），在无需停服的情况下遍历 `control.db` 及 `<DATA_DIR>/users/*/agentmeal.db`，通过 SQLite 原生 `VACUUM INTO '<snapshot_path>'` 生成独立、完整且已完成检查点的单一 `.db` 快照，并附带 `PRAGMA integrity_check` 校验与元数据清单（默认跳过 `secrets.json` 或按显式参数决定是否包含）。
  - 在 `README.md` 运维章节明确警示：在线备份禁止直接 `cp` 活跃 `.db` 文件。
- **可配置的数据生命周期自动清理策略：**
  - 过期 `sessions`：由 `apps/server` 后台低频任务定期物理删除过期超过 24 小时的失效会话记录。
  - 小票原图保留期：新增可选配置 `AGENTMEAL_RECEIPT_RETENTION_DAYS`（默认不主动删图或按部署者配置如 `30` 天），开启后定期对状态为 `confirmed` / `cancelled` 且超期的小票原图执行与手动清理一致的安全删除（标记 `purged_at` 并写脱敏审计事件），**绝不自动删除 `pending_review` 或 `failed` 待排查原图**。

## 备选方案（Alternatives）

- **将密钥迁移到系统钥匙串（macOS Keychain / Linux libsecret / Windows Credential Manager）：** 在无桌面环境的 Linux MiniPC（headless systemd 服务）中依赖 DBus / GNOME Keyring，极易导致重启后无法解锁服务；文件 `0600` + 可选 `AGENTMEAL_SECRETS_MASTER_KEY` 静态加密更适合无头自托管服务器。
- **停服后再打包 `<DATA_DIR>` 备份：** 虽然绝对一致，但定时备份会造成每天短暂中断服务，体验不如基于 `VACUUM INTO` 的零停机热备。
- **直接将小票原图永久留在磁盘不做保留策略：** 违背 [03-security.md](../spec/03-security.md) 最小化隐私暴露窗口的原则，长期也会吃光 MiniPC SSD 空间。

## 后果（Consequences）

- **正面收益：**
  - 断电不毁配置文件，在线可安全热备，长期运行磁盘与隐私风险可控。
  - 开启主密钥加密后，即使 `<DATA_DIR>` 同步到网盘或 NAS 备份也不会明文暴露外部模型 Key。
- **代价与约束：**
  - 若部署者启用了 `AGENTMEAL_SECRETS_MASTER_KEY`，必须妥善保管该主密钥（丢失主密钥将无法解密历史 `secrets.json`，需重新填写模型 API Key，但不影响 SQLite 业务数据）。
  - Windows 与 POSIX 上 `renameSync` 对目标文件的覆盖与权限语义存在细微差异，需在适配层测试中覆盖。
