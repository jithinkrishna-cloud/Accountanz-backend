import type { PoolConnection } from "mysql2/promise";
import { CR_OFFSET, crNumberSql } from "../../utils/cr.js";
import { ADMIN_ROLES } from "../../types/auth.types.js";
import { activeAssignmentSql } from "../access/client-access.js";
import type { RequestMessage } from "./document.types.js";
import { priorityOrderSql, type Priority } from "../../utils/priority.js";
import { execute, query, queryOne, type Param } from "../../database/connection.js";
import { offsetOf, type Paged } from "../../utils/pagination.js";
import type { DocumentRequestRow, DocumentRow, DocumentStatus } from "./document.types.js";
import type { CreateRequestInput, DocumentListQuery, RequestListQuery, StaffUploadInput } from "./document.validation.js";

/** Callers pass the access predicate from clientScope(); admins get "1 = 1". */
export interface Scope {
  sql: string;
  params: Param[];
}

const DOC_SELECT = `
  SELECT d.id, d.client_id, COALESCE(c.trade_name, c.legal_name) AS client_name, d.category, d.period,
         d.file_name, d.file_path, d.mime_type, d.status, d.request_id, d.task_id, d.folder_id, d.uploaded_by AS uploaded_by_id,
         u.email AS uploaded_by_email, u.full_name AS uploaded_by_name,
         COALESCE(u.portal_role IN ('client_owner', 'client_member'), 0) AS from_client, d.created_at,
         x.status AS extraction_status
    FROM documents d JOIN clients c ON c.id = d.client_id LEFT JOIN users u ON u.id = d.uploaded_by
    LEFT JOIN document_extractions x ON x.document_id = d.id`;

export async function listDocuments(q: DocumentListQuery, scope: Scope): Promise<Paged<DocumentRow>> {
  const where = [scope.sql];
  const params: Param[] = [...scope.params];
  if (q.q) (where.push("d.file_name LIKE ?"), params.push(`%${q.q}%`));
  if (q.client_id) (where.push("d.client_id = ?"), params.push(q.client_id));
  if (q.category) (where.push("d.category = ?"), params.push(q.category));
  if (q.status) (where.push("d.status = ?"), params.push(q.status));
  if (q.folder_id === "root") where.push("d.folder_id IS NULL");
  else if (q.folder_id) (where.push("d.folder_id = ?"), params.push(q.folder_id));
  const whereSql = `WHERE ${where.join(" AND ")}`;
  const items = await query<DocumentRow>(`${DOC_SELECT} ${whereSql} ORDER BY d.created_at DESC, d.id DESC LIMIT ? OFFSET ?`, [...params, q.pageSize, offsetOf(q)]);
  const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM documents d ${whereSql}`, params);
  return { items, total: total?.n ?? 0, page: q.page, pageSize: q.pageSize };
}

export const findDocument = (id: number) => queryOne<DocumentRow>(`${DOC_SELECT} WHERE d.id = ?`, [id]);

export async function setDocumentStatus(id: number, status: DocumentStatus, reviewerId: number, conn: PoolConnection) {
  await execute(`UPDATE documents SET status = ?, reviewed_by = IF(? = 'new', NULL, ?) WHERE id = ?`, [status, status, reviewerId, id], conn);
}

export async function insertDocument(input: StaffUploadInput, file: { key: string; name: string; mime: string; size: number }, uploaderId: number, conn: PoolConnection) {
  const r = await execute(
    `INSERT INTO documents (client_id, task_id, folder_id, uploaded_by, category, period, file_path, file_name, mime_type, size_bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [input.client_id, input.task_id ?? null, input.folder_id ?? null, uploaderId, input.category, input.period ?? null, file.key, file.name, file.mime, file.size],
    conn,
  );
  return r.insertId;
}

// ── Requests ──
const REQUEST_FROM = `FROM document_requests r JOIN clients c ON c.id = r.client_id LEFT JOIN users u ON u.id = r.requested_by LEFT JOIN users ra ON ra.id = r.assignee_id LEFT JOIN tasks tk ON tk.id = r.task_id`;
const REQUEST_COLUMNS = `r.id, ${crNumberSql("r.id")} AS reference, r.client_id, COALESCE(c.trade_name, c.legal_name) AS client_name, r.description,
       u.email AS requested_by_email, r.due_date, r.period, r.status, r.priority, r.assignee_id, ra.full_name AS assignee_name,
       (SELECT COUNT(*) FROM messages m JOIN message_threads mt ON mt.id = m.thread_id WHERE mt.request_id = r.id) AS messages,
       r.task_id, tk.title AS task_title, r.folder_id, r.created_at`;

