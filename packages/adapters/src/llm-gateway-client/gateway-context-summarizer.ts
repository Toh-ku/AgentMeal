import {
  ContextCompactionResultSchema,
  type ContextCompactionResult,
  type ContextSummary,
  type Message,
  type WorkingContext,
} from "@agent-meal/protocol";
import { redactString, type ContextSummarizer } from "@agent-meal/core";
import type {
  GatewayCallMetadata,
  GatewayClient,
} from "./gateway-client.js";

const GATEWAY_SUMMARIZER_SYSTEM_PROMPT = [
  "你是一名饮食决策对话的滚动上下文摘要压缩助手。",
  "请根据上一版摘要、当前工作记忆和待压缩的历史消息，提炼简洁、准确的结构化 JSON 摘要。",
  "必须仅输出严格合法的 JSON 对象（不要输出任何额外说明或 Markdown 以外的文字），格式如下：",
  '{"confirmedDecisions":["已确定的做饭/点菜决定"],"rejectedOptions":["用户明确排除或拒绝的菜品/方向"],"mentionedFacts":["用户提到的重要事实、临时偏好或食材情况"],"openQuestions":["尚未解决的待追问问题"]}',
  "规则：",
  "1. 保留所有重要的饮食忌口、否决原因、人数/耗时变化和已确认菜品，不要编造未出现的事实。",
  "2. 每项数组去重并保持精简（每类最多 10 条，单条不超过 60 字）。",
  "3. 严禁在输出中保留任何手机号、地址、密钥或 Token 等隐私信息。",
].join("\n");

function buildGatewaySummarizerUserPrompt(input: {
  previousSummary: ContextSummary | null;
  messagesToCompact: Message[];
  workingContext: WorkingContext;
}): string {
  const prevJson = input.previousSummary
    ? JSON.stringify({
        confirmedDecisions: input.previousSummary.confirmedDecisions,
        rejectedOptions: input.previousSummary.rejectedOptions,
        mentionedFacts: input.previousSummary.mentionedFacts,
        openQuestions: input.previousSummary.openQuestions,
      })
    : "null";

  const wcJson = JSON.stringify({
    mealSlot: input.workingContext.mealSlot,
    servings: input.workingContext.servings,
    maxPrepMinutes: input.workingContext.maxPrepMinutes,
    cravings: input.workingContext.cravings,
    exclusions: input.workingContext.exclusions,
    prioritizeIngredients: input.workingContext.prioritizeIngredients,
    candidates: input.workingContext.candidates.map((c) => ({
      title: c.title,
      status: c.status,
    })),
  });

  const transcript = input.messagesToCompact
    .map((m) => {
      const cleaned = redactString(m.content).trim().slice(0, 500);
      const roleTag =
        m.role === "tool" && m.toolName ? `tool(${m.toolName})` : m.role;
      return `[${roleTag}] ${cleaned}`;
    })
    .join("\n");

  return [
    `上一版摘要：${redactString(prevJson)}`,
    `当前当餐工作记忆：${redactString(wcJson)}`,
    "待压缩的历史消息：",
    transcript,
    "请输出合并更新后的严格 JSON 对象：",
  ].join("\n\n");
}

export interface GatewayContextSummarizerOptions {
  getMetadata?: () => GatewayCallMetadata | undefined;
  model?: string;
  timeoutMs?: number;
}

export class GatewayContextSummarizer implements ContextSummarizer {
  private readonly getMetadata?: () => GatewayCallMetadata | undefined;
  private readonly model?: string;
  private readonly timeoutMs?: number;

  constructor(
    private readonly client: GatewayClient,
    options: GatewayContextSummarizerOptions = {},
  ) {
    this.getMetadata = options.getMetadata;
    this.model = options.model;
    this.timeoutMs = options.timeoutMs;
  }

  async summarize(input: {
    previousSummary: ContextSummary | null;
    messagesToCompact: Message[];
    workingContext: WorkingContext;
  }): Promise<ContextCompactionResult> {
    const response = await this.client.summarize(
      {
        systemPrompt: GATEWAY_SUMMARIZER_SYSTEM_PROMPT,
        userPrompt: buildGatewaySummarizerUserPrompt(input),
        ...(this.model ? { model: this.model } : {}),
        temperature: 0.1,
        maxTokens: 2_048,
      },
      {
        metadata: this.getMetadata?.(),
        timeoutMs: this.timeoutMs,
      },
    );

    return ContextCompactionResultSchema.parse(response.result);
  }
}
