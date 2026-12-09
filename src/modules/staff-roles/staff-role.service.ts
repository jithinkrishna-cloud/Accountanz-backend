import type { PoolConnection } from "mysql2/promise";
import { withTransaction } from "../../database/connection.js";
import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import { recordAudit } from "../audit/audit.service.js";
import * as repo from "./staff-role.repository.js";
import { LEVEL_TO_PORTAL_ROLE, sameStaffSide } from "./staff-role.types.js";
import type { RoleInput } from "./staff-role.validation.js";

const isDuplicateName = (e: unknown) => (e as { code?: string })?.code === "ER_DUP_ENTRY";
const nameTaken = (name: string) => AppError.conflict(`A role called "${name}" already exists`);

export const listRoles = () => repo.listRoles();

async function editable(id: number, conn: PoolConnection) {
  const role = await repo.findRole(id, conn);
  if (!role) throw AppError.notFound("Role");
  if (role.is_system) throw AppError.forbidden(`${role.name} is built in and can't be changed`);
  return role;
}

export async function createRole(actor: AuthUser, input: RoleInput) {
  try {
    const id = await withTransaction(async (conn) => {
      const newId = await repo.insertRole(input, conn);
      await recordAudit(actor, { action: "Role created", entityType: "StaffRole", entityId: newId, details: `${input.name} (${input.access_level})` }, conn);
      return newId;
    });
    return { ...(await repo.findRole(id))!, holders: 0 };
  } catch (e) {
    throw isDuplicateName(e) ? nameTaken(input.name) : e;
  }
}

/** Renames or re-describes a role; a new access level moves everyone holding it in the same transaction. */
export async function updateRole(actor: AuthUser, id: number, input: RoleInput) {
  try {
    await withTransaction(async (conn) => {
      const before = await editable(id, conn);
      await repo.pinImplicitHolders(conn);
      const holders = await repo.countHolders(id, conn);
      if (before.access_level !== input.access_level) {
        if (holders > 0 && !sameStaffSide(before.access_level, input.access_level)) {
          throw new AppError("VALIDATION_ERROR", `${holders} ${holders === 1 ? "person has" : "people have"} this role, so it can't move between Administrator and the accounting levels`, {
            fieldErrors: { access_level: ["Not while people have this role"] },
          });
        }
        await repo.setHoldersPortalRole(id, LEVEL_TO_PORTAL_ROLE[input.access_level], conn);
      }
      await repo.updateRole(id, input, conn);
      const changed = [
        before.name !== input.name && `name ${before.name} → ${input.name}`,
        (before.description ?? null) !== input.description && "description",
        before.access_level !== input.access_level && `access ${before.access_level} → ${input.access_level} (${holders} people)`,
      ].filter(Boolean).join(", ");
      await recordAudit(actor, { action: "Role updated", entityType: "StaffRole", entityId: id, details: `${input.name}: ${changed || "no change"}` }, conn);
    });
  } catch (e) {
    throw isDuplicateName(e) ? nameTaken(input.name) : e;
  }
  return (await repo.listRoles()).find((r) => r.id === id)!;
}

export async function deleteRole(actor: AuthUser, id: number) {
  await withTransaction(async (conn) => {
    const role = await editable(id, conn);
    await repo.pinImplicitHolders(conn);
    const holders = await repo.countHolders(id, conn);
    if (holders > 0) {
      throw AppError.conflict(`${holders} ${holders === 1 ? "person has" : "people have"} this role. Give them another role first.`);
    }
    await repo.deleteRole(id, conn);
    await recordAudit(actor, { action: "Role deleted", entityType: "StaffRole", entityId: id, details: role.name }, conn);
  });
}
