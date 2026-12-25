import { normalizeContext, type Api, type Model } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  ContextCompactionResultSchema,
  type ContextCompactionResult,
  type ContextSummary,
  type Message,
  type WorkingContext,
} from "@agent-meal/protocol";
import {
  AppError,
  redactString,
  type ContextSummarizer,
} from "@agent-meal/core";
import {
  createDefaultVirtualModel,
  resolveTimeoutMs,
  runSinglePiStream,
} from "./model-factory.js";
import { extractJsonObject } from "./pi-vision-provider.js";

export const DEFAULT_SUMMARIZER_TIMEOUT_MS = 25_000;
export const DEFAULT_SUMMARIZER_MAX_TOKENS = 2_048;

export const SUMMARIZER_SYSTEM_PROMPT = [
  "你是一名饮食决策对话的滚动上下文摘要压缩助手。",
  "请根据上一版摘要、当前工作记忆和待压缩的历史消息，提炼简洁、准确的结构化 JSON 摘要。",
  "必须仅输出严格合法的 JSON 对象（不要输出任何额外说明或 Markdown 以外的文字），格式如下：",
  '{"confirmedDecisions":["已确定的做饭/点菜决定"],"rejectedOptions":["用户明确排除或拒绝的菜品/方向"],"mentionedFacts":["用户提到的重要事实、临时偏好或食材情况"],"openQuestions":["尚未解决的待追问问题"]}',
  "规则：",
  "1. 保留所有重要的饮食忌口、否决原因、人数/耗时变化和已确认菜品，不要编造未出现的事实。",
  "2. 每项数组去重并保持精简（每类最多 10 条，单条不超过 60 字）。",
  "3. 严禁在输出中保留任何手机号、地址、密钥或 Token 等隐私信息。",
].join("\n");

export interface PiContextSummarizerOptions {
  streamFn: StreamFn;
  model?: Model<Api>;
  timeoutMs?: number;
}

export function buildSummarizerUserPrompt(input: {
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

export class PiContextSummarizer implements ContextSummarizer {
  private readonly timeoutMs: number;
  private readonly model: Model<Api>;

  constructor(private readonly options: PiContextSummarizerOptions) {
    this.timeoutMs = resolveTimeoutMs(
      options.timeoutMs,
      process.env.AGENTMEAL_SUMMARIZER_TIMEOUT_MS,
      DEFAULT_SUMMARIZER_TIMEOUT_MS,
    );
    this.model = options.model ?? createDefaultVirtualModel("chat");
  }

  async summarize(input: {
    previousSummary: ContextSummary | null;
    messagesToCompact: Message[];
    workingContext: WorkingContext;
  }): Promise<ContextCompactionResult> {
    if (!this.options.streamFn) {
      throw new AppError({
        code: "SERVICE_UNAVAILABLE",
        message: "PiContextSummarizer 缺少注入的 StreamFn。",
        statusCode: 503,
        retryable: false,
      });
    }

    const context = normalizeContext({
      systemPrompt: SUMMARIZER_SYSTEM_PROMPT,
      messages: [
        {
          role: "user",
          content: buildSummarizerUserPrompt(input),
          timestamp: Date.now(),
        },
      ],
    });

    const samplingParams =
      this.model.api === "openai-completions"
        ? { response_format: { type: "json_object" } }
        : undefined;

    const rawText = await runSinglePiStream({
      model: this.model,
      context,
      streamFn: this.options.streamFn,
      temperature: 0.1,
      maxTokens: DEFAULT_SUMMARIZER_MAX_TOKENS,
      samplingParams,
      timeoutMs: this.timeoutMs,
      timeoutMessage: "上下文摘要压缩超时 (timeout)",
      failureMessage: "上下文摘要模型调用失败",
      emptyTextMessage: () => "上下文摘要模型返回空文本",
    });

    const parsedJson = extractJsonObject(rawText);
    return ContextCompactionResultSchema.parse(parsedJson);
  }
}
