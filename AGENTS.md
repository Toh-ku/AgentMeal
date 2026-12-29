# AGENTS.md

面向本仓库所有人类开发者与 Coding Agent 的通用开发规范。

## 1. 技术栈与目录结构

- **运行环境**：Node.js >= 22 LTS、pnpm workspace、TypeScript 5.x（`strict: true`）。
- **主要目录**：

| 路径 | 说明 |
| --- | --- |
| `packages/protocol` | 共享 Zod Schema、API / Tool 契约与错误码 |
| `packages/core` | 核心领域逻辑与业务编排（纯逻辑，不耦合具体框架或驱动） |
| `packages/adapters` | 外部依赖适配器（PostgreSQL、Redis、Kafka、S3、Webhook、LLM 网关客户端等） |
| `apps/server` | HTTP + SSE API 服务与依赖组装入口 |
| `apps/web` | Web 前端应用（React + Vite + Tailwind CSS） |
| `apps/llm-gateway` | 统一 LLM / VLM 调用网关 |
| `apps/worker-*`、`apps/cron` | 异步消费 Worker 与定时任务服务 |
| `tests/` | 端到端（Playwright / 分布式）测试与夹具 |
| `docs/` | 规范文档（`spec/`）、架构决策（`adr/`）与计划（`plans/`） |

## 2. 文档先行与 ADR 决策规范

动手改动前，必须先查阅对应权威文档（总览见 [docs/README.md](docs/README.md)）：

- **What（规范与契约）**：[基线与规范目录](docs/spec/00-baseline.md) · [产品规范](docs/spec/01-product.md) · [架构规范](docs/spec/02-architecture.md) · [术语表](docs/spec/glossary.md) · [未决问题](docs/spec/open-questions.md)
- **Why（架构决策）**：[ADR 索引](docs/adr/README.md)
- **How（实施计划）**：[Plans 总表](docs/plans/README.md)

不要将 ADR 狭义理解为「立项初期的顶层选型」。凡涉及 2 个及以上合理方案、且影响后续维护或用户体验的权衡取舍，即便最终代码改动不大，只要未来维护者会追问「为什么当年选 A 不选 B」，Agent 必须在编写业务代码前**主动起草一篇 `Proposed` ADR**（复制 [docs/adr/TEMPLATE.md](docs/adr/TEMPLATE.md) 为 `docs/adr/NNNN-kebab-case-slug.md` 并登记至 [docs/adr/README.md](docs/adr/README.md)），经维护者确认转为 `Accepted` 后再拆解 Plan 编码：

- **反模式禁令**：禁止将隐含架构取舍的问题包装成「顺手修个小 Bug」直接改代码；排查缺陷时若发现根因是原有设计假设失效或权衡失衡，应先停下来起草 `Proposed` ADR 对齐决策，再进入计划与实施。
- **不可变原则**：状态为 `Accepted` 的 ADR 除状态行与关联链接外不再修改正文；补充细化或推翻旧决策时，必须新增 ADR 并在新文档中明确引用旧决策，同时将旧 ADR 状态更新为 `Superseded by NNNN`。

## 3. 左移原则（Shift-Left）

将缺陷发现、契约校验、测试验证与安全把关尽可能前置到研发流程的更早阶段，避免把问题留到联调、集成或上线后兜底：

- **设计左移**：编码前先明确需求边界、公共契约（`packages/protocol`）与关键假设，必要时先沉淀规范或 ADR，不带着模糊前提直接实现。
- **静态检查左移**：充分利用 TypeScript 严格类型、判别联合类型、Zod 边界校验与 `pnpm check:deps` / `pnpm check:docs` 静态检查，尽可能让非法状态在编译期或提交前即被拦截。
- **测试左移**：开发与修 Bug 同步补充单元测试与回归用例，优先在本地快速验证纯逻辑与边界条件，再进入集成测试和浏览器 E2E 联调。
- **安全左移**：在数据结构、权限校验、租户隔离、脱敏工具与高风险操作确认门禁等底层机制中内建安全约束，不依赖事后人工审查。

## 4. 代码规范

