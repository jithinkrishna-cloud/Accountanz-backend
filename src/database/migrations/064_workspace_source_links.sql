-- Workspace board items linked to the accounting work they track.
--
-- A board item can stand for one accounting task or one compliance filing (never both). The task or filing stays the
-- source of truth for its own workflow (review, approval, filing with acknowledgement); the item mirrors it on the
-- client's primary Workspace space. UNIQUE keys make the link one-to-one, so re-running task generation or the
-- compliance job can never add a second item. Items for work that is deleted (only untouched work can be) go with it.
-- Items with neither link are ordinary manual Workspace items. Additive only; items are created by the app
-- (backfill: open tasks and team-handled open filings), not here.

ALTER TABLE project_items
  ADD COLUMN source_task_id   BIGINT UNSIGNED NULL AFTER client_id,
  ADD COLUMN source_filing_id BIGINT UNSIGNED NULL AFTER source_task_id,
  ADD UNIQUE KEY uq_project_item_source_task (source_task_id),
  ADD UNIQUE KEY uq_project_item_source_filing (source_filing_id),
  ADD CONSTRAINT fk_project_item_source_task   FOREIGN KEY (source_task_id)   REFERENCES tasks (id)              ON DELETE CASCADE,
  ADD CONSTRAINT fk_project_item_source_filing FOREIGN KEY (source_filing_id) REFERENCES compliance_filings (id) ON DELETE CASCADE,
  ADD CONSTRAINT ck_project_item_one_source CHECK (source_task_id IS NULL OR source_filing_id IS NULL);
