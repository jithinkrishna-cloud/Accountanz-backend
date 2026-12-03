-- JournL read-only integration: one connection per client, refresh runs, and the data pulled from JournL.
-- Additive only (new tables; nothing existing is altered).
--
-- Ownership rule: a JournL company can have only one ACTIVE link (connected or needs_reconnect). A disconnected
-- row keeps journl_company_id for its read-only history, but active_company_id becomes NULL, which frees the
-- company for another client (MySQL allows many NULLs in a UNIQUE index).

CREATE TABLE journl_connections (
  id                       BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  client_id                BIGINT UNSIGNED NOT NULL,
  journl_company_id        VARCHAR(20)  NOT NULL,
  active_company_id        VARCHAR(20)  AS (IF(status = 'disconnected', NULL, journl_company_id)) STORED,
  company_name             VARCHAR(200) NOT NULL,
  company_gstin            CHAR(15)     NULL,
  books_start_date         DATE         NULL,
  grant_id                 CHAR(36)     NOT NULL,
  refresh_token_enc        VARCHAR(500) NULL,
  refresh_token_expires_at DATETIME     NULL,
  status                   ENUM('connected','needs_reconnect','disconnected') NOT NULL DEFAULT 'connected',
  connected_by             BIGINT UNSIGNED NULL,
  connected_at             DATETIME     NOT NULL DEFAULT (UTC_TIMESTAMP()),
  connected_via            ENUM('client_portal','staff') NOT NULL,
  disconnected_by          BIGINT UNSIGNED NULL,
  disconnected_at          DATETIME     NULL,
  disconnect_reason        ENUM('staff','client','revoked_in_journl','company_not_found') NULL,
  last_attempt_at          DATETIME     NULL,
  last_success_at          DATETIME     NULL,
  last_nightly_at          DATETIME     NULL,
  last_manual_refresh_at   DATETIME     NULL,
  last_weekly_at           DATETIME     NULL,
  last_activity_at         DATETIME     NULL,
  last_error_code          VARCHAR(50)  NULL,
  last_error_message       VARCHAR(500) NULL,
  reconnect_notified_at    DATETIME     NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_journl_connections_client (client_id),
  UNIQUE KEY uq_journl_connections_active_company (active_company_id),
  CONSTRAINT fk_journl_connections_client          FOREIGN KEY (client_id)       REFERENCES clients(id) ON DELETE CASCADE,
  CONSTRAINT fk_journl_connections_connected_by    FOREIGN KEY (connected_by)    REFERENCES users(id)   ON DELETE SET NULL,
  CONSTRAINT fk_journl_connections_disconnected_by FOREIGN KEY (disconnected_by) REFERENCES users(id)   ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE journl_refresh_runs (
  id                 BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  connection_id      BIGINT UNSIGNED NOT NULL,
  `trigger`          ENUM('connect','nightly','weekly','manual') NOT NULL,
  requested_by       BIGINT UNSIGNED NULL,
  grant_id           CHAR(36)     NOT NULL COMMENT 'the grant the run started with',
  started_at         DATETIME     NOT NULL DEFAULT (UTC_TIMESTAMP()),
  finished_at        DATETIME     NULL,
  status             ENUM('running','succeeded','partial','failed','cancelled') NOT NULL DEFAULT 'running',
  error_code         VARCHAR(50)  NULL,
  error_message      VARCHAR(500) NULL,
  journl_request_ids JSON         NULL,
  running_key        BIGINT UNSIGNED NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_journl_refresh_runs_running (running_key),
  KEY ix_journl_refresh_runs_connection (connection_id, started_at),
  CONSTRAINT fk_journl_refresh_runs_connection   FOREIGN KEY (connection_id) REFERENCES journl_connections(id) ON DELETE CASCADE,
  CONSTRAINT fk_journl_refresh_runs_requested_by FOREIGN KEY (requested_by)  REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE journl_accounts (
  connection_id BIGINT UNSIGNED NOT NULL,
  ledger_id     VARCHAR(40)  NOT NULL,
  name          VARCHAR(255) NOT NULL,
  group_id      VARCHAR(40)  NULL,
  group_path    VARCHAR(500) NULL,
  nature        ENUM('asset','liability','income','expense') NULL,
  party_side    ENUM('customer','supplier') NULL,
  run_id        BIGINT UNSIGNED NULL,
  PRIMARY KEY (connection_id, ledger_id),
  CONSTRAINT fk_journl_accounts_connection FOREIGN KEY (connection_id) REFERENCES journl_connections(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE journl_snapshots (
  id                  BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  connection_id       BIGINT UNSIGNED NOT NULL,
  period_month        DATE         NOT NULL COMMENT 'first day of the month',
  as_of               DATE         NOT NULL,
  is_current_period   BOOLEAN      NOT NULL DEFAULT FALSE,
  is_baseline         BOOLEAN      NOT NULL DEFAULT FALSE COMMENT 'month-end before the first shown month; not displayed',
  run_id              BIGINT UNSIGNED NULL,
  taken_at            DATETIME     NOT NULL DEFAULT (UTC_TIMESTAMP()),
  journl_company_id   VARCHAR(20)  NOT NULL,
  debit_total         DECIMAL(18,2) NULL,
  credit_total        DECIMAL(18,2) NULL,
  ledger_income       DECIMAL(18,2) NULL,
  ledger_expense      DECIMAL(18,2) NULL,
  opening_stock       DECIMAL(18,2) NULL,
  closing_stock       DECIMAL(18,2) NULL,
  net_profit          DECIMAL(18,2) NULL,
  assets              DECIMAL(18,2) NULL,
  liabilities         DECIMAL(18,2) NULL,
  net_profit_to_date  DECIMAL(18,2) NULL,
  opening_difference  DECIMAL(18,2) NULL,
  receivables         DECIMAL(18,2) NULL,
  payables            DECIMAL(18,2) NULL,
  receivable_bills    INT          NULL,
  payable_bills       INT          NULL,
  unbalanced_vouchers INT          NULL,
  voucher_counts      JSON         NULL,
  pnl_groups          JSON         NULL,
  bs_groups           JSON         NULL,
  refresh_failed      BOOLEAN      NOT NULL DEFAULT FALSE,
  PRIMARY KEY (id),
  UNIQUE KEY uq_journl_snapshots_period (connection_id, period_month),
  CONSTRAINT fk_journl_snapshots_connection FOREIGN KEY (connection_id) REFERENCES journl_connections(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE journl_snapshot_balances (
  snapshot_id BIGINT UNSIGNED NOT NULL,
  ledger_id   VARCHAR(40)   NOT NULL,
  balance     DECIMAL(18,2) NOT NULL,
  PRIMARY KEY (snapshot_id, ledger_id),
  CONSTRAINT fk_journl_snapshot_balances_snapshot FOREIGN KEY (snapshot_id) REFERENCES journl_snapshots(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE journl_ageing (
  connection_id   BIGINT UNSIGNED NOT NULL,
  party_ledger_id VARCHAR(40)   NOT NULL,
  party_name      VARCHAR(255)  NOT NULL,
  side            ENUM('receivable','payable') NOT NULL,
  not_due         DECIMAL(18,2) NOT NULL DEFAULT 0,
  d0_30           DECIMAL(18,2) NOT NULL DEFAULT 0,
  d31_60          DECIMAL(18,2) NOT NULL DEFAULT 0,
  d61_90          DECIMAL(18,2) NOT NULL DEFAULT 0,
  d90_plus        DECIMAL(18,2) NOT NULL DEFAULT 0,
  total           DECIMAL(18,2) NOT NULL DEFAULT 0,
  as_of           DATE          NOT NULL,
  run_id          BIGINT UNSIGNED NULL,
  PRIMARY KEY (connection_id, party_ledger_id),
  CONSTRAINT fk_journl_ageing_connection FOREIGN KEY (connection_id) REFERENCES journl_connections(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
