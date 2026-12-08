# AgentMeal

**拍小票管库存，聊两句定三餐——部署在一台 MiniPC 上、亲友打开浏览器即可免部署使用的饮食决策 Agent。**

## 当前状态

**v0.3.0 发布就绪（M0–M8 全部完成）：** 采用单进程多用户物理分目录隔离架构（[ADR 0006](docs/adr/0006-single-process-tenant-per-directory-multi-user.md)），完整支持邀请码准入注册、管理员共享模型 Key + 每日配额（可选个人 BYOK 覆盖）、小票/订单截图 VLM 解析与对话式无小票加菜/盘点提案、基于 Pi SDK 的四层上下文管理（含 LLM 滚动摘要与过敏原否定消歧）与 `PendingAction` / `meal_adopt` 单事务写前确认门禁、库存一键快速核销、管理员轻运维 Web 后台、PWA 手机主屏体验、生产级并发/超时/配额回滚加固、WAL 零停机热备、原图隐私清理与 10MB×5 份脱敏轮转日志。

## 核心能力

- **终端零部署 Web / PWA 客户端：** 维护者将服务部署在一台 MiniPC 并接入自有域名与 Cloudflare Tunnel，亲友点击邀请注册链接即可在手机/电脑浏览器开箱使用，支持「添加到主屏幕」近似 App 体验。
- **单进程物理分目录隔离：** `control.db` 集中管理账号、会话哈希、邀请码与每日配额；每位用户独占 `<DATA_DIR>/users/<userId>/`（独立 SQLite 库、`receipts/` 原图目录与个人 `secrets.json`），从物理层杜绝跨用户数据与过敏原串号。
- **管理员共享配额 + 可选个人 BYOK：** 管理员配置共享 DeepSeek Key 与默认每日配额，受邀用户免填 Key 即可上手；用户亦可在个人设置页填入自己的 API Key（BYOK），优先走个人 Key 且不消耗共享配额；普通用户对管理员 Key 零可见性。
- **低摩擦食材入库（草稿确认流）：** 上传超市小票或买菜 App 订单截图，经视觉模型（默认 DeepSeek `deepseek-flash`）提取生成 `IntakeDraft`，勾选微调后按采购批次幂等入库。
- **四层上下文管理 + `PendingAction` 确认门禁：** 跨会话记忆过敏原红线、忌口、厨具与常备调料；会话内追踪当餐 `WorkingContext` 约束标签；长对话自动滚动压缩；所有库存扣减、餐史写入与画像更新均需用户点击卡片确认后事务执行。
- **管理员轻运维 Web 后台：** 管理员登录后在「管理后台」一键配置共享模型 Key、生成/复制注册链接/吊销邀请码、查看全站与单用户磁盘占用、调整每日限额及即时禁用账号。

## MiniPC + Cloudflare Tunnel 5 分钟部署指南

### 1. 环境要求

- **Node.js >= 22 LTS**（使用内置 `node:sqlite`，零 C++ 原生编译依赖）
- **pnpm >= 10**
- 一台运行 Linux / Windows / macOS 的 MiniPC、自有域名与 [Cloudflare Tunnel (`cloudflared`)](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/)

### 2. 安装依赖与一键启动

```bash
pnpm install
pnpm start
```

`pnpm start` 会自动检测并在缺失时构建 `apps/web/dist`，随后单进程监听本机回环 `http://127.0.0.1:3000`。

### 3. 生产环境变量配置

