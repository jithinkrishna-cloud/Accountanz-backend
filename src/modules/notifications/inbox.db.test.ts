import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Sign-in is replaced by a header naming the user, so the test can act as different people against the real routes.
vi.mock("../../middleware/authenticate.js", () => ({
  authenticate: (req: { get: (h: string) => string | undefined; user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { id: Number(req.get("x-test-user")), email: "", fullName: "Test", role: "bookkeeper" };
    next();
  },
}));

const { pool, execute, query } = await import("../../database/connection.js");
const { createApp } = await import("../../app.js");
const { notifyInApp } = await import("./inbox.service.js");
const { purgeOldRead } = await import("./inbox.repository.js");

/**
 * The bell against a real database: who receives a notification, retries, the four endpoints and that nobody can
 * reach another person's notifications. Creates its own users and clients and deletes them. Run with RUN_DB_TESTS=1.
 */
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("in-app notifications (real DB)", () => {
  const tag = `zz-inbox-${Date.now()}`;
  let staff = 0;
  let client = 0;
  let ownClient = 0;
  let otherClient = 0;
  let server: Server;
  let base = "";

  const call = (as: number, path: string, method = "GET") =>
    fetch(`${base}/api/me/notifications${path}`, { method, headers: { "x-test-user": String(as) } });
  const ids = async (as: number) => ((await (await call(as, "")).json()) as { items: { id: number }[] }).items.map((i) => i.id);
  const unread = async (as: number) => ((await (await call(as, "/unread-count")).json()) as { count: number }).count;

  beforeAll(async () => {
    const user = async (role: string) =>
      (await execute(`INSERT INTO users (email, full_name, portal_role, status) VALUES (?, ?, ?, 'active')`, [`${tag}-${role}@example.test`, role, role])).insertId;
    staff = await user("bookkeeper");
    client = await user("client_owner");
    ownClient = (await execute(`INSERT INTO clients (legal_name, status) VALUES (?, 'active')`, [`${tag}-own`])).insertId;
    otherClient = (await execute(`INSERT INTO clients (legal_name, status) VALUES (?, 'active')`, [`${tag}-other`])).insertId;
    await execute(`INSERT INTO client_users (client_id, user_id, role) VALUES (?, ?, 'owner')`, [ownClient, client]);
    server = createApp().listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server?.close();
    await execute(`DELETE FROM users WHERE email LIKE ?`, [`${tag}%`]); // notifications cascade
    await execute(`DELETE FROM clients WHERE legal_name LIKE ?`, [`${tag}%`]);
    await pool.end();
  });

  it("gives each recipient one notification per event, even when the event is processed again", async () => {
    const notice = { event: `${tag}/retry`, category: "task" as const, title: "New task", clientId: ownClient, link: (p: string) => `/${p}/tasks` };
    expect(await notifyInApp([staff, client, staff], notice)).toBe(2);
    expect(await notifyInApp([staff, client], notice)).toBe(0); // retry: nothing new
    const rows = await query<{ user_id: number; link: string }>(`SELECT user_id, link FROM notifications WHERE event_key = ? ORDER BY user_id`, [notice.event]);
    expect(rows).toEqual([
      { user_id: staff, link: "/team/tasks" },
      { user_id: client, link: "/app/tasks" },
    ]);
  });

  it("never gives a client user a notification about another company", async () => {
    expect(await notifyInApp([staff, client], { event: `${tag}/other`, category: "message", title: "About someone else", clientId: otherClient })).toBe(1);
    const rows = await query<{ user_id: number }>(`SELECT user_id FROM notifications WHERE event_key = ?`, [`${tag}/other`]);
    expect(rows.map((r) => r.user_id)).toEqual([staff]);
  });

  it("finds recipients by e-mail too, and skips inactive users", async () => {
    await execute(`UPDATE users SET status = 'disabled' WHERE id = ?`, [client]);
    expect(await notifyInApp([`${tag}-bookkeeper@example.test`, client], { event: `${tag}/email`, category: "meeting", title: "Meeting" })).toBe(1);
    await execute(`UPDATE users SET status = 'active' WHERE id = ?`, [client]);
  });

  it("lists, counts and marks only the signed-in user's own notifications", async () => {
    const mine = await ids(staff);
    const theirs = await ids(client);
    expect(mine.length).toBeGreaterThan(0);
    expect(theirs.length).toBeGreaterThan(0);
    expect(mine.some((id) => theirs.includes(id))).toBe(false);

    const theirUnread = await unread(client);
    // Someone else's id: 404, exactly like an id that doesn't exist, and nothing changes for its owner.
    expect((await call(staff, `/${theirs[0]}/read`, "POST")).status).toBe(404);
    expect((await call(staff, `/999999999/read`, "POST")).status).toBe(404);
    expect(await unread(client)).toBe(theirUnread);

    expect((await call(client, `/${theirs[0]}/read`, "POST")).status).toBe(204);
    expect((await call(client, `/${theirs[0]}/read`, "POST")).status).toBe(204); // already read: still fine
    expect(await unread(client)).toBe(theirUnread - 1);

    // Read-all touches only the caller's notifications.
    const before = await unread(client);
    expect((await call(staff, "/read-all", "POST")).status).toBe(204);
    expect(await unread(staff)).toBe(0);
    expect(await unread(client)).toBe(before);
  });

  it("rejects a malformed id or cursor", async () => {
    expect((await call(staff, "/abc/read", "POST")).status).toBe(400);
    expect((await call(staff, "?before=-1")).status).toBe(400);
  });

  it("deletes read notifications after 90 days and keeps unread ones however old", async () => {
    const old = async (key: string, read: boolean) =>
      (
        await execute(
          `INSERT INTO notifications (user_id, event_key, category, title, read_at, created_at)
           VALUES (?, ?, 'task', 'Old', ${read ? "UTC_TIMESTAMP() - INTERVAL 91 DAY" : "NULL"}, UTC_TIMESTAMP() - INTERVAL 120 DAY)`,
          [staff, `${tag}/${key}`],
        )
      ).insertId;
    const oldRead = await old("old-read", true);
    const oldUnread = await old("old-unread", false);
    await purgeOldRead();
    const left = await query<{ id: number }>(`SELECT id FROM notifications WHERE id IN (?, ?)`, [oldRead, oldUnread]);
    expect(left.map((r) => r.id)).toEqual([oldUnread]);
  });
});
