import { z } from "zod";
import { listQuerySchema } from "../../utils/pagination.js";

const day = z.iso.date("Use a date like 2026-12-03").optional();

/** Search plus an optional date range (IST calendar days, both ends included). */
const filters = {
  q: listQuerySchema.shape.q,
  from: day,
  to: day,
};
const rangeOrder = (v: { from?: string; to?: string }) => !v.from || !v.to || v.from <= v.to;
const rangeError = { message: "The start date must be on or before the end date", path: ["to"] };

export const auditListQuerySchema = listQuerySchema.extend(filters).refine(rangeOrder, rangeError);
export const auditExportQuerySchema = z.object(filters).refine(rangeOrder, rangeError);

export type AuditFilters = z.infer<typeof auditExportQuerySchema>;
export type AuditListQuery = z.infer<typeof auditListQuerySchema>;
