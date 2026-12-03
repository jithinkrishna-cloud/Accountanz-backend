import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const sent: { to: string; subject: string }[] = [];
vi.mock("../../utils/mailer.js", () => ({
  sendMail: vi.fn(async (m: { to: string; subject: string }) => (sent.push({ to: m.to, subject: m.subject }), { sent: true })),
}));

const { pool, execute, query } = await import("../../database/connection.js");
const staff = await import("./document.service.js");
const portal = await import("../client-portal/client-portal.service.js");
const clientRepo = await import("../client-portal/client-portal.repository.js");
const commRepo = await import("../communication/communication.repository.js");
const { crNumber } = await import("../../utils/cr.js");

/**
 * Client request conversations against a real database: CR numbers, who may read, write and assign, the closed
 * (read-only) state, who is notified, the audit trail, and that request threads stay out of Messages.
 * Creates its own clients and users and deletes them. Run with RUN_DB_TESTS=1.
 */
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("client request conversations (real DB)", () => {
  const tag = `zz-crq-${Date.now()}`;
  type Role = "super_admin" | "finance_manager" | "bookkeeper" | "client_owner";
  const user = (id: number, role: Role, name: string) => ({ id, email: `${tag}-${name}@example.test`, fullName: `${tag} ${name}`, role });
  let clientId = 0;
  let otherClientId = 0;
  let admin: ReturnType<typeof user>;
  let manager: ReturnType<typeof user>; // finance manager on the client
  let keeper: ReturnType<typeof user>; // bookkeeper on the client
  let outsider: ReturnType<typeof user>; // finance manager on another client only
  let owner: ReturnType<typeof user>; // the client's portal user
  let ctx: Parameters<typeof portal.getRequests>[0];
  let otherCtx: Parameters<typeof portal.getRequests>[0];

  const addUser = async (name: string, role: Role) => {
    const id = (await execute(`INSERT INTO users (email, full_name, portal_role, status) VALUES (?, ?, ?, 'active')`, [`${tag}-${name}@example.test`, `${tag} ${name}`, role])).insertId;
    return user(id, role, name);
  };
  const assign = (userId: number, client: number, role: string) =>
    execute(`INSERT INTO assignments (client_id, user_id, team_role, valid_from) VALUES (?, ?, ?, CURDATE() - INTERVAL 1 DAY)`, [client, userId, role]);
  const newRequest = async (description: string, by: number | null, status = "open") =>
    (await execute(`INSERT INTO document_requests (client_id, requested_by, assignee_id, description, status) VALUES (?, ?, ?, ?, ?)`, [clientId, by, by, description, status])).insertId;
  /** Notifications are sent after the response; wait for them to land. */
  const notified = async (event: string, expected: number) => {
    for (let i = 0; i < 40; i++) {
      const rows = await query<{ user_id: number; title: string; link: string }>(`SELECT user_id, title, link FROM notifications WHERE event_key = ? ORDER BY user_id`, [event]);
      if (rows.length >= expected) return rows;
      await new Promise((r) => setTimeout(r, 50));
    }
    return query<{ user_id: number; title: string; link: string }>(`SELECT user_id, title, link FROM notifications WHERE event_key = ? ORDER BY user_id`, [event]);
  };
  const messageEvent = async (requestId: number) =>
    `request-message/${(await query<{ id: number }>(`SELECT m.id FROM messages m JOIN message_threads t ON t.id = m.thread_id WHERE t.request_id = ? ORDER BY m.id DESC LIMIT 1`, [requestId]))[0].id}`;

  beforeAll(async () => {
    admin = await addUser("admin", "super_admin");
    manager = await addUser("manager", "finance_manager");
    keeper = await addUser("keeper", "bookkeeper");
    outsider = await addUser("outsider", "finance_manager");
    owner = await addUser("owner", "client_owner");
    const otherOwner = await addUser("other-owner", "client_owner");
    clientId = (await execute(`INSERT INTO clients (legal_name, status) VALUES (?, 'active')`, [tag])).insertId;
    otherClientId = (await execute(`INSERT INTO clients (legal_name, status) VALUES (?, 'active')`, [`${tag}-other`])).insertId;
    await assign(manager.id, clientId, "finance_manager");
    await assign(keeper.id, clientId, "bookkeeper");
    await assign(outsider.id, otherClientId, "finance_manager");
    await execute(`INSERT INTO client_users (client_id, user_id, role) VALUES (?, ?, 'owner'), (?, ?, 'owner')`, [clientId, owner.id, otherClientId, otherOwner.id]);
    const base = { clientStatus: "active", role: "owner" as const, canApprove: true };
    ctx = { ...base, userId: owner.id, clientId, clientName: tag };
    otherCtx = { ...base, userId: otherOwner.id, clientId: otherClientId, clientName: `${tag}-other` };
  });

  afterAll(async () => {
    await execute(`DELETE FROM audit_logs WHERE client_id IN (?, ?)`, [clientId, otherClientId]).catch(() => undefined);
    await execute(`DELETE FROM clients WHERE id IN (?, ?)`, [clientId, otherClientId]); // requests, threads, messages, notifications cascade
    await execute(`DELETE FROM users WHERE email LIKE ?`, [`${tag}%`]);
    await pool.end();
  });

  it("gives every request a CR number derived from its id, and finds it by that number", async () => {
    const id = await newRequest("Bank statements", keeper.id);
    const detail = await staff.getRequestDetail(admin, id);
    expect(detail.reference).toBe(crNumber(id));
    expect(detail.reference).toBe(`CR-${10_000 + id}`);
    expect(detail.assignee_name).toBe(keeper.fullName);
    expect(detail.messages).toEqual([]);

    const items = await portal.getRequests(ctx);
    expect(items.find((r) => r.id === id)).toMatchObject({ reference: crNumber(id), assignee_name: keeper.fullName });
  });

  it("keeps other people out: staff not on the client and other companies get 404", async () => {
    const id = await newRequest("GST invoices", keeper.id);
    await expect(staff.getRequestDetail(outsider, id)).rejects.toMatchObject({ status: 404 });
    await expect(staff.replyToRequest(outsider, id, "hi")).rejects.toMatchObject({ status: 404 });
    await expect(portal.getRequestConversation(otherCtx, id)).rejects.toMatchObject({ status: 404 });
    await expect(portal.replyToRequest({ ...owner, id: otherCtx.userId }, otherCtx, id, "hi")).rejects.toMatchObject({ status: 404 });
    await expect(staff.getRequestDetail(admin, 999_999_999)).rejects.toMatchObject({ status: 404 });
  });

  it("client reply reaches the assignee only, by in-app notice and email", async () => {
    const id = await newRequest("Salary register", keeper.id);
    const conv = await portal.replyToRequest(owner, ctx, id, "Uploaded two of three files");
    expect(conv.messages).toHaveLength(1);
    expect(conv.messages[0]).toMatchObject({ body: "Uploaded two of three files", from_client: 1 });

    const rows = await notified(await messageEvent(id), 1);
    expect(rows.map((r) => r.user_id)).toEqual([keeper.id]);
    expect(rows[0].title).toContain(crNumber(id));
    expect(rows[0].link).toBe(`/team/documents?request=${id}`);
    await vi.waitFor(() => expect(sent.some((m) => m.to === keeper.email)).toBe(true));
    expect(sent.some((m) => m.to === manager.email)).toBe(false);
  });

  it("with nobody assigned (or an assignee no longer on the team), the client's team is told", async () => {
    const id = await newRequest("Rent agreement", null);
    await portal.replyToRequest(owner, ctx, id, "Which year?");
    expect((await notified(await messageEvent(id), 2)).map((r) => r.user_id).sort()).toEqual([manager.id, keeper.id].sort());

    const left = await newRequest("Form 16", outsider.id); // assignee not on this client
    await portal.replyToRequest(owner, ctx, left, "Attached");
    expect((await notified(await messageEvent(left), 2)).map((r) => r.user_id).sort()).toEqual([manager.id, keeper.id].sort());
  });

  it("staff reply reaches the client's users, and the conversation is shared by both portals", async () => {
    const id = await newRequest("Loan statement", keeper.id);
    await portal.replyToRequest(owner, ctx, id, "Sent last week");
    const detail = await staff.replyToRequest(keeper, id, "Got it, thanks");
    expect(detail.messages.map((m) => [m.body, m.from_client])).toEqual([["Sent last week", 1], ["Got it, thanks", 0]]);
    const rows = await notified(await messageEvent(id), 1);
    expect(rows.map((r) => r.user_id)).toEqual([owner.id]);
    expect(rows[0].link).toBe(`/app/requests?request=${id}`);
    expect((await portal.getRequestConversation(ctx, id)).messages).toHaveLength(2);
  });

  it("keeps request conversations out of Messages for both portals", async () => {
    const id = await newRequest("Fixed deposit receipts", keeper.id);
    await portal.replyToRequest(owner, ctx, id, "Here");
    const threadId = (await query<{ id: number }>(`SELECT id FROM message_threads WHERE request_id = ?`, [id]))[0].id;
    expect((await clientRepo.listThreads(clientId)).some((t) => t.id === threadId)).toBe(false);
    const list = await commRepo.listThreads({ page: 1, pageSize: 100 } as never, { sql: "t.client_id = ?", params: [clientId] }, admin.id);
    expect(list.items.some((t) => t.id === threadId)).toBe(false);
  });

  it("closed requests keep their history but take no more messages", async () => {
    const id = await newRequest("Old invoices", keeper.id);
    await portal.replyToRequest(owner, ctx, id, "Before closing");
    await execute(`UPDATE document_requests SET status = 'cancelled' WHERE id = ?`, [id]);
    await expect(portal.replyToRequest(owner, ctx, id, "After")).rejects.toMatchObject({ status: 409 });
    await expect(staff.replyToRequest(keeper, id, "After")).rejects.toMatchObject({ status: 409 });
    const conv = await portal.getRequestConversation(ctx, id);
    expect(conv).toMatchObject({ can_reply: false, status: "cancelled" });
    expect(conv.messages).toHaveLength(1);
    // A cancelled request with a conversation stays in the client's list; one without does not.
    const silent = await newRequest("Never discussed", keeper.id, "cancelled");
    const ids = (await portal.getRequests(ctx)).map((r) => r.id);
    expect(ids).toContain(id);
    expect(ids).not.toContain(silent);
  });

  it("only admins and finance managers or CFOs on the client assign, and only to eligible people", async () => {
    const id = await newRequest("Capital gains statement", keeper.id);
    expect((await staff.getRequestDetail(keeper, id)).can_assign).toBe(false);
    await expect(staff.setRequestAssignee(keeper, id, manager.id)).rejects.toMatchObject({ status: 403 });

    const asManager = await staff.getRequestDetail(manager, id);
    expect(asManager.can_assign).toBe(true);
    expect(asManager.assignees.map((a) => a.id)).toEqual(expect.arrayContaining([admin.id, manager.id, keeper.id]));
    expect(asManager.assignees.map((a) => a.id)).not.toContain(outsider.id);

    await expect(staff.setRequestAssignee(manager, id, outsider.id)).rejects.toMatchObject({ status: 400 });
    const after = await staff.setRequestAssignee(manager, id, admin.id);
    expect(after.assignee_id).toBe(admin.id);

    await new Promise((r) => setTimeout(r, 300)); // sent after the response
    const [notice] = await query<{ title: string }>(`SELECT title FROM notifications WHERE user_id = ? AND event_key LIKE ?`, [admin.id, `request-assigned/${id}/%`]);
    expect(notice?.title).toBe(`${manager.fullName} assigned ${crNumber(id)} · Capital gains statement to you`);

    await execute(`UPDATE document_requests SET status = 'fulfilled' WHERE id = ?`, [id]);
    expect((await staff.getRequestDetail(admin, id)).can_assign).toBe(false);
    await expect(staff.setRequestAssignee(admin, id, keeper.id)).rejects.toMatchObject({ status: 409 });
  });

  it("audits messages and assignment with the CR number", async () => {
    const rows = await query<{ action: string; details: string }>(`SELECT action, details FROM audit_logs WHERE client_id = ? AND action IN ('Request message sent', 'Request assigned')`, [clientId]);
    expect(rows.some((r) => r.action === "Request message sent" && /^CR-\d+ · /.test(r.details))).toBe(true);
    expect(rows.find((r) => r.action === "Request assigned")?.details).toMatch(new RegExp(`^CR-\\d+ · Capital gains statement: ${keeper.fullName} → ${admin.fullName}$`));
  });
});
