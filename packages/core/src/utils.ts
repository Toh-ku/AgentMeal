import crypto from "node:crypto";
import { AppError } from "./errors.js";
import type { IdGenerator } from "./ports/index.js";

export function createCryptoIdGenerator(): IdGenerator {
  return {
    nextId(prefix = "id") {
      return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
    },
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parsePositiveIntEnv(raw?: string): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const val = Number(raw);
  return Number.isFinite(val) && val > 0 ? Math.floor(val) : undefined;
}

export function parseNonNegativeIntEnv(raw?: string): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const val = Number(raw);
  return Number.isFinite(val) && val >= 0 ? Math.floor(val) : undefined;
}

/**
 * Three-stage tolerant JSON object extractor for VLM / LLM structured outputs:
 * 1. Direct parse (unwrapping optional markdown ```json fences)
 * 2. Outer `{ ... }` slice parse
 * 3. Lightweight repair for trailing commas and missing commas between objects
 */
export function extractJsonObject(rawText: string): unknown {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;

  const tryParse = (
    text: string,
  ): { ok: true; value: unknown } | { ok: false; err: unknown } => {
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch (err) {
      return { ok: false, err };
    }
  };

  const direct = tryParse(candidate);
  if (direct.ok) return direct.value;

  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const sliced = candidate.slice(start, end + 1);
    const slicedRes = tryParse(sliced);
    if (slicedRes.ok) return slicedRes.value;

    const repaired = sliced
      .replace(/,\s*([}\]])/g, "$1")
      .replace(/}\s*\r?\n?\s*{/g, "},{");
    const repairedRes = tryParse(repaired);
    if (repairedRes.ok) return repairedRes.value;

    throw new AppError({
      code: "VLM_EXTRACTION_FAILED",
      message: `模型 JSON 解析失败: ${
        repairedRes.err instanceof Error
          ? repairedRes.err.message
          : String(repairedRes.err)
      }`,
      statusCode: 502,
      retryable: true,
    });
  }

  throw new AppError({
    code: "VLM_EXTRACTION_FAILED",
    message: `模型未返回可解析 JSON: ${trimmed.slice(0, 120)}`,
    statusCode: 502,
    retryable: true,
  });
}
