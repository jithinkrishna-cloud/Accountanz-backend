import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AuthUser } from "../../types/auth.types.js";

const m = vi.hoisted(() => ({ sendMail: vi.fn(async () => ({ delivered: true })) }));
vi.mock("../../utils/mailer.js", () => ({ sendMail: m.sendMail }));

const { pool, execute, query, queryOne } = await import("../../database/connection.js");
const { generateForClient, updateFiling, getClientSettings, saveClientSettings, closeStaleFilings } = await import("./compliance.service.js");
const { sendClientDueReminders, sendDueReminders } = await import("./compliance.reminders.js");
const { endAssignment } = await import("../assignments/assignment.service.js");
const { saveTaxDetails } = await import("../clients/client.service.js");
const { todayIst } = await import("../timesheets/timesheet.guard.js");
const { addDays } = await import("./compliance.rules.js");

/**
 * Compliance Phase 1 against a real database, on a throw-away client, package and people (all deleted afterwards).
 * The steps build on each other, in order. E-mail is mocked; in-app notifications are real. Run with RUN_DB_TESTS=1.
 */
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("compliance phase 1 (real DB)", () => {
  const tag = `zz-comp1-${Date.now()}`;
  const today = todayIst();
  const users: Record<"admin" | "booker" | "booker2" | "manager" | "owner", AuthUser> = {} as never;
  let clientId = 0;
  let packageId = 0;
  let bookerAssignment = 0;

  type Row = { id: number; rule_code: string; period_label: string; due_date: string; status: string; handled_by: string; assignee_id: number | null; notes: string | null; handled_by_locked: number };
  const rows = (where = "1 = 1", params: unknown[] = []) =>
    query<Row>(`SELECT id, rule_code, period_label, due_date, status, handled_by, assignee_id, notes, handled_by_locked FROM compliance_filings WHERE client_id = ? AND ${where} ORDER BY due_date, id`, [clientId, ...(params as never[])]);
  const one = async (id: number) => (await rows("id = ?", [id]))[0];
  const fixture = async (f: { rule: string; label: string; due: string; status?: string; handled_by?: "team" | "client"; assignee?: number | null; notes?: string | null }) =>
    (await execute(
      `INSERT INTO compliance_filings (client_id, rule_code, period_label, period_start, period_end, due_date, original_due_date, status, handled_by, assignee_id, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [clientId, f.rule, f.label, f.due, f.due, f.due, f.due, f.status ?? "upcoming", f.handled_by ?? "team", f.assignee ?? null, f.notes ?? null],
    )).insertId;

  beforeAll(async () => {
    const mk = async (key: keyof typeof users, role: string, staff: boolean) => {
      const email = `${tag}-${key}@example.invalid`;
      const id = (await execute(`INSERT INTO users (email, full_name, password_hash, portal_role, status) VALUES (?, ?, 'x', ?, 'active')`, [email, `${key} ${tag}`, role])).insertId;
      if (staff) await execute(`INSERT INTO staff_profiles (user_id, staff_type, verification_status) VALUES (?, 'accountant', 'verified')`, [id]);
      users[key] = { id, email, fullName: `${key} ${tag}`, role: role as AuthUser["role"] };
    };
    await mk("admin", "super_admin", false);
    await mk("booker", "bookkeeper", true);
    await mk("booker2", "bookkeeper", true);
    await mk("manager", "finance_manager", true);
    await mk("owner", "client_owner", false);

    clientId = (await execute(`INSERT INTO clients (legal_name, status, business_type, state, gst_filing_frequency) VALUES (?, 'active', 'private_limited', 'Kerala', 'monthly')`, [tag])).insertId;
    await execute(`INSERT INTO company_tax_details (client_id, gstin_status, tan_status) VALUES (?, 'registered', 'registered')`, [clientId]);
    await execute(`INSERT INTO client_users (client_id, user_id, role) VALUES (?, ?, 'owner')`, [clientId, users.owner.id]);
    // A package with GST returns, and an engagement that uses the package's services (no per-client list).
    packageId = (await execute(`INSERT INTO packages (name, monthly_fee) VALUES (?, 1000)`, [tag])).insertId;
    const gst = (await queryOne<{ id: number }>(`SELECT id FROM services WHERE code = 'GST-R'`))!.id;
    await execute(`INSERT INTO package_services (package_id, service_id) VALUES (?, ?)`, [packageId, gst]);
    await execute(`INSERT INTO engagements (client_id, package_id, status, start_date) VALUES (?, ?, 'active', '2026-01-01')`, [clientId, packageId]);
    bookerAssignment = (await execute(`INSERT INTO assignments (client_id, user_id, team_role, valid_from, status) VALUES (?, ?, 'bookkeeper', CURDATE() - INTERVAL 30 DAY, 'active')`, [clientId, users.booker.id])).insertId;
    await execute(`INSERT INTO assignments (client_id, user_id, team_role, valid_from, status) VALUES (?, ?, 'finance_manager', CURDATE() - INTERVAL 30 DAY, 'active')`, [clientId, users.manager.id]);
  });

  afterAll(async () => {
    const ids = Object.values(users).map((u) => u.id);
    const marks = ids.map(() => "?").join(",");
    await execute(`DELETE FROM project_spaces WHERE client_id = ?`, [clientId]);
    await execute(`DELETE FROM engagements WHERE client_id = ?`, [clientId]);
    await execute(`DELETE FROM assignments WHERE client_id = ?`, [clientId]);
    await execute(`DELETE FROM packages WHERE id = ?`, [packageId]);
    await execute(`DELETE FROM audit_logs WHERE client_id = ? OR actor_id IN (${marks})`, [clientId, ...ids]);
    await execute(`DELETE FROM notifications WHERE client_id = ? OR user_id IN (${marks})`, [clientId, ...ids]);
    await execute(`DELETE FROM clients WHERE id = ?`, [clientId]);
    await execute(`DELETE FROM users WHERE id IN (${marks})`, ids);
    await pool.end();
  });

  it("a package's own services count when the engagement has no per-client service list", async () => {
    await generateForClient(clientId);
    const gst = await rows("rule_code = 'GSTR3B'");
    expect(gst.length).toBeGreaterThan(0);
    expect(gst.every((f) => f.handled_by === "team" && f.assignee_id === users.booker.id)).toBe(true);
    // TDS belongs to bookkeeping (BK-M), which the package doesn't include: the client files it.
    const tds = await rows("rule_code = 'TDS_PAY'");
    expect(tds.length).toBeGreaterThan(0);
    expect(tds.every((f) => f.handled_by === "client" && f.assignee_id === null)).toBe(true);
    // Running again creates nothing new.
    expect(await generateForClient(clientId)).toBe(0);
  });

  it("ending an assignment moves open filings off the person straight away; hand-picked owners on the team and filed work stay", async () => {
    const handPicked = await fixture({ rule: "GSTR3B", label: "T-PICK", due: addDays(today, 12), assignee: users.booker.id });
    await updateFiling(users.admin, handPicked, { assignee_id: users.manager.id });
    const filed = await fixture({ rule: "GSTR3B", label: "T-FILED", due: addDays(today, -5), status: "filed", assignee: users.booker.id });
    const overdue = await fixture({ rule: "GSTR3B", label: "T-LATE", due: addDays(today, -3), status: "in_progress", assignee: users.booker.id });
    await execute(`INSERT INTO assignments (client_id, user_id, team_role, valid_from, status) VALUES (?, ?, 'bookkeeper', CURDATE() - INTERVAL 1 DAY, 'active')`, [clientId, users.booker2.id]);

    await endAssignment(users.admin, bookerAssignment); // regenerates the client's filings itself

    const open = await rows("status IN ('upcoming','in_progress','waiting_client') AND handled_by = 'team'");
    expect(open.some((f) => f.assignee_id === users.booker.id)).toBe(false);
    expect((await one(overdue))!.assignee_id).toBe(users.booker2.id);
    expect((await one(handPicked))!.assignee_id).toBe(users.manager.id);
    expect((await one(filed))).toMatchObject({ status: "filed", assignee_id: users.booker.id });
    const audit = await query<{ n: number }>(`SELECT COUNT(*) AS n FROM audit_logs WHERE client_id = ? AND action = 'Filing owner reassigned' AND actor_label = 'Compliance'`, [clientId]);
    expect(Number(audit[0]!.n)).toBeGreaterThan(0);
  });

  it("changing who files a rule moves only untouched upcoming filings; started and hand-set ones keep theirs", async () => {
    const due = addDays(today, 20);
    const handSet = await fixture({ rule: "GSTR1", label: "T-HAND", due, assignee: users.booker2.id });
    const started = await fixture({ rule: "GSTR1", label: "T-START", due, status: "in_progress", assignee: users.booker2.id });
    const untouched = await fixture({ rule: "GSTR1", label: "T-AUTO", due, assignee: users.booker2.id });
    await updateFiling(users.admin, handSet, { handled_by: "client" });
    expect((await one(handSet))).toMatchObject({ handled_by: "client", handled_by_locked: 1 });

    const s = await getClientSettings(users.admin, clientId);
    const profile = { gst_filing_frequency: s.profile.gst_filing_frequency, tax_audit_applicable: s.profile.tax_audit_applicable, agm_date: s.profile.agm_date, pf_status: s.profile.pf_status, esi_status: s.profile.esi_status } as const;
    await saveClientSettings(users.admin, clientId, { profile: { ...profile }, rules: [{ code: "GSTR1", enabled: null, handled_by: "client", assignee_id: null }] });
    expect(await one(untouched)).toMatchObject({ handled_by: "client", assignee_id: null });
    expect(await one(started)).toMatchObject({ handled_by: "team", assignee_id: users.booker2.id });

    await saveClientSettings(users.admin, clientId, { profile: { ...profile }, rules: [{ code: "GSTR1", enabled: null, handled_by: null, assignee_id: null }] });
    expect(await one(untouched)).toMatchObject({ handled_by: "team", assignee_id: users.booker2.id });
    expect(await one(handSet)).toMatchObject({ handled_by: "client", assignee_id: null });
  });

  it("removing the GST registration drops untouched future filings at once and offers the rest to close", async () => {
    const late = await fixture({ rule: "GSTR3B", label: "T-OLD", due: addDays(today, -40) });
    const noted = await fixture({ rule: "GSTR1", label: "T-NOTE", due: addDays(today, 15), notes: "Invoices received" });
    const fresh = await fixture({ rule: "GSTR1", label: "T-FRESH", due: addDays(today, 15) });

    await saveTaxDetails(users.admin, clientId, {
      pan_number: null, pan_status: null, tan_number: null, tan_status: "registered", gstin: null, gstin_status: "not_registered",
      cin: null, cin_status: null, llpin: null, llpin_status: null, msme_udyam_number: null, msme_status: null, professional_tax_registration: null, professional_tax_status: null,
    } as never);

    expect(await one(fresh)).toBeUndefined();
    for (const id of [late, noted]) expect((await one(id))!.status).toBe("upcoming");
    const s = await getClientSettings(users.admin, clientId);
    const staleIds = s.stale_filings.map((f) => f.id);
    expect(staleIds).toEqual(expect.arrayContaining([late, noted]));
    expect(s.stale_filings.find((f) => f.id === late)).toMatchObject({ overdue: true, reason: "No GST registration" });
    // Filed work is not offered and never changes.
    const filed = (await rows("status = 'filed'")).map((f) => f.id);
    expect(staleIds.some((id) => filed.includes(id))).toBe(false);

    await closeStaleFilings(users.admin, clientId, { filing_ids: [late, noted], reason: "GST registration cancelled" });
    expect(await one(late)).toMatchObject({ status: "not_applicable", notes: "Not applicable: GST registration cancelled" });
    expect(await one(noted)).toMatchObject({ status: "not_applicable", notes: "Invoices received\nNot applicable: GST registration cancelled" });
    const audit = await query<{ details: string }>(`SELECT details FROM audit_logs WHERE entity_type = 'ComplianceFiling' AND entity_id = ? AND action = 'Filing updated'`, [String(late)]);
    expect(audit[0]?.details).toContain("Not applicable (no longer applies: GST registration cancelled)");

    // Only filings listed as no longer applying can be closed this way.
    const tds = (await rows("rule_code = 'TDS_PAY'"))[0]!;
    await expect(closeStaleFilings(users.admin, clientId, { filing_ids: [tds.id], reason: "Wrong" })).rejects.toMatchObject({ status: 409 });
    await expect(closeStaleFilings(users.admin, clientId, { filing_ids: [filed[0]!], reason: "Wrong" })).rejects.toMatchObject({ status: 409 });
    // Someone without edit rights can't close them.
    await expect(closeStaleFilings(users.booker2, clientId, { filing_ids: [late], reason: "Not needed" })).rejects.toMatchObject({ status: 403 });
    // Closed filings stay closed when the job runs again.
    await generateForClient(clientId);
    expect((await one(late))!.status).toBe("not_applicable");
  });

  it("reminds the company's owners once about filings they file themselves, in the portal and by e-mail", async () => {
    const filing = await fixture({ rule: "TDS_PAY", label: "T-REMIND", due: addDays(today, 2), handled_by: "client" });
    m.sendMail.mockClear();

    expect(await sendClientDueReminders({ clientId })).toBeGreaterThanOrEqual(1);
    const mailsTo = m.sendMail.mock.calls.map((c) => (c as unknown as [{ to: string; subject: string }])[0]);
    expect(mailsTo.some((x) => x.to === users.owner.email && x.subject.includes("TDS payment"))).toBe(true);
    const notice = await queryOne<{ link: string }>(`SELECT link FROM notifications WHERE user_id = ? AND event_key = ?`, [users.owner.id, `compliance-client/${filing}/client_due_2`]);
    expect(notice?.link).toBe("/app/compliance");
    const kinds = (await query<{ kind: string }>(`SELECT kind FROM compliance_reminders WHERE filing_id = ?`, [filing])).map((r) => r.kind).sort();
    expect(kinds).toEqual(["client_due_2", "client_due_7"]);

    m.sendMail.mockClear();
    await sendClientDueReminders({ clientId });
    expect(m.sendMail.mock.calls.some((c) => (c as unknown as [{ to: string }])[0].to === users.owner.email && JSON.stringify(c).includes("T-REMIND"))).toBe(false);
  });

  it("sends nothing for a client that is no longer active", async () => {
    await execute(`UPDATE clients SET status = 'paused' WHERE id = ?`, [clientId]);
    await fixture({ rule: "TDS_PAY", label: "T-PAUSED", due: today, handled_by: "client" });
    await fixture({ rule: "TDS_RET", label: "T-PAUSED", due: today, assignee: users.manager.id });
    m.sendMail.mockClear();
    expect(await sendClientDueReminders({ clientId })).toBe(0);
    expect(await sendDueReminders({ clientId })).toBe(0);
    expect(m.sendMail).not.toHaveBeenCalled();
  });
});
