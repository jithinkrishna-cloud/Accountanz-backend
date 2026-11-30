import { z } from "zod";
import { periodSchema } from "../../utils/zod-helpers.js";

const text = (max: number) => z.string().trim().max(max).nullable().transform((v) => (v ? v : null));
const amount = z.coerce.number().min(0).max(9_999_999_999).nullable();

/** A bookkeeper's corrections to read invoice data. Only the fields sent change. */
export const extractionUpdateSchema = z
  .object({
    voucher_type: text(60),
    party_name: text(200),
    party_gstin: z.string().trim().toUpperCase().max(15).nullable().transform((v) => (v ? v : null)),
    invoice_number: text(80),
    invoice_date: z.iso.date("Use YYYY-MM-DD").nullable(),
    taxable_amount: amount,
    gst_rate: z.coerce.number().min(0).max(100).nullable(),
    gst_amount: amount,
    total_amount: amount,
    suggested_ledger: text(150),
    suggested_group: text(150),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, "Nothing to update");
export type ExtractionUpdateInput = z.infer<typeof extractionUpdateSchema>;

export const EXTRACTION_STATUSES = ["queued", "processing", "ready", "verified", "failed", "discarded"] as const;

export const extractionListQuerySchema = z.object({
  client_id: z.coerce.number().int().positive(),
  period: periodSchema.optional(),
  status: z.enum(EXTRACTION_STATUSES).optional(),
});
export const extractionExportQuerySchema = extractionListQuerySchema.omit({ status: true });
