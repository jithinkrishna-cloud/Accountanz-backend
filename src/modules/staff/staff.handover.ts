import type { PoolConnection } from "mysql2/promise";
import { execute, query, queryOne, type Param } from "../../database/connection.js";
import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import { humanize } from "../../utils/format.js";
import { recordAudit } from "../audit/audit.service.js";
import { onClientTeamChanged } from "../projects/client-space-hooks.js";
import { mirrorTask } from "../project-items/item.sources.js";

/** Work still with the person: tasks to do (not yet submitted) and submissions waiting for their review. */
const OPEN_TASK_STATUSES = ["todo", "in_progress", "returned"] as const;

export interface HandoverResult {
  assignments: number;
  tasks: number[];
  reviews: number;
}

export interface WorkCounts {
  assignments: number;
  tasks: number;
  reviews: number;
}

/** What a person still holds: active client roles (current or scheduled), open tasks and pending reviews. */
export async function workHeldBy(userId: number, db?: PoolConnection): Promise<WorkCounts> {
  const row = await queryOne<WorkCounts>(
    `SELECT (SELECT COUNT(*) FROM assignments WHERE user_id = ? AND status = 'active') AS assignments,
            (SELECT COUNT(*) FROM tasks WHERE assignee_id = ? AND status IN (${OPEN_TASK_STATUSES.map(() => "?").join(",")})) AS tasks,
            (SELECT COUNT(*) FROM tasks WHERE reviewer_id = ? AND status = 'submitted') AS reviews`,
    [userId, userId, ...OPEN_TASK_STATUSES, userId],
    db,
  );
  return { assignments: Number(row?.assignments ?? 0), tasks: Number(row?.tasks ?? 0), reviews: Number(row?.reviews ?? 0) };
}

/** The person taking over must be an active, verified accountant other than the one handing over. */
export async function assertCanTakeOver(fromUserId: number, toUserId: number, field: string, db?: PoolConnection) {
  if (toUserId === fromUserId) throw new AppError("VALIDATION_ERROR", "Choose someone else", { fieldErrors: { [field]: ["Choose someone else"] } });
  const to = await queryOne<{ full_name: string; verification_status: string }>(
    `SELECT u.full_name, sp.verification_status FROM users u JOIN staff_profiles sp ON sp.user_id = u.id
      WHERE u.id = ? AND u.status = 'active' AND sp.staff_type = 'accountant'`,
    [toUserId],
    db,
  );
  if (!to) throw new AppError("VALIDATION_ERROR", "Choose an active accountant", { fieldErrors: { [field]: ["Choose an active accountant"] } });
  if (to.verification_status !== "verified") {
    const msg = `${to.full_name} isn't verified yet`;
    throw new AppError("VALIDATION_ERROR", msg, { fieldErrors: { [field]: [msg] } });
  }
  return to;
}

interface HandoverOptions {
  /**
   * Leave cover: the cover person's assignments run until this date; the away person keeps theirs and their tasks.
   * Omitted (departure): the person's assignments end and are replaced, and all open tasks and reviews move.
   */
  until?: string;
  /** The leave this cover belongs to (marks the cover assignments). */
  leaveId?: number;
  reason: string;
}

/**
 * Hands one person's client roles and open work to another, inside the caller's transaction. The caller has checked
 * the receiver with assertCanTakeOver. Returns the moved task ids so the caller can notify after commit.
 */
