import { z } from "zod";
import { optionalText } from "../../utils/zod-helpers.js";

export const markPaidSchema = z.object({ reference: optionalText(100) });
export const rejectSchema = z.object({ reason: z.string().trim().min(3, "Give a reason (at least 3 characters)").max(300) });
export const minimumSchema = z.object({ amount: z.number().min(1).max(1_000_000) });
export const historyQuerySchema = z.object({ user_id: z.coerce.number().int().positive().optional() });

export type MarkPaidInput = z.infer<typeof markPaidSchema>;
export type RejectInput = z.infer<typeof rejectSchema>;
export type MinimumInput = z.infer<typeof minimumSchema>;
export type HistoryQuery = z.infer<typeof historyQuerySchema>;
