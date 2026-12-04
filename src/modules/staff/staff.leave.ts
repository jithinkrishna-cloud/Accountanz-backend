import type { PoolConnection } from "mysql2/promise";
import { execute, pool, query, queryOne, withTransaction } from "../../database/connection.js";
import type { JobRunner } from "../../jobs/job-runner.js";
import type { AuthUser, PortalRole } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import { logger } from "../../utils/logger.js";
import { recordAudit } from "../audit/audit.service.js";
import { onClientTeamChanged } from "../projects/client-space-hooks.js";
import { assertCanTakeOver, handOverWork } from "./staff.handover.js";

export interface LeaveInput {
  start_date: string;
  end_date: string;
  cover_user_id: number;
  note?: string | null;
}

export interface LeaveView {
  id: number;
  user_id: number;
  start_date: string;
  end_date: string;
  cover_user_id: number;
  cover_name: string;
  note: string | null;
  /** scheduled: not started; covering: cover in place; ended: past; cancelled. */
  state: "scheduled" | "covering" | "ended" | "cancelled";
  created_at: string;
}

interface LeaveRow {
  id: number;
  user_id: number;
  start_date: string;
  end_date: string;
  cover_user_id: number;
  cover_name: string;
  note: string | null;
  applied_at: string | null;
  cancelled_at: string | null;
  created_by: number | null;
  created_at: string;
  is_past: number;
}

const LEAVE_SELECT = `
  SELECT l.id, l.user_id, DATE_FORMAT(l.start_date, '%Y-%m-%d') AS start_date, DATE_FORMAT(l.end_date, '%Y-%m-%d') AS end_date,
         l.cover_user_id, cu.full_name AS cover_name, l.note, l.applied_at, l.cancelled_at, l.created_by, l.created_at,
         (l.end_date < CURDATE()) AS is_past
    FROM staff_leaves l JOIN users cu ON cu.id = l.cover_user_id`;

const toView = (r: LeaveRow): LeaveView => ({
  id: r.id,
  user_id: r.user_id,
  start_date: r.start_date,
  end_date: r.end_date,
  cover_user_id: r.cover_user_id,
  cover_name: r.cover_name,
  note: r.note,
  state: r.cancelled_at ? "cancelled" : Number(r.is_past) ? "ended" : r.applied_at ? "covering" : "scheduled",
  created_at: String(r.created_at),
});

const field = (name: string, message: string) => new AppError("VALIDATION_ERROR", message, { fieldErrors: { [name]: [message] } });

export async function listLeave(userId: number): Promise<LeaveView[]> {
  const rows = await query<LeaveRow>(`${LEAVE_SELECT} WHERE l.user_id = ? ORDER BY l.start_date DESC LIMIT 50`, [userId]);
  return rows.map(toView);
}

/** Records leave with a cover person. Leave starting today (or earlier) puts the cover in place at once. */
export async function createLeave(actor: AuthUser, userId: number, input: LeaveInput): Promise<LeaveView> {
  const person = await queryOne<{ full_name: string; status: string; staff_type: string }>(
    `SELECT u.full_name, u.status, sp.staff_type FROM users u JOIN staff_profiles sp ON sp.user_id = u.id WHERE u.id = ?`,
    [userId],
  );
  if (!person) throw AppError.notFound("Person");
  if (person.staff_type !== "accountant" || person.status !== "active") throw AppError.conflict("Leave cover is for active accountants");
  if (input.end_date < input.start_date) throw field("end_date", "The last day can't be before the first day");
  const today = await queryOne<{ d: string }>(`SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS d`);
  if (input.end_date < today!.d) throw field("end_date", "This leave has already ended");
  const cover = await assertCanTakeOver(userId, input.cover_user_id, "cover_user_id");
  // The cover can't be away at the same time.
  const coverAway = await queryOne<{ id: number }>(
    `SELECT id FROM staff_leaves WHERE user_id = ? AND cancelled_at IS NULL AND start_date <= ? AND end_date >= ? LIMIT 1`,
    [input.cover_user_id, input.end_date, input.start_date],
  );
  if (coverAway) throw field("cover_user_id", `${cover.full_name} is on leave during these dates`);

  const id = await withTransaction(async (conn) => {
    const overlap = await queryOne<{ id: number }>(
      `SELECT id FROM staff_leaves WHERE user_id = ? AND cancelled_at IS NULL AND start_date <= ? AND end_date >= ? LIMIT 1 FOR UPDATE`,
      [userId, input.end_date, input.start_date],
      conn,
    );
    if (overlap) throw field("start_date", `${person.full_name} already has leave on some of these days`);
    const r = await execute(
      `INSERT INTO staff_leaves (user_id, start_date, end_date, cover_user_id, note, created_by) VALUES (?, ?, ?, ?, ?, ?)`,
      [userId, input.start_date, input.end_date, input.cover_user_id, input.note ?? null, actor.id],
      conn,
    );
    await recordAudit(
      actor,
      {
        action: "Leave recorded",
        entityType: "User",
        entityId: userId,
        details: `${person.full_name}: ${input.start_date} to ${input.end_date}, covered by ${cover.full_name}`,
      },
      conn,
    );
    if (input.start_date <= today!.d) await startCover(actor, r.insertId, conn);
    return r.insertId;
  });
  const row = await queryOne<LeaveRow>(`${LEAVE_SELECT} WHERE l.id = ?`, [id]);
  return toView(row!);
}

