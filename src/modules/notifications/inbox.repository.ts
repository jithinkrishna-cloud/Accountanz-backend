import { execute, query, queryOne } from "../../database/connection.js";

/** What a bell entry is about; the bell shows an icon per category. */
export type NotificationCategory = "task" | "review" | "document" | "message" | "compliance" | "meeting" | "billing" | "admin";

export interface NotificationRow {
  id: number;
  category: NotificationCategory;
  title: string;
  body: string | null;
  link: string | null;
  client_id: number | null;
  read_at: string | null;
  created_at: string;
}

export interface Recipient {
  id: number;
  portal_role: string;
}

/**
 * Active users among the given ids and e-mails. When the notification is about a client, client-portal users are
 * kept only if they belong to that client, so a client never sees another company's notifications.
 */
export function resolveRecipients(ids: number[], emails: string[], clientId: number | null) {
  if (!ids.length && !emails.length) return Promise.resolve([] as Recipient[]);
  const who = [ids.length ? `u.id IN (${ids.map(() => "?").join(", ")})` : null, emails.length ? `u.email IN (${emails.map(() => "?").join(", ")})` : null]
    .filter(Boolean)
    .join(" OR ");
  return query<Recipient>(
    `SELECT DISTINCT u.id, u.portal_role FROM users u
      WHERE u.status = 'active' AND (${who})
        AND (u.portal_role NOT IN ('client_owner', 'client_member') OR ? IS NULL
             OR EXISTS (SELECT 1 FROM client_users cu WHERE cu.user_id = u.id AND cu.client_id = ?))`,
    [...ids, ...emails, clientId, clientId],
  );
}

export interface NewNotification {
  userId: number;
  eventKey: string;
  category: NotificationCategory;
  title: string;
  body: string | null;
  link: string | null;
  clientId: number | null;
}

/** One row per recipient; a row that already exists for the same event (a retry) is skipped. Returns rows added. */
export async function insertNotifications(rows: NewNotification[]) {
  if (!rows.length) return 0;
  const res = await execute(
    `INSERT IGNORE INTO notifications (user_id, event_key, category, title, body, link, client_id) VALUES ${rows.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(", ")}`,
    rows.flatMap((r) => [r.userId, r.eventKey, r.category, r.title, r.body, r.link, r.clientId]),
  );
  return res.affectedRows;
}

// Every query below is scoped to the signed-in user: an id that belongs to someone else behaves as if it didn't exist.

export const listForUser = (userId: number, before: number | null, limit: number) =>
  query<NotificationRow>(
    `SELECT id, category, title, body, link, client_id, read_at, created_at FROM notifications
      WHERE user_id = ? ${before ? "AND id < ?" : ""} ORDER BY id DESC LIMIT ${limit}`,
    before ? [userId, before] : [userId],
  );

export const countUnread = async (userId: number) =>
  Number((await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL`, [userId]))?.n ?? 0);

/** Marks one of the user's notifications read; false = no such notification for this user. */
export async function markRead(userId: number, id: number) {
  const res = await execute(`UPDATE notifications SET read_at = UTC_TIMESTAMP() WHERE id = ? AND user_id = ? AND read_at IS NULL`, [id, userId]);
  if (res.affectedRows) return true;
  return Boolean(await queryOne(`SELECT 1 AS ok FROM notifications WHERE id = ? AND user_id = ?`, [id, userId]));
}

export const markAllRead = async (userId: number) =>
  (await execute(`UPDATE notifications SET read_at = UTC_TIMESTAMP() WHERE user_id = ? AND read_at IS NULL`, [userId])).affectedRows;

/** Read notifications created more than 90 days ago. Unread ones are never deleted. */
export const purgeOldRead = async () =>
  (await execute(`DELETE FROM notifications WHERE read_at IS NOT NULL AND created_at < UTC_TIMESTAMP() - INTERVAL 90 DAY LIMIT 10000`)).affectedRows;
