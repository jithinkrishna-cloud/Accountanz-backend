import { z } from "zod";
import { listQuerySchema } from "../../utils/pagination.js";
import { ifscSchema, optionalText } from "../../utils/zod-helpers.js";
import { STAFF_TYPES, VERIFICATION_STATUSES } from "./staff.types.js";

/** A staff role (Admin → Settings → Roles); the server sets portal_role from its access level. */
const staffRoleId = z.coerce.number("Choose a role").int().positive("Choose a role");

export const staffListQuerySchema = listQuerySchema.extend({
  type: z.enum(STAFF_TYPES),
});

export const inviteStaffSchema = z.object({
  staff_type: z.enum(STAFF_TYPES),
  full_name: z.string().trim().min(2, "Enter the full name").max(150),
  email: z.email("Enter a valid email address").max(255).transform((v) => v.trim().toLowerCase()),
  phone: optionalText(30),
  staff_role_id: staffRoleId,
});

export const updateStaffSchema = z
  .object({
    full_name: z.string().trim().min(2).max(150),
    phone: optionalText(30),
    staff_role_id: staffRoleId,
    status: z.enum(["active", "disabled"]),
    hourly_rate: z.coerce.number().min(0).max(100000).nullable(),
    expertise: z.array(z.string().trim().min(1).max(60)).max(20),
    experience_years: z.coerce.number().int("Whole years").min(0).max(60).nullable(),
    /** Who takes over clients and open work when this person is disabled or rejected. */
    handover_to: z.coerce.number().int().positive().optional(),
    verification_status: z.enum(VERIFICATION_STATUSES),
    bank_account_name: optionalText(150),
    bank_account_number: z
      .string()
      .trim()
      .nullish()
      .transform((v) => (v ? v : null))
      .refine((v) => v === null || /^\d{9,18}$/.test(v), "Enter 9–18 digits"),
    bank_ifsc: ifscSchema,
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, "Nothing to update");

export type StaffListQuery = z.infer<typeof staffListQuerySchema>;
export type InviteStaffInput = z.infer<typeof inviteStaffSchema>;
export type UpdateStaffInput = z.infer<typeof updateStaffSchema>;
