import type { PoolConnection } from "mysql2/promise";
import { execute, query, queryOne } from "../../database/connection.js";
import type { PayoutRow } from "./payout.types.js";

const SELECT = `
  SELECT po.id, po.user_id, u.full_name, u.email, po.period, po.minutes, po.hourly_rate, po.amount, po.status,
         po.paid_date, po.reference, RIGHT(sp.bank_account_number, 4) AS bank_account_last4, sp.verification_status,
         po.requested_at, po.covers_to, po.rejected_reason
    FROM accountant_payouts po
    JOIN users u ON u.id = po.user_id
    LEFT JOIN staff_profiles sp ON sp.user_id = po.user_id`;

export const findPayout = (id: number, conn?: PoolConnection) =>
  queryOne<PayoutRow>(`${SELECT} WHERE po.id = ?${conn ? " FOR UPDATE" : ""}`, [id], conn);

// — Accountant payout requests —

/** Unpaid time = entries with no payout, dated from..to, in both tables. */
const UNPAID = `payout_id IS NULL AND`;
const idList = (ids: number[]) => ids.map(() => "?").join(", ");

/** Unpaid task + workspace minutes per accountant (all accountants when userIds is null; employees are never included). */
export function unpaidTime(userIds: number[] | null, from: string, to: string, db?: PoolConnection) {
  if (userIds && userIds.length === 0) return Promise.resolve([] as { user_id: number; minutes: number }[]);
  const who = userIds ? ` AND t.user_id IN (${idList(userIds)})` : "";
  return query<{ user_id: number; minutes: number }>(
    `SELECT t.user_id, CAST(SUM(t.minutes) AS UNSIGNED) AS minutes FROM (
       SELECT user_id, minutes FROM work_logs WHERE ${UNPAID} logged_on BETWEEN ? AND ?
       UNION ALL
       SELECT user_id, minutes FROM project_item_worklogs WHERE ${UNPAID} work_date BETWEEN ? AND ? AND user_id IS NOT NULL
     ) t JOIN staff_profiles sp ON sp.user_id = t.user_id AND sp.staff_type = 'accountant'
     WHERE 1 = 1${who} GROUP BY t.user_id`,
    [from, to, from, to, ...(userIds ?? [])],
    db,
  ).then((rows) => rows.map((r) => ({ user_id: r.user_id, minutes: Number(r.minutes) })));
}

/** Puts the accountant's unpaid entries in the window on the payout; returns the minutes stamped. Same filter as unpaidTime. */
export async function stampEntries(userId: number, payoutId: number, from: string, to: string, conn: PoolConnection) {
  await execute(`UPDATE work_logs SET payout_id = ? WHERE user_id = ? AND ${UNPAID} logged_on BETWEEN ? AND ?`, [payoutId, userId, from, to], conn);
  await execute(`UPDATE project_item_worklogs SET payout_id = ? WHERE user_id = ? AND ${UNPAID} work_date BETWEEN ? AND ?`, [payoutId, userId, from, to], conn);
  const row = await queryOne<{ minutes: number }>(
    `SELECT CAST(COALESCE(SUM(t.minutes), 0) AS UNSIGNED) AS minutes FROM (
       SELECT minutes FROM work_logs WHERE payout_id = ?
       UNION ALL
       SELECT minutes FROM project_item_worklogs WHERE payout_id = ?
     ) t`,
    [payoutId, payoutId],
    conn,
  );
  return Number(row?.minutes ?? 0);
}

export async function unstampEntries(payoutId: number, conn: PoolConnection) {
  await execute(`UPDATE work_logs SET payout_id = NULL WHERE payout_id = ?`, [payoutId], conn);
  await execute(`UPDATE project_item_worklogs SET payout_id = NULL WHERE payout_id = ?`, [payoutId], conn);
}

export interface EarningsProfile {
  hourly_rate: number | null;
  verification_status: string | null;
  bank_account_number: string | null;
}

/** The accountant's profile; with conn it takes the row lock that serialises their payout requests. */
export const findEarningsProfile = (userId: number, conn?: PoolConnection) =>
  queryOne<EarningsProfile>(
    `SELECT hourly_rate, verification_status, bank_account_number FROM staff_profiles WHERE user_id = ? AND staff_type = 'accountant'${conn ? " FOR UPDATE" : ""}`,
    [userId],
    conn,
  );

