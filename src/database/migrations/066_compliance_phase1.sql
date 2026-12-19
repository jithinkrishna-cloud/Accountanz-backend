-- Compliance Phase 1.
--  1. A filing whose "who files it" was changed by hand keeps that choice: the generator no longer resets it
--     from the client's settings or package. Filings already changed by hand (per the audit log) are marked.
--  2. Due reminders for filings the client files themselves go to the company's owners; they are logged
--     separately from the team's reminders so a filing that changed hands still gets the right ones.

ALTER TABLE compliance_filings
  ADD COLUMN handled_by_locked TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 = who files it was set by hand on this filing; settings and package no longer change it' AFTER handled_by;

UPDATE compliance_filings f
   SET f.handled_by_locked = 1
 WHERE EXISTS (
   SELECT 1 FROM audit_logs a
    WHERE a.entity_type = 'ComplianceFiling' AND a.action = 'Filing updated' AND a.actor_id IS NOT NULL
      AND CAST(a.entity_id AS UNSIGNED) = f.id
      AND (a.details LIKE '%client files this%' OR a.details LIKE '%our team files this%'));

ALTER TABLE compliance_reminders
  MODIFY COLUMN kind ENUM('due_7','due_2','due_0','filed','client_due_7','client_due_2','client_due_0') NOT NULL
    COMMENT '7 days / 2 days before, due day (team owner, or client_* for the company owners); filed = client told it was filed';
