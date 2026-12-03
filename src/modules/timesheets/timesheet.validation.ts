import { z } from "zod";
import { optionalText } from "../../utils/zod-helpers.js";

const isoDate = (msg: string) => z.iso.date(msg);
const minutes = z.coerce.number().int("Use whole minutes").min(1, "Log at least 1 minute").max(720, "Log at most 12 hours per entry");

/** Any date in the week; the service turns it into that week's Monday. Admins may pick whose week. */
export const weekQuerySchema = z.object({
  week: isoDate("Pick a week").optional(),
  user_id: z.coerce.number().int().positive().optional(),
});

/** Effort by client over a date range (at most a year). */
export const effortQuerySchema = z
  .object({
    from: isoDate("Pick a start date"),
    to: isoDate("Pick an end date"),
    client_id: z.coerce.number().int().positive().optional(),
  })
  .refine((v) => v.from <= v.to, { path: ["to"], message: "The end date must be on or after the start date" })
  .refine((v) => (Date.parse(v.to) - Date.parse(v.from)) / 86_400_000 <= 366, { path: ["to"], message: "Pick a range of a year or less" });

export const loggableTasksQuerySchema = z.object({ q: z.string().trim().max(100).optional() });

export const createEntrySchema = z.object({
  task_id: z.coerce.number({ error: "Pick a task" }).int().positive("Pick a task"),
  minutes,
  note: optionalText(500),
  logged_on: isoDate("Pick the date"),
});

export const updateEntrySchema = z
  .object({ minutes, note: optionalText(500), logged_on: isoDate("Pick the date") })
  .partial()
  .refine((v) => Object.keys(v).length > 0, "Nothing to update");

export type WeekQuery = z.infer<typeof weekQuerySchema>;
export type EffortQuery = z.infer<typeof effortQuerySchema>;
export type CreateEntryInput = z.infer<typeof createEntrySchema>;
export type UpdateEntryInput = z.infer<typeof updateEntrySchema>;
