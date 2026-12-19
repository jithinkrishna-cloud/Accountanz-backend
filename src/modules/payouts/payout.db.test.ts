import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AuthUser } from "../../types/auth.types.js";

// Requesting a payout notifies every real admin in the dev database; keep that out of the test.
vi.mock("../notifications/notification.service.js", () => ({ notifyPayoutRequested: vi.fn(), notifyPayoutDecided: vi.fn() }));

const { AppError } = await import("../../utils/app-error.js");
const { pool, execute, query, queryOne } = await import("../../database/connection.js");
const repo = await import("./payout.repository.js");
const earnings = await import("./earnings.service.js");
const admin = await import("./payout.service.js");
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
  async function makeAccountant(o: { rate?: number | null; verified?: boolean; bank?: string | null; type?: "accountant" | "employee" } = {}) {
    const id = (await execute(`INSERT INTO users (email, full_name, portal_role, status) VALUES (?, ?, 'bookkeeper', 'active')`, [`${tag}-${++seq}@example.test`, `${tag} ${seq}`])).insertId;
    await execute(`INSERT INTO staff_profiles (user_id, staff_type, hourly_rate, verification_status, bank_account_number) VALUES (?, ?, ?, ?, ?)`, [
      id,
      o.type ?? "accountant",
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
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toBeInstanceOf(AppError);
    expect(lost.reason).toMatchObject({ status: 409, message: "You already have a request open" });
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

  it("an approved payout still counts as an open request", async () => {
    const u = await makeAccountant();
    await logTask(u, 240);
    const p = await earnings.requestPayout(actorOf(u));
    await execute(`UPDATE accountant_payouts SET status = 'approved' WHERE id = ?`, [p.id]);
    await logTask(u, 240, yesterday);
    expect((await earnings.getMyEarnings(u)).eligibility).toEqual({ can_request: false, reason: "You already have a request open" });
    await expect(earnings.requestPayout(actorOf(u))).rejects.toMatchObject({ status: 409 });
  });

  it("employees are not counted as accountants and can't request", async () => {
    const e = await makeAccountant({ type: "employee" });
    const a = await makeAccountant();
    await logTask(e, 400);
    await logSpace(e, 100);
    await logTask(a, 60);
    const all = await repo.unpaidTime(null, "2026-12-01", today);
    expect(all.some((r) => r.user_id === e)).toBe(false);
    expect(all.find((r) => r.user_id === a)?.minutes).toBe(60);
    await expect(earnings.getMyEarnings(e)).rejects.toMatchObject({ status: 403 });
    await expect(earnings.requestPayout(actorOf(e))).rejects.toMatchObject({ status: 403 });
  });

  describe("admin review", () => {
    const adminActor = () => actorOf(userIds[0]!);
    const statusOf = async (id: number) => (await queryOne<{ status: string; amount: number; decided_by: number | null; rejected_reason: string | null; paid_date: string | null }>(`SELECT status, amount, decided_by, rejected_reason, paid_date FROM accountant_payouts WHERE id = ?`, [id]))!;

    it("approve keeps the requested amount even after a rate change", async () => {
      const u = await makeAccountant();
      await logTask(u, 240);
      const p = await earnings.requestPayout(actorOf(u));
      await execute(`UPDATE staff_profiles SET hourly_rate = 700 WHERE user_id = ?`, [u]);
      await admin.approve(adminActor(), p.id);
      const row = await statusOf(p.id);
      expect(row.status).toBe("approved");
      expect(Number(row.amount)).toBe(2400);
      expect(row.decided_by).toBe(userIds[0]);
      await expect(admin.approve(adminActor(), p.id)).rejects.toMatchObject({ status: 409 });
    });

    it("mark paid needs approval first", async () => {
      const u = await makeAccountant();
      await logTask(u, 240);
      const p = await earnings.requestPayout(actorOf(u));
      await expect(admin.markPaid(adminActor(), p.id, "UTR1")).rejects.toMatchObject({ status: 409 });
      await admin.approve(adminActor(), p.id);
      await admin.markPaid(adminActor(), p.id, "UTR1");
      const row = await statusOf(p.id);
      expect(row.status).toBe("paid");
      expect(String(row.paid_date).slice(0, 10)).toBe(today);
      expect((await admin.getPayouts()).summary.paid_this_month).toBeGreaterThanOrEqual(2400);
    });

    it("reject works on requested and approved, and unlocks the time", async () => {
      for (const approveFirst of [false, true]) {
        const u = await makeAccountant();
        await logTask(u, 240);
        await logSpace(u, 60);
        const p = await earnings.requestPayout(actorOf(u));
        if (approveFirst) await admin.approve(adminActor(), p.id);
        await admin.reject(adminActor(), p.id, "Hours look wrong");
        expect(await statusOf(p.id)).toMatchObject({ status: "rejected", rejected_reason: "Hours look wrong" });
        expect((await stamps(u)).every((r) => r.payout_id === null)).toBe(true);
        await expect(admin.reject(adminActor(), p.id, "Again")).rejects.toMatchObject({ status: 409 });
      }
      const u = await makeAccountant();
      await logTask(u, 240);
      const p = await earnings.requestPayout(actorOf(u));
      await admin.approve(adminActor(), p.id);
      await admin.markPaid(adminActor(), p.id, null);
      await expect(admin.reject(adminActor(), p.id, "Too late")).rejects.toMatchObject({ status: 409 });
    });

    it("an old monthly payout can't be rejected, so its pre-start time stays settled", async () => {
      const u = await makeAccountant();
      const per = "2020-01";
      const id = (await execute(`INSERT INTO accountant_payouts (user_id, period, minutes, hourly_rate, amount, status) VALUES (?, ?, 120, 600, 1200, 'approved')`, [u, per])).insertId;
      await logTask(u, 120, `${per}-15`);
      await execute(`UPDATE work_logs SET payout_id = ? WHERE user_id = ?`, [id, u]);
      await expect(admin.reject(adminActor(), id, "No")).rejects.toMatchObject({ status: 409, message: "Old monthly payouts can only be marked paid" });
      expect((await statusOf(id)).status).toBe("approved");
      expect((await stamps(u)).every((r) => r.payout_id === id)).toBe(true);
    });

    it("minimum change is used straight away", async () => {
      const u = await makeAccountant();
      await logTask(u, 60);
      const before = (await admin.getPayouts()).minimum;
      try {
        await admin.setMinimum(adminActor(), 5000);
        expect((await earnings.getMyEarnings(u)).eligibility.reason).toBe("₹4,400 more to go");
        expect((await admin.getPayouts()).minimum).toBe(5000);
      } finally {
        await admin.setMinimum(adminActor(), before);
        await execute(`DELETE FROM audit_logs WHERE actor_id = ? AND action = 'Payout minimum changed'`, [userIds[0]]);
      }
    });

    it("balances list every active accountant", async () => {
      const a = await makeAccountant();
      const b = await makeAccountant({ rate: null });
      const c = await makeAccountant();
      await logTask(a, 240);
      await logTask(b, 60);
      const r = await admin.getPayouts();
      const mine = r.balances.filter((x) => [a, b, c].includes(x.user_id));
      expect(mine.map((x) => x.user_id)).toEqual([a, b, c]);
      expect(mine[0]).toMatchObject({ unpaid_minutes: 240, unpaid_amount: 2400, eligibility: { can_request: true, reason: null } });
      expect(mine[1]).toMatchObject({ unpaid_minutes: 60, unpaid_amount: 0, eligibility: { reason: "No hourly rate set" } });
      expect(mine[2]).toMatchObject({ unpaid_minutes: 0, unpaid_amount: 0, eligibility: { reason: "₹2,000 more to go" } });
    });
  });
});
