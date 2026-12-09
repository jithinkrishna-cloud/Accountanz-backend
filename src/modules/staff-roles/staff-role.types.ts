import type { PortalRole } from "../../types/auth.types.js";
import type { StaffType } from "../staff/staff.types.js";

/**
 * Staff roles are names the admin manages on top of fixed access levels. A level behaves exactly like one of the
 * portal roles every permission check reads, so a role never changes what its level can do.
 */
export const ACCESS_LEVELS = ["administrator", "project_manager", "member", "reviewer"] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number] | "super_admin";

export const LEVEL_TO_PORTAL_ROLE: Record<AccessLevel, PortalRole> = {
  super_admin: "super_admin",
  administrator: "ops_admin",
  project_manager: "finance_manager",
  member: "bookkeeper",
  reviewer: "cfo",
};

/** Employees hold the Administrator level; accountants hold the three accounting levels. */
export const levelFitsStaffType = (level: AccessLevel, staffType: StaffType) =>
  staffType === "employee" ? level === "administrator" : level === "project_manager" || level === "member" || level === "reviewer";

/** Moving between the two halves would change a holder's staff type, so it isn't allowed while anyone holds the role. */
export const sameStaffSide = (a: AccessLevel, b: AccessLevel) => (a === "administrator") === (b === "administrator");

/**
 * SQL for a user's role id. Staff inserted without one (seed, self-signup) count as the first role on their level.
 * NULL for client users.
 */
export const effectiveRoleIdSql = (u = "u") => `COALESCE(${u}.staff_role_id, (SELECT MIN(r0.id) FROM staff_roles r0 WHERE r0.access_level = CASE ${u}.portal_role
    WHEN 'super_admin' THEN 'super_admin' WHEN 'ops_admin' THEN 'administrator' WHEN 'finance_manager' THEN 'project_manager'
    WHEN 'bookkeeper' THEN 'member' WHEN 'cfo' THEN 'reviewer' END))`;

export interface StaffRoleRow {
  id: number;
  name: string;
  description: string | null;
  access_level: AccessLevel;
  is_system: boolean;
}
