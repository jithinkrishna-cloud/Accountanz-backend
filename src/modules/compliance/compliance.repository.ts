import type { PoolConnection } from "mysql2/promise";
import { execute, pool, query, queryOne, type Param } from "../../database/connection.js";
import { activeAssignmentSql } from "../access/client-access.js";

type Db = PoolConnection | typeof pool;

export type FilingStatus = "upcoming" | "in_progress" | "waiting_client" | "filed" | "not_applicable";
export type HandledBy = "team" | "client";

/** What decides a client's filings: registrations, type, state, package services, team, overrides. */
export interface ProfileRow {
  client_id: number;
  client_name: string;
  client_status: string;
  business_type: string | null;
  state: string | null;
  gst_filing_frequency: "monthly" | "qrmp";
  tax_audit_applicable: 0 | 1;
  agm_date: string | null;
  gstin_status: string | null;
  tan_status: string | null;
  pf_status: string | null;
  esi_status: string | null;
  professional_tax_status: string | null;
  annual_turnover: string | null;
}

const PROFILE_SELECT = `
  SELECT c.id AS client_id, COALESCE(c.trade_name, c.legal_name) AS client_name, c.status AS client_status, c.business_type, c.state,
         c.gst_filing_frequency, c.tax_audit_applicable, c.agm_date,
         COALESCE(t.gstin_status, IF(c.gstin IS NULL, NULL, 'registered')) AS gstin_status, t.tan_status, t.pf_status, t.esi_status,
         t.professional_tax_status, f.annual_turnover
    FROM clients c LEFT JOIN company_tax_details t ON t.client_id = c.id LEFT JOIN company_financial_profile f ON f.client_id = c.id`;

/** Clients whose filings are generated: active and onboarding ones. */
export const activeProfiles = () => query<ProfileRow>(`${PROFILE_SELECT} WHERE c.status IN ('active', 'onboarding') ORDER BY c.id`);
export const profile = (clientId: number, db: Db = pool) => queryOne<ProfileRow>(`${PROFILE_SELECT} WHERE c.id = ?`, [clientId], db);

/** Service codes on the client's active engagement (decides team vs client filing). */
export const engagedServices = async (clientId: number) =>
  (await query<{ code: string }>(
    `SELECT DISTINCT s.code FROM engagements e JOIN engagement_services es ON es.engagement_id = e.id JOIN services s ON s.id = es.service_id
      WHERE e.client_id = ? AND e.status = 'active'`,
    [clientId],
  )).map((r) => r.code);

/** Today's team on the client, by role (to give each filing an owner). */
export const teamByRole = (clientId: number) =>
  query<{ user_id: number; team_role: string; full_name: string }>(
    `SELECT a.user_id, a.team_role, u.full_name FROM assignments a JOIN users u ON u.id = a.user_id
      WHERE a.client_id = ? AND ${activeAssignmentSql("a")} ORDER BY a.valid_from`,
    [clientId],
  );

export interface SettingRow {
  rule_code: string;
  enabled: 0 | 1 | null;
  handled_by: HandledBy | null;
  assignee_id: number | null;
}
export const settings = (clientId: number) => query<SettingRow>(`SELECT rule_code, enabled, handled_by, assignee_id FROM client_compliance_settings WHERE client_id = ?`, [clientId]);

export async function saveSetting(clientId: number, s: SettingRow, userId: number, db: Db) {
  await execute(
    `INSERT INTO client_compliance_settings (client_id, rule_code, enabled, handled_by, assignee_id, updated_by) VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), handled_by = VALUES(handled_by), assignee_id = VALUES(assignee_id), updated_by = VALUES(updated_by)`,
    [clientId, s.rule_code, s.enabled, s.handled_by, s.assignee_id, userId],
    db,
  );
}

export async function saveProfileFields(clientId: number, f: { gst_filing_frequency: string; tax_audit_applicable: boolean; agm_date: string | null; pf_status: string | null; esi_status: string | null }, db: Db) {
  await execute(`UPDATE clients SET gst_filing_frequency = ?, tax_audit_applicable = ?, agm_date = ? WHERE id = ?`, [f.gst_filing_frequency, f.tax_audit_applicable ? 1 : 0, f.agm_date, clientId], db);
  await execute(
    `INSERT INTO company_tax_details (client_id, pf_status, esi_status) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE pf_status = VALUES(pf_status), esi_status = VALUES(esi_status)`,
    [clientId, f.pf_status, f.esi_status],
    db,
  );
}

