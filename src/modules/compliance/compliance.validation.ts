import { z } from "zod";
import { optionalText } from "../../utils/zod-helpers.js";
import { todayIst } from "../timesheets/timesheet.guard.js";

const STATUSES = ["upcoming", "in_progress", "waiting_client", "filed", "not_applicable"] as const;
const REG = z.enum(["not_registered", "applied", "registered"]).nullable();

export const filingListQuerySchema = z.object({
  view: z.enum(["open", "overdue", "week", "waiting", "filed_month", "all"]).default("open"),
  client_id: z.coerce.number().int().positive().optional(),
  status: z.enum(STATUSES).optional(),
  authority: z.enum(["gst", "tds", "payroll", "income_tax", "roc", "state"]).optional(),
  assignee_id: z.coerce.number().int().positive().optional(),
  mine: z.enum(["1", "true"]).transform(() => true).optional(),
  handled_by: z.enum(["team", "client"]).optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
export type FilingListQuery = z.infer<typeof filingListQuerySchema>;

/** Everything but "filed" (which goes through /file with the acknowledgement). */
export const filingUpdateSchema = z
  .object({
    status: z.enum(["upcoming", "in_progress", "waiting_client", "not_applicable"]),
    assignee_id: z.number().int().positive().nullable(),
    handled_by: z.enum(["team", "client"]),
    notes: optionalText(1000),
    due_date: z.iso.date("Pick a date"),
    due_change_reason: optionalText(255),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, "Nothing to update");
export type FilingUpdateInput = z.infer<typeof filingUpdateSchema>;

export const fileSchema = z.object({
  acknowledgement_no: z.string().trim().min(3, "Enter the acknowledgement / ARN number").max(80),
  filed_on: z.iso.date("Pick the filing date").refine((d) => d <= todayIst(), "Filing date can't be in the future"),
  amount_paid: z.coerce.number().min(0).max(9_999_999_999).nullable().optional(),
  notes: optionalText(1000),
  /** Required when no proof file is attached: why it isn't available yet. */
  proof_pending_reason: optionalText(255),
});

/** "Waiting on client" with a document request. Due date defaults to 5 days before the filing. */
export const requestDocumentsSchema = z.object({
  description: z.string().trim().min(3, "Describe what you need").max(500),
  due_date: z.iso.date("Pick a date").refine((d) => d >= todayIst(), "Pick today or later").nullable().optional(),
});
export type RequestDocumentsInput = z.infer<typeof requestDocumentsSchema>;
export type FileInput = z.infer<typeof fileSchema>;

export const settingsSchema = z.object({
  profile: z.object({
    gst_filing_frequency: z.enum(["monthly", "qrmp"]),
    tax_audit_applicable: z.boolean(),
    agm_date: z.iso.date().nullable(),
    pf_status: REG,
    esi_status: REG,
  }),
  rules: z
    .array(
      z.object({
        code: z.string().max(20),
        enabled: z.boolean().nullable(),
        handled_by: z.enum(["team", "client"]).nullable(),
        assignee_id: z.number().int().positive().nullable(),
      }),
    )
    .max(50),
});
export type SettingsInput = z.infer<typeof settingsSchema>;

/** Close open filings of filing types that no longer apply (e.g. GST registration removed). */
export const closeStaleSchema = z.object({
  filing_ids: z.array(z.number().int().positive()).min(1, "Pick at least one filing").max(200),
  reason: z.string().trim().min(3, "Say why they don't apply").max(255),
});
export type CloseStaleInput = z.infer<typeof closeStaleSchema>;
