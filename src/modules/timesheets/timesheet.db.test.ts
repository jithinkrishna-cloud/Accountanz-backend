import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Sign-in is replaced by headers naming the user and role, so the test can act as different people on the real routes.
vi.mock("../../middleware/authenticate.js", () => ({
  authenticate: (req: { get: (h: string) => string | undefined; user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { id: Number(req.get("x-test-user")), email: "", fullName: "Test", role: req.get("x-test-role") ?? "bookkeeper" };
    next();
  },
}));

const { pool, execute, query } = await import("../../database/connection.js");
const { createApp } = await import("../../app.js");
const { todayIst } = await import("./timesheet.guard.js");

/**
 * Timesheets against a real database: adding, changing and deleting your own time, the payout lock, the 24-hour day
 * limit, who can see whose week, and effort by client from tasks and workspace items. Run with RUN_DB_TESTS=1.
 */
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("timesheets (real DB)", () => {
  const tag = `zz-ts-${Date.now()}`;
  const today = todayIst();
  const period = today.slice(0, 7);
  let me = 0;
  let other = 0;
  let admin = 0;
  let clientId = 0;
  let taskId = 0;
  let server: Server;
  let base = "";

  const call = (as: number, path: string, init: { method?: string; body?: unknown; role?: string } = {}) =>
    fetch(`${base}/api${path}`, {
      method: init.method ?? "GET",
      headers: { "x-test-user": String(as), "x-test-role": init.role ?? "bookkeeper", "content-type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  const myWeek = async () => (await (await call(me, "/team/timesheet/week")).json()) as { total: number; rows: { key: string; entries: { id: number; minutes: number; locked: boolean }[] }[]; editable: boolean };
  const add = (minutes: number, on = today, as = me) => call(as, "/team/timesheet/entries", { method: "POST", body: { task_id: taskId, minutes, logged_on: on, note: "Work" } });

  beforeAll(async () => {
    const user = async (role: string, n: string) =>
      (await execute(`INSERT INTO users (email, full_name, portal_role, status) VALUES (?, ?, ?, 'active')`, [`${tag}-${n}@example.test`, `${tag} ${n}`, role])).insertId;
    me = await user("bookkeeper", "me");
    other = await user("bookkeeper", "other");
    admin = await user("super_admin", "admin");
    clientId = (await execute(`INSERT INTO clients (legal_name, status) VALUES (?, 'active')`, [tag])).insertId;
    taskId = (await execute(`INSERT INTO tasks (client_id, period, title, checklist, assignee_id, status) VALUES (?, ?, 'Bank reconciliation', '[]', ?, 'in_progress')`, [clientId, period, me])).insertId;
    server = createApp().listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server?.close();
    await execute(`DELETE FROM accountant_payouts WHERE user_id IN (?, ?)`, [me, other]);
    await execute(`DELETE FROM project_spaces WHERE space_key = 'ZZTS'`);
    await execute(`DELETE FROM clients WHERE id = ?`, [clientId]); // tasks and work logs cascade
    await execute(`DELETE FROM audit_logs WHERE actor_id IN (?, ?, ?)`, [me, other, admin]).catch(() => undefined);
    await execute(`DELETE FROM users WHERE email LIKE ?`, [`${tag}%`]);
    await pool.end();
  });

  it("adds time to your own task and shows it on your week", async () => {
    expect((await add(90)).status).toBe(204);
    const w = await myWeek();
    expect(w.editable).toBe(true);
    expect(w.total).toBe(90);
    expect(w.rows.map((r) => r.key)).toEqual([`task-${taskId}`]);
  });

  it("refuses time on a task that isn't yours, in the future, or past 24 hours in a day", async () => {
    expect((await add(30, today, other)).status).toBe(403);
    const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    expect((await add(30, tomorrow)).status).toBe(400);
    for (let i = 0; i < 2; i++) expect((await add(660)).status).toBe(204); // 90 + 1320 = 1410 minutes
    const over = await add(60);
    expect(over.status).toBe(400);
    expect(JSON.stringify(await over.json())).toContain("24 hours");
  });

  it("lets only the owner change or delete an entry", async () => {
    const [entry] = (await myWeek()).rows[0]!.entries;
    expect((await call(other, `/team/timesheet/entries/${entry!.id}`, { method: "PATCH", body: { minutes: 5 } })).status).toBe(404);
    expect((await call(other, `/team/timesheet/entries/${entry!.id}`, { method: "DELETE" })).status).toBe(404);
    expect((await call(me, `/team/timesheet/entries/${entry!.id}`, { method: "PATCH", body: { minutes: 45 } })).status).toBe(204);
    const all = (await myWeek()).rows[0]!.entries;
    expect(all.find((e) => e.id === entry!.id)!.minutes).toBe(45);
    // Keep one small entry for the lock test.
    for (const e of all.filter((x) => x.id !== entry!.id)) expect((await call(me, `/team/timesheet/entries/${e.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await myWeek()).total).toBe(45);
  });

  it("locks the month once the payout is approved", async () => {
    await execute(`INSERT INTO accountant_payouts (user_id, period, minutes, hourly_rate, amount, status) VALUES (?, ?, 45, 100, 75, 'approved')`, [me, period]);
    const [entry] = (await myWeek()).rows[0]!.entries;
    expect(entry!.locked).toBe(true);
    expect((await add(15)).status).toBe(409);
    expect((await call(me, `/team/timesheet/entries/${entry!.id}`, { method: "PATCH", body: { minutes: 50 } })).status).toBe(409);
    expect((await call(me, `/team/timesheet/entries/${entry!.id}`, { method: "DELETE" })).status).toBe(409);
    await execute(`DELETE FROM accountant_payouts WHERE user_id = ?`, [me]);
  });

  it("shows a week only to its owner, and to admins read-only", async () => {
    expect((await call(other, `/team/timesheet/week?user_id=${me}`)).status).toBe(403);
    const asAdmin = (await (await call(admin, `/admin/timesheets/week?user_id=${me}`, { role: "super_admin" })).json()) as { total: number; editable: boolean };
    expect(asAdmin.total).toBe(45);
    expect(asAdmin.editable).toBe(false);
    expect((await call(me, `/admin/timesheets/week?user_id=${me}`)).status).toBe(403); // accountants can't use the admin API
  });

  it("adds up effort per client from tasks and workspace items", async () => {
    const space = (await execute(`INSERT INTO project_spaces (space_key, name, template, client_id) VALUES ('ZZTS', ?, 'kanban', ?)`, [tag, clientId])).insertId;
    const status = (await execute(`INSERT INTO project_statuses (space_id, name, category, position) VALUES (?, 'To do', 'todo', 0)`, [space])).insertId;
    const item = (await execute(`INSERT INTO project_items (space_id, number, title, status_id) VALUES (?, 1, 'Set up', ?)`, [space, status])).insertId;
    await execute(`INSERT INTO project_item_worklogs (item_id, user_id, minutes, work_date) VALUES (?, ?, 30, ?)`, [item, other, today]);

    const r = (await (await call(admin, `/admin/timesheets/effort?from=${today}&to=${today}&client_id=${clientId}`, { role: "super_admin" })).json()) as {
      total: number;
      clients: { client_id: number; total: number; people: { user_id: number; task_minutes: number; workspace_minutes: number }[] }[];
    };
    expect(r.total).toBe(75);
    expect(r.clients).toHaveLength(1);
    expect(r.clients[0]!.people).toEqual([
      expect.objectContaining({ user_id: me, task_minutes: 45, workspace_minutes: 0 }),
      expect.objectContaining({ user_id: other, task_minutes: 0, workspace_minutes: 30 }),
    ]);
    const rows = await query<{ n: number }>(`SELECT COUNT(*) AS n FROM audit_logs WHERE actor_id = ? AND action IN ('Time entry changed', 'Time entry deleted')`, [me]);
    expect(Number(rows[0]!.n)).toBeGreaterThanOrEqual(2);
  });
});
