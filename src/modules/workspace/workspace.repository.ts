import { query, queryOne } from "../../database/connection.js";
import { activeAssignmentSql } from "../access/client-access.js";
import type { Scope } from "../documents/document.repository.js";
import { countedMembershipSql } from "../projects/project-access.js";
import type { MyClientRow, PlateRow, WorkspaceTask } from "./workspace.types.js";

/**
 * Read-only aggregations for the accountant workspace. Every query is restricted by the caller's client scope
 * (clientScope from the access module), so admins see every client and staff only today's assignments.
 */
const OPEN_TASK = "t.status <> 'approved'";
const OVERDUE = "(t.due_date < CURDATE() AND t.status IN ('todo', 'in_progress', 'returned'))";

/** `clientId` narrows to one client (the team portal's selected client); omitted means all of them. */
const oneClient = (col: string, clientId?: number) => (clientId ? { sql: ` AND ${col} = ?`, params: [clientId] } : { sql: "", params: [] as number[] });

export async function taskCounts(userId: number, clientId?: number) {
  const c = oneClient("t.client_id", clientId);
  return (await queryOne<{ assigned: number; overdue: number; returned: number; to_review: number; due_week: number; due_today: number }>(
    `SELECT
       SUM(t.assignee_id = ? AND ${OPEN_TASK} AND t.status <> 'submitted') AS assigned,
       SUM(t.assignee_id = ? AND ${OVERDUE}) AS overdue,
       SUM(t.assignee_id = ? AND t.status = 'returned') AS returned,
       SUM(t.reviewer_id = ? AND t.status = 'submitted') AS to_review,
       SUM(t.assignee_id = ? AND t.status IN ('todo', 'in_progress', 'returned') AND t.due_date BETWEEN CURDATE() AND CURDATE() + INTERVAL 7 DAY) AS due_week,
       SUM(t.assignee_id = ? AND t.status IN ('todo', 'in_progress', 'returned') AND t.due_date = CURDATE()) AS due_today
     FROM tasks t WHERE (t.assignee_id = ? OR t.reviewer_id = ?)${c.sql}`,
    [userId, userId, userId, userId, userId, userId, userId, userId, ...c.params],
  ))!;
}

/** My open work, most urgent first: overdue, then by due date. */
export const myOpenTasks = (userId: number, limit: number, clientId?: number) => {
  const c = oneClient("t.client_id", clientId);
  return query<WorkspaceTask>(
    `SELECT t.id, t.title, t.client_id, COALESCE(c.trade_name, c.legal_name) AS client_name, t.period, t.status, t.due_date, ${OVERDUE} AS overdue
       FROM tasks t JOIN clients c ON c.id = t.client_id
      WHERE ((t.assignee_id = ? AND t.status IN ('todo', 'in_progress', 'returned')) OR (t.reviewer_id = ? AND t.status = 'submitted'))${c.sql}
      ORDER BY ${OVERDUE} DESC, t.due_date IS NULL, t.due_date, t.id LIMIT ?`,
    [userId, userId, ...c.params, limit],
  );
};

export async function clientActivity(scope: Scope) {
  return (await queryOne<{ open_requests: number; pending_approvals: number; awaiting_reply: number; draft_reports: number }>(
    `SELECT
       (SELECT COUNT(*) FROM document_requests r WHERE r.status = 'open' AND ${scope.sql.replaceAll("{c}", "r.client_id")}) AS open_requests,
       (SELECT COUNT(*) FROM client_approvals a WHERE a.status = 'pending' AND ${scope.sql.replaceAll("{c}", "a.client_id")}) AS pending_approvals,
       (SELECT COUNT(*) FROM message_threads t WHERE t.visibility = 'client' AND t.request_id IS NULL AND ${scope.sql.replaceAll("{c}", "t.client_id")}
          AND (SELECT u.portal_role IN ('client_owner', 'client_member') FROM messages m JOIN users u ON u.id = m.author_id
                WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1)) AS awaiting_reply,
       (SELECT COUNT(*) FROM published_reports p WHERE p.published_date IS NULL AND ${scope.sql.replaceAll("{c}", "p.client_id")}) AS draft_reports`,
    [...scope.params, ...scope.params, ...scope.params, ...scope.params],
  ))!;
}

