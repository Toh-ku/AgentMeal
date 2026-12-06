# ADR 0002: 采用本地优先 Web 应用形态与 TypeScript 全栈 Monorepo + SQLite

- 状态：Superseded by 0006
- 日期：2026-12-06
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[docs/spec/01-product.md](../spec/01-product.md)、[docs/spec/02-architecture.md](../spec/02-architecture.md)、[ADR 0006](0006-single-process-tenant-per-directory-multi-user.md)

## 背景（Context）

AgentMeal v1 面向单人或单家庭日常买菜、拍小票与决定三餐的场景，同时需要：
1. 便捷的图片上传体验（手机拍小票/截订单图、电脑浏览器查看与管理库存）；
2. 清晰的富交互界面（草稿勾选微调、Tool 调用过程透明展示、工作记忆约束标签、待确认动作卡片）；
3. 低部署成本、高隐私性（个人饮食与小票数据默认留在本地）；
4. 前后端共享严格一致的协议契约（API Schema、Tool 定义、SSE 事件与错误码）。

## 决策（Decision）

- **产品形态：** v1 采用**本地优先（Local-first）的响应式 Web 应用**。后端单进程运行（`apps/server`），默认监听 `127.0.0.1`，并支持显式开启带口令鉴权的局域网模式以便同 Wi-Fi 手机浏览器直接拍照上传。
- **技术栈：** 采用 **TypeScript 全栈 Monorepo**（Node.js >= 22 LTS、pnpm workspace、`strict: true`）：
  - `packages/protocol`：基于 Zod 的共享类型、API 与 Tool 契约（零内部业务依赖）；
  - `packages/core`：纯领域逻辑、上下文管理与 Agent 编排引擎；
  - `packages/adapters`：SQLite 存储、本地文件存储与可插拔 `ModelProvider` 适配器；
  - `packages/fakes`：确定性测试替身与脱敏夹具；
  - `apps/server` + `apps/web`：轻量 HTTP/SSE 服务与 React 响应式前端。
- **主存储：** 使用本地嵌入式 **SQLite**（WAL 模式 + 版本化迁移脚本），零外部数据库运维负担，单文件易于备份。

## 备选方案（Alternatives）

- **IM 聊天机器人（Telegram / 微信 / 飞书）：** 发图与聊天入口极轻量，但无法良好承载「小票草稿逐条编辑勾选」「库存临期卡片视图」「工作记忆标签清理」等结构化交互，且易受第三方平台接口与审核限制。
- **Python 后端（FastAPI）+ TypeScript 前端：** Python 生态在 AI 编排上成熟，但前后端跨语言会导致契约 Schema、Tool 类型与 SSE 事件类型需要双份维护或引入额外代码生成链路，增加初期复杂度。
- **多用户云端 SaaS + PostgreSQL：** 引入账号鉴权、对象存储、隐私合规与服务器托管成本，显著拖慢 v1 核心闭环验证速度。

## 后果（Consequences）

- **正面收益：** 前后端与核心层共享同一套 TypeScript + Zod 契约，大幅降低协议漂移风险；本地 SQLite 让开发、测试与单机使用零依赖启动；所有核心逻辑可在不启动浏览器与外部网络的情况下进行高速自动化 E2E 测试。
- **代价与约束：** 手机端无法像原生 App 那样离网使用，需要与本地服务处于同一局域网（或由用户自行配置私密隧道）；SQLite 在未来若拓展为多租户云端版时需要通过 `Repository` 适配器替换为服务端数据库。
