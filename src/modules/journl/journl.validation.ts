import { z } from "zod";

/** A JournL connection code (BPC-XXXXX-…); JournL itself normalises case, spaces and dashes. */
export const connectBodySchema = z.object({
  code: z.string().trim().min(6, "Paste the connection code from JournL").max(64, "That doesn't look like a JournL connection code"),
});

export type ConnectBody = z.infer<typeof connectBodySchema>;
