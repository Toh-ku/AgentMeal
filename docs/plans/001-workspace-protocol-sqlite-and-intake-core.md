# Plan 001: 搭建 Monorepo 骨架、共享契约、SQLite 存储与小票草稿入库闭环

> **执行者须知：** 严格按步骤顺序执行本计划。每完成一步都必须运行对应的 **Verify** 命令并比对预期结果。一旦触发任何 **STOP 条件**，立即停下并向维护者汇报，不要擅自发挥。全部完成后，在 [README.md](README.md) 更新本计划状态。

> **漂移检查（Drift check，执行前必跑）：** `git diff --stat 785d2ee..HEAD -- docs/spec/ docs/adr/`。
> 如果基线规范或已接受 ADR 在本计划起草后发生破坏性变更导致下方「当前状态」失效，立即 **STOP**。

## 基本信息

- 里程碑：M1
- 规模：M
- 风险：MEDIUM
- 依赖：M0 基线 `0.1.0` 已冻结；执行 Step 1 时需实测并关闭 [open-questions.md](../spec/open-questions.md) `Q01`
- 规划基准：`785d2ee`, 2026-12-06

## 为什么做这件事

完成后，仓库将拥有可构建、可严格类型检查、可自动化测试的 TypeScript Monorepo 骨架，以及第一条完整端到端业务闭环：**上传小票/订单截图 → VLM 解析生成 `IntakeDraft` → 用户微调并幂等确认按购买批次写入本地 SQLite `InventoryItem` → 库存 CRUD、画像管理与密钥脱敏边界全链路验证通过**。这为 Plan 002 接入 Pi SDK（`@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`）与 DeepSeek 对话推荐闭环打好稳固的契约与数据底座。

本计划实现 [02-architecture.md](../spec/02-architecture.md)（第 1–5 节）、[03-security.md](../spec/03-security.md)（第 1–4 节）、[04-delivery.md](../spec/04-delivery.md)（M1 前半段 E2E 场景）以及 [ADR 0002](../adr/0002-local-first-web-and-ts-monorepo.md) 与 [ADR 0003](../adr/0003-vlm-draft-confirm-ingestion.md)。

## 当前状态

- 仓库位于 `docs/m0-baseline-draft` 分支，基线 `0.1.0` 已冻结，ADR `0001–0005` 状态均为 `Accepted`。
- 本机已确认 Node.js 版本为 `v24.20.0`（满足 Node.js >= 22 LTS 约束）。
- 仓库尚无 `package.json`、`pnpm-workspace.yaml`、`tsconfig.json`、`packages/*`、`apps/*` 与自动化测试配置。

## 范围边界

**范围内（In scope）：**

- 初始化 pnpm workspace、根 `tsconfig.base.json`（`strict: true`）、Vitest 测试框架与基础代码/类型检查脚本；
- 实测 Windows + Node v24.20.0 环境下 `node:sqlite` 与 `better-sqlite3` 表现，确定驱动选型并附证据关闭 `Q01`；
- 创建 `packages/protocol`：定义全部核心实体、Tool 契约、HTTP API 契约与错误码 Zod Schema；
- 创建 `packages/core`：实现统一脱敏器（`security/redact`）、抽象 Repository / `ImageStore` / `ModelProvider` 接口、库存服务（含临期计算与按批次入库）、画像服务、小票草稿入库服务（SHA-256 去重、Schema 校验、失败降级、幂等确认）；
- 创建 `packages/adapters`（SQLite 迁移与 Repository、本地路径安全 `ImageStore`、独立 `secrets.json` 密钥存储）与 `packages/fakes`（内存 Repository、确定性 `FakeModelProvider` 与脱敏小票夹具）；
- 创建 `apps/server`（Hono 或轻量 Node HTTP 服务，托管 `/api/v1/intake-drafts/*`、`/api/v1/inventory`、`/api/v1/profile`、`/api/v1/settings/provider`）；
- 落地单元测试、Repository 契约测试与 4 个 M1 E2E 场景（`E2E-INTAKE-DRAFT`、`E2E-INTAKE-IDEMPOTENCY`、`E2E-INTAKE-FAILSAFE`、`E2E-REDACTION-BOUNDARY`）。

**范围外（Out of scope）：**

- Pi SDK（`pi-agent-core` / `pi-ai`）集成、DeepSeek 真实 HTTP 调用、四层上下文引擎与 SSE 对话接口（留待 Plan 002）；
- `apps/web` 前端界面（留待 M2）；
- 局域网 `--lan` 模式鉴权中间件（留待 M2）。

## 常用命令

