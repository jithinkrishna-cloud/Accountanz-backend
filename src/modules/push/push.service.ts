import webpush from "web-push";
import { env } from "../../config/env.js";
import { execute, query } from "../../database/connection.js";
import { logger } from "../../utils/logger.js";

/**
 * Web Push: browser notifications that arrive even when no Accountanz tab is open (the browser itself must be
 * running). Each browser that turned on meeting alerts stores a subscription; the server sends to every
 * subscription of a user. Without VAPID keys this is off and alerts only reach open tabs (by polling).
 */
export const pushEnabled = () => Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY);

let configured = false;
function configure() {
  if (configured || !pushEnabled()) return pushEnabled();
  webpush.setVapidDetails(env.VAPID_SUBJECT, env.VAPID_PUBLIC_KEY!, env.VAPID_PRIVATE_KEY!);
  configured = true;
  return true;
}

export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export const saveSubscription = (userId: number, s: PushSubscriptionInput, userAgent: string | null) =>
  execute(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent) VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), p256dh = VALUES(p256dh), auth = VALUES(auth), user_agent = VALUES(user_agent)`,
    [userId, s.endpoint, s.keys.p256dh, s.keys.auth, userAgent?.slice(0, 300) ?? null],
  );

/** Only the owner can remove their browser's subscription. */
export const removeSubscription = (userId: number, endpoint: string) =>
  execute(`DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?`, [userId, endpoint]);

/** What the service worker shows (public/meeting-alerts-sw.js "push" handler). */
export interface PushPayload {
  title: string;
  body: string;
  /** Same tag as the in-page alert, so a tab that's open and the push don't show two notifications. */
  tag: string;
  /** Path in the app (opened in the user's portal) or an outside meeting link. */
  url: string;
}

/**
 * Send to every browser of these users. Subscriptions the push service reports gone (404/410: the user blocked
 * notifications, cleared site data or uninstalled the browser) are deleted. Never throws.
 */
export async function pushToUsers(userIds: number[], payload: (userId: number) => PushPayload | null) {
  if (!userIds.length || !configure()) return 0;
  const subs = await query<{ id: number; user_id: number; endpoint: string; p256dh: string; auth: string }>(
    `SELECT id, user_id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id IN (${userIds.map(() => "?").join(", ")})`,
    userIds,
  );
  let sent = 0;
  await Promise.all(
    subs.map(async (s) => {
      const p = payload(s.user_id);
      if (!p) return;
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(p), { TTL: 15 * 60, urgency: "high" });
        await execute(`UPDATE push_subscriptions SET last_sent_at = UTC_TIMESTAMP() WHERE id = ?`, [s.id]);
        sent += 1;
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) await execute(`DELETE FROM push_subscriptions WHERE id = ?`, [s.id]);
        else logger.warn({ err, subscription: s.id }, "Web push failed");
      }
    }),
  );
  return sent;
}
