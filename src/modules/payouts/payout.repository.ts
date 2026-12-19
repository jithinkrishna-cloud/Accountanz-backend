import type { PoolConnection } from "mysql2/promise";
import { execute, query, queryOne } from "../../database/connection.js";
import type { PayoutRow, PayoutSummary } from "./payout.types.js";

const SELECT = `
  SELECT po.id, po.user_id, u.full_name, u.email, po.period, po.minutes, po.hourly_rate, po.amount, po.status,
         po.paid_date, po.reference, RIGHT(sp.bank_account_number, 4) AS bank_account_last4, sp.verification_status,
         po.requested_at, po.covers_to, po.rejected_reason
    FROM accountant_payouts po
    JOIN users u ON u.id = po.user_id
    LEFT JOIN staff_profiles sp ON sp.user_id = po.user_id`;

export const listPayouts = (period: string) => query<PayoutRow>(`${SELECT} WHERE po.period = ? ORDER BY u.full_name`, [period]);

export const findPayout = (id: number, conn?: PoolConnection) =>
  queryOne<PayoutRow>(`${SELECT} WHERE po.id = ?${conn ? " FOR UPDATE" : ""}`, [id], conn);

/**
 * Every accountant's paid time in the month: task time and workspace time, one row per entry. Dates are compared as a
 * range so the (user_id, date) indexes are used.
 */
const ACCOUNTANT_TIME = `
  SELECT w.user_id, w.minutes FROM work_logs w WHERE w.logged_on BETWEEN ? AND LAST_DAY(?)
  UNION ALL
  SELECT pw.user_id, pw.minutes FROM project_item_worklogs pw WHERE pw.user_id IS NOT NULL AND pw.work_date BETWEEN ? AND LAST_DAY(?)`;
const timeParams = (period: string) => Array(4).fill(`${period}-01`) as string[];

/** Payable = draft + approved; paid = paid; logged = every accountant's task and workspace minutes in the period. */
export async function payoutSummary(period: string): Promise<PayoutSummary> {
  return (await queryOne<PayoutSummary>(
    `SELECT (SELECT COALESCE(SUM(amount), 0) FROM accountant_payouts WHERE period = ? AND status IN ('draft', 'approved')) AS payable,
            (SELECT COALESCE(SUM(amount), 0) FROM accountant_payouts WHERE period = ? AND status = 'paid') AS paid,
            (SELECT COALESCE(SUM(t.minutes), 0) FROM (${ACCOUNTANT_TIME}) t JOIN staff_profiles sp ON sp.user_id = t.user_id
              WHERE sp.staff_type = 'accountant') AS logged_minutes`,
    [period, period, ...timeParams(period)],
  ))!;
}

/** Draft + approved total, read on the run's own connection so it includes uncommitted rows. */
export async function payableTotal(period: string, conn: PoolConnection) {
  return (
    (await queryOne<{ total: number }>(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM accountant_payouts WHERE period = ? AND status IN ('draft', 'approved')`,
      [period],
      conn,
    ))?.total ?? 0
  );
}

export interface LoggedTime {
  user_id: number;
  full_name: string;
  minutes: number;
  hourly_rate: number | null;
  verification_status: string | null;
}

/**
 * Task + workspace minutes per accountant for the period, with their current hourly rate and verification.
 * With userId, just that person (no row when they logged nothing).
 */
export function loggedMinutesByAccountant(period: string, conn: PoolConnection, userId?: number) {
  return query<LoggedTime>(
    `SELECT t.user_id, u.full_name, CAST(SUM(t.minutes) AS UNSIGNED) AS minutes, sp.hourly_rate, sp.verification_status
       FROM (${ACCOUNTANT_TIME}) t JOIN staff_profiles sp ON sp.user_id = t.user_id JOIN users u ON u.id = t.user_id
      WHERE sp.staff_type = 'accountant'${userId ? " AND t.user_id = ?" : ""}
      GROUP BY t.user_id, u.full_name, sp.hourly_rate, sp.verification_status`,
    userId ? [...timeParams(period), userId] : timeParams(period),
    conn,
  );
}

export function existingPayouts(period: string, conn: PoolConnection) {
  return query<{ id: number; user_id: number; full_name: string; status: string }>(
    `SELECT po.id, po.user_id, u.full_name, po.status FROM accountant_payouts po JOIN users u ON u.id = po.user_id WHERE po.period = ? FOR UPDATE`,
    [period],
    conn,
  );
}

export async function insertPayout(p: { userId: number; period: string; minutes: number; rate: number; amount: number }, conn: PoolConnection) {
  await execute(
    `INSERT INTO accountant_payouts (user_id, period, minutes, hourly_rate, amount, status) VALUES (?, ?, ?, ?, ?, 'draft')`,
    [p.userId, p.period, p.minutes, p.rate, p.amount],
    conn,
  );
}

export async function refreshDraft(id: number, minutes: number, rate: number, amount: number, conn: PoolConnection) {
  await execute(`UPDATE accountant_payouts SET minutes = ?, hourly_rate = ?, amount = ? WHERE id = ? AND status = 'draft'`, [minutes, rate, amount, id], conn);
}

/** Drafts are never paid, so a draft that no longer applies is removed rather than left in the payable total. */
export async function deleteDraft(id: number, conn: PoolConnection) {
  await execute(`DELETE FROM accountant_payouts WHERE id = ? AND status = 'draft'`, [id], conn);
}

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
  await execute(`UPDATE accountant_payouts SET status = 'approved', approved_by = ? WHERE id = ?`, [approvedBy, id], conn);
}

export async function markPaid(id: number, reference: string | null, conn: PoolConnection) {
  await execute(`UPDATE accountant_payouts SET status = 'paid', paid_date = CURDATE(), reference = ? WHERE id = ?`, [reference, id], conn);
}
