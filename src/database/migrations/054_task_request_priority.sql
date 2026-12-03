-- Priority on tasks and client document requests: one four-level scale, Urgent / High / Medium / Low.
-- Existing rows (and tasks generated from templates) start at Medium. Workspace items keep their own five levels
-- (highest…lowest); the app shows those on this scale (highest → Urgent, lowest → Low) without changing their data.

ALTER TABLE tasks
  ADD COLUMN priority ENUM('low', 'medium', 'high', 'urgent') NOT NULL DEFAULT 'medium' AFTER status,
  ADD KEY ix_task_priority_due (priority, due_date);

ALTER TABLE document_requests
  ADD COLUMN priority ENUM('low', 'medium', 'high', 'urgent') NOT NULL DEFAULT 'medium' AFTER status;
