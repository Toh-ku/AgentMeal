import {
  REDACTED_PLACEHOLDER,
  redactString,
} from "../../../security/redact.js";
import type {
  OperatorExecutionOutput,
  ReceiptOperator,
  ReceiptPipelineContext,
  WorkingDraftItem,
} from "../types.js";

/**
 * Receipt-specific PII patterns applied on top of `redactString()`:
 * 1. Explicit labeled addresses (收货地址/配送地址/联系地址/地址)
 * 2. Chinese residential street + doorplate/building/unit/room patterns
 * 3. Labeled order / transaction serial numbers (Chinese & English)
 * 4. Card tail / card label patterns (银行卡/卡号/尾号)
 * 5. Grouped 16-19 digit bank/payment cards and masked card numbers
 * 6. Standalone 16+ digit numeric serials / bank card numbers
 * 7. Formatted 11-digit Chinese mobile numbers (with spaces/dashes/+86) and landlines
 */
const RECEIPT_PII_PATTERNS: readonly RegExp[] = [
  // Full Chinese administrative + street + doorplate/building/unit/room address (with optional address label)
  /(?:(?:收货|配送|送货|联系)?地址[\s:：]*)?(?:[\u4e00-\u9fa5]{1,8}(?:省|市|区|县|镇|乡|街道)){1,3}[\u4e00-\u9fa5A-Za-z0-9]{1,18}(?:路|街|大道|道|巷|弄|胡同|小区|花园|广场|大厦|苑|村|社区|新村)[\u4e00-\u9fa5A-Za-z0-9#\-]{0,20}(?:\d+|[一二三四五六七八九十百千]+)(?:号楼|号院|号|栋|幢|座|楼|层|单元|室|户)(?:[\s\-]*[\u4e00-\u9fa5A-Za-z0-9#]{0,12}(?:\d+|[一二三四五六七八九十]+)(?:号楼|号院|号|栋|幢|座|楼|层|单元|室|户))*/g,

  // Short street/community + doorplate/building/room without city prefix (with optional address label)
  /(?:(?:收货|配送|送货|联系)?地址[\s:：]*)?[\u4e00-\u9fa5]{2,12}(?:路|街|大道|巷|弄|胡同|小区|花园|大厦|苑|社区|新村)(?:[东西南北]段)?\d{1,5}(?:号楼|号院|号|栋|幢|座)(?:[\s\-]*\d{1,5}(?:号楼|号院|号|栋|幢|座|楼|层|单元|室|户))*/g,

  // Administrative district + building/unit/room (with optional address label)
  /(?:(?:收货|配送|送货|联系)?地址[\s:：]*)?[\u4e00-\u9fa5]{2,10}(?:省|市|区|县|街道)[\u4e00-\u9fa5A-Za-z0-9]{2,20}(?:\d+(?:号楼|号院|号|栋|幢|楼|单元|室|座))+/g,

  // Fallback explicit labeled delivery/contact address (stops at whitespace or punctuation so food names stay intact)
  /(?:收货地址|配送地址|送货地址|联系地址)[\s:：]+[^\s,，;；]{4,}/g,

  // Labeled Chinese order / transaction serial numbers
  /(?:订单号|订单编号|流水号|交易号|交易单号|商户单号|单号)[\s:：#]*[A-Za-z0-9_-]{8,}/gi,

  // Labeled English Order / NO. serial numbers (guarded against matching normal words like "normalized")
  /(?:\bOrder(?:\s*(?:No\.?|ID))?[\s:：#]+|\bOrder#|\bNO(?:\.|[\s:：#]+))\s*[A-Za-z0-9_-]{8,}/gi,

  // Space or hyphen grouped 16-19 digit bank/payment card numbers (MUST run before card tail rule)
  /(?<!\d)(?:\d{4}[\s-]){3}\d{4,7}(?!\d)/g,

  // Masked bank card numbers (e.g. 6222****5678 or 6222 ******** 5678)
  /(?<!\d)\d{4,6}[\s*]{4,12}\d{4}(?!\d)/g,

  // Standalone 16+ digit numeric serials / ungrouped bank card numbers (MUST run before card tail rule)
  /(?<!\d)\d{16,}(?!\d)/g,

  // Bank/payment card label or tail number (e.g. 银行卡尾号1234, 卡号: ****5678)
  /(?:(?:银行卡|储蓄卡|信用卡)(?:号|尾号)?|卡号|尾号)[\s:：*号-]*\d{4,}/g,

  // Formatted Chinese mobile numbers (with +86, spaces, or hyphens)
  /(?<!\d)(?:\+?86[\s-]?)?1[3-9]\d[\s-]\d{4}[\s-]\d{4}(?!\d)/g,
  /(?<!\d)(?:\+?86[\s-]?)?1[3-9]\d[\s-]\d{8}(?!\d)/g,
  /(?<!\d)\+?86[\s-]?1[3-9]\d{9}(?!\d)/g,

  // Chinese landline numbers (e.g. 010-12345678, 0755-88886666)
  /(?<!\d)0\d{2,3}-\d{7,8}(?!\d)/g,
];

function appendNote(notes: readonly string[], note: string): string[] {
  return notes.includes(note) ? [...notes] : [...notes, note];
}

/**
 * Scrubs both generic secrets/phones (`redactString`) and receipt-specific PII
 * (formatted phones/landlines, bank card numbers & tails, order/transaction serials,
 * and Chinese residential addresses).
 */
export function scrubReceiptText(text: string): string {
  let result = redactString(text);
  for (const pattern of RECEIPT_PII_PATTERNS) {
    result = result.replace(pattern, REDACTED_PLACEHOLDER);
  }
  // Re-run redactString in case removing surrounding tokens exposed a raw pattern
  return redactString(result);
}

export class ReceiptPiiScrubOp
  implements ReceiptOperator<WorkingDraftItem[], WorkingDraftItem[]>
{
  readonly name = "ReceiptPiiScrubOp";
  readonly stage = "post_process" as const;
  readonly version = "1.0.0";

  execute(
    input: WorkingDraftItem[],
    _ctx: ReceiptPipelineContext,
  ): OperatorExecutionOutput<WorkingDraftItem[]> {
    let modifiedCount = 0;

    const output: WorkingDraftItem[] = input.map((item) => {
      const nextRawText = scrubReceiptText(item.rawText);
      const nextName = scrubReceiptText(item.name);
      const nextCanonicalName =
        item.canonicalName !== null
          ? scrubReceiptText(item.canonicalName)
          : null;

      const changed =
        nextRawText !== item.rawText ||
        nextName !== item.name ||
        nextCanonicalName !== item.canonicalName;

      if (changed) {
        modifiedCount += 1;
      }

      return {
        ...item,
        rawText: nextRawText,
        name: nextName,
        canonicalName: nextCanonicalName,
        allergenWarnings: [...item.allergenWarnings],
        operatorNotes: changed
          ? appendNote(item.operatorNotes, "pii_scrubbed")
          : [...item.operatorNotes],
      };
    });

    return {
      value: output,
      metrics: {
        inputCount: input.length,
        outputCount: output.length,
        modifiedCount,
        status: "ok",
      },
    };
  }
}
