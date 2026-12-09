# ADR 0017: 首次使用新手引导采用租户画像持久化与非阻塞三步内联向导

- 状态：Accepted
- 日期：2026-12-09
- 关联：[docs/spec/01-product.md](../spec/01-product.md)、[docs/spec/02-architecture.md](../spec/02-architecture.md)、[docs/spec/03-security.md](../spec/03-security.md)、[ADR 0006](0006-single-process-tenant-per-directory-multi-user.md)、[ADR 0007](0007-chatgpt-inspired-mobile-first-web-ui-system.md)

## 背景（Context）

新用户凭邀请码注册或首次登录后，直接面对空白对话页时存在三类冷启动摩擦：

1. **饮食安全红线与厨房条件为空：** 若未提前配置过敏原、忌口、默认用餐人数、厨具与常备调料，首轮推荐易偏离家庭条件，甚至漏设过敏原硬拦截约束。
2. **不熟悉低摩擦入库与写前确认机制：** 新用户不清楚除拍小票外还可以对话口述加菜，也不了解扣库存/记餐史先弹确认卡片（`PendingAction`）的设计。
3. **多用户与多端状态边界：** 在家庭或亲友共用设备以及手机 PWA / 桌面浏览器跨端切换场景下，必须明确「已完成新手引导」的存储边界，避免重复打扰或跨账号串状态。

## 决策（Decision）

- **引导完成状态持久化在租户业务库 `UserProfile`：**
  - 在租户独占 SQLite 库 `user_profiles` 新增单向迁移列 `onboarding_completed_at TEXT`（`0003_user_onboarding`），并在 `packages/protocol` 中扩展 `UserProfile.onboardingCompletedAt`（默认 `null`）与 `UpdateUserProfileInput.completeOnboarding`（布尔触发，由服务端以权威时钟写入时间戳，支持幂等完成与置 `false` 重置重看）。
  - 严禁将引导状态或画像草稿写入浏览器 `localStorage` / `sessionStorage`，严格遵守 [03-security.md](../spec/03-security.md) 不在浏览器持久化业务数据的多用户安全边界；同时 `profile_propose_update` Agent Tool 不暴露该字段，确保仅由用户显式操作更新。
  - 首次完成或跳过引导时写入脱敏审计事件 `profile.onboarding_completed`。
- **采用非阻塞、可跳过、可重访的三步内联引导向导：**
  - 当已登录用户的 `onboardingCompletedAt === null` 且当前会话为空时，在首页「今天吃什么」主画布居中展示符合 [ADR 0007](0007-chatgpt-inspired-mobile-first-web-ui-system.md) 设计语言的三步内联卡片：
    1. **安全与人数：** 过敏原（硬约束）与忌口快选/自定义、默认用餐人数与耗时偏好；
    2. **厨具与调料：** 家庭常用厨具与常备基础调料（支持一键全选）；
    3. **上手指南与起航：** 简明说明拍小票、口述加菜与写前确认/过敏原硬拦截机制（管理员未配共享 Key 时附柔和跳转提示），提供「保存并去拍小票」（跳转库存页自动唤起小票识别）与「保存并开始对话」双入口。
  - 全程支持右上角一键「跳过引导」，不设全屏遮罩锁死侧边栏与移动端底栏（不打断管理员初始化配置或熟手直接跳转）；并在「画像与设置」页头提供「重新查看新手引导」入口，支持随时回看与更新。

## 备选方案（Alternatives）

- **仅在浏览器 `localStorage` 记录引导完成标记：** 跨设备（桌面与手机 PWA）会重复弹出，且在同一设备切换亲友账号时易出现跨账号残留，违背 [03-security.md](../spec/03-security.md) 的隔离约束。
- **使用全屏强阻塞遮罩弹窗或按钮高亮导览（Spotlight Tour）：** 强制阻断侧边栏会打断首位管理员进入「管理后台」配置共享 Key 的流程，且高亮定位导览在移动端/桌面端响应式布局下维护脆弱，也无法同步解决过敏原与厨具冷启动建档的核心价值。
- **把引导状态存入中心控制面 `control.db` 的 `users` 表：** 引导状态强耦合于饮食画像（过敏原、厨具、调料）的一次性提交，放进租户独占 `user_profiles` 可在单次 `PUT /api/v1/profile` 中原子完成，并保持 `control.db` 不承载业务状态的分层边界（见 [ADR 0006](0006-single-process-tenant-per-directory-multi-user.md)）。

## 后果（Consequences）

- **正面收益：** 新用户 30 秒即可完成过敏原红线与厨房冷启动建档并直达拍小票或对话；跨端状态一致、物理租户隔离、对管理员和熟手零强制阻断。
- **代价与约束：** 需同步更新 `packages/protocol`、`ProfileService`、`SqliteProfileRepository` 与 SQLite 迁移 `0003_user_onboarding`；升级自旧版本的存量用户在首次进入时会见到一次可随时跳过的引导卡片。
