# ADR 0025: 取消普通用户个人模型 API 配置，统一使用管理员共享模型配置

- 状态：Accepted
- 日期：2026-12-13
- 影响规范：01, 02, 03, 04, 07, 08
- 关联：[docs/spec/00-baseline.md](../spec/00-baseline.md)、[docs/spec/01-product.md](../spec/01-product.md)、[docs/spec/02-architecture.md](../spec/02-architecture.md)、[docs/spec/03-security.md](../spec/03-security.md)、[docs/spec/04-delivery.md](../spec/04-delivery.md)、[ADR 0006](0006-single-process-tenant-per-directory-multi-user.md)、[ADR 0010](0010-quota-reservation-rollback-and-timezone-reset.md)、[ADR 0022](0022-encrypted-secret-tables-with-key-rotation.md)

## 背景（Context）

[ADR 0006](0006-single-process-tenant-per-directory-multi-user.md) 引入了「管理员共享模型 Key + 每日配额 + 可选个人 BYOK 覆盖」机制。但结合 [01-product.md](../spec/01-product.md) 的核心定位，目标终端用户是**不折腾技术、凭邀请码免部署开箱即用的日常做饭人群**（亲友或小家庭），维护者进一步明确终端用户不应被暴露任何 API Key、Base URL 或模型 ID 等开发者概念：

1. **产品心智过重：** 在「画像与设置」页向普通用户展示 Provider、Base URL、Chat/Vision Model 与 API Key 表单，既增加认知负担，也与“零门槛开箱即用”的体验背道而驰。
2. **工程双源复杂度高：** 为支持 BYOK，后端需维护 `EffectiveSecretStore` 双源凭据合并（个人优先、共享回退）、按个人 Key 旁路配额判断、个人密钥状态巡检（`hasPersonalApiKey`）以及 `user_secrets` 内模型凭据与 Webhook 凭据混存，放大安全审计与 [ADR 0022](0022-encrypted-secret-tables-with-key-rotation.md) 的实现复杂度。

## 决策（Decision）

- **统一使用管理员共享模型配置（移除用户级 BYOK）：**
  - 全系统仅保留管理员在控制面配置的唯一模型服务配置（对话模型、视觉模型、Provider、Base URL 与 API Key），所有用户（含普通用户与管理员日常使用）统一走该共享模型服务。
  - 移除服务端 `EffectiveSecretStore` 双源凭据解析及租户级 `personalProviderSettingsService`。
- **移除普通用户 API 配置入口与相关契约：**
  - 移除普通用户写模型配置接口 `PUT /api/v1/settings/provider` 与前端「画像与设置」页的个人模型/API Key 表单。
  - 普通用户仅可通过只读接口查看模型服务是否就绪及当日个人配额用量，绝不可读取或修改任何模型 Provider 配置与密钥信息；`QuotaStatusView.source` 收敛为 `shared_quota | unconfigured`（移除 `personal_key`）。
  - 管理后台 `AdminUserSummary` 与 `TenantStorageInspector` 移除 `hasPersonalApiKey` 字段。
- **配额与降级保持单一清晰口径：**
  - 所有 AI 调用（对话与小票识别）统一经由 `QuotaService` 执行每日配额预留与失败无输出自动回滚（延续 [ADR 0010](0010-quota-reservation-rollback-and-timezone-reset.md)）；若个别用户需要更高额度，由管理员在后台直接调高其每日配额，不再引导用户自行填 Key。
  - 共享模型未配置或当日配额用尽时，返回明确提示引导联系管理员，本地库存、餐史、采购清单与画像功能保持 100% 可用。
- **与 [ADR 0022](0022-encrypted-secret-tables-with-key-rotation.md) 的职责收敛与规范联动：**
  - `system_secrets` 专职存储管理员共享模型配置密文；`user_secrets` 职责收敛为**仅存储用户可选的临期提醒 Webhook 凭据**，彻底与模型凭据解耦。
  - 本 ADR 接受后，将 `影响规范` 更新为 `01, 02, 03, 04`，同步修订 [00-baseline.md](../spec/00-baseline.md)（递增基线版本）及对应规范与 [Plan 014](../plans/014-encrypted-secret-tables-and-master-key-rotation.md)。

## 备选方案（Alternatives）

- **保留 BYOK 但默认折叠到“高级设置”：** 仍需在前后端、协议契约、配额旁路、密文存储与 E2E 测试中长期维护整套双源分支与边界逻辑，复杂度并未消除。
- **仅允许管理员在后台为单个用户绑定独立 API Key：** 当前自托管定位面向 2–100 人小圈子，共享池 + 按用户调额已完全满足成本控制与差异化额度需求，按人维护多套第三方 Key 徒增管理员运维负担。

## 后果（Consequences）

- **正面收益：**
  - 普通用户设置页彻底告别 API Key / Base URL / 模型名等技术术语，聚焦饮食画像、隐私清理与可选提醒，产品体验更纯粹；
  - 消除 `EffectiveSecretStore`、配额旁路、个人 Key 状态巡检与 `PUT /api/v1/settings/provider`，显著收窄密钥攻击面并直接简化 [Plan 014](../plans/014-encrypted-secret-tables-and-master-key-rotation.md) 实施复杂度；
  - 管理员对全站模型路由与调用成本拥有唯一、可预测的控制点。
- **代价与约束：**
  - 具有自备 API Key 意愿的极客用户无法再通过个人 Key 绕过管理员每日配额，需由管理员在后台为其单独上调配额；
  - 需同步调整既有 BYOK 相关协议字段、测试（如 `invite-auth-quota.test.ts`）与 [Plan 014](../plans/014-encrypted-secret-tables-and-master-key-rotation.md) / [Plan 015](../plans/015-consistent-backup-restore-orphan-cleanup-and-legacy-migration.md) 中的对应描述。
