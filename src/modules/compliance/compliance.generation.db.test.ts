import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "../../database/connection.js";
import { generateForClient } from "./compliance.service.js";

/**
 * Filing generation against a real database, on a throw-away client (deleted afterwards; filings, settings and tax
 * details cascade). Run with RUN_DB_TESTS=1.
 */
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("compliance generation (real DB)", () => {
  let clientId = 0;
  afterAll(() => pool.end());

  beforeEach(async () => {
    const [c] = await pool.query<any>(
      "INSERT INTO clients (legal_name, status, business_type, state, gst_filing_frequency) VALUES (?, 'active', 'private_limited', 'Kerala', 'monthly')",
      [`zz-compliance-${Date.now()}`],
    );
    clientId = c.insertId;
    await pool.query("INSERT INTO company_tax_details (client_id, gstin_status, tan_status) VALUES (?, 'registered', 'registered')", [clientId]);
  });
  afterEach(async () => {
    await pool.query("DELETE FROM clients WHERE id = ?", [clientId]);
  });

  const filings = async (code?: string) =>
    (await pool.query<any[]>(`SELECT rule_code, period_label, due_date, status FROM compliance_filings WHERE client_id = ? ${code ? "AND rule_code = ?" : ""} ORDER BY due_date`, code ? [clientId, code] : [clientId]))[0];

  it("creates the window's filings once: a second run adds nothing", async () => {
    const first = await generateForClient(clientId);
    expect(first).toBeGreaterThan(0);
    expect((await filings("GSTR3B")).length).toBeGreaterThan(0);
    expect((await filings("TDS_PAY")).length).toBeGreaterThan(0);
    expect(await generateForClient(clientId)).toBe(0);
  });

  it("switching to QRMP replaces future monthly GST filings and keeps filed ones", async () => {
    await generateForClient(clientId);
    // Mark the earliest monthly GSTR-1 filed, as if the team had filed it.
    const [first] = await filings("GSTR1");
    await pool.query("UPDATE compliance_filings SET status = 'filed', filed_on = CURDATE(), acknowledgement_no = 'TEST' WHERE client_id = ? AND rule_code = 'GSTR1' AND period_label = ?", [clientId, first.period_label]);

    await pool.query("UPDATE clients SET gst_filing_frequency = 'qrmp' WHERE id = ?", [clientId]);
    await generateForClient(clientId);

    const monthly = await filings("GSTR1");
    expect(monthly.every((f: any) => f.status === "filed" || f.due_date < new Date().toISOString().slice(0, 10))).toBe(true);
    expect(monthly.some((f: any) => f.status === "filed")).toBe(true);
    expect((await filings("GSTR3B_Q")).length + (await filings("GSTR1_Q")).length + (await filings("GST_PMT")).length).toBeGreaterThan(0);
  });

  it("turning a rule off removes only untouched future filings", async () => {
    await generateForClient(clientId);
    const tds = await filings("TDS_PAY");
    const future = tds.filter((f: any) => f.due_date >= new Date().toISOString().slice(0, 10));
    expect(future.length).toBeGreaterThan(1);
    // One future filing has been worked on (a note): it must survive.
    await pool.query("UPDATE compliance_filings SET notes = 'Challan prepared' WHERE client_id = ? AND rule_code = 'TDS_PAY' AND period_label = ?", [clientId, future[0].period_label]);

    await pool.query("INSERT INTO client_compliance_settings (client_id, rule_code, enabled) VALUES (?, 'TDS_PAY', 0)", [clientId]);
    await generateForClient(clientId);

    const after = (await filings("TDS_PAY")).filter((f: any) => f.due_date >= new Date().toISOString().slice(0, 10));
    expect(after.map((f: any) => f.period_label)).toEqual([future[0].period_label]);
  });

  it("client-handled rules get no owner; team-handled ones depend on the package", async () => {
    await generateForClient(clientId);
    // No active engagement, so nothing is covered by a package: everything is the client's to file.
    const [rows] = await pool.query<any[]>("SELECT DISTINCT handled_by FROM compliance_filings WHERE client_id = ?", [clientId]);
    expect(rows.map((r: any) => r.handled_by)).toEqual(["client"]);
  });
});
