import { afterAll, describe, expect, it } from "vitest";
import { pool } from "../../database/connection.js";

async function createSql(table: string): Promise<string> {
  const [rows] = await pool.query<any[]>(`SHOW CREATE TABLE \`${table}\``);
  return rows[0]["Create Table"] as string;
}

describe.skipIf(process.env.RUN_DB_TESTS !== "1")("custom fields migration (real DB)", () => {
  afterAll(() => pool.end());

  it("creates the three tables with the spec's keys", async () => {
    const defs = await createSql("custom_field_definitions");
    expect(defs).toContain("uq_cfd_key");
    expect(defs).toContain("uq_cfd_label");
    const opts = await createSql("custom_field_options");
    expect(opts).toContain("uq_cfo_label");
    const vals = await createSql("client_custom_field_values");
    expect(vals).toContain("PRIMARY KEY (`client_id`,`field_id`)");
    expect(vals).toMatch(/CONSTRAINT `fk_ccfv_client`[^,\n]*ON DELETE CASCADE/);
    const fieldFk = vals.split("\n").find((l) => l.includes("`fk_ccfv_field`"));
    expect(fieldFk).toBeTruthy();
    expect(fieldFk).not.toContain("ON DELETE CASCADE");
  });

  it("deleting a client removes its values; a definition with values cannot be deleted", async () => {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [c] = await conn.query<any>("INSERT INTO clients (legal_name) VALUES ('ZZ custom field test client')");
      const clientId = c.insertId;
      const [d] = await conn.query<any>(
        "INSERT INTO custom_field_definitions (entity_type, field_key, label, field_type, position) VALUES ('client', 'zz_test', 'ZZ test', 'text', 1)",
      );
      const fieldId = d.insertId;
      await conn.query("INSERT INTO client_custom_field_values (client_id, field_id, value_text) VALUES (?, ?, 'x')", [clientId, fieldId]);
      await expect(conn.query("DELETE FROM custom_field_definitions WHERE id = ?", [fieldId])).rejects.toMatchObject({
        code: "ER_ROW_IS_REFERENCED_2",
      });
      await conn.query("DELETE FROM clients WHERE id = ?", [clientId]);
      const [left] = await conn.query<any[]>("SELECT 1 FROM client_custom_field_values WHERE client_id = ?", [clientId]);
      expect(left.length).toBe(0);
    } finally {
      await conn.rollback();
      conn.release();
    }
  });

  it("label uniqueness is case- and accent-insensitive", async () => {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        "INSERT INTO custom_field_definitions (entity_type, field_key, label, field_type, position) VALUES ('client', 'zz_a', 'Résumé', 'text', 1)",
      );
      await expect(
        conn.query(
          "INSERT INTO custom_field_definitions (entity_type, field_key, label, field_type, position) VALUES ('client', 'zz_b', 'resume', 'text', 2)",
        ),
      ).rejects.toMatchObject({ code: "ER_DUP_ENTRY" });
    } finally {
      await conn.rollback();
      conn.release();
    }
  });
});
