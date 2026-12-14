import { SAMPLE_JPEG_BYTES } from "@agent-meal/fakes";

export function makeUniqueJpegBytes(tag: string): Uint8Array {
  const suffix = Buffer.from(tag, "utf8");
  const out = new Uint8Array(SAMPLE_JPEG_BYTES.byteLength + suffix.byteLength);
  out.set(SAMPLE_JPEG_BYTES, 0);
  out.set(suffix, SAMPLE_JPEG_BYTES.byteLength);
  return out;
}

export function buildReceiptFormData(
  bytes: Uint8Array = SAMPLE_JPEG_BYTES,
  options: {
    fileName?: string;
    mimeType?: string;
    sourceType?: "receipt_photo" | "app_order_screenshot";
  } = {},
): FormData {
  const {
    fileName = "receipt.jpg",
    mimeType = "image/jpeg",
    sourceType = "receipt_photo",
  } = options;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const form = new FormData();
  form.append("file", new File([copy], fileName, { type: mimeType }));
  form.append("sourceType", sourceType);
  return form;
}
