import { z } from "zod";
import { PRIORITIES } from "../../utils/priority.js";
import { createFolderSchema } from "../document-folders/document-folder.validation.js";
import { listQuerySchema } from "../../utils/pagination.js";
import { periodSchema } from "../../utils/zod-helpers.js";
import { DOCUMENT_CATEGORIES, DOCUMENT_STATUSES, REQUEST_STATUSES } from "./document.types.js";

const blankToUndefined = z.literal("").transform(() => undefined);

export const documentListQuerySchema = listQuerySchema.extend({
  client_id: z.coerce.number().int().positive().optional(),
  category: z.enum(DOCUMENT_CATEGORIES).optional(),
  status: z.enum(DOCUMENT_STATUSES).optional(),
  /** One Document Centre folder ("root" = top level); omitted = every folder. */
  folder_id: z.union([z.literal("root"), z.coerce.number().int().positive()]).optional(),
});

export const requestListQuerySchema = listQuerySchema.extend({
  client_id: z.coerce.number().int().positive().optional(),
  priority: z.enum(PRIORITIES).optional(),
  status: z.enum(REQUEST_STATUSES).default("open"),
});

export const documentStatusSchema = z.object({ status: z.enum(DOCUMENT_STATUSES) });

/** Staff ask a client for a document, optionally for a period and one of the client's tasks. */
export const createRequestSchema = z.object({
  client_id: z.coerce.number().int().positive(),
  description: z.string().trim().min(3, "Describe what you need").max(500),
  period: periodSchema.nullish().transform((v) => v ?? null),
  due_date: z.iso.date("Use a valid date").nullish().transform((v) => v ?? null),
  /** Requests are always for a task: the task decides the folder and tells the client which job it is for. */
  task_id: z.coerce.number({ error: "Pick the task this is for" }).int().positive("Pick the task this is for"),
  priority: z.enum(PRIORITIES, { error: "Pick a priority" }).default("medium"),
});

/** Staff change an open request's priority. */
export const requestPrioritySchema = z.object({ priority: z.enum(PRIORITIES, { error: "Pick a priority" }) });

/** Staff upload (multipart fields), e.g. a document the client sent by e-mail or WhatsApp. */
export const staffUploadSchema = z.object({
  client_id: z.coerce.number().int().positive(),
  category: z.enum(DOCUMENT_CATEGORIES).default("other"),
  period: periodSchema.optional().or(blankToUndefined),
  task_id: z.coerce.number().int().positive().optional().or(blankToUndefined),
  /** Document Centre folder to file it in (blank = top level). */
  folder_id: z.coerce.number().int().positive().optional().or(blankToUndefined),
});

export const staffFolderListQuerySchema = z.object({ client_id: z.coerce.number().int().positive() });
export const staffCreateFolderSchema = createFolderSchema.extend({ client_id: z.coerce.number().int().positive() });

export type DocumentListQuery = z.infer<typeof documentListQuerySchema>;
export type RequestListQuery = z.infer<typeof requestListQuerySchema>;
export type DocumentStatusInput = z.infer<typeof documentStatusSchema>;
/** priority is optional for requests made inside the app (e.g. compliance), which start at Medium. */
/** A message on a request's conversation (same limits as Messages). */
export const requestMessageSchema = z.object({ body: z.string().trim().min(1, "Write a message").max(5000, "Keep messages under 5000 characters") });
export const requestAssigneeSchema = z.object({ assignee_id: z.coerce.number({ error: "Pick someone" }).int().positive("Pick someone") });

export type CreateRequestInput = Omit<z.infer<typeof createRequestSchema>, "priority"> & { priority?: z.infer<typeof createRequestSchema>["priority"] };
export type RequestPriorityInput = z.infer<typeof requestPrioritySchema>;
export type StaffUploadInput = z.infer<typeof staffUploadSchema>;
export type StaffCreateFolderInput = z.infer<typeof staffCreateFolderSchema>;
