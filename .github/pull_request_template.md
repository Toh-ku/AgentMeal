<!--
PR 标题请遵循 Conventional Commits：`type(scope): 用户看到的变化`
type 仅限：feat | fix | docs | refactor | test | chore | build | ci | perf
请保留下方全部小节；不适用的小节请填写「无」，不要删节。
-->

## 变更摘要

<!-- 说明本次变更解决了什么问题、为什么这样改。一个 PR 只完成一个逻辑变更。 -->

## 关联 Issue

<!-- 使用 Closes #N 或 Refs #N 关联对应 Issue；如无对应 Issue 请填「无」。 -->

无

## 文档与契约同步

<!-- 如改动了系统行为、契约、架构边界或计划进度，请勾选并列出同步更新的文件；不适用请说明「无」。 -->

- [ ] `docs/spec/` 规范页与 `packages/protocol` 已同步（或本次不适用）
- [ ] 新增/更新 ADR 并已登记到 `docs/adr/README.md`（或本次不适用）
- [ ] `docs/spec/04-delivery.md` E2E 验收场景表与对应测试已同步（或本次不适用）
- [ ] `docs/plans/README.md` 与 `README.md` 已按需同步（或本次不适用）

## 验证表

<!-- 仅列出实际执行过的命令、真实结果和运行环境；跳过、失败或未运行必须如实填写，严禁编造。 -->

| 命令 | 结果 | 运行环境 | 备注 |
| --- | --- | --- | --- |
| `pnpm check:docs` | 未运行 | - | - |
| `pnpm check:deps` | 未运行 | - | - |
| `pnpm typecheck` | 未运行 | - | - |
| `pnpm test` | 未运行 | - | - |
| `pnpm build` | 未运行 | - | - |
| `pnpm test:e2e:web` | 未运行 | - | - |

## 风险区

<!-- 触及以下任一项时必须勾选，并在下方用一句话说明为何仍然安全；均未触及则保持不勾选并写「无」。 -->

- [ ] 触及安全边界（认证、多租户隔离、过敏原硬拦截、HTTP 安全头/同源校验）
- [ ] 触及写操作确认门禁（`IntakeDraft` / `PendingAction`）或核心契约（`packages/protocol`）
- [ ] 触及密钥存储、日志脱敏或隐私原图生命周期
- [ ] 触及数据库迁移、备份脚本或其他不可逆操作

**安全说明：** 无
