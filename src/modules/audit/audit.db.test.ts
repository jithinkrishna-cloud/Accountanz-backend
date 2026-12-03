import { afterAll, beforeAll, describe, expect, it } from "vitest";

const { pool, execute, query } = await import("../../database/connection.js");
const { listAuditLogs } = await import("./audit.repository.js");
const { exportAuditLogs } = await import("./audit.export.js");

/**
 * Audit log date filter and CSV export against a real database. Times are stored in UTC; the filter works in IST
 * calendar days. Creates its own rows (tagged) and deletes them. Run with RUN_DB_TESTS=1.
 */
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("audit log date filter and export (real DB)", () => {
  const tag = `zz-audit-${Date.now()}`;
  const admin = { id: 0, email: `${tag}@example.test`, fullName: "Audit Tester", role: "super_admin" as const };
  const add = (utc: string, action: string, details: string | null = null) =>
    execute(`INSERT INTO audit_logs (actor_id, actor_email, actor_role, action, entity_type, details, created_at) VALUES (?, ?, 'super_admin', ?, 'Test', ?, ?)`, [
      admin.id,
      admin.email,
      `${tag} ${action}`,
      details,
      utc,
    ]);

  beforeAll(async () => {
    admin.id = (await execute(`INSERT INTO users (email, full_name, portal_role, status) VALUES (?, 'Audit Tester', 'super_admin', 'active')`, [admin.email])).insertId;
    await add("2026-11-30 18:29:59", "last second of 30 Nov IST");
    await add("2026-11-30 18:30:00", "first second of 1 Dec IST", "=cmd|' /C calc'!A0");
    await add("2026-12-01 18:29:59", "last second of 1 Dec IST", 'said "hi", then left');
    await add("2026-12-01 18:30:00", "first second of 2 Dec IST");
  });

  afterAll(async () => {
    await execute(`DELETE FROM audit_logs WHERE actor_email = ?`, [admin.email]);
    await execute(`DELETE FROM users WHERE id = ?`, [admin.id]);
    await pool.end();
  });

  const actions = async (f: { from?: string; to?: string }) =>
    (await listAuditLogs({ q: tag, page: 1, pageSize: 50, ...f })).items.map((r) => r.action.replace(`${tag} `, "")).sort();

  it("filters by IST calendar days, both ends included", async () => {
    expect(await actions({ from: "2026-12-01", to: "2026-12-01" })).toEqual(["first second of 1 Dec IST", "last second of 1 Dec IST"]);
    expect(await actions({ from: "2026-12-01" })).toEqual(["first second of 1 Dec IST", "first second of 2 Dec IST", "last second of 1 Dec IST"]);
    expect(await actions({ to: "2026-11-30" })).toEqual(["last second of 30 Nov IST"]);
    expect(await actions({})).toHaveLength(4);
  });

  it("shows the person's name and counts only filtered rows", async () => {
    const r = await listAuditLogs({ q: "Audit Tester", page: 1, pageSize: 50, from: "2026-12-01", to: "2026-12-01" });
    expect(r.total).toBe(2);
    expect(r.items.every((i) => i.actor_name === "Audit Tester")).toBe(true);
  });

  it("exports the filtered rows as CSV with IST times, safe cells, and audits the export", async () => {
    const out = await exportAuditLogs(admin, { q: tag, from: "2026-12-01", to: "2026-12-01" });
    expect(out.count).toBe(2);
    expect(out.name).toBe("audit-log-2026-12-01-to-2026-12-01.csv");
    const lines = out.csv.replace(/^\uFEFF/, "").trimEnd().split("\r\n");
    expect(lines[0]).toBe("Time (IST),Person,Email,Role,Action,Details,Client,Record type,Record id");
    expect(lines[1]).toBe(`2026-12-01 23:59:59,Audit Tester,${admin.email},super_admin,${tag} last second of 1 Dec IST,"said ""hi"", then left",,Test,`);
    expect(lines[2]).toBe(`2026-12-01 00:00:00,Audit Tester,${admin.email},super_admin,${tag} first second of 1 Dec IST,'=cmd|' /C calc'!A0,,Test,`);

    const [entry] = await query<{ details: string }>(`SELECT details FROM audit_logs WHERE actor_id = ? AND action = 'Audit log exported' ORDER BY id DESC LIMIT 1`, [admin.id]);
    expect(entry.details).toBe(`2 entries · from 2026-12-01 to 2026-12-01 · search "${tag}"`);
  });
});
