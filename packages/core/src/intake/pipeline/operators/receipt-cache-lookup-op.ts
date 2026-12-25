import type {
  OperatorExecutionOutput,
  PreProcessImage,
  ReceiptOperator,
  ReceiptPipelineContext,
} from "../types.js";

/**
 * Stage 1 operator: checks whether the exact ordered image SHA-256 fingerprint
 * already has a reusable (pending_review/confirmed) draft for the current tenant.
 * On cache hit, Stage 2 VLM extraction is skipped and extracted items are reused.
 */
export class ReceiptCacheLookupOp
  implements ReceiptOperator<PreProcessImage[], PreProcessImage[]>
{
  readonly name = "ReceiptCacheLookupOp";
  readonly stage = "pre_process" as const;
  readonly version = "1.0.0";

  async execute(
    images: PreProcessImage[],
    ctx: ReceiptPipelineContext,
  ): Promise<OperatorExecutionOutput<PreProcessImage[]>> {
    if (!ctx.drafts || images.length === 0) {
      return {
        value: images,
        metrics: {
          inputCount: images.length,
          outputCount: images.length,
          status: "skipped",
          note: !ctx.drafts ? "no_draft_repository" : "empty_images",
        },
      };
    }

    const hashes = images.map((img) => img.sha256);
    const reusable = await ctx.drafts.findReusableDraftByImageHashes(hashes);

    if (reusable) {
      ctx.cacheHit = true;
      ctx.reusedFromDraftId = reusable.id;
      ctx.duplicateOfDraftId = reusable.id;
      ctx.reusedDraft = reusable;
      ctx.purchasedAt = reusable.purchasedAt;

      return {
        value: images,
        metrics: {
          inputCount: images.length,
          outputCount: images.length,
          status: "ok",
          note: `cache_hit:${reusable.id}`,
        },
      };
    }

    // Fallback: preserve single-image duplicate hint for partial/failed previous uploads
    if (!ctx.duplicateOfDraftId) {
      for (const hash of hashes) {
        if (!hash) continue;
        const existingImg = await ctx.drafts.findReceiptImageBySha256(hash);
        if (!existingImg) continue;
        const latestDraft = await ctx.drafts.findLatestDraftByReceiptImageId(
          existingImg.id,
        );
        if (latestDraft) {
          ctx.duplicateOfDraftId = latestDraft.id;
          break;
        }
      }
    }

    return {
      value: images,
      metrics: {
        inputCount: images.length,
        outputCount: images.length,
        status: "ok",
        note: ctx.duplicateOfDraftId
          ? `duplicate_hint:${ctx.duplicateOfDraftId}`
          : "cache_miss",
      },
    };
  }
}
