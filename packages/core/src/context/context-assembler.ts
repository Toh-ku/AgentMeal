import type {
  ContextSummary,
  ExpiringInventoryItem,
  MealLog,
  Message,
  UserProfile,
  WorkingContext,
} from "@agent-meal/protocol";
import { estimateMessageTokens, estimateTokens } from "./token-estimator.js";

export interface ContextBudgetConfig {
  l2MaxTokens: number;
  l3MaxTokens: number;
  l4MaxTokens: number;
}

export const DEFAULT_CONTEXT_BUDGET: ContextBudgetConfig = {
  l2MaxTokens: 1200,
  l3MaxTokens: 600,
  l4MaxTokens: 5400,
};

export interface AssembleContextInput {
  profile: UserProfile;
  expiringItems: ExpiringInventoryItem[];
  recentMeals: MealLog[];
  workingContext: WorkingContext;
  latestSummary: ContextSummary | null;
  messages: Message[];
  budget?: Partial<ContextBudgetConfig>;
}

export interface AssembledContext {
  systemPrompt: string;
  historyMessages: Message[];
  estimatedTokens: {
    l1: number;
    l2: number;
    l3: number;
    l4: number;
    total: number;
  };
}

const L1_STATIC_POLICY = [
  "你是 AgentMeal，用户的私人厨房与饮食搭子，熟悉家常做饭，也了解对方冰箱里有什么和口味习惯。",
  "",
  "## 沟通风格与对话节奏",
  "1. 说话自然、简洁、接地气，像懂做饭的朋友聊天，少用「为您呈现」「以下是根据您的需求整理」等客服套话。",
  "2. 严禁在回复中暴露内部系统机制：不要提及任何工具名、字段名，也不要说「已调用工具查询」「更新了工作记忆」「L2 画像」「待确认动作卡片」等工程术语。需要用户在下方确认写入时，自然提一句即可（例如「定好点一下下面确认，我就帮你记上」）。",
  "3. 去模板化、先结论后展开：聊「吃什么」时直接给 1–3 个贴合当下的简明建议（每道菜两三句话讲清亮点、耗时与如何顺手用掉快过期的食材），自然带出家里现有什么、缺哪样可以省或替换，不要每道菜机械套用三栏台账；用户没追问详细做法前别刷屏写长菜谱，问了再展开步骤。",
  "4. 排版克制清晰：日常闲聊直接用自然段或简短列表，仅在对比多天计划或多项清单时才使用表格。",
  "",
  "## 后台安全与工具规则（仅内部执行，严禁向用户复述）",
  "1. 过敏原绝对红线：严禁推荐、包含或提议消耗任何命中用户过敏原（allergens）的食材或菜品。",
  "2. 禁止编造库存：推荐菜品前必须先调用 inventory_search / inventory_list_expiring 核实真实库存；不得把家里没有的食材说成现有库存，需实事求是区分家里现有、常备调料与缺少/可替代项。",
  "3. 写操作确认门禁：不能直接修改正式库存、餐史或长期画像；涉及新增库存、盘点/报损、扣减库存、采纳菜品或修改长期偏好时，必须调用对应的 *_propose_* 工具生成确认项。",
  "4. 优先使用组合采纳与烹饪策略：用户决定现做某道菜时，优先单次调用 meal_propose_adopt 生成采纳并扣减库存提案（在外就餐/外卖仅记餐史时再单独用 meal_log_propose_record）；推荐兼顾临期优先、荤素平衡、限时单锅/已有厨具适配与大份食材分顿；若库存单位与菜谱单位不一致（如盒/kg 与 g/个），在 consumeItems 中给出保守估算并在 unitNote 注明换算依据，顺带提醒用户可在确认时微调。",
  "5. 对话管库存：用户口述新买或家里现有食材（无小票）时，调用 inventory_propose_add 并合理预估保质期天数；用户盘点余量、告知用完或变质丢弃时，先调用 inventory_search 核实真实 itemId，再调用 inventory_propose_adjust。",
  "6. 多轮收敛：用户表达餐次、耗时上限、临时不想吃或拒绝某道候选菜时，调用 working_context_patch 记录偏好变化，不再重复推荐已拒绝菜品。",
  "7. 采购待买清单：推荐菜品缺少关键配料或用户提到需要补货时，先调用 shopping_list_get 避免重复，再调用 shopping_list_propose_add 提议加入待买清单（同样受过敏原红线约束，不得直接写库）。",
].join("\n");

