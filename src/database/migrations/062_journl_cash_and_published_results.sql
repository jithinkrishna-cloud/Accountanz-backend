-- JournL read integration, Phase 3: cash and bank on the monthly snapshots, and the financial results a client sees.
--
-- Cash and bank come from JournL's fixed default groups (Cash-in-Hand, Bank Accounts, Bank OD A/c), summed from the
-- snapshot's own trial balance; they are figures, not reconciliations.
--
-- journl_published_results: one row per client and month. The assigned team writes the commentary; a reviewer on
-- the client (finance manager, reviewer, CFO) or an admin publishes it. Publishing freezes that month's summary
-- figures (totals only, never vouchers or ledger lines) in `figures`, so the client keeps seeing exactly what was
-- approved even when a later refresh changes the books. Additive only.

ALTER TABLE journl_snapshots
  ADD COLUMN cash_in_hand  DECIMAL(18,2) NULL AFTER payables,
  ADD COLUMN bank_balance  DECIMAL(18,2) NULL AFTER cash_in_hand,
  ADD COLUMN bank_overdraft DECIMAL(18,2) NULL AFTER bank_balance;

CREATE TABLE journl_published_results (
  id                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  client_id         BIGINT UNSIGNED NOT NULL,
  period_month      DATE          NOT NULL COMMENT 'first day of the month',
  status            ENUM('draft','published') NOT NULL DEFAULT 'draft',
  commentary        TEXT          NULL,
  figures           JSON          NULL COMMENT 'frozen at publishing: the month summary the client sees',
  source_taken_at   DATETIME      NULL COMMENT 'when the published figures were read from JournL',
  updated_by        BIGINT UNSIGNED NULL,
  updated_at        DATETIME      NOT NULL DEFAULT (UTC_TIMESTAMP()),
  published_by      BIGINT UNSIGNED NULL,
  published_at      DATETIME      NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_journl_published_results_month (client_id, period_month),
  CONSTRAINT fk_journl_published_results_client       FOREIGN KEY (client_id)    REFERENCES clients(id) ON DELETE CASCADE,
  CONSTRAINT fk_journl_published_results_updated_by   FOREIGN KEY (updated_by)   REFERENCES users(id)   ON DELETE SET NULL,
  CONSTRAINT fk_journl_published_results_published_by FOREIGN KEY (published_by) REFERENCES users(id)   ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
