# 03. 安全与信任边界

适用 ADR：[0001](../adr/0001-record-architecture-decisions.md)、[0002](../adr/0002-local-first-web-and-ts-monorepo.md)、[0003](../adr/0003-vlm-draft-confirm-ingestion.md)、[0004](../adr/0004-four-layer-context-and-tool-gate.md)。

AgentMeal 持有用户本地文件系统中的小票/订单截图（可能含收货地址、手机号、支付尾号等隐私信息）、外部大模型 API Key 以及直接关联饮食安全的过敏原信息，同时允许 Agent 通过 Tool 提出状态变更。因此必须在入口、模型输出、文件系统与外部副作用之间划定不可绕过的硬边界。

## 1. 信任边界

| 边界（从 → 到） | 必须强制执行的规则 |
| --- | --- |
| 浏览器客户端 / 局域网设备 → `apps/server` | 默认仅监听 `127.0.0.1`；显式开启局域网模式（`--lan`）时必须强制校验访问口令（Bearer Token / HttpOnly Cookie）；所有请求体经 `packages/protocol` Zod Schema 校验；图片上传校验 MIME、魔数（Magic Bytes）与 10MB 体积上限，非法请求直接拒绝（400/401/413）。 |
| `apps/web` → 敏感配置 | 最小权限暴露：前端永远无法回读明文外部模型 API Key 或局域网口令，设置接口仅返回脱敏掩码（如 `sk-***1234`）与「是否已配置」状态。 |
| 外部 VLM / LLM 返回 → `packages/core` | 外部模型返回（包括小票 JSON、Tool Call 参数、摘要 JSON 与自然语言回复）**一律视为不可信输入**，必须经 Zod Schema 严格校验；VLM 小票识别结果只落为 `IntakeDraft`，模型发起的持久写操作只落为 `PendingAction`；解析失败或触发过敏原红线时走安全降级，绝不自动放行。 |
| `packages/core` → 本地文件系统 / SQLite | 图片存储路径使用服务生成的 UUID 与白名单扩展名（`.jpg`/`.png`/`.webp`），禁止拼接用户输入文件名，执行路径归一化防目录穿越；所有状态变更在 SQLite 事务内完成，使用参数化查询杜绝 SQL 注入。 |
| 小票/订单截图隐私 → 数据库 / 日志 / Prompt | VLM 提取 Prompt 明确指令**丢弃**收货人姓名、手机号、详细地址、支付账号与商户流水号，仅提取食品条目与购买日期；业务表不设个人隐私字段；支持在 `IntakeDraft` 确认后一键或按策略自动清理原图文件。 |

## 2. 密钥与敏感数据

- **存储位置：** 模型 API Key 优先从环境变量（如 `AGENTMEAL_MODEL_API_KEY`）读取；若通过 Web 设置页本地保存，必须写入独立密钥文件 `<DATA_DIR>/secrets.json`（POSIX 权限 `0600`，Windows 仅限当前用户 ACL），**严禁写入业务 SQLite 数据库、Git 仓库或前端 `localStorage`**。
- **访问范围：** 仅 `apps/server` 组装根与 `packages/adapters` 中的 `ModelProvider` 可读取密钥；`packages/core` 与 `apps/web` 不接触原始密钥。
- **统一脱敏：** 日志、审计记录、错误响应、测试夹具与模型 Prompt 必须经过 `packages/core/security/redact` 统一脱敏函数，将已知密钥模式（如 `sk-...`、`AIza...`、Bearer Token）及键名包含 `KEY`、`TOKEN`、`SECRET`、`PASSWORD`、`AUTHORIZATION`、`PHONE`、`ADDRESS` 的字段值替换为 `«redacted»`。
- **最小展示：** 面向用户的错误提示仅说明可读原因与建议操作（如「模型接口鉴权失败，请检查 API Key 配置」），绝不把底层堆栈、环境变量或原始请求头倾倒给前端。

## 3. 失败行为（Fail-safe）

| 故障场景 | 系统必须表现出的行为 |
| --- | --- |
| VLM 识别小票超时、接口报错或返回非合规 JSON | 将 `IntakeDraft` 标记为 `failed` 并记录脱敏错误摘要；不写入任何库存数据；前端提示重试或转手动录入。 |
| Agent Tool Call 参数校验失败或连续失败 | 将结构化校验错误回传模型尝试最多 1 次自修复；仍失败则中止该 Tool，告知用户未能完成查询/提案，绝不跳过校验强行执行。 |
| 推荐菜品或待确认动作命中 `UserProfile.allergens` | 核心层确定性校验拦截对应 `PendingAction`（拒绝创建或标记拦截），并在回复中显著提示命中过敏原，同时写入 `AuditEvent`。 |
| 上下文摘要压缩失败或返回非法结构 | 保留上一版有效 `ContextSummary`，退化为按 Token 预算保留最近窗口原始消息，绝不覆盖旧摘要或丢弃 L1/L2/L3 约束。 |
| `apps/server` 在流式对话或确认动作途中异常退出 | SQLite 事务保证原子性，未提交事务自动回滚；草稿与 `PendingAction` 状态在重启后仍保持一致；重启后前端重发确认请求受幂等键保护不重复扣减库存。 |
| 外部模型网络断开或配额耗尽 | 仅对话推理与图片识别降级不可用并清晰提示；本地库存管理、手动入库、画像编辑与餐史查阅保持 100% 可用。 |

## 4. 审计与日志

- **记录内容（`audit_events` 表 + 脱敏日志文件）：**
  - 入库草稿创建、确认（记录来源草稿 ID 与影响库存条目 ID 列表）与取消；
  - `PendingAction` 的创建、批准、拒绝与过期（记录触发会话 ID、Tool 名称与变更前后摘要）；
  - `UserProfile` 过敏原与忌口变更；
  - 过敏原安全拦截事件与模型 Provider 失败降级事件；
  - 外部模型调用元数据（Provider 名、模型名、耗时、估算 Token 消耗与成功/错误码，**不含**明文密钥与隐私原文）。
- **保留与脱敏：** 日志文件按单文件 10MB、最多保留 5 份轮转；所有日志与 `audit_events.payload_json` 写入前强制经过统一脱敏器。

## 5. 安全范围之外（Out of scope）

- **不防御同机同权限本地攻击者：** 若攻击者已获得当前操作系统用户的完全权限，其可直接读取本地文件与环境变量，本应用不试图替代操作系统级磁盘加密或账户隔离。
- **不替代医疗/临床过敏诊断：** 确定性过敏原校验基于用户自行维护的 `UserProfile.allergens` 名称与常见别名匹配，无法识别未标注的复合加工食品隐性成分（如酱料微量坚果）；高敏人群仍需人工复核食品配料表。
- **不直接暴露公网：** v1 不内置公网 TLS 终止、DDoS 防护或多租户 RBAC；如需远程访问，用户应通过自有安全隧道（如 Tailscale / WireGuard）接入，而非直接将服务端口暴露到公网。
