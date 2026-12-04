import { z } from "zod";
import { gstinSchema, optionalText, panSchema } from "../../utils/zod-helpers.js";
import { ACCOUNTING_SOFTWARE, BUSINESS_TYPES } from "../clients/client.types.js";

export const INVOICE_BANDS = ["under_50", "50_200", "200_1000", "over_1000"] as const;
export const EMPLOYEE_BANDS = ["none", "1_10", "11_50", "over_50"] as const;
export const SALES_CHANNELS = ["offline", "own_website", "marketplaces", "b2b", "services"] as const;

/** Roughly how many entries a month each band means, for the assessment's transaction volume. */
export const INVOICE_BAND_VOLUME: Record<(typeof INVOICE_BANDS)[number], number> = { under_50: 50, "50_200": 200, "200_1000": 1000, over_1000: 2000 };

const website = z
  .string()
  .trim()
  .max(255)
  .nullish()
  .transform((v) => (v ? (/^https?:\/\//i.test(v) ? v : `https://${v}`) : null))
  .pipe(z.url("Enter a valid website").nullable());

/**
 * One wizard step's answers. Every field is optional so each step sends only its own; `step` is the step just
 * completed (the wizard resumes after the furthest one).
 */
export const signupAnswersSchema = z.object({
  step: z.coerce.number().int().min(2).max(9),
  // Step 2: structure
  business_type: z.enum(BUSINESS_TYPES).optional(),
  // Step 3: company
  legal_name: z.string().trim().min(2, "Enter the company's legal name").max(200).optional(),
  description: z.string().trim().min(10, "Describe the business in a sentence or two").max(1000).optional(),
  website: website.optional(),
  state: z.string().trim().min(2, "Choose a state").max(60).optional(),
  gstin: gstinSchema.optional(),
  pan: panSchema.optional(),
  // Step 4: size
  invoices_per_month: z.enum(INVOICE_BANDS).optional(),
  employees: z.enum(EMPLOYEE_BANDS).optional(),
  gst_registered: z.boolean().optional(),
  channels: z.array(z.enum(SALES_CHANNELS)).max(SALES_CHANNELS.length).optional(),
  // Step 5: books
  accounting_software: z.enum(ACCOUNTING_SOFTWARE).optional(),
  backlog_months: z.coerce.number().int().min(0).max(36).optional(),
});

export const choosePackageSchema = z.object({ package_id: z.coerce.number().int().positive("Choose a package") });

export const paySchema = z.object({
  acknowledged: z.literal(true, "Tick both boxes to continue"),
});

export const talkToUsSchema = z.object({ message: optionalText(1000) });

export type SignupAnswers = z.infer<typeof signupAnswersSchema>;
export type SignupProfile = {
  description?: string | null;
  website?: string | null;
  invoices_per_month?: (typeof INVOICE_BANDS)[number];
  employees?: (typeof EMPLOYEE_BANDS)[number];
  gst_registered?: boolean;
  channels?: (typeof SALES_CHANNELS)[number][];
  backlog_months?: number;
  /** The company has been named (step 3), so admins have been told about it. */
  named?: boolean;
};
