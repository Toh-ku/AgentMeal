# AgentMeal

**拍小票管库存，聊两句定三餐——懂你冰箱和口味的本地优先饮食决策 Agent。**

## 当前状态

**v0.1.0 发布就绪（M0–M3 已完成）：** 已完整打通本地 SQLite 存储、可插拔小票/订单截图 VLM 解析入库、基于 Pi SDK（`@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`）的四层上下文管理与 `PendingAction` 写前确认门禁、手机/桌面自适应 Web 前端、`--lan` 局域网口令模式、原图一键隐私清理与 10MB×5 份脱敏轮转日志。

## 核心能力

- **低摩擦食材入库（草稿确认流）：** 上传超市小票或买菜 App 订单截图，经视觉模型（默认 DeepSeek `deepseek-flash`）提取食材生成 `IntakeDraft`，用户勾选微调后按采购批次幂等入库；解析失败自动安全降级，不脏写库存。
- **四层上下文管理 Agent（非纯问答壳）：**
  - **L1 静态规则与红线：** 过敏原确定性拦截、禁编库存、写前确认；
  - **L2 持久化记忆：** 跨会话记住过敏原、忌口、口味、厨具、人数、常备调料，轻量注入临期 Top-N 与近 5 天餐史；
  - **L3 当餐工作记忆（`WorkingContext`）：** 多轮对话结构化追踪餐次、人数、耗时上限、想吃方向、临时排除与已否决菜品，顶部标签可一键清除；
  - **L4 滚动摘要与按需 Tool 取数：** 超过阈值自动压缩为结构化 `ContextSummary`，库存与餐史由 Agent 通过 8 个 `snake_case` 权限分级 Tool 按需查询。
- **安全可控的状态闭环：** 采纳菜品后，Agent 仅生成 `PendingAction` 待确认卡片，经用户点「确认生效」才事务扣减库存、写入餐史或更新画像。
- **本地优先与隐私边界：** 所有数据仅保存在本机目录；API Key 仅存于隔离密钥文件 `secrets.json`（前端零明文存储与回显）；支持一键清理已确认小票原图。

## 5 分钟快速开始

### 1. 环境要求

- **Node.js >= 22 LTS**（使用内置 `node:sqlite`，无需 C++ 编译环境）
- **pnpm >= 10**

### 2. 安装依赖

```bash
pnpm install
```

### 3. 一键构建并启动（单进程托管 Web + API）

```bash
pnpm start
```

首次运行若检测到 `apps/web/dist` 不存在，会自动执行前端生产构建并启动本地服务：

- 浏览器打开 `http://127.0.0.1:3000`
- 进入 **「画像与设置」→「模型 Provider 设置」** 填写 DeepSeek API Key（默认对话模型 `deepseek-chat`、视觉模型 `deepseek-flash`），或启动前通过环境变量传入：

```bash
# Linux / macOS
export AGENTMEAL_MODEL_API_KEY="sk-your-key"
pnpm start

# Windows PowerShell
$env:AGENTMEAL_MODEL_API_KEY="sk-your-key"
pnpm start
```

### 4. 手机/平板局域网访问（可选 `--lan` 口令模式）

默认仅监听 `127.0.0.1`。如需在家庭局域网内用手机浏览器访问，请使用 `--lan` 模式（强制口令保护，严禁无口令监听 `0.0.0.0`）：

```bash
# 自定义至少 8 位口令（推荐）
AGENTMEAL_LAN_PASSPHRASE="your-strong-passphrase" pnpm start:lan

# 或不传环境变量，启动时自动生成随机口令并仅在终端打印一次
pnpm start:lan
```

手机打开 `http://<本机局域网IP>:3000`，输入口令即可通过 `HttpOnly; SameSite=Strict` 会话 Cookie 解锁使用。

## 本地数据目录、备份与原图清理

默认数据根目录 `<DATA_DIR>` 为 `~/.agent-meal`（可通过环境变量 `AGENTMEAL_DATA_DIR` 自定义）：

