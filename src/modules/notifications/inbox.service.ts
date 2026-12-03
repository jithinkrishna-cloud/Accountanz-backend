import { query } from "../../database/connection.js";
import { CLIENT_ROLES } from "../../types/auth.types.js";
import { logger } from "../../utils/logger.js";
import { isAdmin } from "../access/client-access.js";
import { getSettings } from "../settings/settings.repository.js";
import * as repo from "./inbox.repository.js";
import type { NotificationCategory } from "./inbox.repository.js";

export type Portal = "admin" | "team" | "app";

export const portalOf = (role: string): Portal =>
  (CLIENT_ROLES as readonly string[]).includes(role) ? "app" : isAdmin({ role: role as never }) ? "admin" : "team";

export interface InAppNotice {
  /** Identifies the event: the same recipient never gets two notifications with the same key (retries are no-ops). */
  event: string;
  category: NotificationCategory;
  title: string;
  body?: string | null;
  clientId?: number | null;
  /** A path, or a path per portal (admins, staff and clients have different pages); null = no link. */
  link?: string | ((portal: Portal) => string | null) | null;
}

/** "2026-12-06" (or a DATETIME) → "06-12-2026", the way the portals show dates. */
export const dmy = (date: string | null | undefined) => {
  const m = date ? /^(\d{4})-(\d{2})-(\d{2})/.exec(date) : null;
  return m ? `${m[3]}-${m[2]}-${m[1]}` : (date ?? "");
};

/** "2026-11" → "November 2026". */
export const monthLabel = (period: string) => {
  const m = /^(\d{4})-(\d{2})$/.exec(period);
  return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)).toLocaleString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" }) : period;
};

const clip =(s: string | null | undefined, max: number) => (s ? (s.length > max ? `${s.slice(0, max - 1)}…` : s) : null);

/**
 * The in-app (bell) side of a notification, written next to the email. Recipients are user ids or e-mails (meeting
 * attendees are known by e-mail); inactive users are skipped, and client users only hear about their own company.
 * Never throws: a failure here must not stop the email or the action that caused it. Returns notifications added.
 */
export async function notifyInApp(to: (number | string | null | undefined)[], n: InAppNotice) {
  try {
    const ids = [...new Set(to.filter((x): x is number => typeof x === "number" && x > 0))];
    const emails = [...new Set(to.filter((x): x is string => typeof x === "string" && x.includes("@")))];
    const recipients = await repo.resolveRecipients(ids, emails, n.clientId ?? null);
    return await repo.insertNotifications(
      recipients.map((r) => ({
        userId: r.id,
        eventKey: n.event.slice(0, 191),
        category: n.category,
        title: clip(n.title, 200)!,
        body: clip(n.body, 500),
        link: clip(typeof n.link === "function" ? n.link(portalOf(r.portal_role)) : (n.link ?? null), 500),
        clientId: n.clientId ?? null,
      })),
    );
  } catch (err) {
    logger.error({ err, event: n.event }, "In-app notification failed");
    return 0;
  }
}

// ── The signed-in user's bell ──

const PAGE = 20;

export async function listMine(userId: number, before: number | null) {
  const rows = await repo.listForUser(userId, before, PAGE + 1);
  const items = rows.slice(0, PAGE);
  return { items, nextBefore: rows.length > PAGE ? items[items.length - 1]!.id : null };
}

export const unreadCount = (userId: number) => repo.countUnread(userId);
export const markRead = (userId: number, id: number) => repo.markRead(userId, id);
export const markAllRead = (userId: number) => repo.markAllRead(userId);

// ── Background: task-overdue notices and the 90-day clean-up ──

/**
 * Tasks that passed their due date (India time) and are still with the assignee: the assignee and reviewer get one
 * notice per task per due date. In-app only (there is no overdue email). Follows the firm's "Task overdue" switch.
 * Only tasks that fell due in the last week, so turning this on doesn't flood people with old work.
 */
export async function notifyOverdueTasks() {
  if (!(await getSettings()).remind_task_overdue) return 0;
  const tasks = await query<{ id: number; title: string; period: string; due_date: string; client_id: number; client_name: string; assignee_id: number | null; reviewer_id: number | null }>(
    `SELECT t.id, t.title, t.period, t.due_date, t.client_id, COALESCE(c.trade_name, c.legal_name) AS client_name, t.assignee_id, t.reviewer_id
       FROM tasks t JOIN clients c ON c.id = t.client_id
      WHERE t.status IN ('todo', 'in_progress', 'returned') AND c.status <> 'exited'
        AND t.due_date <  DATE(CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '+05:30'))
        AND t.due_date >= DATE(CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '+05:30')) - INTERVAL 7 DAY
      LIMIT 500`,
  );
  let n = 0;
  for (const t of tasks) {
    n += await notifyInApp([t.assignee_id, t.reviewer_id], {
      event: `task-overdue/${t.id}/${t.due_date}`,
      category: "task",
      title: `Overdue: ${t.title}`,
      body: `${t.client_name} · was due ${dmy(t.due_date)}`,
      clientId: t.client_id,
      link: (p) => (p === "app" ? null : `/${p}/tasks`),
    });
  }
  return n;
}

let timer: NodeJS.Timeout | null = null;

/** Hourly: overdue-task notices, then delete old read notifications. */
export function startNotificationJob() {
  if (timer) return;
  const run = () =>
    void notifyOverdueTasks()
      .then((n) => n && logger.info({ count: n }, "Overdue task notifications added"))
      .catch((err) => logger.error({ err }, "Overdue task notifications failed"))
      .then(() => repo.purgeOldRead())
      .then((n) => n && logger.info({ count: n }, "Old read notifications deleted"))
      .catch((err) => logger.error({ err }, "Notification clean-up failed"));
  setTimeout(run, 5000).unref();
  timer = setInterval(run, 60 * 60 * 1000);
  timer.unref();
}

export function stopNotificationJob() {
  if (timer) clearInterval(timer);
  timer = null;
}
