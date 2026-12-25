import { computeCreditsFromCostUsd } from "@agent-meal/core";
import type { LlmUsageOperation } from "@agent-meal/protocol";
import { z } from "zod";

export interface ModelPricing {
  inputPer1M: number;
  outputPer1M: number;
  cacheReadPer1M?: number;
}

const ModelPricingSchema = z.object({
  inputPer1M: z.number().finite().min(0),
  outputPer1M: z.number().finite().min(0),
  cacheReadPer1M: z.number().finite().min(0).optional(),
});

const PricingCatalogSchema = z.record(ModelPricingSchema);

export const DEFAULT_MODEL_PRICING: Record<string, ModelPricing> = {
  "deepseek-chat": {
    inputPer1M: 0.27,
    outputPer1M: 1.1,
    cacheReadPer1M: 0.07,
  },
  "deepseek-reasoner": {
    inputPer1M: 0.55,
    outputPer1M: 2.19,
    cacheReadPer1M: 0.14,
  },
  "deepseek-flash": {
    inputPer1M: 0.14,
    outputPer1M: 0.28,
    cacheReadPer1M: 0.035,
  },
  "gpt-4o": {
    inputPer1M: 2.5,
    outputPer1M: 10.0,
    cacheReadPer1M: 1.25,
  },
  "gpt-4o-mini": {
    inputPer1M: 0.15,
    outputPer1M: 0.6,
    cacheReadPer1M: 0.075,
  },
  "claude-3-5-sonnet": {
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cacheReadPer1M: 0.3,
  },
  "claude-3-7-sonnet": {
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cacheReadPer1M: 0.3,
  },
  "gemini-2.5-flash": {
    inputPer1M: 0.15,
    outputPer1M: 0.6,
    cacheReadPer1M: 0.0375,
  },
  "text-embedding-3-small": {
    inputPer1M: 0.02,
    outputPer1M: 0,
    cacheReadPer1M: 0,
  },
};

export const FALLBACK_MODEL_PRICING: ModelPricing = {
  inputPer1M: 0.27,
  outputPer1M: 1.1,
  cacheReadPer1M: 0.07,
};

export class PricingCalculator {
  private readonly catalog: Map<string, ModelPricing>;

  constructor(overrides?: Record<string, ModelPricing> | string) {
    this.catalog = new Map(Object.entries(DEFAULT_MODEL_PRICING));

    const envRaw =
      typeof overrides === "string"
        ? overrides
        : overrides === undefined
          ? process.env.LLM_GATEWAY_PRICING_JSON
          : undefined;

    if (envRaw && envRaw.trim()) {
      const parsed = PricingCatalogSchema.parse(JSON.parse(envRaw));
      for (const [model, price] of Object.entries(parsed)) {
        this.catalog.set(model, price);
      }
    }

    if (overrides && typeof overrides === "object") {
      const parsed = PricingCatalogSchema.parse(overrides);
      for (const [model, price] of Object.entries(parsed)) {
        this.catalog.set(model, price);
      }
    }
  }

  getPricing(model: string): ModelPricing {
    const exact = this.catalog.get(model);
    if (exact) return exact;

    const lower = model.toLowerCase();
    for (const [key, value] of this.catalog.entries()) {
      if (lower.startsWith(key.toLowerCase())) {
        return value;
      }
    }

    return FALLBACK_MODEL_PRICING;
  }

  calculateCostUsd(params: {
    model: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
  }): number {
    const price = this.getPricing(params.model);
    const input = Math.max(0, Math.trunc(params.inputTokens));
    const output = Math.max(0, Math.trunc(params.outputTokens));
    const cacheRead = Math.min(input, Math.max(0, Math.trunc(params.cacheReadTokens)));
    const nonCachedInput = Math.max(0, input - cacheRead);
    const cacheRate = price.cacheReadPer1M ?? price.inputPer1M;

    const rawUsd =
      (nonCachedInput * price.inputPer1M +
        cacheRead * cacheRate +
        output * price.outputPer1M) /
      1_000_000;

    return Number(rawUsd.toFixed(8));
  }

  calculateCredits(params: {
    operation: LlmUsageOperation;
    costUsd: number;
    status: "ok" | "error";
  }): number {
    if (params.status === "error" || params.operation === "summarize") {
      return 0;
    }
    return computeCreditsFromCostUsd(params.costUsd);
  }
}
