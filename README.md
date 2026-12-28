<div align="center">

# AgentMeal

**拍小票管库存，聊两句定三餐——懂你冰箱和口味的饮食决策 Agent。**

[![Node >= 22](https://img.shields.io/badge/node-%3E%3D22-339933)](package.json) [![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178c6)](package.json) [![PostgreSQL 16 + RLS](https://img.shields.io/badge/storage-PostgreSQL%2016%20%2B%20RLS-336791)](docs/spec/08-database-schema.md) [![MinIO + Kafka + Redis](https://img.shields.io/badge/infra-MinIO%20%7C%20Kafka%20%7C%20Redis-222)](docs/spec/02-architecture.md) [![PWA](https://img.shields.io/badge/client-Web%20%2F%20PWA-111)](docs/spec/02-architecture.md) [![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)<br>
[![Version: v1.0.8](https://img.shields.io/badge/version-v1.0.8-0969da)](docs/spec/00-baseline.md) [![Runtime: Pi SDK](https://img.shields.io/badge/agent-Pi%20SDK-444)](https://github.com/earendil-works/pi) [![Deploy: Docker Compose](https://img.shields.io/badge/deploy-Docker%20Compose-326ce5)](docs/spec/02-architecture.md)
<img src="assets/agentmeal-promo-loop.gif" alt="AgentMeal 30s Demo" width="100%">

[一个例子](#一个例子) · [能做什么](#能做什么) · [云原生架构](#云原生架构) · [快速启动](#快速启动) · [文档](#文档)

</div>

> **状态：** `v1.0.8`（云原生无状态分布式架构，统一采用 Docker Compose 多服务多副本交付）

AgentMeal 是一个云原生分布式食材管理与饮食决策 Agent 应用。用户打开手机或电脑浏览器，凭用户名与密码自助注册登录即可使用，无需在本地安装任何环境。

买菜回来拍一张小票或订单截图，浏览器预压缩并直传对象存储，实时看到识别进度条后确认入库；想吃饭时聊两句，独立 Agent Worker 先查你冰箱里实际有什么、哪些快过期、最近吃过什么、家里有什么厨具和过敏原，再给你出主意。扣库存、记餐史、改画像之前，都会先弹卡片问你。

## 一个例子

1. 买完菜，你把超市小票或买菜 App 订单截图发给它；图片直传 MinIO 并由异步管线识别成一张待核对草稿，勾掉不需要的塑料袋，点「确认入库」。
2. 晚上打开对话问：「今晚只有 20 分钟，不想吃辣，吃什么？」
3. Agent 自动查出快过期的番茄和鸡蛋、最近三天没吃过面食，结合你的过敏原与厨具，推荐「番茄鸡蛋打卤面」，并在对话里贴出一张「就做这道菜」确认卡片。
4. 你微调一下用量、点一次确认：餐史记下这一顿，对应库存也在同一事务里准确扣掉；以后再聊，它自然避开刚吃过的菜。

## 能做什么

### 拍小票、聊两句，库存随时对得上

- **预签名直传与异步小票管线（支持预压缩与最多 4 图合并）。** 手机端自动本地预压缩提速，浏览器直接 `PUT` 上传至同域 `/s3/`（MinIO 对象存储，大二进制流不穿透 Core API），后台 `worker-receipt` 运行三段式 10 算子管线并经 SSE 实时回传算子进度，生成待核对草稿后确认按批次（FEFO）入库。
- **没小票也能直接说。** 对话里随口说「刚买了两斤排骨放冷冻」或「半盒牛奶坏了扔了」，Agent 会生成待确认的加菜/盘点卡片，点一下就落库。
- **库存页一键快核销。** 冰箱里顺手用掉或扔掉的食材，在库存页直接点 `-1`、「用完」或「扔了」，5 秒内随时可撤销。
- **采购待买清单与小票自动核销。** 支持从缺货/低库存食材一键加入「待买清单」，或在对话中由 Agent 生成加购待确认卡片（同受过敏原拦截）；买菜回来拍小票确认入库时，同一次数据库事务自动按名称归一化划掉已买清单项（支持一键恢复待买）。
- **临期食材可选 Webhook 轻提醒。** 设置页支持按需配置飞书、企业微信、Bark、ntfy 或通用 JSON Webhook，由 `apps/cron reminders-sweep` + `outbox_events` + `apps/worker-async` 在存在临期食材时每日主动提醒 1 次（零后台模型消耗，URL/Secret 经 `AES-256-GCM` 密文存储并启用严格出站 SSRF 防护）。
- **原图隐私可控。** 设置页支持一键清理 MinIO 已确认原图，也可按留存天数与 24 小时宽限期自动清理孤儿对象，已入库的食材与审计记录完整保留。

### 懂你冰箱和口味的饮食 Agent

- **首次使用 3 步引导。** 新用户首次登录自动展示非阻塞新手引导，30 秒快速配置过敏原红线、忌口、用餐人数、厨具与常备调料，完成可直接拍小票或开始对话（支持随时跳过与在设置页重看）。
- **基于真实状态推荐。** Agent 通过 Tool 查证你的真实库存、临期食材、近几日餐史与常备调料，不凭空编造家里没有的材料；缺配料会明确标出「需额外准备或可替代」。
- **四层上下文记忆 + Outbox 异步压缩。** 跨会话记住你的过敏原、忌口、口味、厨具与用餐人数；单次对话里实时维护当餐约束标签（可随时点击移除）；长对话通过事务 `outbox_events` 委托 `worker-async` 异步滚动压缩（系统承担压缩开销，不扣用户额度），并受乐观锁保护防并发覆盖。
- **跨副本断线续流与采纳一步闭环。** 对话推理与客户端连接解耦，哪怕正在请求的 API 副本重启，客户端也能无缝切换另一副本按 `afterSeq` 续接流式输出；采纳菜品时生成单张 `meal_adopt` 复合卡片，在单次 PostgreSQL 事务内原子写入餐史与扣减库存。

### 先问你再动数据，过敏原硬拦截

- **写前确认门禁。** 外部模型输出一律视为不可信数据。小票识别先落为「入库草稿」，Agent 发起的库存增减、盘点、餐史记录、采纳扣减、加购与长期画像修改全部先落为 `PendingAction` 卡片，未经点击确认绝不静默写入。
- **过敏原确定性拦截。** 核心层对已知过敏原做代码级零豁免拦截，回复文本层同时具备分句级否定语境消歧，并在小票草稿阶段提前标红预警。
- **PostgreSQL `FORCE RLS` 双角色强隔离 + 账号 Token 额度账本。** 全部 17 张租户表启用行级安全策略，`agentmeal_tenant` 角色仅能读写当前 `SET LOCAL app.current_user_id` 对应行；平台通过 `llm-gateway` 统一托管多厂商模型池与熔断降级，用户按注册获赠的 Token Credits（预冻结 + 按真实用量结算 + 失败/取消/缓存命中全额退还）开箱即用。

## 云原生架构

| 服务 / 组件 | 职责 | 交付形态 |
| --- | --- | --- |
| `apps/server` | 无状态 Core API（鉴权、Redis 限流/幂等/会话缓存、MinIO 预签名、Credit 预冻结、SSE 订阅） | 多副本无状态容器（`api-1`、`api-2`） |
| `apps/llm-gateway` | 无状态 LLM 网关（多厂商池、滑动窗口熔断降级、Token 限流、`llm_usage_ledger`） | 无状态容器（`llm-gateway`） |
| `apps/worker-agent` | 消费 Kafka `conversation.commands`，执行 Pi SDK Agent Loop 与实时发布有序流帧 | Kafka 消费者组容器（`worker-agent`） |
| `apps/worker-receipt` | 消费 Kafka `receipt.jobs`，零信任魔数校验、运行 `ReceiptPipeline` 与结算视觉额度 | Kafka 消费者组容器（`worker-receipt`） |
| `apps/worker-async` | Relay PG `outbox_events` 至 Kafka `outbox.events`，异步上下文压缩与 Webhook 投递 | 无状态中继容器（`worker-async`） |
| `apps/cron` | 一次性初始化（`bootstrap`）与定时 CLI：`reminders-sweep`、`cleanup-expired`、`cleanup-orphan-objects` | 一次性 `bootstrap` 服务 / `cron` profile（Redis 锁防重入） |
| `apps/web` + Nginx | 响应式 SPA/PWA、负载均衡、SSE 禁用缓冲（`proxy_buffering off`）与 `/s3/` 同域反代 | 静态 Nginx 容器（`nginx`） |

底层基础设施：**PostgreSQL 16（`pgvector` + `FORCE RLS`）** · **Redis 7（锁/限流/幂等/PubSub/Run缓冲）** · **Kafka 3.9（KRaft 无 Zookeeper）** · **MinIO（S3 兼容对象存储）**。

## 快速启动

### 方式一：Docker Compose 一键启动完整多副本分布式栈（推荐）

```bash
cp .env.example .env
# 在 .env 中填入：
# - AGENTMEAL_SECRETS_MASTER_KEY（64 位 Hex）
# - LLM_GATEWAY_INTERNAL_TOKEN（内部网关令牌）
# - LLM_GATEWAY_PROVIDERS_JSON（上游模型厂商池 JSON）
docker compose up -d --build
```

启动后访问 `http://127.0.0.1:8080`（Nginx 统一入口，前端 + 负载均衡 `api-1`/`api-2` + `/s3/` MinIO 同域直传反代）。普通用户可直接自助注册账号并获赠初始 Token 额度；如需管理员后台，在 `.env` 配置 `AGENTMEAL_ADMIN_USERNAME` 与 `AGENTMEAL_ADMIN_PASSWORD` 声明式初始化，登录后可在「管理后台」检查 `LLM Gateway` 就绪状态、启停账号与调整用户 Token 额度。

### 通过 Cloudflare Tunnel 对外访问（可选）

按 [ADR 0047](docs/adr/0047-simplify-container-bind-host-and-drop-cloudflared.md)，公网隧道归属宿主机外围运维，不编入 `docker-compose.yml`。在已安装并登录 `cloudflared` 的宿主机上：

```bash
# 将自定义域名路由到现有隧道，并把 ~/.cloudflared/config.yml 对应 service 指向 http://127.0.0.1:8080
cloudflared tunnel route dns <TUNNEL> agentmeal.example.com
cloudflared tunnel run <TUNNEL>
```

同时在 `.env` 把浏览器预签名直传地址改为公网 HTTPS 同域入口，并重建 API 副本使配置生效：

```bash
S3_PUBLIC_ENDPOINT=https://agentmeal.example.com/s3
docker compose up -d --no-deps api-1 api-2
```

`AGENTMEAL_TRUST_PROXY=1` 配合 Nginx 透传的 `X-Forwarded-Proto` 会自动启用 `Secure` Cookie 并放行同源 HTTPS 写请求。

### 方式二：本地开发与测试仅启动四大基础设施容器

```bash
# 1. 拉起 PG16(pgvector)、Redis、Kafka KRaft、MinIO 与 Nginx /s3/ 反代
docker compose -f docker-compose.infra.yml up -d

# 2. 安装依赖、执行静态检查、纯单测、容器集成与分布式 E2E
pnpm install
pnpm check:docs
pnpm check:deps
pnpm typecheck
pnpm eval:receipt-pipeline
pnpm test

# 3. 构建前端并运行多副本 Playwright 浏览器 E2E
pnpm build
pnpm test:e2e:web

# 或直接针对 docker compose up -d 全栈执行 Playwright E2E：
# AGENTMEAL_E2E_BASE_URL=http://127.0.0.1:8080 pnpm test:e2e:web
```

### 定时巡检与清理任务（Cron Profile）

```bash
# 手动触发或由宿主机 cron / systemd timer 定时执行全量巡检（临期提醒、过期清理、孤儿对象回收）
docker compose --profile cron run --rm cron
```

<details>
<summary>常用运维、密钥轮换与验证命令</summary>

### 常用环境变量

| 环境变量 | 说明 |
| --- | --- |
| `DATABASE_SYSTEM_URL` / `DATABASE_TENANT_URL` | PostgreSQL 双角色连接串（`agentmeal_system` 与 `agentmeal_tenant`） |
| `REDIS_URL` | Redis 连接串（默认 `redis://localhost:6379`） |
| `KAFKA_BROKERS` | Kafka KRaft Broker 列表（默认 `localhost:9094`） |
| `S3_ENDPOINT` / `S3_PUBLIC_ENDPOINT` / `S3_BUCKET` / `S3_ACCESS_KEY` / `S3_SECRET_KEY` | MinIO 服务端地址、浏览器同域直传入口（如 `http://127.0.0.1:8080/s3`）与凭据 |
| `LLM_GATEWAY_URL` / `LLM_GATEWAY_INTERNAL_TOKEN` / `LLM_GATEWAY_PROVIDERS_JSON` | 无状态网关地址、内部鉴权令牌与多厂商 JSON 配置池 |
| `AGENTMEAL_SECRETS_MASTER_KEY` / `AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS` | 32 字节（64 位 Hex/Base64）`AES-256-GCM` 主密钥及轮换期历史主密钥 |
| `AGENTMEAL_INITIAL_CREDITS` | 新用户注册默认获赠 Token Credits（默认 `10000`） |
| `AGENTMEAL_MAX_USER_RECEIPT_BYTES` / `AGENTMEAL_RECEIPT_RETENTION_DAYS` | 单用户未清理原图上限（默认 `200MB`）与自动清理留存天数 |
| `AGENTMEAL_AUDIT_RETENTION_DAYS` / `RECEIPT_JOB_STALE_TIMEOUT_MS` | 审计留存天数（默认 `180`）与僵死识图任务超时回收阈值（默认 `5m`） |

### 密钥轮换与全量验收命令

| 命令 | 说明 |
| --- | --- |
| `pnpm secrets:rotate` | 将 PostgreSQL `user_secrets` 事务重加密至最新主密钥 |
| `pnpm check:docs` | 校验 ADR/计划索引、E2E 路径、文档相对链接与 `.github/` 治理文件 |
| `pnpm check:deps` | 校验 Monorepo 包与各服务/Worker 边界（禁止 `@agent-meal/fakes` 与跨层依赖） |
| `pnpm typecheck` | 全工作区严格 TypeScript 类型检查（含全部 `apps/*`、`packages/*` 与测试集） |
| `pnpm eval:receipt-pipeline` | 运行 ≥ 25 组脱敏黄金小票评测集并强制校验质量门禁 |
| `pnpm test` | 运行纯函数单测、PG/MinIO/Redis/Kafka 容器集成测试与分布式多副本 E2E |
| `pnpm test:e2e:web` | 运行 Playwright 浏览器端到端 E2E 测试 |
| `pnpm verify:all` | 串行执行 `check`（文档、依赖、类型、Vitest）、`build` 与 Playwright E2E |

</details>

## 文档

[基线 (1.0.8)](docs/spec/00-baseline.md) · [产品](docs/spec/01-product.md) · [架构](docs/spec/02-architecture.md) · [安全](docs/spec/03-security.md) · [交付与验收](docs/spec/04-delivery.md) · [Agent 与上下文](docs/spec/05-agent-context.md) · [Webhook 推送](docs/spec/06-webhook-reminders.md) · [VLM 小票识别](docs/spec/07-vlm-receipt-intake.md) · [数据库结构](docs/spec/08-database-schema.md) · [术语表](docs/spec/glossary.md) · [ADR](docs/adr/README.md) · [实施计划](docs/plans/README.md) · [参考项目](docs/references.md) · [AGENTS.md](AGENTS.md)

## 许可证

AgentMeal 使用 [MIT 许可证](LICENSE)。

<sub>Agent 循环与多厂商模型运行时基于 [Pi](https://github.com/earendil-works/pi)（MIT，`@earendil-works/pi-agent-core` 与 `@earendil-works/pi-ai`）；文档先行协作结构参考了 [AgentHerd](https://github.com/zszz3/AgentHerd)（MIT）。详见[参考项目](docs/references.md)。</sub>
