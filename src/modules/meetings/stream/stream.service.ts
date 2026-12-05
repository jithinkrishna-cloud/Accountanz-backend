import { StreamClient } from "@stream-io/node-sdk";
import { env } from "../../../config/env.js";
import { logger } from "../../../utils/logger.js";

let streamClient: StreamClient | null = null;

export function streamEnabled() {
  return Boolean(env.STREAM_API_KEY && env.STREAM_API_SECRET);
}

export function getStreamClient() {
  if (!streamEnabled()) throw new Error("Stream is not configured");
  if (!streamClient) {
    streamClient = new StreamClient(env.STREAM_API_KEY!, env.STREAM_API_SECRET!, { timeout: 15000 });
  }
  return streamClient;
}

export function generateStreamUserToken(userId: number) {
  const client = getStreamClient();
  const iat = Math.floor(Date.now() / 1000) - 60;
  const exp = iat + 4 * 60 * 60;
  return client.createToken(String(userId), exp, iat);
}

const withRetry = async <T,>(fn: () => Promise<T>, label: string, retries = 2, delayMs = 1500) => {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await new Promise((r) => setTimeout(r, delayMs * attempt));
    }
  }
  logger.warn({ err: lastErr, label }, "Stream call failed after retries");
  throw lastErr;
};

export async function configureStreamCallTypes() {
  if (!streamEnabled()) return;
  const client = getStreamClient();
  const settings = {
    // Every meeting is recorded automatically (the room has no record button), as the live call type already is.
    recording: { mode: "auto-on" as const, audio_only: false, quality: "1080p" as const },
    // Camera sent by each person. 1280×720 at 1.5 Mbps (Stream's default) made phones hot: the phone encodes that
    // plus smaller simulcast copies for the whole call. 640×480 looked too soft in the main tile, so 960×540 at
    // 1.2 Mbps: visibly sharper, still about half of 720p's encoding work. Screen sharing has its own settings and is
    // not affected.
    video: { enabled: true, camera_default_on: true, camera_facing: "front" as const, target_resolution: { width: 960, height: 540, bitrate: 1_200_000 } },
  };
  await withRetry(() => client.video.updateCallType({ name: "default", settings }), "updateCallType(default)");
  logger.info("Stream default call type configured");
}

export async function upsertStreamUsers(users: { id: number; name: string }[]) {
  if (!users.length) return;
  const client = getStreamClient();
  await client.upsertUsers(users.map((u) => ({ id: String(u.id), name: u.name })));
}

/**
 * Call roles: staff are "host" (moderate: mute, kick, block, pin for everyone, allow/disable media, end the call);
 * clients are "call_member" (just take part). Permissions per role live on Stream's "default" call type.
 */
export type CallRole = "host" | "call_member";

export async function ensureMeetingCall(callId: string, createdById: number, members: { id: number; role: CallRole }[]) {
  const client = getStreamClient();
  const call = client.video.call("default", callId);
  await call.getOrCreate({
    data: {
      created_by_id: String(createdById),
      members: members.map((m) => ({ user_id: String(m.id), role: m.role })),
    },
  });
  return call;
}

/** Add or update one member's call role (on every join, so older calls and uninvited staff get the right role). */
export async function setCallMemberRole(callId: string, userId: number, role: CallRole) {
  await getStreamClient().video.call("default", callId).updateCallMembers({ update_members: [{ user_id: String(userId), role }] });
}

export async function getCallRecordings(callId: string) {
  const client = getStreamClient();
  const call = client.video.call("default", callId);
  const { recordings } = await call.listRecordings();
  return recordings ?? [];
}

/** End the call for everyone in it; Stream stops the recording and sends call.ended. */
export async function endMeetingCall(callId: string) {
  await getStreamClient().video.call("default", callId).end();
}

/** Delete one recording file from Stream's storage (the session id and filename come from listRecordings). */
export async function deleteCallRecording(callId: string, session: string, filename: string) {
  await getStreamClient().video.call("default", callId).deleteRecording({ session, filename });
}

export function verifyStreamWebhook(rawBody: string, signature?: string | string[]) {
  const client = getStreamClient();
  const sig = Array.isArray(signature) ? signature[0] : signature;
  return client.verifyWebhook(rawBody, sig ?? "");
}
