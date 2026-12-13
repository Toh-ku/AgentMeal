<div align="center">

# AgentMeal

**拍小票管库存，聊两句定三餐——懂你冰箱和口味的饮食决策 Agent。**

[![Node >= 22](https://img.shields.io/badge/node-%3E%3D22-339933)](package.json) [![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178c6)](package.json) [![SQLite](https://img.shields.io/badge/storage-node%3Asqlite-003b57)](docs/spec/02-architecture.md) [![PWA](https://img.shields.io/badge/client-Web%20%2F%20PWA-111)](docs/spec/02-architecture.md) [![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)<br>
[![Version: v0.5.1](https://img.shields.io/badge/version-v0.5.1-0969da)](docs/spec/00-baseline.md) [![Runtime: Pi SDK](https://img.shields.io/badge/agent-Pi%20SDK-444)](https://github.com/earendil-works/pi) [![Model: DeepSeek](https://img.shields.io/badge/model-DeepSeek-444)](docs/spec/02-architecture.md)
<img src="assets/agentmeal-promo-loop.gif" alt="AgentMeal 30s Demo" width="100%">

[一个例子](#一个例子) · [能做什么](#能做什么) · [模型与配额](#模型与配额) · [开始使用](#开始使用) · [文档](#文档)

</div>

> **状态：** `v0.5.1`（M0–M11 已完成，自托管可用）

AgentMeal 是一个可部署在个人服务器上的自托管食材管理与饮食决策 Agent。亲友打开手机或电脑浏览器，凭邀请码注册登录即可使用，无需在本地安装任何环境。

买菜回来拍一张小票或订单截图，确认一下就入库；想吃饭时聊两句，它先查你冰箱里实际有什么、哪些快过期、最近吃过什么、家里有什么厨具和过敏原，再给你出主意。扣库存、记餐史、改画像之前，都会先弹卡片问你。

## 一个例子

1. 买完菜，你把超市小票或买菜 App 订单截图发给它；识别成一张待核对草稿，勾掉不需要的塑料袋，点「确认入库」。
2. 晚上打开对话问：「今晚只有 20 分钟，不想吃辣，吃什么？」
3. Agent 自动查出快过期的番茄和鸡蛋、最近三天没吃过面食，结合你的过敏原与厨具，推荐「番茄鸡蛋打卤面」，并在对话里贴出一张「就做这道菜」确认卡片。
4. 你微调一下用量、点一次确认：餐史记下这一顿，对应库存也在同一事务里准确扣掉；以后再聊，它自然避开刚吃过的菜。

## 能做什么

### 拍小票、聊两句，库存随时对得上

- **拍照/截图草稿入库（支持预压缩与超长小票多图合并）。** 上传超市小票或生鲜 App 订单截图，手机端自动本地预压缩提速，超长小票可一次多选或逐张续拍最多 4 张合并去重识别为同一份草稿；你勾一勾、改一改再入库，按采购批次独立记录，方便优先消耗临期食材。
- **没小票也能直接说。** 对话里随口说「刚买了两斤排骨放冷冻」或「半盒牛奶坏了扔了」，Agent 会生成待确认的加菜/盘点卡片，点一下就落库。
- **库存页一键快核销。** 冰箱里顺手用掉或扔掉的食材，在库存页直接点 `-1`、「用完」或「扔了」，5 秒内随时可撤销。
- **采购待买清单与小票自动核销。** 支持从缺货/低库存食材一键加入「待买清单」，或在对话中由 Agent 生成加购待确认卡片（同受过敏原拦截）；买菜回来拍小票确认入库时，同一次数据库事务自动按名称归一化划掉已买清单项（支持一键恢复待买）。
- **临期食材可选 Webhook 轻提醒。** 设置页支持按需配置飞书、企业微信、Bark、ntfy 或通用 JSON Webhook，仅在存在临期食材时每日主动提醒 1 次（零后台模型消耗，URL/Secret 静态隔离加密存储并启用严格出站 SSRF 防护）。
- **原图隐私可控。** 设置页支持一键物理清理已确认小票的原图文件，也可按留存天数自动清理，已入库的食材与审计记录完整保留。

### 懂你冰箱和口味的饮食 Agent

- **首次使用 3 步引导。** 新用户首次登录自动展示非阻塞新手引导，30 秒快速配置过敏原红线、忌口、用餐人数、厨具与常备调料，完成可直接拍小票或开始对话（支持随时跳过与在设置页重看）。
- **基于真实状态推荐。** Agent 通过工具查证你的真实库存、临期食材、近几日餐史与常备调料，不凭空编造家里没有的材料；缺配料会明确标出「需额外准备或可替代」。
- **四层上下文记忆。** 跨会话记住你的过敏原、忌口、口味、厨具与用餐人数；单次对话里实时维护当餐约束标签（比如「15 分钟」「不要辣」「已拒绝某道菜」），点标签可随时移除；长对话自动触发 LLM 滚动摘要压缩，聊久了也不丢约束。
- **采纳一步闭环。** 决定吃某道菜时，不必分别点「记餐史」和「扣库存」；单张 `meal_adopt` 复合卡片在同一数据库事务里一次完成，多张待确认卡片也支持批量确认。

### 先问你再动数据，过敏原硬拦截

- **写前确认门禁。** 外部模型输出一律视为不可信数据。小票识别先落为「入库草稿」，Agent 发起的库存增减、盘点、餐史记录、采纳扣减与长期画像修改全部先落为「待确认动作卡片」，未经你点击确认绝不静默写入。
- **过敏原确定性拦截。** 后端核心层对用户画像中的已知过敏原做代码级硬校验，哪怕模型出错生成了含过敏原的提案也会直接拦截；回复文本层同时具备否定语境消歧（「已为您避开花生油」不误报，正向推荐含过敏原则追加安全警告）。
- **生产级并发与数据保护。** 内置同会话并发锁、上游超时控制、SSE 保活、异常自动回滚共享配额、强制 `AES-256-GCM` 密文密钥入库（含 AAD 防跨户篡改与主密钥轮换）、单用户原图配额与 24 小时宽限期孤儿清理。

### 一台服务器，亲友免部署共用

- **单一 SQLite 库 + 复合外键多租户隔离。** 全站统一落盘在单一 `<DATA_DIR>/agentmeal.db`（控制面 5 表 + `user_id` 租户业务 15 表 + 密文凭据 2 表）与扁平 `<DATA_DIR>/receipts/<yyyy-mm>/` 目录，通过作用域仓储与 SQLite 复合外键从结构层杜绝跨账号串户。
- **邀请码准入 + 管理员统一托管模型。** 管理员在 Web 后台统一配置共享模型 Key、一键生成注册链接（`?invite=INV-...`），随时查看全站与单用户磁盘占用、调整单人每日配额或即时禁用账号；亲友无需懂 API Key，凭邀请码注册登录即可直接使用。
- **手机像 App 一样打开。** 响应式移动端优先设计，接入自有域名与 Cloudflare Tunnel 后，iOS / Android 浏览器「添加到主屏幕」即可全屏使用。

## 模型与配额

| 角色 | 默认模型 | 说明 |
| --- | --- | --- |
| 对话与 Tool Calling | DeepSeek `deepseek-chat` | 通过 Pi SDK（`pi-agent-core` + `pi-ai`）驱动，支持多厂商 OpenAI / Anthropic 兼容接口 |
| 小票与订单截图识别 | DeepSeek `deepseek-flash` | 独立配置视觉模型，结构化输出 JSON 并经 Zod 严格校验 |
| 额度模式 | 管理员统一共享模型 + 每日配额 | 管理员在后台统一配置共享模型 Key；普通用户免填且无需了解 API Key，凭每日对话与视觉配额开箱即用，超限时可联系管理员调整配额 |

普通用户对管理员共享 Key 零可见性；日志与接口响应全部经过统一脱敏处理。

## 开始使用

### 方式一：Docker 一键部署（推荐）

```bash
cp .env.example .env
docker compose up -d --build
```

默认仅映射宿主机回环 `http://127.0.0.1:3000`（数据持久化在 `agentmeal_data` 卷的 `/data` 目录，内置健康检查与优雅停机）。若已在 `.env` 填入 `CLOUDFLARE_TUNNEL_TOKEN` 并将 `AGENTMEAL_TRUST_PROXY=1`，可直接一行连同 Cloudflare Tunnel 一并启动：

```bash
docker compose --profile tunnel up -d --build
```

### 方式二：Node.js 本地直接启动

```bash
pnpm install
pnpm start
```

`pnpm start` 会在缺失时自动构建前端静态资源，随后单进程监听本机回环 `http://127.0.0.1:3000`。

首次打开页面会引导你创建首位管理员账号；登录后进入「管理后台」填入共享模型 API Key 并生成邀请码，把注册链接发给亲友即可开始使用。

<details>
<summary>生产部署（Cloudflare Tunnel / systemd）、环境变量、备份与开发命令</summary>

### 生产环境变量

| 环境变量 | 是否必填 | 说明 |
| --- | --- | --- |
| `PORT` | 可选 | 监听端口，默认 `3000`（裸机默认仅绑定 `127.0.0.1`；Docker 容器内通过 `HOST=0.0.0.0` 配合宿主机 `127.0.0.1:3000:3000` 端口映射） |
| `HOST` | 可选 | 进程绑定地址，默认 `127.0.0.1`（容器镜像内置设为 `0.0.0.0`；仅接受本地回环或通配地址白名单） |
| `AGENTMEAL_DATA_DIR` | 可选 | 数据根目录，默认 `~/.agent-meal`（建议指向独立持久化目录） |
| `AGENTMEAL_TRUST_PROXY` | 接入 Tunnel 必填 | 设为 `1`，识别 `X-Forwarded-Proto: https`（下发 `Secure` Cookie）与 `CF-Connecting-IP`（防爆破限流） |
| `AGENTMEAL_ADMIN_USERNAME` / `AGENTMEAL_ADMIN_PASSWORD` | 可选 | 首次启动自动创建首位管理员（密码 >= 8 位）；留空则由首次网页表单初始化 |
| `AGENTMEAL_MODEL_API_KEY` | 可选 | 管理员共享模型 Key 初始回退值；也可登录后在「管理后台」直接保存 |
| `AGENTMEAL_TIMEZONE` | 可选 | 每日共享配额切日时区（IANA），默认 `Asia/Shanghai` |
| `AGENTMEAL_CHAT_TIMEOUT_MS` | 可选 | 对话单回合上游硬超时（毫秒），默认 `90000` |
| `AGENTMEAL_VISION_TIMEOUT_MS` | 可选 | 视觉识别上游硬超时（毫秒），默认 `60000` |
| `AGENTMEAL_SUMMARIZER_TIMEOUT_MS` | 可选 | LLM 滚动摘要硬超时（毫秒），默认 `25000`（超时自动降级确定性摘要） |
| `AGENTMEAL_SECRETS_MASTER_KEY` | 保存凭据必填 | 32 字节（64 位 Hex 或 Base64）静态加密主密钥；保存管理员模型 Key 或用户 Webhook 凭据时强制启用 `AES-256-GCM` 加密落库，缺失则安全拒绝写入（可用 `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` 生成） |
| `AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS` | 轮换期可选 | 主密钥轮换窗口期使用的逗号分隔历史主密钥列表，运行 `pnpm secrets:rotate` 后可安全移除 |
| `AGENTMEAL_RECEIPT_RETENTION_DAYS` | 可选 | 小票原图自动留存天数（如 `30`）；启用后仅清理超期的已确认/已取消原图，绝不删待核对与失败原图 |
| `AGENTMEAL_MAX_USER_RECEIPT_BYTES` | 可选 | 单用户未清理小票原图体积配额上限（字节），默认 `209715200`（`200MB`） |
| `AGENTMEAL_AUDIT_RETENTION_DAYS` | 可选 | 审计事件与历史配额表保留天数，默认 `180` 天（设为 `0` 表示永久保留） |

### 通过 Cloudflare Tunnel 接入公网域名

1. 在 Cloudflare Zero Trust 创建 Tunnel 并在服务器上运行 `cloudflared`。
2. 在 **Public Hostname** 中添加路由：Hostname 填自有域名（如 `meal.yourdomain.com`），Service 指向 `http://127.0.0.1:3000`。
3. 配合 `AGENTMEAL_TRUST_PROXY=1` 启动服务。Linux `systemd` 常驻示例（`/etc/systemd/system/agentmeal.service`）：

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

### 数据目录与零停机热备 / 恢复

数据默认存放在 `~/.agent-meal`（可用 `AGENTMEAL_DATA_DIR` 指定）：

- `<DATA_DIR>/agentmeal.db`：全站唯一 SQLite 数据库（含控制面 5 表、按 `user_id` 隔离的 15 张业务表，以及 `AES-256-GCM` 密文存储的 `system_secrets` / `user_secrets`）。
- `<DATA_DIR>/receipts/<yyyy-mm>/<id>.<ext>`：扁平化小票原图存储目录。
- `<DATA_DIR>/logs/server.log*`：脱敏 JSONL 运行日志（10MB × 5 份轮转）。
- `<DATA_DIR>/backups/<YYYYMMDDTHHMMSSZ>/`：一致性热备目录（默认按 `--keep-last 7` 自动轮转旧备份）。

> **安全提醒：** 备份包中的 `agentmeal.db` 含密文凭据表，但不包含 `AGENTMEAL_SECRETS_MASTER_KEY`。请将主密钥与备份包分开安全保管，否则无法在新环境解密已保存的模型 Key 与 Webhook 凭据。

在线热备、离线恢复、主密钥轮换与 v0.4 遗留数据清理均提供内置脚本（请勿在运行期间直接 `cp` 活跃 `.db` 文件）：

```bash
# 1. 零停机一致热备（单次 VACUUM INTO + 原图归档 + SHA-256 清单 + 默认保留最近 7 份）
pnpm backup
# 跳过原图或自定义目录 / 保留份数：
node scripts/backup-data.mjs --data-dir /var/lib/agentmeal --keep-last 7 --without-receipts
# Docker 容器内零停机热备示例：
docker compose exec agentmeal node scripts/backup-data.mjs --data-dir /data

# 2. 停服校验恢复（恢复前先验 manifest + DB integrity_check + 全量原图 SHA-256，覆盖前自动生成 .pre-restore-* 回退目录）
pnpm restore -- --from /var/lib/agentmeal/backups/20261213T120000Z --data-dir /var/lib/agentmeal --force

# 3. 主密钥轮换（先设置新 AGENTMEAL_SECRETS_MASTER_KEY 与旧 AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS）
pnpm secrets:rotate -- --data-dir /var/lib/agentmeal

# 4. 清理 v0.4 遗留分目录库与缓存（默认 dry-run 预览，确认无误后加 --yes 执行；严禁触碰 v0.5 单库与原图）
pnpm clean:v04 -- --data-dir /var/lib/agentmeal
pnpm clean:v04 -- --data-dir /var/lib/agentmeal --yes --include-legacy-backups
```

### 开发与验证命令

| 命令 | 说明 |
| --- | --- |
| `pnpm dev:server` / `pnpm dev:web` | 前后端分离开发热重载（Vite 自动将 `/api` 代理至 `127.0.0.1:3000`） |
| `pnpm build` | 生产构建前端静态资源与 PWA 清单至 `apps/web/dist` |
| `pnpm start` | 一键构建（如未构建）并单进程启动（支持 `--rebuild` 强制重编） |
| `pnpm backup` | 零停机单库 WAL 一致性热备（含原图与 `--keep-last` 轮转） |
| `pnpm restore` | 停服校验并原子恢复热备包（支持前置 SHA-256 校验与安全回退副本） |
| `pnpm secrets:rotate` | 将密文凭据表事务重加密至最新主密钥 |
| `pnpm clean:v04` | 安全清理 v0.4 遗留 `control.db*`、`users/`、`secrets.json` 等旧数据（默认 dry-run） |
| `pnpm check:docs` | 校验 ADR/计划索引、E2E 路径、文档相对链接与 `.github/` 治理文件 |
| `pnpm check:deps` | 校验 Monorepo 分层与适配器依赖边界 |
| `pnpm typecheck` | 全工作区严格 TypeScript 类型检查 |
| `pnpm test` | 运行全部单元、契约与后端/离线夹具 E2E 测试（Vitest） |
| `pnpm test:e2e:web` | 运行 Playwright 浏览器自动化 E2E 测试 |
| `pnpm verify:all` | 串行执行文档治理、依赖检查、类型检查、Vitest、前端构建与 Playwright E2E |

</details>

## 文档

[基线 (0.5.1)](docs/spec/00-baseline.md) · [产品](docs/spec/01-product.md) · [架构](docs/spec/02-architecture.md) · [安全](docs/spec/03-security.md) · [交付与验收](docs/spec/04-delivery.md) · [Agent 与上下文](docs/spec/05-agent-context.md) · [术语表](docs/spec/glossary.md) · [ADR](docs/adr/README.md) · [实施计划](docs/plans/README.md) · [参考项目](docs/references.md) · [AGENTS.md](AGENTS.md)

## 许可证

AgentMeal 使用 [MIT 许可证](LICENSE)。

<sub>Agent 循环与多厂商模型运行时基于 [Pi](https://github.com/earendil-works/pi)（MIT，`@earendil-works/pi-agent-core` 与 `@earendil-works/pi-ai`）；文档先行协作结构参考了 [AgentHerd](https://github.com/zszz3/AgentHerd)（MIT）。详见[参考项目](docs/references.md)。</sub>