/** Gives the cover person dated access to each of the away person's client roles. Inside the caller's transaction. */
async function startCover(actor: AuthUser, leaveId: number, conn: PoolConnection) {
  const leave = await queryOne<LeaveRow & { person_name: string }>(
    `${LEAVE_SELECT.replace("FROM staff_leaves l", ", pu.full_name AS person_name FROM staff_leaves l JOIN users pu ON pu.id = l.user_id")}
      WHERE l.id = ? FOR UPDATE`,
    [leaveId],
    conn,
  );
  if (!leave || leave.applied_at || leave.cancelled_at || Number(leave.is_past)) return false;
  await handOverWork(actor, leave.user_id, leave.cover_user_id, conn, {
    until: leave.end_date,
    leaveId,
    reason: `${leave.person_name} on leave, covered by ${leave.cover_name}`,
  });
  await execute(`UPDATE staff_leaves SET applied_at = NOW() WHERE id = ?`, [leaveId], conn);
  return true;
}

/** Cancels leave (scheduled or in progress). Cover access granted for it ends today. */
export async function cancelLeave(actor: AuthUser, userId: number, leaveId: number): Promise<LeaveView> {
  await withTransaction(async (conn) => {
    const leave = await queryOne<{ id: number; cancelled_at: string | null; is_past: number }>(
      `SELECT id, cancelled_at, (end_date < CURDATE()) AS is_past FROM staff_leaves WHERE id = ? AND user_id = ? FOR UPDATE`,
      [leaveId, userId],
      conn,
    );
    if (!leave) throw AppError.notFound("Leave");
    if (leave.cancelled_at) return;
    if (Number(leave.is_past)) throw AppError.conflict("This leave has already ended");
    await cancelLeaveRow(actor, leaveId, conn);
    await recordAudit(actor, { action: "Leave cancelled", entityType: "User", entityId: userId, details: `Leave #${leaveId}` }, conn);
  });
  const row = await queryOne<LeaveRow>(`${LEAVE_SELECT} WHERE l.id = ?`, [leaveId]);
  return toView(row!);
}

async function cancelLeaveRow(actor: AuthUser, leaveId: number, conn: PoolConnection) {
  await execute(`UPDATE staff_leaves SET cancelled_at = NOW() WHERE id = ?`, [leaveId], conn);
  const covers = await query<{ id: number; client_id: number }>(
    `SELECT id, client_id FROM assignments WHERE cover_leave_id = ? AND status = 'active' FOR UPDATE`,
    [leaveId],
    conn,
  );
  for (const a of covers) {
    await execute(
      `UPDATE assignments SET status = 'ended',
         valid_to = CASE WHEN valid_from > CURDATE() THEN valid_from WHEN valid_to IS NULL OR valid_to > CURDATE() THEN CURDATE() ELSE valid_to END
       WHERE id = ?`,
      [a.id],
      conn,
    );
    await onClientTeamChanged(actor, a.client_id, conn);
  }
}

/** Someone leaving Accountanz: their unfinished leave no longer applies. Inside the caller's transaction. */
export async function cancelOpenLeaveFor(userId: number, conn: PoolConnection, actor?: AuthUser) {
  const open = await query<{ id: number }>(
    `SELECT id FROM staff_leaves WHERE user_id = ? AND cancelled_at IS NULL AND end_date >= CURDATE() FOR UPDATE`,
    [userId],
    conn,
  );
  for (const l of open) {
    if (actor) await cancelLeaveRow(actor, l.id, conn);
    else await execute(`UPDATE staff_leaves SET cancelled_at = NOW() WHERE id = ?`, [l.id], conn);
  }
}

/** Starts cover for leave whose first day has come. Each leave in its own transaction, so one failure can't block others. */
export async function startDueCover(): Promise<number> {
  const due = await query<{ id: number; created_by: number | null }>(
    `SELECT id, created_by FROM staff_leaves
      WHERE applied_at IS NULL AND cancelled_at IS NULL AND start_date <= CURDATE() AND end_date >= CURDATE()
      ORDER BY start_date LIMIT 100`,
  );
  let started = 0;
  for (const l of due) {
    try {
      const actor = await leaveActor(l.created_by);
      if (await withTransaction((conn) => startCover(actor, l.id, conn))) started++;
    } catch (err) {
      logger.error({ err, leaveId: l.id }, "Couldn't start leave cover");
    }
  }
  return started;
}

/** Cover started by the job is recorded as done by the admin who recorded the leave. */
async function leaveActor(createdBy: number | null): Promise<AuthUser> {
  const u = createdBy
    ? await queryOne<{ id: number; email: string; full_name: string; portal_role: PortalRole }>(
        `SELECT id, email, full_name, portal_role FROM users WHERE id = ?`,
        [createdBy],
        pool,
      )
    : null;
  if (u) return { id: u.id, email: u.email, fullName: u.full_name, role: u.portal_role };
  const admin = await queryOne<{ id: number; email: string; full_name: string; portal_role: PortalRole }>(
    `SELECT id, email, full_name, portal_role FROM users WHERE portal_role = 'super_admin' AND status = 'active' ORDER BY id LIMIT 1`,
  );
  if (!admin) throw new Error("No admin to record leave cover as");
  return { id: admin.id, email: admin.email, fullName: admin.full_name, role: admin.portal_role };
}

export function registerStaffJobs(runner: JobRunner) {
  runner.recurring("staff.leave-cover", {
    everySeconds: 3600,
    firstDelaySeconds: 60,
    run: async () => ({ started: await startDueCover() }),
  });
}

/** Someone leaving who was covering for others: the person taking over their work takes over the cover too. */
export async function moveCoverDuty(fromUserId: number, toUserId: number, conn: PoolConnection) {
  await execute(
    `UPDATE staff_leaves SET cover_user_id = ? WHERE cover_user_id = ? AND cancelled_at IS NULL AND end_date >= CURDATE() AND user_id <> ?`,
    [toUserId, fromUserId, toUserId],
    conn,
  );
}