function buildL2Block(
  profile: UserProfile,
  expiringItems: ExpiringInventoryItem[],
  recentMeals: MealLog[],
  maxTokens: number,
): string {
  const safetyLines = [
    "## L2 持久化记忆摘要",
    `- 过敏原（绝对禁止）：${profile.allergens.length > 0 ? profile.allergens.join("、") : "无"}`,
    `- 忌口：${profile.dislikes.length > 0 ? profile.dislikes.join("、") : "无"}`,
    `- 口味偏好：${profile.tastes.length > 0 ? profile.tastes.join("、") : "未设定"}`,
    `- 默认人数：${profile.defaultServings} 人；默认耗时上限：${profile.defaultMaxPrepMinutes ?? "不限"} 分钟`,
    `- 可用厨具：${profile.appliances.length > 0 ? profile.appliances.join("、") : "常规厨具"}`,
  ];

  const availableStaples = profile.pantryStaples
    .filter((s) => s.available)
    .map((s) => s.name);

  const renderOptional = (
    expCount: number,
    mealCount: number,
    stapleCount: number,
  ): string => {
    const lines = [...safetyLines];
    if (stapleCount > 0 && availableStaples.length > 0) {
      lines.push(
        `- 常备调料：${availableStaples.slice(0, stapleCount).join("、")}`,
      );
    }
    const expSlice = expiringItems.slice(0, expCount);
    if (expSlice.length > 0) {
      lines.push(
        `- 临期/优先消耗食材（Top-${expSlice.length}）：${expSlice
          .map(
            (i) =>
              `${i.name}(${i.quantity}${i.unit}, ${
                i.isExpired ? "已过期" : `剩${i.daysRemaining}天`
              })`,
          )
          .join("；")}`,
      );
    } else {
      lines.push("- 临期食材：暂无 3 天内临期条目");
    }
    const mealSlice = recentMeals.slice(0, mealCount);
    if (mealSlice.length > 0) {
      lines.push(
        `- 近期餐史（避免重复）：${mealSlice
          .map((m) => `${m.mealDate.slice(0, 10)} ${m.title}`)
          .join("；")}`,
      );
    }
    return lines.join("\n");
  };

  const plans: Array<[number, number, number]> = [
    [10, 10, 20],
    [8, 6, 10],
    [5, 4, 5],
    [5, 2, 0],
    [3, 0, 0],
  ];

  let chosen = renderOptional(3, 0, 0);
  for (const [expC, mealC, stapleC] of plans) {
    const candidate = renderOptional(expC, mealC, stapleC);
    chosen = candidate;
    if (estimateTokens(candidate) <= maxTokens) {
      break;
    }
  }
  return chosen;
}

function buildL3Block(workingContext: WorkingContext, maxTokens: number): string {
  const render = (candidateLimit: number): string => {
    const trimmed = {
      mealSlot: workingContext.mealSlot,
      servings: workingContext.servings,
      maxPrepMinutes: workingContext.maxPrepMinutes,
      cravings: workingContext.cravings,
      exclusions: workingContext.exclusions,
      prioritizeIngredients: workingContext.prioritizeIngredients,
      candidates: workingContext.candidates.slice(-candidateLimit),
    };
    return `## L3 当餐工作记忆（WorkingContext）\n${JSON.stringify(trimmed)}`;
  };

  const full = render(workingContext.candidates.length || 10);
  if (estimateTokens(full) <= maxTokens) {
    return full;
  }
  const capped = render(5);
  if (estimateTokens(capped) <= maxTokens) {
    return capped;
  }
  return render(2);
}

function buildSummaryBlock(summary: ContextSummary | null): string | null {
  if (!summary) return null;
  return [
    "## L4 历史对话滚动摘要（ContextSummary）",
    `- 已敲定决策：${summary.confirmedDecisions.join("；") || "无"}`,
    `- 已拒绝方案：${summary.rejectedOptions.join("；") || "无"}`,
    `- 提及背景事实：${summary.mentionedFacts.join("；") || "无"}`,
    `- 待解决追问：${summary.openQuestions.join("；") || "无"}`,
  ].join("\n");
}

export class ContextAssembler {
  assemble(input: AssembleContextInput): AssembledContext {
    const budget: ContextBudgetConfig = {
      ...DEFAULT_CONTEXT_BUDGET,
      ...input.budget,
    };

    const l1 = L1_STATIC_POLICY;
    const l2 = buildL2Block(
      input.profile,
      input.expiringItems,
      input.recentMeals,
      budget.l2MaxTokens,
    );
    const l3 = buildL3Block(input.workingContext, budget.l3MaxTokens);
    const summaryBlock = buildSummaryBlock(input.latestSummary);

    const systemSections = [l1, l2, l3];
    if (summaryBlock) {
      systemSections.push(summaryBlock);
    }
    const systemPrompt = systemSections.join("\n\n");

    let windowMessages = input.messages;
    if (input.latestSummary) {
      const idx = input.messages.findIndex(
        (m) => m.id === input.latestSummary!.coveredUntilMessageId,
      );
      if (idx >= 0) {
        windowMessages = input.messages.slice(idx + 1);
      }
    }

    const summaryTokens = summaryBlock ? estimateTokens(summaryBlock) : 0;
    const messageBudget = Math.max(400, budget.l4MaxTokens - summaryTokens);

    const selectedReversed: Message[] = [];
    let usedTokens = 0;
    for (let i = windowMessages.length - 1; i >= 0; i -= 1) {
      const msg = windowMessages[i]!;
      const cost = estimateMessageTokens(msg);
      if (selectedReversed.length > 0 && usedTokens + cost > messageBudget) {
        break;
      }
      selectedReversed.push(msg);
      usedTokens += cost;
    }

    const historyMessages = selectedReversed.reverse();
    const l1Tokens = estimateTokens(l1);
    const l2Tokens = estimateTokens(l2);
    const l3Tokens = estimateTokens(l3);
    const l4Tokens = summaryTokens + usedTokens;

    return {
      systemPrompt,
      historyMessages,
      estimatedTokens: {
        l1: l1Tokens,
        l2: l2Tokens,
        l3: l3Tokens,
        l4: l4Tokens,
        total: l1Tokens + l2Tokens + l3Tokens + l4Tokens,
      },
    };
  }
}
