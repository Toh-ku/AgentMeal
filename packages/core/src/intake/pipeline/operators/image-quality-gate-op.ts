import { AppError } from "../../../errors.js";
import {
  detectImageMimeFromMagicBytes,
  parseImageDimensions,
} from "../image-header.js";
import type {
  OperatorExecutionOutput,
  PreProcessImage,
  ReceiptOperator,
  ReceiptPipelineContext,
} from "../types.js";

export interface ImageQualityGateOptions {
  minBytes?: number;
  minWidth?: number;
  minHeight?: number;
}

const DEFAULT_MIN_BYTES = 12;
const DEFAULT_MIN_WIDTH = 64;
const DEFAULT_MIN_HEIGHT = 64;

/**
 * Stage 1 operator: validates binary magic bytes, minimum byte size, and
 * header-parsed image dimensions before any disk persistence or VLM call.
 */
export class ImageQualityGateOp
  implements ReceiptOperator<PreProcessImage[], PreProcessImage[]>
{
  readonly name = "ImageQualityGateOp";
  readonly stage = "pre_process" as const;
  readonly version = "1.0.0";

  private readonly minBytes: number;
  private readonly minWidth: number;
  private readonly minHeight: number;

  constructor(options?: ImageQualityGateOptions) {
    this.minBytes = options?.minBytes ?? DEFAULT_MIN_BYTES;
    this.minWidth = options?.minWidth ?? DEFAULT_MIN_WIDTH;
    this.minHeight = options?.minHeight ?? DEFAULT_MIN_HEIGHT;
  }

  execute(
    images: PreProcessImage[],
    _ctx: ReceiptPipelineContext,
  ): OperatorExecutionOutput<PreProcessImage[]> {
    const validated: PreProcessImage[] = [];

    for (const img of images) {
      const displayIdx = img.index + 1;
      const sizeBytes = img.bytes.byteLength;

      if (sizeBytes === 0) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: `第 ${displayIdx} 张图片为空文件，请重新上传有效的小票图片。`,
          statusCode: 400,
        });
      }

      if (sizeBytes < this.minBytes) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: `第 ${displayIdx} 张图片过小（${sizeBytes} 字节），请上传清晰的小票或订单截图。`,
          statusCode: 400,
        });
      }

      const mimeType = detectImageMimeFromMagicBytes(img.bytes);
      if (!mimeType) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: `第 ${displayIdx} 张图片格式不受支持或文件已损坏，仅支持 JPEG、PNG、WebP。`,
          statusCode: 400,
        });
      }

      const dimensions = parseImageDimensions(img.bytes);
      if (dimensions) {
        if (
          dimensions.width < this.minWidth ||
          dimensions.height < this.minHeight
        ) {
          throw new AppError({
            code: "VALIDATION_ERROR",
            message: `第 ${displayIdx} 张图片分辨率过低（${dimensions.width}×${dimensions.height}），请上传更清晰的小票图片（至少 ${this.minWidth}×${this.minHeight}）。`,
            statusCode: 400,
            details: {
              width: dimensions.width,
              height: dimensions.height,
              minWidth: this.minWidth,
              minHeight: this.minHeight,
            },
          });
        }
      }

      validated.push({
        ...img,
        mimeType,
        sizeBytes,
        width: dimensions?.width ?? null,
        height: dimensions?.height ?? null,
      });
    }

    return {
      value: validated,
      metrics: {
        inputCount: images.length,
        outputCount: validated.length,
        status: "ok",
      },
    };
  }
}
