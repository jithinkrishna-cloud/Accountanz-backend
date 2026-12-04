-- Rolls back 060_staff_qualifications_and_leave.sql. Deletes all recorded leave and qualification records (the
-- certificate files themselves stay in storage). Cover assignments already created stay as ordinary dated assignments.
ALTER TABLE assignments DROP FOREIGN KEY fk_asg_cover_leave, DROP COLUMN cover_leave_id;
DROP TABLE IF EXISTS staff_leaves;
DROP TABLE IF EXISTS staff_qualifications;
ALTER TABLE staff_profiles DROP COLUMN experience_years;
DELETE FROM schema_migrations WHERE name = '060_staff_qualifications_and_leave.sql';
