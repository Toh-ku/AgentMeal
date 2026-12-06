# Plan 005: 补齐原图清理、轮转脱敏日志、离线夹具与完整发布文档（完成 M3）

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 [README.md](README.md) 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：** `git diff --stat ff75774..HEAD -- docs/spec/ packages/protocol/ packages/core/ packages/adapters/ apps/server/ apps/web/ README.md`。
> 如果核心契约、存储接口或服务端启动入口在本计划起草后发生破坏性变更，立即 **STOP**。

## 基本信息

- 里程碑：M3（本计划完成后达到 v1 发布就绪退出标准）
- 规模：M
- 风险：LOW
- 依赖：[Plan 004](004-lan-auth-q03-calibration-and-web-e2e.md)（DONE）
- 规划基准：`ff75774`, 2026-12-06

## 为什么做这件事

M0–M2 已完成全部核心功能、安全红线、DeepSeek 真机联调、Web 前端、`--lan` 口令鉴权与 Playwright 浏览器 E2E 闭环，但要达到 [04-delivery.md](../spec/04-delivery.md) 的 **M3（发布就绪）** 与 [03-security.md](../spec/03-security.md) 的运维安全要求，还需补齐四块生产可用能力：

1. **小票原图隐私清理闭环：** 实现 [03-security.md](../spec/03-security.md) 第 1 节要求的「`IntakeDraft` 确认后一键或按策略清理原图文件」，在删除磁盘图片的同时保留已入库的食材与草稿审计追溯。
2. **可观测性脱敏轮转日志：** 将当前无上限追加的 `server.log` 升级为符合 [03-security.md](../spec/03-security.md) 第 4 节的 **单文件 10MB、最多保留 5 份** 轮转日志，并验证全路径脱敏。
3. **离线脱敏回归夹具套件：** 按 [04-delivery.md](../spec/04-delivery.md) 第 3 节沉淀覆盖商超称重小票、生鲜 App 订单截图、过敏原条目与异常 VLM 输出的离线夹具，保证无外网环境也能稳定回归。
4. **一键本地启动与完整 `README.md`：** 补齐一键构建启动脚本、本地数据备份/恢复指南与 5 分钟快速开始文档，并在干净数据目录按 `README.md` 实测跑通。

## 当前状态

- `main`（`ff75774`，PR #3）已合并 M0–M2 全部产出：22 个 Vitest 测试文件（55 条用例）与 2 条 Playwright 浏览器 E2E 全绿，4 个未决问题（`Q01–Q04`）全部 `Closed`。
- [local-image-store.ts](../../packages/adapters/src/storage/local-image-store.ts) 已实现 `purgeImage(relativePath)`，数据库表 `receipt_images` 已有 `purged_at` 列，但核心服务、HTTP API 与 Web 设置页尚未接通原图统计与清理闭环。
- [apps/server/src/app.ts](../../apps/server/src/app.ts) 当前的 `FileAndConsoleLogSink` 仅使用 `fs.appendFileSync`，尚未实现 10MB × 5 份轮转。
- [README.md](../../README.md) 仍停留在 M0 阶段描述，缺少安装、构建、启动、`--lan` 模式、备份恢复与原图清理操作指南。

## 范围边界

**范围内（In scope）：**

- 扩展 `IntakeDraftRepository`、`IntakeService`、`packages/protocol`、`apps/server` 与 `apps/web` 设置页，实现小票原图存储统计与一键/按天数策略清理（含契约测试与 E2E 测试）；
- 在 `apps/server/src/rotating-log-sink.ts` 实现 10MB × 5 份脱敏 JSONL 轮转日志并替换 `app.ts` 内联日志类，补充单测验证轮转上限与脱敏；
- 在 `packages/fakes` 扩充脱敏商超小票、生鲜 App 订单截图、含过敏原与异常格式离线夹具，新增 `tests/e2e/offline-fixtures.test.ts` 回归测试；
- 在根 `package.json` 补齐 `build`、`start`、`start:lan`、`verify:all` 脚本，编写完整 [README.md](../../README.md)（含 5 分钟快速开始、数据目录备份恢复与原图隐私清理说明），同步更新 [04-delivery.md](../spec/04-delivery.md) E2E 场景表，并在干净临时目录完成 5 分钟端到端实测。

**范围外（Out of scope）：**

- Docker 容器镜像发布、桌面 Electron 打包或云端多租户部署；
- 自动定时后台 cron 调度器（按策略清理以 API/启动参数或手动一键触发为主，保持单进程轻量）。

## 常用命令