| 环境变量 | 是否必填 | 说明 |
| --- | --- | --- |
| `PORT` | 可选 | 本地监听端口，默认 `3000`（服务端始终仅绑定 `127.0.0.1`） |
| `AGENTMEAL_DATA_DIR` | 可选 | 数据根目录，默认 `~/.agent-meal`（建议指向 MiniPC 独立持久化目录） |
| `AGENTMEAL_TRUST_PROXY` | 接入 Tunnel 必填 | 设为 `1`，用于识别 Cloudflare 传入的 `X-Forwarded-Proto: https`（自动下发 `Secure` Cookie）与 `CF-Connecting-IP`（登录/注册防爆破限流） |
| `AGENTMEAL_ADMIN_USERNAME` / `AGENTMEAL_ADMIN_PASSWORD` | 可选 | 首次启动自动创建首位管理员（密码 >= 8 位）；也可留空，首次打开网页通过表单初始化 |
| `AGENTMEAL_MODEL_API_KEY` | 可选 | 管理员共享 DeepSeek Key 初始回退值；也可在登录后的「管理后台」直接配置保存 |
| `AGENTMEAL_TIMEZONE` | 可选 | 每日共享配额切日时区（IANA 标识），默认 `Asia/Shanghai`（非法值安全回退 `UTC`） |
| `AGENTMEAL_CHAT_TIMEOUT_MS` | 可选 | 对话单回合上游模型服务端硬超时（毫秒），默认 `90000`（90 秒） |
| `AGENTMEAL_VISION_TIMEOUT_MS` | 可选 | 小票/截图视觉识别上游服务端硬超时（毫秒），默认 `60000`（60 秒） |
| `AGENTMEAL_SUMMARIZER_TIMEOUT_MS` | 可选 | 长对话 LLM 滚动摘要压缩硬超时（毫秒），默认 `25000`（超时自动降级确定性摘要） |
| `AGENTMEAL_SECRETS_MASTER_KEY` | 可选 | 32 字节（64 位 Hex 或 Base64）静态加密主密钥；配置后 `secrets.json` 采用 `AES-256-GCM` 加密落盘，未配置则保持明文 `0600` 兼容 |
| `AGENTMEAL_RECEIPT_RETENTION_DAYS` | 可选 | 小票原图自动留存天数（如 `30`）；未配置或 `<= 0` 时不自动删图，启用后仅定期清理超期的已确认/已取消原图，绝不删待核对与失败草稿原图 |

Linux `systemd` 常驻示例（`/etc/systemd/system/agentmeal.service`）：

```ini
[Unit]
Description=AgentMeal Multi-User Server
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/AgentMeal
Environment=PORT=3000
Environment=AGENTMEAL_DATA_DIR=/var/lib/agentmeal
Environment=AGENTMEAL_TRUST_PROXY=1
ExecStart=/usr/bin/node /opt/AgentMeal/scripts/start-local.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

### 4. 通过 Cloudflare Tunnel 绑定自有域名

1. 在 Cloudflare Zero Trust 控制台创建一条 Tunnel 并在 MiniPC 上安装运行 `cloudflared`。
2. 在该 Tunnel 的 **Public Hostname** 中添加路由：
   - **Hostname：** 例如 `meal.yourdomain.com`
   - **Service：** `http://127.0.0.1:3000`
3. 浏览器打开 `https://meal.yourdomain.com`：
   - 首次打开创建管理员账号 → 进入 **「管理后台」** 配置共享 DeepSeek Key（默认对话 `deepseek-chat`、视觉 `deepseek-flash`）并生成邀请码；
   - 点击 **「复制注册链接」**（形如 `https://meal.yourdomain.com/?invite=INV-...`）发给亲友，对方打开即可自动填入邀请码完成注册；
   - 手机浏览器访问时可点击菜单「添加到主屏幕」（iOS Safari 分享 → 添加到主屏幕；Android Chrome → 安装应用）获得独立主屏图标与全屏体验。

## 数据目录、备份恢复与原图隐私清理

默认数据根目录 `<DATA_DIR>` 为 `~/.agent-meal`（可通过 `AGENTMEAL_DATA_DIR` 自定义）：

| 路径 | 用途 | 运维说明 |
| --- | --- | --- |
| `<DATA_DIR>/control.db` | 控制面 SQLite（账号、`scrypt` 密码哈希、会话 `SHA-256` 哈希、邀请码、每日配额、管理审计） | 整机备份必含文件 |
| `<DATA_DIR>/secrets.json` | 管理员共享模型 API Key（权限 `0600`） | 切勿提交仓库，按需加密保管 |
| `<DATA_DIR>/users/<userId>/agentmeal.db` | 该用户独占的 12 张业务 SQLite 表 | 物理隔离，可按目录单独导出或清理 |
| `<DATA_DIR>/users/<userId>/receipts/` | 该用户上传的小票/订单原图 | 用户可在设置页一键清理已确认原图 |
| `<DATA_DIR>/users/<userId>/secrets.json` | 该用户可选的个人 BYOK API Key（权限 `0600`） | 仅该用户个人生效 |
| `<DATA_DIR>/logs/server.log*` | 脱敏 JSONL 运行日志（单文件 10MB，最多保留 5 份轮转） | 无需备份 |

