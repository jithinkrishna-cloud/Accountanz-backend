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
  query<{ id: number; title: string; starts_at: string; ends_at: string; meeting_link: string | null; client_name: string }>(
    `SELECT mt.id, mt.title, mt.starts_at, mt.ends_at, mt.meeting_link, COALESCE(c.trade_name, c.legal_name) AS client_name
       FROM meetings mt JOIN clients c ON c.id = mt.client_id
      WHERE mt.ends_at > UTC_TIMESTAMP() AND mt.starts_at <= UTC_TIMESTAMP() + INTERVAL ? MINUTE
        AND (mt.organiser_id = ? OR EXISTS (SELECT 1 FROM meeting_attendees ma WHERE ma.meeting_id = mt.id AND (ma.user_id = ? OR ma.email = ?)))
      ORDER BY mt.starts_at LIMIT 10`,
    [minutes, userId, userId, email],
  );

/** Display names for Stream (so the call shows "Arun Menon", not a number). */
export const userNames = (ids: number[]) =>
  ids.length ? query<{ id: number; full_name: string }>(`SELECT id, full_name FROM users WHERE id IN (${ids.map(() => "?").join(", ")})`, ids) : Promise.resolve([]);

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

export const createJoinToken = () => randomBytes(32).toString("hex");
