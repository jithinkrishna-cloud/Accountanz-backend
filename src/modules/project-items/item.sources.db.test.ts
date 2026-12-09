import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthUser } from "../../types/auth.types.js";

const { pool, execute, query, queryOne, withTransaction } = await import("../../database/connection.js");
const { generateTasks, updateChecklist, updateTask } = await import("../tasks/task.service.js");
const { decideReview } = await import("../reviews/review.service.js");
const { generateForClient, fileFiling } = await import("../compliance/compliance.service.js");
const { ensurePrimarySpace } = await import("../projects/client-spaces.js");
const { resolveSpace } = await import("../projects/project-access.js");
const { createItem, deleteItem, getItem, moveItem, updateItem } = await import("./item.service.js");
const { reconcileClient, spaceLanes } = await import("./item.sources.js");
const { createItemSchema } = await import("./item.validation.js");

/**
 * Accounting tasks and compliance filings on the client's Workspace board, against a real database. Generates tasks
 * for 2040 (a month no real data uses) and deletes everything it made. Run with RUN_DB_TESTS=1.
 */
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("workspace links to tasks and filings (real DB)", () => {
  const tag = `zz-wslink-${Date.now()}`;
  const P = "2040-01";
  const CLOSED = "2040-02";
  const users: Record<"admin" | "booker" | "manager" | "outsider", AuthUser> = {} as never;
  let clientId = 0;
  let engagementId = 0;
  let serviceId = 0;
  let templateId = 0;
  let spaceKey = "";
  let spaceId = 0;

  const space = (who: keyof typeof users) => resolveSpace(users[who], spaceKey);
  const itemFor = (col: "source_task_id" | "source_filing_id", id: number) =>
    queryOne<{ id: number; number: number; status_id: number; resolved_at: string | null; assignee_id: number | null; due_date: string | null }>(
      `SELECT id, number, status_id, resolved_at, assignee_id, due_date FROM project_items WHERE ${col} = ?`,
      [id],
    );
  const lanes = async () => (await spaceLanes(spaceId)).lanes;
  const taskStatus = async (id: number) => (await queryOne<{ s: string }>(`SELECT status AS s FROM tasks WHERE id = ?`, [id]))!.s;
  const clientTasks = (period: string) => query<{ id: number; status: string }>(`SELECT id, status FROM tasks WHERE client_id = ? AND period = ? ORDER BY id`, [clientId, period]);
  const teamFilings = () => query<{ id: number }>(`SELECT id FROM compliance_filings WHERE client_id = ? AND handled_by = 'team' AND status IN ('upcoming','in_progress','waiting_client')`, [clientId]);
  const linkedCount = async () => Number((await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM project_items WHERE space_id = ? AND (source_task_id IS NOT NULL OR source_filing_id IS NOT NULL)`, [spaceId]))!.n);

  beforeAll(async () => {
    const mk = async (key: keyof typeof users, role: string, staff: boolean) => {
      const email = `${tag}-${key}@example.invalid`;
      const id = (await execute(`INSERT INTO users (email, full_name, password_hash, portal_role, status) VALUES (?, ?, 'x', ?, 'active')`, [email, `${key} ${tag}`, role])).insertId;
      if (staff) await execute(`INSERT INTO staff_profiles (user_id, staff_type, verification_status) VALUES (?, 'accountant', 'verified')`, [id]);
      users[key] = { id, email, fullName: `${key} ${tag}`, role: role as AuthUser["role"] };
    };
    await mk("admin", "super_admin", false);
    await mk("booker", "bookkeeper", true);
    await mk("manager", "finance_manager", true);
    await mk("outsider", "bookkeeper", true);

    clientId = (await execute(`INSERT INTO clients (legal_name, status, business_type, state, gst_filing_frequency) VALUES (?, 'active', 'private_limited', 'Kerala', 'monthly')`, [tag])).insertId;
    await execute(`INSERT INTO company_tax_details (client_id, gstin_status) VALUES (?, 'registered')`, [clientId]);
    const pkg = (await queryOne<{ id: number }>(`SELECT id FROM packages ORDER BY id LIMIT 1`))!.id;
    engagementId = (await execute(`INSERT INTO engagements (client_id, package_id, status, start_date) VALUES (?, ?, 'active', '2026-01-01')`, [clientId, pkg])).insertId;
    // Our own service and monthly template, plus GST returns (so GST filings are the team's).
    serviceId = (await execute(`INSERT INTO services (code, name) VALUES (?, ?)`, [tag.slice(-20), `${tag} bookkeeping`])).insertId;
    templateId = (await execute(`INSERT INTO task_templates (service_id, name, recurrence, due_day_of_period) VALUES (?, ?, 'monthly', 10)`, [serviceId, `${tag} monthly`])).insertId;
    await execute(`INSERT INTO task_template_items (template_id, title, checklist, client_visible, sort_order) VALUES (?, 'Bank reconciliation', '["Match the statement"]', 1, 1)`, [templateId]);
    const gst = (await queryOne<{ id: number }>(`SELECT id FROM services WHERE code = 'GST-R'`))!.id;
    await execute(`INSERT INTO engagement_services (engagement_id, service_id) VALUES (?, ?), (?, ?)`, [engagementId, serviceId, engagementId, gst]);
    await execute(
      `INSERT INTO assignments (client_id, user_id, team_role, valid_from, status) VALUES (?, ?, 'bookkeeper', CURDATE() - INTERVAL 30 DAY, 'active'), (?, ?, 'finance_manager', CURDATE() - INTERVAL 30 DAY, 'active')`,
      [clientId, users.booker.id, clientId, users.manager.id],
    );
    spaceId = await withTransaction(async (conn) => (await ensurePrimarySpace(users.admin, clientId, conn)).spaceId);
    spaceKey = (await queryOne<{ k: string }>(`SELECT space_key AS k FROM project_spaces WHERE id = ?`, [spaceId]))!.k;
    for (const u of [users.booker, users.manager]) await execute(`INSERT INTO project_space_members (space_id, user_id, role, source) VALUES (?, ?, 'member', 'client_team')`, [spaceId, u.id]);
  });

  afterAll(async () => {
    const ids = Object.values(users).map((u) => u.id);
    const marks = ids.map(() => "?").join(",");
    const tasks = await query<{ id: number }>(`SELECT id FROM tasks WHERE period IN (?, ?) OR client_id = ?`, [P, CLOSED, clientId]);
    if (tasks.length) await execute(`DELETE FROM workflow_events WHERE module = 'task' AND record_id IN (${tasks.map(() => "?").join(",")})`, tasks.map((t) => t.id));
    await execute(`DELETE FROM project_spaces WHERE client_id = ?`, [clientId]);
    await execute(`DELETE FROM tasks WHERE period IN (?, ?) OR client_id = ?`, [P, CLOSED, clientId]);
    await execute(`DELETE FROM engagements WHERE client_id = ?`, [clientId]);
    await execute(`DELETE FROM task_templates WHERE id = ?`, [templateId]);
    await execute(`DELETE FROM services WHERE id = ?`, [serviceId]);
    await execute(`DELETE FROM audit_logs WHERE client_id = ? OR actor_id IN (${marks})`, [clientId, ...ids]);
    await execute(`DELETE FROM notifications WHERE client_id = ?`, [clientId]).catch(() => undefined);
    await execute(`DELETE FROM clients WHERE id = ?`, [clientId]);
    await execute(`DELETE FROM users WHERE id IN (${marks})`, ids);
    await pool.end();
  });

  it("links each generated task and each team filing to one board item; running again adds none", async () => {
    await generateTasks(users.admin, P);
    const tasks = await clientTasks(P);
    expect(tasks.length).toBe(1);
    const item = await itemFor("source_task_id", tasks[0]!.id);
    expect(item).toMatchObject({ assignee_id: users.booker.id, due_date: `${P}-10` });
    expect(item!.status_id).toBe((await lanes()).todo.id);

    await generateForClient(clientId);
    const filings = await teamFilings();
    expect(filings.length).toBeGreaterThan(0);
    for (const f of filings) expect(await itemFor("source_filing_id", f.id)).not.toBeNull();
    // Filings the client files themselves stay off the internal board.
    const clientFiled = await query<{ id: number }>(`SELECT id FROM compliance_filings WHERE client_id = ? AND handled_by = 'client'`, [clientId]);
    for (const f of clientFiled) expect(await itemFor("source_filing_id", f.id)).toBeNull();

    const before = await linkedCount();
    await generateTasks(users.admin, P);
    await generateForClient(clientId);
    await reconcileClient(clientId);
    expect(await linkedCount()).toBe(before);
    // The database refuses a second item for the same task, whatever the app does.
    await expect(execute(`INSERT INTO project_items (space_id, number, title, status_id, source_task_id) VALUES (?, 99999, 'dup', ?, ?)`, [spaceId, item!.status_id, tasks[0]!.id])).rejects.toMatchObject({ code: "ER_DUP_ENTRY" });
  });

  it("adds no tasks or items for a closed month", async () => {
    await execute(`INSERT INTO period_closings (client_id, period, status, closed_at) VALUES (?, ?, 'closed', UTC_TIMESTAMP())`, [clientId, CLOSED]);
    const before = await linkedCount();
    await generateTasks(users.admin, CLOSED);
    expect(await clientTasks(CLOSED)).toHaveLength(0);
    expect(await linkedCount()).toBe(before);
  });

  it("follows the task through review, and moving the card never approves it", async () => {
    const taskId = (await clientTasks(P))[0]!.id;
    const l = await lanes();
    const card = async () => (await itemFor("source_task_id", taskId))!;
    const n = (await card()).number;

    // Only the assignee starts work; dragging the card is the same action.
    await expect(moveItem(users.manager, await space("manager"), n, { status_id: l.doing.id })).rejects.toMatchObject({ status: 403 });
    await moveItem(users.booker, await space("booker"), n, { status_id: l.doing.id });
    expect(await taskStatus(taskId)).toBe("in_progress");

    // Submitting needs the checklist done: the board can't skip it.
    await expect(moveItem(users.booker, await space("booker"), n, { status_id: l.review.id })).rejects.toMatchObject({ status: 400 });
    await updateChecklist(users.booker, taskId, [true]);
    await moveItem(users.booker, await space("booker"), n, { status_id: l.review.id });
    expect(await taskStatus(taskId)).toBe("submitted");
    expect((await card()).status_id).toBe(l.review.id);

    // Done is the reviewer's decision, not a drag.
    await expect(moveItem(users.manager, await space("manager"), n, { status_id: l.done.id })).rejects.toMatchObject({ status: 409 });
    await expect(updateItem(users.admin, await space("admin"), n, { status_id: l.done.id })).rejects.toMatchObject({ status: 409 });
    expect(await taskStatus(taskId)).toBe("submitted");

    await decideReview(users.manager, taskId, { decision: "returned", comments: "Recheck the closing balance" });
    expect((await card()).status_id).toBe(l.doing.id);
    await moveItem(users.booker, await space("booker"), n, { status_id: l.review.id });
    await decideReview(users.manager, taskId, { decision: "approved", comments: null });
    const done = await card();
    expect(done.status_id).toBe(l.done.id);
    expect(done.resolved_at).not.toBeNull();
  });

  it("mirrors task edits, and keeps task-owned fields read-only on the board", async () => {
    const t = await withTransaction(async (conn) => {
      const id = (await execute(
        `INSERT INTO tasks (client_id, engagement_id, period, title, checklist, assignee_id, reviewer_id, status, due_date, creation_source) VALUES (?, ?, ?, 'Payroll processing', '[{"text":"Run payroll","done":false}]', ?, ?, 'todo', ?, 'manual')`,
        [clientId, engagementId, P, users.booker.id, users.manager.id, `${P}-20`],
        conn,
      )).insertId;
      return id;
    });
    await reconcileClient(clientId); // backfill: open work with no item gets one
    const n = (await itemFor("source_task_id", t))!.number;
    await updateTask(users.manager, t, { due_date: `${P}-25`, priority: "urgent" });
    const item = await getItem(await space("admin"), n);
    expect(item).toMatchObject({ due_date: `${P}-25`, priority: "highest", source: { kind: "task", id: t, reviewer_name: users.manager.fullName } });
    await expect(updateItem(users.admin, await space("admin"), n, { title: "Renamed" })).rejects.toMatchObject({ status: 400 });
    await expect(deleteItem(users.admin, await space("admin"), n)).rejects.toMatchObject({ status: 409 });
  });

  it("lets the board start a filing but only the filing marks it filed", async () => {
    const f = (await teamFilings())[0]!;
    const l = await lanes();
    const n = (await itemFor("source_filing_id", f.id))!.number;
    const itemId = (await itemFor("source_filing_id", f.id))!.id;
    const statusLog = () =>
      query<{ actor_id: number | null; action: string; new_value: string }>(`SELECT actor_id, action, new_value FROM project_item_activity WHERE item_id = ? AND field = 'status' ORDER BY id`, [itemId]);
    await moveItem(users.booker, await space("booker"), n, { status_id: l.doing.id });
    expect((await queryOne<{ s: string }>(`SELECT status AS s FROM compliance_filings WHERE id = ?`, [f.id]))!.s).toBe("in_progress");
    // The drag is in History under the person who made it, once, not as a change "from the filing".
    expect(await statusLog()).toEqual([{ actor_id: users.booker.id, action: "updated", new_value: l.doing.name }]);

    await expect(moveItem(users.booker, await space("booker"), n, { status_id: l.done.id })).rejects.toMatchObject({ status: 409 });
    expect((await queryOne<{ s: string }>(`SELECT status AS s FROM compliance_filings WHERE id = ?`, [f.id]))!.s).toBe("in_progress");

    const today = new Date().toISOString().slice(0, 10);
    // Still the filing's rules: no proof and no reason, no "filed".
    await expect(fileFiling(users.booker, f.id, { acknowledgement_no: "AA3204401234567", filed_on: today, notes: null, proof_pending_reason: null })).rejects.toMatchObject({ status: 400 });
    await fileFiling(users.booker, f.id, { acknowledgement_no: "AA3204401234567", filed_on: today, notes: null, proof_pending_reason: "Portal receipt not downloaded yet" });
    expect((await itemFor("source_filing_id", f.id))!.status_id).toBe(l.done.id);
    // Filing it happened on the filing, so the card's move to Done is the system's.
    expect((await statusLog()).at(-1)).toEqual({ actor_id: null, action: "synced", new_value: l.done.name });
  });

  it("keeps the board to the client's team", async () => {
    await expect(space("outsider")).rejects.toMatchObject({ status: 404 });
  });

  it("still handles ordinary manual items", async () => {
    const s = await space("admin");
    const created = await createItem(users.admin, s, createItemSchema.parse({ title: "Prepare onboarding checklist" }));
    expect(created).toMatchObject({ source_task_id: null, source_filing_id: null, source: null });
    await moveItem(users.admin, s, created.number, { status_id: (await lanes()).done.id });
    expect((await getItem(s, created.number)).resolved_at).not.toBeNull();
    await updateItem(users.admin, s, created.number, { title: "Onboarding checklist" });
    await deleteItem(users.admin, s, created.number);
  });
});
