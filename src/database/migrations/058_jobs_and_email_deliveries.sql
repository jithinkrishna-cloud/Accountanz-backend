-- Background jobs that run once across all servers, and an email delivery ledger so a retried job never sends the
-- same email twice. Additive only (two new tables).
--
-- Execution and delivery are kept apart on purpose: a job may run again after a crash, so every email it sends
-- carries a stable idempotency key, and the ledger decides whether that email still needs to go out.

CREATE TABLE jobs (
  id                   BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  job_key              VARCHAR(191) NOT NULL COMMENT 'recurring: the kind; one-off: a caller-chosen key (same key = same job)',
  kind                 VARCHAR(60)  NOT NULL COMMENT 'which handler runs it',
  payload              JSON NULL,
  recurring_seconds    INT UNSIGNED NULL COMMENT 'NULL = one-off',
  run_at               DATETIME(3)  NOT NULL,
  status               ENUM('pending','running','succeeded','failed','dead') NOT NULL DEFAULT 'pending',
  attempts             INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'one-off: tries so far; recurring: runs so far',
  max_attempts         INT UNSIGNED NOT NULL DEFAULT 4,
  lease_seconds        INT UNSIGNED NOT NULL DEFAULT 300,
  locked_by            VARCHAR(120) NULL,
  locked_until         DATETIME(3)  NULL,
  last_started_at      DATETIME(3)  NULL,
  last_finished_at     DATETIME(3)  NULL,
  last_success_at      DATETIME(3)  NULL,
  last_duration_ms     INT UNSIGNED NULL,
  consecutive_failures INT UNSIGNED NOT NULL DEFAULT 0,
  last_error           VARCHAR(2000) NULL,
  last_error_at        DATETIME(3)  NULL,
  created_at           DATETIME(3)  NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  PRIMARY KEY (id),
  UNIQUE KEY uq_jobs_key (job_key),
  KEY ix_jobs_due (status, run_at),
  KEY ix_jobs_kind (kind)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE email_deliveries (
  key_hash          CHAR(64)      NOT NULL COMMENT 'SHA-256 of the idempotency key',
  idempotency_key   VARCHAR(500)  NOT NULL,
  recipient         VARCHAR(255)  NOT NULL,
  subject           VARCHAR(255)  NOT NULL,
  status            ENUM('sending','sent','failed','unknown') NOT NULL COMMENT 'unknown = interrupted mid-send and not safe to resend',
  attempts          INT UNSIGNED  NOT NULL DEFAULT 1,
  provider_id       VARCHAR(120)  NULL,
  first_attempt_at  DATETIME(3)   NOT NULL,
  last_attempt_at   DATETIME(3)   NOT NULL,
  sent_at           DATETIME(3)   NULL,
  last_error        VARCHAR(500)  NULL,
  PRIMARY KEY (key_hash),
  KEY ix_email_deliveries_age (first_attempt_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
