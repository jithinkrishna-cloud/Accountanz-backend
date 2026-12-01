-- #task references in messages. The body keeps the readable "#Task title (Nov 2026)"; this table records which
-- tasks a message points to, so they can be shown as links to the task. Like message_mentions.

CREATE TABLE message_task_refs (
  message_id BIGINT UNSIGNED NOT NULL,
  task_id    BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (message_id, task_id),
  KEY ix_task_ref_task (task_id),
  CONSTRAINT fk_task_ref_message FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE,
  CONSTRAINT fk_task_ref_task    FOREIGN KEY (task_id)    REFERENCES tasks(id)    ON DELETE CASCADE
) ENGINE=InnoDB;
