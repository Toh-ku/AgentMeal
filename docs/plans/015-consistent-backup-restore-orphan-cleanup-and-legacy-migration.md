# Plan 015: 落地一致性热备恢复、孤儿原图/配额治理与 v0.4 存量合库升级（M11 / Phase 3）

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 [plans/README.md](README.md) 更新本计划与里程碑 `M11` 状态。

> **漂移检查（Drift check，执行前必跑）：**
> `git diff --stat 0f8c3f8..HEAD -- scripts packages/core/src/intake packages/adapters/src/storage apps/server/src`
> 如果 [Plan 013](013-single-sqlite-database-flat-storage-and-schema-hardening.md) 或 [Plan 014](014-encrypted-secret-tables-and-master-key-rotation.md) 尚未完成，立即 **STOP**。

## 基本信息

- 里程碑：M11（v0.5.0 单库重构与存储治理 — Phase 3 收口）
- 规模：M
- 风险：MEDIUM（涉及在线备份/离线恢复破坏性覆盖保护、孤儿文件删除安全窗口与旧版本线上数据无损迁移）
- 依赖：[ADR 0024](../adr/0024-consistent-backup-restore-and-receipt-storage-governance.md)（已 `Accepted`）、[ADR 0025](../adr/0025-remove-user-byok-and-use-admin-shared-provider.md)（已 `Accepted`）、[Plan 013](013-single-sqlite-database-flat-storage-and-schema-hardening.md)（已 `DONE`）、[Plan 014](014-encrypted-secret-tables-and-master-key-rotation.md)（须先 `DONE`）
- 规划基准：`0f8c3f8`, 2026-12-13

## 为什么做这件事

完成本计划后，M11（v0.5.0）将形成完整的长期自托管运维与升级闭环：

1. **完整一致灾备与可验证恢复（[ADR 0024](../adr/0024-consistent-backup-restore-and-receipt-storage-governance.md)）：** `pnpm backup` 对唯一 `agentmeal.db` 执行单次 `VACUUM INTO` + `PRAGMA integrity_check` 并按快照记录清单同步归档 `receipts/` 原图、写入 SHA-256 校验清单与自动轮转清理旧备份；新增 `pnpm restore` 在停服下校验并原子恢复数据目录。
2. **磁盘空间防撑爆与数据留存治理（[ADR 0024](../adr/0024-consistent-backup-restore-and-receipt-storage-governance.md)）：** 修复多图上传中途失败产生的孤儿原图永久泄漏（写路径即时补偿 + 后台 24h 宽限期兜底清理）；新增单用户未清理原图体积配额（默认 `200MB`）；后台定期翻转过期 `pending_actions` 并按可配置保留天数裁剪高增长审计/配额表配合 `incremental_vacuum` 回收磁盘。
3. **v0.4 遗留库与缓存清理工具（经维护者确认替代存量合库迁移）：** 维护者明确无需保留 v0.4 分目录旧库合库迁移，改为提供安全可控的离线清理脚本 `scripts/clean-v04-data.mjs`（`pnpm clean:v04`），默认只读预览（dry-run），传 `--yes` 仅删除旧版 `control.db*`、`users/`、`secrets.json`、`secrets/`（可选 `--include-legacy-backups` 清理 v1 备份），严格保护 v0.5 的 `agentmeal.db`、`receipts/`、`logs/` 与 v2 备份。

实现覆盖 [02-architecture.md](../spec/02-architecture.md)、[03-security.md](../spec/03-security.md)、[04-delivery.md](../spec/04-delivery.md) 与 [README.md](../../README.md)。

## 当前状态

基于 [Plan 013](013-single-sqlite-database-flat-storage-and-schema-hardening.md) 与 [Plan 014](014-encrypted-secret-tables-and-master-key-rotation.md) 完成后的预期基线：

- 数据目录已统一为单一 `<DATA_DIR>/agentmeal.db`（含控制面 5 表、租户业务 15 表、密文密钥 2 表与 `schema_migrations`）+ 扁平 `<DATA_DIR>/receipts/<yyyy-mm>/` + `<DATA_DIR>/logs/`。
- `scripts/backup-data.mjs` 仍停留在旧版遍历 `control.db` 与 `users/*/agentmeal.db` 的实现，未归档 `receipts/`、无备份轮转、缺少配套 `restore` 脚本。
- `packages/core/src/intake/intake-service.ts` 多图上传循环内中途失败无回滚删图，后台无 24h 孤儿原图清理与单用户原图配额检查；过期 `pending_actions` 与超期审计表尚无后台留存裁剪。
- 尚未提供将线上 v0.4.0 分目录数据升级至 v0.5.0 单库的一键迁移脚本。

