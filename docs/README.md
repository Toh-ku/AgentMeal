# 文档总览

本目录采用精简三段式结构：**统一系统规范（What）** + **架构决策记录（Why）** + **实施计划历史（How）**。

| 入口 | 回答什么问题 | 维护方式 |
| --- | --- | --- |
| [SPEC.md](SPEC.md) | **What**：产品边界、分布式架构、安全红线、核心子系统、表总览、E2E 验收矩阵、术语与版本历史 | 每次行为或契约变更同步更新 |
| [adr/README.md](adr/README.md) | **Why**：关键权衡取舍的架构决策记录（Accepted 后正文不可变） | 涉及多方案权衡时先起草 `Proposed` ADR |
| [plans/README.md](plans/README.md) | **How**：分步实施与验证计划（保留完整执行历史） | 编码前编写，完成后更新状态 |

## 变更流转

1. 涉及多方案权衡时，先新增 `Proposed` ADR 并登记到 [adr/README.md](adr/README.md)。
2. 规范稳定后在 `plans/` 中拆解可执行步骤，代码、测试与 [SPEC.md](SPEC.md) 在同一次提交中演进。
3. 写作保持简体中文、单 H1、相对路径链接，并由 `pnpm check:docs` 自动校验。
