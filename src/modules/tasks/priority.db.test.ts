import { afterAll, beforeAll, describe, expect, it } from "vitest";

const { pool, execute, query } = await import("../../database/connection.js");
const { listTasks } = await import("./task.repository.js");
const { taskListQuerySchema } = await import("./task.validation.js");
const { setRequestPriority } = await import("../documents/document.service.js");

/**
 * The four-level priority against a real database: the Priority today and Yet to start views, priority ordering and
 * filtering, and who may re-prioritise a client request. Creates its own client and users and deletes them.
 * Run with RUN_DB_TESTS=1.
 */
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("task and request priority (real DB)", () => {
  const tag = `zz-prio-${Date.now()}`;
  let clientId = 0;
  let outsider = 0;
  const admin = { id: 0, email: "", fullName: "Admin", role: "super_admin" as const };
  const task: Record<string, number> = {};

  const list = (extra: Record<string, unknown> = {}) =>
    listTasks(taskListQuerySchema.parse({ pageSize: 50, ...extra }), { scopeSql: "t.client_id = ?", scopeParams: [clientId] });

  beforeAll(async () => {
    admin.id = (await execute(`INSERT INTO users (email, full_name, portal_role, status) VALUES (?, 'Admin', 'super_admin', 'active')`, [`${tag}-admin@example.test`])).insertId;
    admin.email = `${tag}-admin@example.test`;
    clientId = (await execute(`INSERT INTO clients (legal_name, status) VALUES (?, 'active')`, [tag])).insertId;
    outsider = (await execute(`INSERT INTO users (email, full_name, portal_role, status) VALUES (?, 'Outsider', 'bookkeeper', 'active')`, [`${tag}@example.test`])).insertId;
    const add = async (key: string, status: string, priority: string, dueSql: string) => {
      task[key] = (
        await execute(
          `INSERT INTO tasks (client_id, period, title, checklist, status, priority, due_date) VALUES (?, '2026-12', ?, '[]', ?, ?, ${dueSql})`,
          [clientId, key, status, priority],
        )
      ).insertId;
    };
    await add("urgentToday", "in_progress", "urgent", "CURDATE()");
    await add("highLate", "todo", "high", "CURDATE() - INTERVAL 3 DAY");
    await add("highTomorrow", "todo", "high", "CURDATE() + INTERVAL 1 DAY");
    await add("mediumToday", "returned", "medium", "CURDATE()");
    await add("urgentDone", "approved", "urgent", "CURDATE()");
    await add("lowTodo", "todo", "low", "CURDATE() - INTERVAL 10 DAY"); // due first, but Low
  });

  afterAll(async () => {
    // Audit rows first: deleting the client or the admin blanks their links, and the rows could no longer be found.
    await execute(`DELETE FROM audit_logs WHERE client_id = ? OR actor_id = ?`, [clientId, admin.id]);
    await execute(`DELETE FROM clients WHERE id = ?`, [clientId]); // tasks and requests cascade
    await execute(`DELETE FROM users WHERE email LIKE ?`, [`${tag}%`]);
    await pool.end();
  });

  const titles = (r: { items: { title: string }[] }) => r.items.map((t) => t.title).sort();

  it("Priority today holds open High and Urgent tasks due today or earlier", async () => {
    const r = await list({ view: "priority_today" });
    expect(titles(r)).toEqual(["highLate", "urgentToday"]);
    expect(r.counts.priority_today).toBe(2);
  });

  it("Yet to start holds only tasks nobody has started", async () => {
    const r = await list({ view: "not_started" });
    expect(titles(r)).toEqual(["highLate", "highTomorrow", "lowTodo"]);
    expect(r.counts.not_started).toBe(3);
  });

  it("filters by priority, and within a stage sorts by priority before due date", async () => {
    expect(titles(await list({ priority: "high" }))).toEqual(["highLate", "highTomorrow"]);
    const todo = await list({ view: "not_started" });
    expect(todo.items.map((t) => t.title)).toEqual(["highLate", "highTomorrow", "lowTodo"]);
  });

  it("lets staff with access re-prioritise an open request, and nobody else", async () => {
    const open = (await execute(`INSERT INTO document_requests (client_id, description) VALUES (?, 'Bank statement')`, [clientId])).insertId;
    const [row] = await query<{ priority: string }>(`SELECT priority FROM document_requests WHERE id = ?`, [open]);
    expect(row.priority).toBe("medium"); // the default

    expect((await setRequestPriority(admin, open, { priority: "urgent" })).priority).toBe("urgent");
    await expect(setRequestPriority({ ...admin, id: outsider, role: "bookkeeper" }, open, { priority: "low" })).rejects.toMatchObject({ status: 404 });

    const done = (await execute(`INSERT INTO document_requests (client_id, description, status) VALUES (?, 'Old bill', 'fulfilled')`, [clientId])).insertId;
    await expect(setRequestPriority(admin, done, { priority: "high" })).rejects.toMatchObject({ status: 409 });
    await expect(setRequestPriority(admin, 999_999_999, { priority: "high" })).rejects.toMatchObject({ status: 404 });
  });
});