### 备份与恢复

1. **零停机在线热备（推荐）：** 运行 `pnpm backup`（或 `node scripts/backup-data.mjs --data-dir /var/lib/agentmeal --out /backup/agentmeal-20261207`），内置脚本会通过 SQLite 原生 `VACUUM INTO` 生成 `control.db` 与全部 `users/<userId>/agentmeal.db` 的一致性快照并自动执行 `PRAGMA integrity_check`（默认不复制 `secrets.json`，如需包含请显式追加 `--include-secrets`）。**在线运行期间请勿直接 `cp` 活跃 `.db` 文件，以免丢失 WAL 日志中尚未 checkpoint 的数据。**
2. **单用户导出或删号：** 管理员在后台禁用对应账号后，直接打包导出或删除 `<DATA_DIR>/users/<userId>/` 目录即可，不影响其他用户。

### 小票原图隐私清理

用户可在 **「画像与设置」→「隐私与小票原图清理」** 点击「一键清理已确认原图」（或调用 `POST /api/v1/privacy/receipts/purge`），物理删除已确认/失败草稿的原图文件，同时保护待核对草稿并完整保留已入库食材与审计记录。

## 开发与验证命令

| 命令 | 说明 |
| --- | --- |
| `pnpm dev:server` / `pnpm dev:web` | 前后端分离开发热重载（Vite 自动将 `/api` 代理至 `127.0.0.1:3000`） |
| `pnpm build` | 生产构建前端静态资源与 PWA 清单至 `apps/web/dist` |
| `pnpm start` | 一键构建（如未构建）并单进程启动（支持 `--rebuild` 强制重编） |
| `pnpm backup` | 零停机在线 WAL 一致性热备（`VACUUM INTO` + `PRAGMA integrity_check`） |
| `pnpm check:deps` | 校验 Monorepo 分层与适配器依赖边界 |
| `pnpm typecheck` | 全工作区 7 个 TypeScript 工程严格类型检查 |
| `pnpm test` | 运行全部单元、契约与多用户后端/离线夹具 E2E 测试（Vitest） |
| `pnpm test:e2e:web` | 运行 Playwright 确定性浏览器自动化 E2E 测试 |
| `pnpm verify:all` | 串行执行全量依赖检查、类型检查、Vitest、前端构建与 Playwright E2E |

## 文档导航

| 文档 | 说明 |
| --- | --- |
| [docs/spec/00-baseline.md](docs/spec/00-baseline.md) | 基线版本（`0.3.0` 已冻结）与默认铁律 |
| [docs/spec/01-product.md](docs/spec/01-product.md) | 产品定位、目标用户、v1/v2 目标与非目标 |
| [docs/spec/02-architecture.md](docs/spec/02-architecture.md) | 单进程物理分目录多用户架构、协议端点与存储方案 |
| [docs/spec/03-security.md](docs/spec/03-security.md) | 信任边界、凭据/限流、隐私脱敏与失败降级 |
| [docs/spec/04-delivery.md](docs/spec/04-delivery.md) | M0–M8 里程碑、测试策略与完整 E2E 验收场景表 |
| [docs/spec/05-agent-context.md](docs/spec/05-agent-context.md) | 四层上下文管理、Tool 契约、压缩策略与 `PendingAction` 状态机 |
| [docs/spec/glossary.md](docs/spec/glossary.md) | 全局统一术语表 |
| [docs/spec/open-questions.md](docs/spec/open-questions.md) | 已验证并关闭的技术决策记录（`Q01–Q04`） |
| [docs/adr/README.md](docs/adr/README.md) | 架构决策记录（ADR 0001–0016） |
| [docs/plans/README.md](docs/plans/README.md) | M1–M8 实施计划总表（Plan 001–011） |
| [docs/references.md](docs/references.md) | 参考与复用开源项目登记（含 Pi SDK） |
| [AGENTS.md](AGENTS.md) | 面向人类与 Coding Agent 的协作规范与红线 |

## 许可证

详见 [LICENSE](LICENSE)。
