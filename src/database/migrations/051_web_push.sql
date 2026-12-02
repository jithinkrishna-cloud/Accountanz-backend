-- Web Push: browsers that asked for meeting alerts even when no Accountanz tab is open.
CREATE TABLE push_subscriptions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL,
  endpoint VARCHAR(700) NOT NULL,
  p256dh VARCHAR(200) NOT NULL,
  auth VARCHAR(100) NOT NULL,
  user_agent VARCHAR(300) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_sent_at DATETIME NULL,
  UNIQUE KEY uq_push_endpoint (endpoint(500)),
  KEY idx_push_user (user_id),
  CONSTRAINT fk_push_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

-- Each push goes out once: the 10-minute reminder per start time, the "is live" alert per live period.
ALTER TABLE meetings
  ADD COLUMN reminder_pushed_for DATETIME NULL AFTER live_ended_at,
  ADD COLUMN live_pushed_for DATETIME NULL AFTER reminder_pushed_for;