```powershell
# 安装依赖（Windows 下安装/变更 pnpm 依赖注意权限环境）
pnpm install

# 全仓库严格类型检查
pnpm run typecheck

# 运行全量单元测试、契约测试与 E2E 测试
pnpm test
```

## 实施步骤

### Step 1: 实测 SQLite 驱动（关闭 `Q01`）并初始化 pnpm Monorepo 骨架

1. 在本机 Node `v24.20.0` 下快速验证内置 `node:sqlite`（`DatabaseSync`：WAL 模式、外键约束、事务回滚、参数化查询与 Vitest 兼容）；若存在阻塞性缺陷再评估 `better-sqlite3`，并将实测命令与结论写入 [open-questions.md](../spec/open-questions.md) 关闭 `Q01`。
2. 创建根 `package.json`、`pnpm-workspace.yaml`、`tsconfig.base.json`（`strict: true`、`noUncheckedIndexedAccess: true`、`exactOptionalPropertyTypes: false`）、`vitest.config.ts`，以及 `packages/protocol`、`packages/core`、`packages/adapters`、`packages/fakes`、`apps/server` 的最小 `package.json` 与 `tsconfig.json`。
3. 配置依赖方向边界校验（确保 `protocol` 零内部依赖，`core` 仅依赖 `protocol`）。

**Verify:** `pnpm run typecheck` → 退出码 `0`，所有工作区包正常解析无报错。

### Step 2: 实现 `packages/protocol` 全量共享契约

按 [glossary.md](../spec/glossary.md)、[02-architecture.md](../spec/02-architecture.md) 与 [05-agent-context.md](../spec/05-agent-context.md) 定义并导出 Zod Schema 与 TypeScript 类型：
- 领域实体：`InventoryItem`、`ReceiptImage`、`IntakeDraft`、`IntakeDraftItem`、`UserProfile`、`MealLog`、`Conversation`、`WorkingContext`、`ContextSummary`、`PendingAction`、`AuditEvent`；
- Provider 配置契约：支持 `chatModel` 与 `visionModel` 独立指定（默认预设 DeepSeek OpenAI-compatible 协议）及返回给前端的脱敏视图 `ProviderSettingsView`；
- 统一错误信封 `ApiErrorSchema`（`{ error: { code, message, retryable, details? } }`）及第 3 节 8 个 Agent Tool 的入参/出参 Schema（供 Plan 002 直接消费）。

**Verify:** `pnpm --filter @agent-meal/protocol run typecheck` 与契约 Schema 单元测试 → 全部通过。

### Step 3: 实现 `packages/core` 脱敏器、库存服务、画像服务与小票入库流

1. 实现 `packages/core/src/security/redact.ts`：递归脱敏敏感键名（`KEY`/`TOKEN`/`SECRET`/`PASSWORD`/`AUTHORIZATION`/`PHONE`/`ADDRESS`）与已知密钥前缀（`sk-`、`AIza`、`Bearer `），替换为 `«redacted»`。
2. 定义 `packages/core/src/ports/` 抽象接口：`DatabaseUnitOfWork` / Repositories、`ImageStore`、`SecretStore`、`VisionIntakeProvider`、`Clock`、`IdGenerator`。
3. 实现 `InventoryService`（CRUD、临期天数计算、库存下限防负钳制）、`ProfileService`（过敏原变更写 `AuditEvent`）与 `IntakeService`：
   - 计算原图 SHA-256 提示疑似重复；
   - 调用 `VisionIntakeProvider.extractReceipt()` 并经 Zod 严格校验；超时/非法结构标记草稿 `failed` 且库存零变更；
   - `confirmDraft()` 在单事务中按**购买批次独立新增** `InventoryItem`、更新草稿为 `confirmed`、写 `AuditEvent`，重复确认严格幂等。

**Verify:** `pnpm --filter @agent-meal/core test` → 脱敏、临期计算、草稿校验失败降级、按批次入库与幂等单元测试全部通过。

### Step 4: 实现 `packages/adapters`（SQLite + ImageStore + SecretStore）与 `packages/fakes`

1. 编写版本化 SQLite 迁移脚本 `0001_initial_schema.sql`，覆盖 [02-architecture.md](../spec/02-architecture.md) 列出的全部 12 张核心表（启用 `PRAGMA journal_mode = WAL` 与 `PRAGMA foreign_keys = ON`）。
2. 实现 SQLite Repository 适配器、路径归一化防目录穿越的本地 `LocalImageStore`（仅允许 `.jpg`/`.png`/`.webp` 且校验魔数与 10MB 上限）、独立 `<DATA_DIR>/secrets.json` 密钥适配器。
3. 实现 `packages/fakes`：内存 Repository、确定性 `FakeVisionIntakeProvider` 与脱敏超市小票/生鲜 App 订单夹具。
4. 为内存 Fake 与真实临时文件 SQLite 运行同一套 Repository 契约测试套件。

