# ADR 0045: 从 `apps/server` 剥离 Node 静态前端托管，统一由边缘层提供 SPA

- 状态：Accepted
- 日期：2026-12-25
- 影响规范：02, 04
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[ADR 0037](0037-decompose-stateless-api-async-workers-and-cronjob.md)、[ADR 0040](0040-adopt-kustomize-hpa-and-stdout-json-logging.md)

## 背景（Context）

`apps/server` 仍保留源自 v0.1 单进程一键启动的 `mountStaticWebDist()` 与 `webDistDir` 逻辑（约 200 行手写 MIME 映射、路径穿越防护与 SPA 回退）。在 v1.0.0 容器化架构下，前端构建产物已由独立 `nginx`（`Dockerfile` `target: web`）及 K8s Ingress 托管，API 进程兼职返回 HTML/JS 违背前后端与网关职责分离。

## 决策（Decision）

- **剥离 `apps/server` 静态文件托管：** 删除 `apps/server/src/app.ts` 中的 `mountStaticWebDist()`、静态 MIME 映射与 `CreateServerAppOptions.webDistDir`，移除 `apps/server/src/main.ts` 对 `AGENTMEAL_WEB_DIST_DIR` / `apps/web/dist` 的探测及 `apps/server/test/static-hosting.test.ts`。
- **明确边缘层职责：** 生产与本地容器部署统一由 `nginx`（`target: web`）提供 SPA 静态资源并反代 `/api/*` 与 `/s3/*`；本地开发由 Vite Dev Server 代理 `/api`；Playwright 浏览器 E2E 测试夹具（`tests/e2e/helpers/web-e2e-server.ts`）直接在其本地边缘代理层静态托管 `apps/web/dist`，真实模拟生产拓扑。

## 备选方案（Alternatives）

- **保留 `apps/server` 静态托管作为备用兜底：** 维护两套 SPA 托管与路径防护逻辑，且易在测试中掩盖 Nginx 边缘层配置差异。

## 后果（Consequences）

- **正面收益：** `apps/server` 成为纯粹的 JSON + SSE API 服务，代码更轻、攻击面更小；E2E 测试拓扑与生产 Nginx 边缘代理一致。
- **代价与约束：** 单独启动 `apps/server` 不再直接返回前端页面，需通过 Nginx 或 Vite 访问 Web UI。
