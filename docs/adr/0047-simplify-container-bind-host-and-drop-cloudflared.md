# ADR 0047: 容器默认监听 `0.0.0.0` 并移除 `docker-compose.yml` 的 `cloudflared` 侧车

- 状态：Accepted
- 日期：2026-12-25
- 影响规范：02, 03, 04
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[ADR 0037](0037-decompose-stateless-api-async-workers-and-cronjob.md)、[ADR 0040](0040-adopt-kustomize-hpa-and-stdout-json-logging.md)

## 背景（Context）

`apps/server/src/bind-host.ts` 的回环地址白名单（默认 `127.0.0.1`）与 `docker-compose.yml` 中的 `cloudflared` profile 均源自旧版单机 mini 主机裸跑并通过 Cloudflare Tunnel 暴露的假设（原 ADR 0006）。在标准容器与 Kubernetes 架构中，服务进程位于私有容器网络内，网络边界由 Nginx/Ingress 与宿主机端口映射控制，上述历史封装已属冗余。

## 决策（Decision）

- **简化服务监听地址解析：** 移除 `apps/server/src/bind-host.ts` 及对应白名单单测，所有容器服务统一采用 `process.env.HOST?.trim() || "0.0.0.0"` 作为默认监听地址（`docker-compose.yml` 宿主机端口映射仍保持默认 `127.0.0.1:8080:8080` 以防意外裸露）。
- **移除 `cloudflared` 应用内侧车：** 从 `docker-compose.yml`、`.env.example` 与 `.github/workflows/ci.yml` 移除 `cloudflared` profile 与 `CLOUDFLARE_TUNNEL_TOKEN` 环境变量；公网隧道接入归属宿主机外围运维，不耦合在应用编排清单中。

## 备选方案（Alternatives）

- **继续在 `docker-compose.yml` 保留可选 `tunnel` profile：** 虽不默认启动，但持续在 CI 校验、环境变量模板与文档中携带特定厂商隧道包袱。

## 后果（Consequences）

- **正面收益：** 容器服务监听行为与 K8s/Docker 惯例一致，编排清单与 CI 更纯粹、不绑定特定隧道供应商。
- **代价与约束：** 裸机直接运行 `apps/server` 时如需仅监听回环，显式传入 `HOST=127.0.0.1` 即可。
