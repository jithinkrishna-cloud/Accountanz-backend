import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execute, query } from "../../database/connection.js";
import { getPayoutSettings, getSettings } from "../settings/settings.repository.js";
import { BACKFILL_SQL } from "./payout.backfill.js";

/** Migration 065: old monthly payouts are linked to their time, and the payout settings have their defaults. Run with RUN_DB_TESTS=1. */
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("payout requests migration (real DB)", () => {
  const tag = `zz-mig-${Date.now()}`;
  let user = 0;
  let clientId = 0;
  let taskId = 0;
  let payoutId = 0;
  let spaceId = 0;
  const ids = { octLog: 0, decLog: 0, octItemLog: 0, decItemLog: 0 };

  beforeAll(async () => {
    user = (await execute(`INSERT INTO users (email, full_name, portal_role, status) VALUES (?, ?, 'bookkeeper', 'active')`, [`${tag}@example.test`, tag])).insertId;
    clientId = (await execute(`INSERT INTO clients (legal_name, status) VALUES (?, 'active')`, [tag])).insertId;
    taskId = (await execute(`INSERT INTO tasks (client_id, period, title, checklist, assignee_id, status) VALUES (?, '2026-10', 'Books', '[]', ?, 'in_progress')`, [clientId, user])).insertId;
    payoutId = (await execute(`INSERT INTO accountant_payouts (user_id, period, minutes, hourly_rate, amount, status) VALUES (?, '2026-10', 120, 600, 1200, 'paid')`, [user])).insertId;
    const log = async (on: string) => (await execute(`INSERT INTO work_logs (task_id, user_id, minutes, logged_on) VALUES (?, ?, 60, ?)`, [taskId, user, on])).insertId;
    ids.octLog = await log("2026-10-05");
    ids.decLog = await log("2026-12-05");
    spaceId = (await execute(`INSERT INTO project_spaces (space_key, name, template, client_id) VALUES ('ZZMG', ?, 'kanban', ?)`, [tag, clientId])).insertId;
    const status = (await execute(`INSERT INTO project_statuses (space_id, name, category, position) VALUES (?, 'To do', 'todo', 0)`, [spaceId])).insertId;
    const item = (await execute(`INSERT INTO project_items (space_id, number, title, status_id) VALUES (?, 1, 'Set up', ?)`, [spaceId, status])).insertId;
    const itemLog = async (on: string) => (await execute(`INSERT INTO project_item_worklogs (item_id, user_id, minutes, work_date) VALUES (?, ?, 30, ?)`, [item, user, on])).insertId;
    ids.octItemLog = await itemLog("2026-10-12");
    ids.decItemLog = await itemLog("2026-12-12");
  });

  afterAll(async () => {
    await execute(`DELETE FROM project_spaces WHERE id = ?`, [spaceId]); // items and their work logs cascade
    await execute(`DELETE FROM clients WHERE id = ?`, [clientId]); // tasks and work logs cascade
    await execute(`DELETE FROM accountant_payouts WHERE user_id = ?`, [user]);
    await execute(`DELETE FROM audit_logs WHERE actor_id = ?`, [user]).catch(() => undefined);
    await execute(`DELETE FROM users WHERE id = ?`, [user]);
  });

  it("links settled months to their payout and leaves later time open", async () => {
    for (const sql of BACKFILL_SQL) await execute(sql);
    const [logs] = await query<{ o: number | null; d: number | null }>(
      `SELECT (SELECT payout_id FROM work_logs WHERE id = ?) AS o, (SELECT payout_id FROM work_logs WHERE id = ?) AS d`,
      [ids.octLog, ids.decLog],
    );
    expect(logs.o).toBe(payoutId);
    expect(logs.d).toBeNull();
    const [items] = await query<{ o: number | null; d: number | null }>(
      `SELECT (SELECT payout_id FROM project_item_worklogs WHERE id = ?) AS o, (SELECT payout_id FROM project_item_worklogs WHERE id = ?) AS d`,
      [ids.octItemLog, ids.decItemLog],
    );
    expect(items.o).toBe(payoutId);
    expect(items.d).toBeNull();
  });

  it("reads the payout settings with their defaults", async () => {
    await getSettings(); // makes sure the settings row exists
    const [row] = await query<{ payout_minimum_amount: string; payout_start_date: string }>(
      `SELECT payout_minimum_amount, DATE_FORMAT(payout_start_date, '%Y-%m-%d') AS payout_start_date FROM app_settings WHERE id = 1`,
    );
    expect(Number(row.payout_minimum_amount)).toBe(2000);
    expect(row.payout_start_date).toBe("2026-12-01");
    expect(await getPayoutSettings()).toEqual({ minimum: 2000, start_date: "2026-12-01" });
  });
});
