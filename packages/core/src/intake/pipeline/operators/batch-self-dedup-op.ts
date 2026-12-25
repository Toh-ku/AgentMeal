import crypto from "node:crypto";
import type {
  OperatorExecutionOutput,
  PreProcessImage,
  ReceiptOperator,
  ReceiptPipelineContext,
} from "../types.js";

/**
 * Stage 1 operator: computes SHA-256 digests and removes duplicate images
 * within the same multi-image upload batch, preserving first-seen order.
 */
export class BatchSelfDedupOp
  implements ReceiptOperator<PreProcessImage[], PreProcessImage[]>
{
  readonly name = "BatchSelfDedupOp";
  readonly stage = "pre_process" as const;
  readonly version = "1.0.0";

  execute(
    images: PreProcessImage[],
    ctx: ReceiptPipelineContext,
  ): OperatorExecutionOutput<PreProcessImage[]> {
    const seen = new Set<string>();
    const deduped: PreProcessImage[] = [];

    for (const img of images) {
      const sha256 =
        img.sha256 ||
        crypto.createHash("sha256").update(img.bytes).digest("hex");

      if (seen.has(sha256)) {
        continue;
      }
      seen.add(sha256);
      deduped.push({
        ...img,
        sha256,
        sizeBytes: img.bytes.byteLength,
      });
    }

    ctx.dedupedImageCount = deduped.length;
    const filteredCount = images.length - deduped.length;

    return {
      value: deduped,
      metrics: {
        inputCount: images.length,
        outputCount: deduped.length,
        filteredCount,
        status: "ok",
        note:
          filteredCount > 0
            ? `removed_${filteredCount}_duplicate_images`
            : undefined,
      },
    };
  }
}
