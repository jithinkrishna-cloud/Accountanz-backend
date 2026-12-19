-- Accountant payout requests: accountants ask to be paid once their unpaid time reaches a minimum, instead of an admin
-- generating a monthly run.
--
-- Every time entry (task work logs and workspace work logs) carries the payout it was settled by (payout_id, NULL while
-- unpaid). A request covers all unpaid entries up to covers_to, so the old one-payout-per-month rule (uq_payout, period) goes.
-- The minimum amount and the date counting starts from live in app_settings and are changed only by the payout code.
-- Months already approved or paid under the old monthly run are linked to their payout, and old drafts are removed.

ALTER TABLE accountant_payouts
  DROP INDEX uq_payout,
  MODIFY COLUMN period CHAR(7) NULL,
  MODIFY COLUMN status ENUM('draft','requested','approved','paid','rejected','withdrawn') NOT NULL DEFAULT 'requested',
  ADD COLUMN requested_at   DATETIME     NULL,
  ADD COLUMN covers_to      DATE         NULL COMMENT 'time up to and including this day is in the request',
  ADD COLUMN rejected_reason VARCHAR(300) NULL,
  ADD COLUMN decided_by     BIGINT UNSIGNED NULL,
  ADD COLUMN decided_at     DATETIME     NULL,
  ADD KEY ix_payout_status (status, requested_at),
  ADD KEY ix_payout_user (user_id, status),
  ADD CONSTRAINT fk_payout_decider FOREIGN KEY (decided_by) REFERENCES users (id) ON DELETE SET NULL;

ALTER TABLE work_logs
  ADD COLUMN payout_id BIGINT UNSIGNED NULL,
  ADD KEY ix_worklog_user_payout (user_id, payout_id),
  ADD CONSTRAINT fk_worklog_payout FOREIGN KEY (payout_id) REFERENCES accountant_payouts (id) ON DELETE SET NULL;

ALTER TABLE project_item_worklogs
  ADD COLUMN payout_id BIGINT UNSIGNED NULL,
  ADD KEY ix_project_worklog_user_payout (user_id, payout_id),
  ADD CONSTRAINT fk_project_worklog_payout FOREIGN KEY (payout_id) REFERENCES accountant_payouts (id) ON DELETE SET NULL;

ALTER TABLE app_settings
  ADD COLUMN payout_minimum_amount DECIMAL(12,2) NOT NULL DEFAULT 2000.00,
  ADD COLUMN payout_start_date     DATE          NOT NULL DEFAULT '2026-12-01';

UPDATE work_logs w
  JOIN accountant_payouts po ON po.user_id = w.user_id AND po.period = DATE_FORMAT(w.logged_on, '%Y-%m') AND po.status IN ('approved','paid')
   SET w.payout_id = po.id;

UPDATE project_item_worklogs w
  JOIN accountant_payouts po ON po.user_id = w.user_id AND po.period = DATE_FORMAT(w.work_date, '%Y-%m') AND po.status IN ('approved','paid')
   SET w.payout_id = po.id;

DELETE FROM accountant_payouts WHERE status = 'draft';
