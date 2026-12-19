import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AuthUser } from "../../types/auth.types.js";

// Requesting a payout notifies every real admin in the dev database; keep that out of the test.
vi.mock("../notifications/notification.service.js", () => ({ notifyPayoutRequested: vi.fn() }));

const { pool, execute, query, queryOne } = await import("../../database/connection.js");
const earnings = await import("./earnings.service.js");
const { todayIst } = await import("../timesheets/timesheet.guard.js");

/**
 * Accountant payout requests against a real database: the unpaid balance from the start date, the minimum, stamping
 * and locking time on request, one open request at a time, back-dated time, withdrawing, and the eligibility blockers.
 * Run with RUN_DB_TESTS=1.
 */
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("accountant payout requests (real DB)", () => {
  const tag = `zz-po-${Date.now()}`;
  const today = todayIst();
  const yesterday = new Date(new Date(`${today}T00:00:00Z`).getTime() - 86_400_000).toISOString().slice(0, 10);
  const userIds: number[] = [];
  let clientId = 0;
  let taskId = 0;
  let itemId = 0;
  let seq = 0;

  const actorOf = (id: number) => ({ id, email: `${tag}-${id}@example.test`, fullName: "Fixture", role: "bookkeeper" }) as AuthUser;

  /** A fresh accountant at rate 600, verified, with bank details, unless overridden. */
  async function makeAccountant(o: { rate?: number | null; verified?: boolean; bank?: string | null } = {}) {
    const id = (await execute(`INSERT INTO users (email, full_name, portal_role, status) VALUES (?, ?, 'bookkeeper', 'active')`, [`${tag}-${++seq}@example.test`, `${tag} ${seq}`])).insertId;
    await execute(`INSERT INTO staff_profiles (user_id, staff_type, hourly_rate, verification_status, bank_account_number) VALUES (?, 'accountant', ?, ?, ?)`, [
      id,
      o.rate === undefined ? 600 : o.rate,
      o.verified === false ? "pending" : "verified",
      o.bank === undefined ? "000012345678" : o.bank,
    ]);
    userIds.push(id);
    return id;
  }
  const logTask = (user: number, minutes: number, on = today) =>
    execute(`INSERT INTO work_logs (task_id, user_id, minutes, note, logged_on) VALUES (?, ?, ?, 'Work', ?)`, [taskId, user, minutes, on]);
  const logSpace = (user: number, minutes: number, on = today) =>
    execute(`INSERT INTO project_item_worklogs (item_id, user_id, minutes, work_date) VALUES (?, ?, ?, ?)`, [itemId, user, minutes, on]);
  const stamps = async (user: number) => [
    ...(await query<{ payout_id: number | null }>(`SELECT payout_id FROM work_logs WHERE user_id = ?`, [user])),
    ...(await query<{ payout_id: number | null }>(`SELECT payout_id FROM project_item_worklogs WHERE user_id = ?`, [user])),
  ];

  beforeAll(async () => {
    clientId = (await execute(`INSERT INTO clients (legal_name, status) VALUES (?, 'active')`, [tag])).insertId;
    taskId = (await execute(`INSERT INTO tasks (client_id, period, title, checklist, status) VALUES (?, ?, 'Books', '[]', 'in_progress')`, [clientId, today.slice(0, 7)])).insertId;
    const space = (await execute(`INSERT INTO project_spaces (space_key, name, template, client_id) VALUES ('ZZPO', ?, 'kanban', ?)`, [tag, clientId])).insertId;
    const status = (await execute(`INSERT INTO project_statuses (space_id, name, category, position) VALUES (?, 'To do', 'todo', 0)`, [space])).insertId;
    itemId = (await execute(`INSERT INTO project_items (space_id, number, title, status_id) VALUES (?, 1, 'Set up', ?)`, [space, status])).insertId;
  });

  afterAll(async () => {
    if (userIds.length) {
      const inIds = `(${userIds.map(() => "?").join(", ")})`;
      await execute(`DELETE FROM accountant_payouts WHERE user_id IN ${inIds}`, userIds);
      await execute(`DELETE FROM audit_logs WHERE actor_id IN ${inIds}`, userIds).catch(() => undefined);
      await execute(`DELETE FROM notifications WHERE user_id IN ${inIds}`, userIds).catch(() => undefined);
      await execute(`DELETE FROM staff_profiles WHERE user_id IN ${inIds}`, userIds);
    }
    await execute(`DELETE FROM project_spaces WHERE space_key = 'ZZPO' AND name = ?`, [tag]);
    await execute(`DELETE FROM clients WHERE id = ?`, [clientId]); // tasks and work logs cascade
    await execute(`DELETE FROM users WHERE email LIKE ?`, [`${tag}%`]);
    await pool.end();
  });

  it("balance counts unpaid task and workspace time from the start date", async () => {
    const u = await makeAccountant();
    await logTask(u, 90);
    await logSpace(u, 30, yesterday);
    await logTask(u, 60, "2026-11-15"); // before the start date
    const e = await earnings.getMyEarnings(u);
    expect(e).toMatchObject({ unpaid_minutes: 120, unpaid_amount: 1200, hourly_rate: 600, paid_total: 0 });
  });

  it("can't request below the minimum", async () => {
    const u = await makeAccountant();
    await logTask(u, 120);
    expect((await earnings.getMyEarnings(u)).eligibility).toEqual({ can_request: false, reason: "₹800 more to go" });
    await expect(earnings.requestPayout(actorOf(u))).rejects.toMatchObject({ status: 409 });
  });

  it("a request stamps the time and locks it", async () => {
    const u = await makeAccountant();
    await logTask(u, 150);
    await logSpace(u, 90, yesterday);
    const p = await earnings.requestPayout(actorOf(u));
    expect(p).toMatchObject({ status: "requested", amount: 2400, minutes: 240, covers_to: today });
    const rows = await stamps(u);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.payout_id === p.id)).toBe(true);
    const e = await earnings.getMyEarnings(u);
    expect(e.unpaid_minutes).toBe(0);
    expect(e.unpaid_amount).toBe(0);
    expect(e.history.map((h) => h.id)).toEqual([p.id]);
  });

  it("only one request at a time", async () => {
    const u = await makeAccountant();
    await logTask(u, 240);
    const results = await Promise.allSettled([earnings.requestPayout(actorOf(u)), earnings.requestPayout(actorOf(u))]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const open = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM accountant_payouts WHERE user_id = ? AND status = 'requested'`, [u]);
    expect(Number(open!.n)).toBe(1);
  });

  it("back-dated time after a request goes to the next balance", async () => {
    const u = await makeAccountant();
    await logTask(u, 240);
    await earnings.requestPayout(actorOf(u));
    await logTask(u, 60, yesterday);
    const e = await earnings.getMyEarnings(u);
    expect(e).toMatchObject({ unpaid_minutes: 60, unpaid_amount: 600 });
    expect(e.eligibility.reason).toBe("You already have a request open");
  });

  it("withdraw unlocks the time", async () => {
    const u = await makeAccountant();
    await logTask(u, 240);
    const p = await earnings.requestPayout(actorOf(u));
    await expect(earnings.withdrawRequest(actorOf(await makeAccountant()), p.id)).rejects.toMatchObject({ status: 404 });
    await earnings.withdrawRequest(actorOf(u), p.id);
    expect((await queryOne<{ status: string }>(`SELECT status FROM accountant_payouts WHERE id = ?`, [p.id]))!.status).toBe("withdrawn");
    expect((await stamps(u)).every((r) => r.payout_id === null)).toBe(true);
    const e = await earnings.getMyEarnings(u);
    expect(e).toMatchObject({ unpaid_minutes: 240, unpaid_amount: 2400 });
    expect(e.eligibility.can_request).toBe(true);
    await expect(earnings.withdrawRequest(actorOf(u), p.id)).rejects.toMatchObject({ status: 409 });
  });

  it("blocked without verification, rate or bank details", async () => {
    const cases: [Awaited<ReturnType<typeof makeAccountant>>, string][] = [
      [await makeAccountant({ verified: false }), "Not verified yet"],
      [await makeAccountant({ rate: null }), "No hourly rate set"],
      [await makeAccountant({ bank: null }), "Add your bank details in your profile"],
    ];
    for (const [u, reason] of cases) {
      await logTask(u, 400);
      expect((await earnings.getMyEarnings(u)).eligibility).toEqual({ can_request: false, reason });
      await expect(earnings.requestPayout(actorOf(u))).rejects.toMatchObject({ status: 409 });
      expect((await stamps(u)).every((r) => r.payout_id === null)).toBe(true);
    }
  });
});