```powershell
# 依赖检查、全工作区严格类型检查与 Vitest 测试
node scripts/check-deps.mjs
node scripts/typecheck-all.mjs
.\node_modules\.bin\vitest run

# 一键构建前端并运行 Playwright 浏览器 E2E
.\apps\web\node_modules\.bin\vite build apps/web
.\node_modules\.bin\playwright test
```

## 实施步骤

### Step 1: 打通小票原图统计与一键/策略隐私清理闭环

1. 在 [packages/protocol/src/api.ts](../../packages/protocol/src/api.ts) 新增 `ReceiptStorageStatsSchema`（`{ unpurgedCount, unpurgedBytes, purgedCount }`）、`PurgeReceiptsInputSchema`（`{ olderThanDays?: number, includeFailed?: boolean }`）与 `PurgeReceiptsOutputSchema`（`{ purgedCount, freedBytes, remainingCount }`）。
2. 扩展 `IntakeDraftRepository` 端口（[packages/core/src/ports/index.ts](../../packages/core/src/ports/index.ts)）、SQLite 实现（`packages/adapters/src/sqlite/`）与内存 Fake（[packages/fakes/src/index.ts](../../packages/fakes/src/index.ts)）：新增 `listReceiptImages()` 与 `markReceiptImagePurged(id, purgedAt)`，并同步更新 `packages/adapters/test/repository-contract.test.ts`。
3. 在 [IntakeService](../../packages/core/src/intake/intake-service.ts) 新增 `getReceiptStorageStats()` 与 `purgeReceiptImages(input)`：仅清理关联草稿已 `confirmed`（及可选 `failed` / `cancelled`）的原图，**绝不误删仍处于 `pending_review` 的草稿原图**；调用 `imageStore.purgeImage` 删除本地磁盘文件后更新 `purged_at` 并写入 `receipt_images.purged` 脱敏审计事件。
4. 在 [apps/server/src/app.ts](../../apps/server/src/app.ts) 暴露 `GET /api/v1/privacy/receipts` 与 `POST /api/v1/privacy/receipts/purge`（受 `--lan` 鉴权中间件保护）；在 [apps/web/src/lib/api.ts](../../apps/web/src/lib/api.ts) 与 [ProfileSettingsView.tsx](../../apps/web/src/views/ProfileSettingsView.tsx) 增加「隐私与原图清理」卡片与一键清理按钮。
5. 在 `tests/e2e/intake-draft.test.ts` 补充 `E2E-RECEIPT-PURGE` 端到端测试（验证未确认草稿原图受保护、已确认草稿原图文件被真实删除且重复清理幂等）。

**Verify:** `.\node_modules\.bin\vitest run packages/adapters/test/repository-contract.test.ts packages/core/test/intake.test.ts tests/e2e/intake-draft.test.ts`、`node scripts/typecheck-all.mjs` 与 `.\apps\web\node_modules\.bin\vite build apps/web` → 全部通过。

### Step 2: 实现 10MB × 5 份可观测性脱敏轮转日志

1. 创建 `apps/server/src/rotating-log-sink.ts` 实现 `RotatingFileLogSink`（实现 `LogSink` 接口）：
   - 默认 `maxFileBytes = 10 * 1024 * 1024`（10MB）、`maxFiles = 5`（保留 `server.log` + `server.log.1`..`server.log.5`）；
   - 写入前强制调用 `redact()` 脱敏并输出结构化 JSONL；写入前检查当前文件大小，超限时依次轮转并清理超出 `maxFiles` 的最旧归档。
2. 在 [apps/server/src/app.ts](../../apps/server/src/app.ts) 用 `RotatingFileLogSink` 替换原有内联 `FileAndConsoleLogSink`。
3. 新增 `apps/server/test/rotating-log-sink.test.ts`：使用小阈值（如 256 bytes）验证文件准确轮转、归档数量严格不超过 `maxFiles`，以及日志中的 API Key / Bearer Token / 手机号均被替换为 `«redacted»`。

**Verify:** `.\node_modules\.bin\vitest run apps/server/test/rotating-log-sink.test.ts tests/e2e/redaction-boundary.test.ts` 与 `node scripts/typecheck-all.mjs` → 全部通过。

### Step 3: 沉淀离线脱敏回归夹具套件与离线回归测试

1. 新增 `packages/fakes/src/receipt-fixtures.ts`（并在 `packages/fakes/src/index.ts` 导出）：收录 4 组完全脱敏的离线回归夹具：
   - 商超称重小票（生鲜蔬菜/肉蛋/非食品袋/故意带入脱敏验证用伪手机号与收货地址文本）；
   - 生鲜/买菜 App 订单截图（冷藏/冷冻/常温混合与组合包装）；
   - 含常见过敏原食材小票（用于配合过敏原拦截回归）；
   - 脏数据/边界模型返回夹具（字符串数量、空日期、未知存储位置回退、非食品默认不勾选）。
