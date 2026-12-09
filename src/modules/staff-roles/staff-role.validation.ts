import { z } from "zod";
import { ACCESS_LEVELS } from "./staff-role.types.js";

export const roleInputSchema = z.object({
  name: z.string().trim().min(2, "Enter a name of at least 2 characters").max(60, "Keep the name under 60 characters"),
  description: z
    .string()
    .trim()
    .max(200, "Keep the description under 200 characters")
    .nullish()
    .transform((v) => (v ? v : null)),
  access_level: z.enum(ACCESS_LEVELS, "Choose an access level"),
});

export type RoleInput = z.infer<typeof roleInputSchema>;
