import { env } from "../../config/env.js";
import { AppError } from "../../utils/app-error.js";
import { clientScope, isAdmin, requireClientAccess } from "../access/client-access.js";
import { CLIENT_ROLES } from "../../types/auth.types.js";
import { queryOne } from "../../database/connection.js";
import { recordAudit } from "../audit/audit.service.js";
import * as commRepo from "../communication/communication.repository.js";
import type { MeetingListQuery } from "../communication/communication.validation.js";
import * as repo from "./meeting.repository.js";
import { configureStreamCallTypes, deleteCallRecording, ensureMeetingCall, generateStreamUserToken, getCallRecordings, setCallMemberRole, streamEnabled, upsertStreamUsers, type CallRole } from "./stream/stream.service.js";
import { logger } from "../../utils/logger.js";
import { notifyMeetingLinkReady } from "../notifications/notification.service.js";
import { pushEnabled, pushToUsers } from "../push/push.service.js";
import { notifyInApp } from "../notifications/inbox.service.js";

export const listMeetings = (actor: import("../../types/auth.types.js").AuthUser, q: MeetingListQuery) =>
  commRepo.listMeetings(q, clientScope(actor, "mt.client_id"));

async function requireMeeting(actor: import("../../types/auth.types.js").AuthUser, id: number) {
  const meeting = await repo.findMeeting(id);
  if (!meeting) throw AppError.notFound("Meeting");
  if ((CLIENT_ROLES as readonly string[]).includes(actor.role)) {
    const m = await queryOne<{ ok: 1 }>(
      `SELECT 1 AS ok FROM client_users cu JOIN clients c ON c.id = cu.client_id WHERE cu.user_id = ? AND cu.client_id = ? AND c.status <> 'exited' LIMIT 1`,
      [actor.id, meeting.client_id],
    );
    if (!m) throw AppError.notFound("Meeting");
    return meeting;
  }
  await requireClientAccess(actor, meeting.client_id, "Meeting");
  return meeting;
}

function canJoinNow(meeting: { starts_at: string; ends_at: string }) {
  const now = Date.now();
  const start = new Date(`${meeting.starts_at.replace(" ", "T")}Z`).getTime();
  const end = new Date(`${meeting.ends_at.replace(" ", "T")}Z`).getTime();
  return now >= start - 10 * 60_000 && now <= end + 30 * 60_000;
}

/** Staff moderate the call (Stream "host"); clients just take part ("call_member"). Unknown → the safer member role. */
const callRoleFor = (portalRole: string | undefined): CallRole =>
  portalRole && !(CLIENT_ROLES as readonly string[]).includes(portalRole) ? "host" : "call_member";

/** A link to Accountanz's own video room (`<APP_URL>/join/<token>`), as opposed to an outside one. */
const isRoomLink = (link: string) => link.startsWith(`${env.APP_URL}/join/`) || link.startsWith("/join/");

async function ensureStreamForMeeting(meetingId: number) {
  if (!streamEnabled()) throw new AppError("UNAVAILABLE", "Video meetings are not configured");
  const meeting = await repo.findMeeting(meetingId);
  if (!meeting) throw AppError.notFound("Meeting");
  if (meeting.stream_call_id && meeting.join_token) return meeting;

  const callId = `meeting-${meeting.id}`;
  const joinToken = meeting.join_token ?? repo.createJoinToken();
  // The built-in room is the default link. An outside link (Meet, Zoom, Teams) given by the client or staff is kept;
  // the Stream call is still created so the in-app room works as a fallback.
  const ownLink = meeting.meeting_link && !isRoomLink(meeting.meeting_link) ? meeting.meeting_link : null;
  const meetingLink = ownLink ?? `${env.APP_URL}/join/${joinToken}`;
  const attendeeIds = (await repo.meetingAttendeeUserIds(meeting.id)).map((r) => r.user_id).filter(Boolean);
  const memberIds = [meeting.organiser_id, ...attendeeIds].filter((id): id is number => Number.isInteger(id));
  const users = new Map((await repo.userNames([...new Set(memberIds)])).map((u) => [u.id, u]));
  await upsertStreamUsers([...new Set(memberIds)].map((id) => ({ id, name: users.get(id)?.full_name ?? `User ${id}` })));
  const members = [...new Set(memberIds)].map((id) => ({ id, role: callRoleFor(users.get(id)?.portal_role) }));
  await ensureMeetingCall(callId, meeting.organiser_id ?? memberIds[0] ?? 0, members);
  await repo.attachStreamCall(meeting.id, callId, joinToken, meetingLink);
  return (await repo.findMeeting(meetingId))!;
}

