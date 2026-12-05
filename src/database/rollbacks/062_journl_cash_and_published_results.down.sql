DROP TABLE IF EXISTS journl_published_results;

ALTER TABLE journl_snapshots
  DROP COLUMN bank_overdraft,
  DROP COLUMN bank_balance,
  DROP COLUMN cash_in_hand;
