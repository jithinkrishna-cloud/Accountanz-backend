-- Scheduled / event emails to client users that must go out once per person: the "document due tomorrow" reminder
-- (ref = request id) and the monthly summary (ref = client id + period). A row is inserted before sending; if it
-- already exists, the email was sent before.
CREATE TABLE client_email_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  kind VARCHAR(40) NOT NULL,
  ref VARCHAR(60) NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  sent_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_client_email (kind, ref, user_id),
  CONSTRAINT fk_client_email_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