export async function hasOpenRequest(userId: number, conn?: PoolConnection) {
  return !!(await queryOne(`SELECT id FROM accountant_payouts WHERE user_id = ? AND status IN ('requested', 'approved') LIMIT 1`, [userId], conn));
}

export async function paidTotal(userId: number) {
  const row = await queryOne<{ total: number }>(`SELECT COALESCE(SUM(amount), 0) AS total FROM accountant_payouts WHERE user_id = ? AND status = 'paid'`, [userId]);
  return Number(row?.total ?? 0);
}

export const listMyPayouts = (userId: number) =>
  query<PayoutRow>(`${SELECT} WHERE po.user_id = ? AND po.status <> 'draft' ORDER BY po.id DESC`, [userId]);

export async function insertRequest(p: { userId: number; minutes: number; rate: number; amount: number; coversTo: string }, conn: PoolConnection) {
  const r = await execute(
    `INSERT INTO accountant_payouts (user_id, period, minutes, hourly_rate, amount, status, requested_at, covers_to) VALUES (?, NULL, ?, ?, ?, 'requested', NOW(), ?)`,
    [p.userId, p.minutes, p.rate, p.amount, p.coversTo],
    conn,
  );
  return r.insertId;
}

export async function markWithdrawn(id: number, conn: PoolConnection) {
  await execute(`UPDATE accountant_payouts SET status = 'withdrawn' WHERE id = ? AND status = 'requested'`, [id], conn);
}

export async function approvePayout(id: number, approvedBy: number, conn: PoolConnection) {
  await execute(`UPDATE accountant_payouts SET status = 'approved', approved_by = ?, decided_by = ?, decided_at = NOW() WHERE id = ? AND status = 'requested'`, [approvedBy, approvedBy, id], conn);
}

export async function markPaid(id: number, reference: string | null, paidDate: string, conn: PoolConnection) {
  await execute(`UPDATE accountant_payouts SET status = 'paid', paid_date = ?, reference = ? WHERE id = ?`, [paidDate, reference, id], conn);
}

export async function rejectPayout(id: number, reason: string, decidedBy: number, conn: PoolConnection) {
  await execute(
    `UPDATE accountant_payouts SET status = 'rejected', rejected_reason = ?, decided_by = ?, decided_at = NOW() WHERE id = ? AND status IN ('requested', 'approved')`,
    [reason, decidedBy, id],
    conn,
  );
}

/** Open requests (requested + approved), oldest first. */
export const listOpenRequests = () => query<PayoutRow>(`${SELECT} WHERE po.status IN ('requested', 'approved') ORDER BY po.requested_at, po.id`);

/** Closed requests and old monthly payouts, newest first; optionally one accountant's. */
export const listHistory = (userId?: number) =>
  query<PayoutRow>(
    `${SELECT} WHERE po.status IN ('paid', 'rejected', 'withdrawn')${userId ? " AND po.user_id = ?" : ""} ORDER BY po.id DESC LIMIT 200`,
    userId ? [userId] : [],
  );

export async function payoutTotals(monthPrefix: string) {
  const row = await queryOne<{ requested: number; approved: number; paid_this_month: number }>(
    `SELECT COALESCE(SUM(CASE WHEN status = 'requested' THEN amount END), 0) AS requested,
            COALESCE(SUM(CASE WHEN status = 'approved' THEN amount END), 0) AS approved,
            COALESCE(SUM(CASE WHEN status = 'paid' AND DATE_FORMAT(paid_date, '%Y-%m') = ? THEN amount END), 0) AS paid_this_month
       FROM accountant_payouts`,
    [monthPrefix],
  );
  return { requested: Number(row!.requested), approved: Number(row!.approved), paid_this_month: Number(row!.paid_this_month) };
}

/** Every active accountant with their earnings profile and whether they have an open request. */
export const listActiveAccountants = () =>
  query<EarningsProfile & { user_id: number; full_name: string; open_request: number }>(
    `SELECT u.id AS user_id, u.full_name, sp.hourly_rate, sp.verification_status, sp.bank_account_number,
            EXISTS (SELECT 1 FROM accountant_payouts po WHERE po.user_id = u.id AND po.status IN ('requested', 'approved')) AS open_request
       FROM users u JOIN staff_profiles sp ON sp.user_id = u.id AND sp.staff_type = 'accountant'
      WHERE u.status = 'active' ORDER BY u.full_name`,
  );