| 路径 | 用途 | 备份建议 |
| --- | --- | --- |
| `<DATA_DIR>/agentmeal.db` | SQLite 业务数据库（库存、草稿、画像、餐史、会话、审计） | 定期冷备核心文件 |
| `<DATA_DIR>/secrets.json` | 隔离存储的模型 API Key（权限 `0600`） | 按需加密保管，切勿上传仓库 |
| `<DATA_DIR>/receipts/` | 上传的小票/订单原图（按 `YYYY-MM/<id>.ext` 存放） | 可随时在设置页一键清理 |
| `<DATA_DIR>/logs/server.log*` | 脱敏 JSONL 日志（单文件 10MB，最多保留 5 份轮转） | 无需备份 |

### 备份与恢复

1. **备份：** 停止正在运行的 AgentMeal 进程，复制 `<DATA_DIR>/agentmeal.db`（如存在 `-wal`/`-shm` 一并复制）至安全位置。
2. **恢复：** 停止进程，将备份的 `agentmeal.db` 放回 `<DATA_DIR>/` 后重新运行 `pnpm start`。

### 小票原图隐私清理

小票照片可能包含收货地址、手机号或支付尾号。确认入库后可随时清理磁盘原图，**已入库食材、历史草稿与重复小票校验元数据均不受影响**：

- **Web 界面：** 打开「画像与设置」→ 底部「隐私与小票原图清理」卡片 → 点击 **「一键清理已确认原图」**（处于待核对中的草稿原图自动受保护不被误删）。
- **API 策略清理：** `POST /api/v1/privacy/receipts/purge` 支持 `{ "olderThanDays": 7, "includeFailed": true }` 按天数清理。

## 开发与验证命令

| 命令 | 说明 |
| --- | --- |
| `pnpm dev:server` / `pnpm dev:web` | 前后端分离开发热重载（Vite 自动将 `/api` 代理到 `127.0.0.1:3000`） |
| `pnpm build` | 生产构建前端静态资源至 `apps/web/dist` |
| `pnpm start` | 一键构建（如未构建）并单进程启动（支持 `--rebuild` 强制重编） |
| `pnpm start:lan` | 以 `--lan` 局域网口令保护模式启动 |
| `pnpm check:deps` | 校验 Monorepo 分层依赖边界 |
| `pnpm typecheck` | 全工作区 7 个 TypeScript 工程严格类型检查 |
| `pnpm test` | 运行全部单元、契约与后端/离线夹具 E2E 测试（Vitest） |
| `pnpm test:e2e:web` | 运行 Playwright 确定性浏览器自动化 E2E 测试 |
| `pnpm verify:all` | 串行执行全量静态检查、单测、前端构建与浏览器 E2E |

## 文档导航

| 文档 | 说明 |
| --- | --- |
| [docs/spec/00-baseline.md](docs/spec/00-baseline.md) | 基线版本、冻结默认铁律与规范目录 |
| [docs/spec/01-product.md](docs/spec/01-product.md) | 产品定位、目标用户、v1 目标与非目标 |
| [docs/spec/02-architecture.md](docs/spec/02-architecture.md) | TypeScript 全栈 Monorepo 分层、接口协议与 SQLite 存储 |
| [docs/spec/03-security.md](docs/spec/03-security.md) | 信任边界、隐私脱敏、密钥隔离与失败降级 |
| [docs/spec/04-delivery.md](docs/spec/04-delivery.md) | 里程碑、测试策略与 E2E 验收场景表 |
| [docs/spec/05-agent-context.md](docs/spec/05-agent-context.md) | 四层上下文管理、Tool 契约、压缩策略与 `PendingAction` 状态机 |
| [docs/spec/glossary.md](docs/spec/glossary.md) | 全局统一术语表 |
| [docs/spec/open-questions.md](docs/spec/open-questions.md) | 已验证并关闭的技术决策记录（`Q01–Q04`） |
| [docs/adr/README.md](docs/adr/README.md) | 架构决策记录（ADR 0001–0005） |
| [docs/plans/README.md](docs/plans/README.md) | M1–M3 实施计划总表（Plan 001–005） |
| [docs/references.md](docs/references.md) | 参考与复用开源项目登记（含 Pi SDK） |
| [AGENTS.md](AGENTS.md) | 面向人类与 Coding Agent 的协作规范与红线 |

## 许可证

详见 [LICENSE](LICENSE)。
