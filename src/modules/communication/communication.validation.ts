import { z } from "zod";
import { listQuerySchema } from "../../utils/pagination.js";
import { MEETING_REQUEST_STATUSES, THREAD_VISIBILITIES } from "./communication.types.js";

const body = z.string().trim().min(1, "Write a message").max(5000, "Keep messages under 5000 characters");
/** People @mentioned in the message (checked against who can be mentioned on the client). */
export const mentionsSchema = z.array(z.coerce.number().int().positive()).max(20).default([]);
/** Tasks #referenced in the message (checked against the conversation's client and who can see the thread). */
export const taskRefsSchema = z.array(z.coerce.number().int().positive()).max(10).default([]);

export const threadListQuerySchema = listQuerySchema.extend({
  client_id: z.coerce.number().int().positive().optional(),
  visibility: z.enum(THREAD_VISIBILITIES).optional(),
  /** "1" = only threads where I'm @mentioned. */
  mentioned: z.literal("1").optional(),
});

/** A client's conversation of one visibility: who can be @mentioned (/mentionable) or which tasks #referenced (/task-refs). */
export const mentionableQuerySchema = z.object({
  client_id: z.coerce.number().int().positive(),
  visibility: z.enum(THREAD_VISIBILITIES).default("client"),
});

/** "client" threads are shared with the client; "internal" threads are staff-only discussion about the client. */
export const newThreadSchema = z.object({
  client_id: z.coerce.number().int().positive(),
  visibility: z.enum(THREAD_VISIBILITIES),
  subject: z.string().trim().min(2, "Add a subject").max(200),
  body,
  mentions: mentionsSchema,
  tasks: taskRefsSchema,
});

export const replySchema = z.object({ body, mentions: mentionsSchema, tasks: taskRefsSchema });

/** A message inside a thread: /threads/:id/messages/:messageId. */
export const messageParam = z.object({ id: z.coerce.number().int().positive(), messageId: z.coerce.number().int().positive() });
export type MessageParam = z.infer<typeof messageParam>;

export const meetingListQuerySchema = listQuerySchema.extend({
  client_id: z.coerce.number().int().positive().optional(),
  when: z.enum(["upcoming", "past"]).default("upcoming"),
});

/** An outside meeting link (Meet, Zoom, Teams). Web links only: it ends up in an href. Empty = none. */
export const meetingLinkSchema = z
  .url({ protocol: /^https?$/, message: "Enter a web link (https://…)" })
  .max(500)
  .nullish()
  .or(z.literal("").transform(() => null))
  .transform((v) => v ?? null);

export const newMeetingSchema = z
  .object({
    client_id: z.coerce.number().int().positive(),
    title: z.string().trim().min(2, "Add a title").max(200),
    starts_at: z.iso.datetime({ offset: true, message: "Choose a start time" }),
    ends_at: z.iso.datetime({ offset: true, message: "Choose an end time" }),
    meeting_link: meetingLinkSchema,
    /** Invite the client's portal users. */
    invite_client: z.boolean().default(true),
    /** Colleagues on the client's team to invite (the organiser always attends). */
    staff_ids: z.array(z.coerce.number().int().positive()).max(20).default([]),
  })
  .refine((v) => new Date(v.ends_at) > new Date(v.starts_at), { path: ["ends_at"], message: "End after the start" })
  .refine((v) => new Date(v.starts_at) > new Date(), { path: ["starts_at"], message: "Choose a time in the future" });

export const meetingRequestListQuerySchema = listQuerySchema.extend({
  client_id: z.coerce.number().int().positive().optional(),
  status: z.enum(MEETING_REQUEST_STATUSES).optional(),
});

export const declineRequestSchema = z.object({
  reason: z.string().trim().min(2, "Tell the client why, or suggest another way").max(500),
});

export type ThreadListQuery = z.infer<typeof threadListQuerySchema>;
export type MeetingRequestListQuery = z.infer<typeof meetingRequestListQuerySchema>;
export type DeclineRequestInput = z.infer<typeof declineRequestSchema>;
export type NewThreadInput = z.infer<typeof newThreadSchema>;
export type MentionableQuery = z.infer<typeof mentionableQuerySchema>;
export type ReplyInput = z.infer<typeof replySchema>;
export type MeetingListQuery = z.infer<typeof meetingListQuerySchema>;
export type NewMeetingInput = z.infer<typeof newMeetingSchema>;
