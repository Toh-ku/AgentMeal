# AGENTS.md

面向所有开发者与 Coding Agent 的工程与协作规范。

## 1. 技术栈与目录边界

- **环境**：Node.js >= 22 LTS、pnpm workspace、TypeScript 5.x（`strict: true`）。
- **结构**：`packages/protocol`（共享 Zod 契约与错误码，零内部依赖）· `packages/core`（纯领域逻辑与异步端口，禁引 UI/HTTP/DB/MQ/S3/Pi SDK）· `packages/adapters`（9 个同级子适配器，互不直接导入）· `apps/server` / `apps/llm-gateway` / `apps/worker-*` / `apps/cron` / `apps/web`（仅通过 HTTP/SSE 通信）· `tests/`（E2E 与夹具）· `docs/`。
- 所有边界由 `pnpm check:deps` 自动强制校验，严禁引入 `packages/fakes`。

## 2. 文档先行与 ADR 规范

动手改动前先查阅权威文档：[系统规范（SPEC）](docs/SPEC.md) · [文档总览](docs/README.md) · [ADR 索引](docs/adr/README.md) · [Plans 总表](docs/plans/README.md)。

- **ADR 触发条件**：凡涉及 2 个及以上合理方案且影响后续维护或用户体验的权衡，编码前须先起草 `Proposed` ADR（复制 [docs/adr/TEMPLATE.md](docs/adr/TEMPLATE.md) 并登记至 [docs/adr/README.md](docs/adr/README.md)），经确认转 `Accepted` 后再实施；禁止把架构权衡伪装成小 Bug 顺手改代码。
- **不可变原则**：`Accepted` ADR 正文不改；变更或推翻旧决策时新增 ADR 并将旧决策标记 `Superseded by NNNN`。

## 3. 左移、代码与安全规范

- **设计/检查/测试/安全左移**：编码前明确契约边界；充分利用严格类型、Zod 校验与 `pnpm check` 前置拦截；修 Bug 同步补回归单测；安全约束内建于 RLS、脱敏器、SSRF 守卫与确认门禁。
- **代码风格**：禁止无说明 `any`、`!` 与强转；跨边界输入统一 Zod 校验；类型/组件 `PascalCase`、变量/函数 `camelCase`、常量 `UPPER_SNAKE_CASE`、数据库 `snake_case`、文件 `kebab-case`（React 组件可用 `PascalCase`）；禁止静默吞异常，按 Fail-safe 返回明确错误码。
- **安全红线**：严禁在代码、日志、测试夹具或 Git 历史中泄露真实密钥、Token、密码或用户隐私；不得绕过租户隔离、鉴权与 `PendingAction` / `IntakeDraft` 人工确认门禁。
- **文档约定**：简体中文，每篇单 H1，站内使用相对路径链接，注释写清「为什么」。

## 4. 验证与 Git 协作

- **校验命令**：`pnpm check:docs` · `pnpm check:deps` · `pnpm typecheck` · `pnpm test` · `pnpm eval:receipt-pipeline` · `pnpm build` · `pnpm test:e2e:web` · `pnpm check`（一键文档/依赖/类型/测试）。仅宣称实际运行并通过的结果。
- **Git 纪律**：遵循 Conventional Commits（`<type>(<scope>): <english summary>`，小步原子提交）；禁提交 `node_modules/`、`dist/`、`.env` 与测试产物；禁止 `git reset --hard`、`git push --force`、`--no-verify`。PR 按 `.github/pull_request_template.md` 填写，契约与行为变更同提交更新文档与测试。
