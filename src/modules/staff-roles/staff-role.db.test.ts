import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const { pool, execute, queryOne } = await import("../../database/connection.js");
const { createApp } = await import("../../app.js");
const { signAccessToken, ACCESS_COOKIE } = await import("../auth/auth.tokens.js");

/** Staff roles and the staff invite/edit that use them, on the real app and database. Run with RUN_DB_TESTS=1. */
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("staff roles (real DB)", () => {
  const tag = `zz-roles-${Date.now()}`;
  let server: Server;
  let base = "";
  const users: Record<"boss" | "ops" | "booker", { id: number; role: string }> = {} as never;
  const roleIds: number[] = [];
  const invited: number[] = [];

  const call = async (who: keyof typeof users, method: string, path: string, body?: unknown) => {
    const u = users[who];
    const res = await fetch(`${base}/api/admin${path}`, {
      method,
      headers: { Cookie: `${ACCESS_COOKIE}=${signAccessToken(u.id, u.role as never)}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> & Record<string, unknown>[] };
  };
  const portalRole = async (id: number) => (await queryOne<{ r: string }>(`SELECT portal_role AS r FROM users WHERE id = ?`, [id]))!.r;
  const roleId = async (name: string) => (await queryOne<{ id: number }>(`SELECT id FROM staff_roles WHERE name = ?`, [name]))!.id;
  const create = async (name: string, access_level: string) => {
    const r = await call("boss", "POST", "/staff-roles", { name, description: "test", access_level });
    if (r.status === 201) roleIds.push(Number(r.body.id));
    return r;
  };

  beforeAll(async () => {
    const mk = async (key: keyof typeof users, role: string, staffType: string) => {
      // Inserted without staff_role_id, like the seed and self-signup: they count as the first role on their level.
      const id = (await execute(`INSERT INTO users (email, full_name, password_hash, portal_role, status) VALUES (?, ?, 'x', ?, 'active')`, [`${tag}-${key}@example.com`, `${key} ${tag}`, role])).insertId;
      await execute(`INSERT INTO staff_profiles (user_id, staff_type, verification_status) VALUES (?, ?, 'verified')`, [id, staffType]);
      users[key] = { id, role };
    };
    await mk("boss", "super_admin", "employee");
    await mk("ops", "ops_admin", "employee");
    await mk("booker", "bookkeeper", "accountant");
    server = createApp().listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server?.close();
    const ids = [...Object.values(users).map((u) => u.id), ...invited];
    const marks = ids.map(() => "?").join(",");
    await execute(`DELETE FROM audit_logs WHERE actor_id IN (${marks}) OR (entity_type = 'StaffRole' AND entity_id IN (${roleIds.map(() => "?").join(",") || "NULL"}))`, [...ids, ...roleIds.map(String)]);
    await execute(`DELETE FROM users WHERE id IN (${marks})`, ids);
    if (roleIds.length) await execute(`DELETE FROM staff_roles WHERE id IN (${roleIds.map(() => "?").join(",")})`, roleIds);
    await pool.end();
  });

  it("starts with the five roles from the firm's list", async () => {
    const r = await call("boss", "GET", "/staff-roles");
    expect(r.status).toBe(200);
    const byName = Object.fromEntries((r.body as unknown as { name: string; description: string; access_level: string; is_system: boolean }[]).map((x) => [x.name, x]));
    expect(byName["Super Admin"]).toMatchObject({ description: "Full access to all workspaces", access_level: "super_admin", is_system: true });
    expect(byName["Ops Admin"]).toMatchObject({ description: "Workspace administration and operational coordination", access_level: "administrator" });
    expect(byName["Finance Manager"]).toMatchObject({ description: "Client work coordination and accounting review", access_level: "project_manager" });
    expect(byName["Bookkeeper"]).toMatchObject({ description: "Task execution and submission", access_level: "member" });
    expect(byName["CFO / Reviewer"]).toMatchObject({ description: "Review and approval of work", access_level: "reviewer", is_system: false });
  });

  it("shows staff without a stored role under the first role on their level", async () => {
    const r = await call("boss", "GET", `/staff/${users.booker.id}`);
    expect(r.body).toMatchObject({ role_name: "Bookkeeper", staff_role_id: await roleId("Bookkeeper") });
    // Counted as holders, so the role can't be deleted from under them.
    expect((await call("boss", "DELETE", `/staff-roles/${await roleId("Bookkeeper")}`)).status).toBe(409);
  });

  it("lets only super admins change roles; every admin can read them", async () => {
    expect((await call("ops", "GET", "/staff-roles")).status).toBe(200);
    expect((await call("ops", "POST", "/staff-roles", { name: `${tag} ops`, access_level: "member" })).status).toBe(403);
  });

  it("refuses a duplicate name whatever its case", async () => {
    expect((await create("bookkeeper", "member")).status).toBe(409);
  });

  it("never changes or deletes the built-in Super Admin", async () => {
    const id = await roleId("Super Admin");
    expect((await call("boss", "PATCH", `/staff-roles/${id}`, { name: "Boss", access_level: "administrator" })).status).toBe(403);
    expect((await call("boss", "DELETE", `/staff-roles/${id}`)).status).toBe(403);
  });

  it("moves holders with the role's access level, within the same side", async () => {
    const r = await create(`${tag} Payroll`, "member");
    expect(r.status).toBe(201);
    const id = Number(r.body.id);
    const edit = await call("boss", "PATCH", `/staff/${users.booker.id}`, { staff_role_id: id });
    expect(edit.status).toBe(200);
    expect(edit.body).toMatchObject({ role_name: `${tag} Payroll`, portal_role: "bookkeeper" });

    const up = await call("boss", "PATCH", `/staff-roles/${id}`, { name: `${tag} Payroll`, access_level: "reviewer" });
    expect(up.status).toBe(200);
    expect(up.body).toMatchObject({ access_level: "reviewer", holders: 1 });
    expect(await portalRole(users.booker.id)).toBe("cfo");

    expect((await call("boss", "PATCH", `/staff-roles/${id}`, { name: `${tag} Payroll`, access_level: "administrator" })).status).toBe(400);
    expect((await call("boss", "DELETE", `/staff-roles/${id}`)).status).toBe(409);
  });

  it("sets the portal role from the role on edit, and refuses roles that don't suit the staff type", async () => {
    const edit = await call("boss", "PATCH", `/staff/${users.booker.id}`, { staff_role_id: await roleId("Finance Manager") });
    expect(edit.status).toBe(200);
    expect(await portalRole(users.booker.id)).toBe("finance_manager");
    expect((await call("boss", "PATCH", `/staff/${users.booker.id}`, { staff_role_id: await roleId("Ops Admin") })).status).toBe(400);
    expect((await call("boss", "PATCH", `/staff/${users.booker.id}`, { staff_role_id: await roleId("Super Admin") })).status).toBe(400);
  });

  it("invites with a role, and stops an admin changing their own role", async () => {
    const bad = await call("boss", "POST", "/staff/invite", { staff_type: "accountant", full_name: "Role Test", email: `${tag}-bad@example.com`, staff_role_id: await roleId("Ops Admin") });
    expect(bad.status).toBe(400);
    const ok = await call("boss", "POST", "/staff/invite", { staff_type: "accountant", full_name: "Role Test", email: `${tag}-new@example.com`, staff_role_id: await roleId("CFO / Reviewer") });
    expect(ok.status).toBe(201);
    invited.push(Number(ok.body.user_id));
    expect(ok.body).toMatchObject({ role_name: "CFO / Reviewer", portal_role: "cfo" });

    expect((await call("ops", "PATCH", `/staff/${users.ops.id}`, { staff_role_id: await roleId("Finance Manager") })).status).toBe(403);
  });

  it("deletes a role nobody holds", async () => {
    const r = await create(`${tag} Spare`, "member");
    expect((await call("boss", "DELETE", `/staff-roles/${Number(r.body.id)}`)).status).toBe(204);
    roleIds.pop();
  });
});