export async function provisionMeeting(meetingId: number) {
  try {
    return await ensureStreamForMeeting(meetingId);
  } catch (err) {
    logger.warn({ err, meetingId }, "Stream meeting provisioning failed");
    return null;
  }
}

export async function getMeeting(actor: import("../../types/auth.types.js").AuthUser, id: number) {
  const meeting = await requireMeeting(actor, id);
  return meeting;
}

export async function joinMeeting(actor: import("../../types/auth.types.js").AuthUser, id: number) {
  const meeting = await requireMeeting(actor, id);
  if (!canJoinNow(meeting)) throw AppError.conflict("This meeting can be joined 10 minutes before start until 30 minutes after end");
  const streamMeeting = await ensureStreamForMeeting(meeting.id);
  const callId = streamMeeting.stream_call_id;
  if (!callId) throw new AppError("UNAVAILABLE", "Meeting video room is unavailable");
  // Set this person's call role now (calls created before roles existed, staff joining a meeting they weren't invited to).
  await upsertStreamUsers([{ id: actor.id, name: actor.fullName }]);
  await setCallMemberRole(callId, actor.id, callRoleFor(actor.role));
  const token = generateStreamUserToken(actor.id);
  const apiKey = env.STREAM_API_KEY ?? env.NEXT_PUBLIC_STREAM_API_KEY; if(!apiKey) throw new AppError("UNAVAILABLE","Video meetings are not configured"); return { callId, token, apiKey, meeting: streamMeeting };
}

/**
 * The invitation link `/join/<token>`: which meeting it is and which portal's room page to open for this person.
 * Works for clients and staff alike (same access rule as the meeting itself). Timing is checked on Join, where the
 * room page can explain "opens 10 minutes before the start", so an early click still lands on the meeting.
 */
export async function resolveJoinToken(actor: import("../../types/auth.types.js").AuthUser, token: string) {
  const byToken = await repo.findMeetingByJoinToken(token);
  if (!byToken) throw AppError.notFound("Meeting link");
  const meeting = await requireMeeting(actor, byToken.id);
  return { meetingId: meeting.id, portal: portalOf(actor.role) };
}

/** A Stream timestamp as epoch ms. Stream sends ISO strings in webhooks, but listRecordings gives nanosecond numbers. */
export const toMs = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.getTime();
  const n = typeof v === "number" || typeof v === "bigint" ? Number(v) : /^\d+$/.test(String(v)) ? Number(v) : NaN;
  if (!Number.isNaN(n)) return n > 1e17 ? n / 1e6 : n > 1e14 ? n / 1e3 : n > 1e11 ? n : n * 1000; // ns, µs, ms, s
  const t = new Date(String(v)).getTime();
  return Number.isNaN(t) ? null : t;
};

/** A Stream timestamp as a MySQL UTC DATETIME string, or null. */
export const toSqlUtc = (v: unknown) => {
  const ms = toMs(v);
  return ms == null ? null : new Date(ms).toISOString().slice(0, 19).replace("T", " ");
};

