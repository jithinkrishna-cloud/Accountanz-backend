-- Client custom fields: definitions, dropdown options, and per-client values.
--
-- Migration and rollback considerations
-- - Additive only. Adds three new tables, with no ALTER on existing tables, so deploying it before the code is safe,
--   and rolling back the code while leaving the tables is safe (unused tables).
-- - MySQL DDL auto-commits. If this file fails midway, the tables created so far remain and schema_migrations has no
--   row. Rerunning fails on CREATE TABLE, so run the rollback script first, then rerun the migration.
-- - Rollback: `npx tsx scripts/custom-fields-rollback.mts --confirm` (from backend/). It first writes every row of the
--   three tables as INSERT statements to ../db-backups/custom-fields-<date>.sql and aborts if that fails, then runs
--   src/database/rollbacks/057_custom_fields.down.sql: drops client_custom_field_values, custom_field_options,
--   custom_field_definitions, then DELETE FROM schema_migrations WHERE name = '057_custom_fields.sql'.
--   It destroys all custom-field data, so use it only after considering the backup it writes.
-- - Preferred production rollback: roll back the code only, and keep the tables.

CREATE TABLE custom_field_definitions (
  id           BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  entity_type  ENUM('client') NOT NULL,              -- 'task' etc. added in later phases
  field_key    VARCHAR(64)  NOT NULL,                -- stable, generated from the first label
  label        VARCHAR(60)  NOT NULL,
  field_type   ENUM('text','number','date','dropdown','checkbox','staff') NOT NULL,
  help_text    VARCHAR(200) NULL,
  is_required  BOOLEAN NOT NULL DEFAULT FALSE,
  settings     JSON NULL,                            -- {max_length} | {decimals,min,max}; validated in app code
  position     INT NOT NULL,
  archived_at  DATETIME NULL,
  created_by   BIGINT UNSIGNED NULL,
  created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_cfd_key   (entity_type, field_key),
  UNIQUE KEY uq_cfd_label (entity_type, label),
  KEY ix_cfd_order (entity_type, archived_at, position),
  CONSTRAINT fk_cfd_creator FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE custom_field_options (
  id           BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  field_id     BIGINT UNSIGNED NOT NULL,
  label        VARCHAR(60) NOT NULL,
  position     INT NOT NULL,
  archived_at  DATETIME NULL,
  UNIQUE KEY uq_cfo_label (field_id, label),
  KEY ix_cfo_order (field_id, position),
  CONSTRAINT fk_cfo_field FOREIGN KEY (field_id) REFERENCES custom_field_definitions(id)
) ENGINE=InnoDB;

CREATE TABLE client_custom_field_values (
  client_id        BIGINT UNSIGNED NOT NULL,
  field_id         BIGINT UNSIGNED NOT NULL,
  value_text       VARCHAR(255)   NULL,
  value_number     DECIMAL(18,4)  NULL,
  value_date       DATE           NULL,
  value_bool       BOOLEAN        NULL,
  value_option_id  BIGINT UNSIGNED NULL,
  value_user_id    BIGINT UNSIGNED NULL,
  updated_by       BIGINT UNSIGNED NULL,
  updated_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (client_id, field_id),
  KEY ix_ccfv_text   (field_id, value_text),
  KEY ix_ccfv_number (field_id, value_number),
  KEY ix_ccfv_date   (field_id, value_date),
  KEY ix_ccfv_option (field_id, value_option_id),
  KEY ix_ccfv_user   (field_id, value_user_id),
  CONSTRAINT fk_ccfv_client  FOREIGN KEY (client_id)       REFERENCES clients(id) ON DELETE CASCADE,
  CONSTRAINT fk_ccfv_field   FOREIGN KEY (field_id)        REFERENCES custom_field_definitions(id),
  CONSTRAINT fk_ccfv_option  FOREIGN KEY (value_option_id) REFERENCES custom_field_options(id),
  CONSTRAINT fk_ccfv_user    FOREIGN KEY (value_user_id)   REFERENCES users(id),
  CONSTRAINT fk_ccfv_updater FOREIGN KEY (updated_by)      REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB;
