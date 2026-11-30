-- Compliance calendar: every client's statutory filings (GST, TDS, PF/ESI, professional tax, advance tax, ITR,
-- tax audit, ROC/LLP forms) with due dates, owner, status and acknowledgement. Accountanz tracks the filing; the
-- filing itself happens on the government portals. Which filings apply comes from the client's registrations
-- (plus the fields added here); the team can switch a rule on/off or say who files it per client.

ALTER TABLE clients
  ADD COLUMN gst_filing_frequency ENUM('monthly','qrmp') NOT NULL DEFAULT 'monthly' COMMENT 'monthly GST returns or quarterly (QRMP)',
  ADD COLUMN tax_audit_applicable TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'tax audit under s.44AB (ITR then due 31 Oct)',
  ADD COLUMN agm_date DATE DEFAULT NULL COMMENT 'last AGM; AOC-4 = AGM + 30 days, MGT-7 = AGM + 60 days';

ALTER TABLE company_tax_details
  ADD COLUMN pf_status  ENUM('not_registered','applied','registered') DEFAULT NULL AFTER professional_tax_status,
  ADD COLUMN esi_status ENUM('not_registered','applied','registered') DEFAULT NULL AFTER pf_status;

-- Per-client overrides of the automatic rules. NULL = follow the default.
CREATE TABLE client_compliance_settings (
  client_id   BIGINT UNSIGNED NOT NULL,
  rule_code   VARCHAR(20) NOT NULL,
  enabled     TINYINT(1) DEFAULT NULL COMMENT 'NULL = applies when the client''s registrations say so',
  handled_by  ENUM('team','client') DEFAULT NULL COMMENT 'NULL = team when the client''s package covers it, else client',
  assignee_id BIGINT UNSIGNED DEFAULT NULL COMMENT 'default owner for this rule; NULL = by team role',
  updated_by  BIGINT UNSIGNED DEFAULT NULL,
  updated_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (client_id, rule_code),
  CONSTRAINT fk_ccs_client FOREIGN KEY (client_id) REFERENCES clients (id) ON DELETE CASCADE,
  CONSTRAINT fk_ccs_assignee FOREIGN KEY (assignee_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT fk_ccs_updated_by FOREIGN KEY (updated_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- One row per client x rule x period. "Overdue" is computed: due_date < today and not filed / not applicable.
CREATE TABLE compliance_filings (
  id                 BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  client_id          BIGINT UNSIGNED NOT NULL,
  rule_code          VARCHAR(20) NOT NULL,
  period_label       VARCHAR(20) NOT NULL COMMENT '2026-11 · FY2026-27 Q3 · FY2025-26 · FY2026-27 H1 · FY2026-27 #2',
  period_start       DATE NOT NULL,
  period_end         DATE NOT NULL,
  due_date           DATE NOT NULL,
  original_due_date  DATE NOT NULL,
  due_change_reason  VARCHAR(255) DEFAULT NULL,
  status             ENUM('upcoming','in_progress','waiting_client','filed','not_applicable') NOT NULL DEFAULT 'upcoming',
  handled_by         ENUM('team','client') NOT NULL DEFAULT 'team',
  assignee_id        BIGINT UNSIGNED DEFAULT NULL,
  filed_on           DATE DEFAULT NULL,
  filed_by           BIGINT UNSIGNED DEFAULT NULL,
  acknowledgement_no VARCHAR(80) DEFAULT NULL,
  amount_paid        DECIMAL(14,2) DEFAULT NULL,
  request_id         BIGINT UNSIGNED DEFAULT NULL COMMENT 'document request sent while waiting on the client',
  notes              VARCHAR(1000) DEFAULT NULL,
  created_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_filing_period (client_id, rule_code, period_label),
  KEY ix_filing_due (status, due_date),
  KEY ix_filing_assignee (assignee_id, status),
  CONSTRAINT fk_filing_client FOREIGN KEY (client_id) REFERENCES clients (id) ON DELETE CASCADE,
  CONSTRAINT fk_filing_assignee FOREIGN KEY (assignee_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT fk_filing_filed_by FOREIGN KEY (filed_by) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT fk_filing_request FOREIGN KEY (request_id) REFERENCES document_requests (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
