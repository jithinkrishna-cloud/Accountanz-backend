-- Invoice data read from uploaded bills by the OCR service (OCR_BASE_URL). One row per document.
-- Flow: queued (waiting to be sent) -> processing (the service is reading it) -> ready (data in, waiting for a
-- bookkeeper) -> verified (checked by a person; exported for entry in JournL). failed = the service couldn't read
-- it (retry possible); discarded = not an invoice / not needed.

CREATE TABLE document_extractions (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  document_id      BIGINT UNSIGNED NOT NULL,
  client_id        BIGINT UNSIGNED NOT NULL,
  status           ENUM('queued','processing','ready','verified','failed','discarded') NOT NULL DEFAULT 'queued',
  ocr_document_id  VARCHAR(64)  DEFAULT NULL COMMENT 'the OCR service''s id for the uploaded file',
  attempts         SMALLINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'send attempts while queued, status checks while processing',
  next_check_at    DATETIME     DEFAULT NULL,
  error_message    VARCHAR(500) DEFAULT NULL,
  voucher_type     VARCHAR(60)  DEFAULT NULL,
  party_name       VARCHAR(200) DEFAULT NULL COMMENT 'supplier on a purchase bill, customer on a sales invoice',
  party_gstin      VARCHAR(15)  DEFAULT NULL,
  invoice_number   VARCHAR(80)  DEFAULT NULL,
  invoice_date     DATE         DEFAULT NULL,
  taxable_amount   DECIMAL(14,2) DEFAULT NULL,
  gst_rate         DECIMAL(5,2)  DEFAULT NULL,
  gst_amount       DECIMAL(14,2) DEFAULT NULL,
  total_amount     DECIMAL(14,2) DEFAULT NULL,
  suggested_ledger VARCHAR(150) DEFAULT NULL,
  suggested_group  VARCHAR(150) DEFAULT NULL,
  confidence       DECIMAL(5,2) DEFAULT NULL COMMENT '0-100: how sure the service is of what it read',
  line_items       JSON         DEFAULT NULL,
  raw_draft        JSON         DEFAULT NULL COMMENT 'the service''s draft as received, for reference',
  verified_by      BIGINT UNSIGNED DEFAULT NULL,
  verified_at      DATETIME     DEFAULT NULL,
  created_at       DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_extraction_document (document_id),
  KEY ix_extraction_work (status, next_check_at),
  KEY ix_extraction_invoice (client_id, invoice_number),
  CONSTRAINT fk_extraction_document FOREIGN KEY (document_id) REFERENCES documents (id) ON DELETE CASCADE,
  CONSTRAINT fk_extraction_client FOREIGN KEY (client_id) REFERENCES clients (id) ON DELETE CASCADE,
  CONSTRAINT fk_extraction_verifier FOREIGN KEY (verified_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
