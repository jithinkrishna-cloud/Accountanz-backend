import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** Emails are faked; it records what "left" and can refuse (a provider outage). */
const transport = vi.hoisted(() => ({ sent: [] as { to: string; subject: string; key?: string }[], accept: true }));
vi.mock("../../utils/mail-transport.js", () => ({
  providerDedupes: () => false,
  transmit: vi.fn(async (m: { to: string | string[]; subject: string; idempotencyKey?: string }) => {
    if (!transport.accept) return { sent: false };
    transport.sent.push({ to: String(m.to), subject: m.subject, key: m.idempotencyKey });
    return { sent: true, id: `fake-${transport.sent.length}` };
  }),
}));
/** Run jobs are recorded, not queued: the dev server's runner shares this database and must not pick these up. */
const queued = vi.hoisted(() => [] as string[]);
vi.mock("../../jobs/job.repository.js", async (orig) => ({
  ...(await orig<typeof import("../../jobs/job.repository.js")>()),
  enqueue: vi.fn(async (key: string) => (queued.push(key), true)),
  runSoon: vi.fn(async () => true),
}));

const { pool, execute, query, queryOne } = await import("../../database/connection.js");
const svc = await import("./workflow.service.js");
const { processEvents, executeRun, runDateRules } = await import("./workflow.engine.js");
const { submitTask, updateTask } = await import("../tasks/task.service.js");
const { createRequest } = await import("../documents/document.service.js");

