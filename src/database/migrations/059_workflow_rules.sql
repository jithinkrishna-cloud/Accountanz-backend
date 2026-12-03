-- Workflow rules (Phase 1, step 3): configurable "when … only if … then …" rules on tasks, client requests,
-- compliance filings and invoices. See docs/specs/workflow-automation-phase1.md §3 and §7.

-- A rule. The definition (trigger, conditions, actions) is JSON checked by the app's schema on save.
CREATE TABLE workflow_rules (
  id              BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name            VARCHAR(120) NOT NULL,
  description     VARCHAR(500) NULL,
  module          ENUM('task', 'request', 'filing', 'invoice') NOT NULL,
  trigger_type    ENUM('event', 'date') NOT NULL,
  -- event triggers: created, assigned, status_changed, …; date triggers: 'due_date'
  trigger_event   VARCHAR(40) NOT NULL,
  trigger_def     JSON NOT NULL,
  conditions      JSON NOT NULL,
  actions         JSON NOT NULL,
  enabled         TINYINT(1) NOT NULL DEFAULT 0,
  -- built-in rules (step 5) carry a key; custom rules have none
  system_key      VARCHAR(60) NULL,
  version         INT UNSIGNED NOT NULL DEFAULT 1,
  created_by      BIGINT UNSIGNED NULL,
  updated_by      BIGINT UNSIGNED NULL,
  created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at      DATETIME NULL,
  UNIQUE KEY uq_workflow_rules_system_key (system_key),
  KEY idx_workflow_rules_trigger (module, trigger_type, trigger_event, enabled, deleted_at),
  CONSTRAINT fk_workflow_rules_created_by FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT fk_workflow_rules_updated_by FOREIGN KEY (updated_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Every saved version of a rule's definition: a run uses (and shows) the version it was created with.
CREATE TABLE workflow_rule_versions (
  rule_id     BIGINT UNSIGNED NOT NULL,
  version     INT UNSIGNED NOT NULL,
  definition  JSON NOT NULL,
  saved_by    BIGINT UNSIGNED NULL,
  saved_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (rule_id, version),
  CONSTRAINT fk_workflow_rule_versions_rule FOREIGN KEY (rule_id) REFERENCES workflow_rules (id) ON DELETE CASCADE,
  CONSTRAINT fk_workflow_rule_versions_user FOREIGN KEY (saved_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- The outbox: events written in the same transaction as the change they describe, so a rolled-back change triggers
-- nothing and a saved one is never missed. Processed events are kept 30 days.
CREATE TABLE workflow_events (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  module        ENUM('task', 'request', 'filing', 'invoice') NOT NULL,
  event_type    VARCHAR(40) NOT NULL,
  record_id     BIGINT UNSIGNED NOT NULL,
  client_id     BIGINT UNSIGNED NULL,
  actor_id      BIGINT UNSIGNED NULL,
  data          JSON NULL,
  created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  processed_at  DATETIME(3) NULL,
  KEY idx_workflow_events_pending (processed_at, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- One row per run of a rule on a record. The occurrence makes a run happen once: 'event:<id>' for event rules,
-- 'due:<YYYY-MM-DD>' (the record's due date) for date rules.
CREATE TABLE workflow_runs (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  rule_id       BIGINT UNSIGNED NOT NULL,
  rule_version  INT UNSIGNED NOT NULL,
  module        ENUM('task', 'request', 'filing', 'invoice') NOT NULL,
  record_id     BIGINT UNSIGNED NOT NULL,
  client_id     BIGINT UNSIGNED NULL,
  occurrence    VARCHAR(40) NOT NULL,
  event_id      BIGINT UNSIGNED NULL,
  -- the record's fields when the rule matched (field updates only apply if the field still has this value)
  snapshot      JSON NULL,
  status        ENUM('pending', 'running', 'done', 'partly_done', 'skipped', 'failed', 'missed') NOT NULL DEFAULT 'pending',
  summary       VARCHAR(500) NULL,
  attempts      INT UNSIGNED NOT NULL DEFAULT 0,
  created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  started_at    DATETIME(3) NULL,
  finished_at   DATETIME(3) NULL,
  UNIQUE KEY uq_workflow_runs_once (rule_id, module, record_id, occurrence),
  KEY idx_workflow_runs_created (created_at),
  KEY idx_workflow_runs_rule (rule_id, created_at),
  KEY idx_workflow_runs_status (status, created_at),
  CONSTRAINT fk_workflow_runs_rule FOREIGN KEY (rule_id) REFERENCES workflow_rules (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Each action of a run: a retry repeats only the actions that aren't done.
CREATE TABLE workflow_run_actions (
  run_id      BIGINT UNSIGNED NOT NULL,
  idx         TINYINT UNSIGNED NOT NULL,
  type        VARCHAR(20) NOT NULL,
  status      ENUM('done', 'skipped', 'failed') NOT NULL,
  recipients  JSON NULL,
  skipped     JSON NULL,
  detail      VARCHAR(500) NULL,
  error       VARCHAR(1000) NULL,
  updated_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (run_id, idx),
  CONSTRAINT fk_workflow_run_actions_run FOREIGN KEY (run_id) REFERENCES workflow_runs (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Runs whose conditions weren't met are counted, not stored one by one.
CREATE TABLE workflow_rule_daily (
  rule_id      BIGINT UNSIGNED NOT NULL,
  day          DATE NOT NULL,
  not_matched  INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (rule_id, day),
  CONSTRAINT fk_workflow_rule_daily_rule FOREIGN KEY (rule_id) REFERENCES workflow_rules (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- The daily date check (08:00 IST), one row per India day: done, or missed when the 24-hour catch-up passed.
CREATE TABLE workflow_date_checks (
  day          DATE PRIMARY KEY,
  status       ENUM('running', 'done', 'missed') NOT NULL,
  runs         INT UNSIGNED NOT NULL DEFAULT 0,
  started_at   DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  finished_at  DATETIME(3) NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Field updates made by a rule show "Workflow: <rule name>" as who did it.
ALTER TABLE audit_logs ADD COLUMN actor_label VARCHAR(150) NULL AFTER actor_role;
