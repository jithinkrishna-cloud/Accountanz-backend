import { pool, query, queryOne, type Param } from "../../database/connection.js";

/** Pool by default; tests pass a transaction connection. */
type Db = Parameters<typeof query>[2];
import { activeAssignmentSql } from "../access/client-access.js";

/** Task statuses that still need work from the assignee. */
const OPEN = `('todo','in_progress','returned')`;

/** A month as a half-open date range: [start, next month's start). */
export interface MonthRange {
  start: string;
  end: string;
}

/**
 * Headline numbers per staff member. Open, overdue and review counts are as of today;
 * approved, returned and time logged are for the chosen month.
 */
const SUMMARY = `
  SELECT u.id AS user_id, u.full_name, u.email, u.portal_role, u.status, sp.staff_type,
         (SELECT COUNT(DISTINCT a.client_id) FROM assignments a WHERE a.user_id = u.id AND ${activeAssignmentSql("a")}) AS active_clients,
         (SELECT COUNT(*) FROM tasks t WHERE t.assignee_id = u.id AND t.status IN ${OPEN}) AS open_tasks,
         (SELECT COUNT(*) FROM tasks t WHERE t.assignee_id = u.id AND t.status IN ${OPEN} AND t.due_date < CURDATE()) AS overdue,
         (SELECT COUNT(*) FROM tasks t WHERE t.assignee_id = u.id AND t.status = 'submitted') AS awaiting_review,
         (SELECT COUNT(*) FROM tasks t WHERE t.reviewer_id = u.id AND t.status = 'submitted') AS to_review,
         (SELECT COUNT(*) FROM task_reviews tr JOIN tasks t ON t.id = tr.task_id
           WHERE t.assignee_id = u.id AND tr.decision = 'approved' AND tr.created_at >= ? AND tr.created_at < ?) AS approved,
         (SELECT COUNT(*) FROM task_reviews tr JOIN tasks t ON t.id = tr.task_id
           WHERE t.assignee_id = u.id AND tr.decision = 'returned' AND tr.created_at >= ? AND tr.created_at < ?) AS returned,
         (SELECT COALESCE(SUM(w.minutes), 0) FROM work_logs w WHERE w.user_id = u.id AND w.logged_on >= ? AND w.logged_on < ?) AS minutes,
         (SELECT COUNT(*) FROM compliance_filings cf WHERE cf.assignee_id = u.id AND cf.handled_by = 'team'
            AND cf.status IN ('upcoming','in_progress','waiting_client') AND cf.due_date < CURDATE()) AS filings_overdue
    FROM users u JOIN staff_profiles sp ON sp.user_id = u.id`;

export interface SummaryRow {
  user_id: number;
  full_name: string;
  email: string;
  portal_role: string;
  status: string;
  staff_type: string;
  active_clients: number;
  open_tasks: number;
  overdue: number;
  awaiting_review: number;
  to_review: number;
  approved: number;
  returned: number;
  minutes: number;
  filings_overdue: number;
}

const rangeParams = (m: MonthRange): Param[] => [m.start, m.end, m.start, m.end, m.start, m.end];

export const listSummaries = (m: MonthRange) =>
  query<SummaryRow>(`${SUMMARY} WHERE u.status = 'active' ORDER BY u.full_name`, rangeParams(m));

export const findSummary = (userId: number, m: MonthRange, db: Db = pool) =>
  queryOne<SummaryRow>(`${SUMMARY} WHERE u.id = ?`, [...rangeParams(m), userId], db);

/** Each client the person is currently assigned to, with their own tasks there. */
export const clientBreakdown = (userId: number, period: string, db: Db = pool) =>
  query<{
    client_id: number;
    client_name: string;
    roles: string;
    period_total: number;
    period_approved: number;
    open_tasks: number;
    overdue: number;
    awaiting_review: number;
  }>(
    `SELECT c.id AS client_id, COALESCE(c.trade_name, c.legal_name) AS client_name, x.roles,
            COALESCE(SUM(t.period = ?), 0) AS period_total,
            COALESCE(SUM(t.period = ? AND t.status = 'approved'), 0) AS period_approved,
            COALESCE(SUM(t.status IN ${OPEN}), 0) AS open_tasks,
            COALESCE(SUM(t.status IN ${OPEN} AND t.due_date < CURDATE()), 0) AS overdue,
            COALESCE(SUM(t.status = 'submitted'), 0) AS awaiting_review
       FROM (SELECT a.client_id, GROUP_CONCAT(DISTINCT a.team_role ORDER BY a.team_role) AS roles
               FROM assignments a WHERE a.user_id = ? AND ${activeAssignmentSql("a")} GROUP BY a.client_id) x
       JOIN clients c ON c.id = x.client_id
       LEFT JOIN tasks t ON t.client_id = c.id AND t.assignee_id = ?
      GROUP BY c.id, c.trade_name, c.legal_name, x.roles
      ORDER BY client_name`,
    [period, period, userId, userId],
    db,
  );

