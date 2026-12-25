import type {
  Api,
  AssistantMessageEventStream,
  Model,
  SimpleStreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { streamSimple as streamOpenAICompletions } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as streamAnthropicMessages } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as streamGoogleGenAi } from "@earendil-works/pi-ai/api/google-generative-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";

export const DEFAULT_CHAT_MAX_TOKENS = 16_384;
export const DEFAULT_VISION_MAX_TOKENS = 16_384;

export type PiProviderKind =
  | "deepseek"
  | "openai_compatible"
  | "gemini"
  | "anthropic";

export interface PiProviderSettings {
  provider: PiProviderKind;
  baseUrl: string | null;
  chatModel: string;
  visionModel: string;
  apiKey: string | null;
  visionProvider: PiProviderKind | null;
  visionBaseUrl: string | null;
  visionApiKey: string | null;
}

const DEFAULT_BASE_URLS: Record<PiProviderKind, string> = {
  deepseek: "https://api.deepseek.com",
  openai_compatible: "https://api.openai.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
  anthropic: "https://api.anthropic.com",
};

const DEFAULT_FALLBACK_SETTINGS: PiProviderSettings = {
  provider: "deepseek",
  baseUrl: DEFAULT_BASE_URLS.deepseek,
  chatModel: "deepseek-chat",
  visionModel: "deepseek-flash",
  apiKey: null,
  visionProvider: null,
  visionBaseUrl: null,
  visionApiKey: null,
};

function mapProviderToApi(provider: PiProviderKind): Api {
  switch (provider) {
    case "deepseek":
    case "openai_compatible":
      return "openai-completions";
    case "gemini":
      return "google-generative-ai";
    case "anthropic":
      return "anthropic-messages";
  }
}

function mapProviderId(provider: PiProviderKind): string {
  switch (provider) {
    case "deepseek":
      return "deepseek";
    case "openai_compatible":
      return "openai";
    case "gemini":
      return "google";
    case "anthropic":
      return "anthropic";
  }
}

export function resolvePiModelConfig(
  mode: "chat" | "vision",
  settingsOverride?: Partial<PiProviderSettings>,
): { model: Model<Api>; apiKey: string | undefined } {
  const settings: PiProviderSettings = {
    ...DEFAULT_FALLBACK_SETTINGS,
    ...settingsOverride,
  };

  const effectiveProvider: PiProviderKind =
    mode === "vision" && settings.visionProvider
      ? settings.visionProvider
      : settings.provider;

  const effectiveBaseUrl =
    mode === "vision" && settings.visionBaseUrl
      ? settings.visionBaseUrl
      : (settings.baseUrl ?? DEFAULT_BASE_URLS[effectiveProvider]);

  const effectiveApiKey =
    mode === "vision" && settings.visionApiKey
      ? settings.visionApiKey
      : (settings.apiKey ??
          (process.env.AGENTMEAL_MODEL_API_KEY?.trim() || undefined));

  const modelId =
    mode === "vision" ? settings.visionModel : settings.chatModel;

  const model: Model<Api> = {
    id: modelId,
    name: modelId,
    api: mapProviderToApi(effectiveProvider),
    provider: mapProviderId(effectiveProvider),
    baseUrl: effectiveBaseUrl,
    input: mode === "vision" ? ["text", "image"] : ["text"],
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 65536,
    maxTokens:
      mode === "vision" ? DEFAULT_VISION_MAX_TOKENS : DEFAULT_CHAT_MAX_TOKENS,
  };

  return { model, apiKey: effectiveApiKey };
}

export function dispatchPiStreamSimple(
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  if (model.api === "anthropic-messages") {
    return streamAnthropicMessages(
      model as Model<"anthropic-messages">,
      context,
      options,
    );
  }
  if (model.api === "google-generative-ai") {
    return streamGoogleGenAi(
      model as Model<"google-generative-ai">,
      context,
      options,
    );
  }
  return streamOpenAICompletions(
    model as Model<"openai-completions">,
    context,
    options,
  );
}

export function createLivePiStreamFn(
  settingsOverride?: Partial<PiProviderSettings>,
): StreamFn {
  return (model, context, options) => {
    const resolved = resolvePiModelConfig("chat", settingsOverride);
    return dispatchPiStreamSimple(model, context, {
      ...options,
      apiKey: options?.apiKey ?? resolved.apiKey,
    });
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

export async function runSinglePiStream(params: {
  model: Model<Api>;
  context: TranscriptContext;
  apiKey?: string;
  temperature: number;
  maxTokens: number;
  reasoning?: SimpleStreamOptions["reasoning"];
  samplingParams?: Record<string, unknown>;
  timeoutMs: number;
  timeoutMessage: string;
  failureMessage: string;
  emptyTextMessage: (stopReason: string, blockTypes: string) => string;
  signal?: AbortSignal;
  streamFn?: StreamFn;
}): Promise<string> {
  const timeoutController = new AbortController();
  let timedOut = false;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort();
      reject(new Error(params.timeoutMessage));
    }, params.timeoutMs);
    timeoutTimer.unref?.();
  });

  const combinedSignal = params.signal
    ? AbortSignal.any([params.signal, timeoutController.signal])
    : timeoutController.signal;

  const streamOptions: SimpleStreamOptions = {
    apiKey: params.apiKey,
    temperature: params.temperature,
    maxTokens: params.maxTokens,
    signal: combinedSignal,
    ...(params.reasoning ? { reasoning: params.reasoning } : {}),
    ...(params.samplingParams ? { samplingParams: params.samplingParams } : {}),
  };

  const stream = params.streamFn
    ? await Promise.resolve(
        params.streamFn(params.model, params.context, streamOptions),
      )
    : dispatchPiStreamSimple(params.model, params.context, streamOptions);

  let finalMsg;
  try {
    finalMsg = await Promise.race([stream.result(), timeoutPromise]);
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
  }

  if (timedOut) {
    throw new Error(params.timeoutMessage);
  }
  if (finalMsg.stopReason === "error" || finalMsg.stopReason === "aborted") {
    throw new Error(finalMsg.errorMessage ?? params.failureMessage);
  }

  const rawText = finalMsg.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");

  if (!rawText.trim()) {
    const blockTypes = finalMsg.content.map((b) => b.type).join(",") || "none";
    throw new Error(params.emptyTextMessage(finalMsg.stopReason, blockTypes));
  }

  return rawText;
}