export async function handOverWork(actor: AuthUser, fromUserId: number, toUserId: number, conn: PoolConnection, opts: HandoverOptions): Promise<HandoverResult> {
  const cover = opts.until !== undefined;
  const assignments = await query<{ id: number; client_id: number; team_role: string; valid_from: string; valid_to: string | null }>(
    `SELECT id, client_id, team_role, DATE_FORMAT(valid_from, '%Y-%m-%d') AS valid_from, DATE_FORMAT(valid_to, '%Y-%m-%d') AS valid_to
       FROM assignments
      WHERE user_id = ? AND status = 'active'
        ${cover ? "AND valid_from <= ? AND (valid_to IS NULL OR valid_to >= CURDATE())" : ""}
        FOR UPDATE`,
    // During leave, only roles live at some point in the leave need covering (not ones starting after it).
    [fromUserId, ...(cover ? [opts.until!] : [])],
    conn,
  );

  const touchedClients = new Set<number>();
  let handed = 0;
  for (const a of assignments) {
    const existing = await queryOne<{ id: number }>(
      `SELECT id FROM assignments WHERE client_id = ? AND user_id = ? AND team_role = ? AND status = 'active' LIMIT 1`,
      [a.client_id, toUserId, a.team_role],
      conn,
    );
    let receiverId = existing?.id ?? null;
    if (!receiverId) {
      const validTo = cover ? opts.until! : a.valid_to;
      const r = await execute(
        `INSERT INTO assignments (client_id, user_id, team_role, valid_from, valid_to, status, cover_leave_id)
         VALUES (?, ?, ?, GREATEST(CURDATE(), ?), ?, 'active', ?)`,
        [a.client_id, toUserId, a.team_role, a.valid_from, validTo, opts.leaveId ?? null] as Param[],
        conn,
      );
      receiverId = r.insertId;
      handed++;
      await recordAudit(
        actor,
        {
          action: cover ? "Leave cover started" : "Assignment handed over",
          entityType: "Assignment",
          entityId: receiverId,
          clientId: a.client_id,
          details: `${humanize(a.team_role)} · ${opts.reason}${cover ? ` until ${opts.until}` : `; replaces #${a.id}`}`,
        },
        conn,
      );
    }
    if (!cover) {
      // Departure: the old role ends and points at whoever now holds it.
      await execute(
        `UPDATE assignments
            SET status = 'ended',
                valid_to = CASE WHEN valid_from > CURDATE() THEN valid_from
                                WHEN valid_to IS NULL OR valid_to > CURDATE() THEN CURDATE() ELSE valid_to END,
                replaced_by_assignment_id = ?
          WHERE id = ?`,
        [receiverId, a.id],
        conn,
      );
      await recordAudit(actor, { action: "Assignment ended", entityType: "Assignment", entityId: a.id, clientId: a.client_id, details: `${humanize(a.team_role)} · ${opts.reason}; replaced by #${receiverId}` }, conn);
    }
    touchedClients.add(a.client_id);
  }

  for (const clientId of touchedClients) await onClientTeamChanged(actor, clientId, conn);

  // Leave: tasks keep their owner; the cover works on them through isCovering (task permissions) and the cover
  // assignments. Departure: open tasks and waiting reviews move to the new owner.
  if (cover) return { assignments: handed, tasks: [], reviews: 0 };

  const statusList = OPEN_TASK_STATUSES.map(() => "?").join(",");
  const tasks = await query<{ id: number }>(
    `SELECT id FROM tasks WHERE assignee_id = ? AND status IN (${statusList}) FOR UPDATE`,
    [fromUserId, ...OPEN_TASK_STATUSES],
    conn,
  );
  if (tasks.length) {
    await execute(`UPDATE tasks SET assignee_id = ? WHERE id IN (${tasks.map(() => "?").join(",")})`, [toUserId, ...tasks.map((t) => t.id)], conn);
    for (const t of tasks) await mirrorTask(t.id, conn);
  }
  const reviews = await execute(`UPDATE tasks SET reviewer_id = ? WHERE reviewer_id = ? AND status = 'submitted'`, [toUserId, fromUserId], conn);

  if (tasks.length || reviews.affectedRows) {
    await recordAudit(
      actor,
      {
        action: "Work handed over",
        entityType: "User",
        entityId: fromUserId,
        details: `${tasks.length} task(s), ${reviews.affectedRows} review(s) to user #${toUserId} · ${opts.reason}`,
      },
      conn,
    );
  }
  return { assignments: handed, tasks: tasks.map((t) => t.id), reviews: reviews.affectedRows };
}