2. 新增 `tests/e2e/offline-fixtures.test.ts`（`E2E-OFFLINE-FIXTURES`）：离线驱动全部夹具跑通 `IntakeService`、校验 Schema 容错与脱敏清洗（确保伪手机号与地址不会原样落入库存名称或审计日志），并验证过敏原组合拦截。

**Verify:** `.\node_modules\.bin\vitest run tests/e2e/offline-fixtures.test.ts` 与 `node scripts/typecheck-all.mjs` → 全部通过。

### Step 4: 一键构建启动脚本、完整 `README.md` 与干净环境 5 分钟端到端实测

1. 在根 [package.json](../../package.json) 补齐一键脚本：`build`（构建 `apps/web/dist`）、`start`（调用轻量启动脚本 `scripts/start-local.mjs`：若未构建前端则自动先构建，再单进程启动 `apps/server`，并透传 `--lan` 参数）、`start:lan`、`verify:all`。
2. 重写 [README.md](../../README.md)：
   - 项目定位、核心架构亮点与当前发布状态（v0.1.0）；
   - **5 分钟快速开始**（前置条件、安装依赖、配置 DeepSeek API Key、一键启动、桌面/手机浏览器与 `--lan` 局域网口令模式）；
   - **本地数据、备份恢复与原图隐私清理指南**（说明 `<DATA_DIR>` 目录结构、冷备/恢复步骤、`POST /api/v1/privacy/receipts/purge` 与前端一键清理入口）；
   - 开发与全量验证命令表、文档导航。
3. 同步更新 [04-delivery.md](../spec/04-delivery.md) 的 E2E 场景表（新增 `E2E-RECEIPT-PURGE` 与 `E2E-OFFLINE-FIXTURES`）。
4. 干净环境实测：使用全新的临时 `AGENTMEAL_DATA_DIR` 按 `README.md` 的一键启动路径拉起服务，实测健康检查、首页静态托管、原图清理接口均正常返回，并跑通全量检查（`check-deps`、`typecheck-all`、`vitest run`、`vite build`、`playwright test`），随后在 [README.md](README.md) 更新 Plan 005 状态为 `DONE`。

**Verify:** `node scripts/check-deps.mjs`、`node scripts/typecheck-all.mjs`、`.\node_modules\.bin\vitest run`、`.\apps\web\node_modules\.bin\vite build apps/web`、`.\node_modules\.bin\playwright test` 及干净目录一键启动探活 → 全部通过。

## 测试计划

- **单元测试 / 契约测试：**
  - `packages/adapters/test/repository-contract.test.ts`（新增 `listReceiptImages` / `markReceiptImagePurged` 契约用例）
  - `apps/server/test/rotating-log-sink.test.ts`（10MB×5 轮转上限与强制脱敏）
- **E2E 测试：**
  - `tests/e2e/intake-draft.test.ts`（新增 `E2E-RECEIPT-PURGE`）
  - `tests/e2e/offline-fixtures.test.ts`（新增 `E2E-OFFLINE-FIXTURES`）
  - 既有全部 22 个 Vitest 测试文件（55 条用例）+ 2 条 Playwright 浏览器 E2E 持续全绿

## 完成标准（Done criteria）

- [ ] 原图清理闭环（后端 API + 前端「隐私与原图清理」卡片 + `E2E-RECEIPT-PURGE`）全部通过
- [ ] 10MB × 5 份轮转脱敏日志替换上线并通过 `rotating-log-sink.test.ts` 验证
- [ ] 离线回归夹具套件与 `E2E-OFFLINE-FIXTURES` 全部通过且零隐私泄露
- [ ] 根 `package.json` 一键构建启动脚本与完整 `README.md`（含 5 分钟快速开始与备份/清理指南）就绪，并在干净临时目录完成端到端启动实测
- [ ] `check-deps`、`typecheck-all`、`vitest run`、`vite build`、`playwright test` 全部实际运行通过，且已更新 [04-delivery.md](../spec/04-delivery.md) 与 [README.md](README.md)（Plan 005 状态 `DONE`）

## STOP 条件

- 原图清理操作导致已入库 `InventoryItem` 或草稿记录的外键约束冲突（`receipt_images` 记录只更新 `purged_at`，绝不 `DELETE` 破坏外键引用）。
- 同一项检查在尝试修复两次后依然失败。

## 维护备注（Maintenance notes）

- 为保证历史草稿与审计追溯完整性，原图清理采用「物理删除磁盘文件 + 更新 `receipt_images.purged_at` 时间戳」策略，保留元数据与 `sha256` 以便重复小票检测与外键完整性。
- Plan 005 完成后即达成 v1 全部里程碑（M0–M3）发布就绪目标。