export async function listRequests(q: RequestListQuery, scope: Scope): Promise<Paged<DocumentRequestRow>> {
  const where = ["r.status = ?", scope.sql];
  const params: Param[] = [q.status, ...scope.params];
  if (q.client_id) (where.push("r.client_id = ?"), params.push(q.client_id));
  if (q.priority) (where.push("r.priority = ?"), params.push(q.priority));
  if (q.q) {
    // "CR-10042" or "10042" also finds that request.
    const ref = /^(?:cr-?)?(\d{5,})$/i.exec(q.q.trim());
    where.push(`(r.description LIKE ? OR c.legal_name LIKE ? OR c.trade_name LIKE ?${ref ? " OR r.id = ?" : ""})`);
    params.push(`%${q.q}%`, `%${q.q}%`, `%${q.q}%`, ...(ref ? [Number(ref[1]) - CR_OFFSET] : []));
  }
  const whereSql = `WHERE ${where.join(" AND ")}`;
  const items = await query<DocumentRequestRow>(
    `SELECT ${REQUEST_COLUMNS} ${REQUEST_FROM} ${whereSql} ORDER BY ${priorityOrderSql("r.priority")}, r.due_date IS NULL, r.due_date, r.id DESC LIMIT ? OFFSET ?`,
    [...params, q.pageSize, offsetOf(q)],
  );
  const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n ${REQUEST_FROM} ${whereSql}`, params);
  return { items, total: total?.n ?? 0, page: q.page, pageSize: q.pageSize };
}

export const findRequest = (id: number, db?: PoolConnection) =>
  queryOne<DocumentRequestRow>(`SELECT ${REQUEST_COLUMNS} ${REQUEST_FROM} WHERE r.id = ?${db ? " FOR UPDATE" : ""}`, [id], db);

export async function insertRequest(input: CreateRequestInput, requesterId: number, folderId: number | null, conn: PoolConnection) {
  const r = await execute(
    // The person who asks handles the request until someone reassigns it.
    `INSERT INTO document_requests (client_id, task_id, requested_by, assignee_id, description, due_date, period, folder_id, priority) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [input.client_id, input.task_id, requesterId, requesterId, input.description, input.due_date, input.period, folderId, input.priority ?? "medium"],
    conn,
  );
  return r.insertId;
}

export async function setRequestPriority(id: number, priority: Priority, conn: PoolConnection) {
  await execute(`UPDATE document_requests SET priority = ? WHERE id = ?`, [priority, id], conn);
}

export async function setRequestAssignee(id: number, assigneeId: number, conn: PoolConnection) {
  await execute(`UPDATE document_requests SET assignee_id = ? WHERE id = ?`, [assigneeId, id], conn);
}

// ── Request conversations: one ordinary client-visible message thread per request ──
export const requestThreadId = async (requestId: number, conn?: PoolConnection) =>
  (await queryOne<{ id: number }>(`SELECT id FROM message_threads WHERE request_id = ?${conn ? " FOR UPDATE" : ""}`, [requestId], conn))?.id ?? null;

export async function insertRequestThread(requestId: number, clientId: number, subject: string, userId: number, conn: PoolConnection) {
  return (
    await execute(
      `INSERT INTO message_threads (client_id, request_id, subject, visibility, created_by) VALUES (?, ?, ?, 'client', ?)`,
      [clientId, requestId, subject.slice(0, 200), userId],
      conn,
    )
  ).insertId;
}

export async function insertRequestMessage(threadId: number, authorId: number, body: string, conn: PoolConnection) {
  return (await execute(`INSERT INTO messages (thread_id, author_id, body) VALUES (?, ?, ?)`, [threadId, authorId, body], conn)).insertId;
}

/** The request's conversation, oldest first. Empty until someone writes. */
export const requestMessages = (requestId: number) =>
  query<RequestMessage>(
    `SELECT m.id, m.body, m.created_at, u.full_name AS author, m.author_id, COALESCE(u.portal_role IN ('client_owner', 'client_member'), 0) AS from_client
       FROM messages m JOIN message_threads t ON t.id = m.thread_id LEFT JOIN users u ON u.id = m.author_id
      WHERE t.request_id = ? ORDER BY m.created_at, m.id`,
    [requestId],
  );

/** Who can handle a client's requests: active staff assigned to the client today, and active admins. */
export const eligibleAssignees = (clientId: number) =>
  query<{ id: number; full_name: string; portal_role: string; team_roles: string | null }>(
    `SELECT u.id, u.full_name, u.portal_role,
            (SELECT GROUP_CONCAT(DISTINCT a.team_role ORDER BY a.team_role) FROM assignments a WHERE a.client_id = ? AND a.user_id = u.id AND ${activeAssignmentSql("a")}) AS team_roles
       FROM users u
      WHERE u.status = 'active'
        AND (u.portal_role IN (${ADMIN_ROLES.map(() => "?").join(", ")})
             OR EXISTS (SELECT 1 FROM assignments a WHERE a.client_id = ? AND a.user_id = u.id AND ${activeAssignmentSql("a")}))
      ORDER BY u.portal_role IN (${ADMIN_ROLES.map(() => "?").join(", ")}), u.full_name`,
    [clientId, ...ADMIN_ROLES, clientId, ...ADMIN_ROLES],
  );

export async function cancelRequest(id: number, conn: PoolConnection) {
  await execute(`UPDATE document_requests SET status = 'cancelled' WHERE id = ? AND status = 'open'`, [id], conn);
}

export const taskBelongsToClient = async (taskId: number, clientId: number) =>
  !!(await queryOne<{ id: number }>(`SELECT id FROM tasks WHERE id = ? AND client_id = ?`, [taskId, clientId]));

export const findTaskForRequest = (taskId: number, clientId: number) =>
  queryOne<{ id: number; title: string; period: string }>(`SELECT id, title, period FROM tasks WHERE id = ? AND client_id = ?`, [taskId, clientId]);