/**
 * Workflow rules against a real database: events become runs once, a rolled-back change triggers nothing, recipients
 * are checked when the rule runs, retries never repeat a finished action, field updates are compare-and-set and
 * audited as the rule, and date rules run once per record per due date. Run with RUN_DB_TESTS=1.
 */
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("workflow rules (real DB)", () => {
  const tag = `zz-wf-${Date.now()}`;
  type Actor = { id: number; email: string; fullName: string; role: "super_admin" | "bookkeeper" | "finance_manager" };
  const person = async (name: string, role: string, status = "active"): Promise<Actor> => {
    const email = `${tag}-${name.toLowerCase().replace(/\W+/g, "-")}@example.test`;
    const id = (await execute(`INSERT INTO users (email, full_name, portal_role, status) VALUES (?, ?, ?, ?)`, [email, name, role, status])).insertId;
    return { id, email, fullName: name, role: role as Actor["role"] };
  };
  let admin: Actor, keeper: Actor, fm: Actor, outsider: Actor, gone: Actor;
  let clientId = 0;
  const ruleIds: number[] = [];

  beforeAll(async () => {
    // The dev server's events job waits while these tests own the outbox.
    await execute(`UPDATE jobs SET run_at = UTC_TIMESTAMP(3) + INTERVAL 1 HOUR WHERE job_key IN ('workflow-events', 'workflow-dates')`);
    admin = await person("Asha Admin", "super_admin");
    keeper = await person("Bala Bookkeeper", "bookkeeper");
    fm = await person("Farah Finance", "finance_manager");
    outsider = await person("Omar Outsider", "bookkeeper");
    gone = await person("Gita Gone", "bookkeeper", "disabled");
    clientId = (await execute(`INSERT INTO clients (legal_name, status) VALUES (?, 'active')`, [tag])).insertId;
    for (const [u, role] of [[keeper, "bookkeeper"], [fm, "finance_manager"], [gone, "bookkeeper"]] as const) {
      await execute(`INSERT INTO assignments (client_id, user_id, team_role, valid_from, status) VALUES (?, ?, ?, CURDATE() - INTERVAL 30 DAY, 'active')`, [clientId, u.id, role]);
    }
  });

  afterAll(async () => {
    await execute(`UPDATE jobs SET run_at = UTC_TIMESTAMP(3) WHERE job_key IN ('workflow-events', 'workflow-dates')`);
    if (ruleIds.length) await execute(`DELETE FROM workflow_rules WHERE id IN (${ruleIds.join(",")})`); // runs, actions, versions cascade
    await execute(`DELETE FROM workflow_events WHERE client_id = ?`, [clientId]);
    await execute(`DELETE FROM email_deliveries WHERE recipient LIKE ?`, [`${tag}%`]);
    await execute(`DELETE FROM audit_logs WHERE client_id = ? OR actor_id IN (?, ?, ?, ?) OR (entity_type = 'WorkflowRule' AND entity_id IN (${ruleIds.join(",") || "0"}))`, [clientId, admin.id, keeper.id, fm.id, outsider.id]);
    await execute(`DELETE FROM clients WHERE id = ?`, [clientId]); // tasks, requests, assignments cascade
    await execute(`DELETE FROM users WHERE email LIKE ?`, [`${tag}%`]);
    await pool.end();
  });

  beforeEach(() => {
    transport.sent.length = 0;
    transport.accept = true;
    queued.length = 0;
  });

  const onlyMyClient = { field: "client", op: "in", value: [0] as number[] };
  const create = async (input: Omit<Parameters<typeof svc.createRule>[1], "description" | "conditions"> & { conditions?: Parameters<typeof svc.createRule>[1]["conditions"] }) => {
    const r = await svc.createRule(admin, { description: null, ...input, conditions: [{ ...onlyMyClient, value: [clientId] }, ...(input.conditions ?? [])] });
    ruleIds.push(r.id);
    return svc.setEnabled(admin, r.id, true);
  };
  const task = async (over: Record<string, unknown> = {}) => {
    const t = { title: `${tag} task`, status: "in_progress", priority: "medium", assignee_id: keeper.id, reviewer_id: fm.id, checklist: '[{"text":"a","done":true}]', due_date: null, ...over };
    return (
      await execute(`INSERT INTO tasks (client_id, period, title, checklist, status, priority, assignee_id, reviewer_id, due_date) VALUES (?, '2026-12', ?, ?, ?, ?, ?, ?, ?)`, [
        clientId, t.title, t.checklist, t.status, t.priority, t.assignee_id, t.reviewer_id, t.due_date,
      ] as (string | number | null)[])
    ).insertId;
  };
  const runsOf = (ruleId: number) => query<{ id: number; status: string; occurrence: string; rule_version: number; summary: string | null }>(`SELECT id, status, occurrence, rule_version, summary FROM workflow_runs WHERE rule_id = ? ORDER BY id`, [ruleId]);
  const actionsOf = (runId: number) => query<{ idx: number; status: string; recipients: { name: string }[]; skipped: { name: string; reason: string }[]; detail: string | null; error: string | null }>(
    `SELECT idx, status, recipients, skipped, detail, error FROM workflow_run_actions WHERE run_id = ? ORDER BY idx`, [runId]);
  const bell = (runId: number) => query<{ user_id: number; title: string; link: string | null }>(`SELECT user_id, title, link FROM notifications WHERE event_key LIKE ? ORDER BY user_id`, [`wf/${runId}/%`]);

  it("manages rules: new ones start off, every change is versioned and audited, stale edits are refused", async () => {
    const r = await svc.createRule(admin, {
      name: `${tag} rule`,
      description: null,
      module: "task",
      trigger: { type: "event", event: "approved" },
      conditions: [{ field: "client", op: "in", value: [clientId] }],
      actions: [{ type: "in_app", recipients: ["admins"], title: "Approved: {{task.title}}", body: "" }],
    });
    ruleIds.push(r.id);
    expect(r).toMatchObject({ enabled: false, version: 1, summary: { trigger: "Task approved", conditions: [`Client is any of ${tag}`] } });

    const edited = await svc.updateRule(admin, r.id, { ...r, name: `${tag} rule v2`, version: 1 });
    expect(edited.version).toBe(2);
    await expect(svc.updateRule(admin, r.id, { ...r, name: "lost update", version: 1 })).rejects.toMatchObject({ status: 409 });
    await svc.setEnabled(admin, r.id, true);
    await svc.setEnabled(admin, r.id, false);
    const copy = await svc.duplicateRule(admin, r.id);
    ruleIds.push(copy.id);
    expect(copy).toMatchObject({ name: `Copy of ${tag} rule v2`, enabled: false });
    await svc.deleteRule(admin, r.id);
    await expect(svc.getRule(r.id)).rejects.toMatchObject({ status: 404 });
    expect(await queryOne(`SELECT id FROM workflow_rules WHERE id = ? AND deleted_at IS NOT NULL`, [r.id])).toBeTruthy(); // soft

    const audit = await query<{ action: string; details: string }>(`SELECT action, details FROM audit_logs WHERE entity_type = 'WorkflowRule' AND entity_id = ? ORDER BY id`, [String(r.id)]);
    expect(audit.map((a) => a.action)).toEqual(["Workflow rule created", "Workflow rule changed", "Workflow rule enabled", "Workflow rule disabled", "Workflow rule deleted"]);
    expect(audit[1]!.details).toContain(`Name: ${tag} rule → ${tag} rule v2`);
    expect((await query(`SELECT version FROM workflow_rule_versions WHERE rule_id = ?`, [r.id])).length).toBe(2);
  });

  it("an event rule runs once per event; recipients are checked at run time; the built-in notice isn't doubled", async () => {
    const rule = await create({
      name: `${tag} submitted`,
      module: "task",
      trigger: { type: "event", event: "submitted" },
      actions: [
        // fm reviews the task, so the app already told them: they're skipped. Admin via two routes: notified once.
        { type: "in_app", recipients: ["client_team:finance_manager", "admins", `user:${admin.id}`, `user:${outsider.id}`, `user:${gone.id}`], title: "Submitted: {{task.title}}", body: "{{client.name}}" },
        { type: "email", recipients: [`user:${admin.id}`], subject: "Submitted: {{task.title}}", body: "Hi {{recipient.first_name}}" },
      ],
    });
    const id = await task();
    await submitTask(keeper, id);

    expect(await processEvents()).toBeGreaterThanOrEqual(1);
    expect(await processEvents()).toBe(0); // nothing twice
    const [run] = await runsOf(rule.id);
    expect(run).toMatchObject({ status: "pending", rule_version: 1 });
    expect(queued).toContain(`wf-run/${run!.id}`);

    await executeRun(run!.id, { final: false });
    expect((await runsOf(rule.id))[0]).toMatchObject({ status: "done" });
    const notices = await bell(run!.id);
    expect(notices.filter((n) => n.user_id === admin.id)).toHaveLength(1);
    expect(notices.find((n) => n.user_id === admin.id)!.link).toBe("/admin/tasks");
    expect(notices.some((n) => n.user_id === fm.id)).toBe(false);
    const [inApp, email] = await actionsOf(run!.id);
    const reasons = Object.fromEntries(inApp!.skipped.map((s) => [s.name, s.reason]));
    expect(reasons).toMatchObject({
      "Farah Finance": "Already got the app's built-in notice for this",
      "Omar Outsider": "No longer on this client's team",
      "Gita Gone": "Not an active user",
    });
    expect(email).toMatchObject({ status: "done" });
    expect(transport.sent.filter((m) => m.to === admin.email)).toHaveLength(1);

    // The job repeats (a crash after the work, before it was recorded): nothing is sent again.
    await execute(`UPDATE workflow_runs SET status = 'running' WHERE id = ?`, [run!.id]);
    await executeRun(run!.id, { final: false });
    expect(await bell(run!.id)).toHaveLength(notices.length);
    expect(transport.sent.filter((m) => m.to === admin.email)).toHaveLength(1);
  });

  it("a change that fails or rolls back triggers nothing", async () => {
    const id = await task({ checklist: '[{"text":"a","done":false}]' });
    await expect(submitTask(keeper, id)).rejects.toMatchObject({ status: 400 });
    expect(await query(`SELECT id FROM workflow_events WHERE module = 'task' AND record_id = ?`, [id])).toHaveLength(0);
  });

  it("retries a temporary failure without repeating what already worked", async () => {
    const rule = await create({
      name: `${tag} retry`,
      module: "task",
      trigger: { type: "event", event: "assigned" },
      actions: [
        { type: "in_app", recipients: ["admins"], title: "Reassigned: {{task.title}}", body: "" },
        { type: "email", recipients: [`user:${admin.id}`], subject: "Reassigned {{task.title}}", body: "To {{task.assignee}}" },
      ],
    });
    const id = await task({ status: "todo", assignee_id: fm.id, reviewer_id: null });
    await execute(`INSERT INTO assignments (client_id, user_id, team_role, valid_from, status) VALUES (?, ?, 'finance_manager', CURDATE(), 'active')`, [clientId, admin.id]);
    await updateTask(admin, id, { assignee_id: keeper.id, reviewer_id: fm.id });
    await processEvents();
    const [run] = await runsOf(rule.id);

    transport.accept = false; // the provider is down
    await expect(executeRun(run!.id, { final: false })).rejects.toThrow(/Email not sent/);
    expect((await runsOf(rule.id))[0]).toMatchObject({ status: "pending" });
    expect((await actionsOf(run!.id)).map((a) => a.status)).toEqual(["done", "failed"]);
    const noticesAfterFirst = (await bell(run!.id)).length;

    transport.accept = true; // the retry, a minute later
    await executeRun(run!.id, { final: false });
    expect((await runsOf(rule.id))[0]).toMatchObject({ status: "done" });
    expect(await bell(run!.id)).toHaveLength(noticesAfterFirst); // the in-app notice wasn't repeated
    const mine = transport.sent.filter((m) => m.to === admin.email); // (the app's own assignment email goes to the assignee)
    expect(mine).toHaveLength(1);
    expect(mine[0]!.subject).toBe(`Reassigned ${tag} task`);

    // On the last attempt a failure is final: partly done, and no more retries.
    const id2 = await task({ status: "todo", assignee_id: fm.id, reviewer_id: null });
    await updateTask(admin, id2, { assignee_id: keeper.id, reviewer_id: fm.id });
    await processEvents();
    const run2 = (await runsOf(rule.id))[1]!;
    transport.accept = false;
    await executeRun(run2.id, { final: true });
    expect((await runsOf(rule.id))[1]).toMatchObject({ status: "partly_done" });
  });

  it("an edit applies from the next run; a run uses the version it was created with", async () => {
    const rule = await create({ name: `${tag} versions`, module: "task", trigger: { type: "event", event: "returned" }, actions: [{ type: "in_app", recipients: ["admins"], title: "Old title", body: "" }] });
    const id = await task({ status: "submitted" });
    await execute(`INSERT INTO workflow_events (module, event_type, record_id, client_id) VALUES ('task', 'returned', ?, ?)`, [id, clientId]);
    await processEvents();
    await svc.updateRule(admin, rule.id, { ...rule, actions: [{ type: "in_app", recipients: ["admins"], title: "New title", body: "" }], version: rule.version });
    const [run] = await runsOf(rule.id);
    await executeRun(run!.id, { final: false });
    expect((await bell(run!.id))[0]!.title).toBe("Old title");
  });

  it("field updates: only if unchanged since the rule matched, audited as the rule, and they trigger no rules", async () => {
    const rule = await create({
      name: `${tag} triage`,
      module: "request",
      trigger: { type: "event", event: "created" },
      actions: [
        { type: "set_field", field: "request_priority", value: "urgent" },
        { type: "set_field", field: "request_assignee", value: "role:bookkeeper" },
      ],
    });
    const echo = await create({ name: `${tag} echo`, module: "request", trigger: { type: "event", event: "assigned" }, actions: [{ type: "in_app", recipients: ["admins"], title: "x", body: "" }] });
    const forTask = await task({ title: `${tag} for requests` });
    const req = await createRequest(admin, { client_id: clientId, task_id: forTask, description: `${tag} bank statements`, due_date: null, period: "2026-11" } as never);
    await processEvents();
    const [run] = await runsOf(rule.id);
    await executeRun(run!.id, { final: false });

    const row = await queryOne<{ priority: string; assignee_id: number }>(`SELECT priority, assignee_id FROM document_requests WHERE id = ?`, [req.id]);
    expect(row).toEqual({ priority: "urgent", assignee_id: keeper.id });
    const audit = await query<{ action: string; details: string; actor_id: number | null; actor_label: string }>(
      `SELECT action, details, actor_id, actor_label FROM audit_logs WHERE entity_type = 'DocumentRequest' AND entity_id = ? AND actor_label IS NOT NULL ORDER BY id`, [String(req.id)]);
    expect(audit).toHaveLength(2);
    expect(audit[0]).toMatchObject({ action: "Request priority changed", actor_id: null, actor_label: `Workflow: ${tag} triage` });
    expect(audit[0]!.details).toMatch(/priority Medium → Urgent$/);
    expect(audit[1]!.details).toMatch(/assignee Asha Admin → Bala Bookkeeper$/);
    await processEvents();
    expect(await runsOf(echo.id)).toHaveLength(0); // the rule's own reassignment triggered nothing

    // Someone changes the priority between the match and the run: the rule leaves it alone.
    const req2 = await createRequest(admin, { client_id: clientId, task_id: forTask, description: `${tag} invoices`, due_date: null, period: "2026-11" } as never);
    await processEvents();
    await execute(`UPDATE document_requests SET priority = 'low' WHERE id = ?`, [req2.id]);
    const run2 = (await runsOf(rule.id))[1]!;
    await executeRun(run2.id, { final: false });
    const [prio] = await actionsOf(run2.id);
    expect(prio).toMatchObject({ status: "skipped", detail: "Someone changed it after the rule matched, so it was left alone" });
    expect((await queryOne<{ priority: string }>(`SELECT priority FROM document_requests WHERE id = ?`, [req2.id]))!.priority).toBe("low");
  });

  it("date rules run once per record per due date, only for open records that match; old days are missed", async () => {
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    const inTwo = new Date(Date.parse(`${today}T00:00:00Z`) + 2 * 86_400_000).toISOString().slice(0, 10);
    const rule = await create({
      name: `${tag} due soon`,
      module: "task",
      trigger: { type: "date", when: "before", days: 2 },
      conditions: [{ field: "priority", op: "in", value: ["high", "urgent"] }],
      actions: [{ type: "in_app", recipients: ["task_assignee"], title: "{{task.title}} is due in {{days_left}} days", body: "" }],
    });
    const due = await task({ title: `${tag} due`, priority: "high", due_date: inTwo });
    await task({ title: `${tag} low`, priority: "low", due_date: inTwo }); // conditions not met: counted, not stored
    await task({ title: `${tag} done`, priority: "high", due_date: inTwo, status: "approved" }); // closed

    expect(await runDateRules(today, false, [rule.id])).toBe(1);
    expect(await runDateRules(today, false, [rule.id])).toBe(0); // once per record per due date
    const [run] = await runsOf(rule.id);
    expect(run).toMatchObject({ occurrence: `due:${inTwo}`, status: "pending" });
    await executeRun(run!.id, { final: false });
    expect((await bell(run!.id))[0]).toMatchObject({ user_id: keeper.id, title: `${tag} due is due in 2 days` });
    // The low-priority task (and other clients' tasks due that day) didn't match: counted per day, no run stored.
    expect((await queryOne<{ n: number }>(`SELECT not_matched AS n FROM workflow_rule_daily WHERE rule_id = ?`, [rule.id]))!.n).toBeGreaterThanOrEqual(2);
    expect(await runsOf(rule.id)).toHaveLength(1);
    expect(due).toBeGreaterThan(0);

    // A day the check missed by more than 24 hours: recorded as missed, nothing queued or sent.
    const missed = await create({ name: `${tag} missed`, module: "task", trigger: { type: "date", when: "on", days: 0 }, actions: [{ type: "in_app", recipients: ["admins"], title: "x", body: "" }] });
    await task({ title: `${tag} old`, due_date: "2026-01-05" });
    queued.length = 0;
    expect(await runDateRules("2026-01-05", true, [missed.id])).toBe(1);
    expect((await runsOf(missed.id))[0]).toMatchObject({ status: "missed" });
    expect(queued).toHaveLength(0);
  });

  it("two workers processing the same events create each run once", async () => {
    const rule = await create({ name: `${tag} race`, module: "task", trigger: { type: "event", event: "created" }, actions: [{ type: "in_app", recipients: ["admins"], title: "x", body: "" }] });
    for (let i = 0; i < 5; i++) {
      const id = await task({ title: `${tag} race ${i}` });
      await execute(`INSERT INTO workflow_events (module, event_type, record_id, client_id) VALUES ('task', 'created', ?, ?)`, [id, clientId]);
    }
    await Promise.all([processEvents(), processEvents(), processEvents()]);
    expect(await runsOf(rule.id)).toHaveLength(5);
  });

  it("preview shows what would happen without sending anything", async () => {
    const id = await task({ priority: "urgent", title: `${tag} <preview>` });
    const p = await svc.previewRule(admin, {
      module: "task",
      trigger: { type: "event", event: "created" },
      conditions: [{ field: "priority", op: "in", value: ["urgent"] }],
      actions: [{ type: "email", recipients: ["client_team:finance_manager", `user:${outsider.id}`], subject: "Urgent: {{task.title}}", body: "Hi {{recipient.first_name}}, see {{task.title}}" }],
      record_id: id,
    });
    expect(p.matches).toBe(true);
    expect(p.actions[0]!.recipients).toContain("Farah Finance");
    expect(p.actions[0]).toMatchObject({ skipped: [{ name: "Omar Outsider", reason: "No longer on this client's team" }] });
    expect(p.actions[0]!.message).toMatchObject({ kind: "email", subject: `Urgent: ${tag} <preview>` });
    expect((p.actions[0]!.message as { html: string }).html).toContain("Hi Farah, see " + `${tag} &lt;preview&gt;`);
    expect(transport.sent).toHaveLength(0);
  });
});
