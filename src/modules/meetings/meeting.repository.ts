import { randomBytes } from "node:crypto";
import type { PoolConnection } from "mysql2/promise";
import { execute, query, queryOne } from "../../database/connection.js";
import type { MeetingRow } from "../communication/communication.types.js";

/** A user's default meeting link; null = the built-in video room. */
export const defaultMeetingLink = async (userId: number) =>
  (await queryOne<{ default_meeting_link: string | null }>(`SELECT default_meeting_link FROM users WHERE id = ?`, [userId]))?.default_meeting_link ?? null;

export const setDefaultMeetingLink = (userId: number, link: string | null) =>
  execute(`UPDATE users SET default_meeting_link = ? WHERE id = ?`, [link, userId]);

export interface MeetingStreamRow extends MeetingRow {
  stream_call_id: string | null;
  join_token: string | null;
  recording_status: string;
  recording_url: string | null;
  recording_filename: string | null;
  recording_started_at: string | null;
  recording_ended_at: string | null;
}

const MEETING_COLUMNS = `mt.id, mt.client_id, COALESCE(c.trade_name, c.legal_name) AS client_name, mt.title, mt.starts_at, mt.ends_at,
  mt.meeting_link, mt.stream_call_id, mt.join_token, mt.recording_status, mt.recording_url, mt.recording_filename, mt.recording_started_at, mt.recording_ended_at,
  mt.organiser_id, u.full_name AS organiser,
  (SELECT GROUP_CONCAT(ma.email ORDER BY ma.email SEPARATOR ', ') FROM meeting_attendees ma WHERE ma.meeting_id = mt.id) AS attendees`;

export const findMeeting = (id: number) =>
  queryOne<MeetingStreamRow & { upcoming: 0 | 1 }>(
    `SELECT mt.starts_at > UTC_TIMESTAMP() AS upcoming, ${MEETING_COLUMNS}
       FROM meetings mt JOIN clients c ON c.id = mt.client_id LEFT JOIN users u ON u.id = mt.organiser_id WHERE mt.id = ?`,
    [id],
  );

export const findMeetingByJoinToken = (joinToken: string) =>
  queryOne<MeetingStreamRow & { upcoming: 0 | 1 }>(
    `SELECT mt.starts_at > UTC_TIMESTAMP() AS upcoming, ${MEETING_COLUMNS}
       FROM meetings mt JOIN clients c ON c.id = mt.client_id LEFT JOIN users u ON u.id = mt.organiser_id WHERE mt.join_token = ?`,
    [joinToken],
  );

export const findMeetingByCallId = (callId: string) =>
  queryOne<MeetingStreamRow>(`SELECT ${MEETING_COLUMNS} FROM meetings mt JOIN clients c ON c.id = mt.client_id LEFT JOIN users u ON u.id = mt.organiser_id WHERE mt.stream_call_id = ?`, [callId]);

export const meetingAttendeeUserIds = (meetingId: number) =>
  query<{ user_id: number }>(`SELECT user_id FROM meeting_attendees WHERE meeting_id = ? AND user_id IS NOT NULL`, [meetingId]);

/**
 * This user's meetings starting within `minutes` or already under way: ones they organise or are invited to
 * (by user id or email). Feeds the "meeting starting" alerts.
 */
export const meetingsStartingSoon = (userId: number, email: string, minutes: number) =>
  query<{
    id: number; title: string; starts_at: string; ends_at: string; meeting_link: string | null; client_name: string;
    /** Set while the video call is live (someone is in it): when it went live, who joined first, and whether that was me. */
    live_started_at: string | null; live_by_name: string | null; live_by_me: 0 | 1;
  }>(
    `SELECT mt.id, mt.title, mt.starts_at, mt.ends_at, mt.meeting_link, COALESCE(c.trade_name, c.legal_name) AS client_name,
            IF(mt.live_session_id IS NOT NULL AND mt.live_ended_at IS NULL, mt.live_started_at, NULL) AS live_started_at,
            lu.full_name AS live_by_name, (mt.live_started_by <=> ?) AS live_by_me
       FROM meetings mt JOIN clients c ON c.id = mt.client_id LEFT JOIN users lu ON lu.id = mt.live_started_by
      WHERE ((mt.ends_at > UTC_TIMESTAMP() AND mt.starts_at <= UTC_TIMESTAMP() + INTERVAL ? MINUTE)
             -- A call can start early or run over: while it's live it counts, for up to 6 hours (a missed "ended" webhook)
             OR (mt.live_session_id IS NOT NULL AND mt.live_ended_at IS NULL AND mt.live_started_at > UTC_TIMESTAMP() - INTERVAL 6 HOUR))
        AND (mt.organiser_id = ? OR EXISTS (SELECT 1 FROM meeting_attendees ma WHERE ma.meeting_id = mt.id AND (ma.user_id = ? OR ma.email = ?)))
      ORDER BY mt.starts_at LIMIT 10`,
    [userId, minutes, userId, userId, email],
  );

