import type { PoolConnection } from "mysql2/promise";
import { execute, pool, query, queryOne } from "../../database/connection.js";
import { ACCOUNTANT_ROLES } from "../../types/auth.types.js";

type Db = PoolConnection | typeof pool;

const CLIENT_NAME = "COALESCE(c.trade_name, c.legal_name)";
/** A payout that is approved or paid fixes that month's hours for that person. */
const LOCKED_SQL = `EXISTS (SELECT 1 FROM accountant_payouts po
                            WHERE po.user_id = w.user_id AND po.period = DATE_FORMAT(w.logged_on, '%Y-%m') AND po.status IN ('approved', 'paid'))`;

export interface TimeEntryRow {
  source: "task" | "workspace";
  id: number;
  ref_id: number;
  /** Workspace items only: "ACC-12". */
  ref_key: string | null;
  title: string;
  client_id: number | null;
  client_name: string | null;
  logged_on: string;
  minutes: number;
  note: string | null;
  locked: number;
}

/**
 * One person's time between two dates, from tasks and from workspace items. Workspace time is edited on the item,
 * so it is always read-only here.
 */
export function entriesForUser(userId: number, from: string, to: string) {
  return query<TimeEntryRow>(
    `SELECT 'task' AS source, w.id, w.task_id AS ref_id, NULL AS ref_key, t.title, t.client_id, ${CLIENT_NAME} AS client_name,
            DATE_FORMAT(w.logged_on, '%Y-%m-%d') AS logged_on, w.minutes, w.note, ${LOCKED_SQL} AS locked
       FROM work_logs w JOIN tasks t ON t.id = w.task_id JOIN clients c ON c.id = t.client_id
      WHERE w.user_id = ? AND w.logged_on BETWEEN ? AND ?
     UNION ALL
     SELECT 'workspace' AS source, pw.id, pw.item_id AS ref_id, CONCAT(ps.space_key, '-', pi.number) AS ref_key, pi.title,
            COALESCE(pi.client_id, ps.client_id) AS client_id, ${CLIENT_NAME} AS client_name,
            DATE_FORMAT(pw.work_date, '%Y-%m-%d') AS logged_on, pw.minutes, pw.note, 1 AS locked
       FROM project_item_worklogs pw JOIN project_items pi ON pi.id = pw.item_id JOIN project_spaces ps ON ps.id = pi.space_id
       LEFT JOIN clients c ON c.id = COALESCE(pi.client_id, ps.client_id)
      WHERE pw.user_id = ? AND pw.work_date BETWEEN ? AND ?
      ORDER BY logged_on, id`,
    [userId, from, to, userId, from, to],
  );
}

export interface EffortRow {
  client_id: number | null;
  client_name: string | null;
  user_id: number;
  full_name: string;
  task_minutes: number;
  workspace_minutes: number;
}

/** Minutes per client and person in the range, from both sources. Workspace time with no client has client_id null. */
export function effortByClient(from: string, to: string, clientId?: number) {
  const params = clientId ? [from, to, from, to, clientId] : [from, to, from, to];
  return query<EffortRow>(
    `SELECT x.client_id, ${CLIENT_NAME} AS client_name, x.user_id, u.full_name,
            CAST(SUM(x.task_minutes) AS UNSIGNED) AS task_minutes, CAST(SUM(x.workspace_minutes) AS UNSIGNED) AS workspace_minutes
       FROM (
         SELECT t.client_id, w.user_id, w.minutes AS task_minutes, 0 AS workspace_minutes
           FROM work_logs w JOIN tasks t ON t.id = w.task_id WHERE w.logged_on BETWEEN ? AND ?
         UNION ALL
         SELECT COALESCE(pi.client_id, ps.client_id), pw.user_id, 0, pw.minutes
           FROM project_item_worklogs pw JOIN project_items pi ON pi.id = pw.item_id JOIN project_spaces ps ON ps.id = pi.space_id
          WHERE pw.work_date BETWEEN ? AND ? AND pw.user_id IS NOT NULL
       ) x
       JOIN users u ON u.id = x.user_id
       LEFT JOIN clients c ON c.id = x.client_id
      ${clientId ? "WHERE x.client_id = ?" : ""}
      GROUP BY x.client_id, client_name, x.user_id, u.full_name
      ORDER BY client_name IS NULL, client_name, u.full_name`,
    params,
  );
}

