import { execute, query } from "../connection.js";
import { generateAll } from "../../modules/compliance/compliance.service.js";

/**
 * Demo compliance data: varied registrations (TAN, PF/ESI, a QRMP filer, an AGM date), filings generated for the
 * window, and history for periods already due: filed with acknowledgement numbers, except a couple left overdue /
 * waiting on the client so the calendar has something to act on. Runs after the main seed (and on an existing
 * database, where it only fills in what's missing).
 */
export async function seedCompliance() {
  const clients = await query<{ id: number; name: string; business_type: string | null }>(
    `SELECT id, COALESCE(trade_name, legal_name) AS name, business_type FROM clients WHERE status IN ('active', 'onboarding') ORDER BY id`,
  );
  for (const [i, c] of clients.entries()) {
    // Companies and LLPs deduct TDS; every other client runs payroll with PF; bigger ones ESI too.
    const company = ["private_limited", "public_limited", "opc", "llp"].includes(c.business_type ?? "");
    await execute(
      `INSERT INTO company_tax_details (client_id, tan_status, pf_status, esi_status) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE tan_status = COALESCE(tan_status, VALUES(tan_status)), pf_status = COALESCE(pf_status, VALUES(pf_status)), esi_status = COALESCE(esi_status, VALUES(esi_status))`,
      [c.id, company ? "registered" : null, i % 2 === 0 ? "registered" : null, i % 4 === 0 ? "registered" : null],
    );
  }
  // One small client on QRMP; one company with its AGM recorded; one with a tax audit.
  const pick = (n: number) => clients[n]?.id ?? 0;
  await execute(`UPDATE clients SET gst_filing_frequency = 'qrmp' WHERE id = ? AND business_type IN ('proprietorship', 'partnership')`, [clients.find((c) => c.business_type === "proprietorship")?.id ?? 0]);
  await execute(`UPDATE clients SET agm_date = COALESCE(agm_date, '2026-09-24') WHERE id = ?`, [pick(0)]);
  await execute(`UPDATE clients SET tax_audit_applicable = 1 WHERE id = ? AND business_type = 'partnership'`, [clients.find((c) => c.business_type === "partnership")?.id ?? 0]);

  await generateAll();

  // History: periods already due are filed (team ones by their owner, a few days before the due date).
  const due = await query<{ id: number; client_id: number; rule_code: string; due_date: string; handled_by: string; assignee_id: number | null }>(
    `SELECT id, client_id, rule_code, due_date, handled_by, assignee_id FROM compliance_filings WHERE due_date < CURDATE() AND status = 'upcoming' ORDER BY client_id, due_date`,
  );
  const leftOpen = new Set<number>();
  // Keep one team filing overdue and one waiting on the client, on different clients.
  const overdue = due.find((f) => f.handled_by === "team" && f.rule_code === "GSTR3B");
  if (overdue) leftOpen.add(overdue.id);
  const waiting = due.find((f) => f.handled_by === "team" && f.rule_code === "GSTR1" && f.client_id !== overdue?.client_id);
  if (waiting) {
    leftOpen.add(waiting.id);
    await execute(`UPDATE compliance_filings SET status = 'waiting_client', notes = 'Waiting for the last week''s sales invoices' WHERE id = ?`, [waiting.id]);
  }
  for (const [n, f] of due.entries()) {
    if (leftOpen.has(f.id)) continue;
    const filedOn = new Date(`${f.due_date}T00:00:00Z`);
    filedOn.setUTCDate(filedOn.getUTCDate() - 1 - (n % 4));
    const ack = f.rule_code.startsWith("GST") ? `AA32${f.due_date.slice(5, 7)}${f.due_date.slice(2, 4)}${String(1_000_000 + n * 7919).slice(-7)}K` : `ACK${f.due_date.replaceAll("-", "")}${String(n).padStart(4, "0")}`;
    await execute(
      `UPDATE compliance_filings SET status = 'filed', filed_on = ?, filed_by = ?, acknowledgement_no = ? WHERE id = ?`,
      [filedOn.toISOString().slice(0, 10), f.handled_by === "team" ? f.assignee_id : null, ack, f.id],
    );
  }
  return { filedHistory: due.length - leftOpen.size, leftOpen: leftOpen.size };
}
