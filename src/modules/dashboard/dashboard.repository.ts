import { query, queryOne } from "../../database/connection.js";

export async function clientCounts() {
  return (await queryOne<{ active: number; onboarding: number; paused: number }>(
    `SELECT COALESCE(SUM(status = 'active'), 0) AS active,
            COALESCE(SUM(status = 'onboarding'), 0) AS onboarding,
            COALESCE(SUM(status = 'paused'), 0) AS paused
       FROM clients`,
  ))!;
}

export async function engagementCounts() {
  return (await queryOne<{ active: number; draft: number; sent: number }>(
    `SELECT COALESCE(SUM(status = 'active'), 0) AS active,
            COALESCE(SUM(status = 'draft'), 0) AS draft,
            COALESCE(SUM(status = 'sent'), 0) AS sent
       FROM engagements`,
  ))!;
}

export async function taskCounts(period: string) {
  return (await queryOne<{ overdue: number; approved: number; total: number }>(
    `SELECT (SELECT COUNT(*) FROM tasks WHERE status <> 'approved' AND due_date < CURDATE()) AS overdue,
            COALESCE(SUM(status = 'approved'), 0) AS approved,
            COUNT(*) AS total
       FROM tasks WHERE period = ?`,
    [period],
  ))!;
}

export async function reviewCounts() {
  return (await queryOne<{ waiting: number; overTwoDays: number }>(
    `SELECT COUNT(*) AS waiting,
            COALESCE(SUM(submitted_at < UTC_TIMESTAMP() - INTERVAL 2 DAY), 0) AS overTwoDays
       FROM tasks WHERE status = 'submitted'`,
  ))!;
}

/** Billed = invoice totals raised for the period; outstanding = unpaid balance across all issued invoices. */
export async function revenue(period: string) {
  return (await queryOne<{ billed: number; outstanding: number; openInvoices: number }>(
    `SELECT (SELECT COALESCE(SUM(total), 0) FROM service_invoices WHERE period = ? AND status <> 'cancelled') AS billed,
            COALESCE(SUM(i.total - COALESCE(p.paid, 0)), 0) AS outstanding,
            COUNT(*) AS openInvoices
       FROM service_invoices i
       LEFT JOIN (SELECT invoice_id, SUM(amount) AS paid FROM service_payments GROUP BY invoice_id) p ON p.invoice_id = i.id
      WHERE i.status IN ('issued', 'overdue')`,
    [period],
  ))!;
}

/**
 * Month-end closing progress of every active client for the period, least approved first.
 * Clients without any task for the period come last with total = 0.
 */
export async function closingProgress(period: string) {
  const rows = await query<{ client_id: number; client_name: string; approved: number; in_review: number; total: number }>(
    `SELECT c.id AS client_id, COALESCE(c.trade_name, c.legal_name) AS client_name,
            COALESCE(SUM(t.status = 'approved'), 0) AS approved,
            COALESCE(SUM(t.status = 'submitted'), 0) AS in_review,
            COUNT(t.id) AS total
       FROM clients c
       LEFT JOIN tasks t ON t.client_id = c.id AND t.period = ?
      WHERE c.status = 'active'
      GROUP BY c.id, client_name
      ORDER BY COUNT(t.id) = 0, COALESCE(SUM(t.status = 'approved'), 0) / NULLIF(COUNT(t.id), 0), client_name`,
    [period],
  );
  return rows.map((r) => ({ ...r, approved: Number(r.approved), in_review: Number(r.in_review), total: Number(r.total) }));
}
