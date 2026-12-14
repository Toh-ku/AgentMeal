# ADR 0024: 一致性完整热备恢复、孤儿原图清理与租户存储配额治理

- 状态：Accepted
- 日期：2026-12-13
- 影响规范：02, 03, 04, 07, 08
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[docs/spec/02-architecture.md](../spec/02-architecture.md)、[docs/spec/03-security.md](../spec/03-security.md)、[docs/spec/04-delivery.md](../spec/04-delivery.md)、[ADR 0013](0013-atomic-secrets-wal-hot-backup-and-retention-governance.md)、[ADR 0021](0021-unify-single-sqlite-database-and-flat-storage.md)、[ADR 0022](0022-encrypted-secret-tables-with-key-rotation.md)

## 背景（Context）

[ADR 0013](0013-atomic-secrets-wal-hot-backup-and-retention-governance.md) 建立了基础的 WAL 热备脚本（`scripts/backup-data.mjs`）与小票原图按天留存策略，但在长期运维审查中仍暴露出五处影响数据可恢复性与磁盘安全的缺口：

1. **热备遗漏原图且跨库非一致：** 原脚本只备份了 `.db` 文件，完全未归档 `receipts/` 原图目录，恢复后数据库中 `receipt_images` 记录将全部指向不存在的死链；在原分库形态下串行 `VACUUM INTO` 也无法保证多库处于同一逻辑时间点。
2. **有备份无恢复闭环，且备份目录无轮转：** 仓库缺少经过自动化测试验证的 `restore` 恢复脚本；同时 `<DATA_DIR>/backups/` 目录只增不减，定时运行备份最终会反向填满磁盘。
3. **孤儿原图永久泄漏磁盘：** 多图上传小票时，若第 2 张图片写入失败或服务在 60s VLM 识别等待期间重启，前序已落盘的原图与 `receipt_images` 记录没有关联的 `IntakeDraft`；而 `purgeReceiptImages()` 对 `!latestDraft` 直接跳过，导致此类孤儿文件永久残留。
4. **缺少单租户存储配额上限：** 入口仅限制单次上传 `<= 10MB`，且自动清理默认保护 `failed` 草稿不删，恶意或高频上传失败图片可持续耗尽宿主机磁盘。
5. **高增长表缺少保留边界：** `audit_events`、`admin_audit_events` 与已过期 `pending_actions` 只增不减，长期运行持续拉大数据库体积。

## 决策（Decision）

- **单库一致热备 + 原图同步归档 + 备份轮转清理：**
  - 升级 `scripts/backup-data.mjs`（基于 [ADR 0021](0021-unify-single-sqlite-database-and-flat-storage.md) 单一 `agentmeal.db`）：
    1. 对唯一 `agentmeal.db` 执行单次 `VACUUM INTO` + `PRAGMA integrity_check`，一次获得控制面、全量租户业务表与密文密钥表（[ADR 0022](0022-encrypted-secret-tables-with-key-rotation.md)）严格一致的时间点快照；
    2. 按快照中 `receipt_images` 表里 `purged_at IS NULL` 的记录清单同步复制对应 `receipts/` 原图文件至备份包（支持 `--without-receipts` 显式跳过），并在 `manifest.json` 中记录数据库与原图文件数、体积及 SHA-256 校验信息；
    3. 新增 `--keep-last <N>`（默认保留最近 `7` 份）自动轮转清理最旧的历史备份目录，防止备份目录本身耗尽磁盘。
- **补齐可验证的离线恢复脚本（`scripts/restore-data.mjs`）：**
  - 提供配套恢复命令（如 `pnpm restore -- --from <backupDir> --data-dir <targetDir>`），强制在恢复前校验 `manifest.json`、`PRAGMA integrity_check` 与原图文件完整性；
  - 仅在检测到目标数据目录无活跃写入或显式确认停服覆盖时执行原子替换（先备份当前目录为安全回退副本，验证通过后再切换），并补充端到端“热备 → 写入脏数据/删库 → 恢复 → 数据与原图全量核对”自动化测试。
- **孤儿原图补偿清理与单租户存储配额治理：**
  - **写路径即时补偿：** 多图入库循环中任一张图片保存失败时，立即回滚清理本次已落盘的图片文件与 `receipt_images` 记录；
  - **后台周期兜底清理：** 在后台维护巡检中识别超过宽限期（默认 `24` 小时）仍无任何关联 `intake_drafts` 的孤儿 `receipt_images` 记录（以及 `receipts/` 目录下无库记录对应的孤儿文件），安全删除并清理空 `<yyyy-mm>` 目录，写入脱敏审计；
  - **单用户未清理原图体积配额：** 新增可配置上限 `AGENTMEAL_MAX_USER_RECEIPT_BYTES`（默认 `200MB`）；上传新小票前按数据库 `SUM(size_bytes) WHERE user_id = ? AND purged_at IS NULL` 校验，超限快速返回 `413` / 配额提示并引导用户前往隐私设置一键清理已确认或失败原图。
- **高增长日志与过期动作的轻量留存裁剪：**
  - 后台低频维护任务定期将超期（`expires_at < now`）仍为 `pending` 的 `pending_actions` 批量置为 `expired`，并按可配置保留天数（如默认保留 `180` 天，配置 `0` 表示永久保留）归档裁剪超期 `audit_events` / `admin_audit_events` 与陈旧 `quota_usage_daily`，配合 [ADR 0023](0023-sqlite-schema-integrity-query-pushdown-and-async-hasher.md) 的 `incremental_vacuum` 回收磁盘空间。
- **生效与基线联动：** 实施并验收通过后，将本 ADR 改为 `Accepted`、`影响规范` 更新为 `02, 03, 04`，登记至 [00-baseline.md](../spec/00-baseline.md)，并更新 [ADR 0013](0013-atomic-secrets-wal-hot-backup-and-retention-governance.md) 的演进关联。

## 备选方案（Alternatives）

- **引入 Litestream 持续 WAL 流式复制到 S3 替代本地热备脚本：** 适合要求 RPO 秒级的云上生产环境，但引入额外常驻进程、对象存储账号与网络依赖，超出个人自托管零外部服务的默认定位（后续可作为部署者可选扩展，不纳入默认必选架构）。
- **将小票原图转为 `BYTEA`/`BLOB` 存入 SQLite 以简化备份：** 会导致单库体积暴涨至数 GB、严重拖慢 `VACUUM INTO` 与页缓存命中率；按快照表清单同步归档扁平 `receipts/` 文件兼顾了库内轻量化与备份完整性。

## 后果（Consequences）

- **正面收益：**
  - 真正形成「一致热备 + 校验恢复 + 备份轮转」的完整灾备闭环，恢复后数据库与小票原图 100% 对齐无死链；
  - 消除孤儿原图永久磁盘泄漏与恶意高频上传失败图片导致的宿主机磁盘耗尽风险；
  - 配合 `incremental_vacuum` 控制长期运行的数据库文件膨胀。
- **代价与约束：**
  - 备份包体积包含未清理的原图文件，会比纯数据库快照更大（部署者可通过开启 `AGENTMEAL_RECEIPT_RETENTION_DAYS` 或 `--without-receipts` 灵活权衡）；
  - 孤儿清理需严格保留 24 小时宽限窗口，避免误删正在进行中的多图识别或异常排查原图；
  - 审计表裁剪默认采用较长周期（180 天）并允许设为 `0` 关闭，以兼顾合规追溯与磁盘可控。
