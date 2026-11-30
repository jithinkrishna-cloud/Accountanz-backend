-- Compliance phase 3, step 1: proof of filing. A filing is marked filed with a proof document (acknowledgement PDF,
-- challan, screenshot) stored in the client's Document Centre, or with a reason the proof isn't available yet
-- ("proof pending"), never silently without either.

ALTER TABLE compliance_filings
  ADD COLUMN proof_document_id BIGINT UNSIGNED DEFAULT NULL AFTER request_id,
  ADD COLUMN proof_pending_reason VARCHAR(255) DEFAULT NULL AFTER proof_document_id,
  ADD CONSTRAINT fk_filing_proof FOREIGN KEY (proof_document_id) REFERENCES documents (id) ON DELETE SET NULL;

-- Filings recorded before proofs existed: say so, rather than leaving them looking incomplete.
UPDATE compliance_filings SET proof_pending_reason = 'Filed before proof upload was available'
 WHERE status = 'filed' AND proof_document_id IS NULL AND proof_pending_reason IS NULL;
