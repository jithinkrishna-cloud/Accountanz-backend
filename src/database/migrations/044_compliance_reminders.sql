-- Compliance reminders: which reminder went out for which filing, and which daily overdue digest went to whom,
-- so the job (runs every few hours) never sends the same thing twice.

CREATE TABLE compliance_reminders (
  filing_id BIGINT UNSIGNED NOT NULL,
  kind      ENUM('due_7','due_2','due_0','filed') NOT NULL COMMENT '7 days / 2 days before, due day; filed = client told it was filed',
  sent_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (filing_id, kind),
  CONSTRAINT fk_cr_filing FOREIGN KEY (filing_id) REFERENCES compliance_filings (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE compliance_digests (
  user_id BIGINT UNSIGNED NOT NULL,
  sent_on DATE NOT NULL,
  items   SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, sent_on),
  CONSTRAINT fk_cd_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
