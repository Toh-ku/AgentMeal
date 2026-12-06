# AGENTS.md

面向所有修改本仓库的 Coding Agent 与人类协作者的工作守则。

## 1. 不可妥协红线

以下规则保护用户的数据、系统安全与团队信任，任何情况下不得绕过。

1. **安全失败（Fail-safe）。** 遇到错误、超时、解析失败或不确定状态时，必须走安全降级或交由人工处理，绝不静默放行高风险操作。
2. **严禁泄露密钥与敏感信息。** 日志、数据库、测试夹具（fixtures）、Prompt、截图及 Git 历史中绝不写入真实密钥、Token 或用户隐私（如小票中的手机号、地址、支付信息）；统一经过脱敏工具处理。
3. **核心契约同步演进。** `packages/protocol` 属于系统契约，任何改动必须在同一次提交中同步更新规范、所有实现方、调用方与测试。
4. **尊重开源许可证。** 借鉴外部项目设计时登记到 `docs/references.md`，绝不直接复制许可证不兼容的代码。
5. **Git 安全纪律。** 默认按逻辑边界做小步原子提交（单人维护期经维护者明确指示可直接在 `main` 提交，多人协作或大型高风险改造优先使用特性分支 + PR）；任何情况下禁止使用 `git reset --hard`、`git push --force` 或 `--no-verify`。
6. **饮食安全与写操作确认门禁。** 小票/截图识别结果必须先落为 `IntakeDraft` 经用户确认后再入库；Agent 发起的库存扣减、餐食记录与用户画像变更必须落为 `PendingAction` 经用户确认后执行；核心层对已知过敏原（`UserProfile.allergens`）执行确定性校验拦截，严禁静默放行。

## 2. 默认约定

除非维护者明确要求例外，否则必须遵守以下约定；若偏离了某条约定，汇报时必须说明偏离了哪一条以及原因。

### 改动前必读

1. `docs/spec/00-baseline.md`，以及本次改动涉及领域的规范页（含 `05-agent-context.md`）。
2. 相关规范页顶部「适用 ADR」中列出的决策记录。
3. 当前正在执行的计划文件（`docs/plans/`，如有）。
4. `docs/spec/glossary.md`（命名任何新类型、数据表、接口、配置项或界面文案前先查术语表）。

### 文档与代码同提交

| 当你修改了 | 必须在同一次提交中同步更新 |
| --- | --- |
| 系统行为或对外契约 | 对应的 `docs/spec/` 规范页与 `packages/protocol` |
| 架构边界、依赖方向或难以逆转的技术选型 | 新增一篇 ADR（`docs/adr/NNNN-*.md`）并更新 `docs/adr/README.md` |
| 用户可见或协议可见的行为 | `docs/spec/04-delivery.md` 中的 E2E 场景表及其对应测试 |
| 某个未决问题背后的已验证事实 | `docs/spec/open-questions.md`（写明结论与验证证据） |
| 实施计划的推进状态 | `docs/plans/README.md` 中对应行的状态 |
| 对外使用方式、安装步骤或项目定位 | `README.md` |

### 代码与验证

- **技术栈与静态检查：** TypeScript 5.x（`strict: true`、禁止无说明 `any` 与静默吞掉异常）、Node.js >= 22 LTS、pnpm workspace；外部模型与 HTTP 输入统一经 Zod Schema 校验。
- **核心架构依赖禁令：** `packages/protocol` 不依赖仓库内任何其他业务模块；`packages/core` 不依赖 Web UI、HTTP 框架、具体 SQLite 驱动或特定厂商模型 SDK，仅通过契约与抽象接口通信；同级适配器互不依赖。
- 优先使用端到端（E2E）测试验证核心业务闭环；对纯逻辑（四层上下文拼装与压缩、过敏原拦截、脱敏、单位标准化、临期计算、边界条件）补充单元测试。
- 针对改动运行对应的检查与测试命令。**没有实际运行过的检查，绝不能宣称通过。**

### 语言与写作风格

- 规范、ADR、计划与 PR 说明使用简洁的简体中文：短句、常用词、事实优先用表格，每页仅一个一级标题（H1），站内跳转使用相对链接。
- 代码标识符遵循 TypeScript 标准命名风格（类型/组件 `PascalCase`、变量/函数 `camelCase`、SQL 列 `snake_case`、文件 `kebab-case`）并与 `docs/spec/glossary.md` 术语表严格一致。
- 回复维护者时使用维护者当前使用的语言。

### 提交规范

- 采用 Conventional Commits：`type(scope): 简洁摘要`，`type` 仅限 `feat`、`fix`、`docs`、`refactor`、`test`、`chore`、`build`、`ci`、`perf`。
- 除极小琐碎改动外，必须写正文说明**为什么**做这次改动。
- 一次提交只包含一个逻辑变更；绝不在 `refactor` 提交中隐藏行为变化。
- 仅在维护者要求或当前计划步骤明确指示时才创建提交。

### Issue 与 Pull Request

- **Issue** 必须使用 `.github/ISSUE_TEMPLATE/` 中的表单（`bug.yml` 或 `feature.yml`），不接受空白 Issue；安全漏洞通过私密渠道报告，严禁公开披露。
- **Issue 标题：** `[Bug] <现象>` 或 `[Feature] <诉求>`；Bug 需注明版本/commit、环境、复现步骤、实际结果、预期结果，并诚实写明未验证部分。
- **PR 标题：** `type(scope): 用户看到的变化`；`fix` 写现象与触发条件，不写内部实现细节。
- **PR 正文：** 严格遵循 `.github/pull_request_template.md`，保留全部小节（不适用填「无」，不要删节）。
- **验证表：** 仅列出实际执行过的命令、真实结果和运行环境；跳过、失败或未运行须如实填写。
- **风险区：** 触及安全边界、核心契约、密钥/日志或不可逆操作时必须勾选，并用一句话说明为何仍然安全。
- 一个 PR 只完成一个逻辑变更，并用 `Closes #N` 或 `Refs #N` 关联对应 Issue。

### 遇到不确定时

- 无法现场核实的事实必须标为 `**(待验证)**` 并说明排查位置，同时按需登记到 `docs/spec/open-questions.md`。
- 执行计划时一旦触发 **STOP 条件**，立即停止并向维护者汇报，不要擅自猜测或临场发挥。

## 3. 仓库地图

| 路径 | 内容 |
| --- | --- |
| `docs/spec/` | 系统做什么及其契约（按编号组织的规范页 `00–05`、术语表与未决问题） |
| `docs/adr/` | 为什么这样设计（架构决策记录与索引） |
| `docs/plans/` | 面向 Agent 的分步可执行实施计划与总状态表 |
| `.github/` | Issue 表单、PR 模板与自动化检查工作流 |
| `packages/protocol` | 共享 Zod Schema、Tool 契约、API 契约与错误码（M1 创建） |
| `packages/core` | 核心领域逻辑、小票入库流、四层上下文引擎与 Agent 编排（M1 创建） |
| `packages/adapters` | SQLite、本地附件存储与基于 Pi SDK（`pi-agent-core` + `pi-ai`）的 Agent 运行时与模型适配器（M1 创建） |
| `packages/fakes` | 确定性测试替身与脱敏夹具（M1 创建） |
| `apps/server` | 本地 HTTP + SSE API 服务与依赖组装根（M1 创建） |
| `apps/web` | 手机与桌面自适应 Web 前端（M2 创建） |

## 4. 维护本文件

保持规则简短、明确且可检验；凡是能用脚本自动检查的规则，都应沉淀为 CI 检查。
