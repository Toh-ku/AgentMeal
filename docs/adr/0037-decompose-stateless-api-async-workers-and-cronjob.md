# ADR 0037: 拆解为无状态 Core API、独立异步 Worker 群组与 K8s CronJob

- 状态：Accepted
- 日期：2026-12-25
- 影响规范：01, 02, 03, 04, 05, 06, 07
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[ADR 0006](0006-single-process-tenant-per-directory-multi-user.md)、[ADR 0008](0008-tenant-pool-refcount-conversation-lock-and-graceful-shutdown.md)、[ADR 0026](0026-webhook-gateway-boundary-and-lightweight-reminder-sweep.md)、[ADR 0031](0031-detached-conversation-runs-sse-reattach-and-per-conversation-web-store.md)、[ADR 0032](0032-operator-based-receipt-intake-pipeline.md)、[ADR 0035](0035-adopt-minio-object-storage-and-presigned-direct-upload.md)、[ADR 0036](0036-adopt-kafka-event-bus-and-redis-coordination.md)

## 背景（Context）

原单进程 `apps/server` 同时承载同步 HTTP CRUD、长耗时 Agent 推理、小票 VLM 识别、上下文压缩与 5 分钟 `setInterval` 定时巡检。任何长耗时任务或节点重启都会拖累接口响应、中断 SSE 流，多副本部署更会引发重复巡检与并发冲突。

## 决策（Decision）

- **拆分四个独立运行服务与独立定时任务：**
  1. **`apps/server`（Core API，纯无状态多副本）：** 仅负责认证鉴权、库存/餐史/采购/画像同步接口、小票预签名签发、受理异步请求及 SSE 订阅透传，不再承载任何模型推理或后台定时器。
  2. **`apps/worker-agent`（独立对话推理 Worker）：** 消费 Kafka 对话指令并执行 Pi Agent Loop 与 Tool 调用，持续将有序 SSE 事件写入 Kafka 并经 Redis Pub/Sub 通知；任意 API 副本可按 `afterSeq` 无损续流，强杀任意 API 副本对话不断流不丢字（若强杀推理 Worker 节点，则由租约超时与 Kafka 重平衡安全收敛状态并释放会话锁）。
  3. **`apps/worker-receipt`（独立小票识别 Worker）：** 消费 Kafka `receipt.jobs`，从 MinIO 读取原图并驱动全面异步化改造后的 `ReceiptPipeline`（暴露算子级 `onProgress` 进度回调）；PG 新增 `receipt_jobs` 持久化状态机表支撑刷新恢复与幂等防重，API 受理提交即返回 `202 Accepted { jobId }`。
  4. **`apps/worker-async`（Outbox 异步事件 Worker）：** 基于 PostgreSQL **Transactional Outbox（`outbox_events` → Kafka）** 异步执行上下文滚动压缩（按 `compacted_up_to_message_id` 乐观锁防并发覆盖）、临期 Webhook 投递与其他异步副作用，失败按退避重试后入 DLQ。
  5. **K8s CronJob：** 彻底移除 API 进程内 `setInterval` 巡检，改由独立 CLI 入口交由 K8s CronJob 调度临期扫描、过期清理与孤儿对象巡检，并以 Redis 互斥锁防重入。
- **不变量红线不变：** 小票产出仍落为 `pending_review` 状态 `IntakeDraft` 人工确认入库；Agent 写操作仍走 `PendingAction` 门禁；过敏原确定性拦截绝不降级。
- **取代关系：** 实施生效后取代 [ADR 0006](0006-single-process-tenant-per-directory-multi-user.md)、[ADR 0008](0008-tenant-pool-refcount-conversation-lock-and-graceful-shutdown.md)、[ADR 0026](0026-webhook-gateway-boundary-and-lightweight-reminder-sweep.md)（进程内巡检部分）与 [ADR 0031](0031-detached-conversation-runs-sse-reattach-and-per-conversation-web-store.md)（进程内 `ConversationRunManager` 部分）。

## 备选方案（Alternatives）

- **将对话 Agent Loop 留在 Core API 进程内：** 架构更简单，但 API 节点不再纯无状态，强杀或滚动更新正在推理的 API 副本会直接打断上游流。
- **小票任务状态仅存 Redis 不建 `receipt_jobs` 表：** TTL 过期或页面刷新后丢失失败原因与草稿映射，且缺少事务级幂等保障。

## 后果（Consequences）

- **正面收益：** API 网关与重计算/长连接推理彻底解耦，各 Worker 可按队列负载独立扩缩容；多副本下定时任务零重复触发。
- **代价与约束：** 需维护多服务部署拓扑、跨进程链路追踪（`traceId`）、Outbox 投递延迟监控以及 `ReceiptPipeline` 的异步化与进度回调改造。
