# 参考项目

本项目只参考下列项目的设计思想与工程实践，不直接复制许可证不兼容的代码。如确需引入第三方代码或依赖，必须先核对许可证并记录 ADR 与归属说明。

| 项目 | 许可证 | 参考 / 复用内容 |
| --- | --- | --- |
| [AgentHerd](https://github.com/zszz3/AgentHerd) | MIT | 文档先行起步方式（规范树、ADR、编码前冻结基线） |
| [Pi (`earendil-works/pi`, 原 `badlogic/pi-mono`)](https://github.com/earendil-works/pi) | MIT | 直接引入 `@earendil-works/pi-agent-core` 与 `@earendil-works/pi-ai` 作为默认 Agent Loop 与多厂商模型运行时，复用其 `transformContext` / `convertToLlm` / `beforeToolCall` / `afterToolCall` / `streamFn` 管线设计（见 [ADR 0005](adr/0005-adopt-pi-sdk-for-agent-loop-and-model-runtime.md)） |
| [huashu-motion](https://github.com/alchaincyf/huashu-motion) | MIT | 作为宣传片制作工具与工作流，用于生成 AgentMeal 30 秒产品宣传视频、16:9 循环 GIF 动图及原声配乐（本地离线渲染，未引入主项目运行时依赖） |
