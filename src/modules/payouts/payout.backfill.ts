/**
 * Links time already settled by a monthly payout (approved or paid) to that payout, so it is not requested again.
 * Migration 065 contains this same SQL; the migration test re-runs it against its own fixtures.
 */
export const BACKFILL_SQL: string[] = [
  `UPDATE work_logs w
     JOIN accountant_payouts po ON po.user_id = w.user_id AND po.period = DATE_FORMAT(w.logged_on, '%Y-%m') AND po.status IN ('approved','paid')
      SET w.payout_id = po.id`,
  `UPDATE project_item_worklogs w
     JOIN accountant_payouts po ON po.user_id = w.user_id AND po.period = DATE_FORMAT(w.work_date, '%Y-%m') AND po.status IN ('approved','paid')
      SET w.payout_id = po.id`,
];
