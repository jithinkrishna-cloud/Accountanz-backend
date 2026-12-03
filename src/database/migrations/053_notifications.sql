-- In-app notifications: the bell in every portal. Written next to the existing emails (which don't change).
-- One row per recipient per event: event_key identifies the event (e.g. "task-assigned/42/7"), and the unique key
-- makes a retried or repeated event a no-op instead of a second notification.
-- Read notifications are deleted 90 days after they were created; unread ones stay until they are read.

CREATE TABLE notifications (
  id         BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id    BIGINT UNSIGNED NOT NULL,
  event_key  VARCHAR(191) NOT NULL,
  category   VARCHAR(30) NOT NULL COMMENT 'task, review, document, message, compliance, meeting, billing, admin',
  title      VARCHAR(200) NOT NULL,
  body       VARCHAR(500) NULL,
  link       VARCHAR(500) NULL COMMENT 'path inside the recipient''s own portal',
  client_id  BIGINT UNSIGNED NULL,
  read_at    DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT (UTC_TIMESTAMP()),
  UNIQUE KEY uq_notification_event (user_id, event_key),
  KEY ix_notification_inbox (user_id, id),
  KEY ix_notification_unread (user_id, read_at),
  KEY ix_notification_purge (read_at, created_at),
  CONSTRAINT fk_notification_user   FOREIGN KEY (user_id)   REFERENCES users(id)   ON DELETE CASCADE,
  CONSTRAINT fk_notification_client FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
