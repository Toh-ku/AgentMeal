# ADR 0035: 采用 MinIO 对象存储与同域反代预签名直传取代本地磁盘附件

- 状态：Accepted
- 日期：2026-12-25
- 影响规范：02, 03, 04, 07
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[ADR 0021](0021-unify-single-sqlite-database-and-flat-storage.md)、[ADR 0024](0024-consistent-backup-restore-and-receipt-storage-governance.md)、[ADR 0037](0037-decompose-stateless-api-async-workers-and-cronjob.md)

## 背景（Context）

当前小票与订单截图经 `multipart/form-data` 穿透 API 进程内存后写入本机 `<DATA_DIR>/receipts/` 目录。在多副本 API 与独立 `worker-receipt` 架构下，本地磁盘无法跨节点共享，且大体积图片上传占用 API 带宽与内存。

## 决策（Decision）

- **彻底下线本地磁盘存储：** 移除 `LocalImageStore`，新增 `packages/adapters/src/s3/` 对接 S3 兼容对象存储（MinIO），并在 `packages/core` 抽象 `ObjectStorage` 端口（含预签名 URL 签发、对象流式读取与删除）。
- **同域反代预签名直传：**
  - Core API 提供预签名上传 URL 签发接口，前端直传原图至 MinIO 后仅向业务接口提交 `objectKey` 元数据，API 进程零图片二进制穿透；
  - Nginx / K8s Ingress 统一提供同域反代路径指向 MinIO，API 使用外部可达的 `S3_PUBLIC_ENDPOINT` 签发预签名 URL，确保签名 `Host` 一致且免额外 CORS 与独立证书配置。
- **零信任二次校验与治理：** 下游 `worker-receipt` 从 MinIO 拉取对象后仍强制执行魔数、文件头与字节上限校验；原图留存清理与孤儿对象扫描迁移至独立定时任务执行。
- **取代关系：** 实施生效后取代 [ADR 0021](0021-unify-single-sqlite-database-and-flat-storage.md)（扁平附件目录部分）与 [ADR 0024](0024-consistent-backup-restore-and-receipt-storage-governance.md)（本地原图备份与清理部分）。

## 备选方案（Alternatives）

- **API 代理中转上传至 MinIO：** 无需处理预签名外部端点，但图片二进制仍穿透 Core API 内存与带宽，影响 API 吞吐。
- **为 MinIO 分配独立公网子域名：** 需额外维护独立域名解析、TLS 证书与 MinIO CORS 策略，增加本地 Docker 与 K8s 部署复杂度。
- **使用 K8s `ReadWriteMany` 共享卷（NFS/PVC）：** 强绑定存储类且高并发小文件性能与对象生命周期治理弱于 S3 协议。

## 后果（Consequences）

- **正面收益：** 小票上传带宽与内存从 Core API 彻底卸载；多副本 API 与异步 Worker 天然共享对象存储，并可直接兼容公有云 S3/OSS/R2。
- **代价与约束：** 上传流程由单步请求变为「签发预签名 URL → 直传对象存储 → 提交任务」三步协议，需同步更新前端上传组件与 `S3_PUBLIC_ENDPOINT` 反代配置。
