import type { PoolConnection } from "mysql2/promise";
import { execute, pool, query, queryOne } from "../../database/connection.js";
import { effectiveRoleIdSql, type AccessLevel, type StaffRoleRow } from "./staff-role.types.js";

type Db = PoolConnection | typeof pool;

const COLUMNS = `r.id, r.name, r.description, r.access_level, r.is_system = 1 AS is_system`;
const STAFF_USERS = `u.portal_role IN ('super_admin','ops_admin','finance_manager','bookkeeper','cfo')`;

export async function listRoles() {
  return query<StaffRoleRow & { holders: number }>(
    `SELECT ${COLUMNS},
            (SELECT COUNT(*) FROM users u WHERE ${STAFF_USERS} AND ${effectiveRoleIdSql("u")} = r.id) AS holders
       FROM staff_roles r
      ORDER BY FIELD(r.access_level, 'super_admin', 'administrator', 'project_manager', 'member', 'reviewer'), r.name`,
  ).then((rows) => rows.map((r) => ({ ...r, is_system: Boolean(r.is_system), holders: Number(r.holders) })));
}

export async function findRole(id: number, db: Db = pool) {
  const r = await queryOne<StaffRoleRow>(`SELECT ${COLUMNS} FROM staff_roles r WHERE r.id = ?`, [id], db);
  return r ? { ...r, is_system: Boolean(r.is_system) } : null;
}

/** Gives staff without a stored role the role they count as, so later changes move exactly the people shown. */
export async function pinImplicitHolders(db: PoolConnection) {
  await execute(`UPDATE users u SET u.staff_role_id = ${effectiveRoleIdSql("u")} WHERE u.staff_role_id IS NULL AND ${STAFF_USERS}`, [], db);
}

export async function countHolders(id: number, db: PoolConnection) {
  const r = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM users WHERE staff_role_id = ?`, [id], db);
  return Number(r?.n ?? 0);
}

export async function insertRole(input: { name: string; description: string | null; access_level: AccessLevel }, db: PoolConnection) {
  return (await execute(`INSERT INTO staff_roles (name, description, access_level) VALUES (?, ?, ?)`, [input.name, input.description, input.access_level], db)).insertId;
}

export async function updateRole(id: number, input: { name: string; description: string | null; access_level: AccessLevel }, db: PoolConnection) {
  await execute(`UPDATE staff_roles SET name = ?, description = ?, access_level = ? WHERE id = ?`, [input.name, input.description, input.access_level, id], db);
}

export async function setHoldersPortalRole(id: number, portalRole: string, db: PoolConnection) {
  await execute(`UPDATE users SET portal_role = ? WHERE staff_role_id = ?`, [portalRole, id], db);
}

export async function deleteRole(id: number, db: PoolConnection) {
  await execute(`DELETE FROM staff_roles WHERE id = ?`, [id], db);
}
