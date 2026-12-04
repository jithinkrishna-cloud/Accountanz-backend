-- Self-serve signup: a company registers step by step, picks a package, sees an itemised price and can pay online.
--
-- The answers live on the company's onboarding case (signup_profile), with the furthest step reached so the
-- wizard resumes where they left off. signup_invoice_id is the first invoice raised from the wizard: once it is
-- paid, the case is accepted on the chosen package without an assessment, and admins assign the team.
-- signup_completed_at is set when they pay or choose "talk to us first".

ALTER TABLE onboarding_cases
  ADD COLUMN signup_profile      JSON            NULL COMMENT 'wizard answers: business size, books, description, website',
  ADD COLUMN signup_step         TINYINT UNSIGNED NULL COMMENT 'furthest wizard step reached; NULL = not a self-serve signup',
  ADD COLUMN signup_invoice_id   BIGINT UNSIGNED NULL,
  ADD COLUMN signup_completed_at DATETIME        NULL,
  ADD CONSTRAINT fk_onboarding_signup_invoice FOREIGN KEY (signup_invoice_id) REFERENCES service_invoices (id) ON DELETE SET NULL;