- **类型安全**：保持 TypeScript 严格模式；避免无说明的 `any`、非空断言（`!`）与类型强转；跨进程、HTTP、外部模型与环境变量输入统一使用 Zod Schema 校验。
- **命名风格**：
  - 类型、接口、类、React 组件：`PascalCase`
  - 变量、函数、方法、属性：`camelCase`
  - 常量：`UPPER_SNAKE_CASE`
  - 数据库表与列名：`snake_case`
  - 文件与目录名：`kebab-case`（React 组件文件可用 `PascalCase`）
- **错误处理**：禁止静默吞掉异常；遇到错误、超时或解析失败时按安全失败（Fail-safe）原则返回明确错误码或走降级路径。
- **清晰与克制**：保持函数与模块职责单一，避免过度抽象和无关改动；新增公共契约或修改既有行为时，同步更新所有调用方与相关文档。
- **文档与注释**：代码注释写清「为什么」而非重复「做什么」；文档使用简洁的简体中文，每篇 Markdown 保持单个一级标题（H1），站内链接使用相对路径。

## 5. 模块依赖边界

由 `pnpm check:deps` 自动校验，开发时须遵守：

- `packages/protocol` 不依赖仓库内其他任何包。
- `packages/core` 不依赖 Web UI、HTTP 框架（如 Hono）、具体数据库/中间件驱动（如 `pg`、`ioredis`、`kafkajs`）或特定厂商模型 SDK，仅依赖契约与抽象接口。
- `packages/adapters` 下同级子适配器之间互不直接引用。
- `apps/web` 仅通过 HTTP / SSE 与后端通信，不直接依赖后端服务或 `packages/core`、`packages/adapters`。

## 6. 安全与隐私

- **严禁泄露敏感信息**：代码、日志、数据库、测试夹具、截图与 Git 历史中不得包含真实密钥、Token、密码或用户隐私数据；输出前做脱敏处理。
- **最小权限与显式确认**：涉及用户数据变更或高风险操作（如库存扣减、记录写入、批量清理）须遵循既定鉴权、租户隔离与用户确认机制，不得绕过校验。
- **开源合规**：引入第三方依赖或参考外部代码时遵守对应开源许可证。

## 7. 测试与验证

- **测试策略**：核心业务闭环用端到端测试覆盖，纯逻辑与边界条件用单元测试覆盖；修复 Bug 时尽量补充对应的回归测试。
- **常用校验命令**：

| 命令 | 作用 |
| --- | --- |
| `pnpm check:docs` | 校验文档结构、索引与相对链接 |
| `pnpm check:deps` | 校验模块依赖边界 |
| `pnpm typecheck` | 全仓库 TypeScript 严格类型检查 |
| `pnpm test` | 运行 Vitest 单元测试 |
| `pnpm build` | 构建前端产物 |
| `pnpm test:e2e:web` | 运行 Playwright 浏览器 E2E 测试 |
| `pnpm check` | 一键运行文档、依赖、类型与单元测试 |

- **如实汇报**：只宣称实际执行并通过的检查结果；未运行、跳过或失败的项必须明确说明。

## 8. Git 与协作规范

- **提交信息（Conventional Commits）**：
  - 格式：`<type>(<scope>): <简短英文摘要>`（摘要使用小写祈使句、不加句号，尽量不超过 72 字符）
  - 常用 `type`：`feat`、`fix`、`docs`、`refactor`、`perf`、`test`、`build`、`ci`、`chore`、`revert`
  - 标题只概括“做了什么”；具体改动、原因和影响写在正文中
  - 破坏性变更使用 `!` 或在正文添加 `BREAKING CHANGE:` 说明
- **提交纪律**：
  - 按逻辑边界做小步原子提交，避免将无关格式化或大范围重构混在同一提交中。
  - 禁止提交 `node_modules/`、`dist/`、测试产物及本地 `.env` 等敏感/构建文件。
  - 禁止使用 `git reset --hard`、`git push --force` 或 `--no-verify`。
- **Pull Request**：
  - PR 标题遵循 Conventional Commits 格式，正文按 `.github/pull_request_template.md` 保留全部小节（不适用项填「无」）。
  - 修改核心契约（`packages/protocol`）、系统行为或架构决策时，在同一次提交/PR 中同步更新对应文档与测试。
