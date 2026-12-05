import type { Request, Response } from "express";
import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import * as service from "./meeting.service.js";
import { streamEnabled, verifyStreamWebhook } from "./stream/stream.service.js";
import * as repo from "./meeting.repository.js";
import { logger } from "../../utils/logger.js";

const user = (req: Request) => req.user as AuthUser;
const id = (res: Response) => Number((res.locals.params as { id: number }).id);

export const list = async (req: Request, res: Response) => void res.json(await service.listMeetings(user(req), res.locals.query as any));
export const get = async (req: Request, res: Response) => void res.json(await service.getMeeting(user(req), id(res)));
export const join = async (req: Request, res: Response) => void res.json(await service.joinMeeting(user(req), id(res)));
export const syncRecording =async (req: Request, res: Response) => void res.json(await service.syncRecording(user(req), id(res)));

export async function webhook(req: Request, res: Response) {
  if (!streamEnabled()) return void res.status(503).json({ error: "Stream not configured" });
  const rawBody = (req as Request & { rawBody?: string }).rawBody;
  if (!rawBody) throw new AppError("VALIDATION_ERROR", "Missing webhook body");
  const ok = verifyStreamWebhook(rawBody, req.headers["x-signature"]);
  if (!ok) return void res.status(401).json({ error: "Invalid signature" });

  const event = req.body as { type?: string; call_cid?: string; call_recording?: { url?: string; filename?: string; start_time?: string; end_time?: string } };
  const callId = event.call_cid?.split(":")[1];
  const meeting = callId ? await repo.findMeetingByCallId(callId) : null;
  logger.info({ type: event.type, callId, meetingId: meeting?.id }, "Stream webhook");
  if (!meeting) return void res.status(200).json({ ok: true });

  // Live state (the web "meeting is live now" alert): who's in the call is tracked by session.
  const sessionId = (req.body as { session_id?: string }).session_id ?? null;
  if (event.type === "call.session_started" && sessionId) {
    await repo.markLiveStarted(meeting.id, sessionId);
  } else if (event.type === "call.session_participant_joined" && sessionId) {
    const uid = Number((req.body as { participant?: { user?: { id?: string } } }).participant?.user?.id);
    await repo.markLiveJoined(meeting.id, sessionId, Number.isInteger(uid) && uid > 0 ? uid : null);
    void service.pushMeetingLive(meeting.id).catch((err) => logger.warn({ err, meetingId: meeting.id }, "Live meeting push failed"));
  } else if (event.type === "call.session_ended" || event.type === "call.ended") {
    await repo.markLiveEnded(meeting.id, event.type === "call.ended" ? null : sessionId);
  } else if (event.type === "call.recording_started") {
    await repo.updateRecording(meeting.id, { recording_status: "recording", recording_started_at: new Date().toISOString().slice(0, 19).replace("T", " ") });
  } else if (event.type === "call.recording_stopped") {
    await repo.updateRecording(meeting.id, { recording_status: "processing", recording_ended_at: new Date().toISOString().slice(0, 19).replace("T", " ") });
  } else if (event.type === "call.recording_ready") {
    // A meeting can have several parts (one per call session): the meeting keeps the longest as its recording.
    // If Stream can't be asked right now, this part's own details stand in until the next sync.
    const done = await service.refreshMainRecording(meeting).catch((err) => {
      logger.warn({ err, meetingId: meeting.id }, "Picking the main recording failed");
      return false;
    });
    if (!done) {
      await repo.updateRecording(meeting.id, {
        recording_status: "ready",
        recording_url: event.call_recording?.url ?? null,
        recording_filename: event.call_recording?.filename ?? null,
        recording_ended_at: service.toSqlUtc(event.call_recording?.end_time) ?? meeting.recording_ended_at ?? service.toSqlUtc(new Date()),
      });
    }
  } else if (event.type === "call.recording_failed") {
    await repo.updateRecording(meeting.id, { recording_status: "failed" });
  }
  return void res.status(200).json({ ok: true });
}