/** Pull the latest recording from Stream (a fresh, signed download link). Staff only: clients never see recordings. */
export async function syncRecording(actor: import("../../types/auth.types.js").AuthUser, id: number) {
  if ((CLIENT_ROLES as readonly string[]).includes(actor.role)) throw AppError.forbidden();
  const meeting = await requireMeeting(actor, id);
  if (!meeting.stream_call_id) throw AppError.notFound("Meeting recording");
  const recordings = await getCallRecordings(meeting.stream_call_id);
  const at = (r: any) => toMs(r.start_time ?? r.end_time) ?? 0;
  const latest = [...recordings].sort((a: any, b: any) => at(b) - at(a))[0] as any;
  if (latest?.url) {
    await repo.updateRecording(meeting.id, {
      recording_status: "ready",
      recording_url: latest.url,
      recording_filename: latest.filename ?? null,
      recording_started_at: toSqlUtc(latest.start_time) ?? meeting.recording_started_at,
      recording_ended_at: toSqlUtc(latest.end_time) ?? meeting.recording_ended_at ?? toSqlUtc(new Date()),
    });
  }
  await recordAudit(actor, { action: "Meeting recording synced", entityType: "Meeting", entityId: meeting.id, clientId: meeting.client_id });
  return repo.findMeeting(id);
}

// ── Room job: every meeting without its own link gets an Accountanz video (Stream) room link ──
// Scheduling already provisions right away; this catches meetings scheduled while Stream was down or not yet configured.

const ROOM_EVERY_MS = 5 * 60_000;
let roomTimer: NodeJS.Timeout | null = null;
let roomRunning = false;

export async function provisionMissingRooms() {
  if (roomRunning || !streamEnabled()) return 0;
  roomRunning = true;
  let done = 0;
  try {
    for (const { id } of await repo.meetingsNeedingRoom(20)) {
      if (!(await provisionMeeting(id))) continue;
      done += 1;
      // Its invitation went out without a join link: send everyone the link now.
      void notifyMeetingLinkReady(id);
    }
    if (done) logger.info({ count: done }, "Video rooms created for meetings without a link");
  } catch (err) {
    logger.error({ err }, "Video room pass failed");
  } finally {
    roomRunning = false;
  }
  return done;
}

// ── Web Push alerts: the same "starts in 10 minutes" / "is live now" alerts the open tabs show, for closed tabs ──

const portalOf = (role: string) => ((CLIENT_ROLES as readonly string[]).includes(role) ? "app" : isAdmin({ role: role as never }) ? "admin" : "team");

/** Where the notification's Join goes for this person: an outside link as is, otherwise their portal's room page. */
const joinUrlFor = (m: { id: number; meeting_link: string | null }, role: string) =>
  m.meeting_link && !isRoomLink(m.meeting_link) ? m.meeting_link : `/${portalOf(role)}/meetings/${m.id}/room`;

const REMINDER_MIN = 10;

/**
 * The 10-minute reminder for every meeting that's due (each once per start time): always in the bell, and as a
 * Web Push alert when push is set up.
 */
export async function pushMeetingReminders() {
  let n = 0;
  for (const m of await repo.meetingsDueReminder(REMINDER_MIN)) {
    if (!(await repo.claimReminderPush(m.id))) continue;
    const mins = Math.max(1, Math.round((new Date(`${m.starts_at.replace(" ", "T")}Z`).getTime() - Date.now()) / 60_000));
    const recipients = await repo.meetingRecipients(m.id);
    await notifyInApp(recipients.map((r) => r.id), {
      event: `meeting-reminder/${m.id}/${m.starts_at}`,
      category: "meeting",
      title: `${m.title} starts in ${mins} minute${mins === 1 ? "" : "s"}`,
      body: `Meeting with ${m.client_name}`,
      clientId: m.client_id,
      link: (p) => `/${p}/meetings/${m.id}`,
    });
    if (!pushEnabled()) continue;
    const roles = new Map(recipients.map((r) => [r.id, r.portal_role]));
    n += await pushToUsers([...roles.keys()], (uid) => ({
      title: `${m.title} starts in ${mins} minute${mins === 1 ? "" : "s"}`,
      body: `Meeting with ${m.client_name}. Click Join meeting.`,
      tag: `meeting-${m.id}`,
      url: joinUrlFor(m, roles.get(uid)!),
    }));
  }
  return n;
}