## 范围边界

**范围内（In scope）：**

- 孤儿原图清理与单租户存储配额：
  - `packages/core/src/intake/intake-service.ts`：多图上传前校验单用户未清理原图总大小 `<= AGENTMEAL_MAX_USER_RECEIPT_BYTES`（默认 `200 * 1024 * 1024`），超限返回 `413 PAYLOAD_TOO_LARGE` 与可读清理提示；多图循环内若任一张保存失败，立即 `purgeImage` 清理本批次已落盘原图并回滚 `receipt_images`；
  - `packages/adapters/src/storage/local-image-store.ts`：支持列出扁平目录下现存原图路径与清理空 `<yyyy-mm>` 月份目录；
  - 后台 5 分钟维护巡检：新增 24h 宽限期孤儿 `receipt_images`（无任何关联 `intake_drafts`）与磁盘无主原图文件清理，写入脱敏审计。
- 过期动作翻转与审计/配额留存裁剪：
  - 在维护巡检中批量将 `status = 'pending' AND expires_at < now` 的 `pending_actions` 置为 `expired`；
  - 支持可配置环境变量 `AGENTMEAL_AUDIT_RETENTION_DAYS`（默认 `180`，`0` 表示永久保留），低频裁剪超期 `audit_events`、`admin_audit_events` 与历史 `quota_usage_daily`，并执行 `sqlite.runIncrementalVacuum()` 回收空闲页。
- 一致热备升级与离线恢复脚本：
  - 重写 `scripts/backup-data.mjs`：对单一 `agentmeal.db` 执行 `VACUUM INTO` + `PRAGMA integrity_check`；读取快照内 `receipt_images WHERE purged_at IS NULL` 同步复制对应 `receipts/` 文件至备份包（支持 `--without-receipts` 跳过）；计算数据库与每个原图文件的 SHA-256 写入 `manifest.json`（`version: 2`）；支持 `--keep-last <N>`（默认 `7`）自动清理超额历史备份目录；
  - 新增 `scripts/restore-data.mjs` 并在 `package.json` 注册 `restore` 脚本：校验 `manifest.json`、快照 `integrity_check` 与全部原图 SHA-256，校验通过后把现有目标目录移为时间戳安全回退副本再原子切换恢复；
  - 补齐 `apps/server/test/backup-data.test.ts` 覆盖“单库热备 → 含原图完整性校验 → 破坏/篡改目标目录 → 离线恢复 → 业务数据/密文密钥/原图全量还原”与 `--keep-last` 轮转测试。
- v0.4 遗留数据与缓存清理脚本（经维护者指示替代 v0.4→v0.5 合库迁移）：
  - 新增 `scripts/clean-v04-data.mjs` 并在 `package.json` 注册 `clean:v04`：默认以 dry-run 模式列出旧版 `control.db*`、`users/`、`secrets.json`、`secrets/`（及可选 `--include-legacy-backups` 仅匹配 v1 清单的旧备份）文件数与字节数；传入 `--yes` 后执行删除，严禁触碰 v0.5 `agentmeal.db*`、`receipts/`、`logs/` 与 v2 备份；
  - 新增 `apps/server/test/clean-v04-data.test.ts` 验证预览、安全清理与幂等性。
- 文档、交付规范与里程碑收口：
  - 更新 [04-delivery.md](../spec/04-delivery.md) 登记本计划新增 E2E 场景；
  - 更新 [README.md](../../README.md) 版本徽章与运维章节（单库架构说明、`AGENTMEAL_SECRETS_MASTER_KEY` 必填指引、热备/恢复、`secrets:rotate` 与 v0.4 升级命令）至 `v0.5.0`；
  - 更新 [docs/plans/README.md](README.md) 标记 `Plan 015` 与 `M11` 为 `DONE`。

**范围外（Out of scope）：**

- 不接入 Litestream 或第三方云对象存储 SDK（保留 `ImageStore` 接口以便后续独立 ADR 扩展）。
- 不新增用户自助改密或个人数据导出接口（留待后续独立 ADR）。

## 常用命令

```bash
# 静态检查与类型检查
pnpm check:docs
pnpm check:deps
pnpm typecheck

# 备份/恢复/存量迁移与存储治理专项测试
pnpm exec vitest run apps/server/test/backup-data.test.ts tests/e2e/p1-quality-and-ops.test.ts tests/e2e/intake-draft.test.ts

# 命令行脚本冒烟
pnpm backup -- --data-dir <dir> --keep-last 7
pnpm restore -- --from <backupDir> --data-dir <targetDir>
pnpm clean:v04 -- --data-dir <dataDir> --yes

# 全量验收
pnpm verify:all
```