/** Approved and returned reviews, and time logged, per month from `from` (inclusive) to `to` (exclusive). */
export async function monthlyTrend(userId: number, from: string, to: string) {
  const [reviews, time] = await Promise.all([
    query<{ month: string; approved: number; returned: number }>(
      `SELECT DATE_FORMAT(tr.created_at, '%Y-%m') AS month,
              SUM(tr.decision = 'approved') AS approved, SUM(tr.decision = 'returned') AS returned
         FROM task_reviews tr JOIN tasks t ON t.id = tr.task_id
        WHERE t.assignee_id = ? AND tr.created_at >= ? AND tr.created_at < ?
        GROUP BY month`,
      [userId, from, to],
    ),
    query<{ month: string; minutes: number }>(
      `SELECT DATE_FORMAT(w.logged_on, '%Y-%m') AS month, SUM(w.minutes) AS minutes
         FROM work_logs w WHERE w.user_id = ? AND w.logged_on >= ? AND w.logged_on < ?
        GROUP BY month`,
      [userId, from, to],
    ),
  ]);
  return { reviews, time };
}

/** Work still with the person (open or waiting for review): overdue first, then by due date. */
export const openTasks = (userId: number) =>
  query<{ id: number; title: string; client_id: number; client_name: string; period: string; status: string; due_date: string | null; overdue: number }>(
    `SELECT t.id, t.title, t.client_id, COALESCE(c.trade_name, c.legal_name) AS client_name, t.period, t.status,
            DATE_FORMAT(t.due_date, '%Y-%m-%d') AS due_date,
            (t.status IN ${OPEN} AND t.due_date < CURDATE()) AS overdue
       FROM tasks t JOIN clients c ON c.id = t.client_id
      WHERE t.assignee_id = ? AND t.status IN ('todo','in_progress','returned','submitted')
      ORDER BY overdue DESC, t.due_date IS NULL, t.due_date, t.id
      LIMIT 50`,
    [userId],
  );

/**
 * The person's tasks due on each day of a month, by state: approved = completed; past due and not approved = overdue;
 * otherwise in progress (started, submitted or returned) or not started. Days without tasks are left out.
 */
export const dailyTasks = (userId: number, range: MonthRange) =>
  query<{ date: string; completed: number; in_progress: number; overdue: number; not_started: number }>(
    `SELECT DATE_FORMAT(t.due_date, '%Y-%m-%d') AS date,
            SUM(t.status = 'approved') AS completed,
            SUM(t.status <> 'approved' AND t.due_date < CURDATE()) AS overdue,
            SUM(t.status IN ('in_progress','submitted','returned') AND t.due_date >= CURDATE()) AS in_progress,
            SUM(t.status = 'todo' AND t.due_date >= CURDATE()) AS not_started
       FROM tasks t
      WHERE t.assignee_id = ? AND t.due_date >= ? AND t.due_date < ?
      GROUP BY t.due_date
      ORDER BY t.due_date`,
    [userId, range.start, range.end],
  );

/** The latest review decisions on the person's tasks. */
export const recentReviews = (userId: number) =>
  query<{ id: number; task_id: number; task_title: string; client_name: string; decision: string; comments: string | null; reviewer_name: string | null; created_at: string }>(
    `SELECT tr.id, t.id AS task_id, t.title AS task_title, COALESCE(c.trade_name, c.legal_name) AS client_name,
            tr.decision, tr.comments, r.full_name AS reviewer_name, tr.created_at
       FROM task_reviews tr
       JOIN tasks t ON t.id = tr.task_id
       JOIN clients c ON c.id = t.client_id
       LEFT JOIN users r ON r.id = tr.reviewer_id
      WHERE t.assignee_id = ?
      ORDER BY tr.created_at DESC, tr.id DESC
      LIMIT 10`,
    [userId],
  );

// ───────────────────────────── Firm progress (per client) ─────────────────────────────