/** Someone joined the video call and it wasn't announced yet: tell everyone else invited (not the person who joined). */
export async function pushMeetingLive(meetingId: number) {
  if (!pushEnabled() || !(await repo.claimLivePush(meetingId))) return 0;
  const [m, starter, recipients] = await Promise.all([repo.findMeeting(meetingId), repo.liveStarter(meetingId), repo.meetingRecipients(meetingId)]);
  if (!m) return 0;
  const roles = new Map(recipients.filter((r) => r.id !== starter?.live_started_by).map((r) => [r.id, r.portal_role]));
  return pushToUsers([...roles.keys()], (uid) => ({
    title: `${m.title} is live now`,
    body: `${starter?.live_by_name ?? "Someone"} joined · Meeting with ${m.client_name}. Click Join meeting.`,
    tag: `meeting-${m.id}`,
    url: joinUrlFor(m, roles.get(uid)!),
  }));
}

const REMINDER_EVERY_MS = 60_000;
let reminderTimer: NodeJS.Timeout | null = null;

// ── Recording retention: recordings are kept 7 days after they end, then deleted from Stream ──

export const RECORDING_KEEP_DAYS = 7;
const PURGE_EVERY_MS = 6 * 60 * 60_000;
let purgeTimer: NodeJS.Timeout | null = null;
let purgeRunning = false;

/**
 * Deletes every Stream recording file of meetings past the keep period, then marks the meeting "deleted" (link
 * cleared). A file newer than the cutoff (a later session of the same call) is kept, and the meeting waits for it.
 */
export async function purgeExpiredRecordings() {
  if (purgeRunning || !streamEnabled()) return 0;
  purgeRunning = true;
  let purged = 0;
  try {
    const cutoff = Date.now() - RECORDING_KEEP_DAYS * 24 * 60 * 60_000;
    for (const m of await repo.meetingsWithExpiredRecordings(RECORDING_KEEP_DAYS, 50)) {
      try {
        let keep = 0;
        for (const r of await getCallRecordings(m.stream_call_id)) {
          if ((toMs(r.end_time ?? r.start_time) ?? 0) >= cutoff) keep += 1;
          else await deleteCallRecording(m.stream_call_id, r.session_id, r.filename);
        }
        if (keep) continue;
        await repo.markRecordingDeleted(m.id);
        purged += 1;
      } catch (err) {
        logger.warn({ err, meetingId: m.id }, "Deleting an expired meeting recording failed; will retry");
      }
    }
    if (purged) logger.info({ count: purged }, "Expired meeting recordings deleted");
  } catch (err) {
    logger.error({ err }, "Recording retention pass failed");
  } finally {
    purgeRunning = false;
  }
  return purged;
}

export function startMeetingRoomJob() {
  if (roomTimer || reminderTimer) return;
  // Reminders work for every meeting (outside links too), so they don't depend on Stream; the bell gets them even
  // without Web Push.
  reminderTimer = setInterval(() => void pushMeetingReminders().catch((err) => logger.error({ err }, "Meeting reminder failed")), REMINDER_EVERY_MS);
  reminderTimer.unref();
  if (!pushEnabled()) logger.warn("Web Push isn't configured (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY): meeting alerts only reach open tabs and the bell");
  if (!streamEnabled()) {
    logger.warn("Stream isn't configured (STREAM_API_KEY / STREAM_API_SECRET): meetings without their own link get no video room");
    return;
  }
  void provisionMissingRooms();
  roomTimer = setInterval(() => void provisionMissingRooms(), ROOM_EVERY_MS);
  roomTimer.unref();
  void purgeExpiredRecordings();
  purgeTimer = setInterval(() => void purgeExpiredRecordings(), PURGE_EVERY_MS);
  purgeTimer.unref();
}

export function stopMeetingRoomJob() {
  if (roomTimer) clearInterval(roomTimer);
  if (purgeTimer) clearInterval(purgeTimer);
  if (reminderTimer) clearInterval(reminderTimer);
  reminderTimer = null;
  roomTimer = null;
  purgeTimer = null;
}

export async function configureStream() {
  await configureStreamCallTypes();
}
