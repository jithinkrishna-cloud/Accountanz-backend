-- Staff roles the admin manages: a name and description on one of four fixed access levels.
--
-- users.portal_role stays the code every permission check reads; the app always sets it from the role's access level
-- (administrator = ops_admin, project_manager = finance_manager, member = bookkeeper, reviewer = cfo). Super Admin is a
-- built-in role. users.staff_role_id names the role; a staff user without one (seeded, self-signup) counts as the first
-- role on their level. Additive only.

CREATE TABLE staff_roles (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  name          VARCHAR(60)  NOT NULL,
  description   VARCHAR(200) NULL,
  access_level  ENUM('super_admin','administrator','project_manager','member','reviewer') NOT NULL,
  is_system     TINYINT(1)   NOT NULL DEFAULT 0,
  created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_staff_roles_name (name),
  KEY ix_staff_roles_level (access_level)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

INSERT INTO staff_roles (name, description, access_level, is_system) VALUES
  ('Super Admin',     'Full access to all workspaces',                         'super_admin',     1),
  ('Ops Admin',       'Workspace administration and operational coordination', 'administrator',   0),
  ('Finance Manager', 'Client work coordination and accounting review',        'project_manager', 0),
  ('Bookkeeper',      'Task execution and submission',                         'member',          0),
  ('CFO / Reviewer',  'Review and approval of work',                           'reviewer',        0);

ALTER TABLE users
  ADD COLUMN staff_role_id BIGINT UNSIGNED NULL AFTER portal_role,
  ADD KEY ix_users_staff_role (staff_role_id),
  ADD CONSTRAINT fk_users_staff_role FOREIGN KEY (staff_role_id) REFERENCES staff_roles(id) ON DELETE RESTRICT;

UPDATE users u
  JOIN staff_roles r ON r.access_level = CASE u.portal_role
    WHEN 'super_admin' THEN 'super_admin'
    WHEN 'ops_admin' THEN 'administrator'
    WHEN 'finance_manager' THEN 'project_manager'
    WHEN 'bookkeeper' THEN 'member'
    WHEN 'cfo' THEN 'reviewer'
  END
  SET u.staff_role_id = r.id
  WHERE u.staff_role_id IS NULL;