// ── Filings ──

export interface FilingRow {
  id: number;
  client_id: number;
  client_name: string;
  rule_code: string;
  period_label: string;
  period_start: string;
  period_end: string;
  due_date: string;
  original_due_date: string;
  due_change_reason: string | null;
  status: FilingStatus;
  handled_by: HandledBy;
  assignee_id: number | null;
  assignee_name: string | null;
  filed_on: string | null;
  filed_by: number | null;
  filed_by_name: string | null;
  acknowledgement_no: string | null;
  amount_paid: string | null;
  request_id: number | null;
  request_status: string | null;
  request_description: string | null;
  request_due_date: string | null;
  proof_document_id: number | null;
  proof_file_name: string | null;
  proof_pending_reason: string | null;
  notes: string | null;
  updated_at: string;
}

const FILING_SELECT = `
  SELECT f.id, f.client_id, COALESCE(c.trade_name, c.legal_name) AS client_name, f.rule_code, f.period_label, f.period_start, f.period_end,
         f.due_date, f.original_due_date, f.due_change_reason, f.status, f.handled_by, f.assignee_id, a.full_name AS assignee_name,
         f.filed_on, f.filed_by, fb.full_name AS filed_by_name, f.acknowledgement_no, f.amount_paid, f.request_id, r.status AS request_status,
         r.description AS request_description, r.due_date AS request_due_date, f.proof_document_id, pd.file_name AS proof_file_name, f.proof_pending_reason,
         f.notes, f.updated_at
    FROM compliance_filings f JOIN clients c ON c.id = f.client_id
    LEFT JOIN users a ON a.id = f.assignee_id LEFT JOIN users fb ON fb.id = f.filed_by LEFT JOIN document_requests r ON r.id = f.request_id
    LEFT JOIN documents pd ON pd.id = f.proof_document_id`;

export const findFiling = (id: number, db: Db = pool) => queryOne<FilingRow>(`${FILING_SELECT} WHERE f.id = ?`, [id], db);

/** Creates a period if it doesn't exist yet (generation is idempotent). */
export async function insertIfMissing(f: { client_id: number; rule_code: string; label: string; start: string; end: string; due: string; handled_by: HandledBy; assignee_id: number | null }) {
  const r = await execute(
    `INSERT IGNORE INTO compliance_filings (client_id, rule_code, period_label, period_start, period_end, due_date, original_due_date, handled_by, assignee_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [f.client_id, f.rule_code, f.label, f.start, f.end, f.due, f.due, f.handled_by, f.assignee_id],
  );
  return r.affectedRows > 0;
}

/** Keeps open future filings in line with the client's current settings (who files it, owner). */
export const refreshOpen = (clientId: number, ruleCode: string, handledBy: HandledBy, assigneeId: number | null) =>
  execute(
    `UPDATE compliance_filings SET handled_by = ?, assignee_id = IF(? = 'client', NULL, COALESCE(assignee_id, ?))
      WHERE client_id = ? AND rule_code = ? AND status IN ('upcoming', 'in_progress', 'waiting_client') AND due_date >= CURDATE()`,
    [handledBy, handledBy, assigneeId, clientId, ruleCode],
  );

/** A rule that no longer applies: its untouched future periods go. Anything filed or worked on stays. */
export const removeFutureUntouched = (clientId: number, ruleCode: string) =>
  execute(`DELETE FROM compliance_filings WHERE client_id = ? AND rule_code = ? AND status = 'upcoming' AND due_date >= CURDATE() AND notes IS NULL AND request_id IS NULL`, [clientId, ruleCode]);

export interface FilingQuery {
  scope: { sql: string; params: Param[] };
  client_id?: number;
  status?: FilingStatus;
  view?: "open" | "overdue" | "week" | "waiting" | "filed_month" | "all";
  rule_codes?: string[];
  assignee_id?: number;
  handled_by?: HandledBy;
  from?: string;
  to?: string;
  page: number;
  pageSize: number;
}

/** One page of filings (earliest due first) and how many match in total. */
export async function listFilings(q: FilingQuery) {
  const where = [q.scope.sql];
  const params: Param[] = [...q.scope.params];
  if (q.client_id) (where.push("f.client_id = ?"), params.push(q.client_id));
  if (q.status) (where.push("f.status = ?"), params.push(q.status));
  if (q.rule_codes?.length) (where.push(`f.rule_code IN (${q.rule_codes.map(() => "?").join(",")})`), params.push(...q.rule_codes));
  if (q.assignee_id) (where.push("f.assignee_id = ?"), params.push(q.assignee_id));
  if (q.handled_by) (where.push("f.handled_by = ?"), params.push(q.handled_by));
  if (q.from) (where.push("f.due_date >= ?"), params.push(q.from));
  if (q.to) (where.push("f.due_date <= ?"), params.push(q.to));
  const open = "f.status IN ('upcoming', 'in_progress', 'waiting_client')";
  switch (q.view ?? "open") {
    case "open": where.push(open); break;
    case "overdue": where.push(`${open} AND f.due_date < CURDATE()`); break;
    case "week": where.push(`${open} AND f.due_date BETWEEN CURDATE() AND CURDATE() + INTERVAL 7 DAY`); break;
    case "waiting": where.push("f.status = 'waiting_client'"); break;
    case "filed_month": where.push("f.status = 'filed' AND f.filed_on >= DATE_FORMAT(CURDATE(), '%Y-%m-01')"); break;
    case "all": break;
  }
  const whereSql = where.join(" AND ");
  const [items, total] = await Promise.all([
    query<FilingRow>(`${FILING_SELECT} WHERE ${whereSql} ORDER BY f.due_date, client_name, f.rule_code, f.id LIMIT ? OFFSET ?`, [...params, q.pageSize, (q.page - 1) * q.pageSize]),
    queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM compliance_filings f JOIN clients c ON c.id = f.client_id WHERE ${whereSql}`, params),
  ]);
  return { items, total: Number(total?.n ?? 0) };
}

