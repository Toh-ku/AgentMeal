# ADR 0018: 客户端小票预压缩与服务端多图合并入库草稿

- 状态：Accepted
- 日期：2026-12-09
- 关联：[docs/spec/01-product.md](../spec/01-product.md)、[docs/spec/02-architecture.md](../spec/02-architecture.md)、[docs/spec/03-security.md](../spec/03-security.md)、[ADR 0003](0003-vlm-draft-confirm-ingestion.md)、[ADR 0009](0009-http-hardening-model-timeouts-and-sse-keepalive.md)

## 背景（Context）

日常用手机拍摄超市小票或截取生鲜 App 订单时，存在两个高频实际痛点：

1. **手机原图体积过大，移动网络上传慢：** 现代手机直拍小票照片常达 4–9 MB，在蜂窝网络下经 Cloudflare Tunnel 上传并等待 VLM 识别耗时长、易超时断流；同时服务端也不宜引入 Sharp/ImageMagick 等原生 C++ 依赖。
2. **超长小票/长订单无法单张拍清：** 商超一次采购常有 15–30 件商品，单张远拍热敏小字模糊不可辨认，必须分段拍 2–4 张；现有接口仅接受单张图片，用户只能反复上传并分别核对多个零散草稿，且在两张图衔接处容易重复入库。

## 决策（Decision）

- **客户端预压缩 + 服务端零信任硬校验：**
  - `apps/web` 在选择或拍摄图片后，通过浏览器原生 `createImageBitmap` 与 `<canvas>` 执行零依赖预压缩：仅当图片长边超过 `2048px` 或体积超过 `600 KB` 时等比缩放至长边 `<= 2048px` 并以 JPEG `0.85` 质量重编码（透明区域铺白底，压缩后若反增体积则保留原图）；若浏览器不支持或图片解码异常，**透明回退为原图上传**，绝不阻断入库。
  - `apps/server` 保持零信任边界不变：继续严守单请求总包体上限 `11 MB`（`DEFAULT_UPLOAD_BODY_LIMIT_BYTES`）、本次图片总大小上限 `10 MB` 以及逐张魔数校验（JPEG / PNG / WebP）。
- **超长小票多图原生合并进单份 `IntakeDraft`：**
  - `POST /api/v1/intake-drafts/from-image` 向后兼容单张 `file` 与多张 `files`（最多 **4 张**，`MAX_RECEIPT_IMAGES_PER_DRAFT = 4`），同一张超长小票的多图合并计 **1 次**共享 `vision` 配额（失败或超时继续自动回滚）。
  - `PiVisionIntakeProvider` 将全部图片按用户确认的顺序作为多个独立 `image` block 放入同一轮多模态 VLM 请求中，并由 Prompt 显式要求「合并同一张超长小票/订单的分段图片，自动去除相邻图片重叠拍摄的重复条目」。
  - 在租户 SQLite 库新增迁移 `0004_intake_draft_images`（`intake_draft_images(draft_id, receipt_image_id, sort_order)`），保留 `intake_drafts.receipt_image_id` 指向首图向后兼容，并在 `IntakeDraft.receiptImageIds` 暴露完整图片 ID 列表。
  - 隐私原图统计与清理（`getReceiptStorageStats` / `purgeReceiptImages`）覆盖草稿关联的全部图片：草稿处于 `pending_review` 时全部图片受保护，确认/取消后随清理动作一并物理删除，不留孤儿文件。
- **单图零退步、多图顺手的前端交互：**
  - 选 1 张图时自动预压缩并立即触发识别（零额外点击）；
  - 一次多选 2–4 张，或切换到「多图合并」模式逐张续拍/添加（适配手机相机单次仅拍 1 张的限制）时，展示带缩略图、顺序调整、删除与压缩体积反馈的待合并队列，用户点击「合并识别」后仍统一落为 `pending_review` `IntakeDraft` 人工确认入库。

## 备选方案（Alternatives）

- **前端将多张竖图垂直拼接成一张超高长图再上传：** 3–4 张 2048px 竖图拼接后纵横比极端（如 `1200 × 8000`），会被主流 VLM 内部强行缩放到固定长边，导致小票小字严重糊化、识别准确率骤降；多 `image` block 原生输入能保留每段高清分辨率。
- **每张分段小票分别调一次 VLM 再在后端做文本字符串去重：** 既消耗多倍 `vision` 配额与时延，又难以处理同一行商品在两张图中被截断或识别出细微字面差异的去重问题；单次多模态联合理解准确度与成本更优。
- **在服务端引入 Sharp 做图片转码压缩：** 引入平台原生二进制依赖破坏纯 TS + Node 内置极简部署，且无法减少手机到 MiniPC 的上行传输耗时。

## 后果（Consequences）

- **正面收益：** 手机拍小票上传体积通常下降 70%–90%，弱网上传显著提速；超长商超小票与多屏生鲜订单截图可在单次核对中完成去重入库，且完整延续人工确认门禁与原图隐私清理闭环。
- **代价与约束：** 需维护 SQLite 迁移 `0004_intake_draft_images` 与 `IntakeDraftRepository` 多图关联查询；多图合并上限锁定为 4 张以兼顾 VLM 视觉 Token 成本与 10 MB 总大小安全边界。
