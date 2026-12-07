# ADR 0009: HTTP 入口防护、上游模型超时与 SSE 串行保活策略

- 状态：Accepted
- 日期：2026-12-07
- 关联：[docs/spec/02-architecture.md](../spec/02-architecture.md)、[docs/spec/03-security.md](../spec/03-security.md)、[ADR 0005](0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md)、[ADR 0006](0006-single-process-tenant-per-directory-multi-user.md)

## 背景（Context）

系统通过 Cloudflare Tunnel 暴露在公网后，直接面对不稳定移动网络、反向代理超时机制与恶意扫描请求。当前实现存在三处明显的边缘健壮性缺口：

1. **HTTP 请求体无前置硬上限与安全头缺失：** `apps/server/src/app.ts` 的小票上传路由在进入 `LocalImageStore` 的 10MB 校验前直接调用 `c.req.formData()` 与 `file.arrayBuffer()`，超大请求体会先完整进入 Node 进程内存；JSON 接口亦无请求体上限。此外，响应未设置 `CSP`、`X-Content-Type-Options`、`X-Frame-Options` 等安全头，写接口未校验请求 `Origin`。
2. **外部模型调用缺少服务端强制超时：** `PiAgentRuntime` 与 `PiVisionIntakeProvider` 仅依赖调用方取消信号，未叠加服务端硬超时；当上游模型厂商接口出现 TCP 半开或长期无响应时，HTTP/SSE 连接与租户句柄会被无限期占住。
3. **SSE 写入并发乱序风险与隧道空闲断流：** `apps/server/src/app.ts` 当前将多个 `stream.writeSSE(...)` 推入数组并发执行，而非严格串行队列，在高频 `text_delta` 与慢网络下可能乱序或忽略已断开连接；同时 Cloudflare Tunnel 对长时间无数据帧下发的 SSE 会在约 100 秒后断流（常见于多轮 Tool Call 或慢推理模型）。

## 决策（Decision）

- **HTTP 层请求体硬上限：**
  - 对普通 JSON/表单 API 统一施加请求体上限中间件（默认 `1 MB`），超限直接返回 `413 PAYLOAD_TOO_LARGE`；对 `/api/v1/intake-drafts/from-image` 单独施加 multipart 体积上限（`11 MB`，预留表单开销），在解析进内存前拦截超大上传。
- **安全响应头与写接口同源校验：**
  - 所有 HTTP 响应统一附加 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: same-origin` 与最小权限 `Content-Security-Policy`（允许同源脚本/样式、内联必要样式与图片 `blob:/data:` 预览，禁止外部脚本与 `frame-ancestors 'none'`）。
  - 对使用 Cookie 鉴权的写操作方法（`POST` / `PUT` / `PATCH` / `DELETE`），当请求携带 `Origin` 头时，校验其与请求 `Host`（结合 `AGENTMEAL_TRUST_PROXY=1` 下的 `X-Forwarded-Host` / `X-Forwarded-Proto`）同源，不匹配则返回 `403 FORBIDDEN`，与 `SameSite=Lax` 形成纵深 CSRF 防护。
- **上游模型调用服务端硬超时：**
  - 通过环境变量可配置超时上限：对话单回合默认 `90_000 ms`（`AGENTMEAL_CHAT_TIMEOUT_MS`），视觉识别默认 `60_000 ms`（`AGENTMEAL_VISION_TIMEOUT_MS`）。
  - 使用 `AbortSignal.any([clientSignal, AbortSignal.timeout(timeoutMs)])` 透传给 Pi SDK；超时后返回标准可重试错误（对话推送 SSE `error` 事件，小票识别按既有 Fail-safe 规则标记草稿 `failed`）。
- **SSE 严格串行写队列与定时保活心跳：**
  - 将 `stream.writeSSE` 改为单条串行 Promise 链（`writeChain = writeChain.then(...)`），在客户端 `aborted` 后静默短路后续写入，避免并发乱序与未捕获流异常。
  - 在 SSE 生命周期内启动每 `20 秒` 一次的心跳注释帧（如 SSE comment `ping`），并在对话结束或连接中断时在 `finally` 中清除定时器，防止 Cloudflare Tunnel 或移动运营商 NAT 提前断开长连接。

## 备选方案（Alternatives）

- **仅依赖 Cloudflare WAF / 边缘配置限制包体与安全头：** 无法保护直连本地/内网调试环境，且部署者需要额外维护多处 Cloudflare 规则，违背应用自身“默认安全”原则。
- **引入复杂双提交 CSRF Token 机制：** 在已有 `HttpOnly` + `SameSite=Lax` Cookie 的前后端同源 SPA 中，增加额外 Token 握手与过期刷新复杂度收益有限；校验 `Origin`（及无 `Origin` 时的 `Sec-Fetch-Site`）已能覆盖现代浏览器跨站写请求防护。
- **改用 WebSocket 替代 SSE：** WebSocket 会引入连接状态管理、重连协议与心跳协商复杂度；本产品流式输出本质为单向服务端推送，补齐串行队列与保活后的 SSE 更简洁稳定。

## 后果（Consequences）

- **正面收益：**
  - 消除大包内存耗尽、上游挂死拖垮连接池与 Cloudflare Tunnel 断流三大公网运行隐患。
  - 显著提升浏览器侧 XSS/点击劫持/CSRF 纵深防御能力。
- **代价与约束：**
  - `Origin` 校验在本地 Vite 代理开发与反向代理场景下需正确识别 `X-Forwarded-Host` / `X-Forwarded-Proto`，并补充自动化测试避免误拦截合法流量。
  - 前端 SSE 解析器需确保正常忽略 SSE 注释心跳行（`: ...`），与标准 EventSource 规范一致。
