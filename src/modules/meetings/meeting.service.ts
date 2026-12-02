import { env } from "../../config/env.js";
import { AppError } from "../../utils/app-error.js";
import { clientScope, isAdmin, requireClientAccess } from "../access/client-access.js";
import { CLIENT_ROLES } from "../../types/auth.types.js";
import { queryOne } from "../../database/connection.js";
import { recordAudit } from "../audit/audit.service.js";
import * as commRepo from "../communication/communication.repository.js";
import type { MeetingListQuery } from "../communication/communication.validation.js";
import * as repo from "./meeting.repository.js";
import { configureStreamCallTypes, ensureMeetingCall, generateStreamUserToken, getCallRecordings, streamEnabled, upsertStreamUsers } from "./stream/stream.service.js";
import { logger } from "../../utils/logger.js";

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
  await upsertStreamUsers(memberIds.map((id) => ({ id, name: `User ${id}` })));
  await ensureMeetingCall(callId, meeting.organiser_id ?? memberIds[0] ?? 0, memberIds);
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
  const token = generateStreamUserToken(actor.id);
  const apiKey = env.STREAM_API_KEY ?? env.NEXT_PUBLIC_STREAM_API_KEY; if(!apiKey) throw new AppError("UNAVAILABLE","Video meetings are not configured"); return { callId, token, apiKey, meeting: streamMeeting };
}

export async function resolveJoinToken(actor: import("../../types/auth.types.js").AuthUser, token: string) {
  const meeting = await repo.findMeetingByJoinToken(token);
  if (!meeting) throw AppError.notFound("Meeting link");
  await requireClientAccess(actor, meeting.client_id, "Meeting");
  if (!canJoinNow(meeting)) throw AppError.conflict("This meeting is not currently joinable");
  const callId = meeting.stream_call_id;
  if (!callId) throw new AppError("UNAVAILABLE", "Meeting video room is unavailable");
  return { meetingId: meeting.id, callId };
}

export async function syncRecording(actor: import("../../types/auth.types.js").AuthUser, id: number) {
  const meeting = await requireMeeting(actor, id);
  if (!meeting.stream_call_id) throw AppError.notFound("Meeting recording");
  const recordings = await getCallRecordings(meeting.stream_call_id);
  const latest = [...recordings].sort((a: any, b: any) => new Date(b.start_time ?? b.end_time ?? 0).getTime() - new Date(a.start_time ?? a.end_time ?? 0).getTime())[0] as any;
  if (latest?.url) {
    await repo.updateRecording(meeting.id, {
      recording_status: "ready",
      recording_url: latest.url,
      recording_filename: latest.filename ?? null,
    });
  }
  await recordAudit(actor, { action: "Meeting recording synced", entityType: "Meeting", entityId: meeting.id, clientId: meeting.client_id });
  return repo.findMeeting(id);
}

export async function configureStream() {
  await configureStreamCallTypes();
}
