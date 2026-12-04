ALTER TABLE onboarding_cases
  DROP FOREIGN KEY fk_onboarding_signup_invoice,
  DROP COLUMN signup_completed_at,
  DROP COLUMN signup_invoice_id,
  DROP COLUMN signup_step,
  DROP COLUMN signup_profile;