/** Every client still being served, with this month's task progress, open work and month-end status. */
export const firmClients = (period: string, db: Db = pool) =>
  query<{
    client_id: number;
    client_name: string;
    status: string;
    package_name: string | null;
    period_total: number;
    period_approved: number;
    open_tasks: number;
    overdue: number;
    awaiting_review: number;
    closing_status: string;
    filings_overdue: number;
    filings_week: number;
  }>(
    `SELECT c.id AS client_id, COALESCE(c.trade_name, c.legal_name) AS client_name, c.status,
            (SELECT p.name FROM engagements e JOIN packages p ON p.id = e.package_id
              WHERE e.client_id = c.id AND e.status = 'active' ORDER BY e.start_date DESC LIMIT 1) AS package_name,
            COALESCE(SUM(t.period = ?), 0) AS period_total,
            COALESCE(SUM(t.period = ? AND t.status = 'approved'), 0) AS period_approved,
            COALESCE(SUM(t.status IN ${OPEN}), 0) AS open_tasks,
            COALESCE(SUM(t.status IN ${OPEN} AND t.due_date < CURDATE()), 0) AS overdue,
            COALESCE(SUM(t.status = 'submitted'), 0) AS awaiting_review,
            COALESCE((SELECT pc.status FROM period_closings pc WHERE pc.client_id = c.id AND pc.period = ?), 'open') AS closing_status,
            (SELECT COUNT(*) FROM compliance_filings cf WHERE cf.client_id = c.id AND cf.status IN ('upcoming','in_progress','waiting_client') AND cf.due_date < CURDATE()) AS filings_overdue,
            (SELECT COUNT(*) FROM compliance_filings cf WHERE cf.client_id = c.id AND cf.status IN ('upcoming','in_progress','waiting_client')
               AND cf.due_date BETWEEN CURDATE() AND CURDATE() + INTERVAL 7 DAY) AS filings_week
       FROM clients c
       LEFT JOIN tasks t ON t.client_id = c.id
      WHERE c.status <> 'exited'
      GROUP BY c.id, c.trade_name, c.legal_name, c.status
      ORDER BY client_name`,
    [period, period, period],
    db,
  );

/** Who is currently assigned to each client. */
export const firmTeams = () =>
  query<{ client_id: number; user_id: number; full_name: string; team_role: string }>(
    `SELECT a.client_id, u.id AS user_id, u.full_name, a.team_role
       FROM assignments a JOIN users u ON u.id = a.user_id
      WHERE ${activeAssignmentSql("a")}
      ORDER BY FIELD(a.team_role, 'cfo', 'finance_manager', 'reviewer', 'bookkeeper'), u.full_name`,
  );

/** Tasks waiting for a reviewer, and how many have waited more than two days. */
export const reviewBacklog = () =>
  queryOne<{ waiting: number; over_two_days: number }>(
    `SELECT COUNT(*) AS waiting, COALESCE(SUM(submitted_at < UTC_TIMESTAMP() - INTERVAL 2 DAY), 0) AS over_two_days
       FROM tasks WHERE status = 'submitted'`,
  );

/** Staff groups and their members. */
export const groupMembers = () =>
  query<{ group_id: number; group_name: string; user_id: number }>(
    `SELECT g.id AS group_id, g.name AS group_name, m.user_id
       FROM staff_groups g JOIN staff_group_members m ON m.group_id = g.id
      ORDER BY g.name`,
  );

// ───────────────────────────── Person details ─────────────────────────────

/** Contact and profile facts for the person page (no bank details). */
export const profile = (userId: number) =>
  queryOne<{ phone: string | null; verification_status: string; expertise: string[] | null; hourly_rate: string | null; created_at: string; last_login_at: string | null }>(
    `SELECT u.phone, sp.verification_status, sp.expertise, sp.hourly_rate, u.created_at, u.last_login_at
       FROM users u JOIN staff_profiles sp ON sp.user_id = u.id WHERE u.id = ?`,
    [userId],
  );

export const memberGroups = (userId: number) =>
  query<{ group_id: number; name: string; team_role: string }>(
    `SELECT g.id AS group_id, g.name, m.team_role FROM staff_group_members m JOIN staff_groups g ON g.id = m.group_id
      WHERE m.user_id = ? ORDER BY g.name`,
    [userId],
  );