**Verify:** `pnpm --filter @agent-meal/adapters test` → SQLite 迁移、契约测试与路径越界安全测试全部通过。

### Step 5: 搭建 `apps/server` 组装根与首批 API 路由 + 跑通 4 个 M1 E2E 场景

1. 在 `apps/server` 组装核心服务与适配器，提供 `/api/v1/health`、`/api/v1/intake-drafts/from-image`、`/api/v1/intake-drafts/:id`、`/api/v1/intake-drafts/:id/confirm`、`/api/v1/inventory`（CRUD）、`/api/v1/profile` 与 `/api/v1/settings/provider`（仅返回脱敏掩码）。
2. 默认监听 `127.0.0.1`，所有请求经 Zod 校验，所有异常统一映射为 `ApiErrorSchema` 且日志强制经 `redact()` 脱敏。
3. 落地并运行 4 个自动化 E2E 测试（真实 `apps/server` + 真实临时 SQLite + `FakeVisionIntakeProvider`）：
   - `E2E-INTAKE-DRAFT`
   - `E2E-INTAKE-IDEMPOTENCY`
   - `E2E-INTAKE-FAILSAFE`
   - `E2E-REDACTION-BOUNDARY`
4. 更新 [04-delivery.md](../spec/04-delivery.md) E2E 场景表中的真实测试文件路径与 [README.md](README.md) 计划状态。

**Verify:** `pnpm run typecheck` 与 `pnpm test` → 全量静态检查、单元测试、契约测试与 4 个 E2E 场景 100% 通过。

## 测试计划

- **单元测试：**
  - `packages/core/test/redact.test.ts`（密钥、Bearer Token、手机号/地址脱敏）
  - `packages/core/test/inventory.test.ts`（临期计算、负数钳制、按批次独立入库）
  - `packages/core/test/intake.test.ts`（SHA-256 去重提示、非食品过滤、非法 VLM 输出降级）
  - `packages/adapters/test/image-store.test.ts`（魔数校验、体积超限拒绝、目录穿越拦截）
- **契约测试：**
  - `packages/adapters/test/repository-contract.test.ts`（同一套件同时验证内存 Fake 与真实 SQLite）
- **E2E 测试（对应 `docs/spec/04-delivery.md`）：**
  - `tests/e2e/intake-draft.test.ts`（覆盖 `E2E-INTAKE-DRAFT`、`E2E-INTAKE-IDEMPOTENCY`、`E2E-INTAKE-FAILSAFE`）
  - `tests/e2e/redaction-boundary.test.ts`（覆盖 `E2E-REDACTION-BOUNDARY`）

## 完成标准（Done criteria）

- [x] 仓库 `pnpm run typecheck` 与 `pnpm test` 均实际运行并通过
- [x] `Q01` 已附 Windows + Node v24.20.0 实测证据在 [open-questions.md](../spec/open-questions.md) 中关闭
- [x] [04-delivery.md](../spec/04-delivery.md) 中对应 4 条 E2E 场景的测试路径已更新为真实路径
- [x] 已在 [README.md](README.md) 将本计划状态更新为 `DONE`

## STOP 条件

- 发现 `docs/spec/` 中记录的某项事实与实际情况不符（先记录到 [open-questions.md](../spec/open-questions.md) 并停下汇报）。
- Node v24 内置 `node:sqlite` 与 `better-sqlite3` 在当前 Windows 环境均无法正常构建或运行测试。
- 某个步骤被迫修改已冻结的基线铁律或 `packages/protocol` 核心语义（需先提议新 ADR）。
- 同一项检查在尝试修复两次后依然失败。

## 维护备注（Maintenance notes）

- Windows 环境下若 `pnpm install` 触发沙箱目录权限限制，按环境约定在获得许可后执行依赖安装，其余 `pnpm run` / `pnpm test` 保持常规执行。
- **执行结论（2026-12-06）：**
  - `Q01` 选定 Node 内置 `node:sqlite`（`DatabaseSync`）+ 原生版本化迁移 `0001_initial_schema`（12 张核心表），零原生编译依赖；
  - Windows pnpm 环境下 `vitest.config.ts` 启用 `resolve.preserveSymlinks: true` 解决符号链接 `realpath` 权限问题；
  - 本计划完成后，紧接着编写 Plan 002：验证 `Q02`（Pi SDK 导出与 DeepSeek 对话/视觉模型兼容），落地四层上下文引擎、`packages/adapters/pi` 与 `PendingAction` 门禁闭环。
