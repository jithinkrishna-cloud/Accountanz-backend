import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool } from "../../database/connection.js";
import type { AuthUser } from "../../types/auth.types.js";
import { createAssignment } from "../assignments/assignment.service.js";
import { changeStatus } from "../engagements/engagement.service.js";
import { assignGroup } from "../staff-groups/staff-group.service.js";

/**
 * Assigning staff creates the client's primary Workspace space when the client has an active package.
 * Runs the real services against a real database with committed rows (concurrency needs separate
 * connections), and removes every row it made afterwards.
 */
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("primary space on assignment (real DB)", () => {
  const tag = `ws${Date.now().toString(36)}`;
  const made = { users: [] as number[], clients: [] as number[], packages: [] as number[], groups: [] as number[] };
  let actor: AuthUser;
  let packageId: number;
  const today = new Date().toISOString().slice(0, 10);

  const insert = async (sql: string, params: unknown[]) => ((await pool.query<any>(sql, params))[0] as { insertId: number }).insertId;

  async function makeStaff(n: number) {
    const ids: number[] = [];
    for (let i = 0; i < n; i++) {
      const id = await insert("INSERT INTO users (email, full_name, portal_role) VALUES (?, ?, 'bookkeeper')", [`${tag}.${made.users.length}@test.local`, `WS Test ${made.users.length}`]);
      await pool.query("INSERT INTO staff_profiles (user_id, staff_type, verification_status) VALUES (?, 'accountant', 'verified')", [id]);
      made.users.push(id);
      ids.push(id);
    }
    return ids;
  }

  /** A client; with `active`, it also holds an active engagement on the test package. */
  async function makeClient(active: boolean) {
    const id = await insert("INSERT INTO clients (legal_name, status) VALUES (?, ?)", [`${tag} Client ${made.clients.length}`, active ? "active" : "lead"]);
    made.clients.push(id);
    let engagementId: number | null = null;
    if (active) engagementId = await insert("INSERT INTO engagements (client_id, package_id, status) VALUES (?, ?, 'active')", [id, packageId]);
    return { id, engagementId };
  }

  async function makeGroup(userIds: number[]) {
    const id = await insert("INSERT INTO staff_groups (name) VALUES (?)", [`${tag} Group ${made.groups.length}`]);
    made.groups.push(id);
    for (const u of userIds) await pool.query("INSERT INTO staff_group_members (group_id, user_id, team_role) VALUES (?, ?, 'bookkeeper')", [id, u]);
    return id;
  }

  const spaces = async (clientId: number) =>
    (await pool.query<any[]>("SELECT id, archived_at FROM project_spaces WHERE client_id = ? AND kind = 'client_primary'", [clientId]))[0];
  const members = async (spaceId: number) =>
    (await pool.query<any[]>("SELECT user_id FROM project_space_members WHERE space_id = ? AND source = 'client_team' ORDER BY user_id", [spaceId]))[0].map((r) => Number(r.user_id));
  const assign = (clientId: number, userId: number) => createAssignment(actor, { client_id: clientId, user_id: userId, team_role: "bookkeeper", valid_from: today, valid_to: null } as Parameters<typeof createAssignment>[1]);

  beforeAll(async () => {
    const adminId = await insert("INSERT INTO users (email, full_name, portal_role) VALUES (?, 'WS Test Admin', 'super_admin')", [`${tag}.admin@test.local`]);
    made.users.push(adminId);
    actor = { id: adminId, role: "super_admin", email: `${tag}.admin@test.local` } as AuthUser;
    packageId = await insert("INSERT INTO packages (name, monthly_fee) VALUES (?, 1000)", [`${tag} Package`]);
    made.packages.push(packageId);
  });

  afterAll(async () => {
    const conn = await pool.getConnection();
    try {
      await conn.query("SET FOREIGN_KEY_CHECKS = 0");
      const del = async (sql: string, ids: number[]) => ids.length && (await conn.query(sql, [ids]));
      const spaceIds = made.clients.length ? (await conn.query<any[]>("SELECT id FROM project_spaces WHERE client_id IN (?)", [made.clients]))[0].map((r) => r.id) : [];
      await del("DELETE FROM project_space_members WHERE space_id IN (?)", spaceIds);
      await del("DELETE FROM project_spaces WHERE id IN (?)", spaceIds);
      await del("DELETE FROM assignments WHERE client_id IN (?)", made.clients);
      await del("DELETE FROM engagements WHERE client_id IN (?)", made.clients);
      await del("DELETE FROM audit_logs WHERE client_id IN (?)", made.clients);
      await del("DELETE FROM audit_logs WHERE actor_id IN (?)", made.users);
      await del("DELETE FROM notifications WHERE user_id IN (?)", made.users);
      await del("DELETE FROM project_space_sync_issues WHERE user_id IN (?)", made.users);
      await del("DELETE FROM staff_group_members WHERE group_id IN (?)", made.groups);
      await del("DELETE FROM staff_groups WHERE id IN (?)", made.groups);
      await del("DELETE FROM clients WHERE id IN (?)", made.clients);
      await del("DELETE FROM staff_profiles WHERE user_id IN (?)", made.users);
      await del("DELETE FROM users WHERE id IN (?)", made.users);
      await del("DELETE FROM packages WHERE id IN (?)", made.packages);
    } finally {
      await conn.query("SET FOREIGN_KEY_CHECKS = 1");
      conn.release();
      await pool.end();
    }
  });

  it("1. an individual assignment creates the primary space and adds the person", async () => {
    const [u] = await makeStaff(1);
    const c = await makeClient(true);
    expect(await spaces(c.id)).toHaveLength(0);

    await assign(c.id, u);

    const s = await spaces(c.id);
    expect(s).toHaveLength(1);
    expect(s[0].archived_at).toBeNull();
    expect(await members(s[0].id)).toEqual([u]);
  });

  it("2. a group assignment creates exactly one primary space with every member", async () => {
    const users = await makeStaff(3);
    const c = await makeClient(true);
    const g = await makeGroup(users);

    const r = await assignGroup(actor, g, { client_id: c.id, valid_from: today, valid_to: null } as Parameters<typeof assignGroup>[2]);

    expect(r.created).toHaveLength(3);
    const s = await spaces(c.id);
    expect(s).toHaveLength(1);
    expect(await members(s[0].id)).toEqual([...users].sort((a, b) => a - b));
  });

  // Timing decides which transaction creates the space, so several rounds cover the different orders.
  it("3. concurrent individual and group assignments create one primary space and keep everyone", async () => {
    for (let round = 0; round < 8; round++) {
      const users = await makeStaff(4);
      const c = await makeClient(true);
      const g = await makeGroup(users.slice(2));

      const results = await Promise.allSettled([
        assign(c.id, users[0]),
        assign(c.id, users[1]),
        assignGroup(actor, g, { client_id: c.id, valid_from: today, valid_to: null } as Parameters<typeof assignGroup>[2]),
      ]);

      const failures = results.filter((x) => x.status === "rejected").map((x) => String((x as PromiseRejectedResult).reason));
      expect(failures, `round ${round}`).toEqual([]);
      // The hook swallows its own errors (the assignment still saves), so check none was recorded.
      const swallowed = (await pool.query<any[]>("SELECT details FROM audit_logs WHERE client_id = ? AND action = 'Workspace sync failed'", [c.id]))[0].map((r) => r.details);
      expect(swallowed, `round ${round}`).toEqual([]);
      const s = await spaces(c.id);
      expect(s, `round ${round}`).toHaveLength(1);
      expect(await members(s[0].id), `round ${round}`).toEqual([...users].sort((a, b) => a - b));
    }
  });

  it("4. ending the engagement archives the space, and a later assignment leaves it archived", async () => {
    const [u1, u2] = await makeStaff(2);
    const c = await makeClient(true);
    await assign(c.id, u1);
    const [before] = await spaces(c.id);
    expect(before.archived_at).toBeNull();

    await changeStatus(actor, c.engagementId!, { to: "ended" } as Parameters<typeof changeStatus>[2]);
    const [ended] = await spaces(c.id);
    expect(ended.archived_at).not.toBeNull();

    await assign(c.id, u2);
    const after = await spaces(c.id);
    expect(after).toHaveLength(1);
    expect(after[0].archived_at).not.toBeNull();
    expect(await members(after[0].id)).toEqual([u1]);
  });

  it("5. a client without an active package gets no space", async () => {
    const users = await makeStaff(2);
    const c = await makeClient(false);
    const g = await makeGroup([users[1]]);

    await assign(c.id, users[0]);
    await assignGroup(actor, g, { client_id: c.id, valid_from: today, valid_to: null } as Parameters<typeof assignGroup>[2]);

    expect(await spaces(c.id)).toHaveLength(0);
  });
});