/** Counts for the tiles, within the caller's clients. */
export const summary = (scope: { sql: string; params: Param[] }, extra: { sql: string; params: Param[] }) =>
  queryOne<{ overdue: string; week: string; waiting: string; filed_month: string; open: string; unassigned: string }>(
    `SELECT SUM(f.status IN ('upcoming','in_progress','waiting_client') AND f.due_date < CURDATE()) AS overdue,
            SUM(f.status IN ('upcoming','in_progress','waiting_client') AND f.due_date BETWEEN CURDATE() AND CURDATE() + INTERVAL 7 DAY) AS week,
            SUM(f.status = 'waiting_client') AS waiting,
            SUM(f.status = 'filed' AND f.filed_on >= DATE_FORMAT(CURDATE(), '%Y-%m-01')) AS filed_month,
            SUM(f.status IN ('upcoming','in_progress','waiting_client')) AS open,
            SUM(f.status IN ('upcoming','in_progress','waiting_client') AND f.handled_by = 'team' AND f.assignee_id IS NULL) AS unassigned
       FROM compliance_filings f WHERE ${scope.sql} AND ${extra.sql}`,
    [...scope.params, ...extra.params],
  );

export async function updateFiling(id: number, fields: Record<string, Param>, db: Db = pool) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  await execute(`UPDATE compliance_filings SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, [...keys.map((k) => fields[k]!), id], db);
}

/** Change history from the audit log. */
export const history = (id: number) =>
  query<{ action: string; details: string | null; actor_email: string | null; created_at: string }>(
    `SELECT action, details, actor_email, created_at FROM audit_logs WHERE entity_type = 'ComplianceFiling' AND entity_id = ? ORDER BY created_at DESC, id DESC LIMIT 50`,
    [id],
  );

/** The client's view: open filings due in the next 90 days or overdue, and recently filed ones. */
export const clientFilings = (clientId: number) =>
  query<FilingRow>(
    `${FILING_SELECT} WHERE f.client_id = ? AND f.status <> 'not_applicable'
       AND ((f.status <> 'filed' AND f.due_date <= CURDATE() + INTERVAL 90 DAY) OR (f.status = 'filed' AND f.filed_on >= CURDATE() - INTERVAL 180 DAY))
     ORDER BY f.status = 'filed', f.due_date`,
    [clientId],
  );
