import { query, queryOne, type Param } from "../../database/connection.js";
import { offsetOf, type Paged } from "../../utils/pagination.js";
import type { AuditLogRow } from "./audit.types.js";
import type { AuditFilters } from "./audit.validation.js";

/** Rows an export may hold; above this the user is asked to narrow the range. */
export const EXPORT_LIMIT = 50_000;

/** The UTC moment an IST calendar day starts ("2026-12-03" → "2026-12-02 18:30:00"); audit times are stored in UTC. */
export const istDayStartUtc = (day: string) => new Date(`${day}T00:00:00+05:30`).toISOString().slice(0, 19).replace("T", " ");
const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

function where(q: AuditFilters & { clientId?: number }) {
  const parts: string[] = [];
  const params: Param[] = [];
  if (q.q) {
    const like = `%${q.q}%`;
    parts.push("(a.action LIKE ? OR a.actor_email LIKE ? OR u.full_name LIKE ? OR a.actor_label LIKE ? OR a.details LIKE ?)");
    params.push(like, like, like, like, like);
  }
  if (q.clientId) {
    parts.push("a.client_id = ?");
    params.push(q.clientId);
  }
  // Compared on the stored column, so the created_at index is used.
  if (q.from) {
    parts.push("a.created_at >= ?");
    params.push(istDayStartUtc(q.from));
  }
  if (q.to) {
    parts.push("a.created_at < ?");
    params.push(istDayStartUtc(nextDay(q.to)));
  }
  return { sql: parts.length ? `WHERE ${parts.join(" AND ")}` : "", params };
}

const COLUMNS = `a.id, a.created_at, a.action, a.actor_email, COALESCE(u.full_name, a.actor_label) AS actor_name, a.actor_role, a.entity_type, a.entity_id, a.details,
                 a.client_id, COALESCE(c.trade_name, c.legal_name) AS client_name`;
const FROM = `FROM audit_logs a LEFT JOIN clients c ON c.id = a.client_id LEFT JOIN users u ON u.id = a.actor_id`;

export async function listAuditLogs(q: AuditFilters & { clientId?: number; page: number; pageSize: number }): Promise<Paged<AuditLogRow>> {
  const w = where(q);
  const items = await query<AuditLogRow>(`SELECT ${COLUMNS} ${FROM} ${w.sql} ORDER BY a.created_at DESC, a.id DESC LIMIT ? OFFSET ?`, [...w.params, q.pageSize, offsetOf(q)]);
  const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n ${FROM} ${w.sql}`, w.params);
  return { items, total: total?.n ?? 0, page: q.page, pageSize: q.pageSize };
}

/** Rows for an export, newest first, with the time in IST. Fetches one more than the limit so callers can tell it was too many. */
export const auditLogsForExport = (q: AuditFilters) => {
  const w = where(q);
  return query<AuditLogRow & { created_at_ist: string }>(
    `SELECT ${COLUMNS}, DATE_FORMAT(CONVERT_TZ(a.created_at, '+00:00', '+05:30'), '%Y-%m-%d %H:%i:%s') AS created_at_ist
       ${FROM} ${w.sql} ORDER BY a.created_at DESC, a.id DESC LIMIT ?`,
    [...w.params, EXPORT_LIMIT + 1],
  );
};
