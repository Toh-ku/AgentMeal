import type { Api, Model } from "@earendil-works/pi-ai";

export const DEFAULT_CHAT_MAX_TOKENS = 16_384;

export interface VirtualModelOverrides {
  id?: string;
  name?: string;
  api?: Api;
  provider?: string;
  maxTokens?: number;
  contextWindow?: number;
}

/**
 * Builds virtual model metadata for the Pi Agent loop when all upstream LLM
 * traffic is routed through `apps/llm-gateway` via an injected `StreamFn`.
 */
export function createDefaultVirtualModel(
  mode: "chat" | "vision",
  overrides?: VirtualModelOverrides,
): Model<Api> {
  const id =
    overrides?.id ?? (mode === "vision" ? "gateway-vision" : "gateway-chat");
  return {
    id,
    name: overrides?.name ?? id,
    api: overrides?.api ?? "openai-completions",
    provider: overrides?.provider ?? "llm-gateway",
    baseUrl: "http://llm-gateway.internal",
    input: mode === "vision" ? ["text", "image"] : ["text"],
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: overrides?.contextWindow ?? 65536,
    maxTokens: overrides?.maxTokens ?? DEFAULT_CHAT_MAX_TOKENS,
  };
}

export function resolveTimeoutMs(
  override: number | undefined,
  envVar: string | undefined,
  fallback: number,
): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  const parsed = envVar ? Number(envVar) : Number.NaN;
  if (Number.isFinite(parsed) && parsed > 0) {
    return Math.floor(parsed);
  }
  return fallback;
}