// ── Live state from Stream webhooks. Events can arrive out of order, so each update keeps what a same-session event set. ──

// "Same live period" = same session id and not ended. Stream can reuse a session id when someone rejoins soon after
// everyone left, so an ended session coming back counts as newly live. MySQL applies SET assignments left to right
// (later ones see earlier results), so the period test runs first and live_ended_at / live_session_id are set last.
const SAME_PERIOD = `(live_session_id <=> ? AND live_ended_at IS NULL)`;

/** call.session_started: the call is live (first person joined). Keeps the joiner if participant_joined came first. */
export const markLiveStarted = (meetingId: number, sessionId: string) =>
  execute(
    `UPDATE meetings SET
            live_started_by = IF(${SAME_PERIOD}, live_started_by, NULL),
            live_started_at = IF(${SAME_PERIOD}, COALESCE(live_started_at, UTC_TIMESTAMP()), UTC_TIMESTAMP()),
            live_ended_at = NULL,
            live_session_id = ?
      WHERE id = ?`,
    [sessionId, sessionId, sessionId, meetingId],
  );

/** call.session_participant_joined: remember who joined first in this live period (the one who "started" it). */
export const markLiveJoined = (meetingId: number, sessionId: string, userId: number | null) =>
  execute(
    `UPDATE meetings SET
            live_started_by = IF(${SAME_PERIOD} AND live_started_by IS NOT NULL, live_started_by, ?),
            live_started_at = IF(${SAME_PERIOD}, COALESCE(live_started_at, UTC_TIMESTAMP()), UTC_TIMESTAMP()),
            live_ended_at = NULL,
            live_session_id = ?
      WHERE id = ?`,
    [sessionId, userId, sessionId, sessionId, meetingId],
  );

/** call.session_ended / call.ended: nobody is in the call any more. */
export const markLiveEnded = (meetingId: number, sessionId: string | null) =>
  execute(`UPDATE meetings SET live_ended_at = UTC_TIMESTAMP() WHERE id = ? AND (? IS NULL OR live_session_id <=> ?)`, [meetingId, sessionId, sessionId]);

// ── Web Push claims: each UPDATE succeeds for exactly one caller, so a reminder / live alert is pushed once ──

/** Meetings starting within `minutes` whose reminder wasn't pushed for this start time (a moved meeting gets a new one). */
export const meetingsDueReminder = (minutes: number) =>
  query<{ id: number; client_id: number; title: string; starts_at: string; meeting_link: string | null; client_name: string }>(
    `SELECT mt.id, mt.client_id, mt.title, mt.starts_at, mt.meeting_link, COALESCE(c.trade_name, c.legal_name) AS client_name
       FROM meetings mt JOIN clients c ON c.id = mt.client_id
      WHERE mt.starts_at > UTC_TIMESTAMP() AND mt.starts_at <= UTC_TIMESTAMP() + INTERVAL ? MINUTE
        AND NOT (mt.reminder_pushed_for <=> mt.starts_at)
        AND NOT (mt.live_session_id IS NOT NULL AND mt.live_ended_at IS NULL)
      LIMIT 50`,
    [minutes],
  );

export const claimReminderPush = async (meetingId: number) =>
  (await execute(`UPDATE meetings SET reminder_pushed_for = starts_at WHERE id = ? AND NOT (reminder_pushed_for <=> starts_at)`, [meetingId])).affectedRows === 1;

