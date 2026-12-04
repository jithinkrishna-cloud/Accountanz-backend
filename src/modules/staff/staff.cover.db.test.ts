import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthUser } from "../../types/auth.types.js";

const { pool, execute, query, queryOne } = await import("../../database/connection.js");
const { updateStaff } = await import("./staff.service.js");
const { createLeave, cancelLeave, startDueCover } = await import("./staff.leave.js");
const { addQualification, verifyQualification } = await import("./staff.qualifications.js");
const { startTask, listTasksForStaff } = await import("../tasks/task.service.js");
const { taskListQuerySchema } = await import("../tasks/task.validation.js");
const { getTeam } = await import("../client-portal/client-portal.service.js");

/**
 * Leave cover, departure handover and verified qualifications against a real database. Creates its own tagged
 * users, clients, assignments and tasks and deletes them. Run with RUN_DB_TESTS=1.
 */
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("staff cover and handover (real DB)", () => {
  const tag = `zz-cover-${Date.now()}`;
  let admin: AuthUser;
  const users: Record<"away" | "cover" | "leaver" | "heir", AuthUser> = {} as never;
  let clientA = 0;
  let clientB = 0;
  const today = async () => (await queryOne<{ d: string }>(`SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS d`))!.d;
  const inDays = async (n: number) => (await queryOne<{ d: string }>(`SELECT DATE_FORMAT(CURDATE() + INTERVAL ? DAY, '%Y-%m-%d') AS d`, [n]))!.d;

  async function accountant(key: keyof typeof users) {
    const email = `${tag}-${key}@example.invalid`;
    const id = (await execute(`INSERT INTO users (email, full_name, portal_role, status) VALUES (?, ?, 'bookkeeper', 'active')`, [email, `${tag} ${key}`])).insertId;
    await execute(`INSERT INTO staff_profiles (user_id, staff_type, verification_status) VALUES (?, 'accountant', 'verified')`, [id]);
    users[key] = { id, email, fullName: `${tag} ${key}`, role: "bookkeeper" };
  }
  const assign = (clientId: number, userId: number, role = "bookkeeper") =>
    execute(`INSERT INTO assignments (client_id, user_id, team_role, valid_from, status) VALUES (?, ?, ?, CURDATE() - INTERVAL 30 DAY, 'active')`, [clientId, userId, role]);
  const task = async (clientId: number, assignee: number, reviewer: number | null, status = "todo") =>
    (
      await execute(
        `INSERT INTO tasks (client_id, period, title, checklist, assignee_id, reviewer_id, status, due_date) VALUES (?, DATE_FORMAT(CURDATE(), '%Y-%m'), ?, '[]', ?, ?, ?, CURDATE() + INTERVAL 2 DAY)`,
        [clientId, `${tag} task`, assignee, reviewer, status],
      )
    ).insertId;
  const taskOwner = async (id: number) => (await queryOne<{ assignee_id: number; reviewer_id: number | null }>(`SELECT assignee_id, reviewer_id FROM tasks WHERE id = ?`, [id]))!;

  beforeAll(async () => {
    const a = await queryOne<{ id: number; email: string; full_name: string }>(`SELECT id, email, full_name FROM users WHERE portal_role = 'super_admin' AND status = 'active' ORDER BY id LIMIT 1`);
    admin = { id: a!.id, email: a!.email, fullName: a!.full_name, role: "super_admin" };
    for (const k of ["away", "cover", "leaver", "heir"] as const) await accountant(k);
    clientA = (await execute(`INSERT INTO clients (legal_name, status) VALUES (?, 'active')`, [`${tag}-A`])).insertId;
    clientB = (await execute(`INSERT INTO clients (legal_name, status) VALUES (?, 'active')`, [`${tag}-B`])).insertId;
  });

  afterAll(async () => {
    const ids = Object.values(users).map((u) => u.id);
    await execute(`DELETE FROM tasks WHERE client_id IN (?, ?)`, [clientA, clientB]);
    await execute(`DELETE FROM assignments WHERE client_id IN (?, ?)`, [clientA, clientB]);
    await execute(`DELETE FROM staff_leaves WHERE user_id IN (${ids.map(() => "?").join(",")})`, ids);
    await execute(`DELETE FROM audit_logs WHERE client_id IN (?, ?) OR (entity_type = 'User' AND entity_id IN (${ids.map(() => "?").join(",")}))`, [clientA, clientB, ...ids.map(String)]);
    await execute(`DELETE FROM clients WHERE id IN (?, ?)`, [clientA, clientB]);
    await execute(`DELETE FROM users WHERE id IN (${ids.map(() => "?").join(",")})`, ids);
    await pool.end();
  });

  it("leave cover gives the cover access and lets them work the away person's tasks, which keep their owner", async () => {
    await assign(clientA, users.away.id);
    const t = await task(clientA, users.away.id, users.heir.id);

    // Before leave, the cover can't touch it.
    await expect(startTask(users.cover, t)).rejects.toMatchObject({ status: 403 });

    const leave = await createLeave(admin, users.away.id, { start_date: await today(), end_date: await inDays(3), cover_user_id: users.cover.id });
    expect(leave.state).toBe("covering");

    const coverRole = await queryOne<{ valid_to: string; cover_leave_id: number }>(
      `SELECT DATE_FORMAT(valid_to, '%Y-%m-%d') AS valid_to, cover_leave_id FROM assignments WHERE client_id = ? AND user_id = ? AND status = 'active'`,
      [clientA, users.cover.id],
    );
    expect(coverRole).toEqual({ valid_to: await inDays(3), cover_leave_id: leave.id });

    const mine = await listTasksForStaff(users.cover, taskListQuerySchema.parse({}));
    expect(mine.items.map((i) => i.id)).toContain(t);

    await startTask(users.cover, t);
    expect((await taskOwner(t)).assignee_id).toBe(users.away.id); // ownership unchanged

    // Cancelling ends the cover's access and permission.
    await cancelLeave(admin, users.away.id, leave.id);
    const after = await query(`SELECT id FROM assignments WHERE client_id = ? AND user_id = ? AND status = 'active'`, [clientA, users.cover.id]);
    expect(after).toHaveLength(0);
    await expect(startTask(users.cover, t)).rejects.toMatchObject({ status: 403 });
  });

  it("future leave starts its cover on the first day (job)", async () => {
    const leave = await createLeave(admin, users.away.id, { start_date: await inDays(5), end_date: await inDays(6), cover_user_id: users.cover.id });
    expect(leave.state).toBe("scheduled");
    await startDueCover();
    expect((await queryOne<{ applied_at: string | null }>(`SELECT applied_at FROM staff_leaves WHERE id = ?`, [leave.id]))!.applied_at).toBeNull();
    await execute(`UPDATE staff_leaves SET start_date = CURDATE() WHERE id = ?`, [leave.id]);
    await startDueCover();
    expect((await queryOne<{ applied_at: string | null }>(`SELECT applied_at FROM staff_leaves WHERE id = ?`, [leave.id]))!.applied_at).not.toBeNull();
    await cancelLeave(admin, users.away.id, leave.id);
  });

  it("someone can't leave with clients or open work unless someone takes it over", async () => {
    await assign(clientB, users.leaver.id);
    await assign(clientB, users.leaver.id, "finance_manager");
    const open = await task(clientB, users.leaver.id, users.away.id);
    const toReview = await task(clientB, users.away.id, users.leaver.id, "submitted");

    await expect(updateStaff(admin, users.leaver.id, { status: "disabled" })).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("Choose who takes over"),
    });

    await updateStaff(admin, users.leaver.id, { status: "disabled", handover_to: users.heir.id });

    const leaverActive = await query(`SELECT id FROM assignments WHERE user_id = ? AND status = 'active'`, [users.leaver.id]);
    expect(leaverActive).toHaveLength(0);
    const heirRoles = await query<{ team_role: string }>(`SELECT team_role FROM assignments WHERE client_id = ? AND user_id = ? AND status = 'active' ORDER BY team_role`, [clientB, users.heir.id]);
    expect(heirRoles.map((r) => r.team_role)).toEqual(["bookkeeper", "finance_manager"]);
    const ended = await query<{ replaced_by_assignment_id: number | null }>(`SELECT replaced_by_assignment_id FROM assignments WHERE user_id = ? AND client_id = ?`, [users.leaver.id, clientB]);
    expect(ended.every((a) => a.replaced_by_assignment_id != null)).toBe(true);
    expect((await taskOwner(open)).assignee_id).toBe(users.heir.id);
    expect((await taskOwner(toReview)).reviewer_id).toBe(users.heir.id);
  });

  it("clients see only verified qualifications", async () => {
    await assign(clientB, users.cover.id);
    const ca = await addQualification(users.cover, { title: "Chartered Accountant (CA)", issued_by: "ICAI", membership_no: "123456", year_obtained: 2018 });
    await addQualification(users.cover, { title: "B.Com", issued_by: null, membership_no: null, year_obtained: 2014 });
    await verifyQualification(admin, ca.id, { decision: "verified", note: null });

    const team = await getTeam({ clientId: clientB } as never);
    const member = team.find((m) => m.user_id === users.cover.id)!;
    expect(member.qualifications.map((q) => q.title)).toEqual(["Chartered Accountant (CA)"]);
    await execute(`DELETE FROM staff_qualifications WHERE user_id = ?`, [users.cover.id]);
  });
});
