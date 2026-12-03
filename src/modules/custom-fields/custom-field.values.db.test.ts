import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool } from "../../database/connection.js";
import type { AuthUser, PortalRole } from "../../types/auth.types.js";

// The service commits through withTransaction, so these tests commit too. Everything they need (clients, users,
// assignments, definitions) is created in beforeAll and removed by id in afterAll, together with its values and audit rows.
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("client custom field values (real DB)", () => {
  const tag = `ZZCV${Date.now() % 100000}`;
  const clientIds: number[] = [];
  const userIds: number[] = [];
  const fieldIds: number[] = [];
  let service: typeof import("./custom-field.service.js");
  let admin: AuthUser;
  let admin2: AuthUser;
  let staff: AuthUser; // bookkeeper, active assignment on A, none on B
  let expired: AuthUser; // bookkeeper whose assignment on A ended yesterday
  let cfo: AuthUser; // cfo assigned to A
  let A: number;
  let B: number;
  let X: number; // text
  let Y: number; // number
  let R1: number; // required text
  let R2: number; // required text
  let D: number; // date
  let DD: number; // dropdown
  let DDOption: number; // DD's option "Gold Tier Secret"
  let CB: number; // checkbox
  let ST: number; // staff

  async function insertUser(role: PortalRole, name: string): Promise<AuthUser> {
    const email = `${tag.toLowerCase()}.${name.toLowerCase().replace(/\W/g, "")}@example.test`;
    const [res] = await pool.query<any>("INSERT INTO users (email, full_name, portal_role, status) VALUES (?, ?, ?, 'active')", [email, `${tag} ${name}`, role]);
    userIds.push(res.insertId);
    return { id: res.insertId, email, fullName: `${tag} ${name}`, role };
  }
  async function insertClient(name: string): Promise<number> {
    const [res] = await pool.query<any>("INSERT INTO clients (legal_name) VALUES (?)", [`${tag} ${name}`]);
    clientIds.push(res.insertId);
    return res.insertId;
  }
  async function insertField(label: string, type: string, required: boolean, settings: object): Promise<number> {
    const [[{ p }]] = await pool.query<any[]>("SELECT COALESCE(MAX(position), 0) + 1 AS p FROM custom_field_definitions WHERE entity_type = 'client'");
    const [res] = await pool.query<any>(
      "INSERT INTO custom_field_definitions (entity_type, field_key, label, field_type, is_required, settings, position) VALUES ('client', ?, ?, ?, ?, ?, ?)",
      [`${tag.toLowerCase()}_${label.toLowerCase()}`, `${tag} ${label}`, type, required, JSON.stringify(settings), p],
    );
    fieldIds.push(res.insertId);
    return res.insertId;
  }
  async function storedText(clientId: number, fieldId: number) {
    const [r] = await pool.query<any[]>("SELECT value_text, value_number FROM client_custom_field_values WHERE client_id = ? AND field_id = ?", [clientId, fieldId]);
    return r[0] ?? null;
  }
  async function auditRows(clientId: number) {
    const [r] = await pool.query<any[]>(
      "SELECT id, client_id, actor_id, actor_email, actor_role, entity_type, entity_id, details, created_at FROM audit_logs WHERE action = 'Client custom field changed' AND client_id = ? ORDER BY id",
      [clientId],
    );
    return r;
  }

  beforeAll(async () => {
    service = await import("./custom-field.service.js");
    admin = await insertUser("super_admin", "Admin");
    admin2 = await insertUser("ops_admin", "Admin Two");
    staff = await insertUser("bookkeeper", "Staff");
    expired = await insertUser("bookkeeper", "Expired");
    cfo = await insertUser("cfo", "Cfo");
    A = await insertClient("Client A");
    B = await insertClient("Client B");
    await pool.query(
      `INSERT INTO assignments (client_id, user_id, team_role, valid_from, valid_to, status) VALUES
         (?, ?, 'bookkeeper', CURDATE() - INTERVAL 30 DAY, NULL, 'active'),
         (?, ?, 'bookkeeper', CURDATE() - INTERVAL 30 DAY, CURDATE() - INTERVAL 1 DAY, 'active'),
         (?, ?, 'cfo', CURDATE() - INTERVAL 30 DAY, NULL, 'active')`,
      [A, staff.id, A, expired.id, A, cfo.id],
    );
    X = await insertField("X", "text", false, { max_length: 255 });
    Y = await insertField("Y", "number", false, { decimals: 2, min: null, max: null });
    R1 = await insertField("R1", "text", true, { max_length: 255 });
    R2 = await insertField("R2", "text", true, { max_length: 255 });
    D = await insertField("D", "date", false, {});
    DD = await insertField("DD", "dropdown", false, {});
    const [opt] = await pool.query<any>("INSERT INTO custom_field_options (field_id, label, position) VALUES (?, 'Gold Tier Secret', 1)", [DD]);
    DDOption = opt.insertId;
    CB = await insertField("CB", "checkbox", false, {});
    ST = await insertField("Partner", "staff", false, {});
  }, 60_000);

  afterAll(async () => {
    try {
      // Ids collected above, plus anything carrying this run's tag (in case beforeAll was interrupted mid-way).
      const [c] = await pool.query<any[]>("SELECT id FROM clients WHERE legal_name LIKE ?", [`${tag} %`]);
      const [u] = await pool.query<any[]>("SELECT id FROM users WHERE email LIKE ?", [`${tag.toLowerCase()}.%`]);
      const [f] = await pool.query<any[]>("SELECT id FROM custom_field_definitions WHERE label LIKE ?", [`${tag} %`]);
      const cIds = [...new Set([...clientIds, ...c.map((r) => r.id)])];
      const uIds = [...new Set([...userIds, ...u.map((r) => r.id)])];
      const fIds = [...new Set([...fieldIds, ...f.map((r) => r.id)])];
      if (cIds.length) {
        await pool.query("DELETE FROM audit_logs WHERE action = 'Client custom field changed' AND client_id IN (?)", [cIds]);
        await pool.query("DELETE FROM client_custom_field_values WHERE client_id IN (?)", [cIds]);
        await pool.query("DELETE FROM assignments WHERE client_id IN (?)", [cIds]);
      }
      if (fIds.length) {
        await pool.query("DELETE FROM client_custom_field_values WHERE field_id IN (?)", [fIds]);
        await pool.query("DELETE FROM custom_field_options WHERE field_id IN (?)", [fIds]);
        await pool.query("DELETE FROM custom_field_definitions WHERE id IN (?)", [fIds]);
      }
      if (cIds.length) await pool.query("DELETE FROM clients WHERE id IN (?)", [cIds]);
      if (uIds.length) {
        await pool.query("DELETE FROM audit_logs WHERE actor_id IN (?)", [uIds]);
        await pool.query("DELETE FROM assignments WHERE user_id IN (?)", [uIds]);
        await pool.query("DELETE FROM users WHERE id IN (?)", [uIds]);
      }
    } finally {
      await pool.end();
    }
  }, 60_000);

  describe("assignment access", () => {
    it("staff with an active assignment reach client A, not client B; nothing is written to B", async () => {
      await expect(service.getClientValues(staff, A)).resolves.toMatchObject({ archived: [] });
      await expect(service.getClientValues(staff, B)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(service.saveClientValues(staff, B, { [X]: "nope" })).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await storedText(B, X)).toBeNull();
      expect(await auditRows(B)).toHaveLength(0);
    });

    it("an assignment whose valid_to was yesterday gives no access", async () => {
      await expect(service.getClientValues(expired, A)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(service.saveClientValues(expired, A, { [X]: "nope" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("a cfo-role user assigned to A can read A", async () => {
      await expect(service.getClientValues(cfo, A)).resolves.toHaveProperty("fields");
    });

    it("an admin reaches a client with no assignment; a missing client is NOT_FOUND", async () => {
      await expect(service.getClientValues(admin, B)).resolves.toHaveProperty("fields");
      await expect(service.getClientValues(admin, 2_000_000_000)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(service.saveClientValues(admin, 2_000_000_000, { [X]: "x" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    });
  });

  describe("saving", () => {
    it("staff save on A: required fields block, then values persist with an audit row in the exact format", async () => {
      const blocked = await service.saveClientValues(staff, A, { [X]: "first" }).catch((e) => e);
      expect(blocked).toMatchObject({ status: 400, details: { fieldErrors: { [R1]: ["This field is required"], [R2]: ["This field is required"] } } });
      expect(await auditRows(A)).toHaveLength(0);

      const out = await service.saveClientValues(staff, A, { [X]: "first", [R1]: "r1", [R2]: "r2" });
      expect(out.missing_required).toBe(0);
      expect(out.fields.find((f) => f.definition.id === X)?.value).toMatchObject({ value: "first", updated_by: staff.fullName });
      const audits = await auditRows(A);
      expect(audits).toHaveLength(3);
      const xRow = audits.find((r) => r.details.startsWith(`field_id=${X};`));
      expect(xRow).toMatchObject({ client_id: A, actor_id: staff.id, actor_email: staff.email, actor_role: "bookkeeper", entity_type: "Client", entity_id: String(A) });
      expect(xRow.created_at).toBeTruthy();
      expect(xRow.details).toBe(`field_id=${X}; field="${tag} X"; operation=created`);
    });

    it("concurrent saves of different fields by two actors both persist", async () => {
      await Promise.all([
        service.saveClientValues(admin, A, { [X]: "from admin" }),
        service.saveClientValues(admin2, A, { [Y]: 12.5 }),
      ]);
      expect((await storedText(A, X)).value_text).toBe("from admin");
      expect(Number((await storedText(A, Y)).value_number)).toBe(12.5);
    });

    it("concurrent clears of two different required fields: each is rejected naming its own field, nothing written", async () => {
      // Clearing a required field always fails rule 3 on its own, whatever runs alongside it.
      const before = (await auditRows(A)).length;
      const results = await Promise.allSettled([
        service.saveClientValues(admin, A, { [R1]: null }),
        service.saveClientValues(admin2, A, { [R2]: null }),
      ]);
      expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
      expect((results[0] as PromiseRejectedResult).reason).toMatchObject({ status: 400, details: { fieldErrors: { [R1]: ["This field is required"] } } });
      expect((results[1] as PromiseRejectedResult).reason).toMatchObject({ status: 400, details: { fieldErrors: { [R2]: ["This field is required"] } } });
      expect((await storedText(A, R1)).value_text).toBe("r1");
      expect((await storedText(A, R2)).value_text).toBe("r2");
      expect(await auditRows(A)).toHaveLength(before);
    });

    it("required race: a save blocked on the client-row lock sees the change committed by the lock holder", async () => {
      const before = (await auditRows(A)).length;
      const holder = await pool.getConnection();
      let settled = false;
      let committed = false;
      let pending: Promise<unknown> | undefined;
      try {
        await holder.beginTransaction();
        await holder.query("SELECT id FROM clients WHERE id = ? FOR UPDATE", [A]);
        // Another writer, holding the lock, empties required field R1.
        await holder.query("DELETE FROM client_custom_field_values WHERE client_id = ? AND field_id = ?", [A, R1]);
        pending = service.saveClientValues(admin2, A, { [X]: "while locked" }).finally(() => (settled = true));
        pending.catch(() => {});
        await new Promise((r) => setTimeout(r, 400));
        expect(settled).toBe(false); // waiting on the lock
        await holder.commit();
        committed = true;
      } finally {
        // Never hand an open transaction (lock + uncommitted DELETE) back to the pool, even when an assertion failed.
        if (!committed) await holder.rollback().catch(() => {});
        holder.release();
        await pending?.catch(() => {}); // let the blocked save finish before later tests or afterAll run
      }
      const e: any = await pending!.catch((err) => err);
      expect(e).toMatchObject({ status: 400, details: { fieldErrors: { [R1]: ["This field is required"] } } });
      expect(Object.keys(e.details.fieldErrors)).toEqual([String(R1)]);
      expect((await storedText(A, X)).value_text).not.toBe("while locked");
      expect(await auditRows(A)).toHaveLength(before); // the rejected save wrote no audit rows
      await service.saveClientValues(admin, A, { [R1]: "r1" }); // restore for the following tests
    });

    it("same field, sequential saves: last write wins with two updated audit rows", async () => {
      const before = (await auditRows(A)).length;
      await service.saveClientValues(admin, A, { [X]: "one" });
      await service.saveClientValues(admin2, A, { [X]: "two" });
      expect((await storedText(A, X)).value_text).toBe("two");
      const added = (await auditRows(A)).slice(before);
      expect(added.map((r) => r.details)).toEqual([
        `field_id=${X}; field="${tag} X"; operation=updated`,
        `field_id=${X}; field="${tag} X"; operation=updated`,
      ]);
      expect(added.map((r) => r.actor_id)).toEqual([admin.id, admin2.id]);
    });

    it("an unchanged value writes nothing; an archived field is rejected and returned under archived", async () => {
      const before = (await auditRows(A)).length;
      await service.saveClientValues(admin, A, { [X]: "two" });
      expect(await auditRows(A)).toHaveLength(before);

      await pool.query("UPDATE custom_field_definitions SET archived_at = UTC_TIMESTAMP() WHERE id = ?", [Y]);
      try {
        await expect(service.saveClientValues(admin, A, { [Y]: 1 })).rejects.toMatchObject({
          status: 400,
          details: { fieldErrors: { [Y]: ["This field is archived or doesn't exist"] } },
        });
        const got = await service.getClientValues(admin, A);
        expect(got.archived.map((f) => f.definition.id)).toEqual([Y]);
        expect(got.fields.some((f) => f.definition.id === Y)).toBe(false);
        expect((await service.getClientValues(admin, B)).archived).toEqual([]);
      } finally {
        await pool.query("UPDATE custom_field_definitions SET archived_at = NULL WHERE id = ?", [Y]);
      }
      expect(await auditRows(A)).toHaveLength(before);
    });

    it("all six types persist through the real tables, and their audit rows contain no values", async () => {
      const before = (await auditRows(B)).length;
      await service.saveClientValues(admin, B, {
        [R1]: "r1",
        [R2]: "r2",
        [X]: "PAN ABCDE1234F",
        [Y]: 987654.25,
        [D]: "2027-03-31",
        [DD]: DDOption,
        [CB]: true,
        [ST]: staff.id,
      });
      const [stored] = await pool.query<any[]>(
        "SELECT field_id, value_text, value_number, value_date, value_bool, value_option_id, value_user_id, updated_by FROM client_custom_field_values WHERE client_id = ?",
        [B],
      );
      const by = new Map(stored.map((r) => [Number(r.field_id), r]));
      expect(by.get(X).value_text).toBe("PAN ABCDE1234F");
      expect(Number(by.get(Y).value_number)).toBe(987654.25);
      expect(by.get(D).value_date).toBe("2027-03-31");
      expect(Number(by.get(DD).value_option_id)).toBe(DDOption);
      expect(Number(by.get(CB).value_bool)).toBe(1);
      expect(Number(by.get(ST).value_user_id)).toBe(staff.id);
      expect(Number(by.get(ST).updated_by)).toBe(admin.id);

      // Checkbox false over true: updated, row kept with value_bool 0.
      const out = await service.saveClientValues(admin2, B, { [CB]: false });
      const [[cb]] = await pool.query<any[]>("SELECT value_bool FROM client_custom_field_values WHERE client_id = ? AND field_id = ?", [B, CB]);
      expect(Number(cb.value_bool)).toBe(0);
      expect(out.fields.find((f) => f.definition.id === CB)?.value).toMatchObject({ value: false, display: "No" });
      expect(out.fields.find((f) => f.definition.id === ST)?.value).toMatchObject({ value: staff.id, display: staff.fullName });
      expect(out.fields.find((f) => f.definition.id === DD)?.value).toMatchObject({ value: DDOption, display: "Gold Tier Secret" });
      // false over stored false: no-op.
      await service.saveClientValues(admin2, B, { [CB]: false });

      const added = (await auditRows(B)).slice(before);
      expect(added).toHaveLength(9); // 8 created + 1 checkbox updated
      const ops = added.map((r) => /operation=(\w+)$/.exec(r.details)![1]);
      expect(ops.filter((o) => o === "created")).toHaveLength(8);
      expect(added.find((r) => r.details.startsWith(`field_id=${CB};`) && r.details.endsWith("updated"))).toBeTruthy();
      const secrets = ["ABCDE1234F", "987654", "987,654", "2027-03-31", "31-03-2027", "Gold Tier Secret", staff.fullName, "true", "false"];
      for (const r of added) {
        expect(r.details).toMatch(/^field_id=\d+; field=".+"; operation=(created|updated|cleared)$/);
        for (const s of secrets) expect(JSON.stringify(r)).not.toContain(s);
      }
    });

    it("listStaffOptions returns active staff only, ordered by name, without emails", async () => {
      await pool.query("UPDATE users SET status = 'disabled' WHERE id = ?", [expired.id]);
      const opts = await service.listStaffOptions();
      const ids = opts.map((o) => o.id);
      expect(ids).toContain(staff.id);
      expect(ids).toContain(cfo.id);
      expect(ids).not.toContain(expired.id);
      expect(Object.keys(opts[0]).sort()).toEqual(["full_name", "id", "role"]);
      expect(ids.indexOf(cfo.id)).toBeLessThan(ids.indexOf(staff.id)); // "<tag> Cfo" before "<tag> Staff"
      await pool.query("UPDATE users SET status = 'active' WHERE id = ?", [expired.id]);
    });
  });
});
