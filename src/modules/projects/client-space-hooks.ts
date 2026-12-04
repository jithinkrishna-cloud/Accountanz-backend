import type { PoolConnection } from "mysql2/promise";
import type { AuthUser } from "../../types/auth.types.js";
import { logger } from "../../utils/logger.js";
import { recordAudit } from "../audit/audit.service.js";
import { archivePrimaryForClient, ensurePrimarySpace, syncPrimaryMembers } from "./client-spaces.js";
import { effectiveEntitlement } from "./entitlement.js";
import * as repo from "./project.repository.js";

/** InnoDB rolls back the whole transaction on a deadlock, so there is no savepoint left to return to. */
function isDeadlock(err: unknown) {
  const e = err as { code?: unknown; errno?: unknown } | null;
  return e?.code === "ER_LOCK_DEADLOCK" || e?.errno === 1213;
}

/**
 * Runs `work` under a savepoint so a Workspace failure never fails, or leaves partial rows in, the
 * caller's transaction. The failure is swallowed only once the savepoint rollback has succeeded; a
 * deadlock, or a failed rollback, means the caller's transaction is gone, so the error is rethrown.
 */
// Savepoint statements are not supported by the prepared-statement protocol, so they go through conn.query.
export async function guarded(actor: AuthUser, clientId: number, label: string, conn: PoolConnection, work: () => Promise<void>) {
  try {
    await conn.query("SAVEPOINT ws_hook");
    await work();
    await conn.query("RELEASE SAVEPOINT ws_hook");
  } catch (err) {
    if (isDeadlock(err)) {
      logger.error({ err, clientId, hook: label }, "Workspace hook deadlocked; transaction rolled back");
      throw err;
    }
    try {
      await conn.query("ROLLBACK TO SAVEPOINT ws_hook");
    } catch (rollbackErr) {
      logger.error({ err: rollbackErr, clientId, hook: label }, "Workspace hook rollback failed");
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err, clientId, hook: label }, "Workspace sync failed");
    try {
      await recordAudit(actor, { action: "Workspace sync failed", entityType: "Client", entityId: clientId, clientId, details: `${label}: ${message}`.slice(0, 500) }, conn);
    } catch (auditErr) {
      logger.error({ err: auditErr, clientId }, "Workspace sync failure audit could not be written");
    }
  }
}

export const onEngagementActivated = (actor: AuthUser, clientId: number, conn: PoolConnection) =>
  guarded(actor, clientId, "engagement activated", conn, async () => {
    await ensurePrimarySpace(actor, clientId, conn);
    await syncPrimaryMembers(actor, clientId, conn);
  });

export const onEngagementEnded = (actor: AuthUser, clientId: number, conn: PoolConnection) =>
  guarded(actor, clientId, "engagement ended", conn, () => archivePrimaryForClient(actor, clientId, conn));

/**
 * Call first in a transaction that inserts assignments, before the insert. The insert's foreign key takes a
 * shared lock on the client row and onClientTeamChanged later locks it exclusively; two concurrent assignments
 * each holding the shared lock would deadlock on that upgrade. Locking up front makes them queue instead.
 */
export const lockClientForTeamChange = (clientId: number, conn: PoolConnection) => repo.lockClient(clientId, conn);

/**
 * Any assignment change (one person or a whole group). A client with an active package but no primary
 * space gets one here, so assigning the team is enough to open the Workspace. Without an active package
 * nothing is created; an archived primary (engagement ended) is left archived, never restored.
 */
export const onClientTeamChanged = (actor: AuthUser, clientId: number, conn: PoolConnection) =>
  guarded(actor, clientId, "team changed", conn, async () => {
    // Serialises concurrent assignments on this client, so two of them can't both create the primary.
    await repo.lockClient(clientId, conn);
    // A locking read sees a space another transaction committed after ours began; a plain read may not.
    const primary = await repo.findPrimarySpaceLocking(clientId, conn);
    if (primary?.archived_at) return;
    if (!primary) {
      if (!(await effectiveEntitlement(clientId, conn))) return;
      await ensurePrimarySpace(actor, clientId, conn);
    }
    await syncPrimaryMembers(actor, clientId, conn);
  });