export const upcomingMeetings = (scope: Scope, limit: number) =>
  query<{ id: number; title: string; client_name: string; starts_at: string; meeting_link: string | null }>(
    `SELECT mt.id, mt.title, COALESCE(c.trade_name, c.legal_name) AS client_name, mt.starts_at, mt.meeting_link
       FROM meetings mt JOIN clients c ON c.id = mt.client_id
      WHERE mt.ends_at >= UTC_TIMESTAMP() AND ${scope.sql.replaceAll("{c}", "mt.client_id")} ORDER BY mt.starts_at LIMIT ?`,
    [...scope.params, limit],
  );

export const myClients = (userId: number, scope: Scope, period: string) =>
  query<MyClientRow>(
    `SELECT c.id, COALESCE(c.trade_name, c.legal_name) AS name, c.legal_name, c.status,
            COALESCE((SELECT GROUP_CONCAT(DISTINCT a.team_role ORDER BY a.team_role) FROM assignments a WHERE a.client_id = c.id AND a.user_id = ? AND ${activeAssignmentSql("a")}), '') AS roles,
            (SELECT p.name FROM engagements e JOIN packages p ON p.id = e.package_id WHERE e.client_id = c.id AND e.status = 'active' ORDER BY e.start_date DESC LIMIT 1) AS package_name,
            (SELECT COUNT(*) FROM tasks t WHERE t.client_id = c.id AND ${OPEN_TASK}) AS open_tasks,
            -- Personal workload on this client, kept apart from the client's total. Mine = what I have to act on (same rule as
            -- the dashboard's "My open tasks": not counting work I've submitted); team = open tasks assigned to anyone else.
            (SELECT COUNT(*) FROM tasks t WHERE t.client_id = c.id AND t.assignee_id = ? AND t.status IN ('todo', 'in_progress', 'returned')) AS my_open_tasks,
            (SELECT COUNT(*) FROM tasks t WHERE t.client_id = c.id AND ${OPEN_TASK} AND (t.assignee_id IS NULL OR t.assignee_id <> ?)) AS team_open_tasks,
            (SELECT COUNT(*) FROM tasks t WHERE t.client_id = c.id AND t.status = 'submitted' AND t.reviewer_id = ?) AS my_reviews,
            (SELECT COUNT(*) FROM tasks t WHERE t.client_id = c.id AND t.status = 'returned' AND t.assignee_id = ?) AS my_returned,
            (SELECT COUNT(*) FROM tasks t WHERE t.client_id = c.id AND ${OVERDUE}) AS overdue_tasks,
            NULLIF(GREATEST(
              COALESCE((SELECT MAX(t.updated_at) FROM tasks t WHERE t.client_id = c.id), '1970-01-01'),
              COALESCE((SELECT MAX(d.created_at) FROM documents d WHERE d.client_id = c.id), '1970-01-01'),
              COALESCE((SELECT MAX(m.created_at) FROM messages m JOIN message_threads mt ON mt.id = m.thread_id WHERE mt.client_id = c.id), '1970-01-01')
            ), '1970-01-01') AS last_activity,
            (SELECT COUNT(*) FROM document_requests r WHERE r.client_id = c.id AND r.status = 'open') AS open_requests,
            (SELECT COUNT(*) FROM message_threads t WHERE t.client_id = c.id AND t.visibility = 'client' AND t.request_id IS NULL
               AND (SELECT u.portal_role IN ('client_owner', 'client_member') FROM messages m JOIN users u ON u.id = m.author_id
                     WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1)) AS awaiting_reply,
            COALESCE((SELECT pc.status FROM period_closings pc WHERE pc.client_id = c.id AND pc.period = ?), 'open') AS closing_status
       FROM clients c WHERE c.status <> 'exited' AND ${scope.sql.replaceAll("{c}", "c.id")} ORDER BY name`,
    [userId, userId, userId, userId, userId, period, ...scope.params],
  );

export const clientOptions = (scope: Scope) =>
  query<{ value: number; label: string }>(
    `SELECT c.id AS value, COALESCE(c.trade_name, c.legal_name) AS label FROM clients c
      WHERE c.status <> 'exited' AND ${scope.sql.replaceAll("{c}", "c.id")} ORDER BY label`,
    scope.params,
  );

// ── Client overview ──
export const clientFacts = (id: number) =>
  queryOne<{ id: number; name: string; legal_name: string; gstin: string | null; pan: string | null; state: string | null; status: string; accounting_software: string }>(
    `SELECT id, COALESCE(trade_name, legal_name) AS name, legal_name, gstin, pan, state, status, accounting_software FROM clients WHERE id = ?`,
    [id],
  );