/** People whose timesheets admins can open: active accountants, plus anyone who logged time that week. */
export function timesheetPeople(from: string, to: string) {
  return query<{ id: number; full_name: string; email: string; portal_role: string; minutes: number }>(
    `SELECT u.id, u.full_name, u.email, u.portal_role,
            CAST(COALESCE((SELECT SUM(w.minutes) FROM work_logs w WHERE w.user_id = u.id AND w.logged_on BETWEEN ? AND ?), 0)
               + COALESCE((SELECT SUM(pw.minutes) FROM project_item_worklogs pw WHERE pw.user_id = u.id AND pw.work_date BETWEEN ? AND ?), 0) AS UNSIGNED) AS minutes
       FROM users u
      WHERE (u.status = 'active' AND u.portal_role IN (${ACCOUNTANT_ROLES.map(() => "?").join(", ")}))
         OR EXISTS (SELECT 1 FROM work_logs w WHERE w.user_id = u.id AND w.logged_on BETWEEN ? AND ?)
      ORDER BY u.full_name`,
    [from, to, from, to, ...ACCOUNTANT_ROLES, from, to],
  );
}

export const findUser = (id: number) =>
  queryOne<{ id: number; full_name: string; email: string; portal_role: string }>(`SELECT id, full_name, email, portal_role FROM users WHERE id = ?`, [id]);

/** Tasks the person can log time on: theirs as assignee or reviewer, open or finished in the last 60 days. */
export function loggableTasks(userId: number, q?: string) {
  const like = q ? `%${q}%` : null;
  return query<{ id: number; title: string; client_id: number; client_name: string; period: string; status: string; due_date: string | null }>(
    `SELECT t.id, t.title, t.client_id, ${CLIENT_NAME} AS client_name, t.period, t.status, DATE_FORMAT(t.due_date, '%Y-%m-%d') AS due_date
       FROM tasks t JOIN clients c ON c.id = t.client_id
      WHERE (t.assignee_id = ? OR t.reviewer_id = ?)
        AND (t.status <> 'approved' OR t.updated_at >= NOW() - INTERVAL 60 DAY)
        ${like ? "AND (t.title LIKE ? OR c.legal_name LIKE ? OR c.trade_name LIKE ?)" : ""}
      ORDER BY t.status = 'approved', t.due_date IS NULL, t.due_date, t.id DESC
      LIMIT 30`,
    like ? [userId, userId, like, like, like] : [userId, userId],
  );
}

export interface EntryRecord {
  id: number;
  task_id: number;
  user_id: number;
  minutes: number;
  note: string | null;
  logged_on: string;
  title: string;
  client_id: number;
}

export const findEntry = (id: number, conn?: PoolConnection) =>
  queryOne<EntryRecord>(
    `SELECT w.id, w.task_id, w.user_id, w.minutes, w.note, DATE_FORMAT(w.logged_on, '%Y-%m-%d') AS logged_on, t.title, t.client_id
       FROM work_logs w JOIN tasks t ON t.id = w.task_id WHERE w.id = ?${conn ? " FOR UPDATE" : ""}`,
    [id],
    conn,
  );

/** True when this person's payout for the month (YYYY-MM) is approved or paid. */
export async function isMonthLocked(userId: number, period: string, db: Db = pool) {
  const r = await queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM accountant_payouts WHERE user_id = ? AND period = ? AND status IN ('approved', 'paid')`,
    [userId, period],
    db,
  );
  return Number(r?.n ?? 0) > 0;
}

/** Everything the person logged that day (tasks and workspace), optionally leaving out one task entry being edited. */
export async function dayTotal(userId: number, date: string, excludeEntryId: number | null, db: Db = pool) {
  const r = await queryOne<{ n: number }>(
    `SELECT COALESCE((SELECT SUM(minutes) FROM work_logs WHERE user_id = ? AND logged_on = ? AND id <> ?), 0)
          + COALESCE((SELECT SUM(minutes) FROM project_item_worklogs WHERE user_id = ? AND work_date = ?), 0) AS n`,
    [userId, date, excludeEntryId ?? 0, userId, date],
    db,
  );
  return Number(r?.n ?? 0);
}

export async function updateEntry(id: number, changes: { minutes: number; note: string | null; logged_on: string }, conn: PoolConnection) {
  await execute(`UPDATE work_logs SET minutes = ?, note = ?, logged_on = ? WHERE id = ?`, [changes.minutes, changes.note, changes.logged_on, id], conn);
}

export async function deleteEntry(id: number, conn: PoolConnection) {
  await execute(`DELETE FROM work_logs WHERE id = ?`, [id], conn);
}