/** Every assignment the person has had: current and upcoming first, then the most recent ended ones. */
export const assignmentHistory = (userId: number) =>
  query<{
    id: number;
    client_id: number;
    client_name: string;
    team_role: string;
    valid_from: string;
    valid_to: string | null;
    phase: "current" | "scheduled" | "expired" | "ended";
    source_group_name: string | null;
  }>(
    `SELECT a.id, a.client_id, COALESCE(c.trade_name, c.legal_name) AS client_name, a.team_role,
            DATE_FORMAT(a.valid_from, '%Y-%m-%d') AS valid_from, DATE_FORMAT(a.valid_to, '%Y-%m-%d') AS valid_to,
            CASE WHEN a.status = 'ended' THEN 'ended'
                 WHEN a.valid_from > CURDATE() THEN 'scheduled'
                 WHEN a.valid_to IS NOT NULL AND a.valid_to < CURDATE() THEN 'expired'
                 ELSE 'current' END AS phase,
            sg.name AS source_group_name
       FROM assignments a
       JOIN clients c ON c.id = a.client_id
       LEFT JOIN staff_groups sg ON sg.id = a.source_group_id
      WHERE a.user_id = ?
      ORDER BY FIELD(phase, 'current', 'scheduled', 'expired', 'ended'), a.valid_from DESC
      LIMIT 100`,
    [userId],
  );

export const TASK_VIEWS = ["open", "overdue", "review", "returned", "approved", "all"] as const;
export type TaskView = (typeof TASK_VIEWS)[number];

const VIEW_SQL: Record<TaskView, string> = {
  open: `t.status IN ${OPEN}`,
  overdue: `t.status IN ${OPEN} AND t.due_date < CURDATE()`,
  review: `t.status = 'submitted'`,
  returned: `t.status = 'returned'`,
  approved: `t.status = 'approved'`,
  all: `1 = 1`,
};

/** One page of the person's tasks for a view, with how many tasks each view holds. */
export async function personTasks(userId: number, q: { view: TaskView; q?: string; clientId?: number; page: number; pageSize: number }, db: Db = pool) {
  // Search and client narrow both the list and the per-view counts; the view only narrows the list.
  const filters = ["t.assignee_id = ?"];
  const params: Param[] = [userId];
  if (q.q) (filters.push("(t.title LIKE ? OR c.legal_name LIKE ? OR c.trade_name LIKE ?)"), params.push(`%${q.q}%`, `%${q.q}%`, `%${q.q}%`));
  if (q.clientId) (filters.push("t.client_id = ?"), params.push(q.clientId));
  const filterSql = filters.join(" AND ");
  const whereSql = `${filterSql} AND ${VIEW_SQL[q.view]}`;
  const [items, total, counts] = await Promise.all([
    query<{ id: number; title: string; client_id: number; client_name: string; period: string; status: string; due_date: string | null; overdue: number; reviewer_name: string | null; minutes: number; updated_at: string }>(
      `SELECT t.id, t.title, t.client_id, COALESCE(c.trade_name, c.legal_name) AS client_name, t.period, t.status,
              DATE_FORMAT(t.due_date, '%Y-%m-%d') AS due_date, (t.status IN ${OPEN} AND t.due_date < CURDATE()) AS overdue,
              r.full_name AS reviewer_name,
              (SELECT COALESCE(SUM(w.minutes), 0) FROM work_logs w WHERE w.task_id = t.id AND w.user_id = t.assignee_id) AS minutes,
              t.updated_at
         FROM tasks t JOIN clients c ON c.id = t.client_id LEFT JOIN users r ON r.id = t.reviewer_id
        WHERE ${whereSql}
        ORDER BY overdue DESC, (t.status = 'approved'), t.due_date IS NULL, t.due_date, t.id DESC
        LIMIT ? OFFSET ?`,
      [...params, q.pageSize, (q.page - 1) * q.pageSize],
      db,
    ),
    queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM tasks t JOIN clients c ON c.id = t.client_id WHERE ${whereSql}`, params, db),
    queryOne<Record<TaskView, number>>(
      `SELECT COALESCE(SUM(${VIEW_SQL.open}), 0) AS open, COALESCE(SUM(${VIEW_SQL.overdue}), 0) AS overdue,
              COALESCE(SUM(${VIEW_SQL.review}), 0) AS review, COALESCE(SUM(${VIEW_SQL.returned}), 0) AS returned,
              COALESCE(SUM(${VIEW_SQL.approved}), 0) AS approved, COUNT(*) AS \`all\`
         FROM tasks t JOIN clients c ON c.id = t.client_id WHERE ${filterSql}`,
      params,
      db,
    ),
  ]);
  return { items, total: Number(total?.n ?? 0), counts };
}
