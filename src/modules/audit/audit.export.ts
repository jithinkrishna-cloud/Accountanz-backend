import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import { toCsv } from "../../utils/csv.js";
import { auditLogsForExport, EXPORT_LIMIT } from "./audit.repository.js";
import { recordAudit } from "./audit.service.js";
import type { AuditFilters } from "./audit.validation.js";

const HEADER = ["Time (IST)", "Person", "Email", "Role", "Action", "Details", "Client", "Record type", "Record id"] as const;

/** "from 2026-12-01 to 2026-12-03 · search 'invoice'", for the export's own audit entry and the file name. */
export const describeFilters = (f: AuditFilters) =>
  [f.from || f.to ? `${f.from ? `from ${f.from}` : "up to"} ${f.to ? `${f.from ? "to " : ""}${f.to}` : "to today"}` : "all dates", f.q ? `search "${f.q}"` : null].filter(Boolean).join(" · ");

/** The filtered audit log as CSV (newest first). Refuses more than EXPORT_LIMIT rows; the export itself is audited. */
export async function exportAuditLogs(actor: AuthUser, f: AuditFilters) {
  const rows = await auditLogsForExport(f);
  if (rows.length > EXPORT_LIMIT) {
    throw new AppError("VALIDATION_ERROR", `More than ${EXPORT_LIMIT.toLocaleString("en-IN")} entries match. Narrow the date range and export again.`);
  }
  const csv = toCsv(
    HEADER,
    rows.map((r) => [r.created_at_ist, r.actor_name || (r.actor_email ? "" : r.actor_role ? "Former user" : "System"), r.actor_email, r.actor_role, r.action, r.details, r.client_name, r.entity_type, r.entity_id]),
  );
  await recordAudit(actor, { action: "Audit log exported", entityType: "AuditLog", details: `${rows.length} entr${rows.length === 1 ? "y" : "ies"} · ${describeFilters(f)}` });
  const name = `audit-log${f.from ? `-${f.from}` : ""}${f.to ? `-to-${f.to}` : ""}.csv`;
  return { csv, name, count: rows.length };
}
