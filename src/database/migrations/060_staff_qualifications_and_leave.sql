-- Staff qualifications and leave with cover.
--
-- Qualifications: staff add their own (with a certificate file); an admin verifies each one; clients see only the
-- verified ones on their team. Years of experience sit on the profile.
--
-- Leave: an admin records dates and a cover person. On the first day the cover person gets a dated assignment for
-- each of the away person's client roles (ending on the last day, so access stops by itself) and may work on the
-- away person's open tasks. Tasks keep their owner. assignments.cover_leave_id marks those cover assignments.

ALTER TABLE staff_profiles
  ADD COLUMN experience_years TINYINT UNSIGNED NULL AFTER expertise;

CREATE TABLE staff_qualifications (
  id               BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id          BIGINT UNSIGNED NOT NULL,
  title            VARCHAR(120)    NOT NULL COMMENT 'e.g. Chartered Accountant (CA), B.Com, GST Practitioner',
  issued_by        VARCHAR(150)    NULL     COMMENT 'e.g. ICAI, University of Kerala',
  membership_no    VARCHAR(50)     NULL,
  year_obtained    SMALLINT UNSIGNED NULL,
  certificate_key  VARCHAR(255)    NULL     COMMENT 'private file; only admins and the owner open it',
  certificate_name VARCHAR(255)    NULL,
  status           ENUM('pending','verified','rejected') NOT NULL DEFAULT 'pending',
  review_note      VARCHAR(300)    NULL     COMMENT 'why it was rejected, shown to the staff member',
  reviewed_by      BIGINT UNSIGNED NULL,
  reviewed_at      DATETIME        NULL,
  created_at       DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY ix_sq_user (user_id, status),
  KEY ix_sq_status (status, created_at),
  CONSTRAINT fk_sq_user     FOREIGN KEY (user_id)     REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_sq_reviewer FOREIGN KEY (reviewed_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE staff_leaves (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id       BIGINT UNSIGNED NOT NULL,
  start_date    DATE            NOT NULL,
  end_date      DATE            NOT NULL,
  cover_user_id BIGINT UNSIGNED NOT NULL,
  note          VARCHAR(300)    NULL,
  applied_at    DATETIME        NULL COMMENT 'when cover started (cover assignments created)',
  cancelled_at  DATETIME        NULL,
  created_by    BIGINT UNSIGNED NULL,
  created_at    DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_leave_user (user_id, end_date),
  KEY ix_leave_cover (cover_user_id, end_date),
  KEY ix_leave_due (applied_at, cancelled_at, start_date),
  CONSTRAINT fk_leave_user    FOREIGN KEY (user_id)       REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_leave_cover   FOREIGN KEY (cover_user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_leave_creator FOREIGN KEY (created_by)    REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB;

ALTER TABLE assignments
  ADD COLUMN cover_leave_id BIGINT UNSIGNED NULL AFTER source_group_id,
  ADD CONSTRAINT fk_asg_cover_leave FOREIGN KEY (cover_leave_id) REFERENCES staff_leaves(id) ON DELETE SET NULL;