/** The call is live and its first joiner is known, and this live period wasn't announced yet: claim it. */
export const claimLivePush = async (meetingId: number) =>
  (
    await execute(
      `UPDATE meetings SET live_pushed_for = live_started_at
        WHERE id = ? AND live_session_id IS NOT NULL AND live_ended_at IS NULL AND live_started_by IS NOT NULL
          AND NOT (live_pushed_for <=> live_started_at)`,
      [meetingId],
    )
  ).affectedRows === 1;

export const liveStarter = (meetingId: number) =>
  queryOne<{ live_started_by: number; live_by_name: string | null }>(
    `SELECT mt.live_started_by, u.full_name AS live_by_name FROM meetings mt LEFT JOIN users u ON u.id = mt.live_started_by WHERE mt.id = ?`,
    [meetingId],
  );

/** Everyone invited who has an account: the organiser, and attendees matched by user id or email. */
export const meetingRecipients = (meetingId: number) =>
  query<{ id: number; portal_role: string }>(
    `SELECT DISTINCT u.id, u.portal_role FROM users u
      WHERE u.id = (SELECT organiser_id FROM meetings WHERE id = ?)
         OR EXISTS (SELECT 1 FROM meeting_attendees ma WHERE ma.meeting_id = ? AND (ma.user_id = u.id OR ma.email = u.email))`,
    [meetingId, meetingId],
  );

/** Display names for Stream (so the call shows "Arun Menon", not a number). */
export const userNames = (ids: number[]) =>
  ids.length
    ? query<{ id: number; full_name: string; portal_role: string }>(`SELECT id, full_name, portal_role FROM users WHERE id IN (${ids.map(() => "?").join(", ")})`, ids)
    : Promise.resolve([]);

/** Meetings that haven't ended, have no link of their own and no video room yet: they get the built-in room. */
export const meetingsNeedingRoom = (limit: number) =>
  query<{ id: number }>(
    `SELECT id FROM meetings WHERE ends_at > UTC_TIMESTAMP() AND stream_call_id IS NULL AND (meeting_link IS NULL OR meeting_link = '') ORDER BY starts_at LIMIT ?`,
    [limit],
  );

export async function attachStreamCall(meetingId: number, callId: string, joinToken: string, meetingLink: string, conn?: PoolConnection) {
  await execute(`UPDATE meetings SET stream_call_id = ?, join_token = ?, meeting_link = ? WHERE id = ?`, [callId, joinToken, meetingLink, meetingId], conn);
}

export const updateRecording = (meetingId: number, fields: Record<string, string | number | null>) => {
  const keys = Object.keys(fields);
  if (!keys.length) return Promise.resolve();
  const sql = `UPDATE meetings SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`;
  return execute(sql, [...keys.map((k) => fields[k] as string | number | null), meetingId]);
};

/**
 * Video meetings whose recording is past the keep period: ended (recording end, else meeting end) more than `days`
 * ago and not already deleted. Includes meetings marked failed or never synced, since Stream may still hold files.
 */
export const meetingsWithExpiredRecordings = (days: number, limit: number) =>
  query<{ id: number; client_id: number; stream_call_id: string }>(
    `SELECT id, client_id, stream_call_id FROM meetings
      WHERE stream_call_id IS NOT NULL AND recording_status <> 'deleted'
        AND COALESCE(recording_ended_at, ends_at) < UTC_TIMESTAMP() - INTERVAL ? DAY
      ORDER BY ends_at LIMIT ?`,
    [days, limit],
  );

/**
 * Video calls still live more than `overrunMinutes` past their scheduled end. Only meetings that ended within the last
 * 6 hours: an older "live" flag is a missed webhook, not a running call.
 */
export const overrunLiveMeetings = (overrunMinutes: number, limit: number) =>
  query<{ id: number; stream_call_id: string }>(
    `SELECT id, stream_call_id FROM meetings
      WHERE stream_call_id IS NOT NULL AND live_session_id IS NOT NULL AND live_ended_at IS NULL
        AND ends_at < UTC_TIMESTAMP() - INTERVAL ? MINUTE AND ends_at > UTC_TIMESTAMP() - INTERVAL 6 HOUR
      ORDER BY ends_at LIMIT ?`,
    [overrunMinutes, limit],
  );

export const markRecordingDeleted = (meetingId: number) =>
  execute(`UPDATE meetings SET recording_status = 'deleted', recording_url = NULL WHERE id = ?`, [meetingId]);

export const createJoinToken =() => randomBytes(32).toString("hex");
