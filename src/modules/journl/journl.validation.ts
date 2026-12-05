import { z } from "zod";

/** A JournL connection code (BPC-XXXXX-…); JournL itself normalises case, spaces and dashes. */
export const connectBodySchema = z.object({
  code: z.string().trim().min(6, "Paste the connection code from JournL").max(64, "That doesn't look like a JournL connection code"),
});

export type ConnectBody = z.infer<typeof connectBodySchema>;

const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use a month like 2026-11");

export const summaryQuerySchema = z.object({ month: monthSchema.optional() });
export const vouchersQuerySchema = z.object({
  month: monthSchema,
  ledgerId: z.string().trim().min(1).max(40),
  cursor: z.string().max(2000).optional(),
});
export const resultParamsSchema = z.object({ id: z.coerce.number().int().positive(), month: monthSchema });
export const commentarySchema = z.object({
  commentary: z.string().trim().max(5000, "Keep the commentary under 5000 characters"),
});

export type SummaryQuery = z.infer<typeof summaryQuerySchema>;
export type VouchersQuery = z.infer<typeof vouchersQuerySchema>;
export type ResultParams = z.infer<typeof resultParamsSchema>;
export type CommentaryBody = z.infer<typeof commentarySchema>;
