# ADR 0001: 记录架构决策

- 状态：Accepted
- 日期：2026-12-05
- 关联：[docs/README.md](../README.md)

## 背景（Context）

本项目采用「文档先行」方式启动：先明确设计再编写代码，并且大量实现工作将由遵循实施计划的 Coding Agent 完成。无论对 Agent 还是后续维护者而言，只知道系统「是什么」远远不够，还必须知道「为什么这样选、排除过哪些方案」，才能避免在后续迭代中反复推翻既有前提。

## 决策（Decision）

- 凡是**难以逆转、跨越模块/进程边界、或在多个合理方案中择一**的技术与产品决策，均以 ADR（Architecture Decision Record）形式记录在 `docs/adr/`。
- **文件命名：** `NNNN-kebab-case-slug.md`（四位递增编号，合入主干分支时占用下一个可用编号）。
- **固定格式：** 一级标题 `# ADR NNNN: <标题>`，紧跟元数据（`状态`、`日期`、`关联`），正文包含固定四节：`背景（Context）`、`决策（Decision）`、`备选方案（Alternatives）`、`后果（Consequences）`。新建请复制 [TEMPLATE.md](TEMPLATE.md)。
- **状态流转：** `Proposed`、`Accepted`、`Superseded by NNNN`、`Rejected`。
- **不可变原则：** 一旦 ADR 变为 `Accepted`，除状态行与关联链接外不再编辑正文。若决策变更，新增一篇 ADR 取代旧记录，并将旧记录状态改为 `Superseded by NNNN`。
- **职责边界：** ADR 解释「为什么做这个决定」；系统当前实际行为以 `docs/spec/` 为准，最终事实以代码与测试为准。

## 备选方案（Alternatives）

- **只维护一张单行决策表：** 篇幅过短，无法保留决策背景、权衡过程与被否决的备选方案。
- **不写 ADR，只保留实施计划（plans）：** 计划记录的是「怎么一步步做」，而非「为什么定下这条架构边界」，事后追溯成本高。

## 后果（Consequences）

- 每项关键决策需要多花几分钟写清理由；各规范页顶部在「适用 ADR」中显式引用相关 ADR。
- [docs/adr/README.md](README.md) 维护总索引表，每一篇 `NNNN-*.md` 都必须登记在册（由 CI 自动检查）。