## 实施步骤

### Step 1: 实现单租户原图配额、多图失败即时补偿与 24h 孤儿原图清理

- 修改 `packages/core/src/intake/intake-service.ts`：
  - 新增可配置 `maxUserReceiptBytes`（默认 `200 * 1024 * 1024`，读取 `AGENTMEAL_MAX_USER_RECEIPT_BYTES`）；`createDraftFromImages()` 落盘前先查当前用户未清理原图总字节数 + 本批图片总大小，超限抛 `413 PAYLOAD_TOO_LARGE`；
  - 多图保存循环改用 `try/catch`：任一张落盘或写库失败时，立刻清理本批次已写入的磁盘文件与 `receipt_images` 记录，杜绝半截孤儿文件；
  - 新增 `purgeOrphanReceiptImages(graceHours = 24)`（经仓储查询超过宽限期且无任何 `intake_drafts` / `intake_draft_images` 关联的 `receipt_images`，物理删图并标记清理/移除记录，同时清理空月份目录）。
- 修改 `packages/adapters/src/storage/local-image-store.ts`：补充删除空 `<yyyy-mm>` 目录与扫描磁盘无主原图文件辅助方法（结合数据库现存路径集比对，严格遵守 24h mtime 宽限保护，绝不误删正在上传的新图）。
- 在 `apps/server/src/app.ts` 接入 `runMaintenanceSweep()`：
  - 执行孤儿原图清理；
  - 批量将超时 `pending_actions` 置为 `expired`；
  - 按 `AGENTMEAL_AUDIT_RETENTION_DAYS`（默认 `180`，`0` 关闭）清理超期审计事件与陈旧 `quota_usage_daily`，随后执行 `sqlite.runIncrementalVacuum()` 回收空闲页。
- 补充 `packages/core/test/intake.test.ts` 与 `tests/e2e/p1-quality-and-ops.test.ts` 覆盖配额超限拦截、多图失败补偿、24h 孤儿清理保护与过期动作/审计裁剪。

**Verify:** `pnpm exec vitest run packages/core/test/intake.test.ts tests/e2e/p1-quality-and-ops.test.ts` → 全部通过。

### Step 2: 升级 `scripts/backup-data.mjs` 并新增 `scripts/restore-data.mjs`

- 重写 `scripts/backup-data.mjs`：
  - 针对单一 `<DATA_DIR>/agentmeal.db` 执行一次 `VACUUM INTO` + `PRAGMA integrity_check`；
  - 从备份快照库中查询 `SELECT id, relative_path, sha256, size_bytes FROM receipt_images WHERE purged_at IS NULL`，默认同步复制对应原图到 `<outDir>/receipts/...` 并校验文件 SHA-256（传 `--without-receipts` 时跳过）；
  - 输出 `manifest.json`（`version: 2`，含数据库文件校验、原图文件清单与总字节数）；
  - 实现 `--keep-last <N>`（默认 `7`）：校验备份目录命名格式（UTC 时间戳目录），仅删除超额最旧备份目录，严禁误删非备份目录。
- 新增 `scripts/restore-data.mjs` 并在 `package.json` 添加 `"restore": "node scripts/restore-data.mjs"`：
  - 校验 `manifest.json` 版本与完整性、`agentmeal.db` SHA-256 及 `PRAGMA integrity_check`、全部原图文件存在性与 SHA-256；
  - 目标目录非空时必须通过 `--force` 显式确认，并在覆盖前先将现有 `agentmeal.db` / `receipts/` 移至 `<targetDir>.pre-restore-<timestamp>` 回退目录，最后原子切换完成恢复。
- 扩展 `apps/server/test/backup-data.test.ts` 全面覆盖一致热备、原图归档、篡改校验拒恢、端到端恢复还原与 `--keep-last` 轮转。

**Verify:** `pnpm exec vitest run apps/server/test/backup-data.test.ts` → 全部通过。

### Step 3: 实现 v0.4 遗留库与缓存清理脚本（`scripts/clean-v04-data.mjs`）与自动化验证

- 按维护者最新指示（无需存量合库迁移，直接清理 v0.4 遗留库与缓存），新增 `scripts/clean-v04-data.mjs` 并在 `package.json` 添加 `"clean:v04": "node scripts/clean-v04-data.mjs"`：
  - 默认 dry-run 预览模式输出目标清单、文件数与可释放字节数，传入 `--yes` 才真正执行删除；
  - 仅针对旧版遗留目录/文件（`control.db`、`control.db-wal`、`control.db-shm`、`users/`、`secrets.json`、`secrets/`，以及可选 `--include-legacy-backups` 下的 `version: 1` 旧备份），严格保护 v0.5 的 `agentmeal.db*`、`receipts/`、`logs/` 与 `version: 2` 备份。
