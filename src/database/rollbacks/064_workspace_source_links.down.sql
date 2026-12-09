-- Reverts 064: unlinks Workspace items from their tasks and filings. Items and their history stay, as plain manual items.
ALTER TABLE project_items
  DROP CHECK ck_project_item_one_source,
  DROP FOREIGN KEY fk_project_item_source_task,
  DROP FOREIGN KEY fk_project_item_source_filing;

ALTER TABLE project_items
  DROP INDEX uq_project_item_source_task,
  DROP INDEX uq_project_item_source_filing,
  DROP COLUMN source_task_id,
  DROP COLUMN source_filing_id;

DELETE FROM schema_migrations WHERE name = '064_workspace_source_links.sql';