export const activeEngagement = (clientId: number) =>
  queryOne<{ id: number; package_name: string; scope_notes: string | null; start_date: string | null; renewal_date: string | null; services: string | null }>(
    `SELECT e.id, p.name AS package_name, p.scope_notes, e.start_date, e.renewal_date,
            (SELECT GROUP_CONCAT(s.name ORDER BY s.name SEPARATOR '||') FROM package_services ps JOIN services s ON s.id = ps.service_id WHERE ps.package_id = p.id) AS services
       FROM engagements e JOIN packages p ON p.id = e.package_id WHERE e.client_id = ? AND e.status = 'active' ORDER BY e.start_date DESC LIMIT 1`,
    [clientId],
  );

export const clientTeam = (clientId: number) =>
  query<{ user_id: number; full_name: string; email: string; team_role: string }>(
    `SELECT u.id AS user_id, u.full_name, u.email, a.team_role FROM assignments a JOIN users u ON u.id = a.user_id
      WHERE a.client_id = ? AND ${activeAssignmentSql("a")} ORDER BY FIELD(a.team_role, 'cfo', 'finance_manager', 'reviewer', 'bookkeeper'), u.full_name`,
    [clientId],
  );

export const clientContacts = (clientId: number) =>
  query<{ full_name: string; email: string; role: string; can_approve: 0 | 1 }>(
    `SELECT u.full_name, u.email, cu.role, cu.can_approve FROM client_users cu JOIN users u ON u.id = cu.user_id
      WHERE cu.client_id = ? AND u.status = 'active' ORDER BY cu.role = 'owner' DESC, u.full_name`,
    [clientId],
  );

/** Where a due date stands today (database date): overdue, today, upcoming or none. */
const dueState = (col: string, open: string) =>
  `CASE WHEN ${col} IS NULL THEN 'none' WHEN ${open} AND ${col} < CURDATE() THEN 'overdue' WHEN ${col} = CURDATE() THEN 'today' ELSE 'upcoming' END`;

/**
 * Everything assigned to one person, read straight from both systems (nothing is copied): accounting tasks they
 * do or must review (on clients they can still work on), and open Workspace items assigned to them in spaces they
 * still belong to. Read-only; each row carries what's needed to open the original record.
 */
export async function myPlate(userId: number, scope: Scope, clientId?: number): Promise<PlateRow[]> {
  const c = oneClient("wc.id", clientId);
  const [tasks, items] = await Promise.all([
    query<PlateRow>(
      `SELECT 'accounting' AS kind, t.id, t.title, COALESCE(c.trade_name, c.legal_name) AS context, t.client_id, COALESCE(c.trade_name, c.legal_name) AS client_name, NULL AS space_key, NULL AS item_key,
              IF(t.reviewer_id = ? AND t.status = 'submitted', 'reviewer', 'assignee') AS role,
              t.created_at AS added_at, DATE_FORMAT(t.due_date, '%Y-%m-%d') AS due_date, t.status, NULL AS status_category, t.priority,
              ${dueState("t.due_date", "t.status <> 'submitted'")} AS due_state
         FROM tasks t JOIN clients c ON c.id = t.client_id
        WHERE ((t.assignee_id = ? AND t.status IN ('todo', 'in_progress', 'returned')) OR (t.reviewer_id = ? AND t.status = 'submitted'))
          AND ${scope.sql.replaceAll("{c}", "t.client_id")}`,
      [userId, userId, userId, ...scope.params],
    ),
    query<PlateRow>(
      `SELECT 'workspace' AS kind, i.id, i.title, s.name AS context, wc.id AS client_id, COALESCE(wc.trade_name, wc.legal_name) AS client_name, s.space_key, CONCAT(s.space_key, '-', i.number) AS item_key, 'assignee' AS role,
              i.created_at AS added_at, DATE_FORMAT(i.due_date, '%Y-%m-%d') AS due_date, st.name AS status, st.category AS status_category, i.priority,
              ${dueState("i.due_date", "1")} AS due_state
         FROM project_items i
         JOIN project_spaces s ON s.id = i.space_id
         JOIN project_statuses st ON st.id = i.status_id
         -- The client the item is about (its own, or its space's), so the plate can be filtered by client.
         LEFT JOIN clients wc ON wc.id = COALESCE(i.client_id, s.client_id)
        WHERE i.assignee_id = ? AND st.category <> 'done' AND s.archived_at IS NULL
          AND EXISTS (SELECT 1 FROM project_space_members m WHERE m.space_id = s.id AND m.user_id = ? AND ${countedMembershipSql("m", "s")})${c.sql}`,
      [userId, userId, ...c.params],
    ),
  ]);
  return [...tasks, ...items];
}