- 新增 `apps/server/test/clean-v04-data.test.ts` 验证 dry-run 零破坏、执行清理、v0.5 文件 100% 完好与二次运行幂等。

**Verify:** `pnpm exec vitest run apps/server/test/clean-v04-data.test.ts` → 全部通过。

### Step 4: 更新交付规范、`README.md`、`docs/plans/README.md` 与全量验收

- 更新 [docs/spec/04-delivery.md](../spec/04-delivery.md) E2E 场景表，登记本计划新增的灾备恢复与存储配额治理 E2E 场景。
- 更新 [README.md](../../README.md) 版本至 `v0.5.0`（M0–M11），补充单库存储布局、`AGENTMEAL_SECRETS_MASTER_KEY` 必配说明、`pnpm backup` / `pnpm restore` / `pnpm secrets:rotate` / `pnpm migrate:v04-to-v05` 运维指南与 `.env.example` / `Dockerfile` / `docker-compose.yml` 同步检查。
- 更新 [docs/plans/README.md](README.md)：将 `Plan 015` 与里程碑 `M11` 状态更新为 `DONE`。
- 运行 `pnpm verify:all` 执行全仓库终极回归验收。

**Verify:** `pnpm verify:all` → `check:docs`、`check:deps`、`typecheck`、`vitest`、`build:web`、`playwright` 全部通过（退出码 0）。

## 测试计划

拟新增 2 个 E2E 场景（随代码提交同步登记至 [04-delivery.md](../spec/04-delivery.md)）及脚本测试：

| 场景 ID | 验证内容 | 测试文件 |
| --- | --- | --- |
| `E2E-BACKUP-RESTORE` | 单库 `agentmeal.db` + 密文密钥 + 原图执行 `backup-data.mjs`（含 `--keep-last` 轮转与 `--without-receipts`）→ 篡改校验拒恢 → `--force` 离线恢复自动生成 `.pre-restore-*` 回退副本 → 服务重启后业务数据、密文凭据与原图 100% 还原 | `apps/server/test/backup-data.test.ts` |
| `E2E-ORPHAN-RECEIPT-AND-STORAGE-QUOTA` | ① 多图上传第 2 张失败时第 1 张已落盘原图立即回滚不留孤儿；② 构造超过 24h 宽限期无草稿关联的孤儿原图 → 维护巡检安全清理并删除空月目录（24h 内新图受保护）；③ 单用户未清理原图达到 `maxUserReceiptBytes` 上限时拒绝新上传返回 `413`，手动清理后恢复上传；④ 超期 `pending_actions` 自动翻为 `expired` 且超期审计按配置裁剪 | `tests/e2e/p1-quality-and-ops.test.ts` |

单元测试与脚本测试：`packages/core/test/intake.test.ts`、`apps/server/test/backup-data.test.ts`、`apps/server/test/clean-v04-data.test.ts`。

## 完成标准（Done criteria）

- [x] `pnpm verify:all` 全部实际运行并通过
- [x] `pnpm backup`、`pnpm restore` 与 `pnpm clean:v04` 均有端到端自动化校验且通过
- [x] 单租户原图配额、多图失败即时补偿、24h 孤儿原图清理、过期动作翻转与审计裁剪均通过测试验证
- [x] [04-delivery.md](../spec/04-delivery.md)、[README.md](../../README.md) 与 [docs/plans/README.md](README.md) 已更新，里程碑 `M11` 与 `Plan 015` 标记为 `DONE`

## STOP 条件

- `restore-data.mjs` 或 `migrate-v04-to-v05.mjs` 存在任何可能直接覆盖或修改源数据目录且无前置校验/安全回退备份的路径，立即停止重构保护逻辑。
- 孤儿原图清理在 24h 宽限期内误删任何待核对草稿或刚上传的凭证原图，立即停止修复。
- 同一项检查在尝试修复两次后依然失败。

## 维护备注（Maintenance notes）

- `backup-data.mjs` 备份出的 `agentmeal.db` 含 `system_secrets` / `user_secrets` 密文表，但不含 `AGENTMEAL_SECRETS_MASTER_KEY`；运维文档中须明确提醒部署者将主密钥与备份包分开保管。
- 如旧版 v0.4.0 中存在不同用户使用了重复 `id`（极小概率 UUID 碰撞）或非法日期格式，迁移脚本须显式规范化并在异常时中止报错，绝不静默丢行。
